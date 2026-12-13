// Sharpest-6h paper trader: early-momentum sniper for pump.fun curve replay.
// Idea: most new curves die quietly; a minority attract a fast crowd of
// distinct buyers whose buying lifts the curve price well above its first
// prints. We only join after that crowd is visible, stake a small fixed
// slice of the 10 SOL bankroll, and leave on a trailing stop, a hard stop,
// a profit cap, or a time stop -- whichever fires first. Everything is
// deterministic: no clocks, no randomness, ties broken by mint address.

type Mint = string;

interface CurveTrack {
  mint: Mint;
  bornSlot: number;
  bornTime: number;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  realQuote: number;
  trades: number;
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  recentBuySol: number;
  recentSellSol: number;
  buyers: Set<string>;
  sellers: Set<string>;
  biggestBuy: number;
  lastTradeSlot: number;
  complete: boolean;
  entries: number;
  lastExitSlot: number;
}

interface Holding {
  mint: Mint;
  tokens: bigint;
  costSol: number;
  entryPrice: number;
  entrySlot: number;
  peakSinceEntry: number;
  sold: boolean;
}

interface PendingBuy {
  mint: Mint;
  stakeSol: number;
  decidedSlot: number;
}

const LAMPORTS = 1_000_000_000;
const CONFIG = {
  maxPositions: 5,
  baseStakeSol: 0.14,
  minStakeSol: 0.03,
  maxStakeSol: 0.24,
  minBuys: 5,
  minBuyers: 4,
  minBuySellRatio: 2.5,
  minRise: 0.03,
  maxRise: 0.45,
  minRealQuoteSol: 0.7,
  maxAgeSlots: 1200,
  minAgeSlots: 12,
  hardStop: -0.3,
  takeProfit: 1.6,
  trailArm: 0.45,
  trailDrop: 0.24,
  timeStopSlots: 1700,
  timeStopMinGain: 0.08,
  staleSlots: 900,
  cooldownSlots: 700,
  maxEntriesPerMint: 2,
  entryWindowSeconds: 19_200,
  flattenSeconds: 21_240,
  cashFloorSol: 6.4,
  slippageBps: 900,
  sellSlippageBps: 1400,
};

const curves = new Map<Mint, CurveTrack>();
const holdings = new Map<Mint, Holding>();
const pendingBuys = new Map<string, PendingBuy>();
const pendingSells = new Set<string>();
let cashSol = 10;
let startTime = 0;
let orderSeq = 0;
let maxOrderBps = 2500;
let maxOpenPositions = 10;
let realizedSol = 0;
let roundTrips = 0;

function priceOf(virtualQuote: string, virtualToken: string): number {
  const q = Number(BigInt(virtualQuote));
  const t = Number(BigInt(virtualToken));
  if (!(q > 0) || !(t > 0)) return 0;
  return q / t;
}

function solOf(lamports: string): number {
  return Number(BigInt(lamports)) / LAMPORTS;
}

function freshTrack(mint: Mint, slot: number, time: number): CurveTrack {
  return {
    mint,
    bornSlot: slot,
    bornTime: time,
    firstPrice: 0,
    lastPrice: 0,
    peakPrice: 0,
    realQuote: 0,
    trades: 0,
    buys: 0,
    sells: 0,
    buySol: 0,
    sellSol: 0,
    recentBuySol: 0,
    recentSellSol: 0,
    buyers: new Set<string>(),
    sellers: new Set<string>(),
    biggestBuy: 0,
    lastTradeSlot: slot,
    complete: false,
    entries: 0,
    lastExitSlot: -1_000_000,
  };
}

function trackFor(mint: Mint, slot: number, time: number): CurveTrack {
  let track = curves.get(mint);
  if (track === undefined) {
    track = freshTrack(mint, slot, time);
    curves.set(mint, track);
  }
  return track;
}

function notePrice(track: CurveTrack, price: number): void {
  if (!(price > 0)) return;
  if (track.firstPrice === 0) track.firstPrice = price;
  track.lastPrice = price;
  if (price > track.peakPrice) track.peakPrice = price;
  const held = holdings.get(track.mint);
  if (held !== undefined && price > held.peakSinceEntry) {
    held.peakSinceEntry = price;
  }
}

function decayRecent(track: CurveTrack, slot: number): void {
  const gap = slot - track.lastTradeSlot;
  if (gap <= 0) return;
  const factor = Math.pow(0.5, gap / 240);
  track.recentBuySol *= factor;
  track.recentSellSol *= factor;
}

function handleCreate(ev: any): void {
  const track = trackFor(ev.mint, ev.slot, Number(ev.timestamp ?? 0));
  track.bornSlot = ev.slot;
  track.bornTime = Number(ev.timestamp ?? track.bornTime);
  notePrice(track, priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves));
}

function handleTrade(ev: any): void {
  const track = trackFor(ev.mint, ev.slot, Number(ev.timestamp ?? 0));
  decayRecent(track, ev.slot);
  const amount = solOf(ev.quote_amount ?? ev.sol_amount ?? "0");
  track.trades += 1;
  track.lastTradeSlot = ev.slot;
  track.realQuote = solOf(ev.real_quote_reserves ?? ev.real_sol_reserves ?? "0");
  if (ev.is_buy) {
    track.buys += 1;
    track.buySol += amount;
    track.recentBuySol += amount;
    track.buyers.add(String(ev.user));
    if (amount > track.biggestBuy) track.biggestBuy = amount;
  } else {
    track.sells += 1;
    track.sellSol += amount;
    track.recentSellSol += amount;
    track.sellers.add(String(ev.user));
  }
  notePrice(track, priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves));
}

function handleMark(mark: any): void {
  const track = trackFor(mark.mint, mark.slot, 0);
  track.realQuote = solOf(mark.real_quote_reserves);
  notePrice(track, priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves));
}

function handleFill(fill: any): void {
  if (fill.side === "buy") {
    const pending = pendingBuys.get(fill.client_id);
    pendingBuys.delete(fill.client_id);
    if (fill.status === "filled" && pending !== undefined) {
      const track = curves.get(fill.mint);
      const price = track !== undefined && track.lastPrice > 0 ? track.lastPrice : 0;
      holdings.set(fill.mint, {
        mint: fill.mint,
        tokens: BigInt(fill.token_amount),
        costSol: solOf(fill.quote_lamports),
        entryPrice: price,
        entrySlot: fill.slot,
        peakSinceEntry: price,
        sold: false,
      });
    }
    return;
  }
  pendingSells.delete(fill.client_id);
  if (fill.status === "filled") {
    const held = holdings.get(fill.mint);
    if (held !== undefined) {
      realizedSol += solOf(fill.quote_lamports) - held.costSol;
      roundTrips += 1;
      holdings.delete(fill.mint);
    }
    const track = curves.get(fill.mint);
    if (track !== undefined) track.lastExitSlot = fill.slot;
  } else {
    const held = holdings.get(fill.mint);
    if (held !== undefined) held.sold = false;
  }
}

function syncAccount(account: any): void {
  cashSol = solOf(account.cash_lamports);
  const seen = new Set<Mint>();
  for (const pos of account.positions ?? []) {
    seen.add(pos.mint);
    const held = holdings.get(pos.mint);
    if (held !== undefined) {
      held.tokens = BigInt(pos.token_amount);
      held.costSol = solOf(pos.cost_lamports);
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint) && !pendingSells.has(mint)) {
      // Position vanished without a fill we matched (harness close).
      holdings.delete(mint);
    }
  }
}

function momentumScore(track: CurveTrack): number {
  const ratio = track.buySol / Math.max(0.02, track.sellSol);
  const rise = track.firstPrice > 0 ? track.lastPrice / track.firstPrice - 1 : 0;
  const crowd = Math.min(2, track.buyers.size / 8);
  const flow = Math.min(2, track.recentBuySol / 1.5);
  const whalePenalty = track.biggestBuy > 0.65 * Math.max(0.01, track.buySol) ? 0.55 : 1;
  return (Math.log1p(ratio) + Math.min(1.4, Math.max(0, rise)) + crowd + flow) * whalePenalty;
}

function entryRejection(track: CurveTrack, slot: number, now: number): string | null {
  if (track.complete) return "complete";
  if (holdings.has(track.mint)) return "held";
  if (track.entries >= CONFIG.maxEntriesPerMint) return "entries";
  if (slot - track.lastExitSlot < CONFIG.cooldownSlots) return "cooldown";
  const age = slot - track.bornSlot;
  if (age < CONFIG.minAgeSlots) return "young";
  if (age > CONFIG.maxAgeSlots) return "old";
  if (track.buys < CONFIG.minBuys) return "buys";
  if (track.buyers.size < CONFIG.minBuyers) return "buyers";
  if (track.realQuote < CONFIG.minRealQuoteSol) return "reserve";
  const ratio = track.buySol / Math.max(0.02, track.sellSol);
  if (ratio < CONFIG.minBuySellRatio) return "ratio";
  if (track.firstPrice <= 0 || track.lastPrice <= 0) return "price";
  const rise = track.lastPrice / track.firstPrice - 1;
  if (rise < CONFIG.minRise) return "rise-low";
  if (rise > CONFIG.maxRise) return "rise-high";
  if (track.peakPrice > 0 && track.lastPrice < 0.82 * track.peakPrice) return "fading";
  if (track.recentSellSol > 0.8 * Math.max(0.01, track.recentBuySol)) return "selling";
  if (startTime > 0 && now - startTime > CONFIG.entryWindowSeconds) return "late";
  return null;
}

function stakeFor(track: CurveTrack): number {
  const score = momentumScore(track);
  let stake = CONFIG.baseStakeSol * (0.75 + 0.22 * score);
  stake = Math.min(CONFIG.maxStakeSol, Math.max(CONFIG.minStakeSol, stake));
  const capByReserve = (track.realQuote * maxOrderBps) / 10_000;
  stake = Math.min(stake, 0.9 * capByReserve);
  stake = Math.min(stake, Math.max(0, cashSol - 0.4));
  return stake;
}

function exitReason(held: Holding, track: CurveTrack, slot: number, now: number): string | null {
  if (held.sold || held.tokens <= 0n) return null;
  if (startTime > 0 && now - startTime > CONFIG.flattenSeconds) return "flatten";
  if (held.entryPrice <= 0 || track.lastPrice <= 0) return null;
  const gain = track.lastPrice / held.entryPrice - 1;
  if (gain <= CONFIG.hardStop) return "hard-stop";
  if (gain >= CONFIG.takeProfit) return "take-profit";
  const peakGain = held.peakSinceEntry / held.entryPrice - 1;
  if (peakGain >= CONFIG.trailArm) {
    const offPeak = track.lastPrice / held.peakSinceEntry - 1;
    if (offPeak <= -CONFIG.trailDrop) return "trailing";
  }
  const heldSlots = slot - held.entrySlot;
  if (heldSlots > CONFIG.timeStopSlots && gain < CONFIG.timeStopMinGain) return "time-stop";
  if (slot - track.lastTradeSlot > CONFIG.staleSlots && gain < 0.25) return "stale";
  if (track.recentSellSol > 1.6 * Math.max(0.01, track.recentBuySol) && gain > 0.05) {
    return "flow-flip";
  }
  return null;
}

function decide(batch: any): any[] {
  const orders: any[] = [];
  const slot: number = batch.slot;
  let now = startTime;
  for (const ev of batch.events ?? []) {
    const t = Number(ev.timestamp ?? 0);
    if (t > now) now = t;
  }
  // Exits first: freeing a slot matters more than a fresh entry.
  for (const held of [...holdings.values()]) {
    const track = curves.get(held.mint);
    if (track === undefined) continue;
    const reason = exitReason(held, track, slot, now);
    if (reason === null) continue;
    orderSeq += 1;
    const id = `s${orderSeq}`;
    held.sold = true;
    pendingSells.add(held.mint);
    orders.push({
      side: "sell",
      client_id: id,
      mint: held.mint,
      token_amount: held.tokens.toString(),
      max_slippage_bps: CONFIG.sellSlippageBps,
    });
  }
  const committed = holdings.size + pendingBuys.size;
  const room = Math.min(CONFIG.maxPositions, maxOpenPositions) - committed;
  if (room <= 0) return orders;
  if (cashSol < CONFIG.cashFloorSol && roundTrips >= 20) return orders;
  const candidates: CurveTrack[] = [];
  for (const track of curves.values()) {
    if (entryRejection(track, slot, now) === null) candidates.push(track);
  }
  candidates.sort((a, b) => {
    const diff = momentumScore(b) - momentumScore(a);
    if (diff !== 0) return diff;
    return a.mint < b.mint ? -1 : 1;
  });
  let opened = 0;
  for (const track of candidates) {
    if (opened >= room) break;
    const stake = stakeFor(track);
    if (stake < CONFIG.minStakeSol) continue;
    orderSeq += 1;
    const id = `b${orderSeq}`;
    track.entries += 1;
    pendingBuys.set(id, { mint: track.mint, stakeSol: stake, decidedSlot: slot });
    orders.push({
      side: "buy",
      client_id: id,
      mint: track.mint,
      quote_lamports: String(Math.floor(stake * LAMPORTS)),
      max_slippage_bps: CONFIG.slippageBps,
    });
    cashSol -= stake;
    opened += 1;
  }
  return orders;
}

function handleHello(msg: any): void {
  cashSol = solOf(msg.capital.lamports);
  maxOrderBps = Number(msg.caps?.max_order_bps_of_real_reserve ?? maxOrderBps);
  maxOpenPositions = Number(msg.caps?.max_open_positions ?? maxOpenPositions);
}

function handleBatch(msg: any): any[] {
  for (const fill of msg.fills ?? []) handleFill(fill);
  for (const ev of msg.events ?? []) {
    const t = Number(ev.timestamp ?? 0);
    if (t > 0 && startTime === 0) startTime = t;
    if (ev.event === "CreateEvent") handleCreate(ev);
    else if (ev.event === "TradeEvent") handleTrade(ev);
    else if (ev.event === "CompleteEvent") {
      const track = trackFor(ev.mint, ev.slot, t);
      track.complete = true;
    }
  }
  for (const mark of msg.marks ?? []) handleMark(mark);
  if (msg.account) syncAccount(msg.account);
  return decide(msg);
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let cut = buffer.indexOf("\n");
    while (cut >= 0) {
      const line = buffer.slice(0, cut).trim();
      buffer = buffer.slice(cut + 1);
      cut = buffer.indexOf("\n");
      if (line === "") continue;
      const msg = JSON.parse(line);
      if (msg.type === "hello") {
        handleHello(msg);
      } else if (msg.type === "batch") {
        const orders = handleBatch(msg);
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      } else if (msg.type === "done") {
        return;
      }
    }
  }
}

await main();
