/**
 * mtalk-sales-weekly-cron — 全店舗売上の週次ふりかえりを M-talk へ投稿する。
 *
 * pg_cron（invoke_mtalk_sales_weekly_cron、毎週月曜 8:00 JST）から呼ばれ、先週（月〜日）の全店舗の売上・予算比・前週比を
 * 専用Bot「売上週報」（…b075、店舗に属さない）として、Bot が参加しているルームへ投稿する。
 * 既定の送り先は migration 20261214120000 で作るルーム「全店舗売上 週報」（全権管理者は自動で参加）。
 * Bot との1対1・ルームへの招待は全権管理者だけ（chat_shares_affiliation）、店舗ルームには入れない。
 *
 *   POST {}                     → 先週分を投稿（同じルームに同じ週は1回だけ。chat_alert_dispatches kind = sales_weekly_report）
 *   POST { "dry_run": true }    → 投稿せず、送り先（already_sent 付き）と組み立てたカードを返す
 *   POST { "week_start": "YYYY-MM-DD" } → その月曜から始まる週を対象にする（やり直し・確認用。月曜だけ）
 *
 * verify_jwt = false（pg_cron は利用者JWTを持たない）。関数入口で CRON_AUTH_TOKEN（または Vault の同じ値）を必須にする。
 * 売上は fetchUnifiedDailySales（日別修正 → ジャーナル → レシート）、予算は管理画面と同じ日割り（fetchDailyBudgetMapForMonth）。
 * 1つでもルームへの投稿に失敗すると 502（同じ週でやり直すと投稿済みのルームは飛ばす）。金額・本文はログへ出さない。
 */
import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.44.0"
import { postChatCardIndependent } from "../_shared/chat_bridge.ts"
import { isInternalCronAuthorized } from "../_shared/internal_cron_auth.ts"
import { type BotRoomRow } from "../_shared/mtalk_external_post.ts"
import { loanReportRooms } from "../_shared/mtalk_loan_report.ts"
import { fetchUnifiedDailySales } from "../_shared/sales_reconciliation.ts"
import { fetchDailyBudgetMapForMonth } from "../_shared/admin_receipt_sales.ts"
import { listReceiptSheetsStores } from "../_shared/receipt_sheets_store_catalog.ts"
import {
  addDaysIso,
  budgetMonths,
  buildSalesWeeklyCard,
  previousSalesWeek,
  SALES_WEEKLY_BOT_ID,
  SALES_WEEKLY_BOT_USERNAME,
  SALES_WEEKLY_CARD_KIND,
  salesFetchRange,
  type SalesWeeklyStoreInput,
  type SalesWeekRange,
  salesWeeklyDedupeKey,
  summarizeSalesWeek,
} from "../_shared/mtalk_sales_weekly.ts"

// deno-lint-ignore no-explicit-any
type DbClient = any

function respond(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  })
}

/** week_start（月曜）を指定したときの範囲。指定が無ければ先週。 */
function resolveRange(weekStart: unknown): SalesWeekRange | null {
  if (weekStart == null || weekStart === "") return previousSalesWeek()
  const s = String(weekStart)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || new Date(`${s}T00:00:00Z`).getUTCDay() !== 1) return null
  // その月曜の翌週の月曜を「今日」とみなす
  const range = previousSalesWeek(new Date(Date.parse(`${addDaysIso(s, 7)}T00:00:00Z`) - 9 * 3_600_000))
  return range.weekStart === s ? range : null
}

/** Bot が参加しているグループのルーム（1対1・ゴミ箱・管理者通知を除く）。 */
async function botRooms(supabase: DbClient): Promise<{ id: number; name: string }[]> {
  const { data: memberships, error } = await supabase.from("chat_group_members").select("group_id").eq("user_id", SALES_WEEKLY_BOT_ID).limit(1000)
  if (error) throw new Error("bot rooms failed")
  const groupIds = (memberships ?? []).map((m: { group_id: number }) => Number(m.group_id))
  if (!groupIds.length) return []
  const { data: groups, error: gError } = await supabase.from("chat_groups")
    .select("id, group_name, is_direct, trashed_at, is_admin_notice_room, is_store_room").in("id", groupIds)
  if (gError) throw new Error("bot rooms failed")
  return loanReportRooms((groups ?? []) as BotRoomRow[])
}

async function alreadySent(supabase: DbClient, groupId: number, dedupeKey: string): Promise<boolean> {
  const { data } = await supabase.from("chat_alert_dispatches").select("message_id")
    .eq("kind", SALES_WEEKLY_CARD_KIND).eq("chat_group_id", groupId).eq("dedupe_key", dedupeKey).maybeSingle()
  return Boolean(data?.message_id)
}

async function loadStoreInputs(supabase: DbClient, range: SalesWeekRange): Promise<SalesWeeklyStoreInput[]> {
  const { from, to } = salesFetchRange(range)
  const months = budgetMonths(range)
  const stores = listReceiptSheetsStores()
  return await Promise.all(stores.map(async (store) => {
    const [days, ...budgetMaps] = await Promise.all([
      fetchUnifiedDailySales(supabase, store.storePartitionKey, from, to),
      ...months.map((m) => fetchDailyBudgetMapForMonth(supabase, store.storePartitionKey, m)),
    ])
    const sales = new Map<string, number>()
    for (const d of days) sales.set(d.date, d.gross_sales_yen)
    const budgets = new Map<string, number>()
    for (const map of budgetMaps) for (const [d, v] of map) budgets.set(d, v)
    return { key: store.storePartitionKey, name: store.storeDisplayName, sales, budgets }
  }))
}

async function run(supabase: DbClient, body: Record<string, unknown>) {
  const range = resolveRange(body.week_start)
  if (!range) return respond({ ok: false, error: "week_start は月曜の日付（YYYY-MM-DD）で指定してください" }, 400)
  const dedupeKey = salesWeeklyDedupeKey(range)
  const rooms = await botRooms(supabase)
  const summary = summarizeSalesWeek(range, await loadStoreInputs(supabase, range))
  const { text, cards } = buildSalesWeeklyCard(summary)

  if (body.dry_run === true) {
    return respond({
      ok: true,
      dry_run: true,
      bot_name: SALES_WEEKLY_BOT_USERNAME,
      week: { start: range.weekStart, end: range.weekEnd },
      rooms: await Promise.all(rooms.map(async (r) => ({ group_id: r.id, name: r.name, already_sent: await alreadySent(supabase, r.id, dedupeKey) }))),
      text,
      cards,
    })
  }
  if (!rooms.length) return respond({ ok: false, error: "送り先のルーム（Botが参加しているルーム）がありません" }, 404)

  const asUser = { id: SALES_WEEKLY_BOT_ID, username: SALES_WEEKLY_BOT_USERNAME }
  const results: { group_id: number; name: string; deduplicated: boolean }[] = []
  let failed = 0
  for (const room of rooms) {
    const posted = await postChatCardIndependent(supabase, { groupId: room.id, text, cards, kind: SALES_WEEKLY_CARD_KIND, dedupeKey, asUser })
    if (!posted.ok) { failed++; continue }
    results.push({ group_id: room.id, name: room.name, deduplicated: Boolean(posted.skipped) })
  }
  if (failed) {
    console.error(`[mtalk-sales-weekly-cron] post failed: ${failed} room(s)`)
    return respond({ ok: false, error: "M-talkへの投稿を完了できませんでした", rooms: results }, 502)
  }
  return respond({ ok: true, week: { start: range.weekStart, end: range.weekEnd }, rooms: results, deduplicated: results.every((r) => r.deduplicated) })
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return respond({ ok: false, error: "method not allowed" }, 405)
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  if (!(await isInternalCronAuthorized(req, supabase))) return respond({ ok: false, error: "Unauthorized" }, 401)
  let body: Record<string, unknown> = {}
  try {
    const parsed = await req.json()
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>
  } catch {
    body = {}
  }
  try {
    return await run(supabase, body)
  } catch (error) {
    // 金額・本文・DBの詳細は出さない（種類だけ）
    console.error("[mtalk-sales-weekly-cron] failed:", error instanceof Error ? error.message.slice(0, 80) : "unknown")
    return respond({ ok: false, error: "週次ふりかえりを作れませんでした" }, 502)
  }
})
