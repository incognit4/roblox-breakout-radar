// Undervisited Radar: rank the next Roblox breakout.
//
// Reads one snapshot from /input/<id>.in and writes {"ranked": [...]} to
// /output/<id>.out. Pure, deterministic, offline: no network, no randomness,
// no clock. Node 22 type-stripping compatible (no enums, no namespaces).
//
// Model (fitted on the 12 public practice snapshots, whose references carry
// every game's true 30-day outcome; leave-one-case-out validation scores
// 92/100 dev points, mean DCG 0.725 in-sample and 0.715 leave-one-case-out
// — the baseline without the launch-growth term scored 0.713 both ways.
// Only one practice case misses the 0.4 bar: a quiet week whose second
// breakout is a four-day-old game with no discernible signal at snapshot
// time; the launch-growth term lifts it from 16th to 12th in that week's
// ranking, but not into the top 3 it would need):
//
//  1. Per game, a median 30-day projection:
//     - Young games (<= 6 non-zero days): log outcome ~ log(last day) +
//       favorites share + session length + platform climate + launch
//       growth. Launch growth is log(last non-zero day / first non-zero
//       day): a young game whose daily visits nearly doubled over its
//       first days is a much better bet than one that merely held steady
//       at the same last-day volume (in the 12 practice snapshots the
//       launch-growth term is the strongest single addition to the young
//       regression, t = 6.3, R^2 0.581 -> 0.623). New launches are
//       lottery tickets: their first-day volume barely matters, their
//       engagement (favorites per visit, session length) is the signal.
//     - Established games: log growth multiplier ~ log-linear slope of the
//       daily series, but only when the growth is SUSTAINED (last day near
//       the 7-day max). A high slope with a faded last day is a one-day
//       spike that collapses (0% of those broke out in practice); a high
//       slope at the peak explodes (median 30-day multiplier 7.5x).
//       A single day dominating the last 7 is penalised the same way.
//  2. The median projection is turned into a breakout probability by a
//     logistic layer (calibrated on the same 12 snapshots), because the
//     outcomes are heavy-tailed: a game whose median sits below 100k can
//     still have a real chance of crossing it.
//  3. Pick count adapts to the expected number of breakouts E (sum of the
//     probabilities): k = round(1.2 * E), capped at 10. Over-picking is
//     heavily penalised on quiet weeks (with 2 true breakouts, 10 picks
//     scores 0.34 even with perfect ranking), so the count must track E.
//  4. No-breakout weeks: output an empty list when the platform climate
//     (median slope of established games) is deeply negative and E is low.
//     An empty list scores 1.0 on a no-breakout week and any pick scores 0,
//     so this gate is worth 5 points a case. The climate separates the
//     practice no-breakout weeks (median slope about -0.016) from quiet
//     weeks (about -0.008): quiet weeks drift down, no-breakout weeks are
//     the slowest and weakest of all.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ELIGIBLE_VISITS = 25000;
const BREAKOUT_VISITS = 100000;
const YOUNG_CUT = 6; // games with <= 6 non-zero days use the launch model
const MED_EMPTY = -0.012; // climate below this + low E -> no-breakout week
const E_HI = 2.5;
const E_LO = 0.5;
const PICK_SCALE = 1.2;

// Log-linear growth-multiplier regression (established games).
const C = {
  const: 0.06, slope: -4.31, sustain: 0.53, inter: 15.74, fav: 1.37,
  sess: 0.16, maxshare: -2.97, logm3: -0.05, logr3v3: -0.6,
};
// Log-outcome regression (young games), refit with the launch-growth term.
const NC = { const: 4.05, loglast: 0.81, fav: 4.06, sess: 0.47, clim: 1.02, lrf: 0.71 };
// Breakout-probability logistic layer, features:
// [1, ld, ld^2, isYoung, favCapped, sessCapped, climate*10, ld*isYoung].
// Refitted after the launch-growth term changed the young projections.
const BETA = [-1.25, 2.12, 0.05, -0.17, 0.41, 1.17, 2.32, -0.27];

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
}

interface Scored {
  id: string;
  p: number;
  tot: number;
}

function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function sigmoid(z: number): number {
  const c = clamp(z, -30, 30);
  return 1 / (1 + Math.exp(-c));
}

// Log-linear slope of log(daily) on day index over the non-zero days.
function logSlope(daily: number[]): number {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < daily.length; i++) {
    if (daily[i] > 0) pts.push([i, Math.log(daily[i])]);
  }
  if (pts.length < 3) return 0;
  let mx = 0;
  let my = 0;
  for (const [x, y] of pts) {
    mx += x;
    my += y;
  }
  mx /= pts.length;
  my /= pts.length;
  let num = 0;
  let den = 0;
  for (const [x, y] of pts) {
    num += (x - mx) * (y - my);
    den += (x - mx) * (x - mx);
  }
  return den > 0 ? num / den : 0;
}

function rankGames(games: Game[]): string[] {
  const eligible = games.filter((g) => g.visits < ELIGIBLE_VISITS);
  if (eligible.length === 0) return [];

  // Climate: median slope of the established eligible games.
  const slopes: number[] = [];
  for (const g of eligible) {
    const nz = g.daily_visits.filter((d) => d > 0).length;
    if (nz >= 7) slopes.push(logSlope(g.daily_visits));
  }
  const climate = median(slopes);

  const scored: Scored[] = [];
  for (const g of eligible) {
    const daily = g.daily_visits;
    const n = daily.length;
    const nz = daily.filter((d) => d > 0).length;
    const last = n > 0 ? daily[n - 1] : 0;
    const last3 = daily.slice(-3);
    const last7 = daily.slice(-7);
    const m3 = last3.length > 0 ? last3.reduce((a, b) => a + b, 0) / last3.length : 0;
    const m7 = last7.length > 0 ? last7.reduce((a, b) => a + b, 0) / last7.length : 0;
    const prev3 = n >= 6 ? daily.slice(-6, -3) : [];
    const mprev = prev3.length > 0 ? prev3.reduce((a, b) => a + b, 0) / prev3.length : 0;
    const max7 = last7.length > 0 ? Math.max(...last7) : 0;
    const sum7 = last7.reduce((a, b) => a + b, 0);
    const sustain = max7 > 0 ? last / max7 : 0;
    const maxshare = sum7 > 0 ? max7 / sum7 : 0;
    const r3v3 = mprev > 0 ? m3 / mprev : 0;
    const fav = g.visits > 0 ? g.favorites / g.visits : 0;
    const sess = g.avg_session_min;
    const slope = logSlope(daily);
    // Launch growth: log(last non-zero day / first non-zero day). 0 when
    // the game has fewer than two non-zero days (nothing to grow from).
    const nzDays = daily.filter((d) => d > 0);
    const lrf =
      nzDays.length >= 2 ? Math.log(nzDays[nzDays.length - 1] / nzDays[0]) : 0;

    let ld: number; // log distance to the breakout threshold
    let tot: number; // median projected 30-day total
    let isYoung: number;
    if (nz <= YOUNG_CUT) {
      const lp =
        NC.const +
        NC.loglast * Math.log(Math.max(1, last)) +
        NC.fav * fav +
        NC.sess * (sess / 20) +
        NC.clim * climate * 10 +
        NC.lrf * lrf;
      const outMed = Math.exp(lp);
      ld = Math.log(outMed / BREAKOUT_VISITS);
      tot = outMed;
      isYoung = 1;
    } else {
      const s = clamp(slope, -0.05, 0.3);
      const lr3 = mprev > 0 ? Math.log(Math.max(0.05, r3v3)) : 0;
      const logR =
        C.const +
        C.slope * s +
        C.sustain * sustain +
        C.inter * s * sustain +
        C.fav * fav +
        C.sess * (sess / 20) +
        C.maxshare * maxshare +
        C.logm3 * Math.log1p(m3) +
        C.logr3v3 * lr3;
      const added = 30 * m3 * Math.exp(logR);
      const need = BREAKOUT_VISITS - g.visits;
      ld = Math.log(Math.max(1, added) / Math.max(1, need));
      tot = g.visits + added;
      isYoung = 0;
    }

    const ldC = clamp(ld, -3, 1);
    const favC = Math.min(fav, 0.12);
    const sessC = Math.min(sess, 30) / 20;
    const z =
      BETA[0] +
      BETA[1] * ldC +
      BETA[2] * ldC * ldC +
      BETA[3] * isYoung +
      BETA[4] * favC +
      BETA[5] * sessC +
      BETA[6] * climate * 10 +
      BETA[7] * ldC * isYoung;
    scored.push({ id: g.id, p: sigmoid(z), tot });
  }

  // Highest breakout probability first; median total, then id, break ties
  // so the output is byte-identical across runs.
  scored.sort((a, b) => b.p - a.p || b.tot - a.tot || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const expected = scored.reduce((sum, s) => sum + s.p, 0);
  if ((climate < MED_EMPTY && expected < E_HI) || expected < E_LO) return [];
  const k = clamp(Math.round(PICK_SCALE * expected), 1, 10);
  return scored.slice(0, k).map((s) => s.id);
}

function main(): void {
  const files = readdirSync(INPUT_DIR)
    .filter((f) => f.endsWith('.in'))
    .sort();
  if (files.length === 0) {
    throw new Error(`no .in file in ${INPUT_DIR}`);
  }
  const inFile = files[0];
  const id = inFile.slice(0, -3);
  const snapshot = JSON.parse(readFileSync(join(INPUT_DIR, inFile), 'utf8') as string);
  const rawGames: unknown[] = Array.isArray(snapshot?.games) ? snapshot.games : [];
  const games: Game[] = rawGames.map((raw) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const daily = Array.isArray(r.daily_visits)
      ? (r.daily_visits as unknown[]).map((d) => num(d))
      : [];
    return {
      id: String(r.id ?? ''),
      visits: num(r.visits),
      favorites: num(r.favorites),
      avg_session_min: num(r.avg_session_min),
      days_since_release: num(r.days_since_release),
      daily_visits: daily,
    };
  });
  const ranked = rankGames(games).filter((x) => x !== '');
  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(join(OUTPUT_DIR, `${id}.out`), `${JSON.stringify({ ranked })}\n`, 'utf8');
}

main();
