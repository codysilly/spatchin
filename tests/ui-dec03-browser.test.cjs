'use strict';
const {test,before,after}=require('node:test'),assert=require('node:assert/strict');
const {spawn}=require('node:child_process'),{chromium}=require('playwright');
const {pythonCommand}=require('./python-launcher.cjs');
const {mkdirSync}=require('node:fs');
const {installDashboardProbe}=require('./dashboard-module-support.cjs');
const base='http://127.0.0.1:8793';let server,browser;
before(async()=>{server=spawn(pythonCommand(),['-B','-m','http.server','8793','--bind','127.0.0.1'],{stdio:'ignore'});for(let i=0;i<60;i++){try{if((await fetch(base)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined,headless:true});});
after(async()=>{await browser?.close();server?.kill();});
for(const width of [1440,390])test('persistent whole-card and WIP preferences at '+width,async()=>{
 const context=await browser.newContext({viewport:{width,height:1000}}),page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await context.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
 const now=new Date(),stamp=now.toISOString(),epoch=Math.floor(+now/1000);
 await context.route('**/data/metars.json*',r=>r.fulfill({json:{updated_utc:stamp,metars:['KMEM','KIND'].map(icaoId=>({icaoId,obsTime:epoch,wdir:180,wspd:8,fltCat:'VFR',rawOb:'METAR '+icaoId+' SYNTHETICCARD 18008KT 10SM CLR 10/05 A3000 RMK TESTREMARK'}))}}));
 await context.route('**/data/tafs.json*',r=>r.fulfill({json:{updated_utc:stamp,tafs:[{icaoId:'KMEM',issueTime:stamp,validTimeFrom:epoch-3600,validTimeTo:epoch+7200,rawTAF:'TAF KMEM SYNTHETIC 27012KT',fcsts:[{timeFrom:epoch-3600,timeTo:epoch+7200,wdir:270,wspd:12}]}]}}));
 const toggle=code=>page.locator('[data-airport-collapse="'+code+'"]');
 const state=async(code,open)=>assert.equal(await toggle(code).getAttribute('aria-expanded'),String(open));
 const add=async code=>{await page.locator('#iata').fill(code);await page.locator('#add-form button').click();await toggle(code).waitFor();};
 try{
  await installDashboardProbe(page,base);await page.goto(base+'/');await toggle('MEM').waitFor();await state('MEM',false);
  const banner=page.locator('.wip-banner');assert.equal(await banner.isVisible(),true);
  const geometry=await banner.evaluate(el=>({height:el.getBoundingClientRect().height,line:parseFloat(getComputedStyle(el).lineHeight),background:getComputedStyle(el).backgroundColor,opacity:getComputedStyle(el).opacity}));
  assert.ok(Math.abs(geometry.height-2*(geometry.line+32))<=1,JSON.stringify(geometry));
  assert.equal(geometry.background,'rgba(51, 40, 23, 0.85)');assert.equal(geometry.opacity,'1');
  mkdirSync('screenshots',{recursive:true});await page.screenshot({path:'screenshots/ui-dec03-default-'+width+'.png'});
  await toggle('MEM').click();await add('IND');await state('MEM',true);await state('IND',false);
  await page.reload();await toggle('IND').waitFor();await state('MEM',true);await state('IND',false);
  await page.waitForFunction(()=>typeof forecastTimeline!=='undefined'&&tafData?.tafs?.length);
  await page.locator('[data-airport="MEM"] .runway-panel > summary').click();
  const select=page.locator('#forecast-group-MEM');await select.waitFor();await select.selectOption({index:1});
  assert.equal(await select.evaluate(el=>getComputedStyle(el).color),'rgb(255, 255, 255)');
  assert.ok((await select.locator('option').evaluateAll(els=>els.map(el=>getComputedStyle(el).color))).every(c=>c==='rgb(255, 255, 255)'));
  await page.screenshot({path:'screenshots/ui-dec03-forecast-'+width+'.png'});
  await page.locator('[data-wip-dismiss]').click();assert.equal(await banner.isHidden(),true);
  await page.waitForFunction(()=>!loading&&!notamTransport?.refreshing);
  const requests=[];
  const record=request=>requests.push(new URL(request.url()).pathname);
  page.on('request',record);
  await page.evaluate(()=>{window.spatchinRefreshSentinel=true;});
  const responses=['metars','tafs','atis'].map(feed=>page.waitForResponse(response=>new URL(response.url()).pathname===`/data/${feed}.json`));
  await page.getByRole('button',{name:'Spatchin Button'}).click();
  await Promise.all(responses);
  await page.waitForFunction(()=>!loading);
  assert.equal(await page.evaluate(()=>window.spatchinRefreshSentinel),true,'no page reload');
  assert.deepEqual(requests.filter(path=>path.startsWith('/data/')).sort(),['/data/atis.json','/data/metars.json','/data/tafs.json']);
  assert.ok(!requests.includes('/api/live-refresh'));
  page.off('request',record);
  await toggle('IND').waitFor();
  await state('MEM',true);await state('IND',false);assert.equal(await banner.isHidden(),true);
  await page.locator('[data-airport="IND"] .airport-head').press('ArrowLeft');await state('MEM',true);await state('IND',false);
  await page.evaluate(()=>refresh());await state('MEM',true);await state('IND',false);
  await toggle('IND').click();await page.locator('[data-remove="IND"]').click();await add('IND');await state('IND',false);
  await toggle('MEM').click();await page.locator('#scan-toggle').click();await page.locator('#scan-terms').fill('TESTREMARK');
  await page.waitForFunction(()=>document.querySelector('[data-airport="MEM"] .metar-remarks mark'));
  for(let i=0;i<4&&await toggle('MEM').getAttribute('aria-expanded')==='false';i++)await page.locator('#scan-next').click();
  await state('MEM',true);await page.reload();await toggle('MEM').waitFor();await state('MEM',true);assert.equal(await banner.isHidden(),true);
  await page.evaluate(()=>localStorage.setItem('spatchin-expanded-airports','{broken'));await page.reload();await toggle('MEM').waitFor();await state('MEM',false);await state('IND',false);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));assert.deepEqual(errors,[]);
 }finally{await context.close();}
});

test('SPA-178 column preference preserves masonry, order and responsive limits',async()=>{
 const context=await browser.newContext({viewport:{width:1800,height:1000}}),page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await context.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
 const now=new Date(),stamp=now.toISOString(),epoch=Math.floor(+now/1000);
 await context.route('**/data/metars.json*',r=>r.fulfill({json:{updated_utc:stamp,metars:['KMEM','KIND','KORD','KATL'].map(icaoId=>({icaoId,obsTime:epoch,wdir:180,wspd:8,fltCat:'VFR',rawOb:'METAR '+icaoId+' SYNTHETICCARD 18008KT 10SM CLR 10/05 A3000 RMK TEST'}))}}));
 await context.addInitScript(()=>{
  if(localStorage.getItem('spatchin-airports')===null)localStorage.setItem('spatchin-airports','["MEM","IND","ORD","ATL"]');
 });
 const columns=page.locator('#card-column-count'),cards=page.locator('#cards');
 const order=()=>cards.locator(':scope > .airport').evaluateAll(els=>els.map(el=>el.dataset.airport));
 async function tracks(n){
  await page.waitForFunction(expected=>{
   const grid=document.getElementById('cards');
   return getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length===expected&&grid.hasAttribute('data-masonry')===(expected>1);
  },n);
 }
 try{
  await page.goto(base+'/');await cards.locator('.airport').first().waitFor();
  assert.equal(await columns.inputValue(),'auto');await tracks(3);
  const original=await order();assert.deepEqual(original,['MEM','IND','ORD','ATL']);
  for(const count of [1,2,3,4]){
   await columns.selectOption(String(count));await tracks(count);
   assert.deepEqual(await order(),original);
   assert.equal(await page.evaluate(()=>localStorage.getItem('spatchin-card-columns')),String(count));
  }
  await page.reload();await cards.locator('.airport').first().waitFor();assert.equal(await columns.inputValue(),'4');await tracks(4);
  mkdirSync('screenshots',{recursive:true});
  await page.locator('.collapsed-metar-body').first().waitFor();
  await page.screenshot({path:'screenshots/spa-178-columns-1800.png'});
  await page.setViewportSize({width:1100,height:900});await tracks(2);
  await page.setViewportSize({width:390,height:900});await tracks(1);
  assert.equal(await columns.inputValue(),'4');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await page.screenshot({path:'screenshots/spa-178-columns-390.png'});
  await page.setViewportSize({width:1800,height:1000});await tracks(4);
  const collapsed=cards.locator('.collapsed-metar-body').first();await collapsed.waitFor();
  assert.equal(await collapsed.evaluate(el=>getComputedStyle(el).fontWeight),'700');
  await columns.selectOption('auto');await tracks(3);
  await page.evaluate(()=>localStorage.setItem('spatchin-card-columns','invalid'));
  await page.reload();await cards.locator('.airport').first().waitFor();assert.equal(await columns.inputValue(),'auto');await tracks(3);
  assert.deepEqual(errors,[]);
 }finally{await context.close();}
});
