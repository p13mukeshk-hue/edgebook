import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { authCookieNames } from "../auth/cookies.js";
import { publishBestEffort } from "../events/publish.js";
import { AppError } from "../lib/errors.js";
import { KiteApiError, zerodhaCredentialsSchema } from "./client.js";
import { zerodhaRedirectUri, type ZerodhaService } from "./service.js";

const stateSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{8,512}$/);
const connectionId = z.string().uuid();
const startSchema = z.union([
  z.object({ connectionId }).strict(),
  zerodhaCredentialsSchema.extend({
    mappedAccountId: z.string().trim().min(1).max(512).optional(),
    acknowledgeNoOpenPositionsAtConnect: z.boolean().optional(),
  }).strict(),
]);
const callbackBadges = new Map([
  ["ZERODHA_STATE_INVALID", "state_invalid"],
  ["ZERODHA_ACCOUNT_MISMATCH", "account_mismatch"],
  ["ZERODHA_ACCOUNT_MAPPING_INVALID", "account_mapping_invalid"],
  ["ZERODHA_MAPPING_FIXED", "mapping_fixed"],
  ["ZERODHA_ACCOUNT_IN_USE", "account_in_use"],
  ["ZERODHA_LEGACY_CONNECTION_CONFLICT", "legacy_connection_conflict"],
  ["ZERODHA_REQUEST_REJECTED", "token_exchange_failed"],
  ["ZERODHA_UNAVAILABLE", "unavailable"],
  ["ZERODHA_RATE_LIMITED", "unavailable"],
]);

function redirect(app: FastifyInstance, reply: FastifyReply, error?: string): FastifyReply {
  const url = new URL("/app.html", app.config.publicOrigin);
  url.searchParams.set("zerodha", error ? "error" : "connected");
  if (error) url.searchParams.set("code", error);
  reply.header("Referrer-Policy", "no-referrer");
  reply.header("Pragma", "no-cache");
  return reply.redirect(url.toString(), 303);
}

export async function registerZerodhaRoutes(app: FastifyInstance, service: ZerodhaService | null): Promise<void> {
  const requireService = () => {
    if (!service) throw new AppError(503, "ZERODHA_NOT_CONFIGURED", "Zerodha sync is unavailable on this server");
    return service;
  };
  const write = { preHandler: [app.authenticate, app.requireCsrf] };

  app.get("/api/zerodha/connections", { preHandler: [app.authenticate] }, async (request) => ({
    enabled: service !== null,
    redirectUri: service ? zerodhaRedirectUri(app.config.publicOrigin) : null,
    connections: service ? await service.list(request.auth!.user.id) : [],
  }));

  app.post("/api/zerodha/oauth/start", {
    ...write,
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
    bodyLimit: 4096,
  }, async (request) => {
    const input = startSchema.safeParse(request.body);
    if (!input.success) throw new AppError(400, "ZERODHA_SETUP_INVALID", "Check the Kite app key, secret and Edgebook account");
    return requireService().start(request.auth!, input.data);
  });

  app.get<{ Querystring: { state?: unknown; request_token?: unknown; status?: unknown; action?: unknown } }>(
    "/api/auth/zerodha/callback",
    async (request, reply) => {
      if (!service) return redirect(app, reply, "configuration_error");
      const state = stateSchema.safeParse(request.query.state);
      if (!state.success) return redirect(app, reply, "state_invalid");
      try {
        const cookie = request.cookies[authCookieNames(app.config).session];
        const auth = cookie ? await app.loadOptionalSession(cookie) : null;
        if (!auth) return redirect(app, reply, "state_invalid");
        const token = tokenSchema.safeParse(request.query.request_token);
        if (!token.success || (request.query.status !== undefined && request.query.status !== "success")) {
          await service.reject(auth, state.data);
          return redirect(app, reply, "access_denied");
        }
        const result = await service.complete(auth, state.data, token.data);
        if (result.settingsVersion !== null) {
          await publishBestEffort(app, auth.user.id, "settings.updated", { version: result.settingsVersion });
        }
        return redirect(app, reply);
      } catch (error) {
        const code = error instanceof AppError || error instanceof KiteApiError ? callbackBadges.get(error.code) : undefined;
        request.log.warn({ outcome: code ?? "exchange_failed" }, "Zerodha authorization failed");
        return redirect(app, reply, code ?? "exchange_failed");
      }
    },
  );

  app.post<{ Params: { id: string } }>("/api/zerodha/connections/:id/sync", {
    ...write,
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    await requireService().requestSync(request.auth!.user.id, connectionId.parse(request.params.id));
    return reply.code(202).send({ queued: true });
  });

  app.post<{ Params: { id: string } }>("/api/zerodha/connections/:id/disconnect", write, async (request, reply) => {
    await requireService().disconnect(request.auth!.user.id, connectionId.parse(request.params.id));
    return reply.code(204).send();
  });
}
