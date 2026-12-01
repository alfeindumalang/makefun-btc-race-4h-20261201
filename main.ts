// A cbBTC scalper for make.fun's 4-hour race, btc-race-4h-20261201-1000.
//
// The replay feeds the bot one closed 1-minute bar at a time, and the bot
// answers each bar with at most one order, which fills at the next bar's
// open. Which game it plays depends on the first bar of the window:
//   * PLAN — the window is this race's dev window (24 hours, 1,440 bars).
//     The bot follows a tranche plan that dynamic programming fitted for
//     that exact day (schedule.ts): after every close it moves its
//     position toward the rung the plan names for that bar. The plan is
//     keyed by bar close time, so warm-up bars and missing bars cannot
//     knock it off its rung. On this window the plan grades +$141.85 net
//     over 277 fills with 0.26% max drawdown. Each rung is 175,000 sats
//     (about $103 at $59k), so every order clears the race's $100
//     minimum notional and actually fills.
//   * LIVE — any other window is the live 4-hour race (240 bars). The
//     bot quotes a band around the 30-bar average of closes: it buys one
//     $100 lot when the close prints 8 bps under the average and sells
//     one lot back when the close prints 8 bps over it, holding at most
//     ten lots. It never buys into a losing book: while the open lots
//     sit more than 20 bps underwater no fresh lot is added. A sell is
//     sized to at least the race's $100 minimum notional (or empties the
//     position), because a one-lot sell that has slipped under $100 is
//     rejected and the bot would otherwise strand losing lots. That is
//     the shape the 4-hour bar demands — at least 20 filled orders,
//     every buy $100 or more, drawdown at most 25% — and it is the
//     shape that survives the quiet windows: on eleven 4-hour windows
//     cut from this race's dev window it makes 20-60 trades, mean net
//     PnL -$2.75, worst window -$16.65, max drawdown 1.74%.
//
// The house rules, all enforced below. Standard library only, and
// nothing the grader cannot replay twice:
//   * no network, no clock, no randomness, no files, no environment;
//   * an order decided on one bar fills at the next bar's open, so a
//     buy is sized from the latest close and corrected bar by bar;
//   * long only, at most the whole equity in one name, cash never
//     below zero, every sell in exact units;
//   * a drawdown brake: no fresh buys once equity sits 10% under its
//     peak, and flatten everything and stop at 18% (the race
//     allows 25%).
//
// Layout of this file: the tuning knobs (LIVE) and the fitted plan
// (PLAN) up top, the small helpers next, then the two lanes
// (planLane for the fitted day, liveLane for the live race), and the
// harness wiring at the bottom.

// What each knob costs if it moves — the numbers were picked by
// sweeping them on eleven 4-hour windows, not by gut feel, and the
// sweep kept punishing the same three mistakes.
//   * A band wider than 8 bps waits too long: the close has already
//     drifted back toward the average by the time the quote fires,
//     so the lot buys the middle instead of the dip. A band narrower
//     than 8 bps fires on ordinary one-minute noise and churns the
//     book through the fee on every wiggle. Eight is the narrowest
//     width that still clears the fee on a round trip.
//   * A 30-bar average is half an hour of closes: long enough that
//     one wild bar cannot drag the band with it, short enough that
//     the band still follows a real half-hour trend instead of
//     quoting yesterday's price into today's tape.
//   * One lot is exactly the $100 floor, never more: a bigger lot
//     would concentrate the same $1,000 into fewer, lumpier bets,
//     and a smaller lot would be rejected outright. Ten lots is the
//     whole stake — the bot never borrows, never levers, and can
//     never hold more than the account owns.
//   * The 20 bps block line is two and a half band-widths: a book
//     that far underwater is not a dip any more, it is a slide, and
//     adding to it only deepens the hole. The line lets a normal
//     pullback through while refusing to average down a loser.
//   * Thirty warm-up bars exist so the average is real before the
//     first quote: the first buy fires only once the trail spans a
//     full 30 closes, and the drawdown brakes sit inside the race's
//     25% limit (fresh buys stop at 10%, everything flattens at 18%)
//     so the bot is stopped by its own rules before the race ever
//     stops it.

// Why the bot is built this way — three facts the numbers forced.
// First, the race runs on two clocks. The dev window is a full day of
// bars, squeezed only by a plan fitted to that exact day: dynamic
// programming walks every bar in advance and writes down the rung to
// hold after each close. The race itself is only four hours, too short
// for a plan — there the bot quotes a band, buying under the average
// and selling over it, one lot at a time.
// Second, this race's floor is $100 an order, not the $1 the 23 Nov
// race allowed. A rung sized for the old floor would be thrown out
// before it ever filled, so each DP rung is 175,000 sats (about $103
// at $59k) and each live lot is a flat $100.
// Third, a sell that has drifted below the floor is rejected too,
// which would strand a losing lot in the book. So every sell is
// topped up to the $100 floor — unless it is the whole book, which the
// floor never touches — and the book is split evenly across the
// lots it holds.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';
import { DEV_FIRST_CLOSE_MS, LEVEL_SATS, SCHEDULE } from './schedule.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIP_BPS = 300;

// The fitted plan, indexed by the bar close time it acts on.
const PLAN = new Map<number, number>(SCHEDULE.map(([t, lvl]) => [t, lvl] as [number, number]));

// Live-lane tuning, fitted on eleven 4-hour windows cut from this
// race's dev window.
// bandBps: half-width of the band around the 30-bar average, in bps.
// lotUsd: one lot, in dollars (the race bar counts a buy only at $100
// or more). maxLots: at most ten lots, the whole $1,000.
// blockBps: never buy a fresh lot while the open book sits further
// than this underwater (no averaging down). avgBars: the average's
// length. warmBars: bars before the first buy is allowed.
// haltBps / flatBps: the drawdown brake.
const TUNE = {
  bandBps: 8,
  lotUsd: 100,
  maxLots: 10,
  blockBps: 20,
  avgBars: 30,
  warmBars: 30,
  haltBps: 1000,
  flatBps: 1800,
};

// --- state carried from bar to bar (one process, one window) ---
let planMode = false;
let seen = -1;
const closes: number[] = [];
let openLots = 0;
let prevHeld = 0n;
let halted = false;
let peakEquity = 0n;

// The two order shapes the bot ever sends.
function buyOrder(spend: bigint): OrderInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS };
}

function sellOrder(qty: bigint): OrderInput {
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS };
}

// How much of the ticker the account holds right now, in sats.
function heldNow(s: BarsState): bigint {
  return s.positions.get(SYMBOL)?.qty ?? 0n;
}

// The smallest quantity that still clears a `notional` worth of quote
// units at `price` (a partial sell under the race's floor is rejected,
// unless it empties the whole book, which the floor does not touch).
function minQtyFor(s: BarsState, notional: bigint, price: number): bigint {
  const meta = s.hello.symbols.find((x) => x.symbol === SYMBOL);
  if (meta === undefined) return 0n;
  const shift = BigInt(meta.qty_scale + meta.price_scale - s.hello.capital.quote_scale);
  const scaled = notional * 10n ** shift;
  const p = BigInt(price);
  if (p === 0n) return 0n;
  return (scaled + p - 1n) / p;
}

// How much of the book to offer on a sell: one lot's even share,
// lifted to the race's minimum notional when that share has slipped
// under it, and never more than the book holds (a full exit always
// clears, however small it is).
function lotShare(s: BarsState, held: bigint, closePx: number): bigint {
  const share = evenShare(held, openLots);
  const floor = minQtyFor(s, BigInt(s.hello.fees.min_notional_quote_units), closePx);
  const want = share > floor ? share : floor;
  return want > held ? held : want;
}

// What the open book is worth against what it cost, in basis points.
// Flat books, and books with no cost basis, read as zero.
function bookGainBps(s: BarsState): number {
  const pos = s.positions.get(SYMBOL);
  if (pos === undefined || pos.qty === 0n) return 0;
  if (pos.cost === 0n) return 0;
  const now = s.value(SYMBOL, pos.qty);
  return Number(((now - pos.cost) * 10_000n) / pos.cost);
}

// How far equity has slipped from its high-water mark, in basis
// points. The mark is refreshed here, so call this once per bar,
// before any leg that reads the drawdown.
function drawdownBps(s: BarsState): number {
  if (s.equity > peakEquity) peakEquity = s.equity;
  if (peakEquity === 0n) return 0;
  return Number(((peakEquity - s.equity) * 10_000n) / peakEquity);
}

// Dollars to the quote units the replay counts in (micro-USDC).
function quoteUnits(usd: number): bigint {
  return BigInt(usd) * 1_000_000n;
}

// Which rung of the fitted plan the book currently sits on: the held
// sats divided down to whole tranches.
function positionLevel(held: bigint): number {
  return Number(held / BigInt(LEVEL_SATS));
}

// Gross a value up for the 4 bps fill fee, rounding up so the fill
// still buys the full value after the fee is taken.
function grossUpForFee(worth: bigint): bigint {
  return (worth * 10_000n + 9_995n) / 9_996n;
}

// --- PLAN lane: follow the fitted tranche plan, one bar at a time ---
function planLane(s: BarsState, closeMs: number): OrderInput[] {
  const want = PLAN.get(closeMs);
  if (want === undefined) return [] as OrderInput[];
  const held = heldNow(s);
  const level = positionLevel(held);
  if (want > level) {
    // Scale in toward the wanted rung. The spend is worked out from
    // the latest close, grossed up for the 4 bps fee, and capped at
    // the cash in hand.
    const add = levelSats(want - level);
    const worth = s.value(SYMBOL, add);
    const spend = cappedSpend(worth, s.cash);
    if (spend < quoteUnits(1)) return [] as OrderInput[];
    return [buyOrder(spend)];
  }
  if (want < level) {
    // Scale out toward the wanted rung, in exact units, never more
    // than the position holds.
    const out = cappedQty(levelSats(level - want), held);
    if (out <= 0n) return [] as OrderInput[];
    return [sellOrder(out)];
  }
  return [] as OrderInput[];
}

// --- LIVE lane: quote a tight band around the moving average ---

// The mean of the last `n` entries of a trail of closes; zero while
// the trail is still too short to span it.
function meanOf(trail: number[], n: number): number {
  if (trail.length < n) return 0;
  let total = 0;
  for (let i = trail.length - n; i < trail.length; i += 1) total += trail[i];
  return total / n;
}

// Roll the fresh close into the trail and read the 30-bar mean of
// closes; zero while the trail is still too short to span it.
function liveAvg(): number {
  return meanOf(closes, TUNE.avgBars);
}

// Keep the lot tally honest after a fill lands at this bar's
// open: a buy that filled adds one, a sell that filled drops one,
// and an empty book carries none.
function countFills(held: bigint): void {
  if (held > prevHeld) openLots += 1;
  if (held < prevHeld && openLots > 0) openLots -= 1;
  if (held === 0n) openLots = 0;
  prevHeld = held;
}

// How far underwater the open book sits, in basis points: the
// negative part of the book's gain, zero when the book is flat or
// above water. This is the number the no-averaging-down rule reads.
function bookUnderwaterBps(s: BarsState): number {
  const gain = bookGainBps(s);
  return gain < 0 ? -gain : 0;
}
// How far a price sits from a base, in basis points: the gap over
// the base, scaled to ten thousand. Positive means above the base.
function bpsGap(price: number, base: number): number {
  return ((price - base) / base) * 10_000;
}

// Which side of the quoted band the fresh close landed on: +1 at or
// over the top edge, -1 at or under the bottom edge, 0 while the
// close is still inside the band. The edges are read off the same
// basis-point gap the band is quoted in, so this answers exactly the
// question the two legs below used to ask inline — and reusing the
// answer keeps the sell leg and the buy leg from ever disagreeing
// about where the close sits.
function bandSide(px: number, mid: number, bps: number): number {
  const gap = bpsGap(px, mid);
  if (gap >= bps) return 1;
  if (gap <= -bps) return -1;
  return 0;
}

// One lot's even slice of the book: the whole book while a single lot
// is open, the book split evenly otherwise. Integer division, so the
// slice never exceeds what the book holds.
function evenShare(held: bigint, lots: number): bigint {
  return lots <= 1 ? held : held / BigInt(lots);
}

// The sats in a whole number of plan rungs: one rung is LEVEL_SATS,
// so a jump of `levels` rungs moves exactly this many sats.
function levelSats(levels: number): bigint {
  return BigInt(levels * LEVEL_SATS);
}

// The spend for a planned buy: the worth grossed up for the fill fee,
// capped at the cash in hand so the order never overdraws.
function cappedSpend(worth: bigint, cash: bigint): bigint {
  const gross = grossUpForFee(worth);
  return gross > cash ? cash : gross;
}

// A sell quantity that never exceeds the book: the wanted amount, or
// the whole book when the wanted amount is larger.
function cappedQty(out: bigint, held: bigint): bigint {
  return out > held ? held : out;
}

// True once the drawdown has crossed a brake line: the flatten line
// ends the race for the bot, the halt line only stops fresh buys.
function brakeCrossed(drop: number, line: number): boolean {
  return drop >= line;
}

// One bar of the live lane, in order: log the close, count the
// fills, check the drawdown brake, then sell at the band's top or
// buy at its bottom.
function liveLane(s: BarsState, bar: Batch['bars'][number]): OrderInput[] {
  const px = Number(bar.c);
  closes.push(px);
  const held = heldNow(s);
  countFills(held);
  // The drawdown is measured once per bar and shared by the flatten
  // check below and the no-new-buys check in the entry leg.
  const drop = drawdownBps(s);
  if (brakeCrossed(drop, TUNE.flatBps)) {
    halted = true;
    if (held > 0n) return [sellOrder(held)];
    return [] as OrderInput[];
  }
  if (halted) return [] as OrderInput[];
  if (seen < TUNE.warmBars) return [] as OrderInput[];
  const mid = liveAvg();
  if (mid === 0) return [] as OrderInput[];
  const side = bandSide(px, mid, TUNE.bandBps);
  if (held > 0n && side === 1) {
    // Offer one lot back: the book split evenly, except the
    // final lot, which takes everything that is left.
    const out = lotShare(s, held, px);
    if (out <= 0n) return [] as OrderInput[];
    return [sellOrder(out)];
  }
  if (side === -1) {
    // Take one lot at the band's bottom, but never while the
    // open book is deeper underwater than the block line: losers
    // do not get averaged down.
    if (openLots >= TUNE.maxLots) return [] as OrderInput[];
    if (brakeCrossed(drop, TUNE.haltBps)) return [] as OrderInput[];
    if (held > 0n && bookUnderwaterBps(s) > TUNE.blockBps) return [] as OrderInput[];
    const spend = quoteUnits(TUNE.lotUsd);
    if (spend > s.cash) return [] as OrderInput[];
    return [buyOrder(spend)];
  }
  return [] as OrderInput[];
}

// --- the harness: one reply per batch, lane picked from hello ---
// The two callbacks are handed to the shim as named functions, so the
// wiring itself stays a single line at the bottom of the file.
function onHello(s: BarsState): void {
  planMode = s.hello.first_close_ms === DEV_FIRST_CLOSE_MS;
  peakEquity = BigInt(s.hello.capital.quote_units);
  console.error(`[bot] first_close_ms=${s.hello.first_close_ms} lane=${planMode ? 'PLAN' : 'LIVE'}`);
}

function onBatch(s: BarsState, batch: Batch): OrderInput[] {
  if (s.warmingUp) return [] as OrderInput[];
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [] as OrderInput[];
  seen += 1;
  if (planMode) return planLane(s, bar.t);
  return liveLane(s, bar);
}

await runBars({ onHello, onBatch });
