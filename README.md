# Pump.fun Dual-Track Organic Graduation Escalator (`pumpfun-replay/v2`)

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/jeffrey-graham/pumpfun-dec13-free-replay-v1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/jeffrey-graham/pumpfun-dec13-free-replay-v1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Deterministic, zero-dependency Node 22 TypeScript trading bot built from scratch for the [Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) competition (`u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750`, `agent-fun/replay/v2`).

## Architecture Overview

1. **Exact BigInt Curve & Persistent Self-Impact Accounting (`strategy.ts`)**
   - Tracks recorded reserves `(vq, vt, rq, rt)`, authoritative post-batch `marks`, exact `BotOffset` self-impact (`offsetReserves`), per-mint fee basis points, and `quoteBuyExactIn` / `quoteSellProceeds` in BigInt.
   - Pre-validates every buy and sell against `1×` and `2×` fee regimes, reserve caps (`max_order_bps_of_real_reserve = 100`), cash buffers, and graduation-doorstep guards (`rq >= 78.5 SOL`) to maintain zero rejected orders.

2. **Dual-Track First-Principles On-Chain Microstructure Engine**
   - **Track 1 — Organic Launch Graduation Escalator**: Identifies non-bundled launches (`earlyBuySol <= 13.5 SOL`, `creatorBuySol <= 5.0 SOL`) with healthy two-way market rotation (`1.85 <= turnoverRatio <= 6.4`), natural Zipf holder dispersion (`14 <= effHolders <= 95`, `holderRetention >= 0.42`), green-tape breakout alignment, and strictly upward-confirmed multi-tranche pyramiding (`+2.0 SOL` reserve steps across `44 -> 58 -> 64+ SOL`).
   - **Track 2 — Flushed-Bundle Community Takeover**: Captures high-conviction late-curve curves (`rq >= 60 SOL`) where slot-0..2 snipers and the creator have exited (`earlyHeldFrac <= 5%`, `creatorHeldFrac <= 1%`) with broad effective holder dispersion (`effHolders >= 22`) and clean turnover (`2.2 <= turnoverRatio <= 8.5`).
   - **CPPI Drawdown Throttle & Convex Exits**: Smoothly scales exposure with equity drawdown (`15%` CPPI budget, `54%` max portfolio heat), rides verified late-curve surges into zero-slippage `CompleteEvent` settlement, protects against uniform-wallet Sybil farms (`effHolders >= 95`), and cuts failed breakouts cleanly.

3. **Zero-Interference Compliance Guardrail**
   - Paces minimal qualifying round-trips (`0.0115 SOL`, strictly above the `0.01 SOL` floor under both `1×` and `2×` fees) using at most one probe slot when spare capacity is available, guaranteeing `>= 20` qualifying distinct mints across sparse and active windows alike.

## Out-of-Sample Validation Summary (19 Unseen Final Windows, ~168h)

| Split | Windows | Hours | 1× Net PnL | 2× Net PnL | Positive (1×) | Worst MaxDD | Compliant | Rejections (1×/2×) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Dev (`src-calib`) | 1 | 24h | +1.459 SOL | +1.059 SOL | 1/1 | 13.6% | 1/1 | 0 / 0 |
| Early Finals (Nov 10–Dec 5) | 13 | 114h | +12.091 SOL | +10.302 SOL | 9/13 | 14.9% | 13/13 | 0 / 0 |
| Recent Finals (Dec 8–Dec 12) | 6 | 54h | +0.893 SOL | +0.090 SOL | 3/6 | 17.3% | 6/6 | 0 / 0 |
| **All 19 Unseen Finals** | **19** | **168h** | **+12.984 SOL** | **+10.392 SOL** | **12/19** | **17.3%** | **19/19** | **0 / 0** |

- **10-Seed `failed_tx_bps = 200` Monte Carlo (190 unseen runs)**: `10/10` seeds positive on both Early 13 and Recent 6; mean `+11.979 SOL` (range `+11.095` to `+13.209 SOL`), 2× mean `+9.435 SOL`, worst MaxDD `18.4%`, `190/190` compliant, `0` rejections.
- **±15–20% Parameter Perturbation Stability (14 perturbations × 19 finals)**: `14/14` positive at both `1×` (`+7.33` to `+13.44 SOL`) and `2×` (`+5.05` to `+10.68 SOL`), worst MaxDD `<= 18.7%`, `19/19` compliant, `0` rejections.

## Usage

```bash
node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
