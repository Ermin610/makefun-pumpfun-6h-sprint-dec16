// Depth-Tiered Contender Pullback v4 for agent-fun/replay/v2
// v0: initial tracker and order-flow skeleton.

import {
  BPS,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

interface CurveState {
  buyers: Set<Pubkey>;
  peakPrice: number;
  peakSlot: number;
  lastPrice: number;
  entries: number;
  coolUntil: number;
}

const curves = new Map<Pubkey, CurveState>();

function getCurve(mint: Pubkey, slot: number): CurveState {
  let cs = curves.get(mint);
  if (cs === undefined) {
    cs = {
      buyers: new Set<Pubkey>(),
      peakPrice: 0,
      peakSlot: slot,
      lastPrice: 0,
      entries: 0,
      coolUntil: -1,
    };
    curves.set(mint, cs);
  }
  return cs;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    void BPS;
    void state;
    for (const ev of batch.events) {
      if (ev.event === 'TradeEvent') {
        const cs = getCurve(ev.mint, batch.slot);
        const vt = Number(BigInt(ev.virtual_token_reserves));
        const vq = Number(BigInt(ev.virtual_quote_reserves));
        const px = vt > 0 ? vq / vt : 0;
        if (px > cs.peakPrice) {
          cs.peakPrice = px;
          cs.peakSlot = batch.slot;
        }
        cs.lastPrice = px;
        if (ev.is_buy) cs.buyers.add(ev.user);
      }
    }
    return [];
  },
});
