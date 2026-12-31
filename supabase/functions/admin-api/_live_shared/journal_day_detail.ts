/**
 * 1店舗・1営業日の電子ジャーナル商品明細（読み取り専用・全店舗共通）。
 * 原本の伝票合計・商品合計・日計が一致し、統一売上の採用元がジャーナルで
 * 金額も同じ日だけを返す。それ以外は available:false。伝票番号・卓番号・個票は返さない。
 */
import { reconcileParsedJournalDayDetail } from "../../_shared/journal_product_index.ts"
import { canonicalStorePartitionKeyForDb } from "../../_shared/receipt_sheets_store_catalog.ts"

type Json = Record<string, unknown>

function isRecord(value: unknown): value is Json {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

/** 商品名に単独で転記された卓番号を伏せる（「卓42」「42番」も対象、2420などの一部は対象外）。 */
function maskTableNo(name: string, tableNos: readonly string[]): string {
  let out = name.normalize("NFKC")
  let hit = false
  for (const no of tableNos) {
    const pattern = new RegExp(`(^|[\\s(（#:：]|卓)${no}(?=$|[\\s)）番卓様])`, "g")
    out = out.replace(pattern, (_m, lead) => {
      hit = true
      return `${lead}＊`
    })
  }
  return hit ? out : name
}

export async function fetchJournalDayDetail(input: {
  // deno-lint-ignore no-explicit-any
  supabase: any
  storeKey: string
  storeScope: string | null
  date: string
  fetchSummary: (storeKey: string, date: string) => Promise<Json>
}): Promise<Json> {
  const { supabase, storeKey, storeScope, date, fetchSummary } = input
  if (!/^[a-z0-9_-]{1,64}$/i.test(storeKey)) {
    throw { status: 400, message: "store_key is required." }
  }
  const canonical = canonicalStorePartitionKeyForDb(storeKey)
  if (storeScope && canonicalStorePartitionKeyForDb(storeScope) !== canonical) {
    throw { status: 403, message: "他店舗のデータにはアクセスできません。" }
  }
  const unavailable = { ok: true, store_key: canonical, date, available: false }

  const { data, error } = await supabase
    .from("pos_journal_files")
    .select("parsed_data, gross_sales, tax_yen")
    .eq("store_partition_key", canonical.toLowerCase())
    .eq("business_date", date)
    .is("storage_deleted_at", null)
    .limit(2)
  if (error) {
    throw { status: 500, message: "電子ジャーナル原本の取得に失敗しました。" }
  }
  const rows: Json[] = Array.isArray(data) ? data.filter(isRecord) : []
  if (rows.length !== 1) return unavailable
  const row = rows[0]

  const detail = reconcileParsedJournalDayDetail(
    row.parsed_data,
    date,
    date.slice(0, 7),
    { grossSales: row.gross_sales },
  )
  if (!detail?.detail_complete) return unavailable
  const gross = Number(detail.gross_sales)
  if (!Number.isInteger(gross) || gross <= 0) return unavailable

  const summary = await fetchSummary(canonical, date)
  const series = Array.isArray(summary.series) ? summary.series : []
  const day = series.length === 1 && isRecord(series[0]) ? series[0] : null
  const sources = day && isRecord(day.source_by_field) ? day.source_by_field : null
  if (
    !day || day.date !== date || sources?.gross_sales_yen !== "journal" ||
    Number(day.gross_sales_yen) !== gross
  ) {
    return { ...unavailable, reason: "summary_changed" }
  }

  const tableNos = [
    ...new Set(
      detail.receipts
        .map((r) => String(r.table_no ?? "").normalize("NFKC").trim())
        .filter((no) => /^[0-9A-Za-z-]{1,8}$/.test(no) && !/^0+$/.test(no)),
    ),
  ]
  const products = new Map<string, { name: string; qty: number; amount: number }>()
  const meals = new Map<string, number>()
  for (const receipt of detail.receipts) {
    const time = /^([01]?\d|2[0-3]):[0-5]\d/.exec(String(receipt.time ?? "").trim())
    const label = !time ? "時間帯不明" : Number(time[1]) < 16 ? "ランチ" : "ディナー"
    meals.set(label, (meals.get(label) ?? 0) + Number(receipt.total ?? 0))
    // 値引き・会計調整・取消の行も含めて合算し、一覧の合計を売上と一致させる。
    for (const item of receipt.items) {
      const name = maskTableNo(String(item.name ?? "").trim(), tableNos).slice(0, 120)
      const prev = products.get(name) ?? { name, qty: 0, amount: 0 }
      prev.qty += Number(item.qty)
      prev.amount += Number(item.amount)
      products.set(name, prev)
    }
  }
  const lines = [...products.values()].filter((p) => p.qty !== 0 || p.amount !== 0)
  if (
    lines.some((p) => !Number.isFinite(p.qty) || !Number.isInteger(p.amount)) ||
    lines.reduce((sum, p) => sum + p.amount, 0) !== gross
  ) {
    return unavailable
  }

  const tax = row.tax_yen == null ? NaN : Number(row.tax_yen)
  const guests = Number(day.guest_count)
  return {
    ok: true,
    store_key: canonical,
    date,
    available: true,
    gross_sales_yen: gross,
    tax_yen: Number.isInteger(tax) && tax >= 0 ? tax : null,
    guest_count: sources.guest_count === "journal" && day.guest_count != null &&
        Number.isInteger(guests) && guests >= 0
      ? guests
      : null,
    meals: ["ランチ", "ディナー", "時間帯不明"]
      .filter((label) => meals.has(label))
      .map((label) => ({ label, amount: meals.get(label) })),
    products: lines.sort((a, b) =>
      b.amount - a.amount || a.name.localeCompare(b.name, "ja")
    ),
  }
}
