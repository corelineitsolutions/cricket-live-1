import { MatchStatus } from '@prisma/client';
import type { MatchDto } from '../matches/dto/match.dto';
import { isChasePhase, matchPhase } from './tools/live-tools';

export type SuggestionLanguage = 'en' | 'hi';
export type SuggestionFormat = 'T20' | 'ODI' | 'Test' | 'other';
export type SuggestionPhase = 'pre_match' | 'first_innings' | 'chase' | 'finished' | 'general';

export interface SuggestionItem {
  id: string;
  question: string;
}

export interface SuggestionsResult {
  language: SuggestionLanguage;
  format: SuggestionFormat;
  phase: SuggestionPhase;
  matchId: string | null;
  battingTeam: string | null;
  teams: string[];
  questions: SuggestionItem[];
}

function teamLabel(team: MatchDto['localTeam']): string {
  return team.shortName?.trim() || team.name?.trim() || 'Team';
}

function battingLabel(match: MatchDto): string | null {
  const id = match.battingTeamSportmonksId;
  if (id === null) return null;
  if (id === match.localTeam.sportmonksId) return teamLabel(match.localTeam);
  if (id === match.visitorTeam.sportmonksId) return teamLabel(match.visitorTeam);
  return null;
}

export function classifyFormat(matchType: string | null | undefined): SuggestionFormat {
  const t = (matchType ?? '').toUpperCase();
  // Latiyal often sends 5day / MDM / Test Match for Tests.
  if (/TEST|5.?DAY|FC|FIRST.?CLASS|MDM/.test(t)) return 'Test';
  if (/ODI|LIST.?A|ONE.?DAY|ODM/.test(t)) return 'ODI';
  if (/T20|IT20|T20I|BLAST|IPL|HUNDRED|T10/.test(t)) return 'T20';
  return 'other';
}

/** Whole overs completed in the current innings (15.2 → 15). Coerces numeric strings. */
export function completedWholeOvers(overs: number | string | null | undefined): number {
  if (overs == null || overs === '') return 0;
  const n = typeof overs === 'number' ? overs : Number(overs);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

/**
 * Overs for milestone chips.
 * Ignores exact "0 ov" when runs are already on the board (common Test feed gap),
 * keeps early 0.x overs, and falls back to crease balls so chips advance
 * (12 ov complete → first 15, not stuck on first 5).
 */
export function matchOversCompleted(match: MatchDto): number {
  const scoreRaw = match.score;
  const score = typeof scoreRaw === 'number' ? scoreRaw : scoreRaw != null ? Number(scoreRaw) : NaN;
  const hasRuns = Number.isFinite(score) && score > 0;

  const meaningful = (ov: number | string | null | undefined): number | null => {
    if (ov == null || ov === '') return null;
    const raw = typeof ov === 'number' ? ov : Number(ov);
    if (!Number.isFinite(raw) || raw < 0) return null;
    // Exact 0 + runs = missing overs field. Keep 0.1–0.5 as early innings (floor 0).
    if (raw === 0 && hasRuns) return null;
    return Math.floor(raw);
  };

  const candidates: number[] = [];
  const top = meaningful(match.overs);
  if (top != null) candidates.push(top);

  const innings = match.innings ?? [];
  if (innings.length > 0) {
    const current =
      (match.currentInning != null ? innings.find((i) => i.inning === match.currentInning) : null) ??
      innings[innings.length - 1];
    const fromInn = meaningful(current?.overs);
    if (fromInn != null) candidates.push(fromInn);
  }

  const faced = (match.batsmen ?? []).reduce((sum, b) => {
    const balls = typeof b.balls === 'number' ? b.balls : Number(b.balls);
    return sum + (Number.isFinite(balls) && balls > 0 ? balls : 0);
  }, 0);
  if (faced > 0) candidates.push(Math.floor(faced / 6));

  return candidates.length > 0 ? Math.max(...candidates) : 0;
}

/**
 * Over-milestone chips (first N overs) by format + innings.
 * T20: 6 (powerplay) → 10 → 15 → 20 (chase stops at 15).
 * ODI: 10 → 15 → … → 50 (chase stops at 30).
 * Test: 5 → 10 → 15 → … (every 5).
 * Once a milestone is complete (oversCompleted >= N), advance to the next slot
 * (e.g. Test at 5.0 ov → chip "first 10", never "first 5").
 */
export function nextFirstOversTarget(
  format: SuggestionFormat,
  oversCompleted: number,
  chase = false,
): number | null {
  let steps: number[];
  if (format === 'T20') {
    steps = chase ? [6, 10, 15] : [6, 10, 15, 20];
  } else if (format === 'ODI') {
    steps = [];
    const max = chase ? 30 : 50;
    for (let n = 10; n <= max; n += 5) steps.push(n);
  } else if (format === 'Test') {
    steps = [];
    for (let n = 5; n <= 90; n += 5) steps.push(n);
  } else {
    steps = chase ? [6, 10, 15] : [6, 10, 15, 20];
  }
  const done = Math.max(0, Math.floor(oversCompleted));
  for (const n of steps) {
    // Milestone reached → skip (5 complete ⇒ next is 10, not 5).
    if (done >= n) continue;
    return n;
  }
  return null;
}

function q(id: string, en: string, hi: string, language: SuggestionLanguage): SuggestionItem {
  return { id, question: language === 'hi' ? hi : en };
}

function firstOversChip(n: number, language: SuggestionLanguage): SuggestionItem {
  return q(
    `m-first-${n}`,
    `How many runs can they score in the first ${n} overs?`,
    `पहले ${n} ओवर में कितने रन बन सकते?`,
    language,
  );
}

/** Minimal upcoming fixture for Ask chips when live/DB snapshot is missing. */
export function upcomingMatchStub(input: {
  matchId: number | string;
  teamA?: string | null;
  teamB?: string | null;
  shortA?: string | null;
  shortB?: string | null;
  matchType?: string | null;
}): MatchDto {
  const id = Number(input.matchId);
  return {
    matchId: Number.isFinite(id) ? id : 0,
    source: 'stored',
    league: null,
    season: null,
    matchType: input.matchType ?? 'T20',
    round: null,
    status: MatchStatus.SCHEDULED,
    statusDetail: 'Not Started',
    isLive: false,
    isFinished: false,
    note: null,
    startTime: null,
    venue: null,
    localTeam: {
      sportmonksId: null,
      name: input.teamA?.trim() || 'Team A',
      shortName: input.shortA?.trim() || null,
      imageUrl: null,
    },
    visitorTeam: {
      sportmonksId: null,
      name: input.teamB?.trim() || 'Team B',
      shortName: input.shortB?.trim() || null,
      imageUrl: null,
    },
    winnerTeamSportmonksId: null,
    innings: [],
    currentInning: null,
    battingTeamSportmonksId: null,
    score: null,
    wickets: null,
    overs: null,
    runRate: null,
    target: null,
    runsRequired: null,
    ballsRemaining: null,
    requiredRunRate: null,
    batsmen: [],
    bowler: null,
    lastUpdatedAt: new Date().toISOString(),
    stale: false,
  };
}

/** Chip questions when the user is not on a match screen. */
export function generalSuggestions(language: SuggestionLanguage): SuggestionsResult {
  const questions = [
    q('g-ipl-2026', 'Who won IPL 2026?', 'IPL 2026 कौन जीता?', language),
    q('g-top-t20', 'Who are the top players in T20?', 'T20 में टॉप प्लेयर कौन हैं?', language),
    q('g-top-odi', 'Who are the top players in ODI?', 'ODI में टॉप प्लेयर कौन हैं?', language),
    q('g-t20-wc', 'Who won the 2026 T20 World Cup?', '2026 T20 विश्व कप कौन जीता?', language),
    q('g-odi-wc', 'Who won the 2023 ODI World Cup?', '2023 ODI विश्व कप कौन जीता?', language),
    q('g-india-upcoming', 'Upcoming India matches?', 'भारत के upcoming मैच कौन से हैं?', language),
  ];
  return {
    language,
    format: 'other',
    phase: 'general',
    matchId: null,
    battingTeam: null,
    teams: [],
    questions,
  };
}

/**
 * Live match Ask chips — situational questions (not live-screen duplicates like
 * projected score / RRR / runs needed / target).
 *
 * Max 6 chips on live match screens.
 * 1st innings: target → batter → (first-N or win%) → H2H → top scorer → dew
 * Chase: win% → first-N → batter → strong position → H2H → top scorer
 */
export function matchSuggestions(match: MatchDto, language: SuggestionLanguage): SuggestionsResult {
  const format = classifyFormat(match.matchType);
  const phase = matchPhase(match);
  const a = teamLabel(match.localTeam);
  const b = teamLabel(match.visitorTeam);
  const bat = battingLabel(match) ?? a;
  const chase = isChasePhase(match) || phase === 'chase';
  // Test uses 5-over slots (5→10→15…). After 8 overs complete, chip must be first 10 — not stuck on 5.
  const oversDone = matchOversCompleted(match);
  const firstN = nextFirstOversTarget(format, oversDone, chase);
  const questions: SuggestionItem[] = [];

  if (phase === 'finished') {
    questions.push(
      q('m-result', `Who won ${a} vs ${b}?`, `${a} बनाम ${b} कौन जीता?`, language),
      q('m-top', 'Who was the top scorer on the scorecard?', 'स्कोरकार्ड पर सबसे ज्यादा रन किसके?', language),
      q('m-h2h', `What is the head-to-head between ${a} and ${b}?`, `${a} और ${b} का हेड-टू-हेड क्या है?`, language),
      q('m-venue', "Show this ground's record from the Cricsheet archive", 'इस मैदान का Cricsheet रिकॉर्ड दिखाओ', language),
    );
  } else if (chase) {
    // Drop RRR / runs-needed / target / next-overs (live screen + noisy). Exactly 6 chips.
    questions.push(
      q('m-win', `What is the win chance for ${a} vs ${b}?`, `${a} बनाम ${b} की जीत संभावना क्या है?`, language),
    );
    if (firstN != null) questions.push(firstOversChip(firstN, language));
    questions.push(
      q('m-batter', 'How is the current batter performing?', 'मौजूदा बल्लेबाज कैसा खेल रहा है?', language),
      q(
        'm-strong',
        'Which team is in a strong position right now?',
        'अभी कौन सी टीम मजबूत स्थिति में है?',
        language,
      ),
      q('m-h2h', `What is the head-to-head between ${a} and ${b}?`, `${a} और ${b} का हेड-टू-हेड?`, language),
      q('m-scorecard', 'Who is the top scorer on the scorecard?', 'स्कोरकार्ड पर टॉप स्कोरर कौन है?', language),
    );
  } else if (phase === 'first_innings') {
    // Drop projected score / score-in-20. Exactly 6 chips (no 7th top-scorer chip).
    questions.push(
      q('m-est-target', `What target might ${bat} set?`, `${bat} कितना target दे सकता है?`, language),
      q('m-batter', 'How is the current batter performing?', 'मौजूदा बल्लेबाज कैसा खेल रहा है?', language),
    );
    if (firstN != null) questions.push(firstOversChip(firstN, language));
    else {
      questions.push(
        q('m-win', `What is the win chance for ${a} vs ${b}?`, `${a} बनाम ${b} की जीत संभावना क्या है?`, language),
      );
    }
    questions.push(
      q('m-h2h', `What is the head-to-head between ${a} and ${b}?`, `${a} और ${b} का हेड-टू-हेड?`, language),
      q('m-scorecard', 'Who is the top scorer on the scorecard?', 'स्कोरकार्ड पर टॉप स्कोरर कौन है?', language),
      q(
        'm-dew',
        'Will dew help the side batting second?',
        'ओस दूसरी पारी में बल्लेबाजी करने वाली टीम की मदद करेगी?',
        language,
      ),
    );
  } else {
    // Upcoming / pre-toss: only toss + fantasy XI (Playing XI often not out yet → archive form OK).
    questions.push(
      q(
        'm-toss',
        `Who might win the toss, ${a} or ${b}?`,
        `टॉस कौन जीत सकता है, ${a} या ${b}?`,
        language,
      ),
      q(
        'm-fantasy',
        `Suggest a Fantasy / Dream11 XI for ${a} vs ${b}`,
        `${a} बनाम ${b} की Fantasy / Dream11 XI बताओ`,
        language,
      ),
    );
  }

  const seen = new Set<string>();
  const unique = questions.filter((item) => {
    const key = item.question.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return {
    language,
    format,
    phase,
    matchId: String(match.matchId),
    battingTeam: bat,
    teams: [a, b],
    questions: unique.slice(0, 6),
  };
}
