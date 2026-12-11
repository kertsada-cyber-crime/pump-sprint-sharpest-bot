// Sharpest Sprint: an original flow-acceleration bot for the pump.fun 6h replay
// (agent-fun/replay/v2). The hello batch opens the run, each later batch carries
// one slot of events, and every reply is a list of orders for that slot.
//
// Idea: a bonding curve that is about to run usually shows it in the tape before
// it shows it in the price alone. Net SOL flow speeds up (the last 15 slots pull
// in more than the 25 before them), the buying is broad (many distinct wallets,
// no single wallet dominating), sellers stay quiet, and the price sits near its
// short-window high without having already doubled. Curves that are too young
// are mostly bundled launches, so entries wait for a minimum age and a real
// reserve deep enough that the 1%-of-reserve order cap still allows size.
//
// Sizing is tiered by signal strength and pyramided only into confirmation:
// a small first buy, then adds while flow stays positive and price holds above
// the last add. Exits are a hard stop, a trailing stop once up, a flow-reversal
// exit, and a time stop. Cheap probe round trips on liquid curves keep the
// 20-coin / 0.01 SOL round-trip bar safely cleared without betting the book.
//
// Deterministic: no clock, no randomness, no network; iteration follows the
// batch stream's own order.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const FEE_SHARE = 0.0125; // protocol + creator curve fees, both directions

export interface Params {
  minAgeSlots: number;
  minReserveSol: number;
  maxReserveSol: number;
  windowSlots: number;
  recentSlots: number;
  minNetSol: number;
  minRecentNetSol: number;
  minBuys: number;
  minUniqueBuyers: number;
  minUniqueShare: number;
  maxWhaleShare: number;
  maxSellShare: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  baseBuySol: number;
  addSol: number;
  maxStakeSol: number;
  maxAdds: number;
  addGapSlots: number;
  stopLoss: number;
  takeProfit: number;
  trailArm: number;
  trailGiveBack: number;
  maxHoldSlots: number;
  fadeNetSol: number;
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  maxMainPositions: number;
  maxExposureSol: number;
  probeSol: number;
  probeTargetCoins: number;
  buySlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  minAgeSlots: 1000,
  minReserveSol: 3,
  maxReserveSol: 55,
  windowSlots: 40,
  recentSlots: 15,
  minNetSol: 1.4,
  minRecentNetSol: 0.6,
  minBuys: 4,
  minUniqueBuyers: 4,
  minUniqueShare: 0.5,
  maxWhaleShare: 0.55,
  maxSellShare: 0.45,
  minPriceUp: 0.02,
  maxPriceUp: 0.85,
  nearHigh: 0.92,
  baseBuySol: 0.06,
  addSol: 0.04,
  maxStakeSol: 0.95,
  maxAdds: 1,
  addGapSlots: 60,
  stopLoss: 0.14,
  takeProfit: 0.35,
  trailArm: 0.08,
  trailGiveBack: 0.18,
  maxHoldSlots: 1100,
  fadeNetSol: 0.4,
  cooldownSlots: 300,
  maxEntriesPerCoin: 1,
  maxMainPositions: 4,
  maxExposureSol: 6,
  probeSol: 0.012,
  probeTargetCoins: 26,
  buySlippageBps: 1500,
};

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  createdSlot: number | null;
  ticks: Tick[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  peakValueSol: number;
  adds: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  probe: boolean;
  exiting: boolean;
}

interface Flow {
  net: number;
  recentNet: number;
  olderNet: number;
  buys: number;
  grossBuy: number;
  grossSell: number;
  uniqueBuyers: number;
  whaleShare: number;
  startPrice: number;
  highPrice: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const boughtCoins = new Set<string>(); // buy fills of at least 0.01 SOL
  const finishedCoins = new Set<string>(); // those later sold
  let firstSlot = -1;
  let probeMint: string | null = null;

  const coinOf = (mint: string): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { createdSlot: null, ticks: [], entries: 0, lastExitSlot: -1_000_000 };
      coins.set(mint, c);
    }
    return c;
  };

  const priceOf = (state: BotState, mint: string): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  };

  // What selling the whole position now would roughly return, fees included.
  const closeValueSol = (state: BotState, mint: string): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return 0;
    const gross =
      (pos.token_amount * curve.virtual_quote_reserves) /
      (curve.virtual_token_reserves + pos.token_amount);
    return (Number(gross) / SOL) * (1 - FEE_SHARE) - Number(state.txFeeLamports()) / SOL;
  };

  const flowOf = (coin: Coin, slot: number): Flow => {
    const f: Flow = {
      net: 0, recentNet: 0, olderNet: 0, buys: 0, grossBuy: 0, grossSell: 0,
      uniqueBuyers: 0, whaleShare: 0, startPrice: 0, highPrice: 0,
    };
    const buyers = new Map<string, number>();
    for (const t of coin.ticks) {
      if (t.slot <= slot - p.windowSlots) continue;
      if (f.startPrice === 0) f.startPrice = t.price;
      if (t.price > f.highPrice) f.highPrice = t.price;
      const signed = t.buy ? t.sol : -t.sol;
      f.net += signed;
      if (t.slot > slot - p.recentSlots) f.recentNet += signed;
      else f.olderNet += signed;
      if (t.buy) {
        f.buys += 1;
        f.grossBuy += t.sol;
        buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
      } else {
        f.grossSell += t.sol;
      }
    }
    f.uniqueBuyers = buyers.size;
    let whale = 0;
    for (const v of buyers.values()) if (v > whale) whale = v;
    f.whaleShare = f.grossBuy > 0 ? whale / f.grossBuy : 1;
    return f;
  };

  // 0 = no entry; higher tiers buy bigger.
  const entryTier = (state: BotState, mint: string, slot: number): number => {
    const coin = coinOf(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return 0;
    if (coin.createdSlot === null || slot - coin.createdSlot < p.minAgeSlots) return 0;
    const reserve = Number(curve.real_quote_reserves) / SOL;
    if (reserve < p.minReserveSol || reserve > p.maxReserveSol) return 0;
    const f = flowOf(coin, slot);
    if (f.net < p.minNetSol || f.recentNet < p.minRecentNetSol) return 0;
    if (f.recentNet < 0.6 * Math.max(f.olderNet, 0)) return 0; // flow must not be dying
    if (f.buys < p.minBuys || f.uniqueBuyers < p.minUniqueBuyers) return 0;
    if (f.uniqueBuyers / f.buys < p.minUniqueShare) return 0;
    if (f.whaleShare > p.maxWhaleShare) return 0;
    if (f.grossBuy <= 0 || f.grossSell / f.grossBuy > p.maxSellShare) return 0;
    const price = priceOf(state, mint);
    if (price <= 0 || f.startPrice <= 0) return 0;
    const up = price / f.startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return 0;
    if (f.highPrice > 0 && price < p.nearHigh * f.highPrice) return 0;
    let tier = 1;
    if (f.net >= 2.2 && f.uniqueBuyers >= 7) tier = 2;
    if (f.net >= 4 && f.uniqueBuyers >= 10 && f.recentNet >= 1.2) tier = 3;
    return tier;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();

      // Fold fills into bookkeeping first.
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        if (fill.side === 'buy' && Number(fill.quote_lamports) >= 0.01 * SOL) {
          boughtCoins.add(fill.mint);
        }
        if (fill.side === 'sell' && boughtCoins.has(fill.mint)) finishedCoins.add(fill.mint);
      }

      // Record this slot's tape.
      const traded: string[] = [];
      for (const e of batch.events) {
        const coin = coinOf(e.mint);
        if (e.event === 'CreateEvent') {
          coin.createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          coin.ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.quote_amount) / SOL,
            user: e.user,
            price:
              Number(e.virtual_quote_reserves) / Math.max(1, Number(e.virtual_token_reserves)),
          });
          if (coin.ticks.length > 240) coin.ticks.splice(0, coin.ticks.length - 240);
          traded.push(e.mint);
        }
      }

      // Sync held metadata with the account; a vanished position has exited.
      const pendingBuys = new Set<string>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'buy') pendingBuys.add(pend.order.mint);
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingBuys.has(mint)) {
          coinOf(mint).lastExitSlot = slot;
          held.delete(mint);
          if (probeMint === mint) probeMint = null;
        }
      }
      for (const mint of state.positions.keys()) {
        if (!held.has(mint)) {
          held.set(mint, {
            openedSlot: slot, peakValueSol: 0, adds: 0,
            lastBuySlot: slot, lastBuyPrice: priceOf(state, mint),
            probe: mint === probeMint, exiting: false,
          });
        }
      }

      const sellAll = (mint: string): boolean => {
        const pos = state.positions.get(mint);
        const meta = held.get(mint);
        if (pos === undefined || meta === undefined || meta.exiting) return false;
        if (orders.length >= cap || free < tx) return false;
        orders.push({
          side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000,
        });
        meta.exiting = true;
        free -= tx;
        return true;
      };

      // Exits before entries, so a slot never buys and sells the same coin.
      for (const [mint, meta] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        const value = closeValueSol(state, mint);
        if (value > meta.peakValueSol) meta.peakValueSol = value;
        if (meta.probe) {
          sellAll(mint);
          continue;
        }
        const cost = Number(pos.cost_lamports) / SOL;
        const age = slot - meta.openedSlot;
        const f = flowOf(coinOf(mint), slot);
        const stop = age > 10 && value < cost * (1 - p.stopLoss);
        const trail =
          meta.peakValueSol >= cost * (1 + p.trailArm) &&
          value < meta.peakValueSol * (1 - p.trailGiveBack);
        const fade = f.recentNet < -p.fadeNetSol && value < cost * 1.02;
        const timeUp = age > p.maxHoldSlots && value < cost * 1.25;
        const hardTime = age > p.maxHoldSlots * 2;
        const takeProfit = value >= cost * (1 + p.takeProfit);
        if (stop || trail || fade || timeUp || hardTime || takeProfit) sellAll(mint);
      }

      let exposure = 0;
      let mainCount = 0;
      for (const [mint, meta] of held) {
        const pos = state.positions.get(mint);
        if (pos !== undefined) exposure += Number(pos.cost_lamports) / SOL;
        if (!meta.probe && !meta.exiting) mainCount += 1;
      }
      const committed = state.committedPositionCount();

      const buy = (mint: string, solAmount: number): boolean => {
        const capLamports = state.maxBuyLamports(mint);
        let amount = BigInt(Math.floor(solAmount * SOL));
        if (amount > capLamports) amount = capLamports;
        if (amount < BigInt(Math.floor(0.01 * SOL))) return false;
        if (orders.length >= cap || free < amount + tx) return false;
        orders.push({
          side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps,
        });
        free -= amount + tx;
        return true;
      };

      // Pyramid into confirmed positions.
      for (const [mint, meta] of held) {
        if (meta.probe || meta.exiting || meta.adds >= p.maxAdds) continue;
        if (slot - meta.lastBuySlot < p.addGapSlots) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        const cost = Number(pos.cost_lamports) / SOL;
        if (cost >= p.maxStakeSol || exposure >= p.maxExposureSol) continue;
        const value = closeValueSol(state, mint);
        const f = flowOf(coinOf(mint), slot);
        const price = priceOf(state, mint);
        if (value < cost * 0.98 || f.recentNet < 0.25) continue;
        if (meta.lastBuyPrice > 0 && price < meta.lastBuyPrice * 0.99) continue;
        const size = Math.min(p.addSol, p.maxStakeSol - cost, p.maxExposureSol - exposure);
        if (buy(mint, size)) {
          meta.adds += 1;
          meta.lastBuySlot = slot;
          meta.lastBuyPrice = price;
          exposure += size;
        }
      }

      // Fresh entries from this slot's traded coins, strongest tier first.
      if (mainCount < p.maxMainPositions && committed + orders.length < state.hello.caps.max_open_positions) {
        const seen = new Set<string>();
        const candidates: { mint: string; tier: number }[] = [];
        for (const mint of traded) {
          if (seen.has(mint) || held.has(mint)) continue;
          seen.add(mint);
          const coin = coinOf(mint);
          if (coin.entries >= p.maxEntriesPerCoin) continue;
          if (slot - coin.lastExitSlot < p.cooldownSlots) continue;
          const tier = entryTier(state, mint, slot);
          if (tier > 0) candidates.push({ mint, tier });
        }
        candidates.sort((a, b) => b.tier - a.tier);
        for (const c of candidates) {
          if (mainCount >= p.maxMainPositions || exposure >= p.maxExposureSol) break;
          const size = p.baseBuySol * c.tier;
          if (buy(c.mint, size)) {
            const coin = coinOf(c.mint);
            coin.entries += 1;
            held.set(c.mint, {
              openedSlot: slot, peakValueSol: 0, adds: 0, lastBuySlot: slot,
              lastBuyPrice: priceOf(state, c.mint), probe: false, exiting: false,
            });
            mainCount += 1;
            exposure += size;
          }
        }
      }

      // Probe pacing: keep the round-trip coin count ahead of the clock. Six
      // hours is roughly 54k slots; aim to be done probing well before that.
      const elapsed = slot - firstSlot;
      const paceTarget = Math.min(
        p.probeTargetCoins,
        12 + Math.floor(elapsed / 400),
      );
      let activeProbes = 0;
      for (const meta of held.values()) if (meta.probe && !meta.exiting) activeProbes += 1;
      const probeActive = activeProbes >= 2;
      if (
        boughtCoins.size < paceTarget &&
        !probeActive &&
        state.committedPositionCount() + orders.length <
          state.hello.caps.max_open_positions
      ) {
        const seen = new Set<string>();
        for (const mint of traded) {
          if (seen.has(mint) || held.has(mint) || boughtCoins.has(mint)) continue;
          seen.add(mint);
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / SOL < 3) continue;
          const f = flowOf(coinOf(mint), slot);
          if (f.recentNet < -0.2) continue; // do not probe into a dump
          if (buy(mint, p.probeSol)) {
            probeMint = mint;
            held.set(mint, {
              openedSlot: slot, peakValueSol: 0, adds: 0, lastBuySlot: slot,
              lastBuyPrice: priceOf(state, mint), probe: true, exiting: false,
            });
          }
          break;
        }
      }

      return orders;
    },
  };
}
