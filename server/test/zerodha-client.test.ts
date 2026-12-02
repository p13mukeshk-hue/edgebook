import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { KiteReadClient, kiteAuthorizationUrl, kiteSessionExpiry, type KiteOrder } from "../src/zerodha/client.js";

const config = { enabled: true, requestTimeoutMs: 1_000, syncIntervalSeconds: 45 };
const apiKey = "test-app-key";
const token = "access-token";
const response = (data: unknown) => Response.json({ status: "success", data });

describe("Zerodha Kite client", () => {
  it("returns the daily IST expiry and attaches opaque state using Kite's redirect parameter", () => {
    expect(kiteSessionExpiry(new Date("2026-12-02T20:00:00Z")).toISOString()).toBe("2026-12-04T00:30:00.000Z");
    expect(kiteSessionExpiry(new Date("2026-12-31T04:00:00Z")).toISOString()).toBe("2027-01-01T00:30:00.000Z");
    const url = new URL(kiteAuthorizationUrl(apiKey, "opaque-state"));
    expect(`${url.origin}${url.pathname}`).toBe("https://kite.zerodha.com/connect/login");
    expect(new URLSearchParams(url.searchParams.get("redirect_params")!).get("state")).toBe("opaque-state");
  });

  it("exchanges a request token with the checksum and never transmits the API secret itself", async () => {
    const secret = "local-test-secret";
    const requestToken = "request-token";
    const fetcher = vi.fn<typeof fetch>(async () => response({ user_id: "AB1234", access_token: token, broker: "ZERODHA", api_key: apiKey }));
    const client = new KiteReadClient(config, apiKey, fetcher);
    await expect(client.exchangeToken(requestToken, secret)).resolves.toEqual({ accountId: "AB1234", accessToken: token });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://api.kite.trade/session/token");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(Object.fromEntries(init!.body as URLSearchParams)).toEqual({
      api_key: apiKey,
      request_token: requestToken,
      checksum: createHash("sha256").update(apiKey + requestToken + secret).digest("hex"),
    });
    expect(String(init!.body)).not.toContain(secret);
  });

  it("reads individual fills without losing long IDs, and uses the exchange fill time in IST", async () => {
    const row = {
      trade_id: "2091234", order_id: "1953341975595868160", exchange_order_id: "1300000038792287",
      exchange: "NFO", tradingsymbol: "NIFTY26DEC25000CE", instrument_token: 895745, product: "NRML",
      transaction_type: "BUY", filled: 50, average_price: 100.55, fill_timestamp: "2026-12-02 09:15:05",
    };
    const fetcher = vi.fn<typeof fetch>(async () => response([row]));
    const client = new KiteReadClient(config, apiKey, fetcher);
    await expect(client.getTrades(token)).resolves.toEqual([{
      tradeId: "2091234", orderId: "1953341975595868160", exchangeOrderId: "1300000038792287",
      exchange: "NFO", symbol: "NIFTY26DEC25000CE", instrumentToken: "895745", product: "NRML",
      side: "BUY", quantity: 50, price: 100.55, filledAt: new Date("2026-12-02T03:45:05.000Z"),
    }]);
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ method: "GET", headers: { Authorization: `token ${apiKey}:${token}` } });
    fetcher.mockResolvedValueOnce(response([{ ...row, fill_timestamp: "2026-02-30 09:15:05" }]));
    await expect(client.getTrades(token)).rejects.toMatchObject({ code: "ZERODHA_RESPONSE_INVALID" });
    fetcher.mockResolvedValueOnce(Response.json({ status: "error", error_type: "TokenException", message: `Do not log ${token}` }, { status: 403 }));
    await expect(client.getTrades(token)).rejects.toMatchObject({ sessionExpired: true, message: "Sign in to Kite again to resume syncing" });
  });

  it("allocates a virtual contract note quote only to an identifiable executed order", async () => {
    const order: KiteOrder = {
      orderId: "123", exchange: "NFO", symbol: "NIFTY26DEC25000CE", side: "BUY", product: "NRML",
      variety: "regular", orderType: "LIMIT", filledQuantity: 50, averagePrice: 100.55,
    };
    const quote = {
      exchange: order.exchange, tradingsymbol: order.symbol, transaction_type: order.side, product: order.product,
      variety: order.variety, order_type: order.orderType, quantity: order.filledQuantity, price: order.averagePrice,
      charges: { total: 10, brokerage: 8, transaction_tax: 1, stamp_duty: 0, exchange_turnover_charge: 0, sebi_turnover_charge: 0, gst: { total: 1 } },
    };
    const fetcher = vi.fn<typeof fetch>(async () => response([quote]));
    const client = new KiteReadClient(config, apiKey, fetcher);
    await expect(client.estimateCharges(token, [order, { ...order, orderId: "456", filledQuantity: 100 }]))
      .resolves.toEqual(new Map([["123", { total: 10, brokerage: 8, transactionTax: 1, stampDuty: 0, exchangeTurnoverCharge: 0, sebiTurnoverCharge: 0, gst: 1 }]]));
    await expect(client.estimateCharges(token, [order, { ...order, orderId: "456" }])).resolves.toEqual(new Map());
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://api.kite.trade/charges/orders");
  });
});
