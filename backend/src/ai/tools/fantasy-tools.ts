import type { FeedsService } from '../../feeds/feeds.service';
import type { HistoryFormat, HistoryQueryService } from '../../history/history-query.service';
import { asRecord, parseMatchList } from '../../latiyal/latiyal.validation';
import type { MatchesService } from '../../matches/matches.service';
import { AiTool, parseMatchId } from './ai-tool.types';
import { expandTeamAlias } from './live-tools';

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
  }> = {
    definition: {
      name: 'suggest_fantasy_xi',
      description:
        'Dream11 / fantasy / expert XI / "top 11 khiladi" / who will perform for a match. ' +
        'Prefers Latiyal playing XI / squads when published; otherwise builds a suggested XI from Cricsheet archive form. ' +
        'Not a guarantee. Pass matchId when the user has a match open, or team1+team2 (e.g. Australia, England).',
      parameters: {
        type: 'object',
        properties: {
          matchId: { type: 'string', description: 'Optional numeric match id.' },
          team1: { type: 'string', description: 'Optional team, e.g. Australia.' },
          team2: { type: 'string', description: 'Optional opponent, e.g. England.' },
          format: { type: 'string', enum: ['T20', 'ODI', 'Test'] },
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
      return { matchId, team1, team2, format };
    },
    run: async ({ matchId, team1, team2, format }) => {
      let resolvedMatchId = matchId;
      let teamA = team1;
      let teamB = team2;
      let matchType: string | null = format;
      let matchSource: 'open_match' | 'live' | 'upcoming' | 'recent' | 'teams_only' = matchId
        ? 'open_match'
        : 'teams_only';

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
        const findPair = async (
          endpoint: 'liveMatchList' | 'upcomingMatches' | 'recentMatches',
        ): Promise<{ id: number; raw: Record<string, unknown> } | null> => {
          const feed = await feeds.get(endpoint, {});
          const hit = (parseMatchList(feed.data)?.matches ?? []).find((m) => pairMatches(m.raw, team1, team2));
          return hit ? { id: hit.id, raw: hit.raw } : null;
        };
        try {
          const liveHit = await findPair('liveMatchList');
          const upHit = liveHit ? null : await findPair('upcomingMatches');
          const recentHit = liveHit || upHit ? null : await findPair('recentMatches');
          const hit = liveHit ?? upHit ?? recentHit;
          if (hit) {
            resolvedMatchId = String(hit.id);
            teamA = teamLabel(hit.raw, 'a');
            teamB = teamLabel(hit.raw, 'b');
            matchType = typeof hit.raw.match_type === 'string' ? hit.raw.match_type : matchType;
            matchSource = liveHit ? 'live' : upHit ? 'upcoming' : 'recent';
          }
        } catch {
          /* optional feeds */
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
      const womenFixture = /women|\bwomen\b|\bwbbl\b|\bwpl\b|scorchers women|heat women|-w\b/i.test(
        `${teamA ?? ''} ${teamB ?? ''} ${matchType ?? ''}`,
      );
      const histGender: 'male' | 'female' = womenFixture ? 'female' : 'male';

      // Prefer API XI when we have enough names.
      if (playingXi.length >= 8) {
        const names = playingXi.slice(0, 11).map((p) => p.name);
        return {
          available: true,
          source: 'latiyal_playing_xi',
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

      if (squads.length >= 8 && !history) {
        return {
          available: true,
          source: 'latiyal_squads',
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

      // History / form fallback (and to rank squad names when present).
      if (history && teamA && teamB) {
        const formOpts = { batLimit: 8, bowlLimit: 6, gender: histGender as 'male' | 'female' };
        const loadForm = async (team: string) => {
          let form = await history.teamRecentPlayers(team, histFormat, formOpts);
          // "Perth Scorchers Women" may be stored as "Perth Scorchers" in Cricsheet.
          if (form.batters.length === 0 && form.bowlers.length === 0 && /women/i.test(team)) {
            form = await history.teamRecentPlayers(team.replace(/\s*women\s*$/i, '').trim(), histFormat, formOpts);
          }
          return form;
        };
        const [formA, formB] = await Promise.all([loadForm(teamA), loadForm(teamB)]);
        const built = buildXiFromHistory({ teamA, teamB, a: formA, b: formB });
        if (built.xi.length > 0) {
          return {
            available: true,
            source: playingXi.length || squads.length ? 'blended_api_and_history' : 'history_form',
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
              (playingXi.length || squads.length
                ? ' API squad/XI incomplete — ranked with archive form.'
                : ' No fantasy/Playing XI in API — built from Cricsheet archive form.'),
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
