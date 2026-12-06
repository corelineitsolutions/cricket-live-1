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
  }> = {
    definition: {
      name: 'suggest_fantasy_xi',
      description:
        'Dream11 / fantasy / expert XI / "top 11 khiladi" / who will perform / ILT best player for a match. ' +
        'Prefers Latiyal playing XI / squads when published; otherwise builds a suggested XI from Cricsheet archive form. ' +
        'Not a guarantee. Pass matchId when the user has a match open, or team1+team2, or leagueHint=ILT20.',
      parameters: {
        type: 'object',
        properties: {
          matchId: { type: 'string', description: 'Optional numeric match id.' },
          team1: { type: 'string', description: 'Optional team, e.g. Australia.' },
          team2: { type: 'string', description: 'Optional opponent, e.g. England.' },
          format: { type: 'string', enum: ['T20', 'ODI', 'Test'] },
          leagueHint: { type: 'string', description: 'Optional league, e.g. ILT20.' },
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
      return { matchId, team1, team2, format, leagueHint };
    },
    run: async ({ matchId, team1, team2, format, leagueHint }) => {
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
        const findPair = async (
          endpoint: 'liveMatchList' | 'upcomingMatches' | 'recentMatches',
        ): Promise<{ id: number; raw: Record<string, unknown> } | null> => {
          const feed = await feeds.get(endpoint, {});
          const hit = (parseMatchList(feed.data)?.matches ?? []).find((m) => pairMatches(m.raw, team1, team2));
          return hit ? { id: hit.id, raw: hit.raw } : null;
        };
        try {
          // Fantasy / points asks are usually pre-match — prefer upcoming, then live.
          const upHit = await findPair('upcomingMatches');
          const liveHit = upHit ? null : await findPair('liveMatchList');
          const recentHit = liveHit || upHit ? null : await findPair('recentMatches');
          const hit = upHit ?? liveHit ?? recentHit;
          if (hit) {
            resolvedMatchId = String(hit.id);
            teamA = teamLabel(hit.raw, 'a');
            teamB = teamLabel(hit.raw, 'b');
            matchType = typeof hit.raw.match_type === 'string' ? hit.raw.match_type : matchType;
            matchSource = upHit ? 'upcoming' : liveHit ? 'live' : 'recent';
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

      // History / form fallback when this match's Playing XI is not out yet (pre-match OK).
      if (history && teamA && teamB) {
        const formOpts = { batLimit: 10, bowlLimit: 8, gender: histGender as 'male' | 'female' };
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
          for (const name of names.filter(Boolean)) {
            for (const fmt of formatsToTry) {
              const form = await history.teamRecentPlayers(name, fmt, formOpts);
              const score = form.batters.length + form.bowlers.length;
              if (!best || score > best.batters.length + best.bowlers.length) best = form;
              if (score >= 6) return form;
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
        const [formA, formB] = await Promise.all([loadForm(teamA), loadForm(teamB)]);
        const built = buildXiFromHistory({ teamA, teamB, a: formA, b: formB });
        // Accept partial archive XI (6+) when official fantasy XI is not published yet.
        if (built.xi.length >= 6) {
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
