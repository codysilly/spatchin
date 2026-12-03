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
async function selectorPosition(selector){
 return selector.evaluate(async el=>{
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  return {scrollY:window.scrollY,top:el.getBoundingClientRect().top};
 });
}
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
 const context=await browser.newContext({viewport:{width,height:620}});
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["IND","OAK","LAX","JFK","ORD","SFO","MEM","DFW","ATL","BOS","MIA","PHX"]'));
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
  await installDashboardProbe(page,base);await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["IND","OAK","LAX","JFK","ORD","SFO","MEM","DFW","ATL","BOS","MIA","PHX"]');});await page.goto(base+'/');await page.waitForFunction(()=>typeof render==='function');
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
  const selector=mem.locator('#forecast-group-MEM');
  const summary=mem.locator('.forecast-controls');
  assert.equal(await selector.inputValue(),'');
  const options=await selector.locator('option').allTextContents();
  assert.equal(options.length,6);
  assert.match(options[0],/^Current • 09005KT$/);
  assert.doesNotMatch(options.join(' '),/BASE/);
  assert.match(options[1],/27012G18KT/);
  assert.match(options[2],/^FM .*09010KT$/);
  assert.match(options[3],/^TEMPO .*20020G30KT$/);
  assert.match(options[4],/^PROB30 .*16016G26KT$/);
  assert.match(options[5],/^PROB30 .*09010KT$/);
  assert.equal(await summary.locator('input[type=range],output,button').count(),0);
  mkdirSync('screenshots',{recursive:true});
  await summary.screenshot({path:'screenshots/pass8-forecast-current-'+width+'.png'});
  await selector.evaluate(el=>el.scrollIntoView({block:'center'}));
  const forecastPosition=await selectorPosition(selector);
  assert.ok(forecastPosition.scrollY>0,'test starts below the top of the page');
  await selector.selectOption({index:1});
  assert.deepEqual(await selectorPosition(selector),forecastPosition,'forecast selection keeps the page still');
  assert.equal(await mem.locator('.forecast-table').count(),1);
  assert.equal(await disclosure.getAttribute('open'),'');
  assert.deepEqual(await mem.locator('.rw-table th').evaluateAll(els=>els.map(el=>getComputedStyle(el).color)),Array(4).fill('rgb(230, 230, 225)'));
  assert.notEqual(await mem.locator('.runway-row').first().locator('td').nth(1).innerText(),observed);
  assert.equal(await summary.locator('.forecast-warning').count(),0);
  await summary.screenshot({path:'screenshots/pass8-forecast-'+width+'.png'});
  const beforeWarnings=await selectorPosition(selector);
  await selector.selectOption({index:2});
  assert.deepEqual(await selectorPosition(selector),beforeWarnings,'forecast warnings keep the selector in place');
  assert.match(await summary.innerText(),/TEMPO.*alternate wind may occur/);
  assert.match(await summary.innerText(),/PROB 30%.*alternate wind may occur/);
  const prevailing=await mem.locator('.runway-row td:nth-child(2),.runway-row td:nth-child(3)').allTextContents();
  await selector.selectOption({index:3});
  assert.match(await summary.innerText(),/TEMPO conditional wind — not prevailing/);
  assert.notDeepEqual(await mem.locator('.runway-row td:nth-child(2),.runway-row td:nth-child(3)').allTextContents(),prevailing);
  await summary.screenshot({path:'screenshots/pass8-forecast-uncertain-'+width+'.png'});
  await selector.selectOption({index:4});
  assert.match(await summary.innerText(),/PROB30 conditional wind — not prevailing/);
  assert.notDeepEqual(await mem.locator('.runway-row td:nth-child(2),.runway-row td:nth-child(3)').allTextContents(),prevailing);
  await selector.selectOption({index:5});
  assert.match(await summary.innerText(),/no alternate wind specified; using prevailing wind/);
  assert.deepEqual(await mem.locator('.runway-row td:nth-child(2),.runway-row td:nth-child(3)').allTextContents(),prevailing);
  assert.equal(await mem.locator('.forecast-alt').count(),0);
  await summary.screenshot({path:'screenshots/pass8-forecast-weather-only-'+width+'.png'});
  await mem.locator('.rw-table').screenshot({path:'screenshots/pass8-forecast-runways-'+width+'.png'});
  const selection=await selector.inputValue();
  await disclosure.locator('summary').click();assert.equal(await disclosure.getAttribute('open'),null);
  await page.evaluate(()=>render());assert.equal(await disclosure.getAttribute('open'),null);
  await disclosure.locator('summary').click();assert.equal(await disclosure.getAttribute('open'),'');
  assert.equal(await selector.inputValue(),selection);
  await selector.evaluate(el=>el.scrollIntoView({block:'center'}));
  await selector.focus();
  const currentPosition=await selectorPosition(selector);
  await selector.press('Home');
  assert.deepEqual(await selectorPosition(selector),currentPosition,'Current keeps the page still');
  assert.equal(await selector.inputValue(),'');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'forecast-group-MEM');
  assert.equal(await mem.locator('.forecast-table').count(),0);
  assert.equal(await summary.locator('.forecast-warning').count(),0);
  assert.equal(await mem.locator('.runway-row').first().locator('td').nth(1).innerText(),observed);
  await selector.selectOption({index:3});
  await page.evaluate(()=>{tafData.tafs[0].issueTime=new Date(Date.now()-20*60000).toISOString();render();});
  assert.equal(await selector.inputValue(),'');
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
  // Early issuance displays only the latest TAF without a validity warning.
  await page.evaluate(()=>{
   const report=tafData.tafs.find(item=>item.icaoId==='KMEM');
   report.issueTime=new Date(Date.now()-10*60000).toISOString();
   report.validTimeFrom=Math.floor((Date.now()+30*60000)/1000);
   render();
  });
  assert.equal(await mem.locator('.taf-status').count(),0);
  assert.equal(await mem.locator('.taf-raw').count(),1);
  assert.match(await mem.locator('.taf-raw').innerText(),/SYNTHETIC 27012KT/);
  assert.equal(await page.evaluate(()=>{
   const report=tafData.tafs.find(item=>item.icaoId==='KMEM');
   return forecastTimeline.select(report,Date.now()).status;
  }),'outside');
  await page.evaluate(start=>{
   tafData.tafs.find(item=>item.icaoId==='KMEM').validTimeFrom=start;
  },epoch(from));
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
