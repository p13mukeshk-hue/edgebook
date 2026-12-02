import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { loadConfig, type AppConfig } from "../config.js";
import { createDatabase, type Database } from "../db/database.js";
import { IST_OFFSET } from "./projection.js";
import { runZerodhaSync } from "./sync.js";

export async function pollZerodha(database: Database, config: AppConfig, now = new Date()): Promise<void> {
  await database.query(`
    WITH expired AS (
      UPDATE broker_connections SET connected=false,access_token_ciphertext=NULL,
        disconnected_at=now(),disconnect_reason='session_expired',
        provider_metadata=provider_metadata || jsonb_build_object(
          'lastErrorCode','ZERODHA_SESSION_EXPIRED','lastErrorMessage','Kite authorization expired. Reconnect Zerodha in Edgebook.'
        )
      WHERE provider='zerodha' AND connected=true AND token_expires_at <= now()
        AND provider_metadata @> '{"zerodhaKite":true}'::jsonb
      RETURNING id,user_id
    ), events AS (
      INSERT INTO user_events (user_id,event_type,payload)
      SELECT user_id,'zerodha.status',jsonb_build_object('connectionId',id) FROM expired RETURNING id
    ) SELECT pg_notify('edgebook_events',id::text) FROM events`);

  // Kite may still return yesterday's tradebook between midnight and the daily
  // token reset. Do not label those fills or holdings as today's trading session.
  const hourIndia = new Date(now.getTime() + IST_OFFSET).getUTCHours();
  if (hourIndia < 6) return;
  const due = await database.query<{ id: string }>(`
    SELECT bc.id FROM broker_connections bc JOIN accounts a ON a.id=bc.mapped_account_id AND a.user_id=bc.user_id
      JOIN users u ON u.id=bc.user_id AND u.disabled_at IS NULL
    WHERE bc.provider='zerodha' AND bc.connected=true AND bc.token_expires_at > now()
      AND bc.provider_metadata @> '{"zerodhaKite":true}'::jsonb
      AND bc.access_token_ciphertext IS NOT NULL AND bc.refresh_token_ciphertext IS NOT NULL
      AND a.currency_code='INR' AND a.archived_at IS NULL
      AND (
        (bc.provider_metadata->>'lastAttemptAt')::timestamptz IS NULL
        OR (bc.provider_metadata->>'lastAttemptAt')::timestamptz <= now()-make_interval(secs=>$1::integer)
        OR (bc.provider_metadata->>'syncRequestedAt')::timestamptz > (bc.provider_metadata->>'lastAttemptAt')::timestamptz
      )
    ORDER BY (bc.provider_metadata->>'lastAttemptAt')::timestamptz NULLS FIRST,bc.id LIMIT 16`, [config.zerodha.syncIntervalSeconds]);
  for (const { id } of due.rows) {
    try {
      await runZerodhaSync(database, config, id);
    } catch {
      // No provider payloads or credentials in logs.
      console.warn("Zerodha sync could not persist status or connect to the database");
    }
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.zerodha.enabled) return;
  const database = createDatabase(config);
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  try {
    while (!controller.signal.aborted) {
      try {
        await pollZerodha(database, config);
      } catch {
        console.warn("The Zerodha sync scheduler could not complete this cycle");
      }
      await delay(5_000, undefined, { signal: controller.signal }).catch(() => undefined);
    }
  } finally {
    await database.end();
  }
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(path.resolve(invokedPath)).href) {
  main().catch(() => {
    console.error("The Zerodha sync worker stopped");
    process.exitCode = 1;
  });
}
