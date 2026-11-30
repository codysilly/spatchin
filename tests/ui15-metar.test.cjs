'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {splitMetarDisplay,fitMetarBody,BASE_FONT_SIZE,MIN_FONT_SIZE}=require('./ui15-metar-functions.cjs');
const plain=value=>JSON.parse(JSON.stringify(value));
const split=raw=>plain(splitMetarDisplay(raw));
const fit=(body,width)=>plain(fitMetarBody(body,width,BASE_FONT_SIZE,MIN_FONT_SIZE));
test('UI15 METAR strips only the opening station and preserves every report group',()=>{
 const raw='METAR KMEM 301454Z 03007KT 10SM CLR 07/01 A3022 RMK AO2 SLP233 T00670006 52013 $';
 assert.deepEqual(split(raw),{reportType:'METAR',bodyGroups:['301454Z','03007KT','10SM','CLR','07/01','A3022'],remarks:'RMK AO2 SLP233 T00670006 52013 $'});
 assert.equal(raw,'METAR KMEM 301454Z 03007KT 10SM CLR 07/01 A3022 RMK AO2 SLP233 T00670006 52013 $');
 const long='METAR KMEM 301454Z 18015G28KT 150V210 3SM R18L/2400FT -TSRA BR FEW008 BKN015CB OVC040 22/21 A2987 RMK AO2 PK WND 19032/1442 SLP112 P0012 T02220211';
 assert.deepEqual(split(long).bodyGroups,['301454Z','18015G28KT','150V210','3SM','R18L/2400FT','-TSRA','BR','FEW008','BKN015CB','OVC040','22/21','A2987']);
 assert.equal(split(long).remarks,'RMK AO2 PK WND 19032/1442 SLP112 P0012 T02220211');
});
test('UI15 split respects whole RMK tokens, missing and unusual station groups',()=>{
 const cases=[
 ['SPECI KGEG 301454Z COR AUTO 27008KT 10SM', 'SPECI', ['301454Z','COR','AUTO','27008KT','10SM'],''],
 ['KMEM 301454Z 03007KT','', ['301454Z','03007KT'],''],
 ['METAR KMEM 301454Z RMK','METAR',['301454Z'],'RMK'],
 ['METAR KMEM 301454Z RMK $','METAR',['301454Z'],'RMK $'],
 ['METAR KMEM 301454Z XRMK RMKX RMK AO2 RMK $','METAR',['301454Z','XRMK','RMKX'],'RMK AO2 RMK $'],
 ['METAR 301454Z 03007KT','METAR',['301454Z','03007KT'],''],
 ['METAR K12 301454Z','METAR',['K12','301454Z'],''],
 ['METAR AUTO 301454Z','METAR',['AUTO','301454Z'],''],
 ['METAR TSRA 301454Z','METAR',['TSRA','301454Z'],''],
 ['METAR COR KMEM 301454Z','METAR',['COR','KMEM','301454Z'],''],
 ['METAR\tKMEM\n301454Z  1 1/2SM\nRMK\tAO2  $','METAR',['301454Z','1','1/2SM'],'RMK\tAO2  $']
 ];
 for(const [raw,type,groups,remarks] of cases)assert.deepEqual(split(raw),{reportType:type||null,bodyGroups:groups,remarks},raw);
});
test('UI15 fit uses a base of 15, a minimum of 12 and floors the scaled size',()=>{
 assert.equal(BASE_FONT_SIZE,15);assert.equal(MIN_FONT_SIZE,12);
 assert.deepEqual(fit(100,110),{fontSize:15,wrap:false});
 assert.deepEqual(fit(100,100),{fontSize:15,wrap:false});
 assert.deepEqual(fit(100,94),{fontSize:14,wrap:false});
 assert.deepEqual(fit(100,85),{fontSize:12,wrap:false});
 assert.deepEqual(fit(100,80),{fontSize:12,wrap:false});
 assert.deepEqual(fit(100,79.99),{fontSize:12,wrap:true});
 assert.deepEqual(fit(400,120),{fontSize:12,wrap:true});
 for(const width of [0,undefined,null,NaN,-1])assert.deepEqual(fit(100,width),{fontSize:15,wrap:false});
 assert.deepEqual(fit(0,100),{fontSize:15,wrap:false});
});
