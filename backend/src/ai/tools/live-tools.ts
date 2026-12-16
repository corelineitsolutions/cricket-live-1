import type { FeedsService } from '../../feeds/feeds.service';
import type { CommentaryDto } from '../../matches/dto/commentary.dto';
import type { LiveMatchesDto, MatchDto } from '../../matches/dto/match.dto';
import type { ScorecardDto } from '../../matches/dto/scorecard.dto';
import type { MatchDetailService } from '../../matches/match-detail.service';
import type { MatchesService } from '../../matches/matches.service';
import type { LatiyalMatch } from '../../latiyal/latiyal.types';
import { parseMatchList } from '../../latiyal/latiyal.validation';
import { AiTool, parseIntInRange, parseMatchId } from './ai-tool.types';
import { indiaMensUpcomingFromAnnounced, isIndiaTeamFilter } from './india-mens-schedule';

const MAX_LIVE_MATCHES = 10;
const MAX_UPCOMING = 18;
const MAX_SERIES_LOOKUPS = 8;
const MAX_COMMENTARY = 30;

type UpcomingTier = 'senior_men' | 'women' | 'u19' | 'other';

function isYouthOrATeamBlob(text: string): boolean {
  const n = text.toLowerCase();
  if (/u-?19|under[\s-]?19|youth|academy|age[\s-]?group|युवा/.test(n)) return true;
  if (/\ba\s+women\b|\bwomen\s+a\b/.test(n)) return true;
  if (/\b(india|england|australia|pakistan|sri lanka|south africa|new zealand|west indies|bangladesh|afghanistan)\s+a\b/.test(n)) {
    return true;
  }
  return false;
}

const SENIOR_MEN_NAME =
  /^(ind|india|bharat|aus|australia|eng|england|pak|pakistan|nz|new zealand|sa|south africa|wi|west indies|ban|bangladesh|afg|afghanistan|sl|sri lanka|ire|ireland|zim|zimbabwe|ned|netherlands|sco|scotland)$/i;
const SENIOR_MEN_PREFIX =
  /^(india|australia|england|pakistan|new zealand|south africa|west indies|bangladesh|afghanistan|sri lanka|ireland|zimbabwe)\b/i;

/** Classify a side as senior men / women / youth — used to keep Ask on internationals. */
function classifySide(name: string): UpcomingTier {
  const n = name.toLowerCase().trim();
  if (isYouthOrATeamBlob(n)) return /u-?19|under|youth/.test(n) ? 'u19' : 'other';
  if (/women|woman|महिला|ind-?w\b|inda-?w|-w\b/.test(n)) return 'women';
  if (SENIOR_MEN_NAME.test(n)) return 'senior_men';
  if (SENIOR_MEN_PREFIX.test(n) && !/women|\ba\b|u-?19|under/.test(n)) return 'senior_men';
  return 'other';
}

function upcomingTier(teams: [string, string], series: string | null): UpcomingTier {
  const blob = [...teams, series ?? ''].join(' ');
  if (isYouthOrATeamBlob(blob)) return /u-?19|under|youth/i.test(blob) ? 'u19' : 'other';
  if (teams.some((s) => classifySide(s) === 'women') || /\bwomen\b|महिला/i.test(blob)) return 'women';
  if (teams.some((s) => classifySide(s) === 'senior_men')) return 'senior_men';
  return 'other';
}

/** Main senior international only — drop U19 / A-team / youth tours. */
export function isMainInternationalFixture(
  teams: [string, string],
  series: string | null,
  _matchType: string | null,
): boolean {
  const blob = [...teams, series ?? ''].join(' ');
  if (isYouthOrATeamBlob(blob)) return false;
  const tier = upcomingTier(teams, series);
  return tier === 'senior_men' || tier === 'women';
}

function matchesFormatFilter(matchType: string | null, format: 'T20' | 'ODI' | 'Test' | null): boolean {
  if (!format) return true;
  const t = (matchType ?? '').toUpperCase();
  if (format === 'ODI') return /ODI|ODM|LIST\s*A|ONE[\s-]?DAY/.test(t);
  if (format === 'T20') return /T20|IT20|T20I|HUNDRED|BLAST/.test(t);
  if (format === 'Test') return /TEST|FC|FIRST.?CLASS|MDM/.test(t);
  return true;
}

function opponentOf(teams: [string, string], focus = 'india'): string {
  const focusRe = /india|ind\b|bharat|भारतीय?|इंडिया/i;
  const other = teams.find((t) => !focusRe.test(t));
  return other ?? teams[1] ?? teams[0] ?? 'TBD';
}

/** Best-effort sort key from Latiyal `date_wise` / `match_time` strings. */
function upcomingSortKey(date: string | null, time: string | null): number {
  const raw = `${date ?? ''} ${time ?? ''}`.trim();
  if (!raw) return Number.MAX_SAFE_INTEGER;
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return parsed;
  const m = /(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})/.exec(raw);
  if (!m) return Number.MAX_SAFE_INTEGER;
  const trial = Date.parse(`${m[2]} ${m[1]}, ${m[3]} ${time ?? ''}`.trim());
  return Number.isFinite(trial) ? trial : Number.MAX_SAFE_INTEGER;
}

function teamName(match: MatchDto, sportmonksId: number | null): string | null {
  if (sportmonksId === null) return null;
  if (match.localTeam.sportmonksId === sportmonksId) return match.localTeam.name;
  if (match.visitorTeam.sportmonksId === sportmonksId) return match.visitorTeam.name;
  return null;
}

function isTestMatchType(matchType: string | null | undefined): boolean {
  return /TEST|5.?DAY|FC|FIRST.?CLASS|MDM/i.test(matchType ?? '');
}

/** True when the batting side is chasing (2nd+ innings with a published target). */
export function isChasePhase(match: MatchDto): boolean {
  const inning = match.currentInning ?? match.innings.length;
  return inning >= 2 && match.target != null;
}

/** first_innings | chase | finished | pre_match */
export function matchPhase(match: MatchDto): 'pre_match' | 'first_innings' | 'chase' | 'finished' {
  if (match.isFinished) return 'finished';
  const noBallYet =
    (match.innings?.length ?? 0) === 0 &&
    (match.score == null || match.score === 0) &&
    (match.overs == null || Number(match.overs) === 0) &&
    !(match.batsmen?.length);
  const scheduled =
    /upcoming|not\s*started|scheduled|yet\s*to|^ns$|toss/i.test(
      `${match.statusDetail ?? ''} ${match.status ?? ''}`,
    ) || match.status === 'SCHEDULED';
  // Upcoming / toss-pending: always pre_match chips (even if briefly flagged isLive).
  if (noBallYet && (!match.isLive || scheduled)) return 'pre_match';
  if (!match.isLive && (match.innings?.length ?? 0) === 0) return 'pre_match';
  // Real chase only when a target is published (Tests: 2nd/3rd innings are NOT auto-chase).
  if (isChasePhase(match)) return 'chase';
  // Limited-overs 2nd innings is chase even before target appears; Tests stay "batting" until target.
  if (!isTestMatchType(match.matchType) && (match.currentInning ?? 0) >= 2) return 'chase';
  if ((match.innings?.length ?? 0) > 0 || match.isLive) return 'first_innings';
  return 'pre_match';
}

/** Compact, model-friendly view of a match: names instead of ids, nothing the app does not show. */
export function summarizeMatch(match: MatchDto) {
  const phase = matchPhase(match);
  const chasing = isChasePhase(match);
  return {
    matchId: match.matchId,
    teams: [match.localTeam.name, match.visitorTeam.name],
    matchType: match.matchType,
    league: match.league?.name ?? null,
    status: match.status,
    statusDetail: match.statusDetail,
    isLive: match.isLive,
    isFinished: match.isFinished,
    phase,
    /** Only true in a real chase. Do not invent a target from the current 1st-innings score. */
    chaseActive: chasing,
    note: match.note,
    venue: match.venue ? [match.venue.name, match.venue.city].filter(Boolean).join(', ') || null : null,
    startTime: match.startTime,
    innings: match.innings.map((i) => ({
      inning: i.inning,
      team: teamName(match, i.teamSportmonksId),
      score: `${i.score}/${i.wickets}`,
      overs: i.overs,
    })),
    current: match.isLive
      ? {
          battingTeam: teamName(match, match.battingTeamSportmonksId),
          inning: match.currentInning,
          score: match.score,
          wickets: match.wickets,
          overs: match.overs,
          runRate: match.runRate,
          target: chasing ? match.target : null,
          runsRequired: chasing ? match.runsRequired : null,
          ballsRemaining: chasing ? match.ballsRemaining : null,
          requiredRunRate: chasing ? match.requiredRunRate : null,
        }
      : null,
    batsmen: match.batsmen.map((b) => ({ name: b.name, runs: b.runs, balls: b.balls, fours: b.fours, sixes: b.sixes })),
    bowler: match.bowler
      ? { name: match.bowler.name, overs: match.bowler.overs, runs: match.bowler.runs, wickets: match.bowler.wickets }
      : null,
    winner: teamName(match, match.winnerTeamSportmonksId),
    lastUpdatedAt: match.lastUpdatedAt,
    stale: match.stale,
  };
}

export type MatchSummary = ReturnType<typeof summarizeMatch>;

function summarizeLive(board: LiveMatchesDto) {
  return {
    count: board.matches.length,
    stale: board.stale,
    updatedAt: board.updatedAt,
    matches: board.matches.slice(0, MAX_LIVE_MATCHES).map((m) => {
      const s = summarizeMatch(m);
      return { matchId: s.matchId, teams: s.teams, matchType: s.matchType, statusDetail: s.statusDetail, innings: s.innings, note: s.note };
    }),
  };
}

function summarizeScorecard(card: ScorecardDto) {
  return {
    matchId: card.matchId,
    status: card.status,
    stale: card.stale,
    innings: card.innings.map((i) => ({
      inning: i.inning,
      team: i.team.name,
      score: `${i.score}/${i.wickets}`,
      overs: i.overs,
      extras: i.extras?.total ?? null,
      batting: i.batting.map((b) => ({
        name: b.name,
        runs: b.runs,
        balls: b.balls,
        fours: b.fours,
        sixes: b.sixes,
        out: b.isOut,
        dismissal: b.dismissal?.type ?? null,
      })),
      bowling: i.bowling.map((b) => ({ name: b.name, overs: b.overs, runs: b.runs, wickets: b.wickets, economy: b.economy })),
    })),
  };
}

function summarizeCommentary(feed: CommentaryDto, limit: number) {
  return {
    matchId: feed.matchId,
    stale: feed.stale,
    note: 'Newest ball first. Commentary may not include every delivery.',
    items: feed.items.slice(0, limit).map((item) => ({
      over: item.over,
      inning: item.inning,
      text: item.text,
      runs: item.runs,
      wicket: item.isWicket,
      extra: item.extraType,
    })),
  };
}

const matchIdSchema = {
  type: 'object',
  properties: { matchId: { type: 'string', description: 'Numeric match id, e.g. "61521".' } },
  required: ['matchId'],
  additionalProperties: false,
};

function teamText(raw: Record<string, unknown>, side: 'a' | 'b'): string {
  const name = raw[`team_${side}`];
  const short = raw[`team_${side}_short`];
  if (typeof name === 'string' && name.trim()) return name.trim();
  if (typeof short === 'string' && short.trim()) return short.trim();
  return side === 'a' ? 'Team A' : 'Team B';
}

/** Expand common Ask short codes before matching Latiyal team fields. */
export function expandTeamAlias(team: string): string[] {
  const t = team.trim().toLowerCase().replace(/\./g, '');
  const map: Record<string, string[]> = {
    ind: ['india', 'ind'],
    india: ['india', 'ind'],
    bharat: ['india', 'ind', 'bharat'],
    sl: ['sri lanka', 'sl'],
    'sri lanka': ['sri lanka', 'sl'],
    pak: ['pakistan', 'pak'],
    pakistan: ['pakistan', 'pak'],
    aus: ['australia', 'aus'],
    australia: ['australia', 'aus'],
    eng: ['england', 'eng'],
    england: ['england', 'eng'],
    nz: ['new zealand', 'nz'],
    'new zealand': ['new zealand', 'nz'],
    sa: ['south africa', 'sa'],
    'south africa': ['south africa', 'sa'],
    ban: ['bangladesh', 'ban'],
    bangladesh: ['bangladesh', 'ban'],
    afg: ['afghanistan', 'afg'],
    afghanistan: ['afghanistan', 'afg'],
    wi: ['west indies', 'wi'],
    'west indies': ['west indies', 'wi'],
    dcp: ['dubai capitals', 'dcp', 'dc'],
    // Ambiguous short code — include both ILT Dubai and IPL Delhi so pair match can hit either.
    dc: ['dubai capitals', 'dcp', 'dc', 'delhi capitals'],
    'dubai capitals': ['dubai capitals', 'dcp', 'dc'],
    'delhi capitals': ['delhi capitals', 'dc'],
    mie: ['mi emirates', 'mie'],
    'mi emirates': ['mi emirates', 'mie'],
    dv: ['desert vipers', 'dv'],
    'desert vipers': ['desert vipers', 'dv'],
    adkr: ['abu dhabi knight riders', 'adkr'],
    'abu dhabi knight riders': ['abu dhabi knight riders', 'adkr'],
    gg: ['gulf giants', 'gg'],
    'gulf giants': ['gulf giants', 'gg'],
    sw: ['sharjah warriors', 'sharjah warriorz', 'sw'],
    'sharjah warriors': ['sharjah warriors', 'sharjah warriorz', 'sw'],
    'sharjah warriorz': ['sharjah warriorz', 'sharjah warriors', 'sw'],
    'rsa-a': ['south africa a', 'sa a', 'rsa-a', 'rsa a'],
    'rsa a': ['south africa a', 'sa a', 'rsa-a'],
    'sa-a': ['south africa a', 'sa a', 'rsa-a'],
    'south africa a': ['south africa a', 'sa a', 'rsa-a'],
    'eng-a': ['england a', 'eng-a', 'eng a'],
    'eng a': ['england a', 'eng-a'],
    'england a': ['england a', 'eng-a', 'eng a'],
    'ps-w': ['perth scorchers women', 'perth scorchers', 'ps-w', 'psw'],
    psw: ['perth scorchers women', 'perth scorchers', 'ps-w', 'psw'],
    'ps w': ['perth scorchers women', 'perth scorchers', 'ps-w', 'psw'],
    'perth scorchers women': ['perth scorchers women', 'perth scorchers', 'ps-w', 'psw'],
    'perth scorchers': ['perth scorchers women', 'perth scorchers', 'ps-w', 'psw'],
    'bh-w': ['brisbane heat women', 'brisbane heat', 'bh-w', 'bhw'],
    bhw: ['brisbane heat women', 'brisbane heat', 'bh-w', 'bhw'],
    'bh w': ['brisbane heat women', 'brisbane heat', 'bh-w', 'bhw'],
    'brisbane heat women': ['brisbane heat women', 'brisbane heat', 'bh-w', 'bhw'],
    'brisbane heat': ['brisbane heat women', 'brisbane heat', 'bh-w', 'bhw'],
    'indw-u19': ['india women u19', 'india w u19', 'indw-u19', 'indwu19', 'ind w u19'],
    indwu19: ['india women u19', 'india w u19', 'indw-u19', 'indwu19'],
    'india women u19': ['india women u19', 'india w u19', 'indw-u19', 'indwu19'],
    'engw-u19': ['england women u19', 'england w u19', 'engw-u19', 'engwu19'],
    engwu19: ['england women u19', 'england w u19', 'engw-u19', 'engwu19'],
    'england women u19': ['england women u19', 'england w u19', 'engw-u19', 'engwu19'],
    'inda-w': ['india a women', 'india women a', 'inda-w', 'inda w'],
    'india a women': ['india a women', 'india women a', 'inda-w'],
    'enga-w': ['england a women', 'england women a', 'enga-w', 'enga w'],
    nep: ['nepal', 'nep'],
    nepal: ['nepal', 'nep'],
    uga: ['uganda', 'uga'],
    uganda: ['uganda', 'uga'],
    nam: ['namibia', 'nam'],
    namibia: ['namibia', 'nam'],
    ita: ['italy', 'ita'],
    italy: ['italy', 'ita'],
    mlr: ['melbourne renegades', 'mlr'],
    'mlr-w': ['melbourne renegades women', 'melbourne renegades', 'mlr-w'],
    'melbourne renegades': ['melbourne renegades', 'mlr'],
    prs: ['perth scorchers', 'prs'],
    'prs-w': ['perth scorchers women', 'perth scorchers', 'prs-w'],
    mls: ['melbourne stars', 'mls'],
    sss: ['sydney sixers', 'sss'],
    syt: ['sydney thunder', 'syt'],
    ads: ['adelaide strikers', 'ads'],
    hbh: ['hobart hurricanes', 'hbh'],
    brh: ['brisbane heat', 'brh'],
    mi: ['mumbai indians', 'mi'],
    'mumbai indians': ['mumbai indians', 'mi'],
    charger: ['gujarat titans', 'chargers', 'deccan chargers', 'gt'],
    chargers: ['gujarat titans', 'chargers', 'deccan chargers', 'gt'],
  };
  const key = t.replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  const compact = key.replace(/[\s-]/g, '');
  return map[key] ?? map[compact] ?? map[t] ?? [t];
}

export type ResolvedFixturePair = {
  matchId: string;
  teamA: string;
  teamB: string;
  source: 'live' | 'upcoming' | 'recent';
  raw: Record<string, unknown>;
};

/** Score how well a user team token matches one side of a Latiyal fixture (short-code preferred). */
export function scoreTeamAgainstFixtureSide(
  raw: Record<string, unknown>,
  needle: string,
  side: 'a' | 'b',
): number {
  const n = needle.trim().toLowerCase().replace(/\./g, '');
  if (!n) return 0;
  const name = typeof raw[`team_${side}`] === 'string' ? String(raw[`team_${side}`]).toLowerCase() : '';
  const short =
    typeof raw[`team_${side}_short`] === 'string'
      ? String(raw[`team_${side}_short`])
          .toLowerCase()
          .replace(/\./g, '')
      : '';
  const compact = (s: string) => s.replace(/[\s-]/g, '');
  let score = 0;
  if (short && (short === n || compact(short) === compact(n))) score += 100;
  if (name && (name === n || name.includes(n) || (n.length >= 4 && n.includes(name)))) score += 45;
  for (const alias of expandTeamAlias(needle)) {
    if (short && (short === alias || compact(short) === compact(alias))) score += 90;
    if (name && (name === alias || name.includes(alias))) score += 40;
  }
  return score;
}

/** Best assignment score for team1+team2 against a fixture (0 = no usable match). */
export function scoreFixturePair(raw: Record<string, unknown>, team1: string, team2: string): number {
  const a1 = scoreTeamAgainstFixtureSide(raw, team1, 'a');
  const b2 = scoreTeamAgainstFixtureSide(raw, team2, 'b');
  const b1 = scoreTeamAgainstFixtureSide(raw, team1, 'b');
  const a2 = scoreTeamAgainstFixtureSide(raw, team2, 'a');
  const ab = a1 + b2;
  const ba = b1 + a2;
  const best = Math.max(ab, ba);
  const team1Best = Math.max(a1, b1);
  const team2Best = Math.max(a2, b2);
  // Both sides must look real (avoids one strong short-code + garbage).
  if (team1Best < 40 || team2Best < 40) return 0;
  return best;
}

function fixtureTeamLabel(raw: Record<string, unknown>, side: 'a' | 'b'): string {
  const name = raw[`team_${side}`];
  const short = raw[`team_${side}_short`];
  if (typeof name === 'string' && name.trim()) return name.trim();
  if (typeof short === 'string' && short.trim()) return short.trim();
  return side === 'a' ? 'Team A' : 'Team B';
}

/**
 * Auto-resolve short / messy team tokens (DC, SW, …) against today's Latiyal
 * live → upcoming → recent boards. Prefers exact board short-codes over static maps.
 */
export async function resolveFixturePair(
  feeds: FeedsService,
  team1: string,
  team2: string,
  opts: { prefer?: Array<'live' | 'upcoming' | 'recent'> } = {},
): Promise<ResolvedFixturePair | null> {
  const order = opts.prefer ?? ['live', 'upcoming', 'recent'];
  const endpoint: Record<'live' | 'upcoming' | 'recent', 'liveMatchList' | 'upcomingMatches' | 'recentMatches'> = {
    live: 'liveMatchList',
    upcoming: 'upcomingMatches',
    recent: 'recentMatches',
  };
  let best: { score: number; hit: ResolvedFixturePair } | null = null;
  for (const src of order) {
    try {
      const feed = await feeds.get(endpoint[src], {});
      for (const m of parseMatchList(feed.data)?.matches ?? []) {
        const base = scoreFixturePair(m.raw, team1, team2);
        if (base <= 0) continue;
        const score = base + (src === 'live' ? 25 : src === 'upcoming' ? 12 : 0);
        if (!best || score > best.score) {
          best = {
            score,
            hit: {
              matchId: String(m.id),
              teamA: fixtureTeamLabel(m.raw, 'a'),
              teamB: fixtureTeamLabel(m.raw, 'b'),
              source: src,
              raw: m.raw,
            },
          };
        }
      }
      if (src === 'live' && best && best.score >= 140) return best.hit;
    } catch {
      /* optional feed */
    }
  }
  return best?.hit ?? null;
}

function sideMatchesAliases(raw: Record<string, unknown>, aliases: string[]): boolean {
  const names = [raw.team_a, raw.team_b]
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.toLowerCase());
  const shorts = [raw.team_a_short, raw.team_b_short]
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.toLowerCase());
  return aliases.some((alias) => {
    if (alias === 'ind' || alias === 'india') {
      return (
        names.some((h) => /\bindia\b|\bbharat\b/.test(h)) ||
        shorts.some((h) => /^ind(?:ia)?(?:-?[aw]|a-?w)?$/i.test(h) || /^inda-?\s*w$/i.test(h))
      );
    }
    return (
      names.some((h) => h === alias || h.includes(alias)) ||
      shorts.some((h) => h === alias || h.replace(/\./g, '') === alias)
    );
  });
}

function matchesTeamFilter(raw: Record<string, unknown>, team: string): boolean {
  const needle = team.trim();
  if (!needle) return true;
  return sideMatchesAliases(raw, expandTeamAlias(needle));
}

function matchesPairFilter(raw: Record<string, unknown>, team1: string, team2: string): boolean {
  return sideMatchesAliases(raw, expandTeamAlias(team1)) && sideMatchesAliases(raw, expandTeamAlias(team2));
}

function pushParsedMatches(into: Map<number, LatiyalMatch>, data: unknown): void {
  const parsed = parseMatchList(data);
  if (!parsed) return;
  for (const m of parsed.matches) {
    if (!into.has(m.id)) into.set(m.id, m);
  }
}

/** homeList may nest live/upcoming/recent arrays — harvest every array-shaped bucket. */
function harvestMatchBuckets(data: unknown, into: Map<number, LatiyalMatch>): void {
  pushParsedMatches(into, data);
  if (!data || typeof data !== 'object') return;
  for (const value of Object.values(data as Record<string, unknown>)) {
    if (Array.isArray(value)) pushParsedMatches(into, value);
    else if (value && typeof value === 'object') {
      const nested = Object.values(value as Record<string, unknown>).find(Array.isArray);
      if (nested) pushParsedMatches(into, nested);
    }
  }
}

function seriesRows(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object' && !Array.isArray(r));
  }
  if (!data || typeof data !== 'object') return [];
  const record = data as Record<string, unknown>;
  const nested = Object.values(record).find(Array.isArray);
  const list = Array.isArray(nested) ? nested : Object.values(record);
  return list.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object' && !Array.isArray(r));
}

function seriesIdOf(row: Record<string, unknown>): string | null {
  const raw = row.series_id ?? row.seriesId ?? row.id;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return String(raw);
  if (typeof raw === 'string' && /^\d{1,10}$/.test(raw.trim())) return String(Number(raw.trim()));
  return null;
}

function seriesTitleOf(row: Record<string, unknown>): string {
  for (const key of ['series', 'series_name', 'seriesName', 'name', 'title', 'tour']) {
    const v = row[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return Object.values(row)
    .filter((v): v is string => typeof v === 'string')
    .join(' ');
}

function seriesMatchesTeam(title: string, team: string | null, gender: 'male' | 'female'): boolean {
  const blob = title.toLowerCase();
  if (gender === 'male' && /women|woman|महिला|u-?19|under[\s-]?19/.test(blob)) return false;
  if (gender === 'female' && !/women|woman|महिला/.test(blob)) return false;
  if (!team) return gender === 'female' ? /women|महिला/.test(blob) : !/women|महिला/.test(blob);
  const aliases = expandTeamAlias(team);
  return aliases.some((a) => blob.includes(a) || new RegExp(`\\b${a.replace(/\s+/g, '\\s+')}\\b`, 'i').test(blob));
}

async function collectUpcomingFromFeeds(
  feeds: FeedsService,
  team: string | null,
  gender: 'male' | 'female',
  league: string | null = null,
): Promise<{ matches: LatiyalMatch[]; stale: boolean }> {
  const byId = new Map<number, LatiyalMatch>();
  let stale = false;

  const safeGet = async (endpoint: string, params: Record<string, string> = {}) => {
    try {
      const feed = await feeds.get(endpoint, params);
      stale = stale || feed.stale;
      return feed.data;
    } catch {
      return null;
    }
  };

  const [upcomingData, homeData, seriesData, allSeriesData] = await Promise.all([
    safeGet('upcomingMatches'),
    safeGet('homeList'),
    safeGet('seriesList'),
    safeGet('allSeriesList'),
  ]);
  pushParsedMatches(byId, upcomingData);
  harvestMatchBuckets(homeData, byId);

  const seriesCandidates = [...seriesRows(seriesData), ...seriesRows(allSeriesData)];
  const seenSeries = new Set<string>();
  const seriesIds: string[] = [];
  for (const row of seriesCandidates) {
    const id = seriesIdOf(row);
    if (!id || seenSeries.has(id)) continue;
    if (league) {
      if (!leagueMatchesBlob(league, seriesTitleOf(row))) continue;
    } else if (!seriesMatchesTeam(seriesTitleOf(row), team, gender)) continue;
    seenSeries.add(id);
    seriesIds.push(id);
    if (seriesIds.length >= MAX_SERIES_LOOKUPS) break;
  }

  if (seriesIds.length > 0) {
    const seriesFeeds = await Promise.all(
      seriesIds.map((series_id) => safeGet('upcomingMatchesBySeriesId', { series_id })),
    );
    for (const data of seriesFeeds) pushParsedMatches(byId, data);
  }

  return { matches: [...byId.values()], stale };
}

const BBL_TEAMS =
  /renegades|scorchers|brisbane\s+heat|adelaide\s+strikers|sydney\s+sixers|sydney\s+thunder|melbourne\s+stars|hobart\s+hurricanes/i;

const LEAGUE_ALIASES: Array<{ key: RegExp; blob: RegExp }> = [
  { key: /\bipl\b|indian\s+premier/i, blob: /indian\s+premier|\bipl\b/i },
  { key: /\bpsl\b|pakistan\s+super/i, blob: /pakistan\s+super|\bpsl\b/i },
  { key: /\bcpl\b|caribbean/i, blob: /caribbean|\bcpl\b/i },
  { key: /\bsa20\b/i, blob: /\bsa20\b/i },
  { key: /\bilt20\b|international\s+league/i, blob: /\bilt20\b|international\s+league/i },
  { key: /\bbpl\b|bangladesh\s+premier/i, blob: /bangladesh\s+premier|\bbpl\b/i },
  { key: /\blpl\b|lanka\s+premier/i, blob: /lanka\s+premier|\blpl\b/i },
  { key: /\bmlc\b|major\s+league/i, blob: /major\s+league|\bmlc\b/i },
  { key: /the\s+hundred|\bhundred\b/i, blob: /hundred/i },
  { key: /\bwpl\b|women'?s\s+premier/i, blob: /women'?s\s+premier|\bwpl\b/i },
];

/** True when a league ask (e.g. "Big Bash", "IPL") fits a series/league/team text blob. */
export function leagueMatchesBlob(league: string, blob: string): boolean {
  const l = league.toLowerCase();
  const b = blob.toLowerCase();
  if (/big\s*bash|\bw?bbl\b/.test(l)) {
    const wantsWomen = /wbbl|women/.test(l);
    const isWomen = /women|\bwbbl\b|-w\b/.test(b);
    if (wantsWomen !== isWomen) return false;
    return /big\s*bash|\bw?bbl\b/.test(b) || BBL_TEAMS.test(b);
  }
  for (const alias of LEAGUE_ALIASES) {
    if (alias.key.test(l)) return alias.blob.test(b);
  }
  const tokens = l
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !['league', 'cup', 'the', 'match', 'matches'].includes(t));
  return tokens.length > 0 && tokens.every((t) => b.includes(t));
}

function liveMatchBlob(m: MatchDto): string {
  return [
    m.league?.name,
    m.localTeam.name,
    m.localTeam.shortName,
    m.visitorTeam.name,
    m.visitorTeam.shortName,
  ]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join(' ');
}

/** League and/or team filter for live boards (`resolveLiveMatch` in other tools). */
export function liveMatchFits(
  m: MatchDto,
  opts: { league?: string | null; team?: string | null; team1?: string | null; team2?: string | null },
): boolean {
  if (opts.league && !leagueMatchesBlob(opts.league, liveMatchBlob(m))) return false;
  const blob = liveMatchBlob(m).toLowerCase();
  if (opts.team1 && opts.team2) {
    const a = expandTeamAlias(opts.team1).some((x) => blob.includes(x));
    const b = expandTeamAlias(opts.team2).some((x) => blob.includes(x));
    return a && b;
  }
  if (opts.team) {
    if (!expandTeamAlias(opts.team).some((a) => blob.includes(a))) return false;
  }
  return true;
}

function startMillis(value: unknown): number {
  const t = typeof value === 'string' || typeof value === 'number' ? Date.parse(String(value)) : NaN;
  return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
}

export function createLiveTools(
  matches: MatchesService,
  details: MatchDetailService,
  feeds?: FeedsService,
): AiTool[] {
  const getLiveMatches: AiTool<{
    league: string | null;
    team: string | null;
    team1: string | null;
    team2: string | null;
    index: number | null;
  }> = {
    definition: {
      name: 'get_live_matches',
      description:
        'Matches in play right now with scores and match ids. Optional league (e.g. "Big Bash", "IPL"), team, ' +
        'team1+team2 (e.g. India vs Sri Lanka), and index (1 = first match of the day) to answer about ONE match only. ' +
        'With a league/pair and nothing live it returns that fixture\'s next upcoming match instead.',
      parameters: {
        type: 'object',
        properties: {
          league: { type: 'string', description: 'Optional league / series name, e.g. "Big Bash".' },
          team: { type: 'string', description: 'Optional single team name or code.' },
          team1: { type: 'string', description: 'Optional first team when the ask names a fixture.' },
          team2: { type: 'string', description: 'Optional second team when the ask names a fixture.' },
          index: { type: 'integer', description: 'Optional 1-based position (1 = first match of the day).' },
        },
        additionalProperties: false,
      },
    },
    parse: (raw) => {
      const text = (v: unknown, label: string): string | null => {
        if (v === undefined || v === null || v === '') return null;
        if (typeof v !== 'string' || v.trim().length < 2 || v.trim().length > 40) return `${label} must be 2-40 characters`;
        return v.trim();
      };
      const league = text(raw.league, 'league');
      if (league && /must be/.test(league)) return league;
      const team = text(raw.team, 'team');
      if (team && /must be/.test(team)) return team;
      const team1 = text(raw.team1, 'team1');
      if (team1 && /must be/.test(team1)) return team1;
      const team2 = text(raw.team2, 'team2');
      if (team2 && /must be/.test(team2)) return team2;
      let index: number | null = null;
      if (raw.index !== undefined && raw.index !== null && raw.index !== '') {
        const n = Number(raw.index);
        if (!Number.isInteger(n) || n < 1 || n > 20) return 'index must be 1-20';
        index = n;
      }
      return { league, team, team1, team2, index };
    },
    run: async ({ league, team, team1, team2, index }) => {
      const board = await matches.getLive();
      const hasFilter = Boolean(league || team || (team1 && team2) || index != null);
      if (!hasFilter) return summarizeLive(board);

      const live = board.matches
        .filter((m) => liveMatchFits(m, { league, team, team1, team2 }))
        .sort((a, b) => startMillis(a.startTime) - startMillis(b.startTime));
      const picked = index != null ? live.slice(index - 1, index) : live;
      const out = {
        count: picked.length,
        filtered: { league, team, team1, team2, index, totalLive: board.matches.length },
        stale: board.stale,
        updatedAt: board.updatedAt,
        matches: picked.slice(0, MAX_LIVE_MATCHES).map((m) => {
          const s = summarizeMatch(m);
          return {
            matchId: s.matchId,
            teams: s.teams,
            matchType: s.matchType,
            league: s.league,
            venue: s.venue,
            startTime: s.startTime,
            statusDetail: s.statusDetail,
            innings: s.innings,
            note: s.note,
            current: s.current,
            batsmen: s.batsmen,
            chaseActive: s.chaseActive,
          };
        }),
        upcoming: [] as Array<Record<string, unknown>>,
      };
      // Nothing live for this league/pair → show what is scheduled next.
      if (out.count === 0 && feeds && (league || (team1 && team2) || team)) {
        try {
          const collected = await collectUpcomingFromFeeds(feeds, team ?? team1, 'male', league);
          const rows = collected.matches
            .filter((m) => {
              const blob = [teamText(m.raw, 'a'), teamText(m.raw, 'b'), typeof m.raw.series === 'string' ? m.raw.series : '']
                .join(' ');
              if (league && !leagueMatchesBlob(league, blob)) return false;
              if (team1 && team2) return matchesPairFilter(m.raw, team1, team2);
              if (team) return matchesTeamFilter(m.raw, team);
              return true;
            })
            .map((m) => ({
              matchId: m.id,
              teams: [teamText(m.raw, 'a'), teamText(m.raw, 'b')],
              series: typeof m.raw.series === 'string' ? m.raw.series : null,
              date: typeof m.raw.date_wise === 'string' ? m.raw.date_wise : null,
              time: typeof m.raw.match_time === 'string' ? m.raw.match_time : null,
              venue: typeof m.raw.venue === 'string' ? m.raw.venue : null,
              sortKey: upcomingSortKey(
                typeof m.raw.date_wise === 'string' ? m.raw.date_wise : null,
                typeof m.raw.match_time === 'string' ? m.raw.match_time : null,
              ),
            }))
            .sort((a, b) => a.sortKey - b.sortKey);
          out.upcoming = (index != null ? rows.slice(index - 1, index) : rows.slice(0, 3)) as Array<Record<string, unknown>>;
        } catch {
          /* optional */
        }
      }
      return out;
    },
    label: ({ league, team, team1, team2 }) =>
      `Live matches${league ? `: ${league}` : team1 && team2 ? `: ${team1} vs ${team2}` : team ? `: ${team}` : ''}`,
  };

  const getUpcomingMatches: AiTool<{
    team: string | null;
    format: 'T20' | 'ODI' | 'Test' | null;
    seniorOnly: boolean;
    gender: 'male' | 'female';
  }> = {
    definition: {
      name: 'get_upcoming_matches',
      description:
        'Upcoming scheduled matches (not live). Optional team (e.g. India), format (ODI/T20/Test), gender (male/female). ' +
        'Defaults to men\'s senior internationals only (excludes women, U19 and A-team). Pass gender=female for women\'s.',
      parameters: {
        type: 'object',
        properties: {
          team: { type: 'string', description: 'Optional team name or short code, e.g. "India".' },
          format: { type: 'string', enum: ['T20', 'ODI', 'Test'], description: 'Optional format filter.' },
          seniorOnly: {
            type: 'boolean',
            description: 'If true (default), exclude U19 / A-team / youth fixtures.',
          },
          gender: {
            type: 'string',
            enum: ['male', 'female'],
            description: 'Defaults to male (men\'s senior). Pass female for women\'s senior only.',
          },
        },
        additionalProperties: false,
      },
    },
    parse: (raw) => {
      let team: string | null = null;
      if (raw.team !== undefined && raw.team !== null && raw.team !== '') {
        if (typeof raw.team !== 'string' || raw.team.trim().length < 2 || raw.team.trim().length > 40) {
          return 'team must be 2-40 characters';
        }
        team = raw.team.trim();
      }
      let format: 'T20' | 'ODI' | 'Test' | null = null;
      if (raw.format !== undefined && raw.format !== null && raw.format !== '') {
        if (raw.format !== 'T20' && raw.format !== 'ODI' && raw.format !== 'Test') return 'format must be T20, ODI or Test';
        format = raw.format;
      }
      const seniorOnly = raw.seniorOnly === undefined || raw.seniorOnly === null ? true : Boolean(raw.seniorOnly);
      // Bare "India upcoming" → men's internationals (never lead with Women).
      let gender: 'male' | 'female' = 'male';
      if (raw.gender !== undefined && raw.gender !== null && raw.gender !== '') {
        if (raw.gender !== 'male' && raw.gender !== 'female') return 'gender must be male or female';
        gender = raw.gender;
      }
      return { team, format, seniorOnly, gender };
    },
    run: async ({ team, format, seniorOnly, gender }) => {
      if (!feeds) {
        return {
          count: 0,
          team,
          format,
          seniorOnly,
          gender,
          matches: [],
          note: 'Upcoming fixtures feed is not available on this server.',
        };
      }
      const collected = await collectUpcomingFromFeeds(feeds, team, gender);
      const all = collected.matches;
      const filtered = team ? all.filter((m) => matchesTeamFilter(m.raw, team)) : all;
      type UpcomingRow = {
        matchId: number | null;
        teams: [string, string];
        opponent: string;
        matchType: string | null;
        series: string | null;
        date: string | null;
        time: string | null;
        venue: string | null;
        statusDetail: string;
        tier: UpcomingTier;
        sortKey: number;
        source: 'latiyal' | 'announced_schedule';
        labelHi?: string;
        labelEn?: string;
      };
      const mapped: UpcomingRow[] = filtered
        .map((m) => {
          const teams: [string, string] = [teamText(m.raw, 'a'), teamText(m.raw, 'b')];
          const series = typeof m.raw.series === 'string' ? m.raw.series : null;
          const date = typeof m.raw.date_wise === 'string' ? m.raw.date_wise : null;
          const time = typeof m.raw.match_time === 'string' ? m.raw.match_time : null;
          const matchType = typeof m.raw.match_type === 'string' ? m.raw.match_type : null;
          const tier = upcomingTier(teams, series);
          return {
            matchId: m.id,
            teams,
            opponent: team ? opponentOf(teams) : teams[1],
            matchType,
            series,
            date,
            time,
            venue: typeof m.raw.venue === 'string' ? m.raw.venue : null,
            statusDetail: typeof m.raw.match_status === 'string' ? m.raw.match_status : 'Upcoming',
            tier,
            sortKey: upcomingSortKey(date, time),
            source: 'latiyal' as const,
          };
        })
        .filter((m) => matchesFormatFilter(m.matchType, format))
        .filter((m) => (seniorOnly ? isMainInternationalFixture(m.teams, m.series, m.matchType) : true))
        .filter((m) => (gender === 'female' ? m.tier === 'women' : m.tier === 'senior_men'));
      mapped.sort((a, b) => a.sortKey - b.sortKey);

      // Latiyal flat upcoming often lags BCCI announcements — India men's schedule fallback.
      let matchesOut: UpcomingRow[] = mapped.slice(0, MAX_UPCOMING);
      let source: 'latiyal' | 'announced_schedule' | 'mixed' = 'latiyal';
      if (matchesOut.length === 0 && gender === 'male' && (!team || isIndiaTeamFilter(team))) {
        const announced = indiaMensUpcomingFromAnnounced(Date.now(), format).slice(0, MAX_UPCOMING);
        if (announced.length > 0) {
          matchesOut = announced;
          source = 'announced_schedule';
        }
      }

      const nextSenior = matchesOut.find((m) => m.tier === 'senior_men') ?? null;
      const nextWomen = matchesOut.find((m) => m.tier === 'women') ?? null;
      const nextAny = matchesOut[0] ?? null;
      const sideLabel = gender === 'female' ? " women's" : " men's";
      return {
        count: matchesOut.length,
        team,
        format,
        seniorOnly,
        gender,
        stale: collected.stale,
        source,
        matches: matchesOut,
        nextSenior,
        nextWomen,
        nextAny,
        note:
          matchesOut.length === 0
            ? team
              ? `No upcoming${sideLabel}${format ? ` ${format}` : ''} senior international matches found for ${team}.`
              : `No upcoming${sideLabel}${format ? ` ${format}` : ''} senior international matches in the feed.`
            : source === 'announced_schedule'
              ? 'From BCCI-announced India men\'s schedule (Latiyal upcoming feed had no senior men rows yet).'
              : undefined,
      };
    },
    label: ({ team, format, gender }) =>
      `Upcoming${gender === 'female' ? ' women' : ' men'}${format ? ` ${format}` : ''}${team ? `: ${team}` : ''}`,
  };

  const getRecentMatches: AiTool<{
    team1: string | null;
    team2: string | null;
    team: string | null;
    seniorOnly: boolean;
  }> = {
    definition: {
      name: 'get_recent_matches',
      description:
        'Recently finished matches from the live feed (yesterday / last night / result). ' +
        'Pass team1+team2 for a specific fixture (e.g. Sri Lanka vs Pakistan), or team for one side. ' +
        'seniorOnly (default true) prefers main senior sides over A-team / U19.',
      parameters: {
        type: 'object',
        properties: {
          team1: { type: 'string', description: 'Optional first team, e.g. "Sri Lanka" or "SL".' },
          team2: { type: 'string', description: 'Optional second team, e.g. "Pakistan" or "PAK".' },
          team: { type: 'string', description: 'Optional single team filter when only one side is named.' },
          seniorOnly: { type: 'boolean', description: 'Prefer senior internationals (default true).' },
        },
        additionalProperties: false,
      },
    },
    parse: (raw) => {
      const read = (key: string): string | null | 'invalid' => {
        if (raw[key] === undefined || raw[key] === null || raw[key] === '') return null;
        if (typeof raw[key] !== 'string' || raw[key].trim().length < 2 || raw[key].trim().length > 40) return 'invalid';
        return raw[key].trim();
      };
      const team1 = read('team1');
      const team2 = read('team2');
      const team = read('team');
      if (team1 === 'invalid' || team2 === 'invalid' || team === 'invalid') return 'team filters must be 2-40 characters';
      const seniorOnly = raw.seniorOnly === undefined || raw.seniorOnly === null ? true : Boolean(raw.seniorOnly);
      return { team1, team2, team, seniorOnly };
    },
    run: async ({ team1, team2, team, seniorOnly }) => {
      if (!feeds) {
        return { count: 0, matches: [], note: 'Recent matches feed is not available on this server.' };
      }
      const feed = await feeds.get('recentMatches', {});
      const parsed = parseMatchList(feed.data);
      const all = parsed?.matches ?? [];
      let filtered = all;
      if (team1 && team2) {
        filtered = all.filter((m) => matchesPairFilter(m.raw, team1, team2));
      } else if (team) {
        filtered = all.filter((m) => matchesTeamFilter(m.raw, team));
      } else if (team1) {
        filtered = all.filter((m) => matchesTeamFilter(m.raw, team1));
      }
      const mapped = filtered.map((m) => {
        const teams: [string, string] = [teamText(m.raw, 'a'), teamText(m.raw, 'b')];
        const series = typeof m.raw.series === 'string' ? m.raw.series : null;
        const date = typeof m.raw.date_wise === 'string' ? m.raw.date_wise : null;
        const time = typeof m.raw.match_time === 'string' ? m.raw.match_time : null;
        const matchType = typeof m.raw.match_type === 'string' ? m.raw.match_type : null;
        const youthOrA = isYouthOrATeamBlob([...teams, series ?? ''].join(' '));
        return {
          matchId: m.id,
          teams,
          matchType,
          series,
          date,
          time,
          venue: typeof m.raw.venue === 'string' ? m.raw.venue : null,
          result: typeof m.raw.result === 'string' && m.raw.result.trim() ? m.raw.result.trim() : null,
          scoreA: typeof m.raw.team_a_scores === 'string' ? m.raw.team_a_scores : null,
          scoreB: typeof m.raw.team_b_scores === 'string' ? m.raw.team_b_scores : null,
          oversA: typeof m.raw.team_a_over === 'string' ? m.raw.team_a_over : null,
          oversB: typeof m.raw.team_b_over === 'string' ? m.raw.team_b_over : null,
          statusDetail: typeof m.raw.match_status === 'string' ? m.raw.match_status : 'Completed',
          sortKey: upcomingSortKey(date, time),
          youthOrA,
        };
      });
      // Prefer senior internationals when asked without "A" / U19.
      const preferred = seniorOnly ? mapped.filter((m) => !m.youthOrA) : mapped;
      const pool = preferred.length > 0 ? preferred : mapped;
      pool.sort((a, b) => b.sortKey - a.sortKey);
      const matchesOut = pool.slice(0, MAX_UPCOMING);
      return {
        count: matchesOut.length,
        team1,
        team2,
        team,
        seniorOnly,
        usedATeamFallback: seniorOnly && preferred.length === 0 && matchesOut.length > 0,
        stale: feed.stale,
        matches: matchesOut,
        top: matchesOut[0] ?? null,
        note:
          matchesOut.length === 0
            ? team1 && team2
              ? `No recent ${team1} vs ${team2} match found in the feed.`
              : 'No recent matches found in the feed.'
            : undefined,
      };
    },
    label: ({ team1, team2, team }) =>
      team1 && team2 ? `Recent: ${team1} vs ${team2}` : team ? `Recent: ${team}` : 'Recent matches',
  };

  const getIccRankings: AiTool<{
    format: 'T20' | 'ODI' | 'Test';
    kind: 'batting' | 'bowling' | 'allrounder';
    gender: 'male' | 'female';
    limit: number;
  }> = {
    definition: {
      name: 'get_icc_rankings',
      description:
        'Official ICC player rankings from the live cricket API (playerRanking feed). ' +
        'Use for "top players in T20/ODI/Test", ICC rankings, best batters/bowlers — not Cricsheet career totals.',
      parameters: {
        type: 'object',
        properties: {
          format: { type: 'string', enum: ['T20', 'ODI', 'Test'] },
          kind: {
            type: 'string',
            enum: ['batting', 'bowling', 'allrounder'],
            description: 'Default batting for "top players".',
          },
          gender: { type: 'string', enum: ['male', 'female'], description: 'Default male.' },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: 'How many rows to return (default 5).' },
        },
        required: ['format'],
        additionalProperties: false,
      },
    },
    parse: (raw) => {
      if (raw.format !== 'T20' && raw.format !== 'ODI' && raw.format !== 'Test') {
        return 'format must be T20, ODI or Test';
      }
      const kind =
        raw.kind === 'bowling' ? 'bowling' : raw.kind === 'allrounder' ? 'allrounder' : 'batting';
      const gender = raw.gender === 'female' ? 'female' : 'male';
      if (gender === 'female' && raw.format === 'Test') {
        return 'women\'s Test ICC player rankings are not available on this feed';
      }
      const limit = raw.limit === undefined ? 5 : parseIntInRange(raw.limit, 1, 20);
      if (limit === null) return 'limit must be an integer from 1 to 20';
      return { format: raw.format, kind, gender, limit };
    },
    run: async ({ format, kind, gender, limit }) => {
      if (!feeds) {
        return {
          format,
          kind,
          gender,
          source: 'icc_player_ranking',
          type: null,
          players: [],
          note: 'Rankings feed is not available on this server.',
        };
      }
      const type = iccPlayerRankingType(format, kind, gender);
      if (!type) {
        return {
          format,
          kind,
          gender,
          source: 'icc_player_ranking',
          type: null,
          players: [],
          note: 'That ICC ranking category is not available.',
        };
      }
      const feed = await feeds.get('playerRanking', { type });
      const players = normalizeIccRankingRows(feed.data).slice(0, limit);
      return {
        format,
        kind,
        gender,
        source: 'icc_player_ranking',
        type,
        count: players.length,
        stale: feed.stale,
        players,
        top: players[0] ?? null,
        note:
          players.length === 0
            ? 'No ICC ranking rows returned for this category.'
            : undefined,
      };
    },
    label: ({ format, kind, gender }) =>
      `ICC ${gender === 'female' ? "women's " : ''}${format} ${kind} rankings`,
  };

  const getMatch: AiTool<{ matchId: string }> = {
    definition: {
      name: 'get_match',
      description: 'Current score, status, batsmen, bowler, target and required rate for one match.',
      parameters: matchIdSchema,
    },
    parse: (raw) => {
      const matchId = parseMatchId(raw.matchId);
      return matchId ? { matchId } : 'matchId must be a numeric id';
    },
    run: async ({ matchId }) => summarizeMatch(await matches.getMatch(matchId)),
    label: ({ matchId }) => `Match ${matchId}`,
  };

  const getScorecard: AiTool<{ matchId: string }> = {
    definition: {
      name: 'get_scorecard',
      description: 'Full batting and bowling scorecard for every innings of one match.',
      parameters: matchIdSchema,
    },
    parse: getMatch.parse,
    run: async ({ matchId }) => summarizeScorecard(await details.getScorecard(matchId)),
    label: ({ matchId }) => `Scorecard ${matchId}`,
  };

  const getCommentary: AiTool<{ matchId: string; limit: number }> = {
    definition: {
      name: 'get_recent_commentary',
      description: 'Latest balls of one match (newest first). Use for "last over" or "what just happened".',
      parameters: {
        type: 'object',
        properties: {
          matchId: { type: 'string', description: 'Numeric match id.' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_COMMENTARY, description: 'Number of balls, default 12.' },
        },
        required: ['matchId'],
        additionalProperties: false,
      },
    },
    parse: (raw) => {
      const matchId = parseMatchId(raw.matchId);
      if (!matchId) return 'matchId must be a numeric id';
      const limit = raw.limit === undefined ? 12 : parseIntInRange(raw.limit, 1, MAX_COMMENTARY);
      return limit === null ? `limit must be an integer from 1 to ${MAX_COMMENTARY}` : { matchId, limit };
    },
    run: async ({ matchId, limit }) => summarizeCommentary(await details.getCommentary(matchId, limit), limit),
    label: ({ matchId }) => `Commentary ${matchId}`,
  };

  return [
    getLiveMatches,
    getUpcomingMatches,
    getRecentMatches,
    getIccRankings,
    getMatch,
    getScorecard,
    getCommentary,
  ] as AiTool[];
}

/**
 * Latiyal playerRanking `type` codes (Postman):
 * 1–3 Test men bat/bowl/AR, 4–6 ODI men, 7–9 T20 men,
 * 10–12 Women's ODI, 13–15 Women's T20.
 */
export function iccPlayerRankingType(
  format: 'T20' | 'ODI' | 'Test',
  kind: 'batting' | 'bowling' | 'allrounder',
  gender: 'male' | 'female',
): string | null {
  const offset = kind === 'bowling' ? 1 : kind === 'allrounder' ? 2 : 0;
  if (gender === 'female') {
    if (format === 'ODI') return String(10 + offset);
    if (format === 'T20') return String(13 + offset);
    return null;
  }
  if (format === 'Test') return String(1 + offset);
  if (format === 'ODI') return String(4 + offset);
  return String(7 + offset);
}

export function normalizeIccRankingRows(data: unknown): Array<{
  rank: number;
  player: string;
  team: string | null;
  rating: number | null;
}> {
  const rows = rankingArray(data);
  const out: Array<{ rank: number; player: string; team: string | null; rating: number | null }> = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const r = row as Record<string, unknown>;
    const player = firstString(r, [
      'player',
      'player_name',
      'name',
      'playerName',
      'full_name',
      'fullname',
    ]);
    if (!player) continue;
    const rankRaw = firstNumber(r, ['rank', 'ranking', 'position', 'pos']);
    const rating = firstNumber(r, ['rating', 'points', 'point', 'icc_rating']);
    const team = firstString(r, ['team', 'team_name', 'country', 'nation', 'teamName']);
    out.push({
      rank: rankRaw && rankRaw > 0 ? Math.trunc(rankRaw) : i + 1,
      player,
      team,
      rating: rating != null && Number.isFinite(rating) ? rating : null,
    });
  }
  out.sort((a, b) => a.rank - b.rank);
  return out;
}

function rankingArray(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  const obj = data as Record<string, unknown>;
  for (const key of ['data', 'ranking', 'rankings', 'players', 'list', 'result']) {
    const v = obj[key];
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const nested = rankingArray(v);
      if (nested.length) return nested;
    }
  }
  return [];
}

function firstString(row: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const v = row[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

function firstNumber(row: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const v = row[key];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}
