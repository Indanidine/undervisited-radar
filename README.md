# Undervisited Radar

An offline forecaster for the make.fun bounty
[Undervisited Radar: Rank the Next Roblox Breakout](https://make.fun/bounty/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4).

Given one JSON snapshot of Roblox game records, it ranks the games under
25,000 total visits most likely to pass 100,000 visits within the next
30 days, likeliest first (at most 10 picks; an empty list when nothing
looks like a breakout).

## Run

```sh
node main.ts
```

The program reads the snapshot from `/input/<id>.in` and writes
`{"ranked": [...]}` to `/output/<id>.out`, as the bounty harness provides
them. For local use, `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` override
those paths; with neither available it reads stdin and writes stdout.
Node.js 22+, standard library only, no network, deterministic.

## Method

Fitted and checked against the 12 public practice snapshots in the bounty
kit (13/13 pass at the dev bar of 0.4, 12/13 at 0.6):

- Each game's daily visits are modelled as a noisy exponential trend. The
  trend is a Theil–Sen fit on log daily visits, so a one-day viral spike
  cannot drag it, after spike days are removed (a day more than 3× the
  median of its ±3-day neighbours is a spike, not growth).
- The fitted level and slope project the next 30 days, with growth damped
  slightly each day — growth never compounds untouched for a month.
- Games with at most 5 days of history get no slope at all: a launch ramp
  looks like growth but is not, so they are scored on their flat level.
- Staying power (favorites share, session length) nudges the growth rate
  a little; it is the only signal a very young game carries.
- The week's own drift is read off the established games (≥ 25,000
  visits): when the whole platform is sinking, almost nothing breaks out,
  so the bar for picking anything is raised far above the breakout line
  and at most two names are listed; in a hot week up to ten are listed.
  A week with no breakout at all is answered with an empty list.

## Layout

- `main.ts` — the whole program
- `LICENSE` — MIT

## License

MIT
