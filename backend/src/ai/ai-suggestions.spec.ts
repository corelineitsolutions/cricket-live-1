import type { MatchDto } from '../matches/dto/match.dto';
import {
  classifyFormat,
  completedWholeOvers,
  generalSuggestions,
  matchOversCompleted,
  matchSuggestions,
  nextFirstOversTarget,
} from './ai-suggestions';

function baseMatch(over: Partial<MatchDto> = {}): MatchDto {
  return {
    matchId: 14193,
    source: 'live',
    league: null,
    season: null,
    matchType: 'ODI',
    round: null,
    status: 'LIVE',
    statusDetail: 'Live',
    isLive: true,
    isFinished: false,
    note: null,
    startTime: null,
    venue: null,
    localTeam: { sportmonksId: 1, name: 'Canada', shortName: 'CAN', imageUrl: null },
    visitorTeam: { sportmonksId: 2, name: 'Nepal', shortName: 'NEP', imageUrl: null },
    winnerTeamSportmonksId: null,
    innings: [{ inning: 1, teamSportmonksId: 1, score: 232, wickets: 5, overs: 46.3 }],
    currentInning: 1,
    battingTeamSportmonksId: 1,
    score: 232,
    wickets: 5,
    overs: 46.3,
    runRate: 5.0,
    target: null,
    runsRequired: null,
    ballsRemaining: null,
    requiredRunRate: null,
    batsmen: [],
    bowler: null,
    lastUpdatedAt: new Date().toISOString(),
    stale: false,
    ...over,
  } as MatchDto;
}

describe('ai-suggestions', () => {
  it('classifies formats', () => {
    expect(classifyFormat('T20')).toBe('T20');
    expect(classifyFormat('ODI')).toBe('ODI');
    expect(classifyFormat('Test')).toBe('Test');
    expect(classifyFormat('5day')).toBe('Test');
    expect(classifyFormat('Test Match')).toBe('Test');
    expect(classifyFormat('MDM')).toBe('Test');
  });

  it('returns general chips without a match', () => {
    const res = generalSuggestions('en');
    expect(res.phase).toBe('general');
    expect(res.questions).toHaveLength(6);
    const text = res.questions.map((q) => q.question).join(' | ');
    expect(text).toMatch(/IPL 2026/i);
    expect(text).toMatch(/top players in T20/i);
    expect(text).toMatch(/top players in ODI/i);
    expect(text).toMatch(/2026 T20 World Cup/i);
    expect(text).toMatch(/2023 ODI World Cup/i);
    expect(text).toMatch(/Upcoming India/i);
  });

  it('upcoming / pre_match chips are only toss + fantasy XI', () => {
    const res = matchSuggestions(
      baseMatch({
        isLive: false,
        status: 'SCHEDULED' as MatchDto['status'],
        statusDetail: 'Not Started',
        score: null,
        wickets: null,
        overs: null,
        innings: [],
        currentInning: null,
        battingTeamSportmonksId: null,
      }),
      'hi',
    );
    expect(res.phase).toBe('pre_match');
    expect(res.questions).toHaveLength(2);
    const text = res.questions.map((q) => q.question).join(' | ');
    expect(text).toMatch(/टॉस कौन जीत सकता है/);
    expect(text).toMatch(/Fantasy|Dream11/i);
    expect(text).not.toMatch(/हेड-टू-हेड|मैदान/);

    // Brief isLive=true before first ball must still show upcoming chips (not 0 / not live chips).
    const almost = matchSuggestions(
      baseMatch({
        isLive: true,
        status: 'LIVE' as MatchDto['status'],
        statusDetail: 'Upcoming',
        score: null,
        wickets: null,
        overs: null,
        innings: [],
        batsmen: [],
        currentInning: null,
        battingTeamSportmonksId: null,
      }),
      'en',
    );
    expect(almost.phase).toBe('pre_match');
    expect(almost.questions).toHaveLength(2);
    expect(almost.questions.map((q) => q.id).sort()).toEqual(['m-fantasy', 'm-toss']);
  });

  it('1st innings chips drop projected/20-over duplicates and stay at 6', () => {
    const res = matchSuggestions(
      baseMatch({
        overs: 12.3,
        innings: [{ inning: 1, teamSportmonksId: 1, score: 60, wickets: 1, overs: 12.3 }],
      }),
      'en',
    );
    expect(res.phase).toBe('first_innings');
    expect(res.format).toBe('ODI');
    expect(res.questions).toHaveLength(6);
    const text = res.questions.map((q) => q.question).join(' | ');
    expect(text).not.toMatch(/projected score/i);
    expect(text).not.toMatch(/reach in 50 overs|reach in 20 overs/i);
    expect(text).toMatch(/target might/i);
    expect(text).toMatch(/current batter/i);
    expect(text).toMatch(/head-to-head/i);
    expect(text).toMatch(/top scorer/i);
    expect(text).toMatch(/dew help/i);
    expect(text).toMatch(/first 15 overs/i);
    expect(text).not.toMatch(/next wicket/i);
  });

  it('T20 first-overs milestones start at powerplay 6 → 10 → 15 → 20', () => {
    expect(completedWholeOvers(5.4)).toBe(5);
    expect(nextFirstOversTarget('T20', 0, false)).toBe(6);
    expect(nextFirstOversTarget('T20', 5, false)).toBe(6);
    expect(nextFirstOversTarget('T20', 6, false)).toBe(10);
    expect(nextFirstOversTarget('T20', 10, false)).toBe(15);
    expect(nextFirstOversTarget('T20', 19, false)).toBe(20);
    expect(nextFirstOversTarget('T20', 20, false)).toBeNull();
    expect(nextFirstOversTarget('T20', 0, true)).toBe(6);
    expect(nextFirstOversTarget('T20', 6, true)).toBe(10);
    expect(nextFirstOversTarget('T20', 15, true)).toBeNull();

    const early = matchSuggestions(
      baseMatch({
        matchType: 'T20',
        overs: 0.2,
        score: 4,
        wickets: 0,
        runRate: 12,
        innings: [{ inning: 1, teamSportmonksId: 1, score: 4, wickets: 0, overs: 0.2 }],
      }),
      'en',
    );
    expect(early.questions.map((q) => q.question).join(' ')).toMatch(/first 6 overs/i);
    expect(early.questions.map((q) => q.question).join(' ')).not.toMatch(/first 1 overs/i);
    expect(early.questions.map((q) => q.question).join(' ')).not.toMatch(/projected score|reach in 20/i);
  });

  it('ODI first-overs chips step by 5 from 10 to 50; chase stops at 30', () => {
    expect(nextFirstOversTarget('ODI', 34, false)).toBe(35);
    expect(nextFirstOversTarget('ODI', 49, false)).toBe(50);
    expect(nextFirstOversTarget('ODI', 28, true)).toBe(30);
    expect(nextFirstOversTarget('ODI', 30, true)).toBeNull();
    expect(nextFirstOversTarget('Test', 0, false)).toBe(5);
    expect(nextFirstOversTarget('Test', 5, false)).toBe(10);
    expect(nextFirstOversTarget('Test', 8, false)).toBe(10);
    expect(nextFirstOversTarget('Test', 12, false)).toBe(15);
  });

  it('Test 5-over slots: once 5 overs are complete the chip is first 10, not first 5', () => {
    expect(matchOversCompleted(baseMatch({ overs: null, innings: [{ inning: 1, teamSportmonksId: 1, score: 24, wickets: 0, overs: 8.2 }] }))).toBe(8);
    expect(completedWholeOvers('8.4')).toBe(8);
    expect(nextFirstOversTarget('Test', 4, false)).toBe(5);
    expect(nextFirstOversTarget('Test', 5, false)).toBe(10);
    expect(nextFirstOversTarget('Test', 5.0, false)).toBe(10);
    expect(nextFirstOversTarget('Test', 12, false)).toBe(15);

    for (const overs of [5, 5.0, 5.1, 8.2]) {
      const res = matchSuggestions(
        baseMatch({
          matchType: '5day',
          overs,
          score: 28,
          wickets: 0,
          innings: [{ inning: 1, teamSportmonksId: 1, score: 28, wickets: 0, overs }],
        }),
        'hi',
      );
      expect(res.format).toBe('Test');
      const text = res.questions.map((q) => q.question).join(' | ');
      expect(text, `overs=${overs}`).toMatch(/पहले 10 ओवर/);
      expect(text, `overs=${overs}`).not.toMatch(/पहले 5 ओवर/);
    }
  });

  it('Test at 12 overs shows first 15 — even when overs field is stuck at 0', () => {
    const withOvers = matchSuggestions(
      baseMatch({
        matchType: 'Test',
        overs: 12.2,
        score: 44,
        wickets: 0,
        innings: [{ inning: 3, teamSportmonksId: 1, score: 44, wickets: 0, overs: 12.2 }],
        currentInning: 3,
      }),
      'hi',
    );
    const withText = withOvers.questions.map((q) => q.question).join(' ');
    expect(withText).toMatch(/पहले 15 ओवर/);
    expect(withText).not.toMatch(/पहले 5 ओवर/);

    // Feed gap: overs stuck at 0 but crease balls imply ~12 overs complete → chip 15 not 5.
    const stuckMatch = baseMatch({
      matchType: '5day',
      overs: 0,
      score: 44,
      wickets: 0,
      runRate: 3.5,
      innings: [{ inning: 3, teamSportmonksId: 1, score: 44, wickets: 0, overs: 0 }],
      currentInning: 3,
      batsmen: [
        { sportmonksId: 1, name: 'A', imageUrl: null, runs: 24, balls: 40, fours: 2, sixes: 0, strikeRate: 60 },
        { sportmonksId: 2, name: 'B', imageUrl: null, runs: 18, balls: 35, fours: 1, sixes: 0, strikeRate: 51 },
      ],
    });
    expect(matchOversCompleted(stuckMatch)).toBe(12);
    const stuckText = matchSuggestions(stuckMatch, 'hi')
      .questions.map((q) => q.question)
      .join(' | ');
    expect(stuckText).toMatch(/पहले 15 ओवर/);
    expect(stuckText).not.toMatch(/पहले 5 ओवर/);
  });

  it('chase chips drop RRR/target/need/next-overs and keep strong position + batter', () => {
    const res = matchSuggestions(
      baseMatch({
        matchType: 'T20',
        currentInning: 2,
        overs: 2.4,
        target: 211,
        runsRequired: 201,
        ballsRemaining: 104,
        requiredRunRate: 11.6,
        battingTeamSportmonksId: 2,
        innings: [
          { inning: 1, teamSportmonksId: 1, score: 210, wickets: 3, overs: 20 },
          { inning: 2, teamSportmonksId: 2, score: 10, wickets: 1, overs: 2.4 },
        ],
      }),
      'en',
    );
    expect(res.phase).toBe('chase');
    expect(res.questions).toHaveLength(6);
    const text = res.questions.map((q) => q.question).join(' | ');
    expect(text).not.toMatch(/runs per over|still need|What is the target/i);
    expect(text).not.toMatch(/next \d+ overs/i);
    expect(text).toMatch(/win chance/i);
    expect(text).toMatch(/first 6 overs/i);
    expect(text).toMatch(/current batter/i);
    expect(text).toMatch(/strong position/i);
    expect(text).toMatch(/head-to-head/i);
    expect(text).toMatch(/top scorer/i);
    expect(text).not.toMatch(/next wicket/i);
  });

  it('ODI chase keeps first-15 milestone and never shows next-overs chip', () => {
    const res = matchSuggestions(
      baseMatch({
        matchType: 'ODI',
        currentInning: 2,
        overs: 12.2,
        target: 246,
        runsRequired: 180,
        ballsRemaining: 226,
        requiredRunRate: 4.8,
        battingTeamSportmonksId: 2,
        innings: [
          { inning: 1, teamSportmonksId: 1, score: 245, wickets: 10, overs: 50 },
          { inning: 2, teamSportmonksId: 2, score: 65, wickets: 1, overs: 12.2 },
        ],
      }),
      'en',
    );
    expect(res.format).toBe('ODI');
    expect(res.phase).toBe('chase');
    const text = res.questions.map((q) => q.question).join(' | ');
    expect(text).toMatch(/first 15 overs/i);
    expect(text).not.toMatch(/next \d+ overs/i);
    expect(text).not.toMatch(/first 6 overs/i);
  });
});
