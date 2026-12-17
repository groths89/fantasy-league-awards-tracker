// Demo data:  npm run seed   (add --reset to wipe first)
import { all, run, exec, tx, setSetting } from '../src/lib/db.ts';

if (process.argv.includes('--reset')) {
  for (const t of ['seasons','teams','matchups','lineups','incidents','transactions','sync_log','awards','nominees','voters','votes','sacko','audit_log','settings'])
    exec(`DELETE FROM ${t}`);
}
if (all('SELECT 1 FROM seasons LIMIT 1').length) {
  console.log('Database already has data. Use --reset to replace it.');
  process.exit(0);
}

let seed = 42;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const between = (a: number, b: number) => a + rnd() * (b - a);
const r2 = (n: number) => Math.round(n * 100) / 100;

const TEAMS: [string, string, number][] = [
  ['Gotham Gridiron Ghosts', 'Marcus', 118], ['Brooklyn Blitz', 'Danny', 112], ['Harlem Hailmarys', 'Tasha', 110],
  ['Queens Quarterbacks', 'Priya', 106], ['Bronx Bombers FC', 'Luis', 104], ['Staten Island Sackers', 'Greg', 101],
  ['Hudson Heartbreakers', 'Jess', 99], ['Wall Street Wolves', 'Evan', 97], ['Empire State of Mind', 'Nina', 95],
  ['Central Park Punters', 'Omar', 92], ['Tebow Time Machine', 'Kyle', 89], ['Kneel Before Zod', 'Sam', 84],
];
const PLAYERS = ['J. Chase', 'C. McCaffrey', 'T. Hill', 'A. St. Brown', 'J. Jefferson', 'B. Robinson', 'D. Henry', 'P. Mahomes'];
const SEASONS = [2025, 2024, 2023];
const WEEKS = 14;

function schedule(n: number) {
  const ids = [...Array(n).keys()];
  const rounds: [number, number][][] = [];
  for (let r = 0; r < n - 1; r++) {
    rounds.push(Array.from({ length: n / 2 }, (_, i) => [ids[i], ids[n - 1 - i]] as [number, number]));
    ids.splice(1, 0, ids.pop()!);
  }
  return rounds;
}

tx(() => {
  for (const season of SEASONS) {
    const lk = `nfl.l.${season}`;
    const key = (i: number) => `${lk}.t.${i + 1}`;
    run(`INSERT INTO seasons (season, league_key, name, num_teams, start_week, end_week, playoff_start_week, current_week, is_finished, synced_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`, season, lk, 'New York G League', 12, 1, 17, 15, WEEKS, 1, new Date().toISOString());
    const pf = TEAMS.map(() => 0), pa = TEAMS.map(() => 0), w = TEAMS.map(() => 0), l = TEAMS.map(() => 0);
    const rounds = schedule(12);
    for (let wk = 1; wk <= WEEKS; wk++) {
      for (const [a, b] of rounds[(wk - 1) % rounds.length]) {
        const pts = [a, b].map((i) => r2(between(TEAMS[i][2] - 28, TEAMS[i][2] + 28)));
        [[a, b, pts[0], pts[1]], [b, a, pts[1], pts[0]]].forEach(([x, y, px, py]: any) => {
          run('INSERT INTO matchups (season, week, team_key, opp_key, points, opp_points) VALUES (?,?,?,?,?,?)', season, wk, key(x), key(y), px, py);
          pf[x] += px; pa[x] += py;
          if (px > py) w[x]++; else l[x]++;
          const bench = r2(between(15, 60));
          const unlucky = rnd() < 0.08 ? between(20, 40) : between(2, 14);
          run('INSERT INTO lineups VALUES (?,?,?,?,?,?)', season, wk, key(x), px, bench, r2(px + unlucky));
          if (rnd() < 0.05)
            run('INSERT OR IGNORE INTO incidents (season, week, team_key, player, position, reason) VALUES (?,?,?,?,?,?)',
              season, wk, key(x), PLAYERS[Math.floor(rnd() * PLAYERS.length)], 'WR', rnd() < 0.5 ? 'Bye week' : 'Ruled out (O)');
        });
      }
    }
    const order = TEAMS.map((_, i) => i).sort((x, y) => w[y] - w[x] || pf[y] - pf[x]);
    TEAMS.forEach(([name, manager], i) => {
      run('INSERT INTO teams (season, team_key, name, manager, wins, losses, pf, pa, final_rank) VALUES (?,?,?,?,?,?,?,?,?)',
        season, key(i), name, manager, w[i], l[i], r2(pf[i]), r2(pa[i]), order.indexOf(i) + 1);
      const adds = Math.floor(between(2, i % 4 === 0 ? 28 : 18));
      const trades = Math.floor(between(0, 5));
      let n = 0;
      for (let k = 0; k < adds; k++) run('INSERT INTO transactions VALUES (?,?,?,?,?)', season, `${i}-a${n++}`, key(i), 'add', 0);
      for (let k = 0; k < trades; k++) run('INSERT INTO transactions VALUES (?,?,?,?,?)', season, `${i}-t${n++}`, key(i), 'trade', 0);
      for (let k = 0; k < adds; k++) run('INSERT INTO transactions VALUES (?,?,?,?,?)', season, `${i}-d${n++}`, key(i), 'drop', 0);
    });
    run('INSERT INTO sacko (season, punishment) VALUES (?,?)', season, 'Wear a rival jersey to the draft');
  }
  setSetting('current_season', SEASONS[0]);
  setSetting('demo', true);
});
console.log('Seeded demo league: 12 teams x 3 seasons.');
