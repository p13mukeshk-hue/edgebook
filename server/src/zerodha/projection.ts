import type { KiteCharges, KiteFill, KitePosition } from "./client.js";

const DAY = 86_400_000;
export const IST_OFFSET = 330 * 60_000;
export const kiteTradeDate = (instant: Date): string => new Date(instant.getTime() + IST_OFFSET).toISOString().slice(0, 10);
export const kitePositionKey = (item: KiteFill | KitePosition): string =>
  JSON.stringify([item.exchange, item.instrumentToken, item.symbol, item.product]);
export const kiteExecutionKey = (fill: KiteFill): string =>
  JSON.stringify([kiteTradeDate(fill.filledAt), fill.exchange, fill.orderId, fill.tradeId]);

export function kiteInstrumentClassification(exchange: string, symbol: string) {
  const asset = ["NFO", "BFO", "CDS", "BCD"].includes(exchange) ? "fo" : exchange === "MCX" ? "cm" : "eq";
  const optionType = asset !== "eq" ? symbol.match(/\d(CE|PE)$/)?.[1] ?? null : null;
  const instrument = optionType ? "Options" : asset !== "eq" && /[A-Z0-9]FUT$/.test(symbol) ? "Futures" : null;
  return { asset, instrument, optionType };
}

export type KiteOpeningSeed = { tradeDate: string; openingQuantity: number; multiplier: number; verifiedThrough: Date };
export type KiteChargeQuote = { quantity: number; charges: KiteCharges };
const chargeKeys = ["total", "brokerage", "transactionTax", "stampDuty", "exchangeTurnoverCharge", "sebiTurnoverCharge", "gst"] as const;
type ChargeAmounts = Record<(typeof chargeKeys)[number], bigint>;

type RealizedEvent = {
  executionId: string;
  executedAt: string;
  quantity: number;
  grossPnl: string | null;
  estimatedNetPnl: string | null;
  feesAndCharges: string | null;
};

export type KiteProjectedTrade = {
  externalKey: string;
  symbol: string;
  exchange: string;
  product: string;
  direction: "Long" | "Short";
  entryPrice: number;
  exitPrice: number | null;
  quantity: number;
  isOpen: boolean;
  tradeDate: string;
  entryAt: string;
  exitAt: string | null;
  brokerData: {
    provider: "zerodha";
    accountCurrency: "INR";
    providerTradeDateTimeZone: "Asia/Kolkata";
    positionKey: string;
    remainingQuantity: number;
    openExposure?: { version: 1; remainingUnits: number; entryPrice: number; multiplier: number };
    closedQuantity: number;
    basisIncomplete: boolean;
    positionStatus: "open" | "closed" | "unknown";
    pnlAuthority: "estimated" | "calculated" | "unavailable";
    pnlMethod: "zerodha_fills_estimated_net_v1" | "zerodha_fills_gross_v1" | "unavailable";
    grossProfit: string | null;
    feesAndCharges: string | null;
    estimatedNetPnl: string | null;
    estimatedCharges: Record<(typeof chargeKeys)[number], string> | null;
    realizedEvents: RealizedEvent[];
    executionIds: string[];
  };
};

type Lot = { remaining: number; price: number; fill: KiteFill; startOffset: number };
type Position = {
  first: KiteFill;
  openingQuantity: number;
  openingValue: number;
  closedQuantity: number;
  closedValue: number;
  lastClose: Date | null;
  lots: Lot[];
  executions: Set<string>;
  events: RealizedEvent[];
  gross: bigint;
  charges: ChargeAmounts;
  chargesComplete: boolean;
  basisIncomplete: boolean;
};

function adjacentTradingDate(previous: string, today: string): boolean {
  let next = new Date(Date.parse(previous + "T00:00:00Z") + DAY);
  if (next.toISOString().slice(0, 10) === today) return true;
  while (next.getUTCDay() === 0 || next.getUTCDay() === 6) next = new Date(next.getTime() + DAY);
  return next.toISOString().slice(0, 10) === today;
}

function verifiedUntilAfterTrading(seed: KiteOpeningSeed, exchange: string | undefined): boolean {
  // Use a conservative snapshot window after normal/call-auction market hours.
  // MCX can trade until late in the evening, so its snapshot needs to be later.
  const time = exchange === "MCX" ? "23:56:00" : "18:00:00";
  return seed.verifiedThrough.getTime() >= Date.parse(`${seed.tradeDate}T${time}+05:30`);
}

function compareFills(a: KiteFill, b: KiteFill): number {
  const time = a.filledAt.getTime() - b.filledAt.getTime();
  if (time) return time;
  // Exchange trade IDs establish a stable order for fills with second-level timestamps.
  if (/^\d+$/.test(a.tradeId) && /^\d+$/.test(b.tradeId)) {
    const left = BigInt(a.tradeId), right = BigInt(b.tradeId);
    if (left !== right) return left < right ? -1 : 1;
  }
  return kiteExecutionKey(a).localeCompare(kiteExecutionKey(b));
}

function zeroCharges(): ChargeAmounts {
  return { total: 0n, brokerage: 0n, transactionTax: 0n, stampDuty: 0n, exchangeTurnoverCharge: 0n, sebiTurnoverCharge: 0n, gst: 0n };
}

function addCharges(amount: ChargeAmounts, other: ChargeAmounts): void {
  for (const key of chargeKeys) amount[key] += other[key];
}

// Kite sends prices and charges as decimals. Convert their JSON numbers to fixed
// precision first so paise rounding does not depend on floating-point subtraction.
function decimalUnits(value: number, digits: number): bigint {
  return BigInt(value.toFixed(digits).replace(".", ""));
}

function roundRatio(value: bigint, divisor: bigint): bigint {
  return value < 0n ? -roundRatio(-value, divisor) : (value + divisor / 2n) / divisor;
}

function printPaise(value: bigint): string {
  const absolute = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
}

function allocateCharges(quote: KiteChargeQuote | undefined, offset: number, quantity: number): ChargeAmounts | null {
  if (!quote || offset < 0 || offset + quantity > quote.quantity) return null;
  const amount = zeroCharges();
  const fullQuantity = BigInt(quote.quantity);
  for (const key of chargeKeys) {
    const orderPaise = roundRatio(decimalUnits(quote.charges[key], 8), 1_000_000n);
    const allocationThrough = (unit: number) => roundRatio(orderPaise * BigInt(unit), fullQuantity);
    amount[key] = allocationThrough(offset + quantity) - allocationThrough(offset);
  }
  return amount;
}

function renderTrade(group: Position, positionStatus: KiteProjectedTrade["brokerData"]["positionStatus"], remaining: number, multiplier?: number): KiteProjectedTrade {
  const { first, closedQuantity, basisIncomplete } = group;
  const amountAvailable = !basisIncomplete && closedQuantity > 0;
  const feesAvailable = amountAvailable && group.chargesComplete;
  const openExposure = positionStatus === "open" && !basisIncomplete && remaining > 0 && multiplier && Number.isFinite(multiplier) && multiplier > 0
    && group.lots.reduce((units, lot) => units + lot.remaining, 0) === remaining
    ? { version: 1 as const, remainingUnits: remaining, entryPrice: group.lots.reduce((sum, lot) => sum + lot.price * lot.remaining, 0) / remaining, multiplier }
    : undefined;
  return {
    externalKey: `zerodha:v1:${kiteExecutionKey(first)}`,
    symbol: first.symbol,
    exchange: first.exchange,
    product: first.product,
    direction: first.side === "BUY" ? "Long" : "Short",
    entryPrice: group.openingValue / group.openingQuantity,
    exitPrice: closedQuantity > 0 ? group.closedValue / closedQuantity : null,
    quantity: group.openingQuantity,
    isOpen: positionStatus === "open",
    tradeDate: kiteTradeDate(first.filledAt),
    entryAt: first.filledAt.toISOString(),
    exitAt: positionStatus === "closed" ? group.lastClose?.toISOString() ?? null : null,
    brokerData: {
      provider: "zerodha",
      accountCurrency: "INR",
      providerTradeDateTimeZone: "Asia/Kolkata",
      positionKey: kitePositionKey(first),
      remainingQuantity: remaining,
      ...(openExposure ? { openExposure } : {}),
      closedQuantity,
      basisIncomplete,
      positionStatus,
      pnlAuthority: feesAvailable ? "estimated" : amountAvailable ? "calculated" : "unavailable",
      pnlMethod: feesAvailable ? "zerodha_fills_estimated_net_v1" : amountAvailable ? "zerodha_fills_gross_v1" : "unavailable",
      grossProfit: amountAvailable ? printPaise(group.gross) : null,
      feesAndCharges: feesAvailable ? printPaise(-group.charges.total) : null,
      estimatedNetPnl: feesAvailable ? printPaise(group.gross - group.charges.total) : null,
      estimatedCharges: feesAvailable ? Object.fromEntries(chargeKeys.map(key => [key, printPaise(group.charges[key])])) as KiteProjectedTrade["brokerData"]["estimatedCharges"] : null,
      realizedEvents: basisIncomplete ? [] : group.events,
      executionIds: [...group.executions],
    },
  };
}

export function projectZerodhaPosition(
  input: readonly KiteFill[],
  positionSeeds: readonly KiteOpeningSeed[],
  orderCharges: ReadonlyMap<string, KiteChargeQuote>,
): { trades: KiteProjectedTrade[]; needsReview: boolean } {
  const trades: KiteProjectedTrade[] = [];
  const byDay = new Map<string, KiteFill[]>();
  const orderQuantity = new Map<string, number>();
  for (const fill of input) {
    const date = kiteTradeDate(fill.filledAt);
    const fills = byDay.get(date) ?? [];
    fills.push(fill);
    byDay.set(date, fills);
    orderQuantity.set(fill.orderId, (orderQuantity.get(fill.orderId) ?? 0) + fill.quantity);
  }
  const seeds = [...positionSeeds].sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
  const seededDates = new Set(seeds.map(seed => seed.tradeDate));
  let group: Position | null = null;
  let quantity = 0;
  let unknownQuantity = 0;
  let needsReview = false;
  let lastSeed: KiteOpeningSeed | null = null;
  const orderOffsets = new Map<string, number>();
  const getQuote = (fill: KiteFill) => {
    const quote = orderCharges.get(fill.orderId);
    return quote?.quantity === orderQuantity.get(fill.orderId) ? quote : undefined;
  };

  for (const seed of seeds) {
    const fills = (byDay.get(seed.tradeDate) ?? []).sort(compareFills);
    const delivery = input[0]?.product === "CNC";
    const continuity = lastSeed && quantity === seed.openingQuantity && adjacentTradingDate(lastSeed.tradeDate, seed.tradeDate)
      && verifiedUntilAfterTrading(lastSeed, input[0]?.exchange) && seed.multiplier === lastSeed.multiplier && !delivery;
    if (!continuity && (quantity !== 0 || seed.openingQuantity !== 0)) {
      if (group) {
        group.basisIncomplete = true;
        trades.push(renderTrade(group, "unknown", Math.abs(quantity)));
        group = null;
      }
      quantity = seed.openingQuantity;
      unknownQuantity = Math.abs(quantity);
      needsReview = true;
    }
    lastSeed = seed;

    for (const fill of fills) {
      const executionId = kiteExecutionKey(fill);
      const initialOffset = orderOffsets.get(fill.orderId) ?? 0;
      orderOffsets.set(fill.orderId, initialOffset + fill.quantity);
      const sign = fill.side === "BUY" ? 1 : -1;
      let used = 0;
      if (quantity && Math.sign(quantity) !== sign) {
        const closing = Math.min(fill.quantity, Math.abs(quantity));
        const withoutBasis = Math.min(closing, unknownQuantity);
        unknownQuantity -= withoutBasis;
        needsReview ||= withoutBasis > 0;
        used = withoutBasis;
        if (group && closing > 0) {
          let gross = 0n;
          let hasCharges = true;
          const charges = zeroCharges();
          while (used < closing) {
            const lot = group.lots[0];
            if (!lot) throw new Error("Zerodha position inventory is inconsistent");
            const matched = Math.min(lot.remaining, closing - used);
            gross += (decimalUnits(fill.price, 8) - decimalUnits(lot.price, 8)) * BigInt(-sign * matched) * decimalUnits(seed.multiplier, 8);
            const entryFees = allocateCharges(getQuote(lot.fill), lot.startOffset, matched);
            const exitFees = allocateCharges(getQuote(fill), initialOffset + used, matched);
            if (entryFees && exitFees) {
              addCharges(charges, entryFees);
              addCharges(charges, exitFees);
            } else {
              hasCharges = false;
            }
            used += matched;
            lot.startOffset += matched;
            lot.remaining -= matched;
            if (lot.remaining === 0) group.lots.shift();
          }
          const knownClosing = closing - withoutBasis;
          if (knownClosing > 0) {
            const grossPaise = roundRatio(gross, 100_000_000_000_000n);
            group.closedQuantity += knownClosing;
            group.closedValue += knownClosing * fill.price;
            group.lastClose = fill.filledAt;
            group.gross += grossPaise;
            group.chargesComplete &&= hasCharges;
            if (hasCharges) addCharges(group.charges, charges);
            group.executions.add(executionId);
            group.events.push({ executionId, executedAt: fill.filledAt.toISOString(), quantity: knownClosing,
              grossPnl: printPaise(grossPaise), estimatedNetPnl: hasCharges ? printPaise(grossPaise - charges.total) : null,
              feesAndCharges: hasCharges ? printPaise(-charges.total) : null });
          }
        }
        used = closing;
        quantity += sign * closing;
        if (quantity === 0 && group) {
          trades.push(renderTrade(group, "closed", 0));
          group = null;
        }
      }

      const opening = fill.quantity - used;
      if (!opening) continue;
      quantity += sign * opening;
      if (delivery && sign < 0) {
        // A sell of existing delivery holdings is not an opening short position.
        unknownQuantity += opening;
        needsReview = true;
        continue;
      }
      if (!group) group = { first: fill, openingQuantity: 0, openingValue: 0, closedQuantity: 0, closedValue: 0,
        lastClose: null, lots: [], executions: new Set(), events: [], gross: 0n, charges: zeroCharges(),
        chargesComplete: true, basisIncomplete: unknownQuantity > 0 };
      group.openingQuantity += opening;
      group.openingValue += opening * fill.price;
      group.lots.push({ remaining: opening, price: fill.price, fill, startOffset: initialOffset + used });
      group.executions.add(executionId);
    }
  }

  if (group) trades.push(renderTrade(group, "open", Math.abs(quantity), lastSeed?.multiplier));
  return { trades, needsReview: needsReview || [...byDay.keys()].some(date => !seededDates.has(date)) };
}
