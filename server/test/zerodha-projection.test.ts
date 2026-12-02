import { describe, expect, it } from "vitest";
import type { KiteFill } from "../src/zerodha/client.js";
import { kiteExecutionKey, kiteInstrumentClassification, projectZerodhaPosition, type KiteChargeQuote, type KiteOpeningSeed } from "../src/zerodha/projection.js";

const monday = "2026-11-30";
const tuesday = "2026-12-01";
const thursday = "2026-12-03";

function fill(tradeId: string, orderId: string, side: KiteFill["side"], price: number, quantity: number, day = monday): KiteFill {
  return { tradeId, orderId, exchangeOrderId: null, exchange: "NFO", symbol: "NIFTY26DECFUT", instrumentToken: "101",
    product: "NRML", side, price, quantity, filledAt: new Date(`${day}T10:00:${tradeId.padStart(2, "0")}+05:30`) };
}

function seed(tradeDate: string, openingQuantity = 0, multiplier = 1, hhmm = "19:00"): KiteOpeningSeed {
  return { tradeDate, openingQuantity, multiplier, verifiedThrough: new Date(`${tradeDate}T${hhmm}:00+05:30`) };
}

function fee(quantity: number, total: number): KiteChargeQuote {
  return { quantity, charges: { total, brokerage: total, transactionTax: 0, stampDuty: 0, exchangeTurnoverCharge: 0, sebiTurnoverCharge: 0, gst: 0 } };
}

describe("Zerodha fill projection", () => {
  it("classifies expiry-coded Kite futures and options without treating equity symbols as derivatives", () => {
    expect(kiteInstrumentClassification("NFO", "NIFTY26DECFUT")).toEqual({ asset: "fo", instrument: "Futures", optionType: null });
    expect(kiteInstrumentClassification("BFO", "SENSEX26DEC82000PE")).toEqual({ asset: "fo", instrument: "Options", optionType: "PE" });
    expect(kiteInstrumentClassification("MCX", "GOLD26DECFUT")).toEqual({ asset: "cm", instrument: "Futures", optionType: null });
    expect(kiteInstrumentClassification("NSE", "ABC1CE")).toEqual({ asset: "eq", instrument: null, optionType: null });
  });
  it("carries a verified position, retains each partial exit, and allocates all order charges once", () => {
    const fills = [
      fill("01", "entry", "BUY", 300, 25),
      fill("02", "entry", "BUY", 300, 50),
      fill("03", "first-exit", "SELL", 310, 25),
      fill("01", "final-exit", "SELL", 312, 50, tuesday),
    ];
    const charges = new Map([["entry", fee(75, 10.01)], ["first-exit", fee(25, 3.25)], ["final-exit", fee(50, 5.27)]]);
    const partial = projectZerodhaPosition(fills.slice(0, 3), [seed(monday)], charges);
    expect(partial.trades[0]).toMatchObject({ quantity: 75, isOpen: true, exitAt: null, brokerData: { closedQuantity: 25, remainingQuantity: 50 } });

    const result = projectZerodhaPosition([...fills].reverse(), [seed(tuesday, 50), seed(monday)], charges);
    expect(result.needsReview).toBe(false);
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]).toMatchObject({
      externalKey: partial.trades[0]?.externalKey, isOpen: false, direction: "Long", entryPrice: 300, quantity: 75,
      brokerData: { pnlAuthority: "estimated", grossProfit: "850.00", feesAndCharges: "-18.53", estimatedNetPnl: "831.47",
        estimatedCharges: { brokerage: "18.53", total: "18.53" }, realizedEvents: [
          { grossPnl: "250.00", feesAndCharges: "-6.59", estimatedNetPnl: "243.41", executedAt: "2026-11-30T04:30:03.000Z" },
          { grossPnl: "600.00", feesAndCharges: "-11.94", estimatedNetPnl: "588.06", executedAt: "2026-12-01T04:30:01.000Z" },
        ] },
    });
  });

  it("uses verified commodity multipliers and classifies unpriced charges separately", () => {
    const fills = [fill("01", "open", "SELL", 16.01, 2), fill("02", "close", "BUY", 16.02, 2)]
      .map(row => ({ ...row, exchange: "MCX" }));
    const result = projectZerodhaPosition(fills, [seed(monday, 0, 1000)], new Map([["open", fee(2, 1)]]));
    expect(result.trades[0]?.brokerData).toMatchObject({ pnlAuthority: "calculated", grossProfit: "-20.00", estimatedNetPnl: null, feesAndCharges: null });
    expect(projectZerodhaPosition(fills, [], new Map())).toEqual({ trades: [], needsReview: true });
  });

  it("projects entry-price exposure from only the remaining lots and the verified multiplier", () => {
    const fills = [fill("01", "first", "BUY", 100, 5), fill("02", "second", "BUY", 120, 5), fill("03", "exit", "SELL", 130, 6)];
    const result = projectZerodhaPosition(fills, [seed(monday, 0, 2)], new Map());
    expect(result.trades[0]?.entryPrice).toBe(110);
    expect(result.trades[0]?.brokerData.openExposure).toEqual({ version: 1, remainingUnits: 4, entryPrice: 120, multiplier: 2 });
    const uncertain = projectZerodhaPosition([fills[0]!, fill("01", "later", "SELL", 130, 5, thursday)], [seed(monday, 0, 2), seed(thursday, 5, 2)], new Map());
    expect(uncertain.trades[0]?.brokerData.openExposure).toBeUndefined();
  });

  it("withdraws uncertain carryover P&L after an incomplete session or a date gap, then resumes after flat", () => {
    const opening = fill("01", "open", "BUY", 300, 75);
    for (const [closeDate, verifiedTime] of [[tuesday, "12:00"], [thursday, "19:00"]] as const) {
      const result = projectZerodhaPosition([opening,
        fill("02", "unmatched-close", "SELL", 305, 75, closeDate),
        fill("03", "next-buy", "BUY", 308, 75, closeDate),
        fill("04", "next-exit", "SELL", 310, 75, closeDate),
      ], [seed(monday, 0, 1, verifiedTime), seed(closeDate, 75)], new Map());
      expect(result.needsReview).toBe(true);
      expect(result.trades).toHaveLength(2);
      expect(result.trades[0]?.brokerData).toMatchObject({ positionStatus: "unknown", basisIncomplete: true, grossProfit: null });
      expect(result.trades[1]?.brokerData).toMatchObject({ positionStatus: "closed", basisIncomplete: false, grossProfit: "150.00" });
    }
  });

  it("splits a single reversal fill between closing the old position and opening the new one", () => {
    const fills = [fill("01", "buy", "BUY", 100, 2), fill("02", "reversal", "SELL", 110, 3), fill("03", "cover", "BUY", 100, 1)];
    const result = projectZerodhaPosition(fills, [seed(monday)], new Map([["buy", fee(2, 1)], ["reversal", fee(3, 0.01)], ["cover", fee(1, 1)]]));
    expect(result.trades.map(trade => [trade.direction, trade.quantity, trade.brokerData.feesAndCharges])).toEqual([
      ["Long", 2, "-1.01"], ["Short", 1, "-1.00"],
    ]);
  });

  it("does not invent a short entry for an existing delivery holding", () => {
    const sell = { ...fill("01", "unmatched-sell", "SELL", 100, 2), exchange: "NSE", product: "CNC" };
    expect(projectZerodhaPosition([sell], [seed(monday)], new Map())).toEqual({ trades: [], needsReview: true });
  });

  it("namespaces venue execution identifiers across trading dates and exchanges", () => {
    const original = fill("01", "open", "BUY", 100, 10);
    const later = { ...original, filledAt: new Date(`${tuesday}T00:00:00+05:30`) };
    expect(new Set([kiteExecutionKey(original), kiteExecutionKey(later), kiteExecutionKey({ ...original, exchange: "NSE" })]).size).toBe(3);
    expect(kiteExecutionKey(later)).toContain(tuesday);
  });
});
