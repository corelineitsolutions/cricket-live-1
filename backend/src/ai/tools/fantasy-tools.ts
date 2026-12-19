import type { FeedsService } from '../../feeds/feeds.service';
import type { HistoryFormat, HistoryQueryService } from '../../history/history-query.service';
import { asRecord, parseMatchList } from '../../latiyal/latiyal.validation';
import type { MatchesService } from '../../matches/matches.service';
import { AiTool, parseMatchId } from './ai-tool.types';
import { expandTeamAlias, resolveFixturePair } from './live-tools';

const ESTIMATE_NOTE =
  'Estimate / suggestion only — not official Dream11 tips or betting advice. Prefer confirmed Playing XI when published.';

type FantasyPlayer = { name: string; role?: string | null; team?: string | null };

function cleanName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  return t ? t : null;
}

function sideMatches(raw: Record<string, unknown>, team: string): boolean {
  const aliases = expandTeamAlias(team);
  const names = [raw.team_a, raw.team_b, raw.team_a_short, raw.team_b_short]
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.toLowerCase());
  return aliases.some((alias) => names.some((h) => h === alias || h.includes(alias)));
}

function pairMatches(raw: Record<string, unknown>, team1: string, team2: string): boolean {
  return sideMatches(raw, team1) && sideMatches(raw, team2);
}

const ILT_BLOB =
  /ilt\s*20|ilt20|\bilt\b|international\s+league|mi\s*emirates|sharjah\s+warrior|dubai\s+capitals|desert\s+vipers|gulf\s+giants|abu\s+dhabi\s+knight|mie\b|\bsw\b|\bdcp\b|\bdv\b|\bgg\b|\badkr\b/i;

function looksLikeIltFixture(raw: Record<string, unknown>): boolean {
  const blob = [
    raw.series,
    raw.series_name,
    raw.league,
    raw.league_name,
    raw.tournament,
    raw.match_type,
    raw.team_a,
    raw.team_b,
    raw.team_a_short,
    raw.team_b_short,
  ]
    .filter((v): v is string => typeof v === 'string')
    .join(' ');
  return ILT_BLOB.test(blob);
}

function teamLabel(raw: Record<string, unknown>, side: 'a' | 'b'): string {
  const name = raw[`team_${side}`];
  const short = raw[`team_${side}_short`];
  if (typeof name === 'string' && name.trim()) return name.trim();
  if (typeof short === 'string' && short.trim()) return short.trim();
  return side === 'a' ? 'Team A' : 'Team B';
}

/** Parse Latiyal playingXi / squads payloads into named players (best-effort). */
export function parseFantasyPlayerFeed(data: unknown): FantasyPlayer[] {
  const out: FantasyPlayer[] = [];
  const seen = new Set<string>();
  const push = (name: string | null, role?: string | null, team?: string | null) => {
    if (!name) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ name, role: role ?? null, team: team ?? null });
  };

  const walk = (node: unknown, teamHint: string | null) => {
    if (node == null) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, teamHint);
      return;
    }
    const row = asRecord(node);
    if (!row) return;
    const team =
      cleanName(row.team_name ?? row.team ?? row.teamName ?? row.short_name) ?? teamHint;
    const name = cleanName(
      row.name ?? row.player_name ?? row.playerName ?? row.player ?? row.full_name ?? row.fullname,
    );
    const role = cleanName(row.role ?? row.play_role ?? row.player_role ?? row.type);
    if (name) push(name, role, team);
    for (const key of Object.keys(row)) {
      const v = row[key];
      if (Array.isArray(v) || asRecord(v)) walk(v, team);
    }
  };

  walk(data, null);
  return out;
}

/** Rank live scorecard / crease players into a fantasy lean XI. */
export function buildXiFromLiveForm(input: {
  teamA: string;
  teamB: string;
  batsmen: Array<{ name: string; runs: number; team?: string | null }>;
  bowlers: Array<{ name: string; wickets: number; team?: string | null }>;
}): {
  xi: Array<{ name: string; team: string; reason: string }>;
  captain: string | null;
  viceCaptain: string | null;
} {
  const picks: Array<{ name: string; team: string; reason: string; score: number }> = [];
  const used = new Set<string>();
  const add = (name: string, team: string, reason: string, score: number) => {
    const key = name.toLowerCase();
    if (!name || used.has(key)) return;
    used.add(key);
    picks.push({ name, team, reason, score });
  };
  for (const p of [...input.batsmen].sort((x, y) => y.runs - x.runs)) {
    add(p.name, p.team || input.teamA, `live batting (~${p.runs} runs)`, p.runs + 50);
  }
  for (const p of [...input.bowlers].sort((x, y) => y.wickets - x.wickets)) {
    add(p.name, p.team || input.teamB, `live bowling (~${p.wickets} wkts)`, p.wickets * 25 + 20);
  }
  const xi = picks.slice(0, 11).map(({ name, team, reason }) => ({ name, team, reason }));
  return { xi, captain: xi[0]?.name ?? null, viceCaptain: xi[1]?.name ?? null };
}

const SPIN_NAME =
  /ashwin|jadeja|kuldeep|chahal|zampa|rashid|narine|hasaranga|mendis|bishnoi|axar|santner|swepson|lyon|murphy|tahir|ajib|danish|spin|left.?arm.?ortho|leg.?spin|off.?spin/i;
const PACE_NAME =
  /bumrah|starc|boult|rabada|archer|nortje|shami|siraj|hazlewood|cummins|jordan|holder|shaheen|nasseem|pace|fast|seam|inswinger/i;

/** Infer spin vs pace lean from Latiyal pitch/venue text. */
export function pitchBowlingLean(pitchText: string | null | undefined): 'spin' | 'pace' | 'unknown' {
  const t = (pitchText ?? '').toLowerCase();
  if (!t.trim()) return 'unknown';
  const spinHit = /spin|spinner|turning|turn\b|slow\s*track|dusty|grip|खुराक|स्पिन/.test(t);
  const paceHit = /pace|fast|seam|bounc|green|hard\s*track|carry|पेस|सीम/.test(t);
  if (spinHit && !paceHit) return 'spin';
  if (paceHit && !spinHit) return 'pace';
  if (spinHit && paceHit) return /assist(?:s|ing)?\s+spin|spin[- ]friendly|spinners?\s+will/.test(t) ? 'spin' : 'unknown';
  return 'unknown';
}

function walkPitchBlob(node: unknown, depth = 0): string | null {
  if (depth > 8 || node == null) return null;
  if (typeof node === 'string') {
    const t = node.trim();
    return t.length >= 12 && /pitch|spin|pace|seam|bounc|turn|track|wicket|surface/i.test(t) ? t : null;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = walkPitchBlob(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof node !== 'object') return null;
  const row = node as Record<string, unknown>;
  for (const key of ['pitch_report', 'pitchReport', 'pitch', 'pitch_condition', 'pitchCondition', 'surface', 'wicket']) {
    const hit = walkPitchBlob(row[key], depth + 1);
    if (hit) return hit;
  }
  for (const v of Object.values(row)) {
    const hit = walkPitchBlob(v, depth + 1);
    if (hit) return hit;
  }
  return null;
}

type SeriesStatLeader = { name: string; team: string | null; value: number; valueText: string };

function numLoose(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const n = Number(value.trim().replace(/[*,]/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function textLoose(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** Flatten Latiyal seriesStatsBySeriesId rows (Most Runs / Highest Score / Wickets / Avg). */
export function parseSeriesStatLeaders(
  data: unknown,
  valueKeys: string[],
): SeriesStatLeader[] {
  const out: SeriesStatLeader[] = [];
  const seen = new Set<string>();
  const walk = (node: unknown) => {
    if (node == null) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const row = asRecord(node);
    if (!row) return;
    const name = textLoose(row.player ?? row.player_name ?? row.name ?? row.batsman ?? row.bowler);
    if (name) {
      let value: number | null = null;
      let valueText: string | null = null;
      for (const key of valueKeys) {
        const raw = row[key];
        const n = numLoose(raw);
        if (n != null) {
          value = n;
          valueText = textLoose(raw) ?? String(n);
          break;
        }
      }
      if (value != null) {
        const key = name.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            name,
            team: textLoose(row.team ?? row.team_name ?? row.country ?? row.team_short),
            value,
            valueText: valueText ?? String(value),
          });
        }
        return;
      }
    }
    for (const v of Object.values(row)) {
      if (v && typeof v === 'object') walk(v);
    }
  };
  walk(data);
  return out.sort((a, b) => b.value - a.value);
}

async function resolveSeriesRef(
  feeds: FeedsService,
  matches: MatchesService,
  matchId: string | null,
): Promise<{ seriesId: number; seriesName: string | null } | null> {
  if (!matchId) return null;
  try {
    const match = await matches.getMatch(matchId);
    if (match.league?.sportmonksId) {
      return { seriesId: match.league.sportmonksId, seriesName: match.league.name };
    }
  } catch {
    /* optional */
  }
  const mid = Number(matchId);
  if (!Number.isInteger(mid) || mid <= 0) return null;
  for (const endpoint of ['matchInfo', 'liveMatch'] as const) {
    try {
      const feed = await feeds.get(endpoint, { match_id: String(mid) });
      const root = asRecord(feed.data);
      const nested = asRecord(root?.match_info) ?? asRecord(root?.matchInfo) ?? root;
      const id = numLoose(nested?.series_id ?? nested?.seriesId ?? root?.series_id);
      if (id != null && id > 0) {
        return {
          seriesId: id,
          seriesName: textLoose(nested?.series ?? nested?.series_name ?? root?.series),
        };
      }
    } catch {
      /* optional */
    }
  }
  return null;
}

async function loadSeriesStatBoard(feeds: FeedsService, seriesId: number) {
  const get = async (type: number, subType: number, keys: string[]) => {
    try {
      const feed = await feeds.get('seriesStatsBySeriesId', {
        series_id: String(seriesId),
        type: String(type),
        sub_type: String(subType),
      });
      return parseSeriesStatLeaders(feed.data, keys);
    } catch {
      return [] as SeriesStatLeader[];
    }
  };
  const [mostRuns, highestScore, bestAverage, mostWickets] = await Promise.all([
    get(1, 1, ['runs', 'run', 'total_runs', 'most_runs']),
    get(1, 2, ['highest_score', 'high_score', 'hs', 'runs', 'score', 'run']),
    get(1, 3, ['avg', 'average', 'batting_avg', 'bat_avg']),
    get(2, 1, ['wickets', 'wicket', 'wkts', 'wk']),
  ]);
  return { mostRuns, highestScore, bestAverage, mostWickets };
}

function bowlingStyleHint(name: string, role?: string | null): 'spin' | 'pace' | 'unknown' {
  const blob = `${name} ${role ?? ''}`;
  if (SPIN_NAME.test(blob) || /\b(?:sp|sla|lb|lbg|ob)\b/i.test(role ?? '')) return 'spin';
  if (PACE_NAME.test(blob) || /\b(?:rf|rm|lf|lm|pace|fast)\b/i.test(role ?? '')) return 'pace';
  return 'unknown';
}

function buildFocusedPicks(input: {
  focus: 'batter' | 'bowler';
  teamA: string;
  teamB: string;
  a: Awaited<ReturnType<HistoryQueryService['teamRecentPlayers']>>;
  b: Awaited<ReturnType<HistoryQueryService['teamRecentPlayers']>>;
  pitchLean?: 'spin' | 'pace' | 'unknown';
  roleByName?: Map<string, string | null>;
}): Array<{ name: string; team: string; reason: string }> {
  if (input.focus === 'batter') {
    const batPool = [
      ...input.a.batters.map((p) => ({ name: p.player, team: input.teamA, runs: p.runs })),
      ...input.b.batters.map((p) => ({ name: p.player, team: input.teamB, runs: p.runs })),
    ].sort((x, y) => y.runs - x.runs);
    return batPool.slice(0, 3).map((p) => ({
      name: p.name,
      team: p.team,
      reason: `career/form (~${p.runs} runs) — top run lean`,
    }));
  }

  const bowlPool = [
    ...input.a.bowlers.map((p) => ({ name: p.player, team: input.teamA, wickets: p.wickets })),
    ...input.b.bowlers.map((p) => ({ name: p.player, team: input.teamB, wickets: p.wickets })),
  ].sort((x, y) => y.wickets - x.wickets);

  const lean = input.pitchLean ?? 'unknown';
  const ranked = bowlPool.map((p) => {
    const role = input.roleByName?.get(p.name.toLowerCase()) ?? null;
    const style = bowlingStyleHint(p.name, role);
    let boost = 0;
    let note = `recent bowling form (~${p.wickets} wkts)`;
    if (lean === 'spin') {
      if (style === 'spin') {
        boost = 40;
        note += ' — pitch looks spin-friendly, spinner lean';
      } else if (style === 'pace') {
        boost = -25;
        note += ' — form strong but pitch may favour spin';
      } else {
        note += ' — pitch lean spin; style unclear';
      }
    } else if (lean === 'pace') {
      if (style === 'pace') {
        boost = 40;
        note += ' — pitch looks pace/seam-friendly';
      } else if (style === 'spin') {
        boost = -15;
        note += ' — form strong; pitch may favour pace';
      }
    }
    return { name: p.name, team: p.team, reason: note, score: p.wickets * 10 + boost };
  });
  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, 3).map(({ name, team, reason }) => ({ name, team, reason }));
}

function buildXiFromHistory(input: {
  teamA: string;
  teamB: string;
  a: Awaited<ReturnType<HistoryQueryService['teamRecentPlayers']>>;
  b: Awaited<ReturnType<HistoryQueryService['teamRecentPlayers']>>;
}): {
  xi: Array<{ name: string; team: string; reason: string }>;
  captain: string | null;
  viceCaptain: string | null;
} {
  // Typical Dream11 mix: ~6–7 from form batters / all-rounders + ~4–5 bowlers, max 7 per real team.
  const picks: Array<{ name: string; team: string; reason: string; score: number }> = [];
  const used = new Set<string>();
  const add = (name: string, team: string, reason: string, score: number) => {
    const key = name.toLowerCase();
    if (!name || used.has(key)) return;
    used.add(key);
    picks.push({ name, team, reason, score });
  };

  const batPool = [
    ...input.a.batters.map((p) => ({ ...p, team: input.teamA, score: p.runs })),
    ...input.b.batters.map((p) => ({ ...p, team: input.teamB, score: p.runs })),
  ].sort((x, y) => y.score - x.score);
  const bowlPool = [
    ...input.a.bowlers.map((p) => ({ ...p, team: input.teamA, score: p.wickets })),
    ...input.b.bowlers.map((p) => ({ ...p, team: input.teamB, score: p.wickets })),
  ].sort((x, y) => y.score - x.score);

  for (const p of batPool.slice(0, 7)) {
    add(p.player, p.team, `archive batting form (~${p.runs} runs)`, p.score);
  }
  for (const p of bowlPool) {
    if (picks.length >= 11) break;
    add(p.player, p.team, `archive bowling form (~${p.wickets} wkts)`, p.score);
  }
  // Fill if short.
  for (const p of batPool) {
    if (picks.length >= 11) break;
    add(p.player, p.team, `archive batting form (~${p.runs} runs)`, p.score);
  }

  // Cap 7 per team.
  const byTeam = new Map<string, number>();
  const xi: Array<{ name: string; team: string; reason: string }> = [];
  for (const p of picks.sort((a, b) => b.score - a.score)) {
    const n = byTeam.get(p.team) ?? 0;
    if (n >= 7) continue;
    byTeam.set(p.team, n + 1);
    xi.push({ name: p.name, team: p.team, reason: p.reason });
    if (xi.length >= 11) break;
  }

  return {
    xi,
    captain: xi[0]?.name ?? null,
    viceCaptain: xi[1]?.name ?? null,
  };
}

export function createFantasyTools(
  matches: MatchesService,
  feeds: FeedsService,
  history?: HistoryQueryService,
): AiTool[] {
  const suggestFantasyXi: AiTool<{
    matchId: string | null;
    team1: string | null;
    team2: string | null;
    format: 'T20' | 'ODI' | 'Test' | null;
    leagueHint: string | null;
    focus: 'xi' | 'batter' | 'bowler';
  }> = {
    definition: {
      name: 'suggest_fantasy_xi',
      description:
        'Dream11 / fantasy / expert XI / "top 11 khiladi" / who will perform / who scores most runs / who takes most wickets. ' +
        'Prefers Latiyal playing XI / squads when published; otherwise ranks Cricsheet archive form. ' +
        'focus=batter|bowler returns top form leans (bowler also uses pitch spin/pace text when present). ' +
        'Not a guarantee. Pass matchId, or team1+team2, or leagueHint=ILT20.',
      parameters: {
        type: 'object',
        properties: {
          matchId: { type: 'string', description: 'Optional numeric match id.' },
          team1: { type: 'string', description: 'Optional team, e.g. Australia.' },
          team2: { type: 'string', description: 'Optional opponent, e.g. England.' },
          format: { type: 'string', enum: ['T20', 'ODI', 'Test'] },
          leagueHint: { type: 'string', description: 'Optional league, e.g. ILT20.' },
          focus: {
            type: 'string',
            enum: ['xi', 'batter', 'bowler'],
            description: 'xi = full fantasy XI; batter = top run scorers; bowler = top wicket leans.',
          },
        },
        additionalProperties: false,
      },
    },
    parse: (raw) => {
      let matchId: string | null = null;
      if (raw.matchId !== undefined && raw.matchId !== null && raw.matchId !== '') {
        const id = parseMatchId(raw.matchId);
        if (!id) return 'matchId must be a numeric id';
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
      let format: 'T20' | 'ODI' | 'Test' | null = null;
      if (raw.format === 'T20' || raw.format === 'ODI' || raw.format === 'Test') format = raw.format;
      else if (raw.format !== undefined && raw.format !== null && raw.format !== '') return 'format must be T20, ODI or Test';
      const leagueHint =
        typeof raw.leagueHint === 'string' && raw.leagueHint.trim().length >= 2 && raw.leagueHint.trim().length <= 40
          ? raw.leagueHint.trim()
          : null;
      const focus =
        raw.focus === 'batter' || raw.focus === 'bowler' || raw.focus === 'xi' ? raw.focus : 'xi';
      return { matchId, team1, team2, format, leagueHint, focus };
    },
    run: async ({ matchId, team1, team2, format, leagueHint, focus }) => {
      let resolvedMatchId = matchId;
      let teamA = team1;
      let teamB = team2;
      let matchType: string | null = format;
      let matchSource: 'open_match' | 'live' | 'upcoming' | 'recent' | 'teams_only' | 'league' = matchId
        ? 'open_match'
        : 'teams_only';
      const wantsIlt = /ilt/i.test(leagueHint ?? '');

      if (resolvedMatchId) {
        try {
          const match = await matches.getMatch(resolvedMatchId);
          teamA = match.localTeam.name ?? teamA;
          teamB = match.visitorTeam.name ?? teamB;
          matchType = match.matchType ?? matchType;
        } catch {
          /* keep teams from args */
        }
      } else if (team1 && team2) {
        try {
          // Auto-match short codes (DC/SW/…) against live → upcoming → recent boards.
          const hit = await resolveFixturePair(feeds, team1, team2, {
            prefer: ['upcoming', 'live', 'recent'],
          });
          if (hit) {
            resolvedMatchId = hit.matchId;
            teamA = hit.teamA;
            teamB = hit.teamB;
            matchType = typeof hit.raw.match_type === 'string' ? hit.raw.match_type : matchType;
            matchSource = hit.source;
          } else {
            // Fallback: older exact pairMatches path.
            for (const endpoint of ['upcomingMatches', 'liveMatchList', 'recentMatches'] as const) {
              const feed = await feeds.get(endpoint, {});
              const m = (parseMatchList(feed.data)?.matches ?? []).find((row) => pairMatches(row.raw, team1, team2));
              if (m) {
                resolvedMatchId = String(m.id);
                teamA = teamLabel(m.raw, 'a');
                teamB = teamLabel(m.raw, 'b');
                matchType = typeof m.raw.match_type === 'string' ? m.raw.match_type : matchType;
                matchSource = endpoint === 'upcomingMatches' ? 'upcoming' : endpoint === 'liveMatchList' ? 'live' : 'recent';
                break;
              }
            }
          }
        } catch {
          /* optional feeds */
        }
      } else if (wantsIlt && !team1 && !team2) {
        // "today ilt match best player" — pick today's ILT20 fixture from upcoming/live.
        const findIlt = async (
          endpoint: 'upcomingMatches' | 'liveMatchList' | 'recentMatches',
        ): Promise<{ id: number; raw: Record<string, unknown> } | null> => {
          const feed = await feeds.get(endpoint, {});
          const hit = (parseMatchList(feed.data)?.matches ?? []).find((m) => looksLikeIltFixture(m.raw));
          return hit ? { id: hit.id, raw: hit.raw } : null;
        };
        try {
          const upHit = await findIlt('upcomingMatches');
          const liveHit = upHit ? null : await findIlt('liveMatchList');
          const recentHit = liveHit || upHit ? null : await findIlt('recentMatches');
          const hit = upHit ?? liveHit ?? recentHit;
          if (hit) {
            resolvedMatchId = String(hit.id);
            teamA = teamLabel(hit.raw, 'a');
            teamB = teamLabel(hit.raw, 'b');
            matchType = typeof hit.raw.match_type === 'string' ? hit.raw.match_type : matchType ?? 'T20';
            matchSource = upHit ? 'upcoming' : liveHit ? 'live' : 'recent';
          }
        } catch {
          /* optional */
        }
      } else if (team1 && !team2) {
        // "INDW-u19 kaun sa player jyada point dega" — resolve the live/upcoming fixture for one side.
        const findOne = async (
          endpoint: 'liveMatchList' | 'upcomingMatches' | 'recentMatches',
        ): Promise<{ id: number; raw: Record<string, unknown> } | null> => {
          const feed = await feeds.get(endpoint, {});
          const hit = (parseMatchList(feed.data)?.matches ?? []).find((m) => sideMatches(m.raw, team1));
          return hit ? { id: hit.id, raw: hit.raw } : null;
        };
        try {
          const upHit = await findOne('upcomingMatches');
          const liveHit = upHit ? null : await findOne('liveMatchList');
          const recentHit = liveHit || upHit ? null : await findOne('recentMatches');
          const hit = upHit ?? liveHit ?? recentHit;
          if (hit) {
            resolvedMatchId = String(hit.id);
            teamA = teamLabel(hit.raw, 'a');
            teamB = teamLabel(hit.raw, 'b');
            matchType = typeof hit.raw.match_type === 'string' ? hit.raw.match_type : matchType;
            matchSource = upHit ? 'upcoming' : liveHit ? 'live' : 'recent';
          }
        } catch {
          /* optional */
        }
      }

      let playingXi: FantasyPlayer[] = [];
      let squads: FantasyPlayer[] = [];
      let feedNotes: string[] = [];

      if (resolvedMatchId) {
        const mid = Number(resolvedMatchId);
        if (Number.isInteger(mid) && mid > 0) {
          try {
            const xiFeed = await feeds.get('playingXiByMatchId', { match_id: mid });
            playingXi = parseFantasyPlayerFeed(xiFeed.data);
            if (playingXi.length === 0) feedNotes.push('playingXi empty or not published yet');
          } catch (e) {
            feedNotes.push(`playingXi: ${e instanceof Error ? e.message : 'unavailable'}`);
          }
          try {
            const sqFeed = await feeds.get('squadsByMatchId', { match_id: mid });
            squads = parseFantasyPlayerFeed(sqFeed.data);
          } catch {
            /* optional */
          }
        }
      }

      const histFormat: HistoryFormat | null =
        format ??
        (/t20|wbbl|wpl/i.test(matchType ?? '')
          ? 'T20'
          : /odi|one[\s-]?day/i.test(matchType ?? '')
            ? 'ODI'
            : /test/i.test(matchType ?? '')
              ? 'Test'
              : 'T20');
      const womenFixture =
        /women|\bwomen\b|\bwbbl\b|\bwpl\b|scorchers women|heat women|-w\b|u19|inda-?w|enga-?w|indw|engw/i.test(
          `${teamA ?? ''} ${teamB ?? ''} ${matchType ?? ''} ${team1 ?? ''} ${team2 ?? ''}`,
        );
      const histGender: 'male' | 'female' = womenFixture ? 'female' : 'male';

      // Prefer API XI when we have enough names (full XI asks only — form focus needs archive ranks).
      if (focus === 'xi' && playingXi.length >= 8) {
        const names = playingXi.slice(0, 11).map((p) => p.name);
        return {
          available: true,
          source: 'latiyal_playing_xi',
          focus: 'xi',
          matchId: resolvedMatchId,
          matchSource,
          teams: [teamA, teamB],
          format: histFormat,
          playingXi,
          squads: squads.slice(0, 30),
          suggestedXi: playingXi.slice(0, 11).map((p) => ({
            name: p.name,
            team: p.team,
            reason: 'Confirmed / published Playing XI',
          })),
          captain: names[0] ?? null,
          viceCaptain: names[1] ?? null,
          note: ESTIMATE_NOTE + ' Using Latiyal Playing XI.',
        };
      }

      if (focus === 'xi' && squads.length >= 8 && !history) {
        return {
          available: true,
          source: 'latiyal_squads',
          focus: 'xi',
          matchId: resolvedMatchId,
          matchSource,
          teams: [teamA, teamB],
          format: histFormat,
          playingXi,
          squads: squads.slice(0, 30),
          suggestedXi: squads.slice(0, 11).map((p) => ({
            name: p.name,
            team: p.team,
            reason: 'From match squad (XI not confirmed)',
          })),
          captain: squads[0]?.name ?? null,
          viceCaptain: squads[1]?.name ?? null,
          note: ESTIMATE_NOTE + ' Playing XI not out yet — showing squad names.',
        };
      }

      // "kon jada run / wicket" — prefer this series Stats tab once a match has been played.
      if ((focus === 'batter' || focus === 'bowler') && resolvedMatchId && teamA && teamB) {
        const series = await resolveSeriesRef(feeds, matches, resolvedMatchId);
        if (series) {
          const board = await loadSeriesStatBoard(feeds, series.seriesId);
          const hasSeries =
            board.mostRuns.length > 0 ||
            board.highestScore.length > 0 ||
            board.mostWickets.length > 0 ||
            board.bestAverage.length > 0;
          if (hasSeries) {
            const leaders = focus === 'bowler' ? board.mostWickets : board.mostRuns;
            const picks = (leaders.length ? leaders : focus === 'bowler' ? board.mostWickets : board.highestScore)
              .slice(0, 3)
              .map((p) => ({
                name: p.name,
                team: p.team,
                reason:
                  focus === 'bowler'
                    ? `series wickets ${p.valueText}`
                    : `series runs ${p.valueText}`,
              }));
            if (picks.length > 0) {
              return {
                available: true,
                source: 'latiyal_series_stats',
                focus,
                matchId: resolvedMatchId,
                matchSource,
                teams: [teamA, teamB],
                format: histFormat,
                seriesId: series.seriesId,
                seriesName: series.seriesName,
                seriesStats: {
                  mostRuns: board.mostRuns.slice(0, 3),
                  highestScore: board.highestScore.slice(0, 3),
                  bestAverage: board.bestAverage.slice(0, 3),
                  mostWickets: board.mostWickets.slice(0, 3),
                },
                playingXi,
                squads: squads.slice(0, 30),
                suggestedXi: picks,
                captain: picks[0]?.name ?? null,
                viceCaptain: picks[1]?.name ?? null,
                note: 'Series stats from completed matches in this series — not career totals.',
                feedNotes,
              };
            }
          }
        }
      }

      // History / form fallback when this match's Playing XI is not out yet (pre-match OK).
      // First match of a series (no Stats tab yet) may use career/archive runs.
      if (history && teamA && teamB) {
        // Franchise boards (WBBL/BBL) often omit "Women" in the label — try both genders, best data wins.
        const genderOrder: Array<'male' | 'female'> =
          histGender === 'female' ? ['female', 'male'] : ['male', 'female'];
        const formatsToTry: Array<HistoryFormat | null> = [
          histFormat,
          histFormat === 'T20' ? null : 'T20',
          histFormat === 'ODI' ? null : 'ODI',
          null,
        ].filter((v, i, arr) => arr.indexOf(v) === i) as Array<HistoryFormat | null>;
        const loadForm = async (team: string) => {
          let best: Awaited<ReturnType<HistoryQueryService['teamRecentPlayers']>> | null = null;
          const names = [team];
          if (/women/i.test(team)) names.push(team.replace(/\s*women\s*$/i, '').trim());
          // Strip U19 / A suffixes for broader archive hits.
          if (/\bu-?19\b|\ba\b/i.test(team)) {
            names.push(team.replace(/\s*u-?19.*$/i, '').replace(/\s+a\s*$/i, '').trim());
          }
          for (const gender of genderOrder) {
            for (const name of names.filter(Boolean)) {
              for (const fmt of formatsToTry) {
                const form = await history.teamRecentPlayers(name, fmt, {
                  batLimit: 10,
                  bowlLimit: 8,
                  gender,
                });
                const score = form.batters.length + form.bowlers.length;
                if (!best || score > best.batters.length + best.bowlers.length) best = form;
                if (score >= 6) return form;
              }
            }
          }
          return (
            best ?? {
              team,
              format: histFormat,
              batters: [],
              bowlers: [],
            }
          );
        };
        let [formA, formB] = await Promise.all([loadForm(teamA), loadForm(teamB)]);

        // Thin form (new franchise name / odd code) → use players from their past head-to-head matches.
        const thin = (f: typeof formA) => f.batters.length + f.bowlers.length < 6;
        let usedH2h = false;
        if (thin(formA) || thin(formB)) {
          const loadH2h = async (team: string, opponent: string) => {
            let best: typeof formA | null = null;
            for (const fmt of formatsToTry) {
              const form = await history.teamRecentPlayers(team, fmt, {
                batLimit: 10,
                bowlLimit: 8,
                recentMatches: 30,
                opponentName: opponent,
              });
              const score = form.batters.length + form.bowlers.length;
              if (!best || score > best.batters.length + best.bowlers.length) best = form;
              if (score >= 6) return form;
            }
            return best ?? { team, format: histFormat, batters: [], bowlers: [] };
          };
          const [h2hA, h2hB] = await Promise.all([
            thin(formA) ? loadH2h(teamA, teamB) : Promise.resolve(formA),
            thin(formB) ? loadH2h(teamB, teamA) : Promise.resolve(formB),
          ]);
          if (h2hA.batters.length + h2hA.bowlers.length > formA.batters.length + formA.bowlers.length) {
            formA = h2hA;
            usedH2h = true;
          }
          if (h2hB.batters.length + h2hB.bowlers.length > formB.batters.length + formB.bowlers.length) {
            formB = h2hB;
            usedH2h = true;
          }
        }

        if (focus === 'batter' || focus === 'bowler') {
          let pitchLean: 'spin' | 'pace' | 'unknown' = 'unknown';
          let pitchText: string | null = null;
          if (focus === 'bowler' && resolvedMatchId) {
            const mid = Number(resolvedMatchId);
            if (Number.isInteger(mid) && mid > 0) {
              for (const endpoint of ['matchInfo', 'liveMatch'] as const) {
                try {
                  const feed = await feeds.get(endpoint, { match_id: mid });
                  pitchText = walkPitchBlob(feed.data);
                  if (pitchText) break;
                } catch {
                  /* optional */
                }
              }
              pitchLean = pitchBowlingLean(pitchText);
            }
          }
          const roleByName = new Map<string, string | null>();
          for (const p of [...playingXi, ...squads]) {
            roleByName.set(p.name.toLowerCase(), p.role ?? null);
          }
          const picks = buildFocusedPicks({
            focus,
            teamA,
            teamB,
            a: formA,
            b: formB,
            pitchLean,
            roleByName,
          });
          if (picks.length > 0) {
            return {
              available: true,
              source: 'history_form_focus',
              focus,
              matchId: resolvedMatchId,
              matchSource,
              teams: [teamA, teamB],
              format: histFormat,
              playingXi,
              squads: squads.slice(0, 30),
              teamForm: { [teamA]: formA, [teamB]: formB },
              suggestedXi: picks,
              captain: picks[0]?.name ?? null,
              viceCaptain: picks[1]?.name ?? null,
              pitchLean,
              pitchText: pitchText ? pitchText.slice(0, 240) : null,
              note:
                ESTIMATE_NOTE +
                (focus === 'batter'
                  ? ' Top run leans from recent archive form.'
                  : pitchLean === 'spin'
                    ? ' Top wicket leans from form; pitch text looks spin-friendly so spinners are boosted.'
                    : pitchLean === 'pace'
                      ? ' Top wicket leans from form; pitch text looks pace/seam-friendly.'
                      : ' Top wicket leans from recent bowling form (pitch lean unclear).'),
              feedNotes,
            };
          }
        }

        const built = buildXiFromHistory({ teamA, teamB, a: formA, b: formB });
        // Accept partial archive XI (6+) when official fantasy XI is not published yet.
        if (built.xi.length >= 6) {
          return {
            available: true,
            source: usedH2h
              ? 'history_h2h'
              : playingXi.length || squads.length
                ? 'blended_api_and_history'
                : 'history_form',
            focus: 'xi',
            matchId: resolvedMatchId,
            matchSource,
            teams: [teamA, teamB],
            format: histFormat,
            playingXi,
            squads: squads.slice(0, 30),
            teamForm: { [teamA]: formA, [teamB]: formB },
            suggestedXi: built.xi,
            captain: built.captain,
            viceCaptain: built.viceCaptain,
            note:
              ESTIMATE_NOTE +
              (usedH2h
                ? ' Playing XI not out yet — picked from players in past head-to-head matches between these teams.'
                : playingXi.length || squads.length
                  ? ' API squad/XI incomplete — ranked with archive form.'
                  : ' This match Playing XI not out yet — using older archive form / top players.'),
            feedNotes,
          };
        }
      }

      // Live scorecard / crease fallback (U19 / women's boards often have no Cricsheet form).
      if (resolvedMatchId && teamA && teamB) {
        const mid = Number(resolvedMatchId);
        const batsmen: Array<{ name: string; runs: number; team?: string | null }> = [];
        const bowlers: Array<{ name: string; wickets: number; team?: string | null }> = [];
        try {
          const match = await matches.getMatch(resolvedMatchId);
          for (const b of match.batsmen ?? []) {
            if (b.name) batsmen.push({ name: b.name, runs: b.runs ?? 0, team: teamA });
          }
          if (match.bowler?.name) {
            bowlers.push({ name: match.bowler.name, wickets: match.bowler.wickets ?? 0, team: teamB });
          }
        } catch {
          /* optional */
        }
        if (Number.isInteger(mid) && mid > 0) {
          try {
            const card = await feeds.get('scorecardByMatchId', { match_id: mid });
            const fromCard = parseFantasyPlayerFeed(card.data);
            // Prefer numeric runs/wickets when present on nested rows.
            const walkStats = (node: unknown, depth = 0) => {
              if (depth > 6 || node == null) return;
              if (Array.isArray(node)) {
                for (const item of node) walkStats(item, depth + 1);
                return;
              }
              const row = asRecord(node);
              if (!row) return;
              const name = cleanName(
                row.name ?? row.player_name ?? row.playerName ?? row.player ?? row.full_name,
              );
              const runs = typeof row.runs === 'number' ? row.runs : Number(row.runs);
              const wickets = typeof row.wickets === 'number' ? row.wickets : Number(row.wickets);
              if (name && Number.isFinite(runs) && runs >= 0 && (row.balls != null || row.strike_rate != null || row.fours != null)) {
                batsmen.push({ name, runs, team: cleanName(row.team_name ?? row.team) });
              }
              if (name && Number.isFinite(wickets) && wickets >= 0 && (row.overs != null || row.economy != null)) {
                bowlers.push({ name, wickets, team: cleanName(row.team_name ?? row.team) });
              }
              for (const v of Object.values(row)) {
                if (Array.isArray(v) || asRecord(v)) walkStats(v, depth + 1);
              }
            };
            walkStats(card.data);
            if (batsmen.length === 0 && bowlers.length === 0 && fromCard.length > 0) {
              for (const p of fromCard.slice(0, 11)) {
                batsmen.push({ name: p.name, runs: 1, team: p.team });
              }
            }
          } catch (e) {
            feedNotes.push(`scorecard: ${e instanceof Error ? e.message : 'unavailable'}`);
          }
        }
        const liveBuilt = buildXiFromLiveForm({ teamA, teamB, batsmen, bowlers });
        if (liveBuilt.xi.length > 0) {
          return {
            available: true,
            source: 'live_scorecard_form',
            matchId: resolvedMatchId,
            matchSource,
            teams: [teamA, teamB],
            format: histFormat,
            playingXi,
            squads: squads.slice(0, 30),
            suggestedXi: liveBuilt.xi,
            captain: liveBuilt.captain,
            viceCaptain: liveBuilt.viceCaptain,
            note: ESTIMATE_NOTE + ' Built from live scorecard / crease (archive form unavailable).',
            feedNotes,
          };
        }
      }

      return {
        available: false,
        source: 'unavailable',
        matchId: resolvedMatchId,
        matchSource,
        teams: [teamA, teamB],
        format: histFormat,
        playingXi,
        squads: squads.slice(0, 30),
        suggestedXi: [],
        captain: null,
        viceCaptain: null,
        note:
          teamA && teamB
            ? `Could not build a fantasy XI for ${teamA} vs ${teamB} yet (no Playing XI / squads / archive form).`
            : 'Name both teams (e.g. Aus vs Eng) or open the match, then ask for Dream11 / top 11 again.',
        feedNotes,
      };
    },
    label: ({ matchId, team1, team2 }) =>
      matchId
        ? `Fantasy XI ${matchId}`
        : team1 && team2
          ? `Fantasy XI ${team1} vs ${team2}`
          : 'Fantasy XI',
  };

  return [suggestFantasyXi];
}
