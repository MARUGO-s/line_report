import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.44.0";
import { listReceiptSheetsStores } from "../../_shared/receipt_sheets_store_catalog.ts";

export function validJournalDataKey(key: string) {
  return /^[a-z0-9][a-z0-9_-]*$/i.test(key) &&
    !/(?:^|[_-])(?:admin|test|demo|dummy|all)(?:\d*|[_-].*)$/i.test(key);
}

export type JournalSalesSource = {
  store_partition_key: string;
  display_name: string;
  receipt_table: string | null;
};

const unavailable = { status: 503, message: "売上店舗を確認できません。" };

// A catalog entry without a registered receipt table can still have manual sales.
// Never construct a query target from a client key or an unverified registry value.
export async function journalSalesSources(db: SupabaseClient, invalidTables?: Set<string>) {
  const sources = new Map<string, JournalSalesSource>();
  for (
    const { storePartitionKey: key, storeDisplayName }
      of listReceiptSheetsStores()
  ) {
    if (validJournalDataKey(key)) {
      sources.set(key.toLowerCase(), {
        store_partition_key: key,
        display_name: storeDisplayName,
        receipt_table: null,
      });
    }
  }
  for (let offset = 0;; offset += 500) {
    const { data, error } = await db.from("store_webhook_tables")
      .select("store_partition_key, display_name, receipt_table")
      .order("store_partition_key").range(offset, offset + 499);
    if (error || !data) throw unavailable;
    for (const row of data) {
      const raw = row.store_partition_key;
      if (typeof raw !== "string" || !validJournalDataKey(raw)) continue;
      const key = raw.toLowerCase();
      const previous = sources.get(key);
      const canonical = previous?.store_partition_key ?? raw;
      if (row.receipt_table !== `line_receipt__${canonical}`) {
        if (row.receipt_table != null) invalidTables?.add(key);
        continue;
      }
      sources.set(key, {
        store_partition_key: canonical,
        receipt_table: row.receipt_table,
        display_name: String(row.display_name ?? "").trim() ||
          previous?.display_name || key,
      });
    }
    if (data.length < 500) return sources;
  }
}

// Advance past the entire last partition, even when its days span many pages.
async function manualKeys(db: SupabaseClient, known: Map<string, JournalSalesSource>, only?: string) {
  const keys = new Map<string, string | null>();
  for (const [table, date] of [
    ["line_sales_manual_day", "sales_date"],
    ["line_sales_manual_month_gross", "sales_month"],
  ]) {
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= 100) throw unavailable;
      let query = db.from(table).select("store_partition_key")
        .not("store_partition_key", "is", null).not(date, "is", null)
        .not("gross_sales_yen", "is", null).order("store_partition_key");
      if (only) query = query.ilike("store_partition_key", only.replaceAll("_", "\\_"));
      if (cursor !== undefined) query = query.gt("store_partition_key", cursor);
      const size = only ? 1 : 500;
      const { data, error } = await query.limit(size);
      if (error || !data) throw unavailable;
      for (const { store_partition_key: raw } of data) {
        if (typeof raw !== "string" || !validJournalDataKey(raw)) continue;
        const key = raw.toLowerCase();
        if (only && key !== only) continue;
        const canonical = known.get(key);
        if (canonical && canonical.store_partition_key !== raw) continue;
        // Distinct spellings must never be merged into one sales history.
        keys.set(key, keys.has(key) && keys.get(key) !== raw ? null : raw);
      }
      if (data.length < size) break;
      const last = data[data.length - 1].store_partition_key;
      if (typeof last !== "string" || last === cursor) throw unavailable;
      cursor = last;
    }
  }
  return keys;
}

function manualSource(raw: string): JournalSalesSource {
  return { store_partition_key: raw, display_name: raw, receipt_table: null };
}

export async function journalSalesSource(db: SupabaseClient, key: string) {
  if (!validJournalDataKey(key)) return;
  const sources = await journalSalesSources(db);
  if (sources.has(key)) return sources.get(key);
  const raw = (await manualKeys(db, sources, key)).get(key);
  return raw ? manualSource(raw) : undefined;
}

async function hasGross(db: SupabaseClient, table: string) {
  const { data, error } = await db.from(table).select("gross_sales_yen")
    .not("gross_sales_yen", "is", null).not("receipt_date", "is", null).limit(1);
  if (error || !data) throw unavailable;
  return data.length > 0;
}

export async function addJournalSalesStores(
  db: SupabaseClient,
  stores: Record<string, unknown>[],
) {
  const visible = new Set(stores.map((row) => row.store_key));
  const result: Record<string, unknown>[] = stores.filter((row) =>
    validJournalDataKey(String(row.store_key))
  )
    .map((row) => ({ ...row, journal_available: true }));
  const sources = await journalSalesSources(db);
  const manual = await manualKeys(db, sources);
  for (const [key, raw] of manual) {
    if (raw && !sources.has(key)) sources.set(key, manualSource(raw));
  }
  const pending = [...sources].filter(([key]) =>
    !visible.has(key)
  );
  for (let i = 0; i < pending.length; i += 6) {
    await Promise.all(
      pending.slice(i, i + 6).map(async ([key, source]) => {
        const partition = source.store_partition_key;
        if (
          manual.get(key) === partition ||
          (source.receipt_table && await hasGross(db, source.receipt_table))
        ) {
          result.push({
            store_key: key,
            store_name: source.display_name,
            store_codes: [],
            journal_file_count: 0,
            saved_report_count: 0,
            months: [],
            latest_month: "",
            journal_available: false,
          });
        }
      }),
    );
  }
  return result.sort((a, b) =>
    String(a.store_name).localeCompare(String(b.store_name), "ja") ||
    String(a.store_key).localeCompare(String(b.store_key))
  );
}
