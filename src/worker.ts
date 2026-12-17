/**
 * Cloudflare Worker entrypoint (production only; `astro dev` uses the Node adapter).
 *
 * Every request is forwarded to one SQLite-backed Durable Object, `LeagueSite`, which runs the Astro app and
 * owns the league database. One instance keeps all reads and writes in a single consistent SQLite database,
 * and its synchronous SQL API matches the app's data layer. Static assets are served before this code runs.
 */
import { DurableObject } from 'cloudflare:workers';
import { handle } from '@astrojs/cloudflare/handler';
import { useDurableObjectStorage } from './lib/db.ts';
import { syncLeague } from './lib/sync.ts';
import { isConnected } from './lib/yahoo.ts';

/** The single instance's name; changing it would start an empty database. */
const INSTANCE = 'league';

type Env = Record<string, unknown>;

export class LeagueSite extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    (globalThis as any).__nyglEnv = env;
    useDurableObjectStorage(ctx.storage as any);
  }

  async fetch(request: Request): Promise<Response> {
    const context = {
      waitUntil: (promise: Promise<unknown>) => this.ctx.waitUntil(promise),
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    return handle(request, this.env as any, context);
  }

  /** Called by the cron trigger. Errors are recorded in the sync log shown on the Stat Trackers page. */
  async scheduledSync(): Promise<string> {
    if (!isConnected()) return 'skipped: Yahoo not connected';
    try {
      return (await syncLeague()).message;
    } catch (e: any) {
      return `failed: ${e?.message ?? e}`;
    }
  }
}

const site = (ctx: ExecutionContext) =>
  (ctx as any).exports.LeagueSite.getByName(INSTANCE) as DurableObjectStub<LeagueSite>;

export default {
  fetch(request, _env, ctx) {
    return site(ctx).fetch(request);
  },
  scheduled(_event, _env, ctx) {
    ctx.waitUntil(site(ctx).scheduledSync().then((m) => console.log(`Scheduled Yahoo sync: ${m}`)));
  },
} satisfies ExportedHandler<Env>;
