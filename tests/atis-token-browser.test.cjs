'use strict';
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {pythonCommand}=require('./python-launcher.cjs');
const {mkdirSync}=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright');
const base='http://127.0.0.1:8789';
let server,browser;
before(async()=>{
 server=spawn(pythonCommand(),['-B','-m','http.server','8789','--bind','127.0.0.1'],{stdio:'ignore'});
 let ready=false;
 for(let i=0;i<60;i++){try{if((await fetch(base)).ok){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,100));}
 assert.ok(ready,'local test server unavailable');
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined,headless:true});
});
after(async()=>{await browser?.close();server?.kill();});
const cases=[
 ['ATL','SIMUL APCHS ARE IN PROGRESS, VISUAL APPROACH RWY 26R, VISUAL APPROACH RWY 27R, VISUAL APPROACH RWY 28. SIMUL DEPS, DEPG RWYS, 26L, 27R. NOTAMS... RWY 27L CLSD.','26R · 27R · 28','26L · 27R'],
 ['FLL','ARRIVALS EXPECT ILS APCH RWY 10L OR 10R. DEPG RWYS RWY 10L AND 10R. PARL OPS ARE BEING CNTD. TWR FREQ FOR RWY 10L IS 119.3 TWR FREQ FOR RWY 10R IS 120.2. NOTAM. TWY A CLSD.','10L · 10R','10L · 10R'],
 ['MEM','ILS APCH IN USE RY 18L, 18R, SIMUL APCHS IN USE. SIMUL DEPS IN USE RY 18R 18C 18L. NOTICE TO AIRMEN. RWY 9, 27 CLSD.','18L · 18R','18R · 18C · 18L'],
 ['JFK','APPROACH IN USE RNAV GPS Z RY 13L, RNAV GPS X RY 22L. DEPG RY 13R. NOTAMS... RWY 04L OTS.','13L · 22L','13R'],
 ['SFO','SIMUL CLSLY SPCD DPNDNT ILS RY 28R AND ILS RY 28L. DEPG RWYS 1L, 1R.','28R · 28L','01L · 01R']
];
for(const width of [1440,390])for(const [code,body,arr,dep] of cases)test('ATIS token parser '+code+' '+width+'px',async()=>{
 const context=await browser.newContext({viewport:{width,height:1000},serviceWorkers:'block'});
 const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
 await context.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
 await context.addInitScript(code=>{localStorage.setItem('spatchin-airports',JSON.stringify([code]));localStorage.setItem('spatchin-expanded-airports',JSON.stringify([code]));},code);
 const now=new Date().toISOString(),station='K'+code,raw='SYNTHETIC ATIS. '+body;
 await context.route('**/data/atis.json?*',r=>r.fulfill({json:{retrieved_utc:now,configured_airports:[station],airports:{[station]:[{airport:station,type:'combined',code:'K',time:'1853',updatedAt:now,datis:raw}]}}}));
 try{
  await page.goto(base+'/');const panel=page.locator('[data-airport="'+code+'"] .atis');
  await panel.locator('.atis-value').first().filter({hasText:arr}).waitFor();
  assert.deepEqual(await panel.locator('.atis-value').allTextContents(),[arr,dep]);
  assert.doesNotMatch(await panel.locator('.atis-runways').innerText(),/UNAVAILABLE|STALE/);
  assert.ok(await panel.evaluate(el=>el.scrollWidth-el.clientWidth<=1));
  await panel.locator('summary').click();assert.equal(await panel.locator('.atis-raw').innerText(),raw);
  assert.deepEqual(errors,[]);
  const dest=process.env.ATIS_SCREENSHOTS||'screenshots';mkdirSync(dest,{recursive:true});
  await panel.screenshot({path:path.join(dest,'atis-token-'+code+'-'+width+'.png')});
 }finally{await context.close();}
});
