import { all, run, getSetting, setSetting } from './db.ts';

export interface Thresholds {
  heartbreakMargin: number;
  benchBlunder: number;
  flipperMin: number;
  ghostCap: number;
  crueltyFactor: number;
}
export const DEFAULT_THRESHOLDS: Thresholds = {
  heartbreakMargin: 3.5,
  benchBlunder: 25,
  flipperMin: 20,
  ghostCap: 5,
  crueltyFactor: 1.25,
};
export const getThresholds = (): Thresholds => ({
  ...DEFAULT_THRESHOLDS,
  ...getSetting<Partial<Thresholds>>('thresholds', {}),
});
export const saveThresholds = (t: Thresholds) => setSetting('thresholds', t);

export interface TeamStat {
  team_key: string;
  name: string;
  manager: string;
  logo_url: string | null;
  wins: number;
  losses: number;
  ties: number;
  pf: number;
  pa: number;
  rank: number | null;
  games: number;
  expectedWins: number;
  luckGap: number;
  crueltyIndex: number;
  benchPoints: number;
  worstBenchWeek: { week: number; gap: number } | null;
  optimalPct: number | null;
  claims: number;
  trades: number;
  moves: number;
  closeLosses: number;
  closestLoss: { week: number; margin: number } | null;
  winPct: number;
}

export const record = (t: { wins: number; losses: number; ties: number }) =>
  `${t.wins}-${t.losses}${t.ties ? '-' + t.ties : ''}`;
export const fmt = (n: number, d = 1) =>
  n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

export function getTeamStats(season: number, th = getThresholds()): TeamStat[] {
  const teams = all<any>('SELECT * FROM teams WHERE season = ?', season);
  const matchups = all<any>('SELECT * FROM matchups WHERE season = ? AND is_playoffs = 0', season);
  const lineups = all<any>('SELECT * FROM lineups WHERE season = ?', season);
  const txs = all<any>('SELECT team_key, type, COUNT(*) c FROM transactions WHERE season = ? GROUP BY team_key, type', season);

  const byWeek = new Map<number, any[]>();
  for (const m of matchups) (byWeek.get(m.week) ?? byWeek.set(m.week, []).get(m.week)!).push(m);
  const expected = new Map<string, number>();
  for (const rows of byWeek.values()) {
    for (const r of rows) {
      const beaten = rows.filter((o) => o.team_key !== r.team_key && o.points < r.points).length;
      const tied = rows.filter((o) => o.team_key !== r.team_key && o.points === r.points).length;
      expected.set(r.team_key, (expected.get(r.team_key) ?? 0) + (beaten + tied / 2) / Math.max(rows.length - 1, 1));
    }
  }
  const avgPa = teams.length ? teams.reduce((s, t) => s + t.pa, 0) / teams.length : 0;
  const sdPa = Math.sqrt(teams.reduce((s, t) => s + (t.pa - avgPa) ** 2, 0) / Math.max(teams.length, 1)) || 1;

  const stats = teams.map<TeamStat>((t) => {
    const mine = matchups.filter((m) => m.team_key === t.team_key);
    const lu = lineups.filter((l) => l.team_key === t.team_key);
    const count = (type: string) => txs.find((x) => x.team_key === t.team_key && x.type === type)?.c ?? 0;
    const losses = mine.filter((m) => m.points < m.opp_points);
    const close = losses.filter((m) => m.opp_points - m.points < th.heartbreakMargin);
    const closest = losses.sort((a, b) => a.opp_points - a.points - (b.opp_points - b.points))[0];
    const worst = lu
      .map((l) => ({ week: l.week, gap: l.optimal_points - l.started_points }))
      .sort((a, b) => b.gap - a.gap)[0];
    const actual = lu.reduce((s, l) => s + l.started_points, 0);
    const optimal = lu.reduce((s, l) => s + l.optimal_points, 0);
    const games = t.wins + t.losses + t.ties;
    const exp = expected.get(t.team_key) ?? t.wins;
    const luckGap = t.wins + t.ties / 2 - exp;
    const claims = count('add');
    const trades = count('trade');
    return {
      team_key: t.team_key, name: t.name, manager: t.manager, logo_url: t.logo_url,
      wins: t.wins, losses: t.losses, ties: t.ties, pf: t.pf, pa: t.pa, rank: t.final_rank, games,
      expectedWins: exp, luckGap,
      crueltyIndex: -luckGap + (th.crueltyFactor - 1) * ((t.pa - avgPa) / sdPa),
      benchPoints: lu.reduce((s, l) => s + l.bench_points, 0),
      worstBenchWeek: worst ?? null,
      optimalPct: optimal ? (actual / optimal) * 100 : null,
      claims, trades, moves: claims + trades + count('drop'),
      closeLosses: close.length,
      closestLoss: closest ? { week: closest.week, margin: closest.opp_points - closest.points } : null,
      winPct: games ? (t.wins + t.ties / 2) / games : 0,
    };
  });
  return stats;
}

/* ------------------------------ award catalogue ------------------------------ */

export interface AwardDef {
  slug: string;
  category: string;
  title: string;
  blurb: string;
  kind: 'auto' | 'poll';
  formula?: string;
}

export const CATEGORIES = [
  'Team Name Awards — The Creative Arts',
  'On-Field Battles & Performance',
  'Manager & Inside Joke Honors',
  'Statistical & Luck-Based Traps',
  'The Cellar & Last-Place Hall of Shame',
];

export const DEFAULT_AWARDS: AwardDef[] = [
  { slug: 'creative-name', category: CATEGORIES[0], title: 'Most Creative Name', kind: 'poll', blurb: 'Pure artistry in franchise naming.' },
  { slug: 'topical-name', category: CATEGORIES[0], title: 'Most Topical Name', kind: 'poll', blurb: 'Best pop-culture crossover.' },
  { slug: 'pun-name', category: CATEGORIES[0], title: 'Best Pun Name', kind: 'poll', blurb: 'Groan-worthy wordplay.' },
  { slug: 'nostalgic-name', category: CATEGORIES[0], title: 'Most Nostalgic Name', kind: 'poll', blurb: 'A blast from the past.' },
  { slug: 'wtf-name', category: CATEGORIES[0], title: 'The "WTF" Award', kind: 'poll', blurb: 'Self-fulfilling prophecy of a name.' },

  { slug: 'dominant', category: CATEGORIES[1], title: 'Most Dominant Performance', kind: 'auto', formula: 'dominant', blurb: 'Best record, then most points.' },
  { slug: 'resilient', category: CATEGORIES[1], title: 'Most Resilient Manager', kind: 'poll', blurb: 'Fought through adversity.' },
  { slug: 'waiver-pickup', category: CATEGORIES[1], title: 'Best Waiver Wire Pickup', kind: 'poll', blurb: 'The pickup that changed a season.' },
  { slug: 'best-draft', category: CATEGORIES[1], title: 'Best Draft Pick', kind: 'poll', blurb: 'Draft-day larceny.' },
  { slug: 'worst-draft', category: CATEGORIES[1], title: 'Worst Draft Pick', kind: 'poll', blurb: 'A pick that aged like milk.' },
  { slug: 'heartbreak', category: CATEGORIES[1], title: 'Most Heartbreaking Loss', kind: 'auto', formula: 'heartbreak', blurb: 'Most losses by less than the Heartbreak Margin.' },

  { slug: 'moty', category: CATEGORIES[2], title: 'Manager of the Year', kind: 'poll', blurb: 'The best to ever manage a roster.' },
  { slug: 'delusional', category: CATEGORIES[2], title: 'Most Delusional Manager', kind: 'auto', formula: 'delusional', blurb: 'Fewest moves on a sub-.500 team.' },
  { slug: 'wall-street', category: CATEGORIES[2], title: 'Most Likely to Trade (Wall Street Broker)', kind: 'auto', formula: 'trader', blurb: 'Most accepted trades.' },
  { slug: 'trash-talker', category: CATEGORIES[2], title: 'Best Trash Talker', kind: 'poll', blurb: 'Group-chat dominance.' },
  { slug: 'rookie', category: CATEGORIES[2], title: 'Rookie of the Year', kind: 'poll', blurb: 'Best first-year manager.' },
  { slug: 'sportsmanship', category: CATEGORIES[2], title: 'Best Sportsmanship', kind: 'poll', blurb: 'Grace in victory and defeat.' },

  { slug: 'scoring-machine', category: CATEGORIES[3], title: 'The Scoring Machine (PF Champion)', kind: 'auto', formula: 'maxPf', blurb: 'Most points scored.' },
  { slug: 'dry-spell', category: CATEGORIES[3], title: 'The Dry Spell Trophy', kind: 'auto', formula: 'minPf', blurb: 'Fewest points scored.' },
  { slug: 'iron-man', category: CATEGORIES[3], title: 'The Iron Man (Set It & Forget It)', kind: 'auto', formula: 'ironMan', blurb: 'Fewest roster moves.' },
  { slug: 'frequent-flipper', category: CATEGORIES[3], title: 'The Frequent Flipper (Waiver Wizard)', kind: 'auto', formula: 'flipper', blurb: 'Most waiver claims.' },
  { slug: 'doormat', category: CATEGORIES[3], title: 'The Doormat Award', kind: 'auto', formula: 'maxPa', blurb: 'Most points against.' },
  { slug: 'bench-blunder', category: CATEGORIES[3], title: 'The Bench Blunder', kind: 'auto', formula: 'bench', blurb: 'Biggest single-week lineup gap.' },
  { slug: 'cry-baby', category: CATEGORIES[3], title: 'The Cry Baby Award', kind: 'auto', formula: 'cruelty', blurb: 'Most cruelly treated by the schedule.' },
  { slug: 'coaching-iq', category: CATEGORIES[3], title: 'Coaching IQ Champion', kind: 'auto', formula: 'coaching', blurb: 'Highest share of optimal lineup scored.' },

  { slug: 'sacko', category: CATEGORIES[4], title: 'The Sacko', kind: 'auto', formula: 'sacko', blurb: 'Last place at season end.' },
  { slug: 'bonehead', category: CATEGORIES[4], title: 'The Bonehead Award', kind: 'auto', formula: 'bonehead', blurb: 'Most starts of out/bye-week players.' },
];

export function ensureAwards(season: number) {
  DEFAULT_AWARDS.forEach((a, i) => {
    run(
      `INSERT OR IGNORE INTO awards (season, slug, category, title, blurb, kind, formula, sort, on_ballot)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      season, a.slug, a.category, a.title, a.blurb, a.kind, a.formula ?? null, i, a.kind === 'poll' ? 1 : 0,
    );
  });
}

export function ensureNominees(season: number) {
  run(
    `INSERT INTO nominees (award_id, team_key, label)
     SELECT a.id, t.team_key, t.name FROM awards a JOIN teams t ON t.season = a.season
     WHERE a.season = ? AND a.kind = 'poll' AND NOT EXISTS (SELECT 1 FROM nominees n WHERE n.award_id = a.id)`,
    season,
  );
}

/* ------------------------------ award resolution ------------------------------ */

export interface Winner {
  team_key?: string;
  label: string;
  manager?: string;
  value?: string;
  detail?: string;
}
export interface AwardResult {
  award: any;
  source: 'formula' | 'votes' | 'override' | 'none';
  winner: Winner | null;
  runnersUp: Winner[];
  tallies: { label: string; team_key: string | null; votes: number }[];
  totalVotes: number;
}

type Ranker = (s: TeamStat[], th: Thresholds, season: number) => Winner[];
const top = <T,>(arr: T[], key: (t: T) => number, dir: 1 | -1 = 1) =>
  [...arr].sort((a, b) => dir * (key(b) - key(a)));
const w = (t: TeamStat, value: string, detail?: string): Winner => ({
  team_key: t.team_key, label: t.name, manager: t.manager, value, detail,
});

const FORMULAS: Record<string, Ranker> = {
  maxPf: (s) => top(s, (t) => t.pf).map((t) => w(t, `${fmt(t.pf, 2)} PTS`, record(t))),
  minPf: (s) => top(s, (t) => t.pf, -1).map((t) => w(t, `${fmt(t.pf, 2)} PTS`, record(t))),
  maxPa: (s) => top(s, (t) => t.pa).map((t) => w(t, `${fmt(t.pa, 2)} PA`, record(t))),
  dominant: (s) =>
    top(s, (t) => t.winPct * 100000 + t.pf).map((t) => w(t, record(t), `${fmt(t.pf, 2)} PTS`)),
  flipper: (s, th) =>
    top(s, (t) => t.claims).filter((t) => t.claims >= th.flipperMin).map((t) => w(t, `${t.claims} claims`)),
  ironMan: (s, th) =>
    top(s, (t) => t.moves, -1).filter((t) => t.moves <= th.ghostCap).map((t) => w(t, `${t.moves} total moves`)),
  trader: (s) => top(s, (t) => t.trades).filter((t) => t.trades > 0).map((t) => w(t, `${t.trades} trades`)),
  delusional: (s) =>
    top(s.filter((t) => t.winPct < 0.5), (t) => t.moves, -1).map((t) =>
      w(t, `${t.moves} moves`, record(t))),
  bench: (s, th) =>
    top(s.filter((t) => t.worstBenchWeek && t.worstBenchWeek.gap >= th.benchBlunder), (t) => t.worstBenchWeek!.gap)
      .map((t) => w(t, `${fmt(t.worstBenchWeek!.gap, 2)} pts left`, `Week ${t.worstBenchWeek!.week}`)),
  heartbreak: (s) =>
    top(s.filter((t) => t.closeLosses > 0), (t) => t.closeLosses * 1000 - (t.closestLoss?.margin ?? 0)).map((t) =>
      w(t, `${t.closeLosses} close loss${t.closeLosses > 1 ? 'es' : ''}`,
        `Closest: ${fmt(t.closestLoss!.margin, 2)} pts (Wk ${t.closestLoss!.week})`)),
  cruelty: (s) =>
    top(s, (t) => t.crueltyIndex).map((t) =>
      w(t, `${t.luckGap >= 0 ? '+' : ''}${fmt(t.luckGap, 1)} luck`,
        `${fmt(t.expectedWins, 1)} expected W vs ${t.wins} actual`)),
  coaching: (s) =>
    top(s.filter((t) => t.optimalPct != null), (t) => t.optimalPct!).map((t) => w(t, `${fmt(t.optimalPct!, 1)}%`)),
  sacko: (s) =>
    top(s.filter((t) => t.rank), (t) => t.rank!).map((t) => w(t, `#${t.rank}`, record(t))),
  bonehead: (s, _th, season) => {
    const rows = all<any>(
      'SELECT team_key, COUNT(*) c FROM incidents WHERE season = ? GROUP BY team_key ORDER BY c DESC', season);
    return rows
      .map((r) => {
        const t = s.find((x) => x.team_key === r.team_key);
        return t ? w(t, `${r.c} dead start${r.c > 1 ? 's' : ''}`) : null;
      })
      .filter(Boolean) as Winner[];
  },
};

export function getAwardResults(season: number): AwardResult[] {
  ensureAwards(season);
  ensureNominees(season);
  const th = getThresholds();
  const stats = getTeamStats(season, th);
  const awards = all<any>('SELECT * FROM awards WHERE season = ? AND archived = 0 ORDER BY sort, id', season);
  return awards.map((award) => {
    const tallies = all<any>(
      `SELECT COALESCE(n.label, t.name) label, n.team_key, COUNT(v.voter_id) votes
       FROM nominees n LEFT JOIN teams t ON t.season = ? AND t.team_key = n.team_key
       LEFT JOIN votes v ON v.award_id = n.award_id AND v.team_key = COALESCE(n.team_key, 'nominee:' || n.id)
       WHERE n.award_id = ? GROUP BY n.id ORDER BY votes DESC`, season, award.id);
    const totalVotes = tallies.reduce((s, t) => s + t.votes, 0);
    let winner: Winner | null = null;
    let runnersUp: Winner[] = [];
    let source: AwardResult['source'] = 'none';
    if (award.override_label) {
      source = 'override';
      const t = stats.find((x) => x.name === award.override_label);
      winner = { label: award.override_label, manager: t?.manager, detail: award.override_note ?? undefined };
    } else if (award.kind === 'auto' && award.formula && FORMULAS[award.formula]) {
      const ranked = FORMULAS[award.formula](stats, th, season);
      if (ranked.length) {
        source = 'formula';
        winner = ranked[0];
        runnersUp = ranked.slice(1, 3);
      }
    } else if (totalVotes > 0) {
      source = 'votes';
      const t = stats.find((x) => x.team_key === tallies[0].team_key);
      winner = {
        team_key: tallies[0].team_key ?? undefined, label: tallies[0].label, manager: t?.manager,
        value: `${tallies[0].votes} of ${totalVotes} votes`,
      };
      runnersUp = tallies.slice(1, 3).map((x) => ({ label: x.label, value: `${x.votes} votes` }));
    }
    return { award, source, winner, runnersUp, tallies, totalVotes };
  });
}

export const getSeasons = () => all<any>('SELECT * FROM seasons ORDER BY season DESC');
export function resolveSeason(param: string | null): number | null {
  const seasons = getSeasons();
  if (!seasons.length) return null;
  const n = Number(param);
  if (n && seasons.some((s) => s.season === n)) return n;
  const cur = getSetting<number | null>('current_season', null);
  return cur && seasons.some((s) => s.season === cur) ? cur : seasons[0].season;
}
