'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const vm=require('node:vm');
const {mountInVM}=require('./dashboard-module-support.cjs');
const root=join(__dirname,'..');
const source=name=>readFileSync(join(root,name),'utf8');
const registry=JSON.parse(source('docs/reference/c070-airport-registry.json')).airports;
const now=Date.parse('2026-11-24T15:11:00Z');
class FixedDate extends Date{constructor(...args){super(...(args.length?args:[now]));}static now(){return now;}}
const report=(icao,age=10)=>({icaoId:icao,obsTime:(now-age*60000)/1000,wdir:180,wspd:12,fltCat:'VFR',rawOb:icao+' SYNTHETIC OFFLINE METAR'});
const snapshot=metars=>({updated_utc:new Date(now).toISOString(),metars});
async function load(selected,initial,cloudflare){
 let payload=initial,requests=[],alerts=[],stored=new Map(),elements=new Map();
 if(selected!==undefined)stored.set('spatchin-airports',JSON.stringify(selected));
 const context=vm.createContext({
  testTafReader:require('../taf-reader.js').TafReader,
  AbortSignal,location:cloudflare?{origin:'https://www.spatchin.com'}:undefined,
  Date:FixedDate,console:{error(){},info(){}},alert:msg=>alerts.push(msg),setInterval(){},
  document:{getElementById(id){if(!elements.has(id))elements.set(id,{innerHTML:'',textContent:'',value:'',addEventListener(event,fn){this[event]=fn;}});return elements.get(id);},querySelectorAll:()=>[]},
  localStorage:{getItem:key=>stored.get(key)??null,setItem:(key,val)=>stored.set(key,val)},
  fetch:async url=>{
   requests.push(url);
   if(url==='https://metar.spatchin.com/data/metars.json'){
    if(cloudflare.data instanceof Error)throw cloudflare.data;
    return {ok:true,json:async()=>cloudflare.data};
   }
   assert.match(url,/^\.\/data\//);if(!url.startsWith('./data/metars.json'))return new Promise(()=>{});
   if(payload instanceof Error)throw payload;return {ok:true,json:async()=>payload};
  }
 });
 const {run}=mountInVM(context,[['airport-catalog.js',['AirportCatalog','AirportMetadata']]]);
 await new Promise(resolve=>setImmediate(resolve));
 return {run,requests,alerts,elements,stored,html:()=>elements.get('cards').innerHTML,
  state:code=>run('metarState(metars['+JSON.stringify(code)+'])'),
  data:code=>JSON.parse(run('JSON.stringify(metars['+JSON.stringify(code)+']||null)')),
  refresh:async next=>{payload=next;await run('refresh()');}};
}
test('browser catalog and mappings match all reviewed registry identities',async()=>{
 const app=await load([],snapshot([]));
 assert.equal(app.run('approvedCatalog.length'),130);
 assert.equal(app.run('Object.keys(airportInfo).length'),130);
 for(const {iata,icao,name} of registry){
  assert.equal(app.run('icao('+JSON.stringify(iata)+')'),icao);
  assert.equal(app.run('airportInfo['+JSON.stringify(iata)+'].name'),name);
 }
 assert.equal(app.requests.filter(x=>x.includes('metars.json')).length,0);
});
test('all 130 stations render in batches of at most 30 using the same shared snapshot',async()=>{
 const all=snapshot(registry.map(a=>report(a.icao)));
 for(let i=0;i<registry.length;i+=30){
  const group=registry.slice(i,i+30);
  const app=await load(group.map(a=>a.iata),all);
  assert.equal(app.run('airports.length'),group.length);
  for(const a of group){
   assert.equal(app.state(a.iata),'current');
   assert.equal(app.data(a.iata).raw,a.icao+' SYNTHETIC OFFLINE METAR');
   assert.ok(app.html().includes('data-airport="'+a.iata+'"'));
   assert.ok(app.html().includes('ids='+a.icao));
  }
  assert.equal(app.requests.filter(x=>x.includes('metars.json')).length,1);
 }
});
test('METAR staleness begins at the 65-minute boundary',async()=>{
 const current=await load(['MEM'],snapshot([report('KMEM',64)]));
 assert.equal(current.state('MEM'),'current');
 assert.doesNotMatch(current.html(),/METAR CURRENT|metar-current/);
 const stale=await load(['MEM'],snapshot([report('KMEM',65)]));
 assert.equal(stale.state('MEM'),'stale');
 assert.match(stale.html(),/METAR STALE · 65\+ MIN/);
});

test('production prefers Cloudflare and keeps newer and equal-time corrected reports on fallback',async()=>{
 const all=registry.map(a=>report(a.icao));
 const mem=all.find(a=>a.icaoId==='KMEM');
 mem.rawOb='KMEM SYNTHETIC CORRECTED';
 const cloudflare={data:snapshot(all)};
 const app=await load(['MEM'],snapshot([report('KMEM',15)]),cloudflare);
 assert.equal(app.data('MEM').raw,mem.rawOb);
 assert.equal(app.requests.some(url=>url.startsWith('./data/metars.json')),false);
 cloudflare.data=new Error('Cloudflare unavailable');
 await app.refresh(snapshot([report('KMEM')]));
 assert.equal(app.data('MEM').raw,mem.rawOb);
 assert.match(app.html(),/retained observation/i);
 await app.refresh(snapshot([report('KMEM',5)]));
 assert.equal(app.data('MEM').raw,report('KMEM').rawOb);
});

test('partial, older, stale, malformed and failed snapshots preserve truthful display',async()=>{
 const app=await load(['IWA','IND','OAK','ABE'],snapshot([report('KIWA'),report('KIND',70)]));
 assert.equal(app.state('IWA'),'current');assert.equal(app.state('IND'),'stale');assert.equal(app.state('OAK'),'unavailable');
 const previous=app.data('IWA');
 await app.refresh(snapshot([null,{...report('KABE'),obsTime:1e40},report('KIWA',30),report('KOAK')]));
 assert.deepEqual(app.data('IWA'),previous);assert.equal(app.state('IND'),'stale');assert.equal(app.state('OAK'),'current');assert.equal(app.state('ABE'),'unavailable');
 assert.match(app.html(),/Runway data pending/);
 await app.refresh(new Error('synthetic offline failure'));
 assert.deepEqual(app.data('IWA'),previous);assert.match(app.html(),/Feed refresh failed; showing retained observation/);
});
test('dashboard limit is 30 total and MEM remains only the removable initial example',async()=>{
 const all=snapshot(registry.map(a=>report(a.icao)));
 const app=await load(registry.slice(0,31).map(a=>a.iata),all);
 assert.equal(app.run('airports.length'),30);
 app.run("document.getElementById('iata')").value=registry[31].iata;
 app.elements.get('add-form').submit({preventDefault(){}});
 assert.equal(app.run('airports.length'),30);assert.deepEqual(app.alerts,['Maximum 30 airports.']);
 const initial=await load(undefined,all);
 assert.equal(initial.run('JSON.stringify(airports)'),'["MEM"]');
 initial.run('airports=[];save()');assert.equal(initial.stored.get('spatchin-airports'),'[]');
 const empty=await load([],all);assert.equal(empty.run('airports.length'),0);
});

test('runway wind components retain heading, rounding and side conventions',async()=>{
 const app=await load([],snapshot([]));
 const components=(direction,speed,bearing)=>JSON.parse(app.run(`JSON.stringify(RunwayWind.components({direction:${direction},speed:${speed}},${bearing}))`));
 assert.deepEqual(components(90,12,90),{head:12,cross:0,side:'—'});
 assert.deepEqual(components(180,12,90),{head:0,cross:12,side:'R'});
 assert.deepEqual(components(0,12,90),{head:0,cross:12,side:'L'});
 assert.deepEqual(components(135,12,90),{head:8,cross:8,side:'R'});
 assert.equal(components(270,12,90).head,-12);
 assert.equal(components(270,12,90).cross,0);
 assert.equal(app.run("RunwayWind.heading('04L')"),40);
 assert.equal(app.run("RunwayWind.heading('36R')"),0);
});
test('runway wind display retains tailwind and crosswind threshold boundaries',async()=>{
 const app=await load([],snapshot([]));
 const values=(direction,speed)=>JSON.parse(app.run(`JSON.stringify(RunwayWind.values({direction:${direction},speed:${speed}},0))`));
 for(const [speed,cls] of [[1,'tailwind-low'],[4,'tailwind-low'],[5,'tailwind-high'],[12,'tailwind-high']]){
  assert.equal(values(180,speed)[0],`<span class="${cls}">${speed} T</span>`);
 }
 for(const speed of [0,1,5,25])assert.equal(values(0,speed)[0],`<span class="headwind">${speed} H</span>`);
 for(const [speed,cls] of [[9,'crosswind-low'],[10,'crosswind-mid'],[14,'crosswind-mid'],[15,'crosswind-high']]){
  assert.equal(values(90,speed)[1],`<span class="${cls}">${speed} R</span>`);
  assert.equal(values(270,speed)[1],`<span class="${cls}">${speed} L</span>`);
 }
});
test('runway wind display preserves gusts and rejects unavailable inputs',async()=>{
 const app=await load([],snapshot([]));
 const values=expr=>JSON.parse(app.run('JSON.stringify(RunwayWind.values('+expr+'))'));
 const tail=values('{direction:180,speed:4,gust:5},0');assert.match(tail[0],/tailwind-low">4 T/);assert.match(tail[0],/tailwind-high">5 T/);
 const gust=values('{direction:90,speed:9,gust:15},0');
 assert.match(gust[1],/crosswind-low">9 R/);
 assert.match(gust[1],/class="gust">G <span class="crosswind-high">15 R/);
 assert.doesNotMatch(values('{direction:90,speed:9,gust:9},0')[1],/class="gust"/);
 for(const expr of ['null,0','{direction:null,speed:12},0','{direction:"VRB",speed:12},0','{direction:90,speed:NaN},0','{direction:90,speed:12},NaN']){
  assert.deepEqual(values(expr),['—','—']);
 }
});
test('runway row uses supplied true bearing for prevailing observations and gusts without conditional subrows',async()=>{
 const app=await load([],snapshot([]));
 app.run('runwayData={airports:{MEM:[{id:"18L",true_heading:90}]}}');
 const row=app.run('runwayRow("MEM","18L",{direction:90,speed:12,gust:16},{alternatives:[{label:"TEMPO",wind:{direction:180,speed:15}},{label:"PROB 30%",wind:null}]})');
 assert.match(row,/FAA NASR true alignment: 90°/);
 assert.match(row,/class="headwind">12 H/);
 assert.match(row,/class="gust">G <span class="headwind">16 H/);
 assert.doesNotMatch(row,/TEMPO|PROB|forecast-alt/);
});

test('published runway validator preserves reviewed inventory and rejects invalid snapshots',async()=>{
 const app=await load([],snapshot([]));
 const pairs={...JSON.parse(app.run('JSON.stringify(runwayPairs)')),MEM:['09/27','18L/36R','18C/36C','18R/36L']};
 const airports=Object.fromEntries(Object.entries(pairs).map(([code,list])=>[code,list.flatMap(pair=>pair.split('/').map(id=>({id,pair,true_heading:Number(id.slice(0,2))*10%360})))]));
 const fixture={heading_reference:'TRUE',effective_date:'2026-11-01',airports};
 const validate=value=>app.run('PublishedSnapshots.runways('+JSON.stringify(value)+',approvedCatalog)');
 assert.deepEqual(JSON.parse(JSON.stringify(validate(fixture))),fixture);
 const copy=()=>JSON.parse(JSON.stringify(fixture));
 const invalidHeading=copy();invalidHeading.airports.MEM[0].true_heading=360;
 assert.throws(()=>validate(invalidHeading),/Invalid MEM runway end/);
 const missing=copy();delete missing.airports.MEM;
 assert.throws(()=>validate(missing),/Missing verified MEM runway ends/);
 const badPair=copy();badPair.airports.MEM[0].pair='09/01';
 assert.throws(()=>validate(badPair),/Incomplete MEM runway pair/);
 const badCoverage=copy();badCoverage.airport_coverage={};
 assert.throws(()=>validate(badCoverage),/Invalid C070 runway coverage/);
 assert.equal(app.run('runwayData'),null);
});
test('published TAF selection retains newer and richer reports and rejects invalid publications',async()=>{
 const app=await load([],snapshot([]));
 const issue=minutes=>new Date(now-minutes*60000).toISOString();
 const report=(icaoId,age,groups=1)=>({icaoId,issueTime:issue(age),validTimeFrom:Math.floor((now-3600000)/1000),validTimeTo:Math.floor((now+3600000)/1000),rawTAF:'SYNTHETIC '+icaoId+' '+age+' '+groups,fcsts:Array.from({length:groups},()=>({}))});
 const current=report('KMEM',30,2),other=report('KORD',30);
 const previous={tafs:[current,other],updated_utc:issue(5)};
 const select=(tafs,updated_utc=issue(1))=>JSON.parse(app.run('JSON.stringify(PublishedSnapshots.tafs('+JSON.stringify({tafs,updated_utc})+','+JSON.stringify(previous)+',airportInfo,testTafReader,Date.now))'));
 const retained=select([report('KMEM',45,3),report('KMEM',30,1)]);
 assert.deepEqual(retained.tafs,[current,other]);
 const richer=report('KMEM',30,3),newer=report('KMEM',10,1);
 assert.deepEqual(select([richer]).tafs,[richer,other]);
 assert.deepEqual(select([richer,newer]).tafs,[newer,other]);
 assert.throws(()=>select([report('ZZZZ',15)]),/No valid TAFs/);
 assert.throws(()=>select([newer],issue(-6)),/Invalid TAF publication time/);
 assert.throws(()=>select(null),/Invalid published TAF snapshot/);
 assert.equal(app.run('tafData'),null);
});

test('airport card markup consumes explicit data and retains warnings and escaping',async()=>{
 const app=await load([],snapshot([]));
 const result=JSON.parse(app.run(`JSON.stringify((()=>{
  const wind={direction:90,speed:12},state={wind,alternatives:[]};
  const context={airportCount:1,airportInfo:{MEM:{name:'Synthetic <airport>'}},
   metars:{MEM:{raw:'SYNTHETIC <report>',wind:{direction:180,speed:4}}},
   ends:()=>['09'],forecastModel:()=>({forecast:true,state}),metarFeedError:true,
   categoryMarkup:()=>({className:'category-unavailable',label:'Category test'}),esc,diagramHeader:()=>'',
   metarBadge:(_code,raw)=>({raw:esc(raw),fallback:''}),metarStatus:()=>'<span>METAR TEST</span>',tafBlock:()=>'',
   atisBlock:()=>'',reader:{summary:()=>'<p>Coverage UNKNOWN</p>',row:()=>'<tr><td>NOTAM test</td></tr>'},
   icao:()=> 'KMEM',timeControl:()=>'',
   runwayRow:(...args)=>{const [code,id,w]=args;if(args.length!==3||code!=='MEM'||id!=='09'||w!==wind)throw Error('Incorrect prevailing forecast input');return '<tr><td>09</td></tr>';},
   notamTransportBlock:()=>''};
  const forecast=airportCardMarkup('MEM',context);
  const missing=airportCardMarkup('MEM',{...context,airportCount:2,airportInfo:{},metars:{},ends:()=>[],forecastModel:()=>({forecast:false}),reader:null});
  return {forecast,missing};
 })())`));
 assert.match(result.forecast,/Synthetic &lt;airport&gt;/);
 assert.match(result.forecast,/SYNTHETIC &lt;report&gt;/);
 assert.match(result.forecast,/Feed refresh failed; showing retained observation/);
 assert.match(result.forecast,/Coverage UNKNOWN/);
 assert.match(result.forecast,/class="rw-table forecast-table"/);
 assert.match(result.forecast,/NOTAM test/);
 assert.match(result.forecast,/aria-label="MEM airport header"/);
 assert.doesNotMatch(result.forecast,/airport-grip/);
 assert.match(result.missing,/Airport not yet configured/);
 assert.match(result.missing,/Observation unavailable/);
 assert.match(result.missing,/Runway data pending/);
 assert.doesNotMatch(result.missing,/Feed refresh failed; showing retained observation/);
 assert.match(result.missing,/aria-label="MEM airport header; use arrow keys to reorder"/);
 assert.equal(app.run('airports.length'),0);
});

test('published METAR processing retains newer observations and retrieval time independently',async()=>{
 const app=await load([],snapshot([]));
 const old={...report('KMEM',10),rawOb:'SYNTHETIC RETAINED'};
 const previousFetch=new Date(now).toISOString();
 const incoming={updated_utc:new Date(now-60000).toISOString(),metars:[report('KMEM',20),report('KIND',5),report('KORD',5),{...report('KOAK'),obsTime:1e40}]};
 const result=JSON.parse(app.run(`JSON.stringify((()=>{
  const records={MEM:parseMetar(${JSON.stringify(old)})};
  const previous=records.MEM;
  const updated=PublishedSnapshots.metars(${JSON.stringify(incoming)},['MEM','IND','OAK'],records,${JSON.stringify(previousFetch)},icao,parseMetar,Date.now);
  return {records,updated,same:records.MEM===previous};
 })())`));
 assert.equal(result.same,true);
 assert.equal(result.records.MEM.raw,'SYNTHETIC RETAINED');
 assert.equal(result.records.IND.raw,'KIND SYNTHETIC OFFLINE METAR');
 assert.deepEqual(result.records.OAK,{error:'No valid METAR returned',wind:null});
 assert.equal(result.records.ORD,undefined);
 assert.equal(result.updated,previousFetch);
 assert.equal(app.run('Object.keys(metars).length'),0);
 const latest=snapshot([report('KMEM',1)]);
 const updated=JSON.parse(app.run(`JSON.stringify((()=>{
  const records={MEM:parseMetar(${JSON.stringify(old)})};
  const updated=PublishedSnapshots.metars(${JSON.stringify(latest)},['MEM'],records,null,icao,parseMetar,Date.now);
  return {records,updated};
 })())`));
 assert.equal(updated.records.MEM.raw,'KMEM SYNTHETIC OFFLINE METAR');
 assert.equal(updated.updated,latest.updated_utc);
});
test('invalid METAR publication and missing ATIS fields fail before state assignment',async()=>{
 const app=await load([],snapshot([]));
 const invalid=[{metars:null,updated_utc:new Date(now).toISOString()},{metars:[],updated_utc:'bad'},{metars:[],updated_utc:new Date(now+360001).toISOString()}];
 for(const value of invalid){
  assert.throws(()=>app.run('PublishedSnapshots.metars('+JSON.stringify(value)+',["MEM"],metars,lastFetch,icao,parseMetar,Date.now)'),/Unexpected METAR response|Invalid METAR retrieval timestamp/);
  assert.equal(app.run('Object.keys(metars).length'),0);
  assert.equal(app.run('lastFetch'),null);
 }
 const atis={airports:{},retrieved_utc:new Date(now).toISOString()};
 assert.deepEqual(JSON.parse(app.run('JSON.stringify(PublishedSnapshots.atis('+JSON.stringify(atis)+'))')),atis);
 for(const value of [{},{airports:{}},{retrieved_utc:atis.retrieved_utc}]){
  assert.throws(()=>app.run('PublishedSnapshots.atis('+JSON.stringify(value)+')'),/Invalid ATIS snapshot/);
 }
 assert.equal(app.run('atisData'),null);
});

test('magnetic snapshot accepts all 130 actual inventories and uses east/west variation',async()=>{
 const app=await load([],snapshot([]));
 const data=JSON.parse(source('data/runways.json'));
 const validate=value=>app.run('PublishedSnapshots.runways('+JSON.stringify(value)+',approvedCatalog)');
 assert.equal(data.heading_reference,'MAGNETIC');
 assert.equal(Object.keys(data.airports).length,130);
 if(data.effective_date==='2026-11-26')assert.equal(Object.values(data.airports).flat().length,714);
 validate(data);
 app.run('runwayData='+JSON.stringify(data));
 if(data.effective_date==='2026-11-26'){
  assert.equal(app.run('runwayHeading("MEM","09")'),89);
  assert.equal(app.run('runwayHeading("LAX","06L")'),72);
  assert.equal(app.run('runwayHeading("MEM","36R")'),359);
 }
 assert.match(app.run('runwayBasis("MEM")'),/Approx. wind components/);
 assert.match(app.run('runwayRow("MEM","09",{direction:89,speed:12})'),/Approximate magnetic runway heading: 90°/);
 const wrong=JSON.parse(JSON.stringify(data));wrong.airports.MEM[0].magnetic_heading=360;
 assert.throws(()=>validate(wrong),/Invalid MEM runway end/);
 const missing=JSON.parse(JSON.stringify(data));missing.airport_metadata.MEM.magnetic_variation_deg=null;missing.airport_metadata.MEM.magnetic_variation_year=null;
 validate(missing);app.run('runwayData='+JSON.stringify(missing));
 assert.equal(app.run('runwayHeading("MEM","09")'),null);
 assert.match(app.run('runwayBasis("MEM")'),/magnetic variation missing/);
});
