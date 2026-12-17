import { env } from './config.ts';
import { get, getSetting, run, setSetting } from './db.ts';
import { createPublicKey, verify as verifySignature } from 'node:crypto';

const AUTH_URL = 'https://api.login.yahoo.com/oauth2/request_auth';
const TOKEN_URL = 'https://api.login.yahoo.com/oauth2/get_token';
const API = 'https://fantasysports.yahooapis.com/fantasy/v2';
const OIDC_ISSUER = 'https://api.login.yahoo.com';
const OIDC_JWKS = `${OIDC_ISSUER}/openid/v1/certs`;

const basic = () =>
  'Basic ' + Buffer.from(`${env('YAHOO_CLIENT_ID')}:${env('YAHOO_CLIENT_SECRET')}`).toString('base64');

export interface YahooTokenSet {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  idToken?: string;
}

export interface YahooIdentity {
  yahooGuid: string;
  nickname: string;
  teamKey: string;
  isCommissioner: boolean;
}

interface YahooIdTokenClaims {
  iss: string;
  aud: string | string[];
  azp?: string;
  exp: number;
  iat: number;
  nonce: string;
  sub: string;
  name?: string;
}

interface YahooJwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

class YahooTokenError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = 'YahooTokenError';
    this.code = code;
  }
}

export const yahooConfigured = () =>
  Boolean(env('YAHOO_CLIENT_ID') && env('YAHOO_CLIENT_SECRET') && env('YAHOO_REDIRECT_URI'));

/** "oob" (out of band): Yahoo shows the code on screen instead of redirecting. Used by `npm run yahoo:connect`. */
export const OOB = 'oob';

export function authorizeUrl(state: string, nonce: string, redirectUri = env('YAHOO_REDIRECT_URI')!) {
  const p = new URLSearchParams({
    client_id: env('YAHOO_CLIENT_ID')!,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid profile fspt-r',
    state,
    nonce,
  });
  return `${AUTH_URL}?${p}`;
}

async function tokenRequest(body: Record<string, string>, redirectUri = env('YAHOO_REDIRECT_URI')!): Promise<YahooTokenSet> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { Authorization: basic(), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ redirect_uri: redirectUri, ...body }),
  });
  let j: any;
  try {
    j = await res.json();
  } catch {
    throw new Error(`Yahoo token response was not valid JSON (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    throw new YahooTokenError(
      j.error_description ?? `Yahoo token error ${res.status}.`,
      j.error,
    );
  }
  if (
    typeof j.access_token !== 'string'
    || typeof j.refresh_token !== 'string'
    || !Number.isFinite(Number(j.expires_in))
  ) {
    throw new Error('Yahoo token response is missing required fields.');
  }
  return {
    accessToken: j.access_token,
    refreshToken: j.refresh_token,
    expiresAt: Date.now() + (Number(j.expires_in) - 60) * 1000,
    idToken: typeof j.id_token === 'string' ? j.id_token : undefined,
  };
}

export const exchangeCode = (code: string, redirectUri = env('YAHOO_REDIRECT_URI')!) =>
  tokenRequest({ grant_type: 'authorization_code', code }, redirectUri);

/** The redirect URI the stored sync token was issued for; Yahoo expects the same one on refresh. */
const syncRedirectUri = () => getSetting<string | null>('oauth_redirect_uri', null) ?? env('YAHOO_REDIRECT_URI')!;

export function saveSyncTokens(tokens: YahooTokenSet, redirectUri?: string) {
  if (redirectUri) setSetting('oauth_redirect_uri', redirectUri);
  run(
    `INSERT INTO oauth_tokens (id, access_token, refresh_token, expires_at) VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET access_token = excluded.access_token,
       refresh_token = excluded.refresh_token, expires_at = excluded.expires_at`,
    tokens.accessToken,
    tokens.refreshToken,
    tokens.expiresAt,
  );
}

export const isConnected = () => Boolean(get('SELECT 1 FROM oauth_tokens WHERE id = 1'));

async function accessToken(): Promise<string> {
  let t = get<any>('SELECT * FROM oauth_tokens WHERE id = 1');
  if (!t) throw new Error('No commissioner Yahoo connection is available. Sign in with the commissioner account.');
  if (t.expires_at < Date.now()) {
    try {
      saveSyncTokens(await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token }, syncRedirectUri()));
    } catch (error) {
      if (error instanceof YahooTokenError && error.code === 'invalid_grant') {
        run('DELETE FROM oauth_tokens WHERE id = 1');
        throw new Error('Commissioner Yahoo authorization expired or was revoked. Sign in again with the commissioner account.');
      }
      throw error;
    }
    t = get<any>('SELECT * FROM oauth_tokens WHERE id = 1');
  }
  return t.access_token;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Yahoo answers throttled requests with HTTP 999 (sometimes 429); back off and retry those and 5xx. */
const RETRYABLE = (status: number) => status === 999 || status === 429 || status >= 500;

async function request(path: string, token: string): Promise<any> {
  const sep = path.includes('?') ? '&' : '?';
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`${API}/${path}${sep}format=json`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok || !RETRYABLE(res.status) || attempt >= 3) break;
    await sleep(2000 * 2 ** attempt);
  }
  if (!res.ok) {
    const body = await res.text();
    let detail = body.slice(0, 200);
    try {
      const description = find(JSON.parse(body), 'description');
      if (typeof description === 'string') detail = description;
    } catch {
      // Keep the bounded response body when Yahoo does not return JSON.
    }
    throw new Error(`Yahoo API ${res.status} for ${path}: ${detail}`);
  }
  return res.json();
}

export const yget = async (path: string) => request(path, await accessToken());
export const ygetWithToken = (path: string, token: string) => request(path, token);

let cachedJwks: { keys: YahooJwk[]; expiresAt: number } | null = null;

async function getJwks(force = false): Promise<YahooJwk[]> {
  if (!force && cachedJwks && cachedJwks.expiresAt > Date.now()) return cachedJwks.keys;
  const res = await fetch(OIDC_JWKS);
  if (!res.ok) throw new Error(`Yahoo identity key request failed (${res.status}).`);
  const body = await res.json() as { keys?: YahooJwk[] };
  if (!Array.isArray(body.keys)) throw new Error('Yahoo identity keys response is invalid.');
  cachedJwks = { keys: body.keys, expiresAt: Date.now() + 60 * 60 * 1000 };
  return body.keys;
}

export async function verifyYahooIdentity(idToken: string | undefined, nonce: string): Promise<{
  yahooGuid: string;
  nickname: string;
}> {
  if (!idToken) throw new Error('Yahoo did not return an OpenID identity token. Reconnect and try again.');
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Yahoo returned a malformed identity token.');

  let header: { alg?: string; kid?: string };
  let claims: YahooIdTokenClaims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw new Error('Yahoo returned an unreadable identity token.');
  }
  if (!header.kid || !['RS256', 'ES256'].includes(header.alg ?? '')) {
    throw new Error('Yahoo identity token uses an unsupported signing key.');
  }

  let jwk = (await getJwks()).find((key) => key.kid === header.kid);
  if (!jwk) jwk = (await getJwks(true)).find((key) => key.kid === header.kid);
  if (!jwk) throw new Error('Yahoo identity token signing key was not found.');
  const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = Buffer.from(parts[2], 'base64url');
  const validSignature = header.alg === 'RS256'
    ? verifySignature('RSA-SHA256', signingInput, publicKey, signature)
    : verifySignature('sha256', signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature);

  const clientId = env('YAHOO_CLIENT_ID')!;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const now = Date.now() / 1000;
  if (!validSignature
      || claims.iss !== OIDC_ISSUER
      || !audiences.includes(clientId)
      || (audiences.length > 1 && claims.azp !== clientId)
      || !Number.isFinite(claims.exp)
      || claims.exp <= now
      || !Number.isFinite(claims.iat)
      || claims.iat > now + 60
      || typeof claims.sub !== 'string'
      || claims.nonce !== nonce
      || !claims.sub
      || (typeof claims.name !== 'undefined' && typeof claims.name !== 'string')) {
    throw new Error('Yahoo identity token validation failed. Start sign-in again.');
  }
  return { yahooGuid: claims.sub, nickname: claims.name?.trim() || 'Yahoo member' };
}

export function normalizeLeagueKey(rawKey: string): string {
  const key = rawKey.trim();
  if (/^\d+$/.test(key)) return `nfl.l.${key}`;
  return key.replace(/\.L\./i, '.l.').replace(/^NFL\./i, 'nfl.');
}

/** Yahoo links seasons with "renew"/"renewed" refs like "461_60813"; turn one into a league key. */
export function keyFromRenewRef(ref: unknown): string | null {
  const m = String(ref ?? '').match(/^(\d+)_(\d+)$/);
  return m ? `${m[1]}.l.${m[2]}` : null;
}

/**
 * Follow the "renewed" chain from any season's league key to the newest season's key.
 * The first lookup must succeed; a later season that cannot be read ends the walk.
 */
export async function resolveLatestLeagueKey(
  startKey: string,
  fetcher: (path: string) => Promise<any>,
): Promise<string> {
  let candidate = normalizeLeagueKey(startKey);
  let latest: string | null = null;
  const seen = new Set<string>();
  while (!seen.has(candidate) && seen.size < 30) {
    seen.add(candidate);
    let meta: any;
    try {
      meta = flat((await fetcher(`league/${candidate}/metadata`)).fantasy_content.league);
    } catch (error) {
      if (latest === null) throw error;
      break;
    }
    latest = meta.league_key ? String(meta.league_key) : candidate;
    const next = keyFromRenewRef(meta.renewed);
    if (!next) break;
    candidate = next;
  }
  return latest ?? candidate;
}

export function configuredLeagueKey(): string {
  const raw = getSetting<string | null>('league_key', null) ?? env('YAHOO_LEAGUE_KEY') ?? '';
  if (!raw.trim()) throw new Error('No league key configured.');
  return normalizeLeagueKey(raw);
}

export async function identifyLeagueManager(
  token: string,
  yahooGuid: string,
  leagueKey = configuredLeagueKey(),
): Promise<YahooIdentity> {
  const gameKey = leagueKey.split('.l.')[0];
  const userTeamsResponse = await ygetWithToken(
    `users;use_login=1/games;game_keys=${gameKey}/teams`,
    token,
  );
  const ownedTeams = new Set(
    findAll(userTeamsResponse, 'team_key').map(String),
  );
  const leagueResponse = await ygetWithToken(`league/${leagueKey}/teams;out=managers`, token);
  const teams = coll(find(leagueResponse, 'teams')).map((node: any) => flat(node.team));
  const ownTeam = teams.find((team: any) => ownedTeams.has(String(team.team_key)));
  if (!ownTeam) throw new Error('This Yahoo account does not manage a team in the configured league.');

  const managers = coll(ownTeam.managers).map((node: any) => flat(node.manager));
  const manager = managers.find((entry: any) =>
    String(entry.guid ?? '') === yahooGuid || ['1', 'true'].includes(String(entry.is_current_login ?? '').toLowerCase()),
  );
  if (!manager && managers.length > 1) {
    throw new Error('Yahoo did not identify this account among the team managers.');
  }
  const selectedManager = manager ?? managers[0] ?? {};
  return {
    yahooGuid,
    nickname: String(selectedManager.nickname ?? ownTeam.name ?? 'Yahoo member'),
    teamKey: String(ownTeam.team_key),
    isCommissioner: ['1', 'true'].includes(String(selectedManager.is_commissioner ?? '').toLowerCase()),
  };
}

/* ---- Yahoo's JSON is a mess of numeric-keyed objects and arrays of single-key objects. ---- */

/** Merge an array of single-key objects (Yahoo's "entity" form) into one object. */
export function flat(node: any): any {
  if (Array.isArray(node)) {
    const out: any = {};
    for (const el of node) {
      if (el && typeof el === 'object') Object.assign(out, flat(el));
    }
    return out;
  }
  return node;
}

/** Values of a numeric-keyed collection ({"0":{..},"1":{..},"count":2}). */
export function coll(node: any): any[] {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node;
  return Object.entries(node)
    .filter(([k]) => k !== 'count')
    .map(([, v]) => v);
}

/** First value for `key` found anywhere below `node`. */
export function find(node: any, key: string): any {
  if (!node || typeof node !== 'object') return undefined;
  if (key in node) return node[key];
  for (const v of Object.values(node)) {
    const r = find(v, key);
    if (r !== undefined) return r;
  }
  return undefined;
}

/** All values for `key` found anywhere below `node`. */
export function findAll(node: any, key: string, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out;
  for (const [k, v] of Object.entries(node)) {
    if (k === key) out.push(v);
    else findAll(v, key, out);
  }
  return out;
}
