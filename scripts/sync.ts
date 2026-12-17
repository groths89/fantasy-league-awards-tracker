// Weekly cron entry point:
//   node --env-file=.env --experimental-strip-types scripts/sync.ts [--force] [--history] [--full-history]
//   --history       also import every earlier season (skips seasons already imported)
//   --full-history  history import that also pulls weekly lineups (many more Yahoo requests)
import { syncHistory, syncLeague } from '../src/lib/sync.ts';

const force = process.argv.includes('--force');
try {
  const r = await syncLeague({ force });
  console.log(`${r.season}: ${r.message}`, r.skippedWeeks.length ? `(weeks not yet final: ${r.skippedWeeks.join(', ')})` : '');
  if (process.argv.includes('--history') || process.argv.includes('--full-history')) {
    const h = await syncHistory({ force, full: process.argv.includes('--full-history') });
    for (const s of h.seasons.sort((a, b) => a.season - b.season)) console.log(`${s.season}: ${s.message}`);
    console.log(h.message);
  }
} catch (e: any) {
  console.error('Sync failed:', e.message);
  process.exit(1);
}
