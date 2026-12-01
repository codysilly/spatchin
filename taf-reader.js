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
  // Display-only layout: each change group starts on its own indented line.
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
    return lines.map((line,index)=>index?'  '+line:line).join('\n');
  }
  function valid(report,station,now=Date.now()){
    if(!station||!report||report.icaoId!==station||typeof report.rawTAF!=='string'||!report.rawTAF.trim())return false;
    const issued=time(report.issueTime),from=time(report.validTimeFrom),to=time(report.validTimeTo);
    return [issued,from,to].every(value=>Number.isFinite(new Date(value).getTime()))&&issued<=now+300000&&issued<=to&&to>from&&to-from<=72*HOUR;
  }
  // A routine early issue is valid on issuance (NWSI 10-813 section 4.10).
  // Earlier text is reference only; the encoded period controls this display.
  function showPrevious(report,previous,station,now=Date.now()){
    if(!valid(report,station,now)||!valid(previous,station,now)||!/^[A-Z]{4}$/.test(station))return false;
    const routine=new RegExp('^(?:TAF\\s+)?'+station+'\\s+\\d{6}Z\\s+\\d{4}/\\d{4}(?:\\s|$)');
    const canceled=/\b(?:CNL|NIL)\b/;
    return routine.test(report.rawTAF.trim())&&!canceled.test(report.rawTAF)&&!canceled.test(previous.rawTAF)&&
      time(previous.issueTime)<time(report.issueTime)&&time(report.issueTime)<=now&&now<time(report.validTimeFrom)&&
      time(previous.validTimeFrom)<time(report.validTimeFrom)&&time(previous.validTimeFrom)<=now&&now<time(previous.validTimeTo);
  }
  function render({code,station,report,previousReport,feedError=false,now=Date.now(),reload=''}){
    const source=label=>station?`<a class="report-source" href="https://aviationweather.gov/data/taf/?ids=${encodeURIComponent(station)}&amp;metar=0&amp;taf=1" target="_blank" rel="noopener noreferrer" aria-label="TAF source for ${esc(code)} (${esc(station)}), opens in a new tab">${esc(label)}</a>`:esc(label);
    const usable=valid(report,station,now);
    let content;
    if(!usable){
      content=`<div class="taf-status taf-unavailable">${source('TAF UNAVAILABLE')}</div><div>${station?'No verified published forecast.':'Station mapping not verified.'}</div>`;
    }else{
      const issued=time(report.issueTime),from=time(report.validTimeFrom),to=time(report.validTimeTo);
      const stale=now-issued>STALE_MS||now<issued-300000;
      const starts=new Date(from).toISOString().slice(11,16).replace(':','')+'Z';
      const state=now>=to?'NO LONGER VALID':now<from?'TAF PERIOD STARTS '+starts+(stale?' · TAF STALE':''):stale?'TAF STALE':'TAF CURRENT';
      const statusClass=state==='NO LONGER VALID'?' taf-expired':'';
      const rawMarkup=item=>{
        const formatted=formatRaw(item.rawTAF);
        const prefix=/^[A-Z]{4}$/.test(station)?formatted.match(new RegExp('^(TAF(?:\\s+(?:AMD|COR))?\\s+'+station+'|'+station+')(?=\\s|$)')):null;
        const modifier=prefix?.[0].split(/\s+/).find(token=>token==='AMD'||token==='COR');
        const raw=prefix?source('TAF')+(modifier?' '+esc(modifier):'')+esc(formatted.slice(prefix[0].length)):esc(formatted);
        return `<pre class="taf-raw" data-scan-flow>${raw}</pre>${prefix?'':`<div class="report-fallback">${source('TAF source')}</div>`}`;
      };
      const status=state==='TAF CURRENT'?'':`<div class="taf-status${statusClass}">${state}</div>`;
      const prior=showPrevious(report,previousReport,station,now)?
        `<div class="taf-status">PREVIOUS TAF · REFERENCE ONLY${now-time(previousReport.issueTime)>STALE_MS?' · TAF STALE':''}</div>${rawMarkup(previousReport)}`:'';
      content=prior+status+rawMarkup(report)+(feedError?'<div class="taf-retained">Snapshot refresh failed; retained previous TAF.</div>':'');
    }
    return `<section class="taf" aria-label="${esc(code)} TAF"><div class="taf-copy">${reload}${content}</div></section>`;
  }
  return {valid,render,time,formatRaw,showPrevious,STALE_MS};
})();
