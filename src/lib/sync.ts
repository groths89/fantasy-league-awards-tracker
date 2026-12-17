import { get, run, tx, getSetting, setSetting } from './db.ts';
import { env } from './config.ts';
import { yget, flat, coll, find, findAll, normalizeLeagueKey, keyFromRenewRef, resolveLatestLeagueKey } from './yahoo.ts';

const NON_SCORING = new Set(['BN', 'IR', 'IL', 'NA']);
const OUT_STATUSES = new Set(['O', 'IR', 'NA', 'SUSP', 'PUP-R', 'PUP-P']);

export interface SyncResult {
  season: number;
  syncedWeeks: number[];
  skippedWeeks: number[];
  message: string;
}

export interface HistoryResult {
  seasons: { season: number; message: string }[];
  message: string;
}

const g = globalThis as any;

async function withLock<T>(fn: () => Promise<T>): Promise<T> {
  if (g.__nyglSyncing) throw new Error('A sync is already running.');
  g.__nyglSyncing = true;
  try {
    return await fn();
  } finally {
    g.__nyglSyncing = false;
  }
}

const log = (season: number | null, week: number | null, status: string, message: string, started: string) =>
  run(`INSERT INTO sync_log (season, week, status, message, started_at, finished_at) VALUES (?,?,?,?,?,?)`,
    season, week, status, message, started, new Date().toISOString());

function clearDemoData() {
  if (!getSetting<boolean>('demo', false)) return;
  tx(() => {
    run(`DELETE FROM votes
         WHERE award_id IN (SELECT id FROM awards WHERE season IN (SELECT season FROM seasons))
            OR voter_id IN (SELECT id FROM voters WHERE season IN (SELECT season FROM seasons))`);
    run('DELETE FROM nominees WHERE award_id IN (SELECT id FROM awards WHERE season IN (SELECT season FROM seasons))');
    run('DELETE FROM voters WHERE season IN (SELECT season FROM seasons)');
    run('DELETE FROM awards WHERE season IN (SELECT season FROM seasons)');
    for (const table of ['matchups', 'schedule', 'lineups', 'incidents', 'transactions', 'teams', 'sacko', 'sync_log']) {
      run(`DELETE FROM ${table} WHERE season IN (SELECT season FROM seasons)`);
    }
    run('DELETE FROM seasons');
    setSetting('demo', false);
  });
}

const configuredKey = () => {
  const raw = (getSetting<string | null>('league_key', null) ?? env('YAHOO_LEAGUE_KEY') ?? '').trim();
  if (!raw) throw new Error('No league key configured (set YAHOO_LEAGUE_KEY).');
  return normalizeLeagueKey(raw);
};

const truthy = (v: unknown) => ['1', 'true'].includes(String(v ?? '').toLowerCase());

/** The two teams of a scoreboard matchup. Yahoo nests them under the matchup's "0" key. */
export function matchupTeams(matchup: any): any[] {
  return coll(find(matchup, 'teams')).map((x: any) => flat(x?.team)).filter((t: any) => t && t.team_key);
}

export function scoreboardMatchups(scoreboard: any): any[] {
  return findAll(scoreboard, 'matchup').filter((m) => m && typeof m === 'object' && matchupTeams(m).length === 2);
}

/**
 * Sync one Yahoo season.
 * `full` also imports weekly lineups (for lineup-based awards) and the live/upcoming schedule (for the
 * playoff picture). History imports skip those to keep the number of Yahoo requests small.
 */
async function syncSeason(
  leagueKey: string,
  opts: { full: boolean; force: boolean; started: string },
): Promise<SyncResult> {
  const meta = flat((await yget(`league/${leagueKey}/metadata`)).fantasy_content.league);
  const settings = await yget(`league/${leagueKey}/settings`);
  const standings = await yget(`league/${leagueKey}/standings`);
  const season = Number(meta.season);
  clearDemoData();

  const rosterPositions = coll(find(settings, 'roster_positions')).flatMap((r: any) => {
    const p = r.roster_position;
    return Array.from({ length: Number(p?.count ?? 0) }, () => String(p.position));
  });
  const divisions = coll(find(settings, 'divisions'))
    .map((d: any) => flat(d.division))
    .filter((d: any) => d?.division_id)
    .map((d: any) => ({ id: String(d.division_id), name: String(d.name ?? `Division ${d.division_id}`) }));
  const startWeek = Number(meta.start_week ?? 1);
  const endWeek = Number(meta.end_week ?? 17);
  const finished = truthy(meta.is_finished);
  const currentWeek = Number(meta.current_week ?? startWeek);
  const playoffStart = Number(find(settings, 'playoff_start_week') ?? 15);
  const numPlayoffTeams = Number(find(settings, 'num_playoff_teams') ?? 0) || null;

  run(
    `INSERT INTO seasons (season, league_key, name, yahoo_name, num_teams, start_week, end_week, playoff_start_week,
       current_week, is_finished, roster_positions, synced_at, num_playoff_teams, uses_reseeding, divisions, renew)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(season) DO UPDATE SET league_key=excluded.league_key, name=excluded.name, yahoo_name=excluded.yahoo_name,
       num_teams=excluded.num_teams, start_week=excluded.start_week, end_week=excluded.end_week,
       playoff_start_week=excluded.playoff_start_week, current_week=excluded.current_week,
       is_finished=excluded.is_finished, roster_positions=excluded.roster_positions, synced_at=excluded.synced_at,
       num_playoff_teams=excluded.num_playoff_teams, uses_reseeding=excluded.uses_reseeding,
       divisions=excluded.divisions, renew=excluded.renew`,
    season, String(meta.league_key ?? leagueKey), String(meta.name ?? ''), String(meta.name ?? ''),
    Number(meta.num_teams), startWeek, endWeek, playoffStart, currentWeek, finished ? 1 : 0,
    JSON.stringify(rosterPositions), new Date().toISOString(), numPlayoffTeams,
    truthy(find(settings, 'uses_playoff_reseeding')) ? 1 : 0, divisions.length ? JSON.stringify(divisions) : null,
    keyFromRenewRef(meta.renew),
  );

  // standings -> teams
  const teamNodes = coll(find(standings, 'teams')).map((t: any) => flat(t.team)).filter((t: any) => t?.team_key);
  tx(() => {
    for (const t of teamNodes) {
      const s = t.team_standings ?? {};
      const mgr = flat(coll(t.managers)[0]?.manager ?? {});
      const streak = s.streak?.type ? `${String(s.streak.type)[0].toUpperCase()}${s.streak.value ?? ''}` : null;
      run(
        `INSERT INTO teams (season, team_key, name, manager, manager_guid, logo_url, wins, losses, ties, pf, pa,
           final_rank, playoff_seed, division_id, clinched_playoffs, streak)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(season, team_key) DO UPDATE SET name=excluded.name, manager=excluded.manager,
           manager_guid=excluded.manager_guid, logo_url=excluded.logo_url, wins=excluded.wins, losses=excluded.losses,
           ties=excluded.ties, pf=excluded.pf, pa=excluded.pa, final_rank=excluded.final_rank,
           playoff_seed=excluded.playoff_seed, division_id=excluded.division_id,
           clinched_playoffs=excluded.clinched_playoffs, streak=excluded.streak`,
        season, t.team_key, t.name, mgr.nickname ?? '', mgr.guid ?? null, coll(t.team_logos)[0]?.team_logo?.url ?? null,
        Number(s.outcome_totals?.wins ?? 0), Number(s.outcome_totals?.losses ?? 0), Number(s.outcome_totals?.ties ?? 0),
        Number(s.points_for ?? 0), Number(s.points_against ?? 0), Number(s.rank ?? 0) || null,
        Number(s.playoff_seed ?? 0) || null, t.division_id != null ? String(t.division_id) : null,
        truthy(t.clinched_playoffs) ? 1 : 0, streak,
      );
    }
  });

  // completed weeks only
  const lastWeek = finished ? endWeek : Math.min(currentWeek, endWeek);
  const synced: number[] = [];
  const skipped: number[] = [];
  const scoreboards = new Map<number, any[]>();
  for (let week = startWeek; week <= lastWeek; week++) {
    const done = get("SELECT 1 FROM sync_log WHERE season = ? AND week = ? AND status = 'ok'", season, week);
    if (done && !opts.force) continue;
    const matchups = scoreboardMatchups(await yget(`league/${leagueKey}/scoreboard;week=${week}`));
    scoreboards.set(week, matchups);
    if (!matchups.length || matchups.some((m) => m.status !== 'postevent')) {
      skipped.push(week);
      continue;
    }
    const rows: any[] = [];
    for (const m of matchups) {
      const [a, b] = matchupTeams(m);
      const pa = Number(a.team_points?.total ?? 0);
      const pb = Number(b.team_points?.total ?? 0);
      const po = truthy(m.is_playoffs) ? 1 : 0;
      const co = truthy(m.is_consolation) ? 1 : 0;
      rows.push([season, week, a.team_key, b.team_key, pa, pb, po, co]);
      rows.push([season, week, b.team_key, a.team_key, pb, pa, po, co]);
    }
    const lineups: any[] = [];
    const incidents: any[] = [];
    if (opts.full) {
      for (const t of teamNodes) {
        const j = await yget(`team/${t.team_key}/roster;week=${week}/players/stats;type=week;week=${week}`);
        const players = coll(find(j, 'players')).map((p: any) => flat(p.player));
        const parsed = players.map((p: any) => ({
          name: p.name?.full ?? 'Unknown',
          sel: String(flat(p.selected_position)?.position ?? 'BN'),
          pts: Number(p.player_points?.total ?? 0),
          elig: coll(p.eligible_positions).map((e: any) => String(e.position)),
          status: p.status as string | undefined,
          bye: Number(p.bye_weeks?.week ?? 0),
          pos: p.display_position as string,
        }));
        const starters = parsed.filter((p) => !NON_SCORING.has(p.sel));
        const bench = parsed.filter((p) => p.sel === 'BN');
        lineups.push([
          season, week, t.team_key,
          starters.reduce((s, p) => s + p.pts, 0),
          bench.reduce((s, p) => s + p.pts, 0),
          optimalPoints(parsed.filter((p) => !['IR', 'IL', 'NA'].includes(p.sel)), rosterPositions),
        ]);
        for (const p of starters) {
          if (p.pts !== 0) continue;
          const reason = p.bye === week ? 'On bye week' : p.status && OUT_STATUSES.has(p.status) ? `Ruled ${p.status}` : null;
          if (reason) incidents.push([season, week, t.team_key, p.name, p.pos, reason]);
        }
      }
    }
    tx(() => {
      for (const r of rows)
        run(`INSERT OR REPLACE INTO matchups (season, week, team_key, opp_key, points, opp_points, is_playoffs, is_consolation) VALUES (?,?,?,?,?,?,?,?)`, ...r);
      for (const r of lineups)
        run(`INSERT OR REPLACE INTO lineups (season, week, team_key, started_points, bench_points, optimal_points) VALUES (?,?,?,?,?,?)`, ...r);
      for (const r of incidents)
        run(`INSERT OR REPLACE INTO incidents (season, week, team_key, player, position, reason) VALUES (?,?,?,?,?,?)`, ...r);
      run(`INSERT INTO sync_log (season, week, status, message, started_at, finished_at) VALUES (?,?,?,?,?,?)`,
        season, week, 'ok', `${rows.length / 2} matchups`, opts.started, new Date().toISOString());
    });
    synced.push(week);
  }

  // live + upcoming weeks (current season only) feed the playoff picture
  if (opts.full) {
    const upcoming: any[] = [];
    if (!finished) {
      for (let week = Math.max(currentWeek, startWeek); week <= endWeek; week++) {
        const matchups = scoreboards.get(week) ?? scoreboardMatchups(await yget(`league/${leagueKey}/scoreboard;week=${week}`));
        if (matchups.length && matchups.every((m) => m.status === 'postevent')
          && get("SELECT 1 FROM sync_log WHERE season = ? AND week = ? AND status = 'ok'", season, week)) continue;
        for (const m of matchups) {
          const [a, b] = matchupTeams(m);
          const pts = (t: any) => (m.status === 'preevent' ? null : Number(t.team_points?.total ?? 0));
          const proj = (t: any) => (t.team_projected_points?.total != null ? Number(t.team_projected_points.total) : null);
          const po = truthy(m.is_playoffs) ? 1 : 0;
          const co = truthy(m.is_consolation) ? 1 : 0;
          const status = String(m.status ?? 'preevent');
          upcoming.push([season, week, a.team_key, b.team_key, pts(a), pts(b), proj(a), proj(b), status, po, co]);
          upcoming.push([season, week, b.team_key, a.team_key, pts(b), pts(a), proj(b), proj(a), status, po, co]);
        }
      }
    }
    tx(() => {
      run('DELETE FROM schedule WHERE season = ?', season);
      for (const r of upcoming)
        run(`INSERT OR REPLACE INTO schedule (season, week, team_key, opp_key, points, opp_points, projected, opp_projected,
               status, is_playoffs, is_consolation) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, ...r);
    });
  }

  await syncTransactions(leagueKey, season);

  const message = synced.length
    ? `Synced week${synced.length > 1 ? 's' : ''} ${synced.join(', ')}`
    : 'Standings and transactions refreshed; no new completed weeks';
  return { season, syncedWeeks: synced, skippedWeeks: skipped, message };
}

/** Sync the current season. The configured key may be any season's; Yahoo's renewal chain leads to the newest. */
export function syncLeague(opts: { leagueKey?: string; force?: boolean } = {}): Promise<SyncResult> {
  return withLock(async () => {
    const started = new Date().toISOString();
    let season: number | null = null;
    try {
      const start = opts.leagueKey ? normalizeLeagueKey(opts.leagueKey) : configuredKey();
      const leagueKey = await resolveLatestLeagueKey(start, yget);
      const result = await syncSeason(leagueKey, { full: true, force: Boolean(opts.force), started });
      season = result.season;
      setSetting('league_key', leagueKey);
      setSetting('current_season', season);
      log(season, null, 'ok', result.message, started);
      return result;
    } catch (e: any) {
      log(season, null, 'error', String(e?.message ?? e), started);
      throw e;
    }
  });
}

/**
 * Import every earlier season by walking Yahoo's "renew" chain back from the current league.
 * Finished seasons that were already imported are skipped unless `force` is set.
 */
export function syncHistory(opts: { force?: boolean; full?: boolean; maxSeasons?: number } = {}): Promise<HistoryResult> {
  return withLock(async () => {
    const started = new Date().toISOString();
    const out: HistoryResult['seasons'] = [];
    try {
      const current = await resolveLatestLeagueKey(configuredKey(), yget);
      const currentMeta = flat((await yget(`league/${current}/metadata`)).fantasy_content.league);
      let key = keyFromRenewRef(currentMeta.renew);
      const seen = new Set<string>([current]);
      let importedCount = 0;
      let more = false;
      while (key && !seen.has(key)) {
        // one Worker request can make a limited number of Yahoo calls, so big imports run in batches
        if (opts.maxSeasons && importedCount >= opts.maxSeasons) {
          more = true;
          break;
        }
        seen.add(key);
        const meta = flat((await yget(`league/${key}/metadata`)).fantasy_content.league);
        const season = Number(meta.season);
        const known = get<any>('SELECT * FROM seasons WHERE season = ?', season);
        const imported = known?.is_finished === 1
          && get<any>("SELECT COUNT(*) c FROM sync_log WHERE season = ? AND week IS NOT NULL AND status = 'ok'", season)?.c
            >= known.end_week - known.start_week + 1;
        if (imported && !opts.force) {
          out.push({ season, message: 'already imported' });
        } else {
          const r = await syncSeason(key, { full: Boolean(opts.full), force: Boolean(opts.force), started });
          log(r.season, null, 'ok', `History: ${r.message}`, started);
          out.push({ season: r.season, message: r.message });
          importedCount++;
        }
        key = keyFromRenewRef(meta.renew);
      }
      const message = (out.length
        ? `History: ${importedCount} season(s) imported, ${out.length} checked (${out.map((s) => s.season).sort().join(', ')})`
        : 'History: Yahoo reports no earlier seasons for this league')
        + (more ? '. More seasons remain: run the import again to continue.' : '');
      log(null, null, 'ok', message, started);
      return { seasons: out, message };
    } catch (e: any) {
      log(null, null, 'error', `History import failed: ${String(e?.message ?? e)}`, started);
      throw e;
    }
  });
}

async function syncTransactions(leagueKey: string, season: number) {
  const rows: any[] = [];
  for (let start = 0; start < 1000; start += 25) {
    const j = await yget(`league/${leagueKey}/transactions;start=${start};count=25`);
    const txs = coll(find(j, 'transactions')).map((t: any) => t.transaction).filter(Boolean);
    for (const t of txs) {
      const m = flat(Array.isArray(t) ? [t[0]] : t);
      if (m.status && m.status !== 'successful') continue;
      const type = String(m.type);
      const ts = Number(m.timestamp ?? 0);
      const teams = new Set<string>();
      if (type === 'trade') {
        if (m.trader_team_key) teams.add(m.trader_team_key);
        if (m.tradee_team_key) teams.add(m.tradee_team_key);
      } else {
        for (const p of coll(find(t, 'players')).map((x: any) => x.player)) {
          const raw = flat(p);
          const td = Array.isArray(raw.transaction_data) ? raw.transaction_data[0] : raw.transaction_data;
          if (!td) continue;
          const key = td.type === 'drop' ? td.source_team_key : td.destination_team_key;
          if (key) teams.add(key);
        }
      }
      const norm = type === 'trade' ? 'trade' : type === 'drop' ? 'drop' : 'add';
      for (const team of teams) rows.push([season, String(m.transaction_id), team, norm, ts]);
    }
    if (txs.length < 25) break;
  }
  tx(() => {
    run('DELETE FROM transactions WHERE season = ?', season);
    for (const r of rows)
      run('INSERT OR REPLACE INTO transactions (season, tx_id, team_key, type, ts) VALUES (?,?,?,?,?)', ...r);
  });
}

/** Best possible lineup score from the week's roster, filling the most restrictive slots first. */
export function optimalPoints(
  players: { pts: number; elig: string[] }[],
  rosterPositions: string[],
): number {
  const slots = rosterPositions.filter((s) => !NON_SCORING.has(s));
  const count = (slot: string) => players.filter((p) => p.elig.includes(slot)).length;
  slots.sort((a, b) => count(a) - count(b));
  const pool = [...players].sort((a, b) => b.pts - a.pts);
  let total = 0;
  for (const slot of slots) {
    const i = pool.findIndex((p) => p.elig.includes(slot));
    if (i >= 0) total += pool.splice(i, 1)[0].pts;
  }
  return total;
}

export const lastSync = () =>
  get<any>("SELECT * FROM sync_log WHERE week IS NULL ORDER BY id DESC LIMIT 1");
