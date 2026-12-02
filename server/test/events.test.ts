import { EventEmitter } from "node:events";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { Database } from "../src/db/database.js";
import { PostgresEventBus, type UserEvent } from "../src/events/event-bus.js";
import { createSessionHeartbeat, eventFrame, registerEventRoutes } from "../src/modules/events/routes.js";

const userId = "00000000-0000-4000-8000-000000000001";
const tradeEvent = (id: number): UserEvent => ({
  id, userId, type: "trade.updated", payload: {}, occurredAt: "2026-08-09T00:00:00.000Z",
});

describe("SSE wire contract", () => {
  it("uses the default message channel consumed by EventSource.onmessage", () => {
    const frame = eventFrame({
      id: 42,
      userId: "00000000-0000-4000-8000-000000000001",
      type: "trade.updated",
      payload: { id: "trade-1" },
      occurredAt: "2026-08-09T00:00:00.000Z",
    });
    expect(frame).toContain("id: 42\n");
    expect(frame).toContain('"type":"trade.updated"');
    expect(frame).not.toContain("event: trade.updated");
    expect(frame.endsWith("\n\n")).toBe(true);
  });

  it("closes a revoked session stream and emits no later heartbeat", async () => {
    const validate = vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const heartbeat = vi.fn();
    const close = vi.fn();
    const monitor = createSessionHeartbeat({ intervalMs: 60_000, validate, heartbeat, close });

    await monitor.runNow();
    expect(heartbeat).toHaveBeenCalledOnce();
    await monitor.runNow();
    expect(close).toHaveBeenCalledOnce();
    await monitor.runNow();
    expect(validate).toHaveBeenCalledTimes(2);
    expect(heartbeat).toHaveBeenCalledOnce();
    monitor.stop();
  });

  it("fails a stream closed when session liveness cannot be checked", async () => {
    const close = vi.fn();
    const heartbeat = vi.fn();
    const monitor = createSessionHeartbeat({
      intervalMs: 60_000,
      validate: vi.fn(async () => { throw new Error("database unavailable"); }),
      heartbeat,
      close,
    });
    await monitor.runNow();
    expect(close).toHaveBeenCalledOnce();
    expect(heartbeat).not.toHaveBeenCalled();
    monitor.stop();
  });

  it("subscribes before replay, pages missed events and preserves in-flight events once", async () => {
    const app = Fastify();
    const live = new EventEmitter();
    const replay = vi.fn(async (_userId: string, cursor: number) => {
      expect(live.listenerCount("trade")).toBe(1);
      if (cursor === 1) {
        live.emit("trade", tradeEvent(2));
        live.emit("trade", tradeEvent(503));
        return Array.from({ length: 500 }, (_, index) => tradeEvent(index + 2));
      }
      expect(cursor).toBe(501);
      return [tradeEvent(502)];
    });
    app.decorate("authenticate", async (request) => { request.auth = { user: { id: userId }, sessionId: "session" } as typeof request.auth; });
    app.decorate("config", { sseHeartbeatMs: 60_000 } as typeof app.config);
    app.decorate("events", {
      replay,
      subscribe: (_userId: string, listener: (event: UserEvent) => void) => {
        live.on("trade", listener);
        return () => live.off("trade", listener);
      },
      subscribeReset: (listener: () => void) => {
        live.on("reset", listener);
        return () => live.off("reset", listener);
      },
    } as unknown as typeof app.events);
    await registerEventRoutes(app);
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const abort = new AbortController();
    try {
      const response = await fetch(`${address}/api/events`, { headers: { "last-event-id": "1" }, signal: abort.signal });
      expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
      const stream = response.body!.getReader();
      const decoder = new TextDecoder();
      let frames = "";
      while (!frames.includes("event: ready")) {
        const chunk = await stream.read();
        if (chunk.done) throw new Error("Stream ended before replay was complete");
        frames += decoder.decode(chunk.value, { stream: true });
      }
      expect([...frames.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1])))
        .toEqual(Array.from({ length: 502 }, (_, index) => index + 2));
      expect(replay.mock.calls.map(call => call[1])).toEqual([1, 501]);

      live.emit("trade", tradeEvent(505));
      live.emit("trade", tradeEvent(504));
      live.emit("trade", tradeEvent(503));
      live.emit("reset");
      let tail = "";
      for (;;) {
        const chunk = await stream.read();
        if (chunk.done) break;
        tail += decoder.decode(chunk.value, { stream: true });
      }
      expect([...tail.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1]))).toEqual([505, 505]);
      expect([...tail.matchAll(/^data: (.+)$/gm)].map(match => JSON.parse(match[1]!).id)).toEqual([505, 504]);
      expect(live.listenerCount("trade")).toBe(0);
      expect(live.listenerCount("reset")).toBe(0);
    } finally {
      abort.abort();
      await app.close();
    }
  });

  it("resets browser streams on a failed notification lookup and again after LISTEN recovers", async () => {
    vi.useFakeTimers();
    const makeClient = () => Object.assign(new EventEmitter(), {
      query: vi.fn(async () => ({ rows: [] })), release: vi.fn(),
    });
    const first = makeClient(), second = makeClient();
    const database = {
      connect: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second),
      query: vi.fn().mockRejectedValueOnce(new Error("Notification lookup failed")),
    } as unknown as Database;
    const bus = new PostgresEventBus(database);
    try {
      await bus.start();
      const reset = vi.fn();
      bus.subscribeReset(reset);
      first.emit("notification", { channel: "edgebook_events", payload: "42" });
      await vi.advanceTimersByTimeAsync(0);
      expect(reset).toHaveBeenCalledTimes(1);
      expect(first.release).toHaveBeenCalledWith(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(second.query).toHaveBeenCalledWith("LISTEN edgebook_events");
      expect(reset).toHaveBeenCalledTimes(2);
    } finally {
      await bus.stop();
      vi.useRealTimers();
    }
  });
});
