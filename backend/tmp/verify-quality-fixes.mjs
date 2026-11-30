/**
 * Local gateway check for the 18 partial failure modes (no network).
 * Run: npx tsx tmp/verify-quality-fixes.ts  OR compile via vitest.
 */
import { AiGateway } from '../src/ai/ai-gateway.ts';
import { MockLlmProvider } from '../src/ai/llm/mock-llm.provider.ts';
import { AiToolRegistry } from '../src/ai/tools/ai-tool.registry.ts';
import { requiredRateTool } from '../src/ai/tools/calculator-tools.ts';

const match = {
  teams: ['NZ', 'IND'],
  statusDetail: 'Live',
  chaseActive: true,
  current: {
    battingTeam: 'IND',
    score: 120,
    wickets: 3,
    overs: '15.2',
    runsRequired: 80,
    ballsRemaining: 88,
    requiredRunRate: 5.45,
    runRate: 7.8,
  },
  batsmen: [
    { name: 'Kohli', runs: 40, balls: 30 },
    { name: 'Rahul', runs: 22, balls: 18 },
  ],
  bowler: { name: 'Boult' },
  target: 200,
  innings: [
    { team: 'NZ', score: '199/8', overs: '50' },
    { team: 'IND', score: '120/3', overs: '15.2' },
  ],
};

const tools = [
  requiredRateTool,
  {
    definition: { name: 'get_match', description: 'm', parameters: { type: 'object', properties: {} } },
    parse: () => ({}),
    run: async () => match,
    label: () => 'Live match',
  },
  {
    definition: { name: 'get_win_probability', description: 'w', parameters: { type: 'object', properties: {} } },
    parse: () => ({}),
    run: async () => ({ available: false, teams: [] }),
    label: () => 'Win%',
  },
  {
    definition: { name: 'get_recent_commentary', description: 'c', parameters: { type: 'object', properties: {} } },
    parse: () => ({}),
    run: async () => ({ items: [{ over: '15.1', text: '1 run' }, { over: '15.2', text: '4 runs' }] }),
    label: () => 'Commentary',
  },
  {
    definition: { name: 'get_player_history', description: 'p', parameters: { type: 'object', properties: {} } },
    parse: () => ({}),
    run: async () => ({ error: 'should not hit' }),
    label: () => 'Hist',
  },
  {
    definition: { name: 'get_event_titles', description: 't', parameters: { type: 'object', properties: {} } },
    parse: () => ({}),
    run: async () => ({ event: 'Asia Cup', top: null, leaders: [] }),
    label: () => 'Titles',
  },
];

const gw = new AiGateway(new MockLlmProvider(), new AiToolRegistry(tools));
const qs = [
  ['How many bouncers are allowed per over?', null],
  ['How many overseas players can play in an IPL match?', null],
  ['How many matches are there in a World Cup?', null],
  ['How many times has India won the Asia Cup?', null],
  ['How many wicketkeepers should I pick in fantasy cricket?', null],
  ['How many points does a wicket earn in fantasy cricket?', null],
  ['How many players from one team can I select?', null],
  ['How many overs are left in the innings?', '15142'],
  ['How many runs were scored in the last 5 overs?', '15142'],
  ["Who is likely to win today's match?", '15142'],
  ['will dew help the team batting second?', '15142'],
  ['Is this team in a strong position right now?', '15142'],
];

let bad = 0;
for (const [q, mid] of qs) {
  const r = await gw.answer({
    question: q,
    language: 'en',
    matchId: mid,
    maxOutputTokens: 400,
    signal: AbortSignal.timeout(10000),
  });
  const fail = /Open a match|only answer cricket|No Final winners|Wicketkeepers Should|Win chance not available yet/i.test(
    r.answer,
  );
  if (fail) bad += 1;
  console.log(`${fail ? 'BAD' : 'OK '} ${q}`);
  console.log(`    ${r.answer.replace(/\s+/g, ' ').slice(0, 180)}`);
}
console.log(`\nbad=${bad}/${qs.length}`);
process.exit(bad ? 1 : 0);
