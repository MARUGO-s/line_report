// ---------- 全店舗売上の週次ふりかえり：DBからの読み込み ----------
// mtalk-sales-weekly-cron（カード投稿）と admin-api /chat-sales-weekly（詳しいページ）が同じ値を使うよう、
// 店舗ごとの売上・予算の読み込みと、週報Botが参加しているルームの判定をここにまとめる。
// 計算とカードは mtalk_sales_weekly.ts（DBに触れない）。
import { type BotRoomRow } from '../../_shared/mtalk_external_post.ts'
import { loanReportRooms } from '../../_shared/mtalk_loan_report.ts'
import { fetchUnifiedDailySales } from './sales_reconciliation.ts'
import { fetchDailyBudgetMapForMonth } from './admin_receipt_sales.ts'
import { listReceiptSheetsStores } from '../../_shared/receipt_sheets_store_catalog.ts'
import {
  budgetMonths,
  SALES_WEEKLY_BOT_ID,
  salesFetchRange,
  type SalesWeeklyStoreInput,
  type SalesWeekRange,
} from '../../_shared/mtalk_sales_weekly.ts'

// deno-lint-ignore no-explicit-any
type DbClient = any

/** 全店舗（全店舗売上スプレッドシートと同じ並び）の売上（日別の採用値）と日割り予算。 */
export async function loadSalesWeeklyStoreInputs(supabase: DbClient, range: SalesWeekRange): Promise<SalesWeeklyStoreInput[]> {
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

/** 週報Botが参加しているルーム（1対1・ゴミ箱・管理者通知を除く）。 */
export async function salesWeeklyBotRooms(supabase: DbClient): Promise<{ id: number; name: string }[]> {
  const { data: memberships, error } = await supabase.from('chat_group_members').select('group_id').eq('user_id', SALES_WEEKLY_BOT_ID).limit(1000)
  if (error) throw new Error('bot rooms failed')
  const groupIds = (memberships ?? []).map((m: { group_id: number }) => Number(m.group_id))
  if (!groupIds.length) return []
  const { data: groups, error: gError } = await supabase.from('chat_groups')
    .select('id, group_name, is_direct, trashed_at, is_admin_notice_room, is_store_room').in('id', groupIds)
  if (gError) throw new Error('bot rooms failed')
  return loanReportRooms((groups ?? []) as BotRoomRow[])
}

/** このルームが週報の届くルームか（週報Botが参加していて、1対1・ゴミ箱・管理者通知ではない）。 */
export async function findSalesWeeklyRoom(supabase: DbClient, groupId: number): Promise<{ id: number; name: string } | null> {
  if (!Number.isSafeInteger(groupId) || groupId <= 0) return null
  const { data: member, error } = await supabase.from('chat_group_members').select('group_id')
    .eq('group_id', groupId).eq('user_id', SALES_WEEKLY_BOT_ID).maybeSingle()
  if (error) throw new Error('sales weekly room check failed')
  if (!member) return null
  const { data: group, error: gError } = await supabase.from('chat_groups')
    .select('id, group_name, is_direct, trashed_at, is_admin_notice_room, is_store_room').eq('id', groupId).maybeSingle()
  if (gError) throw new Error('sales weekly room check failed')
  if (!group) return null
  return loanReportRooms([group as BotRoomRow])[0] ?? null
}
