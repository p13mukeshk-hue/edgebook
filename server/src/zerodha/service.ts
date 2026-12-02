import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { createOpaqueToken, hashToken } from "../auth/tokens.js";
import type { AppConfig } from "../config.js";
import type { TokenCipher } from "../ctrader/crypto.js";
import { withTransaction, type Database } from "../db/database.js";
import { AppError } from "../lib/errors.js";
import { asIsoString, assertJsonSize } from "../lib/json.js";
import { syncAccountsFromSettings, type AccountQuerySource } from "../modules/accounts/sync.js";
import type { AuthContext } from "../types.js";
import {
  KiteReadClient,
  kiteAuthorizationUrl,
  kiteSessionExpiry,
  zerodhaCredentialsSchema,
  zerodhaTokenAad,
  type ZerodhaCredentials,
} from "./client.js";

type ConnectionRow = {
  id: string;
  external_account_id: string;
  account_label: string | null;
  mapped_account_id: string | null;
  legacy_mapped_account_id: string | null;
  connected: boolean;
  token_expires_at: Date | string | null;
  last_sync_at: Date | string | null;
  configured: boolean;
  last_error_code: string | null;
  last_error_message: string | null;
  last_attempt_at: string | null;
  positions_awaiting_review: unknown;
  fills_seen: unknown;
  last_trade_date: string | null;
};

export type KiteOAuthStart =
  | { connectionId: string }
  | (ZerodhaCredentials & { mappedAccountId?: string | undefined; acknowledgeNoOpenPositionsAtConnect?: boolean | undefined });

const stateMetadata = z.object({
  credentialEnvelope: z.string().min(1),
  connectionId: z.string().uuid().nullable(),
  mappedAccountId: z.string().max(512).nullable(),
  flatAttested: z.boolean(),
});

const callbackStateInvalid = () => new AppError(400, "ZERODHA_STATE_INVALID", "Start the Kite authorization again");
const noConnection = () => new AppError(404, "ZERODHA_CONNECTION_NOT_FOUND", "The Zerodha connection was not found");

function nonnegativeCounter(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export type ZerodhaService = Pick<PostgresZerodhaService, "list" | "start" | "reject" | "complete" | "requestSync" | "disconnect">;

function credentialsFromPlaintext(plaintext: string): ZerodhaCredentials {
  try {
    return zerodhaCredentialsSchema.parse(JSON.parse(plaintext));
  } catch {
    throw new AppError(409, "ZERODHA_CREDENTIALS_INVALID", "Set up your Kite app credentials again");
  }
}

export function zerodhaRedirectUri(publicOrigin: string): string {
  return new URL("/api/auth/zerodha/callback", publicOrigin).toString();
}

export class PostgresZerodhaService {
  constructor(
    private readonly database: Database,
    private readonly config: AppConfig,
    private readonly cipher: TokenCipher,
    private readonly exchangeToken = (credentials: ZerodhaCredentials, token: string) =>
      new KiteReadClient(config.zerodha, credentials.apiKey).exchangeToken(token, credentials.apiSecret),
  ) {}

  async list(userId: string) {
    const result = await this.database.query<ConnectionRow>(
      `SELECT id, external_account_id, account_label, mapped_account_id, legacy_mapped_account_id,
              connected, token_expires_at, last_sync_at, refresh_token_ciphertext IS NOT NULL AS configured,
              provider_metadata->>'lastErrorCode' AS last_error_code,
              provider_metadata->>'lastErrorMessage' AS last_error_message,
              provider_metadata->>'lastAttemptAt' AS last_attempt_at,
              provider_metadata->'positionsAwaitingReview' AS positions_awaiting_review,
              provider_metadata->'fillsSeen' AS fills_seen,
              sync_cursor->>'lastTradeDate' AS last_trade_date
         FROM broker_connections
        WHERE user_id=$1 AND provider='zerodha' AND provider_metadata->>'zerodhaKite'='true'
        ORDER BY created_at, id`,
      [userId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      externalAccountId: row.external_account_id,
      accountLabel: row.account_label,
      mappedAccountId: row.legacy_mapped_account_id ?? row.mapped_account_id,
      connected: row.connected && row.token_expires_at !== null && new Date(row.token_expires_at).getTime() > Date.now(),
      configured: row.configured,
      tokenExpiresAt: asIsoString(row.token_expires_at),
      lastSyncAt: asIsoString(row.last_sync_at),
      lastAttemptAt: row.last_attempt_at,
      positionsAwaitingReview: nonnegativeCounter(row.positions_awaiting_review),
      fillsSeen: nonnegativeCounter(row.fills_seen),
      lastTradeDate: row.last_trade_date,
      lastErrorCode: row.last_error_code,
      lastErrorMessage: row.last_error_message,
    }));
  }

  async start(auth: AuthContext, input: KiteOAuthStart) {
    const id = randomUUID();
    const state = createOpaqueToken();
    const expiresAt = new Date(Date.now() + 10 * 60_000);
    const apiKey = await withTransaction(this.database, async (client) => {
      await this.lockUser(client, auth.user.id);
      let credentials: ZerodhaCredentials;
      let connectionId: string | null = null;
      let mappedAccountId: string | null = null;
      let flatAttested = false;
      if ("connectionId" in input) {
        connectionId = input.connectionId;
        const existing = await client.query<{ refresh_token_ciphertext: string }>(
          `SELECT refresh_token_ciphertext FROM broker_connections
           WHERE id=$1 AND user_id=$2 AND provider='zerodha' AND refresh_token_ciphertext IS NOT NULL
             AND provider_metadata->>'zerodhaKite'='true'`,
          [connectionId, auth.user.id],
        );
        const row = existing.rows[0];
        if (!row) throw noConnection();
        credentials = credentialsFromPlaintext(this.cipher.decrypt(row.refresh_token_ciphertext, zerodhaTokenAad(connectionId, "credentials")));
      } else {
        credentials = { apiKey: input.apiKey, apiSecret: input.apiSecret };
        mappedAccountId = input.mappedAccountId ?? null;
        flatAttested = input.acknowledgeNoOpenPositionsAtConnect === true;
        if (mappedAccountId) await this.requireInrAccount(client, auth.user.id, mappedAccountId);
      }

      // A fresh start supersedes unused states. An in-flight exchange must
      // finish first since Kite only keeps one API token active for a key.
      await client.query(
        "DELETE FROM oauth_transactions WHERE provider='zerodha' AND (expires_at<now() OR (user_id=$1 AND consumed_at IS NULL))",
        [auth.user.id],
      );
      const exchanging = await client.query(
        "SELECT 1 FROM oauth_transactions WHERE provider='zerodha' AND user_id=$1 AND consumed_at IS NOT NULL LIMIT 1",
        [auth.user.id],
      );
      if (exchanging.rows.length) throw new AppError(409, "ZERODHA_AUTHORIZATION_BUSY", "A Kite sign-in is already finishing; try again shortly");
      await client.query(
        `INSERT INTO oauth_transactions (id,user_id,session_id,provider,state_hash,metadata,expires_at)
         VALUES ($1,$2,$3,'zerodha',$4,$5::jsonb,$6)`,
        [id, auth.user.id, auth.sessionId, hashToken(state, this.config.sessionPepper), JSON.stringify({
          connectionId,
          mappedAccountId,
          flatAttested,
          credentialEnvelope: this.cipher.encrypt(JSON.stringify(credentials), `edgebook:zerodha:oauth:${id}`),
        }), expiresAt],
      );
      return credentials.apiKey;
    });
    return { authorizationUrl: kiteAuthorizationUrl(apiKey, state), expiresAt: expiresAt.toISOString() };
  }

  async reject(auth: AuthContext, state: string): Promise<void> {
    await this.database.query(
      `DELETE FROM oauth_transactions WHERE user_id=$1 AND session_id=$2 AND provider='zerodha'
         AND state_hash=$3 AND consumed_at IS NULL`,
      [auth.user.id, auth.sessionId, hashToken(state, this.config.sessionPepper)],
    );
  }

  async complete(auth: AuthContext, state: string, requestToken: string): Promise<{ settingsVersion: number | null }> {
    const claim = await this.database.query<{ id: string; metadata: unknown }>(
      `WITH pending AS (
         SELECT id, metadata FROM oauth_transactions
          WHERE user_id=$1 AND session_id=$2 AND provider='zerodha'
            AND state_hash=$3 AND consumed_at IS NULL AND expires_at>now()
          FOR UPDATE
       )
       UPDATE oauth_transactions AS target
          SET consumed_at=now(), metadata='{}'::jsonb
         FROM pending WHERE target.id=pending.id
       RETURNING target.id, pending.metadata`,
      [auth.user.id, auth.sessionId, hashToken(state, this.config.sessionPepper)],
    );
    const stateRow = claim.rows[0];
    if (!stateRow) throw callbackStateInvalid();
    try {
      const pending = stateMetadata.parse(stateRow.metadata);
      const credentials = credentialsFromPlaintext(this.cipher.decrypt(pending.credentialEnvelope, `edgebook:zerodha:oauth:${stateRow.id}`));
      const clock = new Date();
      const session = await this.exchangeToken(credentials, requestToken);
      const expiry = kiteSessionExpiry(clock);
      return await withTransaction(this.database, async (client) => {
        await this.lockUser(client, auth.user.id);
        const active = await client.query(
          `SELECT 1 FROM oauth_transactions o JOIN sessions s ON s.id=o.session_id AND s.user_id=o.user_id
            WHERE o.id=$1 AND o.user_id=$2 AND o.session_id=$3 AND o.expires_at>now()
              AND s.revoked_at IS NULL AND s.expires_at>now() AND s.idle_expires_at>now()`,
          [stateRow.id, auth.user.id, auth.sessionId],
        );
        if (!active.rows.length) throw callbackStateInvalid();

        const result = await client.query<{
          id: string;
          external_account_id: string;
          mapped_account_id: string | null;
        }>(
          `SELECT id,external_account_id,mapped_account_id FROM broker_connections
            WHERE user_id=$1 AND provider='zerodha' AND provider_environment='live' AND provider_metadata->>'zerodhaKite'='true'
              AND (id=$2::uuid OR ($2::uuid IS NULL AND external_account_id=$3))
            FOR UPDATE`,
          [auth.user.id, pending.connectionId, session.accountId],
        );
        const existing = result.rows[0];
        if (pending.connectionId && existing?.external_account_id !== session.accountId) {
          throw new AppError(409, "ZERODHA_ACCOUNT_MISMATCH", "Sign in to the same Zerodha account that was originally linked");
        }
        if (!existing) {
          const legacy = await client.query(
            `SELECT 1 FROM broker_connections WHERE user_id=$1 AND provider='zerodha'
               AND provider_environment='live' AND external_account_id=$2`,
            [auth.user.id, session.accountId],
          );
          if (legacy.rows.length) {
            throw new AppError(409, "ZERODHA_LEGACY_CONNECTION_CONFLICT", "This Kite account has a legacy connection that needs review");
          }
        }

        const connectionId = existing?.id ?? randomUUID();
        const requestedAccount = pending.mappedAccountId ?? existing?.mapped_account_id;
        let settingsVersion: number | null = null;
        let mappedAccount;
        if (requestedAccount) {
          mappedAccount = await this.requireInrAccount(client, auth.user.id, requestedAccount, true);
          if (existing?.mapped_account_id && existing.mapped_account_id !== mappedAccount.id) {
            throw new AppError(409, "ZERODHA_MAPPING_FIXED", "This connection is already linked to a different Edgebook account");
          }
          const other = await client.query(
            `SELECT 1 FROM broker_connections WHERE user_id=$1 AND mapped_account_id=$2 AND id<>$3
               AND (connected OR provider_metadata->>'zerodhaKite'='true') LIMIT 1`,
            [auth.user.id, mappedAccount.id, connectionId],
          );
          if (other.rows.length) throw new AppError(409, "ZERODHA_ACCOUNT_IN_USE", "Choose an INR account without a broker connection");
        } else {
          const created = await this.createInrAccount(client, auth.user.id, session.accountId, connectionId);
          mappedAccount = created.account;
          settingsVersion = created.settingsVersion;
        }
        const label = `Zerodha (${session.accountId})`;
        const metadata = {
          zerodhaKite: true,
          accountCurrency: "INR",
          syncRequestedAt: new Date().toISOString(),
          ...(pending.flatAttested && !existing ? { flatAtFirstConnectAttested: true } : {}),
        };
        await client.query(
          `INSERT INTO broker_connections (
             id,user_id,provider,provider_environment,external_account_id,account_label,
             mapped_account_id,legacy_mapped_account_id,connected,access_token_ciphertext,
             refresh_token_ciphertext,encryption_key_version,token_expires_at,provider_metadata,connected_at,token_generation
           ) VALUES ($1,$2,'zerodha','live',$3,$4,$5,$6,true,$7,$8,$9,$10,$11::jsonb,now(),1)
           ON CONFLICT (id) DO UPDATE SET
             account_label=EXCLUDED.account_label, mapped_account_id=EXCLUDED.mapped_account_id,
             legacy_mapped_account_id=EXCLUDED.legacy_mapped_account_id,
             connected=true, access_token_ciphertext=EXCLUDED.access_token_ciphertext,
             refresh_token_ciphertext=EXCLUDED.refresh_token_ciphertext,
             encryption_key_version=EXCLUDED.encryption_key_version, token_expires_at=EXCLUDED.token_expires_at,
             connected_at=now(), disconnected_at=NULL, disconnect_reason=NULL,
             token_generation=broker_connections.token_generation+1,
             provider_metadata=(broker_connections.provider_metadata - 'lastErrorCode' - 'lastErrorMessage') || EXCLUDED.provider_metadata`,
          [connectionId, auth.user.id, session.accountId, label, mappedAccount.id, mappedAccount.publicId,
            this.cipher.encrypt(session.accessToken, zerodhaTokenAad(connectionId, "access")),
            this.cipher.encrypt(JSON.stringify(credentials), zerodhaTokenAad(connectionId, "credentials")),
            this.cipher.activeKeyVersion, expiry, JSON.stringify(metadata)],
        );
        return { settingsVersion };
      });
    } finally {
      await this.database.query("DELETE FROM oauth_transactions WHERE id=$1 AND provider='zerodha'", [stateRow.id]).catch(() => undefined);
    }
  }

  async requestSync(userId: string, id: string): Promise<void> {
    const result = await this.database.query(
      `UPDATE broker_connections
          SET provider_metadata=provider_metadata || jsonb_build_object('syncRequestedAt', $3::text)
        WHERE user_id=$1 AND id=$2 AND provider='zerodha' AND provider_metadata->>'zerodhaKite'='true'
          AND connected AND token_expires_at>now()
      RETURNING id`,
      [userId, id, new Date().toISOString()],
    );
    if (!result.rows.length) throw new AppError(409, "ZERODHA_SIGN_IN_REQUIRED", "Sign in to Kite to resume syncing");
  }

  async disconnect(userId: string, id: string): Promise<void> {
    await withTransaction(this.database, async (client) => {
      await this.lockUser(client, userId);
      const result = await client.query(
        `UPDATE broker_connections SET connected=false, disconnected_at=now(), disconnect_reason='user_disconnected',
                 access_token_ciphertext=NULL, refresh_token_ciphertext=NULL, encryption_key_version=NULL,
                 token_generation=token_generation+1, token_expires_at=NULL,
                 provider_metadata=provider_metadata - 'syncRequestedAt' - 'lastErrorCode' - 'lastErrorMessage'
          WHERE user_id=$1 AND id=$2 AND provider='zerodha' AND provider_metadata->>'zerodhaKite'='true'
         RETURNING id`,
        [userId, id],
      );
      if (!result.rows.length) throw noConnection();
      await client.query("DELETE FROM oauth_transactions WHERE provider='zerodha' AND user_id=$1", [userId]);
    });
  }

  private async lockUser(client: PoolClient, userId: string): Promise<void> {
    const result = await client.query("SELECT id FROM users WHERE id=$1 AND disabled_at IS NULL FOR NO KEY UPDATE", [userId]);
    if (!result.rows.length) throw new AppError(401, "SESSION_EXPIRED", "Your Edgebook session is invalid or expired");
  }

  private async requireInrAccount(source: AccountQuerySource, userId: string, publicId: string, lock = false) {
    const result = await source.query<{ id: string; legacy_account_id: string | null }>(
      `SELECT id,legacy_account_id FROM accounts WHERE user_id=$1 AND archived_at IS NULL AND currency_code='INR'
         AND (id::text=$2 OR legacy_account_id=$2)
       ORDER BY (id::text=$2) DESC LIMIT 1 ${lock ? "FOR UPDATE" : ""}`,
      [userId, publicId],
    );
    const row = result.rows[0];
    if (!row) throw new AppError(400, "ZERODHA_ACCOUNT_MAPPING_INVALID", "Choose an active INR account for Zerodha");
    return { id: row.id, publicId: row.legacy_account_id ?? row.id };
  }

  private async createInrAccount(client: PoolClient, userId: string, externalAccountId: string, connectionId: string) {
    const publicId = `zerodha-${connectionId}`;
    await client.query("INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
    const result = await client.query<{ settings: Record<string, unknown> }>(
      "SELECT settings FROM user_settings WHERE user_id=$1 FOR UPDATE",
      [userId],
    );
    const existing = result.rows[0]?.settings;
    if (!existing) throw new Error("Edgebook settings could not be loaded");
    const accounts = existing.accounts ?? [];
    if (!Array.isArray(accounts)) throw new AppError(400, "ZERODHA_ACCOUNT_MAPPING_INVALID", "Edgebook account settings are invalid");
    const settings = {
      ...existing,
      accounts: [...accounts, { id: publicId, name: `Zerodha (${externalAccountId})`, currency: "₹", size: null }],
    };
    assertJsonSize(settings, 768 * 1024);
    const updated = await client.query<{ version: number }>(
      "UPDATE user_settings SET settings=$2::jsonb, version=version+1 WHERE user_id=$1 RETURNING version",
      [userId, JSON.stringify(settings)],
    );
    const mappings = await syncAccountsFromSettings(client, userId, settings);
    const id = mappings.get(publicId);
    const settingsVersion = updated.rows[0]?.version;
    if (!id || settingsVersion === undefined) throw new Error("Edgebook could not create the Zerodha account");
    return { account: { id, publicId }, settingsVersion };
  }
}
