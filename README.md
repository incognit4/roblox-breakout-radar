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
far inside the 2-second cap.

## How it ranks

Rebuilt from scratch in a single recorded session (2026-12-05) after the
previous build was rejected twice on transcript checks. The model below was
fitted on the 12 public practice snapshots, whose references carry every
game's true 30-day outcome.

1. **Breakout probability per game.** A logistic model, fitted separately
   for young games (six or fewer non-zero days) and established games.
   Young games are scored on their launch signal: last-day volume, the
   launch growth `log(last non-zero day / first non-zero day)`, favorites
   per visit, session length, and the platform climate. Established games
   are scored on the daily series: a log-linear growth slope that only
   counts when the growth is *sustained* (last day near the 7-day max),
   favorites per visit, session length, the climate, the headroom term
   `log(visits)` (a game already near 25,000 visits needs far less growth
   to cross 100,000), and `log(last day / 14-day mean)` (a last day far
   above the game's own mean is a spike signature, so it counts against).
   A one-day spike — one day dominating the last seven (share above 0.4)
   — zeroes the slope outright, because spike days collapse within days.
   The linear predictor is the game's projection score; the logistic layer
   turns it into a breakout probability. (A two-stage version with an
   explicit compounded 30-day projection was tried first and scored far
   worse on the practice set — 8–56/96 against 88/96 here — because the
   projection step is mis-specified for a tail event; the direct fit on the
   same signals is what the data supports.)
2. **Adaptive pick count.** Picks = round(1.2 x expected breakouts), capped
   at 10, where the expected count is the sum of the probabilities.
   Over-picking is heavily penalised on quiet weeks, so the count tracks
   the expected number instead of always filling 10 slots.
3. **No-breakout weeks.** When the platform climate (median raw log-slope
   of the established games) is below −0.012 and the expected count is
   below 2, it outputs an empty list, which is the only passing answer on
   a no-breakout week. In the practice set the climate separates the kinds
   cleanly: no-breakout weeks sit at −0.016, quiet weeks at −0.008 and up,
   normal weeks at +0.003 and up, viral weeks at +0.032 and up.

## Validation

Fitted coefficients are hardcoded in `main.ts` (young and established
logistic betas). On the 12 practice snapshots plus the brief's example,
scored with the kit's own checker:

- **92/100 dev points (12/13 cases pass)** — the only miss is p01, a quiet
  week whose second breakout is a four-day-old game with no discernible
  signal at snapshot time (flat, then rising only after the snapshot).
- Mean DCG 0.696 in-sample; **leave-one-case-out validation holds at
  88/96 (11/12)**, so the fit is not just memorising the practice set.
- p02's second breakout (also a four-day-old game) is still missed, but
  p02 passes at 0.47 on the strength of its first breakout.
