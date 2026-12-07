'use strict';
const {installDashboardProbe}=require('./dashboard-module-support.cjs');
const {test,before,after}=require('node:test'),assert=require('node:assert/strict');
const {spawn,execFileSync}=require('node:child_process'),{chromium}=require('playwright');
const {pythonCommand}=require('./python-launcher.cjs');
const {readFileSync,mkdtempSync}=require('node:fs'),{tmpdir}=require('node:os'),{join}=require('node:path'),{createHash}=require('node:crypto');
const longNotices=require('./fixtures/ui-long-notams.cjs');
const offlineFont='https://fonts.googleapis.com/css2?family=Inconsolata:wght@400;700&family=Overpass:wght@400;600;700;800&display=swap';
const base='http://127.0.0.1:8771',screenshots=process.env.SPATCHIN_SCREENSHOTS||mkdtempSync(join(tmpdir(),'spatchin-dashboard-'));let server,browser;
const hash=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
before(async()=>{server=spawn(pythonCommand(),['-B','-m','http.server','8771','--bind','127.0.0.1'],{stdio:'ignore'});for(let i=0;i<50;i++){try{if((await fetch(base)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true});});
after(async()=>{await browser?.close();server?.kill();});
test('historical dashboard reference retains its original fingerprint',()=>{
 assert.equal(hash('docs/reference/dashboard-reference.png'),'8380cbe3c991e1af1259294fffc2ab90bd538d6be74a1f798b47a5e3d9ca4c09');
});
async function localPage(width){const context=await browser.newContext({viewport:{width,height:1200}}),page=await context.newPage(),external=[],errors=[];
 await context.route('**/*',r=>{if(new URL(r.request().url()).origin===base)return r.continue();if(r.request().url()===offlineFont)return r.fulfill({status:200,contentType:'text/css',body:''});external.push(r.request().url());return r.abort();});page.on('pageerror',e=>errors.push(e.message));return {context,page,external,errors};}
async function assertBranding(page,size){
 const logo=page.locator('header .brand-logo');
 const dimensions=await logo.evaluate(async (el,size)=>{
  await el.decode();
  const {width,height}=el.getBoundingClientRect();
  const canvas=document.createElement('canvas');
  canvas.width=canvas.height=size;
  const context=canvas.getContext('2d');
  context.drawImage(el,0,0,size,size);
  const pixels=context.getImageData(0,0,size,size).data;
  const brightness=[];
  for(let i=0;i<pixels.length;i+=4){
   if(pixels[i+3]>200)brightness.push((pixels[i]+pixels[i+1]+pixels[i+2])/3);
  }
  return {width,height,objectFit:getComputedStyle(el).objectFit,visible:brightness.some(value=>value>220)};
 },size);
 assert.deepEqual(dimensions,{width:size,height:size,objectFit:'contain',visible:true});
 const sizes=await page.evaluate(()=>Promise.all([...document.querySelectorAll('link[rel="icon"],link[rel="apple-touch-icon"]')].map(async el=>{
  const image=new Image();
  image.src=el.href;
  await image.decode();
  return [image.naturalWidth,image.naturalHeight];
 })));
 assert.deepEqual(sizes,[[16,16],[32,32],[180,180]]);
}
for(const width of [1440,390])test(`both local previews render the paper plane at ${width}px`,async()=>{
 const {context,page,external}=await localPage(width);
 try{
  for(const [name,path] of [['reader','/preview/'],['snapshot','/preview/snapshot-loader.html']]){
   await page.goto(base+path);
   await assertBranding(page,name==='reader'?18:width===1440?38:32);
   await page.locator('.brand').screenshot({path:join(screenshots,`preview-${name}-brand-${width}.png`)});
  }
  assert.deepEqual(external,[]);
 }finally{await context.close();}
});
async function upperCardScreenshot(page,path){await page.evaluate(()=>scrollTo(0,0));const clip=await page.locator('[data-airport="MEM"]').evaluate(el=>{const card=el.getBoundingClientRect(),atis=el.querySelector('.atis').getBoundingClientRect();return {x:card.x,y:card.y,width:card.width,height:atis.bottom-card.y};});await page.screenshot({path,clip});}
for(const width of [1440,390])test(`actual app synthetic visual review and branding at ${width}px`,async()=>{
 const {context,page,external,errors}=await localPage(width),now=new Date().toISOString();
 const notice={number:'11/207',id:'SYNTHETIC-ONLY',source:'Synthetic test fixture, not a provider record',text:'SYNTHETIC RWY 18R/36L lighting report\r\nSCANDEMO — illustrative text only. No operational interpretation.'};
 await context.route('**/data/notams.json',r=>r.fulfill({json:{retrieved_utc:now,airports:Object.fromEntries(['KMEM','KLAX','KJFK'].map(c=>[c,{completeness:'UNKNOWN',warning:'SYNTHETIC DEMONSTRATION — coverage UNKNOWN; no real provider data.',notices:c==='KMEM'?longNotices():[{...notice,text:c==='KLAX'?'SYNTHETIC RWY 06L/24R demonstration only.':'SYNTHETIC RWY 04L/22R demonstration only.',formatted_texts:[{type:'LOCAL_FORMAT',text:'SYNTHETIC LOCAL_FORMAT demonstration only.'}]}]}]))}}));
 await context.route('**/data/metars.json?*',r=>r.fulfill({json:{updated_utc:now,metars:['KMEM','KLAX','KJFK'].map(icaoId=>({icaoId,obsTime:now,wdir:250,wspd:12,wgst:18,rawOb:'SYNTHETIC observation — test fixture only'}))}}));
 await context.route('**/data/atis.json?*',r=>r.fulfill({json:{retrieved_utc:now,airports:Object.fromEntries(['KMEM','KLAX','KJFK'].map(c=>[c,[{type:'combined',code:'S',time:'1200',updatedAt:now,datis:`SYNTHETIC ONLY. LANDING RWY ${c==='KMEM'?'18R':c==='KLAX'?'06L':'04L'}. DEP EXP RWYS ${c==='KMEM'?'36L':c==='KLAX'?'24R':'22R'}. Demonstration; not an airport configuration.`}]]))}}));
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["MEM","LAX","JFK"]'));
 try{
  await installDashboardProbe(page,base);await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/dashboard/');await page.waitForFunction(()=>typeof render==='function');await page.waitForFunction(()=>notamTransport?.snapshot&&ends('MEM').length===8&&metars.MEM?.wind);
  await page.evaluate(()=>{const label=document.createElement('div');label.className='synthetic-banner';label.textContent='SYNTHETIC VISUAL TEST — NOT LIVE AVIATION DATA';document.querySelector('.wip-banner').after(label);});
  assert.equal(await page.locator('.wip-banner > span').innerText(),'WORK IN PROGRESS');
  assert.match(await page.title(),/v0\.9$/);assert.match(await page.locator('.version').innerText(),/v0\.9/);
  const brand=page.getByRole('button',{name:'Reload Spatchin'});
  assert.equal(await brand.locator('.brand-wordmark').textContent(),'SPATCHIN');
  await assertBranding(page,18);
  await page.locator('.brand').screenshot({path:join(screenshots,`dashboard-brand-${width}.png`)});
  const columns=await page.locator('.cards').evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length);assert.equal(columns,width===1440?3:1);
  assert.equal(await page.locator('.airport').count(),3);assert.equal(await page.locator('[data-observed-time]').count(),0);
  await page.locator('#runway-toggle-MEM').click();
  await page.locator('[data-reader-open="KMEM-36L"]').click();
  await page.screenshot({path:join(screenshots,`synthetic-${width}.png`),fullPage:true});
  await upperCardScreenshot(page,join(screenshots,`synthetic-current-populated-upper-${width}.png`));
  await page.locator('#scan-toggle').click();await page.locator('#scan-terms').fill('LOWER_MATCH_A, LOWER_MATCH_B');await page.waitForFunction(()=>document.querySelector('#cards mark'));for(let i=0;i<await page.locator('#cards mark[data-scan-match]').count();i++){await page.locator('#scan-next').click();const current=page.locator('#scroll-KMEM-36L .scan-current');if(await current.count()&&await current.textContent()==='LOWER_MATCH_B')break;}
  assert.equal(await page.locator('#scroll-KMEM-36L .scan-current').textContent(),'LOWER_MATCH_B');
  assert.ok(await page.locator('.scan-current').evaluate(el=>{const r=el.getBoundingClientRect(),panel=el.closest('[data-reader-scroll]'),p=panel.getBoundingClientRect();return r.top>=Math.max(0,p.top)&&r.bottom<=Math.min(innerHeight,p.bottom)&&panel.scrollTop>(panel.scrollHeight-panel.clientHeight)*.8;}));
  assert.equal(await page.locator('mark mark').count(),0);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.screenshot({path:join(screenshots,`synthetic-scan-${width}.png`),fullPage:true});
  if(width===1440){
   await page.evaluate(()=>{metars.MEM={observed:new Date(Date.now()-2*60*60*1000).toISOString(),raw:'SYNTHETIC STALE METAR — LAYOUT EVIDENCE ONLY',wind:{direction:80,speed:9,gust:null},error:null};atisData=null;atisRetrieved=null;render();const label=document.querySelector('.synthetic-banner');label.textContent='SYNTHETIC STALE METAR / UNAVAILABLE ATIS — NOT LIVE AVIATION DATA';});
   assert.equal(await page.locator('[data-airport="MEM"] .metar-status').textContent(),'METAR STALE · 65+ MIN');assert.match(await page.locator('[data-airport="MEM"] .atis-provider').textContent(),/COVERAGE UNKNOWN|STALE \/ UNVERIFIED/);assert.doesNotMatch(await page.locator('[data-airport="MEM"] .atis-full').textContent(),/ATIS collection coverage is unknown in this snapshot/);
   await upperCardScreenshot(page,join(screenshots,'synthetic-stale-metar-unavailable-atis-upper-1440.png'));
  }
  assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
 }finally{await context.close();}
});
test('pinned historical public MEM retains all 38 notices and 59 typed representations',async()=>{
 const {context,page,external,errors}=await localPage(1440),data=JSON.parse(execFileSync('git',['show','e8af1958795cba63df5e57673a9746a246ce5a8d:data/notams.json'],{encoding:'utf8'}));
 await context.route('**/data/notams.json',r=>r.fulfill({json:data}));
 await page.clock.setFixedTime(new Date(data.retrieved_utc));
 try{
  await installDashboardProbe(page,base);await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/dashboard/');await page.waitForFunction(()=>typeof render==='function');await page.waitForFunction(()=>notamTransport?.snapshot&&ends('MEM').length===8);
  const records=await page.evaluate(()=>NotamReader.records('KMEM',ends('MEM')).map(n=>({key:n.key,text:n.text,formatted_texts:n.formatted_texts})));
  assert.equal(records.length,38);assert.equal(records.reduce((n,r)=>n+(r.formatted_texts||[]).length,0),59);
  for(const record of records){const original=data.airports.KMEM.notices[Number(record.key.split('-')[1])];assert.equal(record.text,original.text);assert.deepEqual(record.formatted_texts,original.formatted_texts);}
  assert.equal(records.flatMap(n=>n.formatted_texts||[]).filter(t=>t.type==='LOCAL_FORMAT').length,38);
  assert.equal(records.flatMap(n=>n.formatted_texts||[]).filter(t=>t.type==='ICAO').length,21);
  for(const id of await page.evaluate(()=>ends('MEM'))){
   const associated=await page.evaluate(id=>NotamReader.records('KMEM',ends('MEM')).filter(n=>n.references.some(r=>r.id===id)).map(n=>({key:n.key,texts:NotamReader.localTexts(n)})),id);
   for(const n of associated)assert.deepEqual(await page.locator(`#reader-KMEM-${id} [data-reader-key="${n.key}"] .reader-raw`).allTextContents(),n.texts);
  }
  assert.equal(await page.locator('.notam-reader,.notice-table,.notice-provenance,.inline-reader pre,.inline-reader details,[data-expand]').count(),0);
  assert.match(await page.locator('.notam-summary').innerText(),/RETRIEVED 1039Z/);
  assert.equal(await page.locator('.notam-metadata').isVisible(),false);
  await page.locator('#airport-notam-toggle-KMEM').click();
  assert.match(await page.locator('.notam-summary').innerText(),/Retrieved: 2026-11-15 10:39 UTC/);
  assert.match(await page.evaluate(()=>NotamReader.availability('KMEM')),/Coverage UNKNOWN/);assert.equal(await page.locator('.notam-summary [data-notam-reload]').count(),1);assert.doesNotMatch(await page.locator('.notam-summary').innerText(),/No live provider request/);
  assert.equal(data.airports.KMEM.completeness,'UNKNOWN');assert.equal(await page.locator('#airport-notams-KMEM .reader-notice').count(),38);
  await page.locator('#runway-toggle-MEM').click();
  await page.locator('[data-reader-open="KMEM-36L"]').click();await page.screenshot({path:join(screenshots,'public-historical-mem-desktop.png'),fullPage:true});await upperCardScreenshot(page,join(screenshots,'public-historical-mem-upper-desktop.png'));
  await page.setViewportSize({width:390,height:1200});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await page.screenshot({path:join(screenshots,'public-historical-mem-mobile.png'),fullPage:true});await upperCardScreenshot(page,join(screenshots,'public-historical-mem-upper-mobile.png'));
  assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
 }finally{await context.close();}
});
