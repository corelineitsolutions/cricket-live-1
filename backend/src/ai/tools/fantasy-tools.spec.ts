import { describe, expect, it } from 'vitest';
import { buildXiFromLiveForm, parseFantasyPlayerFeed, parseSeriesStatLeaders, pitchBowlingLean } from './fantasy-tools';
import { scoreFixturePair } from './live-tools';
import { guessFantasyTeam, planAskTools, wantsFantasyXi } from '../llm/mock-llm.provider';

describe('fantasy XI routing', () => {
  const tools = new Set(['suggest_fantasy_xi', 'get_event_titles', 'get_event_leaders', 'get_event_results', 'get_match', 'get_player_history', 'project_score', 'get_win_probability']);

  it('detects Dream11 / top-11 / performance asks', () => {
    expect(wantsFantasyXi('t20 eng. vs. aus. teem. dream. 11')).toBe(true);
    expect(wantsFantasyXi('Australia England aaj ke match mein top 11 Khiladi')).toBe(true);
    expect(wantsFantasyXi('Australia England aaj ke match mein kaun performance dega')).toBe(true);
    expect(wantsFantasyXi('final Expert winning team generate')).toBe(true);
    expect(wantsFantasyXi('final fantasy winning team 11 player confirm')).toBe(true);
    expect(wantsFantasyXi('How many wicketkeepers should I pick in fantasy cricket?')).toBe(false);
    expect(wantsFantasyXi('PS w vs BH w me konsa player chalega')).toBe(true);
    expect(wantsFantasyXi('who will be the top 5 batters form ps-w vs bh-w match')).toBe(true);
    expect(wantsFantasyXi('indw-u19 kaun sa player jyada point dega')).toBe(true);
    expect(wantsFantasyXi('INDW-u19 is time mein कौन-कौन Sa player point dega')).toBe(true);
    expect(wantsFantasyXi('in dream team')).toBe(true);
    expect(wantsFantasyXi('today ilt match best player')).toBe(true);
    expect(wantsFantasyXi('kon jada run marega')).toBe(true);
    expect(wantsFantasyXi('आज ke match me kon jada run bana shakta he')).toBe(true);
    expect(wantsFantasyXi('kon jada wicket lega')).toBe(true);
  });

  it('routes top batter/bowler form asks with focus, not project_score', () => {
    const bat = planAskTools('DC vs SW kon jada run marega', null, tools, { strict: true });
    expect(bat[0]?.name).toBe('suggest_fantasy_xi');
    expect(JSON.parse(bat[0]!.arguments)).toMatchObject({
      focus: 'batter',
      team1: 'Dubai Capitals',
      team2: 'Sharjah Warriors',
    });
    const today = planAskTools('आज ke match me kon jada run bana shakta he', '15292', tools, { strict: true });
    expect(today[0]?.name).toBe('suggest_fantasy_xi');
    expect(JSON.parse(today[0]!.arguments)).toMatchObject({ focus: 'batter', matchId: '15292' });
    const jaada = planAskTools('konsa player sabse jaada run banaa sakta hai', '15292', tools, { strict: true });
    expect(jaada[0]?.name).toBe('suggest_fantasy_xi');
    expect(JSON.parse(jaada[0]!.arguments)).toMatchObject({ focus: 'batter', matchId: '15292' });
    const bowl = planAskTools('kon jada wicket lega', '15292', tools, { strict: true });
    expect(bowl[0]?.name).toBe('suggest_fantasy_xi');
    expect(JSON.parse(bowl[0]!.arguments)).toMatchObject({ focus: 'bowler', matchId: '15292' });
    const total = planAskTools('kitane run marega', '15292', tools, { strict: true });
    expect(total[0]?.name).toBe('project_score');
  });

  it('scores DC vs SW against Dubai Capitals fixture automatically', () => {
    const raw = {
      team_a: 'Dubai Capitals',
      team_a_short: 'DC',
      team_b: 'Sharjah Warriorz',
      team_b_short: 'SW',
    };
    expect(scoreFixturePair(raw, 'DC', 'SW')).toBeGreaterThan(100);
    expect(scoreFixturePair(raw, 'dc', 'sw')).toBeGreaterThan(100);
    expect(pitchBowlingLean('Dusty surface, spinners will enjoy turn')).toBe('spin');
    expect(pitchBowlingLean('Green track with good bounce for pacers')).toBe('pace');
  });

  it('routes fantasy asks to suggest_fantasy_xi not event titles/leaders', () => {
    for (const q of [
      't20 eng vs aus dream 11',
      '2 December eng vs aus teem dream11',
      'Australia England aaj ke match mein top 11 Khiladi',
      'Australia England aaj ke match mein kaun performance dega',
      'final fantasy winning team 11 player confirm',
      'wbbl 2026 PS-W vs BH-W today match best 11 player in dream team',
      'psw vs bhw 3.december.ka.top.plaer',
      'PS w vs BH w me konsa player chalega',
      'indw-u19 kaun sa player jyada point dega',
    ]) {
    const calls = planAskTools(q, null, tools, { strict: true });
      expect(calls[0]?.name, q).toBe('suggest_fantasy_xi');
      const args = JSON.parse(calls[0]!.arguments);
      if (/ps|bh/i.test(q)) {
        expect(args.team1, q).toMatch(/Perth Scorchers/i);
        expect(args.team2, q).toMatch(/Brisbane Heat/i);
      }
      if (/indw/i.test(q)) {
        expect(args.team1, q).toMatch(/India Women U19/i);
      }
    }
    const withMatch = planAskTools('final Expert winning team generate', '15292', tools, { strict: true });
    expect(withMatch[0]?.name).toBe('suggest_fantasy_xi');
    expect(JSON.parse(withMatch[0]!.arguments)).toMatchObject({ matchId: '15292' });
    expect(guessFantasyTeam('indw-u19 kaun sa player jyada point dega')).toBe('India Women U19');
  });
});

describe('buildXiFromLiveForm', () => {
  it('ranks live batters and bowlers for point leans', () => {
    const built = buildXiFromLiveForm({
      teamA: 'India Women U19',
      teamB: 'England Women U19',
      batsmen: [
        { name: 'A Batter', runs: 45, team: 'India Women U19' },
        { name: 'B Batter', runs: 12, team: 'India Women U19' },
      ],
      bowlers: [{ name: 'C Bowler', wickets: 3, team: 'England Women U19' }],
    });
    expect(built.xi[0]?.name).toBe('A Batter');
    expect(built.captain).toBe('A Batter');
    expect(built.xi.map((p) => p.name)).toEqual(expect.arrayContaining(['C Bowler']));
  });
});

describe('parseFantasyPlayerFeed', () => {
  it('flattens nested Latiyal XI / squad shapes', () => {
    const players = parseFantasyPlayerFeed({
      team_a: {
        team_name: 'Australia',
        player: [
          { name: 'Travis Head', role: 'BAT' },
          { player_name: 'Pat Cummins', play_role: 'BOWL' },
        ],
      },
      team_b: {
        team: 'England',
        batsman: [{ name: 'Jos Buttler' }],
      },
    });
    expect(players.map((p) => p.name)).toEqual(
      expect.arrayContaining(['Travis Head', 'Pat Cummins', 'Jos Buttler']),
    );
  });
});

describe('parseSeriesStatLeaders', () => {
  it('reads Most Runs rows from Latiyal series stats', () => {
    const rows = parseSeriesStatLeaders(
      [
        { player: 'Rohit Sharma', team: 'India', runs: '295' },
        { player_name: 'Virat Kohli', team_name: 'India', runs: 210 },
      ],
      ['runs', 'run'],
    );
    expect(rows[0]).toMatchObject({ name: 'Rohit Sharma', value: 295 });
    expect(rows[1]?.name).toBe('Virat Kohli');
  });
});
