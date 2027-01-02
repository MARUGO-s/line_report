import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { compileFunction } from "node:vm"
import { JSDOM } from "jsdom"
import { reconcileToreta, validateSnapshot, parseDateEvidence, type DateEvidence, type Snapshot, type ToretaRow, type NativeIdentity } from "../supabase/functions/_shared/reservation_cavacava_toreta_reconcile.ts"
const now = new Date("2027-01-07T02:00:00Z")
const t: ToretaRow={id:123,visit_at:"2027-01-07T09:00:00Z",customer_name:"テスト",customer_phone:"09000000000",party_size:2,route:"食べログWEB",plan:"席のみ",status:"active"}
const n: NativeIdentity={visit_at:"2027-01-07T18:00:00+09:00",customer_name:"テスト",customer_phone:"+819000000000",party_size:"2名",source:"tabelog",route:"食べログ"}
const snap=(rows:ToretaRow[],captured_at="2027-01-07T01:50:00Z"):Snapshot=>({visit_date:"2027-01-07",captured_at,rows})
const run=(native:NativeIdentity[],s:Snapshot|null)=>reconcileToreta(native,x=>x,s,now)
test("メールが先、Toretaにまだない予約を表示し続ける",()=>{
  const r=run([n],snap([]))
  assert.equal(r.items.length,1); assert.equal(r.items[0].label,"トレタ反映待ち"); assert.ok(r.uncertain)
})
test("同一の予約は二重にしない。電話予約は追加",()=>{
  const telephone={...t,id:124,customer_name:"電話受付",customer_phone:"09011111111",route:"電話予約",party_size:5}
  const r=run([n],snap([t,telephone]))
  assert.equal(r.items.length,2); assert.equal(r.items[0].label,"トレタ照合済"); assert.equal(r.items[1].label,"トレタのみ")
  assert.equal(r.items[1].toreta?.party_size,5); assert.equal(r.uncertain,false)
})
test("予約スクショは経路未特定、電話・氏名・日時・人数の完全一致だけで統合",()=>{
  const manual={...n,source:"manual",route:"予約スクショ"}
  const r=run([manual],snap([{...t,route:"電話予約"}]))
  assert.equal(r.items.length,1);assert.equal(r.items[0].label,"トレタ照合済")
  const diff=run([manual],snap([{...t,route:"電話予約",customer_name:"別人"}]))
  assert.equal(diff.items.length,2);assert.ok(diff.uncertain)
})
test("複数候補は勝手に統合しない",()=>{
  const r=run([n],snap([t,{...t,id:124}]))
  assert.equal(r.items.length,3); assert.ok(r.items.every(i=>i.label==="照合要確認"));assert.ok(r.uncertain)
})
test("変更の不一致はメール原本を残す",()=>{
  const r=run([n],snap([{...t,party_size:3}]))
  assert.equal(r.items.length,2);assert.ok(r.items.every(i=>i.label==="照合要確認"))
})
test("Toretaだけ取消済の場合は元予約を隠さず、確認と表示",()=>{
  const r=run([n],snap([{...t,status:"cancelled"}]))
  assert.equal(r.items.length,1);assert.equal(r.items[0].label,"トレタ取消・メール確認")
  assert.equal(run([],snap([{...t,status:"cancelled"}])).items.length,0)
})
test("先にメール取消が届いてもToretaの有効行は確認扱いとする",()=>{
  const r=reconcileToreta([],x=>x as NativeIdentity,snap([t]),now,[n])
  assert.equal(r.items.length,1);assert.equal(r.items[0].label,"メール取消・トレタ確認");assert.ok(r.uncertain)
})
test("未取得と確定ゼロを区別。古い電話予約は注記して残す",()=>{
  assert.equal(run([],null).fresh,false);assert.equal(run([],snap([])).fresh,true)
  const r=run([],snap([t],"2027-01-07T00:00:00Z"));assert.equal(r.fresh,false);assert.equal(r.items[0].label,"トレタ未確認")
})
test("対象日違い、重複番号、無効人数や欠落経路を拒否",()=>{
  for(const rows of [[t,t],[{...t,visit_at:"2027-01-08T09:00:00Z"}],[{...t,party_size:0}],[{...t,route:""}]]) {
    assert.equal(validateSnapshot(snap(rows),"2027-01-07"),null)
  }
  assert.ok(validateSnapshot(snap([]),"2027-01-07"))
})
test("別媒体の予約番号は同一視しない",()=>{
  const r=run([{...n,external_no:"1"}],snap([{...t,route:"一休Web",external_no:"1"}]))
  assert.equal(r.items.length,2);assert.ok(r.uncertain)
})
test("両読取経路で同じ照合を利用、対象店に限定、公開権限なし",()=>{
  const read=(p:string)=>readFileSync(new URL("../"+p,import.meta.url),"utf8")
  const admin=read("supabase/functions/admin-api/index.ts"),cron=read("supabase/functions/reservation-today-cron/index.ts")
  assert.match(admin,/if \(storeKey === CAVACAVA_TORETA_STORE\) \{[\s\S]*reconcileToreta/)
  assert.match(cron,/target.roomId === "mtalk-group-30" && storeKey === CAVACAVA_TORETA_STORE[\s\S]*reconcileToreta/)
  const migration=read("supabase/migrations/20261231005007_cavacava_toreta_daily_snapshots.sql")
  assert.match(migration,/enable row level security/)
  assert.match(migration,/revoke all .* from public, anon, authenticated/)
  assert.match(read("public/mtalk_schedule.html"),/raw.toreta_readonly/)
})

test("同じ媒体番号の日付変更は移動前後の一覧と当日まとめで候補として保持",()=>{
  for(const [oldDay,newDay] of [["2027-01-07","2027-01-08"],["2027-01-31","2027-02-01"]]){
    const oldT={...t,visit_at:oldDay+"T09:00:00Z",external_no:"MOVE"}
    const newN={...n,visit_at:newDay+"T18:00:00+09:00",external_no:"MOVE"}
    const evidence:DateEvidence[]=[{source:"tabelog",external_no:"MOVE",native_dates:[newDay],toreta_dates:[oldDay],latest_cancelled:false}]
    const localNow=new Date(oldDay+"T02:00:00Z")
    const snapshot=(day:string,rows:ToretaRow[]):Snapshot=>({visit_date:day,captured_at:localNow.toISOString(),rows})
    for(const [native,ss] of [[[],snapshot(oldDay,[oldT])],[[newN],snapshot(newDay,[])],[[newN],null]] as [NativeIdentity[],Snapshot|null][]){
      const result=reconcileToreta(native,x=>x,ss,localNow,[],evidence)
      assert.equal(result.items.length,1)
      assert.equal(result.items[0].label,"日付相違・照合要確認")
      assert.ok(result.uncertain)
    }
    const aligned:DateEvidence[]=[{...evidence[0],toreta_dates:[newDay]}]
    const result=reconcileToreta([newN],x=>x,snapshot(newDay,[{...oldT,visit_at:newN.visit_at}]),localNow,[],aligned)
    assert.equal(result.items.length,1);assert.equal(result.items[0].label,"トレタ照合済")
    const oldResult=reconcileToreta([],x=>x as NativeIdentity,snapshot(oldDay,[]),localNow,[],aligned)
    assert.equal(oldResult.items.length,0);assert.equal(oldResult.uncertain,false)
  }
})
test("別媒体・同じ氏名電話の別日予約は関連づけず、確認不能な媒体予約は候補とする",()=>{
  const evidence:DateEvidence[]=[{source:"ikyu",external_no:"MOVE",native_dates:["2027-01-08"],toreta_dates:[],latest_cancelled:false}]
  const r=reconcileToreta([],x=>x as NativeIdentity,snap([{...t,external_no:"MOVE"}]),now,[],evidence)
  assert.equal(r.items.length,1);assert.equal(r.items[0].label,"照合要確認")
  const phone=reconcileToreta([],x=>x as NativeIdentity,snap([{...t,route:"電話",external_no:"MOVE"}]),now,[],evidence)
  assert.equal(phone.items[0].label,"トレタのみ")
  assert.ok(!phone.uncertain)
})
test("同日一致でも別日の有効候補が残る限り確定としない",()=>{
  const evidence:DateEvidence[]=[{source:"tabelog",external_no:"MOVE",native_dates:["2027-01-07"],toreta_dates:["2027-01-07","2027-01-08"],latest_cancelled:false}]
  const r=reconcileToreta([{...n,external_no:"MOVE"}],x=>x,snap([{...t,external_no:"MOVE"}]),now,[],evidence)
  assert.equal(r.items.length,2);assert.ok(r.items.every(i=>i.label==="日付相違・照合要確認"))
})
test("日付照合RPCのエラー・不正データを確定としない",()=>{
  assert.equal(parseDateEvidence(null),null)
  assert.equal(parseDateEvidence([{source:"tabelog",external_no:"MOVE",native_dates:["bad"],toreta_dates:[],latest_cancelled:false}]),null)
  assert.equal(reconcileToreta([n],x=>x,snap([t]),now,[],null).items[0].label,"照合要確認")
})
test("月一覧・当日まとめが同じ日付照合RPCを使用して共通照合に渡す",()=>{
  const read=(p:string)=>readFileSync(new URL("../"+p,import.meta.url),"utf8")
  for(const file of ["admin-api","reservation-today-cron"]){
    const s=read("supabase/functions/"+file+"/index.ts")
    assert.match(s,/rpc\("cavacava_toreta_date_evidence"/)
    assert.match(s,/reconcileToreta\([\s\S]*?,dateEvidence,evidenceOk\)/)
  }
  const cron=read("supabase/functions/reservation-today-cron/index.ts")
  assert.match(cron,/r.syncStatus/)
  assert.match(read("public/mtalk_schedule.html"),/row.sync_status/)
})

test("実際の予約一覧・朝のカードと本文が日付変更の両日を要確認として表示",async()=>{
  const read=(p:string)=>readFileSync(new URL("../"+p,import.meta.url),"utf8")
  const cron=read("supabase/functions/reservation-today-cron/index.ts")
  const html=read("public/mtalk_schedule.html")
  const between=(a:string,b:string)=>{const start=cron.indexOf(a),end=cron.indexOf(b,start+a.length);assert.ok(start>=0&&end>start);return cron.slice(start,end)}
  const {buildTodayReservationChatCard:card,buildTodayReservationChatText:msg}=compileFunction(
    stripTypeScriptTypes(between("function buildTodayReservationChatCard(","function buildReservationRow(")+between("function jstDateLabel(","// --- date helpers (JST) ---"))+
    "\nreturn {buildTodayReservationChatCard,buildTodayReservationChatText};",["MAX_FLEX_ITEMS"]
  )(20)
  for(const [oldDay,newDay] of [["2027-01-07","2027-01-08"],["2027-01-31","2027-02-01"]]){
    const movedT={...t,visit_at:oldDay+"T09:00:00Z",external_no:"MOVE"}
    const movedN={...n,visit_at:newDay+"T18:00:00+09:00",external_no:"MOVE"}
    const evidence:DateEvidence[]=[{source:"tabelog",external_no:"MOVE",native_dates:[newDay],toreta_dates:[oldDay],latest_cancelled:false}]
    for(const day of [oldDay,newDay]){
      const old=day===oldDay
      const at=new Date(day+"T02:00:00Z")
      const value=reconcileToreta(old?[]:[movedN],x=>x,{visit_date:day,captured_at:at.toISOString(),rows:old?[movedT]:[]},at,[],evidence)
      assert.equal(value.items.length,1);assert.ok(value.uncertain)
      const entry=value.items[0]
      const row={id:123,source:old?"toreta":"tabelog",customer_name:"合成予約",visit_at:entry.native?.visit_at??entry.toreta!.visit_at,party_size_label:"2名",route_label:"食べログ",sync_status:entry.label,toreta_readonly:old}
      const {window}=new JSDOM(html,{url:"https://offline.invalid/mtalk_schedule.html?group_id=5&month="+day.slice(0,7),runScripts:"dangerously",
        beforeParse(w){Object.assign(w,{
          supabase:{createClient:()=>({auth:{getSession:async()=>({data:{session:{access_token:"synthetic"}}})}})},
          LINE_REPORT_PAGES:{adminApiUrl:(p:string)=>p},
          fetch:async(url:string,init?:RequestInit)=>{const path=new URL(url,"https://offline.invalid");assert.equal(path.origin,"https://offline.invalid");assert.equal(path.pathname,"/chat-schedule");assert.equal(init?.method??"GET","GET");return {ok:true,json:async()=>({reservations:[row],reservation_available:true,events:[],reservation_note:"日付相違・照合要確認の件数は重複候補を含みます。"})}}
        })}})
      try{
        await new Promise(r=>setTimeout(r,0))
        const section=window.document.querySelector("#day-"+day)
        assert.ok(section);assert.equal(section.querySelectorAll(".card-resv").length,1)
        assert.match(section.textContent!,/日付相違・照合要確認/)
      }finally{window.close()}
      const [year,month,dayNumber]=day.split("-").map(Number)
      const reservations=[{timeLabel:"18:00",customerName:"合成予約",partySizeLabel:"2名",routeLabel:"食べログ",syncStatus:entry.label}]
      const syncNote="反映待ち・日付相違・照合要確認を含む場合があります。件数は候補数です。"
      const built=card("Bistro CAVACAVA",{year,month,day:dayNumber},reservations,null,syncNote)
      assert.match(built.header.subtitle,/1候補/)
      assert.match(built.sections[0].items[0].note,/日付相違・照合要確認/)
      assert.match(msg("Bistro CAVACAVA",{year,month,day:dayNumber},reservations,syncNote),/1候補[\s\S]*日付相違・照合要確認/)
    }
  }
})

test("メール照会失敗でも取得済み電話予約を消さず、候補と表示する",()=>{
  const phone={...t,id:999,route:"電話",customer_name:"電話予約",customer_phone:"09099999999"}
  const r=reconcileToreta([n],x=>x,snap([t,phone]),now,[],[],false)
  assert.equal(r.items.length,2)
  assert.ok(r.uncertain)
  assert.ok(r.items.every(i=>i.label==="照合要確認"))
  assert.equal(r.items[1].toreta?.id,999)
})

test("CAVACAVAの予約詳細は予約経路と取込元を分離し、照合後も原本の取込元を維持", async () => {
  const html = readFileSync(new URL("../public/mtalk_schedule.html", import.meta.url), "utf8")
  const cases = [
    {source: "toreta", route_label: "電話予約", sync_status: "トレタのみ", expected: "Web（トレタ・Dot同期）"},
    {source: "toreta", route_label: "一休Web", sync_status: "照合要確認", expected: "Web（トレタ・Dot同期）"},
    {source: "tabelog", route_label: "食べログ", sync_status: "トレタ反映待ち", expected: "メール（食べログ）"},
    {source: "tabelog", route_label: "食べログWEB", sync_status: "トレタ照合済", expected: "メール（食べログ）"},
    {source: "ikyu", route_label: "一休Web", sync_status: "照合要確認", expected: "メール（一休）"},
    {source: "manual", route_label: "電話予約", sync_status: "トレタ照合済", expected: "Mトーク登録（手入力・画像等）"},
    {source: "unknown", route_label: "一休Web", sync_status: "", expected: "不明"},
  ]
  for (const store_key of ["bistrocavacava", "other_store"]) {
    for (const [i, entry] of cases.entries()) {
      const row = {id: i + 1, customer_name: "合成予約", visit_at: "2027-01-09T02:30:00Z", party_size_label: "2名",
        toreta_readonly: entry.source === "toreta" || entry.sync_status === "トレタ照合済", ...entry}
      const {window} = new JSDOM(html, {url: "https://offline.invalid/mtalk_schedule.html?group_id=5&month=2027-01", runScripts: "dangerously",
        beforeParse(w) {Object.assign(w, {
          supabase: {createClient: () => ({auth: {getSession: async () => ({data: {session: {access_token: "synthetic"}}})}})},
          LINE_REPORT_PAGES: {adminApiUrl: (p: string) => p},
          fetch: async (url: string, init?: RequestInit) => {
            const path = new URL(url, "https://offline.invalid")
            assert.equal(path.origin, "https://offline.invalid")
            assert.equal(init?.method ?? "GET", "GET")
            if (path.pathname === "/chat-schedule/reservation-history") return {ok: true, json: async () => ({items: [], summary: {}})}
            assert.equal(path.pathname, "/chat-schedule")
            return {ok: true, json: async () => ({store_key, reservations: [row], reservation_available: true, events: []})}
          }
        })}})
      try {
        await new Promise(r => setTimeout(r, 0))
        const card = window.document.querySelector<HTMLButtonElement>(".card-resv")
        assert.ok(card)
        card.click()
        await new Promise(r => setTimeout(r, 0))
        const detail = new Map([...window.document.querySelectorAll("#detailSheet .row")].map(e => [e.firstElementChild?.textContent, e.lastElementChild?.textContent]))
        assert.equal(detail.get("経路"), entry.route_label)
        assert.equal(detail.get("取込元"), store_key === "bistrocavacava" ? entry.expected : undefined)
        assert.equal(detail.get("同期状態"), entry.sync_status || undefined)
        assert.equal(Boolean(window.document.querySelector("#detailEditBtn")), !row.toreta_readonly)
      } finally {window.close()}
    }
  }
})
