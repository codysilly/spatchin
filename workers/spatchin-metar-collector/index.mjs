import { collectSlot, rejectionReason } from './collector.mjs';
import { d1Store, readSnapshot } from './storage.mjs';
import { STATION_IDS } from './stations.mjs';

const stations = new Set(STATION_IDS);
const origins = new Set(['https://www.spatchin.com']);

async function validateRuntime(scheduledTime, db, clock) {
  const row = await d1Store(db).read();
  if (!row?.body) throw new Error('METAR seed required');
  const saved = JSON.parse(row.body);
  const sample = saved.metars.slice();
  for (let i = 0; i < sample.length; i += 10) {
    const report = sample[i];
    sample[i] = { ...report, obsTime: scheduledTime / 1000, rawOb: report.icaoId + ' SYNTHETIC' };
  }
  const store = { claim: async () => saved, publish: async () => true };
  const result = await collectSlot({
    scheduledTime, stations, store, clock, fetcher: async () => Response.json(sample),
  });
  if (result.status !== 'success' || result.stations !== stations.size) {
    throw new Error('METAR runtime validation failed (' + result.status + ')');
  }
  return result;
}

// Deliberately fail closed unless the operator explicitly activates each path.
// No public write/seed/debug endpoint. Do not enable collection while the
// legacy dispatcher or an in-flight legacy collector is active.
export function makeWorker({ fetcher = (...args) => fetch(...args), clock = Date.now, logger = console } = {}) {
  return {
    async fetch(request, env) {
      if (env.METAR_READ_ENABLED !== 'true' || !env.DB) return new Response(null, { status: 503 });
      return readSnapshot(request, d1Store(env.DB), origins);
    },
    async scheduled(event, env) {
      if (env.METAR_VALIDATE_ENABLED === 'true' && env.METAR_COLLECT_ENABLED !== 'true' && env.DB) {
        const result = await validateRuntime(event.scheduledTime, env.DB, clock);
        logger.info({ event: 'metar_runtime_validation', ...result });
        return;
      }
      if (env.METAR_COLLECT_ENABLED !== 'true' || !env.DB) {
        logger.info({ event: 'metar_collection', status: 'disabled' });
        return;
      }
      const diagnostics = [];
      try {
        const result = await collectSlot({
          scheduledTime: event.scheduledTime, stations, store: d1Store(env.DB), fetcher, clock,
          log: row => diagnostics.push(row),
        });
        logger.info({ event: 'metar_collection', scheduledTime: event.scheduledTime, ...result, diagnostics });
        if (result.status === 'failed' || result.status === 'superseded') throw new Error('METAR collection failed');
      } catch {
        logger.error({ event: 'metar_collection_failure', scheduledTime: event.scheduledTime });
        throw new Error('METAR collection failed');
      }
    },
  };
}

// Generate a seed from an already-published snapshot in an offline operator
// process. SQL can only insert into an empty initialized table, never replace
// an existing generation. Do not embed snapshots in Worker source.
export function seedSql(snapshot, now = Date.now()) {
  if (!Array.isArray(snapshot?.metars) || snapshot.metars.length !== stations.size ||
      snapshot.metars.some(m => rejectionReason(m, stations, now, false)) ||
      new Set(snapshot.metars.map(m => m.icaoId)).size !== stations.size ||
      typeof snapshot.updated_utc !== 'string' || !Number.isFinite(Date.parse(snapshot.updated_utc)) ||
      Date.parse(snapshot.updated_utc) > now + 300000 ||
      typeof snapshot.source !== 'string' || !snapshot.source.startsWith('https://aviationweather.gov/api/data/metar?')) {
    throw new Error('Invalid initial snapshot');
  }
  const body = JSON.stringify(snapshot);
  const sql = "INSERT INTO metar_state (id, slot, lease_until, last_success, body, previous_body) VALUES (1, 0, 0, NULL, '" + body.replaceAll("'", "''") + "', NULL);";
  if (new TextEncoder().encode(sql).byteLength > 100_000) throw new Error('Seed exceeds D1 SQL statement limit');
  return sql;
}

export default makeWorker();
