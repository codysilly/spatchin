'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const src=fs.readFileSync(path.join(__dirname,'../app.js'),'utf8');
const a=src.indexOf('function advertised(text,kind,qualified=false){'),b=src.indexOf('const ATIS_STALE_MS=',a);
assert.ok(a>=0&&b>a);const ctx=vm.createContext({});new vm.Script(src.slice(a,b)).runInContext(ctx);
const rows=[
 ['DEPG RWY 10L FROM W 10R.',[]],
 ['DEPG RWY 10L AND AND 10R.',[]],
 ['DEPG RWY 10L OR AND 10R.',[]],
 ['DEPG RWY 10L FROM W, RWY 10R.',['10L','10R']],
 ['DEPG RWY 10L FROM W AND 10R.',['10L','10R']],
 ['DEPG RWY 10L, NOTAM. DEPG RWY 27.',['10L']],
 ['DEPG RWY 10L, AND RWY 10R.',['10L','10R']],
 ['DEPG RWY 10L FULL LENGTH 10R.',[]],
 ['DEPG RWY 10L AT BRAVO 10R.',[]],
 ['DEPG RWY 10L FROM W RWY 10R.',['10L','10R']]
];
for(const [text,dep] of rows)test('ATIS boundary: '+text,()=>{
 const raw='SYNTHETIC ATIS. '+text;
 assert.deepEqual(Array.from(ctx.advertised(raw,'dep')),dep);
 assert.deepEqual(Array.from(ctx.advertised(raw,'arr')),[]);
 assert.deepEqual(Array.from(ctx.advertised(raw,'dep',true)),[]);
});
