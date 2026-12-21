'use strict';
import {currentDiagramMarkup,diagramSearchMarkup} from './airport-diagrams.js';
// Spatchin v0.9. Scheduled weather uses published JSON; manual METAR/TAF uses a controlled Worker. Not for operational dispatch use.
// Explicit dependencies keep browser state inside one dashboard instance.
export function mountDashboard({AirportCatalog,AirportMetadata,NotamReader,NotamSnapshots,preview,enableForecast=false}={}){
const SPATCHIN_SYNTHETIC_PREVIEW=preview;
const liveBusy=new Set();
const banner=document.querySelector?.('.wip-banner'),dismiss=banner?.querySelector('[data-wip-dismiss]');
if(dismiss){
 try{banner.hidden=localStorage.getItem('spatchin-wip-dismissed')==='true';}catch{}
 dismiss.addEventListener('click',()=>{banner.hidden=true;try{localStorage.setItem('spatchin-wip-dismissed','true');}catch{}document.querySelector('.brand-reload')?.focus();});
}
document.querySelector?.('.brand-reload')?.addEventListener('click',()=>{
 // Refresh published weather only. Each reader guards its own in-flight request.
 void Promise.all([refresh(),refreshTafs(),refreshAtis()]);
});
const runwayPairs={ORD:['04L/22R','04R/22L','09L/27R','09R/27L','09C/27C','10L/28R','10C/28C','10R/28L'],LAX:['06L/24R','06R/24L','07L/25R','07R/25L'],JFK:['04L/22R','04R/22L','13L/31R','13R/31L']};
const approvedCatalog=typeof AirportCatalog==='undefined'?Object.keys({MEM:1,ORD:1,LAX:1,JFK:1}):AirportCatalog;
const airportInfo=typeof AirportMetadata==='undefined'?{ORD:{name:'Chicago O’Hare',icao:'KORD'},LAX:{name:'Los Angeles International',icao:'KLAX'},JFK:{name:'John F. Kennedy International',icao:'KJFK'},MEM:{name:'Memphis International Airport',icao:'KMEM'}}:AirportMetadata;
// Historical chart sources are shown only for chart-derived runway bearings.
let diagramIndex=null;
function diagramHeader(code){
 const search=currentDiagramMarkup(diagramIndex,code,airportInfo[code]?.icao,esc)||diagramSearchMarkup(airportInfo[code]?.icao,esc);
 const metadata=runwayData?.airport_metadata?.[code];
 const diagram=metadata?.heading_method==='chart-derived-approximate'?{...metadata,url:metadata.source_url}:null;
 if(!diagram||!/^https:\/\/aeronav\.faa\.gov\/d-tpp\/[0-9]{4}\/[A-Za-z0-9_-]+\.pdf$/i.test(diagram.url||''))return search;
 const dates=`Chart effective ${diagram.effective_date||'not supplied'}${diagram.valid_through?' through '+diagram.valid_through:''}`;
 return search+`<div class="airport-diagram diagram-historical"><a href="${esc(diagram.url)}" target="_blank" rel="noopener" title="${esc(dates)}; historical source, check current FAA edition" aria-label="Airport diagram for ${esc(code)}; historical source; opens in a new tab"><span class="sr-only">Historical diagram </span><span aria-hidden="true">↗</span><span class="sr-only"> (${esc(dates)})</span></a></div>`;
}
let runwayData=null;
const reader=typeof NotamReader==='undefined'?null:NotamReader;
let notamTransport=null, notamDisplayTimer;
const syntheticNotamTransport=typeof SPATCHIN_SYNTHETIC_PREVIEW!=='undefined'&&Boolean(SPATCHIN_SYNTHETIC_PREVIEW.useTransport);
const notamSnapshots=typeof NotamSnapshots==='undefined'||(typeof SPATCHIN_SYNTHETIC_PREVIEW!=='undefined'&&!syntheticNotamTransport)?null:NotamSnapshots.create({
 fetchFn:(...args)=>syntheticNotamTransport?SPATCHIN_SYNTHETIC_PREVIEW.fetchSnapshot(...args):fetch(...args),baseURL:document.baseURI,allowSynthetic:syntheticNotamTransport,
 onChange:state=>{notamTransport=state;reader?.set(state.snapshot,state.error&&!state.snapshot?'NOTAM data unavailable · '+state.error:state.error);render();}
});
function reloadGlyph(){return '<svg viewBox="-2 -2 28 28" width="16" height="16" aria-hidden="true" focusable="false"><path d="M19 7 A8.5 8.5 0 1 0 20.5 13" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M20 2 L20 9 L13 9 Z" fill="currentColor"/></svg>';}
function weatherReload(code,kind){
 if(typeof SPATCHIN_SYNTHETIC_PREVIEW!=='undefined')return '';
 const live=kind==='metar'||kind==='taf';
 const busy=(kind==='metar'?loading:kind==='taf'?tafLoading:atisLoading)||liveBusy.has(kind+':'+code);
 const unavailable=kind==='taf'&&typeof forecastReader==='undefined';
 const label=(busy?'Loading ':live?'Refresh ':'Reload ')+kind.toUpperCase()+(live?'':' snapshot');
 return `<button class="weather-reload" id="weather-reload-${kind}-${esc(code)}" type="button" data-weather-reload="${kind}" aria-label="${label} for ${esc(code)}" title="${label}${live?' from AWC':' (published data only)'}" aria-disabled="${Boolean(busy||unavailable)}" data-scan-ignore>${reloadGlyph()}</button>`;
}
function notamTransportBlock(code){
 if(!notamSnapshots)return '';
 const busy=Boolean(notamTransport?.refreshing);
 const label=busy?'Loading NOTAM snapshot…':'Reload NOTAM snapshot';
 return `<button class="notam-reload" type="button" data-notam-reload="${esc(code)}" aria-label="${label}" title="${label} (published data only)" aria-disabled="${busy}">${reloadGlyph()}</button>`;
}
if(typeof SPATCHIN_SYNTHETIC_PREVIEW!=='undefined'){runwayData=SPATCHIN_SYNTHETIC_PREVIEW.runways;if(!syntheticNotamTransport)reader?.set(SPATCHIN_SYNTHETIC_PREVIEW.notams);}
let atisData=null; let atisRetrieved=null,atisLoading=false,atisFeedError=false;
let tafData=null,tafFeedError=false,tafLoading=false;
// Native module dependencies are absent in the synthetic previews.
let forecastReader,forecastTimeline;
const initial=['MEM'];let airports=initial.slice();const metars={};let lastFetch=null,loading=false,metarFeedError=false;
const METAR_STALE_MS=70*60*1000;
const AIRPORT_STORAGE_KEY='spatchin-airports';
// Airport preference normalization and order changes without storage or DOM access.
const AirportOrder=(()=>{
 function normalize(saved){
  return Array.isArray(saved)?[...new Set(saved.filter(x=>typeof x==='string'&&/^[A-Z]{3}$/.test(x)))].slice(0,30):null;
 }
 function move(order,code,targetIndex){
  const from=order.indexOf(code);
  if(from<0||!Number.isInteger(targetIndex)||targetIndex<0||targetIndex>=order.length||from===targetIndex)return false;
  order.splice(from,1);
  order.splice(targetIndex,0,code);
  return true;
 }
 return {normalize,move};
})();
function readAirports(key){
 try{
  const saved=JSON.parse(localStorage.getItem(key));
  return AirportOrder.normalize(saved);
 }catch{}
 return null;
}
const savedAirports=readAirports(AIRPORT_STORAGE_KEY);
if(savedAirports!==null)airports=savedAirports;
else{
 const legacyAirports=readAirports('niltsi-airports');
 if(legacyAirports!==null){airports=legacyAirports;save();}
}
const CARD_STATE_KEY='spatchin-expanded-airports';
const expandedAirports=new Set();
if(preview)airports.forEach(code=>expandedAirports.add(code));
else try{for(const code of AirportOrder.normalize(JSON.parse(localStorage.getItem(CARD_STATE_KEY)))||[])if(airports.includes(code))expandedAirports.add(code);}catch{}
function saveCardState(){if(preview)return;try{localStorage.setItem(CARD_STATE_KEY,JSON.stringify(airports.filter(code=>expandedAirports.has(code))));}catch{}}
function rememberCardState(code,open){if(open)expandedAirports.add(code);else expandedAirports.delete(code);saveCardState();}
document.addEventListener('scan:reveal',event=>{const card=event.target.closest?.('[data-airport]');if(card&&card.querySelector('.airport-collapse')?.getAttribute('aria-expanded')==='true')rememberCardState(card.dataset.airport,true);});
function esc(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function icao(code){return airportInfo[code]?.icao||code;} // No inferred ICAO mapping; unsupported feeds remain unavailable.
// UI15: presentation only. Never alter the accepted raw observation.
const BASE_FONT_SIZE=15,MIN_FONT_SIZE=12;
let metarFitObserver=null;
function splitMetarDisplay(raw){
 const text=String(raw??''),tokens=[...text.matchAll(/\S+/g)];
 const boundary=tokens.findIndex(token=>token[0]==='RMK');
 const body=tokens.slice(0,boundary<0?tokens.length:boundary).map(token=>token[0]);
 const reportType=['METAR','SPECI'].includes(body[0])?body.shift():null;
 // A station is a four-letter identifier, not a report modifier or weather group.
 const candidate=body[0];
 const weather=/^(?:VC|MI|PR|BC|DR|BL|SH|TS|FZ)(?:DZ|RA|SN|SG|IC|PL|GR|GS|UP|BR|FG|FU|VA|DU|SA|HZ|PY|PO|SQ|FC|SS|DS)$/;
 if(/^[A-Z]{4}$/.test(candidate||'')&&candidate!=='AUTO'&&!weather.test(candidate))body.shift();
 return {reportType,bodyGroups:body,remarks:boundary<0?'':text.slice(tokens[boundary].index)};
}
function fitMetarBody(bodyWidth,availableWidth,baseSize,minimumSize){
 if(!Number.isFinite(bodyWidth)||bodyWidth<=0||!Number.isFinite(availableWidth)||availableWidth<=0||bodyWidth<=availableWidth)
  return {fontSize:baseSize,wrap:false};
 const scaled=Math.floor(baseSize*availableWidth/bodyWidth);
 return {fontSize:Math.max(minimumSize,scaled),wrap:scaled<minimumSize};
}
function metarBadge(code,observation='',hasRaw=false){
 const station=airportInfo[code]?.icao;
 const link=label=>station?`<a class="report-source" href="https://aviationweather.gov/data/metar/?ids=${encodeURIComponent(station)}" target="_blank" rel="noopener noreferrer" aria-label="METAR source for ${esc(code)} (${esc(station)}), opens in a new tab">${esc(label)}</a>`:esc(label);
 if(!hasRaw)return {raw:esc(observation),fallback:station?link('METAR source'):''};
 const {reportType,bodyGroups,remarks}=splitMetarDisplay(observation);
 const groups=reportType==='SPECI'?[reportType,...bodyGroups]:bodyGroups;
 const body=[link('METAR'),...groups.map(group=>`<span class="metar-group">${esc(group)}</span>`)].join(' ');
 return {body,raw:`<div class="metar-body">${body}</div>${remarks?' <div class="metar-remarks">'+esc(remarks)+'</div>':''}`,fallback:''};
}
function measureMetarBody(body){
 // rem units preserve the user's default text size and ordinary browser zoom.
 const size=value=>`${value/16}rem`;
 body.style.fontSize=size(BASE_FONT_SIZE);
 body.classList.remove('metar-wrap');
 const available=body.getBoundingClientRect().width;
 if(available<=0)return;
 const range=document.createRange();
 range.selectNodeContents(body);
 const measured=range.getBoundingClientRect().width;
 const result=fitMetarBody(measured,available,BASE_FONT_SIZE,MIN_FONT_SIZE);
 body.style.fontSize=size(result.fontSize);
 body.classList.toggle('metar-wrap',result.wrap);
}
function observeMetarBodies(){
 metarFitObserver?.disconnect();
 const bodies=[...document.querySelectorAll('#cards .metar-body')];
 if(!bodies.length||typeof document.createRange!=='function')return;
 // Synchronous layout measurement follows DOM insertion, before the next paint.
 const refit=()=>bodies.filter(body=>body.isConnected).forEach(measureMetarBody);
 refit();
 if(typeof ResizeObserver==='function'){
  metarFitObserver=new ResizeObserver(entries=>entries.forEach(({target})=>{
   if(target.isConnected)measureMetarBody(target);
  }));
  bodies.forEach(body=>metarFitObserver.observe(body));
 }
 document.fonts?.ready.then(refit);
}
function collapsedWeatherMarkup(m,feedError,report){
 const valid=Number.isFinite(Date.parse(m?.observed||''));
 const minutes=valid?Math.floor((Date.now()-Date.parse(m.observed))/60000):null;
 const time=valid?new Date(m.observed).toISOString().slice(11,16)+'Z':'—';
 const age=minutes===null?'':minutes<0?' (future)':' ('+minutes+'m)';
 const state=metarState(m);
 const warnings=[state==='unavailable'?'METAR unavailable':state==='stale'?'METAR stale · verify observation':'',feedError&&m?.raw?'Feed refresh failed; retained observation':''].filter(Boolean);
 return `<div class="collapsed-weather-summary" data-scan-ignore title="${esc('METAR '+time+age)}"><div class="collapsed-metar-body">${report.body??report.raw}</div>${warnings.map(warning=>'<div class="collapsed-metar-warning">'+esc(warning)+'</div>').join('')}</div>`;
}
// Pure runway wind calculations and display values. Keep provider and DOM state outside this boundary.
const RunwayWind=(()=>{
 function components(w,h){const a=(w.direction-h)*Math.PI/180,head=w.speed*Math.cos(a),cross=w.speed*Math.sin(a);return {head:Math.round(head),cross:Math.round(Math.abs(cross)),side:cross>0?'R':cross<0?'L':'—'};}
 function heading(id){return Number(id.slice(0,2))*10%360;}
 function longitudinal(v){const head=v.head>=0;return `<span class="${head?'headwind':Math.abs(v.head)<5?'tailwind-low':'tailwind-high'}">${head?v.head+' H':Math.abs(v.head)+' T'}</span>`;}
 function lateral(v){return `<span class="${v.cross<10?'crosswind-low':v.cross<15?'crosswind-mid':'crosswind-high'}">${v.cross} ${v.side}</span>`;}
 function values(w,bearing){
  if(!w||!Number.isFinite(w.direction)||!Number.isFinite(w.speed)||!Number.isFinite(bearing))return ['—','—'];
  const current=components(w,bearing);
  const gust=Number.isFinite(w.gust)&&w.gust>w.speed?components({...w,speed:w.gust},bearing):null;
  return [longitudinal(current)+(gust?'<div class="gust">G '+longitudinal(gust)+'</div>':''),
   lateral(current)+(gust?'<div class="gust">G '+lateral(gust)+'</div>':'')];
 }
 return {components,heading,values};
})();
function ends(code){return runwayData?.airports?.[code]?.map(x=>x.id)||(runwayPairs[code]||[]).flatMap(pair=>pair.split('/'));}
function runwayHeading(code,id){
 const end=runwayData?.airports?.[code]?.find(x=>x.id===id);
 if(runwayData?.heading_reference==='MAGNETIC'){
  const variation=runwayData.airport_metadata?.[code]?.magnetic_variation_deg;
  return end&&Number.isFinite(end.magnetic_heading)&&Number.isFinite(variation)?(end.magnetic_heading+variation+360)%360:null;
 }
 return end?end.true_heading:RunwayWind.heading(id);
}
function runwayBasis(code){
 if(runwayData?.heading_reference!=='MAGNETIC')return '';
 const metadata=runwayData.airport_metadata?.[code];
 return Number.isFinite(metadata?.magnetic_variation_deg)?'Approx. wind components · FAA magnetic variation '+metadata.magnetic_variation_year:'Wind components unavailable · magnetic variation missing';
}
function runwayBearingLabel(code){
 if(typeof SPATCHIN_SYNTHETIC_PREVIEW!=='undefined')return 'Synthetic placeholder bearing';
 if(runwayData?.heading_reference==='MAGNETIC')return 'Approximate magnetic runway heading';
 if(runwayData?.airport_metadata?.[code]?.heading_method==='chart-derived-approximate')return 'Chart-derived approximate true bearing';
 return runwayData?.airports?.[code]?'FAA NASR true alignment':'Approximate runway-number heading';
}
function runwayRow(code,id,wind,notamView){
 const readerStatus=reader?.cell(icao(code),id,ends(code),notamView)||'<td class="unknown">—</td>';
 const bearing=runwayHeading(code,id);
 const displayedBearing=runwayData?.heading_reference==='MAGNETIC'?runwayData.airports?.[code]?.find(x=>x.id===id)?.magnetic_heading:bearing;
 const primary=RunwayWind.values(wind,bearing);
 return `<tr class="runway-row" data-runway-end="${esc(id)}"><td title="${runwayBearingLabel(code)}: ${Number.isFinite(displayedBearing)?displayedBearing+"°":"unavailable"}">${esc(id)}</td><td>${primary[0]}</td><td>${primary[1]}</td>${readerStatus}</tr>`;
}
// Conservative extraction: only explicit approach/departure clauses, never generic runway mentions.
function advertised(text,kind,qualified=false){
 // Deterministic token parser: one linear pass per sentence, no recursion, no list-shaped regex.
 // A sentence is accepted only if EVERY token is understood; otherwise it yields nothing.
 const S=s=>new Set(s.split(' '));
 const ARR=S('LANDING LNDG LDG ARVNG ARRIVING ARR ARRIVAL ARRIVALS'),DEP=S('DEPG DEPTG DEPARTING DEP DEPS DEPARTURE DEPARTURES');
 const MARK=S('RWY RWYS RY RYS RUNWAY RUNWAYS'),APCH=S('APCH APCHS APPCH APPCHS APR APRS APPROACH APPROACHES');
 const TYPE=S('ILS PRM VISUAL VIS VISA VA LOC LOCALIZER VOR RNAV GPS RNP CHARTED FAIRGROUNDS QUIET BRIDGE');
 const DESIGNATOR_TYPE=S('ILS PRM LOC LOCALIZER VOR RNAV GPS RNP');
 const EXPECT=S('EXP EXPECT XPECT EXPC'),QUAL=S('SIMUL SIMULTANEOUS PARL PARALLEL'),NEUTRAL=S('EXP EXPECT XPECT EXPC SIMUL SIMULTANEOUS PARL PARALLEL ARE TO');
 const CONN=S(', & / AND OR');
 const reserved=w=>ARR.has(w)||DEP.has(w)||MARK.has(w)||APCH.has(w)||TYPE.has(w)||NEUTRAL.has(w)||CONN.has(w)||/^(?:IN|USE|TWR|FREQ|FROM|AT|FULL|LENGTH)$/.test(w);
 const isWord=w=>/^[A-Z]+$/.test(w||'')&&!reserved(w);
 const ID=/^(?:3[0-6]|[12][0-9]|0?[1-9])[LRC]?$/;
 const TOK=/\d{1,3}(?:,\d{3})+|\d+\.\d+|[A-Z0-9]+|[,&\/]|\S/g;
 const NEG=/\b(?:NO|NOT|UNAVAILABLE|UNUSABLE|CLOSED|CLSD|OTS|U\/S|IF|UNLESS|EXCEPT|ONLY|CAUTION|RESTRICTED|MAY)\b/;
 const pad=w=>w.padStart(/[LRC]$/.test(w)?3:2,'0');
 // Optional departure-only tail after a runway: FROM [INT] words [day] [n FT AVL] | FULL LENGTH | AT word. Returns last consumed index.
 function tail(t,j){
  if(t[j]==='FULL'&&t[j+1]==='LENGTH')return j+1;
  if(t[j]==='AT'&&isWord(t[j+1]))return j+1;
  if(t[j]!=='FROM')return j-1;
  let k=j+1;
  if(t[k]==='INT'&&isWord(t[k+1])&&/^\d{1,2},\d{3}$/.test(t[k+2]||'')&&t[k+3]==='FEET'&&t[k+4]==='TODA')return k+4;
  if(t[k]==='INT')k++;
  let n=0;while(n<3&&isWord(t[k])){k++;n++;}
  if(!n)return j-1;
  if(/^\d{1,2}$/.test(t[k]||''))k++;
  if(/^\d{4,5}$/.test(t[k]||'')&&t[k+1]==='FT'&&/^AV(?:L|AIL)$/.test(t[k+2]||''))k+=3;
  return k-1;
 }
 // Cue groups: direction/approach cues accumulate until a runway ID resolves the group's direction.
 // Runway IDs, markers, connectors and fillers then continue that group; a new cue after an ID starts a new group.
 function parse(clause){
  const t=clause.match(TOK)||[];
  const last=t[t.length-1];
  // A sentence may not end on a connector, marker or filler: that is a truncated/ambiguous list.
  if(!t.length||t.length>90||CONN.has(last)||MARK.has(last)||NEUTRAL.has(last))return null;
  const out={arr:[],dep:[]};
  const fresh=(intro,after)=>({a:0,d:0,w:0,ty:0,ap:0,intro,after,dirs:null,inUse:0,endedList:false,designator:false});
  let g=fresh('',false),conn='';
  // Open group at end/switch: neutral list needs "IN USE"; a trailing cue-only group must be a plain approach-type tail not introduced by AND/OR.
  const ok=()=>g.dirs===null?(!g.after||(!g.a&&!g.d&&g.ty>0&&g.ap>0&&g.intro!=='AND'&&g.intro!=='OR')):(g.dirs!=='none'||g.inUse>0);
  for(let i=0;i<t.length;i++){
   const w=t[i],p=t[i-1]||'';
   if(CONN.has(w)){if((conn==='AND'||conn==='OR')&&(w==='AND'||w==='OR'))return null;conn=w;continue;}
   const isA=ARR.has(w),isD=DEP.has(w),isT=TYPE.has(w);
   if(isA||isD||isT){
    if(g.dirs!==null){
     // A separate approach may follow a departure list only at an explicit comma boundary.
     if(isT&&g.dirs==='dep'&&conn!==',')return null;
     if(!ok())return null;
     g=fresh(conn,true);
    }
    if(isA){if(g.d)return null;g.a=1;}
    else if(isD){if(g.a&&conn!=='AND')return null;g.d=1;}
    else{if(conn)g.designator=false;g.w=1;g.ty++;}
   }else if(APCH.has(w)){
    // An approach word must not extend a departure group. Bare APCH alone is not a new explicit approach type.
    if(g.dirs==='dep'||g.dirs==='both')return null;
    if(g.dirs===null){g.w=1;g.ap++;}
   }
   else if(MARK.has(w)||QUAL.has(w)){}
   // Fillers are position-bound: EXPECT only before a group's runway (or after "IN USE"), TO only after a cue, ARE only before "IN USE".
   else if(EXPECT.has(w)){let q=i-1;while(q>=0&&CONN.has(t[q]))q--;if(g.dirs!==null&&t[q]!=='USE')return null;}
   else if(w==='TO'){if(!(ARR.has(p)||DEP.has(p)||APCH.has(p)||TYPE.has(p)))return null;}
   else if(w==='ARE'){if(t[i+1]!=='IN')return null;}
   else if(w==='IN'){
    // A simultaneous-approach announcement may precede explicit approach clauses (ATL).
    const progress=i===3&&(t[0]==='SIMUL'||t[0]==='SIMULTANEOUS')&&APCH.has(t[1])&&t[2]==='ARE'&&t[4]==='PROGRESS'&&t[5]===','&&TYPE.has(t[6]);
    if(t[i+1]!=='USE'&&!progress)return null;
    g.inUse=1;if(g.dirs!==null)g.endedList=true;i++;
   }
   else if(w==='ACFT'&&ARR.has(p)){}
   else if(w==='VECTORS'&&EXPECT.has(p)){}
   else if(w==='TRAFFIC'&&(p==='PARL'||p==='PARALLEL')){}
   else if(w==='INT'&&p==='TO'){}
   else if(/^[A-Z]$/.test(w)&&DESIGNATOR_TYPE.has(p)&&g.dirs===null&&!g.designator){g.designator=true;}
   else if(w==='TWR'){if(!(g.dirs==='dep'&&t[i+1]==='FREQ'&&/^\d{3}\.\d{1,3}$/.test(t[i+2]||'')&&i+3===t.length))return null;i+=2;}
   else if(ID.test(w)){
    if(g.endedList)return null;
    if(g.dirs===null){
     g.dirs=g.a&&g.d?'both':g.d&&g.w?null:g.d?'dep':(g.a||g.w)?'arr':'none';
     if(g.dirs===null)return null; // departure cue mixed with approach cue: ambiguous
    }
    const v=pad(w);
    if(g.dirs==='arr'||g.dirs==='both')out.arr.push(v);
    if(g.dirs==='dep'||g.dirs==='both')out.dep.push(v);
    if(g.dirs==='dep'){
     const end=tail(t,i+1);
     // A bare runway-like token after an intersection/length tail is ambiguous.
     if(end>i&&ID.test(t[end+1]||''))return null;
     i=end;
    }
   }else return null;
   conn='';
  }
  return ok()?out:null;
 }
 // Aircraft-specific path (qualified=true): unchanged semantics; only the marker may now repeat (RWYS RWY).
 const id=String.raw`(?:3[0-6]|[12][0-9]|0?[1-9])[LRC]?(?![A-Z0-9])`;
 const marker=String.raw`(?:(?:RWYS?|R\s?YS?|RUNWAYS?)\s*,?\s*)+`;
 const sep=String.raw`(?:\s*,\s*(?:(?:AND|OR)\s+)?|\s+(?:AND|OR)\s+|\s*&\s*|\s+)`;
 const plainItem=String.raw`(?:${marker})?(${id})`;
 const jetRule=new RegExp('^JETS\\s+DEPART\\s+('+marker+id+'(?:'+sep+plainItem.replace(/\((?!\?)/g,'(?:')+')*)\\s+FOR\\s+NOISE\\s+ABATEMENT$');
 const normalized=String(text||'').toUpperCase().replace(/\s+/g,' ').trim();
 // Fail closed (never truncate) on pathological input, so a dropped tail cannot hide a restriction.
 if(normalized.length>50000)return [];
 // Stop at a marked notice section; preserve the full original report in the reader.
 const notice=normalized.search(/(?:^|[.!?;,]\s*)(?:NOTAMS?|NOTICES?\s+TO\s+AIR\s*MEN)\b/);
 const before=notice<0?normalized:normalized.slice(0,notice);
 const found=new Set();
 const sentences=before.split(/[.!?;](?:\s+|$)/);
 if(sentences.length>400)return [];
 for(const sentence of sentences){
  const clause=sentence.trim().replace(/[.;]+$/,'').trim()
   .replace(/\b(RWYS?|RYS?|RUNWAYS?)\s+([0-3])\s+([0-9])\s+(LEFT|RIGHT|CENTER)\b/g,(_m,mark,tens,ones,side)=>`${mark} ${tens}${ones}${side[0]}`)
   .replace(/\bR\s+Y(S?)\b/g,'RY$1')
   .replace(/\bRNAV\s+\((GPS|RNP)\)/g,'RNAV $1')
   .replace(/^(SIMUL(?:TANEOUS)?)\s+(?:CLSLY\s+SPCD\s+DPNDNT|CLOSELY\s+SPACED\s+DEPENDENT)(?=\s+ILS\b)/,'$1')
   .replace(/\b(RWYS?|RYS?|RUNWAYS?)(?=\d)/g,'$1 ')
   .replace(/\s+USE\s+[YZ]\s+LOC\s+FREQ\s+\d{3}\.\d{1,3}(?=\s+APCHS?\b)/,'')
   .trim();
  if(!clause||clause.length>400||NEG.test(clause))continue;
  if(qualified){
   const m=jetRule.exec(clause);
   if(m&&kind==='dep')for(const x of m[1].matchAll(new RegExp(plainItem,'g')))found.add(pad(x[1]));
   continue;
  }
  const result=parse(clause);
  if(result)for(const runway of result[kind]||[])found.add(runway);
 }
 return [...found];
}
const ATIS_STALE_MS=45*60*1000;
function atisTimestamp(value){
 // Require an explicit timezone and reject normalized invalid dates.
 if(typeof value!=='string')return null;
 const m=/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.exec(value);
 if(!m)return null;
 const [year,month,day,hour,minute,second]=m.slice(1,7).map(Number);
 if(year<1||month<1||month>12||day<1||day>new Date(Date.UTC(year,month,0)).getUTCDate()||
  hour>23||minute>59||(Number.isFinite(second)&&second>59))return null;
 const stamp=Date.parse(value.replace(' ','T'));
 return Number.isFinite(stamp)?stamp:null;
}
function atisSourceTime(report){
 const stamp=atisTimestamp(report?.updatedAt);
 return stamp!==null&&stamp<=Date.now()+5*60*1000?stamp:null;
}
function atisApplicable(list,kind){
 // Select the newest applicable report before extracting runway clauses.
 return list.filter(report=>(report.type===kind||report.type==='combined')&&atisSourceTime(report)!==null)
  .sort((a,b)=>atisSourceTime(b)-atisSourceTime(a))[0]||null;
}
function atisState(report,retrieved=atisRetrieved){
 const source=atisSourceTime(report),snapshot=atisTimestamp(retrieved);
 if(source===null)return 'unavailable';
 const sourceAge=Date.now()-source,snapshotAge=Date.now()-snapshot;
 return sourceAge>ATIS_STALE_MS||sourceAge< -5*60*1000||snapshot===null||
  snapshotAge>ATIS_STALE_MS||snapshotAge< -5*60*1000?'stale':'current';
}
function atisCoverage(station,snapshot=atisData){
 const configured=snapshot?.configured_airports;
 const reports=snapshot?.airports;
 if(!reports||typeof reports!=='object'||Array.isArray(reports))return 'unknown';
 // Do not infer coverage from missing reports, malformed metadata or a legacy snapshot.
 if(Array.isArray(configured)&&configured.length&&
  configured.every(code=>typeof code==='string'&&/^[A-Z0-9]{4}$/.test(code))&&
  new Set(configured).size===configured.length){
  const catalog=snapshot?.catalog_airports;
  if(catalog!==undefined&&(!Array.isArray(catalog)||catalog.length!==130||
   new Set(catalog).size!==catalog.length||!catalog.every(code=>typeof code==='string'&&/^[A-Z0-9]{4}$/.test(code))||
   !configured.every(code=>catalog.includes(code))||!Object.keys(reports).every(code=>catalog.includes(code))||!catalog.includes(station)))return 'unknown';
  if(catalog===undefined&&!Object.keys(reports).every(code=>configured.includes(code)))return 'unknown';
  return configured.includes(station)?'configured':'not configured';
 }
 return 'unknown';
}
function atisBlock(code,reload='',feedError=false){
 const station=icao(code),coverage=atisCoverage(station);
 const reports=atisData?.airports?.[station];
 const list=Array.isArray(reports)?reports.filter(r=>r&&['arr','dep','combined'].includes(r.type)):[];
 // Excluded collection coverage does not establish provider support. Keep historical reports accessible.
 const failure=feedError?'<div class="atis-retained">Snapshot refresh failed; '+(atisData?'showing retained snapshot.':'ATIS data unavailable.')+'</div>':'';
 if(coverage==='not configured'&&!list.length)return '<section class="atis atis-compact" aria-label="ATIS" title="NOT CONFIGURED — outside collection coverage; Provider support is not established.">'+reload+'NO ATIS AVAILABLE'+failure+'</section>';
 const missingState=coverage==='not configured'?'not configured':
  coverage==='unknown'&&!list.length?'coverage unknown':'unavailable';
 const active=coverage==='not configured'?[]:list;
 const arr=atisApplicable(active,'arr'),dep=atisApplicable(active,'dep');
 const report=active.filter(x=>atisSourceTime(x)!==null).sort((a,b)=>atisSourceTime(b)-atisSourceTime(a))[0]||null;
 const landing=arr?advertised(arr.datis,'arr'):[], departing=dep?advertised(dep.datis,'dep'):[];
 const jets=dep?advertised(dep.datis,'dep',true):[];
 const arrState=landing.length?atisState(arr):missingState,depState=departing.length||jets.length?atisState(dep):missingState;
 const providerState=arrState==='stale'||depState==='stale'?'STALE / UNVERIFIED':
  !landing.length&&!departing.length&&!jets.length?missingState.toUpperCase():coverage==='unknown'?'COVERAGE UNKNOWN':'UNOFFICIAL';
 const label=values=>values.length?values.join(' · '):'—';
 const info=report?.code?esc(report.code):'—';
 const issue=report?.time&&/^\d{4}$/.test(String(report.time))?esc(report.time)+'Z':'—';
 const full=list.map(r=>`<p><strong>${coverage==='not configured'?'HISTORICAL · ':''}${esc(r.type.toUpperCase())} · INFO ${esc(r.code||'—')} · ${esc(r.time||'—')}Z</strong></p><p class="atis-raw">${esc(r.datis)}</p>`).join('');
 const arrWarn=arrState==='current'?'':`<span class="atis-state"> · ${esc(arrState.toUpperCase())}</span>`;
 const depWarn=depState==='current'?'':`<span class="atis-state"> · ${esc(depState.toUpperCase())}</span>`;
 return `<section class="atis">${reload}<div class="atis-top"><div class="atis-heading"><h3><a class="report-source" href="https://atis.info/${encodeURIComponent(station)}" target="_blank" rel="noopener">ATIS</a></h3><div class="atis-meta"><span class="atis-issue">ISSUED <strong>${issue}</strong></span><span class="atis-sep" aria-hidden="true">·</span><span class="atis-info">INFO ${info}</span></div></div>${providerState==='UNOFFICIAL'?'':`<div class="atis-provider">${providerState}</div>`}</div><div class="atis-runways"><div class="atis-box"><div class="atis-label">LANDING${arrWarn}</div><div class="atis-value">${esc(label(landing))}</div></div><div class="atis-box"><div class="atis-label">DEPARTING${depWarn}</div><div class="atis-value">${departing.length||!jets.length?esc(label(departing)):""}${jets.length?`${departing.length?'<br>':''}<span title="Aircraft-specific departure configuration; see full ATIS information" aria-label="${esc(label(jets))} — aircraft-specific departure configuration">${esc(label(jets))}</span>`:""}</div></div></div>${failure}<details class="atis-full"><summary>Full ATIS information</summary>${full}</details></section>`;
}
function tafBlock(code,reload=''){
 const station=airportInfo[code]?.icao;
 if(typeof forecastReader==='undefined')return '<section class="taf" aria-label="TAF"><div class="taf-copy">'+reload+'<div class="taf-status taf-unavailable">TAF UNAVAILABLE</div><div>Forecast reader unavailable.</div></div></section>';
 return forecastReader.render({code,station,report:tafData?.tafs?.find(item=>item.icaoId===station),feedError:tafFeedError,reload});
}
function windLabel(w){if(!w)return '—';const dir=Number.isFinite(w.direction)?String(w.direction).padStart(3,'0')+'°':'VRB';return `${dir} / ${w.speed}${Number.isFinite(w.gust)&&w.gust>0?'G'+w.gust:''}KT`;}
function utc(t){if(!t)return '—';const d=new Date(t);return Number.isNaN(d.getTime())?'—':d.toISOString().slice(0,16).replace('T',' ')+'Z';}
const flightCategories=['VFR','MVFR','IFR','LIFR'];
function flightCategory(m){return flightCategories.includes(m?.flightCategory)?m.flightCategory:null;}
function categoryMarkup(m){
 const current=flightCategory(m);
 // The AWC fltCat value represents the limiting (worst) ceiling/visibility category.
 // Do not guess a category if the provider omits it or the observation is unavailable.
 const className='category-'+(current?current.toLowerCase():'unavailable');
 const label=current||'NO DATA';
 return {className,label};
}
function metarState(m){
 if(!m || !m.wind || !m.observed || !Number.isFinite(Date.parse(m.observed)))return 'unavailable';
 const age=Date.now()-Date.parse(m.observed);
 return age>=METAR_STALE_MS || age< -5*60*1000?'stale':'current';
}
function metarStatus(m){
 const state=metarState(m);
 if(state==='unavailable')return '<span class="metar-status metar-unavailable">METAR UNAVAILABLE</span>';
 if(state==='stale')return '<span class="metar-status metar-stale">METAR STALE · 70+ MIN</span>';
 return '';
}

function forecastModel(code,m){
 const station=airportInfo[code]?.icao;
 const report=tafData?.tafs?.find(item=>item.icaoId===station);
 const available=typeof forecastTimeline!=='undefined'&&typeof forecastReader!=='undefined'&&
  forecastReader.valid(report,station)&&forecastTimeline.bounds(report)&&
  forecastTimeline.periods(report).some(item=>item.kind==='BASE'||item.kind==='FM')&&
  Date.now()<forecastTimeline.bounds(report).end&&
  Date.now()-forecastTimeline.time(report.issueTime)<=forecastTimeline.STALE_MS;
 const choices=available?forecastTimeline.groups(report):[];
 const chosen=choices.find(group=>group.key===observedSelection.get(code));
 if(!chosen)observedSelection.delete(code);
 return {report,observed:m?.observed||'unavailable',available:Boolean(available&&choices.length),forecast:Boolean(chosen),state:chosen?.state||null,choices,chosen};
}
// Compact UTC display; decoded north is normalized to zero internally.
function forecastWindCode(w){
 const digits=(n,width)=>String(n).padStart(width,'0');
 const direction=w.speed===0?'000':w.variable||!Number.isFinite(w.direction)?'VRB':digits(w.direction===0?360:w.direction,3);
 return direction+digits(w.speed,2)+(Number.isFinite(w.gust)&&w.gust>0?'G'+digits(w.gust,2):'')+'KT';
}
function forecastWarnings(code,model){
 const notes=(model.state?.notes||[]).filter(note=>!note.endsWith(' other weather; no alternate wind specified'));
 if(model.state?.wind?.variable)notes.push('Variable wind; verify runway components');
 const bearing=runwayBasis(code).startsWith('Wind components unavailable')?runwayBasis(code):'';
 if(model.forecast&&bearing)notes.push(bearing);
 return [...new Set(notes)].map(note=>'<div class="forecast-warning" role="status">'+esc(note)+'</div>').join('');
}
function timeControl(code,m,model){
 if(!model.available)return '';
 const current=m?.wind&&Number.isFinite(m.wind.speed)?'Current • '+forecastWindCode(m.wind):'Current';
 const options=['<option value=""'+(!model.forecast?' selected':'')+'>'+esc(current)+'</option>'];
 for(const group of model.choices){
  const wind=group.displayWind?forecastWindCode(group.displayWind)+(group.state.status==='transition'?' target':''):'Wind unavailable';
  const label=[group.prefix,forecastTimeline.rangeLabel(group)].filter(Boolean).join(' ')+' • '+wind;
  options.push('<option value="'+esc(group.key)+'"'+(group===model.chosen?' selected':'')+'>'+esc(label)+'</option>');
 }
 return '<div class="forecast-controls" data-forecast-controls="'+esc(code)+'"><select id="forecast-group-'+esc(code)+'" data-forecast-group="'+esc(code)+'" aria-label="'+esc(code)+' forecast group (UTC)"'+(model.forecast?' class="forecast-selection"':'')+'>'+options.join('')+'</select>'+forecastWarnings(code,model)+'</div>';
}

const observedSelection=new Map();
function updateForecastSelection(selector){
 const code=selector.dataset.forecastGroup;
 if(selector.value)observedSelection.set(code,selector.value);
 else observedSelection.delete(code);
 const metar=metars[code],model=forecastModel(code,metar);
 const controls=selector.parentElement;
 const table=selector.closest('[data-runway-panel]').querySelector('.rw-table');
 // Keep the dropdown and airport layout in place during changes.
 if(model.available){
  selector.value=model.chosen?.key||'';
  selector.classList.toggle('forecast-selection',model.forecast);
  controls.querySelectorAll('.forecast-warning').forEach(warning=>warning.remove());
  selector.insertAdjacentHTML('afterend',forecastWarnings(code,model));
 }else controls.remove();
 if(!table)return;
 table.classList.toggle('forecast-table',model.forecast);
 const wind=model.forecast?model.state?.wind:metar?.wind;
 table.querySelectorAll('[data-runway-end]').forEach(row=>{
  const [headTail,cross]=RunwayWind.values(wind,runwayHeading(code,row.dataset.runwayEnd));
  row.cells[1].innerHTML=headTail;
  row.cells[2].innerHTML=cross;
 });
}
// Build one airport card from explicit inputs and existing section renderers.
function airportCardMarkup(code,{airportCount,airportInfo,metars,ends,forecastModel,metarFeedError,categoryMarkup,esc,diagramHeader,metarBadge,metarStatus,tafBlock,atisBlock,reader,icao,timeControl,runwayRow,notamTransportBlock,runwayBasis=()=>'',weatherReload=()=>'',atisFeedError=false,notamView,now}){
 const a=airportInfo[code],m=metars[code],r=ends(code),model=forecastModel(code,m),w=model.forecast?model.state?.wind:m?.wind;

 const observation=m?.raw||m?.error||'Observation unavailable';
 const retained=metarFeedError&&m?.raw?'<span class="metar-retained">Feed refresh failed; showing retained observation.</span>':'';
 const category=categoryMarkup(m),report=metarBadge(code,observation,Boolean(m?.raw));
 return `<article class="airport" data-airport="${code}"><span class="airport-category-rail rail-${category.className}" aria-hidden="true" data-scan-ignore>${esc(category.label)}</span><div class="airport-head ${category.className}" data-airport-drag="${esc(code)}" tabindex="0" role="group" aria-label="${esc(code)} airport header${airportCount>1?'; use arrow keys to reorder':''}"><button type="button" class="airport-collapse" data-airport-collapse="${esc(code)}" id="airport-collapse-${esc(code)}" aria-label="Toggle ${esc(code)} airport card" aria-controls="airport-content-${esc(code)}" aria-expanded="true" data-scan-ignore><svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false" fill="currentColor"><path d="M2 1 L10 6 L2 11 Z"/></svg></button><div class="airport-top-row"><div class="icao" id="airport-code-${esc(code)}" tabindex="0" aria-describedby="airport-category-${esc(code)}">${esc(code)}</div><span class="airport-category-tooltip" role="tooltip" id="airport-category-${esc(code)}" data-scan-ignore>${esc(category.label)}</span></div><div class="airport-actions"><button type="button" class="airport-remove" data-remove="${esc(code)}" aria-label="Remove ${esc(code)} airport" title="Remove airport"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path d="M2 2 L14 14 M14 2 L2 14" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="butt"/></svg></button></div><div class="airport-name-row"><span class="name" title="${esc(a?.name||'Airport not yet configured')}">${esc(a?.name||'Airport not yet configured')}</span>${diagramHeader(code)}</div>${collapsedWeatherMarkup(m,metarFeedError,report)}</div><div class="airport-content" id="airport-content-${esc(code)}"><section class="weather-row metar-panel" aria-label="${esc(code)} METAR"><div class="weather-copy">${weatherReload(code,'metar')}${metarStatus(m)}<div class="metar-raw" data-scan-flow>${report.raw}</div>${retained}${report.fallback?`<div class="report-fallback">${report.fallback}</div>`:''}</div></section>${tafBlock(code,weatherReload(code,'taf'))}${atisBlock(code,weatherReload(code,'atis'),atisFeedError)}${reader?.summary(icao(code),now,notamTransportBlock(code),notamView)||''}<details class="runway-panel" data-runway-panel="${esc(code)}"><summary id="runway-toggle-${esc(code)}"><span>RUNWAY WIND COMPONENTS</span></summary><div class="runway-content">${timeControl(code,m,model)}<div class="runways">${runwayBasis(code).startsWith('Wind components unavailable')?`<div class="forecast-range">${esc(runwayBasis(code))}</div>`:''}${r.length?`<table class="rw-table${model.forecast?' forecast-table':''}"><thead><tr><th>RWY</th><th>Head/Tail</th><th>Cross</th><th>NOTAMs</th></tr></thead><tbody>${r.map(id=>runwayRow(code,id,w)+(reader?.row(icao(code),id,r,notamView)||'')).join('')}</tbody></table>`:'<div class="empty">Runway data pending.</div>'}</div></div></details></div></article>`;
}
// Keep the DOM and saved order intact. CSS owns responsive grid tracks.
let airportMasonry=null;
function createAirportMasonry(container){
 if(typeof HTMLElement==='undefined'||!(container instanceof HTMLElement)||typeof ResizeObserver!=='function'||typeof requestAnimationFrame!=='function'||typeof getComputedStyle!=='function')return null;
 let frame=null,lastWidth=-1,pendingScroll=null;
 const cards=()=>Array.from(container.children).filter(el=>el.matches('.airport'));
 const set=(el,key,value)=>{if(el.style.getPropertyValue(key)!==value)el.style.setProperty(key,value);};
 function reset(){
  container.removeAttribute('data-masonry');
  container.style.removeProperty('--masonry-height');
 }
 function layout(){
  frame=null;
  const style=getComputedStyle(container),tracks=style.gridTemplateColumns.trim().split(/\s+/);
  const columns=tracks.length,gap=parseFloat(style.rowGap),items=cards();
  // Normal grid is sufficient in one column and remains the compatibility fallback.
  if(columns<2||!items.length||!Number.isFinite(gap)||!tracks.every(track=>/^\d+(?:\.\d+)?px$/.test(track)&&parseFloat(track)>0)){
   reset();
  }else{
   // Write column assignments first; measure all heights at their final track widths.
   items.forEach((card,i)=>set(card,'--masonry-column',String(i%columns+1)));
   container.setAttribute('data-masonry','');
   const heights=items.map(card=>card.getBoundingClientRect().height);
   const bottoms=Array(columns).fill(0);
   items.forEach((card,i)=>{
    const column=i%columns;
    set(card,'--masonry-top',bottoms[column]+'px');
    bottoms[column]+=heights[i]+gap;
   });
   set(container,'--masonry-height',Math.max(0,Math.max(...bottoms)-gap)+'px');
  }
  // SCAN can reveal a hidden card immediately before its original scroll.
  const target=pendingScroll;pendingScroll=null;
  if(target?.isConnected)target.scrollIntoView({block:'center',behavior:'instant'});
 }
 function schedule(){if(frame===null)frame=requestAnimationFrame(layout);}
 const observer=new ResizeObserver(entries=>{
  let changed=false;
  for(const entry of entries){
   if(entry.target!==container){changed=true;continue;}
   // Ignore our own container height writes; only a width change needs another pass.
   if(entry.contentRect.width!==lastWidth){lastWidth=entry.contentRect.width;changed=true;}
  }
  if(changed)schedule();
 });
 function observe(){
  observer.disconnect();
  observer.observe(container);
  cards().forEach(card=>observer.observe(card,{box:'border-box'}));
  schedule();
 }
 // Schedule explicit disclosure changes before paint; the observer covers other size changes.
 container.addEventListener('click',schedule);
 container.addEventListener('toggle',schedule,true);
 container.addEventListener('scan:reveal',event=>{pendingScroll=event.target;schedule();});
 window.addEventListener('resize',schedule);
 return {observe,reset};
}
function render(){cancelAirportDrag?.();const reloadFocus=document.activeElement?.dataset?.notamReload,active=document.activeElement,activeId=active?.id,removeFocus=active?.dataset?.remove,dragFocus=active?.dataset?.airportDrag;
 const atisOpen=new Set([...document.querySelectorAll('.atis-full[open]')].map(el=>el.closest('[data-airport]')?.dataset.airport));
 const runwaysOpen=new Set([...document.querySelectorAll('[data-runway-panel][open]')].map(el=>el.dataset.runwayPanel));
 reader?.before();
 const cardContext={airportCount:airports.length,airportInfo,metars,ends,forecastModel,metarFeedError,categoryMarkup,esc,diagramHeader,metarBadge,metarStatus,tafBlock,atisBlock,reader,icao,timeControl,runwayRow,notamTransportBlock,runwayBasis,weatherReload,atisFeedError};
 airportMasonry?.reset();
 metarFitObserver?.disconnect();
 const now=Date.now();
 let nextNotamChange=Infinity;
 document.getElementById('cards').innerHTML=airports.map(code=>{
  const notamView=reader?.view?.(icao(code),ends(code),now);
  if(notamView)nextNotamChange=Math.min(nextNotamChange,notamView.nextChange);
  return airportCardMarkup(code,{...cardContext,notamView,now,runwayRow:(airport,id,wind)=>runwayRow(airport,id,wind,notamView)});
 }).join('');
 // The normal dashboard tick covers distant boundaries and clock changes.
 // Schedule a local render for a boundary that arrives before the next tick.
 if(notamDisplayTimer!==undefined)clearTimeout(notamDisplayTimer);
 notamDisplayTimer=nextNotamChange-now<=30000?setTimeout(render,Math.max(0,nextNotamChange-Date.now())):undefined;
 document.querySelectorAll('[data-airport]').forEach(el=>{const details=el.querySelector('.atis-full');if(details)details.open=atisOpen.has(el.dataset.airport);});
 document.querySelectorAll('[data-runway-panel]').forEach(el=>{el.open=runwaysOpen.has(el.dataset.runwayPanel);});
 document.querySelectorAll('[data-airport-collapse]').forEach(el=>{
  const content=document.getElementById(el.getAttribute('aria-controls'));
  const setOpen=open=>{content.hidden=!open;el.setAttribute('aria-expanded',String(open));};
  setOpen(expandedAirports.has(el.dataset.airportCollapse));
  el.addEventListener('click',()=>{const open=content.hidden;setOpen(open);rememberCardState(el.dataset.airportCollapse,open);});
 });
 document.querySelectorAll('[data-forecast-group]').forEach(el=>el.addEventListener('change',()=>updateForecastSelection(el)));
 document.querySelectorAll('[data-remove]').forEach(b=>b.addEventListener('click',()=>{const index=airports.indexOf(b.dataset.remove);airports=airports.filter(x=>x!==b.dataset.remove);rememberCardState(b.dataset.remove,false);save();render();const next=airports[Math.min(index,airports.length-1)];([...document.querySelectorAll('[data-remove]')].find(el=>el.dataset.remove===next)||document.getElementById('iata'))?.focus();}));reader?.after();
 document.querySelectorAll('[data-notam-reload]').forEach(b=>b.addEventListener('click',()=>notamSnapshots?.refresh()));
 document.querySelectorAll('[data-weather-reload]').forEach(b=>b.addEventListener('click',()=>{
  if(b.getAttribute('aria-disabled')==='true')return;
  const kind=b.dataset.weatherReload,code=b.closest('[data-airport]')?.dataset.airport;
  if(kind==='metar'||kind==='taf')refreshLive(code,kind);
  else if(kind==='atis'){refreshAtis();render();}
 }));
 observeMetarBodies();
 attachAirportReordering();
 if(!airportMasonry)airportMasonry=createAirportMasonry(document.getElementById('cards'));
 airportMasonry?.observe();
 if(reloadFocus)[...document.querySelectorAll('[data-notam-reload]')].find(b=>b.dataset.notamReload===reloadFocus)?.focus({preventScroll:true});
 else if(removeFocus)[...document.querySelectorAll('[data-remove]')].find(b=>b.dataset.remove===removeFocus)?.focus({preventScroll:true});
 else if(dragFocus)[...document.querySelectorAll('[data-airport-drag]')].find(b=>b.dataset.airportDrag===dragFocus)?.focus({preventScroll:true});
 else if(activeId)document.getElementById(activeId)?.focus?.({preventScroll:true});
}
// Airport order is the existing spatchin-airports array, including on reload.
function moveAirport(code,targetIndex){
 if(!AirportOrder.move(airports,code,targetIndex))return false;
 save();
 render();
 document.querySelector?.('[data-airport-drag="'+code+'"]')?.focus({preventScroll:true});
 const status=document.getElementById('airport-order-status');
 if(status)status.textContent=code+' moved to position '+(targetIndex+1)+' of '+airports.length;
 return true;
}
// A touch disclosure is independent of synthesized click/focus behavior.
function dismissTouchCategory(){document.querySelectorAll('.icao[data-category-open]').forEach(el=>el.removeAttribute('data-category-open'));}
document.addEventListener('pointerdown',dismissTouchCategory,true);
document.addEventListener('keydown',event=>{if(event.key==='Escape')dismissTouchCategory();},true);
// A ghost is a decorative snapshot, not another airport or application control.
let airportGhostHost=null,cancelAirportDrag=null;
const ghostVisualAttributes=new Set(['data-airport-drag','data-reader-open','data-forecast-group','data-remove','data-scan-match','data-category-open']);
const ghostElements=new Set(['a','article','button','details','div','h3','input','label','option','output','p','pre','section','select','small','span','strong','summary','svg','path','table','tbody','td','th','thead','tr','mark']);
const ghostAssociations=new Set(['id','name','for','form','tabindex','autofocus','contenteditable','aria-controls','aria-describedby','aria-labelledby','aria-owns','aria-current','aria-activedescendant','href','ping','formaction','target','download','accesskey','popover','popovertarget']);
function getAirportGhostHost(){
 if(airportGhostHost?.isConnected)return airportGhostHost;
 const host=document.createElement('div');
 host.className='airport-ghost-host';
 host.setAttribute('aria-hidden','true');
 host.setAttribute('data-scan-ignore','');
 host.inert=true;
 document.body.appendChild(host);
 airportGhostHost=host;
 return host;
}
function createAirportDragGhost(card){
 const originals=[card,...card.querySelectorAll('*')];
 // Reject resource-bearing or unknown markup before cloning. Ordinary drag still works.
 if(!originals.every(el=>ghostElements.has(el.localName)&&
  !el.hasAttribute('is')&&!(el.localName==='input'&&el.type==='image')&&
  [...el.attributes].every(a=>!['src','srcset','poster','xlink:href'].includes(a.name)&&
   (a.name!=='href'||el.localName==='a')&&
   (a.name!=='style'||!/url\s*\(|image-set\s*\(/i.test(a.value)))))return null;
 const rect=card.getBoundingClientRect(),ghost=card.cloneNode(true);
 const copies=[ghost,...ghost.querySelectorAll('*')];
 copies.forEach((el,i)=>{
  for(const a of [...el.attributes]){
   const name=a.name;
   if(ghostVisualAttributes.has(name))el.setAttribute(name.replace('data-','data-ghost-'),a.value);
   if(name.startsWith('data-')||name.startsWith('on')||ghostAssociations.has(name))el.removeAttribute(name);
  }
  const source=originals[i];
  if(source instanceof HTMLDetailsElement)el.open=source.open;
  if(source instanceof HTMLInputElement){el.value=source.value;el.checked=source.checked;}
  if(source instanceof HTMLSelectElement)el.selectedIndex=source.selectedIndex;
 });
 ghost.classList.remove('is-dragging','is-drop-target');
 ghost.classList.add('airport-drag-ghost');
 ghost.style.removeProperty('--masonry-column');
 ghost.style.removeProperty('--masonry-top');
 ghost.style.width=rect.width+'px';
 ghost.style.height=rect.height+'px';
 ghost.setAttribute('aria-hidden','true');
 ghost.inert=true;
 getAirportGhostHost().appendChild(ghost);
 originals.forEach((source,i)=>{copies[i].scrollTop=source.scrollTop;copies[i].scrollLeft=source.scrollLeft;});
 return ghost;
}
document.addEventListener('keydown',event=>{
 if(event.key==='Escape'&&cancelAirportDrag){event.preventDefault();cancelAirportDrag();}
},true);
if(typeof window!=='undefined'){
 window.addEventListener('blur',()=>cancelAirportDrag?.());
 window.addEventListener('resize',()=>cancelAirportDrag?.());
}
document.addEventListener('visibilitychange',()=>{
 if(document.hidden)cancelAirportDrag?.();
 else if(reader)render();
});
if(reader){
 globalThis.addEventListener?.('pageshow',render);
 globalThis.addEventListener?.('focus',render);
}
function attachAirportReordering(){
 // Pointer events support mouse, pen and touch without native HTML5 DnD's touch gaps.
 document.querySelectorAll('#cards [data-airport-drag]').forEach(handle=>{
  const code=handle.dataset.airportDrag,card=handle.closest('[data-airport]');
  let drag=null,suppressClick=false,categoryTap=null;
  const excluded=target=>target instanceof Element&&Boolean(target.closest('.airport-collapse,.airport-diagram a,.airport-remove,.name'));
  const clear=()=>{
   document.querySelectorAll('#cards .airport.is-dragging, #cards .airport.is-drop-target')
    .forEach(el=>el.classList.remove('is-dragging','is-drop-target'));
  };
  handle.addEventListener('keydown',event=>{
   if(drag?.active||event.target!==handle||airports.length<2)return;
   if(event.key==='Enter'||event.key===' '){
    event.preventDefault();
    const i=airports.indexOf(code);moveAirport(code,i===airports.length-1?i-1:i+1);return;
   }
   const direction=['ArrowLeft','ArrowUp'].includes(event.key)?-1:
    ['ArrowRight','ArrowDown'].includes(event.key)?1:0;
   if(!direction)return;
   event.preventDefault();
   moveAirport(code,airports.indexOf(code)+direction);
  });
  // A click does not reorder; child controls retain their click behavior.
  handle.addEventListener('click',event=>{
   if(suppressClick){suppressClick=false;event.preventDefault();event.stopImmediatePropagation();return;}
   if(event.target instanceof Element)event.target.closest('.icao')?.focus({preventScroll:true});
  },true);
  handle.addEventListener('pointerdown',event=>{
   if(event.button!==0||event.isPrimary===false||cancelAirportDrag)return;
   suppressClick=false;
   categoryTap=null;
   const identity=event.target instanceof Element?event.target.closest('.icao'):null;
   if(identity&&event.pointerType==='touch')categoryTap={identity,pointerId:event.pointerId,x:event.clientX,y:event.clientY};
   if(excluded(event.target)||airports.length<2)return;
   const rect=card.getBoundingClientRect();
   drag={pointerId:event.pointerId,startX:event.clientX,startY:event.clientY,offsetX:event.clientX-rect.left,offsetY:event.clientY-rect.top,target:null,active:false,ghost:null};
   cancelAirportDrag=()=>{if(drag)finish({pointerId:drag.pointerId},true);};
   // Capture on the original element so ordinary code clicks remain intact.
   try{event.target.setPointerCapture(event.pointerId);}catch{cancelAirportDrag?.();}
  });
  handle.addEventListener('pointermove',event=>{
   if(categoryTap?.pointerId===event.pointerId&&Math.hypot(event.clientX-categoryTap.x,event.clientY-categoryTap.y)>=4)categoryTap=null;
   if(!drag||event.pointerId!==drag.pointerId)return;
   if(!drag.active&&Math.hypot(event.clientX-drag.startX,event.clientY-drag.startY)<4)return;
   // Keep the original pointer capture through release, including implicit touch capture.
   if(!drag.active){
    drag.ghost=createAirportDragGhost(card);
    drag.active=true;
    card.classList.add('is-dragging');
   }
   if(drag.ghost)drag.ghost.style.transform='translate3d('+(event.clientX-drag.offsetX)+'px,'+(event.clientY-drag.offsetY)+'px,0)';
   const hit=document.elementFromPoint(event.clientX,event.clientY)?.closest('#cards > [data-airport]');
   const target=hit?.dataset.airport&&hit.dataset.airport!==code?hit:null;
   if(target!==drag.target){
    drag.target?.classList.remove('is-drop-target');
    target?.classList.add('is-drop-target');
    drag.target=target;
   }
  });
  const finish=(event,cancelled)=>{
   if(!drag||event.pointerId!==drag.pointerId)return;
   const {active,ghost}=drag;
   const hit=active&&!cancelled?document.elementFromPoint(event.clientX,event.clientY)?.closest('#cards > [data-airport]'):null;
   const target=hit?.dataset.airport!==code?hit?.dataset.airport:null;
   drag=null;
   categoryTap=null;
   cancelAirportDrag=null;
   ghost?.remove();
   clear();
   if(active){
    suppressClick=true;
    if(!cancelled&&target)moveAirport(code,airports.indexOf(target));
   }
  };
  handle.addEventListener('pointerup',event=>{
   const tap=categoryTap;
   categoryTap=null;
   if(tap?.pointerId===event.pointerId&&!drag?.active&&Math.hypot(event.clientX-tap.x,event.clientY-tap.y)<4){
    tap.identity.setAttribute('data-category-open','');
   }
   finish(event,false);
  });
  handle.addEventListener('pointercancel',event=>{categoryTap=null;finish(event,true);});
  handle.addEventListener('lostpointercapture',event=>{categoryTap=null;finish(event,true);});
 });
}
const catalogOptions=document.getElementById('airport-options');if(catalogOptions)catalogOptions.innerHTML=approvedCatalog.map(c=>`<option value="${c}">${esc(airportInfo[c]?.name||'Airport metadata unverified')}</option>`).join('');
function save(){try{localStorage.setItem(AIRPORT_STORAGE_KEY,JSON.stringify(airports));}catch{}}
function parseMetar(m){const speed=m.wspd===null||m.wspd===undefined?NaN:Number(m.wspd),direction=m.wdir===null||m.wdir===undefined||m.wdir==='VRB'?null:Number(m.wdir),gust=m.wgst===null||m.wgst===undefined?null:Number(m.wgst);return {wind:Number.isFinite(speed)?{speed,direction:Number.isFinite(direction)?direction:null,gust:Number.isFinite(gust)?gust:null}:null,observed:typeof m.obsTime==='number'?new Date(m.obsTime*1000).toISOString():(m.obsTime||m.reportTime||null),raw:m.rawOb||'',flightCategory:flightCategories.includes(m.fltCat)?m.fltCat:null,error:null};}
async function refreshLive(code,kind){
 const station=airportInfo[code]?.icao,key=kind+':'+code;
 if(!station||!airports.includes(code)||liveBusy.has(key)||(kind==='taf'&&!forecastReader))return;
 liveBusy.add(key);render();
 try{
  const query=new URLSearchParams({product:kind,station});
  const response=await fetch('https://api.spatchin.com/api/live-refresh?'+query,{method:'POST',credentials:'omit',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000)});
  if(!response.ok)return;
  const data=await response.json(),item=data?.report;
  if(data?.product!==kind||data?.station!==station||item?.icaoId!==station||!airports.includes(code))return;
  if(kind==='metar'){
   if(typeof item.rawOb!=='string'||!item.rawOb.trim())return;
   const parsed=parseMetar(item),observed=Date.parse(parsed.observed),previous=Date.parse(metars[code]?.observed);
   if(parsed.wind&&parsed.wind.speed>=0&&Number.isFinite(observed)&&observed<=Date.now()+300000&&(!Number.isFinite(previous)||observed>previous))metars[code]=parsed;
  }else if(forecastReader.valid(item,station)){
   const earlier=tafData?.tafs?.find(t=>t.icaoId===station),issued=forecastReader.time(item.issueTime);
   if(!earlier||issued>forecastReader.time(earlier.issueTime)||(issued===forecastReader.time(earlier.issueTime)&&(item.fcsts?.length||0)>(earlier.fcsts?.length||0))){
    tafData={...tafData,tafs:[...(tafData?.tafs||[]).filter(t=>t.icaoId!==station),item]};
   }
  }
 }catch(e){console.info('Manual weather refresh unavailable:',e.message);}
 finally{liveBusy.delete(key);render();}
}
async function refresh(){
 if(loading)return;
 loading=true;
 const targets=airports.filter(c=>airportInfo[c]);
 if(!targets.length){loading=false;render();return;}
 try{
  const response=await fetch(`./data/metars.json?t=${Date.now()}`,{cache:'no-store'});
  if(!response.ok)throw new Error(`HTTP ${response.status}`);
  const data=await response.json();
  lastFetch=PublishedSnapshots.metars(data,targets,metars,lastFetch,icao,parseMetar,Date.now);
  metarFeedError=false;
 }catch(e){
  metarFeedError=true;
  for(const code of targets){if(!metars[code])metars[code]={error:'Published METAR feed unavailable',wind:null};}
  console.error('Spatchin METAR retrieval:',e);
 }finally{loading=false;render();}
}
document.getElementById('add-form').addEventListener('submit',e=>{e.preventDefault();const f=document.getElementById('iata'),code=f.value.trim().toUpperCase();if(!approvedCatalog.includes(code)){alert('Choose an IATA code from the approved C070 catalog.');return;}if(airports.includes(code)){alert(code+' is already displayed.');return;}if(airports.length>=30){alert('Maximum 30 airports.');return;}airports.push(code);rememberCardState(code,false);save();render();f.value='';refresh();});
// Published snapshot validation and selection; no fetch, DOM, or application state.
const PublishedSnapshots=(()=>{
 function metars(data,targets,records,previousFetch,stationFor,parse,clock){
  if(!Array.isArray(data.metars))throw new Error('Unexpected METAR response');
  const updated=Date.parse(data.updated_utc||'');
  if(!Number.isFinite(updated)||updated>clock()+5*60*1000)throw new Error('Invalid METAR retrieval timestamp');
  const found=new Set();
  for(const m of data.metars){
   if(!m||typeof m!=='object'||typeof m.icaoId!=='string'||typeof m.rawOb!=='string'||!m.rawOb.trim())continue;
   if(typeof m.obsTime==='number'&&!Number.isFinite(new Date(m.obsTime*1000).getTime()))continue;
   const code=targets.find(c=>stationFor(c)===m.icaoId);
   if(!code)continue;
   const parsed=parse(m);
   if(!parsed.wind||!Number.isFinite(Date.parse(parsed.observed||'')))continue;
   const previous=records[code];
   if(!previous?.observed || Date.parse(parsed.observed)>=Date.parse(previous.observed))records[code]=parsed;
   found.add(code);
  }
  for(const code of targets){if(!found.has(code)&&!records[code])records[code]={error:'No valid METAR returned',wind:null};}
  return !previousFetch || updated>=Date.parse(previousFetch)?data.updated_utc:previousFetch;
 }
 function atis(data){
  if(!data.airports||!data.retrieved_utc)throw new Error('Invalid ATIS snapshot');
  return data;
 }
 function runways(data,catalog){
  if(!['TRUE','MAGNETIC'].includes(data.heading_reference)||!data.airports||!data.effective_date)throw new Error('Invalid FAA runway data');
  const magnetic=data.heading_reference==='MAGNETIC';
  const eligible=new Set(catalog);
  const published=Object.entries(data.airports);
  if(!published.length)throw new Error('FAA runway inventory empty');
  if(magnetic&&published.length!==eligible.size)throw new Error('Incomplete magnetic runway inventory');
  for(const [code,list] of published){
   if(!eligible.has(code)||!Array.isArray(list)||list.length<2||list.length>64||list.length%2)throw new Error(`Invalid ${code} runway inventory`);
   const ids=new Set();
   if(magnetic){
    const m=data.airport_metadata?.[code];
    if(!m||m.heading_method!=='runway-designation-magnetic'||!((m.magnetic_variation_deg===null&&m.magnetic_variation_year===null)||
       (Number.isFinite(m.magnetic_variation_deg)&&Math.abs(m.magnetic_variation_deg)<=180&&Number.isInteger(m.magnetic_variation_year)&&m.magnetic_variation_year>=1900&&m.magnetic_variation_year<=2100)))throw new Error(`Invalid ${code} magnetic variation`);
   }
   for(const item of list){
    if(!item||!/^((0[1-9]|[12][0-9]|3[0-6])[LRC]?)$/.test(item.id)||ids.has(item.id)||
       !(magnetic?item.magnetic_heading===RunwayWind.heading(item.id):(item.true_heading===null||(Number.isFinite(item.true_heading)&&item.true_heading>=0&&item.true_heading<360)))||
       typeof item.pair!=='string'||!item.pair.split('/').includes(item.id))throw new Error(`Invalid ${code} runway end`);
    ids.add(item.id);
   }
   if(list.some(item=>item.pair.split('/').length!==2||new Set(item.pair.split('/')).size!==2||!item.pair.split('/').every(id=>ids.has(id))))throw new Error(`Incomplete ${code} runway pair`);
   if(magnetic&&list.some(item=>item.pair.split('/').some(id=>list.find(end=>end.id===id)?.pair.split('/').sort().join('/')!==item.pair.split('/').sort().join('/'))))throw new Error(`Conflicting ${code} runway pair`);
  }
  for(const [code,count] of Object.entries({ORD:16,LAX:8,JFK:8,MEM:8})){
   if(!Array.isArray(data.airports[code])||data.airports[code].length!==count)throw new Error(`Missing verified ${code} runway ends`);
  }
  if(data.airport_coverage){
   const coverage=data.airport_coverage;
   if(Object.keys(coverage).length!==eligible.size||[...eligible].some(code=>!coverage[code]||
      !['available','unavailable'].includes(coverage[code].status)||
      (coverage[code].status==='available')!==Boolean(data.airports[code])))throw new Error('Invalid C070 runway coverage');
  }
  return data;
 }
 function tafs(data,previous,stations,reader,clock){
  if(!Array.isArray(data?.tafs))throw new Error('Invalid published TAF snapshot');
  const published=reader.time(data.updated_utc);
  if(!Number.isFinite(published)||published>clock()+5*60*1000)throw new Error('Invalid TAF publication time');
  const available=new Map((previous?.tafs||[]).map(item=>[item.icaoId,item]));
  let accepted=0;
  for(const item of data.tafs){
   if(!Object.values(stations).some(a=>a.icao===item?.icaoId)||!reader.valid(item,item.icaoId,clock()))continue;
   accepted++;
   const earlier=available.get(item.icaoId);
   if(!earlier||reader.time(item.issueTime)>reader.time(earlier.issueTime)||
    (reader.time(item.issueTime)===reader.time(earlier.issueTime)&&
     (item.fcsts?.length||0)>=(earlier.fcsts?.length||0)))available.set(item.icaoId,item);
  }
  if(!accepted)throw new Error('No valid TAFs in published snapshot');
  return {tafs:[...available.values()],updated_utc:data.updated_utc};
 }
 return {metars,atis,runways,tafs};
})();
async function refreshDiagrams(){
 if(typeof SPATCHIN_SYNTHETIC_PREVIEW!=='undefined')return;
 try{
  const response=await fetch('./data/airport-diagrams.json',{cache:'no-store'});
  if(!response.ok)throw new Error(`HTTP ${response.status}`);
  const data=await response.json();
  if(data?.schema_version!==1||!data.airports)throw new Error('Invalid diagram index');
  diagramIndex=data;render();
 }catch(e){console.info('FAA diagram index unavailable; check current edition at FAA:',e.message);}
}
async function refreshRunways(){
 if(typeof SPATCHIN_SYNTHETIC_PREVIEW!=='undefined')return;
 try{
  const response=await fetch(`./data/runways.json?t=${Date.now()}`,{cache:'no-store'});
  if(!response.ok)throw new Error(`HTTP ${response.status}`);
  const data=await response.json();
  runwayData=PublishedSnapshots.runways(data,approvedCatalog);render();
 }catch(e){console.info('FAA runway data not yet available; retaining previously verified headings:',e.message);}
}
async function refreshAtis(){
 if(atisLoading)return;
 atisLoading=true;
 try{
  const response=await fetch(`./data/atis.json?t=${Date.now()}`,{cache:'no-store'});
  if(!response.ok)throw new Error(`HTTP ${response.status}`);
  const data=await response.json();
  atisData=PublishedSnapshots.atis(data);atisRetrieved=data.retrieved_utc;atisFeedError=false;
 }catch(e){atisFeedError=true;console.info('ATIS snapshot unavailable:',e.message);}
 finally{atisLoading=false;render();}
}
async function refreshTafs(){
 if(tafLoading||typeof forecastReader==='undefined'||typeof SPATCHIN_SYNTHETIC_PREVIEW!=='undefined')return;
 tafLoading=true;
 try{
  const response=await fetch(`./data/tafs.json?t=${Date.now()}`,{cache:'no-store'});
  if(!response.ok)throw new Error(`HTTP ${response.status}`);
  const data=await response.json();
  tafData=PublishedSnapshots.tafs(data,tafData,airportInfo,forecastReader,Date.now);tafFeedError=false;
 }catch(e){tafFeedError=true;console.info('TAF snapshot unavailable; retaining previous reports:',e.message);}
 finally{tafLoading=false;render();}
}
function clock(){document.getElementById('clock').textContent=new Date().toISOString().replace('T',' ').slice(0,19)+'Z';}
function startDashboard(){
 clock();setInterval(clock,1000);render();refresh();refreshRunways();refreshDiagrams();refreshAtis();refreshTafs();notamSnapshots?.refresh();notamSnapshots?.start();
 setInterval(refresh,120000);setInterval(render,30000);setInterval(refreshRunways,3600000);setInterval(refreshDiagrams,3600000);setInterval(refreshAtis,120000);setInterval(refreshTafs,120000);
}
async function loadForecastModules(){
 const [reader,timeline]=await Promise.allSettled([import('./taf-reader.js'),import('./taf-timeline.js')]);
 if(reader.status==='fulfilled')forecastReader=reader.value.TafReader;
 else console.info('Forecast reader module unavailable:',reader.reason?.message);
 if(timeline.status==='fulfilled')forecastTimeline=timeline.value.TafTimeline;
 else console.info('Forecast timeline module unavailable:',timeline.reason?.message);
 // Forecast availability must not delay the initial cards or the other feeds.
 if(forecastReader)refreshTafs();
}
function setupCardColumns(){
 const select=document.getElementById('card-column-count');
 const cards=document.getElementById('cards'),key='spatchin-card-columns';
 // Optional control: preview and data-only mounts need not provide this DOM.
 if(select?.tagName!=='SELECT'||!cards?.dataset)return;
 const normalize=value=>['auto','1','2','3','4'].includes(value)?value:'auto';
 const apply=value=>{
  airportMasonry?.reset();
  cards.dataset.columns=normalize(value);
  select.value=cards.dataset.columns;
  airportMasonry?.observe();
 };
 let saved='auto';
 try{saved=normalize(localStorage.getItem(key));}catch{}
 apply(saved);
 select.addEventListener('change',()=>{
  apply(select.value);
  try{localStorage.setItem(key,select.value);}catch{}
 });
}
setupCardColumns();
startDashboard();
if(enableForecast)loadForecastModules();
return {render,refreshNotams:()=>notamSnapshots?.refresh()};
}

// Core dependencies were optional classic scripts. Keep their fallback behavior
// if a module fails to load; forecast loading must not delay initial cards.
async function bootstrapDashboard(){
 const [catalog,reader,snapshots]=await Promise.allSettled([
  import('./airport-catalog.js'),import('./notam-reader.js'),import('./notam-snapshots.js')
 ]);
 for(const [name,result] of [['Airport catalog',catalog],['NOTAM reader',reader],['NOTAM snapshots',snapshots]]){
  if(result.status==='rejected')console.info(name+' module unavailable:',result.reason?.message);
 }
 mountDashboard({
  AirportCatalog:catalog.value?.AirportCatalog,AirportMetadata:catalog.value?.AirportMetadata,
  NotamReader:reader.value?.NotamReader,NotamSnapshots:snapshots.value?.NotamSnapshots,enableForecast:true
 });
}
if(typeof document!=='undefined'&&document.querySelector('script[type="module"][data-forecast="true"]')){
 bootstrapDashboard();
}
