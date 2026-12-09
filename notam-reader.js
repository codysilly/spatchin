/* Reading only: text references do not establish applicability or availability. */
'use strict';
export const NotamReader = (() => {
 // Character references avoid HTML's CR/CRLF normalization of source text.
 const esc=s=>String(s??'Not supplied').replace(/[&<>"'\r]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;','\r':'&#13;'}[c]));
 let snapshot=null, error=null;
 const opened=new Set(),openedAirports=new Set(),scrollPositions=new Map(); let focus=null;
 function references(text, inventory){
  const found=[]; const known=new Set(inventory);
  const pattern=/\bRWYS?\s+((?:3[0-6]|[12][0-9]|0?[1-9])[LRC]?(?:(?:\s*[/,]\s*|\s+AND\s+)(?:RWYS?\s+)?(?:3[0-6]|[12][0-9]|0?[1-9])[LRC]?)*)\b/gi;
  for(const match of String(text??'').matchAll(pattern)){
   const start=match.index+match[0].indexOf(match[1]);
   for(const token of match[1].matchAll(/(?:3[0-6]|[12][0-9]|0?[1-9])[LRC]?/gi)){
    const raw=token[0], id=raw.toUpperCase().padStart(/[LRC]$/i.test(raw)?3:2,'0');
    if(known.has(id))found.push({id,start:start+token.index,end:start+token.index+raw.length,raw});
   }
  }
  // Narrow prefix grammar from the OpenAPI example: "27 RWY END ...".
  // Do not recognize bare numbers, arbitrary text before RWY, or reciprocal ends.
  for(const match of String(text??'').matchAll(/\b((?:3[0-6]|[12][0-9]|0?[1-9])[LRC]?)\s+RWY\s+END\b/gi)){
   const raw=match[1], id=raw.toUpperCase().padStart(/[LRC]$/i.test(raw)?3:2,'0');
   if(known.has(id))found.push({id,start:match.index,end:match.index+raw.length,raw});
  }
  return found.filter(r=>!/[A-Z0-9_]/i.test(String(text)[r.start-1]||'')&&!/[A-Z0-9_]/i.test(String(text)[r.end]||'')).sort((a,b)=>a.start-b.start);
 }
 // Fixed family order and numeric tokens make this comparator transitive. Never
 // derive a source year from retrieval/effective dates or expand two-digit years.
 const natural=(a,b)=>{const aa=String(a).match(/\d+|\D+/g)||[],bb=String(b).match(/\d+|\D+/g)||[];for(let i=0;i<Math.min(aa.length,bb.length);i++){const x=aa[i],y=bb[i];const c=/^\d+$/.test(x)&&/^\d+$/.test(y)?Number(x)-Number(y):(x<y?-1:x>y?1:0);if(c)return c;}return aa.length-bb.length;};
 function sortKey(n){const raw=String(n.number||n.id||'').toUpperCase(),year=n.year??n.original_feature?.properties?.coreNOTAMData?.notam?.year;const explicit=/^\d{4}$/.test(String(year));const d=raw.match(/^(?:![A-Z0-9]{3,4}\s+)?(0?[1-9]|1[0-2])\/(\d+)$/),intl=raw.match(/^([A-Z]+)(\d+)\/(\d{2}|\d{4})$/);return [explicit?0:1,explicit?Number(year):0,d?0:intl?1:raw?2:3,d?`${Number(d[1])}/${Number(d[2])}`:intl?`${intl[1]}/${intl[3]}/${Number(intl[2])}`:raw];}
 function compare(a,b){const x=sortKey(a),y=sortKey(b);for(let i=0;i<x.length;i++){const c=i<3?x[i]-y[i]:natural(x[i],y[i]);if(c)return c;}return 0;}
 function records(code,inventory){return (snapshot?.airports?.[code]?.notices||[]).map((n,i)=>({...n,key:`${code}-${i}`,references:[...references(n.text,inventory),...(Array.isArray(n.formatted_texts)?n.formatted_texts:[]).flatMap((t,i)=>typeof t?.text==='string'?references(t.text,inventory).map(r=>({...r,representation:`formatted_texts[${i}].text` })):[])]})).sort(compare);}
 function airportRecords(code,source=snapshot){return (source?.airports?.[code]?.notices||[]).map((n,i)=>({...n,key:`${code}-${i}`})).sort(compare);}
 // Accept the two structured UTC forms observed in retained NMS snapshots.
 // Round-trip the calendar components because Date.parse repairs some invalid dates.
 function utc(value){
  if(typeof value!=='string')return null;
  const parts=value.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/)||
   value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?(?:Z|\+00:00)$/);
  if(!parts)return null;
  const [,year,month,day,hour,minute,second='00',fraction='']=parts;
  const iso=`${year}-${month}-${day}T${hour}:${minute}:${second}`;
  const time=Date.parse(iso+fraction+'Z');
  return Number.isFinite(time)&&new Date(time).toISOString().startsWith(iso)?time:null;
 }
 const representations=n=>Array.isArray(n.formatted_texts)?n.formatted_texts.filter(t=>typeof t?.text==='string'):[];
 const localTexts=n=>[...new Set(representations(n).filter(t=>t?.type==='LOCAL_FORMAT'&&typeof t.text==='string'&&t.text.trim()).map(t=>t.text))];
 const icaoHeader=/^\s*\(?[A-Z0-9]+\/\d{2,4}[ \t]+NOTAM([NRC])\b/;
 function icaoFields(text){
  if(typeof text!=='string')return null;
  const header=text.match(icaoHeader);
  if(!header)return null;
  const fields=new Map();
  const compact=!/[\r\n]/.test(text);
  const pattern=compact?/[ \t]{2,}([QABCDEFG])\)[ \t]*(.*?)(?=[ \t]{2,}[QABCDEFG]\)|$)/g:
   /(?:^|\n)[ \t]*([QABCDEFG])\)[ \t]*([^\r\n]*)/g;
  for(const match of text.matchAll(pattern)){
   if(fields.has(match[1]))return null;
   fields.set(match[1],match[2].trim());
  }
  return {kind:header[1],fields};
 }
 function icaoTexts(n){
  return [...new Set(representations(n).filter(t=>{
   if(t?.type!=='ICAO'||t.field!=='formattedText')return false;
   const decoded=icaoFields(t.text);
   if(!decoded)return false;
   const {kind,fields}=decoded;
   return [...(kind==='C'?'QABE':'QABCE')].every(field=>fields.get(field));
  }).map(t=>t.text))];
 }
 function agrees(time,source){
  return time!==null&&/^\d{10}$/.test(source)&&new Date(time).toISOString().slice(2,16).replace(/\D/g,'')===source;
 }
 function lifecycleValues(n,field){
  return [n[field],n.provider_lifecycle?.[field],n.reported_relationships?.[field]]
   .filter(value=>value!==null&&value!==undefined);
 }
 function faaDomestic(n){
  if(n.classifications!=null&&!Array.isArray(n.classifications))return false;
  const supplied=[n.classification,...(Array.isArray(n.classifications)?n.classifications:[])].filter(value=>value!=null);
  return supplied.length>0&&supplied.every(value=>value==='DOM'||value==='FDC');
 }
 function validity(n){
  const start=utc(n.effectiveStart),end=utc(n.effectiveEnd);
  let startVerified=start!==null, endVerified=end!==null;
  let corroborated=false,replacement=false;
  const types=lifecycleValues(n,'type');
  const estimates=lifecycleValues(n,'estimated').map(value=>typeof value==='boolean'?String(value):
   typeof value==='string'?value.toLowerCase():null);
  if(estimates.some(value=>value!=='true'&&value!=='false'))endVerified=false;
  if(types.some(type=>type==='C'||type==='NOTAMC'))endVerified=false;
  if(types.some(type=>type==='R'||type==='NOTAMR'))replacement=true;
  function checkEnd(raw){
   const estimated=/\s*EST$/i.test(raw);
   estimates.push(String(estimated));
   endVerified&&=agrees(end,raw.replace(/\s*EST$/i,''));
  }
  for(const {type,text} of representations(n)){
   if(type==='LOCAL_FORMAT'){
    const range=text.match(/\b(\d{10})\s*-\s*(\d{10}(?:\s*EST)?|PERM)\s*\)?\s*$/i);
    if(range){
     startVerified&&=agrees(start,range[1]);
     checkEnd(range[2]);
     corroborated=true;
    }
   }
   if(type==='ICAO'){
    const decoded=icaoFields(text);
    if(!decoded){
     if(icaoHeader.test(text))endVerified=false;
     continue;
    }
    const {kind,fields}=decoded;
    if(fields.has('B'))startVerified&&=agrees(start,fields.get('B'));
    if(fields.has('C'))checkEnd(fields.get('C'));
    if(kind==='C')endVerified=false;
    if(kind==='R'){
     replacement=true;
     if(!fields.has('B')||!fields.has('C'))endVerified=false;
    }
    if(fields.has('B')&&fields.has('C'))corroborated=true;
   }
  }
  if(start!==null&&end!==null&&end<=start)return {start:null,end:null};
  if(replacement&&!corroborated)endVerified=false;
  // The FAA domestic order specifies expiry at the verified EST end. Other
  // originators can require explicit cancellation or replacement.
  if(estimates.includes('true')&&(!faaDomestic(n)||estimates.includes('false')))endVerified=false;
  return {start:startVerified?start:null,end:startVerified&&endVerified?end:null};
 }
 function lifecycle(n,retrieved){
  const types=lifecycleValues(n,'type').map(type=>typeof type==='string'?type.replace(/^NOTAM/,''):type);
  const revision=utc(n.lastUpdated);
  const datedRevision=revision!==null&&retrieved!==null&&revision<=retrieved?revision:null;
  const cancellationDates=lifecycleValues(n,'cancelationDate').map(utc);
  const cancellation=utc(n.cancelationDate);
  const providerCancellation=utc(n.provider_lifecycle?.cancelationDate??n.reported_relationships?.cancelationDate);
  // The NMS example can carry a cancelationDate later than lastUpdated.
  // Only use a cancellation already recorded in the accepted revision.
  const cancelled=n.id&&datedRevision!==null&&cancellation!==null&&cancellation===providerCancellation&&cancellation<=datedRevision&&
   cancellationDates.every(time=>time===cancellation)&&
   (types[0]==='N'||types[0]==='R')&&types.every(type=>type===types[0]);
  const message=types.length>1&&types.every(type=>type==='C')&&
   !representations(n).some(t=>t.type==='ICAO'&&/^[NR]$/.test(icaoFields(t.text)?.kind??''));
  return {revision:datedRevision,cancellation:cancelled?cancellation:null,cancellationMessage:message};
 }
 function sharedTime(group,field){
  const time=group[0][field];
  return group.every(n=>n[field]===time)?time:null;
 }
 function excludedClassification({classification,classifications}){
  // Snapshots can carry a scalar, a list, or both. Exclude only when all
  // supplied classifications are known to be outside the display scope.
  if(classifications!=null&&!Array.isArray(classifications))return false;
  const supplied=[...(classifications??[])];
  if(classification!=null)supplied.push(classification);
  return supplied.length>0&&supplied.every(value=>value==='INTL'||value==='MIL');
 }
 function view(code,inventory=[],now=Date.now(),source=snapshot){
  const groups=new Map(), items=[];
  const retrieved=utc(source?.retrieved_utc);
  let missing=false,nextChange=Infinity;
  for(const n of airportRecords(code,source)){
   if(excludedClassification(n))continue;
   const local=localTexts(n), texts=local.length?local:icaoTexts(n);
   // A provider ID is scoped to this airport and notice number/year. Without
   // identity fields, collapse only identical display and validity evidence.
   const identity=n.id?['id',n.id,n.number,n.year]:n.number&&n.year?['number',n.number,n.year]:
    texts.length?['text',n.number,texts,n.effectiveStart,n.effectiveEnd]:['record',n.key];
   const key=JSON.stringify(identity);
   if(!groups.has(key))groups.set(key,[]);
   groups.get(key).push({...n,...validity(n),...lifecycle(n,retrieved),texts,local:local.length>0});
  }
  for(let group of groups.values()){
   if(group.length>1&&group[0].id&&group.every(n=>n.revision!==null)){
    const latest=Math.max(...group.map(n=>n.revision));
    group=group.filter(n=>n.revision===latest);
   }
   if(group.every(n=>n.cancellationMessage))continue;
   const start=sharedTime(group,'start');
   const end=start===null?null:sharedTime(group,'end');
   const cancellation=sharedTime(group,'cancellation');
   if((end!==null&&end<=now)||(cancellation!==null&&cancellation<=now))continue;
   const future=start!==null&&start>now;
   if(end!==null)nextChange=Math.min(nextChange,end);
   if(cancellation!==null)nextChange=Math.min(nextChange,cancellation);
   if(future)nextChange=Math.min(nextChange,start);
   const selected=group.find(n=>n.local)||group.find(n=>n.texts.length);
   if(!selected){missing=true;continue;}
   const runwayIds=new Set(inventory.length?group.flatMap(n=>[n.text,...representations(n).map(t=>t.text)]
    .flatMap(text=>references(text,inventory).map(ref=>ref.id))):[]);
   items.push({...selected,future,runwayIds});
  }
  return {items,missing,nextChange};
 }
 function verifiedZero(code){const e=snapshot?.airports?.[code];return Boolean(e&&e.notices.length===0&&e.completeness==='VERIFIED'&&e.zero_verified===true&&typeof e.verification_reference==='string'&&e.verification_reference.trim());}
 const incompleteWarning='Incomplete — conflicting FAA record withheld.';
 const missingWarning='NOTAM data incomplete. See FAA NOTAM Search.';
 const incomplete=code=>snapshot?.airports?.[code]?.completeness==='INCOMPLETE';
 function availability(code){const e=snapshot?.airports?.[code];return !e?'Unavailable — no accepted airport snapshot':incomplete(code)?incompleteWarning:view(code).missing?missingWarning:verifiedZero(code)?'Explicitly verified zero airport notices; not an operational status':'Coverage UNKNOWN — snapshot references only';}
 function freshness(retrieved,now){
  const policy=snapshot?.publication,limit=policy?.stale_after_hours;
  if(policy?.freshness_policy!=='AGE_LIMIT'||!Number.isInteger(limit)||!Number.isFinite(retrieved)||retrieved>now)return 'UNKNOWN';
  return now-retrieved>limit*3600000?'STALE':'Within snapshot age limit';
 }
 function summary(code,now=Date.now(),reload='',display=view(code,[],now)){
  const entry=snapshot?.airports?.[code],stamp=Date.parse(snapshot?.retrieved_utc);
  const date=Number.isFinite(stamp)?new Date(stamp).toISOString():null;
  const retrieved=date?date.slice(0,16).replace('T',' ')+' UTC':'Unavailable';
  const short=date?date.slice(11,16).replace(':','')+'Z':'UNAVAILABLE';
  const {items,missing}=display, limited=incomplete(code)||missing;
  const age=freshness(stamp,now);
  const liveEntry=entry&&!snapshot?.synthetic;
  const warnings=liveEntry&&age==='UNKNOWN'?['Freshness UNKNOWN']:[];
  const stale=liveEntry&&age==='STALE'?'<span class="notam-stale">STALE</span> ':'';
  const header=`<span class="notam-title">NOTAM${entry?`<span data-scan-ignore> (${items.length})</span>`:''}</span><span class="notam-meta">${stale}RETRIEVED ${esc(short)}</span>`;
  const metadata=`<div class="notam-metadata"><p>Retrieved: ${esc(retrieved)}</p></div>`;
  return `<section id="coverage-${esc(code)}" class="notam-summary${reload?' has-reload':''}" aria-label="${esc(code)} NOTAM coverage"${limited?` data-scan-incomplete="${esc(code)}"`:''}>${entry?`<details class="airport-notam-list" id="airport-notams-${esc(code)}"><summary id="airport-notam-toggle-${esc(code)}"><span class="notam-heading">${header}</span>${limited?`<span class="notam-warning" data-scan-ignore>${incomplete(code)?incompleteWarning:missingWarning}</span>`:''}${warnings.length?`<span class="notam-warning">${esc(warnings.join(' · '))}</span>`:''}</summary>${metadata}${items.length?list(items):limited?'':verifiedZero(code)?'<p>Verified zero notices in this airport snapshot.</p>':'<p>No notices to show from this airport snapshot.</p>'}</details>`:`<div class="notam-heading">${header}</div><p class="notam-warning">NOTAM DATA UNAVAILABLE</p>`}${reload}${snapshot?.synthetic?'<p class="notam-warning">SYNTHETIC — NO LIVE DATA</p>':''}${error?`<p class="notam-warning" role="status">${esc(error)}</p>${entry?'<p>Showing retained snapshot after reader error.</p>':''}`:''}</section>`;
 }
 const runwayItems=(display,id)=>display.items.filter(n=>n.runwayIds.has(id));
 function cell(code,id,inventory,display=view(code,inventory)){
  const count=runwayItems(display,id).length;
  const withheld=incomplete(code), limited=withheld||display.missing;
  const label=limited&&!count?'NOTAMs':`NOTAMs (${count}${withheld?' shown':''})`;
  const note=withheld?'Incomplete':!snapshot?.airports?.[code]?'Unavailable':verifiedZero(code)?'Verified zero':'';
  return `<td class="unknown"><button id="toggle-${esc(code)}-${esc(id)}" type="button" data-reader-open="${esc(code)}-${esc(id)}" aria-label="${label} for runway ${esc(id)} at ${esc(code)}${limited?', incomplete':''}" aria-describedby="coverage-${esc(code)}" aria-expanded="false" aria-controls="reader-${esc(code)}-${esc(id)}">${label}</button>${note?`<small class="reader-note">${esc(note)}</small>`:''}</td>`;
 }
 function list(items){
  const content=items.map(n=>{
   const future=n.future?`<p class="notam-effective" data-scan-ignore>Effective ${new Date(n.start).toISOString().slice(0,16).replace('T',' ')} UTC</p>`:'';
   return `<article class="reader-notice" data-reader-key="${esc(n.key)}">${future}${n.texts.map(text=>`<p class="reader-raw">${esc(text)}</p>`).join('')}</article>`;
  }).join('');
  return `<div class="notice-list">${content}</div>`;
 }
 function row(code,id,inventory,display=view(code,inventory)){const items=runwayItems(display,id);return `<tr id="reader-${esc(code)}-${esc(id)}" class="notam-detail-row" data-reader-inline hidden><td colspan="4"><section id="scroll-${esc(code)}-${esc(id)}" class="inline-reader" data-reader-scroll tabindex="0" role="region" aria-label="${esc(code)} runway ${esc(id)} source notices" aria-describedby="coverage-${esc(code)}"><div class="reader-scroll-title" data-scan-ignore>${esc(code)} / Runway ${esc(id)} source notices</div>${incomplete(code)?`<p class="notam-warning" data-scan-ignore>${incompleteWarning}</p>`:''}${items.length?list(items):incomplete(code)?'':display.missing?`<p class="notam-warning" data-scan-ignore>${missingWarning}</p>`:`<p>${!snapshot?.airports?.[code]?'NOTAM data unavailable.':verifiedZero(code)?'Verified zero notices in this airport snapshot.':'No literal references in the notices shown.'}</p>`}</section></td></tr>`;}
 function before(){
  if(typeof document==='undefined'||!document.querySelectorAll)return;
  opened.clear();openedAirports.clear();
  document.querySelectorAll('.airport-notam-list[open]').forEach(el=>openedAirports.add(el.id));
  document.querySelectorAll('[data-reader-inline]').forEach(el=>{if(!el.hidden)opened.add(el.id);});
  document.querySelectorAll('[data-reader-scroll]').forEach(el=>{if(!el.closest('[data-reader-inline]')?.hidden)scrollPositions.set(el.id,el.scrollTop);});
  const active=document.activeElement;
  focus=active?.matches?.('[data-reader-scroll]')?{scroll:active.id}:active?.dataset?.readerOpen?{button:active.dataset.readerOpen}:null;
 }
 function after(){
  if(typeof document==='undefined'||!document.querySelectorAll)return;
  openedAirports.forEach(id=>{const details=document.getElementById(id);if(details)details.open=true;});
  document.querySelectorAll('[data-reader-inline]').forEach(el=>{el.hidden=!opened.has(el.id);});
  document.querySelectorAll('[data-reader-scroll]').forEach(el=>{if(!el.closest('[data-reader-inline]')?.hidden)el.scrollTop=scrollPositions.get(el.id)||0;});
  document.querySelectorAll('[data-reader-open]').forEach(b=>{
   const panel=document.getElementById('reader-'+b.dataset.readerOpen);
   const sync=()=>b.setAttribute('aria-expanded',String(Boolean(panel&&!panel.hidden)));
   sync();panel?.addEventListener('scan:reveal',sync);
   b.addEventListener('click',()=>{
   const el=document.getElementById('reader-'+b.dataset.readerOpen);
   if(el){el.hidden=!el.hidden;if(!el.hidden){const region=el.querySelector('[data-reader-scroll]');if(region)region.scrollTop=scrollPositions.get(region.id)||0;}sync();}
  });});
  if(focus){const target=focus.scroll?document.getElementById(focus.scroll):focus.button?[...document.querySelectorAll('[data-reader-open]')].find(el=>el.dataset.readerOpen===focus.button):null;target?.focus({preventScroll:true});}
 }
 function set(data,problem=null){snapshot=data;error=problem;}
 return {references,records,airportRecords,compare,availability,summary,cell,row,localTexts,view,before,after,set};
})();
