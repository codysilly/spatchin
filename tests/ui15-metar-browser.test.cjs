'use strict';
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {mkdirSync}=require('node:fs');
const {chromium}=require('playwright');
const {pythonCommand}=require('./python-launcher.cjs');
const {installDashboardProbe}=require('./dashboard-module-support.cjs');
const {fitMetarBody,BASE_FONT_SIZE,MIN_FONT_SIZE}=require('./ui15-metar-functions.cjs');
const base='http://127.0.0.1:8789';
let server,browser;
before(async()=>{
 server=spawn(pythonCommand(),['-B','-m','http.server','8789','--bind','127.0.0.1'],{stdio:'ignore'});
 for(let i=0;i<60;i++){try{if((await fetch(base)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined,headless:true});
});
after(async()=>{await browser?.close();server?.kill();});
const fixtures=[
 'METAR KMEM 301454Z 03007KT 10SM CLR 07/01 A3022 RMK AO2 SLP233 T00670006 52013 $',
 'METAR KMEM 301454Z 18012G22KT 6SM BR FEW008 BKN015 OVC040 22/21 A2987 RMK AO2 SLP112 T02220211',
 'METAR KMEM 301454Z 18015G28KT 150V210 3SM R18L/2400FT -TSRA BR FEW008 BKN015CB OVC040 22/21 A2987 RMK AO2 PK WND 19032/1442 SLP112 P0012 T02220211'
];
async function metrics(body){
 return body.evaluate(el=>{
  const style=getComputedStyle(el),actual=parseFloat(style.fontSize),wrapped=el.classList.contains('metar-wrap');
  const box=el.getBoundingClientRect(),button=el.closest('.metar-panel').querySelector('.weather-reload').getBoundingClientRect();
  const groups=[...el.querySelectorAll('.metar-group')].map(group=>{
   const r=document.createRange();r.selectNodeContents(group);
   return {text:group.textContent,tops:[...new Set([...r.getClientRects()].filter(rect=>rect.width>0).map(rect=>Math.round(rect.top)))],right:group.getBoundingClientRect().right};
  });
  const old=el.style.fontSize;
  el.style.fontSize='0.9375rem';el.classList.remove('metar-wrap');
  const range=document.createRange();range.selectNodeContents(el);
  const width=range.getBoundingClientRect().width,available=el.getBoundingClientRect().width;
  el.style.fontSize=old;el.classList.toggle('metar-wrap',wrapped);
  const remarks=el.parentElement.querySelector('.metar-remarks');
  return {actual,wrapped,width,available,groups,bodyRight:box.right,buttonLeft:button.left,bodyBottom:box.bottom,remarksTop:remarks.getBoundingClientRect().top,remarksSize:parseFloat(getComputedStyle(remarks).fontSize),remarksColor:getComputedStyle(remarks).color};
 });
}
test('UI15 fits actual METAR groups at three card widths, preserves raw data and source URL',async()=>{
 const context=await browser.newContext({viewport:{width:1100,height:900}});
 const page=await context.newPage(),errors=[],external=[];
 const now=Date.now(),stamp=new Date(now).toISOString();
 let index=0,version=0;
 await context.route('**/*',r=>{
  const u=new URL(r.request().url());
  if(u.origin===base)return r.continue();
  if(/fonts\.(googleapis|gstatic)\.com/.test(u.hostname))return r.abort();
  external.push(u.href);return r.abort();
 });
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["MEM"]'));
 await context.route('**/data/metars.json?*',r=>r.fulfill({json:{updated_utc:stamp,metars:[{icaoId:'KMEM',obsTime:Math.floor(now/1000)-600+version,wdir:180,wspd:15,wgst:28,fltCat:'VFR',rawOb:fixtures[index]}]}}));
 await context.route('**/data/tafs.json?*',r=>r.fulfill({json:{updated_utc:stamp,tafs:[]}}));
 await context.route('**/data/atis.json?*',r=>r.fulfill({json:{retrieved_utc:stamp,configured_airports:['KMEM'],airports:{}}}));
 await context.route('**/data/notams.json*',r=>r.fulfill({json:{retrieved_utc:stamp,airports:{KMEM:{completeness:'UNKNOWN',notices:[]}}}}));
 page.on('pageerror',e=>errors.push(e.message));
 try{
  await installDashboardProbe(page,base);
  await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/');
  await page.waitForFunction(()=>typeof refresh==='function'&&metars.MEM?.raw);
  const card=page.locator('[data-airport="MEM"]'),body=card.locator('.metar-body');
  await page.evaluate(()=>{const banner=document.createElement('p');banner.textContent='SYNTHETIC UI15 TEST — NOT LIVE WEATHER';document.querySelector('header').after(banner);const cards=document.getElementById('cards');cards.style.gridTemplateColumns='minmax(0,1fr)';});
  const railGeometry=async()=>card.evaluate(el=>{
   const rail=el.querySelector('.airport-category-rail');
   const r=rail.getBoundingClientRect(),c=el.getBoundingClientRect();
   const cardStyle=getComputedStyle(el),railStyle=getComputedStyle(rail);
   const label=document.createRange();
   label.selectNodeContents(rail);
   const text=label.getBoundingClientRect();
   return {
    top:r.top-c.top,bottom:c.bottom-r.bottom,left:r.left-c.left,width:r.width,height:r.height,
    border:cardStyle.borderTopWidth,fill:cardStyle.backgroundColor,color:railStyle.backgroundColor,
    labelTop:text.top-r.top,labelHeight:text.height
   };
  });
  const checkRail=async()=>{
   const g=await railGeometry();
   assert.equal(g.border,'3px');
   assert.equal(g.fill,'rgba(45, 49, 52, 0.94)');
   assert.equal(g.color,'rgb(180, 227, 61)');
   assert.ok(Math.abs(g.labelTop-8)<1&&g.labelHeight>0,'category label starts at the top of the rail: '+JSON.stringify(g));
   assert.ok(Math.abs(g.top-3)<1&&Math.abs(g.bottom-3)<1&&Math.abs(g.left-3)<1&&g.width===15,JSON.stringify(g));
   return g.height;
  };
  await checkRail();
  const results=[];
  for(index=0;index<fixtures.length;index++){
   version++;
   await page.evaluate(()=>refresh());
   await page.waitForFunction(raw=>metars.MEM?.raw===raw,fixtures[index]);
   assert.equal(await body.locator('a').textContent(),'METAR');
   assert.equal(await body.locator('a').getAttribute('href'),'https://aviationweather.gov/data/metar/?ids=KMEM');
   assert.equal(await body.textContent(),fixtures[index].split(' RMK')[0].replace('METAR KMEM','METAR'));
   assert.equal(await card.locator('.metar-remarks').textContent(),'RMK'+fixtures[index].split(' RMK')[1]);
   assert.equal(await page.evaluate(()=>metars.MEM.raw),fixtures[index]);
   for(const width of [650,430,280]){
    await page.evaluate(width=>document.getElementById('cards').style.width=width+'px',width);
    let result,expected;
    for(let attempt=0;attempt<30;attempt++){
     result=await metrics(body);
     expected=fitMetarBody(result.width,result.available,BASE_FONT_SIZE,MIN_FONT_SIZE);
     if(result.actual===expected.fontSize&&result.wrapped===expected.wrap)break;
     await page.waitForTimeout(30);
    }
    assert.equal(result.actual,expected.fontSize,JSON.stringify({width,index,result,expected}));
    assert.equal(result.wrapped,expected.wrap);
    assert.ok(result.groups.every(g=>g.tops.length===1),JSON.stringify(result.groups));
    assert.ok(result.bodyRight<=result.buttonLeft+1,'reserved reload area');
    assert.ok(result.remarksTop>=result.bodyBottom-1,'remarks below body');
    assert.ok(result.remarksTop-result.bodyBottom<=8,'remarks follow without a blank line');
    assert.equal(result.remarksSize,12);assert.equal(result.remarksColor,'rgb(163, 166, 168)');
    results.push({size:result.actual,wrap:result.wrapped});
    if(width===650||width===280){
     mkdirSync('screenshots',{recursive:true});
     await card.locator('.metar-panel').screenshot({path:'screenshots/ui15-metar-'+index+'-'+width+'.png'});
    }
   }
  }
  assert.ok(results.some(r=>r.size===15&&!r.wrap),'base size example');
  assert.ok(results.some(r=>r.size===12&&r.wrap),'wrapped example');
  const expandedHeight=await checkRail();
  await card.locator('.airport-collapse').click();
  await page.mouse.move(0,0);
  assert.ok(await checkRail()<expandedHeight);
  assert.equal(await card.locator('.collapsed-weather-summary').isVisible(),true);
  assert.equal(await card.locator('.airport-category-rail').textContent(),'VFR');
  const collapsed=card.locator('.collapsed-metar-body');
  assert.equal(await collapsed.textContent(),fixtures[2].split(' RMK')[0].replace('METAR KMEM','METAR'));
  assert.equal(await collapsed.locator('a').getAttribute('href'),'https://aviationweather.gov/data/metar/?ids=KMEM');
  assert.equal(await collapsed.evaluate(el=>getComputedStyle(el).whiteSpace),'normal');
  assert.equal(await collapsed.evaluate(el=>getComputedStyle(el).fontSize),'16px');
  assert.equal(await card.locator('.metar-remarks').isVisible(),false);
  assert.match(await card.locator('.collapsed-weather-summary').getAttribute('title'),/^METAR \d\d:\d\dZ \(\d+m\)$/);
  await page.evaluate(()=>document.getElementById('cards').style.width='650px');
  await card.screenshot({path:'screenshots/ui15-collapsed-wide.png'});
  await page.evaluate(()=>document.getElementById('cards').style.width='280px');
  await card.screenshot({path:'screenshots/ui15-collapsed-narrow.png'});
  await card.locator('.airport-collapse').click();
  await page.waitForFunction(()=>document.querySelector('.metar-body').classList.contains('metar-wrap'));
  await checkRail();
  await card.locator('.runway-panel > summary').click();
  await card.locator('.rw-table').waitFor({state:'visible'});
  await checkRail();
  await card.locator('.runway-panel > summary').click();
  await page.mouse.move(0,0);
  await card.screenshot({path:'screenshots/ui16-expanded-narrow.png'});
  await page.evaluate(()=>document.getElementById('cards').style.width='650px');
  await checkRail();
  await card.screenshot({path:'screenshots/ui16-expanded-wide.png'});
  assert.equal(await page.evaluate(()=>metars.MEM.raw),fixtures[2]);
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
 }finally{await context.close();}
});
