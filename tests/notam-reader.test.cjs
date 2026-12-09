const {test}=require('node:test');
const assert=require('node:assert/strict');
const reader=require('../notam-reader.js').NotamReader;
const snapshots=require('../notam-snapshots.js').NotamSnapshots;
const {local,icao,msnEnd,fntEnd,displaySnapshot}=require('./fixtures/notam-display.cjs');
const render=(code,inventory)=>reader.summary(code)+reader.row(code,inventory[0]||'09',inventory);
test('explicit text references retain exact offsets and never infer reciprocals',()=>{
 const text='🙂 RWY 18L and 36R; TWY A near RWY 9.';
 const refs=reader.references(text,['18L','36R','09','27']);
 assert.deepEqual(refs.map(r=>r.id),['18L','36R','09']);
 for(const ref of refs)assert.equal(text.slice(ref.start,ref.end),ref.raw);
 assert.deepEqual(reader.references('RWY 18L',['18L','36R']).map(r=>r.id),['18L']);
 assert.deepEqual(reader.references('18L lights; RWY 99; RWY 18LX; RWY 018L',['18L']),[]);
});
test('duplicates, raw times, missing text, explicit scope and unmatched notices are retained',()=>{
 reader.set({retrieved_utc:'old raw retrieval',airports:{KMEM:{notices:[{id:'same',text:'RWY 18L',effectiveEnd:'PERM'},{id:'same',text:'General report'},{id:'wide',text:'Airport report',scope:'airport-wide'},{id:'missing'}]}}});
 const records=reader.records('KMEM',['18L','36R']);assert.equal(records.length,4);assert.notEqual(records[0].key,records[1].key);
 assert.equal(reader.airportRecords('KMEM').length,4);
 const html=render('KMEM',['18L','36R']);
 assert.equal(records.find(n=>n.effectiveEnd).effectiveEnd,'PERM');assert.match(html,/NOTAM data incomplete/);assert.doesNotMatch(html,/class="reader-notice"|class="local-unavailable"/);assert.match(html,/<span class="notam-title">NOTAM<span data-scan-ignore> \(0\)/);assert.match(html,/Retrieved: Unavailable/);assert.doesNotMatch(html,/Completeness:|Historical snapshot/);
 assert.equal(records.filter(n=>!n.references.length&&n.scope!=='airport-wide').length,2);assert.equal(records.filter(n=>n.scope==='airport-wide').length,1);assert.doesNotMatch(html,/Unmatched \/ scope|airport-wide/);assert.doesNotMatch(html,/All airport snapshot notices|Literal matches/);
 assert.match(reader.cell('KMEM','36R',['18L','36R']),/incomplete/i);
});
test('source strings are escaped; unavailable and retained-error states are explicit',()=>{
 reader.set({airports:{KMEM:{notices:[{text:'RWY 18L <img src=x onerror=alert(1)>',source:'<script>',formatted_texts:[{type:'LOCAL_FORMAT',text:'RWY 18L <img src=x onerror=alert(1)>'}]}]}}},'Refresh failed');
 const html=render('KMEM',['18L']);assert.ok(!html.includes('<img'));assert.match(html,/&lt;img/);assert.match(html,/retained snapshot/);
 reader.set(null);assert.match(render('KMEM',[]),/NOTAM data unavailable/i);
});

// Documentation-derived grammar; not a captured live NOTAM.
test('prefix runway-end references require a complete designation and exact RWY END context',()=>{
 const text='🙂 27 RWY END ID LGT U/S; RWY 09';
 const refs=reader.references(text,['09','27']);
 assert.deepEqual(refs.map(r=>r.id),['27','09']);
 for(const r of refs)assert.equal(text.slice(r.start,r.end),r.raw);
 for(const text of ['127 RWY END','027 RWY END','27X RWY END','27 lights near RWY','27 RWY ENDING','9 aircraft RWY END'])assert.deepEqual(reader.references(text,['09','27']),[]);
 assert.deepEqual(reader.references('27 RWY END',['09']),[]);
});
test('formatted representations are escaped, indexed distinctly and never replace missing condition text',()=>{
 reader.set({airports:{KCLT:{notices:[{text:null,formatted_texts:[{type:'LOCAL_FORMAT',field:'simpleText',text:'RWY 27 <script>'}],warnings:['Condition text missing']}]}}});
 const n=reader.records('KCLT',['09','27'])[0];
 assert.equal(n.references[0].representation,'formatted_texts[0].text');
 assert.equal(n.formatted_texts[0].text.slice(n.references[0].start,n.references[0].end),'27');
 const html=render('KCLT',['27','09']);
 assert.match(html,/RWY 27 &lt;script&gt;/);assert.doesNotMatch(html,/Original text unavailable|Condition text missing|reference evidence/);assert.deepEqual(n.warnings,['Condition text missing']);
 assert.ok(!html.includes('<script>'));assert.match(html,/&lt;script&gt;/);
 assert.match(reader.cell('KCLT','27',['09','27']),/NOTAMs \(1\)/);
});

test('collection warning metadata is not displayed; reload failures remain visible',()=>{
 const warning='Fixed snapshot <unsafe>; complete airport coverage unknown; no automatic updates.';
 reader.set({retrieved_utc:'2020-01-01T00:00:00Z',airports:{KMEM:{warning,completeness:'UNKNOWN',notices:[{text:'RWY 18L SYNTHETIC'}]}}},'Reload <failed>');
 const html=render('KMEM',['18L']);
 assert.doesNotMatch(html,/Fixed snapshot|complete airport coverage unknown|no automatic updates/);
 assert.match(html,/Reload &lt;failed&gt;/);
 assert.ok(!html.includes('<unsafe>')&&!html.includes('<failed>'));
 assert.match(html,/Showing retained snapshot after reader error/);
 reader.set(null,'Reload failed');
 const missing=render('KMEM',[]);
 assert.match(missing,/NOTAM data unavailable/i);
 assert.match(missing,/Reload failed/);
});

test('loader failure and recovery preserve collection warning and original snapshot',async()=>{
 const warning='Fixed snapshot; UNKNOWN coverage; no automatic updates.';
 const data={retrieved_utc:'2020-01-01T00:00:00Z',airports:{KMEM:{warning,completeness:'UNKNOWN',notices:[{text:'SYNTHETIC RWY 18L\r\nunchanged'}]}}};
 let failed=false;const states=[];
 const loader=snapshots.create({baseURL:'https://snapshot.invalid/',fetchFn:async()=>({ok:!failed,status:failed?503:200,json:async()=>data}),onChange:state=>{
  reader.set(state.snapshot,state.error);states.push({state,html:render('KMEM',['18L'])});
 }});
 await loader.refresh();failed=true;await loader.refresh();failed=false;await loader.refresh();
 const loaded=states.filter(s=>s.state.snapshot);
 for(const {state,html} of loaded){
  assert.equal(state.snapshot,data);
  assert.ok(!html.includes(warning));
  assert.equal(state.snapshot.airports.KMEM.notices[0].text,'SYNTHETIC RWY 18L\r\nunchanged');
 }
 assert.ok(loaded.some(({html})=>!html.includes(warning)&&html.includes('HTTP 503')&&html.includes('Showing retained snapshot')));
 assert.ok(!states.at(-1).html.includes('HTTP 503'));
 assert.ok(!states.at(-1).html.includes('Showing retained snapshot'));
});

test('omit unverifiable text from display counts while retaining the original records',()=>{
 reader.set({retrieved_utc:'2026-11-27T22:44:00Z',airports:{KMEM:{completeness:'UNKNOWN',notices:[
  {text:'RWY 18L',formatted_texts:[{type:'ICAO',text:'RWY 18L HIDDEN'}]},
  {text:'RWY 18L',formatted_texts:[{type:'LOCAL_FORMAT',text:'RWY 18L LOCAL'}]},
  {text:'RWY 18L',formatted_texts:[]},
  {text:'RWY 18L',formatted_texts:[{type:'OTHER:ICAO',text:''}]},
  {text:'RWY 18L',formatted_texts:[{type:'LOCAL_FORMAT',text:'  '}]},
  {text:'RWY 18L'}
 ]}}});
 const html=reader.summary('KMEM');
 assert.match(html,/RETRIEVED 2244Z/);
 assert.match(html,/RWY 18L LOCAL/);
 assert.doesNotMatch(html,/HIDDEN|All airport snapshot notices/);
 assert.equal((html.match(/class="notam-format-note"/g)||[]).length,0);
 assert.doesNotMatch(html,/lack displayable LOCAL_FORMAT text|Counts include these notices|Source:|Freshness:|snapshot references only/);
 assert.equal((html.match(/class="reader-notice"/g)||[]).length,1);
 assert.doesNotMatch(html,/local-unavailable|LOCAL_FORMAT text unavailable/);
 const row=reader.row('KMEM','18L',['18L']);
 assert.doesNotMatch(row,/lack displayable LOCAL_FORMAT text|Counts include these notices/);
 assert.equal((row.match(/class="reader-notice"/g)||[]).length,1);
 assert.match(html,/NOTAM data incomplete/);
 assert.equal(reader.records('KMEM',['18L']).length,6);
 assert.match(reader.cell('KMEM','18L',['18L']),/NOTAMs \(1\)/);
 assert.doesNotMatch(reader.cell('KMEM','18L',['18L']),/Literal matches/);
});

test('NOTAM header displays only an over-two-hour stale tag beside retrieval time',()=>{
 const stamp=Date.parse('2026-11-29T02:06:00Z');
 const snapshot={retrieved_utc:'2026-11-29T02:06:00Z',publication:{freshness_policy:'AGE_LIMIT',stale_after_hours:2},airports:{KMEM:{completeness:'UNKNOWN',notices:[]}}};
 reader.set(snapshot);
 const summary=now=>reader.summary('KMEM',now);
 for(const now of [stamp,stamp+3600000,stamp+7200000]){
  const html=summary(now),header=html.match(/<summary[^>]*>(.*?)<\/summary>/)[1];
  assert.match(header,/RETRIEVED 0206Z/);
  assert.doesNotMatch(header,/STALE|Coverage UNKNOWN|CURRENT|ACQUISITION INTERRUPTED|notam-warning/);
  assert.doesNotMatch(html,/Coverage UNKNOWN|class="collection-warning"/);
 }
 const stale=summary(stamp+7200001),header=stale.match(/<summary[^>]*>(.*?)<\/summary>/)[1];
 assert.match(header,/<span class="notam-meta"><span class="notam-stale">STALE<\/span> RETRIEVED 0206Z<\/span>/);
 assert.doesNotMatch(header,/Coverage UNKNOWN|notam-warning|CURRENT|ACQUISITION INTERRUPTED/);
 assert.doesNotMatch(stale,/Coverage UNKNOWN|class="collection-warning"/);
 assert.match(summary(stamp-1),/Freshness UNKNOWN/);
 reader.set({...snapshot,retrieved_utc:'invalid'});
 assert.match(summary(stamp),/Freshness UNKNOWN/);
 assert.doesNotMatch(summary(stamp),/class="notam-stale"/);
 reader.set({...snapshot,synthetic:true});
 assert.doesNotMatch(summary(stamp+7200001),/class="notam-stale"/);
 reader.set(snapshot,'Refresh failed');
 assert.match(summary(stamp+7200001),/Showing retained snapshot/);
 assert.match(summary(stamp+7200001),/class="notam-stale"/);
 });

test('MSN 11/138 and FNT 11/144 cross their exact UTC boundaries even in a stale retained snapshot',()=>{
 const snapshot=displaySnapshot(),original=structuredClone(snapshot), inventory=['18','36'];
 reader.set(snapshot,'Refresh failed');
 for(const [code,number,end] of [['KMSN','11/138',msnEnd],['KFNT','11/144',fntEnd]]){
  const expiration=Date.parse(end);
  for(const [now,visible] of [[expiration-1,true],[expiration,false],[expiration+1,false],[Date.parse('2026-12-01T04:48:00Z'),false]]){
   const view=reader.view(code,inventory,now);
   assert.equal(reader.summary(code,now,'',view).includes(number),visible);
   assert.equal(reader.row(code,'18',inventory,view).includes(number),visible);
   assert.ok(!reader.row(code,'36',inventory,view).includes(number));
   assert.match(reader.summary(code,now),/STALE.*RETRIEVED/);
  }
 }
 assert.deepEqual(snapshot,original);
});

test('future, estimated, permanent, conflicting, and ambiguous validity are preserved',()=>{
 const start='202611280000', end='202611290000';
 const cases=[
  {id:'future',effectiveStart:'202612010000',effectiveEnd:'202612020000'},
  {id:'est',effectiveEnd:end+'EST'}, {id:'perm',effectiveEnd:'PERM'},
  {id:'missing',effectiveEnd:null}, {id:'invalid',effectiveEnd:'2026-02-30T00:00:00Z'},
  {id:'timezone',effectiveEnd:'2026-11-29T00:00:00'},
  {id:'reversed',effectiveEnd:'202611270000'}, {id:'missing start',effectiveStart:null},
  {id:'raw EST overrides incongruent fixed metadata',formatted_texts:[local('SYNTHETIC RWY 18 2611280000-2611290000EST')]},
  {id:'ICAO discrepancy',formatted_texts:[local('SYNTHETIC RWY 18'),icao('A0003/26','KFNT','SYNTHETIC')]},
  {id:'cancel',type:'C'}, {id:'replace',provider_lifecycle:{type:'R'}},
  {id:'duplicate conflict',effectiveEnd:end},{id:'duplicate conflict',effectiveEnd:'202612310000'},
  {id:'compact fixed'}
 ];
 const notices=cases.map(n=>({effectiveStart:start,effectiveEnd:end,formatted_texts:[local('SYNTHETIC RWY 18')],...n}));
 reader.set({airports:{KFNT:{notices}}});
 const now=Date.parse('2026-11-30T00:00:00Z'), view=reader.view('KFNT',['18'],now);
 assert.deepEqual(view.items.map(n=>n.id),[...new Set(cases.slice(0,-1).map(n=>n.id))].sort((a,b)=>reader.compare({id:a},{id:b})));
 assert.equal(view.items.filter(n=>n.future).length,1);
 assert.match(reader.row('KFNT','18',['18'],view),/Effective 2026-12-01 00:00 UTC/);
 assert.doesNotMatch(reader.summary('KFNT',Date.parse('2026-12-01T00:00:00Z')),/Effective 2026-12-01/);
});

test('fallback text stays verbatim, duplicate notices count once and missing differs from verified zero',()=>{
 const snapshot=displaySnapshot();
 const duplicate=snapshot.airports.KFNT.notices[2];
 duplicate.formatted_texts.push(local('SYNTHETIC RWY 18 PREFERRED'),local('SYNTHETIC RWY 18 PREFERRED'));
 const cancellation=icao('A0004/26','KFNT','SYNTHETIC AIRPORT CANCELLATION','C');
 snapshot.airports.KFNT.notices.push({formatted_texts:[cancellation]});
 reader.set(snapshot);
 const now=Date.parse(fntEnd), view=reader.view('KFNT',['18','36'],now);
 assert.equal(view.items.length,4);
 assert.match(reader.summary('KFNT',now,'',view),/class="notam-title">NOTAM<span data-scan-ignore> \(4\)/);
 assert.match(reader.cell('KFNT','18',['18','36'],view),/NOTAMs \(2\)/);
 const row=reader.row('KFNT','18',['18','36'],view);
 assert.equal((row.match(/PREFERRED/g)||[]).length,1);
 assert.doesNotMatch(row,/FALLBACK_TOKEN|HIDDEN_CONDITION|LOCAL_FORMAT/);
 assert.equal(view.items.find(n=>n.texts.includes(cancellation.text)).texts[0],cancellation.text);
 assert.match(reader.summary('KFNT',now),/NOTAM data incomplete/);
 reader.set({airports:{KFNT:{notices:[{formatted_texts:[{...cancellation,field:'simpleText'}]}]}}});
 assert.match(reader.summary('KFNT',now),/class="notam-title">NOTAM<span data-scan-ignore> \(0\)/);
 assert.match(reader.summary('KFNT',now),/NOTAM data incomplete/);
 assert.doesNotMatch(reader.summary('KFNT',now),/Verified zero|No notices to show|CANCELLATION/);
 reader.set({airports:{KFNT:{notices:[],completeness:'VERIFIED',zero_verified:true,verification_reference:'SYNTHETIC'}}});
 assert.match(reader.summary('KFNT',now),/Verified zero notices/);
 assert.doesNotMatch(reader.summary('KFNT',now),/NOTAM data incomplete/);
});

test('classification gates grouping, expiration, text, runway references and missing-text status',()=>{
 const now=Date.parse('2026-12-06T19:53:00Z'), runwayIds=['18','36'];
 const described=(id,fields,text)=>({id,...fields,formatted_texts:[local(text)]});
 const dates={effectiveStart:'202612060000',effectiveEnd:'202612060700'};
 const notices=[
  described('joint',{classifications:['MIL']},'SYNTHETIC RWY 36 EXCLUDED PREFERRED TEXT'),
  described('joint',{classification:'DOM'},'SYNTHETIC RWY 18 DOM_TEXT'),
  described('mixed',{classification:'INTL',classifications:['MIL','FDC']},'SYNTHETIC RWY 18 FDC_TEXT'),
  described('unknown',{classification:'INTL',classifications:['UNRECOGNIZED']},'SYNTHETIC RWY 18 UNKNOWN_TEXT'),
  described('unclassified',{classifications:[]},'SYNTHETIC RWY 18 UNCLASSIFIED_TEXT'),
  described('invalid',{classification:'MIL',classifications:'INTL'},'SYNTHETIC RWY 18 AMBIGUOUS_TEXT'),
  described('expired',{classification:'DOM',...dates},'SYNTHETIC RWY 18 EXPIRED_TEXT'),
  described('expired',{classification:'MIL',...dates,effectiveEnd:'202612070000'},'SYNTHETIC RWY 36 EXCLUDED_TIME'),
  {id:'missing-excluded',classification:'INTL',classifications:['INTL','MIL'],formatted_texts:[local(' ')]},
  {id:'missing-military',classification:'MIL'}
 ];
 const snapshot={retrieved_utc:'2026-12-06T15:00:00Z',publication:{freshness_policy:'AGE_LIMIT',stale_after_hours:2},
  airports:{KFNT:{notices},KLIT:{notices:[notices.at(-1)],completeness:'INCOMPLETE'}}};
 const original=structuredClone(snapshot);
 reader.set(snapshot);
 const view=reader.view('KFNT',runwayIds,now);
 assert.deepEqual(view.items.map(n=>n.id),['invalid','joint','mixed','unclassified','unknown']);
 assert.equal(view.nextChange,Infinity);
 assert.equal(view.missing,false);
 assert.match(reader.summary('KFNT',now,'',view),/class="notam-title">NOTAM<span data-scan-ignore> \(5\)/);
 assert.match(reader.summary('KFNT',now,'',view),/STALE/);
 assert.match(reader.cell('KFNT','18',runwayIds,view),/NOTAMs \(5\)/);
 assert.match(reader.cell('KFNT','36',runwayIds,view),/NOTAMs \(0\)/);
 assert.doesNotMatch(reader.row('KFNT','18',runwayIds,view)+reader.row('KFNT','36',runwayIds,view),/EXCLUDED|EXPIRED|NOTAM data incomplete/);
 assert.match(reader.summary('KLIT',now),/conflicting FAA record withheld/);
 assert.match(reader.summary('KMSN',now),/NOTAM DATA UNAVAILABLE/);
 assert.deepEqual(snapshot,original);
});

test('verified cancellations leave current airport and runway lists while source records survive',()=>{
 const cancellation='2026-12-08T07:44:00.000Z';
 const retrieved='2026-12-08T13:52:25.239961Z';
 const raw=local('SYNTHETIC RWY 10R KPIT_CANCELLED 2612080436-2612091500');
 const record={
  id:'synthetic-kpit',number:'12/075',year:'2026',classification:'DOM',type:'N',
  effectiveStart:'2026-12-08T04:36:00Z',effectiveEnd:'2026-12-09T15:00:00Z',
  lastUpdated:'2026-12-08T07:45:00Z',cancelationDate:cancellation,
  provider_lifecycle:{type:'N',cancelationDate:cancellation},formatted_texts:[raw]
 };
 const notices=[
  record,
  {...record,id:'cancelled before start',effectiveStart:'2026-12-09T00:00:00Z',
   formatted_texts:[local('SYNTHETIC RWY 10R CANCELLED_BEFORE_START')]},
  {...record,id:'future estimate',lastUpdated:'2026-12-08T07:43:00Z',
   formatted_texts:[local('SYNTHETIC RWY 10R CANCELLATION_AFTER_REVISION')]},
  {...record,id:'conflicting date',provider_lifecycle:{type:'N',cancelationDate:'2026-12-08T08:04:00Z'},
   formatted_texts:[local('SYNTHETIC RWY 10R CONFLICTING_DATE')]},
  {...record,id:'malformed date',cancelationDate:'2026-02-30T07:44:00Z',
   provider_lifecycle:{type:'N',cancelationDate:'2026-02-30T07:44:00Z'},
   formatted_texts:[local('SYNTHETIC RWY 10R MALFORMED_DATE')]},
  {...record,id:'cancel message',type:'C',provider_lifecycle:{type:'C'},cancelationDate:undefined,
   formatted_texts:[local('SYNTHETIC RWY 10R CANCELLATION_MESSAGE')]},
  {...record,id:'missing revision time',lastUpdated:undefined,
   formatted_texts:[local('SYNTHETIC RWY 10R MISSING_REVISION')]}
 ];
 const source={retrieved_utc:retrieved,airports:{KPIT:{notices}}};
 reader.set(source);
 const boundary=Date.parse(cancellation);
 assert.ok(reader.view('KPIT',['10R'],boundary-1).items.some(n=>n.id===record.id));
 const view=reader.view('KPIT',['10R'],boundary);
 assert.deepEqual(view.items.map(n=>n.id),['future estimate','conflicting date','malformed date','missing revision time']);
 const html=reader.summary('KPIT',boundary,'',view)+reader.row('KPIT','10R',['10R'],view);
 assert.doesNotMatch(html,/KPIT_CANCELLED|CANCELLED_BEFORE_START|CANCELLATION_MESSAGE/);
 assert.equal(reader.airportRecords('KPIT').length,7);
 assert.equal(notices[0].formatted_texts[0],raw);
});

test('replacement validity, scoped estimates, permanent notices and revision order use their own evidence',()=>{
 const start='2026-12-08T04:00:00Z',end='2026-12-08T08:00:00Z';
 const lastUpdated='2026-12-08T04:30:00Z';
 const common={number:'12/081',year:'2026',effectiveStart:start,effectiveEnd:end,lastUpdated};
 const compact={type:'ICAO',field:'formattedText',
  text:'A0002/26 NOTAMR A0001/26  Q) KZOB/QXXXX/IV/NBO/A/000/999/00000N00000W005  A) KPIT  B) 2612080400  C) 2612080800  E) SYNTHETIC RWY 10R'};
 const estimate=local('SYNTHETIC RWY 10R 2612080400-2612080800EST');
 const old={...common,id:'revision',lastUpdated:'2026-12-08T04:15:00Z',formatted_texts:[local('SYNTHETIC OLD_REVISION')]};
 const newRevision={...common,id:'revision',effectiveEnd:'PERM',formatted_texts:[local('SYNTHETIC NEW_REVISION')]};
 const notices=[
  {...common,id:'replacement',type:'R',formatted_texts:[compact]},
  {...common,id:'unlinked predecessor',number:'A0001/26',effectiveEnd:'PERM',formatted_texts:[local('SYNTHETIC PREDECESSOR')]},
  {...common,id:'unknown estimate',formatted_texts:[estimate]},
  {...common,id:'domestic estimate',classification:'DOM',formatted_texts:[estimate]},
  {...common,id:'permanent',classification:'DOM',formatted_texts:[local('SYNTHETIC RWY 10R 2612080400-PERM')]},
  {...common,id:'conflicting revision',formatted_texts:[local('SYNTHETIC RWY 10R')]},
  {...common,id:'conflicting revision',effectiveEnd:'PERM',formatted_texts:[local('SYNTHETIC RWY 10R PERM')]},
  newRevision,old
 ];
 const source={retrieved_utc:'2026-12-08T09:00:00Z',airports:{KPIT:{notices}}};
 const ids=time=>reader.view('KPIT',['10R'],time,source).items.map(n=>n.id);
 const boundary=Date.parse(end);
 assert.ok(ids(boundary-1).includes('replacement'));
 assert.ok(ids(boundary-1).includes('domestic estimate'));
 assert.deepEqual(new Set(ids(boundary)),new Set(['unlinked predecessor','unknown estimate','permanent','conflicting revision','revision']));
 reader.set(source);
 assert.match(reader.summary('KPIT',boundary),/NEW_REVISION/);
 assert.doesNotMatch(reader.summary('KPIT',boundary),/OLD_REVISION/);
});

test('corroborated fixed NOTAMR validity expires at its own UTC end, not a predecessor end',()=>{
 const start='2026-12-06T04:30:00Z',end='2026-12-06T11:30:00Z', inventory=['08L','26R'];
 const fields='Q) SYNTHETIC  A) KATL  B) 2612060430  C) 2612061130  E) SYNTHETIC RWY 08L/26R';
 const notice={id:'synthetic-replacement',number:'SYN-R',type:'N',classification:'DOM',
  provider_lifecycle:{type:'N'},effectiveStart:start,effectiveEnd:end,
  formatted_texts:[local('SYNTHETIC RWY 08L/26R 2612060430-2612061130'),
   {type:'ICAO',field:'formattedText',text:'12/001 NOTAMR  '+fields}]};
 const multiline={...notice,id:'multiline',number:'SYN-M',formatted_texts:[notice.formatted_texts[0],
  {...notice.formatted_texts[1],text:'12/002 NOTAMR A0001/26\r\n'+fields.replace(/  (?=[QABCE]\))/g,'\r\n')}]};
 const conflicting={...notice,id:'conflict',number:'SYN-X',formatted_texts:[notice.formatted_texts[0],
  {...notice.formatted_texts[1],text:notice.formatted_texts[1].text.replace('C) 2612061130','C) 2612061230')}]};
 const estimated={...notice,id:'estimated',number:'SYN-E',formatted_texts:[local('SYNTHETIC RWY 08L/26R 2612060430-2612061130EST'),notice.formatted_texts[1]]};
 const missing={...notice,id:'missing-icao-end',number:'SYN-MISSING',formatted_texts:[notice.formatted_texts[0],
  {...notice.formatted_texts[1],text:notice.formatted_texts[1].text.replace('  C) 2612061130','')}]};
 const snapshot={airports:{KATL:{notices:[notice,multiline,conflicting,estimated,missing]}}};
 const original=structuredClone(snapshot);reader.set(snapshot,'Refresh failed');
 const expiry=Date.parse(end);
 const before=reader.view('KATL',inventory,expiry-1);
 assert.equal(before.items.length,5);assert.equal(before.nextChange,expiry);
 for(const now of [expiry,expiry+1]){
  const view=reader.view('KATL',inventory,now);
  assert.deepEqual(view.items.map(n=>n.id).sort(),['conflict','estimated','missing-icao-end']);
  assert.match(reader.cell('KATL','26R',inventory,view),/NOTAMs \(3\)/);
  assert.match(reader.summary('KATL',now,'',view),/NOTAM<span data-scan-ignore> \(3\)/);
 }
 assert.deepEqual(snapshot,original);
});

test('explicit matching cancellation timestamps remove only the same fixed notice at the cancellation boundary',()=>{
 const start='2026-12-07T06:19:00Z',end='2026-12-08T06:19:00Z',cancel='2026-12-07T13:07:00.000Z';
 const localNotice=local('SYNTHETIC RWY 26R 2612070619-2612080619');
 const originalNotice={id:'cancelled',number:'SYN-C',type:'N',classification:'DOM',effectiveStart:start,effectiveEnd:end,
  lastUpdated:'2026-12-07T13:10:00Z',cancelationDate:cancel,provider_lifecycle:{type:'N',cancelationDate:cancel},formatted_texts:[localNotice,
   {type:'ICAO',field:'formattedText',text:'12/003 NOTAMR  Q) SYNTHETIC  A) KATL  B) 2612070619  C) 2612080619  E) SYNTHETIC RWY 26R'}]};
 const notices=[originalNotice,
  {...originalNotice,id:'different',number:'SYN-D',provider_lifecycle:{type:'N',cancelationDate:'2026-12-07T14:00:00Z'}},
  {...originalNotice,id:'missing',number:'SYN-M',cancelationDate:undefined},
  {...originalNotice,id:'invalid',number:'SYN-I',cancelationDate:'2026-02-30T13:07:00Z',provider_lifecycle:{type:'N',cancelationDate:'2026-02-30T13:07:00Z'}},
  {...originalNotice,id:'early',number:'SYN-E',cancelationDate:'2026-12-07T01:00:00Z',provider_lifecycle:{type:'N',cancelationDate:'2026-12-07T01:00:00Z'}},
  {...originalNotice,id:'estimated',number:'SYN-EST',formatted_texts:[local('SYNTHETIC RWY 26R 2612070619-2612080619EST')]},
  {...originalNotice,id:'permanent',number:'SYN-PERM',effectiveEnd:'PERM',formatted_texts:[local('SYNTHETIC RWY 26R 2612070619-PERM')]},
  {...originalNotice,id:'duplicate',number:'SYN-DUP'},
  {...originalNotice,id:'duplicate',number:'SYN-DUP',cancelationDate:undefined}];
 const snapshot={retrieved_utc:'2026-12-07T14:00:00Z',airports:{KATL:{notices}}};const original=structuredClone(snapshot);
 reader.set(snapshot);const inventory=['26R'],boundary=Date.parse(cancel);
 const before=reader.view('KATL',inventory,boundary-1);assert.equal(before.items.length,7);assert.equal(before.nextChange,boundary);
 const after=reader.view('KATL',inventory,boundary);
 assert.deepEqual(after.items.map(n=>n.id).sort(),['different','duplicate','invalid','missing']);
 assert.match(reader.cell('KATL','26R',inventory,after),/NOTAMs \(4\)/);
 assert.match(reader.summary('KATL',boundary,'',after),/NOTAM<span data-scan-ignore> \(4\)/);
 assert.deepEqual(snapshot,original);
});
