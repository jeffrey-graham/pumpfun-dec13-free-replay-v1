import {
  BPS,
  type Batch,
  type Bot,
  type BotState,
  type Fill,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// Exact Pump.fun BigInt curve arithmetic and persistent BotOffset tracking.
interface CurveReserves {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
}

interface BotFlowOffset {
  quote: bigint;
  tokens: bigint;
}

interface FeeRates {
  protocol: bigint;
  creator: bigint;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function feeOf(amount: bigint, bps: bigint): bigint {
  return ceilDiv(amount * bps, BPS);
}

function offsetReserves(recorded: CurveReserves, off: BotFlowOffset): CurveReserves {
  let num = 1n;
  let den = 1n;
  if (off.tokens > recorded.rt) {
    num = recorded.rt;
    den = off.tokens;
  }
  if (off.quote < 0n && recorded.rq * den < num * -off.quote) {
    num = recorded.rq;
    den = -off.quote;
  }
  const scale = (x: bigint): bigint =>
    num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den);
  const q = scale(off.quote);
  const t = scale(off.tokens);
  return {
    vq: recorded.vq + q,
    rq: recorded.rq + q,
    vt: recorded.vt - t,
    rt: recorded.rt - t,
  };
}

function quoteBuyExactIn(
  spendable: bigint,
  s: CurveReserves,
  bps: FeeRates,
): { q: bigint; t: bigint; paid: bigint } {
  const net0 = (spendable * BPS) / (BPS + bps.protocol + bps.creator);
  const fee = feeOf(net0, bps.protocol);
  const creatorFee = feeOf(net0, bps.creator);
  const over = net0 + fee + creatorFee > spendable ? net0 + fee + creatorFee - spendable : 0n;
  const q = net0 - over;
  if (q <= 1n) return { q: 0n, t: 0n, paid: 0n };
  const t = ((q - 1n) * s.vt) / (s.vq + q - 1n);
  if (t > s.rt) {
    const tc = s.rt;
    if (tc === 0n || tc >= s.vt) return { q: 0n, t: 0n, paid: 0n };
    const qc = (tc * s.vq) / (s.vt - tc) + 1n;
    const fc = feeOf(qc, bps.protocol);
    const cfc = feeOf(qc, bps.creator);
    return { q: qc, t: tc, paid: qc + fc + cfc };
  }
  return { q, t, paid: q + fee + creatorFee };
}

function quoteSellProceeds(
  tokens: bigint,
  s: CurveReserves,
  bps: FeeRates,
): { q: bigint; proceeds: bigint } {
  if (tokens <= 0n || s.vt + tokens <= 0n) return { q: 0n, proceeds: 0n };
  const q = (tokens * s.vq) / (s.vt + tokens);
  const fee = feeOf(q, bps.protocol);
  const creatorFee = feeOf(q, bps.creator);
  return { q, proceeds: q - fee - creatorFee };
}

interface RecentPrint {
  slot: number;
  isBuy: boolean;
  quoteSol: number;
}

interface MintLedger {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  rt0: bigint;
  recorded: CurveReserves;
  markReserves: CurveReserves | null;
  markSlot: number;
  offset: BotFlowOffset;
  feeBps: FeeRates;
  complete: boolean;
  lastTradeSlot: number;
  lastTradeWasBuy: boolean;
  tradeCount: number;
  maxRqSol: number;
  earlyBuySol: number;
  creatorBuySol: number;
  totalBuySol: number;
  totalSellSol: number;
  offCurveSellSol: number;
  walletBal: Map<Pubkey, bigint>;
  seenBuyers: Set<Pubkey>;
  earlyCohort: Set<Pubkey>;
  recent: RecentPrint[];
  recentHead: number;
}

type PositionMode = 'organic' | 'flushed' | 'probe';

interface ManagedPosition {
  mint: Pubkey;
  mode: PositionMode;
  openedSlot: number;
  lastBuySlot: number;
  lastBuyRqSol: number;
  peakPrice: number;
  peakRqSol: number;
  peakSlot: number;
  tranches: number;
  counterpartyTrades: number;
}

interface OpenTripTracker {
  boughtLamports: bigint;
}

interface AlphaHistory {
  attempts: number;
  lastPeakRqSol: number;
}

export interface StrategyConfig {
  // Track 1: Organic non-bundle launch escalator
  orgMaxEarlyBuySol: number;
  orgMaxCreatorBuySol: number;
  orgMaxCreatorHeldFrac: number;
  orgMaxEarlyHeldFrac: number;
  orgMinTurnoverRatio: number;
  orgMaxEntryTurnoverRatio: number;
  orgMaxScaleTurnoverRatio: number;
  orgMinEffectiveHolders: number;
  orgMinHolderRetention: number;
  orgMinEntryRqSol: number;

  // Track 2: Flushed-bundle community takeover (late curve >= 60 SOL, early snipers 95%+ exited)
  enableFlushedTrack: boolean;
  flushedMinEntryRqSol: number;
  flushedTier2RqSol: number;
  flushedMaxEarlyHeldFrac: number;
  flushedMaxCreatorHeldFrac: number;
  flushedMinTurnoverRatio: number;
  flushedMaxTurnoverRatio: number;
  flushedMinEffectiveHolders: number;
  flushedMinHolderRetention: number;
  flushedTier1AllocFrac: number;
  flushedTier2AllocFrac: number;

  // Shared anti-Sybil, green-tape & reserve bounds
  maxEffectiveHolders: number;
  maxOffCurveFrac: number;
  minAgeSlots: number;
  maxFreshEntryRqSol: number;
  maxScaleRqSol: number;
  maxRqSellGuardSol: number;
  maxDdFromPeakRq: number;
  minNetFlow15Sol: number;
  requireBuyTape: boolean;
  reentryBreakoutDeltaSol: number;
  maxAttemptsPerMint: number;

  // Multi-tranche upward pyramiding & CPPI drawdown throttle
  tier2RqSol: number;
  tier3RqSol: number;
  tier1AllocFrac: number;
  tier2AllocFrac: number;
  tier3AllocFrac: number;
  maxPortfolioHeatFrac: number;
  cppiDrawdownLimit: number;
  cppiMinScale: number;
  addCooldownSlots: number;
  addMinRqStepSol: number;
  minAddSol: number;

  // Asymmetric graduation-ride exits
  hardStopBaseFrac: number;
  hardStopHighRqFrac: number;
  highRqStopThresholdSol: number;
  gradHoldRqSol: number;
  sybilExitEffHolders: number;
  trailTriggerGain: number;
  trailDropFrac: number;
  maxStallSlots: number;

  // Zero-interference compliance guardrail
  targetQualifyingMints: number;
  probeBuyLamports: bigint;
  probeMinRqSol: number;
  probeMaxRqSol: number;
  probeMinAgeSlots: number;
  probeHoldSlots: number;
  probeMaxHoldSlots: number;
  probePaceSeconds: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  orgMaxEarlyBuySol: 13.5,
  orgMaxCreatorBuySol: 5.0,
  orgMaxCreatorHeldFrac: 0.06,
  orgMaxEarlyHeldFrac: 0.28,
  orgMinTurnoverRatio: 1.85,
  orgMaxEntryTurnoverRatio: 6.4,
  orgMaxScaleTurnoverRatio: 8.5,
  orgMinEffectiveHolders: 14,
  orgMinHolderRetention: 0.42,
  orgMinEntryRqSol: 44,

  enableFlushedTrack: true,
  flushedMinEntryRqSol: 60,
  flushedTier2RqSol: 66,
  flushedMaxEarlyHeldFrac: 0.05,
  flushedMaxCreatorHeldFrac: 0.01,
  flushedMinTurnoverRatio: 2.2,
  flushedMaxTurnoverRatio: 8.5,
  flushedMinEffectiveHolders: 22,
  flushedMinHolderRetention: 0.40,
  flushedTier1AllocFrac: 0.06,
  flushedTier2AllocFrac: 0.14,

  maxEffectiveHolders: 95,
  maxOffCurveFrac: 0.30,
  minAgeSlots: 10,
  maxFreshEntryRqSol: 73,
  maxScaleRqSol: 75,
  maxRqSellGuardSol: 78.5,
  maxDdFromPeakRq: 0.045,
  minNetFlow15Sol: 0.4,
  requireBuyTape: true,
  reentryBreakoutDeltaSol: 10.0,
  maxAttemptsPerMint: 2,

  tier2RqSol: 58,
  tier3RqSol: 64,
  tier1AllocFrac: 0.06,
  tier2AllocFrac: 0.22,
  tier3AllocFrac: 0.34,
  maxPortfolioHeatFrac: 0.54,
  cppiDrawdownLimit: 0.15,
  cppiMinScale: 0.20,
  addCooldownSlots: 2,
  addMinRqStepSol: 2.0,
  minAddSol: 0.08,

  hardStopBaseFrac: 0.25,
  hardStopHighRqFrac: 0.31,
  highRqStopThresholdSol: 58,
  gradHoldRqSol: 74,
  sybilExitEffHolders: 95,
  trailTriggerGain: 0.85,
  trailDropFrac: 0.28,
  maxStallSlots: 850,

  targetQualifyingMints: 23,
  probeBuyLamports: 11_500_000n,
  probeMinRqSol: 2.2,
  probeMaxRqSol: 58,
  probeMinAgeSlots: 5,
  probeHoldSlots: 8,
  probeMaxHoldSlots: 24,
  probePaceSeconds: 420,
};

const SOL_NUM = 1e9;
const MIN_QUALIFYING_BUY = 10_000_000n;
const RECENT_WINDOW_SLOTS = 40;

interface CurveHealth {
  rqSol: number;
  spotPrice: number;
  effHolders: number;
  holderRetention: number;
  creatorFrac: number;
  earlyFrac: number;
  turnoverRatio: number;
  offCurveFrac: number;
  ddFromPeakRq: number;
  netFlow15: number;
}

export function createStrategy(overrides: Partial<StrategyConfig> = {}): Bot {
  const cfg: StrategyConfig = { ...DEFAULT_CONFIG, ...overrides };

  let defaultFees: FeeRates = { protocol: 95n, creator: 30n };
  let maxOrderBps = 100n;
  let maxOpenPositions = 5;
  let maxOrdersPerBatch = 16;
  let txFee = 105_000n;
  let startTimeSec: number | null = null;
  let latestTimeSec: number | null = null;
  let peakEquityLamports = 10_000_000_000n;

  const mints = new Map<Pubkey, MintLedger>();
  const managed = new Map<Pubkey, ManagedPosition>();
  const openTrips = new Map<Pubkey, OpenTripTracker>();
  const qualifyingMints = new Set<Pubkey>();
  const probedMints = new Set<Pubkey>();
  const alphaHistory = new Map<Pubkey, AlphaHistory>();
  const pendingIntent = new Map<string, { mode: PositionMode; mint: Pubkey }>();

  function getEffectiveReserves(m: MintLedger): CurveReserves {
    if (m.markReserves !== null && m.markSlot >= m.lastTradeSlot) {
      return m.markReserves;
    }
    return offsetReserves(m.recorded, m.offset);
  }

  function spotPriceOf(r: CurveReserves): number {
    if (r.vt <= 0n) return 0;
    return Number(r.vq) / Number(r.vt);
  }

  function safeMaxBuyLamports(m: MintLedger): bigint {
    if (m.complete) return 0n;
    const eff = getEffectiveReserves(m);
    if (eff.rq <= 0n || eff.rt <= 0n) return 0n;
    const rawCap = (eff.rq * maxOrderBps) / BPS;
    const hasOffset = m.offset.quote !== 0n || m.offset.tokens !== 0n;
    return hasOffset ? (rawCap * 9900n) / BPS : rawCap;
  }

  function pruneRecent(m: MintLedger, slot: number): void {
    const cutoff = slot - RECENT_WINDOW_SLOTS;
    while (m.recentHead < m.recent.length && m.recent[m.recentHead]!.slot < cutoff) {
      m.recentHead++;
    }
    if (m.recentHead > 64 && m.recentHead * 2 >= m.recent.length) {
      m.recent = m.recent.slice(m.recentHead);
      m.recentHead = 0;
    }
  }

  function computeHealth(m: MintLedger, slot: number): CurveHealth | null {
    const eff = getEffectiveReserves(m);
    if (eff.vt <= 0n || eff.rq <= 0n) return null;
    const circ = m.rt0 - m.recorded.rt;
    if (circ <= 0n) return null;

    const rqSol = Number(eff.rq) / SOL_NUM;
    const spotPrice = spotPriceOf(eff);

    let totalHeld = 0;
    let posHolderCount = 0;
    for (const bal of m.walletBal.values()) {
      if (bal > 0n) {
        totalHeld += Number(bal);
        posHolderCount++;
      }
    }
    let hhi = 1.0;
    if (totalHeld > 0) {
      let sumSq = 0;
      for (const bal of m.walletBal.values()) {
        if (bal <= 0n) continue;
        const share = Number(bal) / totalHeld;
        sumSq += share * share;
      }
      hhi = sumSq > 0 ? sumSq : 1.0;
    }
    const effHolders = 1.0 / hhi;
    const holderRetention = m.seenBuyers.size > 0 ? posHolderCount / m.seenBuyers.size : 0;

    const circNum = Number(circ);
    const creatorBal = m.walletBal.get(m.creator) ?? 0n;
    let earlyBal = 0n;
    for (const ew of m.earlyCohort) {
      earlyBal += m.walletBal.get(ew) ?? 0n;
    }

    const turnoverRatio = rqSol > 1e-6 ? (m.totalBuySol + m.totalSellSol) / rqSol : 0;
    const offCurveFrac = rqSol > 1e-6 ? m.offCurveSellSol / rqSol : 0;
    const ddFromPeakRq = m.maxRqSol > 1e-6 ? Math.max(0, 1.0 - rqSol / m.maxRqSol) : 0;

    pruneRecent(m, slot);
    let netFlow15 = 0;
    for (let i = m.recentHead; i < m.recent.length; i++) {
      const rp = m.recent[i]!;
      if (slot - rp.slot <= 15) {
        netFlow15 += rp.isBuy ? rp.quoteSol : -rp.quoteSol;
      }
    }

    return {
      rqSol,
      spotPrice,
      effHolders,
      holderRetention,
      creatorFrac: Number(creatorBal) / circNum,
      earlyFrac: Number(earlyBal) / circNum,
      turnoverRatio,
      offCurveFrac,
      ddFromPeakRq,
      netFlow15,
    };
  }

  function estimateEquityLamports(state: BotState): bigint {
    let eq = state.cash;
    for (const [mint, pos] of state.positions) {
      const m = mints.get(mint);
      if (!m) continue;
      const eff = getEffectiveReserves(m);
      const q = quoteSellProceeds(pos.token_amount, eff, m.feeBps);
      const net = q.proceeds - txFee;
      if (net > 0n) eq += net;
    }
    return eq;
  }

  function applyFillToLedger(f: Fill, state: BotState): void {
    const intent = pendingIntent.get(f.client_id);
    if (intent !== undefined) pendingIntent.delete(f.client_id);

    const m = mints.get(f.mint);
    if (f.status !== 'filled') return;

    const qLamports = BigInt(f.quote_lamports);
    const tAmt = BigInt(f.token_amount);
    const feeLamports = BigInt(f.fee_lamports);

    if (m !== undefined && tAmt > 0n) {
      if (f.side === 'buy') {
        const curveQ = qLamports > feeLamports ? qLamports - feeLamports : 0n;
        m.offset.quote += curveQ;
        m.offset.tokens += tAmt;
      } else {
        const curveQ = qLamports + feeLamports;
        m.offset.quote -= curveQ;
        m.offset.tokens -= tAmt;
      }
    }

    if (f.side === 'buy') {
      const trip = openTrips.get(f.mint) ?? { boughtLamports: 0n };
      trip.boughtLamports += qLamports;
      openTrips.set(f.mint, trip);

      const eff = m ? getEffectiveReserves(m) : null;
      const curPrice = eff ? spotPriceOf(eff) : 0;
      const curRq = eff ? Number(eff.rq) / SOL_NUM : 0;
      const existing = managed.get(f.mint);
      if (existing === undefined) {
        const mode: PositionMode = intent?.mode ?? 'organic';
        managed.set(f.mint, {
          mint: f.mint,
          mode,
          openedSlot: f.slot,
          lastBuySlot: f.slot,
          lastBuyRqSol: curRq,
          peakPrice: curPrice,
          peakRqSol: curRq,
          peakSlot: f.slot,
          tranches: 1,
          counterpartyTrades: 0,
        });
      } else {
        existing.lastBuySlot = f.slot;
        existing.lastBuyRqSol = curRq;
        existing.tranches += 1;
        if (curPrice > existing.peakPrice) {
          existing.peakPrice = curPrice;
          existing.peakRqSol = curRq;
          existing.peakSlot = f.slot;
        }
      }
    } else {
      const stillHeld = state.positions.has(f.mint);
      if (!stillHeld) {
        const meta = managed.get(f.mint);
        if (meta && meta.mode !== 'probe') {
          const hist = alphaHistory.get(f.mint) ?? { attempts: 0, lastPeakRqSol: 0 };
          hist.lastPeakRqSol = Math.max(hist.lastPeakRqSol, meta.peakRqSol);
          alphaHistory.set(f.mint, hist);
        }
        const trip = openTrips.get(f.mint);
        if (trip !== undefined && trip.boughtLamports >= MIN_QUALIFYING_BUY) {
          qualifyingMints.add(f.mint);
        }
        openTrips.delete(f.mint);
        managed.delete(f.mint);
      }
    }
  }

  function hasPendingOnMint(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint) return true;
    }
    return false;
  }

  function classifyEntryTrack(m: MintLedger, h: CurveHealth, slot: number, isScaleIn: boolean): 'organic' | 'flushed' | null {
    if (m.complete) return null;
    if (slot - m.createSlot < cfg.minAgeSlots) return null;
    const maxRq = isScaleIn ? cfg.maxScaleRqSol : cfg.maxFreshEntryRqSol;
    if (h.rqSol > maxRq) return null;
    if (h.offCurveFrac > cfg.maxOffCurveFrac) return null;
    if (h.effHolders > cfg.maxEffectiveHolders) return null;
    if (h.ddFromPeakRq > cfg.maxDdFromPeakRq) return null;
    if (h.netFlow15 < cfg.minNetFlow15Sol) return null;
    if (cfg.requireBuyTape && !m.lastTradeWasBuy) return null;

    // Track 1: Organic non-bundle launch escalator.
    const maxVr = isScaleIn ? cfg.orgMaxScaleTurnoverRatio : cfg.orgMaxEntryTurnoverRatio;
    const isOrganic =
      h.rqSol >= cfg.orgMinEntryRqSol &&
      m.earlyBuySol <= cfg.orgMaxEarlyBuySol &&
      m.creatorBuySol <= cfg.orgMaxCreatorBuySol &&
      h.creatorFrac <= cfg.orgMaxCreatorHeldFrac &&
      h.earlyFrac <= cfg.orgMaxEarlyHeldFrac &&
      h.turnoverRatio >= cfg.orgMinTurnoverRatio &&
      h.turnoverRatio <= maxVr &&
      h.effHolders >= cfg.orgMinEffectiveHolders &&
      h.holderRetention >= cfg.orgMinHolderRetention;
    if (isOrganic) return 'organic';

    // Track 2: Flushed-bundle community takeover (early snipers & creator >=95% exited, proven >=62 SOL).
    if (cfg.enableFlushedTrack) {
      const fMaxVr = isScaleIn ? cfg.flushedMaxTurnoverRatio * 1.25 : cfg.flushedMaxTurnoverRatio;
      const isFlushed =
        h.rqSol >= cfg.flushedMinEntryRqSol &&
        h.earlyFrac <= cfg.flushedMaxEarlyHeldFrac &&
        h.creatorFrac <= cfg.flushedMaxCreatorHeldFrac &&
        h.turnoverRatio >= cfg.flushedMinTurnoverRatio &&
        h.turnoverRatio <= fMaxVr &&
        h.effHolders >= cfg.flushedMinEffectiveHolders &&
        h.holderRetention >= cfg.flushedMinHolderRetention;
      if (isFlushed) return 'flushed';
    }

    return null;
  }

  function targetAllocFrac(track: 'organic' | 'flushed', h: CurveHealth): number {
    if (track === 'flushed') {
      return h.rqSol >= cfg.flushedTier2RqSol ? cfg.flushedTier2AllocFrac : cfg.flushedTier1AllocFrac;
    }
    if (h.rqSol >= cfg.tier3RqSol) return cfg.tier3AllocFrac;
    if (h.rqSol >= cfg.tier2RqSol) return cfg.tier2AllocFrac;
    return cfg.tier1AllocFrac;
  }

  function safeSellValid(m: MintLedger, tokens: bigint): boolean {
    if (m.complete || tokens <= 0n) return false;
    const eff = getEffectiveReserves(m);
    if (eff.rq <= 0n) return false;
    const fees2x: FeeRates = { protocol: m.feeBps.protocol * 2n, creator: m.feeBps.creator * 2n };
    const q2 = quoteSellProceeds(tokens, eff, fees2x);
    if (q2.q > eff.rq) return false;
    if (q2.proceeds <= txFee * 2n) return false;
    return true;
  }

  return {
    onHello(state: BotState): void {
      defaultFees = {
        protocol: BigInt(state.hello.fees.protocol_bps_fallback),
        creator: BigInt(state.hello.fees.creator_bps_fallback),
      };
      maxOrderBps = BigInt(state.hello.caps.max_order_bps_of_real_reserve);
      maxOpenPositions = state.hello.caps.max_open_positions;
      maxOrdersPerBatch = state.hello.caps.max_orders_per_batch;
      txFee = state.txFeeLamports();
      peakEquityLamports = BigInt(state.hello.capital.lamports);
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;

      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (startTimeSec === null) startTimeSec = ev.block_time;
          if (latestTimeSec === null || ev.block_time > latestTimeSec) {
            latestTimeSec = ev.block_time;
          }
        }
      }

      for (const f of batch.fills) {
        applyFillToLedger(f, state);
      }

      const touchedMints = new Set<Pubkey>();
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          const vq0 = BigInt(ev.virtual_quote_reserves);
          const vt0 = BigInt(ev.virtual_token_reserves);
          const rt0 = BigInt(ev.real_token_reserves);
          mints.set(ev.mint, {
            mint: ev.mint,
            createSlot: ev.slot,
            creator: ev.creator,
            rt0,
            recorded: { vq: vq0, vt: vt0, rq: 0n, rt: rt0 },
            markReserves: null,
            markSlot: -1,
            offset: { quote: 0n, tokens: 0n },
            feeBps: { protocol: defaultFees.protocol, creator: defaultFees.creator },
            complete: false,
            lastTradeSlot: ev.slot,
            lastTradeWasBuy: false,
            tradeCount: 0,
            maxRqSol: 0,
            earlyBuySol: 0,
            creatorBuySol: 0,
            totalBuySol: 0,
            totalSellSol: 0,
            offCurveSellSol: 0,
            walletBal: new Map(),
            seenBuyers: new Set(),
            earlyCohort: new Set(),
            recent: [],
            recentHead: 0,
          });
        } else if (ev.event === 'TradeEvent') {
          const m = mints.get(ev.mint);
          if (!m) continue;
          const vq = BigInt(ev.virtual_quote_reserves);
          const vt = BigInt(ev.virtual_token_reserves);
          const rq = BigInt(ev.real_quote_reserves);
          const rt = BigInt(ev.real_token_reserves);
          const qAmt = BigInt(ev.quote_amount);
          const tAmt = BigInt(ev.token_amount);
          m.recorded = { vq, vt, rq, rt };
          m.lastTradeSlot = ev.slot;
          m.lastTradeWasBuy = ev.is_buy;
          m.tradeCount += 1;

          const fb = BigInt(ev.fee_basis_points);
          if (fb > 0n) {
            m.feeBps = { protocol: fb, creator: BigInt(ev.creator_fee_basis_points) };
          }

          const qSol = Number(qAmt) / SOL_NUM;
          const rqSol = Number(rq) / SOL_NUM;
          if (rqSol > m.maxRqSol) m.maxRqSol = rqSol;

          if (ev.is_buy) {
            const prev = m.walletBal.get(ev.user) ?? 0n;
            m.walletBal.set(ev.user, prev + tAmt);
            m.seenBuyers.add(ev.user);
            if (ev.slot <= m.createSlot + 2) {
              m.earlyCohort.add(ev.user);
              m.earlyBuySol += qSol;
            }
            if (ev.user === m.creator) {
              m.creatorBuySol += qSol;
            }
            m.totalBuySol += qSol;
          } else {
            const prev = m.walletBal.get(ev.user) ?? 0n;
            if (prev < tAmt) {
              const deficit = tAmt - prev;
              if (tAmt > 0n) {
                m.offCurveSellSol += (qSol * Number(deficit)) / Number(tAmt);
              }
              m.walletBal.delete(ev.user);
            } else if (prev === tAmt) {
              m.walletBal.delete(ev.user);
            } else {
              m.walletBal.set(ev.user, prev - tAmt);
            }
            m.totalSellSol += qSol;
          }

          m.recent.push({
            slot: ev.slot,
            isBuy: ev.is_buy,
            quoteSol: qSol,
          });
          touchedMints.add(ev.mint);

          const posMeta = managed.get(ev.mint);
          if (posMeta !== undefined && ev.slot > posMeta.openedSlot) {
            posMeta.counterpartyTrades += 1;
          }
        } else if (ev.event === 'CompleteEvent') {
          const m = mints.get(ev.mint);
          if (m) m.complete = true;
        }
      }

      for (const mk of batch.marks) {
        const m = mints.get(mk.mint);
        if (!m) continue;
        m.markReserves = {
          vq: BigInt(mk.virtual_quote_reserves),
          vt: BigInt(mk.virtual_token_reserves),
          rq: BigInt(mk.real_quote_reserves),
          rt: BigInt(mk.real_token_reserves),
        };
        m.markSlot = mk.slot;
      }

      const equityLamports = estimateEquityLamports(state);
      if (equityLamports > peakEquityLamports) peakEquityLamports = equityLamports;
      const equitySol = Number(equityLamports) / SOL_NUM;
      const peakSol = Number(peakEquityLamports) / SOL_NUM;
      const curDd = peakSol > 0 ? Math.max(0, (peakSol - equitySol) / peakSol) : 0;
      const cppiScale = Math.max(
        cfg.cppiMinScale,
        Math.min(1.0, (cfg.cppiDrawdownLimit - curDd) / cfg.cppiDrawdownLimit),
      );

      const minCashBuffer = 400_000_000n > (equityLamports * 5n) / 100n
        ? 400_000_000n
        : (equityLamports * 5n) / 100n;
      let spendableCash = state.cash;
      for (const p of state.pending.values()) {
        spendableCash -= txFee * 2n;
        if (p.order.side === 'buy') spendableCash -= BigInt(p.order.quote_lamports);
      }
      spendableCash -= minCashBuffer;
      if (spendableCash < 0n) spendableCash = 0n;

      const orders: OrderInput[] = [];
      const emitBuy = (mint: Pubkey, amount: bigint, mode: PositionMode): boolean => {
        if (orders.length >= maxOrdersPerBatch) return false;
        const m = mints.get(mint);
        if (!m || m.complete) return false;
        const cap = safeMaxBuyLamports(m);
        const clamped = amount > cap ? cap : amount;
        if (clamped < MIN_QUALIFYING_BUY) return false;
        if (spendableCash < clamped + txFee * 2n) return false;
        const eff = getEffectiveReserves(m);
        const fees2x: FeeRates = { protocol: m.feeBps.protocol * 2n, creator: m.feeBps.creator * 2n };
        const q2 = quoteBuyExactIn(clamped, eff, fees2x);
        if (q2.t <= 0n || q2.paid < MIN_QUALIFYING_BUY) return false;

        const cid = state.clientId();
        pendingIntent.set(cid, { mode, mint });
        orders.push({
          side: 'buy',
          client_id: cid,
          mint,
          quote_lamports: clamped,
          max_slippage_bps: 10_000,
        });
        spendableCash -= clamped + txFee * 2n;
        return true;
      };

      const emitSell = (mint: Pubkey, tokens: bigint): boolean => {
        if (orders.length >= maxOrdersPerBatch) return false;
        const m = mints.get(mint);
        if (!m || !safeSellValid(m, tokens)) return false;
        if (state.cash < txFee * 2n) return false;
        const cid = state.clientId();
        orders.push({
          side: 'sell',
          client_id: cid,
          mint,
          token_amount: tokens,
          max_slippage_bps: 10_000,
        });
        return true;
      };

      let deployedCostLamports = 0n;
      let activeProbes = 0;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') {
          deployedCostLamports += BigInt(p.order.quote_lamports);
          if (pendingIntent.get(p.order.client_id)?.mode === 'probe') activeProbes++;
        }
      }
      for (const [mint, pos] of state.positions) {
        deployedCostLamports += pos.cost_lamports;
        if (managed.get(mint)?.mode === 'probe') activeProbes++;
      }

      const heldMints = [...state.positions.keys()].sort();
      const exitingMints = new Set<Pubkey>();

      // 1. Manage open positions (exits).
      for (const mint of heldMints) {
        const pos = state.positions.get(mint)!;
        const m = mints.get(mint);
        const meta = managed.get(mint);
        if (!m || m.complete || !meta) continue;
        if (hasPendingOnMint(state, mint)) continue;

        const eff = getEffectiveReserves(m);
        const curPrice = spotPriceOf(eff);
        const rqSol = Number(eff.rq) / SOL_NUM;
        if (curPrice > meta.peakPrice) {
          meta.peakPrice = curPrice;
          meta.peakRqSol = rqSol;
          meta.peakSlot = slot;
        }

        // Strict graduation-doorstep guard: never send a sell that could collide with CompleteEvent.
        if (rqSol >= cfg.maxRqSellGuardSol) continue;

        const avgEntryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
        const sellQ = quoteSellProceeds(pos.token_amount, eff, m.feeBps);
        const netExitPrice = Number(sellQ.proceeds) / Number(pos.token_amount);
        const gain = avgEntryPrice > 0 ? netExitPrice / avgEntryPrice - 1.0 : 0;
        const peakGain = avgEntryPrice > 0 ? meta.peakPrice / avgEntryPrice - 1.0 : 0;
        const ddFromPeak = meta.peakPrice > 0 ? 1.0 - curPrice / meta.peakPrice : 0;
        const holdSlots = slot - meta.openedSlot;
        const sincePeak = slot - meta.peakSlot;

        if (meta.mode === 'probe') {
          const probeReady =
            (holdSlots >= cfg.probeHoldSlots && meta.counterpartyTrades >= 1) ||
            holdSlots >= cfg.probeMaxHoldSlots ||
            gain <= -0.10 ||
            gain >= 0.08;
          if (probeReady) {
            if (emitSell(mint, pos.token_amount)) exitingMints.add(mint);
          }
          continue;
        }

        const stopFrac = meta.peakRqSol >= cfg.highRqStopThresholdSol
          ? cfg.hardStopHighRqFrac
          : cfg.hardStopBaseFrac;

        let shouldExit = false;
        if (gain <= -stopFrac) {
          shouldExit = true;
        } else if (rqSol < cfg.gradHoldRqSol) {
          if (peakGain >= cfg.trailTriggerGain && ddFromPeak >= cfg.trailDropFrac) {
            shouldExit = true;
          } else if (sincePeak >= cfg.maxStallSlots && gain < 0.10) {
            shouldExit = true;
          }
        } else {
          // Extreme uniform-bot Sybil farm protection (e.g. effHolders >= 120) while still below sell guard.
          const h = computeHealth(m, slot);
          if (h !== null && h.effHolders >= cfg.sybilExitEffHolders) {
            shouldExit = true;
          }
        }

        if (shouldExit) {
          if (emitSell(mint, pos.token_amount)) exitingMints.add(mint);
        }
      }

      // 2. Strictly upward-confirmed pyramiding on active alpha positions.
      const maxPortfolioLamports = BigInt(Math.floor(equitySol * cfg.maxPortfolioHeatFrac * cppiScale * SOL_NUM));

      for (const mint of heldMints) {
        if (exitingMints.has(mint)) continue;
        if (hasPendingOnMint(state, mint)) continue;
        const pos = state.positions.get(mint)!;
        const meta = managed.get(mint);
        const m = mints.get(mint);
        if (!meta || meta.mode === 'probe' || !m || m.complete) continue;
        if (slot - meta.lastBuySlot < cfg.addCooldownSlots) continue;

        const h = computeHealth(m, slot);
        if (!h) continue;
        const track = classifyEntryTrack(m, h, slot, true);
        if (track === null) continue;
        if (h.rqSol < meta.lastBuyRqSol + cfg.addMinRqStepSol) continue;

        const targetFrac = targetAllocFrac(track, h) * cppiScale;
        const targetLamports = BigInt(Math.floor(equitySol * targetFrac * SOL_NUM));
        if (pos.cost_lamports >= (targetLamports * 92n) / 100n) continue;

        const roomPortfolio = maxPortfolioLamports > deployedCostLamports ? maxPortfolioLamports - deployedCostLamports : 0n;
        const roomPos = targetLamports - pos.cost_lamports;
        const want = roomPos < roomPortfolio ? roomPos : roomPortfolio;
        const minAddLamports = BigInt(Math.floor(cfg.minAddSol * SOL_NUM));
        if (want < minAddLamports) continue;

        const cap = safeMaxBuyLamports(m);
        const sendAmt = want < cap ? want : cap;
        if (sendAmt >= minAddLamports) {
          if (emitBuy(mint, sendAmt, track)) {
            deployedCostLamports += sendAmt;
          }
        }
      }

      // 3. Fresh high-conviction alpha entries (Track 1 Organic + Track 2 Flushed Takeover).
      let committedSlots = state.committedPositionCount();
      if (committedSlots < maxOpenPositions && deployedCostLamports < maxPortfolioLamports) {
        const candidates: { mint: Pubkey; score: number; h: CurveHealth; track: 'organic' | 'flushed' }[] = [];
        const sortedTouched = [...touchedMints].sort();
        const quickMinRq = Math.min(cfg.orgMinEntryRqSol, cfg.flushedMinEntryRqSol);
        for (const mint of sortedTouched) {
          if (state.positions.has(mint) || hasPendingOnMint(state, mint)) continue;
          const m = mints.get(mint);
          if (!m || m.complete) continue;
          const rqQuick = Number(m.recorded.rq) / SOL_NUM;
          if (rqQuick < quickMinRq) continue;

          const hist = alphaHistory.get(mint);
          if (hist !== undefined) {
            if (hist.attempts >= cfg.maxAttemptsPerMint) continue;
            if (rqQuick < hist.lastPeakRqSol + cfg.reentryBreakoutDeltaSol) continue;
          }

          const h = computeHealth(m, slot);
          if (!h) continue;
          const track = classifyEntryTrack(m, h, slot, false);
          if (track === null) continue;
          const vrCenter = Math.max(0, 1.0 - Math.abs(h.turnoverRatio - 3.5) / 3.5);
          const score =
            h.rqSol * 1.0 +
            h.holderRetention * 20.0 +
            vrCenter * 12.0 +
            Math.min(40, h.effHolders) * 0.3 +
            (track === 'organic' ? 5.0 : 0.0);
          candidates.push({ mint, score, h, track });
        }

        candidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1));
        for (const cand of candidates) {
          if (committedSlots >= maxOpenPositions) break;
          if (deployedCostLamports >= maxPortfolioLamports) break;
          const m = mints.get(cand.mint)!;
          const targetFrac = targetAllocFrac(cand.track, cand.h) * cppiScale;
          const targetLamports = BigInt(Math.floor(equitySol * targetFrac * SOL_NUM));
          const roomPortfolio = maxPortfolioLamports > deployedCostLamports ? maxPortfolioLamports - deployedCostLamports : 0n;
          const want = targetLamports < roomPortfolio ? targetLamports : roomPortfolio;
          const cap = safeMaxBuyLamports(m);
          const sendAmt = want < cap ? want : cap;
          if (sendAmt >= MIN_QUALIFYING_BUY) {
            if (emitBuy(cand.mint, sendAmt, cand.track)) {
              const hist = alphaHistory.get(cand.mint) ?? { attempts: 0, lastPeakRqSol: 0 };
              hist.attempts += 1;
              hist.lastPeakRqSol = Math.max(hist.lastPeakRqSol, cand.h.rqSol);
              alphaHistory.set(cand.mint, hist);
              deployedCostLamports += sendAmt;
              committedSlots += 1;
            }
          }
        }
      }

      // 4. Zero-interference compliance probe engine.
      const elapsedSec = startTimeSec !== null && latestTimeSec !== null ? Math.max(0, latestTimeSec - startTimeSec) : 0;
      const desiredByNow = Math.min(cfg.targetQualifyingMints, Math.floor(elapsedSec / cfg.probePaceSeconds) + 4);
      const completedPlusActive = qualifyingMints.size + openTrips.size;
      if (
        qualifyingMints.size < cfg.targetQualifyingMints &&
        completedPlusActive < desiredByNow &&
        activeProbes === 0 &&
        committedSlots <= maxOpenPositions - 2
      ) {
        let bestProbeMint: Pubkey | null = null;
        let bestProbeScore = -1;
        const sortedTouched = [...touchedMints].sort();
        for (const mint of sortedTouched) {
          if (qualifyingMints.has(mint) || probedMints.has(mint) || alphaHistory.has(mint)) continue;
          if (state.positions.has(mint) || hasPendingOnMint(state, mint)) continue;
          const m = mints.get(mint);
          if (!m || m.complete) continue;
          if (slot - m.createSlot < cfg.probeMinAgeSlots || m.tradeCount < 4) continue;
          const eff = getEffectiveReserves(m);
          const rqSol = Number(eff.rq) / SOL_NUM;
          if (rqSol < cfg.probeMinRqSol || rqSol > cfg.probeMaxRqSol) continue;
          if (safeMaxBuyLamports(m) < cfg.probeBuyLamports) continue;
          const sc = Math.min(rqSol, 25) + m.seenBuyers.size * 0.25;
          if (sc > bestProbeScore) {
            bestProbeScore = sc;
            bestProbeMint = mint;
          }
        }
        if (bestProbeMint !== null) {
          if (emitBuy(bestProbeMint, cfg.probeBuyLamports, 'probe')) {
            probedMints.add(bestProbeMint);
            activeProbes += 1;
            committedSlots += 1;
          }
        }
      }

      return orders;
    },
  };
}
