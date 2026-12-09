import { AirportCatalog, AirportMetadata } from './airport-catalog.js';
import { NotamReader } from './notam-reader.js';

export const FEEDS = Object.freeze([
  {name:'METAR',file:'metars.json',time:'updated_utc'},
  {name:'TAF',file:'tafs.json',time:'updated_utc'},
  {name:'ATIS',file:'atis.json',time:'retrieved_utc'},
  {name:'NOTAM',file:'notams.json',time:'retrieved_utc'},
  {name:'RWY',file:'runways.json',time:'generated_utc'},
  {name:'Diagram',file:'airport-diagrams.json',time:'effective_from_utc'}
]);
const MIN=60000, HOUR=60*MIN;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const stamp=value=>{
  if(typeof value==='number'&&Number.isFinite(value))return value<1e12?value*1000:value;
  if(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value))return Date.parse(value);
  return NaN;
};
const utc=value=>Number.isFinite(value)?new Date(value).toISOString().slice(0,19).replace('T',' ')+'Z':'Unknown';
const fresh=(value,now,limit,inclusive=false)=>{
  const t=stamp(value);
  if(!Number.isFinite(t)||t>now+5*MIN)return 'unknown';
  return (inclusive?now-t>=limit:now-t>limit)?'stale':'current';
};
const age=(value,now)=>{
  const t=stamp(value);
  if(!Number.isFinite(t)||t>now)return 'Unknown';
  const minutes=Math.floor((now-t)/MIN);
  return minutes<60?minutes+'m':minutes<1440?Math.floor(minutes/60)+'h '+minutes%60+'m':Math.floor(minutes/1440)+'d '+Math.floor(minutes%1440/60)+'h';
};
const report=(list,station)=>Array.isArray(list)?list.find(x=>object(x)&&x.icaoId===station):undefined;
const result=(state,detail='')=>({state,detail});
const record=(status,detail)=>result(status,detail);
const textPresent=value=>typeof value==='string'&&value.trim().length>0;
const qualified=(value,now)=>Number.isFinite(stamp(value))&&stamp(value)<=now+5*MIN;
const own=(map,key)=>object(map)&&Object.hasOwn(map,key)?map[key]:undefined;

export function airportStatus(feed,snapshot,code,now){
  if(!object(snapshot)||snapshot.synthetic===true)return result('unavailable','No accepted public snapshot');
  const station=AirportMetadata[code]?.icao;
  if(!station)return result('unknown','No reviewed ICAO mapping');
  if(feed==='METAR'||feed==='TAF'){
    const list=snapshot[feed==='METAR'?'metars':'tafs'];
    if(!Array.isArray(list))return result('unavailable','Invalid report list');
    const r=report(list,station);
    if(!r)return result('missing','Station absent from snapshot; provider coverage not established');
    if(feed==='METAR'){
      if(!textPresent(r.rawOb))return result('partial','Report text missing');
      return result(fresh(r.obsTime,now,70*MIN,true),'Observation: '+utc(stamp(r.obsTime)));
    }
    if(!textPresent(r.rawTAF))return result('partial','Report text missing');
    const end=stamp(r.validTimeTo),issued=stamp(r.issueTime);
    if(!Number.isFinite(end)||!qualified(r.issueTime,now))return result('unknown','Invalid forecast time');
    if(now>=end)return result('expired','Validity end: '+utc(end));
    return result(fresh(r.issueTime,now,6*HOUR),'Issued: '+utc(issued)+'; validity end: '+utc(end));
  }
  if(feed==='ATIS'){
    if(!object(snapshot.airports))return result('unavailable','Invalid airport map');
    const cfg=snapshot.configured_airports,cat=snapshot.catalog_airports;
    const validConfig=Array.isArray(cfg)&&cfg.length>0&&new Set(cfg).size===cfg.length&&cfg.every(x=>typeof x==='string'&&/^[A-Z0-9]{4}$/.test(x))&&
      (cat===undefined?Object.keys(snapshot.airports).every(x=>cfg.includes(x)):Array.isArray(cat)&&cat.length===AirportCatalog.length&&new Set(cat).size===cat.length&&AirportCatalog.every(x=>cat.includes(AirportMetadata[x]?.icao))&&cfg.every(x=>cat.includes(x))&&Object.keys(snapshot.airports).every(x=>cat.includes(x)));
    const reports=own(snapshot.airports,station);
    if(validConfig&&!cfg.includes(station))return result('not configured','Outside current collection coverage; provider support unknown');
    if(!Array.isArray(reports)||!reports.length)return result(validConfig?'missing':'unknown','No report in published snapshot');
    const applicable=kind=>reports.filter(r=>object(r)&&(r.type===kind||r.type==='combined')&&textPresent(r.datis)&&qualified(r.updatedAt,now)).sort((a,b)=>stamp(b.updatedAt)-stamp(a.updatedAt))[0];
    const arr=applicable('arr'),dep=applicable('dep');
    const detail='Arrival: '+utc(stamp(arr?.updatedAt))+'; departure: '+utc(stamp(dep?.updatedAt));
    if(!arr||!dep)return result('partial',detail);
    const times=[snapshot.retrieved_utc,arr.updatedAt,dep.updatedAt].map(t=>fresh(t,now,45*MIN));
    return result(times.includes('unknown')?'unknown':times.includes('stale')?'stale':validConfig?'current':'coverage unknown',detail);
  }
  if(feed==='NOTAM'){
    if(!object(snapshot.airports))return result('unavailable','Invalid airport map');
    const entry=own(snapshot.airports,station);
    if(!object(entry)||!Array.isArray(entry.notices))return result('missing','No accepted station entry; not a zero-NOTAM assertion');
    const policy=snapshot.publication,limit=policy?.stale_after_hours;
    const freshness=policy?.freshness_policy==='AGE_LIMIT'&&Number.isInteger(limit)&&limit>=1&&limit<=24&&stamp(snapshot.retrieved_utc)<=now?fresh(snapshot.retrieved_utc,now,limit*HOUR):'unknown';
    const conflict=entry.completeness==='INCOMPLETE';
    const display=NotamReader.view(station,[],now,snapshot);
    const detail=display.items.length+' shown from '+entry.notices.length+' snapshot records; retrieved: '+utc(stamp(snapshot.retrieved_utc))+(conflict?'; conflicting FAA record withheld':display.missing?'; source text missing':'');
    if(freshness==='stale')return result('stale',detail);
    if(conflict)return result('partial',detail+'; freshness: '+freshness);
    return result(freshness,detail);
  }
  if(feed==='RWY'){
    if(!object(snapshot.airports))return result('unavailable','Invalid airport map');
    const rows=own(snapshot.airports,code);
    const coverage=own(snapshot.airport_coverage,code);
    if(!Array.isArray(rows)||!rows.length)return result('missing','No runway-end records');
    const detail=rows.length+' runway ends; effective cycle '+(typeof snapshot.effective_date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(snapshot.effective_date)?snapshot.effective_date:'unknown');
    if(coverage?.status!=='available'||coverage.runway_ends!==rows.length)return result('partial',detail);
    return result('present',detail+'; current-cycle completeness not established here');
  }
  if(feed==='Diagram'){
    if(!object(snapshot.airports))return result('unavailable','Invalid airport map');
    const entry=own(snapshot.airports,code);
    if(!object(entry)||entry.icao!==station||!textPresent(entry.pdf_name))return result('missing','No matching diagram entry');
    const start=stamp(snapshot.effective_from_utc),end=stamp(snapshot.effective_to_utc);
    if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start||now<start)return result('unknown','Diagram cycle time unknown or not yet effective');
    return result(now>=end?'expired':'present','Effective to: '+utc(end)+'; PDF not checked');
  }
  return result('unknown');
}

export async function loadPublished(fetcher=fetch){
  const pairs=await Promise.all(FEEDS.map(async feed=>{
    try{
      const response=await fetcher('./data/'+feed.file,{cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(15000)});
      if(!response.ok)throw new Error('HTTP failure');
      const snapshot=await response.json();
      if(!object(snapshot)||snapshot.synthetic===true)throw new Error('Invalid snapshot');
      return [feed.name,snapshot];
    }catch{return [feed.name,null];}
  }));
  return Object.fromEntries(pairs);
}

export function summarize(snapshots,now){
  const rows=AirportCatalog.map(code=>({code,station:AirportMetadata[code]?.icao||'',cells:FEEDS.map(f=>airportStatus(f.name,snapshots[f.name],code,now))}));
  const feeds=FEEDS.map((feed,i)=>{
    const snapshot=snapshots[feed.name],counts={};
    for(const row of rows){const state=row.cells[i].state;counts[state]=(counts[state]||0)+1;}
    const timestamp=snapshot?.[feed.time];
    return {name:feed.name,time:utc(stamp(timestamp)),age:age(timestamp,now),counts};
  });
  return {rows,feeds};
}

function mount(){
  const byId=id=>document.getElementById(id);
  const cell=(row,value,state,detail)=>{
    const td=document.createElement('td');td.textContent=value;
    if(state)td.dataset.state=state;
    if(detail)td.title=detail;
    row.append(td);
  };
  let snapshots={},data=null;
  function renderRows(){
    if(!data)return;
    const query=byId('filter').value.trim().toUpperCase(),gaps=byId('gaps').checked;
    const rows=data.rows.filter(row=>(row.code.includes(query)||row.station.includes(query))&&(!gaps||row.cells.some(c=>!['current','present','not configured'].includes(c.state))));
    const frag=document.createDocumentFragment();
    for(const row of rows){
      const tr=document.createElement('tr');
      const th=document.createElement('th');th.scope='row';th.textContent=row.code;th.title=row.station;tr.append(th);
      for(const c of row.cells)cell(tr,c.state,c.state,c.detail);
      frag.append(tr);
    }
    byId('airports').replaceChildren(frag);
    byId('count').textContent=rows.length+' / '+AirportCatalog.length+' airports';
  }
  function render(now){
    data=summarize(snapshots,now);
    const frag=document.createDocumentFragment();
    for(const feed of data.feeds){
      const tr=document.createElement('tr');
      cell(tr,feed.name);cell(tr,feed.time);cell(tr,feed.age);
      cell(tr,Object.entries(feed.counts).map(([k,v])=>v+' '+k).join(' · '));
      frag.append(tr);
    }
    byId('feeds').replaceChildren(frag);
    renderRows();
  }
  async function reload(){
    const button=byId('reload');
    if(button.disabled)return;
    button.disabled=true;byId('checked').textContent='Checking published snapshots…';
    try{
      snapshots=await loadPublished();
      const now=Date.now();render(now);
      const failed=FEEDS.filter(f=>!snapshots[f.name]).length;
      byId('checked').textContent='Checked '+utc(now)+(failed?' · '+failed+' unavailable feed(s)':'');
    }finally{button.disabled=false;}
  }
  byId('filter').addEventListener('input',renderRows);
  byId('gaps').addEventListener('change',renderRows);
  byId('reload').addEventListener('click',reload);
  reload();
  // Recompute ages without network traffic. Only explicit reload reads snapshots.
  setInterval(()=>{if(data&&!byId('reload').disabled)render(Date.now());},60000);
}
if(typeof document!=='undefined')mount();
