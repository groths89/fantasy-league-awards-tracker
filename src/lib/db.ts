/**
 * SQLite access with one synchronous API and two drivers:
 * - Node (`node:sqlite`): local development, tests and scripts, file at DATABASE_PATH.
 * - Cloudflare Durable Object SQLite: production. src/worker.ts calls `useDurableObjectStorage()`.
 */
import { env } from './config.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS seasons (
  season INTEGER PRIMARY KEY, league_key TEXT, name TEXT, num_teams INTEGER,
  start_week INTEGER, end_week INTEGER, playoff_start_week INTEGER, current_week INTEGER,
  is_finished INTEGER DEFAULT 0, roster_positions TEXT, synced_at TEXT
);
CREATE TABLE IF NOT EXISTS teams (
  season INTEGER, team_key TEXT, name TEXT, manager TEXT, manager_guid TEXT, logo_url TEXT,
  wins INTEGER DEFAULT 0, losses INTEGER DEFAULT 0, ties INTEGER DEFAULT 0,
  pf REAL DEFAULT 0, pa REAL DEFAULT 0, final_rank INTEGER, playoff_seed INTEGER,
  PRIMARY KEY (season, team_key)
);
CREATE TABLE IF NOT EXISTS matchups (
  season INTEGER, week INTEGER, team_key TEXT, opp_key TEXT, points REAL, opp_points REAL,
  is_playoffs INTEGER DEFAULT 0,
  PRIMARY KEY (season, week, team_key)
);
CREATE TABLE IF NOT EXISTS lineups (
  season INTEGER, week INTEGER, team_key TEXT, started_points REAL, bench_points REAL, optimal_points REAL,
  PRIMARY KEY (season, week, team_key)
);
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT, season INTEGER, week INTEGER, team_key TEXT,
  player TEXT, position TEXT, reason TEXT, UNIQUE (season, week, team_key, player)
);
CREATE TABLE IF NOT EXISTS transactions (
  season INTEGER, tx_id TEXT, team_key TEXT, type TEXT, ts INTEGER,
  PRIMARY KEY (season, tx_id, team_key)
);
CREATE TABLE IF NOT EXISTS sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, season INTEGER, week INTEGER, status TEXT, message TEXT,
  started_at TEXT, finished_at TEXT
);
CREATE TABLE IF NOT EXISTS schedule (
  season INTEGER, week INTEGER, team_key TEXT, opp_key TEXT, points REAL, opp_points REAL,
  projected REAL, opp_projected REAL, status TEXT, is_playoffs INTEGER DEFAULT 0, is_consolation INTEGER DEFAULT 0,
  PRIMARY KEY (season, week, team_key)
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  id INTEGER PRIMARY KEY CHECK (id = 1), access_token TEXT, refresh_token TEXT, expires_at INTEGER
);
CREATE TABLE IF NOT EXISTS yahoo_users (
  yahoo_guid TEXT PRIMARY KEY, nickname TEXT NOT NULL, team_key TEXT NOT NULL,
  is_commissioner INTEGER NOT NULL DEFAULT 0, last_login_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS web_sessions (
  token_hash TEXT PRIMARY KEY, yahoo_guid TEXT NOT NULL REFERENCES yahoo_users(yahoo_guid) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS awards (
  id INTEGER PRIMARY KEY AUTOINCREMENT, season INTEGER, slug TEXT, category TEXT, title TEXT,
  blurb TEXT, kind TEXT, formula TEXT, sort INTEGER DEFAULT 0, on_ballot INTEGER DEFAULT 1,
  is_custom INTEGER DEFAULT 0, override_label TEXT, override_note TEXT, archived INTEGER DEFAULT 0,
  UNIQUE (season, slug)
);
CREATE TABLE IF NOT EXISTS nominees (
  id INTEGER PRIMARY KEY AUTOINCREMENT, award_id INTEGER, team_key TEXT, label TEXT, note TEXT
);
CREATE TABLE IF NOT EXISTS voters (
  id INTEGER PRIMARY KEY AUTOINCREMENT, season INTEGER, team_key TEXT, token TEXT UNIQUE,
  voted_at TEXT, UNIQUE (season, team_key)
);
CREATE TABLE IF NOT EXISTS votes (
  award_id INTEGER, voter_id INTEGER, team_key TEXT, voted_at TEXT,
  PRIMARY KEY (award_id, voter_id)
);
CREATE TABLE IF NOT EXISTS sacko (
  season INTEGER PRIMARY KEY, punishment TEXT, status TEXT DEFAULT 'pending',
  ack INTEGER DEFAULT 0, proof INTEGER DEFAULT 0, video INTEGER DEFAULT 0, escrow TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT DEFAULT CURRENT_TIMESTAMP, actor TEXT, message TEXT
);
`;

/** Columns added after the first release: [table, column, type]. */
const MIGRATIONS: [string, string, string][] = [
  ['teams', 'manager_guid', 'TEXT'],
  ['teams', 'division_id', 'TEXT'],
  ['teams', 'clinched_playoffs', 'INTEGER DEFAULT 0'],
  ['teams', 'streak', 'TEXT'],
  ['matchups', 'is_consolation', 'INTEGER DEFAULT 0'],
  ['seasons', 'num_playoff_teams', 'INTEGER'],
  ['seasons', 'uses_reseeding', 'INTEGER DEFAULT 0'],
  ['seasons', 'divisions', 'TEXT'],
  ['seasons', 'renew', 'TEXT'],
  ['seasons', 'yahoo_name', 'TEXT'],
];

const g = globalThis as any;

interface Driver {
  all(sql: string, params: unknown[]): any[];
  run(sql: string, params: unknown[]): void;
  exec(sql: string): void;
  transaction<T>(fn: () => T): T;
}

/** Minimal shape of a SQLite-backed Durable Object's `ctx.storage`. */
export interface DurableSqlStorage {
  sql: { exec(sql: string, ...params: unknown[]): { toArray(): any[] } };
  transactionSync<T>(fn: () => T): T;
}

function nodeDriver(): Driver {
  // loaded lazily so the Cloudflare bundle never references node:sqlite
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs');
  const path = env('DATABASE_PATH') ?? 'data/league.db';
  if (path !== ':memory:') fs.mkdirSync(path.replace(/\/[^/]*$/, '') || '.', { recursive: true });
  const d = new DatabaseSync(path);
  d.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  return {
    all: (sql, params) => d.prepare(sql).all(...(params as any[])) as any[],
    run: (sql, params) => { d.prepare(sql).run(...(params as any[])); },
    exec: (sql) => d.exec(sql),
    transaction<T>(fn: () => T): T {
      d.exec('BEGIN');
      try {
        const r = fn();
        d.exec('COMMIT');
        return r;
      } catch (e) {
        d.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

function durableDriver(storage: DurableSqlStorage): Driver {
  return {
    all: (sql, params) => storage.sql.exec(sql, ...params).toArray(),
    run: (sql, params) => { storage.sql.exec(sql, ...params).toArray(); },
    exec: (sql) => {
      // the Durable Object API runs one statement per call
      for (const stmt of sql.split(';').map((x) => x.trim()).filter(Boolean)) storage.sql.exec(stmt);
    },
    transaction: (fn) => storage.transactionSync(fn),
  };
}

function migrate(d: Driver) {
  d.exec(SCHEMA);
  for (const [table, column, type] of MIGRATIONS) {
    const columns = d.all(`PRAGMA table_info(${table})`, []) as { name: string }[];
    if (!columns.some((c) => c.name === column)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

/**
 * Production: point the data layer at the Durable Object's SQLite storage.
 * Called from every Durable Object constructor. Cloudflare can recreate the object inside the same isolate,
 * and storage from the previous object may not be used by the new one, so always rebind.
 */
export function useDurableObjectStorage(storage: DurableSqlStorage) {
  if (g.__nyglStorage === storage && g.__nyglDriver) return;
  const d = durableDriver(storage);
  migrate(d);
  g.__nyglDriver = d;
  g.__nyglStorage = storage;
}

function driver(): Driver {
  if (!g.__nyglDriver) {
    const d = nodeDriver();
    migrate(d);
    g.__nyglDriver = d;
  }
  return g.__nyglDriver;
}

export const all = <T = any>(sql: string, ...params: any[]): T[] => driver().all(sql, params) as T[];
export const get = <T = any>(sql: string, ...params: any[]): T | undefined => driver().all(sql, params)[0] as T | undefined;
export const run = (sql: string, ...params: any[]) => driver().run(sql, params);
export const exec = (sql: string) => driver().exec(sql);
export const tx = <T>(fn: () => T): T => driver().transaction(fn);

export function getSetting<T>(key: string, fallback: T): T {
  const row = get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
  return row ? (JSON.parse(row.value) as T) : fallback;
}
export function setSetting(key: string, value: unknown) {
  run(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key,
    JSON.stringify(value),
  );
}
export const audit = (actor: string, message: string) =>
  run('INSERT INTO audit_log (actor, message) VALUES (?, ?)', actor, message);
