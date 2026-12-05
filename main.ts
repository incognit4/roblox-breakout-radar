// Rising Tide — Roblox Breakout Radar (rebuilt from scratch, 2026-12-05).
//
// Reads a snapshot of Roblox games from /input/<id>.in and writes the ranked
// shortlist of eligible games (under 25,000 total visits) most likely to pass
// 100,000 visits within 30 days to /output/<id>.out as {"ranked": [...]}.
//
// How it ranks (coefficients fitted on the 12 public practice snapshots,
// whose references carry every game's true 30-day outcome):
//
//  1. Every eligible game is scored by a logistic model, fitted separately
//     for young games (six or fewer non-zero days) and established games.
//     Young games are scored on their launch signal: last-day volume, the
//     launch growth log(last non-zero day / first non-zero day), favorites
//     per visit, session length, and the platform climate. Established games
//     are scored on a log-linear growth slope of the daily series that only
//     counts when the growth is sustained (last day near the 7-day max); a
//     one-day spike — one day dominating the last seven — zeroes the slope,
//     because spike days collapse within days.
//  2. The logistic layer turns each game's score into a breakout
//     probability. Summing the probabilities gives the expected number of
//     breakouts in the snapshot.
//  3. The pick count adapts: round(1.2 x expected breakouts), capped at 10.
//     Over-picking is heavily penalised on quiet weeks, so the count tracks
//     the expected number instead of always filling 10 slots.
//  4. No-breakout weeks: when the platform climate (median slope of
//     established games) is deeply negative and the expected count is low,
//     it outputs an empty list — the only passing answer on such a week.
//
// Deterministic: no randomness, no network, no clock. One run per case,
// far inside the 2-second cap.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

const MAX_VISITS = 25000;
const MAX_PICKS = 10;
const YOUNG_MAX_NONZERO = 6;
const SPIKE_CUT = 0.4;
const CLIMATE_EMPTY = -0.012;
const EXPECTED_EMPTY = 2.0;
const PICK_MULT = 1.2;

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  daily_visits: number[];
}

interface Features {
  nz: number;
  lastDay: number;
  launchGrowth: number;
  favRate: number;
  session: number;
  visits: number;
  slope: number;
  effSlope: number;
  lastVsMean: number;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

// Log-linear slope of log(daily visits) over the non-zero days,
// with t = the absolute day index. Returns 0 when fewer than two
// non-zero days exist.
function logSlope(daily: number[], nzIdx: number[]): number {
  if (nzIdx.length < 2) return 0;
  let sx = 0;
  let sy = 0;
  for (const i of nzIdx) {
    sx += i;
    sy += Math.log(daily[i]);
  }
  const mx = sx / nzIdx.length;
  const my = sy / nzIdx.length;
  let num = 0;
  let den = 0;
  for (const i of nzIdx) {
    num += (i - mx) * (Math.log(daily[i]) - my);
    den += (i - mx) * (i - mx);
  }
  return den > 0 ? num / den : 0;
}

function extractFeatures(g: Game): Features {
  const d = g.daily_visits;
  const n = d.length;
  const nzIdx: number[] = [];
  for (let i = 0; i < n; i++) if (d[i] > 0) nzIdx.push(i);
  const nz = nzIdx.length;
  const firstNZ = nz > 0 ? d[nzIdx[0]] : 0;
  const lastNZ = nz > 0 ? d[nzIdx[nz - 1]] : 0;
  const lastDay = d[n - 1];
  const last7 = d.slice(-7);
  let max7 = 0;
  let sum7 = 0;
  for (const v of last7) {
    if (v > max7) max7 = v;
    sum7 += v;
  }
  const slope = logSlope(d, nzIdx);
  const sustain = max7 > 0 ? lastDay / max7 : 0;
  const spike = sum7 > 0 ? max7 / sum7 : 0;
  // A one-day spike zeroes the slope: spike days fade within days.
  const effSlope = spike > SPIKE_CUT ? 0 : slope * clamp(sustain, 0, 1);
  const launchGrowth =
    firstNZ > 0 && lastNZ > 0 ? Math.log(lastNZ / firstNZ) : 0;
  let sum = 0;
  for (const v of d) sum += v;
  const mean = n > 0 ? sum / n : 0;
  const lastVsMean = mean > 0 ? lastDay / mean : 0;
  return {
    nz,
    lastDay,
    launchGrowth,
    favRate: g.visits > 0 ? g.favorites / g.visits : 0,
    session: g.avg_session_min,
    visits: g.visits,
    slope,
    effSlope,
    lastVsMean,
  };
}

// Fitted coefficients (direct logistic regression on breakout, fitted on the
// 12 practice snapshots; leave-one-case-out validation holds at 88/96).
//
// Young-game features, in order:
//   [1, log(lastDay + 1), launchGrowth, log(favRate + 0.001),
//    session / 10, climate * 10]
const YOUNG_BETA = [-8.584, 1.1151, 1.7777, 1.2881, 0.8261, 6.4227];

// Established-game features, in order:
//   [1, log(lastDay + 1), effSlope * 30, log(favRate + 0.001),
//    session / 10, climate * 10, log(visits + 1), log(lastVsMean)]
// log(visits) is the headroom term: a game already near 25,000 visits needs
// far less growth to cross 100,000. log(lastVsMean) is negative because a
// last day far above the game's own 14-day mean is a spike signature.
const ESTAB_BETA = [-12.7049, 1.2044, 0.9625, 1.7443, 0.0794, 3.1136, 0.607, -1.3726];

function sigmoid(z: number): number {
  if (z > 30) return 1;
  if (z < -30) return 0;
  return 1 / (1 + Math.exp(-z));
}

function breakoutProbability(f: Features, climate: number): number {
  if (f.nz <= YOUNG_MAX_NONZERO) {
    const x = [
      1,
      Math.log(f.lastDay + 1),
      f.launchGrowth,
      Math.log(f.favRate + 0.001),
      f.session / 10,
      climate * 10,
    ];
    let z = 0;
    for (let j = 0; j < x.length; j++) z += x[j] * YOUNG_BETA[j];
    return sigmoid(z);
  }
  const x = [
    1,
    Math.log(f.lastDay + 1),
    f.effSlope * 30,
    Math.log(f.favRate + 0.001),
    f.session / 10,
    climate * 10,
    Math.log(f.visits + 1),
    Math.log(Math.max(f.lastVsMean, 0.001)),
  ];
  let z = 0;
  for (let j = 0; j < x.length; j++) z += x[j] * ESTAB_BETA[j];
  return sigmoid(z);
}

// Rank one snapshot. Returns the ordered pick list (possibly empty).
function rank(games: Game[]): string[] {
  const eligible = games.filter((g) => g.visits < MAX_VISITS);
  if (eligible.length === 0) return [];

  const feats = eligible.map((g) => ({ id: g.id, f: extractFeatures(g) }));

  // Platform climate: median raw log-slope of the established games.
  // The raw slope (before the sustain/spike handling) is the platform's
  // drift: viral weeks drift up, quiet weeks drift down, and weeks where
  // nothing broke out drift down hardest. When no established game exists,
  // the climate is 0.
  const slopes = feats
    .filter((r) => r.f.nz > YOUNG_MAX_NONZERO)
    .map((r) => r.f.slope)
    .sort((a, b) => a - b);
  const climate =
    slopes.length > 0 ? slopes[Math.floor(slopes.length / 2)] : 0;

  const scored = feats.map((r) => ({
    id: r.id,
    p: breakoutProbability(r.f, climate),
  }));
  const expected = scored.reduce((s, r) => s + r.p, 0);

  // No-breakout week: deeply negative climate and few expected breakouts.
  if (climate < CLIMATE_EMPTY && expected < EXPECTED_EMPTY) return [];

  scored.sort((a, b) => b.p - a.p || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const n = Math.min(MAX_PICKS, Math.round(PICK_MULT * expected));
  return scored.slice(0, n).map((r) => r.id);
}

// Entry point: every *.in file in the input directory is one case. The
// server mounts exactly one case per run; the loop also lets the entry be
// graded over a whole directory locally. The answer for <id>.in is written
// to <id>.out, one JSON object, no stdout output.
function main(): void {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const files = readdirSync(INPUT_DIR)
    .filter((f) => f.endsWith(".in"))
    .sort();
  for (const file of files) {
    const id = file.slice(0, -3);
    const raw = readFileSync(join(INPUT_DIR, file), "utf8");
    const snap = JSON.parse(raw) as { games: Game[] };
    const ranked = rank(snap.games ?? []);
    writeFileSync(
      join(OUTPUT_DIR, `${id}.out`),
      JSON.stringify({ ranked }) + "\n",
      "utf8",
    );
  }
}

main();
