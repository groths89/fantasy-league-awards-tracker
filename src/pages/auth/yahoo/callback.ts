import type { APIRoute } from 'astro';
import { env } from '../../../lib/config.ts';
import { createSession, COOKIE, deleteSession, safeEqual, safeNextPath, saveYahooUser, SESSION_MAX_AGE } from '../../../lib/auth.ts';
import { audit, setSetting } from '../../../lib/db.ts';
import {
  configuredLeagueKey,
  exchangeCode,
  identifyLeagueManager,
  resolveLatestLeagueKey,
  saveSyncTokens,
  ygetWithToken,
  verifyYahooIdentity,
} from '../../../lib/yahoo.ts';

export const GET: APIRoute = async ({ url, cookies, redirect }) => {
  const state = cookies.get('nygl_oauth_state')?.value;
  const nonce = cookies.get('nygl_oauth_nonce')?.value;
  const next = safeNextPath(cookies.get('nygl_oauth_next')?.value, '/awards');
  for (const name of ['nygl_oauth_state', 'nygl_oauth_nonce', 'nygl_oauth_next']) cookies.delete(name, { path: '/' });
  const fail = (message: string) => redirect(`/login?err=${encodeURIComponent(message)}`);
  if (!state || !safeEqual(state, url.searchParams.get('state') ?? '') || !nonce) {
    return fail('Yahoo sign-in could not be verified. Please try again.');
  }
  const code = url.searchParams.get('code');
  if (!code) return fail(url.searchParams.get('error_description') ?? url.searchParams.get('error') ?? 'Yahoo did not return a sign-in code.');
  try {
    const tokens = await exchangeCode(code);
    const identity = await verifyYahooIdentity(tokens.idToken, nonce);
    // the configured key may be an older season's; membership is checked against the newest season
    const leagueKey = await resolveLatestLeagueKey(configuredLeagueKey(), (path) => ygetWithToken(path, tokens.accessToken));
    const member = await identifyLeagueManager(tokens.accessToken, identity.yahooGuid, leagueKey);
    saveYahooUser(member);
    if (member.isCommissioner) {
      saveSyncTokens(tokens, env('YAHOO_REDIRECT_URI'));
      setSetting('league_key', leagueKey);
    }
    deleteSession(cookies.get(COOKIE)?.value);
    const session = createSession(member.yahooGuid);
    cookies.set(COOKIE, session.token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: SESSION_MAX_AGE,
      secure: url.protocol === 'https:' || process.env.NODE_ENV === 'production',
    });
    audit(member.yahooGuid, `Yahoo sign-in: ${member.nickname}`);
    return redirect(next);
  } catch (e: any) {
    return fail(e instanceof Error ? e.message : 'Yahoo sign-in failed.');
  }
};
