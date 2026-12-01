// Burst-breakout strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most new pump.fun coins die fast; a few burst upward on a wave of fresh buyers.
// This bot buys one small fixed stake when a young curve shows a short, sharp burst of
// buying — several distinct buyers pushing net SOL in and the price up inside one short
// window — and exits the whole position on a fixed take-profit, a fixed stop-loss, a
// fade of inflow, or a time limit. One buy per entry, no pyramiding, no leverage, no
// shorts, no network calls: every decision comes from the batch stream alone.
//
// The harness calls onBatch once per batch, handing it the slot, that slot's events,
// the marks and the fills of the orders decided on earlier slots. Determinism by
// construction: no clock, no environment reads, no randomness; iteration follows
// insertion-ordered maps fed by the batch stream in arrival order.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface BurstParams {
  /** Entry window, in slots. */
  window: number;
  /** Buy trades inside the window. */
  minBuys: number;
  /** Distinct buying wallets inside the window. */
  minBuyers: number;
  /** Largest single wallet's share of the window's buy SOL (avoid one-whale pumps). */
  maxBuyerShare: number;
  /** Net SOL in (buys minus sells) inside the window. */
  minNetSol: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far inside one window. */
  maxPriceUp: number;
  /** Price now as a share of the window's high. */
  nearHigh: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** SOL per position (one buy, no adds). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when close value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Exit when close value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: once value reaches cost * (1 + trailArm), exit below peak * (1 - trail). */
  trail: number;
  trailArm: number;
  /** Exit window for the fade rule, in slots. */
  fadeWindow: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeNetSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most positions open at once (caps.max_open_positions is 5). */
  maxPositions: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing: target distinct coins and fills over the pace window. */
  probeTargetCoins: number;
  probeTargetFills: number;
  probePaceSecs: number;
  /** SOL for one guardrail probe round trip. */
  probeSol: number;
}

export const DEFAULT_PARAMS: BurstParams = {
  window: 20,
  minBuys: 8,
  minBuyers: 6,
  maxBuyerShare: 0.5,
  minNetSol: 2.0,
  minPriceUp: 0.2,
  maxPriceUp: 0.8,
  nearHigh: 0.95,
  minAge: 500,
  minRqSol: 2,
  maxRqSol: 80,
  stakeSol: 0.2,
  minBuySol: 0.02,
  buySlipBps: 1500,
  takeProfit: 4.0,
  stopLoss: 0.15,
  trail: 0.25,
  trailArm: 0.15,
  fadeWindow: 15,
  fadeNetSol: 0.5,
  maxHold: 3000,
  cooldown: 100,
  maxEntries: 2,
  maxPositions: 5,
  maxExposureSol: 2,
  probeTargetCoins: 25,
  probeTargetFills: 200,
  probePaceSecs: 21600,
  probeSol: 0.02,
};

const LAMPORTS = 1e9;
/** Curve fee: protocol 95 bps + creator 30 bps. */
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  invested: number;
  peakValue: number;
  exiting: boolean;
  filled: boolean;
}

export function createStrategy(p: BurstParams = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Guardrail probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Entry signal on a curve's tape at slot `now`: a short burst of distinct buyers. */
  const burstSignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    let buys = 0;
    let buySol = 0;
    let sellSol = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const buyers = new Set<string>();
    const buyByUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buys++;
        buySol += tr.sol;
        buyers.add(tr.user);
        buyByUser.set(tr.user, (buyByUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || buyers.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    // No single wallet may dominate the window's buying: one whale pumping alone
    // is not a burst of fresh buyers.
    let topBuy = 0;
    for (const v of buyByUser.values()) if (v > topBuy) topBuy = v;
    if (buySol > 0 && topBuy > p.maxBuyerShare * buySol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Close value of `tokens` on a curve at virtual reserves (vq, vt), in SOL. */
  const closeValue = (tokens: number, vq: number, vt: number, txSol: number): number => {
    if (vt + tokens <= 0) return -txSol;
    return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: take-profit, stop-loss, fade of inflow, or time limit.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = closeValue(tokens, vq, vt, txSol);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        // Trailing stop: once the position is up by trailArm, bank it if it gives
        // back more than `trail` of its peak — winners get room to run, losers do not.
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(tapeOf(mint), now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Guardrail probes: sell the whole probe as soon as its buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Then entries: one fixed-size buy per burst signal.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = Math.min(
        p.maxPositions - held.size,
        state.hello.caps.max_open_positions - state.committedPositionCount(),
      );
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        if (slotsLeft <= 0) break;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!burstSignal(t, now, rqSol)) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + txSol;
        exposure += amount;
        held.set(mint, { opened: now, invested: amount, peakValue: 0, exiting: false, filled: false });
        t.entries++;
        slotsLeft--;
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace, so the
      // run still clears the minimum round trips over at least 20 distinct coins.
      if (firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.probePaceSecs);
        const needCoins = myCoins.size < Math.ceil(p.probeTargetCoins * pace);
        const needFills = myFills < Math.ceil(p.probeTargetFills * pace);
        if ((needCoins || needFills) && slotsLeft > 0) {
          for (const mint of traded) {
            if (orders.length >= cap || slotsLeft <= 0) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
            if (state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeSol * 100 * 1.5) continue;
            if (free < p.probeSol + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.add(mint);
            free -= p.probeSol + txSol;
            slotsLeft--;
          }
        }
      }
      return orders;
    },
  };
}
