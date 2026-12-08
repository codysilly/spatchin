'use strict';
// Pure display helper. The dashboard reads published JSON, never the live AWC API.
export const TafReader=(()=>{
  const HOUR=3600000,STALE_MS=6*HOUR;
  function time(value){
    if(typeof value==='number')return Number.isFinite(value)?value*1000:NaN;
    if(typeof value!=='string'||!value.trim())return NaN;
    let input=value.trim().replace(' ','T');
    if(!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(input))input+='Z';
    return Date.parse(input);
  }
  function esc(value){return String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
  // Display-only layout: FM groups use two spaces; conditional groups use four.
  // Keep PROB30 TEMPO together as one combined group; do not alter rawTAF.
  function formatRaw(raw){
    const lines=[],tokens=raw.trim().split(/\s+/);
    let current=[];
    for(const token of tokens){
      const boundary=/^(?:FM\d{6}|BECMG|BCMG|TEMPO|PROB(?:\d{2})?)$/.test(token);
      const combined=token==='TEMPO'&&current.length===1&&/^PROB\d{2}$/.test(current[0]);
      if(boundary&&current.length&&!combined){
        lines.push(current.join(' '));
        current=[];
      }
      current.push(token);
    }
    if(current.length)lines.push(current.join(' '));
    return lines.map((line,index)=>index?(/^FM\d{6}\b/.test(line)?'  ':'    ')+line:line).join('\n');
  }
  function valid(report,station,now=Date.now()){
    if(!station||!report||report.icaoId!==station||typeof report.rawTAF!=='string'||!report.rawTAF.trim())return false;
    const issued=time(report.issueTime),from=time(report.validTimeFrom),to=time(report.validTimeTo);
    return [issued,from,to].every(Number.isFinite)&&issued<=now+300000&&issued<=to&&to>from&&to-from<=72*HOUR;
  }
  function render({code,station,report,feedError=false,now=Date.now(),reload=''}){
    const source=label=>station?`<a class="report-source" href="https://aviationweather.gov/data/taf/?ids=${encodeURIComponent(station)}&amp;metar=0&amp;taf=1" target="_blank" rel="noopener noreferrer" aria-label="TAF source for ${esc(code)} (${esc(station)}), opens in a new tab">${esc(label)}</a>`:esc(label);
    const usable=valid(report,station,now);
    let content;
    if(!usable){
      content=`<div class="taf-status taf-unavailable">${source('TAF UNAVAILABLE')}</div><div>${station?'No verified published forecast.':'Station mapping not verified.'}</div>`;
    }else{
      const issued=time(report.issueTime),to=time(report.validTimeTo);
      // NWSI 10-813 section 4.10: a TAF is valid on issuance.
      // The coded period start still bounds forecast wind calculations.
      const state=now>=to?'NO LONGER VALID':now-issued>STALE_MS||now<issued-300000?'TAF STALE':'TAF CURRENT';
      const statusClass=state==='NO LONGER VALID'?' taf-expired':'';
      const formatted=formatRaw(report.rawTAF);
      const prefix=/^[A-Z]{4}$/.test(station)?formatted.match(new RegExp('^(TAF(?:\\s+(?:AMD|COR))?\\s+'+station+'|'+station+')(?=\\s|$)')):null;
      const modifier=prefix?.[0].split(/\s+/).find(token=>token==='AMD'||token==='COR');
      const raw=prefix?source('TAF')+(modifier?' '+esc(modifier):'')+esc(formatted.slice(prefix[0].length)):esc(formatted);
      // Keep the report text stream intact for SCAN and copying; each group owns its wrap.
      const groups=raw.split('\n').map((line,index)=>`<span class="taf-group${index?' taf-change'+(line.startsWith('    ')?' taf-conditional':''):''}">${line}</span>`).join('\n');
      const status=state==='TAF CURRENT'?'':`<div class="taf-status${statusClass}">${state}</div>`;
      content=`${status}<pre class="taf-raw" data-scan-flow>${groups}</pre>${feedError?'<div class="taf-retained">Snapshot refresh failed; retained previous TAF.</div>':''}${prefix?'':`<div class="report-fallback">${source('TAF source')}</div>`}`;
    }
    return `<section class="taf" aria-label="${esc(code)} TAF"><div class="taf-copy">${reload}${content}</div></section>`;
  }
  return {valid,render,time,formatRaw,STALE_MS};
})();
