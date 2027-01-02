import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { PGlite } from "@electric-sql/pglite"
import { JSDOM } from "jsdom"
import { toretaDetail, uniqueToretaProfile, selectedToretaId, toretaCustomerHistoryResponse } from "../supabase/functions/admin-api/cavacava_toreta_history.ts"

const memoCases = JSON.parse(readFileSync(new URL("./fixtures/mtalk-first-memo-dto.json", import.meta.url), "utf8"))
const scheduleHtml = () => readFileSync(new URL("../public/mtalk_schedule.html", import.meta.url), "utf8")
const flushMemo = () => new Promise<void>(resolve => setImmediate(resolve))
const heldMemo = () => { let release!: (result: any) => void; return { promise: new Promise(resolve => { release = resolve }), release: (result: any) => release(result) } }
const goodMemo = (data: any) => ({ status: 200, ok: true, json: async () => structuredClone(data) })
const denyMemo = (status: number) => ({ status, ok: false, json: () => new Promise(() => {}) }) // Only headers arrive.
const readMemo = '/chat-schedule', writeMemo = readMemo+'/reservation', historyMemo = readMemo+'/reservation-history', eventWrite = readMemo+'/event'
const memoSession = (id: string) => ({ user: { id: 'synthetic-member' }, access_token: 'fixture.' + Buffer.from(JSON.stringify({session_id:id})).toString('base64url') + '.none' })
function mountMemo(data: any) {
 const calls: any[] = [], errors: unknown[] = []
 let session: ReturnType<typeof memoSession> | null = memoSession('one'), listener: any
 let getSession = async () => ({ data: { session } })
 let serve = (p: string, _req: any): any => goodMemo(p === readMemo ? data : p === historyMemo ? { history_source: 'toreta', items: [], summary: {} } : { ok: true })
 const {window:w} = new JSDOM(scheduleHtml(),{url:'https://offline.invalid/mtalk_schedule.html?group_id=99&month=2027-01',runScripts:'dangerously',beforeParse(w){
   Object.assign(w,{supabase:{createClient:()=>({auth:{getSession:()=>getSession(),onAuthStateChange:(cb: any)=>{listener=cb}}})},
     LINE_REPORT_PAGES:{adminApiUrl:(p: string)=>p}, confirm:()=>true, alert:(s: string)=>errors.push(s),
     fetch:async (url: string, init: any)=>{const u=new URL(url,'https://offline.invalid'); assert.equal(u.origin,'https://offline.invalid');
       assert.ok([readMemo,historyMemo,writeMemo,eventWrite].includes(u.pathname));
       const req={path:u.pathname,query:u.search,method:init?.method??'GET',body:init?.body?JSON.parse(init.body):null,headers:init?.headers,cache:init?.cache,redirect:init?.redirect}; calls.push(req);return serve(u.pathname,req)
     }})
 }})
 const d=w.document, el=(s:string)=>d.querySelector<HTMLElement>(s)!, card=()=>el('#list .card-resv')
 return { w,d,el,card,calls,errors,serve(fn: typeof serve){serve=fn}, holdSession(fn: typeof getSession){getSession=fn},
  session(event: string,newSession: typeof session){session=newSession;listener?.(event,session)}, close(){w.close()} }
}
const checkClearedMemo = (m: ReturnType<typeof mountMemo>) => {for(const s of ['#calGrid','#list','#detailSheet','#roomSub','#reservationNote']) assert.equal(m.el(s).textContent,'',s)}
const readRequestMemo=(root: ParentNode)=>[...root.querySelectorAll('.reservation-memo-text')].map(x=>x.textContent)

for(const key of ['ordinary','birthday','matched','fallback','legacy']) {
 test('first card displays serializer memo, without inventing a celebration: '+key,async()=>{
  const dto=memoCases[key], row=dto.reservations[0], raw=row.toreta_detail.remarks_text
  const m=mountMemo(dto)
  try{
   await flushMemo(); assert.equal(m.el('#detailSheet').textContent,''); assert.deepEqual(m.calls.map(c=>c.path),[readMemo])
   const verify=(root: HTMLElement)=>{
    const values=readRequestMemo(root); assert.equal(values.length,1,'one 要望 block')
    assert.ok(values[0]!.includes(raw)); assert.ok(values[0]!.includes(row.request_note_label)); assert.equal(values[0]!.split(raw).length,2)
    assert.equal(root.querySelectorAll('.reservation-memo-text b, .reservation-memo-text img').length,0)
    assert.equal(root.querySelector('.reservation-memo-text')?.closest('.flag, .row.note, .row.birthday'),null,'raw text must not inherit celebration styling')
    const highlights=[...root.querySelectorAll('.flag.birthday, .row')].filter(e=>e.classList.contains('birthday')||['お誕生日','記念日'].includes(e.firstElementChild?.textContent??'')).map(e=>e.textContent)
    assert.equal(highlights.length,row.anniversary_label?1:0); if(row.anniversary_label)assert.ok(highlights[0]!.includes(row.anniversary_label))
    if(key==='legacy')assert.ok(values[0]!.includes('トレタ備考（要確認）'))
   }
   verify(m.card()); m.card().click(); await flushMemo(); verify(m.el('#detailSheet'))
   assert.ok(!m.d.querySelector('#detailEditBtn')); assert.deepEqual(m.calls.map(c=>c.path),[readMemo,historyMemo]); assert.match(m.el('#reservationHistory').textContent!,/顧客・来店履歴/)
  }finally{m.close()}
 })
}

test('only a same-row confirmed provider original is promoted; malformed and other-store supplements are not promoted',async()=>{
 const legacy=memoCases.legacy, row=legacy.reservations[0]
 for(const [dto,shouldShow] of [
  [{...legacy,reservations:[{...row,toreta_detail:{...row.toreta_detail,toreta_id:13}}]},false],
  [{...legacy,reservations:[{...row,toreta_readonly:false}]},false],
  [{...legacy,store_key:'other'},false],
  [{...legacy,reservations:[{...row,request_note_display_label:['混入禁止']}]},true],
 ]){
  const m=mountMemo(dto)
  try {await flushMemo(); assert.equal(readRequestMemo(m.card()).join('').includes(row.toreta_detail.remarks_text),shouldShow); assert.doesNotMatch(m.card().textContent!,/混入禁止/)} finally{m.close()}
 }
})

test('mail display-only copy and distinct saved seat use exact originals but the editor and PATCH/POST/cancel do not use the copy',async()=>{
 const note='  誕生日かどうかは未確認。\r\n\r\n  <b>原文</b>  '
 for(const replace of [false,true]){
  const row={...memoCases.editable.reservations[0],source:'tabelog',request_note_label:'独立の座席',request_note_display_label:note,...(replace?{request_note_display_use_legacy:false}:{})}
  const m=mountMemo({...memoCases.editable,reservations:[row]})
  try {
   await flushMemo(); const expected=replace?note:row.request_note_label+'\n'+note; assert.deepEqual(readRequestMemo(m.card()),[expected]); assert.equal(m.card().querySelector('.birthday')!.textContent,row.anniversary_label)
   m.card().click(); await flushMemo(); assert.deepEqual(readRequestMemo(m.el('#detailSheet')),[expected]); m.el('#detailEditBtn').click()
   const input=m.el('#ef_request') as HTMLInputElement; assert.equal(input.value,row.request_note_label)
   m.el('#editSaveBtn').click(); await flushMemo(); const patch=m.calls.find(c=>c.path===writeMemo)
   assert.deepEqual(patch.body,{group_id:99,visit_at:'2027-01-02T09:00:00.000Z',customer_name:row.customer_name,customer_phone:row.customer_phone,party_size_label:row.party_size_label,plan_label:row.plan_label,allergy_label:row.allergy_label,anniversary_label:row.anniversary_label,request_note_label:row.request_note_label,dislikes_label:row.dislikes_label,source:'tabelog',id:row.id})
   m.card().click(); await flushMemo(); m.el('#detailCancelBtn').click(); await flushMemo(); assert.deepEqual(m.calls.filter(c=>c.path===writeMemo)[1].body,{group_id:99,source:'tabelog',id:row.id,cancel:true})
   m.el('#addBtn').click(); assert.equal((m.el('#ef_request') as HTMLInputElement).value,''); (m.el('#ef_visit') as HTMLInputElement).value='2027-01-02T18:00'; (m.el('#ef_name') as HTMLInputElement).value='合成新規'; (m.el('#ef_request') as HTMLInputElement).value='新しい入力'; m.el('#editSaveBtn').click(); await flushMemo();
   const post=m.calls.filter(c=>c.path===writeMemo)[2]; assert.deepEqual(post.body,{group_id:99,visit_at:new Date('2027-01-02T18:00').toISOString(),customer_name:'合成新規',customer_phone:'',party_size_label:'',plan_label:'',allergy_label:'',anniversary_label:'',request_note_label:'新しい入力',dislikes_label:''}); assert.equal(post.method,'POST')
  } finally{m.close()}
 }
})

for(const mode of ['logout','new-session','month-denial','closed-history-denial','obsolete-history-denial','obsolete-month-success','reopened-detail']) {
 test('first card authorization lifetime: '+mode,async()=>{
  const dto=memoCases.legacy, m=mountMemo(dto), first=heldMemo(), second=heldMemo()
  try{
   await flushMemo(); const stale=m.card().onclick!; assert.ok(stale); const oldCard=m.card();
   if(mode==='month-denial'||mode==='obsolete-month-success'){
    m.serve((_p,req)=>req.query.includes('2027-02')?first.promise:mode==='month-denial'?goodMemo(dto):second.promise)
    m.el('#nextMonth').click(); await flushMemo(); assert.equal(m.calls.at(-1).path,readMemo)
    if(mode==='month-denial') {first.release(denyMemo(403));await flushMemo();checkClearedMemo(m);assert.match(m.el('#errorNote').textContent!,/閲覧権限/)}
    else {m.el('#prevMonth').click();await flushMemo();second.release(goodMemo({...dto,reservations:[]}));await flushMemo();first.release(goodMemo(dto));await flushMemo();assert.ok(!m.card()); assert.match(m.el('#monthLabel').textContent!,/2027年01月/)}
    return
   }
   let n=0
   m.serve((p)=>p===historyMemo?(++n===1?first.promise:second.promise):goodMemo(dto))
   oldCard.click(); await flushMemo(); assert.equal(m.calls.at(-1).path,historyMemo)
   if(mode==='logout'||mode==='new-session') {
    m.session(mode==='logout'?'SIGNED_OUT':'SIGNED_IN',mode==='logout'?null:memoSession('same user, new session'))
    checkClearedMemo(m); first.release(goodMemo({history_source:'toreta',history_note:'旧履歴'})); stale.call(oldCard,new m.w.MouseEvent('click')); await flushMemo(); checkClearedMemo(m)
   } else if(mode==='closed-history-denial') {
    m.el('#detailSheet .close').click();first.release(denyMemo(401)); await flushMemo();checkClearedMemo(m)
   } else if(mode==='obsolete-history-denial') {
    m.el('#nextMonth').click();await flushMemo();assert.ok(m.card());first.release(denyMemo(403)); await flushMemo();assert.ok(m.card());assert.equal(m.el('#errorNote').textContent,'')
   } else {
    m.el('#detailSheet .close').click();oldCard.click();await flushMemo();
    second.release(goodMemo({history_source:'toreta_unconfirmed',history_note:'新しい履歴'}));await flushMemo();
    first.release(goodMemo({history_source:'toreta_unconfirmed',history_note:'古い禁止履歴'}));await flushMemo();
    assert.match(m.el('#reservationHistory').textContent!,/新しい履歴/);assert.doesNotMatch(m.el('#reservationHistory').textContent!,/古い禁止履歴/)
   }
  }finally{m.close()}
 })
}

for(const action of ['save','cancel'])for(const outcome of ['401','403:view','403:denied','stale-success','stale-before-send']) {
 test('edit/cancel authorization prerequisite '+action+' '+outcome,async()=>{
  const m=mountMemo(memoCases.editable), held=heldMemo(), headers=heldMemo();
  try{
   await flushMemo();m.card().click();await flushMemo();if(action==='save'){m.el('#detailEditBtn').click();(m.el('#ef_request') as HTMLInputElement).value='維持する下書き'}
   m.serve((p,req)=>p===writeMemo?held.promise:p===readMemo&&req.cache==='no-store'&&outcome==='403:denied'?denyMemo(403):goodMemo(p===readMemo?memoCases.editable:{history_source:'toreta',items:[]}))
   if(outcome==='stale-before-send')m.holdSession(()=>headers.promise as any)
   m.el(action==='save'?'#editSaveBtn':'#detailCancelBtn').click(); await flushMemo()
   if(outcome==='stale-before-send'){
    m.session('SIGNED_OUT',null);headers.release({data:{session:memoSession('one')}});await flushMemo();assert.equal(m.calls.filter(c=>c.path===writeMemo).length,0);checkClearedMemo(m); return
   }
   assert.equal(m.calls.filter(c=>c.path===writeMemo).length,1)
   if(outcome==='stale-success'){
    m.el('#nextMonth').click();await flushMemo();m.card().click();await flushMemo();const count=m.calls.length;held.release(goodMemo({ok:true}));await flushMemo();
    assert.ok(!m.el('#detail').classList.contains('hidden'));assert.equal(m.calls.length,count);return
   }
   held.release(denyMemo(outcome==='401'?401:403));await flushMemo();await flushMemo();
   const checks=m.calls.filter(c=>c.path===readMemo&&c.cache==='no-store');
   if(outcome==='401'){assert.equal(checks.length,0);checkClearedMemo(m);return}
   assert.equal(checks.length,1);const attempted=m.calls.find(c=>c.path===writeMemo);assert.equal(checks[0].headers.Authorization,attempted.headers.Authorization);assert.equal(checks[0].query,'?group_id=99&month=2027-01');assert.equal(checks[0].redirect,'error');
   if(outcome==='403:denied')checkClearedMemo(m);
   else {assert.ok(m.card());if(action==='save')assert.equal((m.el('#ef_request') as HTMLInputElement).value,'維持する下書き');else assert.ok(m.errors.length||m.el('#detailSheet').textContent?.includes('権限'));}
  }finally{m.close()}
 })
}
const calendarReads = (m: ReturnType<typeof mountMemo>) => m.calls.filter(c => c.path === readMemo)
const reservationWrites = (m: ReturnType<typeof mountMemo>) => m.calls.filter(c => c.path === writeMemo)
const goodHistory = () => goodMemo({history_source:'toreta',items:[],summary:{}})
const memoInput = (m: ReturnType<typeof mountMemo>, id: string) => m.el(id) as HTMLInputElement
async function startDelayedReservation(m: ReturnType<typeof mountMemo>, action: string) {
 if(action==='create') {
  m.el('#addBtn').click(); memoInput(m,'#ef_visit').value='2027-01-03T18:00'; memoInput(m,'#ef_name').value='新規合成'; memoInput(m,'#ef_request').value='保存する値'
 } else {
  m.card().click(); await flushMemo()
  if(action!=='detail-cancel') { m.el('#detailEditBtn').click(); memoInput(m,'#ef_request').value='保存する値' }
 }
 m.el(action==='detail-cancel'?'#detailCancelBtn':action==='edit-cancel'?'#editCancelBtn':'#editSaveBtn').click()
 await flushMemo(); assert.equal(reservationWrites(m).length,1,'wait for the original dispatch before closing')
}
const freshMemo = (dto: any, marker: string) => ({...dto,reservations:[{...dto.reservations[0],request_note_label:marker}]})
for(const [action,reopen] of [['create',false],['edit',false],['edit',true],['edit-cancel',true],['detail-cancel',false],['detail-cancel',true]] as const) {
 test('detached write success refreshes once: '+action+' / reopen='+reopen,async()=>{
  const dto=memoCases.editable, m=mountMemo(dto), write=heldMemo(), refreshBody=heldMemo()
  try {
   await flushMemo(); const detachedCard=m.card(); const capturedClick=detachedCard.onclick!
   m.serve(p=>p===writeMemo?write.promise:p===readMemo?{status:200,ok:true,json:()=>refreshBody.promise}:goodHistory())
   await startDelayedReservation(m,action); const sent=reservationWrites(m)[0]
   assert.equal(sent.method,action==='create'?'POST':'PATCH')
   if(action.includes('cancel')) assert.deepEqual(sent.body,{group_id:99,source:'manual',id:dto.reservations[0].id,cancel:true});
   else assert.equal(sent.body.request_note_label,'保存する値')
   m.el('#detailSheet .close').click(); let draft: HTMLInputElement | undefined
   if(reopen) {m.card().click();await flushMemo(); m.el('#detailEditBtn').click(); draft=memoInput(m,'#ef_request'); draft.value='別の下書き'; draft.focus(); draft.setSelectionRange(1,3)}
   write.release(goodMemo({ok:true})); await flushMemo(); assert.equal(calendarReads(m).length,2,'one refresh for an acknowledged same-calendar write')
   assert.equal(calendarReads(m)[1].query,'?group_id=99&month=2027-01'); assert.equal(calendarReads(m)[1].headers.Authorization,sent.headers.Authorization)
   const marker='一覧に反映済み'; const fresh=action.includes('cancel')?{...dto,reservations:[]}:freshMemo(dto,marker)
   refreshBody.release(fresh); await flushMemo()
   if(action.includes('cancel'))assert.equal(m.card(),null); else assert.ok(m.card().textContent?.includes(marker))
   if(draft){assert.equal(m.el('#ef_request'),draft);assert.equal(draft.value,'別の下書き');assert.equal(m.d.activeElement,draft);assert.deepEqual([draft.selectionStart,draft.selectionEnd],[1,3]);assert.ok(!m.el('#detail').classList.contains('hidden'))}
   else {assert.ok(m.el('#detail').classList.contains('hidden'));capturedClick.call(detachedCard,new m.w.MouseEvent('click'));assert.ok(m.el('#detail').classList.contains('hidden'),'old card callback must not restore a replaced record')}
   assert.equal(calendarReads(m).length,2); assert.deepEqual(reservationWrites(m),[sent]);assert.deepEqual(m.errors,[])
  } finally{m.close()}
 })
}

for(const mode of ['logout','session-aba','month-aba','revoked-history','stale-denial']) {
 test('detached write is retired without refresh or replay: '+mode,async()=>{
  const dto=memoCases.editable, m=mountMemo(dto), write=heldMemo(), history=heldMemo()
  try {
   await flushMemo(); m.serve((p,request)=>p===writeMemo?write.promise:p===historyMemo&&mode==='revoked-history'?history.promise:p===readMemo?goodMemo({...freshMemo(dto,'再認可の一覧'),month:new URLSearchParams(request.query).get('month')}):goodHistory())
   await startDelayedReservation(m,mode==='revoked-history'?'create':'edit'); m.el('#detailSheet .close').click()
   if(mode==='logout')m.session('SIGNED_OUT',null)
   if(mode==='session-aba'){m.session('SIGNED_OUT',null);m.session('SIGNED_IN',memoSession('two'));m.el('#retrySchedule').click();await flushMemo();m.session('SIGNED_OUT',null);m.session('SIGNED_IN',memoSession('one'));m.el('#retrySchedule').click();await flushMemo()}
   if(mode==='month-aba'||mode==='stale-denial'){m.el('#nextMonth').click();await flushMemo();m.el('#prevMonth').click();await flushMemo()}
   if(mode==='revoked-history'){m.card().click(); await flushMemo(); history.release(denyMemo(403));await flushMemo()}
   const count=calendarReads(m).length
   write.release(mode==='stale-denial'?denyMemo(403):goodMemo({ok:true}));await flushMemo();await flushMemo()
   if(mode==='logout'||mode==='revoked-history')checkClearedMemo(m)
   else assert.match(m.card().textContent!,/再認可の一覧/)
   assert.equal(calendarReads(m).length,count);assert.equal(reservationWrites(m).length,1);assert.deepEqual(m.errors,[])
  } finally{m.close()}
 })
}

for(const mode of ['get-denied','get-body-after-logout','get-after-month-aba','write401','write403-granted','write403-denied']) {
 test('detached write keeps denial and late GET fences: '+mode,async()=>{
  const dto=memoCases.editable, m=mountMemo(dto), write=heldMemo(), refresh=heldMemo(), readBody=heldMemo()
  try {
   await flushMemo(); let calendarCount=0
   m.serve((p,req)=>{
    if(p===writeMemo)return write.promise
    if(p!==readMemo)return goodHistory()
    if(++calendarCount>1)return goodMemo({...freshMemo(dto,'新しいスコープ'),month:new URLSearchParams(req.query).get('month')})
    if(mode==='get-body-after-logout')return {status:200,ok:true,json:()=>readBody.promise}
    if(mode==='write403-granted')return goodMemo(freshMemo(dto,'権限確認から採用禁止'))
    if(mode==='write403-denied')return denyMemo(403)
    return refresh.promise
   })
   await startDelayedReservation(m,'edit'); m.el('#detailSheet .close').click()
   if(mode.startsWith('write')){
    write.release(denyMemo(mode==='write401'?401:403)); await flushMemo();await flushMemo()
    assert.equal(calendarReads(m).length,mode==='write401'?1:2)
    if(mode==='write403-granted'){assert.doesNotMatch(m.card().textContent!,/権限確認から採用禁止/);assert.equal(calendarReads(m)[1].cache,'no-store')}
    else checkClearedMemo(m)
   }else{
    write.release(goodMemo({ok:true})); await flushMemo();assert.equal(calendarReads(m).length,2,'delayed refresh dispatched')
    if(mode==='get-denied'){refresh.release(denyMemo(403));await flushMemo();checkClearedMemo(m)}
    else if(mode==='get-body-after-logout'){m.session('SIGNED_OUT',null);checkClearedMemo(m);readBody.release(freshMemo(dto,'消去後禁止'));await flushMemo();checkClearedMemo(m)}
    else {m.el('#nextMonth').click();await flushMemo();m.el('#prevMonth').click();await flushMemo();refresh.release(denyMemo(403));await flushMemo();assert.match(m.card().textContent!,/新しいスコープ/);assert.equal(calendarReads(m).length,4)}
   }
   assert.equal(reservationWrites(m).length,1);assert.deepEqual(m.errors,[])
  } finally{m.close()}
 })
}

for (const outcome of ['success','401','403:view','403:denied','cancel-B','retry','session-aba','month-aba','move-B-aba']) {
 test('overlapping writes: open B reload before detached A settles / '+outcome, async () => {
  const dto = memoCases.editable
  const [a,b,c] = ['合成A','合成B','合成C'].map((customer_name,i) => ({...dto.reservations[0],id:500+i,customer_name}))
  const m = mountMemo({...dto,reservations:[a,b,c]}), pending = heldMemo()
  const card = (name: string) => [...m.d.querySelectorAll<HTMLElement>('#list .card-resv')].find(el => el.textContent?.includes(name))
  const oldGrant = outcome.endsWith('-aba'), cancelB = outcome === 'cancel-B'
  let rows = [a,b,c], proof = false
  try {
   await flushMemo()
   m.serve((path,req) => {
    if (path === writeMemo) {
     if (req.body.id === a.id) return pending.promise
     rows = cancelB ? [a,c] : [a,{...b,request_note_label:req.body.request_note_label},c]
     return goodMemo({ok:true})
    }
    if (path !== readMemo) return goodHistory()
    if (proof && outcome === '403:denied') return denyMemo(403)
    const month = new URLSearchParams(req.query).get('month')
    return goodMemo({...dto,month,reservations:proof || month !== dto.month ? [] : rows})
   })
   await startDelayedReservation(m,'detail-cancel'); m.el('#detailSheet .close').click()
   card('合成B')!.click(); await flushMemo()
   if (cancelB) m.el('#detailCancelBtn').click()
   else {
    m.el('#detailEditBtn').click(); memoInput(m,'#ef_request').value = 'B更新済み'
    if (outcome === 'move-B-aba') memoInput(m,'#ef_visit').value = '2027-02-02T18:00'
    m.el('#editSaveBtn').click()
   }
   await flushMemo()
   assert.equal(calendarReads(m).length,2); assert.ok(m.el('#detail').classList.contains('hidden'))
   if (outcome === 'move-B-aba') {
    assert.match(calendarReads(m)[1].query,/2027-02/); m.el('#prevMonth').click(); await flushMemo()
   }
   if (cancelB) assert.ok(!card('合成B')); else assert.match(card('合成B')!.textContent!,/B更新済み/)
   if (outcome === 'session-aba') {
    for (const id of ['two','one']) {
     m.session('SIGNED_IN',memoSession(id)); checkClearedMemo(m); m.el('#retrySchedule').click(); await flushMemo()
    }
   }
   if (outcome === 'month-aba') {
    m.el('#nextMonth').click(); await flushMemo(); m.el('#prevMonth').click(); await flushMemo()
   }
   assert.ok(card('合成A')); card('合成C')!.click(); await flushMemo(); m.el('#detailEditBtn').click()
   const draft = memoInput(m,'#ef_request'); draft.value = 'C未保存'; draft.focus(); draft.setSelectionRange(1,2)
   if (outcome === 'retry') { m.el('#retrySchedule').click(); await flushMemo() }
   const before = calendarReads(m).length
   proof = outcome.startsWith('403:')
   if (outcome === '401' || outcome === 'session-aba') pending.release(denyMemo(401))
   else if (proof || outcome === 'month-aba') pending.release(denyMemo(403))
   else { rows = rows.filter(r => r.id !== a.id); pending.release(goodMemo({ok:true})) }
   await flushMemo()
   assert.deepEqual(reservationWrites(m).map(r => [r.method,r.body.id]),[['PATCH',500],['PATCH',501]])
   assert.deepEqual(m.errors,[])
   assert.equal(calendarReads(m).length,before + (oldGrant || outcome === '401' ? 0 : 1))
   if (proof) {
    const recheck = calendarReads(m).at(-1)
    assert.equal(recheck.query,'?group_id=99&month=2027-01'); assert.equal(recheck.cache,'no-store')
    assert.equal(recheck.redirect,'error'); assert.equal(recheck.headers.Authorization,reservationWrites(m)[0].headers.Authorization)
   }
   if (outcome === '401' || outcome === '403:denied') {
    checkClearedMemo(m); assert.ok(!draft.isConnected); assert.ok(!m.el('#retrySchedule').classList.contains('hidden')); return
   }
   assert.equal(!!card('合成A'),oldGrant || proof); assert.ok(card('合成C'))
   assert.ok(draft.isConnected && draft === m.d.activeElement && draft === m.el('#ef_request'))
   assert.deepEqual([draft.value,draft.selectionStart,draft.selectionEnd],['C未保存',1,2])
  } finally { m.close() }
 })
}

test('only the newest same-grant post-write refresh may replace the list',async()=>{
 const dto=memoCases.editable, m=mountMemo(dto), writes=[heldMemo(),heldMemo()], reads=[heldMemo(),heldMemo()];let nw=0,nr=0
 try{
  await flushMemo();m.serve(p=>p===writeMemo?writes[nw++].promise:p===readMemo?reads[nr++].promise:goodHistory())
  await startDelayedReservation(m,'edit');m.el('#detailSheet .close').click();m.card().click();await flushMemo();m.el('#detailEditBtn').click()
  m.el('#editSaveBtn').click();await flushMemo();assert.equal(reservationWrites(m).length,2);m.el('#detailSheet .close').click()
  writes[0].release(goodMemo({ok:true}));await flushMemo();writes[1].release(goodMemo({ok:true}));await flushMemo();assert.equal(calendarReads(m).length,3)
  reads[1].release(goodMemo(freshMemo(dto,'新しい反映')));await flushMemo();reads[0].release(goodMemo(freshMemo(dto,'古い反映')));await flushMemo()
  assert.match(m.card().textContent!,/新しい反映/);assert.doesNotMatch(m.card().textContent!,/古い反映/);assert.equal(reservationWrites(m).length,2)
 }finally{m.close()}
})

for(const action of ['create','edit','cancel']) {
 test('shared event writer settles after its modal closes: '+action,async()=>{
  const row={id:111,title:'元の予定',starts_at:'2027-01-02T09:00:00Z',ends_at:null,description:''}
  const dto={...memoCases.editable,events:[row]}, m=mountMemo(dto), write=heldMemo()
  try {
   await flushMemo();m.el('[data-tab="events"]').click();const updated={...dto,events:action==='cancel'?[]:[{...row,title:'反映した予定'}]}
   m.serve(p=>p===eventWrite?write.promise:goodMemo(updated))
   if(action==='create')m.el('#addBtn').click();else {m.el('.card-evt').click();if(action==='edit')m.el('#detailEditBtn').click()}
   if(action!=='cancel'){memoInput(m,'#ef_starts').value='2027-01-02T18:00';memoInput(m,'#ef_title').value='反映した予定'}
   m.el(action==='cancel'?'#detailCancelBtn':'#editSaveBtn').click();await flushMemo();m.el('#detailSheet .close').click()
   const dispatched=m.calls.filter(c=>c.path===eventWrite);assert.equal(dispatched.length,1);assert.equal(dispatched[0].method,action==='create'?'POST':'PATCH');
   if(action==='cancel')assert.deepEqual(dispatched[0].body,{group_id:99,id:111,cancel:true});else assert.equal(dispatched[0].body.title,'反映した予定')
   write.release(goodMemo({ok:true}));await flushMemo();assert.equal(calendarReads(m).length,2);assert.deepEqual(m.calls.filter(c=>c.path===eventWrite),dispatched)
   if(action==='cancel')assert.equal(m.d.querySelector('.card-evt'),null);else assert.match(m.el('.card-evt').textContent!,/反映した予定/)
   assert.ok(m.el('#detail').classList.contains('hidden'))
  }finally{m.close()}
 })
}

test('saved mail: show both dietary pointers, never the cut permissions, without changing the editor or PATCH', async () => {
 const pointer = '要望欄で原文を確認'
 const row = {...memoCases.editable.reservations[0], source:'ikyu', anniversary_label:'', request_note_label:'窓際',
  allergy_label:'洗えば可...', dislikes_label:'一部は可...', allergy_display_label:pointer, dislikes_display_label:pointer,
  request_note_display_label:'アレルギー欄（原文・要確認）\n洗えば可。\r\nただし熱湯消毒も必要。\n\n苦手欄（原文・要確認）\n一部は可。\n詳細は保留。'}
 const m = mountMemo({...memoCases.editable, reservations:[row]})
 try {
  await flushMemo()
  const card = m.card()
  assert.deepEqual([...card.querySelectorAll('.flag.allergy')].map(e=>e.textContent), ['⚠ アレルギー: '+pointer, '苦手: '+pointer])
  assert.equal(m.el('#detailSheet').textContent, '')
  card.click(); await flushMemo()
  const sheet = m.el('#detailSheet')
  assert.deepEqual([...sheet.querySelectorAll('.row.note')].map(e=>e.textContent), ['アレルギー'+pointer, '苦手'+pointer])
  for (const view of [card,sheet]) {
   assert.deepEqual(readRequestMemo(view), ['窓際\n'+row.request_note_display_label])
   assert.doesNotMatch(view.textContent!, /可\.\.\./)
  }
  m.el('#detailEditBtn').click()
  assert.equal((m.el('#ef_allergy') as HTMLInputElement).value,row.allergy_label)
  assert.equal((m.el('#ef_dislikes') as HTMLInputElement).value,row.dislikes_label)
  m.el('#editSaveBtn').click(); await flushMemo()
  const [sent] = reservationWrites(m)
  assert.equal(sent.method,'PATCH'); assert.equal(sent.body.allergy_label,row.allergy_label)
  assert.equal(sent.body.dislikes_label,row.dislikes_label); assert.equal(sent.body.request_note_label,'窓際')
  assert.doesNotMatch(JSON.stringify(sent.body),/display_label|原文|熱湯|保留/)
 } finally { m.close() }
})

test('saved mail: matched food qualifications are verbatim and independently scoped to the same row and original', async () => {
 const text = '要望欄で原文を確認\nトレタ記載（要確認）：えび。\r\n  <b>洗浄後も熱湯消毒が必要。</b>  '
 const original = '誕生日かは未確認。\n\nアレルギー欄（原文・要確認）\n洗えば可。ただし熱湯消毒も必要。'
 const seed = {...memoCases.editable.reservations[0], source:'tabelog', anniversary_label:'明示記念日',
  allergy_label:'洗えば可...', allergy_display_label:text, dislikes_display_label:['型不正'], request_note_display_label:original,
  notes:'混入禁止', note:'混入禁止', reservation_detail:{allergy:'混入禁止'}}
 const dto = memoCases.editable
 for (const [store, diff, allergy, dislikes] of [
  [dto.store_key, {}, text, seed.dislikes_label],
  [dto.store_key, {allergy_display_label:'　',dislikes_display_label:text}, seed.allergy_label, text],
  [dto.store_key, {allergy_display_label:{},dislikes_display_label:123}, seed.allergy_label, seed.dislikes_label],
  ['other', {}, seed.allergy_label, seed.dislikes_label],
  ...['manual','toreta','unknown'].map(source=>[dto.store_key,{source},seed.allergy_label,seed.dislikes_label]),
  ...[undefined,null,'','　\r\n',[original],{}].map(request_note_display_label=>[dto.store_key,{request_note_display_label},seed.allergy_label,seed.dislikes_label]),
 ] as const) {
  const m = mountMemo({...dto,store_key:store,reservations:[{...seed,...diff}]})
  try {
   await flushMemo(); const card = m.card()
   assert.deepEqual([...card.querySelectorAll('.flag.allergy')].map(e=>e.textContent), ['⚠ アレルギー: '+allergy,'苦手: '+dislikes])
   assert.equal(card.querySelector('.flag.birthday')?.textContent,seed.anniversary_label)
   card.click(); await flushMemo(); const sheet = m.el('#detailSheet')
   const rows = [...sheet.querySelectorAll('.row.note')].map(e=>e.textContent)
   assert.deepEqual(rows,['アレルギー'+allergy,'記念日'+seed.anniversary_label,'苦手'+dislikes,
    ...(store==='other' ? ['要望'+seed.request_note_label] : [])])
   for(const view of [card,sheet]) {
    assert.equal(view.querySelector('b'),null); assert.doesNotMatch(view.textContent!,/混入禁止|型不正/)
    if (allergy===text || dislikes===text) assert.deepEqual(readRequestMemo(view),[seed.request_note_label+'\n'+original])
   }
  } finally { m.close() }
 }
})

test('long mail display supplement preserves the complete text while the editor and PATCH retain legacy values',async()=>{
 const raw='  誕生日かは未確認です。\r\n\r\n  '+('前の条件は継続します。🧾\n'.repeat(110))+'  <合成> 一休の末尾：油の共用不可。  '
 for(const source of ['tabelog','ikyu']){
  const row={...memoCases.editable.reservations[0],source,request_note_display_label:raw}
  const m=mountMemo({...memoCases.editable,reservations:[row]})
  try {
   await flushMemo(); const combined=row.request_note_label+'\n'+raw
   assert.deepEqual(readRequestMemo(m.card()),[combined]);m.card().click();await flushMemo();assert.deepEqual(readRequestMemo(m.el('#detailSheet')),[combined]);m.el('#detailEditBtn').click()
   assert.equal(memoInput(m,'#ef_request').value,row.request_note_label)
   m.el('#editSaveBtn').click();await flushMemo();const writes=reservationWrites(m);assert.equal(writes.length,1);assert.equal(writes[0].body.request_note_label,row.request_note_label);assert.ok(!('request_note_display_label' in writes[0].body));assert.doesNotMatch(JSON.stringify(writes[0].body),/油の共用不可/)
  }finally{m.close()}
 }
})

const ref="a".repeat(32),stamp="2026-12-31T04:00:00Z"
const profile={customer_ref:ref,display_name:"合成 お客様",phonetic_name:"ごうせい おきゃくさま",formal_name:"合成 客",phone:"09012345678",phone_key:"09012345678",captured_at:stamp}
const event={kind:"Send SMS",recorded_at_label:"Sat, Dec 12, 2026, 5:55 PM",staff:"合成担当者",body:"合成メッセージ <img src=x onerror=alert(1)>\nURLは文字列のみ"}
const row={toreta_id:42,visit_at:"2027-01-09T02:30:00Z",status_label:"Awaiting",party_size:2,route:"電話予約",plan:"",tables:"#1,#2",
  remarks_text:"カウンター\n電話予約\n苦手食材の合成メモ\nReservation Number: 42\nBy: 合成担当者, Sat, Dec 12, 2026, 5:55 PM",
  history:[event,{kind:"New",recorded_at_label:event.recorded_at_label,staff:event.staff,body:"予約番号42"}],detail_captured_at:stamp}
test("CAVA customer database is private, complete atomic, unique, and preserves prior records",async()=>{
 const db=new PGlite()
 try{
  await db.exec("create role anon; create role authenticated; create role service_role bypassrls;")
  await db.exec(readFileSync(new URL("../supabase/migrations/20261231044815_cavacava_toreta_customer_history.sql",import.meta.url),"utf8"))
  const p=await db.query("select has_table_privilege('anon','public.cavacava_toreta_customers','SELECT') a,has_table_privilege('authenticated','public.cavacava_toreta_customer_reservations','SELECT') b, has_function_privilege('authenticated','public.cavacava_toreta_store_customer_history(jsonb,jsonb)','EXECUTE') c")
  assert.deepEqual(p.rows,[{a:false,b:false,c:false}])
  const store=(x:unknown,r:unknown)=>db.query("select public.cavacava_toreta_store_customer_history($1::jsonb,$2::jsonb) ok",[JSON.stringify(x),JSON.stringify(r)])
  assert.deepEqual((await store(profile,[row])).rows,[{ok:true}])
  assert.deepEqual((await store(profile,[{...row,remarks_text:""}])).rows,[{ok:false}])
  await assert.rejects(store({...profile,captured_at:"2027-01-01T00:00:00Z"},[row,row]))
  await assert.rejects(store({...profile,customer_ref:"b".repeat(32)},[row]))
  await assert.rejects(store({...profile,captured_at:"2027-01-01T00:00:00Z"},[{...row,detail_captured_at:"2026-01-01T00:00:00Z"}]))
  const res=await db.query("select remarks_text,history from public.cavacava_toreta_customer_reservations where toreta_id=42")
  assert.deepEqual(res.rows,[{remarks_text:row.remarks_text,history:row.history}])
 }finally{await db.close()}
})
test("profile aliases use exact phone+name and refuse ambiguity or same phone with different name",()=>{
 assert.equal(uniqueToretaProfile([profile],"合成客","+81 90-1234-5678"),profile)
 assert.equal(uniqueToretaProfile([profile],"別人","09012345678"),null)
 assert.equal(uniqueToretaProfile([profile],"合成 客",""),null)
 assert.equal(uniqueToretaProfile([profile,{...profile,customer_ref:"b".repeat(32)}],"合成 客","09012345678"),null)
 const target={visit_at:row.visit_at,party_size_label:"2名",route_label:"予約スクショ"}
 assert.equal(selectedToretaId([row],target,"manual"),42)
 assert.equal(selectedToretaId([row,{...row,toreta_id:43}],target,"manual"),null)
})
test("past cancellations not visits, future reservations separate, current matched row not duplicated",()=>{
 const past={...row,toreta_id:43,visit_at:"2026-12-22T10:30:00Z",status_label:"Cancelled"}
 const future={...row,toreta_id:44,visit_at:"2027-01-16T02:30:00Z"}
 const unknown={...row,toreta_id:45,visit_at:"2026-12-20T10:30:00Z",status_label:"Awaiting"}
 const result=toretaCustomerHistoryResponse(profile,[row,past,future,unknown],{visit_at:row.visit_at,party_size_label:"2名",route_label:"電話予約"},"manual",Date.parse(stamp))
 assert.equal(result.current_toreta_id,42)
 assert.deepEqual(result.summary,{reservation_count:1,visit_count:0,future_count:1,cancelled_count:1})
 assert.equal((result.items as unknown[]).length,3)
 assert.equal(toretaDetail({...row,history:undefined})?.history,null)
})
test("actual detail DOM shows complete raw notes and actor/time for both Toreta-only and matched email, with no executable HTML",async()=>{
 const html=readFileSync(new URL("../public/mtalk_schedule.html",import.meta.url),"utf8")
 for(const source of ["toreta","tabelog"]){
  const result=toretaCustomerHistoryResponse(profile,[row,{...row,toreta_id:43,visit_at:"2026-12-22T10:30:00Z",status_label:"Cancelled"},{...row,toreta_id:44,visit_at:"2027-01-16T02:30:00Z"}],{id:42,visit_at:row.visit_at,party_size_label:"2名",route_label:"電話予約"},"toreta",Date.parse(stamp))
  const raw={id:source==="toreta"?42:100,source,visit_at:row.visit_at,customer_name:"合成 お客様",party_size_label:"2名",route_label:"電話予約",sync_status:source==="toreta"?"トレタのみ":"トレタ照合済",toreta_readonly:true,toreta_detail:toretaDetail(row)}
  const {window}=new JSDOM(html,{url:"https://offline.invalid/mtalk_schedule.html?group_id=5&month=2027-01",runScripts:"dangerously",beforeParse(w){Object.assign(w,{
    supabase:{createClient:()=>({auth:{getSession:async()=>({data:{session:{access_token:"synthetic"}}})}})},
    LINE_REPORT_PAGES:{adminApiUrl:(p:string)=>p},
    fetch:async(url:string,init?:RequestInit)=>{let path=new URL(url,"https://offline.invalid");assert.equal(path.origin,"https://offline.invalid");assert.equal(init?.method??"GET","GET");return {ok:true,json:async()=>path.pathname.endsWith("reservation-history")?result:{store_key:"bistrocavacava",reservations:[raw],reservation_available:true,events:[]}}}
  })}})
  try{
   await new Promise(r=>setTimeout(r,0));window.document.querySelector<HTMLButtonElement>(".card-resv")!.click();await new Promise(r=>setTimeout(r,0))
   const modal=window.document.querySelector("#detailSheet")!
   assert.match(modal.textContent!,/トレタWebからDotが同期/)
   assert.ok(modal.textContent!.includes(row.remarks_text))
   assert.match(modal.textContent!,/トレタ備考・予約詳細で確認（未判定）/)
   assert.match(modal.textContent!,/メッセージ送信（記録あり）.*2026年12月12日 17:55.*合成担当者/)
   assert.ok(modal.textContent!.includes(event.body))
   assert.equal(modal.querySelectorAll("img").length,0)
   assert.match(modal.querySelector("#reservationHistory")!.textContent!,/今後の予約/)
   assert.match(modal.querySelector("#reservationHistory")!.textContent!,/キャンセル/)
   assert.equal(modal.querySelector("#detailEditBtn"),null)
  }finally{window.close()}
 }
})
