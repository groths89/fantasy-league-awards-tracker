import type { APIRoute } from 'astro';
import { syncLeague } from '../../lib/sync.ts';

export const POST: APIRoute = async ({ url }) => {
  try {
    const result = await syncLeague({ force: url.searchParams.get('force') === '1' });
    return Response.json({ ok: true, ...result });
  } catch (e: any) {
    return Response.json({ ok: false, error: e.message }, { status: 500 });
  }
};
