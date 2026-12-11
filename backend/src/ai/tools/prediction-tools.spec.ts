import type { FeedsService } from '../../feeds/feeds.service';
import type { HistoryQueryService } from '../../history/history-query.service';
import type { IdentityService } from '../../identity/identity.service';
import type { MatchDto } from '../../matches/dto/match.dto';
import type { MatchesService } from '../../matches/matches.service';
import { AiToolRegistry } from './ai-tool.registry';
import {
  blendLatiyalWithLiveRr,
  blendProjectedScoreWithWinProb,
  blendNextOversEstimate,
  pickFinalProjectedRow,
  tightenProjectedBand,
  unwrapLiveMatchPayload,
  winProProjectedTotal,
  parseInningsTotalMarket,
  createPredictionTools,
  ensureRunBand,
  estimateWinProbabilityFromMatch,
  extractLiveProjectionHints,
  oversLimitFor,
  parseLatiyalLiveProjections,
  parseLiveMatchPrediction,
  parsePitchFeed,
  parseVenueScoringPattern,
  pickProjectedScoreRow,
  parseMatchProbHistory,
  parseTossComparison,
  parseTossResult,
  parseTossText,
  softCoinTossLean,
  pitchTeamAdvantage,
  powerplayOversFor,
  projectInningsScore,
  projectNextOvers,
  recentOversRunRate,
  strikeRateToRunRate,
  sumFirstOversRuns,
} from './prediction-tools';
import { planAskTools, wantsPitchAsk } from '../llm/mock-llm.provider';

const match = {
  matchId: '61521',
  localTeam: { sportmonksId: 101, name: 'Delhi Royals' },
  visitorTeam: { sportmonksId: 202, name: 'Mumbai Strikers' },
  winnerTeamSportmonksId: null,
  matchType: 'T20',
  isLive: true,
  isFinished: false,
  status: 'LIVE',
  statusDetail: 'Live',
  note: null,
  venue: null,
  startTime: null,
  league: null,
  innings: [],
  battingTeamSportmonksId: 101,
  score: 120,
  wickets: 3,
  overs: 15.2,
  runRate: 7.83,
  target: null,
  runsRequired: null,
  ballsRemaining: null,
  requiredRunRate: null,
  batsmen: [],
  bowler: null,
  lastUpdatedAt: '2026-10-13T00:00:00.000Z',
  stale: false,
} as unknown as MatchDto;

describe('prediction helpers', () => {
  it('infers limited-overs limits and projects from run rate', () => {
    expect(oversLimitFor('T20')).toBe(20);
    expect(oversLimitFor('ODI')).toBe(50);
    expect(oversLimitFor('Test')).toBeNull();
    const proj = projectInningsScore({
      team: 'Delhi Royals',
      score: 120,
      overs: 15.0,
      runRate: 8,
      oversLimit: 20,
      wickets: 2,
    });
    expect(proj).toMatchObject({ available: true, projectedScore: 160, oversRemaining: '5.0' });
    expect(projectNextOvers({ team: 'India', score: 40, overs: 5, runRate: 8, oversAhead: 6 })).toMatchObject({
      available: true,
      estimatedRunsMid: 48,
      rangeText: '41-55',
      blendedRunRate: 8,
    });
    expect(strikeRateToRunRate(150)).toBe(9);
    expect(recentOversRunRate([{ runs: 12 }, { runs: 8 }, { runs: 10 }], 3)).toBe(10);
    const blended = blendNextOversEstimate({
      team: 'India',
      score: 20,
      overs: 2,
      oversAhead: 6,
      signals: [
        { source: 'live_rr', rate: 10, weight: 2.2 },
        { source: 'batter_venue', rate: 8, weight: 0.45 },
        { source: 'bowler_venue', rate: 7, weight: 0.35 },
      ],
    });
    expect(blended.available).toBe(true);
    if (blended.available) {
      // Live anchors; archive only nudges — stay near 10, not pulled to ~7.
      expect(blended.blendedRunRate).toBeGreaterThan(9);
      expect(blended.blendedRunRate).toBeLessThan(11);
      expect(blended.liveRunRate).toBe(10);
    }

    // History alone must not collapse a T20 powerplay RR (~12.5) toward Test rates (~3).
    const powerplay = blendNextOversEstimate({
      team: 'West Indies',
      score: 52,
      overs: 4.1,
      oversAhead: 3,
      signals: [
        { source: 'live_rr', rate: 12.5, weight: 2.2 },
        { source: 'recent_overs', rate: 13, weight: 1.4 },
        { source: 'batter_venue', rate: 3.2, weight: 0.7 },
        { source: 'bowler_venue', rate: 2.8, weight: 0.5 },
        { source: 'batter_vs_bowler', rate: 3.5, weight: 0.8 },
      ],
    });
    expect(powerplay.available).toBe(true);
    if (powerplay.available) {
      expect(powerplay.blendedRunRate).toBeGreaterThan(10);
      expect(powerplay.estimatedRunsMid).toBeGreaterThanOrEqual(30);
    }
  });

  it('parses Test liveMatch win% with Draw option', () => {
    const testMatch = { ...match, matchType: 'Test' };
    const parsed = parseLiveMatchPrediction(
      { team_a_per: 38, team_b_per: 27, draw_per: 35, fav_team: 'The Draw' },
      testMatch,
    );
    expect(parsed.available).toBe(true);
    expect(parsed.teams).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ team: 'Delhi Royals', probabilityPercent: 38 }),
        expect.objectContaining({ team: 'Mumbai Strikers', probabilityPercent: 27 }),
        expect.objectContaining({ team: 'Draw', probabilityPercent: 35 }),
      ]),
    );
    // Two-side Test remainder → inferred Draw when feed omits draw_per.
    const inferred = parseLiveMatchPrediction({ team_a_per: 40, team_b_per: 35 }, testMatch);
    expect(inferred.teams.some((t) => t.team === 'Draw' && t.probabilityPercent === 25)).toBe(true);
  });

  it('estimates Test win/draw from live trail when Latiyal % is missing', () => {
    const liveTest = {
      ...match,
      matchType: 'Test',
      isLive: true,
      currentInning: 2,
      battingTeamSportmonksId: 202,
      score: 363,
      wickets: 6,
      overs: 135,
      note: 'New Zealand TRAIL BY 16 RUNS',
      innings: [
        { inning: 1, teamSportmonksId: 101, score: 379, wickets: 10, overs: 112.5 },
        { inning: 2, teamSportmonksId: 202, score: 363, wickets: 6, overs: 135 },
      ],
    } as typeof match;
    const est = estimateWinProbabilityFromMatch(liveTest as never);
    expect(est?.available).toBe(true);
    const draw = est!.teams.find((t) => t.team === 'Draw');
    expect(draw?.probabilityPercent).toBeGreaterThanOrEqual(65);
    expect(est!.teams.map((t) => t.team)).toEqual(
      expect.arrayContaining(['Delhi Royals', 'Mumbai Strikers', 'Draw']),
    );
  });

  it('parses liveMatch prediction fields when present', () => {
    const parsed = parseLiveMatchPrediction(
      {
        fav_team: 'Delhi Royals',
        team_a_per: 42,
        team_b_per: 58,
        projected_score: [{ over: 20, cur_rate_score: 175 }],
        powerplay: '1',
        s_ovr: '6',
        s_min: '75',
        s_max: '76',
        s_run: 40,
        s_ball: 18,
      },
      match,
    );
    expect(parsed).toMatchObject({
      available: true,
      favouriteTeam: 'Delhi Royals',
      projectedScore: 175,
      powerplayProjectedRuns: 76,
      sessionMin: 75,
      sessionMax: 76,
      sessionOvers: 6,
      nextBallsWindow: { balls: 18, runs: 36 },
      teams: [
        { team: 'Delhi Royals', probabilityPercent: 42 },
        { team: 'Mumbai Strikers', probabilityPercent: 58 },
      ],
    });
  });

  it('sums first N overs from matchOverHistory', () => {
    expect(powerplayOversFor('T20')).toBe(6);
    expect(powerplayOversFor('ODI')).toBe(10);
    const summed = sumFirstOversRuns(
      [
        { over: 1, runs: 8 },
        { over: 2, runs: 12 },
        { over: 3, runs: 6 },
        { over: 4, runs: 10 },
        { over: 5, runs: 9 },
        { over: 6, runs: 11 },
        { over: 7, runs: 4 },
      ],
      6,
    );
    expect(summed).toMatchObject({ available: true, complete: true, runs: 56, oversCounted: 6 });
  });

  it('allows first-40 ODI asks and marks incomplete when fewer overs exist', () => {
    const rows = Array.from({ length: 34 }, (_, i) => ({ over: i + 1, runs: 4 }));
    const summed = sumFirstOversRuns(rows, 40);
    expect(summed).toMatchObject({
      available: true,
      complete: false,
      oversRequested: 40,
      oversCounted: 34,
      runs: 136,
    });
  });

  it('reads cumulative end-of-over scores for first-N when per-over runs are missing', () => {
    const summed = sumFirstOversRuns(
      [
        { over: 38, score: 200 },
        { over: 39, score: 205 },
        { over: 40, score: 211 },
        { over: 41, score: 215 },
      ],
      40,
    );
    expect(summed).toMatchObject({ available: true, complete: true, runs: 211, oversRequested: 40 });
  });

  it('treats IND first-6 as upcoming when NZ have finished batting', async () => {
    const betweenInnings = {
      ...match,
      matchType: 'ODI',
      isLive: true,
      isFinished: false,
      localTeam: { sportmonksId: 101, name: 'New Zealand', shortName: 'NZ' },
      visitorTeam: { sportmonksId: 202, name: 'India', shortName: 'IND' },
      battingTeamSportmonksId: 101,
      score: 293,
      wickets: 6,
      overs: 50.0,
      runRate: null,
      currentInning: 1,
      target: null,
      innings: [{ inning: 1, teamSportmonksId: 101, score: 293, wickets: 6, overs: 50 }],
    } as unknown as MatchDto;
    const feeds = {
      get: vi.fn(async () => ({ data: null, stale: false, message: null, updatedAt: '', endpoint: '', params: {} })),
    } as unknown as FeedsService;
    const matches = { getMatch: vi.fn(async () => betweenInnings) } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const result = await registry.execute(
      'get_first_overs_score',
      JSON.stringify({ matchId: '61521', overs: 6, teamHint: 'ind' }),
    );
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      available: true,
      mode: 'upcoming_innings',
      team: 'India',
      firstInningsScore: 293,
      estimatedChaseTarget: 294,
    });
  });

  it('returns NZ actual 50-over total via project_score, not archive', async () => {
    const finishedFirst = {
      ...match,
      matchType: 'ODI',
      isLive: true,
      localTeam: { sportmonksId: 101, name: 'New Zealand', shortName: 'NZ' },
      visitorTeam: { sportmonksId: 202, name: 'India', shortName: 'IND' },
      battingTeamSportmonksId: 101,
      score: 293,
      wickets: 6,
      overs: 50,
      innings: [{ inning: 1, teamSportmonksId: 101, score: 293, wickets: 6, overs: 50 }],
    } as unknown as MatchDto;
    const feeds = {
      get: vi.fn(async () => ({ data: {}, stale: false, message: null, updatedAt: '', endpoint: '', params: {} })),
    } as unknown as FeedsService;
    const matches = { getMatch: vi.fn(async () => finishedFirst) } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const result = await registry.execute('project_score', JSON.stringify({ matchId: '61521', teamHint: 'nz' }));
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      available: true,
      projectionMethod: 'actual_innings',
      projectedScore: 293,
      team: 'New Zealand',
      estimatedChaseTargetIfFinishNearProjection: 294,
    });
  });

  it('answers first-40 after a finished 50-over innings even when over history is empty', async () => {
    const finished = {
      ...match,
      matchType: 'ODI',
      isLive: false,
      isFinished: true,
      // String score reproduces the production bug (typeof === 'number' failed → available:false).
      score: '240' as unknown as number,
      wickets: '6' as unknown as number,
      overs: '50.0' as unknown as number,
      runRate: null,
    } as unknown as MatchDto;
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'matchOverHistory') {
          return { data: null, stale: false, message: 'finished', updatedAt: '', endpoint, params: {} };
        }
        if (endpoint === 'liveMatch') {
          return { data: {}, stale: false, message: null, updatedAt: '', endpoint, params: {} };
        }
        throw new Error(`unexpected ${endpoint}`);
      }),
    } as unknown as FeedsService;
    const matches = { getMatch: vi.fn(async () => finished) } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const result = await registry.execute('get_first_overs_score', JSON.stringify({ matchId: '61521', overs: 40 }));
    expect(result.ok).toBe(true);
    // 240 in 50 ov → scale to first 40 (~192) when over history is missing.
    expect(result.data).toMatchObject({
      available: true,
      phaseDone: true,
      mode: 'rr_scaled_split',
      oversRequested: 40,
      currentScore: 240,
      estimatedPhaseTotalMid: 192,
    });
  });

  it('estimates first-90 in a Test via live RR when prediction/over history is missing', async () => {
    const testLive = {
      ...match,
      matchType: 'Test',
      isLive: true,
      isFinished: false,
      score: 362,
      wickets: 8,
      overs: 89.4,
      runRate: 4.05,
      currentInning: 1,
      target: null,
      innings: [],
    } as unknown as MatchDto;
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'matchOverHistory' || endpoint === 'liveMatch' || endpoint === 'matchProbHistory') {
          return { data: {}, stale: false, message: null, updatedAt: '', endpoint, params: {} };
        }
        return { data: {}, stale: false, message: null, updatedAt: '', endpoint, params: {} };
      }),
    } as unknown as FeedsService;
    const matches = { getMatch: vi.fn(async () => testLive) } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const result = await registry.execute('get_first_overs_score', JSON.stringify({ matchId: '61521', overs: 90 }));
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      available: true,
      oversRequested: 90,
      currentScore: 362,
    });
    const mid = (result.data as { estimatedPhaseTotalMid?: number }).estimatedPhaseTotalMid;
    expect(mid).toBeGreaterThan(360);
    expect(mid).toBeLessThan(380);
  });

  it('widens identical projected_score points into a ~5-run band and blends ~72/28 with RR', () => {
    expect(ensureRunBand(94, 94, 94)).toEqual({ mid: 94, low: 92, high: 97 });
    expect(ensureRunBand(94, 94, 94).high - ensureRunBand(94, 94, 94).low).toBe(5);
    const blended = blendLatiyalWithLiveRr(
      { mid: 94, low: 94, high: 94 },
      { mid: 99, low: 95, high: 103 },
    );
    // 0.72*94 + 0.28*99 ≈ 95.4 → 95; band still ≥ 5 runs wide
    expect(blended.mid).toBe(95);
    expect(blended.high - blended.low).toBeGreaterThanOrEqual(5);
    expect(blended.low).toBeLessThan(blended.mid);
    expect(blended.high).toBeGreaterThan(blended.mid);
  });

  it('blends first-20 projected_score with live RR instead of returning 94-94', async () => {
    const liveMatch = {
      ...match,
      matchType: 'ODI',
      isLive: true,
      localTeam: { sportmonksId: 101, name: 'England A', shortName: 'ENA' },
      visitorTeam: { sportmonksId: 202, name: 'India A', shortName: 'INA' },
      battingTeamSportmonksId: 101,
      score: 75,
      wickets: 3,
      overs: 15.2,
      runRate: 4.93,
      currentInning: 1,
      target: null,
      innings: [],
      batsmen: [],
      bowler: null,
      venue: null,
    } as unknown as MatchDto;
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'matchOverHistory') {
          return { data: null, stale: false, message: null, updatedAt: '', endpoint, params: {} };
        }
        if (endpoint === 'liveMatch') {
          return {
            data: {
              // Point estimate only — old path returned rangeText "94-94"
              projected_score: [{ over: 20, cur_rate_score: 94, cur_rate_1_score: 94, cur_rate_3_score: 94 }],
            },
            stale: false,
            message: null,
            updatedAt: '',
            endpoint,
            params: {},
          };
        }
        throw new Error(`unexpected ${endpoint}`);
      }),
    } as unknown as FeedsService;
    const matches = { getMatch: vi.fn(async () => liveMatch) } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const result = await registry.execute('get_first_overs_score', JSON.stringify({ matchId: '61521', overs: 20 }));
    expect(result.ok).toBe(true);
    const data = result.data as {
      projectionMethod: string;
      estimatedPhaseTotalMid: number;
      estimatedPhaseTotalLow: number;
      estimatedPhaseTotalHigh: number;
      rangeText: string;
      phaseDone: boolean;
    };
    expect(data.phaseDone).toBe(false);
    expect(data.projectionMethod).toBe('blended_latiyal_and_rr');
    expect(data.estimatedPhaseTotalHigh - data.estimatedPhaseTotalLow).toBeGreaterThanOrEqual(5);
    expect(data.rangeText).not.toBe('94-94');
    // Mid stays near Latiyal 94, nudged by RR (~75 + 4.93*4.8 ≈ 99)
    expect(data.estimatedPhaseTotalMid).toBeGreaterThanOrEqual(94);
    expect(data.estimatedPhaseTotalMid).toBeLessThanOrEqual(98);
  });

  it('tightenProjectedBand collapses wide scenario rates to mid±1', () => {
    expect(tightenProjectedBand(225, 205, 260)).toEqual({ mid: 225, low: 224, high: 226 });
    expect(tightenProjectedBand(239, 238, 240)).toEqual({ mid: 239, low: 238, high: 240 });
    expect(tightenProjectedBand(211, null, null)).toEqual({ mid: 211, low: 210, high: 212 });
  });

  it('unwraps array-wrapped liveMatch payloads for projected_score', () => {
    const wrapped = [
      {
        projected_score: [
          { over: 50, cur_rate_score: 207, cur_rate_1_score: 205, cur_rate_2_score: 225, cur_rate_3_score: 260 },
        ],
        fav_team: 'Bangladesh',
      },
    ];
    expect(unwrapLiveMatchPayload(wrapped)?.fav_team).toBe('Bangladesh');
    const parsed = parseLatiyalLiveProjections(wrapped);
    expect(parsed.projectedFinal).toBe(207);
    expect(parsed.projectedByOver[0]).toMatchObject({
      over: 50,
      mid: 207,
      predicted: 225,
      rate1: 205,
      rate3: 260,
    });
    // Wide 205-260 → use distinct cur_rate_2 (225), not CRR 207.
    expect(winProProjectedTotal(parsed.projectedByOver[0]!, 207)).toEqual({ mid: 225, low: 224, high: 226 });
  });

  it('parseInningsTotalMarket reads Win Probability 1st Inning Total / Lambi, skips 35-over session', () => {
    expect(
      parseInningsTotalMarket(
        {
          session: '35 Over Runs',
          s_min: 137,
          s_max: 138,
          s_ovr: 35,
          session1: '1st Inning Total Runs',
          s_min1: 222,
          s_max1: 224,
          s_ovr1: 50,
        },
        { oversLimit: 50, currentScore: 119, crrProjected: 192 },
      ),
    ).toEqual({ low: 222, high: 224, mid: 223, source: 'session1_lambi' });

    expect(
      parseInningsTotalMarket(
        {
          fancy: [{ name: '1st Inning Total Runs', min: 222, max: 224 }],
          s_min: 137,
          s_max: 138,
          s_ovr: 35,
          session: '35 Over Runs',
        },
        { oversLimit: 50, currentScore: 119, crrProjected: 192 },
      ),
    ).toMatchObject({ low: 222, high: 224, mid: 223 });

    // Mid-session only → null (do not use 137-138 as full total).
    expect(
      parseInningsTotalMarket(
        { session: '35 Over Runs', s_min: 137, s_max: 138, s_ovr: 35 },
        { oversLimit: 50, currentScore: 119, crrProjected: 192 },
      ),
    ).toBeNull();
  });

  it('project_score uses 1st Inning Total market 222-224, not CRR ~192', async () => {
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'liveMatch') {
          return {
            endpoint,
            data: [
              {
                session: '35 Over Runs',
                s_min: '137',
                s_max: '138',
                s_ovr: '35',
                session1: '1st Inning Total Runs',
                s_min1: '222',
                s_max1: '224',
                s_ovr1: '50',
                projected_score: [{ over: 50, cur_rate_score: 192, cur_rate_1_score: 190, cur_rate_3_score: 195 }],
              },
            ],
            message: null,
            updatedAt: null,
            stale: false,
          };
        }
        return { endpoint, data: {}, message: null, updatedAt: null, stale: false };
      }),
    } as unknown as FeedsService;
    const liveMatch = {
      ...match,
      matchType: 'ODI',
      score: 119,
      wickets: 4,
      overs: 31,
      runRate: 3.84,
      battingTeamSportmonksId: 101,
      currentInning: 1,
      target: null,
      innings: [{ inning: 1, teamSportmonksId: 101, score: 119, wickets: 4, overs: 31 }],
    };
    const matches = { getMatch: vi.fn(async () => liveMatch) } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const proj = await registry.execute('project_score', JSON.stringify({ matchId: '61521' }));
    expect(proj.ok).toBe(true);
    expect(proj.data).toMatchObject({
      projectionMethod: 'latiyal_projection',
      projectedLow: 222,
      projectedHigh: 224,
      projectedScore: 223,
    });
  });

  it('winProProjectedTotal prefers tight rate1-rate3 band over CRR-like rate2', () => {
    const row = {
      over: 50,
      mid: 195,
      predicted: 196,
      rate1: 218,
      rate3: 220,
      low: 218,
      high: 220,
    };
    expect(winProProjectedTotal(row, 195)).toEqual({ mid: 219, low: 218, high: 220 });
    expect(winProProjectedTotal({ ...row, rate1: null, rate3: null, predicted: 196 }, 195)).toBeNull();
  });

  it('pickFinalProjectedRow keeps ODI full totals, rejects tiny first-20 checkpoints', () => {
    expect(
      pickFinalProjectedRow(
        [{ over: 20, mid: 90, predicted: null, rate1: 88, rate3: 92, low: 88, high: 92 }],
        50,
        67,
      ),
    ).toBeNull();
    expect(
      pickFinalProjectedRow(
        [{ over: 20, mid: 207, predicted: 239, rate1: 238, rate3: 240, low: 238, high: 240 }],
        50,
        67,
      ),
    ).toMatchObject({ rate1: 238, rate3: 240 });
    expect(
      pickFinalProjectedRow(
        [
          { over: 20, mid: 90, predicted: null, rate1: 88, rate3: 92, low: 88, high: 92 },
          { over: 50, mid: 207, predicted: 239, rate1: 238, rate3: 240, low: 238, high: 240 },
        ],
        50,
        67,
      ),
    ).toMatchObject({ over: 50, rate1: 238, rate3: 240 });
  });

  it('parses Latiyal s_min/s_max/s_ovr + projected_score[] from liveMatch', () => {
    const parsed = parseLatiyalLiveProjections({
      powerplay: '1',
      s_ovr: '6',
      s_min: '75',
      s_max: '76',
      s_run: 42,
      s_ball: 15,
      projected_score: [
        { over: 5, cur_rate_score: 75, cur_rate_1_score: 74, cur_rate_2_score: 76, cur_rate_3_score: 78 },
        { over: 10, cur_rate_score: 147, cur_rate_1_score: 144, cur_rate_2_score: 151, cur_rate_3_score: 158 },
        { over: 20, cur_rate_score: 220, cur_rate_1_score: 210, cur_rate_2_score: 230, cur_rate_3_score: 240 },
      ],
    });
    expect(parsed).toMatchObject({
      inPowerplay: true,
      sessionOvers: 6,
      sessionMin: 75,
      sessionMax: 76,
      sessionMid: 76,
      sessionRunsSoFar: 42,
      sessionBallsSoFar: 15,
      projectedFinal: 220,
    });
    expect(parsed.nextBallsWindow).toEqual({ balls: 21, runs: 34 });
    // first 6 → session or over-5 row; first 10 → over-10 row (NOT the 6-over session)
    expect(pickProjectedScoreRow(parsed.projectedByOver, 6)?.mid).toBe(75);
    expect(pickProjectedScoreRow(parsed.projectedByOver, 10)?.mid).toBe(147);
    const hints = extractLiveProjectionHints({
      powerplay: '1',
      s_ovr: '6',
      s_min: '75',
      s_max: '76',
      projected_score: [{ over: 20, cur_rate_score: 220 }],
    });
    expect(hints.powerplayRuns).toBe(76);
    expect(hints.projectedScore).toBe(220);
  });

  it('ignores Draw/Tie as a favourite team label', () => {
    const parsed = parseLiveMatchPrediction({ fav_team: 'The Draw', projected_score: 160 }, match);
    expect(parsed.favouriteTeam).toBeNull();
    expect(parsed.available).toBe(true); // projected score still usable
  });

  it('parses toss result and toss comparison payloads', () => {
    expect(parseTossResult({ toss_winner: 'India', toss_decision: 'bat' }, match)).toMatchObject({
      tossComplete: true,
      tossWinner: 'India',
      tossDecision: 'bat',
    });
    expect(parseTossText('Uganda have won the toss and have opted to bowl')).toMatchObject({
      tossComplete: true,
      tossWinner: 'Uganda',
      tossDecision: 'bowl',
    });
    expect(parseTossResult({ toss: 'Uganda have won the toss and have opted to bowl' }, match)).toMatchObject({
      tossComplete: true,
      tossWinner: 'Uganda',
      tossDecision: 'bowl',
    });
    const cmp = parseTossComparison(
      { team_a_toss_win: 12, team_a_toss_per: 55, team_b_toss_win: 10, team_b_toss_per: 45 },
      match,
    );
    expect(cmp.available).toBe(true);
    expect(cmp.lean).toBe('Delhi Royals');
    expect(cmp.teams[0]).toMatchObject({ team: 'Delhi Royals', tossWins: 12, tossWinPercent: 55 });
  });

  it('reads completed toss from match.note when comparison feed is empty', async () => {
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'matchInfo' || endpoint === 'liveMatch') {
          return { endpoint, data: {}, message: null, updatedAt: null, stale: false };
        }
        if (endpoint === 'tossComparisonByTeamId') {
          return { endpoint, data: {}, message: null, updatedAt: null, stale: false };
        }
        if (endpoint === 'recentMatches') {
          return {
            endpoint,
            data: [
              {
                match_id: 1,
                team_a: 'Delhi Royals',
                team_b: 'Mumbai Strikers',
                team_a_short: 'DR',
                team_b_short: 'MS',
                toss: 'Delhi Royals have won the toss and have opted to bat',
                date_wise: '2024-01-01',
              },
              {
                match_id: 2,
                team_a: 'Mumbai Strikers',
                team_b: 'Delhi Royals',
                team_a_short: 'MS',
                team_b_short: 'DR',
                toss: 'Mumbai Strikers have won the toss and have opted to bowl',
                date_wise: '2023-06-01',
              },
            ],
            message: null,
            updatedAt: null,
            stale: false,
          };
        }
        return { endpoint, data: {}, message: null, updatedAt: null, stale: false };
      }),
    } as unknown as FeedsService;
    const matches = {
      getMatch: vi.fn(async () => ({
        ...match,
        note: 'Mumbai Strikers have won the toss and have opted to bowl',
      })),
    } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const tossed = await registry.execute('get_toss_prediction', JSON.stringify({ matchId: '61521' }));
    expect(tossed.data).toMatchObject({
      available: true,
      tossComplete: true,
      tossWinner: 'Mumbai Strikers',
      tossDecision: 'bowl',
      rawShape: 'match_note',
    });
  });

  it('falls back to recent toss stack when toss comparison is empty', async () => {
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'matchInfo' || endpoint === 'liveMatch') {
          return { endpoint, data: {}, message: null, updatedAt: null, stale: false };
        }
        if (endpoint === 'tossComparisonByTeamId') {
          return { endpoint, data: {}, message: null, updatedAt: null, stale: false };
        }
        if (endpoint === 'recentMatches') {
          return {
            endpoint,
            data: [
              {
                match_id: 1,
                team_a: 'Delhi Royals',
                team_b: 'Mumbai Strikers',
                team_a_short: 'DR',
                team_b_short: 'MS',
                toss: 'Delhi Royals have won the toss and have opted to bat',
                date_wise: '2024-01-01',
              },
              {
                match_id: 2,
                team_a: 'Mumbai Strikers',
                team_b: 'Delhi Royals',
                team_a_short: 'MS',
                team_b_short: 'DR',
                toss: 'Mumbai Strikers have won the toss and have opted to bowl',
                date_wise: '2023-06-01',
              },
            ],
            message: null,
            updatedAt: null,
            stale: false,
          };
        }
        return { endpoint, data: {}, message: null, updatedAt: null, stale: false };
      }),
    } as unknown as FeedsService;
    const matches = { getMatch: vi.fn(async () => ({ ...match, note: null })) } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const toss = await registry.execute('get_toss_prediction', JSON.stringify({ matchId: '61521' }));
    expect(toss.data).toMatchObject({
      available: true,
      tossComplete: false,
      rawShape: 'recent_toss_stack',
    });
    expect((toss.data as { recentTossStack: unknown[] }).recentTossStack).toHaveLength(2);
  });

  it('parses common matchProbHistory shapes and refuses empty payloads', () => {
    expect(parseMatchProbHistory(null, match).available).toBe(false);
    expect(parseMatchProbHistory([], match)).toMatchObject({
      available: false,
      note: expect.stringMatching(/empty/i),
    });
    const pair = parseMatchProbHistory({ team1_prob: 0.55, team2_prob: 0.45 }, match);
    expect(pair).toMatchObject({
      available: true,
      teams: [
        { team: 'Delhi Royals', probabilityPercent: 55 },
        { team: 'Mumbai Strikers', probabilityPercent: 45 },
      ],
    });
    const series = parseMatchProbHistory([{ team1: 40, team2: 60 }, { team1: 58, team2: 42 }], match);
    expect(series).toMatchObject({
      available: true,
      rawShape: 'series_pair',
      teams: [
        { team: 'Delhi Royals', probabilityPercent: 58 },
        { team: 'Mumbai Strikers', probabilityPercent: 42 },
      ],
    });
    const list = parseMatchProbHistory(
      [
        { team_id: 101, probability: 62 },
        { team_id: 202, probability: 38 },
      ],
      match,
    );
    expect(list.teams.map((t) => t.probabilityPercent)).toEqual([62, 38]);
  });
});

describe('prediction tools', () => {
  it('blendProjectedScoreWithWinProb nudges remaining runs by batting win%', () => {
    const up = blendProjectedScoreWithWinProb({
      projectedScore: 200,
      currentScore: 67,
      battingTeam: 'Bangladesh',
      winTeams: [
        { team: 'Bangladesh', probabilityPercent: 68 },
        { team: 'Ireland', probabilityPercent: 32 },
      ],
    });
    expect(up.adjusted).toBe(true);
    expect(up.battingWinPercent).toBe(68);
    expect(up.projectedScore).toBeGreaterThan(200);

    const down = blendProjectedScoreWithWinProb({
      projectedScore: 200,
      currentScore: 67,
      battingTeam: 'Bangladesh',
      winTeams: [
        { team: 'Bangladesh', probabilityPercent: 32 },
        { team: 'Ireland', probabilityPercent: 68 },
      ],
    });
    expect(down.projectedScore).toBeLessThan(200);

    const mid = blendProjectedScoreWithWinProb({
      projectedScore: 200,
      currentScore: 67,
      battingTeam: 'Bangladesh',
      winTeams: [
        { team: 'Bangladesh', probabilityPercent: 50 },
        { team: 'Ireland', probabilityPercent: 50 },
      ],
    });
    expect(mid.projectedScore).toBe(200);
  });

  it('project_score blends CRR with matchProbHistory win% for target asks', async () => {
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'liveMatch') {
          return { endpoint, data: {}, message: null, updatedAt: null, stale: false };
        }
        if (endpoint === 'matchProbHistory') {
          return {
            endpoint,
            data: [
              { team: 'Delhi Royals', percent: 64 },
              { team: 'Mumbai Strikers', percent: 36 },
            ],
            message: null,
            updatedAt: null,
            stale: false,
          };
        }
        return { endpoint, data: {}, message: null, updatedAt: null, stale: false };
      }),
    } as unknown as FeedsService;
    const liveMatch = {
      ...match,
      matchType: 'ODI',
      score: 67,
      wickets: 2,
      overs: 16.2,
      runRate: 4.1,
      battingTeamSportmonksId: 101,
      currentInning: 1,
      target: null,
      innings: [{ inning: 1, teamSportmonksId: 101, score: 67, wickets: 2, overs: 16.2 }],
    };
    const matches = { getMatch: vi.fn(async () => liveMatch) } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const proj = await registry.execute('project_score', JSON.stringify({ matchId: '61521' }));
    expect(proj.ok).toBe(true);
    expect(proj.data).toMatchObject({
      available: true,
      battingWinPercent: 64,
      projectionMethod: 'blended_rr_and_winprob',
    });
    const crrOnly = projectInningsScore({
      team: 'Delhi Royals',
      score: 67,
      overs: 16.2,
      runRate: 4.1,
      oversLimit: 50,
      wickets: 2,
    });
    expect(crrOnly.available).toBe(true);
    if (crrOnly.available && 'projectedScore' in crrOnly) {
      expect((proj.data as { projectedScore: number }).projectedScore).toBeGreaterThan(
        Number(crrOnly.projectedScore),
      );
    }
  });

  it('project_score uses win-pro tight band 218-220, ignores CRR 195 and rate2≈196', async () => {
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'liveMatch') {
          return {
            endpoint,
            data: [
              {
                projected_score: [
                  {
                    over: 50,
                    cur_rate_score: 195,
                    cur_rate_1_score: 218,
                    cur_rate_2_score: 196,
                    cur_rate_3_score: 220,
                  },
                ],
                team_a_per: 62,
                team_b_per: 38,
              },
            ],
            message: null,
            updatedAt: null,
            stale: false,
          };
        }
        return { endpoint, data: {}, message: null, updatedAt: null, stale: false };
      }),
    } as unknown as FeedsService;
    const liveMatch = {
      ...match,
      matchType: 'ODI',
      score: 106,
      wickets: 4,
      overs: 27.3,
      runRate: 3.85,
      battingTeamSportmonksId: 101,
      currentInning: 1,
      target: null,
      innings: [{ inning: 1, teamSportmonksId: 101, score: 106, wickets: 4, overs: 27.3 }],
    };
    const matches = { getMatch: vi.fn(async () => liveMatch) } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const proj = await registry.execute('project_score', JSON.stringify({ matchId: '61521' }));
    expect(proj.ok).toBe(true);
    const data = proj.data as {
      projectedScore: number;
      projectedLow: number;
      projectedHigh: number;
      crrProjectedScore: number;
      latiyalProjectedScore: number;
      projectionMethod: string;
    };
    expect(data.crrProjectedScore).toBeGreaterThanOrEqual(190);
    expect(data.crrProjectedScore).toBeLessThan(200);
    expect(data.projectedLow).toBe(218);
    expect(data.projectedHigh).toBe(220);
    expect(data.projectedScore).toBe(219);
    expect(data.latiyalProjectedScore).toBe(219);
    expect(data.projectionMethod).toBe('latiyal_projection');
  });

  it('project_score without a distinct win-pro band falls back to CRR', async () => {
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'liveMatch') {
          return {
            endpoint,
            data: [
              {
                projected_score: [
                  // All rates ≈ CRR — no separate win-pro line.
                  { over: 50, cur_rate_score: 195, cur_rate_1_score: 194, cur_rate_2_score: 195, cur_rate_3_score: 196 },
                ],
              },
            ],
            message: null,
            updatedAt: null,
            stale: false,
          };
        }
        return { endpoint, data: {}, message: null, updatedAt: null, stale: false };
      }),
    } as unknown as FeedsService;
    const liveMatch = {
      ...match,
      matchType: 'ODI',
      score: 106,
      wickets: 4,
      overs: 27.3,
      runRate: 3.85,
      battingTeamSportmonksId: 101,
      currentInning: 1,
      target: null,
      innings: [{ inning: 1, teamSportmonksId: 101, score: 106, wickets: 4, overs: 27.3 }],
    };
    const matches = { getMatch: vi.fn(async () => liveMatch) } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const proj = await registry.execute('project_score', JSON.stringify({ matchId: '61521' }));
    expect(proj.ok).toBe(true);
    const data = proj.data as {
      projectedScore: number;
      projectionMethod: string;
      latiyalProjectedScore: number | null;
    };
    expect(data.projectionMethod).toBe('current_rr');
    expect(data.latiyalProjectedScore).toBeNull();
    expect(data.projectedScore).toBeGreaterThanOrEqual(190);
    expect(data.projectedScore).toBeLessThan(200);
  });

  it('exposes win probability and projected score for a match', async () => {
    const feeds = {
      get: vi.fn(async () => ({
        endpoint: 'matchProbHistory',
        params: { match_id: '61521' },
        data: [
          { team: 'Delhi Royals', percent: 58 },
          { team: 'Mumbai Strikers', percent: 42 },
        ],
        message: null,
        updatedAt: '2026-10-13T00:00:00.000Z',
        stale: false,
      })),
    } as unknown as FeedsService;
    const matches = { getMatch: vi.fn(async () => match) } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));

    const win = await registry.execute('get_win_probability', JSON.stringify({ matchId: '61521' }));
    expect(win.ok).toBe(true);
    expect(win.data).toMatchObject({
      available: true,
      teams: [
        { team: 'Delhi Royals', probabilityPercent: 58 },
        { team: 'Mumbai Strikers', probabilityPercent: 42 },
      ],
    });
    expect(win.label).toBe('Win probability 61521');

    const proj = await registry.execute('project_score', JSON.stringify({ matchId: '61521' }));
    expect(proj.ok).toBe(true);
    expect(proj.data).toMatchObject({ available: true, team: 'Delhi Royals' });
    expect((proj.data as { projectedScore: number }).projectedScore).toBeGreaterThan(120);
  });

  it('falls back to live-score win% estimate when Latiyal win feeds fail', async () => {
    const feeds = { get: vi.fn(async () => { throw new Error('down'); }) } as unknown as FeedsService;
    const matches = { getMatch: vi.fn(async () => match) } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const win = await registry.execute('get_win_probability', JSON.stringify({ matchId: '61521' }));
    expect(win.data).toMatchObject({
      available: true,
      rawShape: 'live_score_estimate',
    });
    expect((win.data as { teams: unknown[] }).teams.length).toBeGreaterThanOrEqual(2);
  });

  it('returns toss comparison when the toss is not done yet', async () => {
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'matchInfo' || endpoint === 'liveMatch') {
          return { endpoint, data: {}, message: null, updatedAt: null, stale: false };
        }
        return {
          endpoint: 'tossComparisonByTeamId',
          data: { team_a_toss_win: 8, team_a_toss_per: 60, team_b_toss_win: 5, team_b_toss_per: 40 },
          message: null,
          updatedAt: null,
          stale: false,
        };
      }),
    } as unknown as FeedsService;
    const matches = { getMatch: vi.fn(async () => match) } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const toss = await registry.execute('get_toss_prediction', JSON.stringify({ matchId: '61521' }));
    expect(toss.ok).toBe(true);
    expect(toss.data).toMatchObject({
      available: true,
      kind: 'toss',
      tossComplete: false,
      lean: 'Delhi Royals',
    });
  });

  it('softCoinTossLean is stable for the same sides', () => {
    expect(softCoinTossLean('South Africa A', 'England A', '1')).toBe(
      softCoinTossLean('South Africa A', 'England A', '1'),
    );
    expect(['South Africa A', 'England A']).toContain(softCoinTossLean('South Africa A', 'England A', '99'));
  });

  it('uses Cricsheet toss archive when Latiyal toss feeds are empty', async () => {
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'upcomingMatches') {
          return {
            endpoint,
            data: [
              {
                match_id: 99002,
                team_a: 'MI Emirates',
                team_b: 'Sharjah Warriorz',
                team_a_short: 'MIE',
                team_b_short: 'SW',
                match_type: 'T20',
              },
            ],
            message: null,
            updatedAt: null,
            stale: false,
          };
        }
        return { endpoint, data: endpoint === 'recentMatches' ? [] : {}, message: null, updatedAt: null, stale: false };
      }),
    } as unknown as FeedsService;
    const matches = {
      getMatch: vi.fn(async () => {
        throw new Error('not found');
      }),
    } as unknown as MatchesService;
    const history = {
      tossMeetingsRecent: vi.fn(async () => [
        {
          date: '2025-01-10',
          fixture: 'MI Emirates vs Sharjah Warriors',
          tossWinner: 'MI Emirates',
          tossDecision: 'bat',
          matchType: 'T20',
        },
        {
          date: '2024-12-01',
          fixture: 'Sharjah Warriors vs MI Emirates',
          tossWinner: 'Sharjah Warriors',
          tossDecision: 'field',
          matchType: 'T20',
        },
      ]),
      teamRecentTossForm: vi.fn(async () => ({ team: 'x', tossWins: 0, tossSeen: 0, recent: [] })),
    } as unknown as HistoryQueryService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds, { history }));
    const toss = await registry.execute(
      'get_toss_prediction',
      JSON.stringify({ matchId: '99002', team1: 'MI Emirates', team2: 'Sharjah Warriors' }),
    );
    expect(toss.ok).toBe(true);
    expect(toss.data).toMatchObject({
      available: true,
      lean: 'MI Emirates',
      rawShape: 'cricsheet_toss_h2h',
    });
    expect((toss.data as { recentTossStack: unknown[] }).recentTossStack).toHaveLength(2);
  });

  it('resolves upcoming toss by matchId from upcoming list when getMatch 404s', async () => {
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'upcomingMatches') {
          return {
            endpoint,
            data: [
              {
                match_id: 99001,
                team_a: 'MI Emirates',
                team_b: 'Sharjah Warriors',
                team_a_short: 'MIE',
                team_b_short: 'SW',
                team_a_id: 11,
                team_b_id: 12,
                match_type: 'T20',
              },
            ],
            message: null,
            updatedAt: null,
            stale: false,
          };
        }
        if (endpoint === 'tossComparisonByTeamId') {
          return {
            endpoint,
            data: { team_a_toss_win: 7, team_a_toss_per: 58, team_b_toss_win: 5, team_b_toss_per: 42 },
            message: null,
            updatedAt: null,
            stale: false,
          };
        }
        if (endpoint === 'recentMatches') {
          return { endpoint, data: [], message: null, updatedAt: null, stale: false };
        }
        return { endpoint, data: {}, message: null, updatedAt: null, stale: false };
      }),
    } as unknown as FeedsService;
    const matches = {
      getMatch: vi.fn(async () => {
        throw Object.assign(new Error('not found'), { status: 404 });
      }),
    } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const toss = await registry.execute(
      'get_toss_prediction',
      JSON.stringify({ matchId: '99001', team1: 'MI Emirates', team2: 'Sharjah Warriors' }),
    );
    expect(toss.ok).toBe(true);
    expect(toss.data).toMatchObject({
      available: true,
      kind: 'toss',
      tossComplete: false,
      lean: 'MI Emirates',
      rawShape: 'tossComparisonByTeamId',
    });
  });

  it('resolves team1/team2 from live list and names the toss winner', async () => {
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'liveMatchList') {
          return {
            endpoint,
            data: [
              {
                match_id: 9001,
                team_a: 'Dubai Capitals',
                team_b: 'MI Emirates',
                team_a_short: 'DCP',
                team_b_short: 'MIE',
                toss: 'Dubai Capitals have won the toss and have opted to bat',
              },
            ],
            message: null,
            updatedAt: null,
            stale: false,
          };
        }
        return { endpoint, data: {}, message: null, updatedAt: null, stale: false };
      }),
    } as unknown as FeedsService;
    const matches = {
      getMatch: vi.fn(async () => ({
        ...match,
        id: '9001',
        localTeam: { ...match.localTeam, name: 'Dubai Capitals', shortName: 'DCP', sportmonksId: 11 },
        visitorTeam: { ...match.visitorTeam, name: 'MI Emirates', shortName: 'MIE', sportmonksId: 12 },
      })),
    } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const toss = await registry.execute(
      'get_toss_prediction',
      JSON.stringify({ team1: 'DCP', team2: 'MIE' }),
    );
    expect(toss.ok).toBe(true);
    expect(toss.data).toMatchObject({
      available: true,
      tossComplete: true,
      tossWinner: 'Dubai Capitals',
      tossDecision: 'bat',
      rawShape: 'list_toss',
    });
    expect(toss.label).toContain('DCP');
  });

  it('blends history signals into project_next_overs when identity maps exist', async () => {
    const liveMatch = {
      ...match,
      venue: { name: 'Wankhede Stadium', city: 'Mumbai' },
      batsmen: [{ sportmonksId: 9002, name: 'Rohit Sharma', runs: 12, balls: 8, fours: 2, sixes: 0, strikeRate: 150, imageUrl: null }],
      bowler: { sportmonksId: 7002, name: 'Jasprit Bumrah', overs: 1, maidens: 0, runs: 6, wickets: 0, economy: 6, imageUrl: null },
      score: 20,
      overs: 2,
      runRate: 10,
    } as unknown as MatchDto;
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'matchOverHistory') {
          return { data: [{ runs: 8 }, { runs: 12 }], stale: false, message: null, updatedAt: '', endpoint, params: {} };
        }
        if (endpoint === 'matchProbHistory') {
          return {
            data: [
              { team: 'Delhi Royals', percent: 55 },
              { team: 'Mumbai Strikers', percent: 45 },
            ],
            stale: false,
            message: null,
            updatedAt: '',
            endpoint,
            params: {},
          };
        }
        if (endpoint === 'liveMatch') {
          return { data: { fav_team: 'Delhi Royals', team_a_per: 55, team_b_per: 45 }, stale: false, message: null, updatedAt: '', endpoint, params: {} };
        }
        throw new Error(`unexpected ${endpoint}`);
      }),
    } as unknown as FeedsService;
    const identity = {
      confirmedVenuesFor: vi.fn(async () => [11]),
      confirmedPersonFor: vi.fn(async (id: number) => (id === 9002 ? 'aaaaaaaa' : id === 7002 ? 'bbbbbbbb' : null)),
    } as unknown as IdentityService;
    const history = {
      playerVenueRates: vi.fn(async (personId: string) =>
        personId === 'aaaaaaaa'
          ? { battingRunRate: 8.5, bowlingEconomy: null, battingInnings: 5, bowlingInnings: 0 }
          : { battingRunRate: null, bowlingEconomy: 6.5, battingInnings: 0, bowlingInnings: 4 },
      ),
      batterVsBowlerRate: vi.fn(async () => ({ balls: 30, runs: 36, runRate: 7.2 })),
    } as unknown as HistoryQueryService;
    const matches = { getMatch: vi.fn(async () => liveMatch) } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds, { history, identity }));
    const result = await registry.execute('project_next_overs', JSON.stringify({ matchId: '61521', overs: 6 }));
    expect(result.ok).toBe(true);
    const data = result.data as {
      available: boolean;
      signals: Array<{ source: string }>;
      blendedRunRate: number;
      context: { batterMapped: boolean; latiyalWinProbability: unknown[] };
    };
    expect(data.available).toBe(true);
    expect(data.signals.map((s) => s.source)).toEqual(
      expect.arrayContaining(['live_rr', 'recent_overs', 'batter_venue', 'bowler_venue', 'batter_vs_bowler']),
    );
    expect(data.context.batterMapped).toBe(true);
    expect(data.context.latiyalWinProbability).toHaveLength(2);
    expect(data.blendedRunRate).not.toBe(10);
  });
});

describe('pitch conditions', () => {
  it('routes pitch asks to get_pitch_conditions (not out_of_domain)', () => {
    expect(wantsPitchAsk("pitch condition for today's match")).toBe(true);
    expect(wantsPitchAsk('What is the weather in Paris?')).toBe(false);
    const tools = new Set(['get_pitch_conditions', 'get_venue_history', 'get_match']);
    const calls = planAskTools("pitch condition for today's match", '61521', tools, { strict: true });
    expect(calls[0]?.name).toBe('get_pitch_conditions');
    expect(JSON.parse(calls[0]!.arguments)).toMatchObject({ matchId: '61521' });
  });

  it('parses pitch text and venue scoring lean + toss advantage', () => {
    const feed = parsePitchFeed({
      venue_id: 9,
      venue_name: 'Wankhede Stadium',
      city: 'Mumbai',
      pitch_report: 'Good batting surface, true bounce',
      weather: 'Clear, slight dew later',
    });
    expect(feed.venueId).toBe(9);
    expect(feed.pitchText).toMatch(/batting surface/i);
    expect(feed.weatherText).toMatch(/dew/i);

    const scoring = parseVenueScoringPattern({
      matches: 40,
      average_first_innings_score: 165,
      bat_first_wins: 12,
      chasing_wins: 28,
    });
    expect(scoring.available).toBe(true);
    expect(scoring.lean).toBe('chase');

    const adv = pitchTeamAdvantage({
      lean: 'chase',
      teamA: 'India',
      teamB: 'England',
      tossWinner: 'India',
      tossDecision: 'bowl',
    });
    expect(adv.favouredSide).toBe('India');
  });

  it('runs get_pitch_conditions from matchInfo + venueScoringPattern', async () => {
    const feeds = {
      get: vi.fn(async (endpoint: string) => {
        if (endpoint === 'matchInfo') {
          return {
            data: {
              venue_id: 9,
              venue_name: 'Wankhede Stadium',
              city: 'Mumbai',
              pitch_report: 'Dry pitch, spinners later',
              toss_winner: 'Delhi Royals',
              toss_decision: 'bat',
            },
            stale: false,
            message: null,
            updatedAt: '',
            endpoint,
            params: {},
          };
        }
        if (endpoint === 'liveMatch') {
          return { data: {}, stale: false, message: null, updatedAt: '', endpoint, params: {} };
        }
        if (endpoint === 'venuesDetail') {
          return {
            data: { venue_id: 9, name: 'Wankhede Stadium', city: 'Mumbai' },
            stale: false,
            message: null,
            updatedAt: '',
            endpoint,
            params: {},
          };
        }
        if (endpoint === 'venueScoringPattern') {
          return {
            data: { matches: 30, average_first_innings_score: 170, bat_first_wins: 20, chasing_wins: 10 },
            stale: false,
            message: null,
            updatedAt: '',
            endpoint,
            params: {},
          };
        }
        throw new Error(`unexpected ${endpoint}`);
      }),
    } as unknown as FeedsService;
    const matches = {
      getMatch: vi.fn(async () => ({
        ...match,
        venue: { name: 'Wankhede Stadium', city: 'Mumbai' },
      })),
      getLive: vi.fn(async () => ({ matches: [], updatedAt: null, stale: false })),
    } as unknown as MatchesService;
    const registry = new AiToolRegistry(createPredictionTools(matches, feeds));
    const result = await registry.execute('get_pitch_conditions', JSON.stringify({ matchId: '61521' }));
    expect(result.ok).toBe(true);
    const data = result.data as {
      available: boolean;
      pitchText: string | null;
      scoringPattern: { lean: string | null };
      advantage: { favouredSide: string | null };
    };
    expect(data.available).toBe(true);
    expect(data.pitchText).toMatch(/spinners/i);
    expect(data.scoringPattern.lean).toBe('bat_first');
    expect(data.advantage.favouredSide).toBe('Delhi Royals');
  });
});
