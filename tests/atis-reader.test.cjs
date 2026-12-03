'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const vm=require('node:vm');

const app=readFileSync('app.js','utf8');
const advertisedStart=app.indexOf('function advertised(text,kind,qualified=false){');
const atisEnd=app.indexOf('\nfunction tafBlock(code,',advertisedStart);
const utcStart=app.indexOf('function utc(t){');
const utcEnd=app.indexOf('\nconst flightCategories=',utcStart);
assert.ok(advertisedStart>=0&&atisEnd>advertisedStart&&utcStart>=0&&utcEnd>utcStart);
const context=vm.createContext({Date,Number,encodeURIComponent,
 esc:value=>String(value).replace(/[&<>"']/g,character=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character])),
 icao:value=>value,atisData:null,atisRetrieved:null});
new vm.Script(app.slice(advertisedStart,atisEnd)+'\n'+app.slice(utcStart,utcEnd),{filename:'atis-reader.js'}).runInContext(context);

const now=Date.now();
const stamp=minutesAgo=>new Date(now-minutesAgo*60000).toISOString();
const report=(type,minutesAgo,code,time,datis)=>({airport:'KMEM',type,code,time,updatedAt:stamp(minutesAgo),datis});
const combined=(minutesAgo,code='C',time='1200')=>report('combined',minutesAgo,code,time,'ARR EXP RWY 18R. DEP EXP RWYS 36L. RAW COMBINED');
const arrival=(minutesAgo,code='A',time='1201')=>report('arr',minutesAgo,code,time,'ARR EXP RWY 09. RAW ARRIVAL');
const departure=(minutesAgo,code='D',time='1202')=>report('dep',minutesAgo,code,time,'DEP EXP RWYS 27. RAW DEPARTURE');
function render(reports,retrieved=stamp(1),configured=['KMEM']){
 context.atisData={airports:reports===null?{}:{KMEM:reports},configured_airports:configured};context.atisRetrieved=retrieved;
 return vm.runInContext("atisBlock('KMEM')",context);
}

test('fresh arrival cannot conceal stale departure and the inverse is independent',()=>{
 let html=render([arrival(5),departure(60)]);
 assert.match(html,/LANDING<\/div>/);assert.match(html,/DEPARTING<span class="atis-state"> · STALE/);
 html=render([arrival(60),departure(5)]);
 assert.match(html,/LANDING<span class="atis-state"> · STALE/);assert.match(html,/DEPARTING<\/div>/);
});

test('both stale, missing sides, and stale retrieval are distinguished',()=>{
 let html=render([arrival(60),departure(70)]);
 assert.match(html,/LANDING<span class="atis-state"> · STALE/);assert.match(html,/DEPARTING<span class="atis-state"> · STALE/);
 html=render([arrival(5)]);assert.match(html,/DEPARTING<span class="atis-state"> · UNAVAILABLE/);
 html=render([arrival(5),departure(6)],stamp(60));
 assert.match(html,/LANDING<span class="atis-state"> · STALE/);assert.match(html,/DEPARTING<span class="atis-state"> · STALE/);
});

test('newer combined and newer split reports win by source timestamp',()=>{
 let html=render([combined(5,'N','1300'),arrival(20),departure(15)]);
 assert.match(html,/class="atis-issue">ISSUED <strong>1300Z<\/strong><\/span><span class="atis-sep" aria-hidden="true">·<\/span><span class="atis-info">INFO N<\/span>/);assert.match(html,/>18R</);assert.match(html,/>36L</);
 html=render([combined(30,'O','1100'),arrival(5,'A','1301'),departure(4,'D','1302')]);
 assert.match(html,/class="atis-issue">ISSUED <strong>1302Z<\/strong><\/span><span class="atis-sep" aria-hidden="true">·<\/span><span class="atis-info">INFO D<\/span>/);assert.match(html,/>09</);assert.match(html,/>27</);
});

test('invalid source timestamps are unavailable and never replaced by retrieval time',()=>{
 const invalid=arrival(5);delete invalid.updatedAt;
 const html=render([invalid]);
 assert.match(html,/LANDING<span class="atis-state"> · UNAVAILABLE/);assert.match(html,/class="atis-issue">ISSUED <strong>—<\/strong><\/span><span class="atis-sep" aria-hidden="true">·<\/span><span class="atis-info">INFO —<\/span>/);
 assert.doesNotMatch(html,/Landing source update:/);
 assert.match(html,/RAW ARRIVAL/);
});

test('original issue times, raw text and renamed source link remain; redundant metadata is not rendered',()=>{
 const arr=arrival(5,'Q','2359');
 const html=render([arr]);
 assert.match(html,/class="atis-issue">ISSUED <strong>2359Z<\/strong><\/span><span class="atis-sep" aria-hidden="true">·<\/span><span class="atis-info">INFO Q<\/span>/);
 assert.match(html,/2359Z<\/strong><\/p><p class="atis-raw">ARR EXP RWY 09\. RAW ARRIVAL/);
 assert.doesNotMatch(html,/Landing source update:|Departure source update:|Snapshot retrieved:|Configured airport|Do not use for real world flight planning|Advertised runway extraction/);
 assert.ok(!html.includes(arr.updatedAt));
 assert.equal(context.atisData.airports.KMEM[0].updatedAt,arr.updatedAt);
 assert.match(html,/href="https:\/\/atis\.info\/KMEM"[^>]*>ATIS<\/a>/);
 assert.doesNotMatch(html,/href="https:\/\/atis\.info\/api\//);
});

test('unsupported report content is preserved but does not infer runway use',()=>{
 const vague=report('arr',2,'V','1210','RWY 18R MENTIONED WITHOUT AN ARRIVAL CLAUSE');
 const html=render([vague]);
 assert.match(html,/LANDING<span class="atis-state"> · UNAVAILABLE/);assert.match(html,/RWY 18R MENTIONED/);
 assert.doesNotMatch(html,/class="atis-value">18R/);
});

test('newer report without a runway clause supersedes older runway text',()=>{
 const vagueArr=report('arr',2,'V','1210','NO EXPLICIT RUNWAY CONFIGURATION');
 const vagueDep=report('dep',2,'V','1210','NO EXPLICIT RUNWAY CONFIGURATION');
 let html=render([combined(10),vagueArr]);
 assert.match(html,/LANDING<span class="atis-state"> · UNAVAILABLE/);
 assert.doesNotMatch(html,/class="atis-value">18R/);
 assert.match(html,/DEPARTING<\/div>/);assert.match(html,/>36L</);
 assert.match(html,/RAW COMBINED/);
 html=render([combined(10),vagueDep]);
 assert.match(html,/DEPARTING<span class="atis-state"> · UNAVAILABLE/);
 assert.doesNotMatch(html,/class="atis-value">36L/);
 assert.match(html,/LANDING<\/div>/);
 const vagueCombined=report('combined',1,'N','1211','NO EXPLICIT RUNWAY CONFIGURATION');
 html=render([arrival(5),departure(5),vagueCombined]);
 assert.match(html,/LANDING<span class="atis-state"> · UNAVAILABLE/);assert.match(html,/DEPARTING<span class="atis-state"> · UNAVAILABLE/);
 assert.doesNotMatch(html,/class="atis-value">(?:09|27)/);
});

test('source times require explicit timezone and valid calendar values',()=>{
 for(const updatedAt of [stamp(5).slice(0,-1),'2026-02-30T12:00:00Z','2026-11-24T24:00:00Z',stamp(-10)]){
  const html=render([{...arrival(5),updatedAt}]);
  assert.match(html,/LANDING<span class="atis-state"> · UNAVAILABLE/);
  assert.match(html,/class="atis-issue">ISSUED <strong>—<\/strong><\/span><span class="atis-sep" aria-hidden="true">·<\/span><span class="atis-info">INFO —<\/span>/);
 }
 const offset=stamp(5).replace(/Z$/,'+00:00');
 const html=render([{...arrival(5),updatedAt:offset}]);
 assert.match(html,/LANDING<\/div>/);
 assert.match(render([{...arrival(5),updatedAt:stamp(5).replace(/Z$/,'1234Z')}]),/LANDING<\/div>/);
});

test('timezone-less snapshot retrieval cannot mark report current',()=>{
 const html=render([arrival(5)],stamp(1).slice(0,-1));
 assert.match(html,/LANDING<span class="atis-state"> · STALE/);
 assert.doesNotMatch(html,/Snapshot retrieved:/);
 assert.match(html,/STALE \/ UNVERIFIED/);
});

test('configured missing MEM differs from explicitly excluded MEM',()=>{
 let html=render(null,stamp(1),['KMEM','KORD']);
 assert.match(html,/atis-provider">UNAVAILABLE/);
 assert.match(html,/LANDING<span class="atis-state"> · UNAVAILABLE/);
 assert.doesNotMatch(html,/Configured airport; no usable ATIS report/);
 assert.doesNotMatch(html,/NO ATIS AVAILABLE/);
 html=render(null,stamp(1),['KORD']);
 assert.match(html,/>NO ATIS AVAILABLE<\/section>/);
 assert.doesNotMatch(html,/atis-provider|atis-box|atis-full|LANDING|DEPARTING|atis\.info/);
 assert.match(html,/NOT CONFIGURED.*outside collection coverage/);
});

test('legacy or malformed coverage is unknown, not excluded',()=>{
 for(const coverage of [null,[],['KORD','KORD'],['bad']]){
  const html=render(null,stamp(1),coverage);
  assert.match(html,/atis-provider">COVERAGE UNKNOWN/);
  assert.doesNotMatch(html,/NOT CONFIGURED/);
 }
 const html=render([arrival(5)],stamp(1),null);
 assert.match(html,/LANDING<\/div>/);
 assert.match(html,/atis-provider">COVERAGE UNKNOWN/);
 assert.doesNotMatch(html,/ATIS collection coverage is unknown/);
 const inconsistent=render([arrival(5)],stamp(1),['KORD']);
 assert.match(inconsistent,/LANDING<\/div>/);
 assert.doesNotMatch(inconsistent,/NOT CONFIGURED/);
});

test('full catalog metadata distinguishes excluded stations and malformed catalog',()=>{
 const catalog=['KMEM','KORD',...Array.from({length:128},(_,i)=>'X'+String(i).padStart(3,'0'))];
 context.atisData={airports:{},configured_airports:['KORD'],catalog_airports:catalog};
 context.atisRetrieved=stamp(1);
 let html=vm.runInContext("atisBlock('KMEM')",context);
 assert.match(html,/NOT CONFIGURED/);
 assert.match(html,/Provider support is not established/);
 assert.match(html,/>NO ATIS AVAILABLE<\/section>/);
 context.atisData.catalog_airports=catalog.slice(1);
 html=vm.runInContext("atisBlock('KMEM')",context);
 assert.match(html,/COVERAGE UNKNOWN/);
 assert.doesNotMatch(html,/NOT CONFIGURED/);
});

test('a delisted station retains raw text without claiming current runway use',()=>{
 const catalog=['KMEM','KORD',...Array.from({length:128},(_,i)=>'X'+String(i).padStart(3,'0'))];
 context.atisData={airports:{KMEM:[arrival(5)]},configured_airports:['KORD'],catalog_airports:catalog};
 context.atisRetrieved=stamp(1);
 const html=vm.runInContext("atisBlock('KMEM')",context);
 assert.match(html,/NOT CONFIGURED/);
 assert.match(html,/HISTORICAL · ARR · INFO A · 1201Z/);
 assert.doesNotMatch(html,/Retained historical reports/);
 assert.match(html,/RAW ARRIVAL/);
 assert.doesNotMatch(html,/class="atis-value">09|LANDING<\/div>/);
});

test('MEM explicit in-use approach and simultaneous departure clauses are extracted independently',()=>{
 const text='SYNTHETIC ATIS. ILS APCH IN USE RY 36L, 36R. SIMUL DEPS IN USE RY 36L 36C 36R. NOTICE TO AIRMEN. RY 36C ALS OTS. RWY 18R ALIGNMENT INDICATOR LIGHTS OTS. RWY 27 CONDITION CODES 5 5 5.';
 const html=render([report('combined',5,'S','1954',text)]);
 assert.match(html,/LANDING<\/div><div class="atis-value">36L · 36R<\/div>/);
 assert.match(html,/DEPARTING<\/div><div class="atis-value">36L · 36C · 36R<\/div>/);
 assert.match(html,/RWY 27 CONDITION CODES 5 5 5/);
 const stale=render([report('combined',60,'S','1954',text)]);
 assert.match(stale,/LANDING<span class="atis-state"> · STALE<\/span><\/div><div class="atis-value">36L · 36R/);
 assert.match(stale,/DEPARTING<span class="atis-state"> · STALE/);
});

test('in-use extraction accepts explicit runway-list variants and rejects unrelated or ambiguous clauses',()=>{
 const valid=render([report('combined',5,'T','2000','ILS APCH IN USE RWYS 9L AND 09R. SIMUL DEPS IN USE RWY 18, 18R, AND 18L.')]);
 assert.match(valid,/LANDING<\/div><div class="atis-value">09L · 09R/);
 assert.match(valid,/DEPARTING<\/div><div class="atis-value">18 · 18R · 18L/);
 for(const text of ['ILS APCH IN USE RY 36L CLOSED. SIMUL DEPS IN USE RY 36R NOT AUTHORIZED.',
  'NO ILS APCH IN USE RY 36L. NO SIMUL DEPS IN USE RY 36R.',
  'ILS APCH IN USE RY 37. SIMUL DEPS IN USE RY 00.',
  'RWY 36L CONDITION CODES 5 5 5. RWY 36R ALS OTS. RWY 27 CLOSED.']){
  const html=render([report('combined',5,'T','2000',text)]);
  assert.match(html,/LANDING<span class="atis-state"> · UNAVAILABLE/);
  assert.match(html,/DEPARTING<span class="atis-state"> · UNAVAILABLE/);
 }
});

test('explicit approach-in-use grammar covers observed visual and instrument wording',()=>{
 const variants=[["SIMUL VISUAL APCHS IN USE RY 18L, 18R.",["18L","18R"]],["ILS APCH IN USE RY 36L, 36R.",["36L","36R"]],["VISUAL APCHS IN USE RWY 18L, RWY 18R.",["18L","18R"]],["ILS RWY 19 APCH IN USE.",["19"]],["SIMUL, VISUAL APCHS RWY 20L, RWY 20R IN USE.",["20L","20R"]],["VISUAL APCH 23R, 23L IN USE.",["23R","23L"]],["PARL ILS RWY 23R AND 23L APPROACHES IN USE.",["23R","23L"]],["RNAV Y APCH IN USE RUNWAY 9L.",["09L"]],["ILS APCH IN USE RWYS 9L AND 09R.",["09L","09R"]]];
 for(const [clause,expected] of variants){
  const html=render([report('combined',5,'O','0054','SYNTHETIC ATIS. '+clause+' SIMUL DEPS IN USE RY 18R 18C 18L. RWY 27 CONDITION CODES 5 5 5.')]);
  assert.ok(html.includes('LANDING</div><div class="atis-value">'+expected.join(' · ')+'</div>'),clause);
  assert.match(html,/DEPARTING<\/div><div class="atis-value">18R · 18C · 18L<\/div>/);
 }
});

test('approach-in-use grammar rejects negated, ambiguous and nonconfiguration text',()=>{
 for(const clause of ["NO SIMUL VISUAL APCHS IN USE RY 18L, 18R.","SIMUL VISUAL APCHS IN USE RY 18L, 18R CLOSED.","VISUAL APCH RWY 1L NOT AVAILABLE.","SIMUL APPROACHES IN USE.","SIMUL APCHS TO PARL RWYS IN USE.","ILS APCH IN USE RY 37.","ILS APCH IN USE RY 18.5.","RWY 18R ALIGNMENT INDICATOR LIGHTS OTS.","IF VISUAL APCH IN USE RY 18L.","SIMUL VISUAL APCHS IN USE RY 18L FREQ 118.5."]){
  const html=render([report('combined',5,'O','0054','SYNTHETIC ATIS. '+clause+' SIMUL DEPS IN USE RY 18R 18C 18L.')]);
  assert.match(html,/LANDING<span class="atis-state"> · UNAVAILABLE/,clause);
  assert.match(html,/DEPARTING<\/div><div class="atis-value">18R · 18C · 18L<\/div>/);
 }
});

test('ATL split reports show independently advertised runways, not NOTAM or RNAV procedure mentions',()=>{
 const arr=report('arr',5,'C','0152','SYNTHETIC ATIS. SIMULTANEOUS APCHS IN USE VIS 26R, VIS 27L, VIS 28. NOTAMS... IM RWY 27L OTS, IM RWY 28 OTS. CRANE BETWEEN RWY 9R AND RWY 10 AT 80 FT.');
 const dep=report('dep',4,'P','0152','SYNTHETIC ATIS. SIMUL DEPS, DEPG RWYS, 26L, 27R. XPECT RNAV OFF THE GROUND DEPTG RWY 26L, XPECT RNAV OFF THE GROUND DEPTG RWY 27R. RWY 27R DEPS TWY W OPERATIONS IN EFFECT. NOTAMS... TWY R10 CLSD.');
 const html=render([arr,dep]);
 assert.match(html,/LANDING<\/div><div class="atis-value">26R · 27L · 28<\/div>/);
 assert.match(html,/DEPARTING<\/div><div class="atis-value">26L · 27R<\/div>/);
 assert.match(html,/class="atis-issue">ISSUED <strong>0152Z<\/strong><\/span><span class="atis-sep" aria-hidden="true">·<\/span><span class="atis-info">INFO P<\/span>/);
 assert.match(render([arr]),/DEPARTING<span class="atis-state"> · UNAVAILABLE/);
 assert.match(render([dep]),/LANDING<span class="atis-state"> · UNAVAILABLE/);
 assert.match(render([{...arr,updatedAt:stamp(60)},dep]),/LANDING<span class="atis-state"> · STALE<\/span><\/div><div class="atis-value">26R · 27L · 28/);
});

test('explicit typed approach and departing-runway lists accept observed variants',()=>{
 for(const [kind,text,expected] of [["arr","SIMULTANEOUS APCHS IN USE VIS 26R, VIS 27L, VIS 28.",["26R","27L","28"]],["arr","APPROACH IN USE ILS RY 31R, VISUAL APCH RY 31L.",["31R","31L"]],["dep","SIMUL DEPS, DEPG RWYS, 26L, 27R.",["26L","27R"]],["dep","DEPG RWYS 32.",["32"]],["dep","DEPG RWYS 26R, 19R AND 19L.",["26R","19R","19L"]],["dep","DEPG RWYS 8L, 8R.",["08L","08R"]],["dep","SIMUL PARL TRAFFIC DEPG RWYS 18R, 17R.",["18R","17R"]]]){
  const html=render([report(kind,5,'T','0152',text)]);
  const label=kind==='arr'?'LANDING':'DEPARTING';
  assert.ok(html.includes(label+'</div><div class="atis-value">'+expected.join(' · ')+'</div>'),text);
 }
});

test('new list grammar rejects negated, invalid, and unrelated runway mentions',()=>{
 for(const [kind,text] of [["arr","NO SIMULTANEOUS APCHS IN USE VIS 26R, VIS 27L."],["arr","SIMULTANEOUS APCHS IN USE VIS 26R, VIS 27L CLOSED."],["arr","SIMUL APCHS IN USE."],["arr","APCHS IN USE VIS 26R, VIS 37."],["arr","APCHS IN USE VIS 26R FREQ 118.5."],["dep","NO SIMUL DEPS, DEPG RWYS, 26L, 27R."],["dep","DEPG RWYS 26L, 27R NOT AUTHORIZED."],["dep","XPECT RNAV OFF THE GROUND DEPTG RWY 26L."],["dep","RWY 27R DEPS TWY W OPERATIONS IN EFFECT."],["dep","DEPG RWYS 26L, 00."],["dep","DEPG RWYS 26L 9750 FT AVL."],["dep","RWY 26L CONDITION CODES 5 5 5."]]){
  const html=render([report(kind,5,'T','0152',text)]);
  assert.ok(html.includes((kind==='arr'?'LANDING':'DEPARTING')+'<span class="atis-state"> · UNAVAILABLE</span>'),text);
 }
});

const corpus=require('./fixtures/atis-runway-corpus.cjs');
const expectedRunways=value=>value?value.split(' '):[];
test('reviewed ATIS corpus includes all 63 stations and 76 source reports',()=>{
 assert.equal(new Set(corpus.current.map(row=>row[0])).size,63);
 assert.equal(corpus.current.length,76);
 assert.equal(new Set(corpus.current.map(row=>row[0]+'/'+row[1])).size,76);
});
test('shared ATIS rules produce the reviewed lists regardless of station identity',()=>{
 for(const [origin,type,text,arr,dep] of [...corpus.current,...corpus.historical]){
  for(const station of [origin,'KMEM','KATL']){
   const q={...report(type,5,'S','1200','SYNTHETIC ATIS. '+text),airport:station};
   context.atisData={airports:{[station]:[q]},configured_airports:[station]};
   context.atisRetrieved=stamp(1);
   const html=vm.runInContext('atisBlock('+JSON.stringify(station)+')',context);
   for(const [direction,label,expected] of [['arr','LANDING',arr],['dep','DEPARTING',dep]]){
    const values=type==='combined'||type===direction?expectedRunways(expected):[];
    const wanted=values.length?label+'</div><div class="atis-value">'+values.join(' · ')+'</div>':label+'<span class="atis-state"> · UNAVAILABLE</span></div><div class="atis-value">—</div>';
    assert.ok(html.includes(wanted),origin+' '+type+' as '+station+' '+label+' '+text);
   }
  }
 }
});
test('shared exclusion corpus never promotes notices, restrictions, or unrelated numbers into runway values',()=>{
 for(const text of corpus.excluded){
  const html=render([report('combined',5,'T','1200','SYNTHETIC ATIS. '+text)]);
  assert.match(html,/LANDING<span class="atis-state"> · UNAVAILABLE/,text);
  assert.match(html,/DEPARTING<span class="atis-state"> · UNAVAILABLE/,text);
 }
});
test('an expected runway list before a notice stays visible without importing notice numbers',()=>{
 const html=render([report('combined',5,'T','1200','ARR EXP RWY 18L. DEPS EXP RWYS 22L 28R FROM NOVEMBER 5 9750 FT AVL. NOTAMS... LANDING RWY 27. DEPG RWY 05.')]);
 assert.match(html,/LANDING<\/div><div class="atis-value">18L<\/div>/);
 assert.match(html,/DEPARTING<\/div><div class="atis-value">22L · 28R<\/div>/);
 assert.match(html,/NOTAMS/);
});

 test('APR and ampersand arrival lists and explicitly qualified jet departures',()=>{
 const text='ILS AND VIS APR IN USE, RY26L & RY26R. JETS DEPART RUNWAYS 8L AND 8R FOR NOISE ABATEMENT. NOTAMS... DEPG RWY 27.';
 for(const station of ['KONT','KMEM','KATL']){
 const q={...report('combined',5,'X','0553',text),airport:station};
 context.atisData={airports:{[station]:[q]},configured_airports:[station]};context.atisRetrieved=stamp(1);
 const html=vm.runInContext('atisBlock('+JSON.stringify(station)+')',context);
 assert.match(html,/class="atis-value">26L · 26R<\/div>/);
 assert.match(html,/class="atis-value"><span title="Aircraft-specific departure configuration; see full ATIS information" aria-label="08L · 08R — aircraft-specific departure configuration">08L · 08R<\/span><\/div>/);
 assert.equal(vm.runInContext('advertised('+JSON.stringify(text)+',"dep").length',context),0);
 }
 const stale=render([report('combined',60,'X','0553',text)]);assert.match(stale,/DEPARTING<span class="atis-state"> · STALE/);assert.match(stale,/Aircraft-specific departure configuration; see full ATIS information/);
 for(const bad of ['NO JETS DEPART RUNWAYS 8L AND 8R FOR NOISE ABATEMENT.','JETS DEPART RUNWAYS 8L AND 37 FOR NOISE ABATEMENT.','IF JETS DEPART RUNWAYS 8L AND 8R FOR NOISE ABATEMENT.','NOTAMS... JETS DEPART RUNWAYS 8L AND 8R FOR NOISE ABATEMENT.','JETS DEPART RUNWAYS 8L AND 8R FOR NOISE ABATEMENT ONLY.']){
 const html=render([report('combined',5,'X','0553',bad)]);assert.doesNotMatch(html,/Aircraft-specific departure configuration; see full ATIS information/);assert.match(html,/DEPARTING<span class="atis-state"> · UNAVAILABLE/);
 }
 });
