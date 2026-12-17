import type { APIRoute } from 'astro';
import { randomBytes } from 'node:crypto';
import { authorizeUrl, yahooConfigured } from '../../../lib/yahoo.ts';
import { safeNextPath } from '../../../lib/auth.ts';
import { env } from '../../../lib/config.ts';

export const GET: APIRoute = ({ cookies, redirect, url }) => {
  if (!yahooConfigured()) {
    return redirect('/login?err=' + encodeURIComponent('Yahoo sign-in is not configured.'));
  }
  let callbackUrl: URL;
  try {
    callbackUrl = new URL(env('YAHOO_REDIRECT_URI')!);
  } catch {
    return redirect('/login?err=' + encodeURIComponent('Yahoo callback URL is invalid.'));
  }
  if (callbackUrl.protocol !== 'https:') {
    return redirect('/login?err=' + encodeURIComponent('Yahoo callback URL must use HTTPS.'));
  }
  if (url.hostname !== callbackUrl.hostname) {
    return redirect(
      '/login?msg=' + encodeURIComponent(`Yahoo sign-in is available at ${callbackUrl.origin}.`),
    );
  }
  const state = randomBytes(16).toString('hex');
  const nonce = randomBytes(16).toString('hex');
  const options = {
    httpOnly: true,
    sameSite: 'lax' as const,
    path: '/',
    maxAge: 600,
    secure: url.protocol === 'https:' || process.env.NODE_ENV === 'production',
  };
  cookies.set('nygl_oauth_state', state, options);
  cookies.set('nygl_oauth_nonce', nonce, options);
  cookies.set('nygl_oauth_next', safeNextPath(url.searchParams.get('next'), '/awards'), options);
  return redirect(authorizeUrl(state, nonce));
};
