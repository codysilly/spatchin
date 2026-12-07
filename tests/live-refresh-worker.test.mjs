import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{createGate,selectReport} from '../workers/spatchin-live-refresh/src/index.mjs';

const now = Date.parse('2026-12-07T15:08:00Z');
const report = {icaoId:'KMEM',obsTime:now/1000-840,rawOb:'METAR KMEM 071454Z 34012KT 10SM CLR 07/02 A3023',wspd:12};
function setup(fetcher) {
  const store = new Map();
  let clock = now;
  const storage = {get:async k=>store.get(k),put:async(k,v)=>store.set(k,structuredClone(v))};
  return {storage,gate:createGate(storage,fetcher,()=>clock),advance:(ms=60000)=>{clock+=ms;}};
}
test('only allows www.spatchin.com and forwards only valid POST requests',async()=>{
  const url='https://api.spatchin.com/api/live-refresh?product=metar&station=KMEM';
  const origin='https://www.spatchin.com';
  const request=(method,headers,target=url)=>new Request(target,{method,headers});
  let forwarded=0;
  const env={REFRESH_GATE:{idFromName:name=>name,get:()=>({fetch:()=>{
    forwarded++;
    return Response.json({report});
  }})}};
  for(const denied of [undefined,'null','https://spatchin.com','https://www.spatchin.com.example.invalid']){
    const result=await worker.fetch(request('POST',denied?{Origin:denied}:{}),env);
    assert.equal(result.status,403);
    assert.equal(result.headers.get('Access-Control-Allow-Origin'),null);
  }
  assert.equal((await worker.fetch(request('POST',{Origin:origin},url.replace('api.spatchin.com','www.spatchin.com')),env)).status,404);
  assert.equal((await worker.fetch(request('POST',{Origin:origin},url.replace('KMEM','XXXX')),env)).status,400);
  assert.equal((await worker.fetch(request('OPTIONS',{Origin:origin,'Access-Control-Request-Method':'GET'}),env)).status,400);
  const preflight=await worker.fetch(request('OPTIONS',{Origin:origin,'Access-Control-Request-Method':'POST'}),env);
  assert.equal(preflight.status,204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'),origin);
  assert.equal(preflight.headers.get('Access-Control-Allow-Methods'),'POST');
  assert.equal(preflight.headers.get('Vary'),'Origin');
  assert.equal(forwarded,0);
  const result=await worker.fetch(request('POST',{Origin:origin}),env);
  assert.equal(result.status,200);
  assert.equal(result.headers.get('Access-Control-Allow-Origin'),origin);
  assert.equal(result.headers.get('Access-Control-Allow-Credentials'),null);
  assert.equal(forwarded,1);
});
test('selects newest valid station report only',()=>{
  assert.deepEqual(selectReport('metar','KMEM',[{...report,icaoId:'KORD'},{...report,obsTime:report.obsTime-3600},report],now),report);
  assert.equal(selectReport('metar','KMEM',[{...report,obsTime:now/1000+3600}],now),null);
  assert.deepEqual(selectReport('metar','KMEM',[{...report,obsTime:report.obsTime+60,wspd:null},report],now),report);
});
test('TAF requires valid issue and validity range',()=>{
  const taf={icaoId:'KMEM',rawTAF:'TAF KMEM 071440Z 0715/0818',issueTime:'2026-12-07T14:40:00Z',validTimeFrom:'2026-12-07T15:00:00Z',validTimeTo:'2026-12-08T18:00:00Z'};
  assert.deepEqual(selectReport('taf','KMEM',[taf],now),taf);
  assert.equal(selectReport('taf','KMEM',[{...taf,validTimeTo:taf.validTimeFrom}],now),null);
});
test('coalesces concurrent clicks and persists cooldown',async()=>{
  let calls=0;
  const s=setup(async url=>{
    calls++;
    assert.equal(new URL(url).searchParams.get('ids'),'KMEM');
    return Response.json([report]);
  });
  const results=await Promise.all([s.gate('metar','KMEM'),s.gate('metar','KMEM')]);
  assert.equal(calls,1);
  assert.equal(results[0].status,200);
  assert.deepEqual(results[0],results[1]);
  assert.equal((await s.gate('metar','KMEM')).status,429);
  assert.equal((await createGate(s.storage,()=>{throw Error('must not fetch')},()=>now)('metar','KMEM')).status,429);
  s.advance(9999);
  assert.equal((await s.gate('metar','KMEM')).status,429);
  s.advance(1);
  assert.equal((await s.gate('metar','KMEM')).status,200);
  assert.equal(calls,2);
});
test('failed attempt counts and unsupported product or station never calls provider',async()=>{
  let calls=0;
  const s=setup(async()=>{calls++;return new Response(null,{status:503});});
  assert.equal((await s.gate('notam','KMEM')).status,400);
  assert.equal((await s.gate('metar','XXXX')).status,400);
  assert.equal((await s.gate('metar','KMEM')).status,502);
  assert.equal((await s.gate('metar','KMEM')).status,429);
  assert.equal(calls,1);
});
test('shared budget limits different station and product requests',async()=>{
  let calls=0;
  const s=setup(async()=>{calls++;return new Response(null,{status:204});});
  for(const station of ['KMEM','KORD','KLAX','KJFK','KATL']) for(const product of ['metar','taf']) assert.equal((await s.gate(product,station)).status,404);
  assert.equal((await s.gate('metar','KDFW')).status,429);
  assert.equal(calls,10);
});

test('provider error backoff is shared across products and survives restart',async()=>{
  let calls=0;
  const s=setup(async()=>{calls++;return new Response(null,{status:429,headers:{'Retry-After':'120'}});});
  assert.equal((await s.gate('metar','KMEM')).status,502);
  s.advance(10000);
  assert.equal((await s.gate('taf','KORD')).status,429);
  const restarted=createGate(s.storage,()=>{throw Error('must not fetch')},()=>now+119999);
  assert.equal((await restarted('metar','KLAX')).status,429);
  s.advance(110000);
  assert.equal((await s.gate('taf','KORD')).status,502);
  assert.equal(calls,2);
});
test('network failure pauses both products for at least one minute',async()=>{
  let calls=0;
  const s=setup(async()=>{calls++;throw Error('synthetic network failure');});
  assert.equal((await s.gate('metar','KMEM')).status,502);
  s.advance(59999);
  assert.equal((await s.gate('taf','KMEM')).status,429);
  s.advance(1);
  assert.equal((await s.gate('taf','KMEM')).status,502);
  assert.equal(calls,2);
});
test('unexpected successful response shape triggers persistent provider backoff',async()=>{
  let calls=0;
  const s=setup(async()=>{calls++;return Response.json({error:'unexpected payload'});});
  assert.equal((await s.gate('metar','KMEM')).status,502);
  const restarted=createGate(s.storage,()=>{throw Error('must not fetch');},()=>now+59999);
  assert.equal((await restarted('taf','KORD')).status,429);
  assert.equal(calls,1);
});
test('rejects provider redirects without following them',async()=>{
  let calls=0,redirect;
  const s=setup(async(_url,options)=>{
    calls++;
    redirect=options.redirect;
    return new Response(null,{status:302,headers:{Location:'https://example.invalid/'}});
  });
  assert.equal((await s.gate('metar','KMEM')).status,502);
  assert.equal((await s.gate('taf','KORD')).status,429);
  assert.equal(redirect,'manual');
  assert.equal(calls,1);
});
test('backoff stops a concurrent reservation still being written',async()=>{
  const store=new Map();
  let finishResponse,finishWrite,notifyFetch,notifyWrite;
  const firstFetch=new Promise(resolve=>{notifyFetch=resolve;});
  const reservationWrite=new Promise(resolve=>{notifyWrite=resolve;});
  let calls=0;
  const storage={
    get:async key=>store.get(key),
    put:async(key,value)=>{
      if(key==='attempts'&&value.length===2){
        await new Promise(resolve=>{finishWrite=resolve;notifyWrite();});
      }
      store.set(key,structuredClone(value));
    },
  };
  const gate=createGate(storage,()=>{
    calls++;
    return new Promise(resolve=>{finishResponse=resolve;notifyFetch();});
  },()=>now);
  const first=gate('metar','KMEM');
  await firstFetch;
  const second=gate('taf','KORD');
  await reservationWrite;
  finishResponse(new Response(null,{status:503}));
  await new Promise(resolve=>setImmediate(resolve));
  finishWrite();
  assert.equal((await second).status,429);
  assert.equal((await first).status,502);
  assert.equal(calls,1);
});
test('ten-second cooldown does not increase the rolling shared minute limit',async()=>{
  let calls=0;
  const s=setup(async()=>{calls++;return new Response(null,{status:204});});
  for(let i=0;i<5;i++){
    assert.equal((await s.gate('metar','KMEM')).status,404);
    assert.equal((await s.gate('taf','KMEM')).status,404);
    s.advance(10000);
  }
  assert.equal((await s.gate('metar','KORD')).status,429);
  s.advance(10000);
  assert.equal((await s.gate('metar','KORD')).status,404);
  assert.equal(calls,11);
});
test('rolling daily budget stays at 240 attempts',async()=>{
  let calls=0;
  const s=setup(async()=>{calls++;return new Response(null,{status:204});});
  for(let i=0;i<240;i++){
    assert.equal((await s.gate('metar','KMEM')).status,404);
    s.advance();
  }
  assert.equal((await s.gate('taf','KMEM')).status,429);
  assert.equal(calls,240);
  s.advance(24*60*60000);
  assert.equal((await s.gate('taf','KMEM')).status,404);
});
