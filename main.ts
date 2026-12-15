// Ladder Harvest: a deterministic paper-trading bot for the pump.fun 6h
// replay.
//
// Design, from what the dev window actually rewarded:
//   * Chasing vertical launches loses; buying strength at any price loses.
//     The fills that paid were patient ones. Every order here carries zero
//     (or near-zero) slippage tolerance, so a buy only fills if the price did
//     not run away during the two-slot latency and a sell only fills if the
//     price did not fall through the floor in the meantime. Rejected orders
//     are free, so the bot simply retries on the next batch: it only ever
//     transacts at prices it chose.
//   * Survivor curves oscillate violently. A ladder turns that oscillation
//     into inventory turnover: seed small on an organic curve (broad buyer
//     base, no single wallet dominating flow, real reserve already present),
//     add a tranche each time price steps down while the reserve stays
//     healthy, and harvest a tranche each time price steps up through the
//     average cost. Steps are wide enough to clear the ~2.5% round-trip
//     curve fees plus impact.
//   * Size follows proof. Tranches grow as a coin keeps its reserve and the
//     ladder keeps harvesting; a coin whose reserve collapses is exited and
//     cooled down, and an equity drawdown brake shrinks new risk long before
//     the 50% guardrail.
//   * A tiny probe lane keeps the 20-coin round-trip guardrail fed so the
//     ladder book never forces trades for qualification.
//
// Everything is a pure function of the batches seen: no clock, no randomness,
// no network, no files. Parameters live in one object so the offline sweep
// and the shipped bot run identical code.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

export interface Params {
  // seed entry
  seedMinReserve: number;
  seedMaxReserve: number;
  seedMaxAge: number;
  seedMinAge: number;
  seedMinOffPeak: number;
  seedMaxOffPeak: number;
  seedMinBuyers: number;
  seedMaxBuyerShare: number;
  seedMaxSellRatio: number;
  seedMinNet90: number;
  dipMinReserve: number;
  dipMinOffPeak: number;
  dipMaxOffPeak: number;
  // ladder
  seedSol: number;
  addStepDown: number;
  addStepUp: number;
  addMinNet90: number;
  addClockSlots: number;
  addSizeMult: number;
  maxTranches: number;
  maxExposureSol: number;
  maxExposureEquityFrac: number;
  harvestGain: number;
  harvestFrac: number;
  harvestStepUp: number;
  minReserveHold: number;
  // exits
  reserveCollapseFrac: number;
  peakDropExit: number;
  maxHoldSlots: number;
  staleSlots: number;
  // probes
  probeSol: number;
  maxProbes: number;
  probeTakeProfit: number;
  probeStop: number;
  probeTimeStopSlots: number;
  // execution / bookkeeping
  buySlippageBps: number;
  sellSlippageBps: number;
  reentryCooldown: number;
  lossCooldown: number;
  maxEntriesPerMint: number;
}

export const DEFAULT_PARAMS: Params = {
  seedMinReserve: 14,
  seedMaxReserve: 70,
  seedMaxAge: 12000,
  seedMinAge: 120,
  seedMinOffPeak: 0.16,
  seedMaxOffPeak: 0.55,
  seedMinBuyers: 6,
  seedMaxBuyerShare: 0.6,
  seedMaxSellRatio: 0.7,
  seedMinNet90: 2,
  dipMinReserve: 14,
  dipMinOffPeak: 0.16,
  dipMaxOffPeak: 0.55,
  seedSol: 0.6,
  addStepDown: 9,
  addStepUp: 0,
  addMinNet90: 1,
  addClockSlots: 30,
  addSizeMult: 1,
  maxTranches: 20,
  maxExposureSol: 3,
  maxExposureEquityFrac: 0.3,
  harvestGain: 0.22,
  harvestFrac: 0.8,
  harvestStepUp: 0.08,
  minReserveHold: 6,
  reserveCollapseFrac: 0.4,
  peakDropExit: 0.15,
  maxHoldSlots: 800,
  staleSlots: 900,
  probeSol: 0.025,
  maxProbes: 2,
  probeTakeProfit: 0.22,
  probeStop: -0.1,
  probeTimeStopSlots: 220,
  buySlippageBps: 0,
  sellSlippageBps: 0,
  reentryCooldown: 250,
  lossCooldown: 1600,
  maxEntriesPerMint: 2,
};

interface TradeTick {
  slot: number;
  net: number;
  user: string;
  isBuy: boolean;
}

interface MintInfo {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  trades: number;
  buyVol: number;
  sellVol: number;
  creatorSellVol: number;
  buyerVol: Map<string, number>;
  ticks: TradeTick[];
  peakPrice: number;
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
}

type Lane = 'core' | 'probe';

interface PosInfo {
  lane: Lane;
  firstBuySlot: number;
  entryReserve: number;
  peakPrice: number;
  lastBuyPrice: number;
  lastBuySlot: number;
  lastSellPrice: number;
  tranches: number;
  harvests: number;
  lockedNearComplete: boolean;
}

interface Flow {
  net: number;
  buyVol: number;
  sellVol: number;
  buyers: number;
}

interface Candidate {
  mint: string;
  lane: Lane;
  score: number;
  reserve: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const mints = new Map<string, MintInfo>();
  const positions = new Map<string, PosInfo>();
  const intendedLane = new Map<string, Lane>();
  const soldMints = new Set<string>();
  let peakEquity = 0;
  let lastPeriodicScan = -1000;

  const infoFor = (mint: string): MintInfo => {
    let info = mints.get(mint);
    if (info === undefined) {
      info = {
        mint,
        createdSlot: null,
        creator: null,
        trades: 0,
        buyVol: 0,
        sellVol: 0,
        creatorSellVol: 0,
        buyerVol: new Map(),
        ticks: [],
        peakPrice: 0,
        lastTradeSlot: -1,
        entries: 0,
        cooldownUntil: 0,
      };
      mints.set(mint, info);
    }
    return info;
  };

  const priceOf = (state: BotState, mint: string): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  };

  const reserveOf = (state: BotState, mint: string): number => {
    const curve = state.curves.get(mint);
    return curve === undefined ? 0 : Number(curve.real_quote_reserves) / LAMPORTS;
  };

  const flowSince = (info: MintInfo, slot: number, window: number): Flow => {
    let net = 0;
    let buyVol = 0;
    let sellVol = 0;
    const buyers = new Set<string>();
    for (let i = info.ticks.length - 1; i >= 0; i--) {
      const t = info.ticks[i];
      if (slot - t.slot > window) break;
      net += t.net;
      if (t.isBuy) {
        buyVol += t.net;
        buyers.add(t.user);
      } else {
        sellVol -= t.net;
      }
    }
    return { net, buyVol, sellVol, buyers: buyers.size };
  };

  const pendingSide = (state: BotState, mint: string, side: 'buy' | 'sell'): boolean => {
    for (const pend of state.pending.values()) {
      if (pend.order.mint === mint && pend.order.side === side) return true;
    }
    return false;
  };

  const observe = (state: BotState, batch: Batch): Set<string> => {
    const touched = new Set<string>();
    for (const e of batch.events) {
      touched.add(e.mint);
      const info = infoFor(e.mint);
      if (e.event === 'CreateEvent') {
        info.createdSlot = e.slot;
        info.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const vol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        info.trades++;
        info.lastTradeSlot = e.slot;
        if (e.is_buy) {
          info.buyVol += vol;
          info.buyerVol.set(e.user, (info.buyerVol.get(e.user) ?? 0) + vol);
        } else {
          info.sellVol += vol;
          if (info.creator !== null && e.user === info.creator) info.creatorSellVol += vol;
        }
        info.ticks.push({ slot: e.slot, net: e.is_buy ? vol : -vol, user: e.user, isBuy: e.is_buy });
        if (info.ticks.length > 6000) info.ticks.splice(0, info.ticks.length - 6000);
        const price = priceOf(state, e.mint);
        if (price > info.peakPrice) info.peakPrice = price;
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const price = priceOf(state, f.mint);
      if (f.side === 'buy') {
        const existing = positions.get(f.mint);
        if (existing === undefined) {
          positions.set(f.mint, {
            lane: intendedLane.get(f.mint) ?? 'core',
            firstBuySlot: batch.slot,
            entryReserve: reserveOf(state, f.mint),
            peakPrice: price,
            lastBuyPrice: price,
            lastBuySlot: batch.slot,
            lastSellPrice: 0,
            tranches: 1,
            harvests: 0,
            lockedNearComplete: false,
          });
        } else {
          existing.tranches++;
          existing.lastBuyPrice = price;
          existing.lastBuySlot = batch.slot;
        }
      } else {
        soldMints.add(f.mint);
        const existing = positions.get(f.mint);
        if (existing !== undefined) {
          existing.harvests++;
          existing.lastSellPrice = price;
        }
      }
    }
    for (const mint of [...positions.keys()]) {
      if (state.positions.has(mint) || pendingSide(state, mint, 'buy')) continue;
      positions.delete(mint);
      intendedLane.delete(mint);
      const info = infoFor(mint);
      info.cooldownUntil = Math.max(info.cooldownUntil, batch.slot + p.reentryCooldown);
    }
    return touched;
  };

  const equitySol = (state: BotState): number => {
    let equity = Number(state.cash) / LAMPORTS;
    for (const [mint, holding] of state.positions) {
      equity += (Number(holding.token_amount) * priceOf(state, mint)) / LAMPORTS;
    }
    return equity;
  };

  const maxBuyerShare = (info: MintInfo): number => {
    if (info.buyVol <= 0) return 1;
    let max = 0;
    for (const vol of info.buyerVol.values()) if (vol > max) max = vol;
    return max / info.buyVol;
  };

  const scoreCandidate = (state: BotState, info: MintInfo, slot: number): Candidate | null => {
    const curve = state.curves.get(info.mint);
    if (curve === undefined || curve.complete) return null;
    if (state.positions.has(info.mint) || pendingSide(state, info.mint, 'buy')) return null;
    if (slot < info.cooldownUntil || info.entries >= p.maxEntriesPerMint) return null;
    if (info.createdSlot === null) return null;
    const age = slot - info.createdSlot;
    const reserve = reserveOf(state, info.mint);
    const price = priceOf(state, info.mint);
    const sellRatio = info.sellVol / Math.max(0.01, info.buyVol);
    if (info.creatorSellVol > 0.35 * Math.max(0.01, info.buyVol)) return null;

    // Organic seed: real reserve, broad buyer base, no dominant wallet,
    // selling contained, fresh net inflow. A dip off the peak on a bigger
    // reserve scores higher: the ladder wants oscillation room, not a top.
    const offPeakNow = info.peakPrice > 0 ? 1 - price / info.peakPrice : 0;
    if (
      age >= p.seedMinAge &&
      age <= p.seedMaxAge &&
      offPeakNow >= p.seedMinOffPeak &&
      offPeakNow <= p.seedMaxOffPeak &&
      reserve >= p.seedMinReserve &&
      reserve <= p.seedMaxReserve &&
      info.buyerVol.size >= p.seedMinBuyers &&
      maxBuyerShare(info) <= p.seedMaxBuyerShare &&
      sellRatio <= p.seedMaxSellRatio
    ) {
      const flow = flowSince(info, slot, 90);
      if (flow.net >= p.seedMinNet90) {
        const offPeak = info.peakPrice > 0 ? 1 - price / info.peakPrice : 0;
        const dipBonus = reserve >= p.dipMinReserve && offPeak >= p.dipMinOffPeak && offPeak <= p.dipMaxOffPeak ? 3 : 0;
        const score =
          10 + Math.log1p(reserve) * 1.8 + Math.min(4, flow.net * 0.7) + dipBonus - sellRatio * 4 - maxBuyerShare(info) * 3;
        return { mint: info.mint, lane: 'core', score, reserve };
      }
    }

    if (soldMints.size + state.committedPositionCount() < 26 && age <= 900 && reserve >= 3.5 && sellRatio <= 0.35) {
      const flow = flowSince(info, slot, 60);
      if (flow.net >= 0.5) {
        return { mint: info.mint, lane: 'probe', score: 1 + Math.log1p(reserve), reserve };
      }
    }
    return null;
  };

  const sellOrder = (state: BotState, mint: string, fraction: number, slippageBps: number): OrderInput | null => {
    const holding = state.positions.get(mint);
    if (holding === undefined || holding.token_amount === 0n) return null;
    if (pendingSide(state, mint, 'sell')) return null;
    let amount: bigint;
    if (fraction >= 0.999) {
      amount = holding.token_amount;
    } else {
      amount = (holding.token_amount * BigInt(Math.round(fraction * 1000))) / 1000n;
      const restValue = (Number(holding.token_amount - amount) * priceOf(state, mint)) / LAMPORTS;
      if (restValue < 0.02) amount = holding.token_amount;
    }
    if (amount === 0n) return null;
    return { side: 'sell', mint, token_amount: amount, max_slippage_bps: slippageBps };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const touched = observe(state, batch);
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFee = Number(state.txFeeLamports()) / LAMPORTS;
      let freeCash = Number(state.freeCashLamports()) / LAMPORTS;

      const equity = equitySol(state);
      if (equity > peakEquity) peakEquity = equity;
      const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const riskScale = drawdown > 0.28 ? 0.3 : drawdown > 0.18 ? 0.55 : drawdown > 0.1 ? 0.8 : 1;

      const periodic = slot - lastPeriodicScan >= 25;
      if (periodic) lastPeriodicScan = slot;

      // ---- ladder management on held positions -------------------------------
      for (const [mint, holding] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (!touched.has(mint) && !periodic) continue;
        const info = infoFor(mint);
        const pos = positions.get(mint);
        const price = priceOf(state, mint);
        if (price <= 0 || pos === undefined) continue;
        if (price > pos.peakPrice) pos.peakPrice = price;
        const cost = Number(holding.cost_lamports) / LAMPORTS;
        const value = (Number(holding.token_amount) * price) / LAMPORTS;
        const gain = cost > 0 ? value / cost - 1 : 0;
        const reserve = reserveOf(state, mint);
        const heldSlots = slot - pos.firstBuySlot;

        if (pos.lane === 'probe') {
          if (gain >= p.probeTakeProfit || gain <= p.probeStop || heldSlots > p.probeTimeStopSlots) {
            const order = sellOrder(state, mint, 1, p.sellSlippageBps);
            if (order !== null) orders.push(order);
          }
          continue;
        }

        // Full exit: the curve is dying (reserve collapsed), price has given
        // back most of a real run, the position is stale, or it has simply
        // been held too long without the ladder paying.
        const reserveDead = reserve < Math.max(2, pos.entryReserve * p.reserveCollapseFrac);
        const peakGivenBack = pos.peakPrice > 0 && price < pos.peakPrice * (1 - p.peakDropExit) && gain < 0.1;
        const stale = slot - info.lastTradeSlot > p.staleSlots;
        const tooLong = heldSlots > p.maxHoldSlots && gain < 0.3;
        if (reserveDead || peakGivenBack || stale || tooLong) {
          // A dying curve gets a wide slippage exit: getting out matters more
          // than the last percent. Other exits stay patient.
          const order = sellOrder(state, mint, 1, reserveDead ? 6000 : p.sellSlippageBps);
          if (order !== null) {
            orders.push(order);
            if (gain < 0) info.cooldownUntil = Math.max(info.cooldownUntil, slot + p.lossCooldown);
          }
          continue;
        }

        // Near completion: lock half, let the rest ride into the close.
        if (reserve >= 72 && gain > 0.3 && !pos.lockedNearComplete) {
          const order = sellOrder(state, mint, 0.5, p.sellSlippageBps);
          if (order !== null) {
            orders.push(order);
            pos.lockedNearComplete = true;
            continue;
          }
        }

        // Harvest: price is a step above average cost and a step above the
        // last harvest, so each sale banks a fresh slice of oscillation.
        const steppedUp = pos.lastSellPrice === 0 || price >= pos.lastSellPrice * (1 + p.harvestStepUp);
        if (gain >= p.harvestGain && steppedUp) {
          const order = sellOrder(state, mint, p.harvestFrac, p.sellSlippageBps);
          if (order !== null) {
            orders.push(order);
            continue;
          }
        }

        // Ladder add: price stepped down from the last buy while the reserve
        // is still healthy and selling is not overwhelming the curve.
        const steppedDown = pos.lastBuyPrice > 0 && price <= pos.lastBuyPrice * (1 - p.addStepDown);
        const steppedUpForAdd =
          p.addStepUp > 0 && pos.lastBuyPrice > 0 && price >= pos.lastBuyPrice * (1 + p.addStepUp);
        const clockAdd = p.addClockSlots > 0 && slot - pos.lastBuySlot >= p.addClockSlots;
        if (
          (steppedDown || steppedUpForAdd || clockAdd) &&
          pos.tranches < p.maxTranches &&
          reserve >= p.minReserveHold &&
          !pendingSide(state, mint, 'buy')
        ) {
          const flow = flowSince(info, slot, 90);
          const sellShare = flow.sellVol / Math.max(0.01, flow.buyVol + flow.sellVol);
          const exposureCap = Math.min(p.maxExposureSol, equity * p.maxExposureEquityFrac) * riskScale;
          const headroom = exposureCap - cost;
          if (sellShare <= 0.75 && flow.net >= p.addMinNet90 && headroom > 0.04) {
            const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
            const tranche = p.seedSol * Math.pow(p.addSizeMult, pos.tranches) * riskScale;
            const want = Math.min(cap, tranche, headroom, freeCash - txFee);
            if (want >= 0.02) {
              orders.push({
                side: 'buy',
                mint,
                quote_lamports: BigInt(Math.floor(want * LAMPORTS)),
                max_slippage_bps: p.buySlippageBps,
              });
              freeCash -= want + txFee;
            }
          }
        }
      }

      // ---- new seeds -----------------------------------------------------------
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slotsFree > 0 && orders.length < maxOrders) {
        let probesOpen = 0;
        for (const pos of positions.values()) if (pos.lane === 'probe') probesOpen++;
        const candidates: Candidate[] = [];
        for (const mint of touched) {
          const cand = scoreCandidate(state, infoFor(mint), slot);
          if (cand !== null) candidates.push(cand);
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const cand of candidates) {
          if (slotsFree <= 0 || orders.length >= maxOrders) break;
          if (cand.lane === 'probe' && (probesOpen >= p.maxProbes || (slotsFree < 3 && soldMints.size >= 20))) {
            continue;
          }
          const cap = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS;
          const want = Math.min(cap, (cand.lane === 'probe' ? p.probeSol : p.seedSol) * riskScale, freeCash - txFee);
          if (want < 0.015) continue;
          orders.push({
            side: 'buy',
            mint: cand.mint,
            quote_lamports: BigInt(Math.floor(want * LAMPORTS)),
            max_slippage_bps: p.buySlippageBps,
          });
          freeCash -= want + txFee;
          slotsFree--;
          if (cand.lane === 'probe') probesOpen++;
          intendedLane.set(cand.mint, cand.lane);
          infoFor(cand.mint).entries++;
        }
      }

      return orders;
    },
  };
}

const invokedAsScript =
  process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedAsScript) {
  await runBot(createStrategy());
}
