import { LlmToolCall } from '../llm/llm.types';
import {
  guessEvent,
  guessFormat,
  guessGender,
  guessPlayerName,
  guessYear,
  sanitizeArchiveEvent,
} from '../llm/mock-llm.provider';
import { AiIntentParameters, AiIntentResult } from './ai-intent.types';

function call(id: string, name: string, args: Record<string, unknown>): LlmToolCall {
  return { id, name, arguments: JSON.stringify(args) };
}

function mergePlayerArgs(question: string, params: AiIntentParameters): Record<string, unknown> {
  const name = params.playerName ?? guessPlayerName(question);
  if (!name) return {};
  const args: Record<string, unknown> = { name };
  const cleaned = sanitizeArchiveEvent(params.event ?? guessEvent(question), params.format ?? guessFormat(question));
  const year = params.year ?? guessYear(question);
  // Prefer men's / senior internationals unless the ask names women.
  const gender = params.gender ?? guessGender(question) ?? 'male';
  if (cleaned.format) args.format = cleaned.format;
  if (cleaned.event) args.event = cleaned.event;
  if (gender) args.gender = gender;
  if (year) args.year = year;
  return args;
}

function eventArgs(question: string, params: AiIntentParameters): Record<string, unknown> {
  const event = params.event ?? guessEvent(question);
  if (!event) return {};
  const args: Record<string, unknown> = { event };
  const year = params.year ?? guessYear(question);
  const format = params.format ?? guessFormat(question);
  const gender = params.gender ?? guessGender(question);
  if (year) args.year = year;
  if (format) args.format = format;
  if (gender) args.gender = gender;
  return args;
}

/**
 * Map a validated intent to existing tool calls.
 * matchId always comes from the app context — never from the model.
 */
export function intentToToolCalls(
  intent: AiIntentResult,
  question: string,
  matchId: string | null,
  available: Set<string>,
): LlmToolCall[] {
  if (intent.domain === 'other' || intent.intent === 'out_of_domain') return [];
  // Pitch can fall back to today's live fixture when no match is open.
  if (intent.intent === 'pitch_conditions') {
    if (!available.has('get_pitch_conditions')) {
      return matchId && available.has('get_venue_history')
        ? [call('intent_1', 'get_venue_history', { matchId })]
        : [];
    }
    const args: Record<string, unknown> = {};
    if (matchId) args.matchId = matchId;
    return [call('intent_1', 'get_pitch_conditions', args)];
  }
  if (intent.intent === 'needs_match' || (intent.needsMatch && !matchId)) return [];

  const p = intent.parameters;
  const has = (name: string) => available.has(name);

  switch (intent.intent) {
    case 'calculate_required_rate': {
      if (!has('calculate_required_rate')) return [];
      if (p.runsNeeded != null && p.ballsRemaining != null) {
        return [call('intent_1', 'calculate_required_rate', { runsNeeded: p.runsNeeded, ballsRemaining: p.ballsRemaining })];
      }
      if (p.runsNeeded != null && p.oversRemaining != null) {
        return [call('intent_1', 'calculate_required_rate', { runsNeeded: p.runsNeeded, oversRemaining: p.oversRemaining })];
      }
      return [];
    }
    case 'required_run_rate':
      return matchId && has('get_match') ? [call('intent_1', 'get_match', { matchId })] : [];
    case 'win_probability': {
      if (!has('get_win_probability')) return [];
      if (matchId) return [call('intent_1', 'get_win_probability', { matchId })];
      if (p.team1 && p.team2) {
        return [call('intent_1', 'get_win_probability', { team1: p.team1, team2: p.team2 })];
      }
      return [];
    }
    case 'toss_prediction': {
      if (!has('get_toss_prediction')) return [];
      if (matchId) return [call('intent_1', 'get_toss_prediction', { matchId })];
      if (p.team1 && p.team2) {
        return [call('intent_1', 'get_toss_prediction', { team1: p.team1, team2: p.team2 })];
      }
      return has('get_live_matches') ? [call('intent_1', 'get_live_matches', {})] : [];
    }
    case 'next_wicket': {
      if (!matchId || !has('get_match')) return [];
      const calls = [call('intent_1', 'get_match', { matchId })];
      if (has('get_recent_commentary')) calls.push(call('intent_2', 'get_recent_commentary', { matchId, limit: 6 }));
      return calls;
    }
    case 'project_score': {
      // Small models sometimes label "next N overs" as project_score but still send overs.
      if (p.overs != null && matchId && has('project_next_overs')) {
        return [call('intent_1', 'project_next_overs', { matchId, overs: p.overs })];
      }
      return matchId && has('project_score')
        ? [call('intent_1', 'project_score', { matchId })]
        : matchId && has('get_match')
          ? [call('intent_1', 'get_match', { matchId })]
          : [];
    }
    case 'first_overs_score': {
      if (!matchId || !has('get_first_overs_score')) return [];
      return [call('intent_1', 'get_first_overs_score', { matchId, overs: p.overs ?? 6 })];
    }
    case 'project_next_overs': {
      if (!matchId || !has('project_next_overs')) return [];
      if (p.ballsRemaining != null) {
        return [call('intent_1', 'project_next_overs', { matchId, balls: p.ballsRemaining })];
      }
      return [call('intent_1', 'project_next_overs', { matchId, overs: p.overs ?? 6 })];
    }
    case 'match_summary':
      return matchId && has('get_match') ? [call('intent_1', 'get_match', { matchId })] : [];
    case 'scorecard': {
      if (!matchId || !has('get_match')) return [];
      const calls = [call('intent_1', 'get_match', { matchId })];
      if (has('get_scorecard')) calls.push(call('intent_2', 'get_scorecard', { matchId }));
      return calls;
    }
    case 'current_batters': {
      if (!matchId || !has('get_match')) return [];
      const calls = [call('intent_1', 'get_match', { matchId })];
      if (has('get_scorecard')) calls.push(call('intent_2', 'get_scorecard', { matchId }));
      return calls;
    }
    case 'commentary': {
      if (!matchId || !has('get_match')) return [];
      const calls = [call('intent_1', 'get_match', { matchId })];
      if (has('get_recent_commentary')) calls.push(call('intent_2', 'get_recent_commentary', { matchId, limit: 6 }));
      return calls;
    }
    case 'player_history': {
      if (!has('get_player_history')) return [];
      const args = mergePlayerArgs(question, p);
      if (!args.name) return [];
      return [call('intent_1', 'get_player_history', args)];
    }
    case 'event_results': {
      if (!has('get_event_results')) return [];
      const args = eventArgs(question, p);
      if (!args.event) return [];
      return [call('intent_1', 'get_event_results', args)];
    }
    case 'event_titles': {
      if (!has('get_event_titles')) return [];
      const args = eventArgs(question, p);
      if (!args.event) args.event = 'Indian Premier League';
      return [call('intent_1', 'get_event_titles', args)];
    }
    case 'event_leaders': {
      if (!has('get_event_leaders')) return [];
      const args = eventArgs(question, p);
      if (!args.event) return [];
      args.kind = p.leaderKind ?? 'batting';
      return [call('intent_1', 'get_event_leaders', args)];
    }
    case 'format_leaders': {
      const format = p.format ?? guessFormat(question);
      if (!format) return [];
      const kind = p.leaderKind === 'bowling' ? 'bowling' : 'batting';
      const gender = p.gender ?? guessGender(question) ?? 'male';
      if (has('get_icc_rankings')) {
        return [call('intent_1', 'get_icc_rankings', { format, kind, gender, limit: 5 })];
      }
      if (!has('get_format_leaders')) return [];
      return [call('intent_1', 'get_format_leaders', { format, kind })];
    }
    case 'event_standings': {
      if (!has('get_event_standings')) return [];
      const args = eventArgs(question, p);
      if (!args.event) return [];
      return [call('intent_1', 'get_event_standings', args)];
    }
    case 'head_to_head': {
      if (!has('get_head_to_head')) return [];
      if (p.team1 && p.team2) return [call('intent_1', 'get_head_to_head', { team1: p.team1, team2: p.team2 })];
      if (matchId) return [call('intent_1', 'get_head_to_head', { matchId })];
      return [];
    }
    case 'venue_history':
      if (matchId && has('get_pitch_conditions') && /pitch|condition|weather|पिच|मौसम/i.test(question)) {
        return [call('intent_1', 'get_pitch_conditions', { matchId })];
      }
      return matchId && has('get_venue_history') ? [call('intent_1', 'get_venue_history', { matchId })] : [];
    case 'live_matches':
      return has('get_live_matches') ? [call('intent_1', 'get_live_matches', {})] : [];
    case 'upcoming_matches': {
      if (!has('get_upcoming_matches')) return [];
      const team =
        /\bindia\b|ind\b|bharat|भारत|इंडिया/i.test(question)
          ? 'India'
          : /\baustralia\b|\baus\b/i.test(question)
            ? 'Australia'
            : null;
      // Default men's senior internationals unless the ask names women/महिला.
      const gender = p.gender ?? guessGender(question) ?? 'male';
      const args: Record<string, unknown> = { seniorOnly: true, gender };
      if (team) args.team = team;
      const format = p.format ?? guessFormat(question);
      if (format) args.format = format;
      return [call('intent_1', 'get_upcoming_matches', args)];
    }
    case 'recent_matches': {
      if (!has('get_recent_matches')) return [];
      if (p.team1 && p.team2) return [call('intent_1', 'get_recent_matches', { team1: p.team1, team2: p.team2 })];
      return [call('intent_1', 'get_recent_matches', {})];
    }
    case 'fantasy_xi': {
      if (!has('suggest_fantasy_xi')) return [];
      const args: Record<string, unknown> = {};
      if (matchId) args.matchId = matchId;
      if (p.team1) args.team1 = p.team1;
      if (p.team2) args.team2 = p.team2;
      if (p.format) args.format = p.format;
      else {
        const format = guessFormat(question);
        if (format) args.format = format;
      }
      return [call('intent_1', 'suggest_fantasy_xi', args)];
    }
    default:
      return [];
  }
}
