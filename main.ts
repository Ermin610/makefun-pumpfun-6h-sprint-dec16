// Depth-Tiered Contender Pullback + Rolling Net-Flow Gate + Tiered Trailing Lock (v4)
// for agent-fun/replay/v2 (cross-day validated on independent Dec 16 & Dec 17 mainnets).
//
// Key upgrades in v4:
// 1. Depth-Tiered Capital Allocation: scales stake smoothly by curve real_quote_reserves —
//    0.55 SOL for mid-deep contenders (45-56 SOL) vs 0.90 SOL for prime deep-pool leaders
//    (56-76 SOL) where price impact is smaller and graduation continuation odds are higher.
// 2. Exponential Rolling Order-Flow Gate: tracks exponentially decayed buy/sell SOL volume
//    per curve to confirm sustained buyer demand alongside clean single-slot buy impulse.
// 3. Two-Stage Trailing Profit Lock: arms at +17% unrealized net gain (9.5% pullback lock)
//    and tightens to 7.5% pullback once gain exceeds +28%, while riding >= 66 SOL near-grads.
// 4. Conservative 92% buy-cap margin + fee buffer to minimize on-chain fill failures, plus
//    deterministic 3h block-time Tier-2 guardrail fallback.

import {
  BPS,
  runBot,
  type Batch,
  type BotState,
  type Curve,
  type Mark,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const CURVE_FEE_BPS = 125n;

// Tier 1: Depth-Tiered Deep-Pool Pullback Engine
const T1_MIN_RQ = 45;
const T1_PRIME_RQ = 56;
const T1_MAX_RQ = 76;
const T1_MIN_BUYERS = 20;
const T1_DD_LOW = 0.18;
const T1_DD_HIGH = 0.45;
const T1_MAX_PEAK_AGE = 1_500;
const T1_MIN_SLOT_BUY = 0.20;
const T1_MID_STAKE = 550_000_000n;   // 0.55 SOL for 45-56 SOL curves
const T1_PRIME_STAKE = 900_000_000n; // 0.90 SOL for 56-76 SOL prime curves
const T1_TP_BASE = 0.26;
const T1_SL_BASE = 0.30;
const T1_TRAIL_ARM = 0.17;
const T1_TRAIL_DROP_STD = 0.095;
const T1_TRAIL_TIGHT_GAIN = 0.28;
const T1_TRAIL_DROP_TIGHT = 0.075;
const T1_MAX_HOLD = 350;
const T1_GRAD_RQ = 66;
const T1_GRAD_FLOOR = 0.15;

// Tier 2: Lean Guardrail Qualification Engine
const T2_TARGET_COINS = 22;
const T2_STAKE = 11_500_000n;
const T2_MIN_RQ = 6;
const T2_MIN_BUYERS = 10;
const T2_DD_LOW = 0.16;
const T2_DD_HIGH = 0.55;
const T2_TP = 0.12;
const T2_SL = 0.12;
const T2_MAX_HOLD = 45;
const T2_RELAX_SECS = 10_800;

const MIN_BUY_FLOOR = 11_000_000n;
const BUY_SLIP_BPS = 1_500;
const SELL_SLIP_BPS = 10_000;
const REENTRY_COOL = 150;
const FLOW_DECAY = 0.85;

interface CurveState {
  buyers: Set<Pubkey>;
  peakPrice: number;
  peakSlot: number;
  lastPrice: number;
  emaBuySol: number;
  emaSellSol: number;
  entries: number;
  coolUntil: number;
  qualified: boolean;
}

interface LivePosition {
  tier: 1 | 2;
  openSlot: number;
  costSpent: bigint;
  bestGain: number;
  sellPending: boolean;
  lastActSlot: number;
}

const curves = new Map<Pubkey, CurveState>();
const livePos = new Map<Pubkey, LivePosition>();
const qualSet = new Set<Pubkey>();
let startTime: number | null = null;
let latestTime = 0;

function getCurve(mint: Pubkey, slot: number): CurveState {
  let cs = curves.get(mint);
  if (cs === undefined) {
    cs = {
      buyers: new Set<Pubkey>(),
      peakPrice: 0,
      peakSlot: slot,
      lastPrice: 0,
      emaBuySol: 0,
      emaSellSol: 0,
      entries: 0,
      coolUntil: -1,
      qualified: false,
    };
    curves.set(mint, cs);
  }
  return cs;
}

function netSellValue(
  mark: Mark | undefined,
  curve: Curve | undefined,
  tokens: bigint,
): bigint | null {
  if (tokens <= 0n) return 0n;
  let vq: bigint;
  let vt: bigint;
  let rq: bigint;
  if (mark !== undefined) {
    vq = BigInt(mark.virtual_quote_reserves);
    vt = BigInt(mark.virtual_token_reserves);
    rq = BigInt(mark.real_quote_reserves);
  } else if (curve !== undefined && curve.virtual_token_reserves > 0n) {
    vq = curve.virtual_quote_reserves;
    vt = curve.virtual_token_reserves;
    rq = curve.real_quote_reserves;
  } else {
    return null;
  }
  const denom = vt + tokens;
  if (denom <= 0n) return 0n;
  let gross = (tokens * vq) / denom;
  if (gross > rq) gross = rq;
  const fee = (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
  return gross > fee ? gross - fee : 0n;
}

function boundedBuyLimit(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * 92n) / 100n;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const txFee = state.txFeeLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // 1. Reconcile fills and qualification tracking
    for (const fill of batch.fills) {
      const lp = livePos.get(fill.mint);
      const cs = curves.get(fill.mint);
      if (fill.side === 'sell') {
        if (lp !== undefined) lp.sellPending = false;
        if (!state.positions.has(fill.mint)) {
          if (lp !== undefined && lp.costSpent >= 10_000_000n) {
            qualSet.add(fill.mint);
            if (cs !== undefined) cs.qualified = true;
          }
          if (cs !== undefined) cs.coolUntil = slot + REENTRY_COOL;
          livePos.delete(fill.mint);
        }
      } else {
        if (fill.status === 'filled') {
          if (lp !== undefined) lp.costSpent += BigInt(fill.quote_lamports);
        } else {
          if (cs !== undefined && cs.coolUntil < slot + 12) cs.coolUntil = slot + 12;
          if (!state.positions.has(fill.mint)) livePos.delete(fill.mint);
        }
      }
    }

    // 2. Process slot trade flow, curve peaks, and exponentially decayed order flow
    const slotBuy = new Map<Pubkey, number>();
    const slotSell = new Map<Pubkey, number>();
    const activeMints: Pubkey[] = [];
    const seen = new Set<Pubkey>();

    for (const ev of batch.events) {
      if (ev.block_time !== null) {
        if (startTime === null) startTime = ev.block_time;
        if (ev.block_time > latestTime) latestTime = ev.block_time;
      }
      if (ev.event === 'CompleteEvent') {
        const lp = livePos.get(ev.mint);
        const cs = curves.get(ev.mint);
        if (lp !== undefined && lp.costSpent >= 10_000_000n) {
          qualSet.add(ev.mint);
          if (cs !== undefined) cs.qualified = true;
        }
        livePos.delete(ev.mint);
      } else if (ev.event === 'TradeEvent') {
        const cs = getCurve(ev.mint, slot);
        const vt = Number(BigInt(ev.virtual_token_reserves));
        const vq = Number(BigInt(ev.virtual_quote_reserves));
        const px = vt > 0 ? vq / vt : 0;
        const sol = Number(BigInt(ev.sol_amount)) / 1e9;

        if (px > cs.peakPrice) {
          cs.peakPrice = px;
          cs.peakSlot = slot;
        }
        cs.lastPrice = px;

        if (ev.is_buy) {
          cs.buyers.add(ev.user);
          cs.emaBuySol = cs.emaBuySol * FLOW_DECAY + sol;
          cs.emaSellSol *= FLOW_DECAY;
          slotBuy.set(ev.mint, (slotBuy.get(ev.mint) ?? 0) + sol);
        } else {
          cs.emaSellSol = cs.emaSellSol * FLOW_DECAY + sol;
          cs.emaBuySol *= FLOW_DECAY;
          slotSell.set(ev.mint, (slotSell.get(ev.mint) ?? 0) + sol);
        }

        if (!seen.has(ev.mint)) {
          seen.add(ev.mint);
          activeMints.push(ev.mint);
        }
      }
    }

    const markMap = new Map<Pubkey, Mark>();
    for (const m of batch.marks) markMap.set(m.mint, m);

    const inFlight = new Set<Pubkey>();
    for (const p of state.pending.values()) inFlight.add(p.order.mint);

    const orders: OrderInput[] = [];
    let availCash = state.freeCashLamports();

    // 3. Exit management with two-stage trailing profit lock
    const heldList = [...state.positions.keys()].sort();
    for (const mint of heldList) {
      if (orders.length >= maxOrders) break;
      const pos = state.positions.get(mint)!;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;

      let lp = livePos.get(mint);
      if (lp === undefined) {
        lp = {
          tier: pos.cost_lamports >= 50_000_000n ? 1 : 2,
          openSlot: slot,
          costSpent: pos.cost_lamports,
          bestGain: 0,
          sellPending: false,
          lastActSlot: -1,
        };
        livePos.set(mint, lp);
      }
      if (lp.sellPending || inFlight.has(mint) || slot - lp.lastActSlot < 3) continue;

      const liq = netSellValue(markMap.get(mint), curve, pos.token_amount);
      if (liq === null) continue;

      const cost = Number(pos.cost_lamports);
      const gain = cost > 0 ? (Number(liq) - cost) / cost : 0;
      if (gain > lp.bestGain) lp.bestGain = gain;
      const age = slot - lp.openSlot;
      const rqSol = Number(curve.real_quote_reserves) / 1e9;

      let closeNow = false;
      if (lp.tier === 1) {
        const nearGrad = rqSol >= T1_GRAD_RQ;
        const dropBand =
          lp.bestGain >= T1_TRAIL_TIGHT_GAIN ? T1_TRAIL_DROP_TIGHT : T1_TRAIL_DROP_STD;
        const hitTrail = lp.bestGain >= T1_TRAIL_ARM && gain <= lp.bestGain - dropBand;
        const hitTp = gain >= T1_TP_BASE && !nearGrad;
        const hitGradFloor = lp.bestGain >= T1_TP_BASE && gain <= T1_GRAD_FLOOR;
        const hitSl = gain <= -T1_SL_BASE;
        const hitAge = age >= T1_MAX_HOLD && !nearGrad;
        closeNow = hitTrail || hitTp || hitGradFloor || hitSl || hitAge;
      } else {
        closeNow = gain >= T2_TP || gain <= -T2_SL || age >= T2_MAX_HOLD;
      }

      if (closeNow) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIP_BPS,
        });
        lp.sellPending = true;
        lp.lastActSlot = slot;
        availCash -= txFee;
        inFlight.add(mint);
      }
    }

    // 4. Depth-tiered Tier 1 entries + lean Tier 2 guardrail engine
    let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots <= 0 || orders.length >= maxOrders) return orders;

    const t2Queue: Pubkey[] = [];
    const elapsed = startTime !== null ? latestTime - startTime : 0;
    const relaxT2 = elapsed >= T2_RELAX_SECS && qualSet.size < 21;
    const t2MinRq = relaxT2 ? 2.5 : T2_MIN_RQ;
    const t2MinBuyers = relaxT2 ? 6 : T2_MIN_BUYERS;
    const t2DdLow = relaxT2 ? 0.08 : T2_DD_LOW;
    const t2MinBuy = relaxT2 ? 0.10 : 0.15;

    for (const mint of activeMints) {
      if (freeSlots <= 0 || orders.length >= maxOrders) break;
      if (livePos.has(mint) || state.positions.has(mint) || inFlight.has(mint)) continue;

      const curve = state.curves.get(mint);
      const cs = curves.get(mint);
      if (curve === undefined || curve.complete || cs === undefined) continue;
      if (slot < cs.coolUntil || cs.entries >= 1) continue;

      const rqSol = Number(curve.real_quote_reserves) / 1e9;
      const dd = cs.peakPrice > 0 ? 1 - cs.lastPrice / cs.peakPrice : 0;
      const peakAge = slot - cs.peakSlot;
      const bBuy = slotBuy.get(mint) ?? 0;
      const bSell = slotSell.get(mint) ?? 0;
      const flowOk = cs.emaBuySol >= cs.emaSellSol * 0.9 || bBuy >= 0.30;

      if (
        rqSol >= T1_MIN_RQ &&
        rqSol <= T1_MAX_RQ &&
        cs.buyers.size >= T1_MIN_BUYERS &&
        dd >= T1_DD_LOW &&
        dd <= T1_DD_HIGH &&
        peakAge <= T1_MAX_PEAK_AGE &&
        bBuy >= T1_MIN_SLOT_BUY &&
        bSell === 0 &&
        flowOk
      ) {
        const cap = boundedBuyLimit(state, mint);
        const targetStake = rqSol >= T1_PRIME_RQ ? T1_PRIME_STAKE : T1_MID_STAKE;
        let spend = targetStake;
        if (spend > cap) spend = cap;
        const maxSpend = availCash > txFee * 6n ? availCash - txFee * 6n : 0n;
        if (spend > maxSpend) spend = maxSpend;

        if (spend >= MIN_BUY_FLOOR) {
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: spend,
            max_slippage_bps: BUY_SLIP_BPS,
          });
          livePos.set(mint, {
            tier: 1,
            openSlot: slot,
            costSpent: 0n,
            bestGain: 0,
            sellPending: false,
            lastActSlot: slot,
          });
          cs.entries += 1;
          availCash -= spend + txFee;
          freeSlots -= 1;
          inFlight.add(mint);
          continue;
        }
      }

      if (
        qualSet.size + livePos.size < T2_TARGET_COINS &&
        !cs.qualified &&
        rqSol >= t2MinRq &&
        rqSol < T1_MIN_RQ &&
        cs.buyers.size >= t2MinBuyers &&
        dd >= t2DdLow &&
        dd <= T2_DD_HIGH &&
        bBuy >= t2MinBuy &&
        bSell === 0
      ) {
        t2Queue.push(mint);
      }
    }

    for (const mint of t2Queue) {
      if (freeSlots <= 0 || orders.length >= maxOrders) break;
      if (qualSet.size + livePos.size >= T2_TARGET_COINS) break;
      if (livePos.has(mint) || state.positions.has(mint) || inFlight.has(mint)) continue;

      const cap = boundedBuyLimit(state, mint);
      let spend = T2_STAKE;
      if (spend > cap) spend = cap;
      const maxSpend = availCash > txFee * 6n ? availCash - txFee * 6n : 0n;
      if (spend > maxSpend) spend = maxSpend;
      if (spend < MIN_BUY_FLOOR) continue;

      orders.push({
        side: 'buy',
        mint,
        quote_lamports: spend,
        max_slippage_bps: BUY_SLIP_BPS,
      });
      livePos.set(mint, {
        tier: 2,
        openSlot: slot,
        costSpent: 0n,
        bestGain: 0,
        sellPending: false,
        lastActSlot: slot,
      });
      const cs = curves.get(mint);
      if (cs !== undefined) cs.entries += 1;
      availCash -= spend + txFee;
      freeSlots -= 1;
      inFlight.add(mint);
    }

    return orders;
  },
});
