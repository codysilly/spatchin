'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const src=readFileSync(path.join(__dirname,'../app.js'),'utf8');
const a=src.indexOf('function advertised(text,kind,qualified=false){');
const b=src.indexOf('\nconst ATIS_STALE_MS=',a);
assert.ok(a>=0&&b>a);
const ctx=vm.createContext({});
new vm.Script(src.slice(a,b)).runInContext(ctx);
const parse=(t,k,q=false)=>Array.from(ctx.advertised('SYNTHETIC ATIS. '+t,k,q));
// Synthetic minimal wording patterns from the private archive review. No full provider reports.
const rows=[
 ['ILS 22L, VA 22R, DEP 27.','22L 22R','27'],
 ['ILS 27, ILS 22L, DEP 22R.','27 22L','22R'],
 ['RNAV X 33L, DEP 15R.','33L','15R'],
 ['RNAV Y 22L, DEP 22L.','22L','22L'],
 ['EXPC ILS, RNAV, OR VISUAL APCH, SIMUL APCHS IN USE, RWY 16R, RWY 16L, RWY 17R.','16R 16L 17R',''],
 ['EXPC ILS, RNAV, OR VISUAL APCH, SIMUL APCHS IN USE, RWY 26, RWY 34R, RWY 35L, RWY 35R.','26 34R 35L 35R',''],
 ['SIMUL APCHS TO INT RWYS IN USE, ILS RUNWAY 15 APCH, RNAV Y RWY 21 APCH.','15 21',''],
 ['ILS RWY 8R APCH, ILS RWY 9L APCH, ILS RWY 10 APCH. NOTAMS... IM RWY 10 OTS.','08R 09L 10',''],
 ['RNAV VA 30 ILS VA 28R.','30 28R',''],
 ['ARRIVALS EXPECT ILS V RWY 9R APCH, OR ILS V RWY 17 APCH.','09R 17',''],
 ['ARRIVALS EXPECT ILS RWY 32, ILS RWY 28L, RNAV GPS Y RWY 28R APCH. NOTAMS... ILS RWY 28R OTS.','32 28L 28R',''],
 ['ARRIVALS EXPECT ILS APCH RWY 10L, , RWY 10R/28L NOISE SENSITIVE TILL 6 AM. DEPG RWYS RWY 10L.','', '10L'],
 ['ILS AND VIS APR IN USE, RY 26R, RNAV/GPS APCH RY 26L IN USE. LNDG AND DEPG RY 26L AND RY 26R.','26R 26L','26L 26R'],
 ['DEPG RWYS RWY 28R AND 28L.','', '28R 28L'],
 ['SIMUL CLSLY SPCD DPNDNT ILS RY 28R AND ILS RY 28L.','28R 28L',''],
 ['APPROACH IN USE RNAV GPS Z RY 13L, RNAV GPS X RY 22L. DEPG RY 13R.','13L 22L','13R'],
 ['ILS APCH IN USE RY 36L, 36R, SIMUL APCHS IN USE. DEPG RWYS 36C.','36L 36R','36C']
];
const expected=s=>s?s.split(' '):[];
for(const [text,arr,dep] of rows)test('archive wording: '+text,()=>{
 assert.deepEqual(parse(text,'arr'),expected(arr));
 assert.deepEqual(parse(text,'dep'),expected(dep));
 assert.deepEqual(parse(text,'dep',true),[]);
});
