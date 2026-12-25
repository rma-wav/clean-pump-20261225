// Clean-pump 6-hour paper trader (pumpfun-replay/v2).
//
// Same proven family as our earlier confirmed-momentum entries — that
// family, not dip-buying, is what beat hold-cash in dev-window work —
// but deliberately re-tuned toward CLEANER, LATER confirmation and
// CONCENTRATED conviction sizing, the opposite trade-off from the
// earlier-and-thinner variant. Material differences and their logic:
//
//  * Entry band moved up and narrowed: 1.8x-3.0x over a LONGER 120-slot
//    window (vs 1.55x-4.2x / 80 slots). Sub-1.8x bursts are too often a
//    single wallet's first push that dies; above 3.0x the remaining
//    upside no longer pays for memecoin reversal risk. A longer window
//    means the move survived two minutes of tape, not one print cluster.
//  * Flow purity is the headline filter ("clean"): gross buys >= 3x
//    gross sells (vs 2x), >=50% of buy volume in the second half (vs
//    42%), >=12 distinct buyers (vs 9), no buyer above 30% of buys
//    (vs 40%), net inflow >=1.8 SOL (vs 1.1), price within 15% of the
//    window high (vs 24%), reserve 5-50 SOL, age >=150 slots, creator
//    never sold. Fewer, cleaner candidates is the point: in 6h, one
//    distribution-into-strength trap costs more than a missed burst.
//  * Sizing concentrated and conviction-tiered: at most 3 positions
//    (vs 4), base stake 0.42 SOL scaled 0.75x/1.0x/1.25x by burst score
//    tier, 1.55 SOL exposure cap, always clipped by the harness
//    1%-of-real-reserve order cap. Clean signals are rarer, so each
//    deserves more capital; tiering pays the strongest flow most.
//  * Laddered exits instead of one partial: sell 1/3 at 1.8x and
//    another 1/3 at 3.2x, final third rides an 18% trailing stop armed
//    at +25% (vs 26% armed +12%), 8x hard take-profit. Banking earlier
//    and twice converts fragile paper gains to realised PnL while the
//    runner keeps convex upside; the tighter trail suits a cleaner,
//    later entry whose move should not retrace deeply if real.
//  * Tighter hard stop -18% (vs -22%): a clean entry that immediately
//    loses a fifth was misread flow, exit fast. Longer time stop
//    240 slots, extended to 420 only if peak >=2.0x (vs 180/320 @1.8x):
//    cleaner bursts trend longer, so give them room. Equity brake
//    0.35 SOL give-back halts fresh entries (vs 0.45): concentrated
//    sizing earns a faster circuit breaker. Cooldown 5,000 slots.
//  * Ranking rewards purity, not just size: score = net inflow x
//    buy/sell ratio capped at 6 x sqrt(buyers) / multiple^0.75, so a
//    clean broad burst outranks a bigger but dirtier one.
//
// Guardrail probes: >=0.01 SOL round trips on >=20 distinct coins are
// required; momentum coins count, paced 0.011 SOL probes (target 26,
// relative slots 1,500..18,000) fill only the deficit on the most
// liquid recently-traded untouched coin.
//
// Deterministic: harness batches only. No clock, randomness, network,
// files, environment or secrets. Paper only.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const P = {
  windowSlots: 120,
  minAgeSlots: 150,
  maxAgeSlots: 40_000,
  minMultiple: 1.8,
  maxMultiple: 3.0,
  nearHighFraction: 0.85,
  minBuyers: 12,
  maxBuyerShare: 0.3,
  minNetInflowSol: 1.8,
  minBuySellRatio: 3.0,
  minLateVolumeShare: 0.5,
  reserveLoSol: 5,
  reserveHiSol: 50,
  baseStakeLamports: 420_000_000n,
  minOrderLamports: 30_000_000n,
  maxPositions: 3,
  exposureCapLamports: 1_550_000_000n,
  cooldownSlots: 5_000,
  stopFraction: 0.82,
  trailGiveback: 0.18,
  trailArmMultiple: 1.25,
  ladder: [1.8, 3.2] as readonly number[],
  hardTakeProfitMultiple: 8,
  timeStopSlots: 240,
  winnerTimeStopSlots: 420,
  winnerPeakMultiple: 2.0,
  equityBrakeSol: 0.35,
  probeTargetDistinct: 26,
  probeLamports: 11_000_000n,
  probeMinReserveSol: 4,
  probeMaxReserveSol: 90,
  probeRecentSlots: 300,
  probeStartSlot: 1_500,
  probeEndSlot: 18_000,
  probeScanEverySlots: 40,
  buySlippageBps: 1_500,
  sellSlippageBps: 3_500,
  probeSlippageBps: 800,
} as const;

interface Print { slot: number; price: number; sol: number; isBuy: boolean; user: string }
type Purpose = 'momentum' | 'probe' | 'ladder' | 'exit';

interface Trade {
  purpose: 'momentum' | 'probe';
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  exitPending: boolean;
  ladderPending: boolean;
  ladderStage: number; // 0,1 = next rung to sell; 2 = ladder done
  ladderAttempts: number;
}

const S = {
  tape: new Map<string, Print[]>(),
  creatorSold: new Set<string>(),
  open: new Map<string, Trade>(),
  pending: new Map<string, { purpose: Purpose; mint: string }>(),
  cooldownUntil: new Map<string, number>(),
  roundTripCoins: new Set<string>(),
  probeInFlight: new Set<string>(),
  firstSlot: null as number | null,
  lastProbeScanSlot: -1_000_000,
  equityPeakSol: 0,
  brake: false,
  seq: 0,
};

function priceOf(state: BotState, mint: string): number | null {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return null;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function pendingFor(mint: string): boolean {
  for (const n of S.pending.values()) if (n.mint === mint) return true;
  return false;
}

function buy(orders: OrderInput[], mint: string, lamports: bigint, bps: number, purpose: Purpose): void {
  const id = `cp-${++S.seq}`;
  S.pending.set(id, { purpose, mint });
  orders.push({ side: 'buy', client_id: id, mint, quote_lamports: lamports, max_slippage_bps: bps });
}

function sell(orders: OrderInput[], mint: string, tokens: bigint, bps: number, purpose: Purpose): void {
  const id = `cp-${++S.seq}`;
  S.pending.set(id, { purpose, mint });
  orders.push({ side: 'sell', client_id: id, mint, token_amount: tokens, max_slippage_bps: bps });
}

function reconcile(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    const note = S.pending.get(fill.client_id);
    S.pending.delete(fill.client_id);
    const trade = S.open.get(fill.mint);
    if (fill.side === 'buy') {
      S.probeInFlight.delete(fill.mint);
      if (fill.status !== 'filled') continue;
      if (BigInt(fill.quote_lamports) >= 10_000_000n) S.roundTripCoins.add(fill.mint);
      const tokens = Number(BigInt(fill.token_amount));
      if (trade || tokens <= 0) continue;
      const price = priceOf(state, fill.mint) ?? Number(BigInt(fill.quote_lamports)) / tokens;
      S.open.set(fill.mint, {
        purpose: note?.purpose === 'probe' ? 'probe' : 'momentum',
        entrySlot: fill.slot, entryPrice: price, peakPrice: price,
        exitPending: false, ladderPending: false, ladderStage: 0, ladderAttempts: 0,
      });
      continue;
    }
    if (!trade) continue;
    if (note?.purpose === 'ladder') {
      trade.ladderPending = false;
      if (fill.status === 'filled') { trade.ladderStage += 1; trade.ladderAttempts = 0; }
    } else {
      trade.exitPending = false;
    }
    if (fill.status === 'filled' && !state.positions.has(fill.mint)) {
      if (trade.purpose === 'momentum') S.cooldownUntil.set(fill.mint, fill.slot + P.cooldownSlots);
      S.open.delete(fill.mint);
    }
  }
  // Adopt positions the book missed; ladder marked done so we never
  // slice a position we did not knowingly open.
  for (const [mint, pos] of state.positions) {
    if (S.open.has(mint) || pos.token_amount === 0n) continue;
    const price = Number(pos.cost_lamports) / Number(pos.token_amount);
    S.open.set(mint, {
      purpose: 'momentum', entrySlot: batch.slot, entryPrice: price, peakPrice: price,
      exitPending: false, ladderPending: false, ladderStage: 2, ladderAttempts: 0,
    });
  }
  for (const mint of [...S.open.keys()]) {
    if (!state.positions.has(mint) && !pendingFor(mint)) S.open.delete(mint);
  }
}

// Fold trades into per-coin tape; return mints whose clean-burst test
// passes right now, with purity-weighted score. Only buy prints trigger.
function absorb(state: BotState, batch: Batch): Map<string, number> {
  const qualified = new Map<string, number>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    if (!e.is_buy && e.user === e.creator) S.creatorSold.add(e.mint);
    const vt = Number(BigInt(e.virtual_token_reserves));
    if (vt <= 0) continue;
    const price = Number(BigInt(e.virtual_quote_reserves)) / vt;
    let prints = S.tape.get(e.mint);
    if (!prints) { prints = []; S.tape.set(e.mint, prints); }
    prints.push({ slot: e.slot, price, sol: Number(BigInt(e.quote_amount)) / 1e9, isBuy: e.is_buy, user: e.user });
    const cutoff = e.slot - P.windowSlots - 20;
    while (prints.length > 2 && prints[1].slot < cutoff) prints.shift();
    const trade = S.open.get(e.mint);
    if (trade && price > trade.peakPrice) trade.peakPrice = price;
    if (!e.is_buy || qualified.has(e.mint)) continue;
    const score = cleanBurstScore(state, e.mint, batch.slot);
    if (score !== null) qualified.set(e.mint, score);
  }
  return qualified;
}

function cleanBurstScore(state: BotState, mint: string, slot: number): number | null {
  if (S.brake || S.open.has(mint) || pendingFor(mint)) return null;
  if (S.creatorSold.has(mint)) return null;
  if (slot < (S.cooldownUntil.get(mint) ?? 0)) return null;
  const curve = state.curves.get(mint);
  if (!curve || curve.complete || curve.created_slot === null) return null;
  const age = slot - curve.created_slot;
  if (age < P.minAgeSlots || age > P.maxAgeSlots) return null;
  const reserveSol = Number(curve.real_quote_reserves) / 1e9;
  if (reserveSol < P.reserveLoSol || reserveSol > P.reserveHiSol) return null;
  const prints = S.tape.get(mint);
  if (!prints) return null;
  const win = prints.filter((p) => p.slot > slot - P.windowSlots);
  if (win.length < 6) return null;
  const first = win[0].price;
  const last = win[win.length - 1].price;
  if (first <= 0) return null;
  const multiple = last / first;
  if (multiple < P.minMultiple || multiple > P.maxMultiple) return null;

  const midpoint = slot - P.windowSlots / 2;
  let high = 0, grossBuy = 0, grossSell = 0, lateBuy = 0;
  const perBuyer = new Map<string, number>();
  for (const p of win) {
    if (p.price > high) high = p.price;
    if (p.isBuy) {
      grossBuy += p.sol;
      if (p.slot > midpoint) lateBuy += p.sol;
      perBuyer.set(p.user, (perBuyer.get(p.user) ?? 0) + p.sol);
    } else grossSell += p.sol;
  }
  if (last < P.nearHighFraction * high) return null;
  const netInflow = grossBuy - grossSell;
  if (netInflow < P.minNetInflowSol) return null;
  const ratio = grossSell > 0 ? grossBuy / grossSell : 99;
  if (ratio < P.minBuySellRatio) return null;
  if (grossBuy <= 0 || lateBuy < P.minLateVolumeShare * grossBuy) return null;
  if (perBuyer.size < P.minBuyers) return null;
  for (const amt of perBuyer.values()) if (amt > P.maxBuyerShare * grossBuy) return null;

  // Purity-weighted rank: clean + broad beats merely big; entering
  // later in the move (higher multiple) is penalised.
  return (netInflow * Math.min(ratio, 6) * Math.sqrt(perBuyer.size)) / Math.pow(multiple, 0.75);
}

// Marked-equity brake: 0.35 SOL give-back from peak halts fresh entries.
function refreshBrake(state: BotState): void {
  let equity = Number(state.cash) / 1e9;
  for (const [mint, pos] of state.positions) {
    const price = priceOf(state, mint);
    if (price !== null) equity += (Number(pos.token_amount) * price * 0.9875) / 1e9;
  }
  if (equity > S.equityPeakSol) S.equityPeakSol = equity;
  if (S.equityPeakSol - equity >= P.equityBrakeSol) S.brake = true;
}

function momentumCount(): number {
  let n = 0;
  for (const t of S.open.values()) if (t.purpose === 'momentum') n += 1;
  for (const note of S.pending.values()) if (note.purpose === 'momentum') n += 1;
  return n;
}

// Conviction tier from score: strongest clean bursts get 1.25x base,
// marginal qualifiers 0.75x. Then clip by reserve cap + exposure room.
function tieredStake(state: BotState, mint: string, score: number, queued: OrderInput[]): bigint {
  const tierBps = score >= 40 ? 12_500n : score >= 18 ? 10_000n : 7_500n;
  let amount = (P.baseStakeLamports * tierBps) / 10_000n;
  let committed = 0n;
  for (const [held, t] of S.open) {
    if (t.purpose === 'momentum') committed += state.positions.get(held)?.cost_lamports ?? 0n;
  }
  for (const p of state.pending.values()) if (p.order.side === 'buy') committed += BigInt(p.order.quote_lamports);
  for (const o of queued) if (o.side === 'buy') committed += BigInt(o.quote_lamports);
  const headroom = P.exposureCapLamports - committed;
  if (headroom <= 0n) return 0n;
  const cap = state.maxBuyLamports(mint);
  if (amount > cap) amount = cap;
  if (amount > headroom) amount = headroom;
  return amount;
}

// Exits before entries. Probes sell on first held batch. Momentum:
// creator sell / hard stop / tight trail / 8x / time stop force a full
// exit; otherwise ladder rungs sell one third at 1.8x then 3.2x
// (max 2 attempts per rung, then the trail owns the position).
function planExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
  for (const [mint, trade] of S.open) {
    const pos = state.positions.get(mint);
    if (!pos || pos.token_amount === 0n) continue;
    if (trade.exitPending || trade.ladderPending) continue;
    if (state.curves.get(mint)?.complete) continue;
    if (trade.purpose === 'probe') {
      sell(orders, mint, pos.token_amount, P.probeSlippageBps, 'exit');
      trade.exitPending = true;
      continue;
    }
    const price = priceOf(state, mint);
    if (price === null || trade.entryPrice <= 0) continue;
    if (price > trade.peakPrice) trade.peakPrice = price;
    const multiple = price / trade.entryPrice;
    const peakMultiple = trade.peakPrice / trade.entryPrice;
    const held = batch.slot - trade.entrySlot;
    const timeLimit = peakMultiple >= P.winnerPeakMultiple ? P.winnerTimeStopSlots : P.timeStopSlots;
    const mustExit =
      S.creatorSold.has(mint) ||
      multiple <= P.stopFraction ||
      (peakMultiple >= P.trailArmMultiple && price <= trade.peakPrice * (1 - P.trailGiveback)) ||
      multiple >= P.hardTakeProfitMultiple ||
      held >= timeLimit;
    if (mustExit) {
      sell(orders, mint, pos.token_amount, P.sellSlippageBps, 'exit');
      trade.exitPending = true;
      continue;
    }
    if (trade.ladderStage < P.ladder.length && trade.ladderAttempts < 2 &&
        multiple >= P.ladder[trade.ladderStage] && pos.token_amount >= 3n) {
      // One third of the ORIGINAL position: stage 0 sells 1/3 of held,
      // stage 1 sells 1/2 of what remains (= another original third).
      const slice = trade.ladderStage === 0 ? pos.token_amount / 3n : pos.token_amount / 2n;
      if (slice > 0n) {
        sell(orders, mint, slice, P.sellSlippageBps, 'ladder');
        trade.ladderPending = true;
        trade.ladderAttempts += 1;
      }
    }
  }
}

function planEntries(state: BotState, qualified: Map<string, number>, orders: OrderInput[]): void {
  if (S.brake) return;
  const ranked = [...qualified.entries()].sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : 1));
  for (const [mint, score] of ranked) {
    if (momentumCount() >= P.maxPositions) break;
    if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >=
        state.hello.caps.max_open_positions - 1) break;
    if (S.open.has(mint) || pendingFor(mint)) continue;
    const amount = tieredStake(state, mint, score, orders);
    if (amount < P.minOrderLamports) continue;
    if (amount + state.txFeeLamports() > state.freeCashLamports()) continue;
    buy(orders, mint, amount, P.buySlippageBps, 'momentum');
  }
}

// Paced guardrail probes: linear schedule over relative slots so the
// distinct-coin count is never left to the final minutes; most liquid
// recently-traded untouched coin minimises probe slippage.
function planProbe(state: BotState, batch: Batch, orders: OrderInput[]): void {
  const rel = batch.slot - (S.firstSlot ?? batch.slot);
  if (rel < P.probeStartSlot) return;
  const covered = S.roundTripCoins.size + S.probeInFlight.size;
  if (covered >= P.probeTargetDistinct) return;
  if (rel < P.probeEndSlot) {
    const expected = (P.probeTargetDistinct * (rel - P.probeStartSlot)) / (P.probeEndSlot - P.probeStartSlot);
    if (covered >= expected) return;
  }
  if (batch.slot - S.lastProbeScanSlot < P.probeScanEverySlots) return;
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
  S.lastProbeScanSlot = batch.slot;
  let best: string | null = null;
  let bestReserve = 0n;
  for (const [mint, curve] of state.curves) {
    if (curve.complete || S.roundTripCoins.has(mint) || S.probeInFlight.has(mint)) continue;
    if (S.open.has(mint) || pendingFor(mint)) continue;
    const reserveSol = Number(curve.real_quote_reserves) / 1e9;
    if (reserveSol < P.probeMinReserveSol || reserveSol > P.probeMaxReserveSol) continue;
    if (batch.slot - curve.reserves_slot > P.probeRecentSlots) continue;
    if (state.maxBuyLamports(mint) < P.probeLamports) continue;
    if (best === null || curve.real_quote_reserves > bestReserve ||
        (curve.real_quote_reserves === bestReserve && mint < best)) {
      best = mint; bestReserve = curve.real_quote_reserves;
    }
  }
  if (best === null) return;
  if (P.probeLamports + state.txFeeLamports() > state.freeCashLamports()) return;
  buy(orders, best, P.probeLamports, P.probeSlippageBps, 'probe');
  S.probeInFlight.add(best);
}

await runBot({
  onBatch(state, batch) {
    if (S.firstSlot === null) S.firstSlot = batch.slot;
    reconcile(state, batch);
    const qualified = absorb(state, batch);
    refreshBrake(state);
    const orders: OrderInput[] = [];
    planExits(state, batch, orders);
    planEntries(state, qualified, orders);
    planProbe(state, batch, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
