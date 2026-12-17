// Cloudflare deployment config (read by `astro build` with DEPLOY_TARGET=cloudflare and by `npx cf deploy`).
// Secrets are not stored here: set YAHOO_CLIENT_ID, YAHOO_CLIENT_SECRET and CRON_SECRET with
// `npm run cf:secrets` (see README → Deploying to Cloudflare).
import { bindings, defineConfig, exports, triggers } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'nygleague',
    compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint: './src/worker.ts',
    domains: ['nygleague.com'],
    exports: {
      // the league database lives in this Durable Object's SQLite storage
      LeagueSite: exports.durableObject({ storage: 'sqlite' }),
    },
    triggers: [
      // daily Yahoo sync at 10:00 UTC (only new completed weeks are fetched)
      triggers.scheduled({ schedule: '0 10 * * *' }),
    ],
    env: {
      YAHOO_REDIRECT_URI: bindings.text('https://nygleague.com/auth/yahoo/callback'),
      YAHOO_LEAGUE_KEY: bindings.text('449.l.60813'),
      LEAGUE_NAME: bindings.text('New York G League'),
      YAHOO_CLIENT_ID: bindings.secret(),
      YAHOO_CLIENT_SECRET: bindings.secret(),
      CRON_SECRET: bindings.secret(),
    },
    observability: { enabled: true },
  },
});
