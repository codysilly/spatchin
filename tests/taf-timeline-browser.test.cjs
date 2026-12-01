'use strict';
const {installDashboardProbe}=require('./dashboard-module-support.cjs');
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {mkdirSync}=require('node:fs');
const {pythonCommand}=require('./python-launcher.cjs');
const {chromium}=require('playwright');
const base='http://127.0.0.1:8786';let server,browser;
before(async()=>{
 server=spawn(pythonCommand(),['-B','-m','http.server','8786','--bind','127.0.0.1'],{stdio:'ignore'});
 for(let i=0;i<70;i++){
  try{if((await fetch(base)).ok)break;}catch{}
  await new Promise(resolve=>setTimeout(resolve,100));
 }
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined,headless:true});
});
after(async()=>{await browser?.close();server?.kill();});
const fmt=ms=>new Date(ms).toISOString().slice(0,16);
for(const width of [1440,390])test('forecast UTC controls, source and runway components at '+width+'px',async()=>{
 const now=Date.now(),HOUR=3600000;
 const issued=now-HOUR,from=now-3*HOUR,to=now+22*HOUR;
 const fmAt=now+2*HOUR,tempoAt=now+4*HOUR,probAt=now+6*HOUR,weatherAt=now+9*HOUR;
 const epoch=ms=>Math.floor(ms/1000);
 const forecast={icaoId:'KMEM',issueTime:new Date(issued).toISOString(),
  validTimeFrom:epoch(from),validTimeTo:epoch(to),
  rawTAF:'TAF KMEM SYNTHETIC 27012KT FM 09010KT TEMPO 20020G30KT PROB30 RA',
  fcsts:[
   {timeFrom:epoch(from),timeTo:epoch(to),fcstChange:null,wdir:270,wspd:12,wgst:18},
   {timeFrom:epoch(fmAt),timeTo:epoch(to),fcstChange:'FM',wdir:90,wspd:10,wgst:null},
   {timeFrom:epoch(tempoAt),timeTo:epoch(tempoAt+2*HOUR),fcstChange:'TEMPO',wdir:200,wspd:20,wgst:30},
   {timeFrom:epoch(probAt),timeTo:epoch(probAt+2*HOUR),fcstChange:'PROB',probability:30,wdir:160,wspd:16,wgst:26},
   {timeFrom:epoch(weatherAt),timeTo:epoch(weatherAt+2*HOUR),fcstChange:'PROB',probability:30},
  ]};
 const context=await browser.newContext({viewport:{width,height:1000}});
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["MEM","IND"]'));
 const page=await context.newPage(),errors=[],external=[];
 page.on('pageerror',error=>errors.push(error.message));
 await context.route('**/*',route=>{
  const url=new URL(route.request().url());
  if(url.origin===base)return route.continue();
  external.push(url.href);return route.abort();
 });
 await context.route('**/data/tafs.json?*',route=>route.fulfill({json:{
  updated_utc:new Date(now).toISOString(),
  source:'https://aviationweather.gov/api/data/taf?ids=KORD,KLAX,KJFK,KMEM&format=json',
  tafs:[forecast]
 }}));
 await context.route('**/data/metars.json?*',route=>route.fulfill({json:{
  updated_utc:new Date(now).toISOString(),
  metars:[{icaoId:'KMEM',obsTime:epoch(now-5*60000),wdir:90,wspd:5,wgst:null,fltCat:'VFR',
   rawOb:'METAR KMEM SYNTHETIC 09005KT'}]
 }}));
 await context.route('**/data/notams.json*',route=>route.fulfill({json:{retrieved_utc:new Date(now).toISOString(),
  airports:{KMEM:{completeness:'UNKNOWN',notices:[]}}}}));
 try{
  await installDashboardProbe(page,base);await page.goto(base+'/dashboard/');await page.waitForFunction(()=>typeof render==='function');
  await page.waitForFunction(()=>typeof forecastTimeline!=='undefined'&&tafData?.tafs?.[0]?.fcsts?.length===5);
  const mem=page.locator('[data-airport="MEM"]');
  const disclosure=mem.locator('.runway-panel');
  assert.equal(await disclosure.getAttribute('open'),null);
  await disclosure.locator('summary').click();
  assert.match(await mem.locator('.taf-raw').innerText(),/SYNTHETIC 27012KT/);
  assert.equal(await mem.locator('.taf-meta').count(),0);
  assert.equal(await page.locator('[data-airport="IND"] [data-forecast-controls]').count(),0);
  assert.equal(await mem.locator('.runway-row').count(),8);
  const observed=await mem.locator('.runway-row').first().locator('td').nth(1).innerText();
  assert.equal(await page.locator('[data-observed-time],.time-control').count(),0);
  const current=mem.locator('#forecast-current-MEM');
  assert.equal(await current.innerText(),'Current');
  assert.equal(await current.getAttribute('aria-pressed'),'true');
  assert.equal(await mem.locator('.forecast-controls .forecast-range').count(),0);
  assert.equal(await mem.locator('[data-forecast-date],input[type="datetime-local"]').count(),0);
  assert.doesNotMatch(await mem.locator('.forecast-controls').innerText(),/Exact UTC time/);
  const slider=mem.locator('#forecast-slider-MEM');
  const limits=await slider.evaluate(el=>({min:Number(el.min),max:Number(el.max),step:Number(el.step)}));
  assert.deepEqual(limits,{min:0,max:Math.floor((epoch(to)*1000-epoch(from)*1000-1)/1800000),step:1});
  const geometry=await mem.locator('.forecast-controls').evaluate(el=>{const b=el.querySelector('button').getBoundingClientRect(),o=el.querySelector('output').getBoundingClientRect(),r=el.querySelector('input[type=range]').getBoundingClientRect();return {below:b.top>=o.bottom,afterSlider:o.top>=r.bottom,left:Math.abs(b.left-o.left)};});
  assert.ok(geometry.below&&geometry.afterSlider&&geometry.left<=1,JSON.stringify(geometry));
  const pick=async ms=>slider.evaluate((el,when)=>{
   const report=tafData.tafs[0];el.value=String(forecastTimeline.stepIndex(report,when));
   const selected=forecastTimeline.stepTime(report,el.value);
   el.dispatchEvent(new Event('input',{bubbles:true}));
   el.dispatchEvent(new Event('change',{bubbles:true}));
   return selected;
  },ms);
  mkdirSync('screenshots',{recursive:true});
  await mem.locator('.forecast-controls').screenshot({path:'screenshots/pass8-forecast-current-'+width+'.png'});
  const selected=await pick(now);
  assert.equal(await mem.locator('.forecast-table').count(),1);
  assert.equal(await disclosure.getAttribute('open'),'');
  assert.deepEqual(await mem.locator('.rw-table th').evaluateAll(els=>els.map(el=>getComputedStyle(el).color)),Array(4).fill('rgb(230, 230, 225)'));
  const summary=mem.locator('.forecast-controls');
  const output=summary.locator('output');
  assert.equal(await mem.locator('.forecast-summary').count(),0);
  assert.equal(await output.count(),1);
  assert.equal(await output.innerText(),fmt(selected).slice(5).replace('-','/').replace('T',' ')+'Z • 27012G18KT');
  assert.equal(await output.evaluate(el=>getComputedStyle(el).color),'rgb(79, 209, 230)');
  assert.equal(await output.evaluate(el=>el.nextElementSibling.matches('[data-forecast-current]')),true);
  assert.doesNotMatch(await summary.innerText(),/\d{4}-\d{2}-\d{2}|TAF \d{2}\//);
  assert.equal(await summary.locator('.forecast-warning').count(),0);
  assert.doesNotMatch(await summary.innerText(),/Issued|Snapshot|Forecast is not an observation/);
  await summary.screenshot({path:'screenshots/pass8-forecast-'+width+'.png'});
  const projected=await mem.locator('.runway-row').first().locator('td').nth(1).innerText();
  assert.notEqual(projected,observed);
  assert.equal(await current.getAttribute('aria-pressed'),'false');
  // Preserve range model regression independently of the removed UI.
  await page.evaluate(()=>{const report=tafData.tafs.find(r=>r.icaoId==='KMEM');const range=forecastTimeline.ranges(report)[1];observedSelection.set('MEM','taf-range:'+new Date(range.start).toISOString());render();});
  assert.match(await summary.innerText(),/09010KT/);
  assert.match(await summary.innerText(),/TEMPO/);
  assert.match(await summary.innerText(),/PROB 30%/);
  assert.ok(await summary.locator('.forecast-warning').count()>=2);
  await summary.screenshot({path:'screenshots/pass8-forecast-uncertain-'+width+'.png'});
  assert.equal(await mem.locator('.forecast-alt').count(),0);
  await slider.evaluate(el=>{el.value='2';el.dispatchEvent(new Event('input',{bubbles:true}));});
  assert.match(await output.innerText(),/Pending selection$/);
  assert.doesNotMatch(await output.innerText(),/KT/);
  await pick(fmAt+30*60000);
  assert.match(await summary.innerText(),/09010KT/);
  const prevailing=await mem.locator('.runway-row td:nth-child(2),.runway-row td:nth-child(3)').allTextContents();
  await pick(tempoAt+30*60000);
  assert.match(await summary.innerText(),/TEMPO.*alternate wind may occur/);
  assert.equal(await mem.locator('.forecast-alt').count(),0);
  assert.deepEqual(await mem.locator('.runway-row td:nth-child(2),.runway-row td:nth-child(3)').allTextContents(),prevailing);
  await pick(probAt+30*60000);
  assert.match(await summary.innerText(),/PROB 30%.*alternate wind may occur/);
  assert.equal(await mem.locator('.forecast-alt').count(),0);
  await pick(weatherAt+30*60000);
  assert.equal(await summary.locator('.forecast-warning').count(),0);
  assert.doesNotMatch(await mem.locator('.rw-table').innerText(),/TEMPO|PROB/);
  assert.deepEqual(await mem.locator('.runway-row td:nth-child(2),.runway-row td:nth-child(3)').allTextContents(),prevailing);
  await summary.screenshot({path:'screenshots/pass8-forecast-weather-only-'+width+'.png'});
  await mem.locator('.rw-table').screenshot({path:'screenshots/pass8-forecast-runways-'+width+'.png'});
  await page.locator('#forecast-slider-MEM').evaluate(el=>{
   el.value='2';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));
  });
  assert.match(await output.innerText(),/^\d{2}\/\d{2} \d{2}:\d{2}Z • /);
  await mem.locator('.forecast-controls').screenshot({path:'screenshots/pass8-forecast-selected-'+width+'.png'});
  await disclosure.locator('summary').click();assert.equal(await disclosure.getAttribute('open'),null);
  await page.evaluate(()=>render());assert.equal(await disclosure.getAttribute('open'),null);
  await disclosure.locator('summary').click();assert.equal(await disclosure.getAttribute('open'),'');
  assert.match(await output.innerText(),/^\d{2}\/\d{2} \d{2}:\d{2}Z • /);
  await current.focus();await page.keyboard.press('Enter');
  assert.equal(await current.getAttribute('aria-pressed'),'true');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'forecast-current-MEM');
  assert.equal(await mem.locator('.forecast-table').count(),0);
  assert.doesNotMatch(await output.innerText(),/KT|Pending selection/);
  assert.equal(await summary.locator('.forecast-warning').count(),0);
  assert.equal(await mem.locator('.runway-row').first().locator('td').nth(1).innerText(),observed);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)<=1);
  // Verify raw TAF status and forecast availability use the same six-hour cutoff.
  await page.evaluate(()=>{
   const report=tafData.tafs.find(item=>item.icaoId==='KMEM');
   report.issueTime=new Date(Date.now()-6*3600000-60000).toISOString();
   render();
  });
  assert.match(await mem.locator('.taf-status').innerText(),/TAF STALE/);
  assert.equal(await mem.locator('[data-forecast-controls],.forecast-table').count(),0);
  await page.evaluate(()=>{
   const report=tafData.tafs.find(item=>item.icaoId==='KMEM');
   report.issueTime=new Date(Date.now()-6*3600000+60000).toISOString();
   render();
  });
  assert.equal(await mem.locator('.taf-status').count(),0);
  assert.equal(await mem.locator('[data-forecast-controls]').count(),1);
  // Expired validity is not a stale issue: keep raw text, show red and disable projections.
  await page.evaluate(()=>{
   const report=tafData.tafs.find(item=>item.icaoId==='KMEM');
   report.issueTime=new Date(Date.now()-90*60000).toISOString();
   report.validTimeTo=Math.floor((Date.now()-60*60000)/1000);
   render();
  });
  assert.equal(await mem.locator('.taf-status').innerText(),'NO LONGER VALID');
  assert.equal(await mem.locator('.taf-status').evaluate(el=>getComputedStyle(el).color),'rgb(255, 107, 107)');
  assert.match(await mem.locator('.taf-raw').innerText(),/SYNTHETIC 27012KT/);
  assert.equal(await mem.locator('[data-forecast-controls],.forecast-table').count(),0);
  assert.deepEqual(errors,[]);
  assert.ok(external.every(url=>/fonts\.(googleapis|gstatic)\.com/.test(url)),external.join(', '));
 }finally{await context.close();}
});

for(const width of [1440,390])test('TAF history survives reload and disappears at coded period start '+width+'px',async()=>{
 const now=Date.parse('2026-12-31T23:59:00Z'),start=now+60000,HOUR=3600000;
 const previous={icaoId:'KMEM',issueTime:new Date(now-5*HOUR).toISOString(),
  validTimeFrom:(start-6*HOUR)/1000,validTimeTo:(start+18*HOUR)/1000,
  rawTAF:'TAF KMEM 311859Z 3118/0118 09005KT P6SM SKC'};
 const latest={icaoId:'KMEM',issueTime:new Date(now-30*60000).toISOString(),
  validTimeFrom:start/1000,validTimeTo:(start+24*HOUR)/1000,
  rawTAF:'TAF KMEM 312329Z 0100/0200 19009KT P6SM SKC',
  fcsts:[{timeFrom:start/1000,timeTo:(start+24*HOUR)/1000,wdir:190,wspd:9}]};
 const context=await browser.newContext({viewport:{width,height:1000}});
 const page=await context.newPage();
 let requests=0;
 const errors=[];
 page.on('pageerror',error=>errors.push(error.message));
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["MEM"]'));
 await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
 await context.route('**/data/tafs.json?*',route=>{
  requests++;
  return route.fulfill({json:{updated_utc:new Date(now).toISOString(),tafs:[latest],previous_tafs:[previous]}});
 });
 try{
  await page.clock.install({time:new Date(now)});
  await page.goto(base+'/');
  const mem=page.locator('[data-airport="MEM"]');
  await mem.locator('.taf-raw').nth(1).waitFor();
  assert.equal(await mem.locator('.taf-raw').count(),2);
  assert.match(await mem.locator('.taf-raw').first().innerText(),/09005KT/);
  assert.match(await mem.locator('.taf-raw').last().innerText(),/19009KT/);
  await page.reload();
  await mem.locator('.taf-raw').nth(1).waitFor();
  assert.match(await mem.locator('.taf').innerText(),/PREVIOUS TAF · REFERENCE ONLY/);
  assert.match(await mem.locator('.taf').innerText(),/TAF PERIOD STARTS 0000Z/);
  mkdirSync('screenshots',{recursive:true});
  await mem.locator('.taf').screenshot({path:'screenshots/taf-overlap-'+width+'.png'});
  const before=requests;
  await page.clock.fastForward(60000);
  await mem.locator('.taf-raw').nth(1).waitFor({state:'detached'});
  assert.equal(requests,before);
  assert.match(await mem.locator('.taf-raw').innerText(),/19009KT/);
  assert.doesNotMatch(await mem.locator('.taf').innerText(),/PREVIOUS TAF|PERIOD STARTS/);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)<=1);
  assert.deepEqual(errors,[]);
  await mem.locator('.taf').screenshot({path:'screenshots/taf-transition-'+width+'.png'});
 }finally{await context.close();}
});
