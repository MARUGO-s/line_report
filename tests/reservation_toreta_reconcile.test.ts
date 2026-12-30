import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { reconcileToreta, validateSnapshot, type Snapshot, type ToretaRow, type NativeIdentity } from "../supabase/functions/_shared/reservation_cavacava_toreta_reconcile.ts"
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
  const migration=read("supabase/migrations/20261230234252_cavacava_toreta_daily_snapshots.sql")
  assert.match(migration,/enable row level security/)
  assert.match(migration,/revoke all .* from public, anon, authenticated/)
  assert.match(read("public/mtalk_schedule.html"),/raw.toreta_readonly/)
})
