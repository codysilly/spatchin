'use strict';
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {pythonCommand}=require('./python-launcher.cjs');
const {chromium}=require('playwright');
const origin='http://127.0.0.1:8875';
let server,browser;
before(async()=>{
 server=spawn(pythonCommand(),['-B','-m','http.server','8875','--bind','127.0.0.1'],{stdio:'ignore'});
 for(let i=0;i<80;i++){try{if((await fetch(origin)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined,headless:true});
});
after(async()=>{await browser?.close();server?.kill();});
for(const width of [1440,390])test('Backend read-only status '+width+'px',async()=>{
 const context=await browser.newContext({viewport:{width,height:900}});
 const page=await context.newPage(),external=[],errors=[],requests=[];
 let healthy=false;
 page.on('pageerror',e=>errors.push(e.message));
 await context.route('**/*',route=>{
  const url=new URL(route.request().url());
  if(url.origin!==origin){external.push(url.origin);return route.abort();}
  requests.push(url.pathname);
  if(url.pathname.startsWith('/data/')){
   const now=Date.now(),stamp=new Date(now-60000).toISOString();
   if(url.pathname==='/data/notams.json')return route.fulfill({json:{retrieved_utc:stamp,publication:{freshness_policy:'AGE_LIMIT',stale_after_hours:2},airports:{KMEM:{notices:[],completeness:'UNKNOWN'}}}});
   if(url.pathname==='/data/metars.json')return route.fulfill({json:{updated_utc:stamp,metars:healthy?[{icaoId:'KMEM',rawOb:'TEST',obsTime:(now-60000)/1000}]:[]}});
   if(healthy){
    const fixtures={
     '/data/tafs.json':{tafs:[{icaoId:'KMEM',rawTAF:'TEST',issueTime:stamp,validTimeTo:(now+3600000)/1000}]},
     '/data/atis.json':{retrieved_utc:stamp,configured_airports:['KMEM'],airports:{KMEM:[{type:'combined',datis:'TEST',updatedAt:stamp}]}},
     '/data/runways.json':{airports:{MEM:[{}]},airport_coverage:{MEM:{status:'available',runway_ends:1}}},
     '/data/airport-diagrams.json':{effective_from_utc:stamp,effective_to_utc:new Date(now+3600000).toISOString(),airports:{MEM:{icao:'KMEM',pdf_name:'test.pdf'}}}
    };
    if(Object.hasOwn(fixtures,url.pathname))return route.fulfill({json:fixtures[url.pathname]});
   }
   return route.fulfill({status:503,body:'Unavailable'});
  }
  return route.continue();
 });
 try{
  await page.goto(origin+'/backend.html');
  await page.waitForFunction(()=>document.querySelectorAll('#airports tr').length===130);
  assert.equal(await page.locator('#feeds tr').count(),6);
  await page.locator('#filter').fill('MEM');
  assert.equal(await page.locator('#airports tr').count(),1);
  assert.match(await page.locator('#airports tr').innerText(),/MEM/);
  assert.match(await page.locator('#airports tr').innerText(),/missing/);
  const notamCell=page.locator('#airports tr td').nth(3);
  assert.equal(await notamCell.innerText(),'current');
  assert.doesNotMatch(await notamCell.getAttribute('title'),/completeness|coverage unknown/i);
  assert.match(await page.locator('#feeds tr').filter({hasText:'NOTAM'}).innerText(),/1 current/);
  assert.ok((await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth))<=1);
  assert.equal(requests.filter(p=>p.startsWith('/data/')).length,6);
  assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
  healthy=true;
  await page.locator('#reload').click();
  await page.waitForFunction(()=>!document.querySelector('#reload').disabled);
  assert.equal(requests.filter(p=>p.startsWith('/data/')).length,12);
  await page.locator('#gaps').check();
  assert.equal(await page.locator('#airports tr').count(),0);
  await page.locator('#gaps').uncheck();
  assert.equal(await page.locator('#airports tr').count(),1);
  assert.deepEqual(external,[]);
  await page.locator('header a').click();
  await page.waitForURL(origin+'/');
  assert.equal(await page.getByRole('link',{name:'Backend system status'}).count(),1);
 }finally{await context.close();}
});
