/** Settings and secrets: Cloudflare bindings in production (set by src/worker.ts), else process.env / .env. */
export const env = (key: string): string | undefined => {
  const cf = (globalThis as any).__nyglEnv?.[key];
  if (typeof cf === 'string') return cf;
  return (typeof process !== 'undefined' ? process.env?.[key] : undefined) ?? (import.meta as any).env?.[key];
};

export const LEAGUE_NAME = () => env('LEAGUE_NAME') ?? 'New York G League';

/** First season of the league, counting the years it played under an earlier name. */
export const LEAGUE_FOUNDED = () => Number(env('LEAGUE_FOUNDED')) || 2009;
