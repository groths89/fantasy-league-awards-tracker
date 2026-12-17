// Connect Yahoo from the terminal so this machine can sync real league data:
//   npm run yahoo:connect
// Uses Yahoo's "oob" (out-of-band) flow: after you sign in, Yahoo shows a code on screen to paste here.
// No server or registered callback is needed.
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { setSetting } from '../src/lib/db.ts';
import {
  OOB, authorizeUrl, configuredLeagueKey, exchangeCode, identifyLeagueManager, resolveLatestLeagueKey,
  saveSyncTokens, verifyYahooIdentity, ygetWithToken, findAll, flat,
} from '../src/lib/yahoo.ts';

if (!process.env.YAHOO_CLIENT_ID || !process.env.YAHOO_CLIENT_SECRET) {
  console.error('Set YAHOO_CLIENT_ID and YAHOO_CLIENT_SECRET in .env first.');
  process.exit(1);
}

const nonce = randomBytes(16).toString('hex');
const state = randomBytes(16).toString('hex');

console.log('\n1. Open this link and sign in with your Yahoo account (the commissioner account is best):\n');
console.log(`   ${authorizeUrl(state, nonce, OOB)}\n`);
console.log('2. Click "Agree". Yahoo then shows a short code on the page.\n');

const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = (await rl.question('3. Paste the code here: ')).trim();
rl.close();

// also accept a pasted address containing ?code=...
const code = answer.includes('code=') ? new URL(answer, 'https://x').searchParams.get('code') ?? '' : answer;
if (!code) {
  console.error('No code found in what was pasted.');
  process.exit(1);
}

/** When the league lookup fails, try simpler Fantasy calls with the same token to show where access stops. */
async function diagnose(token: string) {
  const probes: [string, string][] = [
    ['Fantasy API at all (NFL game info)', 'game/nfl'],
    ['Your Yahoo Fantasy profile', 'users;use_login=1'],
    ['Your NFL leagues (all seasons)', 'users;use_login=1/games;game_codes=nfl/leagues'],
  ];
  console.error('\nDiagnosing with the same token:');
  for (const [label, path] of probes) {
    try {
      const j = await ygetWithToken(path, token);
      console.error(`  OK    ${label}`);
      if (path.endsWith('/leagues')) {
        for (const l of findAll(j, 'league').map((x: any) => flat(x)).filter((l: any) => l?.league_key)) {
          console.error(`        ${l.season}  ${l.league_key}  ${l.name}`);
        }
      }
    } catch (e: any) {
      console.error(`  FAIL  ${label}: ${String(e?.message ?? e).replace(/^Yahoo API /, '')}`);
    }
  }
}

let accessToken = '';
try {
  const tokens = await exchangeCode(code, OOB);
  accessToken = tokens.accessToken;
  const identity = await verifyYahooIdentity(tokens.idToken, nonce);
  const fetcher = (path: string) => ygetWithToken(path, tokens.accessToken);
  const leagueKey = await resolveLatestLeagueKey(configuredLeagueKey(), fetcher);
  const member = await identifyLeagueManager(tokens.accessToken, identity.yahooGuid, leagueKey);
  saveSyncTokens(tokens, OOB);
  setSetting('league_key', leagueKey);
  console.log(`\nConnected as ${member.nickname}${member.isCommissioner ? ' (commissioner)' : ''}. Current league: ${leagueKey}.`);
  console.log('Next: npm run sync -- --history   (current season plus every earlier season)\n');
} catch (e: any) {
  console.error(`\nYahoo connection failed: ${e?.message ?? e}`);
  if (accessToken) await diagnose(accessToken);
  process.exit(1);
}
