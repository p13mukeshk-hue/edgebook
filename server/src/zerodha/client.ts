import { createHash } from "node:crypto";
import { z } from "zod";
import type { ZerodhaConfig } from "../config.js";

export const zerodhaCredentialsSchema = z.object({
  apiKey: z.string().trim().regex(/^[A-Za-z0-9_-]{8,128}$/),
  apiSecret: z.string().trim().regex(/^[A-Za-z0-9_-]{8,256}$/),
}).strict();
export type ZerodhaCredentials = z.infer<typeof zerodhaCredentialsSchema>;

export function zerodhaTokenAad(id: string, kind: "access" | "credentials"): string {
  return `edgebook:zerodha:connection:${id}:${kind}`;
}

export function kiteAuthorizationUrl(apiKey: string, state: string): string {
  const url = new URL("https://kite.zerodha.com/connect/login");
  url.searchParams.set("v", "3");
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("redirect_params", new URLSearchParams({ state }).toString());
  return url.toString();
}

export class KiteApiError extends Error {
  readonly sessionExpired: boolean;

  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "KiteApiError";
    this.sessionExpired = code === "ZERODHA_SESSION_EXPIRED";
  }
}

const identifier = z.union([
  z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  z.number().int().nonnegative().safe().transform(String),
]);
const instrument = z.object({
  exchange: z.string().regex(/^[A-Z0-9]{1,16}$/),
  tradingsymbol: z.string().trim().min(1).max(128),
  product: z.string().regex(/^[A-Z0-9]{1,16}$/),
});
const tradeSide = z.enum(["BUY", "SELL"]);
const nonnegative = z.number().finite().nonnegative();
const count = z.number().int().safe();
const fillSchema = instrument.extend({
  trade_id: identifier,
  order_id: identifier,
  exchange_order_id: identifier.nullish(),
  instrument_token: identifier,
  transaction_type: tradeSide,
  average_price: nonnegative,
  quantity: count.positive().optional(),
  filled: count.positive().optional(),
  fill_timestamp: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/),
}).refine((row) => (row.quantity !== undefined || row.filled !== undefined)
  && (row.quantity === undefined || row.filled === undefined || row.quantity === row.filled));
const positionSchema = instrument.extend({
  instrument_token: identifier,
  quantity: count,
  overnight_quantity: count,
  multiplier: count.positive(),
  day_buy_quantity: count.nonnegative(),
  day_sell_quantity: count.nonnegative(),
});
const orderSchema = instrument.extend({
  order_id: identifier,
  transaction_type: tradeSide,
  variety: z.string().regex(/^[a-z_]{1,30}$/),
  order_type: z.string().regex(/^[A-Z-]{1,20}$/),
  filled_quantity: count.nonnegative(),
  average_price: nonnegative,
});
const chargeSchema = z.object({
  exchange: instrument.shape.exchange,
  tradingsymbol: instrument.shape.tradingsymbol,
  transaction_type: tradeSide,
  product: instrument.shape.product,
  variety: orderSchema.shape.variety,
  order_type: orderSchema.shape.order_type,
  quantity: count.positive(),
  price: nonnegative,
  charges: z.object({
    total: nonnegative,
    brokerage: nonnegative,
    transaction_tax: nonnegative,
    stamp_duty: nonnegative,
    exchange_turnover_charge: nonnegative,
    sebi_turnover_charge: nonnegative,
    gst: z.object({ total: nonnegative }),
  }),
});
const sessionSchema = z.object({
  user_id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  access_token: z.string().regex(/^[A-Za-z0-9_-]{8,512}$/),
  api_key: z.string().optional(),
  broker: z.literal("ZERODHA"),
});

export type KiteFill = {
  tradeId: string;
  orderId: string;
  exchangeOrderId: string | null;
  exchange: string;
  symbol: string;
  instrumentToken: string;
  side: "BUY" | "SELL";
  product: string;
  price: number;
  quantity: number;
  filledAt: Date;
};

export type KitePosition = {
  exchange: string;
  symbol: string;
  instrumentToken: string;
  product: string;
  quantity: number;
  overnightQuantity: number;
  multiplier: number;
  dayBuyQuantity: number;
  daySellQuantity: number;
};

export type KiteOrder = {
  orderId: string;
  exchange: string;
  symbol: string;
  side: "BUY" | "SELL";
  product: string;
  variety: string;
  orderType: string;
  filledQuantity: number;
  averagePrice: number;
};

export type KiteCharges = {
  total: number;
  brokerage: number;
  transactionTax: number;
  stampDuty: number;
  exchangeTurnoverCharge: number;
  sebiTurnoverCharge: number;
  gst: number;
};

export function kiteSessionExpiry(now: Date): Date {
  const india = new Date(now.getTime() + 330 * 60_000);
  return new Date(Date.UTC(india.getUTCFullYear(), india.getUTCMonth(), india.getUTCDate() + 1, 0, 30));
}

function malformed(): never {
  throw new KiteApiError("ZERODHA_RESPONSE_INVALID", "Kite returned an unexpected response; sync will retry");
}

function fillTime(input: string): Date {
  const parsed = new Date(`${input.replace(" ", "T")}+05:30`);
  if (!Number.isFinite(parsed.getTime())) return malformed();
  const india = new Date(parsed.getTime() + 330 * 60_000);
  if (india.toISOString().slice(0, 19).replace("T", " ") !== input.slice(0, 19)) return malformed();
  return parsed;
}

/** Account reads plus a token exchange and a non-trading charge calculation. */
export class KiteReadClient {
  constructor(
    private readonly config: ZerodhaConfig,
    private readonly apiKey: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async exchangeToken(requestToken: string, apiSecret: string): Promise<{ accountId: string; accessToken: string }> {
    const checksum = createHash("sha256").update(this.apiKey + requestToken + apiSecret).digest("hex");
    const session = await this.request("/session/token", sessionSchema, null, new URLSearchParams({
      api_key: this.apiKey,
      request_token: requestToken,
      checksum,
    }));
    if (session.api_key !== undefined && session.api_key !== this.apiKey) return malformed();
    return { accountId: session.user_id, accessToken: session.access_token };
  }

  async getTrades(accessToken: string): Promise<KiteFill[]> {
    const rows = await this.request("/trades", z.array(fillSchema).max(50_000), accessToken);
    return rows.map((row) => ({
      tradeId: row.trade_id,
      orderId: row.order_id,
      exchangeOrderId: row.exchange_order_id ?? null,
      exchange: row.exchange,
      symbol: row.tradingsymbol,
      instrumentToken: row.instrument_token,
      side: row.transaction_type,
      product: row.product,
      price: row.average_price,
      quantity: row.quantity ?? row.filled!,
      filledAt: fillTime(row.fill_timestamp),
    }));
  }

  async getPositions(accessToken: string): Promise<KitePosition[]> {
    const data = await this.request("/portfolio/positions", z.object({ net: z.array(positionSchema).max(50_000) }), accessToken);
    return data.net.map((row) => ({
      exchange: row.exchange,
      symbol: row.tradingsymbol,
      instrumentToken: row.instrument_token,
      product: row.product,
      quantity: row.quantity,
      overnightQuantity: row.overnight_quantity,
      multiplier: row.multiplier,
      dayBuyQuantity: row.day_buy_quantity,
      daySellQuantity: row.day_sell_quantity,
    }));
  }

  async getOrders(accessToken: string): Promise<KiteOrder[]> {
    const rows = await this.request("/orders", z.array(orderSchema).max(50_000), accessToken);
    return rows.filter((row) => row.filled_quantity > 0 && row.average_price > 0).map((row) => ({
      orderId: row.order_id,
      exchange: row.exchange,
      symbol: row.tradingsymbol,
      side: row.transaction_type,
      product: row.product,
      variety: row.variety,
      orderType: row.order_type,
      filledQuantity: row.filled_quantity,
      averagePrice: row.average_price,
    }));
  }

  async estimateCharges(accessToken: string, orders: readonly KiteOrder[]): Promise<Map<string, KiteCharges>> {
    const result = new Map<string, KiteCharges>();
    // The virtual contract note response omits order IDs. Group only uniquely
    // identifiable orders in a request, leaving ambiguous fees unavailable.
    const match = (order: Omit<KiteOrder, "orderId">) => JSON.stringify([
      order.exchange, order.symbol, order.side, order.product, order.variety,
      order.orderType, order.filledQuantity, order.averagePrice,
    ]);
    const groups = new Map<string, KiteOrder | null>();
    for (const order of orders) {
      const key = match(order);
      groups.set(key, groups.has(key) ? null : order);
    }
    const unambiguous = [...groups.values()].filter((order): order is KiteOrder => order !== null);
    for (let offset = 0; offset < unambiguous.length; offset += 500) {
      const batch = unambiguous.slice(offset, offset + 500);
      const body = JSON.stringify(batch.map((order) => ({
        order_id: order.orderId,
        exchange: order.exchange,
        tradingsymbol: order.symbol,
        transaction_type: order.side,
        product: order.product,
        variety: order.variety,
        order_type: order.orderType,
        quantity: order.filledQuantity,
        average_price: order.averagePrice,
      })));
      const rows = await this.request("/charges/orders", z.array(chargeSchema).max(500), accessToken, body);
      const quotes = new Map<string, z.infer<typeof chargeSchema>["charges"] | null>();
      for (const row of rows) {
        const key = match({
          exchange: row.exchange,
          symbol: row.tradingsymbol,
          side: row.transaction_type,
          product: row.product,
          variety: row.variety,
          orderType: row.order_type,
          filledQuantity: row.quantity,
          averagePrice: row.price,
        });
        quotes.set(key, quotes.has(key) ? null : row.charges);
      }
      for (const order of batch) {
        const charges = quotes.get(match(order));
        if (!charges) continue;
        result.set(order.orderId, {
          total: charges.total,
          brokerage: charges.brokerage,
          transactionTax: charges.transaction_tax,
          stampDuty: charges.stamp_duty,
          exchangeTurnoverCharge: charges.exchange_turnover_charge,
          sebiTurnoverCharge: charges.sebi_turnover_charge,
          gst: charges.gst.total,
        });
      }
    }
    return result;
  }

  private async request<T>(
    path: "/session/token" | "/trades" | "/portfolio/positions" | "/orders" | "/charges/orders",
    schema: z.ZodType<T>,
    accessToken: string | null,
    body?: URLSearchParams | string,
  ): Promise<T> {
    const headers: Record<string, string> = { "X-Kite-Version": "3", Accept: "application/json" };
    if (accessToken !== null) headers.Authorization = `token ${this.apiKey}:${accessToken}`;
    if (typeof body === "string") headers["Content-Type"] = "application/json";
    let response: Response;
    let payload: unknown;
    try {
      response = await this.fetcher(`https://api.kite.trade${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: "error",
        signal: AbortSignal.timeout(this.config.requestTimeoutMs),
      });
      payload = await response.json().catch(() => null);
    } catch {
      throw new KiteApiError("ZERODHA_UNAVAILABLE", "Kite is temporarily unavailable; sync will retry");
    }
    const envelope = z.object({ status: z.string(), error_type: z.string().optional(), data: z.unknown().optional() }).safeParse(payload);
    if (response.status === 429) throw new KiteApiError("ZERODHA_RATE_LIMITED", "Kite rate limited the connection; sync will retry");
    if (!response.ok || !envelope.success || envelope.data.status !== "success") {
      if (accessToken !== null && (response.status === 401 || (envelope.success && envelope.data.error_type === "TokenException"))) {
        throw new KiteApiError("ZERODHA_SESSION_EXPIRED", "Sign in to Kite again to resume syncing");
      }
      if (response.status >= 500) throw new KiteApiError("ZERODHA_UNAVAILABLE", "Kite is temporarily unavailable; sync will retry");
      throw new KiteApiError("ZERODHA_REQUEST_REJECTED", "Kite rejected the request; check the Kite app configuration");
    }
    const data = schema.safeParse(envelope.data.data);
    if (!data.success) return malformed();
    return data.data;
  }
}
