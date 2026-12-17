import { defineMiddleware } from 'astro:middleware';
import { COOKIE, getSessionUser, isCron, type AuthenticatedUser } from './lib/auth.ts';
import { env } from './lib/config.ts';

const PUBLIC = new Set([
  '/login',
  '/commish/login',
  '/auth/yahoo',
  '/auth/yahoo/callback',
  '/auth/logout',
]);
/** League history and the playoff picture are open to everyone; awards, voting and tools need sign-in. */
const PUBLIC_PAGES = [/^\/$/, /^\/playoffs\/?$/, /^\/seasons(\/\d{4})?\/?$/, /^\/managers(\/[a-z0-9-]+)?\/?$/, /^\/records\/?$/, /^\/hall-of-fame\/?$/];
const COMMISSIONER_ONLY = [/^\/commish(\/|$)/, /^\/api\/commish/, /^\/api\/sync/];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const LOCAL_DEV_USER: AuthenticatedUser = {
  yahooGuid: 'local-development',
  nickname: 'Local Developer',
  teamKey: env('DEV_AUTH_TEAM_KEY') || 'local-development',
  isCommissioner: true,
  isLocalDevelopment: true,
};

export const onRequest = defineMiddleware(async (ctx, next) => {
  const { pathname } = ctx.url;
  if (pathname === '/api/sync' && isCron(ctx.request.headers.get('authorization'))) return next();

  const useLocalDevUser =
    import.meta.env.DEV && env('DEV_AUTH_BYPASS') === 'true' && LOCAL_HOSTS.has(ctx.url.hostname);
  const user = useLocalDevUser ? LOCAL_DEV_USER : getSessionUser(ctx.cookies.get(COOKIE)?.value);
  ctx.locals.user = user;
  ctx.locals.isCommish = user?.isCommissioner ?? false;

  if (PUBLIC.has(pathname) || PUBLIC_PAGES.some((route) => route.test(pathname))) return next();
  if (!user) {
    if (pathname.startsWith('/api/')) return Response.json({ error: 'Sign in with Yahoo to continue.' }, { status: 401 });
    return ctx.redirect(`/login?next=${encodeURIComponent(`${pathname}${ctx.url.search}`)}`);
  }
  if (COMMISSIONER_ONLY.some((route) => route.test(pathname)) && !user.isCommissioner) {
    if (pathname.startsWith('/api/')) return Response.json({ error: 'Commissioner access required.' }, { status: 403 });
    return ctx.redirect('/awards?err=' + encodeURIComponent('Commissioner access is required.'));
  }
  return next();
});
