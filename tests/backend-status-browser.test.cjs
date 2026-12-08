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
 page.on('pageerror',e=>errors.push(e.message));
 await context.route('**/*',route=>{
  const url=new URL(route.request().url());
  if(url.origin!==origin){external.push(url.origin);return route.abort();}
  requests.push(url.pathname);
  if(url.pathname.startsWith('/data/')){
   if(url.pathname==='/data/metars.json')return route.fulfill({json:{updated_utc:new Date().toISOString(),metars:[]}});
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
  assert.ok((await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth))<=1);
  assert.equal(requests.filter(p=>p.startsWith('/data/')).length,6);
  assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
  await page.locator('#reload').click();
  await page.waitForFunction(()=>!document.querySelector('#reload').disabled);
  assert.equal(requests.filter(p=>p.startsWith('/data/')).length,12);
  assert.deepEqual(external,[]);
  await page.locator('header a').click();
  await page.waitForURL(origin+'/');
  assert.equal(await page.getByRole('link',{name:'Backend system status'}).count(),1);
 }finally{await context.close();}
});
