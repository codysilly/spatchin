const {installDashboardProbe}=require('./dashboard-module-support.cjs');
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {pythonCommand}=require('./python-launcher.cjs');
const {chromium}=require('playwright');
const {readFileSync,mkdirSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {fntEnd,displaySnapshot}=require('./fixtures/notam-display.cjs');
const offlineFont='https://fonts.googleapis.com/css2?family=Inconsolata:wght@400;700&family=Overpass:wght@400;600;700;800&display=swap';
const base='http://127.0.0.1:8768';let server,browser;
before(async()=>{
 server=spawn(pythonCommand(),['-B','-m','http.server','8768','--bind','127.0.0.1'],{stdio:'ignore'});
 for(let i=0;i<50;i++){try{if((await fetch(base)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined,headless:true});
});
after(async()=>{await browser?.close();server?.kill();});
const fixture=()=>({retrieved_utc:'2026-11-11T12:00:00Z',airports:{KMEM:{completeness:'UNKNOWN',notices:[{id:'SYNTHETIC',text:'SYNTHETIC RWY 18L lighting report',source:'Local test fixture',effectiveEnd:'PERM',formatted_texts:[{type:'LOCAL_FORMAT',text:'SYNTHETIC RWY 18L lighting report'}]}]}}});
const inventory=['09','27','18L','36R','18C','36C','18R','36L'];
for(const width of [1440,390])test(`same-origin snapshot flow, retained failures, SCAN and MEM inventory at ${width}px`,async()=>{
 const context=await browser.newContext({viewport:{width,height:1000}}),page=await context.newPage(),external=[],errors=[];let mode='good',requests=0;
 await context.route('**/*',route=>{if(new URL(route.request().url()).origin===base)return route.continue();if(route.request().url()===offlineFont)return route.fulfill({status:200,contentType:'text/css',body:''});external.push(route.request().url());return route.abort();});
 await context.route('**/data/notams.json',route=>{
  requests++;if(mode==='error')return route.fulfill({status:503,body:'private error body'});
  const data=fixture();if(mode==='bad')data.airports.KMEM.notices={};if(mode==='synthetic')data.synthetic=true;
  if(mode==='incomplete-stale'||mode==='incomplete-fresh'){
   data.retrieved_utc=new Date(Date.now()-(mode==='incomplete-stale'?3:1)*3600000).toISOString();
   data.publication={freshness_policy:'AGE_LIMIT',stale_after_hours:2};
   data.airports.KMEM.completeness='INCOMPLETE';
  }
  return route.fulfill({json:data});
 });
 await context.route('**/data/metars.json?*',route=>route.fulfill({json:{updated_utc:new Date().toISOString(),metars:[]}}));
 const runways=JSON.parse(readFileSync(join(__dirname,'../data/runways.json'),'utf8'));
 // Keep the actual magnetic snapshot and independently verify the eight MEM ends.
 assert.deepEqual(runways.airports.MEM.map(end=>end.id).sort(),[...inventory].sort());
 await context.route('**/data/runways.json?*',route=>route.fulfill({json:runways}));
 page.on('pageerror',e=>errors.push(e.message));
 try{
  await installDashboardProbe(page,base);await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/dashboard/');await page.waitForFunction(()=>typeof render==='function');await page.waitForFunction(()=>notamTransport?.checked_utc&&!notamTransport.refreshing&&ends('MEM').length===8);
  assert.equal(requests,1);assert.equal(await page.locator('.rw-table > tbody > tr.runway-row').count(),8);
  await page.locator('#runway-toggle-MEM').click();
  await page.locator('[data-reader-open="KMEM-18L"]').click();
  const panel=page.locator('#reader-KMEM-18L');assert.match(await panel.innerText(),/lighting report/);
  await panel.locator('[data-reader-scroll]').focus();
  const prefs=await page.evaluate(()=>[localStorage.getItem('spatchin-airports'),localStorage.getItem('spatchin-scan-v1')]);
  mode='error';await page.evaluate(()=>notamSnapshots.refresh());
  assert.equal(await panel.getAttribute('hidden'),null);assert.equal(await page.evaluate(()=>document.activeElement.id),'scroll-KMEM-18L');
  assert.match(await page.locator('.notam-summary').innerText(),/retained snapshot/);assert.match(await panel.innerText(),/lighting report/);
  assert.deepEqual(await page.evaluate(()=>[localStorage.getItem('spatchin-airports'),localStorage.getItem('spatchin-scan-v1')]),prefs);
  await page.locator('#scan-toggle').click();await page.locator('#scan-terms').fill('lighting report');await page.waitForFunction(()=>document.querySelectorAll('#cards mark').length>0);
  for(let i=0;i<await page.locator('#cards mark[data-scan-match]').count()&&!(await page.locator('#reader-KMEM-18L .scan-current').count());i++)await page.locator('#scan-next').click();assert.ok(await page.locator('#reader-KMEM-18L .scan-current').count()>0);
  for(const bad of ['bad','synthetic']){mode=bad;await page.evaluate(()=>notamSnapshots.refresh());assert.match(await page.locator('.notam-summary').innerText(),/retained snapshot/);}
  mode='good';await page.locator('[data-notam-reload]').click();await page.waitForFunction(()=>notamTransport&&!notamTransport.refreshing&&!notamTransport.error);
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.notamReload),'MEM');
  const warning='Incomplete — conflicting FAA record withheld.';
  mode='incomplete-stale';await page.evaluate(()=>notamSnapshots.refresh());
  assert.match(await page.locator('.notam-summary').innerText(),/STALE/);
  assert.equal(await page.locator('.notam-summary summary .notam-warning').textContent(),warning);
  assert.match(await panel.innerText(),/lighting report/);
  assert.ok((await panel.innerText()).includes(warning));
  assert.equal(await page.locator('#toggle-KMEM-18L').textContent(),'NOTAMs (1 shown)');
  const emptyRunway=page.locator('#toggle-KMEM-36R');
  assert.equal(await emptyRunway.textContent(),'NOTAMs');
  await emptyRunway.click();
  assert.ok((await page.locator('#reader-KMEM-36R').innerText()).includes(warning));
  assert.doesNotMatch(await page.locator('#reader-KMEM-36R').innerText(),/no literal references|verified zero/i);
  await page.locator('#scan-terms').fill('missing synthetic keyword');
  await page.waitForFunction(()=>document.querySelector('#scan-count').textContent==='0 / 0 matches · Incomplete NOTAM coverage');
  assert.equal(await page.locator('#scan-count').getAttribute('title'),'Incomplete NOTAM coverage at KMEM');
  mode='incomplete-fresh';await page.evaluate(()=>notamSnapshots.refresh());
  assert.doesNotMatch(await page.locator('.notam-summary').innerText(),/STALE/);
  assert.ok((await page.locator('.notam-summary').innerText()).includes(warning));
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  const output=join(tmpdir(),'spatchin-snapshot-review');mkdirSync(output,{recursive:true});await page.screenshot({path:join(output,`${width}.png`),fullPage:true});
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
 }finally{await context.close();}
});
test('first-load 404 is unavailable; absent MEM inventory does not fabricate runway ends',async()=>{
 const context=await browser.newContext(),page=await context.newPage();
 await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
 await context.route('**/data/notams.json',route=>route.fulfill({status:404,body:''}));
 const legacy=JSON.parse(readFileSync(join(__dirname,'../data/runways.json'),'utf8'));delete legacy.airports.MEM;delete legacy.airport_metadata;
 await context.route('**/data/runways.json?*',route=>route.fulfill({json:legacy}));
 try{await installDashboardProbe(page,base);await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/dashboard/');await page.waitForFunction(()=>typeof render==='function');await page.waitForFunction(()=>notamTransport?.error);assert.match(await page.locator('.notam-summary').innerText(),/NOTAM data unavailable/i);assert.equal(await page.locator('.rw-table > tbody > tr.runway-row').count(),0);await page.locator('#runway-toggle-MEM').click();assert.match(await page.locator('#cards').innerText(),/Runway data pending/);}finally{await context.close();}
});
for(const width of [1440,390])test(`NOTAM classification, time, text and SCAN stay in sync at ${width}px`,async()=>{
 const context=await browser.newContext({viewport:{width,height:1000}});
 const page=await context.newPage(), external=[], errors=[];
 const snapshot=displaySnapshot(), end=Date.parse(fntEnd);
 const notices=snapshot.airports.KFNT.notices;
 notices[0].classification='DOM';
 notices[1].classifications=['FDC','INTL'];
 notices[2].classifications=['FDC'];
 notices.find(n=>n.id==='synthetic-missing').classifications=['MIL'];
 notices.push({id:'synthetic-intl',classifications:['INTL'],
  formatted_texts:[{type:'LOCAL_FORMAT',text:'SYNTHETIC RWY 36 EXCLUDED_TOKEN'}]});
 const cancellation='2026-11-28T09:00:00Z';
 notices.push({id:'synthetic-cancelled',type:'N',classification:'DOM',cancelationDate:cancellation,
  lastUpdated:'2026-11-28T09:01:00Z',provider_lifecycle:{type:'N',cancelationDate:cancellation},
  formatted_texts:[{type:'LOCAL_FORMAT',text:'SYNTHETIC RWY 18 CANCELLED_TOKEN'}]});
 let requests=0,fail=false;
 await context.route('**/*',route=>{
  const url=route.request().url();
  if(new URL(url).origin===base)return route.continue();
  if(url===offlineFont)return route.fulfill({status:200,contentType:'text/css',body:''});
  external.push(url);return route.abort();
 });
 await context.route('**/data/notams.json',route=>{
  requests++;
  return fail?route.fulfill({status:503,body:''}):route.fulfill({json:snapshot});
 });
 page.on('pageerror',error=>errors.push(error.message));
 try{
  await installDashboardProbe(page,base);
  await page.clock.install({time:new Date(end-20000)});
  await page.clock.pauseAt(new Date(end-5000));
  await page.addInitScript(()=>{
   localStorage.setItem('spatchin-airports','["MSN","FNT"]');
   localStorage.setItem('spatchin-expanded-airports','["MSN","FNT"]');
  });
  await page.goto(base+'/');
  await page.waitForFunction(()=>globalThis.notamTransport?.snapshot&&ends('FNT').includes('18'));
  await page.locator('#airport-notam-toggle-KFNT').click({force:true});
  await page.locator('#runway-toggle-FNT').click({force:true});
  const runway=page.locator('#toggle-KFNT-18');
  await runway.click({force:true});
  const airport=page.locator('#airport-notams-KFNT'), panel=page.locator('#reader-KFNT-18');
  assert.equal(await page.locator('#airport-notams-KMSN .reader-notice').count(),0);
  assert.match(await airport.innerText(),/STALE/);
  assert.equal(await airport.locator('.notam-title').textContent(),'NOTAM (4)');
  assert.equal(await airport.evaluate(element=>{
   const summary=element.closest('.notam-summary');
   const box=selector=>summary.querySelector(selector).getBoundingClientRect();
   const overlaps=(a,b)=>a.left<b.right&&a.right>b.left&&a.top<b.bottom&&a.bottom>b.top;
   const meta=box('.notam-meta');
   return overlaps(meta,box('.notam-reload'))||overlaps(meta,box('.notam-title'));
  }),false);
  assert.equal(await runway.textContent(),'NOTAMs (3)');
  assert.equal(await page.locator('#toggle-KFNT-36').textContent(),'NOTAMs (0)');
  assert.equal(await panel.locator('.reader-notice').count(),3);
  assert.equal(await panel.locator('.reader-raw').filter({hasText:'FALLBACK_TOKEN'}).count(),1);
  assert.match(await airport.innerText(),/Effective 2026-12-01 00:00 UTC/);
  assert.doesNotMatch(await airport.innerText(),/NOTAM data incomplete|EXCLUDED_TOKEN|CANCELLED_TOKEN/);
  assert.equal(await page.getByRole('link',{name:'FAA NOTAM Search',includeHidden:true}).getAttribute('href'),
   'https://notams.aim.faa.gov/notamSearch/');
  assert.doesNotMatch(await page.locator('#cards').textContent(),/LOCAL_FORMAT|HIDDEN_CONDITION/);

  await page.locator('#scan-toggle').click({force:true});
  await page.locator('#scan-terms').fill('CANCELLED_TOKEN');
  assert.equal(await page.locator('#cards mark').count(),0);
  await page.locator('#scan-terms').fill('EXCLUDED_TOKEN');
  assert.equal(await page.locator('#cards mark').count(),0);
  assert.equal(await page.locator('#scan-count').textContent(),'0 / 0 matches');
  await page.locator('#scan-terms').fill('11/144');
  assert.equal(await page.locator('#cards mark').count(),2);
  await page.clock.runFor(4999);
  assert.equal(await panel.locator('mark').count(),1);
  await page.clock.runFor(1);
  assert.equal(await page.evaluate(()=>Date.now()),end);
  assert.equal(await runway.textContent(),'NOTAMs (2)');
  assert.equal(await airport.locator('.notam-title').textContent(),'NOTAM (3)');
  assert.equal(await panel.isVisible(),true);
  await page.clock.runFor(100);
  assert.equal(await page.locator('#cards mark').count(),0);
  assert.equal(await page.locator('#scan-count').textContent(),'0 / 0 matches');
  assert.equal(requests,1);
  await page.locator('#scan-terms').fill('FALLBACK_TOKEN');
  assert.equal(await page.locator('#cards mark').count(),2);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  const output=join(tmpdir(),'spatchin-spa-165');
  mkdirSync(output,{recursive:true});
  await page.screenshot({path:join(output,`notam-${width}.png`),fullPage:true});

  // Simulate a suspended tab returning after the next boundary without running timers.
  await page.clock.setSystemTime(new Date('2026-11-30T15:49:00Z'));
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
  assert.equal(await runway.textContent(),'NOTAMs (1)');
  assert.equal(requests,1);
  fail=true;
  await page.evaluate(()=>notamSnapshots.refresh());
  assert.match(await page.locator('#coverage-KFNT').innerText(),/Showing retained snapshot/);
  assert.equal(await panel.locator('.reader-notice').count(),1);
  assert.equal(await page.evaluate(()=>notamTransport.snapshot.airports.KFNT.notices.length),8);
  fail=false;
  await page.evaluate(()=>notamSnapshots.refresh());
  assert.equal(await panel.locator('.reader-notice').count(),1);
  assert.equal(requests,3);
  assert.deepEqual(external,[]);
  assert.deepEqual(errors,[]);
 }finally{await context.close();}
});
for(const width of [1440,390])test(`published MEM NASR inventory and source provenance at ${width}px`,async()=>{
 const runways=JSON.parse(readFileSync(join(__dirname,'../data/runways.json'),'utf8'));
 const context=await browser.newContext({viewport:{width,height:1000}}),page=await context.newPage(),external=[],errors=[];
 await context.route('**/*',route=>{if(new URL(route.request().url()).origin===base)return route.continue();if(route.request().url()===offlineFont)return route.fulfill({status:200,contentType:'text/css',body:''});external.push(route.request().url());return route.abort();});
 await context.route('**/data/metars.json?*',route=>route.fulfill({json:{updated_utc:new Date().toISOString(),metars:[]}}));
 page.on('pageerror',e=>errors.push(e.message));
 try{
  await installDashboardProbe(page,base);await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/dashboard/');await page.waitForFunction(()=>typeof render==='function');await page.waitForFunction(()=>document.querySelectorAll('.rw-table > tbody > tr.runway-row').length===8);
  assert.deepEqual(await page.locator('.rw-table > tbody > tr.runway-row td:first-child').allTextContents(),['09','18C','18L','18R','27','36C','36L','36R']);
  assert.deepEqual(await page.locator('.rw-table > tbody > tr.runway-row > td:nth-child(2), .rw-table > tbody > tr.runway-row > td:nth-child(3)').allTextContents(),Array(16).fill('—'));
  // Bearing tooltips apply to computed components; supply wind only in this test.
  await page.evaluate(()=>{metars.MEM.wind={direction:100,speed:10};render();});
  for(const end of runways.airports.MEM){
   assert.equal(await page.locator('.rw-table > tbody > tr.runway-row td:first-child').filter({hasText:new RegExp(`^${end.id}$`)}).getAttribute('title'),`Approximate magnetic runway heading: ${end.magnetic_heading}°`);
  }
  assert.doesNotMatch(await page.locator('.runways').innerText(),/Approx. wind components/);
  assert.equal(await page.locator('.runways .sub').count(),0);
  assert.equal(await page.locator('[data-expand],.details,.notam-reader').count(),0);
  assert.equal(await page.evaluate(()=>runwayData.source_url),runways.source_url);
  assert.equal(await page.locator('.airport-head [data-remove="MEM"]').count(),1);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.equal(await page.evaluate(()=>localStorage.getItem('spatchin-airports')),null);
  const output=join(tmpdir(),'spatchin-mem-review');mkdirSync(output,{recursive:true});await page.screenshot({path:join(output,`${width}.png`),fullPage:true});
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
 }finally{await context.close();}
});
