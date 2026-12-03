export const SCHEMA = `CREATE TABLE IF NOT EXISTS metar_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  slot INTEGER NOT NULL,
  lease_until INTEGER NOT NULL,
  last_success INTEGER,
  body TEXT NOT NULL,
  previous_body TEXT,
  widespread_streak INTEGER NOT NULL DEFAULT 0 CHECK (widespread_streak BETWEEN 0 AND 2)
)`;
const MAX_STORED_BYTES = 750_000;

export function d1Store(db) {
  return {
    async claim(slot, now, lease) {
      const row = await db.prepare(
        'UPDATE metar_state SET slot = ?, lease_until = ? WHERE id = 1 AND slot < ? AND lease_until <= ? RETURNING body'
      ).bind(slot, now + lease, slot, now).first();
      return row ? JSON.parse(row.body) : null;
    },
    async publish(slot, now, body, widespread = false) {
      if (body !== null && new TextEncoder().encode(body).byteLength > MAX_STORED_BYTES) throw new Error('D1 snapshot size limit');
      const row = await db.prepare(
        `UPDATE metar_state SET previous_body = CASE WHEN body <> new_body THEN body ELSE previous_body END,
         body = coalesce(new_body, body), last_success = ?, lease_until = 0,
         widespread_streak = CASE WHEN ? THEN min(2, widespread_streak + 1) ELSE 0 END
         FROM (SELECT ? AS new_body)
         WHERE id = 1 AND slot = ? AND lease_until > ? RETURNING id`
      ).bind(now, Number(widespread), body, slot, now).first();
      return row?.id === 1;
    },
    async read() {
      return db.prepare('SELECT body, last_success, widespread_streak FROM metar_state WHERE id = 1').first();
    },
  };
}

// The endpoint serves saved data only. It never fetches AWC or writes storage.
export async function readSnapshot(request, store, allowedOrigins) {
  const origin = request.headers.get('Origin');
  if (origin && !allowedOrigins.has(origin)) return new Response(null, { status: 403 });
  const headers = { 'Cache-Control': 'no-store', 'Vary': 'Origin', 'X-Content-Type-Options': 'nosniff' };
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  if (new URL(request.url).pathname !== '/data/metars.json') return new Response(null, { status: 404, headers });
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET' } });
  try {
    const row = await store.read();
    if (!row || typeof row.body !== 'string') return new Response(null, { status: 503, headers });
    headers['Content-Type'] = 'application/json; charset=utf-8';
    if (row.last_success != null) headers['X-Spatchin-Metar-Last-Success'] = new Date(row.last_success).toISOString();
    if (row.widespread_streak != null) headers['X-Spatchin-Metar-Stale-Streak'] = String(row.widespread_streak);
    return new Response(row.body, { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
