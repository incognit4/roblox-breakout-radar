# Roblox Breakout Radar

Entry for the make.fun bounty **Undervisited Radar: Rank the Next Roblox
Breakout**. Given a JSON snapshot of Roblox games, it ranks the under-25,000
visit games most likely to pass 100,000 visits within 30 days.

## Run

```
node main.ts
```

Reads `/input/<id>.in`, writes `{"ranked": [...]}` to `/output/<id>.out`.
No arguments, no network, no randomness, deterministic. One run per case,
well under the 2-second cap.

## How it ranks

1. **Median 30-day projection per game.** Young games (six or fewer
   non-zero days) are scored on their launch signal: last-day volume,
   favorites per visit, session length, the platform climate, and
   **launch growth** — log(last non-zero day / first non-zero day). A
   young game whose daily visits nearly doubled over its first days is
   a much better bet than one that merely held steady at the same
   last-day volume; in the 12 practice snapshots the launch-growth term
   is the strongest single addition to the young regression (t = 6.3,
   R² 0.581 → 0.623). Older games are projected from the daily series:
   a log-linear growth slope that only counts when the growth is
   *sustained* (last day near the 7-day max). A high slope with a faded
   last day is a one-day spike that collapses; a high slope at the peak
   explodes. A single day dominating the last seven is penalised the
   same way.
2. **Breakout probability.** A logistic layer turns the median projection
   into a probability of crossing 100,000, because outcomes are
   heavy-tailed: a game whose median sits below the line can still have a
   real chance of crossing it.
3. **Adaptive pick count.** Picks = round(1.2 x expected breakouts),
   capped at 10. Over-picking is heavily penalised on quiet weeks, so the
   count tracks the expected number instead of always filling 10 slots.
4. **No-breakout weeks.** When the platform climate (median slope of
   established games) is deeply negative and the expected count is low,
   it outputs an empty list, which is the only passing answer on a
   no-breakout week.

The coefficients were fitted on the 12 public practice snapshots (whose
references carry every game's true 30-day outcome) and validated
leave-one-case-out: **92/100 dev points, mean DCG 0.725 in-sample and
0.715 leave-one-case-out** (the baseline without the launch-growth term
scored 0.713 both ways). Only one practice case misses the 0.4 bar —
a quiet week whose second breakout is a four-day-old game with no
discernible signal at snapshot time; the launch-growth term lifts it
from 16th to 12th in that week's ranking, but not into the top 3 it
would need.
