import type { FastifyInstance } from "fastify";
import type { UserEvent } from "../../events/event-bus.js";

export function eventFrame(event: UserEvent, cursor = event.id): string {
  // The browser adapter consumes EventSource.onmessage. Keep every business
  // event on the default message channel and carry its type in the JSON body.
  return `id: ${cursor}\ndata: ${JSON.stringify(event)}\n\n`;
}

type SessionHeartbeatOptions = {
  intervalMs: number;
  validate: () => Promise<boolean>;
  heartbeat: () => void;
  close: () => void;
};

export function createSessionHeartbeat(options: SessionHeartbeatOptions): {
  stop: () => void;
  runNow: () => Promise<void>;
} {
  let stopped = false;
  let checking = false;
  let timer: NodeJS.Timeout | null = null;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
  };
  const runNow = async (): Promise<void> => {
    if (stopped || checking) return;
    checking = true;
    try {
      if (!await options.validate()) {
        stop();
        options.close();
        return;
      }
      if (!stopped) options.heartbeat();
    } catch {
      // A stream whose session cannot be verified must fail closed. EventSource
      // can reconnect and pass through the ordinary authentication guard once
      // the database is healthy again.
      stop();
      options.close();
    } finally {
      checking = false;
    }
  };

  timer = setInterval(() => { void runNow(); }, options.intervalMs);
  timer.unref();
  return { stop, runNow };
}

export async function registerEventRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/events", { preHandler: [app.authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const rawLastId = request.headers["last-event-id"];
    const lastIdValue = Array.isArray(rawLastId) ? rawLastId[0] : rawLastId;
    const parsedCursor = lastIdValue && /^\d+$/.test(lastIdValue) ? Number(lastIdValue) : 0;
    const lastId = Number.isSafeInteger(parsedCursor) ? parsedCursor : 0;

    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "private, no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    let cleaned = false;
    let heartbeat: ReturnType<typeof createSessionHeartbeat> | null = null;
    let unsubscribe = () => {};
    let unsubscribeReset: (() => void) | undefined;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      heartbeat?.stop();
      unsubscribe();
      unsubscribeReset?.();
    };
    const isOpen = (): boolean => !cleaned && !reply.raw.destroyed && !reply.raw.writableEnded;
    const close = (): void => {
      const open = isOpen();
      cleanup();
      if (open) reply.raw.end();
    };
    reply.raw.once("close", cleanup);
    reply.raw.once("error", cleanup);

    const replayPageSize = 500;
    let replaying = lastId > 0;
    let cursor = lastId;
    const buffered = new Map<number, UserEvent>();
    const sent = new Set<number>();
    const send = (event: UserEvent): void => {
      if (!isOpen() || sent.has(event.id)) return;
      sent.add(event.id);
      if (sent.size > replayPageSize * 2) {
        const oldest = sent.values().next().value;
        if (oldest !== undefined) sent.delete(oldest);
      }
      // IDs can be reserved before commit. Deliver a late lower ID without
      // moving the browser's reconnect cursor backwards.
      cursor = Math.max(cursor, event.id);
      reply.raw.write(eventFrame(event, cursor));
    };
    unsubscribe = app.events.subscribe(auth.user.id, (event) => {
      if (!isOpen()) return;
      if (!replaying) send(event);
      else if (buffered.size >= replayPageSize * 2 && !buffered.has(event.id)) close();
      else buffered.set(event.id, event);
    });
    unsubscribeReset = app.events.subscribeReset?.(close);
    heartbeat = createSessionHeartbeat({
      intervalMs: app.config.sseHeartbeatMs,
      validate: () => app.isSessionActive(auth.sessionId, auth.user.id),
      heartbeat: () => {
        if (isOpen()) reply.raw.write(`: heartbeat ${Date.now()}\n\n`);
      },
      close,
    });

    try {
      if (replaying) {
        let afterId = lastId;
        while (isOpen()) {
          const page = await app.events.replay(auth.user.id, afterId, replayPageSize);
          if (!isOpen()) return;
          for (const event of page) {
            buffered.delete(event.id);
            send(event);
          }
          const last = page.at(-1)?.id ?? afterId;
          if (page.length < replayPageSize || last <= afterId) break;
          afterId = last;
        }
        for (const event of [...buffered.values()].sort((a, b) => a.id - b.id)) send(event);
        buffered.clear();
        replaying = false;
      }
      if (isOpen()) reply.raw.write('event: ready\ndata: {"connected":true}\n\n');
    } catch {
      // Preserve the browser's delivered cursor and retry through normal auth.
      close();
    }
  });
}
