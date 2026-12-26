'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { pythonCommand } = require('./python-launcher.cjs');

const fixture = `
import asyncio
import secrets
import sys
import tempfile
from pathlib import Path
from scripts.atis_stream import publication
from scripts.atis_stream.loopback import RealClock
from scripts.atis_stream.static_read import StaticFiles
from scripts.atis_stream.store import Store

async def serve(folder):
    with Store(Path(folder, 'reports.sqlite'), ('KMEM',), create=True) as store:
        key = secrets.token_bytes(32)
        body = publication.snapshot(store, 1, RealClock().now)
        publication.Publication(folder, key).install(body, publication.authenticate(key, body))
    async with await StaticFiles(folder).listen() as server:
        print(server.sockets[0].getsockname()[1], flush=True)
        await asyncio.to_thread(sys.stdin.readline)

with tempfile.TemporaryDirectory() as folder:
    asyncio.run(serve(folder))
`;

test('synthetic ATIS static generation verifies after Chromium decodes gzip', async (t) => {
  const server = spawn(pythonCommand(), ['-B', '-c', fixture], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const stopped = once(server, 'exit');
  t.after(async () => {
    server.stdin.end();
    const timeout = setTimeout(() => server.kill(), 5000);
    try {
      await stopped;
    } finally {
      clearTimeout(timeout);
    }
  });
  const lines = createInterface({ input: server.stdout });
  const port = await Promise.race([once(lines, 'line').then(([line]) => Number(line)), stopped]);
  assert.ok(Number.isInteger(port) && port > 0, 'loopback static server started');
  const base = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === base ? route.continue() : route.abort(),
    );
    const page = await context.newPage();
    await page.goto(`${base}/head.json`);
    const result = await page.evaluate(async () => {
      const headResponse = await fetch('/head.json');
      const head = await headResponse.json();
      const response = await fetch(`/${head.asset}`);
      const body = await response.arrayBuffer();
      const value = JSON.parse(new TextDecoder().decode(body));
      const digest = await crypto.subtle.digest('SHA-256', body);
      const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
      const unchanged = await fetch('/head.json', {
        headers: { 'If-None-Match': headResponse.headers.get('ETag') },
      });
      return {
        valid: head.asset === `${hex}.json.gz` && head.bytes === body.byteLength,
        generation: value.generation,
        coverage: value.stations.KMEM.coverage,
        encoding: response.headers.get('Content-Encoding'),
        cache: response.headers.get('Cache-Control'),
        unchanged: unchanged.status,
      };
    });
    assert.deepEqual(result, {
      valid: true,
      generation: 1,
      coverage: 'unknown',
      encoding: 'gzip',
      cache: 'public, max-age=31536000, immutable',
      unchanged: 304,
    });
  } finally {
    await browser.close();
  }
});
