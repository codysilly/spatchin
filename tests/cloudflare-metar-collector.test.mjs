import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stationSet, mergeObservations, collectSlot, awcUrl, rejectionReason } from '../workers/spatchin-metar-collector/collector.mjs';
import { readSnapshot } from '../workers/spatchin-metar-collector/storage.mjs';

const now = Date.parse('2026-12-01T05:10:00Z');
const stations = new Set(['KLCK', 'KIWA', 'KLSV']);
const report = (icaoId, minutes, extra = {}) => ({ icaoId, obsTime: now / 1000 - minutes * 60,
  rawOb: icaoId + ' SYNTHETIC', wspd: 5, ...extra });
const previous = { updated_utc: new Date(now - 120000).toISOString(), source: awcUrl(stations),
  metars: [report('KIWA', 20), report('KLCK', 75), report('KLSV', 30)] };
const url = awcUrl(stations);
const merge = payload => mergeObservations(previous, payload, stations, now, url);

test('approved station registry and IATA source have 130 distinct matching entries', () => {
  const registry = JSON.parse(readFileSync(new URL('../docs/reference/c070-airport-registry.json', import.meta.url), 'utf8'));
  const codes = readFileSync(new URL('../docs/reference/c070-airports.csv', import.meta.url), 'utf8').trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const set = stationSet(registry, codes);
  assert.equal(set.size, 130);
  assert.ok(set.has('KLCK'));
  assert.throws(() => stationSet(registry, codes.slice(1)));
});

test('KLCK newest observation replaces stale, missing and older retain last good', () => {
  const fresh = report('KLCK', 15);
  const result = merge([report('KLCK', 16), fresh, report('KIWA', 21)]);
  assert.deepEqual(result.snapshot.metars, [previous.metars[0], fresh, previous.metars[2]]);
  assert.equal(result.diagnostics.find(d => d.code === 'KIWA').reason, 'older_upstream');
  assert.equal(result.diagnostics.find(d => d.code === 'KLSV').reason, 'missing_upstream');
});

test('invalid wind and future times reject and report retention', () => {
  const result = merge([report('KLCK', 0, { wspd: false }), report('KLCK', -6), previous.metars[0]]);
  const d = result.diagnostics.find(d => d.code === 'KLCK');
  assert.equal(d.reason, 'rejected_upstream');
  assert.deepEqual(d.rejected, { invalid_wind_speed: 1, future_observation: 1 });
  assert.equal(rejectionReason(report('KLCK', 10081), stations, now), 'outside_7_day_window');
});

test('correction at same observation time accepted, unchanged batch retains original update stamp', () => {
  const corrected = { ...previous.metars[1], rawOb: 'SYNTHETIC COR' };
  assert.deepEqual(merge([corrected]).snapshot.metars[1], corrected);
  assert.equal(merge(previous.metars).snapshot, previous);
  assert.throws(() => merge([]));
  assert.throws(() => merge({ error: true }));
});

function memoryStore() {
  let last = 0, snapshot = previous, published = 0;
  return { async claim(slot) { if (slot <= last) return null; last = slot; return snapshot; },
    async publish(slot, time, body) { if (slot !== last) return false; if (body !== null) snapshot = JSON.parse(body); published++; return true; },
    async read() { return { body: JSON.stringify(snapshot) }; }, get count() { return published; } };
}

test('duplicate slot makes one request and no retry; failed response keeps data', async () => {
  const store = memoryStore();
  let calls = 0;
  const args = { scheduledTime: now, clock: () => now, stations, store, fetcher: async () => { calls++; return new Response(null, { status: 503 }); } };
  assert.equal((await collectSlot(args)).status, 'failed');
  assert.equal((await collectSlot(args)).status, 'not_claimed');
  assert.equal(calls, 1);
  assert.equal(store.count, 0);
  assert.deepEqual(JSON.parse((await store.read()).body), previous);
});

test('a manual redirect fails closed without calling another provider URL', async () => {
  const store = memoryStore();
  let calls = 0;
  const result = await collectSlot({ scheduledTime: now, clock: () => now, stations, store,
    fetcher: async (source, options) => {
      calls++;
      assert.equal(source, url);
      assert.equal(options.redirect, 'manual');
      return Response.redirect('https://example.invalid/', 307);
    } });
  assert.equal(result.status, 'failed');
  assert.equal(calls, 1);
  assert.equal(store.count, 0);
});

test('valid batch publishes only after claim and expired slot does not fetch', async () => {
  const store = memoryStore();
  let calls = 0;
  const args = { scheduledTime: now, clock: () => now, stations, store, fetcher: async (u) => {
    calls++; assert.equal(u, url); return Response.json([report('KLCK', 15)]); } };
  assert.equal((await collectSlot({ ...args, clock: () => now + 31000 })).status, 'outside_slot');
  assert.equal((await collectSlot(args)).status, 'success');
  assert.equal(calls, 1);
  assert.equal(store.count, 1);
});

test('Cloudflare timestamps within one UTC cron slot share one reservation', async () => {
  const store = memoryStore();
  let calls = 0;
  const args = { clock: () => now + 55_000, stations, store,
    fetcher: async () => { calls++; return Response.json([report('KLCK', 15)]); } };
  assert.equal((await collectSlot({ ...args, scheduledTime: now + 50_000 })).status, 'success');
  assert.equal((await collectSlot({ ...args, scheduledTime: now + 54_000 })).status, 'not_claimed');
  assert.equal(calls, 1);
});

test('failed reservation prevents network, expired collection cannot publish', async () => {
  let calls = 0;
  const args = { scheduledTime: now, clock: () => now, stations, store: { claim: async () => null },
    fetcher: async () => { calls++; throw new Error('offline'); } };
  assert.equal((await collectSlot(args)).status, 'not_claimed');
  assert.equal(calls, 0);
  const store = memoryStore();
  let time = now;
  assert.equal((await collectSlot({ ...args, store, clock: () => time, fetcher: async () => {
    time += 91000; return Response.json([report('KLCK', 15)]);
  } })).status, 'failed');
  assert.equal(store.count, 0);
});

test('read endpoint returns saved JSON only; rejects wrong origin, path and method', async () => {
  const store = memoryStore();
  const origins = new Set(['https://www.spatchin.com']);
  const req = (path = '/data/metars.json', init = {}) => new Request('https://example.test' + path, init);
  const result = await readSnapshot(req('/data/metars.json?t=123', { headers: { Origin: 'https://www.spatchin.com' } }), store, origins);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('Access-Control-Allow-Origin'), 'https://www.spatchin.com');
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await result.json(), previous);
  assert.equal((await readSnapshot(req('/data/metars.json', { headers: { Origin: 'https://other.test' } }), store, origins)).status, 403);
  assert.equal((await readSnapshot(req('/other'), store, origins)).status, 404);
  assert.equal((await readSnapshot(req('/data/metars.json', { method: 'POST' }), store, origins)).status, 405);
  assert.equal((await readSnapshot(req(), { read: async () => { throw Error(); } }, origins)).status, 503);
  assert.equal(store.count, 0);
});
