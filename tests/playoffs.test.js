import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DATABASE_PATH = ':memory:';

const {
  standardOrder, bracketSize, byeCount, roundWeeks, clinchStatus, buildBracket, seedOrder, simulate, scoringModel,
} = await import('../src/lib/playoffs.ts');
const { resolveLatestLeagueKey, keyFromRenewRef } = await import('../src/lib/yahoo.ts');
const { matchupTeams, scoreboardMatchups } = await import('../src/lib/sync.ts');

const team = (key, wins, losses, pf = 1000, extra = {}) => ({
  team_key: key, name: key, manager: key, logo_url: null, wins, losses, ties: 0, pf, pa: 0,
  division_id: null, rank: null, seed: null, final_rank: null, clinched: false, streak: null, ...extra,
});

test('bracket shape: standard seeding, byes and round weeks', () => {
  assert.deepEqual(standardOrder(8), [1, 8, 4, 5, 2, 7, 3, 6]);
  assert.equal(bracketSize(6), 8);
  assert.equal(byeCount(6), 2);
  assert.equal(byeCount(4), 0);
  assert.deepEqual(roundWeeks(15, 17, 3), [[15], [16], [17]]);
  // two-week championship
  assert.deepEqual(roundWeeks(14, 17, 3), [[14], [15], [16, 17]]);
});

test('seeding uses win percentage, then points for, and puts division leaders first', () => {
  const order = seedOrder([team('a', 8, 5, 1500), team('b', 9, 4, 1200), team('c', 8, 5, 1600)]);
  assert.deepEqual(order.map((t) => t.team_key), ['b', 'c', 'a']);
  const div = seedOrder([
    team('a', 10, 3, 1500, { division_id: '1' }), team('b', 9, 4, 1500, { division_id: '1' }),
    team('c', 5, 8, 1500, { division_id: '2' }),
  ]);
  assert.deepEqual(div.map((t) => t.team_key), ['a', 'c', 'b']);
});

test('clinch and elimination hold in every remaining outcome', () => {
  // 4 teams, 2 playoff spots, one week left: a-b and c-d
  const teams = [team('a', 10, 2), team('b', 8, 4), team('c', 7, 5), team('d', 2, 10)];
  const flags = clinchStatus(teams, [['a', 'b'], ['c', 'd']], 2, 0);
  const close = clinchStatus([team('a', 9, 3), team('b', 8, 4), team('c', 3, 9), team('d', 3, 9)], [['a', 'b'], ['c', 'd']], 2, 0);
  assert.equal(close.get('a').top, false, 'b can tie a for #1 on wins, so #1 is not clinched');
  assert.equal(close.get('a').playoff, true);
  assert.equal(flags.get('a').playoff, true, 'a is 2+ games clear of 3rd place');
  assert.equal(flags.get('a').top, true, 'b can reach 9 wins at most');
  assert.equal(flags.get('b').playoff, false, 'c can tie b');
  assert.equal(flags.get('c').eliminated, false);
  assert.equal(flags.get('d').eliminated, true);
});

test('bounds are used when too many games remain to enumerate', () => {
  const teams = Array.from({ length: 12 }, (_, i) => team(`t${i}`, 12 - i, i));
  const remaining = [];
  for (let w = 0; w < 4; w++) for (let i = 0; i < 12; i += 2) remaining.push([`t${i}`, `t${i + 1}`]);
  const flags = clinchStatus(teams, remaining, 6, 2);
  assert.equal(flags.get('t0').playoff, true); // 12 wins min vs 7th-best max of 6+4=10
  assert.equal(flags.get('t11').eliminated, true); // 0+4 = 4 max, six teams already have 7+
  assert.equal(flags.get('t5').playoff, false);
});

test('buildBracket advances winners, honours byes and leaves undecided games open', () => {
  const seeds = ['s1', 's2', 's3', 's4', 's5', 's6'];
  const scores = { 's3|s6': [120, 100], 's4|s5': [90, 110], 's1|s5': [130, 95] };
  const { rounds, champion } = buildBracket(seeds, {
    reseed: false,
    weeks: [[15], [16], [17]],
    resolve: (a, b) => {
      const s = scores[`${a}|${b}`];
      return s ? { aPts: s[0], bPts: s[1], status: 'postevent', winner: s[0] > s[1] ? a : b } : null;
    },
  });
  assert.equal(rounds.length, 3);
  assert.deepEqual(rounds[0].games.map((g) => g.status), ['bye', 'postevent', 'bye', 'postevent']);
  assert.deepEqual(rounds[1].games.map((g) => [g.top.key, g.bottom?.key]), [['s1', 's5'], ['s2', 's3']]);
  assert.equal(rounds[1].games[0].winner, 's1');
  assert.equal(rounds[1].games[1].status, 'preevent');
  assert.equal(rounds[2].games[0].bottom.key, null, 'final waits on s2 vs s3');
  assert.equal(champion, null);
});

test('reseeded brackets follow the pairings Yahoo actually scheduled', () => {
  const seeds = ['s1', 's2', 's3', 's4'];
  const { rounds } = buildBracket(seeds, {
    reseed: true,
    weeks: [[15], [16]],
    resolve: () => null,
    actual: (round) => (round === 1 ? [['s1', 's3'], ['s2', 's4']] : []),
  });
  assert.deepEqual(rounds[0].games.map((g) => [g.top.key, g.bottom.key]), [['s1', 's3'], ['s2', 's4']]);
});

test('simulated odds are probabilities that add up', () => {
  const teams = [team('a', 9, 3, 1500), team('b', 7, 5, 1300), team('c', 6, 6, 1250), team('d', 2, 10, 1000)];
  const model = scoringModel(teams.flatMap((t) => [{ team_key: t.team_key, points: t.pf / 12 }]), teams.map((t) => t.team_key));
  const odds = simulate(teams, [{ a: 'a', b: 'd' }, { a: 'b', b: 'c' }], model, { spots: 2, reseed: false, weeks: [[15], [16]], runs: 2000 });
  const total = (k) => [...odds.values()].reduce((s, o) => s + o[k], 0);
  assert.ok(Math.abs(total('playoff') - 2) < 1e-9);
  assert.ok(Math.abs(total('title') - 1) < 1e-9);
  assert.equal(odds.get('a').playoff, 1);
  assert.equal(odds.get('d').playoff, 0);
});

test('renewal chain leads from an old season key to the newest season', async () => {
  assert.equal(keyFromRenewRef('461_60813'), '461.l.60813');
  assert.equal(keyFromRenewRef(''), null);
  const chain = {
    'league/449.l.60813/metadata': { league_key: '449.l.60813', renewed: '461_70000' },
    'league/461.l.70000/metadata': { league_key: '461.l.70000', renewed: '472_80000' },
  };
  const fetcher = async (path) => {
    if (!chain[path]) throw new Error('Yahoo API 404');
    return { fantasy_content: { league: [chain[path]] } };
  };
  // the 2026 league exists in the chain but can't be read yet: stop at the last readable season
  assert.equal(await resolveLatestLeagueKey('449.l.60813', fetcher), '461.l.70000');
  await assert.rejects(resolveLatestLeagueKey('1.l.1', fetcher), /404/);
});

test('scoreboard parsing finds teams nested under the matchup like Yahoo returns them', () => {
  const t = (key, pts) => ({ team: [[{ team_key: key }, { name: key }], { team_points: { total: String(pts) } }] });
  const scoreboard = {
    fantasy_content: { league: [{}, { scoreboard: { 0: { matchups: { 0: { matchup: {
      week: '3', status: 'postevent', is_playoffs: '0', 0: { teams: { 0: t('a', 101.5), 1: t('b', 99), count: 2 } },
    } }, count: 1 } } } }] },
  };
  const matchups = scoreboardMatchups(scoreboard);
  assert.equal(matchups.length, 1);
  const [a, b] = matchupTeams(matchups[0]);
  assert.equal(a.team_key, 'a');
  assert.equal(Number(b.team_points.total), 99);
});
