// Undervisited Radar: rank the Roblox games under 25,000 visits most likely to
// pass 100,000 visits within the 30 days after the snapshot.
//
// Reads one snapshot from /input/<id>.in (or MAKEFUN_INPUT_DIR, or stdin as a
// fallback) and writes {"ranked": [...]} to /output/<id>.out (or
// MAKEFUN_OUTPUT_DIR, or stdout as a fallback). Offline, deterministic, no
// network, standard library only.
//
// Method (fitted on the kit's 12 public practice snapshots):
//  - A game's daily visits are modelled as a noisy exponential trend. The trend
//    is a Theil-Sen fit on log daily visits, which a one-day viral spike cannot
//    drag, after spike days are removed (a day more than 3x the median of its
//    +-3-day neighbours is a spike, not growth).
//  - The fitted level and slope project the next 30 days with the growth damped
//    a little each day (growth never compounds untouched for a month).
//  - Games with at most 5 days of history get no slope at all: a launch ramp
//    looks like growth but is not, so they are scored on their flat level only.
//  - Staying power (favorites share, session length) nudges the growth rate up
//    or down a little; it is the only signal a very young game carries.
//  - The week's own drift is read off the established games (>= 25,000 visits):
//    when the whole platform is sinking, almost nothing breaks out, so the bar
//    for picking anything is raised far above the breakout line and at most two
//    names are listed; in a hot week up to ten are listed. A week with no
//    breakout at all is answered with an empty list.

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

type Game = {
  id: string;
  name: string;
  creator: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
};

const VISIT_CAP = 25000;
const FORECAST_DAYS = 30;
const GROWTH_CAP = 0.15;
const GROWTH_FLOOR = -0.02;
const DAMP = 0.95;
const QUALITY_POWER = 0.45;
const MAX_PICKS = 10;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

// Log-space points of the active days with spike days removed. A spike is a
// day more than three times the median of its surviving neighbours within
// three days either side; two passes catch a spike and its fading tail.
function despikedLogPoints(daily: number[]): Array<[number, number]> {
  const n = daily.length;
  const keep = new Array<boolean>(n).fill(true);
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < n; i++) {
      if (!keep[i] || daily[i]! <= 0) continue;
      const neighbours: number[] = [];
      for (let j = Math.max(0, i - 3); j <= Math.min(n - 1, i + 3); j++) {
        if (j !== i && keep[j] && daily[j]! > 0) neighbours.push(daily[j]!);
      }
      if (neighbours.length >= 2 && daily[i]! > 3 * median(neighbours)) {
        keep[i] = false;
      }
    }
  }
  const points: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    if (keep[i] && daily[i]! > 0) points.push([i, Math.log(daily[i]!)]);
  }
  return points;
}

// Theil-Sen slope and intercept of log daily visits against day index:
// the median pairwise slope, so a few wild days cannot move it.
function theilSen(points: Array<[number, number]>): [number, number] {
  const slopes: number[] = [];
  for (let a = 0; a < points.length; a++) {
    for (let b = a + 1; b < points.length; b++) {
      const dx = points[b]![0] - points[a]![0];
      if (dx !== 0) slopes.push((points[b]![1] - points[a]![1]) / dx);
    }
  }
  if (slopes.length === 0) return [0, points[0]![1]];
  slopes.sort((a, b) => a - b);
  const slope = slopes[Math.floor(slopes.length / 2)]!;
  const intercept = median(points.map(([x, y]) => y - slope * x));
  return [slope, intercept];
}

// Predicted total visits 30 days after the snapshot for one eligible game.
function predictTotal(game: Game): number {
  const daily = game.daily_visits ?? [];
  const activeCount = Math.min(14, Math.max(1, game.days_since_release || 1));
  const active = daily.slice(-activeCount);
  const points = despikedLogPoints(active);
  let level = 0;
  let rate = 0;
  if (points.length >= 2) {
    const [slope, intercept] = theilSen(points);
    rate = slope;
    level = Math.exp(intercept + slope * (active.length - 1));
  } else if (points.length === 1) {
    level = Math.exp(points[0]![1]);
  }
  if (!Number.isFinite(level) || level < 0) level = 0;

  let effectiveRate: number;
  if (active.length <= 5) {
    // Too little history: the launch ramp is not growth. Flat projection.
    effectiveRate = 0;
  } else {
    effectiveRate = Math.max(GROWTH_FLOOR, Math.min(GROWTH_CAP, rate));
    if (effectiveRate > 0) {
      const favShare = game.favorites / Math.max(1, game.visits);
      const session = Math.max(1, game.avg_session_min || 1);
      const quality =
        Math.pow(Math.max(0.01, favShare) / 0.06, QUALITY_POWER / 2) *
        Math.pow(session / 15, QUALITY_POWER / 2);
      // A grower with terrible staying power (favorites share near 0.01,
      // sessions near 3 minutes) was only ever cut 20%, so it still ranked
      // above real breakouts; let the penalty reach 40%.
      effectiveRate *= Math.max(0.6, Math.min(1.3, quality));
    }
  }

  let total = game.visits;
  for (let t = 1; t <= FORECAST_DAYS; t++) {
    total += level * Math.pow(1 + effectiveRate, t) * Math.pow(DAMP, t - 1);
    if (total > 1e12) break;
  }
  return total;
}

// The week's drift: median ratio of last-week to first-week daily visits
// across the established games. Viral weeks sit near 1.2, flat weeks near
// 1.0, quiet weeks near 0.95, weeks where nothing breaks out near 0.85.
function weekDrift(games: Game[]): number {
  const ratios: number[] = [];
  for (const game of games) {
    if (game.visits < VISIT_CAP) continue;
    const daily = game.daily_visits ?? [];
    if (daily.length < 7) continue;
    const firstWeek = daily.slice(0, 7).reduce((a, b) => a + b, 0) / 7;
    const lastWeek = daily.slice(-7).reduce((a, b) => a + b, 0) / 7;
    if (firstWeek > 0) ratios.push(lastWeek / firstWeek);
  }
  return ratios.length > 0 ? median(ratios) : 1;
}

function rankGames(games: Game[]): string[] {
  const drift = weekDrift(games);
  let threshold: number;
  let maxPicks: number;
  if (drift < 0.9) {
    // Sinking week: demand far more than the breakout line, list at most two.
    threshold = 220000;
    maxPicks = 2;
  } else if (drift < 1.1) {
    threshold = 70000;
    maxPicks = 5;
  } else {
    threshold = 80000;
    maxPicks = MAX_PICKS;
  }

  const scored: Array<{ id: string; predicted: number }> = [];
  for (const game of games) {
    if (typeof game.id !== "string" || game.id === "") continue;
    if (!(game.visits < VISIT_CAP)) continue;
    const predicted = predictTotal(game);
    if (Number.isFinite(predicted)) scored.push({ id: game.id, predicted });
  }
  scored.sort((a, b) => {
    if (b.predicted !== a.predicted) return b.predicted - a.predicted;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const ranked: string[] = [];
  for (const entry of scored) {
    if (ranked.length >= maxPicks) break;
    if (entry.predicted < threshold) break;
    ranked.push(entry.id);
  }
  return ranked;
}

function readInput(): { text: string; stem: string } {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  try {
    const names = readdirSync(inputDir)
      .filter((name) => name.endsWith(".in"))
      .sort();
    if (names.length > 0) {
      const name = names[0]!;
      return {
        text: readFileSync(join(inputDir, name), "utf8"),
        stem: basename(name, ".in"),
      };
    }
  } catch {
    // No readable input directory: fall through to stdin.
  }
  return { text: readFileSync(0, "utf8"), stem: "answer" };
}

function main(): void {
  const { text, stem } = readInput();
  let games: Game[] = [];
  try {
    const snapshot = JSON.parse(text) as { games?: unknown };
    if (Array.isArray(snapshot.games)) games = snapshot.games as Game[];
  } catch {
    games = [];
  }
  const ranked = rankGames(games);
  const answer = JSON.stringify({ ranked }) + "\n";

  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  try {
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, `${stem}.out`), answer, "utf8");
  } catch {
    process.stdout.write(answer);
  }
}

main();
