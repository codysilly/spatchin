'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { loadParser, inspectReport, audit } = require('../.github/scripts/atis-watchdog.cjs');
const parse = loadParser(readFileSync('app.js', 'utf8'));

test('executes the production parser and checks complete directional lists', () => {
  const result = inspectReport('LANDING RWYS 9L AND 09R. DEPG RWY 18.', 'combined', parse);
  assert.deepEqual(result.actual, { arr: ['09L', '09R'], dep: ['18'], qualifiedDep: [] });
  assert.equal(result.candidates.length, 0);
  const partial = inspectReport('LANDING RWYS 9L AND 09R.', 'arr', () => ['09L']);
  assert.deepEqual(partial.candidates[0].missing, ['09R']);
  assert.equal(partial.candidates[0].reason, 'explicit-list-disagreement');
});

test('unparsed directional clause is a candidate even if another clause parses', () => {
  const fake = (text, direction) => direction === 'arr' && text.includes('LANDING RWY 18') ? ['18'] : [];
  const result = inspectReport('LANDING RWY 18. LANDING RWY 27.', 'arr', fake);
  assert.equal(result.candidates.length, 1);
  assert.deepEqual(result.candidates[0].missing, ['27']);
});

test('excludes notice text, unrelated mentions, restrictions and other report directions', () => {
  const result = inspectReport('DEPG RWY 18. IF LANDING RWY 27. RWY 36 CLSD. NOTAMS. LANDING RWY 09.', 'arr', () => []);
  assert.equal(result.candidates.length, 0);
  const qualified = inspectReport('JETS DEPART RWY 18 FOR NOISE ABATEMENT.', 'dep', parse);
  assert.deepEqual(qualified.actual.qualifiedDep, ['18']);
  assert.equal(qualified.candidates.length, 0);
});

test('deduplicates repeated reports and tracks freshness and coverage separately', () => {
  const snapshot = {
    retrieved_utc: '2026-12-03T12:00:00Z',
    configured_airports: ['KMEM', 'KORD'],
    airports: { KMEM: [{ type: 'arr', datis: 'LANDING RWY 18.', updatedAt: '2026-12-03T11:50:00Z' }] }
  };
  const later = { ...snapshot, retrieved_utc: '2026-12-03T13:00:00Z' };
  const result = audit([{ revision: 'first', snapshot }, { revision: 'second', snapshot: later }], () => []);
  assert.equal(result.uniqueReports, 1);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].occurrences, 2);
  assert.equal(result.candidates[0].currentOccurrences, 1);
  assert.equal(result.coverage[0].missingConfigured, 1);
  assert.equal(result.coverage[1].staleOrUnknown, 1);
  assert.throws(() => audit([{ revision: 'bad', snapshot: {} }], parse), /Invalid snapshot/);
});

test('fails closed when production source boundary changes', () => {
  assert.throws(() => loadParser('const parser = null;'), /boundary changed/);
});
