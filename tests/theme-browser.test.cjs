'use strict';
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {mkdirSync}=require('node:fs');
const {chromium}=require('playwright');
const {pythonCommand}=require('./python-launcher.cjs');

const origin='http://127.0.0.1:8797';
let browser,server;
before(async()=>{
  server=spawn(pythonCommand(),['-B','-m','http.server','8797','--bind','127.0.0.1'],{stdio:'ignore'});
  for(let i=0;i<60;i++){
    try{if((await fetch(origin)).ok)break;}catch{}
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined,headless:true});
});
after(async()=>{await browser?.close();server?.kill();});

async function fixture(context){
  const now=new Date();
  const time=now.toISOString();
  const pairs={MEM:['09/27','18L/36R','18C/36C','18R/36L'],ORD:['01/19','02/20','03/21','04/22','05/23','06/24','07/25','08/26'],LAX:['01/19','02/20','03/21','04/22'],JFK:['01/19','02/20','03/21','04/22']};
  const airports=Object.fromEntries(Object.entries(pairs).map(([code,list])=>[code,list.flatMap(pair=>pair.split('/').map(id=>({id,pair,true_heading:Number(id.slice(0,2))*10%360})))]));
  const snapshots={
    'metars.json':{updated_utc:time,metars:[{icaoId:'KMEM',obsTime:Math.floor(now.getTime()/1000),wdir:100,wspd:18,wgst:26,fltCat:'VFR',rawOb:'SYNTHETIC KMEM 10018G26KT 10SM CLR'}]},
    'runways.json':{heading_reference:'TRUE',effective_date:'2026-11-01',airports},
    'atis.json':{retrieved_utc:time,airports:{}},
    'tafs.json':{updated_utc:time,tafs:[]},
    'airport-diagrams.json':{schema_version:1,airports:{}},
    'notams.json':{retrieved_utc:time,airports:{KMEM:{notices:[{number:'TEST/1',text:'SYNTHETIC RWY 27',formatted_texts:[{type:'LOCAL_FORMAT',text:'SYNTHETIC RWY 27'}]}]}}},
  };
  const dataRequests=[],externalRequests=[];
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin){externalRequests.push(url.href);return route.abort();}
    if(url.pathname.startsWith('/data/')){
      dataRequests.push(url.pathname);
      return route.fulfill({json:snapshots[url.pathname.split('/').at(-1)]||{}});
    }
    return route.continue();
  });
  await context.addInitScript(()=>{
    if(localStorage.getItem('spatchin-airports')===null)localStorage.setItem('spatchin-airports','["MEM","ORD"]');
    if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM"]');
  });
  return {dataRequests,externalRequests};
}

for(const width of [1440,390])test('manila theme preserves dashboard state at '+width+'px',async()=>{
  const context=await browser.newContext({viewport:{width,height:1000}});
  const {dataRequests,externalRequests}=await fixture(context);
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  try{
    await page.goto(origin);
    const toggle=page.getByRole('button',{name:'Light mode',exact:true});
    await page.locator('[data-airport="MEM"] .category-vfr').waitFor();
    await page.waitForFunction(()=>document.querySelector('#airport-notams-KMEM'));
    await page.waitForLoadState('networkidle');
    assert.equal(await toggle.getAttribute('aria-pressed'),'false');
    assert.equal(await page.locator('body').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(16, 14, 11)');
    const card=page.locator('[data-airport="MEM"]');
    await card.locator('.airport-notam-list > summary').click();
    await card.locator('.runway-panel > summary').click();
    await card.locator('.runway-row').first().waitFor();
    await page.locator('#scan-toggle').click();
    await page.locator('#scan-terms').fill('SYNTHETIC');
    await page.waitForFunction(()=>document.querySelector('#cards mark[data-scan-match]'));
    const initial=await page.locator('#cards').evaluate(el=>el.innerHTML);
    const requests=dataRequests.length;
    const external=externalRequests.length;
    await toggle.focus();
    const scroll=await page.evaluate(()=>scrollY);
    await toggle.press('Space');
    assert.equal(await toggle.getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('body').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(245, 232, 204)');
    assert.equal(await page.locator('.aura-bg').evaluate(el=>getComputedStyle(el).display),'none');
    assert.equal(await card.evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(255, 245, 223)');
    assert.equal(await page.evaluate(()=>scrollY),scroll);
    assert.equal(await page.locator('#cards').evaluate(el=>el.innerHTML),initial);
    assert.equal(await page.locator('#scan-terms').inputValue(),'SYNTHETIC');
    assert.equal(await card.locator('.airport-notam-list').evaluate(el=>el.open),true);
    assert.equal(await card.locator('.runway-panel').evaluate(el=>el.open),true);
    assert.equal(await page.locator('[data-airport="ORD"] .airport-content').isVisible(),false);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert.equal(await page.locator('.tailwind-high').first().evaluate(el=>getComputedStyle(el).color),'rgb(179, 33, 33)');
    assert.equal(await page.locator('.crosswind-low').first().evaluate(el=>getComputedStyle(el).color),'rgb(32, 32, 32)');
    assert.equal(dataRequests.length,requests);
    assert.equal(externalRequests.length,external);
    mkdirSync('screenshots',{recursive:true});
    await page.screenshot({path:'screenshots/manila-'+width+'.png',fullPage:true});
    await page.reload();
    await page.locator('[data-airport="MEM"]').waitFor();
    assert.equal(await toggle.getAttribute('aria-pressed'),'true');
    await page.goto(origin+'/backend.html');
    assert.equal(await toggle.getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('body').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(245, 232, 204)');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-pressed'),'false');
    await page.goto(origin+'/dashboard/');
    assert.equal(await toggle.getAttribute('aria-pressed'),'false');
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('theme control works with blocked storage',async()=>{
  const context=await browser.newContext();
  await fixture(context);
  await context.addInitScript(()=>{
    Object.defineProperty(window,'localStorage',{get(){throw new Error('blocked');}});
  });
  const page=await context.newPage();
  try{
    await page.goto(origin+'/backend.html');
    const button=page.getByRole('button',{name:'Light mode',exact:true});
    await button.click();
    assert.equal(await button.getAttribute('aria-pressed'),'true');
    await button.click();
    assert.equal(await button.getAttribute('aria-pressed'),'false');
  }finally{await context.close();}
});
