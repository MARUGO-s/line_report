import { CAVACAVA_TORETA_STORE, CAVACAVA_TORETA_TABLE, externalReservationNo, explicitCancellation, parseDateEvidence, reconcileToreta, type NativeIdentity, validateSnapshot } from "../_shared/reservation_cavacava_toreta_reconcile.ts"
import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.44.0"
import { resolveStorePartitionKeyForRoom } from "../_shared/receipt_report_aggregate.ts"
import { recordLineWebhookDeliveryLog } from "../_shared/line_webhook_delivery_log.ts"
import { isBlockedByMarugosecondLockdown } from "../_shared/line_client.ts"
import { type ChatCard, postChatCardIndependent, resolveChatGroupId } from "../_shared/chat_bridge.ts"
import { isMtalkSyntheticRoomId } from "../_shared/mtalk_room_id.ts"
import { loadMtalkStoreBot } from "../_shared/mtalk_room_settings.ts"
import { resolveReceiptNamePartitionKey } from "../_shared/receipt_store_name_resolve.ts"
import { buildReservationCalendarPageUrl } from "../_shared/reservation_calendar_link.ts"
import {
  constantTimeEqualSecret,
  isInternalCronAuthorized,
} from "../_shared/internal_cron_auth.ts"
import {
  pilotStorePartitionKeysMatch,
  resolveReceiptSheetsStoreDisplayName,
} from "../_shared/receipt_sheets_store_catalog.ts"

type DbClient = ReturnType<typeof createClient>

const JST_OFFSET_MS = 9 * 60 * 60 * 1000
// 送信時刻が未設定(NULL)のルームは当日18:00を既定とする。
const DEFAULT_ALERT_HOUR_JST = 18
const DEFAULT_ALERT_MINUTE_JST = 0
const CANCELLATION_RE = /(キャンセル|取消|取り消し|cancel|cancelled|canceled)/i
const MAX_FLEX_ITEMS = 40

type ReservationSource = "tabelog" | "ikyu"

type NormalizedReservation = {
  source: ReservationSource | "manual" | "toreta"
  customerPhone?: string
  externalNo?: string
  syncStatus?: string
  storeKey: string | null
  storeName: string | null
  visitAtIso: string
  timeLabel: string | null
  customerName: string | null
  partySizeLabel: string | null
  routeLabel: string
  planLabel: string | null
  allergyLabel: string | null
}

Deno.serve(async (req) => {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? ""
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  const lineAccessToken = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN") ?? ""
  if (!supabaseUrl || !serviceRoleKey) {
    return json({ ok: false, error: "SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing." }, 500)
  }

  const testSpec = parseTestRequest(req)
  if (testSpec) {
    return await handleTestSend(testSpec, { supabaseUrl, serviceRoleKey, lineAccessToken })
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey) as unknown as DbClient
  if (!(await isInternalCronAuthorized(req, supabase))) {
    return json({ ok: false, error: "Unauthorized" }, 401)
  }

  if (!lineAccessToken) {
    return json({ ok: true, skipped: true, reason: "missing_line_channel_access_token" }, 200)
  }

  const now = new Date()
  const jst = toJstDateParts(now)

  const { data: roomSettings, error: settingsError } = await supabase
    .from("room_summary_settings")
    .select("room_id, is_enabled, today_reservation_alert_enabled, today_reservation_alert_hour, today_reservation_alert_minute, receipt_report_store_partition_key, room_name")
  if (settingsError) {
    return json({ ok: false, error: `Failed to load room_summary_settings: ${settingsError.message}` }, 500)
  }

  // いまこの瞬間(JST)に送るべきルームを抽出（時刻一致＋トグルON＋ルーム有効）。
  const targetRooms: Array<{ roomId: string; storeKey: string; roomName: string }> = []
  for (const row of (Array.isArray(roomSettings) ? roomSettings : [])) {
    const roomId = String(row.room_id ?? "").trim()
    if (!roomId) continue
    if (row.today_reservation_alert_enabled !== true) continue
    if (row.is_enabled === false) continue
    const h = row.today_reservation_alert_hour != null ? Number(row.today_reservation_alert_hour) : DEFAULT_ALERT_HOUR_JST
    const m = row.today_reservation_alert_minute != null ? Number(row.today_reservation_alert_minute) : DEFAULT_ALERT_MINUTE_JST
    if (jst.hour !== h || jst.minute !== m) continue
    targetRooms.push({
      roomId,
      storeKey: String(row.receipt_report_store_partition_key ?? "").trim(),
      roomName: String(row.room_name ?? "").trim(),
    })
  }

  const nowJst = `${toJstDateString(jst.year, jst.month, jst.day)} ${pad2(jst.hour)}:${pad2(jst.minute)}`
  if (targetRooms.length === 0) {
    return json({ ok: true, skipped: true, reason: "no_rooms_scheduled_now", now_jst: nowJst }, 200)
  }

  // 当日(JST)の予約を1度だけ取得し、各ルームの店舗で絞り込む。
  const today = { year: jst.year, month: jst.month, day: jst.day }
  const range = jstDayUtcRange(today.year, today.month, today.day)
  const targetDate = toJstDateString(today.year, today.month, today.day)
  const reservations = await loadReservationsInRange(supabase, range.startIso, range.endIso)

  const sent: string[] = []
  const skipped: Array<{ room_id: string; reason: string }> = []
  const errors: string[] = []
  const chatPosted: string[] = []
  const chatErrors: string[] = []

  for (const target of targetRooms) {
    let storeKey = target.storeKey
    if (!storeKey) {
      storeKey = String((await resolveStorePartitionKeyForRoom(supabase, target.roomId)) ?? "").trim()
    }
    if (!storeKey) {
      skipped.push({ room_id: target.roomId, reason: "store_not_resolved" })
      continue
    }

    let matched = reservations
      .filter((r) => r.storeKey && pilotStorePartitionKeysMatch(r.storeKey, storeKey))
      .sort((a, b) => a.visitAtIso.localeCompare(b.visitAtIso))
    let syncNote: string | null = null
    if (target.roomId === "mtalk-group-30" && storeKey === CAVACAVA_TORETA_STORE) {
      const {data,error} = await supabase.from(CAVACAVA_TORETA_TABLE)
        .select("visit_date,captured_at,rows").eq("visit_date",targetDate).maybeSingle()
      const evidence=await supabase.rpc("cavacava_toreta_native_inputs",{p_start:range.startIso,p_end:range.endIso})
      const dateResult=await supabase.rpc("cavacava_toreta_date_evidence",{p_start:range.startIso,p_end:range.endIso})
      const dateEvidence=dateResult.error?null:parseDateEvidence(dateResult.data)
      const cancelledCavacava:NativeIdentity[]=[]
      const evidenceOk=!evidence.error&&Array.isArray(evidence.data)&&evidence.data.length<1000
      if (evidenceOk) {
        const freshNative:NormalizedReservation[]=[]
        for (const row of evidence.data as Record<string,unknown>[]) {
          const source=String(row.source??"")
          if (source!=="tabelog"&&source!=="ikyu"&&source!=="manual") continue
          const detail=parseDetail(String(row.reservation_detail??""))
          if (source!=="manual"&&explicitCancellation(row.reservation_type,row.reservation_detail)) {
            cancelledCavacava.push({visit_at:String(row.visit_at??""),customer_name:String(detail?.customerName??row.customer_name??""),
              customer_phone:String(row.customer_phone??""),party_size:partySizeLabel(detail?.partySize),source,route:source,
              external_no:externalReservationNo(row.reservation_detail)})
          }
          if (row.manual_hidden===true || explicitCancellation(row.reservation_type,row.reservation_detail)) continue
          const normalized=source==="manual"?normalizeManualReservationRow(row):
            (source==="tabelog"||source==="ikyu")?normalizeReservationRow(source,row):null
          if (normalized) freshNative.push({...normalized,storeKey:CAVACAVA_TORETA_STORE})
        }
        matched=freshNative
      }
      const result = reconcileToreta(matched, n=>({
        visit_at:n.visitAtIso,customer_name:n.customerName??"",customer_phone:n.customerPhone??"",
        party_size:n.partySizeLabel,source:n.source,route:n.routeLabel,external_no:n.externalNo,
      }),error?null:validateSnapshot(data,targetDate), new Date(), cancelledCavacava,dateEvidence,evidenceOk)
      matched = result.items.map(entry=>{
        if (entry.native) return {...entry.native,syncStatus:entry.label}
        const t = entry.toreta!
        return {source:"toreta",storeKey,storeName:"Bistro CAVACAVA",visitAtIso:t.visit_at,
          timeLabel:reservationTimeLabel(null,t.visit_at),customerName:t.customer_name,
          partySizeLabel:String(t.party_size)+"名",routeLabel:t.route,planLabel:t.plan||null,
          allergyLabel:"トレタで確認",syncStatus:entry.label}
      }).sort((a,b)=>a.visitAtIso.localeCompare(b.visitAtIso)) as NormalizedReservation[]
      syncNote = !result.fresh ? "トレタ未確認（メール分または前回情報）。予約台帳を確認してください。"
        : !evidenceOk ? "メール照合未確認（取得済み予約も表示）。予約台帳を確認してください。"
        : dateEvidence===null ? "日付照合未確認（現在の取得分）。予約台帳を確認してください。"
        : result.uncertain ? "反映待ち・日付相違・照合要確認を含む場合があります。件数は候補数です。"
        : "トレタとM-talkの照合済（電話予約を含む）。"
    }

    // 同時実行での二重送信を防ぐため、先に重複防止行を確保してから送信する。
    const { error: insertError } = await supabase
      .from("reservation_today_alert_logs")
      .insert({
        room_id: target.roomId,
        target_date: targetDate,
        store_partition_key: storeKey,
        reservation_count: matched.length,
        sent_at: now.toISOString(),
      })
    if (insertError) {
      if (String(insertError.code ?? "") === "23505") {
        skipped.push({ room_id: target.roomId, reason: "already_sent_today" })
      } else {
        errors.push(`${target.roomId}: failed to reserve log (${insertError.message})`)
      }
      continue
    }

    const storeDisplayName = resolveReceiptSheetsStoreDisplayName(storeKey)
      ?? matched.find((r) => r.storeName)?.storeName
      ?? null
    const calendarUrl = await buildTodayReservationCalendarUrl(supabase, storeKey, today)

    // トークは LINE と独立。同じトークへは1日1回だけ送る。
    const chatGroupId = await resolveChatGroupId(supabase, target.roomId)
    const mtalkRoom = isMtalkSyntheticRoomId(target.roomId)
    if (chatGroupId) {
      const asUser = mtalkRoom ? await loadMtalkStoreBot(supabase, storeKey) : null
      const chatResult = await postChatCardIndependent(supabase, {
        groupId: chatGroupId,
        kind: "reservation_today",
        dedupeKey: targetDate,
        text: buildTodayReservationChatText(storeDisplayName, today, matched, syncNote),
        cards: [buildTodayReservationChatCard(storeDisplayName, today, matched, calendarUrl, syncNote)],
        asUser,
      })
      if (!chatResult.ok) {
        console.error(`chat card post failed for ${target.roomId}:`, chatResult.error)
        chatErrors.push(`${target.roomId}: ${chatResult.error}`)
      } else if (!chatResult.skipped) {
        chatPosted.push(target.roomId)
      }
    }

    if (matched.length === 0) {
      skipped.push({ room_id: target.roomId, reason: "zero_reservations" })
      continue
    }

    if (mtalkRoom) {
      sent.push(target.roomId)
      continue
    }

    const flex = buildTodayReservationFlex(storeDisplayName, today, matched, calendarUrl)
    const sendResult = await sendLinePushMessages(target.roomId, [flex], resolveStoreLineToken(storeKey, lineAccessToken), storeKey)
    if (!sendResult.ok) {
      // LINE 失敗時だけ LINE 用ログを取り消す。トークはすでに単独送信済み。
      try {
        await supabase
          .from("reservation_today_alert_logs")
          .delete()
          .eq("room_id", target.roomId)
          .eq("target_date", targetDate)
      } catch (_e) { /* noop */ }
      errors.push(`${target.roomId}: ${sendResult.error}`)
      continue
    }
    sent.push(target.roomId)
  }

  return json({
    ok: true,
    now_jst: nowJst,
    target_date: targetDate,
    target_room_count: targetRooms.length,
    reservation_total: reservations.length,
    sent_room_count: sent.length,
    skipped_room_count: skipped.length,
    error_count: errors.length,
    sent_room_ids: sent,
    chat_posted_room_ids: chatPosted,
    chat_errors: chatErrors,
    skipped,
    errors,
  }, 200)
})

async function loadReservationsInRange(
  supabase: DbClient,
  startIso: string,
  endIso: string,
): Promise<NormalizedReservation[]> {
  const sources: ReservationSource[] = ["tabelog", "ikyu"]
  const tables: Record<ReservationSource, string> = {
    tabelog: "tabelog_reservation_visit_events",
    ikyu: "ikyu_reservation_visit_events",
  }
  const results = await Promise.all(sources.map((source) =>
    supabase
      .from(tables[source])
      .select("gmail_message_id, customer_name, visit_at, created_at, reservation_type, reservation_detail, manual_hidden")
      .gte("visit_at", startIso)
      .lt("visit_at", endIso)
      .order("visit_at", { ascending: true })
      .limit(2000)
      .then((res) => ({ source, res }))
  ))

  const out: NormalizedReservation[] = []
  for (const { source, res } of results) {
    if (res.error) {
      console.error(`Failed to load ${source} reservations:`, res.error.message)
      continue
    }
    for (const row of (Array.isArray(res.data) ? res.data : [])) {
      const normalized = normalizeReservationRow(source, row as Record<string, unknown>)
      if (normalized) out.push(normalized)
    }
  }

  // 手入力（管理画面で追加した）予約も本日分に含める。非表示(manual_hidden=ソフト削除)は除外。
  const manualRes = await supabase
    .from("manual_reservation_visit_events")
    .select("customer_name, visit_at, created_at, reservation_type, reservation_detail, manual_store_key, manual_hidden")
    .gte("visit_at", startIso)
    .lt("visit_at", endIso)
    .order("visit_at", { ascending: true })
    .limit(2000)
  if (manualRes.error) {
    console.error("Failed to load manual reservations:", manualRes.error.message)
  } else {
    for (const row of (Array.isArray(manualRes.data) ? manualRes.data : [])) {
      const record = row as Record<string, unknown>
      if (record.manual_hidden === true) continue
      const normalized = normalizeManualReservationRow(record)
      if (normalized) out.push(normalized)
    }
  }

  return out
}

function normalizeReservationRow(
  source: ReservationSource,
  row: Record<string, unknown>,
): NormalizedReservation | null {
  // キャンセル・非表示は元メールの本文に関係なく除外（予約カレンダーと同じ判定）。
  if (row.manual_hidden === true) return null
  const visitAtIso = String(row.visit_at ?? row.created_at ?? "").trim()
  if (!visitAtIso) return null
  const reservationType = String(row.reservation_type ?? "")
  const rawDetail = String(row.reservation_detail ?? "")
  const detail = parseDetail(rawDetail)

  if (looksCancelled(reservationType, rawDetail, detail)) return null

  const storeName = normalizeText(detail?.storeName, 90)
  const storeKey = storeName ? resolveReceiptNamePartitionKey(storeName) : null
  const routeLabel = normalizeText(detail?.route ?? detail?.reservationSite, 80)
    ?? (source === "tabelog" ? "食べログ" : "一休.comレストラン")

  return {
    source,
    customerPhone: String(row.customer_phone ?? ""),
    externalNo: externalReservationNo(rawDetail),
    storeKey: storeKey ? String(storeKey).trim() : null,
    storeName,
    visitAtIso,
    timeLabel: reservationTimeLabel(detail?.visitDateTime, visitAtIso),
    customerName: normalizeText(detail?.customerName, 80) ?? (String(row.customer_name ?? "").trim() || null),
    partySizeLabel: partySizeLabel(detail?.partySize),
    routeLabel,
    planLabel: normalizeText(detail?.plan, 200),
    allergyLabel: allergyLabel(detail?.allergy),
  }
}

// 手入力予約の正規化。店舗振り分けは manual_store_key を最優先（無ければ詳細の店名から解決）。
function normalizeManualReservationRow(
  row: Record<string, unknown>,
): NormalizedReservation | null {
  const visitAtIso = String(row.visit_at ?? row.created_at ?? "").trim()
  if (!visitAtIso) return null
  const reservationType = String(row.reservation_type ?? "")
  const rawDetail = String(row.reservation_detail ?? "")
  const detail = parseDetail(rawDetail)

  if (looksCancelled(reservationType, rawDetail, detail)) return null

  const manualStoreKey = String(row.manual_store_key ?? "").trim()
  const storeName = normalizeText(detail?.storeName, 90)
  const storeKey = manualStoreKey || (storeName ? resolveReceiptNamePartitionKey(storeName) : null)
  const routeLabel = normalizeText(detail?.route ?? detail?.reservationSite, 80) ?? "手入力"

  return {
    source: "manual",
    customerPhone: String(row.customer_phone ?? ""),
    externalNo: externalReservationNo(rawDetail),
    storeKey: storeKey ? String(storeKey).trim() : null,
    storeName,
    visitAtIso,
    timeLabel: reservationTimeLabel(detail?.visitDateTime, visitAtIso),
    customerName: normalizeText(detail?.customerName, 80) ?? (String(row.customer_name ?? "").trim() || null),
    partySizeLabel: partySizeLabel(detail?.partySize),
    routeLabel,
    planLabel: normalizeText(detail?.plan, 200),
    allergyLabel: allergyLabel(detail?.allergy),
  }
}

function looksCancelled(
  reservationType: string,
  rawDetail: string,
  detail: Record<string, unknown> | null,
): boolean {
  if (CANCELLATION_RE.test(reservationType)) return true
  if (detail) {
    for (const key of ["status", "reservationStatus", "action", "eventType", "mailType", "subject", "title", "summary", "note"]) {
      if (CANCELLATION_RE.test(String(detail[key] ?? ""))) return true
    }
  }
  return CANCELLATION_RE.test(rawDetail)
}

function buildTodayReservationFlex(
  storeDisplayName: string | null,
  today: { year: number; month: number; day: number },
  reservations: NormalizedReservation[],
  calendarUrl?: string | null,
) {
  const dateLabel = jstDateLabel(today.year, today.month, today.day)
  const count = reservations.length

  const headerContents: Array<Record<string, unknown>> = [
    { type: "text", text: "本日のご予約", color: "#FFFFFFCC", size: "sm", weight: "bold" },
  ]
  if (storeDisplayName) {
    headerContents.push({ type: "text", text: storeDisplayName, color: "#FFFFFF", size: "lg", weight: "bold", wrap: true })
  }
  headerContents.push({
    type: "text",
    text: count > 0 ? `${dateLabel} ・ ${count}件` : `${dateLabel}`,
    color: "#FFFFFFCC",
    size: "sm",
    margin: "sm",
  })

  let bodyContents: Array<Record<string, unknown>>
  if (count === 0) {
    bodyContents = [
      { type: "text", text: "本日のご予約はありません。", size: "sm", color: "#8A94A6", wrap: true, align: "center" },
    ]
  } else {
    const shown = reservations.slice(0, MAX_FLEX_ITEMS)
    bodyContents = []
    shown.forEach((r, idx) => {
      if (idx > 0) bodyContents.push({ type: "separator", margin: "md" })
      bodyContents.push(buildReservationRow(r))
    })
    if (reservations.length > MAX_FLEX_ITEMS) {
      bodyContents.push({ type: "separator", margin: "md" })
      bodyContents.push({
        type: "text",
        text: `ほか ${reservations.length - MAX_FLEX_ITEMS} 件`,
        size: "xs",
        color: "#8A94A6",
        align: "center",
        margin: "md",
      })
    }
  }

  const bubble = {
    type: "bubble",
    size: "mega",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: "#1F2D3D",
      paddingAll: "16px",
      spacing: "xs",
      contents: headerContents,
    },
    body: {
      type: "box",
      layout: "vertical",
      paddingAll: "16px",
      spacing: "md",
      contents: bodyContents,
    },
  } as Record<string, unknown>

  if (calendarUrl) {
    bubble.footer = {
      type: "box",
      layout: "vertical",
      paddingAll: "12px",
      contents: [
        {
          type: "button",
          style: "primary",
          height: "sm",
          action: {
            type: "uri",
            label: "予約カレンダーを開く",
            uri: calendarUrl,
          },
        },
      ],
    }
  }

  const altParts = [storeDisplayName, `本日のご予約 ${count}件`].filter(Boolean)
  return {
    type: "flex",
    altText: truncate(altParts.join(" / "), 380),
    contents: bubble,
  }
}

/** Flex と同じ内容を chat.html のカード用ペイロードに組み直す。 */
function buildTodayReservationChatCard(
  storeDisplayName: string | null,
  today: { year: number; month: number; day: number },
  reservations: NormalizedReservation[],
  calendarUrl?: string | null,
  syncNote?: string | null,
): ChatCard {
  const dateLabel = jstDateLabel(today.year, today.month, today.day)
  const count = reservations.length
  const shown = reservations.slice(0, MAX_FLEX_ITEMS)

  const sections: ChatCard["sections"] = count === 0
    ? [{ type: "note", text: syncNote && syncNote.includes("未確認") ? "確認できた予約は0件です。" : "本日のご予約はありません。" }]
    : [{
      type: "list",
      items: shown.map((r) => ({
        time: r.timeLabel ?? "--:--",
        name: formatReservationCustomerName(r.customerName),
        size: r.partySizeLabel ?? null,
        note: [r.routeLabel, r.planLabel, r.syncStatus].filter(Boolean).join(" ・ ") || null,
        warn: r.allergyLabel ? `⚠ アレルギー: ${r.allergyLabel}` : null,
      })),
    }]

  if (syncNote) sections.push({type:"note",text:syncNote})
  if (count > MAX_FLEX_ITEMS) {
    sections.push({ type: "note", text: `ほか ${count - MAX_FLEX_ITEMS} 件` })
  }

  return {
    header: {
      eyebrow: "本日のご予約",
      title: storeDisplayName ?? "本日のご予約",
      subtitle: count > 0 ? `${dateLabel} ・ ${count}${syncNote && !syncNote.includes("照合済") ? "候補" : "件"}` : dateLabel,
    },
    sections,
    action: calendarUrl ? { label: "予約カレンダーを開く", url: calendarUrl } : null,
  }
}

/** トーク一覧のプレビューと Web Push 本文に使うテキスト版。 */
function buildTodayReservationChatText(
  storeDisplayName: string | null,
  today: { year: number; month: number; day: number },
  reservations: NormalizedReservation[],
  syncNote?: string | null,
): string {
  const dateLabel = jstDateLabel(today.year, today.month, today.day)
  const header = [storeDisplayName, `本日のご予約 ${reservations.length}${syncNote && !syncNote.includes("照合済") ? "候補" : "件"}`, dateLabel]
    .filter(Boolean)
    .join(" / ")
  if (reservations.length === 0) return [header, syncNote || "本日のご予約はありません。"].join("\n")

  const lines = reservations.slice(0, MAX_FLEX_ITEMS).map((r) => {
    const parts = [
      r.timeLabel ?? "--:--",
      formatReservationCustomerName(r.customerName),
      r.partySizeLabel,
      r.syncStatus,
    ].filter(Boolean)
    return `・${parts.join(" ")}`
  })
  if (reservations.length > MAX_FLEX_ITEMS) {
    lines.push(`ほか ${reservations.length - MAX_FLEX_ITEMS} 件`)
  }
  return [header, ...lines, ...(syncNote ? [syncNote] : [])].join("\n")
}

// お客様名に敬称「様」を付与する。空・不明は「（お名前なし）」。既存の「様」は重複させない。
function formatReservationCustomerName(name: string | null): string {
  const base = String(name ?? "").replace(/\s*様\s*$/, "").trim()
  if (!base || base === "不明" || base === "なし") return "（お名前なし）"
  return `${base} 様`
}

function buildReservationRow(r: NormalizedReservation): Record<string, unknown> {
  const contents: Array<Record<string, unknown>> = [
    {
      type: "box",
      layout: "horizontal",
      contents: [
        { type: "text", text: r.timeLabel ?? "--:--", size: "sm", weight: "bold", color: "#1F2D3D", flex: 2 },
        { type: "text", text: formatReservationCustomerName(r.customerName), size: "sm", color: "#333333", flex: 5, wrap: true },
        { type: "text", text: r.partySizeLabel ?? "", size: "sm", color: "#5B6B7B", align: "end", flex: 3 },
      ],
    },
  ]
  const detailLine = [r.routeLabel, r.planLabel].filter(Boolean).join(" ・ ")
  if (detailLine) {
    contents.push({ type: "text", text: detailLine, size: "xs", color: "#8A94A6", wrap: true })
  }
  if (r.allergyLabel) {
    contents.push({ type: "text", text: `⚠ アレルギー: ${r.allergyLabel}`, size: "xs", color: "#C0392B", wrap: true })
  }
  return { type: "box", layout: "vertical", spacing: "xs", margin: "md", contents }
}

// --- parsing / formatting helpers ---

function parseDetail(detail: string): Record<string, unknown> | null {
  const text = String(detail ?? "").trim()
  if (!text.startsWith("{")) return null
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

function normalizeText(value: unknown, maxLength = 160): string | null {
  const normalized = String(value ?? "").trim()
  if (!normalized) return null
  if (normalized === "不明" || normalized === "なし") return null
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}...` : normalized
}

function partySizeLabel(value: unknown): string | null {
  const t = normalizeText(value, 40)
  if (!t) return null
  const hit = t.match(/([0-9０-９]+)/)
  if (!hit) return t
  const digits = hit[1].replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
  return `${digits}名`
}

function allergyLabel(value: unknown): string | null {
  const t = normalizeText(value, 120)
  if (!t) return null
  if (/^(なし|無|無し|ありません|特になし|該当なし|なしです|不要|記載なし)$/i.test(t)) return null
  return t
}

function reservationTimeLabel(visitDateTime: unknown, visitAtIso: string): string | null {
  const raw = String(visitDateTime ?? "").trim()
  if (raw) {
    const hit = raw.match(/([0-2]?\d):([0-5]\d)/)
    if (hit) return `${pad2(Number(hit[1]))}:${hit[2]}`
  }
  const iso = String(visitAtIso ?? "").trim()
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  const parts = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(date)
  const hour = parts.find((p) => p.type === "hour")?.value
  const minute = parts.find((p) => p.type === "minute")?.value
  return hour && minute ? `${hour}:${minute}` : null
}

function jstDateLabel(year: number, month: number, day: number): string {
  const date = new Date(Date.UTC(year, month - 1, day, 3, 0, 0, 0)) // 正午JST相当で曜日を安定取得
  const weekday = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", weekday: "short" }).format(date)
  return `${month}月${day}日(${weekday})`
}

// --- date helpers (JST) ---

function toJstDateParts(base = new Date()) {
  const jst = new Date(base.getTime() + JST_OFFSET_MS)
  return {
    year: jst.getUTCFullYear(),
    month: jst.getUTCMonth() + 1,
    day: jst.getUTCDate(),
    hour: jst.getUTCHours(),
    minute: jst.getUTCMinutes(),
  }
}

function jstDayUtcRange(year: number, month: number, day: number) {
  return {
    startIso: new Date(Date.UTC(year, month - 1, day, -9, 0, 0, 0)).toISOString(),
    endIso: new Date(Date.UTC(year, month - 1, day + 1, -9, 0, 0, 0)).toISOString(),
  }
}

function toJstDateString(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

// --- LINE token / send ---

// LINEアクセストークンをHTTPヘッダに安全な形へ正規化（印字可能ASCII以外を除去）。
// シークレットへ紛れ込んだ改行・空白・全角等で "not a valid ByteString" になるのを防ぐ。
function sanitizeLineToken(raw: unknown): string {
  return String(raw ?? "").replace(/[^\x21-\x7e]/g, "")
}

function resolveStoreLineToken(storeKey: string, fallbackToken: string): string {
  const key = String(storeKey ?? "").trim()
  if (key) {
    const suffix = key.replace(/[^a-zA-Z0-9_]/g, "_").toUpperCase()
    // 予約通知の一時流用（別アカウント）。gmail-alert-cron と同一仕様。月200通上限の一時回避用。
    //  (1) 生トークン指定: LINE_RESERVATION_ALERT_TOKEN__<STORE>
    const override = sanitizeLineToken(Deno.env.get(`LINE_RESERVATION_ALERT_TOKEN__${suffix}`))
    if (override) return override
    //  (2) 借りる店舗キー指定: LINE_RESERVATION_ALERT_BORROW__<STORE> = 別店舗キー
    const borrow = String(Deno.env.get(`LINE_RESERVATION_ALERT_BORROW__${suffix}`) ?? "").trim()
    if (borrow) {
      const bSuffix = borrow.replace(/[^a-zA-Z0-9_]/g, "_").toUpperCase()
      const borrowed = sanitizeLineToken(Deno.env.get(`LINE_CHANNEL_ACCESS_TOKEN__${bSuffix}`))
      if (borrowed) return borrowed
    }
    const perStore = sanitizeLineToken(Deno.env.get(`LINE_CHANNEL_ACCESS_TOKEN__${suffix}`))
    if (perStore) return perStore
  }
  return sanitizeLineToken(fallbackToken)
}

async function sendLinePushMessages(to: string, messages: unknown[], token: string, storeKey?: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (isMtalkSyntheticRoomId(to)) {
    return { ok: true }
  }
  if (isBlockedByMarugosecondLockdown(storeKey, to)) {
    if (storeKey) {
      void recordLineWebhookDeliveryLog({
        storePartitionKey: storeKey,
        method: 'push',
        context: 'reservation_today',
        targetRoomId: to,
        attempted: false,
        success: false,
        reason: '一時ロックダウン中のためブロック（マルゴセカンド送信元調査用）',
      })
    }
    return { ok: false, error: 'blocked_by_marugosecond_lockdown' }
  }
  let response: Response
  try {
    response = await fetch("https://api.line.me/v2/bot/message/push", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
      body: JSON.stringify({ to, messages: messages.slice(0, 5) }),
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (storeKey) {
      void recordLineWebhookDeliveryLog({
        storePartitionKey: storeKey,
        method: 'push',
        context: 'reservation_today',
        targetRoomId: to,
        attempted: true,
        success: false,
        httpStatus: 0,
        reason: `LINEプッシュが例外で失敗: ${msg.slice(0, 200)}`,
        details: { message_count: Math.min(messages.length, 5) },
      })
    }
    return { ok: false, error: `LINE push threw: ${msg}` }
  }

  const httpStatus = response.status
  const ok = response.ok
  const errText = ok ? '' : await response.text()

  if (storeKey) {
    void recordLineWebhookDeliveryLog({
      storePartitionKey: storeKey,
      method: 'push',
      context: 'reservation_today',
      targetRoomId: to,
      attempted: true,
      success: ok,
      httpStatus,
      reason: ok ? '「本日の予約」を配信しました。' : `LINEプッシュAPIエラー: ${errText.slice(0, 200)}`,
      details: { message_count: Math.min(messages.length, 5) },
    })
  }

  if (!ok) {
    return { ok: false, error: `LINE push API error (${httpStatus}): ${errText}` }
  }
  return { ok: true }
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  })
}

// --- test send (preview, no dedup log) ---

type TestSpec = { roomId: string; storePartitionKey: string | null; targetDate: string | null; keyFromHeader: string }

function parseTestRequest(req: Request): TestSpec | null {
  const url = new URL(req.url)
  const flag = (url.searchParams.get("test_today_reservation") ?? "").trim().toLowerCase()
  if (flag !== "1" && flag !== "true" && flag !== "yes" && flag !== "on") return null
  const roomId = (url.searchParams.get("room_id") ?? "").trim()
  if (!roomId) return null
  const storeKeyRaw = (url.searchParams.get("store_partition_key") ?? "").trim()
  const dateRaw = (url.searchParams.get("date") ?? "").trim()
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(dateRaw) ? dateRaw : null
  return {
    roomId,
    storePartitionKey: storeKeyRaw || null,
    targetDate,
    keyFromHeader: (req.headers.get("x-reservation-today-test-key") ?? "").trim(),
  }
}

async function handleTestSend(
  spec: TestSpec,
  deps: { supabaseUrl: string; serviceRoleKey: string; lineAccessToken: string },
): Promise<Response> {
  const testKey = (Deno.env.get("RESERVATION_TODAY_CRON_TEST_KEY") ?? "").trim()
  if (!testKey) {
    return json({ ok: false, error: "Test send is disabled. Set Edge secret RESERVATION_TODAY_CRON_TEST_KEY." }, 503)
  }
  const provided = spec.keyFromHeader
  if (!provided || !constantTimeEqualSecret(provided, testKey)) {
    return json({ ok: false, error: "Forbidden" }, 403)
  }
  if (!deps.lineAccessToken) {
    return json({ ok: false, error: "LINE_CHANNEL_ACCESS_TOKEN is missing." }, 500)
  }

  const supabase = createClient(deps.supabaseUrl, deps.serviceRoleKey) as unknown as DbClient
  let storeKey = spec.storePartitionKey ?? ""
  if (!storeKey) {
    storeKey = String((await resolveStorePartitionKeyForRoom(supabase, spec.roomId)) ?? "").trim()
  }
  if (!storeKey) {
    return json({ ok: true, skipped: true, mode: "test_today_reservation", reason: "store_not_resolved_for_room", room_id: spec.roomId }, 200)
  }

  const now = new Date()
  let today: { year: number; month: number; day: number }
  if (spec.targetDate) {
    const [y, m, d] = spec.targetDate.split("-").map((n) => Number(n))
    today = { year: y, month: m, day: d }
  } else {
    const jstNow = toJstDateParts(now)
    today = { year: jstNow.year, month: jstNow.month, day: jstNow.day }
  }
  const range = jstDayUtcRange(today.year, today.month, today.day)
  const reservations = (await loadReservationsInRange(supabase, range.startIso, range.endIso))
    .filter((r) => r.storeKey && pilotStorePartitionKeysMatch(r.storeKey, storeKey))
    .sort((a, b) => a.visitAtIso.localeCompare(b.visitAtIso))

  const storeDisplayName = resolveReceiptSheetsStoreDisplayName(storeKey)
    ?? reservations.find((r) => r.storeName)?.storeName
    ?? null
  const calendarUrl = await buildTodayReservationCalendarUrl(supabase, storeKey, today)
  const targetDate = toJstDateString(today.year, today.month, today.day)
  const chatGroupId = await resolveChatGroupId(supabase, spec.roomId)
  let chatPosted = false
  let chatError: string | undefined
  if (chatGroupId) {
    const asUser = isMtalkSyntheticRoomId(spec.roomId) ? await loadMtalkStoreBot(supabase, storeKey) : null
    const chatResult = await postChatCardIndependent(supabase, {
      groupId: chatGroupId,
      kind: "reservation_today",
      dedupeKey: `test:${targetDate}:${Date.now()}`,
      text: buildTodayReservationChatText(storeDisplayName, today, reservations),
      cards: [buildTodayReservationChatCard(storeDisplayName, today, reservations, calendarUrl)],
      asUser,
    })
    chatPosted = Boolean(chatResult.ok && !chatResult.skipped)
    if (!chatResult.ok) chatError = chatResult.error
  }

  const flex = buildTodayReservationFlex(storeDisplayName, today, reservations, calendarUrl)
  const sendResult = await sendLinePushMessages(spec.roomId, [flex], resolveStoreLineToken(storeKey, deps.lineAccessToken), storeKey)
  if (!sendResult.ok) {
    return json({
      ok: chatPosted,
      error: sendResult.error,
      mode: "test_today_reservation",
      chat_posted: chatPosted,
      chat_error: chatError ?? null,
    }, chatPosted ? 200 : 502)
  }
  return json({
    ok: true,
    mode: "test_today_reservation",
    note: "Preview send only. reservation_today_alert_logs was NOT updated.",
    room_id: spec.roomId,
    store_partition_key: storeKey,
    target_date: targetDate,
    reservation_count: reservations.length,
    chat_posted: chatPosted,
    chat_error: chatError ?? null,
  }, 200)
}

function formatTargetMonth(today: { year: number; month: number }): string {
  return `${String(today.year).padStart(4, "0")}-${pad2(today.month)}`
}

async function buildTodayReservationCalendarUrl(
  _supabase: DbClient,
  storeKey: string,
  today: { year: number; month: number },
): Promise<string | null> {
  const key = String(storeKey ?? "").trim()
  if (!key) return null
  const targetMonth = formatTargetMonth(today)
  return buildReservationCalendarPageUrl(key, { targetMonth })
}
