// sol1h-dec26-1227 — paper-trading bot for make.fun solana-bars-1h (bars-forward-72h).
//
// Strategy: cross-sectional washout rotation. Every 12 hourly bars, rank the
// universe by trailing 24h log return and hold the four weakest names at
// near-equal weight (gross ~96% of equity, each name capped under the 25%
// weight cap). Weakest-first rotation harvests mean reversion after a
// washout and laggard catch-up in an uptrend, while staying invested enough
// to keep pace with a buy-and-hold basket when the market rises.
//
// Risk overlays, all causal and deterministic:
//  - equity lock: once peak equity is up >= 4% on starting capital, a 1.5%
//    give-back from that peak cuts gross exposure hard (to ~25%) for good;
//  - hard drawdown stop: equity down 10% from start flattens everything;
//  - stale-bar watchdog: a held symbol with no fresh bar for 3 batches is
//    sold out at the next opportunity;
//  - rebalance band: ignore target drifts under 1.5% of equity so fees and
//    pool impact are not paid for noise.
//
// The bot speaks agent-fun/bars-replay/v1 itself: newline-delimited JSON on
// stdin (hello, batch..., done), one reply line per batch on stdout echoing
// its seq. Orders decided on a batch fill at the next bar's open. No clock,
// no randomness, no network, no environment reads: two runs on the same
// input produce byte-identical replies. Paper money only.

import { createInterface } from 'node:readline';

// ---- strategy constants -------------------------------------------------
const LOOKBACK = 24;          // trailing hours ranked for washout depth
const REBALANCE_EVERY = 12;   // hours between rotations
const HOLD_COUNT = 4;         // weakest names held
const GROSS = 0.96;           // target invested fraction of equity
const NAME_CAP = 0.245;       // per-name cap, inside the 2500 bps limit
const BAND = 0.015;           // ignore drifts below this fraction of equity
const LOCK_ARM = 0.04;        // peak gain that arms the equity lock
const LOCK_GIVEBACK = 0.015;  // give-back from an armed peak that trips it
const LOCK_GROSS = 0.15;      // gross exposure kept after the lock trips
const DD_STOP = 0.10;         // flatten if equity falls this far from start
const STALE_BATCHES = 3;      // batches without a bar before forced exit
const SLIPPAGE_BPS = 400;     // generous cap: avoid rejections on gap opens
const MIN_ORDER_USD = 25;     // never bother with dust orders

// ---- wire state -----------------------------------------------------------
interface SymbolInfo { symbol: string; priceScale: number; qtyScale: number }
interface HeldPosition { qty: bigint; cost: bigint }

let quoteScale = 6;
let startEquity = 0;                       // USDC, float view of capital
let maxOrders = 16;
let warmupBars = 0;
const universe = new Map<string, SymbolInfo>();
const closes = new Map<string, number[]>();   // log closes, oldest first
const lastBarSeq = new Map<string, number>(); // seq of each symbol's last bar
const latestClose = new Map<string, number>();// raw integer close as float
let positions = new Map<string, HeldPosition>();
let cashUsd = 0;
let equityUsd = 0;
let peakEquity = 0;
let lockTripped = false;
let stopped = false;
let lastRebalanceSeq = -1000000;
let orderCounter = 0;

function usd(raw: string): number {
  return Number(BigInt(raw)) / 10 ** quoteScale;
}

// Market value of a held position at its latest close, in USDC.
function positionUsd(symbol: string): number {
  const pos = positions.get(symbol);
  const info = universe.get(symbol);
  const close = latestClose.get(symbol);
  if (!pos || !info || close === undefined) return 0;
  const units = Number(pos.qty) / 10 ** info.qtyScale;
  const price = close / 10 ** info.priceScale;
  return units * price;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

function nextId(): string {
  orderCounter += 1;
  return `r${orderCounter}`;
}

function buyOrder(symbol: string, spendUsd: number): Order {
  const units = BigInt(Math.floor(spendUsd * 10 ** quoteScale));
  return {
    side: 'buy', client_id: nextId(), symbol,
    notional_quote_units: units.toString(), max_slippage_bps: SLIPPAGE_BPS,
  };
}

function sellOrder(symbol: string, fraction: number): Order | null {
  const pos = positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  let qty = (pos.qty * BigInt(Math.round(fraction * 10000))) / 10000n;
  if (qty > pos.qty) qty = pos.qty;
  if (qty === 0n) return null;
  return {
    side: 'sell', client_id: nextId(), symbol,
    qty: qty.toString(), max_slippage_bps: SLIPPAGE_BPS,
  };
}

// Washout score: trailing log return over the ranking window, with the
// most recent half-window counted an extra half time. A name that fell
// early in the day and has already recovered ranks above one still
// sliding into the close, so the rotation buys fresher washouts rather
// than stale ones. Null without enough bars.
function washoutScore(symbol: string, lookback: number): number | null {
  const series = closes.get(symbol);
  if (!series || series.length <= lookback) return null;
  const now = series[series.length - 1];
  const day = now - series[series.length - 1 - lookback];
  const half = now - series[series.length - 1 - Math.floor(lookback / 2)];
  return day + 0.5 * half;
}

// Decide the orders for one batch. Sells are emitted before buys so a
// rotation frees its names first; buys are sized against cash on hand
// (sell proceeds never fund a buy in the same reply).
function decide(seq: number): Order[] {
  if (seq < warmupBars) return [];
  const orders: Order[] = [];

  // Risk overlays first: they override the rotation entirely.
  if (equityUsd < startEquity * (1 - DD_STOP)) stopped = true;
  if (peakEquity >= startEquity * (1 + LOCK_ARM)
      && equityUsd < peakEquity * (1 - LOCK_GIVEBACK)) {
    lockTripped = true;
  }

  // Stale-bar watchdog: exit names whose feed has gone quiet.
  const stale = new Set<string>();
  for (const symbol of positions.keys()) {
    const seen = lastBarSeq.get(symbol);
    if (seen !== undefined && seq - seen >= STALE_BATCHES) stale.add(symbol);
  }

  const rotationDue = seq - lastRebalanceSeq >= REBALANCE_EVERY;
  const history = Math.max(0, ...[...closes.values()].map((s) => s.length));
  // The washout signal is defined on a full trailing day. Ranking on a
  // shorter window is a different, noisier signal — it buys the first leg
  // of a crash — so the rotation waits until LOOKBACK bars of history
  // exist (warm-up batches, when the harness sends them, count toward it).
  const lookback = LOOKBACK;
  if (!rotationDue && stale.size === 0 && !stopped) return [];
  if (history <= LOOKBACK && !stopped && stale.size === 0) return [];

  // Rank weakest first; ties broken by symbol name for determinism.
  const ranked = [...universe.keys()]
    .map((symbol) => ({ symbol, ret: washoutScore(symbol, lookback) }))
    .filter((row) => row.ret !== null)
    .sort((a, b) => (a.ret! - b.ret!) || (a.symbol < b.symbol ? -1 : 1));

  const gross = stopped ? 0 : lockTripped ? LOCK_GROSS : GROSS;
  const chosen = stopped ? [] : ranked.slice(0, HOLD_COUNT).map((r) => r.symbol);
  const targets = new Map<string, number>();
  for (const symbol of chosen) {
    targets.set(symbol, Math.min(NAME_CAP, gross / HOLD_COUNT) * equityUsd);
  }

  let cashLeft = cashUsd;
  const buys: Order[] = [];
  for (const symbol of universe.keys()) {
    const held = positionUsd(symbol);
    const target = stale.has(symbol) ? 0 : (targets.get(symbol) ?? 0);
    const drift = target - held;
    if (held > 0 && drift < -BAND * equityUsd) {
      const fraction = Math.min(1, -drift / held);
      const order = sellOrder(symbol, fraction);
      if (order) orders.push(order);
    } else if (drift > BAND * equityUsd && drift > MIN_ORDER_USD) {
      const spend = Math.min(drift, cashLeft * 0.995);
      if (spend > MIN_ORDER_USD) {
        buys.push(buyOrder(symbol, spend));
        cashLeft -= spend;
      }
    }
  }
  if (rotationDue && lookback >= 6) lastRebalanceSeq = seq;
  return [...orders, ...buys].slice(0, maxOrders);
}

// ---- line protocol --------------------------------------------------------
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let sawHello = false;

for await (const line of lines) {
  if (line.trim() === '') continue;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    continue;
  }
  if (msg.type === 'hello') {
    sawHello = true;
    quoteScale = msg.capital.quote_scale;
    startEquity = usd(msg.capital.quote_units);
    cashUsd = startEquity;
    equityUsd = startEquity;
    peakEquity = startEquity;
    maxOrders = msg.caps.max_orders_per_bar;
    warmupBars = msg.warmup_bars ?? 0;
    for (const s of msg.symbols) {
      universe.set(s.symbol, {
        symbol: s.symbol, priceScale: s.price_scale, qtyScale: s.qty_scale,
      });
      closes.set(s.symbol, []);
    }
  } else if (msg.type === 'batch' && sawHello) {
    for (const bar of msg.bars) {
      const series = closes.get(bar.symbol);
      if (series) series.push(Math.log(Number(BigInt(bar.c))));
      latestClose.set(bar.symbol, Number(BigInt(bar.c)));
      lastBarSeq.set(bar.symbol, msg.seq);
    }
    cashUsd = usd(msg.account.cash_quote_units);
    equityUsd = usd(msg.account.equity_quote_units);
    if (equityUsd > peakEquity) peakEquity = equityUsd;
    positions = new Map(
      msg.account.positions.map((p: any) => [
        p.symbol,
        { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) },
      ]),
    );
    const orders = decide(msg.seq);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
process.exit(0);
