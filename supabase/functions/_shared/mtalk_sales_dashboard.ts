/**
 * 全店舗売上の日次売上ダッシュボード（ログインなしで開ける、期限付きの共有リンク）。
 *
 * - M-talk「全店舗売上 週報」ルームから開く。日・月・期間を切り替えて、店舗ごとの売上と予算を見る。
 * - 数字は週報と同じ読み込み（fetchUnifiedDailySales・日別予算）。ページを開くたびに読み直すので、毎日の更新が反映される。
 * - 鍵は 32 バイトの乱数（base64url、43文字）。保存するのは SHA-256 のハッシュだけ。鍵は URL のフラグメント（#k=…）に入れる。
 * - 1つの鍵で開けるのは、発行したルームのダッシュボードだけ。期限は発行から2週間（週報の共有リンクと同じ）。
 * - 週報の共有リンク（sales_weekly_share_links）とは別の表（sales_dashboard_share_links）に保存し、互いの鍵では開けない。
 */
import type { ChatCard } from './chat_bridge.ts'
import { addDaysIso, datesBetween } from './mtalk_sales_weekly.ts'
import {
  generateSalesWeeklyShareToken,
  hashSalesWeeklyShareToken,
  isSalesWeeklyShareToken,
} from './mtalk_sales_weekly_share.ts'

// deno-lint-ignore no-explicit-any
type DbClient = any

export const SALES_DASHBOARD_SHARE_TTL_DAYS = 14
export const SALES_DASHBOARD_SHARE_TABLE = 'sales_dashboard_share_links'
export const SALES_DASHBOARD_PAGE_BASE = 'https://marugo-s.github.io/line_report/mtalk_sales_dashboard.html'
/** 1回に読む最大日数（期間指定の上限）。店舗数×日数で読み込みが重くならないようにする。 */
export const SALES_DASHBOARD_MAX_DAYS = 93
/** これより前の日付は読まない。 */
export const SALES_DASHBOARD_EARLIEST = '2025-01-01'

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false
  const ms = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value
}

/** JST の今日（YYYY-MM-DD）。 */
export function jstToday(now: Date = new Date()): string {
  return new Date(now.getTime() + 9 * 3600000).toISOString().slice(0, 10)
}

export type SalesDashboardRange = { from: string; to: string }

/**
 * 読む期間を決める。指定が無ければ「昨日の月の1日〜昨日」。
 * 日付の形が違う・from > to・上限日数を超える・未来・古すぎる、は null。
 */
export function resolveSalesDashboardRange(from: unknown, to: unknown, now: Date = new Date()): SalesDashboardRange | null {
  const today = jstToday(now)
  if (from == null && to == null) {
    const yesterday = addDaysIso(today, -1)
    return { from: `${yesterday.slice(0, 7)}-01`, to: yesterday }
  }
  if (!validDate(from) || !validDate(to)) return null
  if (from > to || to > today || from < SALES_DASHBOARD_EARLIEST) return null
  if (datesBetween(from, to).length > SALES_DASHBOARD_MAX_DAYS) return null
  return { from, to }
}

/** 予算を読む月（YYYY-MM）。 */
export function salesDashboardBudgetMonths(range: SalesDashboardRange): string[] {
  const months = new Set<string>()
  for (const d of datesBetween(range.from, range.to)) months.add(d.slice(0, 7))
  return [...months].sort()
}

export type SalesDashboardStoreInput = {
  key: string
  name: string
  /** データがある日だけ（日付 → 税込総売上）。 */
  sales: Map<string, number>
  /** 日別予算（日付 → 円）。 */
  budgets: Map<string, number>
}

export type SalesDashboardStore = {
  key: string
  name: string
  /** from〜to の日ごと。売上データが無い日は sales: null、予算が無い日は budget: null。 */
  days: { date: string; sales: number | null; budget: number | null }[]
  /** 期間内に売上データが1日でもあるか */
  has_data: boolean
}

export type SalesDashboardData = {
  from: string
  to: string
  dates: string[]
  stores: SalesDashboardStore[]
}

/** ページに渡す形にする。金額の計算（合計・予算比など）はページ側で、選んだ日・月・期間に合わせて行う。 */
export function buildSalesDashboardData(range: SalesDashboardRange, inputs: SalesDashboardStoreInput[]): SalesDashboardData {
  const dates = datesBetween(range.from, range.to)
  const stores = inputs.map((s) => {
    const days = dates.map((date) => ({
      date,
      sales: s.sales.has(date) ? s.sales.get(date)! : null,
      budget: s.budgets.has(date) ? s.budgets.get(date)! : null,
    }))
    return { key: s.key, name: s.name, days, has_data: days.some((d) => d.sales != null) }
  })
  return { from: range.from, to: range.to, dates, stores }
}

export function salesDashboardShareExpiresAt(now: Date = new Date()): Date {
  return new Date(now.getTime() + SALES_DASHBOARD_SHARE_TTL_DAYS * 86400000)
}

/** ルームから開くダッシュボードの URL（鍵はフラグメント）。 */
export function salesDashboardSharePageUrl(token: string, groupId: number): string {
  return `${SALES_DASHBOARD_PAGE_BASE}?group_id=${encodeURIComponent(String(groupId))}#k=${token}`
}

/** 共有リンクを発行して保存する。返すのは鍵そのもの（保存はハッシュだけ）。 */
export async function issueSalesDashboardShareLink(
  supabase: DbClient,
  input: { groupId: number; now?: Date },
): Promise<{ token: string; expiresAt: string }> {
  const token = generateSalesWeeklyShareToken()
  const expiresAt = salesDashboardShareExpiresAt(input.now ?? new Date()).toISOString()
  const { error } = await supabase.from(SALES_DASHBOARD_SHARE_TABLE).insert({
    token_hash: await hashSalesWeeklyShareToken(token),
    chat_group_id: input.groupId,
    expires_at: expiresAt,
  })
  if (error) throw new Error('sales dashboard share link insert failed')
  return { token, expiresAt }
}

/** 鍵から、開けるルームを引く。形が違う・見つからない・期限切れ・取り消し済みは null。 */
export async function resolveSalesDashboardShareLink(
  supabase: DbClient,
  token: unknown,
  now: Date = new Date(),
): Promise<{ groupId: number; expiresAt: string } | null> {
  if (!isSalesWeeklyShareToken(token)) return null
  const { data, error } = await supabase.from(SALES_DASHBOARD_SHARE_TABLE)
    .select('chat_group_id, expires_at, revoked_at')
    .eq('token_hash', await hashSalesWeeklyShareToken(token))
    .maybeSingle()
  if (error) throw new Error('sales dashboard share link lookup failed')
  if (!data || data.revoked_at) return null
  const expiresAt = String(data.expires_at ?? '')
  const expiresMs = Date.parse(expiresAt)
  if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) return null
  const groupId = Number(data.chat_group_id)
  if (!Number.isSafeInteger(groupId) || groupId <= 0) return null
  return { groupId, expiresAt }
}

/** ルームに送るカード（ボタン1つ）。週報カードと同じ形（header・sections・action）。 */
export function buildSalesDashboardCard(pageUrl: string, expiresAt: string): { text: string; cards: ChatCard[] } {
  const until = new Date(Date.parse(expiresAt) + 9 * 3600000)
  const untilLabel = `${until.getUTCMonth() + 1}/${until.getUTCDate()}`
  return {
    text: '[全店舗売上] 日次売上ダッシュボード\n日・月・期間を切り替えて、店舗ごとの売上と予算を見られます',
    cards: [{
      header: { eyebrow: '全店舗売上', title: '日次売上ダッシュボード', subtitle: `${untilLabel}までログインなしで開けます` },
      sections: [
        { type: 'note', size: 'sm', text: '日・月・期間を切り替えて、店舗ごとの売上と予算を見られます。開くたびに最新の数字を読み込みます。' },
      ],
      action: { label: 'ダッシュボードを開く', url: pageUrl, style: 'primary' as const },
    }],
  }
}

/** 同じルームに同じ日に2回送らない（chat_alert_dispatches）。 */
export function salesDashboardDedupeKey(dateJst: string): string {
  return `sales-dashboard:${dateJst}`
}
