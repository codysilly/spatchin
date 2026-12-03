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

function indexSaved(previous, stations, now) {
  if (!Array.isArray(previous?.metars)) throw new Error('Invalid saved snapshot');
  const saved = new Map();
  for (const m of previous.metars) {
    if (rejectionReason(m, stations, now, false) || saved.has(m.icaoId)) throw new Error('Invalid saved snapshot');
    saved.set(m.icaoId, m);
  }
  return saved;
}

// Match the existing collector: latest valid candidate per station, retain a
// saved report if the batch is missing, rejected or older; accept corrections.
export function mergeObservations(previous, payload, stations, now, source) {
  return mergeSaved(previous, indexSaved(previous, stations, now), payload, stations, now, source);
}

function mergeSaved(previous, saved, payload, stations, now, source) {
  if (!Array.isArray(payload)) throw new Error('Invalid response');
  const latest = new Map(), details = new Map();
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
  const diagnostics = [], metars = [];
  let unchanged = true, stale = 0;
  for (const code of [...stations].sort()) {
    const old = saved.get(code), incoming = latest.get(code), d = details.get(code) ?? { candidates: 0, rejected: {} };
    const oldTime = old && observationTime(old), incomingTime = incoming && observationTime(incoming);
    let reason;
    if (!incoming) reason = d.candidates ? 'rejected_upstream' : 'missing_upstream';
    else if (old && incomingTime < oldTime) reason = 'older_upstream';
    else if (old && sameRecord(old, incoming)) reason = 'unchanged_upstream';
    else unchanged = false;
    if (reason) {
      const savedTime = old ? new Date(oldTime).toISOString() : null;
      diagnostics.push({ code, reason, saved_obs: savedTime,
        upstream_obs: incomingTime === oldTime ? savedTime : incoming ? new Date(incomingTime).toISOString() : null, ...d });
    }
    const chosen = reason ? old : incoming;
    if (chosen) {
      metars.push(chosen);
      if (now - (reason ? oldTime : incomingTime) > 90 * 60_000) stale++;
    }
  }
  return { snapshot: unchanged ? previous : { updated_utc: new Date(now).toISOString(), source, metars }, diagnostics, unchanged, stale };
}

function sameRecord(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(b, key) || !sameRecord(a[key], b[key])) return false;
  }
  return true;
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
    const saved = indexSaved(previous, stations, clock());
    if (!saved.size) throw new Error('Empty saved snapshot');
    const response = await fetcher(source, {
      headers: { Accept: 'application/json', 'User-Agent': 'SpatchinDashboard/0.9 (Cloudflare)' },
      // Workers does not support redirect: 'error' at the current compatibility date.
      // Manual mode leaves redirects as non-success responses without following them.
      signal: AbortSignal.timeout(FETCH_MS), redirect: 'manual',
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
    const result = mergeSaved(previous, saved, JSON.parse(body), stations, acceptedAt, source);
    const { stale, unchanged, snapshot } = result;
    const serialized = unchanged ? null : JSON.stringify(snapshot);
    const widespread = stale >= 2 && 2 * stale >= snapshot.metars.length;
    const published = await store.publish(slot, clock(), serialized, widespread);
    if (!published) return { status: 'superseded' };
    for (const row of result.diagnostics) log(row);
    return { status: 'success', unchanged, stale, stations: snapshot.metars.length };
  } catch {
    // No additional provider request; keep the previous snapshot.
    return { status: 'failed' };
  }
}
