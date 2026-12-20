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
 * カードには「グラフと店舗別の詳しいページを開く」ボタンを付ける（public/mtalk_sales_weekly.html）。
 * 実際に投稿するときは、ルームごとにログインなしでも開ける期限付きの共有リンク（#k=鍵、2週間）を発行して使う
 * （M-talk にログインしている人は期限に関係なくログインで開く）
 * （_shared/mtalk_sales_weekly_share.ts、admin-api /chat-sales-weekly-shared）。発行に失敗したときは、
 * これまでどおり M-talk のログインで開くリンク（/chat-sales-weekly）にして、投稿そのものは止めない。
 * dry_run では共有リンクを発行しない（ログインで開くリンクのまま見せる）。
 *
 * verify_jwt = false（pg_cron は利用者JWTを持たない）。関数入口で CRON_AUTH_TOKEN（または Vault の同じ値）を必須にする。
 * 売上は fetchUnifiedDailySales（日別修正 → ジャーナル → レシート）、予算は管理画面と同じ日割り（fetchDailyBudgetMapForMonth）。
 * 1つでもルームへの投稿に失敗すると 502（同じ週でやり直すと投稿済みのルームは飛ばす）。金額・本文はログへ出さない。
 *
 *   POST { "dashboard": true }                  → 日次売上ダッシュボード（public/mtalk_sales_dashboard.html）へのボタンだけのカードを投稿
 *                                                 （ルームごとに2週間の共有リンクを発行。同じルームに同じ日は1回だけ、キー sales-dashboard:<JSTの日付>）
 *   POST { "dashboard": true, "dry_run": true } → 投稿も鍵の発行もせず、送り先と組み立てたカードを返す
 *   週報（上の POST {}）は、ダッシュボードを別のカードでは送らず、週報カードに「日・月・期間で調べる」ボタンとして入れる
 *   （2026-12-21〜、週報とダッシュボードを1枚にまとめた）。ダッシュボードの鍵を発行できなくても、週報はボタンなしで送る。
 *   週報ページの共有リンクにも #d=（ダッシュボードの鍵）を付け、ページからもダッシュボードへ行けるようにする。
 */
import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.44.0"
import { postChatCardIndependent } from "../_shared/chat_bridge.ts"
import { isInternalCronAuthorized } from "../_shared/internal_cron_auth.ts"
import { loadSalesWeeklyStoreInputs, salesWeeklyBotRooms } from "../_shared/mtalk_sales_weekly_data.ts"
import {
  buildSalesWeeklyCard,
  resolveSalesWeekRange,
  SALES_WEEKLY_BOT_ID,
  SALES_WEEKLY_BOT_USERNAME,
  SALES_WEEKLY_CARD_KIND,
  salesWeeklyDedupeKey,
  salesWeeklyPageUrl,
  summarizeSalesWeek,
} from "../_shared/mtalk_sales_weekly.ts"
import { issueSalesWeeklyShareLink, salesWeeklySharePageUrl } from "../_shared/mtalk_sales_weekly_share.ts"
import {
  buildSalesDashboardCard,
  issueSalesDashboardShareLink,
  jstToday,
  salesDashboardDedupeKey,
  SALES_DASHBOARD_PAGE_BASE,
  salesDashboardShareExpiresAt,
  salesDashboardSharePageUrl,
} from "../_shared/mtalk_sales_dashboard.ts"

// deno-lint-ignore no-explicit-any
type DbClient = any

function respond(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  })
}

async function alreadySent(supabase: DbClient, groupId: number, dedupeKey: string): Promise<boolean> {
  const { data } = await supabase.from("chat_alert_dispatches").select("message_id")
    .eq("kind", SALES_WEEKLY_CARD_KIND).eq("chat_group_id", groupId).eq("dedupe_key", dedupeKey).maybeSingle()
  return Boolean(data?.message_id)
}

async function run(supabase: DbClient, body: Record<string, unknown>) {
  const range = resolveSalesWeekRange(body.week_start)
  if (!range) return respond({ ok: false, error: "week_start は終わった週の月曜の日付（YYYY-MM-DD）で指定してください" }, 400)
  const dedupeKey = salesWeeklyDedupeKey(range)
  const rooms = await salesWeeklyBotRooms(supabase)
  const summary = summarizeSalesWeek(range, await loadSalesWeeklyStoreInputs(supabase, range))
  const createdAt = new Date()
  // ルームごとに、そのルームから開く詳しいページへのボタンを付ける（URL に鍵は入れない。ページ側で M-talk のログインとメンバーを確かめる）
  const cardFor = (groupId: number) => buildSalesWeeklyCard(summary, createdAt, { pageUrl: salesWeeklyPageUrl(groupId, range.weekStart) })
  const { text, cards } = rooms.length
    ? buildSalesWeeklyCard(summary, createdAt, {
      pageUrl: salesWeeklyPageUrl(rooms[0].id, range.weekStart),
      dashboardUrl: `${SALES_DASHBOARD_PAGE_BASE}#k=（送るときにルームごとに発行）`,
    })
    : buildSalesWeeklyCard(summary, createdAt)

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
    let roomCard = cardFor(room.id)
    // まだこの週を送っていないルームだけ、ログインなしで開ける共有リンクを発行してボタンに使う
    if (!(await alreadySent(supabase, room.id, dedupeKey))) {
      // 日次売上ダッシュボードの鍵（週報カードのボタンと週報ページから使う）。失敗したらボタンなし。
      let dashboardUrl: string | null = null
      let dashboardToken: string | null = null
      try {
        const dash = await issueSalesDashboardShareLink(supabase, { groupId: room.id })
        dashboardToken = dash.token
        dashboardUrl = salesDashboardSharePageUrl(dash.token, room.id)
      } catch {
        console.error("[mtalk-sales-weekly-cron] dashboard link issue failed; weekly card without dashboard button")
      }
      try {
        const share = await issueSalesWeeklyShareLink(supabase, { groupId: room.id, weekStart: range.weekStart })
        const pageUrl = salesWeeklySharePageUrl(share.token, room.id, range.weekStart) + (dashboardToken ? `&d=${dashboardToken}` : "")
        // ダッシュボードの「‹ 週報」ボタンで、この週の週報ページへ戻れるように、週報の鍵と週も渡す（どちらもフラグメント）
        const dashboardWithBack = dashboardUrl ? `${dashboardUrl}&w=${share.token}&ws=${range.weekStart}` : null
        roomCard = buildSalesWeeklyCard(summary, createdAt, { pageUrl, dashboardUrl: dashboardWithBack })
      } catch {
        console.error("[mtalk-sales-weekly-cron] share link issue failed; using login link")
        roomCard = buildSalesWeeklyCard(summary, createdAt, { pageUrl: salesWeeklyPageUrl(room.id, range.weekStart), dashboardUrl })
      }
    }
    const posted = await postChatCardIndependent(supabase, { groupId: room.id, text: roomCard.text, cards: roomCard.cards, kind: SALES_WEEKLY_CARD_KIND, dedupeKey, asUser })
    if (!posted.ok) { failed++; continue }
    results.push({ group_id: room.id, name: room.name, deduplicated: Boolean(posted.skipped) })
  }
  if (failed) {
    console.error(`[mtalk-sales-weekly-cron] post failed: ${failed} room(s)`)
    return respond({ ok: false, error: "M-talkへの投稿を完了できませんでした", rooms: results }, 502)
  }
  return respond({ ok: true, week: { start: range.weekStart, end: range.weekEnd }, rooms: results, deduplicated: results.every((r) => r.deduplicated) })
}

/** 日次売上ダッシュボードへのボタンだけのカードを、週報Botのいるルームへ投稿する（手動用。毎週は週報カードのボタンに入る）。 */
async function runDashboard(supabase: DbClient, body: Record<string, unknown>) {
  const rooms = await salesWeeklyBotRooms(supabase)
  const dedupeKey = salesDashboardDedupeKey(jstToday())
  if (body.dry_run === true) {
    const preview = buildSalesDashboardCard(`${SALES_DASHBOARD_PAGE_BASE}#k=（送るときにルームごとに発行）`, salesDashboardShareExpiresAt().toISOString())
    return respond({
      ok: true,
      dry_run: true,
      dashboard: true,
      bot_name: SALES_WEEKLY_BOT_USERNAME,
      rooms: await Promise.all(rooms.map(async (r) => ({ group_id: r.id, name: r.name, already_sent: await alreadySent(supabase, r.id, dedupeKey) }))),
      text: preview.text,
      cards: preview.cards,
    })
  }
  if (!rooms.length) return respond({ ok: false, error: "送り先のルーム（Botが参加しているルーム）がありません" }, 404)
  const { results, failed } = await postDashboardCards(supabase, rooms)
  if (failed) {
    console.error(`[mtalk-sales-weekly-cron] dashboard post failed: ${failed} room(s)`)
    return respond({ ok: false, error: "M-talkへの投稿を完了できませんでした", rooms: results }, 502)
  }
  return respond({ ok: true, dashboard: true, rooms: results, deduplicated: results.every((r) => r.deduplicated) })
}

/** ダッシュボードのカードをルームごとに送る（同じルームに同じ日は1回だけ）。 */
async function postDashboardCards(supabase: DbClient, rooms: { id: number; name: string }[]) {
  const dedupeKey = salesDashboardDedupeKey(jstToday())
  const asUser = { id: SALES_WEEKLY_BOT_ID, username: SALES_WEEKLY_BOT_USERNAME }
  const results: { group_id: number; name: string; deduplicated: boolean }[] = []
  let failed = 0
  for (const room of rooms) {
    if (await alreadySent(supabase, room.id, dedupeKey)) {
      results.push({ group_id: room.id, name: room.name, deduplicated: true })
      continue
    }
    const share = await issueSalesDashboardShareLink(supabase, { groupId: room.id })
    const card = buildSalesDashboardCard(salesDashboardSharePageUrl(share.token, room.id), share.expiresAt)
    const posted = await postChatCardIndependent(supabase, { groupId: room.id, text: card.text, cards: card.cards, kind: SALES_WEEKLY_CARD_KIND, dedupeKey, asUser })
    if (!posted.ok) { failed++; continue }
    results.push({ group_id: room.id, name: room.name, deduplicated: Boolean(posted.skipped) })
  }
  return { results, failed }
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
    if (body.dashboard === true) return await runDashboard(supabase, body)
    return await run(supabase, body)
  } catch (error) {
    // 金額・本文・DBの詳細は出さない（種類だけ）
    console.error("[mtalk-sales-weekly-cron] failed:", error instanceof Error ? error.message.slice(0, 80) : "unknown")
    return respond({ ok: false, error: "週次ふりかえりを作れませんでした" }, 502)
  }
})
