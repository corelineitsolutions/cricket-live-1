import type { FeedsService } from '../../feeds/feeds.service';
import type { HistoryFormat, HistoryQueryService } from '../../history/history-query.service';
import type { IdentityService } from '../../identity/identity.service';
import { parseMatchList } from '../../latiyal/latiyal.validation';
import type { MatchDto } from '../../matches/dto/match.dto';
import type { MatchesService } from '../../matches/matches.service';
import { AiTool, parseIntInRange, parseMatchId } from './ai-tool.types';
import { oversToBalls } from './calculator-tools';
import { formatOf } from './history-tools';
import { parseFantasyPlayerFeed } from './fantasy-tools';
import { expandTeamAlias, liveMatchFits, resolveFixturePair, summarizeMatch } from './live-tools';

const ESTIMATE_NOTE = 'Estimate only — not a guarantee. Do not treat this as betting advice.';

/** Stable soft coin-flip lean when no toss history exists (not a real prediction). */
export function softCoinTossLean(teamA: string, teamB: string, salt = ''): string {
  const s = `${teamA.trim().toLowerCase()}|${teamB.trim().toLowerCase()}|${salt}`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h % 2 === 0 ? teamA : teamB;
}

const matchIdSchema = {
  type: 'object',
  properties: { matchId: { type: 'string', description: 'Numeric match id, e.g. "61521".' } },
  required: ['matchId'],
  additionalProperties: false,
};

function teamName(match: MatchDto, sportmonksId: number | null): string | null {
  if (sportmonksId === null) return null;
  if (match.localTeam.sportmonksId === sportmonksId) return match.localTeam.name;
  if (match.visitorTeam.sportmonksId === sportmonksId) return match.visitorTeam.name;
  return null;
}

const TEAM_ALIAS_RE: Record<string, RegExp> = {
  nz: /new\s*zealand|^nz$/i,
  ind: /india|^ind$|bharat/i,
  aus: /australia|^aus$/i,
  eng: /england|^eng$/i,
  pak: /pakistan|^pak$/i,
  sa: /south\s*africa|^sa$/i,
  wi: /west\s*indies|^wi$/i,
  sl: /sri\s*lanka|^sl$/i,
  ban: /bangladesh|^ban$/i,
  afg: /afghanistan|^afg$/i,
};

/** Map a short alias from the user question onto one of the match teams. */
export function resolveTeamHint(
  match: MatchDto,
  alias: string | null | undefined,
): { sportmonksId: number; name: string } | null {
  if (!alias) return null;
  const re = TEAM_ALIAS_RE[alias.toLowerCase()];
  if (!re) return null;
  for (const side of [match.localTeam, match.visitorTeam]) {
    if (side.sportmonksId == null || !side.name) continue;
    const name = side.name;
    const short = side.shortName ?? '';
    if (re.test(name) || re.test(short)) {
      return { sportmonksId: side.sportmonksId, name };
    }
  }
  return null;
}

/** Latiyal team-comparison APIs use numeric match_type (same family as H2H samples). */
export function latiyalTeamMatchTypeParam(matchType: string | null): string {
  const t = (matchType ?? '').toUpperCase();
  if (/TEST|5.?DAY|FC|FIRST.?CLASS|MDM/.test(t)) return '3';
  if (/ODI|LIST.?A|ONE.?DAY|ODM/.test(t)) return '2';
  return '1'; // T20 / IT20 / T10 / default
}

function firstText(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

function walkPitchText(node: unknown, depth = 0): string | null {
  if (depth > 5 || node == null) return null;
  if (typeof node === 'string' && node.trim().length >= 8) return node.trim();
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = walkPitchText(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const row = asRecord(node);
  if (!row) return null;
  const direct = firstText(
    row.pitch_report,
    row.pitchReport,
    row.pitch_condition,
    row.pitchCondition,
    row.pitch_conditions,
    row.pitch,
    row.ground_report,
    row.ground_condition,
    row.weather_report,
    row.weather,
    row.weather_condition,
    row.conditions,
    row.pitch_note,
    row.venue_report,
  );
  if (direct) return direct;
  for (const key of Object.keys(row)) {
    if (!/pitch|weather|condition|ground|report/i.test(key)) continue;
    const hit = walkPitchText(row[key], depth + 1);
    if (hit) return hit;
  }
  return null;
}

/** Pull venue id + pitch/weather text from matchInfo / liveMatch / venuesDetail. */
export function parsePitchFeed(data: unknown): {
  venueId: number | null;
  venueName: string | null;
  city: string | null;
  pitchText: string | null;
  weatherText: string | null;
  matchTypeParam: string | null;
} {
  const root = asRecord(data);
  const nested = root
    ? (asRecord(root.match_info) ??
        asRecord(root.matchInfo) ??
        asRecord(root.info) ??
        asRecord(root.venue) ??
        asRecord(root.data) ??
        root)
    : null;
  const src = nested ?? root;
  const venueId =
    num(src?.venue_id ?? src?.venueId ?? root?.venue_id ?? root?.venueId) ??
    num(asRecord(src?.venue)?.venue_id ?? asRecord(src?.venue)?.id);
  const venueName = firstText(
    src?.venue_name,
    src?.venueName,
    src?.ground,
    src?.name,
    asRecord(src?.venue)?.name,
    asRecord(src?.venue)?.venue_name,
    root?.venue_name,
  );
  const city = firstText(src?.city, src?.venue_city, asRecord(src?.venue)?.city, root?.city);
  const pitchText = walkPitchText(src) ?? walkPitchText(root);
  const weatherText = firstText(
    src?.weather_report,
    src?.weather,
    src?.weather_condition,
    src?.weatherCondition,
    root?.weather_report,
    root?.weather,
  );
  const matchTypeParam =
    firstText(src?.match_type, src?.matchType, root?.match_type) ??
    (num(src?.match_type ?? root?.match_type) != null ? String(num(src?.match_type ?? root?.match_type)) : null);
  return { venueId, venueName, city, pitchText, weatherText, matchTypeParam };
}

/** Venue scoring pattern → bat-first vs chase lean (estimate). */
export function parseVenueScoringPattern(data: unknown): {
  available: boolean;
  matches: number | null;
  averageFirstInningsScore: number | null;
  batFirstWins: number | null;
  chasingWins: number | null;
  highestTotal: number | null;
  lowestTotal: number | null;
  lean: 'bat_first' | 'chase' | 'even' | null;
  note: string;
} {
  const empty = {
    available: false,
    matches: null as number | null,
    averageFirstInningsScore: null as number | null,
    batFirstWins: null as number | null,
    chasingWins: null as number | null,
    highestTotal: null as number | null,
    lowestTotal: null as number | null,
    lean: null as 'bat_first' | 'chase' | 'even' | null,
    note: 'No venue scoring pattern from Latiyal yet.',
  };
  const root = asRecord(data);
  if (!root && !Array.isArray(data)) return empty;
  const list = Array.isArray(data)
    ? data
    : Array.isArray(root?.data)
      ? root!.data
      : Array.isArray(root?.pattern)
        ? root!.pattern
        : Array.isArray(root?.scoring_pattern)
          ? root!.scoring_pattern
          : root
            ? [root]
            : [];
  let matches = 0;
  let firstRuns = 0;
  let firstCount = 0;
  let batFirstWins = 0;
  let chasingWins = 0;
  let highest: number | null = null;
  let lowest: number | null = null;
  let saw = false;
  for (const item of list) {
    const row = asRecord(item) ?? (typeof item === 'object' ? null : null);
    if (!row) continue;
    const m = num(row.matches ?? row.match_count ?? row.total_matches ?? row.played);
    const avg = num(
      row.average_first_innings_score ??
        row.avg_first_innings ??
        row.avg_score ??
        row.average_score ??
        row.first_innings_avg,
    );
    const bf = num(row.bat_first_wins ?? row.batting_first_wins ?? row.bat_first ?? row.won_batting_first);
    const ch = num(row.chasing_wins ?? row.chase_wins ?? row.won_chasing ?? row.bowling_first_wins);
    const hi = num(row.highest_total ?? row.highest ?? row.max_score);
    const lo = num(row.lowest_total ?? row.lowest ?? row.min_score ?? row.lowest_all_out);
    if (m != null) matches += m;
    if (avg != null && (m ?? 1) > 0) {
      firstRuns += avg * (m ?? 1);
      firstCount += m ?? 1;
    }
    if (bf != null) batFirstWins += bf;
    if (ch != null) chasingWins += ch;
    if (hi != null) highest = highest == null ? hi : Math.max(highest, hi);
    if (lo != null) lowest = lowest == null ? lo : Math.min(lowest, lo);
    if (m != null || avg != null || bf != null || ch != null) saw = true;
  }
  if (!saw) {
    // Flat object with totals only.
    const flat = root ?? asRecord(list[0]);
    if (flat) {
      matches = num(flat.matches ?? flat.match_count) ?? 0;
      batFirstWins = num(flat.bat_first_wins ?? flat.batting_first_wins) ?? 0;
      chasingWins = num(flat.chasing_wins ?? flat.chase_wins) ?? 0;
      const avg = num(flat.average_first_innings_score ?? flat.avg_score ?? flat.average_score);
      if (avg != null) {
        firstRuns = avg;
        firstCount = 1;
      }
      highest = num(flat.highest_total ?? flat.highest);
      lowest = num(flat.lowest_total ?? flat.lowest);
      saw = matches > 0 || batFirstWins > 0 || chasingWins > 0 || avg != null;
    }
  }
  if (!saw) return empty;
  const averageFirstInningsScore =
    firstCount > 0 ? Math.round((firstRuns / firstCount) * 10) / 10 : null;
  let lean: 'bat_first' | 'chase' | 'even' | null = null;
  if (batFirstWins > 0 || chasingWins > 0) {
    if (batFirstWins === chasingWins) lean = 'even';
    else lean = batFirstWins > chasingWins ? 'bat_first' : 'chase';
  }
  return {
    available: true,
    matches: matches || null,
    averageFirstInningsScore,
    batFirstWins: batFirstWins || null,
    chasingWins: chasingWins || null,
    highestTotal: highest,
    lowestTotal: lowest,
    lean,
    note: ESTIMATE_NOTE + ' Based on Latiyal venue scoring pattern for this ground/format.',
  };
}

/** Who benefits from pitch/venue lean given toss (estimate). */
export function pitchTeamAdvantage(input: {
  lean: 'bat_first' | 'chase' | 'even' | null;
  teamA: string | null;
  teamB: string | null;
  tossWinner: string | null;
  tossDecision: string | null;
}): { favouredSide: string | null; reason: string } {
  const { lean, teamA, teamB, tossWinner, tossDecision } = input;
  if (!lean || lean === 'even') {
    return {
      favouredSide: null,
      reason:
        lean === 'even'
          ? 'Venue record is roughly even between batting first and chasing.'
          : 'Not enough venue win-split data to name a clear side advantage yet.',
    };
  }
  const decision = (tossDecision ?? '').toLowerCase();
  const choseBat = /bat|batting|strike/.test(decision);
  const choseBowl = /bowl|field|bowling/.test(decision);
  if (tossWinner && (choseBat || choseBowl)) {
    const other =
      tossWinner === teamA ? teamB : tossWinner === teamB ? teamA : null;
    if (lean === 'bat_first') {
      if (choseBat) {
        return {
          favouredSide: tossWinner,
          reason: `${tossWinner} won the toss and chose to bat — aligns with a bat-first venue lean.`,
        };
      }
      if (choseBowl && other) {
        return {
          favouredSide: other,
          reason: `Venue leans bat-first; ${tossWinner} chose to bowl so ${other} bat first.`,
        };
      }
    }
    if (lean === 'chase') {
      if (choseBowl) {
        return {
          favouredSide: tossWinner,
          reason: `${tossWinner} won the toss and chose to bowl/chase — aligns with a chase-friendly venue lean.`,
        };
      }
      if (choseBat && other) {
        return {
          favouredSide: other,
          reason: `Venue leans chase; ${tossWinner} bat first so ${other} may benefit chasing.`,
        };
      }
    }
  }
  return {
    favouredSide: null,
    reason:
      lean === 'bat_first'
        ? 'Venue historically favours batting first — advantage depends on who bats first after the toss.'
        : 'Venue historically favours chasing — advantage depends on who bowls first after the toss.',
  };
}

/** Overs limit for limited-overs formats; null for Tests / unknown. */
export function oversLimitFor(matchType: string | null): number | null {
  const format = formatOf(matchType);
  if (format === 'T20') return 20;
  if (format === 'ODI') return 50;
  const raw = (matchType ?? '').toLowerCase();
  // Latiyal / feed variants not covered by formatOf.
  if (/\b50\b|one[\s-]?day|\bodi\b|list\s*a/.test(raw)) return 50;
  if (/\b20\b|t20|it20|t10/.test(raw)) return /t10/.test(raw) ? 10 : 20;
  return null;
}

/** Project remaining innings total from current run rate (arithmetic). */
export function projectInningsScore(input: {
  team: string | null;
  score: number | null;
  overs: number | null;
  runRate: number | null;
  oversLimit: number | null;
  wickets: number | null;
}) {
  const score = input.score ?? 0;
  const ballsBowled = oversToBalls(input.overs ?? 0) ?? 0;
  const rate =
    input.runRate !== null && input.runRate !== undefined && input.runRate > 0
      ? input.runRate
      : ballsBowled > 0
        ? Math.round((score / ballsBowled) * 6 * 100) / 100
        : null;
  if (rate === null || input.oversLimit === null) {
    return {
      available: false as const,
      team: input.team,
      score,
      overs: input.overs,
      wickets: input.wickets,
      note: 'Need a limited-overs innings with a measurable run rate to project a score.',
    };
  }
  const ballsLimit = input.oversLimit * 6;
  const ballsLeft = Math.max(0, ballsLimit - ballsBowled);
  if (ballsLeft <= 0 || (input.wickets !== null && input.wickets >= 10)) {
    return {
      available: true as const,
      team: input.team,
      currentScore: score,
      overs: input.overs,
      wickets: input.wickets,
      projectedScore: score,
      runRate: rate,
      oversRemaining: '0.0',
      note: `${ESTIMATE_NOTE} Innings appears complete.`,
    };
  }
  const projected = Math.round(score + (rate * ballsLeft) / 6);
  const early = ballsBowled < 30; // fewer than 5 overs — RR is unstable
  return {
    available: true as const,
    team: input.team,
    currentScore: score,
    overs: input.overs,
    wickets: input.wickets,
    projectedScore: projected,
    runRate: rate,
    oversRemaining: `${Math.floor(ballsLeft / 6)}.${ballsLeft % 6}`,
    oversLimit: input.oversLimit,
    earlyInnings: early,
    note: early
      ? `${ESTIMATE_NOTE} Very early innings — projection from current RR is unstable.`
      : `${ESTIMATE_NOTE} Projected from current run rate × overs remaining (six-ball overs).`,
  };
}

export type RateSignal = { source: string; rate: number; weight: number };

const LIVE_SOURCES = new Set(['live_rr', 'recent_overs']);

/**
 * Blend weighted run-rate signals into a next-N-overs band.
 * Live RR / recent overs are the anchor; archive signals only nudge within ±40% of that
 * anchor and never dominate the weight (so a T20 powerplay RR ~12 cannot collapse to ~4).
 */
export function blendNextOversEstimate(input: {
  team: string | null;
  score: number | null;
  overs: number | null;
  oversAhead: number;
  signals: RateSignal[];
}) {
  if (input.oversAhead <= 0 || input.signals.length === 0) {
    return {
      available: false as const,
      team: input.team,
      oversAhead: input.oversAhead,
      signals: input.signals,
      note: 'Need at least one run-rate signal (live RR or history) to estimate the next overs.',
    };
  }

  const liveSignals = input.signals.filter((s) => LIVE_SOURCES.has(s.source) && s.rate > 0);
  const liveAnchor =
    liveSignals.length > 0
      ? liveSignals.reduce((s, x) => s + x.rate * x.weight, 0) / liveSignals.reduce((s, x) => s + x.weight, 0)
      : null;

  const normalized: RateSignal[] = input.signals
    .filter((s) => s.rate > 0 && s.weight > 0)
    .map((s) => {
      if (!liveAnchor || LIVE_SOURCES.has(s.source)) return s;
      // Archive / striker signals may only nudge; clamp to 60–140% of live form.
      const lo = liveAnchor * 0.6;
      const hi = liveAnchor * 1.4;
      const rate = Math.min(hi, Math.max(lo, s.rate));
      return { ...s, rate: Math.round(rate * 100) / 100 };
    });

  // Keep live share ≥ 65% whenever a live anchor exists.
  if (liveAnchor !== null) {
    const liveWeight = normalized.filter((s) => LIVE_SOURCES.has(s.source)).reduce((s, x) => s + x.weight, 0);
    const otherWeight = normalized.filter((s) => !LIVE_SOURCES.has(s.source)).reduce((s, x) => s + x.weight, 0);
    if (liveWeight > 0 && otherWeight > 0) {
      const targetOther = liveWeight * (0.35 / 0.65);
      const scale = targetOther / otherWeight;
      for (const s of normalized) {
        if (!LIVE_SOURCES.has(s.source)) s.weight = Math.round(s.weight * scale * 1000) / 1000;
      }
    }
  }

  const weightSum = normalized.reduce((s, x) => s + x.weight, 0);
  const blendedRate =
    weightSum > 0
      ? Math.round((normalized.reduce((s, x) => s + x.rate * x.weight, 0) / weightSum) * 100) / 100
      : null;
  if (blendedRate === null || blendedRate <= 0) {
    return {
      available: false as const,
      team: input.team,
      oversAhead: input.oversAhead,
      signals: normalized,
      note: 'Could not blend run-rate signals.',
    };
  }
  const mid = Math.round(blendedRate * input.oversAhead);
  const historySignals = normalized.filter((s) => !LIVE_SOURCES.has(s.source)).length;
  const spread = historySignals >= 2 ? 0.12 : historySignals === 1 ? 0.14 : 0.15;
  const low = Math.max(0, Math.round(mid * (1 - spread)));
  const high = Math.round(mid * (1 + spread));
  return {
    available: true as const,
    team: input.team,
    currentScore: input.score,
    currentOvers: input.overs,
    blendedRunRate: blendedRate,
    liveRunRate: liveAnchor !== null ? Math.round(liveAnchor * 100) / 100 : null,
    oversAhead: input.oversAhead,
    estimatedRunsLow: low,
    estimatedRunsMid: mid,
    estimatedRunsHigh: high,
    rangeText: `${low}-${high}`,
    signals: normalized,
    note: `${ESTIMATE_NOTE} Live RR is the anchor; archive only nudges. Not a trained ML model.`,
  };
}

/** Estimate runs in the next N overs from current run rate only (fallback band). */
export function projectNextOvers(input: {
  team: string | null;
  score: number | null;
  overs: number | null;
  runRate: number | null;
  oversAhead: number;
}) {
  const ballsBowled = oversToBalls(input.overs ?? 0) ?? 0;
  const score = input.score ?? 0;
  const rate =
    input.runRate !== null && input.runRate !== undefined && input.runRate > 0
      ? input.runRate
      : ballsBowled > 0
        ? Math.round((score / ballsBowled) * 6 * 100) / 100
        : null;
  if (rate === null) {
    return {
      available: false as const,
      team: input.team,
      oversAhead: input.oversAhead,
      signals: [] as RateSignal[],
      note: 'Need a current run rate (live innings in progress) to estimate the next overs.',
    };
  }
  return blendNextOversEstimate({
    team: input.team,
    score,
    overs: input.overs,
    oversAhead: input.oversAhead,
    signals: [{ source: 'live_rr', rate, weight: 1 }],
  });
}

/** Flatten over-by-over rows from Latiyal matchOverHistory (best-effort). */
export function listOverHistoryRows(data: unknown): Array<Record<string, unknown>> {
  const root = asRecord(data);
  const list: unknown[] = Array.isArray(data)
    ? data
    : Array.isArray(root?.data)
      ? (root!.data as unknown[])
      : Array.isArray(root?.overs)
        ? (root!.overs as unknown[])
        : Array.isArray(root?.history)
          ? (root!.history as unknown[])
          : [];
  return list.map(asRecord).filter((row): row is Record<string, unknown> => row !== null);
}

function overNumberOf(row: Record<string, unknown>): number | null {
  const n = num(row.over ?? row.over_no ?? row.over_number ?? row.ov ?? row.overs ?? row.overNo);
  if (n === null) return null;
  // Some feeds use 0-based over index; cricket overs are 1..N.
  if (n >= 0 && n < 1) return 1;
  return Math.floor(n);
}

function overRunsOf(row: Record<string, unknown>): number | null {
  // Prefer per-over fields; `score` is often cumulative and is handled in sumFirstOversRuns.
  const r = num(row.over_runs ?? row.runs_scored ?? row.runs ?? row.total_runs ?? row.run ?? row.r);
  if (r === null || r < 0 || r > 36) return null;
  return r;
}

function overCumulativeOf(row: Record<string, unknown>): number | null {
  const r = num(row.score ?? row.total ?? row.cum_runs ?? row.cumulative ?? row.team_score);
  if (r === null || r < 0 || r > 500) return null;
  return r;
}

/** Average runs in the last few completed overs from Latiyal matchOverHistory (best-effort). */
export function recentOversRunRate(data: unknown, lastN = 3): number | null {
  const runs = listOverHistoryRows(data)
    .map(overRunsOf)
    .filter((r): r is number => r !== null);
  if (runs.length === 0) return null;
  const slice = runs.slice(-Math.max(1, lastN));
  const avg = slice.reduce((a, b) => a + b, 0) / slice.length;
  return Math.round(avg * 100) / 100;
}

/**
 * Sum runs in overs [1..toOver] from matchOverHistory.
 * Used for "first 6 overs / powerplay kitne run" on the LIVE innings (not archive).
 * Supports per-over runs or cumulative end-of-over scores (Latiyal sometimes sends either).
 */
export function sumFirstOversRuns(
  data: unknown,
  toOver: number,
): {
  available: boolean;
  runs: number | null;
  oversCounted: number;
  oversRequested: number;
  complete: boolean;
  perOver: Array<{ over: number; runs: number }>;
  note: string | null;
} {
  // ODI 50 / Test day milestones (e.g. first 90) — hard ceiling matches Ask max.
  const oversRequested = Math.max(1, Math.min(150, Math.floor(toOver)));
  const rows = listOverHistoryRows(data);
  const byOver = new Map<number, number>();
  const cumulativeByOver = new Map<number, number>();
  let sequential = 0;
  for (const row of rows) {
    const overNo = overNumberOf(row);
    const runs = overRunsOf(row);
    const cumulative = overCumulativeOf(row);
    const key =
      overNo !== null && overNo >= 1 && overNo <= 150
        ? overNo
        : runs !== null || cumulative !== null
          ? ((sequential += 1), sequential)
          : null;
    if (key === null || key > oversRequested + 5) continue;
    if (runs !== null) byOver.set(key, (byOver.get(key) ?? 0) + runs);
    if (cumulative !== null) cumulativeByOver.set(key, cumulative);
  }

  // Prefer per-over runs; fall back to cumulative end-of-over totals.
  let perOver: Array<{ over: number; runs: number }> = [];
  for (let o = 1; o <= oversRequested; o++) {
    if (byOver.has(o)) perOver.push({ over: o, runs: byOver.get(o)! });
  }
  if (perOver.length === 0 && cumulativeByOver.size > 0) {
    const atAsk = cumulativeByOver.get(oversRequested);
    if (atAsk != null) {
      perOver = [{ over: oversRequested, runs: atAsk }];
      return {
        available: true,
        runs: atAsk,
        oversCounted: oversRequested,
        oversRequested,
        complete: true,
        perOver,
        note: null,
      };
    }
    // Derive per-over deltas from cumulative scores for overs we have.
    let prev = 0;
    for (let o = 1; o <= oversRequested; o++) {
      if (!cumulativeByOver.has(o)) continue;
      const cum = cumulativeByOver.get(o)!;
      const delta = Math.max(0, cum - prev);
      perOver.push({ over: o, runs: delta });
      prev = cum;
    }
  }

  if (perOver.length === 0) {
    return {
      available: false,
      runs: null,
      oversCounted: 0,
      oversRequested,
      complete: false,
      perOver: [],
      note: 'Over-by-over history not available yet for this innings.',
    };
  }
  const runs = perOver.reduce((s, x) => s + x.runs, 0);
  const complete = perOver.length >= oversRequested || cumulativeByOver.has(oversRequested);
  return {
    available: true,
    runs,
    oversCounted: perOver.length,
    oversRequested,
    complete,
    perOver,
    note: complete
      ? null
      : `Only ${perOver.length} of ${oversRequested} overs completed so far — live total through those overs, not a finished first-${oversRequested} block.`,
  };
}

/** Default powerplay length by format. */
export function powerplayOversFor(matchType: string | null): number {
  const limit = oversLimitFor(matchType);
  if (limit === 50) return 10;
  if (limit === 10) return 3;
  return 6; // T20 / default
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** liveMatch often returns `[{...}]` or `{ data: {...} }` — same unwrap Latiyal parseMatchDetail uses. */
export function unwrapLiveMatchPayload(data: unknown): Record<string, unknown> | null {
  if (Array.isArray(data)) {
    return asRecord(data[0]) ?? (data[0] != null ? unwrapLiveMatchPayload(data[0]) : null);
  }
  const root = asRecord(data);
  if (!root) return null;
  // Nested single match under data / match / result.
  const nested = root.data ?? root.match ?? root.result ?? root.payload;
  if (nested != null && nested !== data) {
    const inner = unwrapLiveMatchPayload(nested);
    if (inner && (Array.isArray(inner.projected_score) || inner.projected_score != null || inner.s_min != null || inner.fav_team != null)) {
      return inner;
    }
    // Prefer inner when it looks like a match row (has score / overs / teams).
    if (inner && (inner.score != null || inner.overs != null || inner.match_id != null || inner.team_a != null)) {
      return inner;
    }
  }
  return root;
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

/** Strike rate (runs/100 balls) → runs per over. */
export function strikeRateToRunRate(strikeRate: number | null | undefined): number | null {
  if (strikeRate === null || strikeRate === undefined || !Number.isFinite(strikeRate) || strikeRate <= 0) return null;
  return Math.round((strikeRate / 100) * 6 * 100) / 100;
}

/**
 * Parse matchInfo / liveMatch for an already-completed toss.
 */
/** Parse free-text toss lines ("Uganda have won the toss and have opted to bowl"). */
export function parseTossText(note: string | null | undefined): {
  tossComplete: boolean;
  tossWinner: string | null;
  tossDecision: string | null;
} {
  if (!note || typeof note !== 'string' || !/toss/i.test(note)) {
    return { tossComplete: false, tossWinner: null, tossDecision: null };
  }
  const text = note.trim();
  const m =
    /^(.+?)\s+have won the toss/i.exec(text) ||
    /^(.+?)\s+won the toss/i.exec(text) ||
    /toss[:\s]+([^.(]+?)(?:\s+won|\s+opted|\(|$)/i.exec(text);
  const winner = m?.[1]?.trim().replace(/\s+/g, ' ') || null;
  if (!winner || winner.length < 2) {
    return { tossComplete: false, tossWinner: null, tossDecision: null };
  }
  const decision = /opted to bat|chose to bat|elected to bat|to bat/i.test(text)
    ? 'bat'
    : /opted to bowl|chose to bowl|elected to field|opted to field|to bowl|to field/i.test(text)
      ? 'bowl'
      : null;
  return { tossComplete: true, tossWinner: winner, tossDecision: decision };
}

export function parseTossResult(data: unknown, match: MatchDto): {
  tossComplete: boolean;
  tossWinner: string | null;
  tossDecision: string | null;
} {
  const root = asRecord(data);
  if (!root) {
    return parseTossText(typeof data === 'string' ? data : null);
  }
  if (typeof root.toss === 'string' && /won the toss/i.test(root.toss)) {
    return parseTossText(root.toss);
  }
  const nested = asRecord(root.toss ?? root.toss_info ?? root.match_info) ?? root;
  const winnerId = num(nested.toss_winner_id ?? nested.tossWinnerId ?? nested.toss_win_team_id);
  const winnerName =
    (typeof nested.toss_winner === 'string' && nested.toss_winner.trim()) ||
    (typeof nested.toss_win_team === 'string' && nested.toss_win_team.trim()) ||
    (typeof nested.tossWinner === 'string' && nested.tossWinner.trim()) ||
    (winnerId !== null ? teamName(match, winnerId) : null) ||
    null;
  const decision =
    (typeof nested.toss_decision === 'string' && nested.toss_decision.trim()) ||
    (typeof nested.decision === 'string' && nested.decision.trim()) ||
    (typeof nested.toss_choose === 'string' && nested.toss_choose.trim()) ||
    null;
  if (winnerName) {
    return {
      tossComplete: true,
      tossWinner: winnerName,
      tossDecision: decision,
    };
  }
  const noteBlob =
    (typeof root.note === 'string' && root.note) ||
    (typeof root.result === 'string' && root.result) ||
    (typeof root.toss === 'string' && root.toss) ||
    null;
  return parseTossText(noteBlob);
}

/**
 * Historical toss comparison between two teams (Latiyal tossComparisonByTeamId).
 * This is form/history — not a live "who will win tonight" guarantee.
 */
export function parseTossComparison(
  data: unknown,
  match: MatchDto,
): {
  available: boolean;
  teams: Array<{ team: string; tossWins: number | null; tossWinPercent: number | null }>;
  lean: string | null;
  note: string;
} {
  const empty = (note: string) => ({
    available: false,
    teams: [] as Array<{ team: string; tossWins: number | null; tossWinPercent: number | null }>,
    lean: null as string | null,
    note,
  });
  if (data === null || data === undefined) return empty('No toss-comparison data from Latiyal for these teams.');
  const root = asRecord(data);
  const nested = root ? (root.data ?? root.result ?? root.comparison ?? root.toss) : null;
  const src = asRecord(nested) ?? root;
  if (!src && !Array.isArray(data) && !Array.isArray(nested)) {
    return empty('Toss comparison payload was empty or unreadable.');
  }

  const teamA = match.localTeam.name ?? 'Team A';
  const teamB = match.visitorTeam.name ?? 'Team B';
  const readSide = (prefixes: string[]) => {
    let wins: number | null = null;
    let pct: number | null = null;
    const bag = src ?? {};
    for (const p of prefixes) {
      wins = wins ?? num(bag[`${p}_toss_win`] ?? bag[`${p}_toss_wins`] ?? bag[`${p}_win`] ?? bag[`${p}_wins`]);
      const rawPct = num(bag[`${p}_toss_per`] ?? bag[`${p}_toss_percent`] ?? bag[`${p}_per`] ?? bag[`${p}_percent`]);
      if (rawPct !== null) pct = rawPct > 1 ? Math.round(rawPct * 10) / 10 : Math.round(rawPct * 1000) / 10;
    }
    return { wins, pct };
  };

  let a = readSide(['team_a', 'teama', 'team1', 'a']);
  let b = readSide(['team_b', 'teamb', 'team2', 'b']);

  if (Array.isArray(nested) || Array.isArray(data)) {
    const list = (Array.isArray(nested) ? nested : data) as unknown[];
    for (const row of list) {
      const r = asRecord(row);
      if (!r) continue;
      const label = pickTeamLabel(r, match);
      const wins = num(r.toss_wins ?? r.toss_win ?? r.wins ?? r.won);
      const rawPct = num(r.toss_percent ?? r.percent ?? r.percentage ?? r.per);
      const pct = rawPct === null ? null : rawPct > 1 ? Math.round(rawPct * 10) / 10 : Math.round(rawPct * 1000) / 10;
      if (label && (label === teamA || label === match.localTeam.shortName)) a = { wins, pct };
      if (label && (label === teamB || label === match.visitorTeam.shortName)) b = { wins, pct };
      const id = num(r.team_id ?? r.teamId);
      if (id !== null && id === match.localTeam.sportmonksId) a = { wins, pct };
      if (id !== null && id === match.visitorTeam.sportmonksId) b = { wins, pct };
    }
  }

  if (a.wins === null && a.pct === null && b.wins === null && b.pct === null) {
    return empty('Toss comparison had no usable win counts or percentages.');
  }

  const teams = [
    { team: teamA, tossWins: a.wins, tossWinPercent: a.pct },
    { team: teamB, tossWins: b.wins, tossWinPercent: b.pct },
  ];
  let lean: string | null = null;
  if (a.pct !== null && b.pct !== null) lean = a.pct >= b.pct ? teamA : teamB;
  else if (a.wins !== null && b.wins !== null) lean = a.wins >= b.wins ? teamA : teamB;

  return {
    available: true,
    teams,
    lean,
    note:
      ESTIMATE_NOTE +
      ' Based on Latiyal toss comparison (historical toss form between these teams), not a live forecast of tonight\'s coin toss.',
  };
}

/**
 * Best-effort extract of Latiyal liveMatch "prediction" / favourite fields.
 * Shapes vary; we keep whatever is readable as context (not a run-rate signal).
 */
export function parseLiveMatchPrediction(data: unknown, match: MatchDto): {
  available: boolean;
  favouriteTeam: string | null;
  teams: Array<{ team: string; probabilityPercent: number }>;
  projectedScore: number | null;
  powerplayProjectedRuns: number | null;
  sessionMin: number | null;
  sessionMax: number | null;
  sessionOvers: number | null;
  nextBallsWindow: { balls: number; runs: number } | null;
  note: string | null;
} {
  const empty = {
    available: false,
    favouriteTeam: null as string | null,
    teams: [] as Array<{ team: string; probabilityPercent: number }>,
    projectedScore: null as number | null,
    powerplayProjectedRuns: null as number | null,
    sessionMin: null as number | null,
    sessionMax: null as number | null,
    sessionOvers: null as number | null,
    nextBallsWindow: null as { balls: number; runs: number } | null,
    note: null as string | null,
  };
  const root = unwrapLiveMatchPayload(data);
  if (!root) return empty;
  const nested = asRecord(root.prediction ?? root.predictions ?? root.predict ?? root.fav ?? root.favourite);
  const src = nested ?? root;

  const favNameRaw =
    (typeof src.fav_team === 'string' && src.fav_team.trim()) ||
    (typeof src.favourite === 'string' && src.favourite.trim()) ||
    (typeof src.favorite === 'string' && src.favorite.trim()) ||
    (typeof src.fav_team_name === 'string' && src.fav_team_name.trim()) ||
    null;
  const favId = num(src.fav_team_id ?? src.favourite_team_id ?? src.favorite_team_id);
  const favResolved = favNameRaw ?? (favId !== null ? teamName(match, favId) : null);
  // Never treat Draw/Tie/NR as a match favourite for "who will win".
  const favouriteTeam =
    favResolved && /^(the\s+)?(draw|tie|tied|nr|n\/?r|no\s*result|abandoned)$/i.test(favResolved.trim())
      ? null
      : favResolved;

  let teams: Array<{ team: string; probabilityPercent: number }> = [];
  const p1 = num(src.team_a_per ?? src.team_a_win ?? src.team1_prob ?? src.teama_win ?? src.a_win ?? src.win_team_a);
  const p2 = num(src.team_b_per ?? src.team_b_win ?? src.team2_prob ?? src.teamb_win ?? src.b_win ?? src.win_team_b);
  if (p1 !== null && p2 !== null) {
    teams = withTestDrawOption(
      [
        { team: match.localTeam.name ?? 'Team A', probabilityPercent: toWinPercent(p1) },
        { team: match.visitorTeam.name ?? 'Team B', probabilityPercent: toWinPercent(p2) },
      ],
      src,
      match,
    );
  } else {
    const drawOnly = readDrawPercent(src);
    if (drawOnly !== null) teams = [{ team: 'Draw', probabilityPercent: drawOnly }];
  }
  const projectedScore = num(
    src.projected_score ??
      src.project_score ??
      src.predicted_score ??
      src.predicted_total ??
      src.proj_score ??
      src.s_score ??
      src.exp_score ??
      src.expected_score ??
      src.twenty_over_score ??
      src.t20_score ??
      src.score_prediction ??
      src.s_team_score ??
      root?.projected_score ??
      root?.project_score ??
      root?.predicted_score,
  );

  const liveProj = parseLatiyalLiveProjections(root);
  // Scalar projected_score must not be an array (num() already skips arrays); prefer final-over row.
  const projected =
    projectedScore ??
    liveProj.projectedFinal ??
    (liveProj.projectedByOver.length ? liveProj.projectedByOver[liveProj.projectedByOver.length - 1]!.mid : null);
  const powerplayProjectedRuns =
    liveProj.sessionMid != null && (liveProj.inPowerplay || (liveProj.sessionOvers != null && liveProj.sessionOvers <= 10))
      ? liveProj.sessionMid
      : null;
  const nextBallsWindow = liveProj.nextBallsWindow;

  if (!favouriteTeam && teams.length === 0 && projected === null && powerplayProjectedRuns === null && !nextBallsWindow) {
    return empty;
  }
  return {
    available: true,
    favouriteTeam,
    teams,
    projectedScore: projected,
    powerplayProjectedRuns,
    sessionMin: liveProj.sessionMin,
    sessionMax: liveProj.sessionMax,
    sessionOvers: liveProj.sessionOvers,
    nextBallsWindow,
    note: ESTIMATE_NOTE + ' Source: Latiyal liveMatch s_min/s_max + projected_score (when present).',
  };
}

export type ProjectedScoreRow = {
  over: number;
  /** cur_rate_score — CRR continuation (often ≈ our RR math). */
  mid: number;
  /** cur_rate_2_score when present. */
  predicted: number | null;
  /** cur_rate_1_score raw (null if missing — do not treat as mid). */
  rate1: number | null;
  /** cur_rate_3_score raw. */
  rate3: number | null;
  low: number;
  high: number;
};

/**
 * Latiyal liveMatch session + projected_score shape (confirmed on live feeds):
 *   s_ovr / s_min / s_max  → current session (often powerplay 6) predicted band
 *   s_run / s_ball         → runs/balls already in that session
 *   powerplay              → "1" while inside powerplay
 *   projected_score[]      → [{ over, cur_rate_score, cur_rate_1_score, ... }]
 *   s_ball (with s_run) can also act as a "next N balls" style window when paired
 */
export function parseLatiyalLiveProjections(data: unknown): {
  sessionOvers: number | null;
  sessionMin: number | null;
  sessionMax: number | null;
  sessionMid: number | null;
  sessionRunsSoFar: number | null;
  sessionBallsSoFar: number | null;
  inPowerplay: boolean;
  /**
   * Final / at-overs projections from projected_score[].
   * mid = cur_rate_score (CRR path); predicted = cur_rate_2_score when present.
   */
  projectedByOver: ProjectedScoreRow[];
  projectedFinal: number | null;
  /** Win/prediction line final when distinct from CRR. */
  predictedFinal: number | null;
  nextBallsWindow: { balls: number; runs: number } | null;
} {
  const empty = {
    sessionOvers: null as number | null,
    sessionMin: null as number | null,
    sessionMax: null as number | null,
    sessionMid: null as number | null,
    sessionRunsSoFar: null as number | null,
    sessionBallsSoFar: null as number | null,
    inPowerplay: false,
    projectedByOver: [] as ProjectedScoreRow[],
    projectedFinal: null as number | null,
    predictedFinal: null as number | null,
    nextBallsWindow: null as { balls: number; runs: number } | null,
  };
  const root = unwrapLiveMatchPayload(data);
  if (!root) return empty;

  const sessionOvers = num(root.s_ovr ?? root.s_over ?? root.session_over);
  const sessionMin = num(root.s_min ?? root.s_o_min);
  const sessionMax = num(root.s_max ?? root.s_o_max);
  const sessionRunsSoFar = num(root.s_run ?? root.s_runs);
  const sessionBallsSoFar = num(root.s_ball ?? root.s_balls);
  const inPowerplay = root.powerplay === 1 || root.powerplay === '1' || root.powerplay === true;
  const sessionMid =
    sessionMin != null && sessionMax != null
      ? Math.round((sessionMin + sessionMax) / 2)
      : sessionMin ?? sessionMax;

  const projectedByOver: ProjectedScoreRow[] = [];
  const projList = Array.isArray(root.projected_score)
    ? root.projected_score
    : Array.isArray(root.projectedScore)
      ? root.projectedScore
      : [];
  for (const item of projList) {
    const row = asRecord(item);
    if (!row) continue;
    const over = num(row.over ?? row.overs);
    // cur_rate_score ≈ CRR path. Win-pro line is usually the tight cur_rate_1..cur_rate_3 band
    // (e.g. 218-220), which can differ from cur_rate_2 / cur_rate_score (~CRR).
    const mid = num(row.cur_rate_score ?? row.cur_rate_score_mid ?? row.score);
    const rate1 = num(row.cur_rate_1_score ?? row.min_score ?? row.low);
    const rate2 = num(row.cur_rate_2_score ?? row.cur_rate_2 ?? row.predicted_score ?? row.exp_score);
    const rate3 = num(row.cur_rate_3_score ?? row.max_score ?? row.high);
    if (over == null || mid == null) continue;
    const m = Math.round(mid);
    projectedByOver.push({
      over: Math.round(over),
      mid: m,
      predicted: rate2 != null ? Math.round(rate2) : null,
      rate1: rate1 != null ? Math.round(rate1) : null,
      rate3: rate3 != null ? Math.round(rate3) : null,
      low: rate1 != null ? Math.round(rate1) : m,
      high: rate3 != null ? Math.round(rate3) : m,
    });
  }
  projectedByOver.sort((a, b) => a.over - b.over);
  const last = projectedByOver.length ? projectedByOver[projectedByOver.length - 1]! : null;
  const projectedFinal = last?.mid ?? null;
  const predictedFinal = winProProjectedTotal(last)?.mid ?? last?.predicted ?? null;

  // s_run/s_ball = progress in session; if balls remaining in session is useful as a window tip
  let nextBallsWindow: { balls: number; runs: number } | null = null;
  if (sessionOvers != null && sessionBallsSoFar != null && sessionMid != null && sessionRunsSoFar != null) {
    const ballsLeft = Math.max(0, sessionOvers * 6 - sessionBallsSoFar);
    const runsLeft = Math.max(0, sessionMid - sessionRunsSoFar);
    if (ballsLeft > 0 && runsLeft > 0) {
      nextBallsWindow = { balls: ballsLeft, runs: runsLeft };
    }
  }

  return {
    sessionOvers: sessionOvers != null ? Math.round(sessionOvers) : null,
    sessionMin: sessionMin != null ? Math.round(sessionMin) : null,
    sessionMax: sessionMax != null ? Math.round(sessionMax) : null,
    sessionMid: sessionMid != null ? Math.round(sessionMid) : null,
    sessionRunsSoFar: sessionRunsSoFar != null ? Math.round(sessionRunsSoFar) : null,
    sessionBallsSoFar: sessionBallsSoFar != null ? Math.round(sessionBallsSoFar) : null,
    inPowerplay,
    projectedByOver,
    projectedFinal,
    predictedFinal,
    nextBallsWindow,
  };
}

/** Pick projected_score[] row for "first N overs" (exact over, else N-1 for powerplay-style labels). */
export function pickProjectedScoreRow(
  rows: ProjectedScoreRow[],
  overs: number,
): ProjectedScoreRow | null {
  if (!rows.length) return null;
  return (
    rows.find((r) => r.over === overs) ??
    // Latiyal often labels powerplay end as over 5 when asking first 6.
    (overs === 6 ? rows.find((r) => r.over === 5) : undefined) ??
    rows.find((r) => r.over === overs - 1) ??
    null
  );
}

/**
 * Final innings projected_score row for project_score / target asks.
 * Never treat a small first-N checkpoint (e.g. ODI over-20 ≈90) as the full total when the
 * live win/prediction line is clearly a full-innings band (e.g. 238-240).
 */
export function pickFinalProjectedRow(
  rows: ProjectedScoreRow[],
  oversLimit: number | null,
  currentScore: number | null = null,
): ProjectedScoreRow | null {
  if (!rows.length) return null;
  const last = rows[rows.length - 1]!;
  const rowTotal = (r: ProjectedScoreRow) => winProProjectedTotal(r)?.mid ?? r.predicted ?? r.mid;
  if (oversLimit != null) {
    const exact =
      rows.find((r) => r.over === oversLimit) ??
      rows.find((r) => r.over === oversLimit - 1) ??
      null;
    if (exact) return exact;
    // Highest over that is at least ~85% of the innings (e.g. 43+ for ODI).
    const near = [...rows].reverse().find((r) => r.over >= Math.floor(oversLimit * 0.85));
    if (near) return near;
    // Accept mid-innings `over` labels when the predicted/CRR total looks like a full innings.
    const minFinal =
      currentScore != null && Number.isFinite(currentScore)
        ? currentScore + Math.max(40, Math.round(oversLimit * 1.5))
        : Math.round(oversLimit * 4);
    if (rowTotal(last) >= minFinal) return last;
    return null;
  }
  return last;
}

/**
 * Same number the win-pro / prediction UI shows — never CRR `cur_rate_score`.
 * Prefer a tight cur_rate_1–cur_rate_3 band (218-220). Else cur_rate_2 when it is
 * clearly not the CRR line. Returns null when nothing distinct from CRR exists.
 */
export function winProProjectedTotal(
  row: ProjectedScoreRow | null,
  crrReference: number | null = null,
): {
  mid: number;
  low: number;
  high: number;
} | null {
  if (!row) return null;
  const crr = crrReference ?? row.mid;
  const distinct = (n: number | null | undefined) =>
    n != null && Number.isFinite(n) && Math.abs(n - crr) > 3;

  const r1 = row.rate1;
  const r2 = row.predicted;
  const r3 = row.rate3;

  // 1) Win-pro market band: tight rate1–rate3 away from CRR (e.g. 218-220 vs CRR 195).
  if (r1 != null && r3 != null && r3 >= r1 && r3 - r1 <= TARGET_SCORE_MAX_SPREAD) {
    const mid = Math.round((r1 + r3) / 2);
    if (distinct(mid) || distinct(r1) || distinct(r3)) {
      return tightenProjectedBand(mid, r1, r3);
    }
  }

  // 2) cur_rate_2 when it is not just another CRR copy.
  if (distinct(r2)) {
    return tightenProjectedBand(r2!, null, null);
  }

  // 3) Any single rate1/rate3 distinct from CRR.
  if (distinct(r1) && distinct(r3)) {
    const mid = Math.round((r1! + r3!) / 2);
    return tightenProjectedBand(mid, null, null);
  }
  if (distinct(r1)) return tightenProjectedBand(r1!, null, null);
  if (distinct(r3)) return tightenProjectedBand(r3!, null, null);

  // Nothing distinct from CRR — caller should fall back to RR math.
  return null;
}

const INNINGS_TOTAL_MARKET_NAME =
  /lambi|lamba|1st\s*inn|first\s*inn|innings?\s*total|total\s*runs|match\s*runs|full\s*inn/i;

/**
 * Win Probability board "1st Inning Total Runs" / Lambi line (e.g. 222-224).
 * Never confuse with a mid-session fancy like "35 Over Runs" 137-138.
 */
export function parseInningsTotalMarket(
  data: unknown,
  opts: {
    oversLimit: number | null;
    currentScore: number | null;
    crrProjected: number | null;
  },
): { low: number; high: number; mid: number; source: string } | null {
  const root = unwrapLiveMatchPayload(data);
  if (!root) return null;
  const score = opts.currentScore ?? 0;
  const crr = opts.crrProjected ?? score;
  const limit = opts.oversLimit;

  const candidates: Array<{ low: number; high: number; mid: number; source: string; weight: number }> = [];

  const consider = (loRaw: number | null, hiRaw: number | null, source: string, weight: number) => {
    if (loRaw == null || hiRaw == null || !Number.isFinite(loRaw) || !Number.isFinite(hiRaw)) return;
    let lo = Math.round(loRaw);
    let hi = Math.round(hiRaw);
    if (lo > hi) {
      const t = lo;
      lo = hi;
      hi = t;
    }
    // Fancy run line (222-224), not bookmaker odds (1.09) or huge scenario spans.
    if (lo < 60 || hi > 550 || hi - lo > 8) return;
    // Final innings total must sit well above the current score.
    if (lo < score + 20) return;
    const mid = Math.round((lo + hi) / 2);
    // Prefer lines that are not just CRR reprints (unless high-confidence named lambi).
    if (Math.abs(mid - crr) <= 5 && weight < 8) return;
    candidates.push({ low: lo, high: hi, mid, source, weight });
  };

  consider(
    num(root.lambi_min ?? root.l_min ?? root.lamba_min ?? root.lambiMin),
    num(root.lambi_max ?? root.l_max ?? root.lamba_max ?? root.lambiMax),
    'lambi_fields',
    10,
  );
  consider(
    num(root.first_inn_min ?? root.inn_min ?? root.inn_total_min ?? root.total_runs_min ?? root.s_team_min),
    num(root.first_inn_max ?? root.inn_max ?? root.inn_total_max ?? root.total_runs_max ?? root.s_team_max),
    'inn_total_fields',
    10,
  );

  // Primary + numbered session slots (session / session1…): 35-over fancy must not beat Lambi.
  for (const suffix of ['', '1', '2', '3', '_1', '_2', '_3']) {
    const sessionName = String(root[`session${suffix}`] ?? '');
    const sMin = num(root[`s_min${suffix}`] ?? root[`smin${suffix}`]);
    const sMax = num(root[`s_max${suffix}`] ?? root[`smax${suffix}`]);
    const sOvr = num(root[`s_ovr${suffix}`] ?? root[`s_over${suffix}`] ?? root[`sovr${suffix}`]);
    if (sMin == null && sMax == null) continue;
    const isLambiSession = INNINGS_TOTAL_MARKET_NAME.test(sessionName);
    const isFullOvers = limit != null && sOvr != null && sOvr >= limit - 0.05;
    const isMidSession = limit != null && sOvr != null && sOvr > 0 && sOvr < limit * 0.85;
    if (isMidSession && !isLambiSession) continue;
    if (isLambiSession || isFullOvers || sOvr == null || sOvr <= 0) {
      consider(
        sMin,
        sMax,
        isLambiSession ? `session${suffix}_lambi` : `session${suffix}_full`,
        isLambiSession || isFullOvers ? 9 : 6,
      );
    }
  }

  for (const key of ['session', 'sessions', 'fancy', 'markets', 'fancy_list', 'session_list', 'fancyList']) {
    const arr = root[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      const rec = asRecord(item);
      if (!rec) continue;
      const name = String(rec.name ?? rec.title ?? rec.session ?? rec.nat ?? rec.type ?? rec.market ?? '');
      const lo = num(
        rec.min ?? rec.s_min ?? rec.lay ?? rec.no ?? rec.back_price ?? rec.price1 ?? rec.rate1 ?? rec.l_min ?? rec.yes,
      );
      const hi = num(
        rec.max ?? rec.s_max ?? rec.back ?? rec.yes_price ?? rec.price2 ?? rec.rate2 ?? rec.l_max ?? rec.no_line,
      );
      // Fancy line markets often use identical back/lay line; also accept single price ±1.
      const line = num(rec.price ?? rec.line ?? rec.run ?? rec.runs);
      const ovr = num(rec.over ?? rec.overs ?? rec.s_ovr ?? rec.session_over);
      const lambi = INNINGS_TOTAL_MARKET_NAME.test(name);
      const midSess = limit != null && ovr != null && ovr > 0 && ovr < limit * 0.85;
      if (midSess && !lambi) continue;
      if (lo != null && hi != null) consider(lo, hi, `market:${name || key}`, lambi ? 10 : 5);
      else if (line != null) consider(line, line + (line % 2 === 0 ? 2 : 1), `market_line:${name || key}`, lambi ? 9 : 4);
    }
  }

  // Nested { session: { min, max, name } }
  const nestedSession = asRecord(root.session);
  if (nestedSession) {
    const name = String(nestedSession.name ?? nestedSession.title ?? nestedSession.session ?? '');
    const ovr = num(nestedSession.over ?? nestedSession.overs ?? nestedSession.s_ovr);
    const lambi = INNINGS_TOTAL_MARKET_NAME.test(name);
    const midSess = limit != null && ovr != null && ovr > 0 && ovr < limit * 0.85;
    if (lambi || !midSess) {
      consider(
        num(nestedSession.min ?? nestedSession.s_min ?? nestedSession.lay),
        num(nestedSession.max ?? nestedSession.s_max ?? nestedSession.back),
        lambi ? 'nested_session_lambi' : 'nested_session',
        lambi ? 10 : 5,
      );
    }
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => b.weight - a.weight || Math.abs(b.mid - crr) - Math.abs(a.mid - crr));
  const best = candidates[0]!;
  // Keep the exact board band (222-224); only widen to ±1 when the feed sent a point.
  if (best.high === best.low) {
    const band = tightenProjectedBand(best.mid, null, null);
    return { ...band, source: best.source };
  }
  return { low: best.low, high: best.high, mid: best.mid, source: best.source };
}

/** Latiyal projected_score / session share when blending with live RR (~70–75%). */
export const LATIYAL_FIRST_OVERS_WEIGHT = 0.72;

/** Default low–high gap so answers never collapse to "94-94". */
export const FIRST_OVERS_MIN_SPREAD = 5;

/** Target / full-innings answers should look like "224-226", not scenario extremes "205-260". */
export const TARGET_SCORE_MAX_SPREAD = 4;

/**
 * Guarantee a usable run band (about 4–6 runs wide) around mid.
 * Latiyal often returns identical cur_rate_score / low / high → point estimate only.
 */
export function ensureRunBand(
  mid: number,
  low: number | null | undefined,
  high: number | null | undefined,
  minSpread: number = FIRST_OVERS_MIN_SPREAD,
): { mid: number; low: number; high: number } {
  const m = Math.round(mid);
  let lo = low != null && Number.isFinite(low) ? Math.round(low) : m;
  let hi = high != null && Number.isFinite(high) ? Math.round(high) : m;
  if (lo > m) lo = m;
  if (hi < m) hi = m;
  if (hi - lo < minSpread) {
    const halfLo = Math.floor(minSpread / 2);
    const halfHi = Math.ceil(minSpread / 2);
    lo = Math.max(0, m - halfLo);
    hi = m + halfHi;
  }
  return { mid: m, low: lo, high: hi };
}

/**
 * Full-innings / target display band.
 * Latiyal cur_rate_1 / cur_rate_3 are alternate RR scenarios and can span 50+ runs — never show that.
 * Prefer a tight prediction-line band (mid±1, e.g. 224-226); keep feed low/high only when already tight.
 */
export function tightenProjectedBand(
  mid: number,
  low: number | null | undefined,
  high: number | null | undefined,
  maxSpread: number = TARGET_SCORE_MAX_SPREAD,
): { mid: number; low: number; high: number } {
  const m = Math.round(mid);
  let lo = low != null && Number.isFinite(low) ? Math.round(low) : m;
  let hi = high != null && Number.isFinite(high) ? Math.round(high) : m;
  if (lo > hi) {
    const t = lo;
    lo = hi;
    hi = t;
  }
  if (hi - lo <= maxSpread && lo <= m + 1 && hi >= m - 1) {
    if (hi - lo < 2) return { mid: m, low: Math.max(0, m - 1), high: m + 1 };
    // Keep feed band but ensure mid sits inside.
    return { mid: m, low: Math.min(lo, m), high: Math.max(hi, m) };
  }
  return { mid: m, low: Math.max(0, m - 1), high: m + 1 };
}

/** Blend Latiyal phase projection (~72%) with live RR / other rate view (~28%), then widen the band. */
export function blendLatiyalWithLiveRr(
  latiyal: { mid: number; low: number; high: number },
  rr: { mid: number; low: number; high: number },
  latiyalWeight: number = LATIYAL_FIRST_OVERS_WEIGHT,
): { mid: number; low: number; high: number } {
  const w = Math.min(0.85, Math.max(0.65, latiyalWeight));
  const o = 1 - w;
  const mid = latiyal.mid * w + rr.mid * o;
  const low = latiyal.low * w + rr.low * o;
  const high = latiyal.high * w + rr.high * o;
  return ensureRunBand(mid, low, high);
}

/**
 * Nudge a 1st-innings projected total using the batting side's live win%.
 * Adjusts only runs still to come (keeps current score fixed).
 * 50% → no change; 70% → ~+6% remaining; 30% → ~−6% remaining.
 */
export function blendProjectedScoreWithWinProb(input: {
  projectedScore: number;
  currentScore: number | null;
  battingTeam: string | null;
  winTeams: Array<{ team: string; probabilityPercent: number }>;
  favouriteTeam?: string | null;
}): {
  projectedScore: number;
  battingWinPercent: number | null;
  adjusted: boolean;
  factor: number;
} {
  const base = Math.round(input.projectedScore);
  const current =
    input.currentScore != null && Number.isFinite(input.currentScore) && input.currentScore >= 0
      ? Math.min(base, Math.round(input.currentScore))
      : null;
  const bat = (input.battingTeam ?? '').trim().toLowerCase();
  if (!bat) {
    return { projectedScore: base, battingWinPercent: null, adjusted: false, factor: 1 };
  }

  let batPct: number | null = null;
  for (const row of input.winTeams) {
    const name = (row.team ?? '').trim().toLowerCase();
    if (!name) continue;
    if (name === bat || name.includes(bat) || bat.includes(name)) {
      batPct = row.probabilityPercent;
      break;
    }
  }
  // Favourite-only lean when percentages missing.
  if (batPct == null && input.favouriteTeam) {
    const fav = input.favouriteTeam.trim().toLowerCase();
    if (fav && (fav === bat || fav.includes(bat) || bat.includes(fav))) batPct = 58;
    else if (fav) batPct = 42;
  }
  if (batPct == null || !Number.isFinite(batPct)) {
    return { projectedScore: base, battingWinPercent: null, adjusted: false, factor: 1 };
  }

  const pct = Math.min(85, Math.max(15, batPct));
  // Map 15–85% → factor ~0.78–1.22 on remaining runs (strong enough to move CRR toward live win lean).
  const factor = Math.round((0.78 + ((pct - 15) / 70) * 0.44) * 1000) / 1000;
  if (Math.abs(factor - 1) < 0.015) {
    return { projectedScore: base, battingWinPercent: Math.round(pct * 10) / 10, adjusted: false, factor: 1 };
  }
  const remaining = current != null ? Math.max(0, base - current) : base;
  const adjustedRemaining = Math.round(remaining * factor);
  const projected = current != null ? current + adjustedRemaining : adjustedRemaining;
  return {
    projectedScore: Math.max(current ?? 0, projected),
    battingWinPercent: Math.round(pct * 10) / 10,
    adjusted: true,
    factor,
  };
}

/** @deprecated use parseLatiyalLiveProjections — kept for older call sites / tests */
export function extractLiveProjectionHints(data: unknown): {
  projectedScore: number | null;
  powerplayRuns: number | null;
  nextBallsWindow: { balls: number; runs: number } | null;
} {
  const p = parseLatiyalLiveProjections(data);
  const powerplayRuns =
    p.sessionOvers != null && p.sessionOvers <= 6 && p.sessionMid != null
      ? p.sessionMid
      : p.inPowerplay && p.sessionMid != null
        ? p.sessionMid
        : null;
  // Prefer projected_score row near powerplay end (over 5 or 6).
  const ppRow =
    p.projectedByOver.find((r) => r.over === 6) ??
    p.projectedByOver.find((r) => r.over === 5) ??
    null;
  return {
    projectedScore: p.projectedFinal,
    powerplayRuns: powerplayRuns ?? ppRow?.mid ?? null,
    nextBallsWindow: p.nextBallsWindow,
  };
}

function pickTeamLabel(row: Record<string, unknown>, match: MatchDto): string | null {
  const byId = num(row.team_id ?? row.teamId ?? row.team_sportmonks_id ?? row.sportmonksId);
  if (byId !== null) return teamName(match, byId);
  for (const key of ['team', 'team_name', 'teamName', 'name'] as const) {
    if (typeof row[key] === 'string' && row[key].trim()) {
      const label = (row[key] as string).trim();
      if (/^(the\s+)?(draw|tie|tied|ड्रॉ|ड्रा)$/i.test(label)) return 'Draw';
      return label;
    }
  }
  return null;
}

function pickProb(row: Record<string, unknown>): number | null {
  for (const key of ['probability', 'prob', 'win_prob', 'winProb', 'percent', 'percentage', 'value'] as const) {
    const n = num(row[key]);
    if (n === null) continue;
    return n > 1 && n <= 100 ? Math.round(n * 10) / 10 : Math.round(n * 1000) / 10;
  }
  return null;
}

function toWinPercent(n: number): number {
  return Math.round((n > 1 ? n : n * 100) * 10) / 10;
}

function readDrawPercent(src: Record<string, unknown>): number | null {
  const n = num(
    src.draw_per ??
      src.draw_prob ??
      src.draw ??
      src.draw_percent ??
      src.drawPercent ??
      src.tie_per ??
      src.tie_prob ??
      src.tie ??
      src.tie_percent ??
      src.draw_win ??
      src.d_win,
  );
  return n === null ? null : toWinPercent(n);
}

/** Attach Draw for Tests when Latiyal sends draw% or two win% leave a clear remainder. */
export function withTestDrawOption(
  teams: Array<{ team: string; probabilityPercent: number }>,
  src: Record<string, unknown> | null,
  match: MatchDto,
): Array<{ team: string; probabilityPercent: number }> {
  const out = teams.map((t) => ({ ...t }));
  if (out.some((t) => /^(the\s+)?(draw|tie|tied|ड्रॉ|ड्रा)$/i.test(t.team.trim()))) return out;
  if (src) {
    const draw = readDrawPercent(src);
    if (draw !== null) {
      out.push({ team: 'Draw', probabilityPercent: draw });
      return out;
    }
  }
  const isTest = /test/i.test(match.matchType ?? '');
  if (!isTest || out.length !== 2) return out;
  const sum = out[0]!.probabilityPercent + out[1]!.probabilityPercent;
  if (sum >= 40 && sum <= 96.5) {
    out.push({ team: 'Draw', probabilityPercent: Math.round((100 - sum) * 10) / 10 });
  }
  return out;
}

function clampPct(n: number): number {
  return Math.max(1, Math.min(97, Math.round(n * 10) / 10));
}

function normalizeThreeWay(a: number, b: number, draw: number): [number, number, number] {
  const raw = [Math.max(0, a), Math.max(0, b), Math.max(0, draw)];
  const sum = raw[0]! + raw[1]! + raw[2]!;
  if (sum <= 0) return [33.3, 33.3, 33.4];
  const scaled = raw.map((x) => (x / sum) * 100);
  const r0 = Math.round(scaled[0]! * 10) / 10;
  const r1 = Math.round(scaled[1]! * 10) / 10;
  const r2 = Math.round((100 - r0 - r1) * 10) / 10;
  return [r0, r1, r2];
}

function teamLabelFromId(match: MatchDto, id: number | null | undefined): string | null {
  if (id == null) return null;
  if (match.localTeam.sportmonksId === id) {
    const n = match.localTeam.name?.trim();
    return n || match.localTeam.shortName?.trim() || null;
  }
  if (match.visitorTeam.sportmonksId === id) {
    const n = match.visitorTeam.name?.trim();
    return n || match.visitorTeam.shortName?.trim() || null;
  }
  return null;
}

/**
 * When Latiyal has no fav%/prob history, lean win/draw from the live scoreboard.
 * Tests include Draw (often dominant mid-match). Estimate only — not official odds.
 */
export function estimateWinProbabilityFromMatch(match: MatchDto): {
  available: boolean;
  teams: Array<{ team: string; probabilityPercent: number }>;
  favouriteTeam: string | null;
  note: string;
  rawShape: string;
} | null {
  const teamA =
    match.localTeam.name?.trim() || match.localTeam.shortName?.trim() || 'Team A';
  const teamB =
    match.visitorTeam.name?.trim() || match.visitorTeam.shortName?.trim() || 'Team B';
  if (match.isFinished) {
    const winner = teamLabelFromId(match, match.winnerTeamSportmonksId);
    if (winner) {
      const other = winner === teamA ? teamB : teamA;
      return {
        available: true,
        teams: [
          { team: winner, probabilityPercent: 100 },
          { team: other, probabilityPercent: 0 },
        ],
        favouriteTeam: winner,
        note: 'Match finished.',
        rawShape: 'finished',
      };
    }
  }
  if (!match.isLive && (match.innings?.length ?? 0) === 0) return null;

  const isTest = /test|5.?day|fc|first.?class|mdm/i.test(match.matchType ?? '');
  const batting = teamLabelFromId(match, match.battingTeamSportmonksId) || teamA;
  const bowling = batting === teamA ? teamB : batting === teamB ? teamA : teamB;
  const wkts = match.wickets ?? 0;
  const wktsLeft = Math.max(0, 10 - wkts);
  const inningsN = Math.max(match.currentInning ?? 0, match.innings?.length ?? 0);
  const noteText = match.note ?? '';
  const trailM = /trail(?:s|ing)?\s+by\s+(\d+)/i.exec(noteText);
  const leadM = /lead(?:s|ing)?\s+by\s+(\d+)/i.exec(noteText);
  const trailBy = trailM ? Number(trailM[1]) : null;
  const leadBy = leadM ? Number(leadM[1]) : null;

  if (isTest) {
    let batWin = 20;
    let bowlWin = 20;
    let draw = 60;

    // 4th-innings chase
    if (inningsN >= 4 && match.runsRequired != null) {
      const need = match.runsRequired;
      if (need <= 40 && wktsLeft >= 4) {
        batWin = 72;
        draw = 12;
        bowlWin = 16;
      } else if (need <= 100 && wktsLeft >= 5) {
        batWin = 48;
        draw = 22;
        bowlWin = 30;
      } else if (need <= 180 && wktsLeft >= 4) {
        batWin = 32;
        draw = 28;
        bowlWin = 40;
      } else if (need > 280 || wktsLeft <= 2) {
        batWin = 12;
        draw = 18;
        bowlWin = 70;
      } else {
        batWin = 28;
        draw = 30;
        bowlWin = 42;
      }
    } else if (trailBy != null) {
      // Batting side still behind (classic 1st/2nd dig). Close trail + wickets → heavy draw.
      if (trailBy <= 25 && wktsLeft >= 4) {
        draw = 70;
        batWin = 18;
        bowlWin = 12;
      } else if (trailBy <= 60 && wktsLeft >= 5) {
        draw = 66;
        batWin = 20;
        bowlWin = 14;
      } else if (trailBy <= 100 && wktsLeft >= 3) {
        draw = 58;
        batWin = 16;
        bowlWin = 26;
      } else if (trailBy > 200 || (trailBy > 120 && wktsLeft <= 3)) {
        draw = 42;
        batWin = 10;
        bowlWin = 48;
      } else {
        draw = 55;
        batWin = 15;
        bowlWin = 30;
      }
    } else if (leadBy != null) {
      if (leadBy >= 250 && wktsLeft >= 2) {
        draw = 22;
        batWin = 58;
        bowlWin = 20;
      } else if (leadBy >= 120) {
        draw = 32;
        batWin = 48;
        bowlWin = 20;
      } else if (leadBy <= 40 && wktsLeft >= 4) {
        draw = 68;
        batWin = 20;
        bowlWin = 12;
      } else {
        draw = 52;
        batWin = 30;
        bowlWin = 18;
      }
    } else if (inningsN <= 1) {
      draw = 48;
      batWin = 28;
      bowlWin = 24;
    }

    const [bPct, oPct, dPct] = normalizeThreeWay(batWin, bowlWin, draw);
    const teams = [
      { team: batting, probabilityPercent: bPct },
      { team: bowling, probabilityPercent: oPct },
      { team: 'Draw', probabilityPercent: dPct },
    ].sort((x, y) => y.probabilityPercent - x.probabilityPercent);
    const favouriteTeam = teams[0]!.team === 'Draw' ? null : teams[0]!.team;
    return {
      available: true,
      teams,
      favouriteTeam,
      note: 'Estimated from live score (Latiyal win% feed empty).',
      rawShape: 'live_score_estimate',
    };
  }

  // Limited overs — chase math when target is live.
  if (match.target != null && match.runsRequired != null) {
    const need = Math.max(0, match.runsRequired);
    const balls = match.ballsRemaining;
    const rrr = match.requiredRunRate;
    let chaseWin = 50;
    if (balls != null && balls > 0) {
      const reqPerBall = need / balls;
      if (need <= 10 && wktsLeft >= 2) chaseWin = 88;
      else if (reqPerBall <= 0.9 && wktsLeft >= 4) chaseWin = 72;
      else if (reqPerBall <= 1.2 && wktsLeft >= 3) chaseWin = 58;
      else if (reqPerBall <= 1.6 && wktsLeft >= 3) chaseWin = 42;
      else if (reqPerBall > 2.2 || wktsLeft <= 1) chaseWin = 12;
      else chaseWin = 30;
    } else if (rrr != null) {
      if (rrr <= 6 && wktsLeft >= 4) chaseWin = 70;
      else if (rrr <= 8 && wktsLeft >= 3) chaseWin = 55;
      else if (rrr <= 10) chaseWin = 40;
      else if (rrr > 14 || wktsLeft <= 1) chaseWin = 15;
      else chaseWin = 32;
    } else if (need <= 20 && wktsLeft >= 3) chaseWin = 80;
    else if (need > 80 && wktsLeft <= 2) chaseWin = 18;

    const batPct = clampPct(chaseWin);
    const bowlPct = clampPct(100 - batPct);
    const teams = [
      { team: batting, probabilityPercent: batPct },
      { team: bowling, probabilityPercent: bowlPct },
    ].sort((x, y) => y.probabilityPercent - x.probabilityPercent);
    return {
      available: true,
      teams,
      favouriteTeam: teams[0]!.team,
      note: 'Estimated from live chase (Latiyal win% feed empty).',
      rawShape: 'live_score_estimate',
    };
  }

  // LO first innings — mild lean from run rate / wickets only.
  const rr = match.runRate;
  let batLean = 50;
  if (rr != null && rr >= 9 && wkts <= 3) batLean = 58;
  else if (rr != null && rr <= 5.5 && wkts >= 5) batLean = 38;
  else if (wkts >= 7) batLean = 40;
  const batPct = clampPct(batLean);
  const bowlPct = clampPct(100 - batPct);
  const teams = [
    { team: batting, probabilityPercent: batPct },
    { team: bowling, probabilityPercent: bowlPct },
  ].sort((x, y) => y.probabilityPercent - x.probabilityPercent);
  return {
    available: true,
    teams,
    favouriteTeam: teams[0]!.team,
    note: 'Estimated from live score (Latiyal win% feed empty).',
    rawShape: 'live_score_estimate',
  };
}

/**
 * Best-effort parse of Latiyal matchProbHistory payloads.
 * Accepts arrays of team/prob rows, { data: [...] }, or objects with team1/team2 probs.
 */
export function parseMatchProbHistory(data: unknown, match: MatchDto): {
  available: boolean;
  teams: Array<{ team: string; probabilityPercent: number }>;
  note: string;
  rawShape: string;
} {
  const empty = (rawShape: string, reason: string) => ({
    available: false,
    teams: [] as Array<{ team: string; probabilityPercent: number }>,
    note: reason,
    rawShape,
  });

  if (data === null || data === undefined) {
    return empty('null', 'Latiyal has no win-probability data for this match yet.');
  }

  if (Array.isArray(data) && data.length === 0) {
    return empty('empty_array', 'Latiyal has no win-probability points for this match (feed returned empty).');
  }

  const root = asRecord(data);
  const nested = root
    ? (root.data ?? root.history ?? root.probabilities ?? root.prob ?? root.result ?? root.list ?? root.items)
    : null;
  let list: unknown[] | null = Array.isArray(data) ? data : Array.isArray(nested) ? nested : null;

  if (!list && root) {
    const t1 = num(
      root.team1_prob ?? root.team1Prob ?? root.local_prob ?? root.home_prob ?? root.team1 ?? root.teama_win ?? root.teamA,
    );
    const t2 = num(
      root.team2_prob ?? root.team2Prob ?? root.visitor_prob ?? root.away_prob ?? root.team2 ?? root.teamb_win ?? root.teamB,
    );
    if (t1 !== null && t2 !== null) {
      return {
        available: true,
        teams: withTestDrawOption(
          [
            { team: match.localTeam.name ?? 'Team 1', probabilityPercent: toWinPercent(t1) },
            { team: match.visitorTeam.name ?? 'Team 2', probabilityPercent: toWinPercent(t2) },
          ],
          root,
          match,
        ),
        note: ESTIMATE_NOTE + ' Source: Latiyal matchProbHistory.',
        rawShape: 'object_pair',
      };
    }
    // Flatten one level of nested objects that look like { teamA: { win: 55 }, ... }.
    for (const value of Object.values(root)) {
      const rec = asRecord(value);
      if (!rec) continue;
      const nestedT1 = num(rec.team1_prob ?? rec.win ?? rec.probability ?? rec.percent);
      if (nestedT1 !== null && pickTeamLabel(rec, match)) {
        list = Object.values(root);
        break;
      }
    }
  }

  // History series: take the latest point that has team probs.
  if (list && list.length > 0) {
    const last = list[list.length - 1];
    const lastRec = asRecord(last);
    if (lastRec && (Array.isArray(lastRec.teams) || Array.isArray(lastRec.probabilities))) {
      list = (lastRec.teams ?? lastRec.probabilities) as unknown[];
    } else if (lastRec) {
      // Many feeds store a time series of { t1: n, t2: n } — use the last point.
      const t1 = num(lastRec.team1_prob ?? lastRec.team1 ?? lastRec.teama ?? lastRec.a ?? lastRec.prob1);
      const t2 = num(lastRec.team2_prob ?? lastRec.team2 ?? lastRec.teamb ?? lastRec.b ?? lastRec.prob2);
      if (t1 !== null && t2 !== null) {
        return {
          available: true,
          teams: withTestDrawOption(
            [
              { team: match.localTeam.name ?? 'Team 1', probabilityPercent: toWinPercent(t1) },
              { team: match.visitorTeam.name ?? 'Team 2', probabilityPercent: toWinPercent(t2) },
            ],
            lastRec,
            match,
          ),
          note: ESTIMATE_NOTE + ' Source: Latiyal matchProbHistory (latest point).',
          rawShape: 'series_pair',
        };
      }
    }
  }

  if (!list || list.length === 0) {
    return empty(typeof data, 'Latiyal has no usable win-probability figures for this match.');
  }

  const teams: Array<{ team: string; probabilityPercent: number }> = [];
  for (const item of list) {
    const row = asRecord(item);
    if (!row) continue;
    const team = pickTeamLabel(row, match);
    const probabilityPercent = pickProb(row);
    if (team && probabilityPercent !== null) teams.push({ team, probabilityPercent });
  }

  if (teams.length === 0) {
    return empty('array', 'Latiyal win-probability rows were present but no team/percentage fields matched.');
  }

  const rootForDraw = asRecord(data);
  return {
    available: true,
    teams: withTestDrawOption(teams, rootForDraw, match),
    note: ESTIMATE_NOTE + ' Source: Latiyal matchProbHistory (latest point).',
    rawShape: 'array',
  };
}

export type PredictionToolOptions = {
  history?: HistoryQueryService | null;
  identity?: IdentityService | null;
};

async function collectNextOversSignals(
  match: MatchDto,
  feeds: FeedsService,
  matchId: string,
  opts: PredictionToolOptions,
): Promise<{ signals: RateSignal[]; context: Record<string, unknown> }> {
  const signals: RateSignal[] = [];
  const context: Record<string, unknown> = {
    batsmen: match.batsmen.map((b) => ({ name: b.name, runs: b.runs, balls: b.balls, strikeRate: b.strikeRate })),
    bowler: match.bowler
      ? { name: match.bowler.name, overs: match.bowler.overs, runs: match.bowler.runs, wickets: match.bowler.wickets, economy: match.bowler.economy }
      : null,
    venue: match.venue,
  };

  const ballsBowled = oversToBalls(match.overs ?? 0) ?? 0;
  const score = match.score ?? 0;
  const liveRate =
    match.runRate !== null && match.runRate !== undefined && match.runRate > 0
      ? match.runRate
      : ballsBowled > 0
        ? Math.round((score / ballsBowled) * 6 * 100) / 100
        : null;
  if (liveRate !== null && liveRate > 0) {
    // Heaviest weight: what is happening in this innings right now.
    signals.push({ source: 'live_rr', rate: liveRate, weight: 2.2 });
  }
  context.liveRunRate = liveRate;
  context.liveScore = match.score;
  context.liveOvers = match.overs;

  const striker = match.batsmen[0];
  const strikerRr = strikeRateToRunRate(striker?.strikeRate ?? null);
  if (strikerRr !== null && strikerRr > 0) {
    signals.push({ source: 'striker_sr', rate: strikerRr, weight: 0.35 });
  }

  try {
    const overFeed = await feeds.get('matchOverHistory', { match_id: matchId });
    const recent = recentOversRunRate(overFeed.data, 3);
    if (recent !== null && recent > 0) {
      signals.push({ source: 'recent_overs', rate: recent, weight: 1.4 });
      context.recentOversRate = recent;
    }
  } catch {
    /* optional feed */
  }

  let livePrediction: ReturnType<typeof parseLiveMatchPrediction> | null = null;
  try {
    const liveFeed = await feeds.get('liveMatch', { match_id: matchId });
    livePrediction = parseLiveMatchPrediction(liveFeed.data, match);
    if (livePrediction.available) context.latiyalLivePrediction = livePrediction;
  } catch {
    /* optional */
  }

  let winProb: ReturnType<typeof parseMatchProbHistory> | null = null;
  try {
    const probFeed = await feeds.get('matchProbHistory', { match_id: matchId });
    winProb = parseMatchProbHistory(probFeed.data, match);
    if (winProb.available) context.latiyalWinProbability = winProb.teams;
  } catch {
    /* optional */
  }
  if (!winProb?.available && livePrediction?.teams.length) {
    context.latiyalWinProbability = livePrediction.teams;
  }

  const history = opts.history;
  const identity = opts.identity;
  const format = formatOf(match.matchType) as HistoryFormat | null;
  context.matchFormat = format;
  // Skip archive blend without a format — otherwise Test career rates (~3 RPO) poison a T20.
  if (history && identity && format && format !== 'Test') {
    let venueIds: number[] = [];
    if (match.venue?.name) {
      venueIds = await identity.confirmedVenuesFor(match.venue.name, match.venue.city);
      context.venueMapped = venueIds.length > 0;
    }

    const batterId = striker?.sportmonksId ? await identity.confirmedPersonFor(striker.sportmonksId) : null;
    const bowlerId = match.bowler?.sportmonksId ? await identity.confirmedPersonFor(match.bowler.sportmonksId) : null;
    context.batterMapped = Boolean(batterId);
    context.bowlerMapped = Boolean(bowlerId);
    if (striker) context.batterName = striker.name;
    if (match.bowler) context.bowlerName = match.bowler.name;

    if (batterId && venueIds.length > 0) {
      const venueRates = await history.playerVenueRates(batterId, venueIds, format);
      if (venueRates.battingRunRate !== null && venueRates.battingInnings >= 2) {
        signals.push({ source: 'batter_venue', rate: venueRates.battingRunRate, weight: 0.45 });
        context.batterVenue = venueRates;
      }
    }
    if (bowlerId && venueIds.length > 0) {
      const bowlVenue = await history.playerVenueRates(bowlerId, venueIds, format);
      if (bowlVenue.bowlingEconomy !== null && bowlVenue.bowlingInnings >= 2) {
        signals.push({ source: 'bowler_venue', rate: bowlVenue.bowlingEconomy, weight: 0.35 });
        context.bowlerVenue = bowlVenue;
      }
    }
    if (batterId && bowlerId) {
      const matchup = await history.batterVsBowlerRate(batterId, bowlerId, format);
      if (matchup.runRate !== null && matchup.balls >= 12) {
        signals.push({ source: 'batter_vs_bowler', rate: matchup.runRate, weight: 0.5 });
        context.batterVsBowler = matchup;
      }
    }
  } else if (!history || !identity) {
    context.historyBlend = 'skipped (history/identity not wired or AI_HISTORY_ENABLED off)';
  } else {
    context.historyBlend = format === 'Test' ? 'skipped for Test' : 'skipped (unknown match format)';
  }

  return { signals, context };
}

export function createPredictionTools(
  matches: MatchesService,
  feeds: FeedsService,
  opts: PredictionToolOptions = {},
): AiTool[] {
  const getWinProbability: AiTool<{ matchId: string | null; team1: string | null; team2: string | null }> = {
    definition: {
      name: 'get_win_probability',
      description:
        'Who is favoured to win this match (live or upcoming). Uses Latiyal matchProbHistory, then liveMatch ' +
        'prediction fields. For "match kon jit sakta", "who will win", "kon jitega", "win chance". Always an estimate. ' +
        'Pass matchId and/or team1+team2. For toss questions use get_toss_prediction instead.',
      parameters: {
        type: 'object',
        properties: {
          matchId: { type: 'string', description: 'Numeric match id when known.' },
          team1: { type: 'string', description: 'Optional team name/code.' },
          team2: { type: 'string', description: 'Optional other team.' },
        },
        additionalProperties: false,
      },
    },
    parse: (raw) => {
      let matchId: string | null = null;
      if (raw.matchId !== undefined && raw.matchId !== null && raw.matchId !== '') {
        const id = parseMatchId(raw.matchId);
        if (id === null) return 'matchId must be a positive whole number';
        matchId = id;
      }
      const readTeam = (key: string): string | null | 'bad' => {
        if (raw[key] === undefined || raw[key] === null || raw[key] === '') return null;
        if (typeof raw[key] !== 'string' || raw[key].trim().length < 2 || raw[key].trim().length > 40) return 'bad';
        return raw[key].trim();
      };
      const team1 = readTeam('team1');
      const team2 = readTeam('team2');
      if (team1 === 'bad' || team2 === 'bad') return 'team1/team2 must be 2-40 characters';
      if (!matchId && !(team1 && team2)) return 'matchId or team1+team2 required';
      return { matchId, team1, team2 };
    },
    run: async ({ matchId, team1, team2 }) => {
      let resolvedMatchId = matchId;

      // Pre-match / no open screen: auto-match short codes against live → upcoming boards.
      if (!resolvedMatchId && team1 && team2) {
        try {
          const hit = await resolveFixturePair(feeds, team1, team2, { prefer: ['live', 'upcoming', 'recent'] });
          if (hit) resolvedMatchId = hit.matchId;
        } catch {
          /* optional */
        }
      }

      if (!resolvedMatchId) {
        return {
          matchId: null,
          matchTeams: [team1, team2].filter(Boolean),
          available: false,
          kind: 'match_win',
          teams: [],
          note:
            team1 && team2
              ? `No live/upcoming match found for ${team1} vs ${team2} for a win outlook.`
              : 'Match not found for win probability.',
          rawShape: 'not_found',
        };
      }

      let match: Awaited<ReturnType<typeof matches.getMatch>>;
      try {
        match = await matches.getMatch(resolvedMatchId);
      } catch {
        return {
          matchId: resolvedMatchId,
          matchTeams: [team1, team2].filter(Boolean),
          available: false,
          kind: 'match_win',
          teams: [],
          note:
            team1 && team2
              ? `Could not load ${team1} vs ${team2} for a win outlook right now.`
              : 'Match not available for win probability right now.',
          rawShape: 'not_found',
        };
      }
      const inningsN = Math.max(
        match.currentInning ?? 0,
        match.innings?.length ?? 0,
        match.runsRequired != null || match.target != null ? 2 : 0,
      );
      const inningsMeta = {
        currentInning: inningsN > 0 ? inningsN : match.currentInning,
        chaseActive: inningsN >= 2 || match.runsRequired != null,
      };
      let stale = false;
      try {
        const feed = await feeds.get('matchProbHistory', { match_id: String(resolvedMatchId) });
        stale = feed.stale;
        const parsed = parseMatchProbHistory(feed.data, match);
        if (parsed.available) {
          return {
            matchId: resolvedMatchId,
            matchTeams: [match.localTeam.name, match.visitorTeam.name],
            isLive: match.isLive,
            isFinished: match.isFinished,
            stale: feed.stale,
            kind: 'match_win',
            ...inningsMeta,
            ...parsed,
            message: feed.message,
          };
        }
      } catch {
        /* fall through */
      }
      try {
        const live = await feeds.get('liveMatch', { match_id: String(resolvedMatchId) });
        const fromLive = parseLiveMatchPrediction(live.data, match);
        // Need real team % rows — favourite-only / projected-score-only is not enough for win-chance chips.
        if (fromLive.available && fromLive.teams.length > 0) {
          return {
            matchId: resolvedMatchId,
            matchTeams: [match.localTeam.name, match.visitorTeam.name],
            isLive: match.isLive,
            isFinished: match.isFinished,
            stale: live.stale || stale,
            available: true,
            kind: 'match_win',
            ...inningsMeta,
            teams: fromLive.teams,
            favouriteTeam: fromLive.favouriteTeam,
            note: fromLive.note,
            rawShape: 'liveMatch_prediction',
          };
        }
      } catch {
        /* ignore */
      }

      const estimated = estimateWinProbabilityFromMatch(match);
      if (estimated?.available) {
        return {
          matchId: resolvedMatchId,
          matchTeams: [match.localTeam.name, match.visitorTeam.name],
          isLive: match.isLive,
          isFinished: match.isFinished,
          stale,
          kind: 'match_win',
          ...inningsMeta,
          ...estimated,
        };
      }

      return {
        matchId: resolvedMatchId,
        matchTeams: [match.localTeam.name, match.visitorTeam.name],
        isLive: match.isLive,
        isFinished: match.isFinished,
        available: false,
        kind: 'match_win',
        ...inningsMeta,
        teams: [],
        note: 'Win outlook not available for this match yet.',
        rawShape: 'unavailable',
      };
    },
    label: ({ matchId, team1, team2 }) =>
      matchId ? `Win probability ${matchId}` : `Win probability ${team1 ?? '?'} vs ${team2 ?? '?'}`,
  };

  const getTossPrediction: AiTool<{ matchId: string | null; team1: string | null; team2: string | null }> = {
    definition: {
      name: 'get_toss_prediction',
      description:
        'Toss outlook for a match: if the toss is already done, return the winner and team name; otherwise Latiyal ' +
        'tossComparisonByTeamId historical toss form. Pass matchId and/or team1+team2 (e.g. DCP vs MIE). ' +
        'Never invent a coin-toss result.',
      parameters: {
        type: 'object',
        properties: {
          matchId: { type: 'string', description: 'Numeric match id when known.' },
          team1: { type: 'string', description: 'Optional team name/code, e.g. DCP or Dubai Capitals.' },
          team2: { type: 'string', description: 'Optional other team, e.g. MIE.' },
        },
        additionalProperties: false,
      },
    },
    parse: (raw) => {
      let matchId: string | null = null;
      if (raw.matchId !== undefined && raw.matchId !== null && raw.matchId !== '') {
        const id = parseMatchId(raw.matchId);
        if (id === null) return 'matchId must be a positive whole number';
        matchId = id;
      }
      const readTeam = (key: string): string | null | 'bad' => {
        if (raw[key] === undefined || raw[key] === null || raw[key] === '') return null;
        if (typeof raw[key] !== 'string' || raw[key].trim().length < 2 || raw[key].trim().length > 40) return 'bad';
        return raw[key].trim();
      };
      const team1 = readTeam('team1');
      const team2 = readTeam('team2');
      if (team1 === 'bad' || team2 === 'bad') return 'team1/team2 must be 2-40 characters';
      if (!matchId && !(team1 && team2)) return 'matchId or team1+team2 required';
      return { matchId, team1, team2 };
    },
    run: async ({ matchId, team1, team2 }) => {
      let resolvedMatchId = matchId;
      let match: Awaited<ReturnType<MatchesService['getMatch']>> | null = null;
      let teams: string[] = [];
      let homeTossNote: string | null = null;

      const sideHit = (raw: Record<string, unknown>, needle: string): boolean => {
        const aliases = expandTeamAlias(needle);
        const names = [raw.team_a, raw.team_b, raw.team_a_short, raw.team_b_short]
          .filter((v): v is string => typeof v === 'string')
          .map((v) => v.toLowerCase());
        return aliases.some((alias) => names.some((h) => h === alias || h.includes(alias)));
      };
      const pairHit = (raw: Record<string, unknown>, a: string, b: string) => sideHit(raw, a) && sideHit(raw, b);

      let listTeamAId: number | null = null;
      let listTeamBId: number | null = null;
      let listMatchType: string | null = null;

      const applyListHit = (hit: { id: number; raw: Record<string, unknown> }) => {
        resolvedMatchId = String(hit.id);
        const toss = typeof hit.raw.toss === 'string' ? hit.raw.toss.trim() : '';
        if (toss) homeTossNote = toss;
        const a =
          (typeof hit.raw.team_a === 'string' && hit.raw.team_a.trim()) ||
          (typeof hit.raw.team_a_short === 'string' && hit.raw.team_a_short.trim()) ||
          null;
        const b =
          (typeof hit.raw.team_b === 'string' && hit.raw.team_b.trim()) ||
          (typeof hit.raw.team_b_short === 'string' && hit.raw.team_b_short.trim()) ||
          null;
        if (a && b) teams = [a, b];
        const aId = num(hit.raw.team_a_id ?? hit.raw.teamAId ?? hit.raw.team_a_ids);
        const bId = num(hit.raw.team_b_id ?? hit.raw.teamBId ?? hit.raw.team_b_ids);
        if (aId != null) listTeamAId = aId;
        if (bId != null) listTeamBId = bId;
        if (typeof hit.raw.match_type === 'string') listMatchType = hit.raw.match_type;
      };

      // Toss asks are usually pre-match — upcoming first, then live (if toss already done).
      if (!resolvedMatchId && team1 && team2) {
        for (const endpoint of ['upcomingMatches', 'liveMatchList', 'recentMatches'] as const) {
          try {
            const feed = await feeds.get(endpoint, {});
            const hit = (parseMatchList(feed.data)?.matches ?? []).find((m) => pairHit(m.raw, team1, team2));
            if (hit) {
              applyListHit(hit);
              break;
            }
          } catch {
            /* optional */
          }
        }
      }

      if (resolvedMatchId) {
        try {
          match = await matches.getMatch(resolvedMatchId);
          teams = [match.localTeam.name ?? 'Team A', match.visitorTeam.name ?? 'Team B'];
        } catch {
          match = null;
        }
        // Upcoming-only ids: not in live/DB — resolve from Latiyal lists by match_id.
        if (!match) {
          const want = Number(resolvedMatchId);
          for (const endpoint of ['upcomingMatches', 'liveMatchList', 'recentMatches'] as const) {
            try {
              const feed = await feeds.get(endpoint, {});
              const hit = (parseMatchList(feed.data)?.matches ?? []).find((m) => m.id === want);
              if (hit) {
                applyListHit(hit);
                break;
              }
            } catch {
              /* optional */
            }
          }
        }
      }

      // matchId failed/missing but chip named MIE या SW — resolve by team pair.
      if (!match && !teams.length && team1 && team2) {
        for (const endpoint of ['upcomingMatches', 'liveMatchList', 'recentMatches'] as const) {
          try {
            const feed = await feeds.get(endpoint, {});
            const hit = (parseMatchList(feed.data)?.matches ?? []).find((m) => pairHit(m.raw, team1, team2));
            if (hit) {
              applyListHit(hit);
              break;
            }
          } catch {
            /* optional */
          }
        }
      }

      if (homeTossNote) {
        const m =
          /^(.+?)\s+have won the toss/i.exec(homeTossNote) ||
          /^(.+?)\s+won the toss/i.exec(homeTossNote);
        const winner = m?.[1]?.trim() || null;
        if (winner) {
          const decision = /opted to bat|chose to bat|elected to bat/i.test(homeTossNote)
            ? 'bat'
            : /opted to bowl|chose to bowl|elected to field|opted to field/i.test(homeTossNote)
              ? 'bowl'
              : null;
          return {
            matchId: resolvedMatchId,
            matchTeams: teams.length ? teams : [team1, team2].filter(Boolean),
            available: true,
            kind: 'toss',
            tossComplete: true,
            tossWinner: winner,
            tossDecision: decision,
            teams: [],
            lean: winner,
            note: 'Toss already completed (from Latiyal list feed).',
            rawShape: 'list_toss',
          };
        }
      }

      const loadRecentTossStack = async (
        a: string,
        b: string,
      ): Promise<Array<{ fixture: string; tossText: string; tossWinner: string | null; date: string | null }>> => {
        try {
          const feed = await feeds.get('recentMatches', {});
          const rows = parseMatchList(feed.data)?.matches ?? [];
          const stack: Array<{ fixture: string; tossText: string; tossWinner: string | null; date: string | null }> = [];
          for (const row of rows) {
            if (!pairHit(row.raw, a, b)) continue;
            const tossText =
              (typeof row.raw.toss === 'string' && row.raw.toss.trim()) ||
              (typeof row.raw.note === 'string' && /toss/i.test(row.raw.note) ? row.raw.note.trim() : '') ||
              '';
            if (!tossText) continue;
            const parsed = parseTossText(tossText);
            const left =
              (typeof row.raw.team_a_short === 'string' && row.raw.team_a_short) ||
              (typeof row.raw.team_a === 'string' && row.raw.team_a) ||
              a;
            const right =
              (typeof row.raw.team_b_short === 'string' && row.raw.team_b_short) ||
              (typeof row.raw.team_b === 'string' && row.raw.team_b) ||
              b;
            stack.push({
              fixture: `${left} vs ${right}`,
              tossText,
              tossWinner: parsed.tossWinner,
              date:
                (typeof row.raw.date_wise === 'string' && row.raw.date_wise) ||
                (typeof row.raw.match_date === 'string' && row.raw.match_date) ||
                null,
            });
            if (stack.length >= 5) break;
          }
          return stack;
        } catch {
          return [];
        }
      };

      const sideA = teams[0] ?? team1 ?? null;
      const sideB = teams[1] ?? team2 ?? null;
      const matchTeams = [sideA, sideB].filter(Boolean) as string[];
      const history = opts.history ?? null;
      const histFormat = formatOf(listMatchType ?? match?.matchType ?? null);

      /** Cricsheet archive toss lean when Latiyal comparison/list has nothing. */
      const loadArchiveToss = async (a: string, b: string) => {
        if (!history) return null;
        const formats: Array<'T20' | 'ODI' | 'Test' | null> = [histFormat, 'T20', null];
        let meetings: Awaited<ReturnType<HistoryQueryService['tossMeetingsRecent']>> = [];
        for (const fmt of formats) {
          meetings = await history.tossMeetingsRecent(a, b, fmt, 5);
          if (meetings.length) break;
        }
        if (meetings.length > 0) {
          const counts = new Map<string, number>();
          for (const row of meetings) {
            if (!row.tossWinner) continue;
            counts.set(row.tossWinner, (counts.get(row.tossWinner) ?? 0) + 1);
          }
          let lean: string | null = null;
          let best = -1;
          for (const [name, n] of counts) {
            if (n > best) {
              best = n;
              lean = name;
            }
          }
          return {
            available: true as const,
            lean,
            recentTossStack: meetings.map((m) => ({
              fixture: m.fixture,
              tossText: m.tossWinner
                ? `${m.tossWinner} won the toss${m.tossDecision ? ` (${m.tossDecision})` : ''}`
                : m.fixture,
              tossWinner: m.tossWinner,
              date: m.date,
            })),
            note: `Toss pending — Cricsheet last ${meetings.length} meetings' toss results.`,
            rawShape: 'cricsheet_toss_h2h' as const,
          };
        }
        // No H2H meetings — each side's recent toss form vs anyone.
        const [formA, formB] = await Promise.all([
          history.teamRecentTossForm(a, histFormat ?? 'T20', 8),
          history.teamRecentTossForm(b, histFormat ?? 'T20', 8),
        ]);
        if (formA.tossSeen === 0 && formB.tossSeen === 0) {
          const again = await Promise.all([
            history.teamRecentTossForm(a, null, 8),
            history.teamRecentTossForm(b, null, 8),
          ]);
          formA.tossWins = again[0].tossWins;
          formA.tossSeen = again[0].tossSeen;
          formA.recent = again[0].recent;
          formA.team = again[0].team;
          formB.tossWins = again[1].tossWins;
          formB.tossSeen = again[1].tossSeen;
          formB.recent = again[1].recent;
          formB.team = again[1].team;
        }
        if (formA.tossSeen === 0 && formB.tossSeen === 0) return null;
        const rate = (f: { tossWins: number; tossSeen: number }) =>
          f.tossSeen > 0 ? f.tossWins / f.tossSeen : 0;
        const lean =
          rate(formA) === rate(formB)
            ? null
            : rate(formA) > rate(formB)
              ? formA.team
              : formB.team;
        return {
          available: true as const,
          lean,
          teams: [
            { team: formA.team, tossWins: formA.tossWins, tossWinPercent: formA.tossSeen ? Math.round((formA.tossWins / formA.tossSeen) * 1000) / 10 : null },
            { team: formB.team, tossWins: formB.tossWins, tossWinPercent: formB.tossSeen ? Math.round((formB.tossWins / formB.tossSeen) * 1000) / 10 : null },
          ],
          recentTossStack: [
            ...formA.recent.slice(0, 3).map((r) => ({
              fixture: `${formA.team} vs ${r.opponent}`,
              tossText: r.wonToss ? `${formA.team} won toss` : `${r.opponent} won toss`,
              tossWinner: r.wonToss ? formA.team : r.opponent,
              date: r.date,
            })),
            ...formB.recent.slice(0, 3).map((r) => ({
              fixture: `${formB.team} vs ${r.opponent}`,
              tossText: r.wonToss ? `${formB.team} won toss` : `${r.opponent} won toss`,
              tossWinner: r.wonToss ? formB.team : r.opponent,
              date: r.date,
            })),
          ],
          note: `Toss pending — no direct H2H toss archive; showing each side's recent toss form (Cricsheet).`,
          rawShape: 'cricsheet_toss_form' as const,
        };
      };

      // Upcoming fixtures often have no live/DB MatchDto — still answer from list + history.
      if (!match) {
        if (resolvedMatchId) {
          const stubTeams = matchTeams.length === 2 ? matchTeams : ['Team A', 'Team B'];
          const stub = {
            matchId: Number(resolvedMatchId) || 0,
            localTeam: {
              sportmonksId: listTeamAId,
              name: stubTeams[0]!,
              shortName: null,
              imageUrl: null,
            },
            visitorTeam: {
              sportmonksId: listTeamBId,
              name: stubTeams[1]!,
              shortName: null,
              imageUrl: null,
            },
            matchType: listMatchType,
            note: null,
          } as MatchDto;
          for (const endpoint of ['matchInfo', 'liveMatch'] as const) {
            try {
              const feed = await feeds.get(endpoint, { match_id: resolvedMatchId });
              const tossed = parseTossResult(feed.data, stub);
              if (tossed.tossComplete) {
                return {
                  matchId: resolvedMatchId,
                  matchTeams: stubTeams,
                  available: true,
                  kind: 'toss',
                  tossComplete: true,
                  tossWinner: tossed.tossWinner,
                  tossDecision: tossed.tossDecision,
                  teams: [],
                  lean: tossed.tossWinner,
                  note: 'Toss has already happened (from Latiyal match info / live feed).',
                  stale: feed.stale,
                  rawShape: endpoint,
                };
              }
            } catch {
              /* try next */
            }
          }
          if (listTeamAId != null && listTeamBId != null) {
            try {
              const feed = await feeds.get('tossComparisonByTeamId', {
                team_a_id: String(listTeamAId),
                team_b_id: String(listTeamBId),
                match_type: latiyalTeamMatchTypeParam(listMatchType),
              });
              const parsed = parseTossComparison(feed.data, stub);
              const recentTossStack = sideA && sideB ? await loadRecentTossStack(sideA, sideB) : [];
              if (parsed.available) {
                return {
                  matchId: resolvedMatchId,
                  matchTeams: stubTeams,
                  kind: 'toss',
                  tossComplete: false,
                  tossWinner: null,
                  tossDecision: null,
                  stale: feed.stale,
                  rawShape: 'tossComparisonByTeamId',
                  recentTossStack: recentTossStack.length ? recentTossStack : undefined,
                  ...parsed,
                };
              }
            } catch {
              /* fall through to stack */
            }
          }
        }
        if (sideA && sideB) {
          const recentTossStack = await loadRecentTossStack(sideA, sideB);
          if (recentTossStack.length > 0) {
            const counts = new Map<string, number>();
            for (const row of recentTossStack) {
              if (!row.tossWinner) continue;
              counts.set(row.tossWinner, (counts.get(row.tossWinner) ?? 0) + 1);
            }
            let lean: string | null = null;
            let best = -1;
            for (const [name, n] of counts) {
              if (n > best) {
                best = n;
                lean = name;
              }
            }
            return {
              matchId: resolvedMatchId,
              matchTeams: [sideA, sideB],
              available: true,
              kind: 'toss',
              tossComplete: false,
              tossWinner: null,
              tossDecision: null,
              teams: [],
              lean,
              recentTossStack,
              note: `Toss pending — last ${recentTossStack.length} meetings' toss results (upcoming fixture).`,
              rawShape: 'recent_toss_stack',
            };
          }
          const archive = await loadArchiveToss(sideA, sideB);
          if (archive) {
            return {
              matchId: resolvedMatchId,
              matchTeams: [sideA, sideB],
              kind: 'toss',
              tossComplete: false,
              tossWinner: null,
              tossDecision: null,
              ...archive,
            };
          }
          const lean = softCoinTossLean(sideA, sideB, resolvedMatchId ?? '');
          return {
            matchId: resolvedMatchId,
            matchTeams: [sideA, sideB],
            available: true,
            kind: 'toss',
            tossComplete: false,
            tossWinner: null,
            tossDecision: null,
            teams: [],
            lean,
            note: `टॉस अभी बाकी है (${sideA} vs ${sideB}). इतिहास नहीं मिला — सॉफ्ट रैंडम lean: ${lean} (सिक्का फ्लिप जैसा, गारंटी नहीं).`,
            rawShape: 'soft_coin_lean',
          };
        }
        return {
          matchId: resolvedMatchId,
          matchTeams: [team1, team2].filter(Boolean),
          available: false,
          kind: 'toss',
          tossComplete: false,
          tossWinner: null,
          tossDecision: null,
          teams: [],
          lean: null,
          note:
            team1 && team2
              ? `No live/upcoming match found for ${team1} vs ${team2} to read the toss.`
              : 'Match not found for toss.',
          rawShape: 'not_found',
        };
      }

      // 1) Already tossed? (structured feed, then match.note from live board)
      for (const endpoint of ['matchInfo', 'liveMatch'] as const) {
        try {
          const feed = await feeds.get(endpoint, { match_id: resolvedMatchId });
          const tossed = parseTossResult(feed.data, match);
          if (tossed.tossComplete) {
            return {
              matchId: resolvedMatchId,
              matchTeams: teams,
              available: true,
              kind: 'toss',
              tossComplete: true,
              tossWinner: tossed.tossWinner,
              tossDecision: tossed.tossDecision,
              teams: [],
              lean: tossed.tossWinner,
              note: 'Toss has already happened (from Latiyal match info / live feed).',
              stale: feed.stale,
              rawShape: endpoint,
            };
          }
        } catch {
          /* try next */
        }
      }
      const fromNote = parseTossText(match.note);
      if (fromNote.tossComplete) {
        return {
          matchId: resolvedMatchId,
          matchTeams: teams,
          available: true,
          kind: 'toss',
          tossComplete: true,
          tossWinner: fromNote.tossWinner,
          tossDecision: fromNote.tossDecision,
          teams: [],
          lean: fromNote.tossWinner,
          note: 'Toss has already happened (from live match note).',
          rawShape: 'match_note',
        };
      }

      const recentTossStack = await loadRecentTossStack(teams[0] ?? team1 ?? '', teams[1] ?? team2 ?? '');

      // 2) Historical toss comparison between the two teams
      const aId = match.localTeam.sportmonksId ?? listTeamAId;
      const bId = match.visitorTeam.sportmonksId ?? listTeamBId;
      if (aId == null || bId == null) {
        if (recentTossStack.length > 0) {
          return {
            matchId: resolvedMatchId,
            matchTeams: teams,
            available: true,
            kind: 'toss',
            tossComplete: false,
            tossWinner: null,
            tossDecision: null,
            teams: [],
            lean: recentTossStack.find((r) => r.tossWinner)?.tossWinner ?? null,
            recentTossStack,
            note: 'Team ids missing for toss comparison — showing recent toss results instead.',
            rawShape: 'recent_toss_stack',
          };
        }
        if (sideA && sideB) {
          const archive = await loadArchiveToss(sideA, sideB);
          if (archive) {
            return {
              matchId: resolvedMatchId,
              matchTeams: teams.length ? teams : [sideA, sideB],
              kind: 'toss',
              tossComplete: false,
              tossWinner: null,
              tossDecision: null,
              ...archive,
            };
          }
        }
        return {
          matchId: resolvedMatchId,
          matchTeams: teams,
          available: false,
          kind: 'toss',
          tossComplete: false,
          note: 'Cannot load toss comparison — team ids missing for this match.',
          teams: [],
          lean: null,
          rawShape: 'no_team_ids',
        };
      }
      try {
        const feed = await feeds.get('tossComparisonByTeamId', {
          team_a_id: String(aId),
          team_b_id: String(bId),
          match_type: latiyalTeamMatchTypeParam(match.matchType),
        });
        const parsed = parseTossComparison(feed.data, match);
        if (parsed.available) {
          return {
            matchId: resolvedMatchId,
            matchTeams: teams,
            kind: 'toss',
            tossComplete: false,
            tossWinner: null,
            tossDecision: null,
            stale: feed.stale,
            rawShape: 'tossComparisonByTeamId',
            recentTossStack: recentTossStack.length ? recentTossStack : undefined,
            ...parsed,
          };
        }
        // Comparison empty — fall back to last-5 toss stack from recent fixtures.
        if (recentTossStack.length > 0) {
          const counts = new Map<string, number>();
          for (const row of recentTossStack) {
            if (!row.tossWinner) continue;
            counts.set(row.tossWinner, (counts.get(row.tossWinner) ?? 0) + 1);
          }
          let lean: string | null = null;
          let best = -1;
          for (const [name, n] of counts) {
            if (n > best) {
              best = n;
              lean = name;
            }
          }
          return {
            matchId: resolvedMatchId,
            matchTeams: teams,
            available: true,
            kind: 'toss',
            tossComplete: false,
            tossWinner: null,
            tossDecision: null,
            teams: [],
            lean,
            recentTossStack,
            stale: feed.stale,
            note: `Toss comparison had no usable counts — last ${recentTossStack.length} meetings' toss results.`,
            rawShape: 'recent_toss_stack',
          };
        }
        if (sideA && sideB) {
          const archive = await loadArchiveToss(sideA, sideB);
          if (archive) {
            return {
              matchId: resolvedMatchId,
              matchTeams: teams,
              kind: 'toss',
              tossComplete: false,
              tossWinner: null,
              tossDecision: null,
              stale: feed.stale,
              ...archive,
            };
          }
        }
        return {
          matchId: resolvedMatchId,
          matchTeams: teams,
          kind: 'toss',
          tossComplete: false,
          tossWinner: null,
          tossDecision: null,
          stale: feed.stale,
          rawShape: 'tossComparisonByTeamId',
          ...parsed,
        };
      } catch {
        if (recentTossStack.length > 0) {
          return {
            matchId: resolvedMatchId,
            matchTeams: teams,
            available: true,
            kind: 'toss',
            tossComplete: false,
            tossWinner: null,
            tossDecision: null,
            teams: [],
            lean: recentTossStack.find((r) => r.tossWinner)?.tossWinner ?? null,
            recentTossStack,
            note: 'Toss comparison feed unavailable — showing recent toss results instead.',
            rawShape: 'recent_toss_stack',
          };
        }
        if (sideA && sideB) {
          const archive = await loadArchiveToss(sideA, sideB);
          if (archive) {
            return {
              matchId: resolvedMatchId,
              matchTeams: teams,
              kind: 'toss',
              tossComplete: false,
              tossWinner: null,
              tossDecision: null,
              ...archive,
            };
          }
        }
        return {
          matchId: resolvedMatchId,
          matchTeams: teams,
          available: false,
          kind: 'toss',
          tossComplete: false,
          teams: [],
          lean: null,
          note: 'Toss comparison feed is temporarily unavailable. Do not invent who will win the toss.',
          rawShape: 'unavailable',
        };
      }
    },
    label: ({ matchId, team1, team2 }) =>
      matchId ? `Toss outlook ${matchId}` : `Toss outlook ${team1 ?? '?'} vs ${team2 ?? '?'}`,
  };

  const projectScore: AiTool<{ matchId: string; teamHint?: string }> = {
    definition: {
      name: 'project_score',
      description:
        'Projected innings total / estimated target for the batting side (or a named team). Prefers Latiyal liveMatch projected_score ' +
        '(20-over / final prediction when the feed sends it), blended with current run-rate arithmetic, ' +
        'and when matchProbHistory / live fav% is present nudges the remaining runs with that win lean. ' +
        'If the named team has already finished their innings, return that actual total — not Cricsheet archive.',
      parameters: {
        type: 'object',
        properties: {
          matchId: { type: 'string', description: 'Numeric match id.' },
          teamHint: {
            type: 'string',
            description: 'Optional team alias (ind, nz, …) when the user names who will score the total.',
          },
        },
        required: ['matchId'],
        additionalProperties: false,
      },
    },
    parse: (raw) => {
      const matchId = parseMatchId(raw.matchId);
      if (!matchId) return 'matchId must be a numeric id';
      const teamHint =
        typeof raw.teamHint === 'string' && /^[a-z]{2,3}$/i.test(raw.teamHint.trim())
          ? raw.teamHint.trim().toLowerCase()
          : undefined;
      return { matchId, ...(teamHint ? { teamHint } : {}) };
    },
    run: async ({ matchId, teamHint }) => {
      const match = await matches.getMatch(matchId);
      const summary = summarizeMatch(match);
      const current = summary.current;
      const hinted = resolveTeamHint(match, teamHint);
      // Prefer live innings fields from summary when top-level match score/RR is briefly null.
      const score = num(match.score) ?? num(current?.score) ?? null;
      const overs = num(match.overs) ?? num(current?.overs) ?? null;
      const runRate = num(match.runRate) ?? num(current?.runRate) ?? null;
      const wickets = num(match.wickets) ?? num(current?.wickets) ?? null;
      let limit = oversLimitFor(match.matchType);
      // Unknown limited-overs strings still get a projection; Tests must NOT become fake 50-over chases.
      if (limit === null) {
        const fmt = formatOf(match.matchType);
        if (fmt === 'Test' || /test|5.?day|mdm|first.?class/i.test(match.matchType ?? '')) {
          limit = null;
        } else {
          limit = /t20|it20|t10/i.test(match.matchType ?? '') ? 20 : 50;
        }
      }

      // Named team already finished their limited-overs innings → actual total (live), not archive.
      if (hinted) {
        const completed = match.innings.find((inn) => inn.teamSportmonksId === hinted.sportmonksId);
        const completedOvers = completed ? num(completed.overs) : null;
        const completedScore = completed ? num(completed.score) : null;
        const completedWkts = completed ? num(completed.wickets) : null;
        const completedDone =
          completed != null &&
          completedScore != null &&
          ((limit != null && completedOvers != null && completedOvers >= limit - 0.05) ||
            (completedWkts != null && completedWkts >= 10) ||
            match.isFinished ||
            // Limited-overs only: once innings flipped, that side's total is final.
            (limit != null &&
              match.battingTeamSportmonksId != null &&
              match.battingTeamSportmonksId !== hinted.sportmonksId &&
              (match.currentInning ?? 0) >= 2));
        // Still showing as current batters but innings already at limit (common before innings flip).
        const liveDoneForHint =
          match.battingTeamSportmonksId === hinted.sportmonksId &&
          score != null &&
          overs != null &&
          ((limit != null && overs >= limit - 0.05) || (wickets != null && wickets >= 10));
        if ((completedDone && completedScore != null) || liveDoneForHint) {
          const actual = completedDone && completedScore != null ? completedScore : score!;
          const actualOvers = completedDone && completedOvers != null ? completedOvers : overs;
          const actualWkts = completedDone && completedWkts != null ? completedWkts : wickets;
          return {
            matchId,
            matchType: match.matchType,
            isLive: match.isLive,
            phase: 'completed_innings',
            chaseActive: false,
            team: hinted.name,
            teamHint: teamHint ?? null,
            available: true,
            projectedScore: actual,
            currentScore: actual,
            wickets: actualWkts,
            overs: actualOvers,
            runRate: null,
            target: match.target,
            estimatedFinalTotal: actual,
            estimatedChaseTargetIfFinishNearProjection: actual + 1,
            projectionMethod: 'actual_innings',
            note: `Actual innings total for ${hinted.name} (live match data, not Cricsheet archive).`,
          };
        }
      }

      const projection = projectInningsScore({
        team: hinted?.name ?? current?.battingTeam ?? teamName(match, match.battingTeamSportmonksId),
        score,
        overs,
        runRate,
        oversLimit: limit,
        wickets,
      });
      // Real chase only (published target). Test 2nd/3rd innings without target are not chases.
      const chasing = match.target != null && (match.currentInning ?? 0) >= 2;
      const crrProjected =
        projection.available && 'projectedScore' in projection ? Number(projection.projectedScore) : null;

      let latiyalProjected: number | null = null;
      let latiyalProjectedLow: number | null = null;
      let latiyalProjectedHigh: number | null = null;
      let usedWinProLine = false;
      let winProMarketSource: string | null = null;
      let nextBallsWindow: { balls: number; runs: number } | null = null;
      let latiyalSession: ReturnType<typeof parseLatiyalLiveProjections> | null = null;
      let liveWinTeams: Array<{ team: string; probabilityPercent: number }> = [];
      let liveFavourite: string | null = null;
      try {
        const live = await feeds.get('liveMatch', { match_id: matchId });
        const liveProj = parseLatiyalLiveProjections(live.data);
        latiyalSession = liveProj;

        // 1) Win Probability board "1st Inning Total Runs" / Lambi (222-224) — exact line, no CRR math.
        const inningsMarket = parseInningsTotalMarket(live.data, {
          oversLimit: limit,
          currentScore: score,
          crrProjected,
        });
        if (inningsMarket) {
          latiyalProjected = inningsMarket.mid;
          latiyalProjectedLow = inningsMarket.low;
          latiyalProjectedHigh = inningsMarket.high;
          usedWinProLine = true;
          winProMarketSource = inningsMarket.source;
        }

        // 2) Else projected_score tight rate band (never cur_rate_score / CRR).
        if (!usedWinProLine) {
          const atLimit = pickFinalProjectedRow(liveProj.projectedByOver, limit, score);
          const winPro = winProProjectedTotal(atLimit, crrProjected ?? atLimit?.mid ?? null);
          if (winPro) {
            latiyalProjected = winPro.mid;
            latiyalProjectedLow = winPro.low;
            latiyalProjectedHigh = winPro.high;
            usedWinProLine = true;
            winProMarketSource = 'projected_score_rates';
          } else if (limit != null && limit <= 20) {
            const last = liveProj.projectedByOver[liveProj.projectedByOver.length - 1] ?? null;
            const t20 = winProProjectedTotal(last, crrProjected ?? last?.mid ?? null);
            if (t20) {
              latiyalProjected = t20.mid;
              latiyalProjectedLow = t20.low;
              latiyalProjectedHigh = t20.high;
              usedWinProLine = true;
              winProMarketSource = 'projected_score_rates_t20';
            }
          }
        }

        const parsed = parseLiveMatchPrediction(live.data, match);
        if (latiyalProjected == null && parsed.projectedScore != null && parsed.projectedScore > 0) {
          const scoreNow = score ?? 0;
          const crr = crrProjected ?? scoreNow;
          if (parsed.projectedScore >= scoreNow + 10 && Math.abs(parsed.projectedScore - crr) > 3) {
            const band = tightenProjectedBand(parsed.projectedScore, null, null);
            latiyalProjected = band.mid;
            latiyalProjectedLow = band.low;
            latiyalProjectedHigh = band.high;
            usedWinProLine = true;
            winProMarketSource = 'liveMatch_scalar';
          }
        }
        liveWinTeams = parsed.teams ?? [];
        liveFavourite = parsed.favouriteTeam;
        // Session tip is for batting-first fancy markets — never attach during a chase.
        if (!chasing) {
          if (parsed.nextBallsWindow) nextBallsWindow = parsed.nextBallsWindow;
          else if (liveProj.nextBallsWindow) nextBallsWindow = liveProj.nextBallsWindow;
        }
      } catch {
        /* optional feed */
      }

      // Live win% (matchProbHistory) — use when projecting a 1st-innings target, not only RR.
      let battingWinPercent: number | null = null;
      let winProbSource: string | null = null;
      if (!chasing) {
        try {
          const feed = await feeds.get('matchProbHistory', { match_id: matchId });
          const parsed = parseMatchProbHistory(feed.data, match);
          if (parsed.available && parsed.teams.length > 0) {
            liveWinTeams = parsed.teams;
            winProbSource = 'matchProbHistory';
          }
        } catch {
          /* optional */
        }
        if (liveWinTeams.length === 0 && liveFavourite) {
          winProbSource = 'liveMatch_favourite';
        } else if (liveWinTeams.length > 0 && !winProbSource) {
          winProbSource = 'liveMatch_prediction';
        }
      }

      let projected = crrProjected;
      let method:
        | 'current_rr'
        | 'latiyal_projection'
        | 'blended_rr_and_winprob'
        | 'unavailable' = 'unavailable';
      // Win-pro line (cur_rate_2) as-is — no CRR blend. Else CRR, optionally nudged by win%.
      if (usedWinProLine && latiyalProjected != null) {
        projected = latiyalProjected;
        method = 'latiyal_projection';
      } else if (crrProjected != null && Number.isFinite(crrProjected)) {
        projected = crrProjected;
        method = 'current_rr';
      }

      const battingSide =
        (typeof projection.team === 'string' && projection.team) ||
        hinted?.name ||
        current?.battingTeam ||
        teamName(match, match.battingTeamSportmonksId);

      // Win% only when the win-pro projected line is missing.
      if (
        !chasing &&
        !usedWinProLine &&
        projected != null &&
        Number.isFinite(projected) &&
        (liveWinTeams.length > 0 || liveFavourite)
      ) {
        const blended = blendProjectedScoreWithWinProb({
          projectedScore: projected,
          currentScore: score,
          battingTeam: battingSide,
          winTeams: liveWinTeams,
          favouriteTeam: liveFavourite,
        });
        battingWinPercent = blended.battingWinPercent;
        if (blended.adjusted) {
          projected = blended.projectedScore;
          method = 'blended_rr_and_winprob';
        }
      } else if (!chasing && (liveWinTeams.length > 0 || liveFavourite)) {
        const blended = blendProjectedScoreWithWinProb({
          projectedScore: projected ?? score ?? 0,
          currentScore: score,
          battingTeam: battingSide,
          winTeams: liveWinTeams,
          favouriteTeam: liveFavourite,
        });
        battingWinPercent = blended.battingWinPercent;
      }

      // Tight display band only (224-226). Never echo wide scenario rates (205-260).
      let projectedLow: number | null = null;
      let projectedHigh: number | null = null;
      if (projected != null) {
        const band = usedWinProLine
          ? tightenProjectedBand(projected, latiyalProjectedLow, latiyalProjectedHigh)
          : tightenProjectedBand(projected, null, null);
        projectedLow = band.low;
        projectedHigh = band.high;
        projected = band.mid;
      }

      const methodNote =
        method === 'blended_rr_and_winprob'
          ? `${ESTIMATE_NOTE} CRR projection nudged with live batting win% (${battingWinPercent ?? '-'}%).`
          : method === 'latiyal_projection'
            ? `${ESTIMATE_NOTE} Same as Win Probability "1st Inning Total Runs" / Lambi line (${winProMarketSource ?? 'feed'}), not CRR.`
            : method === 'current_rr'
              ? projection.available && 'note' in projection
                ? String(projection.note)
                : ESTIMATE_NOTE
              : 'No projection available yet.';

      return {
        matchId,
        matchType: match.matchType,
        isLive: match.isLive,
        phase: chasing ? 'chase' : 'first_innings',
        chaseActive: chasing,
        // Official chase target only; never currentScore+1 during the 1st innings.
        target: chasing ? match.target : null,
        runsRequired: chasing ? match.runsRequired : null,
        ballsRemaining: chasing ? match.ballsRemaining : null,
        // If still batting first: estimated final total, and what the chase target *would be* if they finish near that.
        estimatedFinalTotal: !chasing && projected != null ? projected : null,
        estimatedChaseTargetIfFinishNearProjection:
          !chasing && projected != null && Number.isFinite(projected) ? projected + 1 : null,
        estimatedChaseTargetLow:
          !chasing && projectedLow != null ? projectedLow + 1 : null,
        estimatedChaseTargetHigh:
          !chasing && projectedHigh != null ? projectedHigh + 1 : null,
        ...projection,
        available: projected != null,
        projectedScore: projected,
        projectedLow,
        projectedHigh,
        crrProjectedScore: crrProjected,
        latiyalProjectedScore: latiyalProjected,
        latiyalProjectedLow,
        latiyalProjectedHigh,
        battingWinPercent,
        winProbSource,
        winProMarketSource,
        winTeams: liveWinTeams,
        latiyalSession: latiyalSession
          ? {
              overs: latiyalSession.sessionOvers,
              min: latiyalSession.sessionMin,
              max: latiyalSession.sessionMax,
              mid: latiyalSession.sessionMid,
            }
          : null,
        projectionMethod: method,
        nextBallsWindow,
        note: methodNote,
      };
    },
    label: ({ matchId }) => `Projected score ${matchId}`,
  };

  const getFirstOversScore: AiTool<{
    matchId: string | null;
    overs: number;
    teamHint?: string;
    team1?: string;
    team2?: string;
  }> = {
    definition: {
      name: 'get_first_overs_score',
      description:
        'PREDICT how many runs a side may score in the first N overs / powerplay ' +
        '("ind pahale 6 overs", "pehle 6 over me kitne run"). ' +
        'Blends Latiyal liveMatch projected_score/session (~72%) with live RR / recent overs (~28%) when both exist; ' +
        'always returns a ~4–6 run band (never a single point like 94-94). ' +
        'Not Cricsheet archive. If the named team has not started batting yet (next innings), say so — ' +
        'never reuse the other team\'s finished total as their first-N score. ' +
        'Pass matchId and/or team1+team2 / teamHint to resolve the live fixture.',
      parameters: {
        type: 'object',
        properties: {
          matchId: { type: 'string', description: 'Numeric match id (optional when team1+team2 or teamHint is set).' },
          overs: {
            type: 'integer',
            minimum: 1,
            maximum: 150,
            description:
              'First N overs (T20 powerplay=6, ODI powerplay=10, ODI 20–50, Test day milestones e.g. 90). Default 6.',
          },
          teamHint: {
            type: 'string',
            description: 'Optional team alias from the question (ind, nz, aus, sl …) when the user names a side.',
          },
          team1: { type: 'string', description: 'Optional first team to resolve the fixture.' },
          team2: { type: 'string', description: 'Optional second team to resolve the fixture.' },
        },
        additionalProperties: false,
      },
    },
    parse: (raw) => {
      const matchId =
        raw.matchId === undefined || raw.matchId === null || raw.matchId === ''
          ? null
          : parseMatchId(raw.matchId);
      if (raw.matchId != null && raw.matchId !== '' && !matchId) return 'matchId must be a numeric id';
      const overs = raw.overs === undefined ? 6 : parseIntInRange(raw.overs, 1, 150);
      if (overs === null) return 'overs must be an integer from 1 to 150';
      const teamHint =
        typeof raw.teamHint === 'string' && /^[a-z]{2,3}$/i.test(raw.teamHint.trim())
          ? raw.teamHint.trim().toLowerCase()
          : undefined;
      const team1 =
        typeof raw.team1 === 'string' && raw.team1.trim().length >= 2 ? raw.team1.trim() : undefined;
      const team2 =
        typeof raw.team2 === 'string' && raw.team2.trim().length >= 2 ? raw.team2.trim() : undefined;
      if (!matchId && !(team1 && team2) && !teamHint) {
        return 'matchId or team1+team2 or teamHint required';
      }
      return {
        matchId,
        overs,
        ...(teamHint ? { teamHint } : {}),
        ...(team1 ? { team1 } : {}),
        ...(team2 ? { team2 } : {}),
      };
    },
    run: async (args) => {
      const { overs, teamHint, team1, team2 } = args;
      let matchId = args.matchId;
      if (!matchId && team1 && team2) {
        try {
          const hit = await resolveFixturePair(feeds, team1, team2, { prefer: ['live', 'upcoming'] });
          if (hit) matchId = hit.matchId;
        } catch {
          /* optional */
        }
      }
      if (!matchId && teamHint) {
        try {
          const live = await matches.getLive();
          const hit = live.matches.find((m) => liveMatchFits(m, { team: teamHint }));
          if (hit) matchId = String(hit.matchId);
        } catch {
          /* optional */
        }
      }
      if (!matchId) {
        return {
          available: false,
          matchId: null,
          overs,
          note: 'Could not find a live/upcoming match for that team — open the match or name both sides.',
        };
      }
      const match = await matches.getMatch(matchId);
      const summary = summarizeMatch(match);
      // Coerce — Redis/JSON occasionally yields string scores; typeof === 'number' then fails.
      const scoreNum = num(match.score) ?? num(match.innings[match.innings.length - 1]?.score);
      const wicketsNum = num(match.wickets) ?? num(match.innings[match.innings.length - 1]?.wickets);
      // Prefer live overs; if feed says 0 ov with runs on the board, use current innings overs.
      let oversNum = num(match.overs);
      if ((oversNum == null || oversNum === 0) && (scoreNum ?? 0) > 0) {
        oversNum = num(match.innings[match.innings.length - 1]?.overs) ?? oversNum;
      }
      if ((oversNum == null || oversNum === 0) && (scoreNum ?? 0) > 0 && match.batsmen?.length) {
        const faced = match.batsmen.reduce((sum, b) => sum + (num(b.balls) ?? 0), 0);
        if (faced > 0) {
          oversNum = Math.floor(faced / 6) + (faced % 6) / 10;
        }
      }
      const ballsBowled = oversToBalls(oversNum ?? match.overs ?? 0) ?? (oversNum != null ? Math.floor(oversNum) * 6 : 0);
      const phaseBalls = overs * 6;
      const remainingBalls = Math.max(0, phaseBalls - ballsBowled);
      const remainingOvers = Math.round((remainingBalls / 6) * 100) / 100;
      const currentScore = scoreNum ?? 0;
      const formatLimit = oversLimitFor(match.matchType);
      const isTest = formatOf(match.matchType) === 'Test' || /test|5.?day|mdm/i.test(match.matchType ?? '');
      const hinted = resolveTeamHint(match, teamHint);
      const battingId = match.battingTeamSportmonksId;
      const team =
        hinted?.name ?? summary.current?.battingTeam ?? teamName(match, battingId);
      const askingOtherTeam =
        hinted != null && battingId != null && hinted.sportmonksId !== battingId;
      const currentPastAsk =
        ballsBowled >= phaseBalls || (oversNum != null && oversNum >= overs);
      // Do NOT treat Test 2nd/3rd innings as "first innings done" — that is the current batting phase.
      const firstInningsLikelyDone =
        (!isTest && ((match.currentInning ?? 0) >= 2 || match.target != null)) ||
        (formatLimit != null && oversNum != null && oversNum >= formatLimit - 0.05) ||
        (match.innings.length >= 1 && (match.isFinished || (askingOtherTeam && currentPastAsk)));
      // "ind pahale 6" while NZ have finished 50 overs → next-innings ask, not NZ's 293 as first-6.
      if (askingOtherTeam && (currentPastAsk || firstInningsLikelyDone)) {
        const firstInns = match.innings[0];
        const firstInnsScore = firstInns ? num(firstInns.score) : scoreNum;
        return {
          matchId,
          matchType: match.matchType,
          isLive: match.isLive,
          team,
          teamHint: teamHint ?? null,
          oversRequested: overs,
          currentScore: 0,
          currentOvers: 0,
          wickets: 0,
          phaseDone: false,
          phaseLabel: overs === powerplayOversFor(match.matchType) ? 'powerplay' : `first_${overs}_overs`,
          mode: 'upcoming_innings',
          available: true,
          runsSoFar: null,
          estimatedPhaseTotalMid: null,
          estimatedPhaseTotalLow: null,
          estimatedPhaseTotalHigh: null,
          rangeText: null,
          firstInningsScore: firstInnsScore,
          estimatedChaseTarget: firstInnsScore != null ? firstInnsScore + 1 : match.target,
          perOver: [],
          stale: false,
          note:
            `${team} have not started this first-${overs}-over phase yet (next innings / chase). ` +
            (firstInnsScore != null
              ? `Other innings total so far: ${firstInnsScore}. Target about ${firstInnsScore + 1}.`
              : 'Wait for their innings to begin for a live powerplay estimate.'),
        };
      }

      // Optional: actual overs so far (context only — prediction does not depend on this).
      // Latiyal docs: matchOverHistory is for live matches; finished innings often return empty.
      let overHistory: unknown = null;
      let stale = false;
      try {
        const feed = await feeds.get('matchOverHistory', { match_id: Number(matchId) });
        overHistory = feed.data;
        stale = feed.stale;
      } catch {
        /* optional */
      }
      const summed = sumFirstOversRuns(overHistory, overs);

      // Latiyal liveMatch: s_min/s_max/s_ovr + projected_score[] (authoritative when present).
      let liveProj = parseLatiyalLiveProjections(null);
      let nextBallsWindow: { balls: number; runs: number } | null = null;
      try {
        const live = await feeds.get('liveMatch', { match_id: Number(matchId) });
        liveProj = parseLatiyalLiveProjections(live.data);
        nextBallsWindow = liveProj.nextBallsWindow;
        stale = stale || live.stale;
      } catch {
        /* optional */
      }
      const latiyalProjected = liveProj.projectedFinal;
      // s_min/s_max are ONLY for the current session length (s_ovr).
      // Never reuse a 6-over powerplay session for "first 10 overs".
      const sessionMatchesAsk =
        liveProj.sessionMin != null &&
        liveProj.sessionMax != null &&
        liveProj.sessionOvers != null &&
        liveProj.sessionOvers === overs;
      const projRow = pickProjectedScoreRow(liveProj.projectedByOver, overs);
      // Session tip only when answering that same session (not when using a different over row).
      if (!sessionMatchesAsk) nextBallsWindow = null;

      const phaseDone =
        ballsBowled >= phaseBalls ||
        (oversNum != null && oversNum >= overs) ||
        summed.complete ||
        (summed.oversCounted >= overs && summed.available);

      let runsSoFar: number | null = summed.available && (summed.complete || summed.oversCounted >= overs) ? summed.runs : null;
      if (runsSoFar == null && summed.available && !phaseDone) runsSoFar = summed.runs;
      if (runsSoFar == null && scoreNum != null && !phaseDone) runsSoFar = scoreNum; // still inside phase

      // Finished first-N block → report actual (never fall through to "need live RR").
      if (phaseDone) {
        const formatLimit = oversLimitFor(match.matchType);
        // Prefer over history; then Latiyal projected_score row at that over; then full-innings score only if ask covers the innings.
        let actual: number | null = runsSoFar;
        let actualSource: 'over_history' | 'projected_score' | 'innings_total' | 'missing' = actual != null ? 'over_history' : 'missing';
        if (actual == null && projRow?.mid != null) {
          actual = projRow.mid;
          actualSource = 'projected_score';
        }
        if (actual == null && scoreNum != null && formatLimit != null && overs >= formatLimit) {
          actual = scoreNum;
          actualSource = 'innings_total';
        }
        // Exact first-N unknown (Latiyal often drops over history) — calculator from live RR / overs ratio.
        if (actual == null && scoreNum != null) {
          const curOv = oversNum ?? (ballsBowled > 0 ? ballsBowled / 6 : null);
          // Still essentially at the asked milestone (e.g. 89.4 of 90) → current score ± small band.
          if (curOv != null && curOv > 0 && Math.abs(curOv - overs) <= 1.01) {
            const band = ensureRunBand(scoreNum, scoreNum - 3, scoreNum + 4);
            return {
              matchId,
              matchType: match.matchType,
              isLive: match.isLive,
              team,
              oversRequested: overs,
              currentScore: scoreNum,
              currentOvers: oversNum ?? match.overs,
              wickets: wicketsNum ?? match.wickets,
              phaseDone: true,
              phaseLabel: overs === powerplayOversFor(match.matchType) ? 'powerplay' : `first_${overs}_overs`,
              mode: 'rr_at_milestone',
              available: true,
              runsSoFar: scoreNum,
              estimatedPhaseTotalMid: band.mid,
              estimatedPhaseTotalLow: band.low,
              estimatedPhaseTotalHigh: band.high,
              rangeText: `${band.low}-${band.high}`,
              projectionMethod: 'live_rr',
              perOver: summed.perOver,
              latiyalProjectedScore: latiyalProjected,
              stale,
              note: `Over-by-over history missing — using live score at ~${curOv} ov as first-${overs} estimate (RR calculator).`,
            };
          }
          // Past the milestone without history — scale score by overs ratio (same as RR × N).
          if (curOv != null && curOv > overs) {
            const mid = Math.round(scoreNum * (overs / curOv));
            const band = ensureRunBand(mid, mid - 4, mid + 4);
            return {
              matchId,
              matchType: match.matchType,
              isLive: match.isLive,
              team,
              oversRequested: overs,
              currentScore: scoreNum,
              currentOvers: oversNum ?? match.overs,
              wickets: wicketsNum ?? match.wickets,
              phaseDone: true,
              phaseLabel: overs === powerplayOversFor(match.matchType) ? 'powerplay' : `first_${overs}_overs`,
              mode: 'rr_scaled_split',
              available: true,
              runsSoFar: null,
              estimatedPhaseTotalMid: band.mid,
              estimatedPhaseTotalLow: band.low,
              estimatedPhaseTotalHigh: band.high,
              rangeText: `${band.low}-${band.high}`,
              projectionMethod: 'live_rr',
              perOver: summed.perOver,
              latiyalProjectedScore: latiyalProjected,
              stale,
              note: `No over-by-over history — estimated first ${overs} from live RR/score (${scoreNum} in ${curOv} ov → ~${band.mid} at ${overs}).`,
            };
          }
          return {
            matchId,
            matchType: match.matchType,
            isLive: match.isLive,
            team,
            oversRequested: overs,
            currentScore: scoreNum,
            currentOvers: oversNum ?? match.overs,
            wickets: wicketsNum ?? match.wickets,
            phaseDone: true,
            phaseLabel: overs === powerplayOversFor(match.matchType) ? 'powerplay' : `first_${overs}_overs`,
            mode: 'phase_complete_no_split',
            available: true,
            runsSoFar: null,
            estimatedPhaseTotalMid: null,
            estimatedPhaseTotalLow: null,
            estimatedPhaseTotalHigh: null,
            rangeText: null,
            perOver: summed.perOver,
            latiyalProjectedScore: latiyalProjected,
            latiyalSession: {
              overs: liveProj.sessionOvers,
              min: liveProj.sessionMin,
              max: liveProj.sessionMax,
              mid: liveProj.sessionMid,
            },
            nextBallsWindow,
            stale,
            note: `First ${overs} overs are complete, but over-by-over history was not available to isolate that exact total. Innings score: ${scoreNum}/${wicketsNum ?? '-'} in ${match.overs ?? oversNum} overs.`,
          };
        }
        return {
          matchId,
          matchType: match.matchType,
          isLive: match.isLive,
          team,
          oversRequested: overs,
          currentScore: scoreNum ?? match.score,
          currentOvers: oversNum ?? match.overs,
          wickets: wicketsNum ?? match.wickets,
          phaseDone: true,
          phaseLabel: overs === powerplayOversFor(match.matchType) ? 'powerplay' : `first_${overs}_overs`,
          mode: 'actual',
          available: actual != null,
          runsSoFar: actual,
          estimatedPhaseTotalMid: actual,
          estimatedPhaseTotalLow: actual,
          estimatedPhaseTotalHigh: actual,
          rangeText: actual != null ? String(actual) : null,
          perOver: summed.perOver,
          latiyalProjectedScore: latiyalProjected,
          latiyalSession: {
            overs: liveProj.sessionOvers,
            min: liveProj.sessionMin,
            max: liveProj.sessionMax,
            mid: liveProj.sessionMid,
          },
          nextBallsWindow,
          stale,
          note:
            actual != null
              ? actualSource === 'projected_score'
                ? `Approx. runs at ${overs} overs from Latiyal projected_score (over-by-over history missing).`
                : `Actual runs in the first ${overs} overs of this innings.`
              : 'Phase finished but total not available.',
        };
      }

      // Still in first-N → Latiyal session / projected_score (~72%) blended with live RR (~28%).
      // Never leave low===high (e.g. 94-94); ensure ~4–6 run band.
      let mid: number | null = null;
      let low: number | null = null;
      let high: number | null = null;
      let method:
        | 'latiyal_session'
        | 'latiyal_projected_score'
        | 'blended_latiyal_and_rr'
        | 'live_rr'
        | 'unavailable' = 'unavailable';

      const oversAhead = remainingOvers > 0 ? remainingOvers : overs;
      const { signals } = await collectNextOversSignals(match, feeds, matchId, opts);
      const rrEstimate =
        signals.length > 0
          ? blendNextOversEstimate({
              team,
              score: match.score,
              overs: match.overs,
              oversAhead,
              signals,
            })
          : projectNextOvers({
              team,
              score: match.score,
              overs: match.overs,
              runRate: match.runRate,
              oversAhead,
            });
      const rrBand =
        rrEstimate.available && 'estimatedRunsMid' in rrEstimate
          ? {
              mid: Math.round(currentScore + Number(rrEstimate.estimatedRunsMid)),
              low: Math.round(currentScore + Number(rrEstimate.estimatedRunsLow)),
              high: Math.round(currentScore + Number(rrEstimate.estimatedRunsHigh)),
            }
          : null;

      if (sessionMatchesAsk && liveProj.sessionMin != null && liveProj.sessionMax != null) {
        const latiyalBand = ensureRunBand(
          liveProj.sessionMid ?? (liveProj.sessionMin + liveProj.sessionMax) / 2,
          liveProj.sessionMin,
          liveProj.sessionMax,
        );
        if (rrBand) {
          const blended = blendLatiyalWithLiveRr(latiyalBand, rrBand);
          mid = blended.mid;
          low = blended.low;
          high = blended.high;
          method = 'blended_latiyal_and_rr';
        } else {
          mid = latiyalBand.mid;
          low = latiyalBand.low;
          high = latiyalBand.high;
          method = 'latiyal_session';
        }
      } else if (projRow) {
        const latiyalBand = ensureRunBand(projRow.mid, projRow.low, projRow.high);
        if (rrBand) {
          const blended = blendLatiyalWithLiveRr(latiyalBand, rrBand);
          mid = blended.mid;
          low = blended.low;
          high = blended.high;
          method = 'blended_latiyal_and_rr';
        } else {
          mid = latiyalBand.mid;
          low = latiyalBand.low;
          high = latiyalBand.high;
          method = 'latiyal_projected_score';
        }
      } else if (rrBand) {
        const band = ensureRunBand(rrBand.mid, rrBand.low, rrBand.high);
        mid = band.mid;
        low = band.low;
        high = band.high;
        method = 'live_rr';
      }

      // Prediction failed but we still know the live score — never leave the user with only "need RR".
      if (mid == null && scoreNum != null) {
        return {
          matchId,
          matchType: match.matchType,
          isLive: match.isLive,
          team,
          oversRequested: overs,
          currentScore: scoreNum,
          currentOvers: oversNum ?? match.overs,
          wickets: wicketsNum ?? match.wickets,
          phaseDone: false,
          phaseLabel: overs === powerplayOversFor(match.matchType) ? 'powerplay' : `first_${overs}_overs`,
          mode: 'in_progress_no_estimate',
          available: true,
          runsSoFar: runsSoFar ?? scoreNum,
          remainingBallsInPhase: remainingBalls,
          remainingOvers,
          estimatedPhaseTotalMid: null,
          estimatedPhaseTotalLow: null,
          estimatedPhaseTotalHigh: null,
          rangeText: null,
          projectionMethod: 'unavailable',
          perOver: summed.perOver,
          latiyalProjectedScore: latiyalProjected,
          latiyalSession: {
            overs: liveProj.sessionOvers,
            min: liveProj.sessionMin,
            max: liveProj.sessionMax,
            mid: liveProj.sessionMid,
            runsSoFar: liveProj.sessionRunsSoFar,
            ballsSoFar: liveProj.sessionBallsSoFar,
            inPowerplay: liveProj.inPowerplay,
          },
          nextBallsWindow,
          stale,
          note: `First ${overs} overs not finished yet. Live score ${scoreNum}/${wicketsNum ?? '-'} in ${match.overs ?? oversNum} overs — projection fields unavailable.`,
        };
      }

      return {
        matchId,
        matchType: match.matchType,
        isLive: match.isLive,
        team,
        oversRequested: overs,
        currentScore: scoreNum ?? match.score,
        currentOvers: oversNum ?? match.overs,
        wickets: wicketsNum ?? match.wickets,
        phaseDone: false,
        phaseLabel: overs === powerplayOversFor(match.matchType) ? 'powerplay' : `first_${overs}_overs`,
        mode: 'prediction',
        available: mid != null,
        runsSoFar: runsSoFar ?? liveProj.sessionRunsSoFar,
        remainingBallsInPhase: remainingBalls,
        remainingOvers,
        estimatedPhaseTotalMid: mid,
        estimatedPhaseTotalLow: low,
        estimatedPhaseTotalHigh: high,
        rangeText: low != null && high != null ? `${low}-${high}` : null,
        projectionMethod: method,
        perOver: summed.perOver,
        latiyalProjectedScore: latiyalProjected,
        latiyalSession: {
          overs: liveProj.sessionOvers,
          min: liveProj.sessionMin,
          max: liveProj.sessionMax,
          mid: liveProj.sessionMid,
          runsSoFar: liveProj.sessionRunsSoFar,
          ballsSoFar: liveProj.sessionBallsSoFar,
          inPowerplay: liveProj.inPowerplay,
        },
        nextBallsWindow,
        stale,
        note:
          mid != null
            ? method === 'blended_latiyal_and_rr'
              ? `${ESTIMATE_NOTE} ~72% Latiyal projected_score/session + ~28% live RR (band widened ~4–6 runs).`
              : method === 'latiyal_session'
                ? `${ESTIMATE_NOTE} From Latiyal liveMatch session market (s_min–s_max for ${liveProj.sessionOvers ?? overs} overs); band widened if needed.`
                : method === 'latiyal_projected_score'
                  ? `${ESTIMATE_NOTE} From Latiyal liveMatch projected_score row; band widened if needed.`
                  : `${ESTIMATE_NOTE} Latiyal session/projected fields missing — fallback live RR only.`
            : 'Need Latiyal s_min/s_max or live RR to estimate powerplay runs.',
      };
    },
    label: ({ matchId, overs }) => `First ${overs} overs ${matchId}`,
  };

  const projectNextOversTool: AiTool<{ matchId: string; overs: number; balls?: number }> = {
    definition: {
      name: 'project_next_overs',
      description:
        'Estimate how many runs the batting side may score in the next N overs OR next N balls ' +
        '(e.g. "next 6 overs", "next 14 balls"). Blends live RR, recent overs, and archive signals when mapped. ' +
        'If Latiyal sends a next-balls session market, include it as context. Estimate only.',
      parameters: {
        type: 'object',
        properties: {
          matchId: { type: 'string', description: 'Numeric match id.' },
          overs: { type: 'number', minimum: 0.1, maximum: 20, description: 'Upcoming overs to estimate (default 6).' },
          balls: {
            type: 'integer',
            minimum: 1,
            maximum: 120,
            description: 'Optional: upcoming balls instead of overs (e.g. 14). Converted to overs/6.',
          },
        },
        required: ['matchId'],
        additionalProperties: false,
      },
    },
    parse: (raw) => {
      const matchId = parseMatchId(raw.matchId);
      if (!matchId) return 'matchId must be a numeric id';
      const balls = raw.balls === undefined ? undefined : parseIntInRange(raw.balls, 1, 120);
      if (raw.balls !== undefined && balls === null) return 'balls must be an integer from 1 to 120';
      let overs: number;
      if (balls != null) {
        overs = Math.round((balls / 6) * 100) / 100;
      } else if (raw.overs === undefined) {
        overs = 6;
      } else {
        const n = typeof raw.overs === 'number' ? raw.overs : Number(raw.overs);
        if (!Number.isFinite(n) || n < 0.1 || n > 20) return 'overs must be between 0.1 and 20';
        overs = Math.round(n * 100) / 100;
      }
      return { matchId, overs, ...(balls != null ? { balls } : {}) };
    },
    run: async ({ matchId, overs, balls }) => {
      const match = await matches.getMatch(matchId);
      const summary = summarizeMatch(match);
      const team = summary.current?.battingTeam ?? teamName(match, match.battingTeamSportmonksId);
      const { signals, context } = await collectNextOversSignals(match, feeds, matchId, opts);
      const latiyalWindow = (context.latiyalLivePrediction as { nextBallsWindow?: { balls: number; runs: number } } | undefined)
        ?.nextBallsWindow;
      const estimate =
        signals.length > 0
          ? blendNextOversEstimate({
              team,
              score: match.score,
              overs: match.overs,
              oversAhead: overs,
              signals,
            })
          : projectNextOvers({
              team,
              score: match.score,
              overs: match.overs,
              runRate: match.runRate,
              oversAhead: overs,
            });
      return {
        matchId,
        matchType: match.matchType,
        isLive: match.isLive,
        ballsAhead: balls ?? null,
        latiyalNextBallsWindow: latiyalWindow ?? null,
        ...estimate,
        context,
      };
    },
    label: ({ matchId, overs, balls }) =>
      balls != null ? `Next ${balls} balls ${matchId}` : `Next ${overs} overs ${matchId}`,
  };

  const getPitchConditions: AiTool<{
    matchId: string | null;
    league: string | null;
    team: string | null;
    includeTeams: boolean;
  }> = {
    definition: {
      name: 'get_pitch_conditions',
      description:
        'Pitch / ground / weather conditions for today\'s match, plus which side the venue historically favours ' +
        '(bat first vs chase) from Latiyal matchInfo, venuesDetail and venueScoringPattern. ' +
        'Use for "pitch condition", "is pitch good for batting", "weather for today\'s match". Not city weather outside cricket.',
      parameters: {
        type: 'object',
        properties: {
          matchId: { type: 'string', description: 'Optional numeric match id; uses a live match when omitted.' },
          league: { type: 'string', description: 'Optional league (e.g. "Big Bash") to pick the live match.' },
          team: { type: 'string', description: 'Optional team name/code to pick the live match.' },
          includeTeams: {
            type: 'boolean',
            description: 'Also return the Playing XI / squads (use for "ground and team info").',
          },
        },
        additionalProperties: false,
      },
    },
    parse: (raw) => {
      const shortText = (v: unknown): string | null =>
        typeof v === 'string' && v.trim().length >= 2 && v.trim().length <= 40 ? v.trim() : null;
      const league = shortText(raw.league);
      const team = shortText(raw.team);
      const includeTeams = raw.includeTeams === true;
      if (raw.matchId === undefined || raw.matchId === null || raw.matchId === '') {
        return { matchId: null, league, team, includeTeams };
      }
      const matchId = parseMatchId(raw.matchId);
      return matchId ? { matchId, league, team, includeTeams } : 'matchId must be a numeric id';
    },
    run: async ({ matchId, league, team, includeTeams }) => {
      let resolved = matchId;
      if (!resolved) {
        try {
          const live = await matches.getLive();
          const fit = live.matches.filter((m) => liveMatchFits(m, { league, team }));
          const first = fit[0] ?? (league || team ? undefined : live.matches[0]);
          if (first) resolved = String(first.matchId);
        } catch {
          /* optional */
        }
      }
      if (!resolved) {
        return {
          available: false,
          matchId: null,
          note: 'Open a match (or wait for a live fixture) to read pitch/venue conditions.',
        };
      }

      const match = await matches.getMatch(resolved);
      const teamA = match.localTeam.name ?? match.localTeam.shortName ?? 'Team A';
      const teamB = match.visitorTeam.name ?? match.visitorTeam.shortName ?? 'Team B';
      let venueId: number | null = null;
      let pitchText: string | null = null;
      let weatherText: string | null = null;
      let venueName = match.venue?.name ?? null;
      let city = match.venue?.city ?? null;
      let matchTypeParam = latiyalTeamMatchTypeParam(match.matchType);
      let stale = false;
      const feedNotes: string[] = [];

      for (const endpoint of ['matchInfo', 'liveMatch'] as const) {
        try {
          const feed = await feeds.get(endpoint, { match_id: Number(resolved) });
          stale = stale || feed.stale;
          const parsed = parsePitchFeed(feed.data);
          venueId = venueId ?? parsed.venueId;
          pitchText = pitchText ?? parsed.pitchText;
          weatherText = weatherText ?? parsed.weatherText;
          venueName = venueName ?? parsed.venueName;
          city = city ?? parsed.city;
          if (parsed.matchTypeParam && /^\d+$/.test(parsed.matchTypeParam)) {
            matchTypeParam = parsed.matchTypeParam;
          }
        } catch (e) {
          feedNotes.push(`${endpoint}: ${e instanceof Error ? e.message : 'unavailable'}`);
        }
      }

      let venueDetail: Record<string, unknown> | null = null;
      if (venueId != null) {
        try {
          const feed = await feeds.get('venuesDetail', { venue_id: venueId });
          stale = stale || feed.stale;
          const parsed = parsePitchFeed(feed.data);
          pitchText = pitchText ?? parsed.pitchText;
          weatherText = weatherText ?? parsed.weatherText;
          venueName = venueName ?? parsed.venueName;
          city = city ?? parsed.city;
          venueDetail = asRecord(feed.data);
        } catch (e) {
          feedNotes.push(`venuesDetail: ${e instanceof Error ? e.message : 'unavailable'}`);
        }
      }

      let scoring = parseVenueScoringPattern(null);
      if (venueId != null) {
        try {
          const feed = await feeds.get('venueScoringPattern', {
            venue_id: venueId,
            match_type: matchTypeParam,
          });
          stale = stale || feed.stale;
          scoring = parseVenueScoringPattern(feed.data);
        } catch (e) {
          feedNotes.push(`venueScoringPattern: ${e instanceof Error ? e.message : 'unavailable'}`);
        }
      }

      // Archive venue win-split when Latiyal pattern is thin.
      if ((!scoring.available || scoring.lean == null) && opts.history && opts.identity && venueName) {
        try {
          let ids = await opts.identity.confirmedVenuesFor(venueName, city);
          if (ids.length === 0) ids = await opts.history.venuesByName(venueName, city);
          if (ids.length > 0) {
            const stats = await opts.history.venueStats(ids, formatOf(match.matchType));
            const formats = (stats as { formats?: Array<Record<string, unknown>> }).formats ?? [];
            const row = formats[0];
            if (row) {
              const bf = num(row.batFirstWins);
              const ch = num(row.chasingWins);
              const avg = num(row.averageFirstInningsScore);
              const m = num(row.matches);
              let lean: 'bat_first' | 'chase' | 'even' | null = null;
              if (bf != null && ch != null) {
                lean = bf === ch ? 'even' : bf > ch ? 'bat_first' : 'chase';
              }
              scoring = {
                available: true,
                matches: m,
                averageFirstInningsScore: avg,
                batFirstWins: bf,
                chasingWins: ch,
                highestTotal: num(row.highestTotal),
                lowestTotal: num(row.lowestAllOutTotal),
                lean,
                note: ESTIMATE_NOTE + ' Blended with Cricsheet venue archive when Latiyal pattern was thin.',
              };
            }
          }
        } catch {
          /* optional archive */
        }
      }

      let tossWinner: string | null = null;
      let tossDecision: string | null = null;
      for (const endpoint of ['matchInfo', 'liveMatch'] as const) {
        try {
          const feed = await feeds.get(endpoint, { match_id: Number(resolved) });
          const tossed = parseTossResult(feed.data, match);
          if (tossed.tossComplete) {
            tossWinner = tossed.tossWinner;
            tossDecision = tossed.tossDecision;
            break;
          }
        } catch {
          /* optional */
        }
      }

      const advantage = pitchTeamAdvantage({
        lean: scoring.lean,
        teamA,
        teamB,
        tossWinner,
        tossDecision,
      });

      let teamsInfo: Array<{ team: string; source: 'playing_xi' | 'squad'; players: string[] }> | null = null;
      if (includeTeams) {
        const readPlayers = async (endpoint: 'playingXiByMatchId' | 'squadsByMatchId') => {
          try {
            const feed = await feeds.get(endpoint, { match_id: Number(resolved) });
            return parseFantasyPlayerFeed(feed.data);
          } catch {
            return [];
          }
        };
        let source: 'playing_xi' | 'squad' = 'playing_xi';
        let players = await readPlayers('playingXiByMatchId');
        if (players.length === 0) {
          source = 'squad';
          players = await readPlayers('squadsByMatchId');
        }
        const byTeam = new Map<string, string[]>();
        for (const p of players) {
          const key = p.team ?? 'Team';
          byTeam.set(key, [...(byTeam.get(key) ?? []), p.name]);
        }
        teamsInfo = [...byTeam.entries()].map(([t, names]) => ({
          team: t === 'Team' && byTeam.size === 1 ? `${teamA} / ${teamB}` : t,
          source,
          players: names.slice(0, 15),
        }));
      }

      const available = Boolean(pitchText || weatherText || scoring.available || venueName);
      return {
        available,
        matchId: resolved,
        teamsInfo,
        teams: [teamA, teamB],
        venue: { id: venueId, name: venueName, city },
        matchType: match.matchType,
        pitchText,
        weatherText,
        scoringPattern: scoring,
        toss: { winner: tossWinner, decision: tossDecision },
        advantage,
        note: available
          ? ESTIMATE_NOTE + ' Pitch/venue lean from Latiyal (plus archive when needed); not a guaranteed match outcome.'
          : 'Pitch report / venue scoring pattern not published for this match yet.',
        stale,
        feedNotes,
        venueDetailKeys: venueDetail ? Object.keys(venueDetail).slice(0, 20) : [],
      };
    },
    label: ({ matchId, includeTeams }) =>
      (matchId ? `Pitch conditions ${matchId}` : 'Pitch conditions') + (includeTeams ? ' + teams' : ''),
  };

  return [
    getWinProbability,
    getTossPrediction,
    projectScore,
    getFirstOversScore,
    projectNextOversTool,
    getPitchConditions,
  ] as AiTool[];
}
