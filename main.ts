// Defensive hourly trend rotation for the agent-fun/bars-replay/v1 protocol.
//
// Strategy (long only, hourly bars, 72h final window, no warm-up history):
//   * Start 85% invested, equal weight across the universe, keeping a cash
//     buffer so an opening drop costs less than buy-and-hold.
//   * From bar 18 on, every 12 bars, check each symbol's trend: it stays
//     eligible only while its close is above its 24-bar EMA and its 8-bar
//     EMA is above the 24-bar EMA. Ineligible holdings are sold to cash.
//   * Eligible symbols that are underweight are topped up toward an equal
//     share of a 95% exposure target, capped at 24% per symbol (under the
//     25% weight cap). Holdings already at weight are left alone, which
//     keeps turnover and fees low.
//   * Sell proceeds cannot fund buys in the same reply, so when a rotation
//     needs more cash than is on hand, one completion pass runs on the
//     next bar to finish the buys with the proceeds.
//   * A late safeguard makes a small rotation if too few fills have
//     happened, so the minimum-trades guardrail is met even in a flat
//     market.
//
// The bot speaks the line protocol directly: it reads the hello message,
// then one batch per bar, and answers each batch with exactly one reply
// line of orders. It is deterministic: no clock, no environment, no
// randomness.

import { createInterface } from "node:readline";

const INIT_EXPOSURE = 0.85; // fraction invested at the first bar
const TARGET_EXPOSURE = 0.95; // exposure shared by eligible symbols later
const MAX_WEIGHT = 0.24; // per-symbol cap, safely under the 25% rule
const WARM_BARS = 18; // bars of history before the first trend check
const REBAL_EVERY = 12; // bars between trend checks
const BAND = 0.03; // ignore top-ups smaller than this weight gap
const MIN_NOTIONAL = 1_000_000; // 1 USDC in quote units
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 800;

type Order = Record<string, unknown>;

class Bot {
  symbols: string[];
  qtyScale = new Map<string, number>();
  priceScale = new Map<string, number>();
  quoteScale: number;
  warmupBars: number;
  close = new Map<string, number>();
  emaFast = new Map<string, number>();
  emaSlow = new Map<string, number>();
  cash: number;
  equity: number;
  positions = new Map<string, number>();
  started = false;
  lastCheck = -1e9;
  completeNext = false;
  fills = 0;
  orderSeq = 0;

  constructor(hello: any) {
    this.symbols = hello.symbols.map((s: any) => s.symbol);
    for (const s of hello.symbols) {
      this.qtyScale.set(s.symbol, s.qty_scale);
      this.priceScale.set(s.symbol, s.price_scale);
    }
    this.quoteScale = hello.capital.quote_scale;
    this.warmupBars = hello.warmup_bars ?? 0;
    this.cash = Number(hello.capital.quote_units);
    this.equity = this.cash;
  }

  updateBar(bar: any): void {
    const symbol = bar.symbol as string;
    const price = Number(bar.c) / 10 ** this.priceScale.get(symbol)!;
    this.close.set(symbol, price);
    for (const [store, span] of [
      [this.emaFast, 8],
      [this.emaSlow, 24],
    ] as const) {
      const prev = store.get(symbol);
      if (prev === undefined) {
        store.set(symbol, price);
      } else {
        const alpha = 2 / (span + 1);
        store.set(symbol, alpha * price + (1 - alpha) * prev);
      }
    }
  }

  // Current position value in quote units at the latest close.
  value(symbol: string): number {
    const qty = this.positions.get(symbol) ?? 0;
    const price = this.close.get(symbol);
    if (qty === 0 || price === undefined) return 0;
    return qty * price * 10 ** (this.quoteScale - this.qtyScale.get(symbol)!);
  }

  eligible(symbol: string): boolean {
    const price = this.close.get(symbol);
    return (
      price !== undefined &&
      price > this.emaSlow.get(symbol)! &&
      this.emaFast.get(symbol)! > this.emaSlow.get(symbol)!
    );
  }

  buy(orders: Order[], symbol: string, notional: number): number {
    const amount = Math.floor(notional);
    if (amount < MIN_NOTIONAL) return 0;
    this.orderSeq += 1;
    orders.push({
      side: "buy",
      client_id: `o${this.orderSeq}`,
      symbol,
      notional_quote_units: String(amount),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    return amount;
  }

  // Sell roughly `value` quote units of a position (all of it if value covers it).
  sellValue(orders: Order[], symbol: string, value: number): void {
    const qty = this.positions.get(symbol) ?? 0;
    const price = this.close.get(symbol);
    if (qty === 0 || price === undefined || value <= 0) return;
    const heldValue = this.value(symbol);
    let sellQty: number;
    if (value >= heldValue * 0.995) {
      sellQty = qty;
    } else {
      sellQty = Math.floor(
        value / (price * 10 ** (this.quoteScale - this.qtyScale.get(symbol)!)),
      );
      sellQty = Math.min(sellQty, qty);
    }
    if (sellQty <= 0) return;
    this.orderSeq += 1;
    orders.push({
      side: "sell",
      client_id: `o${this.orderSeq}`,
      symbol,
      qty: String(sellQty),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }

  onBatch(batch: any): Order[] {
    for (const bar of batch.bars) this.updateBar(bar);
    this.cash = Number(batch.account.cash_quote_units);
    this.equity = Number(batch.account.equity_quote_units);
    this.positions = new Map(
      batch.account.positions.map((p: any) => [p.symbol, Number(p.qty)]),
    );
    for (const fill of batch.fills ?? []) {
      if (fill.status !== "rejected") this.fills += 1;
    }

    const tradeSeq = batch.seq - this.warmupBars;
    const orders: Order[] = [];
    if (tradeSeq < 0 || this.equity <= 0) return orders;

    if (!this.started) {
      this.started = true;
      const available = this.symbols.filter((s) => this.close.has(s));
      if (available.length > 0) {
        const each = (INIT_EXPOSURE * this.equity) / available.length;
        let spendable = this.cash * 0.99;
        for (const symbol of available) {
          spendable -= this.buy(orders, symbol, Math.min(each, spendable));
        }
      }
      return orders;
    }

    // Minimum-trades safeguard: one small rotation late in the window if
    // the market was so flat that almost nothing has filled.
    if ((tradeSeq === 48 || tradeSeq === 60) && this.fills < 10 && this.positions.size > 0) {
      const largest = [...this.positions.keys()].sort(
        (a, b) => this.value(b) - this.value(a),
      )[0];
      this.sellValue(orders, largest, 0.02 * this.equity);
      const strong = this.symbols.filter((s) => this.eligible(s) && s !== largest);
      if (strong.length > 0 && this.cash > 0.02 * this.equity) {
        this.buy(orders, strong[0], Math.min(0.02 * this.equity, this.cash * 0.99));
      }
      return orders;
    }

    const completing = this.completeNext;
    if (
      tradeSeq < WARM_BARS ||
      !(tradeSeq - this.lastCheck >= REBAL_EVERY || completing)
    ) {
      return orders;
    }
    this.completeNext = false;
    this.lastCheck = tradeSeq;

    const eligible = this.symbols.filter((s) => this.eligible(s));
    const current = new Map(this.symbols.map((s) => [s, this.value(s) / this.equity]));
    const target = new Map(current);
    for (const symbol of this.symbols) {
      if (!eligible.includes(symbol)) target.set(symbol, 0);
    }
    if (eligible.length > 0) {
      const share = Math.min(MAX_WEIGHT, TARGET_EXPOSURE / eligible.length);
      for (const symbol of eligible) {
        if (current.get(symbol)! < share - BAND) {
          target.set(symbol, share);
        } else if (current.get(symbol)! > MAX_WEIGHT + 0.02) {
          target.set(symbol, MAX_WEIGHT);
        }
      }
    }

    const maxGap = Math.max(
      ...this.symbols.map((s) => Math.abs(target.get(s)! - current.get(s)!)),
    );
    if (maxGap < 0.01) return orders;

    // Sells first; buys are limited to cash already on hand because this
    // reply's sell proceeds only arrive with the next batch.
    let hasSells = false;
    for (const symbol of this.symbols) {
      if (target.get(symbol)! < current.get(symbol)! - 0.01) {
        this.sellValue(
          orders,
          symbol,
          (current.get(symbol)! - target.get(symbol)!) * this.equity,
        );
        hasSells = true;
      }
    }
    const buyNeed =
      this.symbols.reduce(
        (sum, s) => sum + Math.max(0, target.get(s)! - current.get(s)!),
        0,
      ) * this.equity;
    let spendable = this.cash * 0.99;
    const gaps = this.symbols
      .filter((s) => target.get(s)! > current.get(s)! + 0.01)
      .sort((a, b) => current.get(a)! - target.get(a)! - (current.get(b)! - target.get(b)!));
    for (const symbol of gaps) {
      const want = (target.get(symbol)! - current.get(symbol)!) * this.equity;
      spendable -= this.buy(orders, symbol, Math.min(want, spendable));
    }
    if (hasSells && !completing && buyNeed > this.cash * 0.98) {
      this.completeNext = true;
    }
    return orders;
  }
}

let bot: Bot | null = null;
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.type === "hello") {
    bot = new Bot(msg);
  } else if (msg.type === "batch" && bot !== null) {
    const orders = bot.onBatch(msg);
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
    );
  } else if (msg.type === "done") {
    process.exit(0);
  }
});
