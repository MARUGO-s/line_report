import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { PGlite } from "@electric-sql/pglite"
import { JSDOM } from "jsdom"
import { toretaDetail, uniqueToretaProfile, selectedToretaId, toretaCustomerHistoryResponse } from "../supabase/functions/admin-api/cavacava_toreta_history.ts"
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
