// ---------- 全店舗売上の日次売上ダッシュボード：DBからの読み込み ----------
// 週報（mtalk_sales_weekly_data.ts）と同じ読み込み（fetchUnifiedDailySales・日別予算）を、指定の期間で行う。
// 計算と共有リンクは mtalk_sales_dashboard.ts。
import { fetchUnifiedDailySales } from './sales_reconciliation.ts'
import { fetchDailyBudgetMapForMonth } from './admin_receipt_sales.ts'
import { listReceiptSheetsStores } from '../../_shared/receipt_sheets_store_catalog.ts'
import {
  salesDashboardBudgetMonths,
  type SalesDashboardRange,
  type SalesDashboardStoreInput,
} from '../../_shared/mtalk_sales_dashboard.ts'

// deno-lint-ignore no-explicit-any
type DbClient = any

export async function loadSalesDashboardStoreInputs(supabase: DbClient, range: SalesDashboardRange): Promise<SalesDashboardStoreInput[]> {
  const months = salesDashboardBudgetMonths(range)
  const stores = listReceiptSheetsStores()
  return await Promise.all(stores.map(async (store) => {
    const [days, ...budgetMaps] = await Promise.all([
      fetchUnifiedDailySales(supabase, store.storePartitionKey, range.from, range.to),
      ...months.map((m) => fetchDailyBudgetMapForMonth(supabase, store.storePartitionKey, m)),
    ])
    const sales = new Map<string, number>()
    for (const d of days) if (d.gross_sales_yen != null) sales.set(d.date, d.gross_sales_yen)
    const budgets = new Map<string, number>()
    for (const map of budgetMaps) for (const [d, v] of map) if (d >= range.from && d <= range.to) budgets.set(d, v)
    return { key: store.storePartitionKey, name: store.storeDisplayName, sales, budgets }
  }))
}
