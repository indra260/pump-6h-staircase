# Staircase-6H — Pump.fun 6H Paper Bot

![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/indra260/pump-6h-staircase/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/indra260/pump-6h-staircase/reward.svg)

Entry for the [Pump.fun 6H Paper Bot Sprint on make.fun](https://make.fun):
a deterministic paper-trading bot for the `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL), 10 SOL paper capital, no real
funds traded.

## Thesis

In a six-hour replay the only coins that can pay for the funnel are the few
that keep climbing toward curve completion, so probe many young coins
cheaply while their early flow is broad and one-sided, cut every probe that
stalls, and pyramid only into positions the market has already confirmed.

## How it trades

- **Funnel:** first buys only on young coins (≤900 slots) with at least 12
  distinct non-creator buyers, ≥6 SOL of buys, sell/buy ratio ≤0.35,
  price already 1.12–4.5x its first print, positive recent net flow, and
  no creator sell. Probe size 0.015 SOL (capped at 1% of real reserves).
- **Pyramid:** adds of ~90% of committed size each time price steps 8%
  above the last buy with positive flow, up to 1.6 SOL per coin.
- **Exits:** −30% stop from the probe price, 450-slot time stop unless up
  60%+, flow-fade and creator-dump exits, half sold at 3x the probe price,
  and a 42% trailing stop on the remainder — no fixed take-profit, so the
  right tail stays open.
- **Guardrail pacing:** a relaxed probe mode keeps distinct round trips
  ahead of the 20-coin minimum pace.

Deterministic: no clock, no randomness, no network; the bot is a pure
function of the batches it is fed (`main.ts` speaks agent-fun/replay/v2,
`strategy.ts` holds the logic, `tools/` holds the offline simulator and
parameter sweep used to tune it).

## Dev-window result (kit grade-local, process driver)

- Net PnL **+1.862 SOL** on 10 SOL (90% interval −1.42 .. +5.72)
- Net at 2x fees **+1.262 SOL**; 532 fills, 171 coins, 180 round trips
- Win rate 10.0%, max drawdown 16.0%, guardrails met, two executions
  byte-identical

The dev window is one sample; most PnL comes from a few coins, which is
the nature of this template.

## License

MIT — see `LICENSE`.
