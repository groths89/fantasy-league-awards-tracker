/**
 * League history: managers across seasons, season summaries, record book and head-to-head.
 * Managers are matched across seasons by Yahoo manager GUID (team names change every year).
 */
import { all, get, getSetting } from './db.ts';
import { defaultSpots, winPct } from './playoffs.ts';

export interface TeamRow {
  season: number;
  team_key: string;
  name: string;
  manager: string;
  manager_guid: string | null;
  logo_url: string | null;
  wins: number;
  losses: number;
  ties: number;
  pf: number;
  pa: number;
  final_rank: number | null;
  playoff_seed: number | null;
}

export interface Manager {
  id: string;
  name: string;
  teams: TeamRow[]; // newest season first
}

const HIDDEN = new Set(['', '--hidden--', 'hidden']);
const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'manager';
const identity = (t: TeamRow) => t.manager_guid || `name:${HIDDEN.has(t.manager.toLowerCase()) ? t.team_key : t.manager.toLowerCase()}`;

export interface LeagueData {
  seasons: any[];
  teams: TeamRow[];
  managers: Manager[];
  byTeam: Map<string, Manager>; // `${season}|${team_key}`
  finishedSeasons: Set<number>;
}

/** Everything the public pages need in one pass. Cheap: a league has a few hundred team-seasons at most. */
export function leagueData(): LeagueData {
  const seasons = all<any>('SELECT * FROM seasons ORDER BY season DESC');
  const teams = all<TeamRow>('SELECT * FROM teams ORDER BY season DESC');
  const groups = new Map<string, TeamRow[]>();
  for (const t of teams) {
    const k = identity(t);
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(t);
  }
  const used = new Map<string, number>();
  const managers: Manager[] = [];
  for (const rows of groups.values()) {
    const named = rows.find((r) => !HIDDEN.has(r.manager.trim().toLowerCase()));
    const name = named?.manager.trim() || rows[0].name;
    const base = slug(name);
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    managers.push({ id: n > 1 ? `${base}-${n}` : base, name, teams: rows });
  }
  managers.sort((a, b) => a.name.localeCompare(b.name));
  const byTeam = new Map<string, Manager>();
  for (const m of managers) for (const t of m.teams) byTeam.set(`${t.season}|${t.team_key}`, m);
  return {
    seasons,
    teams,
    managers,
    byTeam,
    finishedSeasons: new Set(seasons.filter((s) => s.is_finished === 1).map((s) => s.season)),
  };
}

/** Public pages hide demo data from signed-out visitors so made-up results are never shown as league history. */
export const publicDataVisible = (user: unknown) => !getSetting<boolean>('demo', false) || Boolean(user);
export const isDemo = () => getSetting<boolean>('demo', false);

export const spotsFor = (season: any, numTeams: number) =>
  Math.min(season?.num_playoff_teams || defaultSpots(numTeams), numTeams);

/* ----------------------------------- seasons ---------------------------------- */

export interface SeasonSummary {
  season: number;
  finished: boolean;
  numTeams: number;
  champion?: TeamRow;
  runnerUp?: TeamRow;
  third?: TeamRow;
  sacko?: TeamRow;
  regularSeasonChamp?: TeamRow;
  pointsLeader?: TeamRow;
  leagueName: string | null;
}

const byRecord = (a: TeamRow, b: TeamRow) => winPct(b) - winPct(a) || b.pf - a.pf;

export function seasonSummaries(data: LeagueData): SeasonSummary[] {
  return data.seasons.map((s) => {
    const teams = data.teams.filter((t) => t.season === s.season);
    const finished = s.is_finished === 1;
    const ranked = teams.filter((t) => t.final_rank).sort((a, b) => a.final_rank! - b.final_rank!);
    return {
      season: s.season,
      finished,
      numTeams: teams.length,
      champion: finished ? ranked[0] : undefined,
      runnerUp: finished ? ranked[1] : undefined,
      third: finished ? ranked[2] : undefined,
      sacko: finished ? ranked[ranked.length - 1] : undefined,
      regularSeasonChamp: teams.find((t) => t.playoff_seed === 1) ?? [...teams].sort(byRecord)[0],
      pointsLeader: [...teams].sort((a, b) => b.pf - a.pf)[0],
      leagueName: s.yahoo_name ?? null,
    };
  });
}

/* ---------------------------------- managers ---------------------------------- */

export interface ManagerCareer {
  manager: Manager;
  seasons: number;
  years: [number, number];
  wins: number;
  losses: number;
  ties: number;
  pf: number;
  pa: number;
  titles: number[];
  runnerUps: number[];
  sackos: number[];
  playoffs: number[];
  playoffWins: number;
  playoffLosses: number;
  bestFinish: number | null;
}

/** Seasons in which a team reached the winners' bracket. */
function playoffTeams(data: LeagueData): Set<string> {
  const out = new Set<string>();
  for (const r of all<any>('SELECT DISTINCT season, team_key FROM matchups WHERE is_playoffs = 1 AND is_consolation = 0')) {
    out.add(`${r.season}|${r.team_key}`);
  }
  for (const s of data.seasons) {
    const teams = data.teams.filter((t) => t.season === s.season);
    const spots = spotsFor(s, teams.length);
    for (const t of teams) if (t.playoff_seed && t.playoff_seed <= spots && s.is_finished === 1) out.add(`${t.season}|${t.team_key}`);
  }
  return out;
}

export function careers(data: LeagueData): ManagerCareer[] {
  const inPlayoffs = playoffTeams(data);
  const playoffGames = all<any>(
    'SELECT season, team_key, points, opp_points FROM matchups WHERE is_playoffs = 1 AND is_consolation = 0');
  const lastRank = new Map<number, number>();
  for (const t of data.teams) {
    if (data.finishedSeasons.has(t.season) && t.final_rank) {
      lastRank.set(t.season, Math.max(lastRank.get(t.season) ?? 0, t.final_rank));
    }
  }
  return data.managers.map((m) => {
    const fin = m.teams.filter((t) => data.finishedSeasons.has(t.season));
    const mine = new Set(m.teams.map((t) => `${t.season}|${t.team_key}`));
    const pg = playoffGames.filter((g) => mine.has(`${g.season}|${g.team_key}`));
    const years = m.teams.map((t) => t.season);
    return {
      manager: m,
      seasons: m.teams.length,
      years: [Math.min(...years), Math.max(...years)],
      wins: m.teams.reduce((s, t) => s + t.wins, 0),
      losses: m.teams.reduce((s, t) => s + t.losses, 0),
      ties: m.teams.reduce((s, t) => s + t.ties, 0),
      pf: m.teams.reduce((s, t) => s + t.pf, 0),
      pa: m.teams.reduce((s, t) => s + t.pa, 0),
      titles: fin.filter((t) => t.final_rank === 1).map((t) => t.season),
      runnerUps: fin.filter((t) => t.final_rank === 2).map((t) => t.season),
      sackos: fin.filter((t) => t.final_rank && t.final_rank === lastRank.get(t.season)).map((t) => t.season),
      playoffs: m.teams.filter((t) => inPlayoffs.has(`${t.season}|${t.team_key}`)).map((t) => t.season),
      playoffWins: pg.filter((g) => g.points > g.opp_points).length,
      playoffLosses: pg.filter((g) => g.points < g.opp_points).length,
      bestFinish: fin.length ? Math.min(...fin.map((t) => t.final_rank ?? 99)) : null,
    };
  });
}

export interface HeadToHead {
  opponent: Manager;
  wins: number;
  losses: number;
  ties: number;
  pf: number;
  pa: number;
  playoffWins: number;
  playoffLosses: number;
  last: { season: number; week: number; points: number; opp: number } | null;
}

export function headToHead(data: LeagueData, manager: Manager): HeadToHead[] {
  const mine = new Set(manager.teams.map((t) => `${t.season}|${t.team_key}`));
  const rows = all<any>('SELECT * FROM matchups ORDER BY season, week').filter((r) => mine.has(`${r.season}|${r.team_key}`));
  const out = new Map<string, HeadToHead>();
  for (const r of rows) {
    const opp = data.byTeam.get(`${r.season}|${r.opp_key}`);
    if (!opp || opp.id === manager.id) continue;
    const h = out.get(opp.id) ?? { opponent: opp, wins: 0, losses: 0, ties: 0, pf: 0, pa: 0, playoffWins: 0, playoffLosses: 0, last: null };
    const playoff = r.is_playoffs === 1 && r.is_consolation !== 1;
    if (r.points > r.opp_points) { h.wins++; if (playoff) h.playoffWins++; }
    else if (r.points < r.opp_points) { h.losses++; if (playoff) h.playoffLosses++; }
    else h.ties++;
    h.pf += r.points;
    h.pa += r.opp_points;
    h.last = { season: r.season, week: r.week, points: r.points, opp: r.opp_points };
    out.set(opp.id, h);
  }
  return [...out.values()].sort((a, b) => b.wins + b.losses - (a.wins + a.losses) || a.opponent.name.localeCompare(b.opponent.name));
}

/* --------------------------------- record book -------------------------------- */

export interface GameRecord {
  season: number;
  week: number;
  team: TeamRow;
  opp: TeamRow | undefined;
  points: number;
  oppPoints: number;
  playoffs: boolean;
}

export interface StreakRecord {
  manager: Manager;
  team: TeamRow;
  length: number;
  season: number;
  fromWeek: number;
  toWeek: number;
}

export function recordBook(data: LeagueData, limit = 5) {
  const team = (season: number, key: string) => data.teams.find((t) => t.season === season && t.team_key === key);
  const game = (r: any): GameRecord => ({
    season: r.season, week: r.week, team: team(r.season, r.team_key)!, opp: team(r.season, r.opp_key),
    points: r.points, oppPoints: r.opp_points, playoffs: r.is_playoffs === 1,
  });
  const q = (sql: string) => all<any>(sql, limit).map(game).filter((g) => g.team);
  const finished = data.teams.filter((t) => data.finishedSeasons.has(t.season));
  const games = (t: TeamRow) => Math.max(t.wins + t.losses + t.ties, 1);

  // streaks: regular season, within a season
  const reg = all<any>('SELECT season, week, team_key, points, opp_points FROM matchups WHERE is_playoffs = 0 ORDER BY season, team_key, week');
  const wins: StreakRecord[] = [];
  const losses: StreakRecord[] = [];
  let cur: { key: string; type: 'W' | 'L' | 'T'; len: number; from: number; to: number; season: number } | null = null;
  const flush = () => {
    if (!cur || cur.type === 'T') return;
    const t = team(cur.season, cur.key);
    const m = data.byTeam.get(`${cur.season}|${cur.key}`);
    if (!t || !m) return;
    (cur.type === 'W' ? wins : losses).push({ manager: m, team: t, length: cur.len, season: cur.season, fromWeek: cur.from, toWeek: cur.to });
  };
  for (const r of reg) {
    const type = r.points > r.opp_points ? 'W' : r.points < r.opp_points ? 'L' : 'T';
    const key = `${r.season}|${r.team_key}`;
    if (cur && `${cur.season}|${cur.key}` === key && cur.type === type) {
      cur.len++;
      cur.to = r.week;
    } else {
      flush();
      cur = { key: r.team_key, type, len: 1, from: r.week, to: r.week, season: r.season };
    }
  }
  flush();
  const topStreaks = (list: StreakRecord[]) => list.sort((a, b) => b.length - a.length || b.season - a.season).slice(0, limit);

  return {
    highWeeks: q('SELECT * FROM matchups ORDER BY points DESC LIMIT ?'),
    lowWeeks: q('SELECT * FROM matchups WHERE points > 0 ORDER BY points ASC LIMIT ?'),
    blowouts: q('SELECT * FROM matchups WHERE points > opp_points ORDER BY points - opp_points DESC LIMIT ?'),
    nailBiters: q('SELECT * FROM matchups WHERE points > opp_points ORDER BY points - opp_points ASC LIMIT ?'),
    shootouts: q('SELECT * FROM matchups WHERE team_key < opp_key ORDER BY points + opp_points DESC LIMIT ?'),
    bestSeasonsPf: [...finished].sort((a, b) => b.pf / games(b) - a.pf / games(a)).slice(0, limit),
    worstSeasonsPf: [...finished].sort((a, b) => a.pf / games(a) - b.pf / games(b)).slice(0, limit),
    bestRecords: [...finished].sort((a, b) => winPct(b) - winPct(a) || b.pf - a.pf).slice(0, limit),
    worstRecords: [...finished].sort((a, b) => winPct(a) - winPct(b) || a.pf - b.pf).slice(0, limit),
    winStreaks: topStreaks(wins),
    lossStreaks: topStreaks(losses),
  };
}

/* ------------------------------------ misc ------------------------------------ */

export const ppg = (t: { pf: number; wins: number; losses: number; ties: number }) =>
  t.pf / Math.max(t.wins + t.losses + t.ties, 1);

export const ordinal = (n: number) => {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
};

export const leagueTotals = () =>
  get<any>(`SELECT (SELECT COUNT(*) FROM seasons) seasons,
                   (SELECT COUNT(*) FROM matchups WHERE team_key < opp_key) games,
                   (SELECT COALESCE(SUM(points), 0) FROM matchups) points`);
