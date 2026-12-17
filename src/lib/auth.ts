import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { env } from './config.ts';
import { get, run } from './db.ts';

export const COOKIE = 'nygl_session';
export const SESSION_MAX_AGE = 60 * 60 * 24 * 14;

export interface AuthenticatedUser {
  yahooGuid: string;
  nickname: string;
  teamKey: string;
  isCommissioner: boolean;
  isLocalDevelopment?: boolean;
}

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export function safeNextPath(value: string | null | undefined, fallback = '/'): string {
  if (!value || !value.startsWith('/') || value.startsWith('//')) return fallback;
  try {
    const url = new URL(value, 'https://nygleague.com');
    return url.origin === 'https://nygleague.com'
      ? `${url.pathname}${url.search}${url.hash}`
      : fallback;
  } catch {
    return fallback;
  }
}

export function safeEqual(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createSession(yahooGuid: string) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + SESSION_MAX_AGE * 1000;
  run('DELETE FROM web_sessions WHERE expires_at <= ?', Date.now());
  run('INSERT INTO web_sessions (token_hash, yahoo_guid, expires_at) VALUES (?, ?, ?)', hash(token), yahooGuid, expiresAt);
  return { token, expiresAt };
}

export function getSessionUser(token: string | undefined): AuthenticatedUser | null {
  if (!token) return null;
  const session = get<any>(
    `SELECT u.yahoo_guid, u.nickname, u.team_key, u.is_commissioner
     FROM web_sessions s JOIN yahoo_users u ON u.yahoo_guid = s.yahoo_guid
     WHERE s.token_hash = ? AND s.expires_at > ?`,
    hash(token),
    Date.now(),
  );
  if (!session) return null;
  return {
    yahooGuid: session.yahoo_guid,
    nickname: session.nickname,
    teamKey: session.team_key,
    isCommissioner: session.is_commissioner === 1,
  };
}

export function saveYahooUser(user: AuthenticatedUser) {
  run(
    `INSERT INTO yahoo_users (yahoo_guid, nickname, team_key, is_commissioner, last_login_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(yahoo_guid) DO UPDATE SET nickname=excluded.nickname, team_key=excluded.team_key,
       is_commissioner=excluded.is_commissioner, last_login_at=excluded.last_login_at`,
    user.yahooGuid,
    user.nickname,
    user.teamKey,
    user.isCommissioner ? 1 : 0,
    new Date().toISOString(),
  );
}

export function deleteSession(token: string | undefined) {
  if (token) run('DELETE FROM web_sessions WHERE token_hash = ?', hash(token));
}

export const isCron = (header: string | null) => {
  const s = env('CRON_SECRET');
  return Boolean(s && header) && safeEqual(header!, `Bearer ${s}`);
};
