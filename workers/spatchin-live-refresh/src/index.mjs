import { AirportMetadata } from '../../../airport-catalog.js';

const stations = new Set(Object.values(AirportMetadata).map(a => a.icao));
const path = '/api/live-refresh';
const origin = 'https://www.spatchin.com';
const minute = 60_000;
const day = 24 * 60 * minute;
// Shared across all stations and both products. Count attempts, not successes.
const dailyLimit = 240;
const minuteLimit = 10;
function reply(status, data) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
function input(request) {
  const url = new URL(request.url);
  const product = url.searchParams.get('product'), station = url.searchParams.get('station');
  return url.pathname === path && request.method === 'POST' &&
    request.headers.get('Origin') === origin &&
    ['metar', 'taf'].includes(product) && stations.has(station) &&
    [...url.searchParams.keys()].length === 2 ? { product, station } : null;
}
function epoch(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value * 1000 : NaN;
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const s = value.trim();
  return Date.parse(/(?:Z|[+-][0-9]{2}:?[0-9]{2})$/i.test(s) ? s : s + 'Z');
}
export function selectReport(product, station, records, now) {
  if (!Array.isArray(records)) return null;
  const time = item => epoch(product === 'metar' ? item.obsTime ?? item.reportTime : item.issueTime);
  return records.filter(item => {
    if (!item || item.icaoId !== station) return false;
    const observed = time(item), raw = product === 'metar' ? item.rawOb : item.rawTAF;
    if (typeof raw !== 'string' || !raw.trim() || !Number.isFinite(observed) ||
        observed > now + 5 * minute || observed < now - 7 * day) return false;
    if (product === 'metar') {
      return item.wspd == null || (typeof item.wspd === 'number' && Number.isFinite(item.wspd) && item.wspd >= 0);
    }
    const start = epoch(item.validTimeFrom), end = epoch(item.validTimeTo);
    return Number.isFinite(start) && Number.isFinite(end) && end - start >= 60 * minute &&
      end - start <= 72 * 60 * minute && observed <= end;
  }).sort((a,b) => time(b) - time(a) || (b.fcsts?.length || 0) - (a.fcsts?.length || 0))[0] || null;
}
async function readBounded(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing body');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0, text = '';
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 256 * 1024) throw new Error('Response too large');
      text += decoder.decode(value, {stream:true});
    }
    return JSON.parse(text + decoder.decode());
  } finally { await reader.cancel().catch(() => {}); }
}
export function createGate(storage, fetcher = fetch, clock = Date.now) {
  let queue = Promise.resolve();
  const inFlight = new Map();
  async function reserve(key) {
    const now = clock(), stored = await storage.get('attempts');
    if (stored !== undefined && (!Array.isArray(stored) || stored.some(a => !a || typeof a.key !== 'string' || !Number.isFinite(a.at) || a.at > now))) {
      throw new Error('Invalid attempt ledger');
    }
    const attempts = (stored || []).filter(a => a.at > now - day);
    if (attempts.length >= dailyLimit ||
        attempts.filter(a => a.at > now - minute).length >= minuteLimit ||
        attempts.some(a => a.key === key && a.at > now - minute)) return false;
    attempts.push({key, at:now});
    await storage.put('attempts', attempts);
    return true;
  }
  async function retrieve(product, station, key) {
    try {
      const reservation = queue.then(() => reserve(key));
      queue = reservation.catch(() => {});
      if (!await reservation) return {status:429, data:{error:'cooldown'}};
      const url = new URL('https://aviationweather.gov/api/data/' + product);
      url.searchParams.set('ids', station);
      url.searchParams.set('format', 'json');
      const response = await fetcher(url.toString(), {
        headers:{Accept:'application/json','User-Agent':'SpatchinDashboard/0.9 (manual refresh)'},
        redirect:'error', signal:AbortSignal.timeout(10_000),
      });
      if (response.status === 204) return {status:404,data:{error:'no report'}};
      if (!response.ok) return {status:502,data:{error:'provider unavailable'}};
      const report = selectReport(product, station, await readBounded(response), clock());
      if (!report) return {status:404,data:{error:'no valid report'}};
      return {status:200,data:{product,station,report}};
    } catch { return {status:502,data:{error:'refresh unavailable'}}; }
  }
  return async function request(product, station) {
    if (!['metar','taf'].includes(product) || !stations.has(station)) return {status:400,data:{error:'invalid request'}};
    const key = product + ':' + station;
    if (inFlight.has(key)) return inFlight.get(key);
    const pending = retrieve(product, station, key);
    inFlight.set(key, pending);
    try { return await pending; } finally { inFlight.delete(key); }
  };
}
export class RefreshGate {
  constructor(ctx) { this.request = createGate(ctx.storage); }
  async fetch(request) {
    const args = input(request);
    if (!args) return reply(400,{error:'invalid request'});
    const result = await this.request(args.product,args.station);
    return reply(result.status,result.data);
  }
}
export default {
  async fetch(request, env) {
    const args = input(request);
    if (!args) return reply(400,{error:'invalid request'});
    return env.REFRESH_GATE.get(env.REFRESH_GATE.idFromName('global')).fetch(request);
  }
};
