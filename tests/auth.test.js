import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as signJwt } from 'node:crypto';
import { test } from 'node:test';

process.env.DATABASE_PATH = ':memory:';

const { get, run } = await import('../src/lib/db.ts');
const { createSession, deleteSession, getSessionUser, safeNextPath, saveYahooUser } = await import('../src/lib/auth.ts');

test('Yahoo sessions resolve only while their server-side session is valid', () => {
  const user = {
    yahooGuid: 'test-yahoo-guid',
    nickname: 'League Manager',
    teamKey: '461.l.1000.t.1',
    isCommissioner: true,
  };
  saveYahooUser(user);
  const session = createSession(user.yahooGuid);

  assert.deepEqual(getSessionUser(session.token), user);
  assert.notEqual(get('SELECT token_hash FROM web_sessions')?.token_hash, session.token);

  run('UPDATE web_sessions SET expires_at = 0');
  assert.equal(getSessionUser(session.token), null);
  deleteSession(session.token);
  run('DELETE FROM yahoo_users WHERE yahoo_guid = ?', user.yahooGuid);
});

test('next paths cannot redirect away from the app', () => {
  assert.equal(safeNextPath('/stats?season=2025'), '/stats?season=2025');
  assert.equal(safeNextPath('//attacker.example/path'), '/');
  assert.equal(safeNextPath('https://attacker.example/path'), '/');
  assert.equal(safeNextPath('/\\\\attacker.example/path'), '/');
});

test('Yahoo identity tokens require a trusted signature, audience, and matching nonce', async (t) => {
  const originalClientId = process.env.YAHOO_CLIENT_ID;
  process.env.YAHOO_CLIENT_ID = 'test-client-id';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ keys: [jwk] });
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalClientId === undefined) delete process.env.YAHOO_CLIENT_ID;
    else process.env.YAHOO_CLIENT_ID = originalClientId;
  });

  const yahoo = await import('../src/lib/yahoo.ts');
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-key' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: 'https://api.login.yahoo.com',
    aud: 'test-client-id',
    exp: Date.now() / 1000 + 60,
    iat: Date.now() / 1000,
    nonce: 'expected-nonce',
    sub: 'verified-guid',
    name: 'Verified Yahoo user',
  })).toString('base64url');
  const content = `${header}.${payload}`;
  const signature = signJwt('RSA-SHA256', Buffer.from(content), privateKey).toString('base64url');
  const token = `${content}.${signature}`;

  assert.deepEqual(await yahoo.verifyYahooIdentity(token, 'expected-nonce'), {
    yahooGuid: 'verified-guid',
    nickname: 'Verified Yahoo user',
  });
  await assert.rejects(yahoo.verifyYahooIdentity(token, 'incorrect-nonce'), /validation failed/);
});

test('Yahoo league roles come from the authenticated manager record', async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('/users;use_login=1/')) {
      return Response.json({ teams: { 0: { team: [{ team_key: '461.l.1000.t.7' }] } } });
    }
    return Response.json({
      teams: {
        0: {
          team: [{
            team_key: '461.l.1000.t.7',
            name: 'Manager Team',
            managers: { 0: { manager: { guid: 'verified-guid', nickname: 'Commissioner', is_commissioner: '1' } } },
          }],
        },
      },
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const yahoo = await import('../src/lib/yahoo.ts');
  assert.deepEqual(await yahoo.identifyLeagueManager('access-token', 'verified-guid', '461.l.1000'), {
    yahooGuid: 'verified-guid',
    nickname: 'Commissioner',
    teamKey: '461.l.1000.t.7',
    isCommissioner: true,
  });
});
