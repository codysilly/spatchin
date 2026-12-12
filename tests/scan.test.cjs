const {installDashboardProbe}=require('./dashboard-module-support.cjs');
// Run: node --test tests/scan.test.cjs (Playwright + installed Chromium required).
const {test, before, after, beforeEach, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {pythonCommand} = require('./python-launcher.cjs');
const {mkdtempSync,readFileSync} = require('node:fs');
const diagramIndex=JSON.parse(readFileSync('data/airport-diagrams.json','utf8'));
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {chromium} = require('playwright');
const screenshots = mkdtempSync(join(tmpdir(), 'spatchin-scan-'));
let browser, server, context, page, errors, external;
const url = 'http://127.0.0.1:8766';
before(async () => {
  server = spawn(pythonCommand(), ['-B', '-m', 'http.server', '8766', '--bind', '127.0.0.1', '--directory', process.cwd()], {stdio:'ignore'});
  for (let i=0;i<50;i++) {try {if ((await fetch(url)).ok) break;} catch {} await new Promise(r=>setTimeout(r,100));}
  browser = await chromium.launch({...(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {}), headless:true});
});
after(async () => {await browser?.close(); server?.kill();});
beforeEach(async () => {
  context = await browser.newContext({viewport:{width:1440,height:1000}});
  page = await context.newPage(); errors=[]; external=[];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === url) return route.continue();
    if (route.request().url() === 'https://fonts.googleapis.com/css2?family=Inconsolata:wght@400;700&family=Overpass:wght@400;600;700;800&display=swap') return route.fulfill({status:200,contentType:'text/css',body:''});
    external.push(route.request().url());return route.abort();
  });
  page.on('pageerror',e=>errors.push(e.message));
  // Stable, synthetic weather responses: do not depend on changing published observations.
  const stamp = new Date().toISOString();
  const stations = ['KORD','KLAX','KJFK','KMEM','KATL'];
  await context.route('**/data/metars.json?*',route=>route.fulfill({json:{
    updated_utc:stamp,metars:stations.map(icaoId=>({
      icaoId,obsTime:Math.floor(Date.parse(stamp)/1000),wdir:180,wspd:12,wgst:20,fltCat:'VFR',
      rawOb:icaoId+' SYNTHETIC SCAN TEST 18012G20KT'
    }))
  }}));
  await context.route('**/data/atis.json?*',route=>route.fulfill({json:{
    retrieved_utc:stamp,configured_airports:stations,
    airports:{KORD:[{airport:'KORD',type:'combined',code:'A',time:'1200',updatedAt:stamp,
      datis:'SYNTHETIC ORD ATIS. ARR EXP RWY 04L. DEPS EXP RWYS 04R.'}]}
  }}));
  await context.route('**/data/notams.json',route=>route.fulfill({json:{
    retrieved_utc:stamp,airports:Object.fromEntries(stations.map(code=>[code,{completeness:'UNKNOWN',notices:[]}]))
  }}));
  // Forecast behavior has its own browser suite; keep this suite independent of live forecast ages.
  await context.route('**/data/tafs.json?*',route=>route.fulfill({json:{updated_utc:stamp,tafs:[]}}));
  await installDashboardProbe(page,url);await page.goto(url+'/dashboard/');await page.waitForFunction(()=>typeof render==='function');
  // Exercise existing aviation fixtures as a saved selection, independent of defaults.
  await page.evaluate(()=>localStorage.setItem('spatchin-airports',JSON.stringify(['ORD','LAX','JFK'])));
  await page.reload();await page.waitForFunction(()=>typeof render==='function');
  await page.waitForFunction(()=>document.querySelectorAll('.rw-table > tbody > tr.runway-row').length===32 &&
    document.querySelectorAll('.airport .category-vfr').length===3 &&
    [...document.querySelectorAll('.airport .metar-raw')].length===3 &&
    [...document.querySelectorAll('.airport .metar-raw')].every(el=>el.textContent.includes('SYNTHETIC SCAN TEST')) &&
    document.querySelectorAll('.airport .metar-status').length===0 &&
    document.querySelector('.rw-table td[title]')?.title.startsWith('Approximate magnetic runway heading') &&
    document.querySelector('[data-airport="ORD"] .atis-raw'));
  await page.waitForLoadState('networkidle');
});
afterEach(async()=>{await context.close();assert.deepEqual(errors,[]);assert.deepEqual(external,[],'No external requests');});
async function search(value) {
  if (await page.locator('#scan-panel').isHidden()) await page.locator('#scan-toggle').click();
  await page.locator('#scan-terms').fill(value);
}
async function fixture(html) {await page.evaluate(html=>{const el=document.createElement('section');el.id='fixture';el.innerHTML=html;document.querySelector('main').append(el);},html);}
async function count(n, selector='#fixture mark') {await page.waitForFunction(([s,n])=>document.querySelectorAll(s).length===n,[selector,n]);}
const defaultColors = ['rgb(0, 0, 0)', 'rgb(255, 0, 0)'];
const paintedColors = locator => locator.evaluate(el => [el.style.color, el.style.backgroundColor]);
const marks = () => page.locator('.scan-color-row');
const markColor = (index, field) => marks().nth(index).locator(`[data-color-field="${field}"]`);
const savedScan = () => page.evaluate(() => JSON.parse(localStorage.getItem('spatchin-scan-v1')));

test('fresh storage uses MEM only without writing preferences or changing SCAN',async()=>{
  // Explicit offline fixture: this case has no MEM observation, regardless of published data.
  await page.route('**/data/metars.json?*',route=>route.fulfill({
    json:{updated_utc:new Date().toISOString(),metars:[]},
  }));
  await page.evaluate(()=>{
    localStorage.removeItem('spatchin-airports');
    localStorage.removeItem('niltsi-airports');
    const scan = JSON.parse(localStorage.getItem('spatchin-scan-v1'));
    scan.keywords = 'MEM';
    scan.marks[0].term = 'MEM';
    localStorage.setItem('spatchin-scan-v1', JSON.stringify(scan));
  });
  const scan = await savedScan();
  await page.reload();await page.waitForFunction(()=>typeof render==='function');
  await page.waitForFunction(()=>!loading && metars.MEM?.error==='No valid METAR returned');
  assert.deepEqual(await page.locator('.icao').allTextContents(),['MEM']);
  assert.equal(await page.locator('[data-airport="MEM"] .metar-panel a.report-source').getAttribute('href'),'https://aviationweather.gov/data/metar/?ids=KMEM');
  assert.equal(await page.locator('.metar-status').textContent(),'METAR UNAVAILABLE');
  await page.waitForFunction(()=>document.querySelectorAll('.rw-table > tbody > tr.runway-row').length===8);
  // SCAN must preserve the published magnetic runway headings and provenance.
  await page.waitForFunction(()=>document.querySelector('[data-airport="MEM"] .rw-table td[title]')?.title.startsWith('Approximate magnetic runway heading'));
  assert.ok((await page.locator('[data-airport="MEM"] .rw-table > tbody > tr.runway-row td:first-child').evaluateAll(cells=>cells.map(cell=>cell.title))).every(title=>title.startsWith('Approximate magnetic runway heading:')));
  assert.deepEqual(await page.locator('.rw-table > tbody > tr.runway-row td:first-child').allTextContents(),['09','18C','18L','18R','27','36C','36L','36R']);
  assert.deepEqual(await page.locator('.rw-table > tbody > tr.runway-row > td:nth-child(2), .rw-table > tbody > tr.runway-row > td:nth-child(3)').allTextContents(),Array(16).fill('—'));
  const chart=page.locator('[data-airport="MEM"] .airport-diagram a');
  const start=Date.parse(diagramIndex.effective_from_utc),end=Date.parse(diagramIndex.effective_to_utc);
  const expected=Date.now()>=start&&Date.now()<end?'https://aeronav.faa.gov/d-tpp/'+diagramIndex.cycle+'/'+diagramIndex.airports.MEM.pdf_name:'https://www.faa.gov/air_traffic/flight_info/aeronav/digital_products/dtpp/search/?ident=KMEM';
  await page.waitForFunction(expected=>document.querySelector('[data-airport="MEM"] .airport-diagram a')?.href===expected,expected);
  assert.equal(await chart.getAttribute('href'),expected);
  assert.equal(await page.evaluate(()=>localStorage.getItem('spatchin-airports')),null);
  assert.equal(await page.evaluate(()=>localStorage.getItem('niltsi-airports')),null);
  assert.deepEqual(await savedScan(), scan);
  assert.equal(await page.locator('#scan-panel').isHidden(), true);
});

test('KMEM observation loads through refresh and renders on the MEM card',async()=>{
  const observed = Math.floor(Date.now()/1000);
  const raw = 'SPECI KMEM OFFLINE TEST OBSERVATION';
  const displayed='METAR SPECI OFFLINE TEST OBSERVATION';
  let requests = 0, fail = false;
  // Test-only response: never written to published data or obtained from a provider.
  await page.route('**/data/metars.json?*',route=>{
    requests++;
    if(fail)return route.fulfill({status:503,body:'offline refresh failure'});
    return route.fulfill({json:{updated_utc:new Date().toISOString(),metars:[
      {icaoId:'KMEM',obsTime:observed,wdir:180,wspd:12,wgst:20,rawOb:raw},
      {icaoId:'KORD',obsTime:observed,wdir:90,wspd:3,rawOb:'ORD TEST'},
    ]}});
  });
  await page.evaluate(()=>{
    localStorage.removeItem('spatchin-airports');
    localStorage.removeItem('niltsi-airports');
  });
  await page.reload();await page.waitForFunction(()=>typeof render==='function');
  const card=page.locator('.airport');
  await page.waitForFunction(()=>windLabel(metars.MEM?.wind)==='180° / 12G20KT');
  assert.ok(requests>0,'Startup refresh fetched same-origin METAR JSON');
  assert.equal(await card.count(),1);
  assert.equal(await card.locator('.icao').textContent(),'MEM');
  assert.equal(await card.locator('.name').textContent(),'FREDERICK W SMITH INTL/MEMPHIS');
  assert.equal(await card.locator('.metar-status').count(),0);
  assert.match(await card.locator('.metar-raw').textContent(),/SPECI OFFLINE TEST OBSERVATION/);
  assert.equal(await card.locator('.metar-panel a.report-source').getAttribute('href'),
    'https://aviationweather.gov/data/metar/?ids=KMEM');
  assert.equal(await card.locator('.metar-raw a.report-source').textContent(),'METAR');
  if(await card.locator('[data-airport-collapse]').getAttribute('aria-expanded')==='true')await card.locator('[data-airport-collapse]').click();
  assert.equal(await card.locator('.airport-content').isHidden(),true);
  await search('SPECI OFFLINE TEST');
  assert.equal(await page.locator('#scan-count').textContent(),'0 / 1 matches');
  await page.locator('#scan-next').click();
  assert.equal((await card.locator('.metar-raw mark.scan-current').allTextContents()).join(''),'SPECI OFFLINE TEST');
  assert.equal(await card.locator('[data-airport-collapse]').getAttribute('aria-expanded'),'true');
  assert.equal(await card.locator('.airport-content').isVisible(),true);
  assert.equal(await card.locator('.metar-raw').textContent(),displayed);
  assert.equal(await page.evaluate(()=>metars.MEM.raw),raw,'source raw METAR is unchanged');
  await search('');
  assert.equal(await card.locator('.metar-raw a.report-source').textContent(),'METAR');
  fail=true;await page.evaluate(()=>refresh());assert.equal(await card.locator('.metar-status').count(),0);assert.equal(await card.locator('.metar-raw').textContent(),displayed);assert.match(await card.locator('.metar-retained').textContent(),/refresh failed.*retained/i);
  await page.route('**/data/atis.json?*',route=>route.fulfill({json:{retrieved_utc:new Date().toISOString(),configured_airports:['KMEM'],airports:{}}}));
  await page.evaluate(()=>refreshAtis());
  assert.equal(await card.locator('.atis-provider').textContent(),'UNAVAILABLE');
  assert.doesNotMatch(await card.locator('.atis-full').textContent(),/Configured airport; no usable ATIS report in this snapshot\./);assert.equal(await card.locator('.atis-top h3 a').textContent(),'ATIS');assert.equal(await card.locator('.atis-full a').count(),0);
  assert.equal(await card.locator('.atis-raw').count(),0);
  assert.equal(await page.evaluate(()=>localStorage.getItem('spatchin-airports')),null);
});

test('literal matching, case toggle, whitespace, duplicates and overlap priority',async()=>{
  await fixture('<p>Alpha alpha ALPHA a+b aab runway</p>');
  await search(' Alpha, alpha, a+b, run, runway, ,');await count(5);
  assert.deepEqual(await page.locator('#fixture mark').allTextContents(),['Alpha','alpha','ALPHA','a+b','runway']);
  await page.locator('#scan-case').check();await count(4);
  assert.deepEqual(await page.locator('#fixture mark').allTextContents(),['Alpha','alpha','a+b','runway']);
});
test('default colors, saved keywords/preferences, master switch',async()=>{
  await fixture('<p>Alpha Bravo</p>');await search('Alpha, Bravo');await count(2);
  assert.deepEqual(await paintedColors(page.locator('#fixture mark').first()), defaultColors);
  assert.deepEqual(await paintedColors(page.locator('#fixture mark').last()), defaultColors);
  await page.locator('#scan-case').check();await page.reload();await page.waitForFunction(()=>typeof render==='function');
  assert.equal(await page.locator('#scan-terms').inputValue(),'Alpha, Bravo');assert.equal(await page.locator('#scan-case').isChecked(),true);
  assert.deepEqual(await paintedColors(page.locator('.scan-chip').first()), defaultColors);
  assert.deepEqual(await paintedColors(page.locator('.scan-chip').last()), defaultColors);
  await page.locator('#scan-enabled').uncheck();await count(0,'mark[data-scan-match]');
  await page.reload();await page.waitForFunction(()=>typeof render==='function');assert.equal(await page.locator('#scan-enabled').isChecked(),false);assert.equal(await page.locator('#scan-terms').inputValue(),'Alpha, Bravo');
  await page.locator('#scan-enabled').check();await fixture('<p>Alpha Bravo</p>');await count(2);
});
test('navigation wraps, counts, reveals native and custom disclosures, preserves keyboard focus',async()=>{
  await fixture('<details><summary>Report</summary><div hidden id="custom">ZEBRA</div></details><button aria-controls="custom" aria-expanded="false">Reveal</button><p>ZEBRA</p>');
  await search('ZEBRA');await count(2);await page.locator('#scan-terms').press('Enter');
  assert.equal(await page.locator('#scan-count').textContent(),'1 / 2 matches');
  assert.equal(await page.locator('#fixture details').getAttribute('open'),'');assert.equal(await page.locator('#custom').isVisible(),true);
  assert.equal(await page.locator('[aria-controls="custom"]').getAttribute('aria-expanded'),'true');assert.equal(await page.locator('#scan-terms').evaluate(e=>e===document.activeElement),true);
  await page.locator('#scan-terms').press('Shift+Enter');assert.equal(await page.locator('#scan-count').textContent(),'2 / 2 matches');
  await page.locator('#scan-next').click();assert.equal(await page.locator('#scan-count').textContent(),'1 / 2 matches');
});
test('dynamic text, replacement, removal and future panels are observed without hooks',async()=>{
  await search('ZEBRA');await fixture('<h3>NOTAM / TAF</h3><p>ZEBRA</p>');await count(1);
  await page.locator('#fixture p').evaluate(el=>{el.textContent='ZEBRA ZEBRA';});await count(2);
  await page.locator('#fixture').evaluate(el=>el.replaceChildren(document.createTextNode('ZEBRA')));await count(1);
  await page.locator('#fixture').evaluate(el=>el.remove());await count(0,'mark[data-scan-match]');
  await page.waitForFunction(()=>document.getElementById('scan-next').disabled);
});
test('safe DOM highlighting preserves links, listeners, inputs and editable content',async()=>{
  await fixture('<p>&lt;img src=x onerror=alert(1)&gt; ZEBRA</p><a href="#fixture">ZEBRA</a><button>ZEBRA</button><input value="ZEBRA"><div contenteditable="true">ZEBRA</div>');
  await page.locator('#fixture button').evaluate(el=>{el.addEventListener('click',()=>el.dataset.clicked='yes');});
  await search('<img src=x onerror=alert(1)>, ZEBRA');await count(4);
  assert.equal(await page.locator('#fixture img').count(),0);assert.equal(await page.locator('#fixture a').getAttribute('href'),'#fixture');
  await page.locator('#fixture button').click();assert.equal(await page.locator('#fixture button').getAttribute('data-clicked'),'yes');
  assert.equal(await page.locator('#fixture input').inputValue(),'ZEBRA');assert.equal(await page.locator('[contenteditable] mark').count(),0);
  await search('');await count(0);assert.match(await page.locator('#fixture p').textContent(),/^<img/);
});
test('airport, METAR, ATIS and runway behavior survives highlights and data refresh',async()=>{
  await page.waitForFunction(()=>document.querySelectorAll('.atis-raw').length>0 && document.querySelector('.rw-table td[title]').title.startsWith('Approximate magnetic runway heading'));
  const dashboard = () => page.locator('#cards').evaluate(el=>({
    text:el.textContent,
    runways:[...el.querySelectorAll('.rw-table > tbody > tr.runway-row')].map(row=>[...row.cells].map(cell=>({text:cell.textContent,title:cell.title})))
  }));
  const baseline = await dashboard();
  await search('ORD, METAR, ATIS, 04L');await page.waitForFunction(()=>document.querySelectorAll('#cards mark').length>10);
  assert.deepEqual(await dashboard(),baseline,'Highlighting preserves dashboard text and runway values');
  if(await page.locator('[data-airport="ORD"] .airport-collapse').getAttribute('aria-expanded')==='false')await page.locator('[data-airport="ORD"] .airport-collapse').click();await page.locator('[data-airport="ORD"] .atis-full > summary').click();assert.equal(await page.locator('[data-airport="ORD"] .atis-full').getAttribute('open'),'');
  await page.locator('#iata').fill('ATL');await page.locator('#add-form button').click();await page.waitForFunction(()=>document.querySelectorAll('.airport').length===4);
  await page.locator('[data-remove="ATL"]').click();
  await page.evaluate(()=>Promise.all([refresh(),refreshAtis(),refreshRunways()]));
  await page.waitForFunction(()=>document.querySelectorAll('.airport').length===3 && document.querySelectorAll('#cards mark').length>10);
  assert.equal(await page.locator('.rw-table > tbody > tr.runway-row').count(),32);assert.match(await page.evaluate(()=>windLabel(Object.values(metars).find(m=>m?.wind)?.wind)),/KT/);
  await page.locator('#scan-enabled').uncheck();assert.equal(await page.locator('#cards mark').count(),0);
  await page.waitForLoadState('networkidle');
  assert.deepEqual(await dashboard(),baseline,'Airport changes and local refreshes preserve original aviation data');
});
test('removed airport details and technical metadata are absent from SCAN',async()=>{
  await search('Last successful retrieval, Preserved source metadata, reported times and reference evidence');
  assert.equal(await page.locator('#scan-count').textContent(),'0 / 0 matches');
  assert.equal(await page.locator('[data-expand],.details,.notam-reader,.notice-provenance').count(),0);
});

test('corrupt or denied storage does not prevent operation',async()=>{
  await page.evaluate(()=>localStorage.setItem('spatchin-scan-v1','{broken'));await page.reload();await page.waitForFunction(()=>typeof render==='function');await search('METAR');assert.ok(await page.locator('mark').count()>0);
  await page.addInitScript(()=>{Storage.prototype.getItem=()=>{throw Error('denied')};Storage.prototype.setItem=()=>{throw Error('denied')};});
  await page.reload();await page.waitForFunction(()=>typeof render==='function');await search('ATIS');assert.ok(await page.locator('mark').count()>0);
});
test('dark dashboard screenshots and narrow-screen toolbar',async()=>{
  await search('METAR, ATIS, 04L, ' + 'LongKeyword'.repeat(8));
  await page.locator('#scan-colors summary').click();
  assert.equal(await marks().count(), 20);
  const columns = () => page.locator('#scan-color-list').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
  assert.ok(await columns() > 1);
  await page.screenshot({path:join(screenshots,'scan-desktop.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  assert.equal(await columns(), 1);
  for (const selector of ['#scan-toolbar', '#scan-color-list']) {
    assert.equal(await page.locator(selector).evaluate(el => el.scrollWidth <= el.clientWidth), true);
  }
  await page.screenshot({path:join(screenshots,'scan-mobile.png'),fullPage:true});
});

test('zero results, Unicode, punctuation, and more than six keywords',async()=>{
  await fixture('<p>Ångström ångström [x] .* a b c d e f g h</p>');
  await search('ångström, [x], .*, a, b, c, d, e, f, g, h');
  await page.waitForFunction(()=>document.querySelectorAll('.scan-chip').length===11);
  assert.equal(await page.locator('#fixture mark').filter({hasText:/^ångström$/i}).count(),2);
  await search('NEVER_PRESENT_12345');assert.equal(await page.locator('#scan-count').textContent(),'0 / 0 matches');assert.equal(await page.locator('#scan-next').isDisabled(),true);
});

test('toolbar defaults collapsed and supports keyboard expansion with hidden controls out of tab order',async()=>{
  const toggle=page.locator('#scan-toggle');
  assert.equal(await toggle.getAttribute('aria-expanded'),'false');
  assert.equal(await page.locator('#scan-panel').isHidden(),true);
  assert.equal(await page.locator('#scan-keyword-count').textContent(),'0 active keywords');
  await toggle.focus();await toggle.press('Tab');
  assert.equal(await page.locator('#scan-panel').evaluate(el=>el.contains(document.activeElement)),false);
  await toggle.focus();await toggle.press('Enter');
  assert.equal(await toggle.getAttribute('aria-expanded'),'true');
  await toggle.press('Tab');assert.equal(await page.locator('#scan-terms').evaluate(el=>el===document.activeElement),true);
  await toggle.focus();await toggle.press('Space');
  assert.equal(await page.locator('#scan-panel').isHidden(),true);
  assert.equal(await toggle.evaluate(el=>el===document.activeElement),true);
});

test('collapse preserves highlights, selected match, preferences and dashboard controls',async()=>{
  await fixture('<p>ZEBRA ZEBRA</p>');await search('ZEBRA, zebra, ,');await count(2);
  await page.locator('#scan-next').click();
  await page.locator('#fixture mark').first().evaluate(el=>window.selectedScanMark=el);
  assert.equal(await page.locator('#scan-keyword-count').textContent(),'1 active keyword');
  await page.locator('#scan-toggle').click();
  assert.equal(await page.locator('#fixture mark').count(),2);
  assert.equal(await page.locator('#fixture mark.scan-current').evaluate(el=>el===window.selectedScanMark),true);
  if(await page.locator('[data-airport="ORD"] .airport-collapse').getAttribute('aria-expanded')==='false')await page.locator('[data-airport="ORD"] .airport-collapse').click();await page.locator('[data-airport="ORD"] .atis-full > summary').click();assert.equal(await page.locator('[data-airport="ORD"] .atis-full').getAttribute('open'),'');
  await page.locator('#scan-toggle').click();
  assert.equal(await page.locator('#scan-count').textContent(),'1 / 2 matches');
  await page.locator('#scan-next').click();assert.equal(await page.locator('#scan-count').textContent(),'2 / 2 matches');
  await page.locator('#scan-case').check();assert.equal(await page.locator('#scan-keyword-count').textContent(),'2 active keywords');
  await page.locator('#scan-enabled').uncheck();assert.equal(await page.locator('#scan-keyword-count').textContent(),'0 active keywords');
  await page.locator('#scan-toggle').click();await page.reload();await page.waitForFunction(()=>typeof render==='function');
  assert.equal(await page.locator('#scan-panel').isHidden(),true);
  await page.locator('#scan-toggle').click();
  assert.equal(await page.locator('#scan-terms').inputValue(),'ZEBRA, zebra, ,');
  assert.equal(await page.locator('#scan-case').isChecked(),true);
  assert.equal(await page.locator('#scan-enabled').isChecked(),false);
});

test('saved searches highlight while collapsed and older preferences migrate safely',async()=>{
  await page.evaluate(()=>localStorage.setItem('spatchin-scan-v1',JSON.stringify({keywords:'METAR, ATIS',enabled:true,caseSensitive:false,colors:{METAR:'#ffd166'}})));
  await page.reload();await page.waitForFunction(()=>typeof render==='function');
  assert.equal(await page.locator('#scan-panel').isHidden(),true);
  await page.waitForFunction(()=>document.querySelectorAll('#cards mark').length>3);
  assert.equal(await page.locator('#scan-keyword-count').textContent(),'2 active keywords');
  await page.locator('#scan-toggle').click();await page.reload();await page.waitForFunction(()=>typeof render==='function');
  assert.equal(await page.locator('#scan-panel').isVisible(),true);
  assert.equal(await page.locator('#scan-terms').inputValue(),'METAR, ATIS');
});

test('migrates active legacy color overrides and removes historical assignments', async () => {
  const historical = Array.from({length: 60}, (_, i) => ['OLD' + i, '#abcabc']);
  const legacy = {
    keywords: 'ZXQFIRST, ZXQSECOND, ZXQTHIRD, ZXQFOURTH',
    enabled: false,
    caseSensitive: true,
    expanded: true,
    colors: Object.fromEntries([...historical, ['ZXQFIRST', '#ffd166'], ['ZXQSECOND', '#111111'], ['ZXQTHIRD', '#70d6ff'], ['ZXQFOURTH', '#654321']]),
    paletteColors: {
      '#ffd166': {text: '#123456', background: '#ffd166'},
      '#111111': {text: '#ffffff', background: '#654321'},
      '#654321': {text: 'invalid', background: '#abcdef'},
      '#abcabc': {text: '#fedcba', background: '#cecece'},
    },
  };
  await page.evaluate(value => localStorage.setItem('spatchin-scan-v1', JSON.stringify(value)), legacy);
  await page.reload();
  await page.waitForFunction(() => typeof render === 'function');
  const migrated = await savedScan();
  assert.equal(migrated.keywords, legacy.keywords);
  assert.equal(migrated.enabled, false);
  assert.equal(migrated.caseSensitive, true);
  assert.equal(migrated.expanded, true);
  assert.equal(await page.locator('#scan-panel').isVisible(), true);
  assert.equal(await page.locator('#scan-enabled').isChecked(), false);
  assert.equal(await page.locator('#scan-case').isChecked(), true);
  assert.equal(await marks().count(), 20);
  assert.equal(migrated.marks.length, 20);
  assert.deepEqual(migrated.marks.slice(0, 4), [
    {term:'ZXQFIRST', text:'#123456', background:'#ff0000'},
    {term:'ZXQSECOND', text:'#000000', background:'#654321'},
    {term:'ZXQTHIRD', text:'#000000', background:'#ff0000'},
    {term:'ZXQFOURTH', text:'#000000', background:'#abcdef'},
  ]);
  assert.deepEqual(migrated.marks.slice(4), Array(16).fill({text:'#000000', background:'#ff0000'}));
  assert.equal(Object.hasOwn(migrated, 'colors'), false);
  assert.equal(Object.hasOwn(migrated, 'paletteColors'), false);
  await page.reload();
  await page.waitForFunction(() => typeof render === 'function');
  assert.deepEqual(await savedScan(), migrated);
});

test('repeated keyword edits keep 20 Marks and discard removed term colors', async () => {
  await search('KEEPMARK, REMOVEMARK');
  await page.locator('#scan-colors summary').click();
  await markColor(0, 'text').fill('#123456');
  await markColor(1, 'background').fill('#abcdef');
  await markColor(2, 'background').fill('#654321');
  await search('REMOVEMARK, keepmark, NEWMARK');
  assert.equal(await markColor(0, 'background').inputValue(), '#abcdef');
  assert.equal(await markColor(1, 'text').inputValue(), '#123456');
  assert.equal(await markColor(2, 'background').inputValue(), '#654321');

  for (let i = 0; i < 65; i++) {
    await search(`keepmark, REPLACEMENT${i}`);
    assert.equal(await marks().count(), 20);
  }
  await search('REMOVEMARK, keepmark');
  assert.equal(await markColor(0, 'background').inputValue(), '#ff0000');
  assert.equal(await markColor(1, 'text').inputValue(), '#123456');
  const saved = await savedScan();
  assert.equal(saved.marks.length, 20);
  assert.deepEqual(saved.marks.flatMap(mark => mark.term ?? []), ['REMOVEMARK', 'keepmark']);
  await page.reload();
  await page.waitForFunction(() => typeof render === 'function');
  assert.equal(await marks().count(), 20);
  assert.deepEqual(await savedScan(), saved);
});

test('overflow stays searchable on the public dashboard with default colors and accurate counts', async () => {
  await page.goto(url + '/');
  await page.waitForFunction(() => typeof render === 'function');
  const terms = Array.from({length: 23}, (_, i) => `ZXQ_${String(i + 1).padStart(2, '0')}_MARK`);
  await fixture(`<p>${[...terms, terms.at(-1)].join(' ')}</p>`);
  await search(terms.join(', '));
  await count(24);
  assert.equal(await marks().count(), 20);
  assert.deepEqual(await marks().locator('.scan-color-preview').allTextContents(), terms.slice(0, 20));
  assert.equal(await page.locator('#scan-legend .scan-chip').count(), 23);
  assert.equal(await page.locator('#scan-color-overflow').isVisible(), true);
  assert.match(await page.locator('#scan-count').textContent(), /^0 \/ 24 matches/);
  await page.locator('#scan-terms').press('Shift+Enter');
  assert.match(await page.locator('#scan-count').textContent(), /^24 \/ 24 matches/);
  assert.equal(await page.locator('#fixture mark.scan-current').textContent(), terms.at(-1));
  await page.locator('#scan-colors summary').click();
  await markColor(19, 'background').fill('#abcdef');
  assert.deepEqual(await paintedColors(page.locator('#fixture mark').nth(19)), ['rgb(0, 0, 0)', 'rgb(171, 205, 239)']);
  assert.deepEqual(await paintedColors(page.locator('#fixture mark.scan-current')), defaultColors);
  await search(terms.slice(0, 20).join(', '));
  assert.equal(await page.locator('#scan-color-overflow').isHidden(), true);
  await count(20);
});

test('custom text and background apply independently, persist and reset for all Marks', async () => {
  await fixture('<p>ZXQCOLOR ZXQSECOND</p>');
  await search('ZXQCOLOR, ZXQSECOND');
  await count(2);
  const chips = page.locator('#scan-legend .scan-chip');
  const found = page.locator('#fixture mark');
  assert.deepEqual(await paintedColors(chips.first()), defaultColors);
  await page.locator('#scan-colors summary').click();
  await markColor(0, 'text').fill('#123456');
  assert.deepEqual(await paintedColors(chips.first()), ['rgb(18, 52, 86)', 'rgb(255, 0, 0)']);
  assert.equal(await markColor(0, 'background').inputValue(), '#ff0000');
  await markColor(0, 'background').fill('#abcdef');
  assert.equal(await markColor(0, 'text').inputValue(), '#123456');
  await markColor(19, 'text').fill('#123456');
  const expected = ['rgb(18, 52, 86)', 'rgb(171, 205, 239)'];
  assert.deepEqual(await paintedColors(chips.first()), expected);
  assert.deepEqual(await paintedColors(found.first()), expected);
  assert.deepEqual(await paintedColors(found.last()), defaultColors);
  await page.reload();
  await page.waitForFunction(() => typeof render === 'function');
  assert.deepEqual(await paintedColors(chips.first()), expected);
  await fixture('<p>ZXQCOLOR ZXQSECOND</p>');
  await count(2);
  assert.deepEqual(await paintedColors(found.first()), expected);
  await page.locator('#scan-colors summary').click();
  assert.equal(await markColor(19, 'text').inputValue(), '#123456');
  await page.locator('#scan-color-reset').click();
  assert.deepEqual(await paintedColors(chips.first()), defaultColors);
  assert.deepEqual(await paintedColors(found.first()), defaultColors);
  assert.equal(await page.locator('#scan-terms').inputValue(), 'ZXQCOLOR, ZXQSECOND');
  await page.reload();
  await page.waitForFunction(() => typeof render === 'function');
  const saved = await savedScan();
  assert.equal(saved.marks.length, 20);
  assert.ok(saved.marks.every(mark => mark.text === '#000000' && mark.background === '#ff0000'));
});

test('Spatchin Button refreshes published weather by keyboard and preserves airport preferences',async()=>{
  const before=page.url();
  const requests=[];
  const record=request=>requests.push(new URL(request.url()).pathname);
  page.on('request',record);
  await page.evaluate(()=>{window.spatchinRefreshSentinel=true;});
  const responses=['metars','tafs','atis'].map(feed=>page.waitForResponse(response=>new URL(response.url()).pathname===`/data/${feed}.json`));
  try{
    await page.getByRole('button',{name:'Spatchin Button'}).press('Enter');
    await Promise.all(responses);
    await page.waitForLoadState('networkidle');
    assert.equal(page.url(),before);
    assert.equal(await page.evaluate(()=>window.spatchinRefreshSentinel),true,'no page reload');
    assert.deepEqual(requests.filter(path=>path.startsWith('/data/')).sort(),['/data/atis.json','/data/metars.json','/data/tafs.json']);
    assert.ok(!requests.includes('/api/live-refresh'));
    assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('spatchin-airports'))),['ORD','LAX','JFK']);
    assert.deepEqual(await page.locator('.icao').allTextContents(),['ORD','LAX','JFK']);
  }finally{page.off('request',record);}
});
