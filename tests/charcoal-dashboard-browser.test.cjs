'use strict';
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {pythonCommand}=require('./python-launcher.cjs');
const {mkdirSync,readFileSync}=require('node:fs');
const {chromium}=require('playwright');

const base='http://127.0.0.1:8784';
const dashboardOrigin='https://www.spatchin.com';
const liveRefreshUrl='https://api.spatchin.com/api/live-refresh?*';
let server,browser;
before(async()=>{
 server=spawn(pythonCommand(),['-B','-m','http.server','8784','--bind','127.0.0.1'],{stdio:'ignore'});
 for(let i=0;i<60;i++){
  try{if((await fetch(base)).ok)break;}catch{}
  await new Promise(r=>setTimeout(r,100));
 }
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined,headless:true});
});
after(async()=>{await browser?.close();server?.kill();});

for(const width of [1440,390])test('approved charcoal layout and interactions at '+width+'px',async()=>{
 const context=await browser.newContext({viewport:{width,height:1000}});
 const page=await context.newPage();
 const errors=[],external=[];
 page.on('pageerror',error=>errors.push(error.message));
 await context.route('**/*',route=>{
  if(new URL(route.request().url()).origin===base)return route.continue();
  external.push(route.request().url());return route.abort();
 });
 await context.addInitScript(()=>{if(localStorage.getItem('spatchin-airports')===null)localStorage.setItem('spatchin-airports','["MEM","IND","OAK"]');});
 const now=new Date();
 await context.route('**/data/metars.json?*',route=>route.fulfill({json:{
  updated_utc:now.toISOString(),
  metars:[{icaoId:'KMEM',obsTime:Math.floor((now.getTime()-120*60000)/1000),
   wdir:150,wspd:6,wgst:null,fltCat:'VFR',rawOb:'SYNTHETIC KMEM 10SM CLR — layout test only'}]
 }}));
 await context.route('**/data/notams.json*',route=>route.fulfill({json:{
  retrieved_utc:now.toISOString(),airports:{KMEM:{completeness:'UNKNOWN',notices:[
   {number:'1/1',text:'SYNTHETIC RWY 09/27/18C/18L/18R/36C/36L/36R',formatted_texts:[{type:'LOCAL_FORMAT',text:'SYNTHETIC RWY 09/27/18C/18L/18R/36C/36L/36R'}]},
   ...Array.from({length:5},(_,i)=>({number:'1/'+(i+2),text:'SYNTHETIC RWY 27',formatted_texts:[{type:'OTHER:ICAO',text:''}]}))
  ]}}
 }}));
 try{
  await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/dashboard/');
  await page.waitForFunction(()=>document.querySelector('[data-airport="MEM"] .category-vfr'));
  assert.equal(await page.locator('.airport').count(),3);
  assert.equal(await page.locator('[data-airport="MEM"] .airport-category-tooltip').textContent(),'VFR');
  assert.equal(await page.locator('.flight-strip,.flight-segment').count(),0);
  assert.match(await page.locator('[data-airport="MEM"] .metar-status').innerText(),/STALE/);
  const published=JSON.parse(readFileSync('data/runways.json','utf8'));
  for(const code of ['IND','OAK']){
   assert.equal(await page.locator('[data-airport="'+code+'"] .airport-category-tooltip').textContent(),'NO DATA');
   assert.equal(await page.locator('[data-airport="'+code+'"] .flight-strip').count(),0);
   const card=page.locator('[data-airport="'+code+'"]');
   await card.locator('.runway-panel > summary').click();
   await card.locator('.runway-row').first().waitFor();
   assert.deepEqual(await card.locator('.runway-row td:first-child').allTextContents(),published.airports[code].map(end=>end.id));
   assert.equal(await card.locator('.empty').count(),0);
   assert.deepEqual(await card.locator('.runway-row > td:nth-child(2), .runway-row > td:nth-child(3)').allTextContents(),Array(published.airports[code].length*2).fill('—'));
  }
  const dom=await page.evaluate(()=>{
   const s=el=>getComputedStyle(document.querySelector(el));
   const boxes=[...document.querySelectorAll('.airport')].map(el=>el.getBoundingClientRect());
   const code=document.querySelector('[data-airport="MEM"] .icao').getBoundingClientRect();
   const diagram=document.querySelector('[data-airport="MEM"] .airport-diagram').getBoundingClientRect();
   return {background:s('body').backgroundColor,borderRadius:s('.airport').borderTopLeftRadius,
    grid:s('.cards').gridTemplateColumns.split(' ').length,
    codeSize:parseFloat(s('.icao').fontSize),
    font:s('.brand-wordmark').fontFamily,
    overflow:document.documentElement.scrollWidth-innerWidth,
    codeDiagramOverlap:code.left<diagram.right&&diagram.left<code.right&&code.top<diagram.bottom&&diagram.top<code.bottom,
    boxes:boxes.map(b=>({width:b.width,left:b.left,right:b.right}))};
  });
  assert.equal(dom.background,'rgb(16, 14, 11)');
  assert.equal(dom.borderRadius,'0px');
  assert.equal(dom.grid,width===1440?3:1);
  assert.equal(dom.codeSize,24,'compact monospace code');
  assert.match(dom.font,/Inconsolata/);
  assert.ok(dom.overflow<=1,'horizontal overflow '+dom.overflow+' at '+width+'px');
  assert.equal(dom.codeDiagramOverlap,false,'airport diagram overlaps code');
  const mem=page.locator('[data-airport="MEM"]');
  const panel=mem.locator('.notam-summary');
  await panel.locator('.notam-title').waitFor();
  await page.waitForFunction(()=>document.querySelector('#airport-notams-KMEM'));
  assert.equal(await panel.locator('[data-notam-reload]').count(),1);
  assert.equal(await panel.locator('.notam-title').textContent(),'NOTAM (1)');
  assert.equal(await panel.locator('.notam-metadata').isVisible(),false);
  assert.equal(await panel.locator('details').getAttribute('open'),null);
  const headerGeometry=await panel.evaluate(el=>{
   const selectors=['.notam-title','.notam-meta','.notam-reload'];
   const boxes=selectors.map(s=>el.querySelector(s).getBoundingClientRect());
   const reload=boxes.at(-1);
   const overlaps=(a,b)=>a.left<b.right&&a.right>b.left&&a.top<b.bottom&&a.bottom>b.top;
   const overlap=boxes.some((box,i)=>boxes.slice(i+1).some(other=>overlaps(box,other)));
   return {titleSize:getComputedStyle(el.querySelector('.notam-title')).fontSize,metaSize:getComputedStyle(el.querySelector('.notam-meta')).fontSize,overlap,button:reload.width};
  });
  assert.deepEqual(headerGeometry,{titleSize:'15px',metaSize:'15px',overlap:false,button:44});
  assert.equal(await panel.locator('summary').evaluate(el=>getComputedStyle(el).textDecorationLine),'none');
  assert.equal(await panel.locator('.notam-title').evaluate(el=>getComputedStyle(el).textDecorationLine),'underline');
  assert.equal(await panel.locator('.notam-meta').evaluate(el=>getComputedStyle(el).textDecorationLine),'none');
  mkdirSync('screenshots',{recursive:true});
  await panel.screenshot({path:'screenshots/notam-collapsed-'+width+'.png'});
  await panel.locator('.notam-title').click();
  assert.equal(await panel.locator('.notam-metadata').isVisible(),true);
  assert.equal(await panel.locator('.reader-raw').first().evaluate(el=>getComputedStyle(el).color),'rgb(255, 255, 255)');
  await panel.screenshot({path:'screenshots/notam-expanded-'+width+'.png'});
  await panel.locator('.notam-title').click();
  assert.equal(await panel.locator('.notam-metadata').isVisible(),false);
  assert.equal(await mem.locator('.airport-head [data-remove]').count(),1);
  assert.equal(await mem.locator('.airport-head[data-airport-drag]').count(),1);
   assert.equal(await mem.locator('.airport-grip,.category-tag').count(),0);
  assert.equal(await mem.locator('.metar-panel').count(),1);
  assert.equal(await mem.locator('.flight-strip').count(),0);
  const type=await mem.locator('.icao').evaluate(el=>getComputedStyle(el).fontFamily);
  assert.match(type,/Inconsolata/);
  const raw=await mem.locator('.metar-raw').evaluate(el=>({size:parseFloat(getComputedStyle(el).fontSize),line:parseFloat(getComputedStyle(el).lineHeight)}));
  assert.equal(raw.size,15);assert.ok(Math.abs(raw.line/raw.size-1.3)<.01);
  const runwayPanel=mem.locator('.runway-panel');
  assert.equal(await runwayPanel.getAttribute('open'),null);
  assert.equal(await runwayPanel.locator('summary').innerText(),'RUNWAY WIND COMPONENTS');
  assert.equal(await mem.locator('.rw-table').isVisible(),false);
  await runwayPanel.screenshot({path:'screenshots/pass9-runways-collapsed-'+width+'.png'});
  await runwayPanel.locator('summary').press('Enter');
  assert.equal(await runwayPanel.getAttribute('open'),'');
  assert.equal(await mem.locator('.rw-table').isVisible(),true);
  assert.equal(await mem.locator('.runway-row').count(),8);
  assert.deepEqual(await mem.locator('.rw-table th').evaluateAll(els=>els.map(el=>getComputedStyle(el).color)),Array(4).fill('rgb(230, 230, 225)'));
  await runwayPanel.screenshot({path:'screenshots/pass9-runways-expanded-'+width+'.png'});
  const metrics=await mem.locator('.runway-row').evaluateAll(rows=>rows.map(row=>{
   const b=row.querySelector('[data-reader-open]'),s=getComputedStyle(b),r=row.getBoundingClientRect(),br=b.getBoundingClientRect();
   return {height:r.height,button:br.height,width:br.width,pad:[s.paddingTop,s.paddingBottom,s.paddingLeft,s.paddingRight],
    center:Math.abs((r.top+r.bottom-br.top-br.bottom)/2),cells:[...row.cells].map(td=>({align:getComputedStyle(td).verticalAlign,pad:getComputedStyle(td).paddingTop})),textOverflow:b.scrollWidth-b.clientWidth};
  }));
  for(const m of metrics){
   assert.ok(m.button>=24&&m.button<=30&&m.width>=24,JSON.stringify(m));
   assert.deepEqual(m.pad,['3px','3px','6px','6px']);
   assert.ok(m.height-m.button>=6&&m.height-m.button<=8&&m.center<=1,JSON.stringify(m));
   assert.ok(m.cells.every(td=>td.align==='middle'&&td.pad==='3px'));
   assert.ok(m.textOverflow<=1,JSON.stringify(m));
  }
  assert.ok(metrics.every(m=>Math.abs(m.width-metrics[0].width)<1),'uniform NOTAM buttons');
  const columnsGeometry=await mem.locator('.rw-table').evaluate(table=>{
   const [a,b,c,d]=[...table.tHead.rows[0].cells].map(el=>el.getBoundingClientRect());
   return {first:b.left-a.left,second:c.left-b.left,width:table.getBoundingClientRect().width,third:d.left-c.left,headOverflow:table.tHead.rows[0].cells[1].scrollWidth-table.tHead.rows[0].cells[1].clientWidth,headFont:parseFloat(getComputedStyle(table.tHead.rows[0].cells[1]).fontSize)};
  });
  assert.ok(Math.abs(columnsGeometry.first-columnsGeometry.width*.12)<2,JSON.stringify(columnsGeometry));
  assert.ok(columnsGeometry.second<columnsGeometry.width*.31,JSON.stringify(columnsGeometry));
  assert.ok(Math.abs(columnsGeometry.second-Math.max(columnsGeometry.first,6*columnsGeometry.headFont))<=2&&columnsGeometry.headOverflow<=1,JSON.stringify(columnsGeometry));
  const windColors=await mem.locator('.runway-row').evaluateAll(rows=>rows.flatMap(row=>[...row.querySelectorAll('.headwind,.tailwind-low,.tailwind-high')].map(el=>{
   const color=getComputedStyle(el).color;
   const ref=document.createElement('span');
   ref.style.color=el.classList.contains('headwind')?'var(--text)':el.classList.contains('tailwind-low')?'var(--amber)':'var(--red)';
   row.cells[0].append(ref);const expected=getComputedStyle(ref).color;ref.remove();
   return {color,expected,text:el.textContent};
  })));
  assert.ok(windColors.some(x=>/ H$/.test(x.text))&&windColors.some(x=>/ T$/.test(x.text)));
  assert.ok(windColors.every(x=>x.color===x.expected&&/^[0-9]+ [HT]$/.test(x.text)),JSON.stringify(windColors));
  const reload=mem.locator('[data-notam-reload="MEM"]');
  assert.equal(await reload.getAttribute('aria-label'),'Reload NOTAM snapshot');
  assert.equal(await reload.locator('svg path').count(),2);
  assert.equal(await reload.locator('svg path').nth(0).getAttribute('d'),'M19 7 A8.5 8.5 0 1 0 20.5 13');
  assert.equal(await reload.locator('svg path').nth(1).getAttribute('fill'),'currentColor');
  assert.equal(await reload.locator('svg path').nth(1).getAttribute('d'),'M20 2 L20 9 L13 9 Z');
  await mem.locator('.notam-summary').screenshot({path:'screenshots/pass8-notam-reload-'+width+'.png'});
  await mem.locator('.rw-table').screenshot({path:'screenshots/pass7-runway-compact-'+width+'.png'});
  const rw27=mem.locator('[data-reader-open="KMEM-27"]');
  assert.equal(await rw27.innerText(),'NOTAMs (1)');
  await rw27.focus();await page.keyboard.press('Enter');
  const list=mem.locator('#reader-KMEM-27');
  assert.equal(await list.locator('.reader-notice').count(),1);
  assert.equal(await list.locator('.notam-format-note').count(),0);
  assert.match(await mem.locator('.notam-summary').innerText(),/NOTAM data incomplete/);
  assert.equal(await list.locator('.local-unavailable').count(),0);
  assert.equal(await mem.locator('.inline-reader .reader-raw').first().evaluate(el=>getComputedStyle(el).color),'rgb(255, 255, 255)');
  await mem.locator('.rw-table').screenshot({path:'screenshots/pass5-runway-expanded-'+width+'.png'});
  await rw27.click();
  assert.equal(await rw27.getAttribute('aria-expanded'),'false');
  assert.equal(await page.locator('.scan-title').innerText(),'NOTAM SCAN');
  const sources=page.locator('details.sources');
  assert.equal(await sources.getAttribute('open'),null);
  assert.equal(await sources.locator('p').count(),4);
  assert.equal(await page.locator('.source-limitations').count(),0);
  assert.equal(await page.getByText('Data limitations',{exact:true}).count(),0);
  assert.equal(await page.locator('.wip-banner').isVisible(),true);
  assert.equal(await sources.locator('p').first().isVisible(),false);
  await sources.locator('summary').click();
  assert.equal(await sources.locator('p').first().isVisible(),true);
  assert.deepEqual(await sources.locator('p strong').allTextContents(),['ATIS:','METAR:','TAF:','NOTAM:']);
  assert.deepEqual(await sources.locator('a').allTextContents(),['atis.info','Aviation Weather Center','Aviation Weather Center','FAA NOTAM Search']);
  assert.deepEqual(await sources.locator('a').evaluateAll(els=>els.map(a=>a.getAttribute('href'))),['https://atis.info','https://aviationweather.gov/','https://aviationweather.gov/','https://notams.aim.faa.gov/notamSearch/']);
  mkdirSync('screenshots',{recursive:true});
  await sources.screenshot({path:'screenshots/sources-expanded-'+width+'.png'});
  await sources.locator('summary').click();
  assert.equal(await sources.getAttribute('open'),null);
  await page.locator('#scan-toggle').click();
  await page.locator('#scan-terms').fill('SYNTHETIC');
  await page.waitForFunction(()=>document.querySelector('#cards mark'));
  assert.ok(await page.locator('mark[data-scan-match]').count()>=1);
  mkdirSync('screenshots',{recursive:true});
  await page.screenshot({path:'screenshots/charcoal-'+width+'.png',fullPage:true});
  await page.locator('[data-airport="OAK"] [data-remove]').click();
  assert.equal(await page.locator('.airport').count(),2);
  assert.deepEqual(errors,[]);
  assert.ok(external.every(url=>/fonts\.(googleapis|gstatic)\.com/.test(url)),String(external));
 }finally{await context.close();}
});

test('airport order persists through keyboard and pointer dragging',async()=>{
 const context=await browser.newContext({viewport:{width:1440,height:1000}});
 const page=await context.newPage(),errors=[];
 page.on('pageerror',error=>errors.push(error.message));
 await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
 await context.addInitScript(()=>{if(localStorage.getItem('spatchin-airports')===null)localStorage.setItem('spatchin-airports','["MEM","IND","OAK"]');});
 try{
  await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/dashboard/');
  await page.waitForSelector('.airport-head[data-airport-drag]',{state:'visible'});
  await page.waitForLoadState('networkidle');
  const order=()=>page.locator('.airport').evaluateAll(els=>els.map(el=>el.dataset.airport));
  assert.deepEqual(await order(),['MEM','IND','OAK']);
  const mem=page.locator('[data-airport="MEM"] .airport-head[data-airport-drag]');
  assert.equal(await mem.evaluate(el=>getComputedStyle(el).touchAction),'none');
  assert.equal(await mem.evaluate(el=>getComputedStyle(el).cursor),'grab');
  const rem=page.locator('[data-airport="MEM"] .airport-remove');
  assert.deepEqual(await rem.evaluate(el=>({width:el.getBoundingClientRect().width,height:el.getBoundingClientRect().height})),{width:44,height:44});
  assert.equal(await mem.getAttribute('tabindex'),'0');
  await mem.press('ArrowRight');
  assert.deepEqual(await order(),['IND','MEM','OAK']);
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.airportDrag),'MEM');
  assert.equal(await page.locator('#airport-order-status').textContent(),'MEM moved to position 2 of 3');
  assert.equal(await page.evaluate(()=>localStorage.getItem('spatchin-airports')),'["IND","MEM","OAK"]');
  await page.reload();
  await page.waitForSelector('.airport-head[data-airport-drag]',{state:'visible'});
  await page.waitForLoadState('networkidle');
  assert.deepEqual(await order(),['IND','MEM','OAK']);
  const srcCard=page.locator('[data-airport="MEM"]');
  const sourceBox=await srcCard.boundingBox();
  const src=await srcCard.locator('.airport-head[data-airport-drag]').boundingBox();
  const dst=await page.locator('[data-airport="OAK"] .airport-head[data-airport-drag]').boundingBox();
  await page.mouse.move(src.x+src.width/2,src.y+src.height/2);
  await page.mouse.down();
  await page.mouse.move(src.x+src.width/2+3,src.y+src.height/2);
  assert.equal(await page.locator('.airport.is-dragging').count(),0);
  assert.equal(await page.locator('.airport-drag-ghost').count(),0);
  await page.mouse.move(src.x+src.width/2+4,src.y+src.height/2);
  assert.equal(await page.locator('.airport.is-dragging').count(),1);
  const ghost=page.locator('.airport-drag-ghost');
  await ghost.waitFor({state:'visible'});
  const box=await ghost.boundingBox();
  assert.ok(Math.abs(box.x-sourceBox.x-4)<1&&Math.abs(box.y-sourceBox.y)<1);
  assert.ok(Math.abs(box.width-sourceBox.width)<1&&Math.abs(box.height-sourceBox.height)<1);
  assert.equal(await ghost.getAttribute('aria-hidden'),'true');
  assert.equal(await ghost.evaluate(el=>el.inert),true);
  assert.equal(await ghost.locator('[id],[data-airport],[data-airport-drag],[href],[data-reader-open]').count(),0);
  assert.equal(await ghost.evaluate(el=>getComputedStyle(el).opacity),'0.75');
  const visual=el=>{const s=getComputedStyle(el.querySelector('.icao'));return [s.color,s.fontFamily,s.fontSize,s.fontWeight];};
  assert.deepEqual(await ghost.evaluate(visual),await srcCard.evaluate(visual));
  await page.mouse.move(dst.x+dst.width/2,dst.y+dst.height/2,{steps:9});
  assert.equal(await page.locator('[data-airport="OAK"].is-drop-target').count(),1);
  mkdirSync('screenshots',{recursive:true});
  await page.screenshot({path:'screenshots/ui14-drag-ghost-1440.png'});
  await page.keyboard.press('Escape');
  assert.equal(await ghost.count(),0);
  await page.mouse.up();
  assert.deepEqual(await order(),['IND','MEM','OAK']);
  await page.mouse.move(src.x+src.width/2,src.y+src.height/2);
  await page.mouse.down();
  await page.mouse.move(dst.x+dst.width/2,dst.y+dst.height/2,{steps:9});
  await ghost.waitFor({state:'visible'});
  await page.mouse.up();
  assert.equal(await ghost.count(),0);
  assert.equal(await page.locator('.airport-ghost-host').count(),1);
  assert.deepEqual(await order(),['IND','OAK','MEM']);
  assert.equal(await page.evaluate(()=>localStorage.getItem('spatchin-airports')),'["IND","OAK","MEM"]');
  await page.reload();
  await page.waitForSelector('.airport-head[data-airport-drag]',{state:'visible'});
  await page.waitForLoadState('networkidle');
  assert.deepEqual(await order(),['IND','OAK','MEM']);
  assert.deepEqual(errors,[]);
 }finally{await context.close();}
});

test('touch pointer drag reorders a single-column mobile dashboard',async()=>{
 const context=await browser.newContext({viewport:{width:390,height:2200},hasTouch:true,isMobile:true});
 const page=await context.newPage(),errors=[];
 page.on('pageerror',error=>errors.push(error.message));
 await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["IND","OAK"]'));
 try{
  await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/dashboard/');
  await page.waitForSelector('.airport-head[data-airport-drag]',{state:'visible'});
  await page.waitForLoadState('networkidle');
  const src=await page.locator('[data-airport="IND"] .icao').boundingBox();
  const dst=await page.locator('[data-airport="OAK"] .icao').boundingBox();
  assert.ok(src&&dst,'both mobile airport codes must be visible');
  const client=await context.newCDPSession(page);
  const x=src.x+src.width/2,y=src.y+src.height/2;
  const dx=dst.x+dst.width/2,dy=dst.y+dst.height/2;
  assert.equal(await page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.closest('.icao')?.textContent,{x,y}),'IND');
  assert.equal(await page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.closest('.icao')?.textContent,{x:dx,y:dy}),'OAK');
  await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
  for(let i=1;i<=10;i++)await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+(dx-x)*i/10,y:y+(dy-y)*i/10}]});
  assert.equal(await page.locator('[data-airport="IND"].is-dragging').count(),1,'touch movement activates header drag');
  // CDP touchMove can return before Chromium dispatches the final frame's pointermove.
  await page.locator('[data-airport="OAK"].is-drop-target').waitFor({state:'visible'});
  assert.equal(await page.locator('[data-airport="OAK"].is-drop-target').count(),1,'touch reaches destination');
  await page.locator('.airport-drag-ghost').waitFor({state:'visible'});
  mkdirSync('screenshots',{recursive:true});
  await page.screenshot({path:'screenshots/ui14-drag-ghost-390.png'});
  await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  assert.equal(await page.locator('.airport-drag-ghost').count(),0);
  assert.deepEqual(await page.locator('.airport').evaluateAll(els=>els.map(el=>el.dataset.airport)),['OAK','IND']);
  assert.equal(await page.evaluate(()=>localStorage.getItem('spatchin-airports')),'["OAK","IND"]');
  await page.locator('[data-airport="OAK"] .icao').tap();
  await page.locator('[data-airport="OAK"] .icao[data-category-open]').waitFor({state:'visible'});
  await page.locator('[data-airport="OAK"] .airport-category-tooltip').waitFor({state:'visible'});
  assert.equal(await page.locator('[data-airport="OAK"] .airport-category-tooltip').isVisible(),true);
  assert.deepEqual(await page.locator('.airport').evaluateAll(els=>els.map(el=>el.dataset.airport)),['OAK','IND']);
  await page.locator('[data-airport="OAK"] .airport-collapse').tap();
  await page.locator('[data-airport="OAK"] .airport-content').waitFor({state:'hidden'});
  assert.equal(await page.locator('[data-airport="OAK"] .icao[data-category-open]').count(),0);
  assert.equal(await page.locator('[data-airport="OAK"] .airport-content').isHidden(),true);
  assert.deepEqual(await page.locator('.airport').evaluateAll(els=>els.map(el=>el.dataset.airport)),['OAK','IND']);
  assert.deepEqual(errors,[]);
 }finally{await context.close();}
});

for(const width of [1440,390])test('ATIS coverage states render at '+width+'px',async()=>{
 const context=await browser.newContext({viewport:{width,height:1000}});
 const page=await context.newPage(),errors=[];
 page.on('pageerror',error=>errors.push(error.message));
 await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["MEM","ORD","ABE"]'));
 const now=new Date().toISOString();
 await context.route('**/data/atis.json?*',route=>route.fulfill({json:{
  retrieved_utc:now,configured_airports:['KMEM','KORD','KLAX','KJFK'],
  airports:{KMEM:[{airport:'KMEM',type:'arr',code:'A',time:'1200',updatedAt:now,datis:'ARR EXP RWY 18R. SYNTHETIC ATIS'}]}
 }}));
 try{
  await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/dashboard/');
  await page.waitForFunction(()=>document.querySelector('[data-airport="MEM"] .atis-label')?.textContent==='LANDING');
  const label=(code,index)=>page.locator('[data-airport="'+code+'"] .atis-label').nth(index).innerText();
  assert.equal(await label('MEM',0),'LANDING');
  assert.match(await label('MEM',1),/UNAVAILABLE/);
  assert.match(await label('ORD',0),/UNAVAILABLE/);
  const excluded=page.locator('[data-airport="ABE"] .atis');
  assert.equal(await excluded.innerText(),'NO ATIS AVAILABLE');
  assert.equal(await excluded.locator('.atis-box,.atis-full,.atis-provider').count(),0);
  assert.equal(await excluded.locator('[data-weather-reload="atis"]').count(),1);
  assert.match(await excluded.getAttribute('title'),/NOT CONFIGURED/);
  assert.equal(await page.locator('[data-airport="ORD"] .atis-provider').innerText(),'UNAVAILABLE');
  assert.doesNotMatch(await page.locator('.atis-provider').allTextContents().then(a=>a.join(' ')),/atis\.info/);
  mkdirSync('screenshots',{recursive:true});
  await excluded.screenshot({path:'screenshots/pass7-no-atis-'+width+'.png'});
  await page.locator('[data-airport="MEM"] .atis-full summary').click();
  assert.match(await page.locator('[data-airport="MEM"] .atis-raw').innerText(),/SYNTHETIC ATIS/);
  const overflow=await page.locator('.atis').evaluateAll(els=>els.map(el=>el.scrollWidth-el.clientWidth));
  assert.ok(overflow.every(n=>n<=1),String(overflow));
  assert.deepEqual(errors,[]);
  mkdirSync('screenshots',{recursive:true});
  await page.screenshot({path:'screenshots/atis-coverage-'+width+'.png',fullPage:true});
 }finally{await context.close();}
});

for(const width of [1440,390])test('current diagram links on the production root at '+width+'px',async()=>{
 const index=JSON.parse(readFileSync('data/airport-diagrams.json','utf8'));
 const context=await browser.newContext({viewport:{width,height:1000}});
 const page=await context.newPage(),errors=[],external=[];
 page.on('pageerror',e=>errors.push(e.message));
 await context.route('**/*',route=>{
  const url=new URL(route.request().url());
  if(url.origin===base)return route.continue();
  if(/fonts\.(googleapis|gstatic)\.com$/.test(url.hostname))return route.abort();
  external.push(url.href);return route.abort();
 });
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["MEM","ORD","LAX","JFK"]'));
 await page.clock.setFixedTime(new Date(index.effective_from_utc));
 try{
  await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/');
  for(const code of ['MEM','ORD','LAX','JFK']){
   const expected='https://aeronav.faa.gov/d-tpp/'+index.cycle+'/'+index.airports[code].pdf_name;
   const card=page.locator('[data-airport="'+code+'"]');
   const link=card.locator('a[href="'+expected+'"]');
   await link.waitFor({state:'visible'});
   assert.equal(await link.count(),1);
   assert.equal(await link.getAttribute('target'),'_blank');
   assert.match(await link.getAttribute('title'),/FAA d-TPP cycle/);
   const geometry=await link.evaluate(el=>{
    const rect=el.getBoundingClientRect(),head=el.closest('.airport-head').getBoundingClientRect();
    const code=el.closest('.airport-head').querySelector('.icao').getBoundingClientRect();
    return {inside:rect.left>=head.left-1&&rect.right<=head.right+1,
     overlap:rect.left<code.right&&code.left<rect.right&&rect.top<code.bottom&&code.top<rect.bottom};
   });
   assert.equal(geometry.inside,true,code);assert.equal(geometry.overlap,false,code);
   const spacing=await link.evaluate(el=>{
    const row=el.closest('.airport-name-row'),name=row.querySelector('.name');
    const nameBox=name.getBoundingClientRect(),linkBox=el.getBoundingClientRect(),arrow=el.querySelector('span').getBoundingClientRect();
    const range=document.createRange();range.selectNodeContents(name);
    const rowBox=row.getBoundingClientRect(),style=getComputedStyle(row);
    return {gap:linkBox.left-nameBox.right,arrowOffset:arrow.left-linkBox.left,extraNameWidth:nameBox.right-range.getBoundingClientRect().right,linkWidth:linkBox.width,rowStartOffset:nameBox.left-rowBox.left,alignment:style.justifyContent};
   });
   // Test actual start alignment, independent of Chromium's CSS keyword serialization.
   assert.ok(Math.abs(spacing.gap-4)<1&&Math.abs(spacing.arrowOffset)<1&&spacing.extraNameWidth<1&&spacing.linkWidth===24&&Math.abs(spacing.rowStartOffset)<1,JSON.stringify({code,...spacing}));
  }
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
  mkdirSync('screenshots',{recursive:true});
  await page.screenshot({path:'screenshots/airport-diagrams-'+width+'.png',fullPage:true});
  await page.clock.setFixedTime(new Date(index.effective_to_utc));
  await page.reload();
  await page.locator('[data-airport="ORD"] a[aria-label^="Find FAA diagram"]').waitFor({state:'visible'});
  assert.equal(await page.locator('[data-airport="ORD"] a[href$=".PDF"]').count(),0);
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
 }finally{await context.close();}
});

for(const width of [1440,390])test('uniform linked weather panels at '+width+'px',async()=>{
 const context=await browser.newContext({viewport:{width,height:1000}}),page=await context.newPage(),errors=[],external=[];
 const now=new Date(),stamp=now.toISOString(),seconds=Math.floor(now.getTime()/1000);
 const raw='SPECI KMEM 270805Z 27008KT 10SM FEW033 OVC041 04/01 A2995 RMK AO2 SYNTHETIC';
 const taf='TAF KMEM 270520Z 2706/2812 29011G18KT P6SM VCSH BKN015 OVC025 FM271000 28010G18KT P6SM SCT025 BKN050 PROB30 TEMPO 2712/2716 4SM -SHRA BR OVC010 BKN020 SCT030 OVC040';
 await context.route('**/*',r=>{if(new URL(r.request().url()).origin===base)return r.continue();if(/fonts\.(googleapis|gstatic)\.com/.test(r.request().url()))return r.abort();external.push(r.request().url());return r.abort();});
 page.on('pageerror',e=>errors.push(e.message));
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["MEM"]'));
 await context.route('**/data/metars.json?*',r=>r.fulfill({json:{updated_utc:stamp,metars:[{icaoId:'KMEM',obsTime:seconds,wdir:270,wspd:8,fltCat:'VFR',rawOb:raw}]}}));
 await context.route('**/data/tafs.json?*',r=>r.fulfill({json:{updated_utc:stamp,tafs:[{icaoId:'KMEM',issueTime:new Date(now.getTime()-3600000).toISOString(),validTimeFrom:seconds-1800,validTimeTo:seconds+36000,rawTAF:taf}]}}));
 await context.route('**/data/atis.json?*',r=>r.fulfill({json:{retrieved_utc:stamp,configured_airports:['KMEM'],airports:{KMEM:[{type:'combined',code:'R',time:'0754',updatedAt:stamp,datis:'SYNTHETIC ATIS. LANDING RWY 36C. DEP EXP RWYS 36L 36C 36R.'}]}}}));
 await context.route('**/data/notams.json*',r=>r.fulfill({json:{retrieved_utc:stamp,airports:{KMEM:{completeness:'UNKNOWN',notices:[]}}}}));
 try{
  await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/dashboard/');
  const mem=page.locator('[data-airport="MEM"]');
  await mem.locator('.metar-raw a').waitFor();await mem.locator('.taf-raw a').waitFor();
  await page.waitForFunction(()=>document.querySelector('.atis-value')?.textContent==='36C');
  assert.deepEqual(await mem.locator('.atis-label').allTextContents(),['LANDING','DEPARTING']);
  assert.equal(await mem.locator('.metar-raw').textContent(),raw.replace('SPECI KMEM','METAR SPECI'));
  assert.equal(await mem.locator('.metar-body').textContent(),'METAR SPECI 270805Z 27008KT 10SM FEW033 OVC041 04/01 A2995');
  assert.equal(await mem.locator('.metar-remarks').textContent(),'RMK AO2 SYNTHETIC');
  assert.deepEqual((await mem.locator('.taf-raw').textContent()).split(/\s+/),taf.replace('TAF KMEM','TAF').split(/\s+/));
  assert.equal(await mem.locator('.metar-raw a').textContent(),'METAR');
  assert.equal(await mem.locator('.taf-raw a').textContent(),'TAF');
  const layout=await mem.locator('.taf-raw').evaluate(el=>{
   const left=el.getBoundingClientRect().left,groups=[...el.querySelectorAll('.taf-group')];
   const button=el.closest('.taf').querySelector('.weather-reload').getBoundingClientRect();
   const overlap=(a,b)=>a.left<b.right-.5&&b.left<a.right-.5&&a.top<b.bottom-.5&&b.top<a.bottom-.5;
   let collision=false,wrapped=false;
   const measurements=groups.map((group,i)=>{
    const walker=document.createTreeWalker(group,NodeFilter.SHOW_TEXT),rows=new Map();
    while(walker.nextNode()){
     const n=walker.currentNode;
     for(let k=0;k<n.length;k++){
      if(/\s/.test(n.textContent[k]))continue;
      const range=document.createRange();range.setStart(n,k);range.setEnd(n,k+1);
      const r=range.getBoundingClientRect();
      if(r.width<=0)continue;
      if(overlap(r,button))collision=true;
      const y=Math.round(r.top);
      rows.set(y,Math.min(rows.get(y)??Infinity,r.left));
     }
    }
    if(i>0&&rows.size>1)wrapped=true;
    const indent=i?parseFloat(getComputedStyle(group).paddingLeft):0;
    return {indent,offsets:[...rows.values()].map(x=>x-left),font:getComputedStyle(group).fontSize};
   });
   return {measurements,collision,wrapped,font:getComputedStyle(el).fontSize,padding:parseFloat(getComputedStyle(el.closest('.taf-copy')).paddingRight)};
  });
  assert.equal(layout.measurements.length,3);
  assert.equal(layout.collision,false,JSON.stringify(layout));
  assert.equal(layout.padding,0);
  assert.ok(layout.measurements[0].offsets.every(x=>Math.abs(x)<1),JSON.stringify(layout));
  for(const group of layout.measurements.slice(1)){
   assert.ok(group.indent>0&&group.offsets.every(x=>Math.abs(x-group.indent)<1),JSON.stringify(layout));
   assert.equal(group.font,layout.font);
  }
  assert.ok(layout.measurements[1].indent>0,JSON.stringify(layout));
  assert.ok(Math.abs(layout.measurements[2].indent-2*layout.measurements[1].indent)<1,JSON.stringify(layout));
  if(width===390)assert.ok(layout.wrapped,JSON.stringify(layout));
  mkdirSync('screenshots',{recursive:true});
  await mem.locator('.taf').screenshot({path:'screenshots/taf-wrap-'+width+'.png'});
  assert.equal(await mem.locator('.weather-source,.weather-badge,.taf>strong,.metar-status,.taf-status,.report-fallback').count(),0);
  await page.locator('#scan-toggle').click();
  await page.locator('#scan-terms').fill('SPECI 270805Z, TAF 270520Z');
  assert.equal(await page.locator('#scan-count').textContent(),'0 / 2 matches');
  await page.locator('#scan-next').click();
  assert.equal((await mem.locator('.metar-raw mark.scan-current').allTextContents()).join(''),'SPECI 270805Z');
  await page.locator('#scan-next').click();
  assert.equal((await mem.locator('.taf-raw mark.scan-current').allTextContents()).join(''),'TAF 270520Z');
  await page.locator('#scan-terms').fill('');await page.locator('#scan-toggle').click();
  assert.equal(await mem.locator('.metar-raw a').textContent(),'METAR');
  assert.equal(await mem.locator('.taf-raw a').textContent(),'TAF');
  await page.evaluate(()=>{scrollTo(0,0);const banner=document.createElement('div');banner.className='synthetic-banner';banner.textContent='SYNTHETIC VISUAL TEST — NOT LIVE AVIATION DATA';document.querySelector('header').after(banner);});
  mkdirSync('screenshots',{recursive:true});
  await page.screenshot({path:'screenshots/weather-panels-'+width+'.png'});
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
 }finally{await context.close();}
});

for(const width of [1440,390])test('explicit MEM visual approach configuration renders on the production root at '+width+'px',async()=>{
 const context=await browser.newContext({viewport:{width,height:1000}});
 const page=await context.newPage(),errors=[];
 page.on('pageerror',error=>errors.push(error.message));
 await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["MEM"]'));
 const now=new Date().toISOString();
 await context.route('**/data/atis.json?*',route=>route.fulfill({json:{
  retrieved_utc:now,configured_airports:['KMEM'],
  airports:{KMEM:[{airport:'KMEM',type:'combined',code:'O',time:'0054',updatedAt:now,datis:'SYNTHETIC ATIS. SIMUL VISUAL APCHS IN USE RY 18L, 18R. SIMUL DEPS IN USE RY 18R 18C 18L. RWY 27 CONDITION CODES 5 5 5.'}]}
 }}));
 try{
  await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/');
  const panel=page.locator('[data-airport="MEM"] .atis');
  await page.waitForFunction(()=>document.querySelector('[data-airport="MEM"] .atis-value')?.textContent==='18L · 18R');
  assert.deepEqual(await panel.locator('.atis-label').allTextContents(),['LANDING','DEPARTING']);
  assert.deepEqual(await panel.locator('.atis-value').allTextContents(),['18L · 18R','18R · 18C · 18L']);
  await panel.locator('summary').click();
  assert.match(await panel.locator('.atis-raw').innerText(),/SIMUL VISUAL APCHS IN USE RY 18L, 18R/);
  assert.equal(await panel.getByRole('link',{name:'ATIS',exact:true}).getAttribute('href'),'https://atis.info/KMEM');
  assert.deepEqual(await panel.locator('.atis-full > p').allTextContents(),[
   'COMBINED · INFO O · 0054Z',
   'SYNTHETIC ATIS. SIMUL VISUAL APCHS IN USE RY 18L, 18R. SIMUL DEPS IN USE RY 18R 18C 18L. RWY 27 CONDITION CODES 5 5 5.'
  ]);
  assert.equal(await page.locator('.source-limitations').count(),0);
  assert.ok(await panel.evaluate(el=>el.scrollWidth-el.clientWidth<=1));
  assert.deepEqual(errors,[]);
  mkdirSync('screenshots',{recursive:true});
  await panel.screenshot({path:'screenshots/mem-visual-approach-'+width+'.png'});
 }finally{await context.close();}
});

for(const width of [1440,390])test('ATL split ATIS runway lists render on the production root at '+width+'px',async()=>{
 const context=await browser.newContext({viewport:{width,height:1000}});
 const page=await context.newPage(),errors=[];
 page.on('pageerror',error=>errors.push(error.message));
 await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["ATL"]'));
 const now=new Date().toISOString();
 await context.route('**/data/atis.json?*',route=>route.fulfill({json:{
  retrieved_utc:now,configured_airports:['KATL'],airports:{KATL:[
   {airport:'KATL',type:'arr',code:'C',time:'0152',updatedAt:now,datis:'SYNTHETIC ATIS. SIMULTANEOUS APCHS IN USE VIS 26R, VIS 27L, VIS 28. NOTAMS... RWY 9R OTS.'},
   {airport:'KATL',type:'dep',code:'P',time:'0152',updatedAt:now,datis:'SYNTHETIC ATIS. SIMUL DEPS, DEPG RWYS, 26L, 27R. XPECT RNAV OFF THE GROUND DEPTG RWY 26L. NOTAMS... TWY R10 CLSD.'}
  ]}
 }}));
 try{
  await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/');
  const panel=page.locator('[data-airport="ATL"] .atis');
  await page.waitForFunction(()=>document.querySelector('[data-airport="ATL"] .atis-value')?.textContent==='26R · 27L · 28');
  assert.deepEqual(await panel.locator('.atis-label').allTextContents(),['LANDING','DEPARTING']);
  assert.deepEqual(await panel.locator('.atis-value').allTextContents(),['26R · 27L · 28','26L · 27R']);
  const geometry=await page.evaluate(()=>{
   const el=document.querySelector('[data-airport="ATL"] .atis');
   const issue=el.querySelector('.atis-issue strong'),info=el.querySelector('.atis-info'),value=el.querySelector('.atis-value');
   const reload=el.querySelector('.weather-reload').getBoundingClientRect(),grid=el.querySelector('.atis-runways').getBoundingClientRect();
   const summary=el.querySelector('.atis-full summary');
   return {issueFirst:Boolean(issue.compareDocumentPosition(info)&Node.DOCUMENT_POSITION_FOLLOWING),
    issueColor:getComputedStyle(issue).color,valueColor:getComputedStyle(value).color,infoColor:getComputedStyle(info).color,
    issueSize:parseFloat(getComputedStyle(issue).fontSize),infoSize:parseFloat(getComputedStyle(info).fontSize),
    weight:getComputedStyle(value).fontWeight,marker:getComputedStyle(summary).display,
    reloadSize:[reload.width,reload.height],reloadClear:reload.bottom<=grid.top+1};
  });
  assert.equal(geometry.issueFirst,true);
  assert.equal(geometry.issueColor,geometry.valueColor);
  assert.notEqual(geometry.infoColor,geometry.valueColor);
  assert.ok(geometry.infoSize<geometry.issueSize);
  assert.equal(geometry.weight,'700');
  assert.equal(geometry.marker,'list-item');
  assert.ok(geometry.reloadSize.every(n=>n>=44)&&geometry.reloadClear);
  // A wide viewport can still contain narrow airport panels. Exercise card width directly.
  const narrow=await panel.evaluate(el=>{
   const old=el.style.width;el.style.width='240px';
   const boxes=[...el.querySelectorAll('.atis-box')];
   const result={stacked:boxes[1].getBoundingClientRect().top>=boxes[0].getBoundingClientRect().bottom,
    overflow:Math.max(el.scrollWidth-el.clientWidth,...boxes.map(b=>b.scrollWidth-b.clientWidth))};
   el.style.width=old;return result;
  });
  assert.equal(narrow.stacked,true);assert.ok(narrow.overflow<=1);
  await panel.locator('summary').click();
  assert.equal(await panel.locator('.atis-raw').count(),2);
  assert.equal(await panel.getByRole('link',{name:'ATIS',exact:true}).getAttribute('href'),'https://atis.info/KATL');
  assert.equal(await panel.locator('.atis-full > p').count(),4);
  assert.equal(await panel.locator('.atis-full a').count(),0);
  assert.doesNotMatch(await panel.locator('.atis-full').innerText(),/Configured airport|source update:|Snapshot retrieved:|Original ATIS source|Do not use for real world/);
  assert.ok(await panel.evaluate(el=>el.scrollWidth-el.clientWidth<=1));
  assert.deepEqual(errors,[]);
  mkdirSync('screenshots',{recursive:true});
  await panel.screenshot({path:'screenshots/atl-split-atis-'+width+'.png'});
 }finally{await context.close();}
});

for(const width of [1440,390])test('UI9 manual weather refresh and runway disclosure at '+width+'px',async()=>{
 const context=await browser.newContext({viewport:{width,height:1000}});
 await context.addCookies([{name:'synthetic',value:'not-sent',url:'https://api.spatchin.com'}]);
 const page=await context.newPage(),errors=[],external=[],requests={metar:0,taf:0,atis:0},live={metar:0,taf:0},fail=new Set();
 let older=false;
 const now=Date.now(),epoch=t=>Math.floor(t/1000),stamp=t=>new Date(t).toISOString();
 const stations=['KMEM','KORD'];
 let release=()=>{},holdMetar=false;
 const pending=new Promise(resolve=>{release=resolve;});
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["MEM","ORD"]'));
 await context.route('**/*',async r=>{
  const url=new URL(r.request().url());
  if(url.origin===dashboardOrigin)return r.fulfill({response:await context.request.get(base+url.pathname+url.search)});
  // Block existing font assets too, but distinguish them from unexpected external requests.
  if(['fonts.googleapis.com','fonts.gstatic.com'].includes(url.hostname))return r.abort();
  external.push(url.href);return r.abort();
 });
 for(const [kind,file] of [['metar','metars'],['taf','tafs'],['atis','atis']]){
  await context.route('**/data/'+file+'.json?*',async r=>{
   const n=++requests[kind],when=now-600000+n*60000;
   if(kind==='metar'&&holdMetar)await pending;
   if(fail.has(kind))return r.fulfill({status:503,body:'offline synthetic failure'});
   const speed=5+n;
   const payload=kind==='metar'?{updated_utc:stamp(when),metars:stations.map(icaoId=>({icaoId,obsTime:epoch(when),wdir:90,wspd:speed,fltCat:'VFR',rawOb:'METAR '+icaoId+' SYNTHETIC METAR-'+n+' 090'+String(speed).padStart(2,'0')+'KT 10SM CLR'}))}:
    kind==='taf'?{updated_utc:stamp(when),tafs:stations.map(icaoId=>({icaoId,issueTime:stamp(when),validTimeFrom:epoch(now-3600000),validTimeTo:epoch(now+12*3600000),rawTAF:'TAF '+icaoId+' SYNTHETIC TAF-'+n+' 090'+String(speed).padStart(2,'0')+'KT P6SM SKC',fcsts:[{timeFrom:epoch(now-3600000),timeTo:epoch(now+12*3600000),fcstChange:null,wdir:90,wspd:speed}]}))}:
    {retrieved_utc:stamp(when),configured_airports:stations,airports:Object.fromEntries(stations.map(s=>[s,[{type:'combined',code:'Q',time:'0254',updatedAt:stamp(when),datis:'SYNTHETIC ATIS-'+n+'. LANDING RWY 18R. DEP EXP RWYS 36L.'}]]))};
   return r.fulfill({json:payload});
  });
 }
 await context.route(liveRefreshUrl,async r=>{
  const query=new URL(r.request().url()).searchParams,kind=query.get('product'),station=query.get('station');
  assert.equal(r.request().method(),'POST');assert.ok(stations.includes(station));assert.ok(kind in live);
  assert.equal(r.request().headers().origin,dashboardOrigin);
  assert.equal((await r.request().allHeaders()).cookie,undefined);
  const headers={'Access-Control-Allow-Origin':dashboardOrigin};
  const n=++live[kind]+1,when=now-600000+(older?1:n)*60000,speed=5+n;
  if(kind==='metar'&&holdMetar)await pending;
  if(fail.has(kind))return r.fulfill({status:503,headers,body:'offline synthetic failure'});
  const report=kind==='metar'?{icaoId:station,obsTime:epoch(when),wdir:90,wspd:speed,fltCat:'VFR',rawOb:'METAR '+station+' SYNTHETIC METAR-'+n+' 090'+String(speed).padStart(2,'0')+'KT 10SM CLR'}:{icaoId:station,issueTime:stamp(when),validTimeFrom:epoch(now-3600000),validTimeTo:epoch(now+12*3600000),rawTAF:'TAF '+station+' SYNTHETIC TAF-'+n+' 090'+String(speed).padStart(2,'0')+'KT P6SM SKC',fcsts:[{timeFrom:epoch(now-3600000),timeTo:epoch(now+12*3600000),fcstChange:null,wdir:90,wspd:speed}]};
  return r.fulfill({headers,json:{product:kind,station,report}});
 });
 page.on('pageerror',e=>errors.push(e.message));
 try{
  await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(dashboardOrigin+'/');
  const mem=page.locator('[data-airport="MEM"]'),ord=page.locator('[data-airport="ORD"]');
  const reload=kind=>mem.locator('[data-weather-reload="'+kind+'"]');
  const raw=(card,kind)=>card.locator('.'+kind+'-raw');
  for(const kind of ['metar','taf','atis'])await raw(mem,kind).filter({hasText:kind.toUpperCase()+'-1'}).waitFor({state:'attached'});
  assert.deepEqual(requests,{metar:1,taf:1,atis:1});
  assert.deepEqual(live,{metar:0,taf:0});
  const panel=mem.locator('.runway-panel');
  assert.equal(await panel.getAttribute('open'),null);
  assert.equal(await mem.locator('.forecast-controls').isVisible(),false);
  assert.equal(await panel.locator('summary').innerText(),'RUNWAY WIND COMPONENTS');
  assert.equal(await mem.locator('.atis-top h3 a').textContent(),'ATIS');
  assert.equal(await mem.locator('.atis-top h3 a').getAttribute('href'),'https://atis.info/KMEM');
  assert.equal(await mem.locator('.atis-full a').count(),0);
  const geometry=await mem.evaluate(el=>{
   const overlap=(a,b)=>a.left<b.right-.5&&b.left<a.right-.5&&a.top<b.bottom-.5&&b.top<a.bottom-.5;
   return [...el.querySelectorAll('[data-weather-reload]')].map(b=>{
    const p=b.closest('.metar-panel,.taf,.atis'),r=b.getBoundingClientRect(),box=p.getBoundingClientRect();
    const walker=document.createTreeWalker(p,NodeFilter.SHOW_TEXT);let collision=false;
    while(walker.nextNode()){
     const n=walker.currentNode;if(!n.textContent.trim()||n.parentElement.closest('button'))continue;
     const range=document.createRange();range.selectNodeContents(n);
     if([...range.getClientRects()].some(x=>x.width>0&&x.height>0&&overlap(r,x)))collision=true;
    }
    return {kind:b.dataset.weatherReload,inside:r.left>=box.left-.5&&r.right<=box.right+.5&&r.top>=box.top-.5&&r.bottom<=box.bottom+.5,width:r.width,height:r.height,color:getComputedStyle(b).color,collision};
   });
  });
  assert.equal(geometry.length,3);
  const aligned=await mem.evaluate(el=>[...el.querySelectorAll('.weather-reload,.notam-reload')].map(b=>{const r=b.getBoundingClientRect(),p=b.closest('.metar-panel,.taf,.atis,.notam-summary').getBoundingClientRect();return [r.right,r.top-p.top,r.width,r.height];}));
  assert.equal(aligned.length,4);assert.ok(aligned.every(x=>x.every((v,i)=>Math.abs(v-aligned[0][i])<.5)),JSON.stringify(aligned));
  assert.equal(await mem.locator('.icao').evaluate(el=>getComputedStyle(el).color),'rgb(255, 255, 255)');
  const toggleCard=mem.locator('[data-airport-collapse]');
  assert.equal(await toggleCard.evaluate(el=>getComputedStyle(el).color),'rgb(255, 255, 255)');
  assert.equal(await toggleCard.getAttribute('aria-expanded'),'true');
  await toggleCard.press('Enter');assert.equal(await toggleCard.getAttribute('aria-expanded'),'false');assert.equal(await mem.locator('.airport-content').isHidden(),true);
  assert.equal(await mem.locator('.airport-category-rail').isVisible(),true);
  assert.equal(await mem.locator('.airport-category-rail').textContent(),'VFR');
  assert.equal(await mem.locator('.icao').evaluate(el=>getComputedStyle(el).color),'rgb(255, 255, 255)');
  assert.equal(await toggleCard.evaluate(el=>getComputedStyle(el).color),'rgb(255, 255, 255)');
  assert.equal(await mem.locator('.collapsed-weather-summary').isVisible(),true);
  await ord.locator('[data-weather-reload="metar"]').click();
  await raw(ord,'metar').filter({hasText:'METAR-2'}).waitFor();
  assert.equal(await toggleCard.getAttribute('aria-expanded'),'false');
  mkdirSync('screenshots',{recursive:true});
  await mem.screenshot({path:'screenshots/ui11-collapsed-'+width+'.png'});
  await mem.locator('.icao').focus();
  assert.equal(await mem.locator('.airport-category-tooltip').isVisible(),true);
  assert.equal(await mem.evaluate(el=>getComputedStyle(el).overflow),'visible');
  await toggleCard.press('Space');assert.equal(await mem.locator('.airport-content').isVisible(),true);
  assert.equal(await toggleCard.getAttribute('aria-expanded'),'true');
  const code=mem.locator('.icao'),tooltip=mem.locator('.airport-category-tooltip');
  await code.hover();assert.equal(await tooltip.isVisible(),true);
  assert.equal(await tooltip.textContent(),'VFR');
  await mem.locator('.airport-head').screenshot({path:'screenshots/ui12-category-'+width+'.png'});
  await page.mouse.move(0,0);await code.focus();assert.equal(await tooltip.isVisible(),true);
  await toggleCard.focus();assert.equal(await tooltip.isHidden(),true);
  assert.equal(await mem.locator('.airport-actions button').count(),1);
  assert.equal(await mem.locator('.airport-remove svg path').getAttribute('stroke-width'),'1');
  assert.ok(geometry.every(x=>x.inside&&x.width===44&&x.height===44&&x.color==='rgb(79, 209, 230)'&&!x.collision),JSON.stringify(geometry));
  for(const kind of ['metar','taf','atis'])assert.equal(await reload(kind).locator('svg').innerHTML(),await mem.locator('.notam-reload svg').innerHTML());
  mkdirSync('screenshots',{recursive:true});
  await mem.screenshot({path:'screenshots/pass9-weather-collapsed-'+width+'.png'});
  await panel.locator('summary').click();
  await mem.locator('.atis-full summary').click();
  holdMetar=true;
  await reload('metar').click();
  await page.waitForFunction(()=>document.querySelector('#weather-reload-metar-MEM')?.getAttribute('aria-disabled')==='true');
  assert.equal(await ord.locator('[data-weather-reload="metar"]').getAttribute('aria-disabled'),'false');
  await reload('metar').evaluate(el=>el.click());
  release();holdMetar=false;
  await raw(mem,'metar').filter({hasText:'METAR-3'}).waitFor();
  assert.deepEqual(requests,{metar:1,taf:1,atis:1});assert.deepEqual(live,{metar:2,taf:0});
  assert.match(await raw(ord,'metar').textContent(),/METAR-2/);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'weather-reload-metar-MEM');
  for(const kind of ['taf','atis']){
   await reload(kind).click();
   await raw(mem,kind).filter({hasText:kind.toUpperCase()+'-2'}).waitFor();
   assert.match(await raw(ord,kind).textContent(),new RegExp(kind.toUpperCase()+(kind==='taf'?'-1':'-2')));
  }
  assert.deepEqual(requests,{metar:1,taf:1,atis:2});assert.deepEqual(live,{metar:2,taf:1});
  assert.equal(await panel.getAttribute('open'),'');
  assert.equal(await mem.locator('.atis-full').getAttribute('open'),'');
  assert.equal(await ord.locator('.runway-panel').getAttribute('open'),null);
  await mem.screenshot({path:'screenshots/pass9-weather-expanded-'+width+'.png'});
  for(const [kind,warning] of [['metar','.metar-retained'],['taf','.taf-retained'],['atis','.atis-retained']]){
   fail.add(kind);await reload(kind).click();
   if(kind==='atis')await mem.locator(warning).waitFor();
   else{
    await page.waitForFunction(kind=>document.querySelector('#weather-reload-'+kind+'-MEM')?.getAttribute('aria-disabled')==='false',kind);
    assert.equal(await mem.locator(warning).count(),0);
   }
   assert.match(await raw(mem,kind).textContent(),new RegExp(kind.toUpperCase()+(kind==='metar'?'-3':'-2')));
   assert.equal(await reload(kind).getAttribute('aria-disabled'),'false');
   fail.delete(kind);await reload(kind).click();
   await raw(mem,kind).filter({hasText:kind.toUpperCase()+(kind==='metar'?'-5':'-4')}).waitFor();
   assert.equal(await mem.locator(warning).count(),0);
  }
  assert.deepEqual(requests,{metar:1,taf:1,atis:4});assert.deepEqual(live,{metar:4,taf:3});
  older=true;
  await reload('metar').click();
  await page.waitForFunction(()=>document.querySelector('#weather-reload-metar-MEM')?.getAttribute('aria-disabled')==='false');
  assert.match(await raw(mem,'metar').textContent(),/METAR-5/);
  assert.equal(await mem.locator('.metar-retained').count(),0);
  assert.equal(await panel.getAttribute('open'),'');
  assert.equal(await mem.locator('.atis-full').getAttribute('open'),'');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
 }finally{release();await context.close();}
});

test('independent airport columns preserve order, disclosure, SCAN and reordering',async()=>{
 const context=await browser.newContext({viewport:{width:1440,height:1400},hasTouch:true});
 const page=await context.newPage(),errors=[],external=[],loops=[];
 const initial=['ORD','JFK','DTW','MEM','ATL','ORF'],stations=initial.map(code=>'K'+code),now=new Date();
 let metarVersion=0;
 page.on('pageerror',error=>errors.push(error.message));
 page.on('console',message=>{if(/ResizeObserver loop/i.test(message.text()))loops.push(message.text());});
 await context.addInitScript(order=>{if(localStorage.getItem('spatchin-airports')===null)localStorage.setItem('spatchin-airports',JSON.stringify(order));},initial);
 await context.route('**/*',route=>{
  const url=new URL(route.request().url());
  if(url.origin===base)return route.continue();
  if(!/fonts\.(googleapis|gstatic)\.com$/.test(url.hostname))external.push(url.href);
  return route.abort();
 });
 await context.route('**/data/metars.json?*',route=>{
  metarVersion++;
  return route.fulfill({json:{updated_utc:now.toISOString(),metars:stations.map(icaoId=>({
   icaoId,obsTime:Math.floor(now.getTime()/1000)-60,wdir:150,wspd:6,fltCat:'VFR',
   rawOb:'METAR '+icaoId+' SYNTHETIC UI13-'+icaoId.slice(1)+'-ONLY 15006KT 10SM CLR'+(icaoId==='KORD'&&metarVersion>1?' UI13-LONG '.repeat(80):'')
  }))}});
 });
 await context.route('**/data/atis.json?*',route=>route.fulfill({json:{retrieved_utc:now.toISOString(),configured_airports:stations,airports:Object.fromEntries(stations.map(s=>[s,[{type:'combined',code:'Q',time:'0254',updatedAt:now.toISOString(),datis:'SYNTHETIC. LANDING RWY 18R. DEP EXP RWYS 36L. '+'SYNTHETIC ATIS TEST '.repeat(40)}]]))}}));
 await context.route('**/data/notams.json*',route=>route.fulfill({json:{retrieved_utc:now.toISOString(),airports:Object.fromEntries(stations.map(s=>[s,{completeness:'UNKNOWN',notices:[{number:'1/1',text:'SYNTHETIC TEST NOTICE',formatted_texts:[{type:'LOCAL_FORMAT',text:'SYNTHETIC TEST NOTICE '.repeat(50)}]}]}]))}}));
 await context.route(liveRefreshUrl,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':base},json:{product:'metar',station:'KORD',report:{icaoId:'KORD',obsTime:Math.floor(now.getTime()/1000),wdir:150,wspd:6,fltCat:'VFR',rawOb:'METAR KORD SYNTHETIC UI13-ORD-ONLY 15006KT 10SM CLR'+' UI13-LONG '.repeat(80)}}}));
 const card=code=>page.locator('[data-airport="'+code+'"]');
 const toggle=code=>card(code).locator('.airport-collapse').click();
 const order=()=>page.locator('#cards > .airport').evaluateAll(els=>els.map(el=>el.dataset.airport));
 const layout=async(columns,count=6)=>{
  const handle=await page.waitForFunction(({columns,count})=>{
   const root=document.querySelector('#cards'),style=getComputedStyle(root),r=root.getBoundingClientRect(),gap=parseFloat(style.rowGap);
   const items=[...root.querySelectorAll(':scope > .airport')];
   if(items.length!==count||style.gridTemplateColumns.split(' ').length!==columns||root.hasAttribute('data-masonry')!==(columns>1&&count>0))return false;
   const boxes=items.map(el=>{const b=el.getBoundingClientRect();return {code:el.dataset.airport,left:b.left-r.left,top:b.top-r.top,right:b.right-r.left,bottom:b.bottom-r.top,height:b.height};});
   const close=(a,b)=>Math.abs(a-b)<1;
   if(!boxes.every((b,i)=>i<columns?close(b.top,0)&&(i===0?close(b.left,0):close(b.left,boxes[i-1].right+parseFloat(style.columnGap))):close(b.left,boxes[i-columns].left)&&close(b.top,boxes[i-columns].bottom+gap)))return false;
   if(!close(r.height,boxes.length?Math.max(...boxes.map(b=>b.bottom)):0)||document.querySelector('.sources').getBoundingClientRect().top<r.bottom-1||document.querySelector('footer').getBoundingClientRect().top<r.bottom-1||document.documentElement.scrollWidth>innerWidth+1)return false;
   return Object.fromEntries(boxes.map(b=>[b.code,b]));
  },{columns,count});
  const value=await handle.jsonValue();await handle.dispose();return value;
 };
 const unchanged=(before,after,codes)=>codes.forEach(code=>assert.ok(Math.abs(before[code].top-after[code].top)<1,code+' moved across columns'));
 try{
  await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/');
  await card('JFK').locator('.metar-raw').filter({hasText:'UI13-JFK-ONLY'}).waitFor();
  await page.waitForLoadState('networkidle');
  assert.deepEqual(await order(),initial);
  const expanded=await layout(3);
  await toggle('JFK');
  const collapsed=await layout(3);
  assert.ok(collapsed.ATL.top<expanded.ATL.top-1);
  unchanged(expanded,collapsed,['MEM','ORF']);
  mkdirSync('screenshots',{recursive:true});
  await page.screenshot({path:'screenshots/ui13-independent-columns-1440.png',fullPage:true});
  await toggle('JFK');
  const restored=await layout(3);
  assert.ok(restored.ATL.top>collapsed.ATL.top+1);
  unchanged(collapsed,restored,['MEM','ORF']);
  await card('ORD').locator('.atis-full summary').click();
  const atis=await layout(3);
  assert.ok(atis.MEM.top>restored.MEM.top+1);
  unchanged(restored,atis,['ATL','ORF']);
  await card('DTW').locator('.airport-notam-list > summary').click();
  const notam=await layout(3);
  assert.ok(notam.ORF.top>atis.ORF.top+1);
  unchanged(atis,notam,['MEM','ATL']);
  await card('JFK').locator('.runway-panel > summary').click();
  const runway=await layout(3);
  assert.ok(runway.ATL.top>notam.ATL.top+1);
  unchanged(notam,runway,['MEM','ORF']);
  await toggle('JFK');
  const beforeRefresh=await layout(3);
  await card('ORD').locator('[data-weather-reload="metar"]').click();
  await card('ORD').locator('.metar-raw').filter({hasText:'UI13-LONG'}).waitFor();
  const refreshed=await layout(3);
  assert.ok(refreshed.MEM.top>beforeRefresh.MEM.top+1);
  unchanged(beforeRefresh,refreshed,['ATL','ORF']);
  assert.equal(await card('JFK').locator('.airport-collapse').getAttribute('aria-expanded'),'false');
  assert.equal(await card('ORD').locator('.atis-full').getAttribute('open'),'');
  assert.equal(await card('DTW').locator('.airport-notam-list').getAttribute('open'),'');
  await page.locator('#scan-toggle').click();
  await page.locator('#scan-terms').fill('UI13-JFK-ONLY');
  await card('JFK').locator('mark[data-scan-match]').waitFor({state:'attached'});
  await page.locator('#scan-next').click();
  await layout(3);
  assert.equal(await card('JFK').locator('.airport-collapse').getAttribute('aria-expanded'),'true');
  assert.ok(await card('JFK').locator('mark.scan-current').first().evaluate(el=>{const b=el.getBoundingClientRect();return b.bottom>0&&b.top<innerHeight;}));
  await page.locator('#scan-terms').fill('');
  await page.locator('#scan-toggle').click();
  await toggle('JFK');
  await layout(3);
  // Cross-column pointer reorder uses actual positions, with ATL below a collapsed JFK.
  await page.evaluate(()=>window.scrollTo(0,0));
  const src=await card('ATL').locator('.icao').boundingBox(),dst=await card('ORD').locator('.icao').boundingBox();
  assert.ok(src&&dst);
  await page.mouse.move(src.x+src.width/2,src.y+src.height/2);
  await page.mouse.down();
  await page.mouse.move(dst.x+dst.width/2,dst.y+dst.height/2,{steps:12});
  await page.locator('[data-airport="ORD"].is-drop-target').waitFor({state:'visible'});
  await page.mouse.up();
  const moved=['ATL','ORD','JFK','DTW','MEM','ORF'];
  await layout(3);
  assert.deepEqual(await order(),moved);
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('spatchin-airports'))),moved);
  // Keyboard reordering must still work without changing the saved-order contract.
  await card('ATL').locator('.airport-head').press('ArrowRight');
  const keyed=['ORD','ATL','JFK','DTW','MEM','ORF'];
  await layout(3);
  assert.deepEqual(await order(),keyed);
  for(const [width,columns] of [[1121,3],[1120,2],[761,2],[760,1],[390,1],[1440,3]]){
   await page.setViewportSize({width,height:1400});
   await layout(columns);
   assert.deepEqual(await order(),keyed);
   if(width===1120||width===390)await page.screenshot({path:'screenshots/ui13-columns-'+width+'.png',fullPage:true});
  }
  await card('ORF').locator('.airport-remove').click();
  await layout(3,5);
  assert.deepEqual(await order(),keyed.slice(0,-1));
  await page.locator('#iata').fill('ORF');
  await page.locator('#add-form button').click();
  await layout(3);
  assert.deepEqual(await order(),keyed);
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('spatchin-airports'))),keyed);
  // Touch hit-testing on the calculated two-column layout.
  await page.setViewportSize({width:1120,height:1400});
  await layout(2);
  await page.evaluate(()=>window.scrollTo(0,0));
  const touchSrc=await card('ORD').locator('.icao').boundingBox(),touchDst=await card('ATL').locator('.icao').boundingBox();
  assert.ok(touchSrc&&touchDst);
  const sx=touchSrc.x+touchSrc.width/2,sy=touchSrc.y+touchSrc.height/2,dx=touchDst.x+touchDst.width/2,dy=touchDst.y+touchDst.height/2;
  const client=await context.newCDPSession(page);
  await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:sx,y:sy}]});
  for(let i=1;i<=10;i++)await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:sx+(dx-sx)*i/10,y:sy+(dy-sy)*i/10}]});
  await page.locator('[data-airport="ATL"].is-drop-target').waitFor({state:'visible'});
  await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await page.waitForFunction(()=>JSON.parse(localStorage.getItem('spatchin-airports'))[0]==='ATL');
  await layout(2);
  assert.deepEqual(await order(),moved);
  await page.reload();
  await page.waitForLoadState('networkidle');
  await layout(2);
  assert.deepEqual(await order(),moved);
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);assert.deepEqual(loops,[]);
 }finally{await context.close();}
});

test('airport grid remains usable without ResizeObserver',async()=>{
 const context=await browser.newContext({viewport:{width:1440,height:1000}});
 const page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await context.addInitScript(()=>{delete window.ResizeObserver;localStorage.setItem('spatchin-airports','["ORD","JFK","DTW","MEM"]');});
 await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
 try{
  await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/');
  await page.locator('[data-airport="MEM"] .airport-head').waitFor();
  assert.equal(await page.locator('#cards').getAttribute('data-masonry'),null);
  assert.equal(await page.locator('#cards > .airport').count(),4);
  await page.locator('[data-airport="JFK"] .airport-collapse').click();
  assert.equal(await page.locator('[data-airport="JFK"] .airport-content').isHidden(),true);
  assert.deepEqual(errors,[]);
 }finally{await context.close();}
});

test('UI14 ghost is excluded from SCAN, requests and render state',async()=>{
 const context=await browser.newContext({viewport:{width:1440,height:1000}});
 const page=await context.newPage(),errors=[],requests=[];
 page.on('pageerror',error=>errors.push(error.message));
 page.on('request',request=>requests.push(request.url()));
 await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["MEM","IND","OAK"]'));
 const {installDashboardProbe}=require('./dashboard-module-support.cjs');
 await installDashboardProbe(page,base);
 try{
  await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/');
  const card=page.locator('#cards > [data-airport="MEM"]');
  await card.waitFor();
  await page.waitForLoadState('networkidle');
  await card.locator('.runway-panel > summary').click();
  await page.locator('#scan-toggle').click();
  await page.locator('#scan-terms').fill('MEM');
  await card.locator('mark[data-scan-match]').first().waitFor({state:'attached'});
  const count=await page.locator('#scan-count').textContent();
  const ghost=page.locator('.airport-drag-ghost');
  const start=async()=>{
   const b=await card.locator('.airport-head').boundingBox();
   await page.mouse.move(b.x+b.width/2,b.y+b.height/2);
   await page.mouse.down();
   await page.mouse.move(b.x+b.width/2+15,b.y+b.height/2);
  };
  const checkClean=async()=>{
   assert.equal(await ghost.count(),0);
   assert.equal(await page.locator('#cards .is-dragging,#cards .is-drop-target').count(),0);
   assert.deepEqual(await page.locator('#cards > .airport').evaluateAll(els=>els.map(el=>el.dataset.airport)),['MEM','IND','OAK']);
  };
  const before=requests.length;
  await start();
  await ghost.waitFor({state:'visible'});
  assert.equal(await ghost.locator('.runway-panel').getAttribute('open'),'');
  assert.ok(await ghost.locator('mark[data-ghost-scan-match]').count()>0);
  const marks=await ghost.locator('mark[data-ghost-scan-match]').count();
  // Trigger SCAN's global cleanup while the decorative snapshot exists.
  await page.locator('#scan-terms').evaluate(el=>el.dispatchEvent(new Event('input',{bubbles:true})));
  assert.equal(await page.locator('#scan-count').textContent(),count);
  assert.equal(await ghost.locator('mark[data-ghost-scan-match]').count(),marks);
  assert.equal(await ghost.locator('mark[data-scan-match]').count(),0);
  assert.equal(requests.length,before,'drag must not start resource requests');
  await page.evaluate(()=>render());
  await checkClean();
  await page.mouse.up();
  await page.waitForFunction(()=>document.querySelector('#cards [data-airport="MEM"] mark[data-scan-match]'));
  await start();
  await ghost.waitFor({state:'visible'});
  await page.mouse.move(1,1);
  await page.mouse.up();
  await checkClean();
  // A future resource-bearing element must not be cloned.
  await card.evaluate(el=>el.appendChild(document.createElement('img')));
  await start();
  assert.equal(await ghost.count(),0);
  assert.equal(await card.evaluate(el=>el.classList.contains('is-dragging')),true);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await checkClean();
  assert.equal(await page.locator('.airport-ghost-host').count(),1);
  assert.deepEqual(errors,[]);
 }finally{await context.close();}
});

for(const width of [1440,390])test('ONT qualified ATIS departure remains explicit at '+width+'px',async()=>{
 const context=await browser.newContext({viewport:{width,height:1000}});
 const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
 await context.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["ONT"]'));
 const now=new Date().toISOString();
 await context.route('**/data/atis.json?*',r=>r.fulfill({json:{retrieved_utc:now,configured_airports:['KONT'],airports:{KONT:[{airport:'KONT',type:'combined',code:'X',time:'0553',updatedAt:now,datis:'SYNTHETIC ATIS. ILS AND VIS APR IN USE, RY26L & RY26R. JETS DEPART RUNWAYS 8L AND 8R FOR NOISE ABATEMENT. NOTAMS... DEPG RWY 27.'}]}}}));
 try{await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(base+'/');const panel=page.locator('[data-airport="ONT"] .atis');await panel.locator('.atis-value').first().filter({hasText:'26L · 26R'}).waitFor();assert.deepEqual(await panel.locator('.atis-value').allTextContents(),['26L · 26R','08L · 08R']);assert.ok(await panel.evaluate(el=>el.scrollWidth-el.clientWidth<=1));await panel.locator('summary').click();assert.match(await panel.locator('.atis-raw').innerText(),/FOR NOISE ABATEMENT/);assert.deepEqual(errors,[]);mkdirSync('screenshots',{recursive:true});await panel.screenshot({path:'screenshots/ont-qualified-atis-'+width+'.png'});}finally{await context.close();}
});
