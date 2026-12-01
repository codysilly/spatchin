import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { makeWorker, seedSql } from '../workers/spatchin-metar-collector/index.mjs';
import { stationSet, awcUrl } from '../workers/spatchin-metar-collector/collector.mjs';
import { STATION_IDS } from '../workers/spatchin-metar-collector/stations.mjs';
import { SCHEMA, d1Store } from '../workers/spatchin-metar-collector/storage.mjs';

const time = Date.parse('2026-12-01T06:00:00Z');
const snapshot = { updated_utc: new Date(time).toISOString(), source: awcUrl(new Set(STATION_IDS)),
  metars: STATION_IDS.map(icaoId => ({ icaoId, obsTime: time / 1000 - 600, rawOb: icaoId + " SYNTHETIC '", wspd: 5 })) };
function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(SCHEMA);
  const db = { prepare(sql) { const statement = sqlite.prepare(sql); return {
    bind(...args) { return { async first() { return statement.get(...args) ?? null; } }; },
    async first() { return statement.get() ?? null; },
  }; } };
  return { sqlite, db };
}

test('generated Worker station list matches both approved registry sources', () => {
  const registry = JSON.parse(readFileSync(new URL('../docs/reference/c070-airport-registry.json', import.meta.url), 'utf8'));
  const codes = readFileSync(new URL('../docs/reference/c070-airports.csv', import.meta.url), 'utf8').trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  assert.deepEqual([...stationSet(registry, codes)].sort(), STATION_IDS);
});

test('seed is full-catalog, escapes quotes, preserves timestamps and cannot overwrite', () => {
  const { sqlite } = fixture();
  try {
    assert.throws(() => seedSql({ ...snapshot, metars: snapshot.metars.slice(1) }, time));
    const sql = seedSql(snapshot, time);
    sqlite.exec(sql);
    assert.deepEqual(JSON.parse(sqlite.prepare('SELECT body FROM metar_state').get().body), snapshot);
    assert.throws(() => sqlite.exec(sql));
  } finally { sqlite.close(); }
});

test('actual SQLite claim/publish statements prevent duplicate and late writes and retain previous snapshot', async () => {
  const { sqlite, db } = fixture();
  try {
    sqlite.exec(seedSql(snapshot, time));
    const store = d1Store(db);
    assert.deepEqual(await store.claim(time, time, 90000), snapshot);
    assert.equal(await store.claim(time, time, 90000), null);
    assert.equal(await store.publish(time, time + 90001, '{}'), false);
    const next = time + 120000;
    assert.deepEqual(await store.claim(next, next, 90000), snapshot);
    const changed = { ...snapshot, updated_utc: new Date(next).toISOString() };
    assert.equal(await store.publish(time, next, '{}'), false);
    assert.equal(await store.publish(next, next + 1000, JSON.stringify(changed)), true);
    const row = sqlite.prepare('SELECT * FROM metar_state').get();
    assert.deepEqual(JSON.parse(row.body), changed);
    assert.deepEqual(JSON.parse(row.previous_body), snapshot);
    assert.equal(row.last_success, next + 1000);
    const unchangedSlot = next + 120000;
    assert.deepEqual(await store.claim(unchangedSlot, unchangedSlot, 90000), changed);
    assert.equal(await store.publish(unchangedSlot, unchangedSlot + 10, null), true);
    const unchanged = sqlite.prepare('SELECT body, previous_body FROM metar_state').get();
    assert.equal(unchanged.body, row.body);
    assert.equal(unchanged.previous_body, row.previous_body);
  } finally { sqlite.close(); }
});

test('Worker default disabled and enabled synthetic cycle reads saved data, never fetches on HTTP', async () => {
  const { sqlite, db } = fixture();
  let calls = 0;
  const worker = makeWorker({ clock: () => time, logger: { info() {}, error() {} },
    fetcher: async () => { calls++; return Response.json([{ ...snapshot.metars[0], obsTime: time / 1000 }]); } });
  try {
    sqlite.exec(seedSql(snapshot, time));
    const request = new Request('https://example.test/data/metars.json');
    await worker.scheduled({ scheduledTime: time }, { DB: db });
    assert.equal((await worker.fetch(request, { DB: db })).status, 503);
    assert.equal(calls, 0);
    await worker.scheduled({ scheduledTime: time }, { DB: db, METAR_VALIDATE_ENABLED: 'true' });
    assert.equal(sqlite.prepare('SELECT last_success FROM metar_state').get().last_success, null);
    assert.equal(calls, 0);
    const env = { DB: db, METAR_COLLECT_ENABLED: 'true', METAR_READ_ENABLED: 'true' };
    await worker.scheduled({ scheduledTime: time }, env);
    await worker.scheduled({ scheduledTime: time }, env);
    assert.equal(calls, 1);
    const response = await worker.fetch(request, env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Spatchin-Metar-Last-Success'), new Date(time).toISOString());
    assert.equal(response.headers.get('X-Spatchin-Metar-Stale-Streak'), '0');
    assert.equal((await response.json()).metars[0].obsTime, time / 1000);
    assert.equal(calls, 1);
  } finally { sqlite.close(); }
});

test('widespread stale streak advances with completed cycles and resets on recovery', async () => {
  const { sqlite, db } = fixture();
  try {
    sqlite.exec(seedSql(snapshot, time));
    const store = d1Store(db);
    for (const [i, stale, expected] of [[0, true, 1], [1, true, 2], [2, true, 2], [3, false, 0]]) {
      const slot = time + i * 120000;
      assert.ok(await store.claim(slot, slot, 90000));
      assert.equal(await store.publish(slot, slot + 20, null, stale), true);
      const row = await store.read();
      assert.equal(row.widespread_streak, expected);
      assert.equal(row.last_success, slot + 20);
      assert.deepEqual(JSON.parse(row.body), snapshot);
    }
  } finally { sqlite.close(); }
});
