'use strict';

// Synthetic text and identities. Only the regression numbers and UTC
// expiration boundaries correspond to the reported MSN and FNT cases.
const local=text=>({type:'LOCAL_FORMAT',field:'simpleText',text});
const icao=(number,code,body,kind='N')=>({
 type:'ICAO',field:'formattedText',
 text:`${number} NOTAM${kind}${kind==='N'?'':' A0001/26'}\r\nQ) KZAU/QXXXX/IV/NBO/A/000/999/0000N00000W005\r\nA) ${code}\r\nB) 2611280000${kind==='C'?'':'\r\nC) 2612310000'}\r\nE) ${body}`
});

const msnEnd='2026-11-29T09:38:00Z', fntEnd='2026-11-30T15:48:00Z';
const fixed=(id,number,start,end)=>({
 id,number,year:'2026',type:'N',effectiveStart:start,effectiveEnd:end,
 provider_lifecycle:{type:'N',cancelationDate:'2026-11-28T10:00:00Z'},
 formatted_texts:[local(`SYNTHETIC RWY 18 ${number}`)]
});

function displaySnapshot(){
 const icaoOnly={
  id:'synthetic-icao',number:'A0002/26',year:'2026',effectiveStart:'202611280000',effectiveEnd:'202612310000EST',
  formatted_texts:[local(' '),icao('A0002/26','KFNT','SYNTHETIC RWY 18 FALLBACK_TOKEN')]
 };
 return {
  retrieved_utc:'2026-11-28T10:00:00Z',
  publication:{freshness_policy:'AGE_LIMIT',stale_after_hours:2},
  airports:{
   KMSN:{completeness:'UNKNOWN',notices:[
    fixed('synthetic-msn','11/138','2026-11-28T09:38:00Z',msnEnd)
   ]},
   KFNT:{completeness:'UNKNOWN',notices:[
    fixed('synthetic-fnt','11/144','2026-11-29T15:48:00Z',fntEnd),
    icaoOnly,structuredClone(icaoOnly),
    {id:'synthetic-missing',text:'RWY 18 HIDDEN_CONDITION',formatted_texts:[local(''),{type:'OTHER:ICAO',field:'formattedText',text:''}]},
    {id:'synthetic-resume',effectiveStart:'202611300000',effectiveEnd:'202611301549',
     formatted_texts:[local('SYNTHETIC RWY 18 RESUME_TOKEN')]},
    {id:'synthetic-future',effectiveStart:'202612010000',effectiveEnd:'PERM',
     formatted_texts:[local('SYNTHETIC AIRPORT FUTURE_TOKEN')]}
   ]}
  }
 };
}

module.exports={local,icao,msnEnd,fntEnd,displaySnapshot};
