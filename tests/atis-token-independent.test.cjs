'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const file=require('node:path').join(__dirname,'../app.js');
const src=fs.readFileSync(file,'utf8');const start=src.indexOf('function advertised(text,kind,qualified=false){');assert.ok(start>=0);let end=src.indexOf('const ATIS_STALE_MS=',start);if(end<0)end=src.length;const f=new Function(src.slice(start,end)+';return advertised')();
const cases=[
// Independent findings from revision 2
['DEPG RWY 10L, APCH RWY 10R.','',''],
['DEPG RWY 10L, ILS APCH RWY 10R.','10R','10L'],
['LANDING DEPARTING RWY 10L.','',''],
['DEPG RWY 10L IN USE 10R.','',''],
// PR 161 positive corpus additions
['ILS APCH IN USE RY 18L, 18R, SIMUL APCHS IN USE. SIMUL DEPS IN USE RY 18R 18C 18L.','18L 18R','18R 18C 18L'],
['ILS RWY 8 APCH IN USE, VISUAL APPROACHES IN USE.','08',''],
['ILS 22L, DEP 22R.','22L','22R'],
['ARRIVALS EXPECT ILS APCH RWY 10L OR 10R. DEPG RWYS RWY 10L AND 10R.','10L 10R','10L 10R'],
['SIMUL CLSLY SPCD DPNDNT ILS RY 28R AND ILS RY 28L. DEPG RWYS 1L, 1R.','28R 28L','01L 01R'],
['SIMULTANEOUS CLOSELY SPACED DEPENDENT ILS RWY 28R AND ILS RWY 28L.','28R 28L',''],
// PR 141 positive tests
['APPROACH IN USE RNAV GPS Z RY 13L, RNAV GPS X RY 22L. DEPG RY 13R.','13L 22L','13R'],
['APPROACH IN USE RNAV (GPS) Y RWY 18L, RNAV (RNP) W RWY 18R.','18L 18R',''],
['RNAV Y GPS APCH RWY 32L IN USE.','32L',''],
['ARRIVALS EXPECT RNAV RNP W RWY 25L, RNAV GPS V RWY 25R.','25L 25R',''],
['ILS PRM X RWY 10C APCH IN USE. LOC Z RWY 10R APCH IN USE.','10C 10R',''],
['GPS Y APCH IN USE RWY 9L. RNP Z RWY 9R APCH IN USE.','09L 09R',''],
...[
'ILS APCH IN USE RY 18L, 37, SIMUL APCHS IN USE.',
'ILS APCH IN USE RY 18L, RWY 18R CLOSED, SIMUL APCHS IN USE.',
'ILS APCH IN USE RY 18L, SIMUL APCHS IN USE ONLY.',
'RWY 18L, SIMUL APCHS IN USE.',
'ILS 22L, DEP 37.', 'ILS 22L, DEP 22R NOT AUTHORIZED.',
'DEPG RWYS RWY 10L AND 37.', 'DEPG RWYS RWY 10L AND 10R CLOSED.',
'SIMUL CLSLY SPCD DPNDNT ILS RY 28R AND ILS RY 37.',
'SIMUL CLSLY SPCD DPNDNT ILS RY 28R AND ILS RY 28L UNAVAILABLE.',
'NOTAMS... ILS APCH IN USE RY 18L, 18R, SIMUL APCHS IN USE.',
'NOTAMS... ILS 22L, DEP 22R.',
'APPROACH IN USE RNAV GPS X.', 'APPROACH IN USE RNAV GPS X RY 37.',
'APPROACH IN USE RNAV GPS X RY 22L NOT AUTHORIZED.', 'RNAV GPS X RWY 22L OTS.',
'IF RNAV GPS Z APCH IN USE RWY 13L.', 'APPROACH IN USE RNAV GPS X Z RY 22L.',
'APPROACH IN USE RNAV GPS 22.5.', 'NOTAMS... RNAV GPS X APCH IN USE RWY 22L.'
].map(t=>[t,'',''])];
let fails=0;for(const [t,a,d] of cases){for(const [k,v] of [['arr',a],['dep',d]]){try{assert.deepEqual(f('SYNTHETIC ATIS. '+t,k),v?v.split(' '):[]);}catch(e){fails++;console.error(k,t,'expected',v,'got',f(t,k));}}}
console.log(`${cases.length*2-fails}/${cases.length*2} independent and prior-PR assertions passed`);process.exitCode=fails?1:0;
