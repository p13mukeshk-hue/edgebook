import path from "node:path";
import { expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth/tokens.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/database.js";
import type { EventBus } from "../src/events/event-bus.js";
import type { ScreenshotStorage } from "../src/uploads/storage.js";
import type { ZerodhaService } from "../src/zerodha/service.js";

const pepper = "p".repeat(48);
const userId = "00000000-0000-4000-8000-000000000002";
const sessionId = "00000000-0000-4000-8000-000000000001";
const state = "a".repeat(43);
const csrf = "csrf-test";
const origin = "http://localhost:3210";

function fixture() {
  const config = loadConfig({
    NODE_ENV: "test", PUBLIC_ORIGIN: origin, DATABASE_URL: "postgresql://localhost/unused",
    GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", SESSION_PEPPER: pepper,
    COOKIE_SECURE: "false", UPLOAD_ROOT: path.resolve("test-uploads"),
  });
  const database = {
    query: vi.fn(async (sql: string, values: unknown[]) => ({ rows: sql.includes("FROM sessions s")
      && Buffer.isBuffer(values?.[0]) && values[0].equals(hashToken("valid-session", pepper)) ? [{
        session_id: sessionId, csrf_hash: hashToken(csrf, pepper), user_id: userId,
        legacy_firebase_uid: null, email: "user@example.com", display_name: null, avatar_url: null,
      }] : [] })),
    end: vi.fn(async () => undefined),
  } as unknown as Database;
  const events = { start: vi.fn(), stop: vi.fn(), publish: vi.fn() } as unknown as EventBus;
  const screenshotStorage = { ensureRoot: vi.fn() } as unknown as ScreenshotStorage;
  const service = {
    list: vi.fn(async () => []),
    start: vi.fn(async () => ({ authorizationUrl: "https://kite.zerodha.com/connect/login", expiresAt: new Date().toISOString() })),
    reject: vi.fn(async () => undefined),
    complete: vi.fn(async () => ({ settingsVersion: 2 })),
    requestSync: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
  } satisfies ZerodhaService;
  return { config, service, deps: { database, events, screenshotStorage, zerodhaService: service } };
}

it("puts the callback on Edgebook's origin, protects credential submission, and sanitizes callback redirects", async () => {
  const { config, deps, service } = fixture();
  const app = await buildApp(config, deps);
  const headers = { cookie: `edgebook_session=valid-session; edgebook_csrf=${csrf}` };
  try {
    const connections = await app.inject({ method: "GET", url: "/api/zerodha/connections", headers });
    expect(connections.json()).toEqual({ enabled: true, redirectUri: `${origin}/api/auth/zerodha/callback`, connections: [] });

    const payload = { apiKey: "test-app-key", apiSecret: "local-test-secret" };
    const unauthorized = await app.inject({ method: "POST", url: "/api/zerodha/oauth/start", headers, payload });
    expect(unauthorized.statusCode).toBe(403);
    expect(service.start).not.toHaveBeenCalled();
    const authorized = await app.inject({ method: "POST", url: "/api/zerodha/oauth/start", headers: { ...headers, "x-csrf-token": csrf }, payload });
    expect(authorized.statusCode).toBe(200);
    expect(authorized.payload).not.toContain(payload.apiSecret);

    const callback = `/api/auth/zerodha/callback?state=${state}&request_token=valid-token&status=success`;
    const noSession = await app.inject({ method: "GET", url: callback });
    expect(noSession.headers.location).toBe(`${origin}/app.html?zerodha=error&code=state_invalid`);
    expect(service.complete).not.toHaveBeenCalled();
    const result = await app.inject({ method: "GET", url: callback, headers });
    expect(result.statusCode).toBe(303);
    expect(result.headers.location).toBe(`${origin}/app.html?zerodha=connected`);
    expect(result.headers["referrer-policy"]).toBe("no-referrer");
    expect(service.complete).toHaveBeenCalledWith(expect.objectContaining({ sessionId, user: expect.objectContaining({ id: userId }) }), state, "valid-token");
    expect(deps.events.publish).toHaveBeenCalledWith(userId, "settings.updated", { version: 2 });
  } finally {
    await app.close();
  }
});
