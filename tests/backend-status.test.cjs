'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const now=Date.parse('2026-12-08T05:00:00Z');
const iso=ms=>new Date(ms).toISOString();
const obs=age=>({metars:[{icaoId:'KMEM',rawOb:'TEST',obsTime:(now-age*60000)/1000}]});
test('METAR uses observation time and preserves unavailable and missing states',async()=>{
 const {airportStatus}=await import('../backend.mjs');
 assert.equal(airportStatus('METAR',obs(69),'MEM',now).state,'current');
 assert.equal(airportStatus('METAR',obs(70),'MEM',now).state,'stale');
 assert.equal(airportStatus('METAR',obs(-10),'MEM',now).state,'unknown');
 assert.equal(airportStatus('METAR',obs(0),'ORD',now).state,'missing');
 assert.equal(airportStatus('METAR',null,'MEM',now).state,'unavailable');
});
test('TAF expiration and NOTAM snapshot health are distinct',async()=>{
 const {airportStatus}=await import('../backend.mjs');
 const taf={tafs:[{icaoId:'KMEM',rawTAF:'TEST',issueTime:iso(now-60000),validTimeTo:now/1000}]};
 assert.equal(airportStatus('TAF',taf,'MEM',now).state,'expired');
 const notam={retrieved_utc:iso(now),publication:{freshness_policy:'AGE_LIMIT',stale_after_hours:2},airports:{KMEM:{notices:[],completeness:'UNKNOWN'}}};
 const status=(time=now)=>airportStatus('NOTAM',notam,'MEM',time);
 assert.equal(status().state,'current');
 assert.match(status().detail,/0 snapshot records/);
 assert.doesNotMatch(status().detail,/completeness|coverage unknown|verified zero/i);
 notam.airports.KMEM.notices.push({text:'SYNTHETIC'});
 assert.equal(status().state,'current');
 assert.match(status().detail,/1 snapshot records/);
 notam.airports.KMEM.notices[0].formatted_texts=[null,{type:'LOCAL_FORMAT'},{type:'LOCAL_FORMAT',text:42}];
 assert.match(status().detail,/0 shown from 1 snapshot records.*source text missing/);
 assert.equal(airportStatus('NOTAM',notam,'ORD',now).state,'missing');
 assert.equal(airportStatus('NOTAM',null,'MEM',now).state,'unavailable');
 assert.equal(status(now+2*3600000).state,'current');
 assert.equal(status(now+2*3600000+1).state,'stale');
 assert.equal(status(now-1).state,'unknown');
 notam.airports.KMEM.completeness='INCOMPLETE';
 assert.equal(status().state,'partial');
 assert.match(status().detail,/conflicting FAA record withheld/);
 assert.equal(status(now+3*3600000).state,'stale');
 assert.match(status(now+3*3600000).detail,/conflicting FAA record withheld/);
 delete notam.airports.KMEM.completeness;
 assert.equal(status().state,'current');
 delete notam.publication.freshness_policy;
 assert.equal(status().state,'unknown');
});
test('ATIS distinguishes unconfigured and partial reports',async()=>{
 const {airportStatus}=await import('../backend.mjs');
 const snapshot={retrieved_utc:iso(now),configured_airports:['KMEM'],airports:{KMEM:[{type:'arr',datis:'TEST',updatedAt:iso(now)}]}};
 assert.equal(airportStatus('ATIS',snapshot,'MEM',now).state,'partial');
 assert.equal(airportStatus('ATIS',snapshot,'ORD',now).state,'not configured');
 snapshot.airports.KMEM.push({type:'dep',datis:'TEST',updatedAt:iso(now)});
 assert.equal(airportStatus('ATIS',snapshot,'MEM',now).state,'current');
});
test('runway and diagram records require relevant coverage and dates',async()=>{
 const {airportStatus}=await import('../backend.mjs');
 assert.equal(airportStatus('RWY',{airports:{MEM:[{}]}},'MEM',now).state,'partial');
 assert.equal(airportStatus('RWY',{airports:{MEM:[{}]},airport_coverage:{MEM:{status:'available',runway_ends:1}}},'MEM',now).state,'present');
 assert.equal(airportStatus('Diagram',{airports:{MEM:{icao:'KMEM',pdf_name:'test.pdf'}},effective_from_utc:iso(now-86400000),effective_to_utc:iso(now)},'MEM',now).state,'expired');
});
test('snapshot reads are limited to six relative public paths and fail independently',async()=>{
 const {loadPublished,summarize}=await import('../backend.mjs');
 const paths=[];
 const snapshots=await loadPublished(async(path,options)=>{
  paths.push(path);
  assert.equal(options.redirect,'error');assert.equal(options.credentials,'omit');
  return {ok:path!=='./data/metars.json',json:async()=>({})};
 });
 assert.deepEqual(paths,['./data/metars.json','./data/tafs.json','./data/atis.json','./data/notams.json','./data/runways.json','./data/airport-diagrams.json']);
 assert.equal(snapshots.METAR,null);
 const result=summarize(snapshots,now);
 assert.equal(result.rows.length,130);assert.equal(result.feeds.length,6);
 assert.equal(result.feeds[0].counts.unavailable,130);
});
test('public and local dashboards link to Backend without changing their parity',()=>{
 const root=readFileSync('index.html','utf8'),local=readFileSync('dashboard/index.html','utf8');
 assert.ok(root.includes('href="backend.html"'));
 assert.equal(local.replace('<base href="../">',''),root);
 assert.ok(readFileSync('backend.html','utf8').includes('src="backend.mjs"'));
});
