export const SLOT_MS = 120_000;
export const LEASE_MS = 90_000;
export const FETCH_MS = 35_000;
export const MAX_BODY_BYTES = 1_500_000;

export function stationSet(registry, codes) {
  const entries = registry?.airports;
  if (!Array.isArray(entries) || entries.length !== 130 ||
      !Array.isArray(codes) || codes.length !== 130 ||
      new Set(codes).size !== 130 || codes.some(c => !/^[A-Z]{3}$/.test(c))) {
    throw new Error('Invalid C070 registry');
  }
  const iata = new Set(), icao = new Set();
  for (const row of entries) {
    if (typeof row?.iata !== 'string' || !codes.includes(row.iata) ||
        typeof row.icao !== 'string' || !/^[A-Z0-9]{4}$/.test(row.icao) ||
        typeof row.name !== 'string' || !row.name.trim() ||
        iata.has(row.iata) || icao.has(row.icao)) throw new Error('Invalid C070 entry');
    iata.add(row.iata);
    icao.add(row.icao);
  }
  return icao;
}

export function observationTime(item) {
  const v = Object.hasOwn(item, 'obsTime') ? item.obsTime : item.reportTime;
  if (typeof v === 'number' && Number.isFinite(v) && Math.abs(v * 1000) <= 8.64e15) return v * 1000;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v)) {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return NaN;
}

export function rejectionReason(item, stations, now, enforceFreshness = true) {
  if (!item || typeof item !== 'object' || !stations.has(item.icaoId)) return 'unrecognized_airport';
  if (typeof item.rawOb !== 'string' || !item.rawOb.trim()) return 'missing_raw_observation';
  const t = observationTime(item);
  if (!Number.isFinite(t)) return 'invalid_observation_time';
  if (item.wspd != null) {
    const s = item.wspd;
    if ((typeof s !== 'number' && typeof s !== 'string') ||
        (typeof s === 'string' && (!s.trim() || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(s.trim()))) ||
        !Number.isFinite(Number(s))) return 'invalid_wind_speed';
    if (Number(s) < 0) return 'negative_wind_speed';
  }
  if (t > now + 300_000) return 'future_observation';
  if (enforceFreshness && t <= now - 7 * 86400_000) return 'outside_7_day_window';
  return null;
}

// Match the existing collector: latest valid candidate per station, retain a
// saved report if the batch is missing, rejected or older; accept corrections.
export function mergeObservations(previous, payload, stations, now, source) {
  if (!Array.isArray(previous?.metars) || !Array.isArray(payload)) throw new Error('Invalid snapshot or response');
  const saved = new Map(), latest = new Map(), details = new Map();
  for (const m of previous.metars) {
    if (rejectionReason(m, stations, now, false) || saved.has(m.icaoId)) throw new Error('Invalid saved snapshot');
    saved.set(m.icaoId, m);
  }
  for (const m of payload) {
    if (!m || !stations.has(m.icaoId)) continue;
    const d = details.get(m.icaoId) ?? { candidates: 0, rejected: {} };
    d.candidates++;
    const reason = rejectionReason(m, stations, now);
    if (reason) d.rejected[reason] = (d.rejected[reason] ?? 0) + 1;
    else if (!latest.has(m.icaoId) || observationTime(m) > observationTime(latest.get(m.icaoId))) latest.set(m.icaoId, m);
    details.set(m.icaoId, d);
  }
  if (!latest.size) throw new Error('No valid requested METARs');
  const diagnostics = [], merged = new Map(saved);
  for (const code of [...stations].sort()) {
    const old = saved.get(code), incoming = latest.get(code), d = details.get(code) ?? { candidates: 0, rejected: {} };
    let reason;
    if (!incoming) reason = d.candidates ? 'rejected_upstream' : 'missing_upstream';
    else if (old && observationTime(incoming) < observationTime(old)) reason = 'older_upstream';
    else if (old && sameRecord(old, incoming)) reason = 'unchanged_upstream';
    else merged.set(code, incoming);
    if (reason) diagnostics.push({ code, reason, saved_obs: old ? new Date(observationTime(old)).toISOString() : null,
      upstream_obs: incoming ? new Date(observationTime(incoming)).toISOString() : null, ...d });
  }
  const metars = [...merged.keys()].sort().map(k => merged.get(k));
  const unchanged = metars.length === saved.size && [...merged].every(([code, record]) => record === saved.get(code));
  return { snapshot: unchanged ? previous : { updated_utc: new Date(now).toISOString(), source, metars }, diagnostics, unchanged };
}

function sameRecord(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const ak = Object.keys(a), bk = Object.keys(b);
  return ak.length === bk.length && ak.every(k => Object.hasOwn(b, k) && sameRecord(a[k], b[k]));
}

export function awcUrl(stations) {
  return 'https://aviationweather.gov/api/data/metar?ids=' + [...stations].sort().join(',') + '&format=json';
}

// Caller supplies an atomic durable store; reserve before network I/O.
// A reservation is never refunded, including failed/uncertain attempts.
export async function collectSlot({ scheduledTime, stations, store, fetcher, clock = Date.now, log = () => {} }) {
  const now = clock();
  if (!Number.isSafeInteger(scheduledTime) || scheduledTime <= 0 ||
      now < scheduledTime || now - scheduledTime > 30_000) return { status: 'outside_slot' };
  // Cloudflare may schedule execution partway through a UTC cron slot.
  const slot = scheduledTime - scheduledTime % SLOT_MS;
  const previous = await store.claim(slot, now, LEASE_MS);
  if (!previous) return { status: 'not_claimed' };
  const source = awcUrl(stations);
  try {
    // Validate the saved snapshot before contacting AWC.
    if (!Array.isArray(previous.metars) || !previous.metars.length ||
        previous.metars.some(m => rejectionReason(m, stations, clock(), false)) ||
        new Set(previous.metars.map(m => m.icaoId)).size !== previous.metars.length) throw new Error('Invalid saved snapshot');
    const response = await fetcher(source, {
      headers: { Accept: 'application/json', 'User-Agent': 'SpatchinDashboard/0.9 (Cloudflare)' },
      signal: AbortSignal.timeout(FETCH_MS), redirect: 'error',
    });
    if (!response.ok) throw new Error('AWC HTTP failure');
    const reader = response.body?.getReader();
    if (!reader) throw new Error('AWC body missing');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0, body = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY_BYTES) throw new Error('AWC body too large');
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally { reader.releaseLock(); }
    const acceptedAt = clock();
    if (acceptedAt >= now + LEASE_MS) throw new Error('Collection lease expired');
    const result = mergeObservations(previous, JSON.parse(body), stations, acceptedAt, source);
    const serialized = JSON.stringify(result.snapshot);
    if (new TextEncoder().encode(serialized).byteLength > MAX_BODY_BYTES) throw new Error('Snapshot too large');
    const stale = result.snapshot.metars.filter(m => acceptedAt - observationTime(m) > 90 * 60_000).length;
    const widespread = stale >= 2 && 2 * stale >= result.snapshot.metars.length;
    const published = await store.publish(slot, clock(), serialized, widespread);
    if (!published) return { status: 'superseded' };
    for (const row of result.diagnostics) log(row);
    return { status: 'success', unchanged: result.unchanged, stale, stations: result.snapshot.metars.length };
  } catch {
    // No additional provider request; keep the previous snapshot.
    return { status: 'failed' };
  }
}
