/**
 * Playoff picture: seeding, clinch/elimination, playoff odds and the bracket.
 * The pure functions at the top take plain data so they can be tested without a database.
 */
import { all, get } from './db.ts';

export interface PTeam {
  team_key: string;
  name: string;
  manager: string;
  logo_url: string | null;
  wins: number;
  losses: number;
  ties: number;
  pf: number;
  pa: number;
  division_id: string | null;
  rank: number | null;
  seed: number | null;
  final_rank: number | null;
  clinched: boolean;
  streak: string | null;
}

export interface PGame {
  week: number;
  a: string;
  b: string;
  aPts: number | null;
  bPts: number | null;
  aProj: number | null;
  bProj: number | null;
  status: 'preevent' | 'midevent' | 'postevent';
  isPlayoffs: boolean;
  isConsolation: boolean;
}

/* ---------------------------------- seeding ---------------------------------- */

export const winPct = (t: { wins: number; losses: number; ties: number }) => {
  const g = t.wins + t.losses + t.ties;
  return g ? (t.wins + t.ties / 2) / g : 0;
};

/** Yahoo's default order: win percentage, then points for. */
const compare = (a: PTeam, b: PTeam) => winPct(b) - winPct(a) || b.pf - a.pf;

const hasDivisions = (teams: PTeam[]) => new Set(teams.map((t) => t.division_id).filter(Boolean)).size > 1;

/** Teams in seeding order. With divisions, each division leader is seeded ahead of the wild cards. */
export function seedOrder(teams: PTeam[]): PTeam[] {
  const sorted = [...teams].sort(compare);
  if (!hasDivisions(teams)) return sorted;
  const leaders = new Map<string, PTeam>();
  for (const t of sorted) if (t.division_id && !leaders.has(t.division_id)) leaders.set(t.division_id, t);
  const top = [...leaders.values()].sort(compare);
  return [...top, ...sorted.filter((t) => !top.includes(t))];
}

export const bracketSize = (p: number) => 2 ** Math.ceil(Math.log2(Math.max(p, 2)));
export const byeCount = (p: number) => bracketSize(p) - p;

/** Standard bracket order of seeds for a power-of-two field: 8 -> [1,8,4,5,2,7,3,6]. */
export function standardOrder(size: number): number[] {
  let order = [1];
  while (order.length < size) {
    const n = order.length * 2;
    order = order.flatMap((s) => [s, n + 1 - s]);
  }
  return order;
}

/** Weeks played in each playoff round. A two-week championship (or two-week rounds) absorbs the spare weeks. */
export function roundWeeks(playoffStart: number, endWeek: number, rounds: number): number[][] {
  const total = Math.max(endWeek - playoffStart + 1, rounds);
  const perRound = total >= rounds * 2 ? 2 : 1;
  const out: number[][] = [];
  let week = playoffStart;
  for (let r = 1; r <= rounds; r++) {
    const len = r === rounds ? Math.max(total - (week - playoffStart), 1) : perRound;
    out.push(Array.from({ length: len }, (_, i) => week + i));
    week += len;
  }
  return out;
}

/* ---------------------------------- clinching --------------------------------- */

export interface ClinchFlags {
  playoff: boolean;
  bye: boolean;
  top: boolean;
  eliminated: boolean;
}

/**
 * Who has clinched or been eliminated, given the regular-season games still to play.
 * Ties in wins are treated as unresolved (the points-for tiebreak can't be known in advance).
 * Exact for up to 18 remaining games (every outcome is enumerated); otherwise uses safe bounds.
 * Leagues with divisions return no flags here: Yahoo's own clinched flag is used instead.
 */
export function clinchStatus(teams: PTeam[], remaining: [string, string][], spots: number, byes: number): Map<string, ClinchFlags> {
  const out = new Map<string, ClinchFlags>();
  const n = teams.length;
  if (hasDivisions(teams) || !n) {
    for (const t of teams) out.set(t.team_key, { playoff: false, bye: false, top: false, eliminated: false });
    return out;
  }
  const idx = new Map(teams.map((t, i) => [t.team_key, i]));
  const base = teams.map((t) => t.wins + t.ties / 2);
  const games = remaining
    .map(([a, b]) => [idx.get(a), idx.get(b)] as [number | undefined, number | undefined])
    .filter((g): g is [number, number] => g[0] !== undefined && g[1] !== undefined);

  const canMiss = new Array(n).fill(false);
  const canMissBye = new Array(n).fill(false);
  const canMissTop = new Array(n).fill(false);
  const canMake = new Array(n).fill(false);

  if (games.length <= 18) {
    const w = new Array<number>(n);
    for (let mask = 0; mask < 2 ** games.length; mask++) {
      for (let i = 0; i < n; i++) w[i] = base[i];
      for (let g = 0; g < games.length; g++) w[(mask >> g) & 1 ? games[g][0] : games[g][1]]++;
      for (let x = 0; x < n; x++) {
        let above = 0;
        let atOrAbove = 0;
        for (let o = 0; o < n; o++) {
          if (o === x) continue;
          if (w[o] > w[x]) above++;
          if (w[o] >= w[x]) atOrAbove++;
        }
        if (above < spots) canMake[x] = true;
        if (atOrAbove >= spots) canMiss[x] = true;
        if (atOrAbove >= byes) canMissBye[x] = true;
        if (atOrAbove >= 1) canMissTop[x] = true;
      }
    }
  } else {
    const left = new Array(n).fill(0);
    for (const [a, b] of games) { left[a]++; left[b]++; }
    const min = base;
    const max = base.map((w, i) => w + left[i]);
    for (let x = 0; x < n; x++) {
      let couldPass = 0;
      let surePass = 0;
      for (let o = 0; o < n; o++) {
        if (o === x) continue;
        if (max[o] >= min[x]) couldPass++;
        if (min[o] > max[x]) surePass++;
      }
      canMiss[x] = couldPass >= spots;
      canMissBye[x] = couldPass >= byes;
      canMissTop[x] = couldPass >= 1;
      canMake[x] = surePass < spots;
    }
  }
  teams.forEach((t, i) => out.set(t.team_key, {
    playoff: !canMiss[i],
    bye: byes > 0 && !canMissBye[i],
    top: !canMissTop[i],
    eliminated: !canMake[i],
  }));
  return out;
}

/* ----------------------------------- bracket ---------------------------------- */

export interface Slot {
  key: string | null;
  seed: number | null;
  /** For an undecided slot: the seeds that could fill it, e.g. "#3 / #6". */
  hint?: string;
}
export interface BracketGame {
  top: Slot;
  bottom: Slot | null; // null = bye
  topPts: number | null;
  bottomPts: number | null;
  status: 'preevent' | 'midevent' | 'postevent' | 'bye' | 'tbd';
  winner: string | null;
}
export interface BracketRound {
  round: number;
  name: string;
  weeks: number[];
  games: BracketGame[];
}
export interface GameResult {
  aPts: number | null;
  bPts: number | null;
  status: 'preevent' | 'midevent' | 'postevent';
  winner: string | null;
}

export function roundName(round: number, rounds: number) {
  const fromEnd = rounds - round;
  return fromEnd === 0 ? 'Championship' : fromEnd === 1 ? 'Semifinals' : fromEnd === 2 ? 'Quarterfinals' : `Round ${round}`;
}

/**
 * Walk the winners' bracket round by round.
 * `resolve` scores a game between two known teams (null = not scheduled yet).
 * `actual` returns the pairings Yahoo actually scheduled for a round; when present they replace the projected
 * pairings, which keeps the bracket right for reseeded leagues.
 */
export function buildBracket(
  seeds: string[],
  opts: {
    reseed: boolean;
    weeks: number[][];
    resolve: (a: string, b: string, round: number) => GameResult | null;
    actual?: (round: number, participants: Set<string>) => [string, string][];
  },
): { rounds: BracketRound[]; champion: string | null } {
  const p = seeds.length;
  const size = bracketSize(p);
  const total = Math.log2(size);
  const seedOf = new Map(seeds.map((k, i) => [k, i + 1]));
  const slot = (seed: number): Slot => ({ key: seeds[seed - 1] ?? null, seed });
  const order = standardOrder(size);
  let pairs: [Slot, Slot | null][] = [];
  for (let i = 0; i < order.length; i += 2) {
    pairs.push([slot(order[i]), order[i + 1] <= p ? slot(order[i + 1]) : null]);
  }
  const rounds: BracketRound[] = [];
  let champion: string | null = null;

  for (let r = 1; r <= total; r++) {
    const participants = new Set(pairs.flatMap(([a, b]) => [a.key, b?.key]).filter((k): k is string => Boolean(k)));
    const scheduled = opts.actual?.(r, participants) ?? [];
    if (scheduled.length) {
      const unused = [...scheduled];
      const take = (pair: [Slot, Slot | null]) => {
        const known = [pair[0].key, pair[1]?.key].filter(Boolean);
        const i = unused.findIndex(([a, b]) => known.includes(a) || known.includes(b));
        return i >= 0 ? unused.splice(i, 1)[0] : null;
      };
      const matched = pairs.map((pair) => (pair[1] === null && pair[0].key ? null : take(pair)));
      pairs = pairs.map((pair, i) => {
        const game = matched[i] ?? (pair[1] !== null && !pair[0].key && !pair[1]?.key ? unused.shift() ?? null : null);
        if (!game) return pair;
        const [a, b] = [...game].sort((x, y) => (seedOf.get(x) ?? 99) - (seedOf.get(y) ?? 99));
        return [{ key: a, seed: seedOf.get(a) ?? null }, { key: b, seed: seedOf.get(b) ?? null }];
      });
    }

    const games: BracketGame[] = pairs.map(([top, bottom]) => {
      if (bottom === null) return { top, bottom, topPts: null, bottomPts: null, status: 'bye', winner: top.key };
      if (!top.key || !bottom.key) return { top, bottom, topPts: null, bottomPts: null, status: 'tbd', winner: null };
      const res = opts.resolve(top.key, bottom.key, r);
      if (!res) return { top, bottom, topPts: null, bottomPts: null, status: 'preevent', winner: null };
      return { top, bottom, topPts: res.aPts, bottomPts: res.bPts, status: res.status, winner: res.winner };
    });
    rounds.push({ round: r, name: roundName(r, total), weeks: opts.weeks[r - 1] ?? [], games });

    const winners: Slot[] = games.map((g) => {
      if (g.winner) return { key: g.winner, seed: seedOf.get(g.winner) ?? null };
      const seedsIn = [g.top.seed, g.bottom?.seed].filter((s): s is number => s != null);
      return { key: null, seed: null, hint: g.top.key && g.bottom?.key ? seedsIn.map((s) => `#${s}`).join(' / ') : undefined };
    });
    if (r === total) {
      champion = winners[0]?.key ?? null;
      break;
    }
    if (opts.reseed && winners.every((w) => w.key)) {
      const sorted = [...winners].sort((a, b) => (a.seed ?? 99) - (b.seed ?? 99));
      pairs = [];
      for (let i = 0; i < sorted.length / 2; i++) pairs.push([sorted[i], sorted[sorted.length - 1 - i]]);
    } else {
      pairs = [];
      for (let i = 0; i < winners.length; i += 2) pairs.push([winners[i], winners[i + 1]]);
    }
  }
  return { rounds, champion };
}

/* ------------------------------------ odds ------------------------------------ */

/** Small deterministic PRNG so odds don't flicker between page loads. */
export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface ScoringModel {
  mean: Map<string, number>;
  sd: number;
}

/** Each team's expected weekly score, shrunk toward the league average while the sample is small. */
export function scoringModel(scores: { team_key: string; points: number }[], teams: string[]): ScoringModel {
  const all = scores.map((s) => s.points);
  const league = all.length ? all.reduce((a, b) => a + b, 0) / all.length : 100;
  const variance = all.length > 1 ? all.reduce((s, x) => s + (x - league) ** 2, 0) / (all.length - 1) : 400;
  const mean = new Map<string, number>();
  for (const t of teams) {
    const mine = scores.filter((s) => s.team_key === t).map((s) => s.points);
    const k = 3;
    mean.set(t, (mine.reduce((a, b) => a + b, 0) + k * league) / (mine.length + k));
  }
  return { mean, sd: Math.sqrt(variance) * 0.9 };
}

export interface Odds {
  playoff: number;
  bye: number;
  top: number;
  title: number;
}

export function simulate(
  teams: PTeam[],
  remaining: { a: string; b: string; aProj?: number | null; bProj?: number | null; aPts?: number | null; bPts?: number | null; weeks?: number }[],
  model: ScoringModel,
  opts: {
    spots: number;
    reseed: boolean;
    weeks: number[][];
    fixedSeeds?: string[];
    resolveKnown?: (a: string, b: string, round: number) => GameResult | null;
    actual?: (round: number, participants: Set<string>) => [string, string][];
    runs?: number;
    seed?: number;
  },
): Map<string, Odds> {
  const runs = opts.runs ?? 5000;
  const rng = mulberry32(opts.seed ?? 1);
  const normal = () => {
    const u = 1 - rng();
    const v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const sample = (key: string, proj?: number | null) => {
    const m = model.mean.get(key) ?? 100;
    return (proj != null ? (proj + m) / 2 : m) + normal() * model.sd;
  };
  const tally = new Map(teams.map((t) => [t.team_key, { playoff: 0, bye: 0, top: 0, title: 0 }]));
  const byes = byeCount(opts.spots);

  for (let run = 0; run < runs; run++) {
    let seeds: string[];
    if (opts.fixedSeeds) {
      seeds = opts.fixedSeeds;
    } else {
      const sim = new Map(teams.map((t) => [t.team_key, { ...t }]));
      for (const g of remaining) {
        const a = sim.get(g.a);
        const b = sim.get(g.b);
        if (!a || !b) continue;
        // a live game keeps the points already scored and samples the rest of the week
        const pa = g.aPts != null && g.aProj != null ? g.aPts + Math.max(g.aProj - g.aPts, 0) + normal() * model.sd * 0.4 : sample(g.a, g.aProj);
        const pb = g.bPts != null && g.bProj != null ? g.bPts + Math.max(g.bProj - g.bPts, 0) + normal() * model.sd * 0.4 : sample(g.b, g.bProj);
        a.pf += pa;
        b.pf += pb;
        if (pa > pb) { a.wins++; b.losses++; } else { b.wins++; a.losses++; }
      }
      seeds = seedOrder([...sim.values()]).slice(0, opts.spots).map((t) => t.team_key);
    }
    seeds.forEach((k, i) => {
      const t = tally.get(k)!;
      t.playoff++;
      if (i < byes) t.bye++;
      if (i === 0) t.top++;
    });
    const { champion } = buildBracket(seeds, {
      reseed: opts.reseed,
      weeks: opts.weeks,
      actual: opts.actual,
      resolve: (a, b, round) => {
        const known = opts.resolveKnown?.(a, b, round);
        if (known?.status === 'postevent') return known;
        const n = Math.max(opts.weeks[round - 1]?.length ?? 1, 1);
        let pa = 0;
        let pb = 0;
        for (let i = 0; i < n; i++) { pa += sample(a); pb += sample(b); }
        if (known?.status === 'midevent' && known.aPts != null && known.bPts != null) {
          // weight what's already on the board
          pa = known.aPts + pa * 0.5;
          pb = known.bPts + pb * 0.5;
        }
        return { aPts: pa, bPts: pb, status: 'postevent', winner: pa >= pb ? a : b };
      },
    });
    if (champion) tally.get(champion)!.title++;
  }
  const out = new Map<string, Odds>();
  for (const [k, t] of tally) {
    out.set(k, { playoff: t.playoff / runs, bye: t.bye / runs, top: t.top / runs, title: t.title / runs });
  }
  return out;
}

/* -------------------------------- picture (DB) -------------------------------- */

export type Phase = 'regular' | 'playoffs' | 'final';

export interface PictureRow {
  team: PTeam;
  seed: number;
  marker: 'x' | 'y' | '*' | 'e' | null;
  odds: Odds | null;
  gamesBack: number | null;
  inPlayoffs: boolean;
}

export interface PlayoffPicture {
  season: number;
  phase: Phase;
  spots: number;
  byes: number;
  currentWeek: number;
  playoffStart: number;
  endWeek: number;
  regularWeeksLeft: number;
  rows: PictureRow[];
  rounds: BracketRound[];
  champion: PTeam | null;
  teams: Map<string, PTeam>;
  thisWeek: PGame[];
  consolation: PGame[];
  hasLiveData: boolean;
}

const loadTeams = (season: number): PTeam[] =>
  all<any>('SELECT * FROM teams WHERE season = ?', season).map((t) => ({
    team_key: t.team_key, name: t.name, manager: t.manager, logo_url: t.logo_url,
    wins: t.wins, losses: t.losses, ties: t.ties, pf: t.pf, pa: t.pa,
    division_id: t.division_id ?? null, rank: t.final_rank ?? null, seed: t.playoff_seed ?? null,
    final_rank: t.final_rank ?? null, clinched: t.clinched_playoffs === 1, streak: t.streak ?? null,
  }));

/** All games of a season: completed ones from `matchups`, live and upcoming ones from `schedule`. One row per game. */
export function loadGames(season: number): PGame[] {
  const done = all<any>('SELECT * FROM matchups WHERE season = ? AND team_key < opp_key', season).map<PGame>((m) => ({
    week: m.week, a: m.team_key, b: m.opp_key, aPts: m.points, bPts: m.opp_points, aProj: null, bProj: null,
    status: 'postevent', isPlayoffs: m.is_playoffs === 1, isConsolation: m.is_consolation === 1,
  }));
  const doneWeeks = new Set(done.map((g) => g.week));
  const live = all<any>('SELECT * FROM schedule WHERE season = ? AND team_key < opp_key', season)
    .filter((m) => !doneWeeks.has(m.week))
    .map<PGame>((m) => ({
      week: m.week, a: m.team_key, b: m.opp_key, aPts: m.points, bPts: m.opp_points,
      aProj: m.projected, bProj: m.opp_projected, status: m.status,
      isPlayoffs: m.is_playoffs === 1, isConsolation: m.is_consolation === 1,
    }));
  return [...done, ...live].sort((x, y) => x.week - y.week);
}

export function defaultSpots(numTeams: number) {
  return numTeams >= 10 ? 6 : numTeams >= 6 ? 4 : 2;
}

const cache: Map<string, PlayoffPicture | null> = ((globalThis as any).__nyglPictures ??= new Map());

/** Cached until the next sync (or data change) so the clinch enumeration and simulation run once per update. */
export function getPlayoffPicture(season: number): PlayoffPicture | null {
  const version = get<any>(
    `SELECT (SELECT COALESCE(MAX(id), 0) FROM sync_log) || ':' || (SELECT COUNT(*) FROM matchups WHERE season = ?)
       || ':' || (SELECT COUNT(*) FROM schedule WHERE season = ?) v`, season, season)?.v;
  const key = `${season}:${version}`;
  if (!cache.has(key)) {
    if (cache.size > 20) cache.clear();
    cache.set(key, computePlayoffPicture(season));
  }
  return cache.get(key)!;
}

function computePlayoffPicture(season: number): PlayoffPicture | null {
  const s = get<any>('SELECT * FROM seasons WHERE season = ?', season);
  const teams = loadTeams(season);
  if (!s || !teams.length) return null;
  const byKey = new Map(teams.map((t) => [t.team_key, t]));
  const games = loadGames(season);
  const playoffStart = s.playoff_start_week ?? 15;
  const endWeek = s.end_week ?? 17;
  const currentWeek = s.current_week ?? playoffStart;
  const spots = Math.min(s.num_playoff_teams || defaultSpots(teams.length), teams.length);
  const byes = byeCount(spots);
  const reseed = s.uses_reseeding === 1;
  const totalRounds = Math.log2(bracketSize(spots));
  const weeks = roundWeeks(playoffStart, endWeek, totalRounds);

  const playedPlayoffs = games.some((g) => g.isPlayoffs && g.status === 'postevent');
  const phase: Phase = s.is_finished === 1
    ? 'final'
    : currentWeek >= playoffStart || playedPlayoffs ? 'playoffs' : 'regular';

  const remaining = games.filter((g) => !g.isPlayoffs && g.week < playoffStart && g.status !== 'postevent');
  const regularWeeksLeft = new Set(remaining.map((g) => g.week)).size;

  // seeds: Yahoo's playoff seeds once set, otherwise the current standings order
  const yahooSeeds = teams.filter((t) => t.seed).sort((a, b) => a.seed! - b.seed!);
  let ordered: PTeam[];
  if (phase !== 'regular' && yahooSeeds.length >= spots) {
    ordered = [...yahooSeeds, ...seedOrder(teams.filter((t) => !t.seed))];
  } else if (phase === 'regular' && teams.every((t) => t.rank)) {
    ordered = [...teams].sort((a, b) => a.rank! - b.rank!);
  } else {
    ordered = seedOrder(teams);
  }
  const seeds = ordered.slice(0, spots).map((t) => t.team_key);

  const resolve = (a: string, b: string, round: number): GameResult | null => {
    const roundGames = games.filter((g) => weeks[round - 1]?.includes(g.week)
      && ((g.a === a && g.b === b) || (g.a === b && g.b === a)));
    if (!roundGames.length) return null;
    let aPts = 0;
    let bPts = 0;
    let anyPoints = false;
    for (const g of roundGames) {
      const [pa, pb] = g.a === a ? [g.aPts, g.bPts] : [g.bPts, g.aPts];
      if (pa != null) { aPts += pa; anyPoints = true; }
      if (pb != null) bPts += pb;
    }
    const final = roundGames.length === (weeks[round - 1]?.length ?? 1) && roundGames.every((g) => g.status === 'postevent');
    const status = final ? 'postevent' : roundGames.some((g) => g.status !== 'preevent') ? 'midevent' : 'preevent';
    const seedA = seeds.indexOf(a);
    const seedB = seeds.indexOf(b);
    const winner = final ? (aPts > bPts || (aPts === bPts && seedA < seedB) ? a : b) : null;
    return { aPts: anyPoints ? aPts : null, bPts: anyPoints ? bPts : null, status, winner };
  };
  const actual = (round: number, participants: Set<string>): [string, string][] => {
    const first = weeks[round - 1]?.[0];
    return games
      .filter((g) => g.week === first && g.isPlayoffs && !g.isConsolation && participants.has(g.a) && participants.has(g.b))
      .map((g) => [g.a, g.b]);
  };
  const { rounds, champion } = buildBracket(seeds, { reseed, weeks, resolve, actual });
  const finalChamp = phase === 'final'
    ? teams.find((t) => t.final_rank === 1) ?? (champion ? byKey.get(champion) ?? null : null)
    : champion ? byKey.get(champion) ?? null : null;

  // clinch flags
  const flags = phase === 'regular'
    ? clinchStatus(teams, remaining.map((g) => [g.a, g.b]), spots, byes)
    : null;
  const finalSeeds = new Set(seeds);

  // odds
  let odds: Map<string, Odds> | null = null;
  if (phase !== 'final') {
    const scores = all<any>('SELECT team_key, points FROM matchups WHERE season = ? AND is_playoffs = 0', season);
    const model = scoringModel(scores, teams.map((t) => t.team_key));
    odds = simulate(teams, remaining.map((g) => ({ a: g.a, b: g.b, aProj: g.aProj, bProj: g.bProj, aPts: g.status === 'midevent' ? g.aPts : null, bPts: g.status === 'midevent' ? g.bPts : null })), model, {
      spots, reseed, weeks,
      fixedSeeds: phase === 'playoffs' ? seeds : undefined,
      resolveKnown: phase === 'playoffs' ? resolve : undefined,
      actual: phase === 'playoffs' ? actual : undefined,
      runs: phase === 'playoffs' ? 4000 : 5000,
      seed: season * 100 + currentWeek + games.filter((g) => g.status === 'postevent').length,
    });
  }

  const cutoff = ordered[spots - 1];
  const rows: PictureRow[] = ordered.map((team, i) => {
    const f = flags?.get(team.team_key);
    const inPlayoffs = i < spots;
    let marker: PictureRow['marker'] = null;
    if (phase === 'regular') {
      if (f?.top) marker = '*';
      else if (f?.bye) marker = 'y';
      else if (f?.playoff || team.clinched) marker = 'x';
      else if (f?.eliminated) marker = 'e';
    } else {
      marker = finalSeeds.has(team.team_key) ? (i === 0 ? '*' : i < byes ? 'y' : 'x') : 'e';
    }
    const gamesBack = !inPlayoffs && cutoff
      ? ((cutoff.wins - team.wins) + (team.losses - cutoff.losses)) / 2
      : null;
    return { team, seed: i + 1, marker, odds: odds?.get(team.team_key) ?? null, gamesBack, inPlayoffs };
  });

  const thisWeekNum = phase === 'final' ? endWeek : Math.min(Math.max(currentWeek, s.start_week ?? 1), endWeek);
  return {
    season, phase, spots, byes, currentWeek, playoffStart, endWeek, regularWeeksLeft,
    rows, rounds, champion: finalChamp, teams: byKey,
    thisWeek: games.filter((g) => g.week === thisWeekNum && !g.isConsolation),
    consolation: games.filter((g) => g.isPlayoffs && g.isConsolation),
    hasLiveData: games.some((g) => g.status !== 'postevent'),
  };
}
