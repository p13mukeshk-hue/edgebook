import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { AppConfig } from "../config.js";
import { AesGcmTokenCipher } from "../ctrader/crypto.js";
import type { Database } from "../db/database.js";
import { KiteApiError, KiteReadClient, zerodhaCredentialsSchema, zerodhaTokenAad, type KiteFill, type KitePosition } from "./client.js";
import { kiteExecutionKey, kiteInstrumentClassification, kitePositionKey, kiteTradeDate, projectZerodhaPosition, type KiteChargeQuote, type KiteOpeningSeed, type KiteProjectedTrade } from "./projection.js";

type Connection = {
  id: string;
  user_id: string;
  mapped_account_id: string;
  legacy_mapped_account_id: string | null;
  access_token_ciphertext: string;
  refresh_token_ciphertext: string;
  token_expires_at: Date;
};

type StoredFill = Omit<KiteFill, "filledAt"> & { filledAt: string };
type PersistedFill = { execution_id: string; position_key: string; payload: StoredFill };
type SnapshotResult = { changedTrades: number; importedFills: number; positionsAwaitingReview: number };
const EMPTY_RESULT: SnapshotResult = { changedTrades: 0, importedFills: 0, positionsAwaitingReview: 0 };

class SnapshotError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

async function persistEvent(db: PoolClient, userId: string, type: string, payload: object): Promise<void> {
  await db.query(`
    WITH event AS (
      INSERT INTO user_events (user_id, event_type, payload)
      VALUES ($1, $2, $3::jsonb) RETURNING id
    ) SELECT pg_notify('edgebook_events', id::text) FROM event`, [userId, type, JSON.stringify(payload)]);
}

function serializeFills(fills: readonly KiteFill[]): PersistedFill[] {
  const unique = new Map<string, PersistedFill>();
  for (const fill of fills) {
    const execution_id = kiteExecutionKey(fill);
    const next = { execution_id, position_key: kitePositionKey(fill), payload: { ...fill, filledAt: fill.filledAt.toISOString() } };
    const previous = unique.get(execution_id);
    if (previous && JSON.stringify(previous) !== JSON.stringify(next)) {
      throw new SnapshotError("ZERODHA_FILL_CONFLICT", "Kite returned conflicting details for an execution. Trade data requires review.");
    }
    unique.set(execution_id, next);
  }
  return [...unique.values()];
}

async function persistFills(db: PoolClient, connection: Connection, rows: readonly PersistedFill[]): Promise<number> {
  if (!rows.length) return 0;
  const payload = JSON.stringify(rows.map(row => ({ ...row, row_id: randomUUID() })));
  const source = `jsonb_to_recordset($3::jsonb) AS incoming(row_id uuid, execution_id text, position_key text, payload jsonb)`;
  const previous = await db.query(`
    SELECT 1 FROM ${source} JOIN trade_executions existing ON (
      existing.user_id = $1 AND existing.broker_connection_id = $2 AND existing.external_execution_id = incoming.execution_id
    ) WHERE existing.raw_payload IS DISTINCT FROM incoming.payload LIMIT 1`, [connection.user_id, connection.id, payload]);
  if (previous.rowCount) throw new SnapshotError("ZERODHA_FILL_CONFLICT", "A previously imported Kite execution changed. Trade data requires review.");
  const result = await db.query(`
    INSERT INTO trade_executions (
      id, user_id, broker_connection_id, external_execution_id, external_position_id,
      external_order_id, external_symbol_id, side, quantity, price, currency_code, executed_at, raw_payload
    ) SELECT row_id, $1, $2, execution_id, position_key, payload->>'orderId', payload->>'instrumentToken',
        payload->>'side', (payload->>'quantity')::numeric, (payload->>'price')::numeric,
        'INR', (payload->>'filledAt')::timestamptz, payload
      FROM ${source}
      ON CONFLICT (broker_connection_id, external_execution_id) DO NOTHING`, [connection.user_id, connection.id, payload]);
  return result.rowCount ?? 0;
}

function positionSeed(position: KitePosition, fills: readonly KiteFill[], tradeDate: string, verifiedThrough: Date): KiteOpeningSeed | null {
  const buyQty = fills.reduce((sum, fill) => sum + (fill.side === "BUY" ? fill.quantity : 0), 0);
  const sellQty = fills.reduce((sum, fill) => sum + (fill.side === "SELL" ? fill.quantity : 0), 0);
  const openingQuantity = position.quantity - buyQty + sellQty;
  if (position.dayBuyQuantity !== buyQty || position.daySellQuantity !== sellQty || position.overnightQuantity !== openingQuantity
      || !Number.isSafeInteger(openingQuantity) || !Number.isFinite(position.multiplier) || position.multiplier <= 0) {
    return null;
  }
  return { tradeDate, openingQuantity, multiplier: position.multiplier, verifiedThrough };
}

async function upsertTrade(db: PoolClient, connection: Connection, trade: KiteProjectedTrade): Promise<number> {
  const payload = JSON.stringify(trade.brokerData);
  const { asset, optionType, instrument } = kiteInstrumentClassification(trade.exchange, trade.symbol);
  const result = await db.query(`
    INSERT INTO trades (
      id, user_id, account_id, broker_connection_id, source_system, ingestion_method,
      external_trade_key, symbol, asset, exchange, product, direction, entry_price,
      exit_price, quantity, is_open, trade_date, entry_at, exit_at, broker_data,
      legacy_account_id, instrument, option_type, legacy_entry_time, legacy_exit_time
    ) SELECT $1,$2,$3,$4,'zerodha','api',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,
        $19,$20,$21,($16::timestamptz AT TIME ZONE 'Asia/Kolkata')::time,($17::timestamptz AT TIME ZONE 'Asia/Kolkata')::time
      WHERE NOT EXISTS (SELECT 1 FROM zerodha_trade_tombstones
        WHERE user_id=$2 AND broker_connection_id=$4 AND external_trade_key=$5)
    ON CONFLICT (broker_connection_id, external_trade_key)
      WHERE broker_connection_id IS NOT NULL AND external_trade_key IS NOT NULL
    DO UPDATE SET
      account_id=EXCLUDED.account_id, legacy_account_id=EXCLUDED.legacy_account_id,
      asset=EXCLUDED.asset, instrument=EXCLUDED.instrument, option_type=EXCLUDED.option_type,
      entry_price=EXCLUDED.entry_price, exit_price=EXCLUDED.exit_price,
      quantity=EXCLUDED.quantity, is_open=EXCLUDED.is_open, exit_at=EXCLUDED.exit_at,
      legacy_entry_time=EXCLUDED.legacy_entry_time, legacy_exit_time=EXCLUDED.legacy_exit_time,
      pnl=NULL, broker_data=EXCLUDED.broker_data, row_version=trades.row_version+1
    WHERE trades.user_id=EXCLUDED.user_id AND trades.source_system='zerodha' AND trades.ingestion_method='api'
      AND trades.deleted_at IS NULL AND (
        trades.account_id, trades.legacy_account_id, trades.asset, trades.instrument, trades.option_type, trades.entry_price, trades.exit_price, trades.quantity,
        trades.is_open, trades.exit_at, trades.legacy_entry_time, trades.legacy_exit_time, trades.pnl, trades.broker_data
      ) IS DISTINCT FROM (
        EXCLUDED.account_id, EXCLUDED.legacy_account_id, EXCLUDED.asset, EXCLUDED.instrument, EXCLUDED.option_type, EXCLUDED.entry_price, EXCLUDED.exit_price, EXCLUDED.quantity,
        EXCLUDED.is_open, EXCLUDED.exit_at, EXCLUDED.legacy_entry_time, EXCLUDED.legacy_exit_time, EXCLUDED.pnl, EXCLUDED.broker_data
      )`, [randomUUID(), connection.user_id, connection.mapped_account_id, connection.id, trade.externalKey, trade.symbol,
    asset, trade.exchange, trade.product, trade.direction, trade.entryPrice, trade.exitPrice, trade.quantity,
    trade.isOpen, trade.tradeDate, trade.entryAt, trade.exitAt, payload, connection.legacy_mapped_account_id, instrument, optionType]);
  return result.rowCount ?? 0;
}

async function getCachedCharges(db: PoolClient, connectionId: string, orderIds: readonly string[]): Promise<Map<string, KiteChargeQuote>> {
  if (!orderIds.length) return new Map();
  const rows = await db.query<{ external_order_id: string; raw_payload: KiteChargeQuote }>(`
    SELECT external_order_id, raw_payload FROM broker_orders
    WHERE broker_connection_id=$1 AND status='zerodha_estimated_charges_v1' AND external_order_id=ANY($2::text[])`, [connectionId, orderIds]);
  return new Map(rows.rows.map(row => [row.external_order_id, row.raw_payload]));
}

async function obtainCharges(client: KiteReadClient, db: PoolClient, connection: Connection, token: string, fills: readonly KiteFill[]): Promise<Map<string, KiteChargeQuote>> {
  const totals = new Map<string, { fills: KiteFill[]; quantity: number; filledValue: number }>();
  for (const fill of fills) {
    const total = totals.get(fill.orderId) ?? { fills: [], quantity: 0, filledValue: 0 };
    total.fills.push(fill);
    total.quantity += fill.quantity;
    total.filledValue += fill.price * fill.quantity;
    totals.set(fill.orderId, total);
  }
  const cached = await getCachedCharges(db, connection.id, [...totals.keys()]);
  if ([...totals].every(([id, total]) => cached.get(id)?.quantity === total.quantity)) return new Map();
  try {
    const orders = (await client.getOrders(token)).filter(order => {
      const total = totals.get(order.orderId);
      return total && total.quantity === order.filledQuantity && cached.get(order.orderId)?.quantity !== order.filledQuantity
        && Math.abs(total.filledValue / total.quantity - order.averagePrice) <= 0.01
        && total.fills.every(fill => fill.exchange === order.exchange && fill.symbol === order.symbol
          && fill.side === order.side && fill.product === order.product);
    });
    const estimates = await client.estimateCharges(token, orders);
    return new Map(orders.flatMap(order => {
      const charges = estimates.get(order.orderId);
      return charges ? [[order.orderId, { quantity: order.filledQuantity, charges }] as const] : [];
    }));
  } catch (error) {
    if (error instanceof KiteApiError && error.sessionExpired) throw error;
    return new Map();
  }
}

async function persistSnapshot(
  db: PoolClient, connection: Connection, tradeDate: string, verifiedThrough: Date, records: PersistedFill[],
  positions: KitePosition[], estimates: ReadonlyMap<string, KiteChargeQuote>,
): Promise<SnapshotResult> {
  await db.query("BEGIN");
  try {
    // Reject any in-flight result from a session that the user replaced or disconnected.
    const current = await db.query<{ last_sync_at: Date | null; previous_error: string | null; previous_review: string | null }>(`
      SELECT last_sync_at, provider_metadata->>'lastErrorCode' AS previous_error,
        provider_metadata->>'positionsAwaitingReview' AS previous_review FROM broker_connections
      WHERE id=$1 AND user_id=$2 AND provider='zerodha' AND connected=true AND access_token_ciphertext=$3
        AND mapped_account_id=$4 AND token_expires_at > now()
        AND EXISTS (SELECT 1 FROM users WHERE id=$2 AND disabled_at IS NULL)
      FOR UPDATE`, [connection.id, connection.user_id, connection.access_token_ciphertext, connection.mapped_account_id]);
    if (!current.rows[0]) { await db.query("ROLLBACK"); return EMPTY_RESULT; }

    const importedFills = await persistFills(db, connection, records);
    for (const [orderId, quote] of estimates) {
      await db.query(`INSERT INTO broker_orders (id,user_id,broker_connection_id,external_order_id,status,raw_payload)
        VALUES ($1,$2,$3,$4,'zerodha_estimated_charges_v1',$5::jsonb)
        ON CONFLICT (broker_connection_id,external_order_id) DO UPDATE
        SET status=EXCLUDED.status,raw_payload=EXCLUDED.raw_payload,synced_at=now()
        WHERE broker_orders.user_id=EXCLUDED.user_id`, [randomUUID(),connection.user_id,connection.id,orderId,JSON.stringify(quote)]);
    }

    const openRows = await db.query<{ position_key: string }>(`
      SELECT DISTINCT broker_data->>'positionKey' AS position_key FROM trades
      WHERE user_id=$1 AND broker_connection_id=$2 AND source_system='zerodha'
        AND ingestion_method='api' AND is_open=true AND broker_data ? 'positionKey'`, [connection.user_id, connection.id]);
    const scopes = new Set([...records.map(row => row.position_key), ...openRows.rows.map(row => row.position_key)]);
    const byPosition = new Map(positions.map(position => [kitePositionKey(position), position]));
    for (const [positionKey, position] of byPosition) if (position.quantity !== 0) scopes.add(positionKey);

    const unresolved = new Set<string>();
    if (new Set(positions.map(kitePositionKey)).size !== positions.length) {
      throw new SnapshotError("ZERODHA_POSITION_CONFLICT", "Kite returned duplicate position identities. Edgebook will retry.");
    }
    let changedTrades = 0;
    for (const scope of scopes) {
      const stored = await db.query<{ raw_payload: StoredFill }>(`
        SELECT raw_payload FROM trade_executions
        WHERE user_id=$1 AND broker_connection_id=$2 AND external_position_id=$3`, [connection.user_id, connection.id, scope]);
      const fills = stored.rows.map(row => ({ ...row.raw_payload, filledAt: new Date(row.raw_payload.filledAt) }));
      const currentFills = fills.filter(fill => kiteTradeDate(fill.filledAt) === tradeDate);
      const seeds = await db.query<{ trade_date: string; opening_quantity: string; multiplier: string; verified_through: Date }>(`
        SELECT trade_date::text, opening_quantity, multiplier, verified_through FROM zerodha_position_seeds
        WHERE user_id=$1 AND broker_connection_id=$2 AND position_key=$3 ORDER BY trade_date`, [connection.user_id, connection.id, scope]);
      const priorSeeds = seeds.rows.map(seed => ({ tradeDate: seed.trade_date, openingQuantity: Number(seed.opening_quantity), multiplier: Number(seed.multiplier), verifiedThrough: seed.verified_through }));
      const position = byPosition.get(scope);
      // With no day fills, an absent derivatives scope is flat (e.g. expiration).
      // Without an observed exit we mark its older position outcome as unknown.
      const multiplier = priorSeeds.at(-1)?.multiplier;
      const nextSeed = position ? positionSeed(position, currentFills, tradeDate, verifiedThrough)
        : currentFills.length === 0 && multiplier ? { tradeDate, openingQuantity: 0, multiplier, verifiedThrough } : null;
      const existingSeed = priorSeeds.find(seed => seed.tradeDate === tradeDate);
      if (!nextSeed || (existingSeed && (existingSeed.openingQuantity !== nextSeed.openingQuantity || existingSeed.multiplier !== nextSeed.multiplier))) {
        unresolved.add(scope);
        continue;
      }
      if (!existingSeed) {
        await db.query(`INSERT INTO zerodha_position_seeds (user_id,broker_connection_id,position_key,trade_date,opening_quantity,multiplier,verified_through)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [connection.user_id,connection.id,scope,tradeDate,nextSeed.openingQuantity,nextSeed.multiplier,verifiedThrough]);
        priorSeeds.push(nextSeed);
      } else if (verifiedThrough > existingSeed.verifiedThrough && position && position.quantity !== 0) {
        await db.query(`UPDATE zerodha_position_seeds SET verified_through=$4
          WHERE broker_connection_id=$1 AND position_key=$2 AND trade_date=$3`, [connection.id, scope, tradeDate, verifiedThrough]);
      }
      const charges = await getCachedCharges(db, connection.id, [...new Set(fills.map(fill => fill.orderId))]);
      const projected = projectZerodhaPosition(fills, priorSeeds, charges);
      if (projected.needsReview) unresolved.add(scope);
      for (const trade of projected.trades) changedTrades += await upsertTrade(db, connection, trade);
    }

    const positionsAwaitingReview = unresolved.size;
    await db.query(`UPDATE broker_connections SET last_sync_at=now(),
        sync_cursor=sync_cursor || jsonb_build_object('lastTradeDate',$2::text),
        provider_metadata=(provider_metadata-'lastErrorCode'-'lastErrorMessage') || jsonb_build_object(
          'positionsAwaitingReview',$3::integer, 'fillsSeen',$4::integer
        ) WHERE id=$1`, [connection.id, tradeDate, positionsAwaitingReview, records.length]);
    if (changedTrades) await persistEvent(db, connection.user_id, "trades.changed", { broker: "zerodha", connectionId: connection.id });
    if (!current.rows[0].last_sync_at || current.rows[0].previous_error || Number(current.rows[0].previous_review) !== positionsAwaitingReview) {
      await persistEvent(db, connection.user_id, "zerodha.status", { connectionId: connection.id });
    }
    await db.query("COMMIT");
    return { changedTrades, importedFills, positionsAwaitingReview };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

export async function runZerodhaSync(database: Database, config: AppConfig, connectionId: string): Promise<SnapshotResult> {
  const db = await database.connect();
  const lockId = `edgebook:zerodha:sync:${connectionId}`;
  let acquired = false;
  let session: Connection | undefined;
  try {
    acquired = (await db.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired", [lockId])).rows[0]?.acquired === true;
    if (!acquired) return EMPTY_RESULT;
    const result = await db.query<Connection>(`
      UPDATE broker_connections bc SET provider_metadata=bc.provider_metadata || jsonb_build_object('lastAttemptAt', now())
      FROM accounts a WHERE bc.id=$1 AND bc.provider='zerodha' AND bc.provider_metadata @> '{"zerodhaKite":true}'::jsonb
        AND bc.connected=true AND bc.access_token_ciphertext IS NOT NULL AND bc.refresh_token_ciphertext IS NOT NULL
        AND bc.token_expires_at > now()
        AND a.id=bc.mapped_account_id AND a.user_id=bc.user_id AND a.currency_code='INR' AND a.archived_at IS NULL
        AND EXISTS (SELECT 1 FROM users u WHERE u.id=bc.user_id AND u.disabled_at IS NULL)
      RETURNING bc.id,bc.user_id,bc.mapped_account_id,COALESCE(a.legacy_account_id,bc.legacy_mapped_account_id) AS legacy_mapped_account_id,
        bc.access_token_ciphertext,bc.refresh_token_ciphertext,bc.token_expires_at`, [connectionId]);
    session = result.rows[0];
    if (!session) return EMPTY_RESULT;
    const cipher = AesGcmTokenCipher.fromConfig(config.cTrader);
    const credentials = zerodhaCredentialsSchema.parse(JSON.parse(cipher.decrypt(session.refresh_token_ciphertext, zerodhaTokenAad(connectionId, "credentials"))));
    const token = cipher.decrypt(session.access_token_ciphertext, zerodhaTokenAad(connectionId, "access"));
    const client = new KiteReadClient(config.zerodha, credentials.apiKey);
    const tradeDate = kiteTradeDate(new Date());
    const records = serializeFills(await client.getTrades(token));
    // Ensure a snapshot never rolls yesterday's Kite tradebook into today's seeds.
    if (records.some(row => kiteTradeDate(new Date(row.payload.filledAt)) !== tradeDate)) {
      throw new SnapshotError("ZERODHA_TRADEBOOK_DATE_PENDING", "Kite has not rolled its tradebook to today's session yet. Edgebook will retry.");
    }
    const fills = records.map(row => ({ ...row.payload, filledAt: new Date(row.payload.filledAt) }));
    const verifiedThrough = new Date();
    const positions = await client.getPositions(token);
    const estimates = await obtainCharges(client, db, session, token, fills);
    if (kiteTradeDate(new Date()) !== tradeDate) return EMPTY_RESULT;
    return await persistSnapshot(db, session, tradeDate, verifiedThrough, records, positions, estimates);
  } catch (error) {
    if (!session) throw error;
    const sessionExpired = error instanceof KiteApiError && error.sessionExpired;
    const code = error instanceof SnapshotError || error instanceof KiteApiError ? error.code : "ZERODHA_SYNC_FAILED";
    const message = sessionExpired ? "Kite authorization expired. Reconnect Zerodha in Edgebook."
      : error instanceof SnapshotError ? error.message : "Edgebook could not read or reconcile the Kite tradebook. It will retry automatically.";
    const result = await db.query(`UPDATE broker_connections SET
        connected=CASE WHEN $5 THEN false ELSE connected END,
        access_token_ciphertext=CASE WHEN $5 THEN NULL ELSE access_token_ciphertext END,
        disconnect_reason=CASE WHEN $5 THEN 'session_expired' ELSE disconnect_reason END,
        disconnected_at=CASE WHEN $5 THEN now() ELSE disconnected_at END,
        provider_metadata=provider_metadata || jsonb_build_object('lastErrorCode',$3::text,'lastErrorMessage',$4::text)
      WHERE id=$1 AND access_token_ciphertext=$2 AND connected=true
        AND (provider_metadata->>'lastErrorCode' IS DISTINCT FROM $3 OR $5)`, [connectionId, session.access_token_ciphertext, code, message, sessionExpired]);
    if (result.rowCount) await persistEvent(db, session.user_id, "zerodha.status", { connectionId });
    return EMPTY_RESULT;
  } finally {
    const unlocked = !acquired || await db.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [lockId]).then(() => true, () => false);
    db.release(!unlocked);
  }
}
