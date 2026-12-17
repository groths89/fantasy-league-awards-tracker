import assert from 'node:assert/strict';
import { test } from 'node:test';

const { useDurableObjectStorage, run, get } = await import('../src/lib/db.ts');

/** A fake SQLite-backed Durable Object storage that records the SQL it receives. */
function fakeStorage(label) {
  const calls = [];
  return {
    label,
    calls,
    sql: { exec: (sql, ...params) => { calls.push(sql); return { toArray: () => (sql.startsWith('SELECT value') ? [{ value: JSON.stringify(label) }] : []) }; } },
    transactionSync: (fn) => fn(),
  };
}

test('a recreated Durable Object rebinds the database to its own storage', () => {
  const first = fakeStorage('first');
  useDurableObjectStorage(first);
  assert.equal(get('SELECT value FROM settings WHERE key = ?', 'x').value, '"first"');

  // Cloudflare recreates the object in the same isolate with new storage
  const second = fakeStorage('second');
  useDurableObjectStorage(second);
  const before = first.calls.length;
  run('INSERT INTO audit_log (actor, message) VALUES (?, ?)', 'a', 'b');
  assert.equal(first.calls.length, before, 'old storage must not be touched');
  assert.ok(second.calls.some((sql) => sql.startsWith('INSERT INTO audit_log')));
  assert.ok(second.calls.some((sql) => sql.startsWith('CREATE TABLE IF NOT EXISTS seasons')), 'schema is ensured on the new storage');
});
