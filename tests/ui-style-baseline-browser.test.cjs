'use strict';
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {pythonCommand}=require('./python-launcher.cjs');
const {chromium}=require('playwright');
const {mkdirSync}=require('node:fs');
const {PNG}=require('pngjs');

const origin='http://127.0.0.1:8787';
let server,browser;

before(async()=>{
 server=spawn(pythonCommand(),['-B','-m','http.server','8787','--bind','127.0.0.1'],{stdio:'ignore'});
 for(let attempt=0;attempt<80;attempt++){
  try{if((await fetch(origin)).ok)break;}catch{}
  await new Promise(resolve=>setTimeout(resolve,100));
 }
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined,headless:true});
});
after(async()=>{await browser?.close();server?.kill();});

const tokens={
 '--bg':'#1b1d1f','--panel2':'#151617','--line':'#3a3d40',
 '--text':'#e6e6e1','--muted':'#a3a6a8','--blue':'#4fd1e6',
 '--amber':'#ffb000','--green':'#b4e33d','--red':'#ff6b6b',
 '--flight-vfr':'#b4e33d','--flight-mvfr':'#4fd1e6',
 '--flight-ifr':'#ff6b6b','--flight-lifr':'#ff4fd8'
};

for(const width of [1440,1120,760,390,320])test('SPA-65 computed UI contract at '+width+'px',async()=>{
 const context=await browser.newContext({viewport:{width,height:1000}});
 const page=await context.newPage(),errors=[];
 page.on('pageerror',error=>errors.push(error.message));
 // No aviation provider or external font requests: use only localhost.
 await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
 await context.addInitScript(()=>localStorage.setItem('spatchin-airports','["MEM","IND","OAK"]'));
 try{
  await page.addInitScript(()=>{if(localStorage.getItem('spatchin-expanded-airports')===null)localStorage.setItem('spatchin-expanded-airports','["MEM","ORD","JFK","LAX","IND","OAK","ABE","ATL","DTW","ORF","ONT"]');});await page.goto(origin+'/dashboard/');
  await page.waitForSelector('[data-airport="MEM"] .metar-panel');
  await page.locator('#runway-toggle-MEM').click();
  await page.waitForSelector('[data-airport="MEM"] .runway-row td');
  const ui=await page.evaluate(()=>{
   const s=selector=>getComputedStyle(document.querySelector(selector));
   const prop=(selector,name)=>s(selector)[name];
   const rect=selector=>document.querySelector(selector).getBoundingClientRect();
   const root=getComputedStyle(document.documentElement);
   return {
    tokens:Object.fromEntries(['--bg','--panel2','--line','--text','--muted','--blue','--amber','--green','--red','--flight-vfr','--flight-mvfr','--flight-ifr','--flight-lifr'].map(k=>[k,root.getPropertyValue(k).trim()])),
    bg:prop('body','backgroundColor'),
    aura:(()=>{
     const container=document.querySelector('.aura-bg'),content=document.querySelector('.dashboard-content');
     const box=container.getBoundingClientRect();
     return {container:{background:prop('.aura-bg','backgroundColor'),image:prop('.aura-bg','backgroundImage'),blend:prop('.aura-bg','mixBlendMode'),position:prop('.aura-bg','position'),overflow:prop('.aura-bg','overflow'),pointer:prop('.aura-bg','pointerEvents'),hidden:container.getAttribute('aria-hidden'),scanIgnored:container.hasAttribute('data-scan-ignore'),size:[box.width,box.height],top:box.top,left:box.left},
      layers:[...container.children].map(el=>{const x=getComputedStyle(el);return {image:x.backgroundImage,blend:x.mixBlendMode,blur:x.filter,position:x.position,pointer:x.pointerEvents,hidden:el.getAttribute('aria-hidden'),transform:x.transform};}),
      content:{position:prop('.dashboard-content','position'),zIndex:prop('.dashboard-content','zIndex'),minHeight:parseFloat(prop('.dashboard-content','minHeight')),containsControls:content.contains(document.querySelector('#scan-toggle'))&&content.contains(document.querySelector('#cards'))&&content.contains(document.querySelector('footer'))},
      viewport:[innerWidth,innerHeight]};
    })(),
    panel:prop('[data-airport="MEM"]','backgroundColor'),
    metar:prop('[data-airport="MEM"] .metar-panel','backgroundColor'),
    border:prop('[data-airport="MEM"]','borderTopColor'),
    borderWidth:prop('[data-airport="MEM"]','borderTopWidth'),
    metarBorder:prop('[data-airport="MEM"] .metar-panel','borderTopWidth'),
    runwayDivider:prop('[data-airport="MEM"] .runway-row td','borderBottomWidth'),
    radius:prop('[data-airport="MEM"]','borderTopLeftRadius'),
    metarRadius:prop('[data-airport="MEM"] .metar-panel','borderTopLeftRadius'),
    backgroundImages:['body','header','.airport','.atis','.scan-toolbar'].map(sel=>prop(sel,'backgroundImage')),
    cardShadow:prop('[data-airport="MEM"]','boxShadow'),
    columns:prop('.cards','gridTemplateColumns').split(' ').length,
    cardGap:prop('.cards','columnGap'),
    mainSide:prop('main','paddingLeft'),
    cardSide:prop('.airport','paddingLeft'),
    controlMargin:prop('.dashboard-controls','marginBottom'),
    topPadding:prop('.airport','paddingTop'),
    nameLine:prop('.airport-head .name','lineHeight'),
    geometry:(()=>{const code=rect('.icao'),arrow=rect('.airport-collapse svg'),name=rect('.name'),row=rect('.airport-top-row'),head=rect('.airport-head'),metar=rect('.metar-panel'),scan=rect('#scan-toggle'),add=rect('#add-form button'),input=rect('#iata'),controls=rect('.dashboard-controls'),cards=rect('.cards'),columnRow=rect('.card-layout-control'),columnSelect=rect('#card-column-count');return {arrowGap:code.left-arrow.right,arrowCenterGap:Math.abs((code.top+code.bottom-arrow.top-arrow.bottom)/2),nameLeftGap:Math.abs(name.left-code.left),nameGap:name.top-code.bottom,metarGap:metar.top-name.bottom,rowHeight:row.height,headTop:head.top,collapseBottom:rect('.airport-collapse').bottom,removeBottom:rect('.airport-remove').bottom,metarTop:metar.top,scanHeight:scan.height,addHeight:add.height,inputHeight:input.height,scanTop:scan.top,addTop:add.top,inputTop:input.top,controlGap:cards.top-controls.bottom-columnRow.height,columnGapBefore:columnRow.top-controls.bottom,columnGapAfter:cards.top-columnRow.bottom,columnRowHeight:columnRow.height,columnSelectHeight:columnSelect.height,columnSelectLeft:columnSelect.left-cards.left,columnSelectRight:cards.right-columnSelect.right,scanLeft:scan.left,addRight:add.right,inputLeft:input.left};})(),
    nameOverflow:prop('.name','textOverflow'),nameWhitespace:prop('.name','whiteSpace'),
    icaoFont:prop('.icao','fontFamily'),
    icaoSize:parseFloat(prop('.icao','fontSize')),
    nameSize:parseFloat(prop('.airport-head .name','fontSize')),
    nameColor:prop('.airport-head .name','color'),
    bodyFont:prop('body','fontFamily'),
    metarFont:prop('.metar-raw','fontFamily'),
    metarSize:parseFloat(prop('.metar-raw','fontSize')),
    metarLine:parseFloat(prop('.metar-raw','lineHeight')),
    metarSide:prop('.metar-panel','paddingLeft'),
    categoryBadgeCount:document.querySelectorAll('.category-tag').length,
    panelStyles:['.metar-panel','.taf','.atis','.notam-summary'].map(sel=>({width:rect(sel).width,padding:prop(sel,'padding'),border:prop(sel,'border'),background:prop(sel,'backgroundColor'),margin:prop(sel,'margin')})),
    atisStyles:['.atis-top h3','.atis-meta','.atis-label','.atis-value','.atis-full summary'].map(sel=>({size:prop(sel,'fontSize'),line:prop(sel,'lineHeight'),weight:prop(sel,'fontWeight'),font:prop(sel,'fontFamily')})),
    headerHeight:rect('header').height,
    logoSize:rect('.brand-logo').height,
    logoPixels:[document.querySelector('.brand-logo').naturalWidth,document.querySelector('.brand-logo').naturalHeight],
    tafSize:document.querySelector('.taf-raw')?parseFloat(prop('.taf-raw','fontSize')):null,
    tafLine:document.querySelector('.taf-raw')?parseFloat(prop('.taf-raw','lineHeight')):null,
    scanLabelColor:prop('.scan-title','color'),
    sourceLinkColor:prop('.airport-diagram a','color'),
    collapse:{width:rect('.airport-collapse').width,height:rect('.airport-collapse').height},
    remove:{width:rect('.airport-remove').width,height:rect('.airport-remove').height},
    overflow:document.documentElement.scrollWidth-innerWidth,
    headerPositions:(()=>{
     const brand=document.querySelector('header .brand').getBoundingClientRect();
     const time=document.querySelector('header .header-right').getBoundingClientRect();
     return {brandBottom:brand.bottom,clockTop:time.top,clockRight:time.right};
    })(),
    hasStrip:document.querySelectorAll('.flight-strip,.flight-segment').length
   };
  });
  assert.deepEqual(ui.tokens,tokens);
  assert.equal(ui.bg,'rgb(16, 14, 11)');
  assert.equal(ui.panel,'rgba(45, 49, 52, 0.94)');
  assert.equal(ui.metar,'rgb(21, 22, 23)');
  assert.equal(ui.border,'rgb(68, 73, 77)');
  assert.equal(ui.borderWidth,'3px');
  assert.equal(ui.metarBorder,'1px');
  assert.equal(ui.runwayDivider,'1px');
  assert.equal(ui.radius,'0px');
  assert.equal(ui.metarRadius,'0px');
  assert.ok(ui.backgroundImages.every(v=>v==='none'),ui.backgroundImages.join(','));
  assert.deepEqual(ui.aura.container,{background:'rgba(0, 0, 0, 0)',image:'none',blend:'screen',position:'fixed',overflow:'hidden',pointer:'none',hidden:'true',scanIgnored:true,size:ui.aura.viewport,top:0,left:0});
  assert.deepEqual(ui.aura.content,{position:'relative',zIndex:'1',minHeight:ui.aura.viewport[1],containsControls:true});
  const expected=[
   {geometry:'55% 42% at 30% 52%',stops:['203, 213, 225, 0.62','100, 116, 139, 0.28','42%','70%'],blur:width>760?137:95},
   {geometry:'42% 58% at 68% 38%',stops:['148, 163, 184, 0.58','71, 85, 105, 0.22','45%','72%'],blur:width>760?166:115},
   {geometry:'30% 28% at 52% 70%',stops:['241, 245, 249, 0.3','65%'],blur:width>760?108:75}
  ];
  assert.equal(ui.aura.layers.length,3);
  for(const [i,layer] of ui.aura.layers.entries()){
   assert.match(layer.image,/^radial-gradient\(/);
   assert.ok(layer.image.includes(expected[i].geometry),layer.image);
   for(const stop of expected[i].stops)assert.ok(layer.image.includes(stop),layer.image);
   assert.equal(layer.blend,'screen');
   assert.equal(layer.blur,'blur('+expected[i].blur+'px)');
   assert.equal(layer.position,'absolute');
   assert.equal(layer.pointer,'none');
   assert.equal(layer.hidden,'true');
   assert.notEqual(layer.transform,'none');
  }
  // Exercise actual browser compositing, not only the CSS declarations.
  if(width===1440||width===390){
   const backdrop=PNG.sync.read(await page.screenshot({style:'.dashboard-content{visibility:hidden!important}'}));
   const base=PNG.sync.read(await page.screenshot({style:'.dashboard-content,.aura-bg{visibility:hidden!important}'}));
   const pixel=(png,x,y)=>Array.from(png.data.subarray((Math.floor(y*png.height)*png.width+Math.floor(x*png.width))*4,(Math.floor(y*png.height)*png.width+Math.floor(x*png.width))*4+3));
   const centers=[[.30,.52],[.68,.38],[.52,.70]];
   for(const [x,y] of centers){
    assert.deepEqual(pixel(base,x,y),[16,14,11],'body base color');
    const rendered=pixel(backdrop,x,y);
    assert.ok(rendered[2]>11+8&&rendered[0]>16+4,'screen gradient must visibly brighten the base: '+rendered.join(','));
   }
  }
  assert.equal(ui.cardShadow,'none');
  assert.equal(ui.columns,width>1120?3:width>760?2:1);
  assert.equal(ui.cardGap,width>760?'16px':'14px');
  assert.equal(ui.mainSide,width>760?'28px':'14px');
  assert.equal(ui.cardSide,'24px');
  assert.equal(ui.controlMargin,'0px');
  assert.equal(ui.topPadding,'9px');
  const g=ui.geometry;
  assert.ok(g.arrowGap>=0&&g.arrowGap<=20,JSON.stringify(g));
  assert.ok(g.arrowCenterGap<=4&&g.nameLeftGap<=1,JSON.stringify(g));
  assert.ok(g.nameGap>=0&&g.nameGap<=8,JSON.stringify(g));
  assert.ok(g.metarGap>=7.9&&g.metarGap<=16,JSON.stringify(g));
  assert.ok(g.rowHeight<30,JSON.stringify(g));
  assert.ok(g.collapseBottom<=g.metarTop&&g.removeBottom<=g.metarTop,JSON.stringify(g));
  assert.deepEqual([g.scanHeight,g.addHeight,g.inputHeight],[44,44,44]);
  assert.equal(g.inputTop,g.addTop);
  if(width>760){assert.equal(g.scanTop,g.addTop);assert.ok(g.addRight<=g.scanLeft);}else{assert.ok(g.scanTop>=g.addTop+44);}
  // SPA-178 adds a real interactive row. Preserve the original 24px whitespace
  // budget around controls, and independently protect row height and non-overlap.
  assert.ok(g.controlGap>=0&&g.controlGap<=24,JSON.stringify(g));
  assert.ok(g.columnGapBefore>=0&&g.columnGapAfter>=0,JSON.stringify(g));
  assert.equal(g.columnSelectHeight,width>760?36:44);
  assert.equal(g.columnRowHeight,g.columnSelectHeight);
  assert.ok(g.columnSelectLeft>=0&&g.columnSelectRight>=0,JSON.stringify(g));
  assert.equal(ui.nameWhitespace,'nowrap');assert.equal(ui.nameOverflow,'ellipsis');
  assert.match(ui.icaoFont,/Inconsolata/);
  assert.match(ui.metarFont,/Inconsolata/);
  assert.match(ui.bodyFont,/Overpass/);
  assert.equal(ui.icaoSize,24);
  assert.equal(ui.nameSize,12);assert.ok(Math.abs(parseFloat(ui.nameLine)/12-1.15)<.01);
  assert.equal(ui.categoryBadgeCount,0);
  assert.deepEqual(ui.panelStyles[1],ui.panelStyles[0]);assert.deepEqual(ui.panelStyles[3],ui.panelStyles[0]);
  // SPA-153 deliberately reduces only ATIS padding and runway-label size.
  assert.deepEqual(ui.panelStyles[2],{...ui.panelStyles[0],padding:width>760?'9px 12px':'8px 10px'});
  for(const [i,style] of ui.atisStyles.entries()){
   const size=i===2?13:15;
   assert.equal(style.size,size+'px');assert.ok(Math.abs(parseFloat(style.line)-size*1.3)<.02);
   assert.equal(style.weight,i===3?'700':'400');assert.match(style.font,/Inconsolata/);
  }
  assert.equal(ui.nameColor,'rgb(163, 166, 168)');
  assert.equal(ui.metarSize,15);
  assert.ok(Math.abs(ui.metarLine/ui.metarSize-1.3)<.01);
  assert.equal(ui.metarSide,width>760?'14px':'12px');
  assert.equal(ui.logoSize,18);
  assert.deepEqual(ui.logoPixels,[1254,1254],'approved logo must decode at its original dimensions');
  if(width>760)assert.ok(ui.headerHeight>=44&&ui.headerHeight<=60);
  if(ui.tafSize!==null){assert.equal(ui.tafSize,15);assert.ok(Math.abs(ui.tafLine/ui.tafSize-1.3)<.01);}
  assert.equal(ui.scanLabelColor,'rgb(255, 255, 255)');
  assert.equal(ui.sourceLinkColor,'rgb(79, 209, 230)');
  assert.deepEqual(ui.collapse,{width:44,height:44});
  assert.deepEqual(ui.remove,{width:44,height:44});
  assert.equal(ui.hasStrip,0);
  assert.ok(ui.overflow<=1,'horizontal overflow '+ui.overflow+'px at '+width);
  if(width<=340){
   assert.ok(ui.headerPositions.clockTop>=ui.headerPositions.brandBottom-1,'UTC clock wraps below logo on very narrow screens');
   assert.ok(ui.headerPositions.clockRight<=width-5,'UTC clock remains within page');
  }
  const name=page.locator('[data-airport="MEM"] .name');
  assert.equal(await name.getAttribute('title'),await name.textContent());
  assert.equal(await name.getAttribute('aria-expanded'),null);
  assert.equal(await name.evaluate(el=>el.tagName),'SPAN');
  assert.equal(await name.evaluate(el=>el.tabIndex),-1);
  assert.equal(await page.locator('label[for="iata"]').count(),0);
  assert.match(await page.locator('#iata').getAttribute('aria-label'),/Add airport/);
  mkdirSync('screenshots',{recursive:true});
  await page.screenshot({path:'screenshots/compact-header-'+width+'.png'});
  // Chromium exposes the actual native placeholder layout through its user-agent shadow tree.
  // Measure that box rather than estimating browser-specific datalist decoration widths.
  const cdp=await context.newCDPSession(page);
  const placeholderMetrics=async()=>{
   const {root}=await cdp.send('DOM.getDocument',{depth:0});
   const {nodeId}=await cdp.send('DOM.querySelector',{nodeId:root.nodeId,selector:'#iata'});
   const {node}=await cdp.send('DOM.describeNode',{nodeId,depth:-1,pierce:true});
   const findPlaceholder=n=>{
    const attrs=n.attributes||[];
    const id=attrs.indexOf('id');
    if(id>=0&&attrs[id+1]==='placeholder')return n;
    for(const child of [...(n.children||[]),...(n.shadowRoots||[])]){
     const found=findPlaceholder(child);if(found)return found;
    }
    return null;
   };
   const placeholder=findPlaceholder(node);
   assert.ok(placeholder,'Chromium native placeholder is present');
   const {object}=await cdp.send('DOM.resolveNode',{backendNodeId:placeholder.backendNodeId});
   try{
    const {result,exceptionDetails}=await cdp.send('Runtime.callFunctionOn',{
     objectId:object.objectId,returnByValue:true,
     functionDeclaration:`function(){
      const range=document.createRange();range.selectNodeContents(this);
      return {text:this.textContent,required:range.getBoundingClientRect().width,available:this.getBoundingClientRect().width,client:this.clientWidth,scroll:this.scrollWidth};
     }`
    });
    assert.ok(!exceptionDetails,JSON.stringify(exceptionDetails));
    return result.value;
   }finally{await cdp.send('Runtime.releaseObject',{objectId:object.objectId});}
  };
  const fits=m=>m.required>0&&m.required<=m.available+.5&&m.scroll<=m.client+1;
  try{
   const fit=await placeholderMetrics();
   assert.equal(fit.text,await page.locator('#iata').getAttribute('placeholder'));
   assert.ok(fits(fit),JSON.stringify(fit));
   if(width===1440){
    // Negative control: prove the check rejects a genuinely clipped native placeholder.
    const input=page.locator('#iata');
    const oldStyle=await input.getAttribute('style');
    await input.evaluate(el=>{el.style.setProperty('width','80px','important');el.style.setProperty('min-width','80px','important');el.style.setProperty('max-width','80px','important');});
    try{const clipped=await placeholderMetrics();assert.ok(clipped.required>0&&!fits(clipped),JSON.stringify(clipped));}
    finally{await input.evaluate((el,style)=>style===null?el.removeAttribute('style'):el.setAttribute('style',style),oldStyle);}
    assert.ok(fits(await placeholderMetrics()),'restored placeholder fits');
   }
  }finally{await cdp.detach();}
  const scanFit=await page.locator('#scan-toggle').evaluate(el=>({overflow:el.scrollWidth-el.clientWidth,countWidth:el.querySelector('#scan-keyword-count').clientWidth}));
  assert.ok(scanFit.overflow<=1&&scanFit.countWidth>0,JSON.stringify(scanFit));
  const hit=await page.locator('[data-airport="MEM"] .airport-head').evaluate(head=>{
   const els=[...head.querySelectorAll('.airport-collapse,.airport-remove,.airport-diagram a,.name,.icao')];
   const boxes=els.map(el=>({className:el.className,rect:el.getBoundingClientRect()}));
   return boxes.flatMap((a,i)=>boxes.slice(i+1).filter(b=>a.rect.left<b.rect.right-.5&&a.rect.right>b.rect.left+.5&&a.rect.top<b.rect.bottom-.5&&a.rect.bottom>b.rect.top+.5).map(b=>[a.className,b.className]));
  });
  assert.deepEqual(hit,[]);
  if(width===320)assert.equal(await name.evaluate(el=>el.scrollWidth>el.clientWidth),true);
  const before=await name.evaluate(el=>({color:getComputedStyle(el).color,height:el.offsetHeight}));
  await name.hover();
  assert.equal(await name.evaluate(el=>getComputedStyle(el).cursor),'default');
  await name.click();
  assert.deepEqual(await name.evaluate(el=>({color:getComputedStyle(el).color,height:el.offsetHeight})),before);
  assert.equal(await name.evaluate(el=>getComputedStyle(el).whiteSpace),'nowrap');
  assert.equal(await name.getAttribute('aria-expanded'),null);
  await page.locator('#scan-toggle').click();
  assert.equal(await page.locator('#scan-panel').isVisible(),true);
  const panel=await page.locator('#scan-panel').boundingBox(),toolbar=await page.locator('.dashboard-controls').boundingBox();
  assert.ok(panel.width>=toolbar.width-50,JSON.stringify({panel,toolbar}));
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await page.locator('#scan-terms').fill('SYNTHETIC');
  await page.locator('#scan-toggle').click();
  assert.equal(await page.locator('#scan-panel').isHidden(),true);
  assert.deepEqual(errors,[]);
 }finally{await context.close();}
});
