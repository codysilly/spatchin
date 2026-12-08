'use strict';
// node tests/atis-parser-regression.cjs   (offline, no dependencies)
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
function load(file){
 const src=fs.readFileSync(file,'utf8'),a=src.indexOf('function advertised(text,kind,qualified=false){');
 assert.ok(a>=0,'function opening not found');
 let b=src.indexOf('const ATIS_STALE_MS=',a);if(b<0)b=src.length;
 return new Function(src.slice(a,b)+';return advertised')();
}
const advertised=load(path.join(__dirname,'..','app.js'));
const rd=f=>fs.readFileSync(path.join(__dirname,f),'utf8').split('\n').filter(Boolean);
const P='SYNTHETIC ATIS. ',sp=s=>s?s.split(' '):[];
let n=0;const eq=(a,b,m)=>{assert.deepEqual(a,b,m);n++;};

// 1. Existing reviewed corpus (87 rows, exact arrays, applicable directions only)
for(const row of rd('fixtures/atis-token-corpus.txt')){
 const [origin,type,arr,dep,...rest]=row.split('|'),text=P+rest.join('|');
 if(type==='arr'||type==='combined')eq(advertised(text,'arr'),sp(arr),`${origin} arr: ${text}`);
 if(type==='dep'||type==='combined')eq(advertised(text,'dep'),sp(dep),`${origin} dep: ${text}`);
}
// 2. Existing exclusions (both directions empty)
for(const t of rd('fixtures/atis-token-exclusions.txt')){eq(advertised(P+t,'arr'),[],t);eq(advertised(P+t,'dep'),[],t);}
// 3. Qualified path
const ont='ILS AND VIS APR IN USE, RY26L & RY26R. JETS DEPART RUNWAYS 8L AND 8R FOR NOISE ABATEMENT. NOTAMS... DEPG RWY 27.';
eq(advertised(P+ont,'arr'),['26L','26R']);eq(advertised(P+ont,'dep'),[]);eq(advertised(P+ont,'dep',true),['08L','08R']);
for(const bad of ['NO JETS DEPART RUNWAYS 8L AND 8R FOR NOISE ABATEMENT.','IF JETS DEPART RUNWAYS 8L AND 8R FOR NOISE ABATEMENT.','NOTAMS... JETS DEPART RUNWAYS 8L AND 8R FOR NOISE ABATEMENT.','JETS DEPART RUNWAYS 8L AND 37 FOR NOISE ABATEMENT.','JETS DEPART RUNWAYS 8L AND 8R FOR NOISE ABATEMENT ONLY.','AIR CARRIER JETS DEPART RUNWAYS 8L FOR NOISE ABATEMENT.'])eq(advertised(P+bad,'dep',true),[],bad);
eq(advertised(P+'JETS DEPART RWYS RWY 8L AND 8R FOR NOISE ABATEMENT.','dep',true),['08L','08R']);
eq(advertised(P+'JETS DEPART RWY 8L FOR NOISE ABATEMENT.','dep'),[]);
// 4. Notice boundary
const nb='ARR EXP RWY 18L. DEPS EXP RWYS 22L 28R FROM NOVEMBER 5 9750 FT AVL. NOTAMS... LANDING RWY 27. DEPG RWY 05.';
eq(advertised(P+nb,'arr'),['18L']);eq(advertised(P+nb,'dep'),['22L','28R']);
// 5. FLL, full transcription (06 Dec 2026)
const fll='SYNTHETIC ATIS. ARRIVALS EXPECT ILS APCH RWY 10L OR 10R. DEPG RWYS RWY 10L AND 10R. PARL OPS ARE BEING CNTD. TWR FREQ FOR RWY 10L IS 119.3 TWR FREQ FOR RWY 10R IS 120.2. NOTAM. TWY A CLSD.';
eq(advertised(fll,'arr'),['10L','10R']);eq(advertised(fll,'dep'),['10L','10R']);
eq(advertised(fll.toLowerCase().replace(/ /g,'\n  '),'dep'),['10L','10R']); // case + whitespace

// ATL wording: synthetic transcription of the observed approach clause.
const atl='SIMUL APCHS ARE IN PROGRESS, VISUAL APPROACH RWY 26R, VISUAL APPROACH RWY 27R, VISUAL APPROACH RWY 28.';
eq(advertised(P+atl,'arr'),['26R','27R','28']);
eq(advertised(P+atl,'dep'),[]);
eq(advertised(P+atl+' SIMUL DEPS, DEPG RWYS, 26L, 27R. NOTAMS... LANDING RWY 27L.','dep'),['26L','27R']);
eq(advertised(P+atl+' NOTAMS... LANDING RWY 27L.','arr'),['26R','27R','28']);
eq(advertised(P+'SIMULTANEOUS APPROACHES ARE IN PROGRESS, ILS APCH RWY 09L AND 09R.','arr'),['09L','09R']);
for(const bad of ['SIMUL APCHS ARE IN PROGRESS, RWY 26R.','SIMUL DEPS ARE IN PROGRESS, DEPG RWY 26L.','SIMUL APCHS ARE IN PROGRESS, VISUAL APPROACH RWY 26R CLOSED.','SIMUL APCHS ARE IN PROGRESS, VISUAL APPROACH RWY 26R IF WIND CALM.','SIMUL APCHS ARE IN PROGRESS, VISUAL APPROACH RWY 26R AND RWY.','SIMUL APCHS ARE IN PROGRESS, VISUAL APPROACH RWY 26R, UNKNOWN RWY 28.','NO SIMUL APCHS ARE IN PROGRESS, VISUAL APPROACH RWY 26R.','NOTAMS... '+atl]){
 for(const kind of ['arr','dep'])eq(advertised(P+bad,kind),[],bad);
}

// 6. Generated positives: direction cue x marker form x list shape x id set
const markers=['RWY ','RWYS ','RWYS RWY ','RWYS, RWY ','RUNWAYS RWY ','RY ','RWY RWY ','RUNWAY ',''];
const sets=[['10L'],['10L','10R'],['28R','28L','28C'],['1R','1L','26'],['09','36']];
const joiners=[', ',' AND ',' OR ',' ',' & ',', AND '],arrCues=['LANDING ','LNDG ','ARRIVALS EXPECT ILS APCH ','EXPECT VISUAL APCH ','ILS ','SIMUL VISUAL APCHS IN USE, ARR EXP ','PARL ILS ','VISUAL APPROACH '],depCues=['DEPG ','DEPARTING ','DEPS EXP ','DEPARTURES ','SIMUL DEPS, DEPG ','SIMUL PARL TRAFFIC DEPG '];
const norm=r=>/^\d[LRC]?$/.test(r)?'0'+r:r;
let gen=0, markerSeed=0x5eed1234;
const markerRandom=()=>((markerSeed=(Math.imul(markerSeed,1664525)+1013904223)>>>0)/4294967296);
for(const cue of [...arrCues,...depCues])for(const m of markers)for(const set of sets)for(const j of joiners){
 // unmarked IDs directly after "ILS "/"LANDING " etc. are fine; require a marker only where the cue is not itself a direction word
 const body=set.map((r,i)=>(i===0||j.trim()===''||markerRandom()<0.5?m:'')+r).join(j);
 const text=`${P}${cue}${body}.`,isArr=arrCues.includes(cue);
 const exp=set.map(norm);
 eq(advertised(text,isArr?'arr':'dep'),exp,text);eq(advertised(text,isArr?'dep':'arr'),[],text);gen++;
}
// both directions + split reports + duplicates
for(const m of markers)eq(advertised(`${P}LNDG AND DEPG ${m}27L, ${m}27L AND ${m}27R.`,'dep'),['27L','27R']);
eq(advertised(P+'ARR EXP RWY 18L, RWY 18L, RWY 18R. DEPG RWY 18R.','arr'),['18L','18R']);
eq(advertised(P+'LANDING AND DEPARTING RUNWAYS RWY 20R AND 20L.','arr'),['20R','20L']);
eq(advertised(P+'DEPG RWYS RWY 10L AND 10R. ','arr'),[]);
eq(advertised('arrivals expect ils rwy 4r. depg rwy   22l ,  rwy 22r.','arr'),['04R']);
eq(advertised('arrivals expect ils rwy 4r. depg rwy   22l ,  rwy 22r.','dep'),['22L','22R']);
eq(advertised(P+'DEPG RWYS 1R FULL LENGTH AND RWY 1L AT BRAVO, RWY 8L FROM INT W 10,150 FEET TODA.','dep'),['01R','01L','08L']);
eq(advertised(P+'DEPARTURES RWY 10L, TWR FREQ 120.2.','dep'),['10L']);

// 7. Adversarial / must-be-empty (both directions). Unrelated valid clause alongside is still extracted.
const bad=['DEPG RWY 10L AND RWY','DEPG RWY 10L EXPECT','DEPG RWY 10L TO RWY 10R','DEPG RWY 10L AND RWYS','DEPG RWY 10L TO','ARRIVALS EXPECT ILS RWY 10L, SIMUL','DEPG RWY 10L ARE','DEPG RWY 10L EXPECT RWY 10R','LANDING RWY 10L ARE RWY 10R','DEPG RWYS RWY 10L AND 37.','DEPG RWYS RWY 10L AND 10R CLOSED.','DEPG RWY 10L AND 10R NOT AVBL.','NO DEPG RWYS RWY 10L.','DEPG RWY 10L OR RWY 00.','DEPG RWY 10L, 5000 FT.','DEPG RWYS RWY 10L AND RIGHT.','DEPG RWY 10L AND','DEPG RWY 10L IF WIND CALM.','DEPG RWY 10L 10R 9750 FT AVL.','RWYS RWY 10L AND 10R.','RWY 10L AND RWY 10R IN USE FOR LAHSO.','TWR FREQ FOR RWY 10L IS 119.3 TWR FREQ FOR RWY 10R IS 120.2.','RWY 10L LGT OTS, RWY 10R ALS OTS.','RWY 10L, 10R CONDITION 5 5 5.','ARRIVALS EXPECT RWY 10L, TWY A CLSD','ARRIVALS EXPECT ILS RWY 10L OR VISUAL APCH.','ILS RWY 10L, 10R, 12.5','LDG RWY 10L 1853Z','LANDING RWY 10L, DEPG','EXPECT RWY 10L','DEPG RWY 10L ILS RWY 10R','SIMUL ILS 10L OR VISUAL APCHS IN USE.','NOTAM. ARR EXP RWY 10L. DEPG RWY 10R.','NOTICE TO AIRMEN. LANDING RWY 10L.'];
for(const b of bad){for(const k of ['arr','dep']){const r=advertised(P+b,k);eq(r,[],`${k}: ${b} -> ${r}`);}}
eq(advertised(P+'ARR EXP RWY 18R CLSD. DEPG RWY 27.','dep'),['27']);
eq(advertised(P+'DEPG RWY 27L AND 99. ARRIVALS EXPECT ILS RWY 10L.','arr'),['10L']);
eq(advertised(P+'DEPG RWY 27L AND 99. DEPG RWY 27R.','dep'),['27R']);
// Ambiguous operational meaning: remains empty by design (no silent partial acceptance)
eq(advertised(P+'SIMULTANEOUS APPROACHES IN USE, ILS RY 34R RNAV Z RY 34L OR VISUAL APCHS IN USE.','arr'),[]);
eq(advertised(P+'SIMUL VISUAL APCHS IN USE, LNDG RWYS 17R AND LEFT.','arr'),[]);

// 8. Randomized no-false-positive fuzz: any sentence with an invalid/foreign token must be empty
const toks=['RWY','RWYS','10L','10R','AND','OR',',','DEPG','LANDING','ILS','APCH','IN','USE','TWY','37','CLSD','FREQ','119.3','5000','FT','NOTAM','XYZZY','FROM','LEFT'];
let seed=12345;const rnd=()=>(seed=(seed*1103515245+12345)&0x7fffffff)/0x7fffffff;
for(let i=0;i<3000;i++){
 const len=1+Math.floor(rnd()*14),s=Array.from({length:len},()=>toks[Math.floor(rnd()*toks.length)]).join(' ')+'.';
 for(const k of ['arr','dep']){const r=advertised(s,k);assert.ok(r.every(x=>/^(?:0[1-9]|[12]\d|3[0-6])[LRC]?$/.test(x)),s);
  if(/\b(?:37|XYZZY|CLSD|LEFT|TWY|FREQ|5000|FT|FROM|NOTAM)\b/.test(s)&&!/\bFROM\b|\bFREQ\b/.test(s)&&!/\bNOTAM\b/.test(s))assert.deepEqual(r,[],s);}
 n++;
}
// 8b. Fail closed, never truncate: a restriction near any length boundary must still suppress the runway
for(const len of [19990,19995,20000,20005,49000]){const pad='X '.repeat(Math.floor(len/2));
 eq(advertised(P+pad+'. DEPG RWY 10L CLOSED.','dep'),[],'len '+len);
 eq(advertised(P+'DEPG RWY 10L '+'X '.repeat(Math.floor(len/2))+'CLOSED.','dep'),[],'len '+len);}
eq(advertised('X. '.repeat(60000)+'DEPG RWY 10L.','dep'),[]);
// 9. Bounded processing
const t0=Date.now();
for(const s of ['DEPG '+'RWY 10L, '.repeat(20000),'RWYS '.repeat(50000)+'10L','DEPG RWYS '+'RWY '.repeat(300)+'10L AND 10R.','A. '.repeat(100000),'ARR EXP '+'ILS RWY 10L, '.repeat(5000)+'X.',('DEPG RWY 10L, '.repeat(30)+'. ').repeat(500),'DEPG RWY 10L FROM '+'W '.repeat(50000)])for(const k of ['arr','dep']){advertised(s,k);advertised(s,k,true);}
assert.ok(Date.now()-t0<2000,'bounded: '+(Date.now()-t0)+'ms');n++;
eq(advertised(null,'arr'),[]);eq(advertised(undefined,'dep'),[]);eq(advertised(P+'DEPG RWY 10L.','bogus'),[]);
console.log(`ok: ${n} assertions (${gen} generated positives), ${Date.now()-t0}ms stress`);
