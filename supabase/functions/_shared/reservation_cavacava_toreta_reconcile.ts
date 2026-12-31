// CAVACAVA only. Never mutate or suppress original inbound events.
// A full Toreta snapshot is a supplemental read model, not an inbox.
export const CAVACAVA_TORETA_STORE = "bistrocavacava"
export const CAVACAVA_TORETA_START = "2026-12-31"
export const CAVACAVA_TORETA_TABLE = "cavacava_toreta_daily_snapshots"
export type ToretaRow = {
  id: number; visit_at: string; customer_name: string; customer_phone: string;
  party_size: number; route: string; plan: string; status: "active" | "cancelled";
  external_no?: string; tables?: string;
}
export type Snapshot = { visit_date: string; captured_at: string; rows: ToretaRow[] }
export type NativeIdentity = {
  visit_at: string; customer_name: string; customer_phone: string;
  party_size: unknown; source: string; route: string; external_no?: string;
}
export type SyncLabel =
  | "トレタ照合済" | "トレタのみ" | "トレタ反映待ち" | "照合要確認"
  | "トレタ取消・メール確認" | "メール取消・トレタ確認" | "トレタ未確認"
  | "日付相違・照合要確認"
// Only media+external number are cross-date keys. Never use a name/phone across days.
export type DateEvidence = {
  source: "tabelog" | "ikyu"; external_no: string;
  native_dates: string[]; toreta_dates: string[];
  latest_cancelled: boolean;
}
export function parseDateEvidence(raw: unknown): DateEvidence[] | null {
  if (!Array.isArray(raw) || raw.length >= 1000) return null
  const seen = new Set<string>()
  for (const row of raw) {
    if (!row || !["tabelog","ikyu"].includes(row.source) ||
        typeof row.external_no !== "string" || !row.external_no.trim() ||
        typeof row.latest_cancelled !== "boolean" ||
        ![row.native_dates,row.toreta_dates].every(days=>Array.isArray(days)&&
          days.every(day=>typeof day==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(day)))) return null
    const key = row.source + ":" + row.external_no
    if (seen.has(key)) return null
    seen.add(key)
  }
  return raw as DateEvidence[]
}
export type SyncItem<T> = { native: T | null; toreta: ToretaRow | null; label: SyncLabel }
export function jstKey(iso: string): string {
  const n = Date.parse(iso)
  return Number.isFinite(n) ? new Date(n + 9 * 3600000).toISOString().slice(0, 10) : ""
}
const txt = (v: unknown) => String(v ?? "").normalize("NFKC").trim()
const name = (v: unknown) => txt(v).toLowerCase().replace(/\s/g, "").replace(/様$/, "")
const phone = (v: unknown) => {
  const n = txt(v).replace(/[^0-9+]/g, "")
  return /^\+81[1-9]/.test(n) ? "0" + n.slice(3) : n.replace(/^\+/, "")
}
const pax = (v: unknown) => {
  const m = txt(v).match(/^(\d+)(?:名|人|P)?$/i)
  return m && +m[1] > 0 ? +m[1] : null
}
const media = (v: unknown) => {
  const s = txt(v).toLowerCase()
  if (/食べログ|tabelog/.test(s)) return "tabelog"
  if (/一休|ikyu/.test(s)) return "ikyu"
  if (/電話|tel|phone/.test(s)) return "telephone"
  if (!s || ["manual","手入力","予約スクショ","予約画像"].includes(s)) return ""
  return s
}
export function explicitCancellation(type: unknown, detail: unknown): boolean {
  const re=/(取消|取り消し|キャンセル|cancel)/i
  if (re.test(txt(type))) return true
  try {
    const d=typeof detail==="string"?JSON.parse(detail):detail
    if (!d || typeof d!=="object") return false
    return ["status","reservationStatus","action","eventType","mailType","subject","title","summary"].some(k=>re.test(txt(d[k])))
  } catch { return false }
}
export function externalReservationNo(detail: unknown): string {
  try {
    const d = typeof detail === "string" ? JSON.parse(detail) : detail
    if (!d || typeof d !== "object") return ""
    return txt(d.reservationNo ?? d.reservationNumber ?? d.reservation_no ?? d.bookingNumber)
  } catch { return "" }
}
function nativeRoute(n: NativeIdentity): string {
  return n.source === "tabelog" || n.source === "ikyu" ? n.source : media(n.route)
}
function sameRoute(n: NativeIdentity, t: ToretaRow): boolean {
  const a = nativeRoute(n), b = media(t.route)
  return !a || a === b
}
function sameCore(n: NativeIdentity, t: ToretaRow): boolean {
  return sameRoute(n, t) &&
    Number.isFinite(Date.parse(n.visit_at)) && Date.parse(n.visit_at) === Date.parse(t.visit_at) &&
    !!name(n.customer_name) && name(n.customer_name) === name(t.customer_name) &&
    phone(n.customer_phone).length >= 8 && phone(n.customer_phone) === phone(t.customer_phone) &&
    pax(n.party_size) === t.party_size
}
function sameExternal(n: NativeIdentity, t: ToretaRow): boolean {
  const m = nativeRoute(n)
  return (m === "tabelog" || m === "ikyu") && m === media(t.route) &&
    !!txt(n.external_no) && txt(n.external_no) === txt(t.external_no)
}
function suspect(n: NativeIdentity, t: ToretaRow): boolean {
  return sameExternal(n,t) || (
    jstKey(n.visit_at) === jstKey(t.visit_at) &&
    (!!name(n.customer_name) && name(n.customer_name) === name(t.customer_name) ||
    phone(n.customer_phone).length >= 8 && phone(n.customer_phone) === phone(t.customer_phone))
  )
}
export function validateSnapshot(raw: unknown, day: string): Snapshot | null {
  if (!raw || typeof raw !== "object") return null
  const s = raw as Snapshot
  if (s.visit_date !== day || !Number.isFinite(Date.parse(s.captured_at)) ||
    !Array.isArray(s.rows) || s.rows.length > 250) return null
  const ids = new Set<number>()
  for (const r of s.rows) {
    if (!r || !Number.isSafeInteger(r.id) || r.id <= 0 || ids.has(r.id) ||
      jstKey(r.visit_at) !== day || !Number.isSafeInteger(r.party_size) || r.party_size < 1 ||
      r.party_size > 250 || !["active", "cancelled"].includes(r.status) ||
      typeof r.customer_name !== "string" || typeof r.customer_phone !== "string" ||
      typeof r.route !== "string" || typeof r.plan !== "string" || !r.route.trim() ||
      !r.customer_name.trim()) return null
    ids.add(r.id)
  }
  return s
}
export function isFresh(s: Snapshot, now = new Date()): boolean {
  const age = now.getTime() - Date.parse(s.captured_at)
  const today = jstKey(now.toISOString())
  return age >= -60000 && age <= (s.visit_date === today ? 45 * 60000 : 48 * 3600000)
}
export function reconcileToreta<T>(
  nativeRows: T[], identify: (n:T)=>NativeIdentity, snapshot: Snapshot | null,
  now = new Date(), cancelled: NativeIdentity[] = [], dateEvidence: DateEvidence[] | null = [], nativeEvidenceAvailable = true
): { items: SyncItem<T>[]; uncertain: boolean; fresh: boolean } {
  const dateEvidenceMap = new Map((dateEvidence??[]).map(r=>[r.source+":"+txt(r.external_no),r]))
  const dateConflict = (route:string,no:unknown,visitAt:string): boolean => {
    if (!txt(no) || !["tabelog","ikyu"].includes(route)) return false
    const evidence = dateEvidenceMap.get(route+":"+txt(no))
    if (!evidence) return false
    const current = jstKey(visitAt)
    return [...evidence.native_dates,...evidence.toreta_dates].some(day=>day!==current)
  }
  const cancellationConflict = (route:string,no:unknown) =>
    !!txt(no)&&dateEvidenceMap.get(route+":"+txt(no))?.latest_cancelled===true
  const nativeDateConflict = (n:NativeIdentity) => dateConflict(nativeRoute(n),n.external_no,n.visit_at)
  const toretaDateConflict = (t:ToretaRow) => dateConflict(media(t.route),t.external_no,t.visit_at)
  if (!snapshot) return {
    items:nativeRows.map(native=>({native,toreta:null,label:nativeDateConflict(identify(native))?"日付相違・照合要確認":"トレタ未確認"})),
    uncertain:true, fresh:false,
  }
  const fresh = isFresh(snapshot,now)
  const natives = nativeRows.map(identify)
  // External reference is not sufficient for a silently merged row if key details disagree.
  // Changed or cancelled bookings must remain visible until the correction is confirmed.
  const exact = (n:NativeIdentity,t:ToretaRow) =>
    sameCore(n,t) && (!(n.external_no && t.external_no) || sameExternal(n,t))
  const nMatches = natives.map(n=>snapshot.rows.map((t,i)=>exact(n,t)?i:-1).filter(i=>i>=0))
  const tMatches = snapshot.rows.map((t)=>natives.map((n,i)=>exact(n,t)?i:-1).filter(i=>i>=0))
  const consumed = new Set<number>()
  let uncertain = !fresh || dateEvidence===null || !nativeEvidenceAvailable
  const mailCancelled=(t:ToretaRow)=>cancellationConflict(media(t.route),t.external_no)||
    cancelled.some(n=>sameExternal(n,t)||sameCore(n,t))
  const items: SyncItem<T>[] = nativeRows.map((native,i)=>{
    const hits = nMatches[i]
    if (nativeDateConflict(natives[i]) || hits.some(h=>toretaDateConflict(snapshot.rows[h]))) {
      uncertain=true
      // Preserve both candidates; a same-day exact match cannot resolve a different active day.
      return {native,toreta:null,label:"日付相違・照合要確認"}
    }
    if (hits.length === 1 && tMatches[hits[0]].length === 1) {
      const t = snapshot.rows[hits[0]]
      consumed.add(hits[0])
      if (t.status === "cancelled") {
        uncertain=true
        return {native,toreta:t,label:"トレタ取消・メール確認"}
      }
      if (!nativeEvidenceAvailable || (["tabelog","ikyu"].includes(nativeRoute(natives[i])) &&
          (dateEvidence===null ||
           (!!txt(natives[i].external_no||t.external_no) &&
            !dateEvidenceMap.has(nativeRoute(natives[i])+":"+txt(natives[i].external_no||t.external_no)))))) {
        uncertain=true
        return {native,toreta:t,label:"照合要確認"}
      }
      if (mailCancelled(t)) { uncertain=true; return {native,toreta:t,label:"メール取消・トレタ確認"} }
      return {native,toreta:t,label:fresh?"トレタ照合済":"トレタ未確認"}
    }
    const ambiguity = snapshot.rows.some(t=>suspect(natives[i],t))
    uncertain = true
    return {native,toreta:null,label:ambiguity||!nativeEvidenceAvailable?"照合要確認":fresh?"トレタ反映待ち":"トレタ未確認"}
  })
  for (let i=0;i<snapshot.rows.length;i++) {
    const t=snapshot.rows[i]
    if (consumed.has(i) || t.status !== "active") continue
    const crossDay = toretaDateConflict(t)
    // A web booking without a stable number cannot be declared independent of an
    // email on a different day. Phone bookings stay independent.
    const webUnresolved = fresh && ["tabelog","ikyu"].includes(media(t.route)) &&
      (!txt(t.external_no) || dateEvidence===null || !dateEvidenceMap.has(media(t.route)+":"+txt(t.external_no)))
    const ambiguous = !nativeEvidenceAvailable || webUnresolved || natives.some(n=>suspect(n,t))
    if (crossDay || ambiguous || mailCancelled(t)) uncertain=true
    items.push({native:null,toreta:t,label:crossDay?"日付相違・照合要確認":mailCancelled(t)?"メール取消・トレタ確認":ambiguous?"照合要確認":fresh?"トレタのみ":"トレタ未確認"})
  }
  return {items,uncertain,fresh}
}
