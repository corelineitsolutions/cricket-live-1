/** Milestone events we auto-push from homeList (once each per match while enabled). */
export type MatchPushEvent = 'toss' | 'chase' | 'result';

export type HomeListMatchMessages = {
  matchId: number;
  teamA: string;
  teamB: string;
  matchStatus: string | null;
  series: string | null;
  toss: string | null;
  /** First chase line from need_run_ball (not "Match Finished"). */
  chase: string | null;
  result: string | null;
};

export type MatchPushHandled = {
  tossHandled: boolean;
  chaseHandled: boolean;
  resultHandled: boolean;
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

export function extractHomeListMessages(raw: Record<string, unknown>): HomeListMatchMessages | null {
  const matchIdRaw = raw.match_id ?? raw.matchId;
  const matchId = typeof matchIdRaw === 'number' ? matchIdRaw : Number(matchIdRaw);
  if (!Number.isInteger(matchId) || matchId <= 0) return null;

  const toss = clean(raw.toss);
  const need = clean(raw.need_run_ball);
  const result = clean(raw.result);
  const chase = isChaseNeedText(need) ? need : null;

  return {
    matchId,
    teamA: clean(raw.team_a_short) || clean(raw.team_a) || 'Team A',
    teamB: clean(raw.team_b_short) || clean(raw.team_b) || 'Team B',
    matchStatus: clean(raw.match_status),
    series: clean(raw.series),
    toss,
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
  if (event === 'chase') return `Chase — ${vs}`;
  return `Result — ${vs}`;
}
