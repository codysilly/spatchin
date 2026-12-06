const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { pythonCommand } = require('./python-launcher.cjs');

test('accepted and deployed synthetic NMS bytes reach the root dashboard and SCAN', async (t) => {
  const fixture = [
    'from tests.test_nms_operations import offline_delivery_fixture',
    'from nms_review_server import serve_review',
    'serve_review(offline_delivery_fixture())',
  ].join('\n');
  const server = spawn(pythonCommand(), ['-B', '-c', fixture], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => server.kill());
  const output = createInterface({ input: server.stdout });
  let stderr = '';
  server.stderr.on('data', (chunk) => { stderr += chunk; });
  const [url] = await Promise.race([
    once(output, 'line'),
    once(server, 'exit').then(([code]) => { throw Error(`Offline delivery fixture exited ${code}\n${stderr}`); }),
  ]);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const origin = new URL(url).origin;
  assert.equal((await fetch(`${origin}/data/notams.json`)).status, 404);
  assert.equal((await fetch(`${url}scripts/notam/nms_operations.py`)).status, 404);
  const deployed = await (await fetch(`${url}data/notams.json`)).json();
  assert.equal(deployed.publication.stale_after_hours, 2);
  assert.equal(Object.keys(deployed.airports).length, 130);
  assert.equal(deployed.airports.KATL.completeness, 'UNKNOWN');
  assert.equal(deployed.airports.KATL.notices.length, 0);

  for (const width of [1440, 390]) {
    await t.test(`${width}px`, async () => {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();
      const external = [];
      let failed = false;
      await context.route('**/*', (route) => {
        const target = new URL(route.request().url());
        if (target.origin !== origin) {
          external.push(target.origin);
          return route.abort();
        }
        if (failed && target.pathname.endsWith('/data/notams.json')) {
          return route.fulfill({ status: 503, body: '' });
        }
        return route.continue();
      });
      try {
        await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(url);
        const summary = page.locator('#coverage-KMEM');
        await summary.locator('.notam-meta').filter({hasText:'RETRIEVED 1303Z'}).waitFor();
        const header=summary.locator('summary');
        assert.equal(await header.locator('.notam-stale').innerText(),'STALE');
        assert.equal(await header.locator('.notam-meta').innerText(),'STALE RETRIEVED 1303Z');
        assert.doesNotMatch(await header.innerText(),/Coverage UNKNOWN|CURRENT|ACQUISITION INTERRUPTED/);
        assert.match(await header.locator('.notam-warning').innerText(),/NOTAM data incomplete/);
        assert.equal(await summary.locator('.notam-metadata').isVisible(), false);
        const staleBox=await header.locator('.notam-stale').boundingBox();
        const metaBox=await header.locator('.notam-meta').boundingBox();
        assert.ok(staleBox&&metaBox&&staleBox.x>=metaBox.x-1&&staleBox.x+staleBox.width<metaBox.x+metaBox.width);
        assert.ok(staleBox.y>=metaBox.y-2&&staleBox.y+staleBox.height<=metaBox.y+metaBox.height+2);
        await summary.locator('summary').click();
        await summary.getByText('Retrieved: 2026-01-02 13:03 UTC', { exact: true }).waitFor();
        assert.match(await summary.innerText(), /Retrieved: 2026-01-02 13:03 UTC/);
        assert.doesNotMatch(await summary.innerText(), /Coverage UNKNOWN|completeness and operational applicability/i);
        assert.equal(await summary.locator('.collection-warning').count(),0);
        const sources=page.locator('.sources');
        assert.doesNotMatch(await sources.textContent(),/Coverage UNKNOWN|Completeness and operational applicability are not verified/i);
        assert.doesNotMatch(await summary.innerText(), /Source: NMS-API snapshot|Freshness: STALE|snapshot references only|notices lack displayable LOCAL_FORMAT text/);assert.equal(await summary.locator('.local-unavailable').count(),0);
        const text = 'SYNTHETIC RWY 18L lighting report\r\nSECOND ORIGINAL LINE\rTHIRD';
        assert.ok((await summary.locator('.reader-raw').allTextContents()).includes(text));
        await page.locator('#runway-toggle-MEM').click();
        await page.locator('[data-reader-open="KMEM-18L"]').click();
        assert.ok((await page.locator('#reader-KMEM-18L .reader-raw').allTextContents()).includes(text));
        assert.ok(!(await page.locator('#reader-KMEM-36R .reader-raw').allTextContents()).includes(text));
        await page.locator('#scan-toggle').click();
        await page.locator('#scan-terms').fill('SECOND ORIGINAL LINE');
        await page.locator('.reader-raw mark').first().waitFor({ state: 'attached' });
        failed = true;
        await page.locator('[data-notam-reload="MEM"]').click();
        await summary.getByText('Showing retained snapshot after reader error.').waitFor();
        assert.equal(await summary.locator('details').getAttribute('open'), '');
        assert.equal(await page.locator('#reader-KMEM-18L').getAttribute('hidden'), null);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.deepEqual(external, []);
      } finally {
        await context.close();
      }
    });
  }
});
