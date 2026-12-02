import {
  baselineHandled,
  extractHomeListMessages,
  isChaseNeedText,
  listReachedMilestoneKeys,
  nextPlayerMilestoneEvents,
  nextPushEvents,
  PLAYER_MILESTONES_SEEDED,
  resolvePlayerMilestones,
} from './match-push.events';

describe('match-push.events', () => {
  it('detects chase need lines and ignores Match Finished', () => {
    expect(isChaseNeedText('South Africa NEED 206 RUNS IN 45.1 OVERS TO WIN')).toBe(true);
    expect(isChaseNeedText('England need 285 runs in 50 overs to win')).toBe(true);
    expect(isChaseNeedText('Match Finished')).toBe(false);
    expect(isChaseNeedText('')).toBe(false);
  });

  it('baselines mid-chase enable so toss/match-start/chase are not backfilled', () => {
    const messages = extractHomeListMessages({
      match_id: 15731,
      team_a_short: 'RSA',
      team_b_short: 'BAN',
      match_status: 'Live',
      toss: 'Bangladesh have won the toss and have opted to bat',
      need_run_ball: 'South Africa NEED 206 RUNS IN 45.1 OVERS TO WIN',
      result: '',
    });
    expect(messages).not.toBeNull();
    const handled = baselineHandled(messages!);
    expect(handled).toEqual({ tossHandled: true, matchStartHandled: true, chaseHandled: true, resultHandled: false });
    expect(nextPushEvents(messages!, handled)).toEqual([]);
  });

  it('does not emit late match_start once 2nd innings is already visible', () => {
    // Old row: chase already sent, but matchStartHandled stayed false (overs missing at enable).
    const midChase = extractHomeListMessages({
      match_id: 42,
      team_a_short: 'DCP',
      team_b_short: 'MIE',
      toss: 'DCP won the toss',
      team_a_over: '20',
      team_b_over: '5.2',
      need_run_ball: 'MIE NEED 140 RUNS IN 14.4 OVERS TO WIN',
      result: '',
    })!;
    expect(
      nextPushEvents(midChase, {
        tossHandled: true,
        matchStartHandled: false,
        chaseHandled: true,
        resultHandled: false,
      }),
    ).toEqual([]);
  });

  it('emits only future result after mid-chase baseline', () => {
    const live = extractHomeListMessages({
      match_id: 1,
      team_a: 'A',
      team_b: 'B',
      toss: 'A won the toss',
      need_run_ball: 'B NEED 10 RUNS IN 2 OVERS TO WIN',
      result: '',
    })!;
    const handled = baselineHandled(live);
    const finished = extractHomeListMessages({
      match_id: 1,
      team_a: 'A',
      team_b: 'B',
      toss: 'A won the toss',
      need_run_ball: 'Match Finished',
      result: 'A won by 5 wickets',
    })!;
    expect(nextPushEvents(finished, handled)).toEqual([
      { event: 'result', body: 'A won by 5 wickets' },
    ]);
  });

  it('emits toss then chase then result in order for a fresh enable', () => {
    const pre = extractHomeListMessages({
      match_id: 2,
      team_a_short: 'ENG',
      team_b_short: 'AUS',
      toss: '',
      need_run_ball: '',
      result: '',
    })!;
    let handled = baselineHandled(pre);
    expect(handled).toEqual({ tossHandled: false, matchStartHandled: false, chaseHandled: false, resultHandled: false });

    const afterToss = extractHomeListMessages({
      match_id: 2,
      team_a_short: 'ENG',
      team_b_short: 'AUS',
      toss: 'England have won the toss and have opted to bat',
      need_run_ball: '',
      result: '',
    })!;
    expect(nextPushEvents(afterToss, handled)).toEqual([
      { event: 'toss', body: 'England have won the toss and have opted to bat' },
    ]);
    handled = { ...handled, tossHandled: true };

    const afterChase = extractHomeListMessages({
      match_id: 2,
      team_a_short: 'ENG',
      team_b_short: 'AUS',
      toss: 'England have won the toss and have opted to bat',
      need_run_ball: 'Australia NEED 285 RUNS IN 50 OVERS TO WIN',
      result: '',
    })!;
    expect(nextPushEvents(afterChase, handled)).toEqual([
      { event: 'chase', body: 'Australia NEED 285 RUNS IN 50 OVERS TO WIN' },
    ]);
  });


  it('emits match start on first ball then 2nd innings', () => {
    const pre = extractHomeListMessages({
      match_id: 9,
      team_a_short: 'IND',
      team_b_short: 'SL',
      toss: '',
      team_a_over: '0',
      team_b_over: '0',
      need_run_ball: '',
      result: '',
    })!;
    let handled = baselineHandled(pre);

    const tossed = extractHomeListMessages({
      match_id: 9,
      team_a_short: 'IND',
      team_b_short: 'SL',
      toss: 'India won the toss and opted to bat',
      team_a_over: '0',
      team_b_over: '0',
      need_run_ball: '',
      result: '',
    })!;
    expect(nextPushEvents(tossed, handled).map((e) => e.event)).toEqual(['toss']);
    handled = { ...handled, tossHandled: true };

    const firstBall = extractHomeListMessages({
      match_id: 9,
      team_a_short: 'IND',
      team_b_short: 'SL',
      toss: 'India won the toss and opted to bat',
      team_a_over: '0.1',
      team_b_over: '0',
      need_run_ball: '',
      result: '',
    })!;
    expect(nextPushEvents(firstBall, handled)).toEqual([
      { event: 'match_start', body: 'IND vs SL — 1st innings started.' },
    ]);
    handled = { ...handled, matchStartHandled: true };

    const second = extractHomeListMessages({
      match_id: 9,
      team_a_short: 'IND',
      team_b_short: 'SL',
      toss: 'India won the toss and opted to bat',
      team_a_over: '20',
      team_b_over: '0.1',
      need_run_ball: 'Sri Lanka NEED 180 RUNS IN 20 OVERS TO WIN',
      result: '',
    })!;
    expect(nextPushEvents(second, handled)).toEqual([
      { event: 'chase', body: 'Sri Lanka NEED 180 RUNS IN 20 OVERS TO WIN' },
    ]);
  });

  it('detects fifty, century, and five-wicket once each per innings', () => {
    const innings = [
      {
        inning: 1,
        batting: [
          { sportmonksId: 1, name: 'Rohit', runs: 52, atCrease: true },
          { sportmonksId: 2, name: 'Kohli', runs: 101, atCrease: false },
        ],
        bowling: [{ sportmonksId: 9, name: 'Bumrah', wickets: 5, runs: 28 }],
      },
    ];
    expect(listReachedMilestoneKeys(innings)).toEqual([
      'fifty:1:i1',
      'fifty:2:i1',
      'hundred:2:i1',
      'fivefer:9:i1',
    ]);
    const fresh = nextPlayerMilestoneEvents(innings, []);
    expect(fresh.map((e) => e.key)).toEqual(['fifty:1:i1', 'fifty:2:i1', 'hundred:2:i1', 'fivefer:9:i1']);
    expect(fresh.find((e) => e.event === 'fifty' && e.key.includes(':1:'))?.body).toMatch(/fifty \(52\*\)/);
    expect(fresh.find((e) => e.event === 'hundred')?.body).toMatch(/century \(101\)/);
    expect(fresh.find((e) => e.event === 'fivefer')?.body).toMatch(/5 wickets \(5\/28\)/);

    // Mid-enable baseline: nothing new until someone else reaches a mark.
    expect(nextPlayerMilestoneEvents(innings, listReachedMilestoneKeys(innings))).toEqual([]);
  });

  it('turning on mid 2nd innings seeds 1st-inn fifties without pushing them', () => {
    const innings = [
      {
        inning: 1,
        batting: [
          { sportmonksId: 10, name: 'Towhid Hridoy', runs: 68 },
          { sportmonksId: 11, name: 'Quinton de Kock', runs: 63 },
        ],
        bowling: [],
      },
      {
        inning: 2,
        batting: [{ sportmonksId: 20, name: 'Lhuan-dre Pretorius', runs: 57, atCrease: true }],
        bowling: [],
      },
    ];

    // First observation after enable (empty state) → seed only, no emit.
    const first = resolvePlayerMilestones(innings, []);
    expect(first.action).toBe('seed');
    if (first.action !== 'seed') return;
    expect(first.milestonesSent).toEqual([
      'fifty:10:i1',
      'fifty:11:i1',
      'fifty:20:i2',
      PLAYER_MILESTONES_SEEDED,
    ]);
    expect(resolvePlayerMilestones(innings, first.milestonesSent)).toEqual({ action: 'wait' });

    // Later, a new fifty in the chase does push.
    const later = [
      innings[0]!,
      {
        inning: 2,
        batting: [
          { sportmonksId: 20, name: 'Lhuan-dre Pretorius', runs: 57 },
          { sportmonksId: 21, name: 'New Batter', runs: 50, atCrease: true },
        ],
        bowling: [],
      },
    ];
    const emitted = resolvePlayerMilestones(later, first.milestonesSent);
    expect(emitted.action).toBe('emit');
    if (emitted.action !== 'emit') return;
    expect(emitted.events).toEqual([
      { event: 'fifty', key: 'fifty:21:i2', body: 'New Batter scores a fifty (50*).' },
    ]);
  });
});
