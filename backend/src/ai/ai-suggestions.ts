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
  if (/TEST|FC|FIRST.?CLASS/.test(t)) return 'Test';
  if (/ODI|LIST.?A|ONE.?DAY/.test(t)) return 'ODI';
  if (/T20|IT20|T20I|BLAST|IPL|HUNDRED/.test(t)) return 'T20';
  return 'other';
}

/** Whole overs completed in the current innings (15.2 → 15). */
export function completedWholeOvers(overs: number | null | undefined): number {
  if (overs == null || !Number.isFinite(overs) || overs < 0) return 0;
  return Math.floor(overs);
}

/**
 * Over-milestone chips (first N overs) by format + innings.
 * T20 1st: 1 → 10 → 15 → 20. T20 chase: 6 → 10 → 15.
 * ODI 1st: 10 → 15 → … → 50. ODI chase: 10 → 15 → … → 30.
 * Test: 5 → 10 → 15 → … (every 5).
 */
export function nextFirstOversTarget(
  format: SuggestionFormat,
  oversCompleted: number,
  chase = false,
): number | null {
  let steps: number[];
  if (format === 'T20') {
    steps = chase ? [6, 10, 15] : [1, 10, 15, 20];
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
  for (const n of steps) {
    if (oversCompleted < n) return n;
  }
  return null;
}

function q(id: string, en: string, hi: string, language: SuggestionLanguage): SuggestionItem {
  return { id, question: language === 'hi' ? hi : en };
}

function firstOversChip(n: number, language: SuggestionLanguage): SuggestionItem {
  return q(
    `m-first-${n}`,
    `How many runs in the first ${n} overs?`,
    `पहले ${n} ओवर में कितने रन?`,
    language,
  );
}

/** Chip questions when the user is not on a match screen. */
export function generalSuggestions(language: SuggestionLanguage): SuggestionsResult {
  const questions = [
    q('g-ipl-2025', 'Who won IPL 2025?', 'IPL 2025 कौन जीता?', language),
    q('g-orange-2026', 'Who is leading the Orange Cap in IPL 2026?', 'IPL 2026 में ऑरेंज कैप में कौन आगे है?', language),
    q('g-purple-2026', 'Who has the most wickets in IPL 2026?', 'IPL 2026 में सबसे ज्यादा विकेट किसके पास हैं?', language),
    q('g-t20-wc-2024', 'Who won the T20 World Cup 2024?', 'T20 विश्व कप 2024 कौन जीता?', language),
    q('g-kohli-ipl', 'How many hundreds has Virat Kohli scored in the IPL?', 'विराट कोहली ने IPL में कितने शतक लगाए?', language),
    q('g-live', 'Which matches are live right now?', 'अभी कौन से मैच लाइव हैं?', language),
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
 * 1st innings: target might set → batter → win% → H2H → next wicket → dew → first-N → top scorer
 * Chase: win% → first-N → next wicket → strong position → H2H → top scorer → batter
 */
export function matchSuggestions(match: MatchDto, language: SuggestionLanguage): SuggestionsResult {
  const format = classifyFormat(match.matchType);
  const phase = matchPhase(match);
  const a = teamLabel(match.localTeam);
  const b = teamLabel(match.visitorTeam);
  const bat = battingLabel(match) ?? a;
  const chase = isChasePhase(match) || phase === 'chase';
  const oversDone = completedWholeOvers(match.overs);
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
    // Image 2: drop RRR / runs-needed / target (already on live screen).
    questions.push(
      q('m-win', `What is the win chance for ${a} vs ${b}?`, `${a} बनाम ${b} की जीत संभावना क्या है?`, language),
    );
    if (firstN != null) questions.push(firstOversChip(firstN, language));
    questions.push(
      q('m-next-wkt', 'Next wicket kab hoga?', 'अगला विकेट कब होगा?', language),
      q(
        'm-strong',
        'Which team is in a strong position right now?',
        'अभी कौन सी टीम मजबूत स्थिति में है?',
        language,
      ),
      q('m-h2h', `What is the head-to-head between ${a} and ${b}?`, `${a} और ${b} का हेड-टू-हेड?`, language),
      q('m-scorecard', 'Who is the top scorer on the scorecard?', 'स्कोरकार्ड पर टॉप स्कोरर कौन है?', language),
      q('m-batter', 'How is the current batter performing?', 'मौजूदा बल्लेबाज कैसा खेल रहा है?', language),
    );
  } else if (phase === 'first_innings') {
    // Image 1: drop projected score + bare "first 20 / score in 20" duplicates.
    questions.push(
      q('m-est-target', `What target might ${bat} set?`, `${bat} कितना target दे सकता है?`, language),
      q('m-batter', 'How is the current batter performing?', 'मौजूदा बल्लेबाज कैसा खेल रहा है?', language),
      q('m-win', `What is the win chance for ${a} vs ${b}?`, `${a} बनाम ${b} की जीत संभावना क्या है?`, language),
      q('m-h2h', `What is the head-to-head between ${a} and ${b}?`, `${a} और ${b} का हेड-टू-हेड?`, language),
      q('m-next-wkt', 'Next wicket kab hoga?', 'अगला विकेट कब होगा?', language),
      q(
        'm-dew',
        'Will dew help the side batting second?',
        'ओस दूसरी पारी में बल्लेबाजी करने वाली टीम की मदद करेगी?',
        language,
      ),
    );
    if (firstN != null) questions.push(firstOversChip(firstN, language));
    questions.push(
      q('m-scorecard', 'Who is the top scorer on the scorecard?', 'स्कोरकार्ड पर टॉप स्कोरर कौन है?', language),
    );
  } else {
    questions.push(
      q('m-toss', `Who might win the toss, ${a} or ${b}?`, `टॉस कौन जीत सकता है, ${a} या ${b}?`, language),
      q('m-win-pre', `Who is favoured to win ${a} vs ${b}?`, `${a} बनाम ${b} में कौन जीत सकता है?`, language),
      q('m-h2h', `What is the head-to-head between ${a} and ${b}?`, `${a} और ${b} का हेड-टू-हेड क्या है?`, language),
      q('m-venue', "Show this ground's record from the Cricsheet archive", 'इस मैदान का Cricsheet रिकॉर्ड दिखाओ', language),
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
    questions: unique.slice(0, 8),
  };
}
