// Private CAVACAVA history only. Never use another store or silently equate identities.
export function toretaNameKey(value:unknown):string {
  return String(value??"").normalize("NFKC").toLowerCase().replace(/\s/g,"").replace(/様$/,"")
}
export function toretaPhoneKey(value:unknown):string {
  const p=String(value??"").normalize("NFKC").replace(/[^0-9+]/g,"")
  return /^\+81[1-9]/.test(p)?"0"+p.slice(3):p.replace(/^\+/,"")
}
type Row=Record<string,unknown>
const obj=(v:unknown):v is Row=>!!v&&typeof v==="object"&&!Array.isArray(v)
export function toretaDetail(row:unknown):Row|null {
  if(!obj(row))return null
  const id=Number(row.id??row.toreta_id)
  if(!Number.isSafeInteger(id)||id<=0)return null
  const remarks=typeof row.remarks_text==="string"&&row.remarks_text.length<=20000?row.remarks_text:null
  const history=row.history
  const at=String(row.history_captured_at??row.detail_captured_at??"")
  const verified=Array.isArray(history)&&history.length>=1&&history.length<=200&&Number.isFinite(Date.parse(at))&&
    history.every(h=>obj(h)&&typeof h.kind==="string"&&!!h.kind&&typeof h.recorded_at_label==="string"&&!!h.recorded_at_label&&typeof h.staff==="string"&&typeof h.body==="string"&&h.body.length<=20000)
  return {toreta_id:id,origin:"トレタWebからDotが同期",tables:typeof row.tables==="string"?row.tables:"",
    remarks_text:remarks,history:verified?history:null,history_captured_at:verified?at:null}
}
export function uniqueToretaProfile(rows:Row[],name:unknown,phone:unknown):Row|null{
  const p=toretaPhoneKey(phone),n=toretaNameKey(name)
  if(p.length<8||!n)return null
  const hits=rows.filter(r=>String(r.phone_key??"")===p&&[r.display_name,r.phonetic_name,r.formal_name].some(x=>toretaNameKey(x)===n))
  return hits.length===1?hits[0]:null
}
const media=(s:unknown)=>{
  const k=toretaNameKey(s)
  if(/食べログ|tabelog/.test(k))return "tabelog"
  if(/一休|ikyu/.test(k))return "ikyu"
  if(/電話|tel|phone/.test(k))return "telephone"
  return k
}
export function selectedToretaId(rows:Row[],target:Row,source:string):number|null {
  if(source==="toreta")return Number(target.id??target.toreta_id)||null
  const time=Date.parse(String(target.visit_at??"")),pax=Number(String(target.party_size_label??"").match(/^(\d+)/)?.[1]||0)
  if(!Number.isFinite(time)||!pax)return null
  const route=source==="tabelog"||source==="ikyu"?source:media(target.route_label)
  const matches=rows.filter(r=>Date.parse(String(r.visit_at??""))===time&&Number(r.party_size)===pax&&
    (!route||["manual","手入力","予約スクショ","予約画像"].includes(route)||media(r.route)===route))
  return matches.length===1?Number(matches[0].toreta_id):null
}
export function toretaCustomerHistoryResponse(profile:Row,rows:Row[],target:Row,source:string,now=Date.now()):Row{
  const id=selectedToretaId(rows,target,source)
  const prior=rows.filter(r=>Number(r.toreta_id)!==id)
  const items=prior.map(r=>{
    const raw=String(r.status_label??""),time=Date.parse(String(r.visit_at??""))
    const cancelled=/^(cancelled|canceled|キャンセル|取消)$/i.test(raw)
    const visited=/^(arrived|completed|checked out|来店済み|来店済|退店済み|退店済)$/i.test(raw)&&time<now
    const future=Number.isFinite(time)&&time>=now
    const status_label=cancelled?"キャンセル":visited?"来店済み":future?"今後の予約（"+raw+"）":"過去予約・来店未確認（"+raw+"）"
    return {source:"toreta",id:r.toreta_id,visit_at:r.visit_at,party_size_label:String(r.party_size)+"名",route_label:r.route,plan_label:r.plan,
      status_label,cancelled,visited,future,toreta_detail:toretaDetail(r)}
  }).sort((a,b)=>Date.parse(String(b.visit_at))-Date.parse(String(a.visit_at)))
  return {history_source:"toreta",history_note:"トレタWebからDotが同期（CAVACAVAのみ）",captured_at:profile.captured_at,
    current_toreta_id:id,customer_name:profile.display_name,total:items.length,summary:{
      reservation_count:items.filter(i=>!i.future&&!i.cancelled).length,
      visit_count:items.filter(i=>i.visited&&!i.cancelled).length,
      future_count:items.filter(i=>i.future&&!i.cancelled).length,
      cancelled_count:items.filter(i=>i.cancelled).length,
    },items}
}
