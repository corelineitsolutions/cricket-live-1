/** Milestone events we auto-push (once each per match / player while enabled). */
export type MatchPushEvent = 'toss' | 'match_start' | 'chase' | 'result' | 'fifty' | 'hundred' | 'fivefer';

export type HomeListMatchMessages = {
  matchId: number;
  teamA: string;
  teamB: string;
  matchStatus: string | null;
  series: string | null;
  toss: string | null;
  /** First ball bowled — match underway. */
  matchStart: string | null;
  /** 2nd innings started (need_run_ball chase line, or both sides have faced balls). */
  chase: string | null;
  result: string | null;
};

export type MatchPushHandled = {
  tossHandled: boolean;
  matchStartHandled: boolean;
  chaseHandled: boolean;
  resultHandled: boolean;
};

/** Minimal scorecard shape for player milestones (avoids coupling to full DTO in tests). */
export type MilestoneScorecardInning = {
  inning: number;
  batting: Array<{
    sportmonksId: number;
    name: string | null;
    runs: number;
    atCrease?: boolean;
  }>;
  bowling: Array<{
    sportmonksId: number;
    name: string | null;
    wickets: number;
    runs: number;
  }>;
};

export type PlayerMilestonePush = {
  event: 'fifty' | 'hundred' | 'fivefer';
  key: string;
  body: string;
};

function clean(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  return t ? t : null;
}

/** True when need_run_ball is a chase requirement (post 1st innings), not a finished stub. */
export function isChaseNeedText(text: string | null | undefined): boolean {
  if (!text) return false;
  const t = text.trim();
  if (!t) return false;
  if (/match\s+finished/i.test(t)) return false;
  return /\bneed\b/i.test(t) && /\bruns?\b/i.test(t);
}


function parseOvers(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/** True once at least one legal ball has been bowled in the match. */
export function isFirstBallDone(raw: Record<string, unknown>): boolean {
  const a = parseOvers(raw.team_a_over);
  const b = parseOvers(raw.team_b_over);
  if (a > 0 || b > 0) return true;
  // Some feeds keep overs as "0.1" strings already covered; also accept ball counters.
  for (const key of ['team_a_ball', 'team_b_ball', 'balls', 'ball']) {
    const n = Number(raw[key]);
    if (Number.isFinite(n) && n > 0) return true;
  }
  return false;
}

/** 2nd innings underway: chase need line, current inning >= 2, or both sides have overs. */
export function isSecondInningsStarted(raw: Record<string, unknown>): boolean {
  if (isChaseNeedText(clean(raw.need_run_ball))) return true;
  const inn = Number(raw.current_inning ?? raw.currentInning ?? raw.inning ?? 0);
  if (Number.isFinite(inn) && inn >= 2) return true;
  const a = parseOvers(raw.team_a_over);
  const b = parseOvers(raw.team_b_over);
  return a > 0 && b > 0;
}


export function extractHomeListMessages(raw: Record<string, unknown>): HomeListMatchMessages | null {
  const matchIdRaw = raw.match_id ?? raw.matchId;
  const matchId = typeof matchIdRaw === 'number' ? matchIdRaw : Number(matchIdRaw);
  if (!Number.isInteger(matchId) || matchId <= 0) return null;

  const teamA = clean(raw.team_a_short) || clean(raw.team_a) || 'Team A';
  const teamB = clean(raw.team_b_short) || clean(raw.team_b) || 'Team B';
  const toss = clean(raw.toss);
  const need = clean(raw.need_run_ball);
  const result = clean(raw.result);
  const vs = `${teamA} vs ${teamB}`;
  let chase: string | null = null;
  if (isChaseNeedText(need)) chase = need;
  else if (isSecondInningsStarted(raw)) chase = `${vs} — 2nd innings started.`;
  // Chase / 2nd innings implies first ball already happened (homeList often omits overs mid-chase).
  const matchStart =
    isFirstBallDone(raw) || chase ? `${vs} — 1st innings started.` : null;

  return {
    matchId,
    teamA,
    teamB,
    matchStatus: clean(raw.match_status),
    series: clean(raw.series),
    toss,
    matchStart,
    chase,
    result,
  };
}

/**
 * When admin turns alerts ON mid-match, mark already-visible milestones as handled
 * so we do not backfill toss/chase — only future transitions fire.
 */
export function baselineHandled(messages: HomeListMatchMessages): MatchPushHandled {
  return {
    tossHandled: Boolean(messages.toss),
    matchStartHandled: Boolean(messages.matchStart),
    chaseHandled: Boolean(messages.chase),
    resultHandled: Boolean(messages.result),
  };
}

export function nextPushEvents(
  messages: HomeListMatchMessages,
  handled: MatchPushHandled,
): Array<{ event: MatchPushEvent; body: string }> {
  const out: Array<{ event: MatchPushEvent; body: string }> = [];
  if (messages.toss && !handled.tossHandled) {
    out.push({ event: 'toss', body: messages.toss });
  }
  // Never backfill "match started" once 2nd innings is already visible.
  if (messages.matchStart && !handled.matchStartHandled && !messages.chase) {
    out.push({ event: 'match_start', body: messages.matchStart });
  }
  if (messages.chase && !handled.chaseHandled) {
    out.push({ event: 'chase', body: messages.chase });
  }
  if (messages.result && !handled.resultHandled) {
    out.push({ event: 'result', body: messages.result });
  }
  return out;
}

export function pushTitle(messages: HomeListMatchMessages, event: MatchPushEvent): string {
  const vs = `${messages.teamA} vs ${messages.teamB}`;
  if (event === 'toss') return `Toss — ${vs}`;
  if (event === 'match_start') return `Match started — ${vs}`;
  if (event === 'chase') return `2nd innings — ${vs}`;
  if (event === 'result') return `Result — ${vs}`;
  if (event === 'fifty') return `Fifty — ${vs}`;
  if (event === 'hundred') return `Century — ${vs}`;
  return `5 wickets — ${vs}`;
}

/** Marker stored in milestonesSent after the first scorecard snapshot is locked in. */
export const PLAYER_MILESTONES_SEEDED = '__seeded__';

export function parseMilestonesSent(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === 'string' && x.length > 0);
}

export function isPlayerMilestonesSeeded(sent: Iterable<string>): boolean {
  return parseMilestonesSent([...sent]).includes(PLAYER_MILESTONES_SEEDED);
}

function playerLabel(name: string | null | undefined, id: number): string {
  const n = typeof name === 'string' ? name.trim() : '';
  return n || `Player ${id}`;
}

export function scorecardHasPlayers(innings: MilestoneScorecardInning[]): boolean {
  return (innings ?? []).some(
    (inn) => (inn.batting?.length ?? 0) > 0 || (inn.bowling?.length ?? 0) > 0,
  );
}

/** All fifty / hundred / fivefer keys currently visible on the scorecard (for mid-match baseline). */
export function listReachedMilestoneKeys(innings: MilestoneScorecardInning[]): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const add = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    keys.push(key);
  };
  for (const inn of innings) {
    const i = Number.isFinite(inn.inning) ? Math.trunc(inn.inning) : 0;
    for (const bat of inn.batting ?? []) {
      const id = Number(bat.sportmonksId);
      if (!Number.isInteger(id) || id <= 0) continue;
      const runs = Number(bat.runs) || 0;
      if (runs >= 50) add(`fifty:${id}:i${i}`);
      if (runs >= 100) add(`hundred:${id}:i${i}`);
    }
    for (const bowl of inn.bowling ?? []) {
      const id = Number(bowl.sportmonksId);
      if (!Number.isInteger(id) || id <= 0) continue;
      const wkts = Number(bowl.wickets) || 0;
      if (wkts >= 5) add(`fivefer:${id}:i${i}`);
    }
  }
  return keys;
}

/** Snapshot already-reached player marks + seeded flag (no notifications). */
export function seedPlayerMilestoneState(innings: MilestoneScorecardInning[]): string[] {
  return [...listReachedMilestoneKeys(innings), PLAYER_MILESTONES_SEEDED];
}

/**
 * New player milestones not yet in `sent`.
 * Crossing 100 in one poll emits fifty then hundred if fifty was not already sent.
 */
export function nextPlayerMilestoneEvents(
  innings: MilestoneScorecardInning[],
  sent: Iterable<string>,
): PlayerMilestonePush[] {
  const already = new Set(parseMilestonesSent([...sent]));
  const out: PlayerMilestonePush[] = [];
  const queued = new Set<string>();

  const push = (ev: PlayerMilestonePush) => {
    if (already.has(ev.key) || queued.has(ev.key)) return;
    queued.add(ev.key);
    out.push(ev);
  };

  for (const inn of innings) {
    const i = Number.isFinite(inn.inning) ? Math.trunc(inn.inning) : 0;
    for (const bat of inn.batting ?? []) {
      const id = Number(bat.sportmonksId);
      if (!Number.isInteger(id) || id <= 0) continue;
      const runs = Number(bat.runs) || 0;
      const name = playerLabel(bat.name, id);
      const star = bat.atCrease ? '*' : '';
      if (runs >= 50) {
        push({
          event: 'fifty',
          key: `fifty:${id}:i${i}`,
          body: `${name} scores a fifty (${runs}${star}).`,
        });
      }
      if (runs >= 100) {
        push({
          event: 'hundred',
          key: `hundred:${id}:i${i}`,
          body: `${name} scores a century (${runs}${star}).`,
        });
      }
    }
    for (const bowl of inn.bowling ?? []) {
      const id = Number(bowl.sportmonksId);
      if (!Number.isInteger(id) || id <= 0) continue;
      const wkts = Number(bowl.wickets) || 0;
      if (wkts < 5) continue;
      const runs = Number(bowl.runs) || 0;
      const name = playerLabel(bowl.name, id);
      push({
        event: 'fivefer',
        key: `fivefer:${id}:i${i}`,
        body: `${name} takes 5 wickets (${wkts}/${runs}).`,
      });
    }
  }
  return out;
}

/**
 * First scorecard after enable only seeds (suppresses catch-up like 1st-inn 50s).
 * Later polls emit only newly crossed 50 / 100 / 5-fors.
 */
export function resolvePlayerMilestones(
  innings: MilestoneScorecardInning[],
  sent: Iterable<string>,
):
  | { action: 'wait' }
  | { action: 'seed'; milestonesSent: string[] }
  | { action: 'emit'; events: PlayerMilestonePush[]; milestonesSent: string[] } {
  const current = parseMilestonesSent([...sent]);
  if (!isPlayerMilestonesSeeded(current)) {
    if (!scorecardHasPlayers(innings)) return { action: 'wait' };
    return { action: 'seed', milestonesSent: seedPlayerMilestoneState(innings) };
  }
  const events = nextPlayerMilestoneEvents(innings, current);
  if (events.length === 0) return { action: 'wait' };
  return {
    action: 'emit',
    events,
    milestonesSent: [...current, ...events.map((e) => e.key)],
  };
}
