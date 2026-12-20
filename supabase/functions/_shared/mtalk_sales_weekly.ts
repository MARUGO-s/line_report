// ---------- 全店舗売上の週次ふりかえり（mtalk-sales-weekly-cron） ----------
// 毎週月曜 8:00（JST）に pg_cron が mtalk-sales-weekly-cron を起動し、先週（月〜日）の全店舗の売上を
// 専用Bot「売上週報」（…b075）として、Bot が参加しているルーム（既定は migration で作る「全店舗売上 週報」）へ投稿する。
//
// - 売上: 各店の日別の採用値（fetchUnifiedDailySales。日別修正 → ジャーナル → レシート）の税込総売上。
// - 予算: 管理画面の「売上分析」と同じ日割り（月間予算 × 曜日・祝日の重み、日別の直接入力が優先）。
// - 店舗: スプレッドシート連携と同じ RECEIPT_SHEETS_STORE_CATALOG（全店舗売上スプレッドシートと同じ並び）。
// - 中身: 全店の合計 → 予算に届かなかった店 → 前週より伸びた店 → 店舗別 → 月初からの累計 →
//   0円・データなしの店（原因は推測しない）。
// ここは計算とカードの組み立てだけ（DB・ネットワークに触れない）。テストは tests/mtalk_sales_weekly.test.ts。
import type { ChatCard, ChatCardSection } from './chat_bridge.ts'

export const SALES_WEEKLY_BOT_ID = '00000000-0000-4000-8000-00000000b075'
export const SALES_WEEKLY_BOT_USERNAME = '売上週報'
export const SALES_WEEKLY_ROOM_NAME = '全店舗売上 週報'
export const SALES_WEEKLY_CARD_KIND = 'sales_weekly_report'
export const SALES_WEEKLY_LIST_MAX = 5
/** 週報の詳しいページ（M-talk のログインで開く。データは admin-api /chat-sales-weekly から読む）。 */
export const SALES_WEEKLY_PAGE_BASE = 'https://marugo-s.github.io/line_report/mtalk_sales_weekly.html'

const DAY_MS = 86_400_000
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土']

export type SalesWeekRange = {
  /** 先週の月曜（YYYY-MM-DD、JST の暦日） */
  weekStart: string
  /** 先週の日曜 */
  weekEnd: string
  /** 前々週の月曜（前週比の比較用） */
  prevWeekStart: string
  /** 前々週の日曜 */
  prevWeekEnd: string
  /** weekEnd の月の1日（月初からの累計用） */
  monthStart: string
}

export type SalesWeeklyStoreInput = {
  key: string
  name: string
  /** データがある日だけ（日付 → 税込総売上）。prevWeekStart〜weekEnd と monthStart〜weekEnd を含む。 */
  sales: Map<string, number>
  /** 日別予算（日付 → 円）。予算が無い店は空。 */
  budgets: Map<string, number>
}

export type SalesWeeklyStoreRow = {
  key: string
  name: string
  weekSales: number
  weekBudget: number | null
  prevWeekSales: number
  prevWeekHasData: boolean
  monthSales: number
  monthDataDays: number
  monthBudget: number | null
  dataDays: number
  /** 予算のある日（＝営業日）なのにデータが無い日 */
  missingBudgetDays: number
}

export type SalesWeeklySummary = {
  range: SalesWeekRange
  stores: SalesWeeklyStoreRow[]
  totalSales: number
  totalPrevSales: number
  /** 先週・前々週とも売上データのある店だけの合計（全店の前週比の分子・分母） */
  comparableSales: number
  comparablePrevSales: number
  comparableStoreCount: number
  /** 予算のある店だけの合計（予算比の分子・分母） */
  budgetedSales: number
  budgetedBudget: number
  budgetedStoreCount: number
  monthSales: number
  monthBudgetedSales: number
  monthBudget: number
  monthBudgetedStoreCount: number
  /** 月初から売上データがあるのに予算のない店の数（予算比の範囲外の金額がある） */
  monthUnbudgetedDataStoreCount: number
  noData: string[]
  zeroSales: string[]
  partial: { name: string; days: number }[]
}

function isoFromUtcMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function utcMs(iso: string): number {
  return Date.parse(`${iso}T00:00:00Z`)
}

export function addDaysIso(iso: string, days: number): string {
  return isoFromUtcMs(utcMs(iso) + days * DAY_MS)
}

/** 先週（月〜日、JST）。月曜に動けば「昨日まで」の7日。 */
export function previousSalesWeek(now: Date = new Date()): SalesWeekRange {
  const todayJst = isoFromUtcMs(now.getTime() + 9 * 3_600_000)
  const dow = new Date(`${todayJst}T00:00:00Z`).getUTCDay() // 0=日
  const thisMonday = addDaysIso(todayJst, -((dow + 6) % 7))
  const weekStart = addDaysIso(thisMonday, -7)
  const weekEnd = addDaysIso(thisMonday, -1)
  return {
    weekStart,
    weekEnd,
    prevWeekStart: addDaysIso(weekStart, -7),
    prevWeekEnd: addDaysIso(weekStart, -1),
    monthStart: `${weekEnd.slice(0, 7)}-01`,
  }
}

/**
 * week_start（月曜、YYYY-MM-DD）から週の範囲を作る。省略なら先週。
 * 月曜でない・形式が違う・まだ終わっていない週（先週より後）は null。
 */
export function resolveSalesWeekRange(weekStart: unknown, now: Date = new Date()): SalesWeekRange | null {
  const latest = previousSalesWeek(now)
  if (weekStart == null || weekStart === '') return latest
  const s = String(weekStart)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(utcMs(s)) || isoFromUtcMs(utcMs(s)) !== s) return null
  if (new Date(`${s}T00:00:00Z`).getUTCDay() !== 1 || s > latest.weekStart) return null
  // その月曜の翌週の月曜を「今日」とみなす
  const range = previousSalesWeek(new Date(utcMs(addDaysIso(s, 7)) - 9 * 3_600_000))
  return range.weekStart === s ? range : null
}

export function datesBetween(from: string, toInclusive: string): string[] {
  const out: string[] = []
  for (let d = from; d <= toInclusive; d = addDaysIso(d, 1)) out.push(d)
  return out
}

/** 取得が必要な期間（前々週の月曜〜先週の日曜、と月初〜先週の日曜のうち早いほうから）。 */
export function salesFetchRange(range: SalesWeekRange): { from: string; to: string } {
  return { from: range.prevWeekStart < range.monthStart ? range.prevWeekStart : range.monthStart, to: range.weekEnd }
}

/** 予算が必要な月（YYYY-MM）。先週と月初からの累計がまたぐ月。 */
export function budgetMonths(range: SalesWeekRange): string[] {
  const months = new Set<string>()
  for (const d of datesBetween(salesFetchRange(range).from, range.weekEnd)) months.add(d.slice(0, 7))
  return [...months].sort()
}

function sumOver(map: Map<string, number>, dates: string[]): { sum: number; count: number } {
  let sum = 0
  let count = 0
  for (const d of dates) {
    const v = map.get(d)
    if (v == null) continue
    sum += v
    count += 1
  }
  return { sum, count }
}

export function summarizeSalesWeek(range: SalesWeekRange, inputs: SalesWeeklyStoreInput[]): SalesWeeklySummary {
  const week = datesBetween(range.weekStart, range.weekEnd)
  const prev = datesBetween(range.prevWeekStart, range.prevWeekEnd)
  const month = datesBetween(range.monthStart, range.weekEnd)
  const stores: SalesWeeklyStoreRow[] = inputs.map((s) => {
    const w = sumOver(s.sales, week)
    const p = sumOver(s.sales, prev)
    const m = sumOver(s.sales, month)
    const wb = sumOver(s.budgets, week)
    const mb = sumOver(s.budgets, month)
    const missingBudgetDays = week.filter((d) => (s.budgets.get(d) ?? 0) > 0 && !s.sales.has(d)).length
    return {
      key: s.key,
      name: s.name,
      weekSales: w.sum,
      weekBudget: wb.sum > 0 ? wb.sum : null,
      prevWeekSales: p.sum,
      prevWeekHasData: p.count > 0,
      monthSales: m.sum,
      monthDataDays: m.count,
      monthBudget: mb.sum > 0 ? mb.sum : null,
      dataDays: w.count,
      missingBudgetDays,
    }
  })
  const budgeted = stores.filter((s) => s.weekBudget != null && s.dataDays > 0)
  const monthBudgeted = stores.filter((s) => s.monthBudget != null)
  // データが来ていない店の前週分を「減った売上」と数えないよう、両週ともデータのある店だけで比べる
  const comparable = stores.filter((s) => s.dataDays > 0 && s.prevWeekHasData)
  return {
    range,
    stores,
    totalSales: stores.reduce((n, s) => n + s.weekSales, 0),
    totalPrevSales: stores.reduce((n, s) => n + s.prevWeekSales, 0),
    comparableSales: comparable.reduce((n, s) => n + s.weekSales, 0),
    comparablePrevSales: comparable.reduce((n, s) => n + s.prevWeekSales, 0),
    comparableStoreCount: comparable.length,
    budgetedSales: budgeted.reduce((n, s) => n + s.weekSales, 0),
    budgetedBudget: budgeted.reduce((n, s) => n + (s.weekBudget ?? 0), 0),
    budgetedStoreCount: budgeted.length,
    monthSales: stores.reduce((n, s) => n + s.monthSales, 0),
    monthBudgetedSales: monthBudgeted.reduce((n, s) => n + s.monthSales, 0),
    monthBudget: monthBudgeted.reduce((n, s) => n + (s.monthBudget ?? 0), 0),
    monthBudgetedStoreCount: monthBudgeted.length,
    monthUnbudgetedDataStoreCount: stores.filter((s) => s.monthDataDays > 0 && s.monthBudget == null).length,
    noData: stores.filter((s) => s.dataDays === 0).map((s) => s.name),
    zeroSales: stores.filter((s) => s.dataDays > 0 && s.weekSales === 0).map((s) => s.name),
    partial: stores
      .filter((s) => s.dataDays > 0 && s.weekSales > 0 && s.missingBudgetDays > 0)
      .map((s) => ({ name: s.name, days: s.missingBudgetDays })),
  }
}

export function yen(n: number): string {
  return `${n < 0 ? '-' : ''}¥${Math.abs(Math.round(n)).toLocaleString('ja-JP')}`
}

function signedYen(n: number): string {
  return `${n > 0 ? '+' : n < 0 ? '-' : '±'}¥${Math.abs(Math.round(n)).toLocaleString('ja-JP')}`
}

function pct(numerator: number, denominator: number): string {
  return `${Math.round((numerator / denominator) * 100)}%`
}

function changePct(now: number, before: number): string {
  const v = Math.round(((now - before) / before) * 100)
  return `${v > 0 ? '+' : v < 0 ? '' : '±'}${v}%`
}

function md(iso: string): string {
  return `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`
}

function mdw(iso: string): string {
  return `${md(iso)}(${WEEKDAYS[new Date(`${iso}T00:00:00Z`).getUTCDay()]})`
}

function storeLine(s: SalesWeeklyStoreRow): string {
  if (s.dataDays === 0) return 'データなし'
  const parts = [yen(s.weekSales)]
  if (s.weekBudget != null) parts.push(`予算比 ${pct(s.weekSales, s.weekBudget)}`)
  if (s.prevWeekHasData && s.prevWeekSales > 0) parts.push(`前週比 ${changePct(s.weekSales, s.prevWeekSales)}`)
  return parts.join('・')
}

/** 投稿するカードと、トーク一覧・通知用の文。 */
export function buildSalesWeeklyCard(
  summary: SalesWeeklySummary,
  createdAt: Date = new Date(),
  options: { pageUrl?: string | null; dashboardUrl?: string | null } = {},
): { text: string; cards: ChatCard[] } {
  const { range } = summary
  const createdJst = new Date(createdAt.getTime() + 9 * 3_600_000)
  const created = `${createdJst.getUTCMonth() + 1}/${createdJst.getUTCDate()} ${createdJst.getUTCHours()}:${String(createdJst.getUTCMinutes()).padStart(2, '0')}`
  const period = `${mdw(range.weekStart)}〜${mdw(range.weekEnd)}`
  const sections: ChatCardSection[] = []

  const totalRows: { label: string; value: string }[] = [{ label: '売上合計', value: yen(summary.totalSales) }]
  if (summary.budgetedBudget > 0) {
    const scope = summary.budgetedStoreCount < summary.stores.length - summary.noData.length
      ? `（予算のある${summary.budgetedStoreCount}店）`
      : ''
    totalRows.push({ label: '予算比', value: `${pct(summary.budgetedSales, summary.budgetedBudget)}${scope}・予算 ${yen(summary.budgetedBudget)}` })
  }
  if (summary.comparablePrevSales > 0) {
    const scope = summary.comparableStoreCount < summary.stores.length - summary.noData.length
      ? `（両週ともデータのある${summary.comparableStoreCount}店）`
      : ''
    totalRows.push({
      label: '前週比',
      value: `${changePct(summary.comparableSales, summary.comparablePrevSales)}（${signedYen(summary.comparableSales - summary.comparablePrevSales)}）${scope}`,
    })
  }
  sections.push({ type: 'heading', text: '全店' }, { type: 'fields', rows: totalRows })

  const behind = summary.stores
    .filter((s) => s.dataDays > 0 && s.weekBudget != null && s.weekSales < s.weekBudget)
    .sort((a, b) => a.weekSales / (a.weekBudget ?? 1) - b.weekSales / (b.weekBudget ?? 1))
    .slice(0, SALES_WEEKLY_LIST_MAX)
  if (behind.length) {
    sections.push({ type: 'separator' }, { type: 'heading', text: '予算に届かなかった店' }, {
      type: 'fields',
      rows: behind.map((s) => ({ label: s.name, value: `${pct(s.weekSales, s.weekBudget ?? 1)}（${signedYen(s.weekSales - (s.weekBudget ?? 0))}）` })),
    })
  }

  const grew = summary.stores
    .filter((s) => s.dataDays > 0 && s.prevWeekHasData && s.prevWeekSales > 0 && s.weekSales > s.prevWeekSales)
    .sort((a, b) => b.weekSales / b.prevWeekSales - a.weekSales / a.prevWeekSales)
    .slice(0, SALES_WEEKLY_LIST_MAX)
  if (grew.length) {
    sections.push({ type: 'separator' }, { type: 'heading', text: '前週より伸びた店' }, {
      type: 'fields',
      rows: grew.map((s) => ({ label: s.name, value: `${changePct(s.weekSales, s.prevWeekSales)}（${signedYen(s.weekSales - s.prevWeekSales)}）` })),
    })
  }

  const listed = [...summary.stores].sort((a, b) => b.weekSales - a.weekSales)
  sections.push({ type: 'separator' }, { type: 'heading', text: '店舗別' }, {
    type: 'fields',
    rows: listed.map((s) => ({ label: s.name, value: storeLine(s) })),
  })

  const monthPeriod = `${md(range.monthStart)}〜${md(range.weekEnd)}`
  const monthRatio = `予算比 ${pct(summary.monthBudgetedSales, summary.monthBudget)}（予算 ${yen(summary.monthBudget)}）`
  // 予算比の分子と分母は予算のある店だけ。予算のない店がある月は、その範囲の金額を並べて書く
  const monthLine = summary.monthBudget <= 0
    ? `${monthPeriod}の累計は ${yen(summary.monthSales)}です（予算は未登録）。`
    : summary.monthUnbudgetedDataStoreCount > 0
      ? `${monthPeriod}の累計は ${yen(summary.monthSales)}。予算のある${summary.monthBudgetedStoreCount}店では ${yen(summary.monthBudgetedSales)}、${monthRatio}です。`
      : `${monthPeriod}の累計は ${yen(summary.monthSales)}、${monthRatio}です。`
  sections.push({ type: 'separator' }, { type: 'heading', text: '月初から' }, { type: 'note', size: 'sm', text: monthLine })

  const gaps: string[] = []
  const empty = [...summary.zeroSales, ...summary.noData]
  if (empty.length) gaps.push(`0円またはデータなし: ${empty.join('、')}。`)
  if (summary.partial.length) {
    gaps.push(`一部の日のデータなし: ${summary.partial.map((p) => `${p.name}（${p.days}日）`).join('、')}。`)
  }
  if (gaps.length) gaps.push('原因はまだ確認していません。')
  gaps.push('金額は税込の総売上（日別修正 → ジャーナル → レシートの採用値）、予算は月間予算の日割りです。')
  sections.push({ type: 'separator' }, { type: 'note', size: 'xs', text: gaps.join('\n') })

  const head = [`売上合計 ${yen(summary.totalSales)}`]
  if (summary.budgetedBudget > 0) head.push(`予算比 ${pct(summary.budgetedSales, summary.budgetedBudget)}`)
  if (summary.comparablePrevSales > 0) head.push(`前週比 ${changePct(summary.comparableSales, summary.comparablePrevSales)}`)
  return {
    text: `[全店舗売上] ${md(range.weekStart)}〜${md(range.weekEnd)} の週次ふりかえり\n${head.join('・')}`,
    cards: [{
      header: { eyebrow: '全店舗売上', title: '週次ふりかえり', subtitle: `${period} · ${created} 作成` },
      sections,
      ...(options.pageUrl ? { action: { label: 'グラフと店舗別の詳しいページを開く', url: options.pageUrl, style: 'primary' as const } } : {}),
      // 日次売上ダッシュボード（日・月・期間で調べる）へのボタン。あるときは週報ページのボタンと並べる。
      ...(options.pageUrl && options.dashboardUrl ? {
        actions: [
          { label: 'グラフと店舗別の詳しいページを開く', url: options.pageUrl, style: 'primary' as const },
          { label: '日・月・期間で調べる', url: options.dashboardUrl, style: 'secondary' as const },
        ],
      } : {}),
    }],
  }
}

/** 同じルームに同じ週は1回だけ（chat_alert_dispatches）。 */
export function salesWeeklyDedupeKey(range: SalesWeekRange): string {
  return `sales-weekly:${range.weekStart}`
}

/** カードのボタンから開くページ（ログイン必須。URL に鍵は入れない）。 */
export function salesWeeklyPageUrl(groupId: number, weekStart: string): string {
  const params = new URLSearchParams({ from: 'chat', group_id: String(groupId), week_start: weekStart })
  return `${SALES_WEEKLY_PAGE_BASE}?${params.toString()}`
}

export type SalesWeeklyPageDay = {
  date: string
  /** その日の売上（データのある店の合計）。どの店にもデータが無ければ null。 */
  sales: number | null
  /** その日の予算（予算のある店の合計）。 */
  budget: number | null
  /** 前週の同じ曜日の売上 */
  prev_sales: number | null
  /** その日にデータのあった店の数 */
  stores_with_data: number
  /** 予算比用: その日に予算とデータの両方がある店だけの売上（KPI の予算比と同じ店の揃え方） */
  budgeted_sales: number | null
  /** 予算比用: 上と同じ店の予算 */
  budgeted_budget: number | null
  /** 前週比用: その日と前週の同じ曜日の両方にデータがある店だけの売上 */
  comparable_sales: number | null
  /** 前週比用: 上と同じ店の前週の同じ曜日の売上 */
  comparable_prev_sales: number | null
}

export type SalesWeeklyPageStoreDay = { date: string; sales: number | null; budget: number | null; prev_sales: number | null }

export type SalesWeeklyPageStore = {
  key: string
  name: string
  week_sales: number
  week_budget: number | null
  prev_week_sales: number
  prev_week_has_data: boolean
  month_sales: number
  month_data_days: number
  month_budget: number | null
  data_days: number
  missing_budget_days: number
  daily: SalesWeeklyPageStoreDay[]
}

export type SalesWeeklyPageData = {
  week: { start: string; end: string; prev_start: string; prev_end: string; month_start: string }
  totals: {
    store_count: number
    sales: number
    prev_sales: number
    comparable_sales: number
    comparable_prev_sales: number
    comparable_store_count: number
    budgeted_sales: number
    budgeted_budget: number
    budgeted_store_count: number
    month_sales: number
    month_budgeted_sales: number
    month_budget: number
    month_budgeted_store_count: number
    month_unbudgeted_data_store_count: number
  }
  days: SalesWeeklyPageDay[]
  stores: SalesWeeklyPageStore[]
  gaps: { no_data: string[]; zero_sales: string[]; partial: { name: string; days: number }[] }
}

/**
 * ページ用のデータ。合計・店舗行はカードと同じ summarizeSalesWeek の値をそのまま使い、
 * グラフ用に日別（全店合計と店ごと、前週の同じ曜日つき）を足す。
 */
export function buildSalesWeeklyPageData(summary: SalesWeeklySummary, inputs: SalesWeeklyStoreInput[]): SalesWeeklyPageData {
  const { range } = summary
  const week = datesBetween(range.weekStart, range.weekEnd)
  const byKey = new Map(inputs.map((input) => [input.key, input]))
  const stores: SalesWeeklyPageStore[] = summary.stores.map((row) => {
    const input = byKey.get(row.key)
    return {
      key: row.key,
      name: row.name,
      week_sales: row.weekSales,
      week_budget: row.weekBudget,
      prev_week_sales: row.prevWeekSales,
      prev_week_has_data: row.prevWeekHasData,
      month_sales: row.monthSales,
      month_data_days: row.monthDataDays,
      month_budget: row.monthBudget,
      data_days: row.dataDays,
      missing_budget_days: row.missingBudgetDays,
      daily: week.map((date) => ({
        date,
        sales: input?.sales.get(date) ?? null,
        budget: input?.budgets.get(date) ?? null,
        prev_sales: input?.sales.get(addDaysIso(date, -7)) ?? null,
      })),
    }
  })
  const days: SalesWeeklyPageDay[] = week.map((date, i) => {
    let sales: number | null = null
    let budget: number | null = null
    let prev: number | null = null
    let withData = 0
    // 比率は分子と分母を同じ店で揃える（データの来ていない店の予算や前週分を混ぜない）
    let budgetedSales: number | null = null
    let budgetedBudget: number | null = null
    let comparableSales: number | null = null
    let comparablePrev: number | null = null
    for (const store of stores) {
      const d = store.daily[i]
      if (d.sales != null) { sales = (sales ?? 0) + d.sales; withData += 1 }
      if (d.budget != null) budget = (budget ?? 0) + d.budget
      if (d.prev_sales != null) prev = (prev ?? 0) + d.prev_sales
      if (d.sales != null && d.budget != null && d.budget > 0) {
        budgetedSales = (budgetedSales ?? 0) + d.sales
        budgetedBudget = (budgetedBudget ?? 0) + d.budget
      }
      if (d.sales != null && d.prev_sales != null) {
        comparableSales = (comparableSales ?? 0) + d.sales
        comparablePrev = (comparablePrev ?? 0) + d.prev_sales
      }
    }
    return {
      date,
      sales,
      budget,
      prev_sales: prev,
      stores_with_data: withData,
      budgeted_sales: budgetedSales,
      budgeted_budget: budgetedBudget,
      comparable_sales: comparableSales,
      comparable_prev_sales: comparablePrev,
    }
  })
  return {
    week: { start: range.weekStart, end: range.weekEnd, prev_start: range.prevWeekStart, prev_end: range.prevWeekEnd, month_start: range.monthStart },
    totals: {
      store_count: summary.stores.length,
      sales: summary.totalSales,
      prev_sales: summary.totalPrevSales,
      comparable_sales: summary.comparableSales,
      comparable_prev_sales: summary.comparablePrevSales,
      comparable_store_count: summary.comparableStoreCount,
      budgeted_sales: summary.budgetedSales,
      budgeted_budget: summary.budgetedBudget,
      budgeted_store_count: summary.budgetedStoreCount,
      month_sales: summary.monthSales,
      month_budgeted_sales: summary.monthBudgetedSales,
      month_budget: summary.monthBudget,
      month_budgeted_store_count: summary.monthBudgetedStoreCount,
      month_unbudgeted_data_store_count: summary.monthUnbudgetedDataStoreCount,
    },
    days,
    stores,
    gaps: { no_data: summary.noData, zero_sales: summary.zeroSales, partial: summary.partial },
  }
}
