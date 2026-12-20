import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import {
  budgetMonths,
  buildSalesWeeklyCard,
  buildSalesWeeklyPageData,
  previousSalesWeek,
  resolveSalesWeekRange,
  SALES_WEEKLY_PAGE_BASE,
  SALES_WEEKLY_BOT_ID,
  SALES_WEEKLY_CARD_KIND,
  SALES_WEEKLY_ROOM_NAME,
  salesFetchRange,
  salesWeeklyDedupeKey,
  salesWeeklyPageUrl,
  summarizeSalesWeek,
} from "../supabase/functions/_shared/mtalk_sales_weekly.ts"

const root = new URL("..", import.meta.url)
const read = (relative: string) => readFile(new URL(relative, root), "utf8")
const MIGRATION = "supabase/migrations/20261214120000_chat_sales_weekly_bot.sql"

// 2026-12-14（月）8:00 JST に動いたとき
const MONDAY_8AM = new Date("2026-12-13T23:00:00Z")

const days = (from: string, n: number, value: number) => {
  const out: [string, number][] = []
  const base = Date.parse(`${from}T00:00:00Z`)
  for (let i = 0; i < n; i++) out.push([new Date(base + i * 86_400_000).toISOString().slice(0, 10), value])
  return out
}

test("先週は月〜日、前々週と月初からの範囲も出す（JST）", () => {
  const r = previousSalesWeek(MONDAY_8AM)
  assert.deepEqual(r, {
    weekStart: "2026-12-07",
    weekEnd: "2026-12-13",
    prevWeekStart: "2026-11-30",
    prevWeekEnd: "2026-12-06",
    monthStart: "2026-12-01",
  })
  // 日曜の夜（JST）なら前の週
  assert.equal(previousSalesWeek(new Date("2026-12-13T14:00:00Z")).weekStart, "2026-11-30")
  // 月をまたぐ週は、日曜の月の1日から累計し、予算は両方の月を読む
  const cross = previousSalesWeek(new Date("2027-01-04T23:00:00Z"))
  assert.equal(cross.weekStart, "2026-12-28")
  assert.equal(cross.weekEnd, "2027-01-03")
  assert.equal(cross.monthStart, "2027-01-01")
  assert.deepEqual(salesFetchRange(cross), { from: "2026-12-21", to: "2027-01-03" })
  assert.deepEqual(budgetMonths(cross), ["2026-12", "2027-01"])
  assert.equal(salesWeeklyDedupeKey(r), "sales-weekly:2026-12-07")
})

test("店ごとの売上・予算比・前週比と、0円・データなし・一部欠けを分ける", () => {
  const r = previousSalesWeek(MONDAY_8AM)
  const budget = new Map(days("2026-11-30", 32, 100_000))
  const summary = summarizeSalesWeek(r, [
    { key: "a", name: "A店", sales: new Map([...days("2026-11-30", 7, 100_000), ...days("2026-12-07", 7, 80_000)]), budgets: budget },
    { key: "b", name: "B店", sales: new Map([...days("2026-11-30", 7, 50_000), ...days("2026-12-07", 7, 70_000)]), budgets: budget },
    { key: "c", name: "C店", sales: new Map(days("2026-11-30", 7, 10_000)), budgets: new Map() },
    { key: "d", name: "D店", sales: new Map(days("2026-12-07", 7, 0)), budgets: new Map() },
    { key: "e", name: "E店", sales: new Map(days("2026-12-07", 5, 100_000)), budgets: budget },
  ])
  const a = summary.stores.find((s) => s.key === "a")!
  assert.equal(a.weekSales, 560_000)
  assert.equal(a.weekBudget, 700_000)
  assert.equal(a.prevWeekSales, 700_000)
  assert.equal(a.monthSales, 1_160_000)
  assert.equal(a.monthBudget, 1_300_000)
  assert.deepEqual(summary.noData, ["C店"])
  assert.deepEqual(summary.zeroSales, ["D店"])
  assert.deepEqual(summary.partial, [{ name: "E店", days: 2 }])
  assert.equal(summary.totalSales, 560_000 + 490_000 + 0 + 500_000)
  // 予算比は予算のある店だけ（A・B・E）
  assert.equal(summary.budgetedStoreCount, 3)
  assert.equal(summary.budgetedSales, 560_000 + 490_000 + 500_000)
  assert.equal(summary.budgetedBudget, 2_100_000)
  // 全店の前週比は両週ともデータのある店だけ（A・B）。データの来ていないC店の前週分は減った売上に数えない
  assert.equal(summary.comparableStoreCount, 2)
  assert.equal(summary.comparableSales, 560_000 + 490_000)
  assert.equal(summary.comparablePrevSales, 700_000 + 350_000)
  // 月初からの予算比は予算のある店（A・B・E）だけ。予算のないC店・D店は累計にだけ入る
  assert.equal(summary.monthSales, 1_160_000 + 790_000 + 60_000 + 0 + 500_000)
  assert.equal(summary.monthBudgetedSales, 1_160_000 + 790_000 + 500_000)
  assert.equal(summary.monthBudget, 3_900_000)
  assert.equal(summary.monthBudgetedStoreCount, 3)
  assert.equal(summary.monthUnbudgetedDataStoreCount, 2)

  const { text, cards } = buildSalesWeeklyCard(summary, MONDAY_8AM)
  assert.match(text, /^\[全店舗売上\] 12\/7〜12\/13 の週次ふりかえり/)
  const card = cards[0]
  assert.equal(card.header?.subtitle, "12/7(月)〜12/13(日) · 12/14 8:00 作成")
  const json = JSON.stringify(card)
  // 遅れている店は予算比の低い順、伸びた店は前週比の大きい順
  const headings = card.sections.filter((s) => s.type === "heading").map((s) => (s as { text: string }).text)
  assert.deepEqual(headings, ["全店", "予算に届かなかった店", "前週より伸びた店", "店舗別", "月初から"])
  const behind = card.sections[card.sections.findIndex((s) => s.type === "heading" && s.text === "予算に届かなかった店") + 1] as { rows: { label: string; value: string }[] }
  assert.deepEqual(behind.rows.map((r) => r.label), ["B店", "E店", "A店"])
  assert.equal(behind.rows[0].value, "70%（-¥210,000）")
  const grew = card.sections[card.sections.findIndex((s) => s.type === "heading" && s.text === "前週より伸びた店") + 1] as { rows: { label: string; value: string }[] }
  assert.deepEqual(grew.rows, [{ label: "B店", value: "+40%（+¥140,000）" }])
  assert.match(json, /0円またはデータなし: D店、C店。/)
  assert.match(json, /一部の日のデータなし: E店（2日）。/)
  assert.match(json, /原因はまだ確認していません。/)
  assert.match(json, /12\/1〜12\/13の累計は ¥2,510,000。予算のある3店では ¥2,450,000、予算比 63%（予算 ¥3,900,000）です。/)
  assert.match(json, /"label":"前週比","value":"±0%（±¥0）（両週ともデータのある2店）"/)
  assert.match(text, /前週比 ±0%/)
  assert.match(json, /"label":"C店","value":"データなし"/)
})

test("月初からの文: 予算のない店に売上が無ければ、予算のある店にデータが無くても範囲は全体", () => {
  const r = previousSalesWeek(MONDAY_8AM)
  const budget = new Map(days("2026-11-30", 32, 100_000))
  // 予算のある店（A店）にはデータがあり、予算のある店（B店）はデータなし。予算のない店は無い
  const all = summarizeSalesWeek(r, [
    { key: "a", name: "A店", sales: new Map(days("2026-12-01", 13, 100_000)), budgets: budget },
    { key: "b", name: "B店", sales: new Map(), budgets: budget },
  ])
  assert.equal(all.monthUnbudgetedDataStoreCount, 0)
  assert.match(JSON.stringify(buildSalesWeeklyCard(all, MONDAY_8AM).cards[0]), /12\/1〜12\/13の累計は ¥1,300,000、予算比 50%（予算 ¥2,600,000）です。/)
  // 予算のある店（A・B）が2店でも、データのある予算なしの店（C店）があれば範囲を書き分ける
  const mixed = summarizeSalesWeek(r, [
    { key: "a", name: "A店", sales: new Map(days("2026-12-01", 13, 100_000)), budgets: budget },
    { key: "b", name: "B店", sales: new Map(), budgets: budget },
    { key: "c", name: "C店", sales: new Map(days("2026-12-01", 13, 10_000)), budgets: new Map() },
  ])
  assert.equal(mixed.monthUnbudgetedDataStoreCount, 1)
  assert.match(JSON.stringify(buildSalesWeeklyCard(mixed, MONDAY_8AM).cards[0]), /累計は ¥1,430,000。予算のある2店では ¥1,300,000、予算比 50%（予算 ¥2,600,000）です。/)
})

test("migration: Bot・ルーム・全権管理者だけの招待・月曜8時の cron", async () => {
  const sql = await read(MIGRATION)
  assert.ok(sql.includes(`'${SALES_WEEKLY_BOT_ID}'`))
  assert.match(sql, /'sales-weekly-bot@marugo\.invalid'/)
  assert.match(sql, /'infinity'/)
  assert.match(sql, /values \('00000000-0000-4000-8000-00000000b075', '売上週報', true\)/)
  assert.ok(sql.includes(`v_name constant text := '${SALES_WEEKLY_ROOM_NAME}'`))
  // 何度流してもルームは1つ
  assert.match(sql, /where g\.created_by = v_bot\s+and g\.group_name = v_name/)
  // 既存の b074 の例外はそのまま、b075 を足す
  assert.match(sql, /p_b = v_loan_report_bot or p_b = v_sales_weekly_bot then\s+return public\.chat_is_full_admin\(p_a\)/)
  assert.match(sql, /p_a = v_loan_report_bot or p_a = v_sales_weekly_bot then\s+return public\.chat_is_full_admin\(p_b\)/)
  assert.match(sql, /revoke all on function public\.chat_shares_affiliation\(uuid, uuid\)\s+from public, anon, authenticated/)
  assert.match(sql, /revoke all on function public\.invoke_mtalk_sales_weekly_cron\(\) from public, anon, authenticated/)
  assert.match(sql, /cron\.schedule\('mtalk-sales-weekly-cron-job', '0 23 \* \* 0'/)
  assert.match(sql, /resolve_edge_cron_auth_token\(\)/)
})

test("関数: cron の認証・Bot・重複防止・設定", async () => {
  const fn = await read("supabase/functions/mtalk-sales-weekly-cron/index.ts")
  assert.match(fn, /isInternalCronAuthorized\(req, supabase\)/)
  assert.match(fn, /postChatCardIndependent\(/)
  assert.match(fn, /kind: SALES_WEEKLY_CARD_KIND/)
  assert.match(fn, /loadSalesWeeklyStoreInputs\(/)
  assert.match(fn, /salesWeeklyPageUrl\(/)
  const data = await read("supabase/functions/_shared/mtalk_sales_weekly_data.ts")
  assert.match(data, /fetchUnifiedDailySales\(/)
  assert.match(data, /fetchDailyBudgetMapForMonth\(/)
  assert.equal(SALES_WEEKLY_CARD_KIND, "sales_weekly_report")
  const config = await read("supabase/config.toml")
  assert.match(config, /\[functions\.mtalk-sales-weekly-cron\]\nverify_jwt = false/)
  const ownership = JSON.parse(await read("knowledge/supabase-ownership.json"))
  assert.ok(ownership.ownedFunctions.includes("mtalk-sales-weekly-cron"))
})

test("週報ページ: 週の指定は終わった週の月曜だけ、URLにはルームと週だけ", () => {
  assert.equal(resolveSalesWeekRange("", MONDAY_8AM)?.weekStart, "2026-12-07")
  assert.equal(resolveSalesWeekRange(undefined, MONDAY_8AM)?.weekStart, "2026-12-07")
  const older = resolveSalesWeekRange("2026-11-30", MONDAY_8AM)
  assert.deepEqual(older, previousSalesWeek(new Date("2026-12-06T23:00:00Z")))
  // 月曜以外・形の違う値・まだ終わっていない週は受け付けない
  for (const bad of ["2026-12-08", "2026-12-14", "2026-12-21", "2026-13-01", "20261207", "2026-12-07T00:00", "x"]) {
    assert.equal(resolveSalesWeekRange(bad, MONDAY_8AM), null, bad)
  }
  const url = salesWeeklyPageUrl(52, "2026-12-07")
  assert.equal(url, `${SALES_WEEKLY_PAGE_BASE}?from=chat&group_id=52&week_start=2026-12-07`)
  assert.doesNotMatch(url, /token|lt=|key/)
})

test("週報カード: ページURLがあればボタンを付け、なければ今までどおり", () => {
  const r = previousSalesWeek(MONDAY_8AM)
  const summary = summarizeSalesWeek(r, [
    { key: "a", name: "A店", sales: new Map(days("2026-11-30", 14, 100_000)), budgets: new Map(days("2026-11-30", 14, 90_000)) },
  ])
  const plain = buildSalesWeeklyCard(summary, MONDAY_8AM)
  assert.equal(plain.cards[0].action, undefined)
  const linked = buildSalesWeeklyCard(summary, MONDAY_8AM, { pageUrl: salesWeeklyPageUrl(52, r.weekStart) })
  assert.equal(linked.cards[0].action?.url, salesWeeklyPageUrl(52, r.weekStart))
  assert.equal(linked.cards[0].action?.style, "primary")
  assert.deepEqual(linked.cards[0].sections, plain.cards[0].sections)
  assert.equal(linked.text, plain.text)
})

test("週報ページのデータ: 合計はカードと同じ値、日別は全店合計と前週の同じ曜日", () => {
  const r = previousSalesWeek(MONDAY_8AM)
  const budget = new Map(days("2026-11-30", 32, 100_000))
  const inputs = [
    { key: "a", name: "A店", sales: new Map([...days("2026-11-30", 7, 100_000), ...days("2026-12-07", 7, 80_000)]), budgets: budget },
    { key: "b", name: "B店", sales: new Map(days("2026-12-07", 3, 50_000)), budgets: new Map() },
    { key: "c", name: "C店", sales: new Map(), budgets: new Map() },
  ]
  const summary = summarizeSalesWeek(r, inputs)
  const page = buildSalesWeeklyPageData(summary, inputs)
  assert.deepEqual(page.week, { start: "2026-12-07", end: "2026-12-13", prev_start: "2026-11-30", prev_end: "2026-12-06", month_start: "2026-12-01" })
  assert.equal(page.totals.sales, summary.totalSales)
  assert.equal(page.totals.budgeted_sales, summary.budgetedSales)
  assert.equal(page.totals.comparable_store_count, summary.comparableStoreCount)
  assert.equal(page.days.length, 7)
  assert.deepEqual(page.days[0], { date: "2026-12-07", sales: 130_000, budget: 100_000, prev_sales: 100_000, stores_with_data: 2, budgeted_sales: 80_000, budgeted_budget: 100_000, comparable_sales: 80_000, comparable_prev_sales: 100_000 })
  assert.deepEqual(page.days[6], { date: "2026-12-13", sales: 80_000, budget: 100_000, prev_sales: 100_000, stores_with_data: 1, budgeted_sales: 80_000, budgeted_budget: 100_000, comparable_sales: 80_000, comparable_prev_sales: 100_000 })
  const b = page.stores.find((s) => s.key === "b")!
  assert.equal(b.daily[4].sales, null)
  assert.equal(b.daily[0].prev_sales, null)
  assert.deepEqual(page.gaps.no_data, ["C店"])
})

test("週報ページの日別比率: 予算比も前週比も分子と分母を同じ店で揃える", () => {
  const r = previousSalesWeek(MONDAY_8AM)
  const inputs = [
    // A店: 予算あり・両週データあり
    { key: "a", name: "A店", sales: new Map([...days("2026-11-30", 7, 100_000), ...days("2026-12-07", 7, 90_000)]), budgets: new Map(days("2026-11-30", 32, 100_000)) },
    // B店: 予算はあるが今週のデータがまだ来ていない（前週はある）
    { key: "b", name: "B店", sales: new Map(days("2026-11-30", 7, 200_000)), budgets: new Map(days("2026-11-30", 32, 200_000)) },
    // C店: 予算なし・今週だけデータあり
    { key: "c", name: "C店", sales: new Map(days("2026-12-07", 7, 50_000)), budgets: new Map() },
  ]
  const page = buildSalesWeeklyPageData(summarizeSalesWeek(r, inputs), inputs)
  const d = page.days[0]
  // 合計の列は従来どおり
  assert.equal(d.sales, 140_000)
  assert.equal(d.budget, 300_000)
  assert.equal(d.prev_sales, 300_000)
  // 予算比: データの来ていない B店の予算、予算のない C店の売上を混ぜない（KPI と同じ 90%）
  assert.equal(d.budgeted_sales, 90_000)
  assert.equal(d.budgeted_budget, 100_000)
  assert.equal(page.totals.budgeted_sales / page.totals.budgeted_budget, 0.9)
  // 前週比: 両日ともデータのある A店だけ
  assert.equal(d.comparable_sales, 90_000)
  assert.equal(d.comparable_prev_sales, 100_000)
})

test("週報ページ: 週の切り替えは成功してから確定し、古い応答は捨てる", async () => {
  const page = await read("public/mtalk_sales_weekly.html")
  assert.match(page, /const seq = \+\+loadSeq;/)
  assert.match(page, /if \(seq !== loadSeq\) return;/)
  const goWeek = page.slice(page.indexOf("function goWeek("), page.indexOf("$('prevWeek')"))
  assert.doesNotMatch(goWeek, /weekStart = /)
  assert.match(goWeek, /load\(start\)/)
  assert.match(page, /dayBudgetRatio\(d\)/)
})

test("週報ページ: admin-api はチャットのログインと週報ルームを確かめ、ページは鍵をURLに入れない", async () => {
  const api = await read("supabase/functions/admin-api/index.ts")
  const route = api.slice(api.indexOf("async function handleChatSalesWeekly("), api.indexOf("async function handleChatSchedule("))
  assert.match(route, /authenticateChatMember\(req, supabase[^,]*, groupId, "view"\)/)
  assert.match(route, /findSalesWeeklyRoom\(supabase, groupId\)/)
  assert.match(route, /resolveSalesWeekRange\(/)
  assert.ok(api.indexOf('path === "/chat-sales-weekly"') > 0)
  const page = await read("public/mtalk_sales_weekly.html")
  assert.match(page, /Content-Security-Policy/)
  assert.match(page, /name="referrer" content="no-referrer"/)
  assert.match(page, /\/chat-sales-weekly\?/)
  assert.match(page, /sb\.auth\.getSession\(\)/)
  assert.doesNotMatch(page, /searchParams\.get\(['"](token|lt|key)['"]\)/)
  assert.doesNotMatch(page, /\.from\(['"]/)
  const data = await read("supabase/functions/_shared/mtalk_sales_weekly_data.ts")
  assert.match(data, /SALES_WEEKLY_BOT_ID/)
})

// ---------- 共有リンク（ログインなし、期限2週間） ----------
import {
  hashSalesWeeklyShareToken,
  isSalesWeeklyShareToken,
  issueSalesWeeklyShareLink,
  resolveSalesWeeklyShareLink,
  SALES_WEEKLY_SHARE_TTL_DAYS,
  generateSalesWeeklyShareToken,
  salesWeeklySharePageUrl,
} from "../supabase/functions/_shared/mtalk_sales_weekly_share.ts"

function fakeShareDb() {
  const rows: Record<string, unknown>[] = []
  return {
    rows,
    from(table: string) {
      assert.equal(table, "sales_weekly_share_links")
      const filters: [string, unknown][] = []
      const q = {
        insert: async (row: Record<string, unknown>) => { rows.push({ revoked_at: null, ...row }); return { error: null } },
        select: () => q,
        eq: (col: string, v: unknown) => { filters.push([col, v]); return q },
        maybeSingle: async () => ({ data: rows.find((r) => filters.every(([c, v]) => r[c] === v)) ?? null, error: null }),
      }
      return q
    },
  }
}

test("週報の共有リンク: 鍵は推測できない長さで、保存するのはハッシュだけ・期限は2週間", async () => {
  assert.equal(SALES_WEEKLY_SHARE_TTL_DAYS, 14)
  const a = generateSalesWeeklyShareToken()
  const b = generateSalesWeeklyShareToken()
  assert.ok(isSalesWeeklyShareToken(a))
  assert.notEqual(a, b)
  assert.equal(isSalesWeeklyShareToken("short"), false)
  assert.equal(isSalesWeeklyShareToken(a + "x"), false)

  const db = fakeShareDb()
  const now = new Date("2026-12-14T00:00:00Z")
  const issued = await issueSalesWeeklyShareLink(db, { groupId: 52, weekStart: "2026-12-07", now })
  assert.equal(issued.expiresAt, "2026-12-28T00:00:00.000Z")
  assert.equal(db.rows.length, 1)
  assert.equal(db.rows[0].token_hash, await hashSalesWeeklyShareToken(issued.token))
  assert.ok(!JSON.stringify(db.rows).includes(issued.token))

  const url = salesWeeklySharePageUrl(issued.token, 52, "2026-12-07")
  assert.equal(url, `${salesWeeklyPageUrl(52, "2026-12-07")}#k=${issued.token}`)
  assert.ok(url.startsWith(SALES_WEEKLY_PAGE_BASE + "?"))
})

test("週報の共有リンク: 期限切れ・取り消し・知らない鍵では開けない", async () => {
  const db = fakeShareDb()
  const now = new Date("2026-12-14T00:00:00Z")
  const { token } = await issueSalesWeeklyShareLink(db, { groupId: 52, weekStart: "2026-12-07", now })
  assert.deepEqual(await resolveSalesWeeklyShareLink(db, token, new Date("2026-12-27T23:59:00Z")), {
    groupId: 52, weekStart: "2026-12-07", expiresAt: "2026-12-28T00:00:00.000Z",
  })
  assert.equal(await resolveSalesWeeklyShareLink(db, token, new Date("2026-12-28T00:00:00Z")), null)
  assert.equal(await resolveSalesWeeklyShareLink(db, generateSalesWeeklyShareToken(), now), null)
  assert.equal(await resolveSalesWeeklyShareLink(db, "not-a-key", now), null)
  assert.equal(await resolveSalesWeeklyShareLink(db, undefined, now), null)
  db.rows[0].revoked_at = "2026-12-15T00:00:00Z"
  assert.equal(await resolveSalesWeeklyShareLink(db, token, now), null)
})

test("週報の共有リンク: 表は Edge Function だけが触れ、ページはログイン中ならログインで開く", async () => {
  const migration = await read("supabase/migrations/20261214210000_sales_weekly_share_links.sql")
  assert.match(migration, /enable row level security/)
  assert.match(migration, /revoke all on public\.sales_weekly_share_links from public, anon, authenticated/)
  assert.doesNotMatch(migration, /create policy/)

  const api = await read("supabase/functions/admin-api/index.ts")
  assert.match(api, /req\.method === "POST" && path === "\/chat-sales-weekly-shared"/)
  assert.match(api, /resolveSalesWeeklyShareLink\(supabase, isRecord\(body\) \? body\.key : undefined\)/)
  // ログイン付きのルートはそのまま
  assert.match(api, /req\.method === "GET" && path === "\/chat-sales-weekly"\)/)

  const cron = await read("supabase/functions/mtalk-sales-weekly-cron/index.ts")
  assert.match(cron, /issueSalesWeeklyShareLink/)
  assert.match(cron, /using login link/)

  const page = await read("public/mtalk_sales_weekly.html")
  // 鍵はフラグメントから読み、URL のクエリには載せない
  assert.match(page, /location\.hash/)
  assert.match(page, /\/chat-sales-weekly-shared/)
  assert.match(page, /body: JSON\.stringify\(\{ key: shareKey \}\)/)
  // ログインしていれば先にログインで開く
  assert.ok(page.indexOf("sb.auth.getSession()") < page.indexOf("await loadShared(seq)"))
})

import {
  buildSalesDashboardCard,
  buildSalesDashboardData,
  issueSalesDashboardShareLink,
  jstToday,
  resolveSalesDashboardRange,
  resolveSalesDashboardShareLink,
  salesDashboardBudgetMonths,
  salesDashboardDedupeKey,
  SALES_DASHBOARD_PAGE_BASE,
  SALES_DASHBOARD_SHARE_TTL_DAYS,
  salesDashboardSharePageUrl,
} from "../supabase/functions/_shared/mtalk_sales_dashboard.ts"

function fakeDashboardDb() {
  const rows: Record<string, unknown>[] = []
  return {
    rows,
    from(table: string) {
      assert.equal(table, "sales_dashboard_share_links")
      const filters: [string, unknown][] = []
      const q = {
        insert: async (row: Record<string, unknown>) => { rows.push({ revoked_at: null, ...row }); return { error: null } },
        select: () => q,
        eq: (col: string, v: unknown) => { filters.push([col, v]); return q },
        maybeSingle: async () => ({ data: rows.find((r) => filters.every(([c, v]) => r[c] === v)) ?? null, error: null }),
      }
      return q
    },
  }
}

test("ダッシュボード: 期間の既定は昨日の月の1日〜昨日、上限93日・未来・古すぎ・逆順は不可", () => {
  const now = new Date("2026-12-20T18:20:00Z") // JST 12/21 3:20
  assert.equal(jstToday(now), "2026-12-21")
  assert.deepEqual(resolveSalesDashboardRange(undefined, undefined, now), { from: "2026-12-01", to: "2026-12-20" })
  assert.deepEqual(resolveSalesDashboardRange(undefined, undefined, new Date("2026-12-01T01:00:00Z")), { from: "2026-11-01", to: "2026-11-30" })
  assert.deepEqual(resolveSalesDashboardRange("2026-12-16", "2026-12-17", now), { from: "2026-12-16", to: "2026-12-17" })
  assert.deepEqual(resolveSalesDashboardRange("2026-09-20", "2026-12-21", now), { from: "2026-09-20", to: "2026-12-21" })
  assert.equal(resolveSalesDashboardRange("2026-09-19", "2026-12-21", now), null)
  assert.equal(resolveSalesDashboardRange("2026-12-18", "2026-12-17", now), null)
  assert.equal(resolveSalesDashboardRange("2026-12-21", "2026-12-22", now), null)
  assert.equal(resolveSalesDashboardRange("2024-12-31", "2025-01-02", now), null)
  assert.equal(resolveSalesDashboardRange("2026-02-30", "2026-03-01", now), null)
  assert.equal(resolveSalesDashboardRange("2026-12-01", undefined, now), null)
  assert.deepEqual(salesDashboardBudgetMonths({ from: "2026-11-25", to: "2026-12-03" }), ["2026-11", "2026-12"])
})

test("ダッシュボード: ページのデータは日ごとに売上と予算、データの無い日は null", () => {
  const data = buildSalesDashboardData({ from: "2026-12-16", to: "2026-12-17" }, [
    { key: "a", name: "A", sales: new Map([["2026-12-16", 100], ["2026-12-17", 0]]), budgets: new Map([["2026-12-17", 50]]) },
    { key: "b", name: "B", sales: new Map(), budgets: new Map([["2026-12-16", 10]]) },
  ])
  assert.deepEqual(data.dates, ["2026-12-16", "2026-12-17"])
  assert.deepEqual(data.stores[0].days, [
    { date: "2026-12-16", sales: 100, budget: null },
    { date: "2026-12-17", sales: 0, budget: 50 },
  ])
  assert.equal(data.stores[0].has_data, true)
  assert.equal(data.stores[1].has_data, false)
})

test("ダッシュボードの共有リンク: ハッシュだけ保存・2週間・週報とは別の表、期限切れや取り消しは開けない", async () => {
  assert.equal(SALES_DASHBOARD_SHARE_TTL_DAYS, 14)
  const db = fakeDashboardDb()
  const now = new Date("2026-12-21T00:00:00Z")
  const issued = await issueSalesDashboardShareLink(db, { groupId: 52, now })
  assert.equal(issued.expiresAt, "2027-01-04T00:00:00.000Z")
  assert.ok(!JSON.stringify(db.rows).includes(issued.token))
  assert.deepEqual(await resolveSalesDashboardShareLink(db, issued.token, now), { groupId: 52, expiresAt: "2027-01-04T00:00:00.000Z" })
  assert.equal(await resolveSalesDashboardShareLink(db, issued.token, new Date("2027-01-04T00:00:00Z")), null)
  assert.equal(await resolveSalesDashboardShareLink(db, "nope", now), null)
  db.rows[0].revoked_at = "2026-12-22T00:00:00Z"
  assert.equal(await resolveSalesDashboardShareLink(db, issued.token, now), null)

  const url = salesDashboardSharePageUrl(issued.token, 52)
  assert.equal(url, `${SALES_DASHBOARD_PAGE_BASE}?group_id=52#k=${issued.token}`)
  const card = buildSalesDashboardCard(url, issued.expiresAt)
  assert.match(card.text, /日次売上ダッシュボード/)
  assert.ok(!card.text.includes(issued.token))
  assert.equal(card.cards[0].action?.url, url)
  assert.match(String(card.cards[0].header?.subtitle), /1\/4までログインなしで開けます/)
  assert.equal(salesDashboardDedupeKey("2026-12-21"), "sales-dashboard:2026-12-21")
})

test("ダッシュボード: migration・admin-api・cron・ページのつながり", async () => {
  const migration = await read("supabase/migrations/20261221030000_sales_dashboard_share_links.sql")
  assert.match(migration, /create table if not exists public\.sales_dashboard_share_links/)
  assert.match(migration, /enable row level security/)
  assert.match(migration, /revoke all on table public\.sales_dashboard_share_links from public, anon, authenticated/)
  assert.doesNotMatch(migration, /cron\.(un)?schedule/)

  const api = await read("supabase/functions/admin-api/index.ts")
  assert.match(api, /req\.method === "POST" && path === "\/chat-sales-dashboard-shared"/)
  assert.match(api, /resolveSalesDashboardShareLink\(supabase, record\.key\)/)
  assert.match(api, /findSalesWeeklyRoom\(supabase, link\.groupId\)/)

  const cron = await read("supabase/functions/mtalk-sales-weekly-cron/index.ts")
  assert.match(cron, /if \(body\.dashboard === true\) return await runDashboard\(supabase, body\)/)
  assert.match(cron, /issueSalesDashboardShareLink/)

  const page = await read("public/mtalk_sales_dashboard.html")
  assert.match(page, /\/chat-sales-dashboard-shared/)
  assert.match(page, /name="referrer" content="no-referrer"/)
  assert.doesNotMatch(page, /supabase-2\.\d+\.\d+\.min\.js/)
  assert.match(page, /data-mode="day"[\s\S]*data-mode="month"[\s\S]*data-mode="range"/)
})

test("週報とダッシュボードを1枚に: 週報カードに「日・月・期間で調べる」ボタン、ダッシュボード単独の毎週カードは送らない", async () => {
  const range = resolveSalesWeekRange("2026-12-14", new Date("2026-12-21T00:00:00Z"))!
  const summary = summarizeSalesWeek(range, [])
  const both = buildSalesWeeklyCard(summary, new Date("2026-12-20T23:00:00Z"), { pageUrl: "https://example.test/w", dashboardUrl: "https://example.test/d" })
  assert.deepEqual(both.cards[0].actions?.map((a) => [a.label, a.url, a.style]), [
    ["グラフと店舗別の詳しいページを開く", "https://example.test/w", "primary"],
    ["日・月・期間で調べる", "https://example.test/d", "secondary"],
  ])
  // ダッシュボードの鍵が無いときは、これまでどおり週報ページのボタンだけ
  const weeklyOnly = buildSalesWeeklyCard(summary, new Date("2026-12-20T23:00:00Z"), { pageUrl: "https://example.test/w" })
  assert.equal(weeklyOnly.cards[0].actions, undefined)
  assert.equal(weeklyOnly.cards[0].action?.url, "https://example.test/w")

  const cron = await read("supabase/functions/mtalk-sales-weekly-cron/index.ts")
  const runStart = cron.indexOf("async function run(")
  const runEnd = cron.indexOf("async function runDashboard(")
  const run = cron.slice(runStart, runEnd)
  assert.match(run, /issueSalesDashboardShareLink\(supabase, \{ groupId: room\.id \}\)/)
  assert.match(run, /buildSalesWeeklyCard\(summary, createdAt, \{ pageUrl, dashboardUrl: dashboardWithBack \}\)/)
  assert.match(run, /&d=\$\{dashboardToken\}/)
  assert.doesNotMatch(run, /postDashboardCards/)

  const page = await read("public/mtalk_sales_weekly.html")
  assert.match(page, /get\('d'\)/)
  assert.match(page, /id="dashboardLink"/)
  assert.match(page, /mtalk_sales_dashboard\.html/)
})

test("ダッシュボードの戻るボタン: 週報から来たら「‹ 週報」でその週の週報ページへ、それ以外は「‹ 戻る」", async () => {
  const page = await read("public/mtalk_sales_dashboard.html")
  assert.match(page, /id="backLink"[^>]*>‹ 週報</)
  assert.match(page, /id="backBtn"[^>]*>‹ 戻る</)
  assert.match(page, /hash\.get\('w'\)/)
  assert.match(page, /new URL\('mtalk_sales_weekly\.html', location\.href\)/)
  assert.match(page, /history\.back\(\)/)
  assert.match(page, /min-height: 40px/)

  const weekly = await read("public/mtalk_sales_weekly.html")
  assert.doesNotMatch(weekly, /id="dashboardLink"[^>]*target="_blank"/)
  assert.match(weekly, /'&w=' \+ shareKey/)

  const cron = await read("supabase/functions/mtalk-sales-weekly-cron/index.ts")
  assert.match(cron, /&w=\$\{share\.token\}&ws=\$\{range\.weekStart\}/)
  assert.match(cron, /dashboardUrl: dashboardWithBack/)
})

test("ダッシュボード日表示: 前日データが欠けた店がある場合は合計の前日比を「—」にする", async () => {
  const page = await read("public/mtalk_sales_dashboard.html")
  assert.match(page, /const prevMissing = sum\.stores\.some\(\(s\) => storeSales\(data, s\.key, prev\) == null\)/)
  assert.match(page, /const ch = prevMissing \? \{ text: '—', cls: 'flat' \} : change\(sum\.total, prevTotal\)/)
})

test("週報ページ: 週を切り替えたら「日・月・期間で調べる」リンクの ws も表示中の週に更新する", async () => {
  const page = await read("public/mtalk_sales_weekly.html")
  assert.match(page, /function updateDashboardLink\(ws\)/)
  assert.match(page, /updateDashboardLink\(params\.get\('week_start'\)\)/)
  assert.match(page, /function render\(\) \{\s*\n\s*updateDashboardLink\(data\.week\.start\)/)
})
