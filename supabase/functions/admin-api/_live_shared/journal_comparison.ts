import { POS_JOURNAL_STORE_CODE_MAP } from "../../_shared/pos_journal.ts";
import { nextSalesDate, validSalesDate } from "./sales_reconciliation.ts";
import { enumerateMonthDates } from "../../_shared/sales_budget_allocation.ts";
function shift(date: string, n: number) {
  return new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);
}
export function comparisonPeriod(mode: string, date: string, basis: string) {
  if (
    !validSalesDate(date) || date < "0101-01-01" || date > "9998-12-31" ||
    !["month", "week", "day"].includes(mode) ||
    !(basis === "weekday" || mode === "day" && basis === "date")
  ) return null;
  const last = String(Number(date.slice(0, 4)) - 1).padStart(4, "0") +
    date.slice(4);
  let from = date,
    to = date,
    prior_from: string | null = shift(date, -364),
    prior_to: string | null = prior_from;
  if (mode === "month") {
    const days = enumerateMonthDates(date.slice(0, 7)),
      prev = enumerateMonthDates(last.slice(0, 7));
    from = days[0];
    to = days.at(-1)!;
    prior_from = prev[0];
    prior_to = prev.at(-1)!;
  } else if (mode === "week") {
    from = shift(date, -((new Date(date).getUTCDay() + 6) % 7));
    to = shift(from, 6);
    prior_from = shift(from, -364);
    prior_to = shift(to, -364);
  } else if (basis === "date") {
    prior_from = prior_to = validSalesDate(last) ? last : null;
  }
  return { mode, date, basis, from, to, prior_from, prior_to };
}
import {
  type JournalSalesSource,
  journalSalesSources,
  validJournalDataKey,
} from "./journal_sales_directory.ts";
import {
  manualDaySalesFromRow,
  type ManualDaySalesRecord,
} from "./manual_day_sales.ts";
import { manualMonthSalesFromRow } from "./manual_month_sales.ts";
import { reconcileDailySales } from "./sales_reconciliation.ts";
import { canonicalStorePartitionKeyForDb } from "../../_shared/receipt_sheets_store_catalog.ts";

type Row = Record<string, unknown>;
export type Read = (sql: string, args: string[]) => Promise<Row[]>;
type Amount = number | null | undefined; // undefined = retrieval failure
type Column = Map<string, Amount>;
const slots = (keys: string[], start = 1) =>
  keys.map((_, i) => `$${start + i}`).join(",");
const denied = { status: 403, message: "Store unavailable" };
const unavailable = { status: 503, message: "Store directory unavailable" };
// Only verified registry identifiers may be interpolated. Reject PostgreSQL identifier truncation.
function table(s: JournalSalesSource) {
  const key = s.store_partition_key;
  if (
    !validJournalDataKey(key) || s.receipt_table !== `line_receipt__${key}` ||
    s.receipt_table.length > 63
  ) throw denied;
  return `public."${s.receipt_table}"`;
}
async function directory(
  db: Parameters<typeof journalSalesSources>[0],
  read: Read,
  keys: string[],
  google: boolean,
) {
  const invalidTables = new Set<string>();
  const catalog = await journalSalesSources(db, invalidTables);
  const list = slots(keys);
  // Match the directory's two independent discovery windows BEFORE filtering
  // requested keys. Code registration alone never replaces a live record.
  const mapped = Object.values(POS_JOURNAL_STORE_CODE_MAP).map((s) => s.storeKey.toLowerCase());
  const files = `with file_keys as (
    select distinct store_partition_key from public.pos_journal_files
    where storage_deleted_at is null order by store_partition_key limit 60
  ), report_keys as (
    select distinct store_partition_key from public.saved_reports
    where deleted_at is null order by store_partition_key limit 60
  ), candidates as (
    select lower(trim(store_partition_key)) as k from file_keys
    union select lower(trim(store_partition_key)) from report_keys
    union select lower(trim(store_partition_key)) from public.pos_journal_store_codes
  ), live as (
    select store_partition_key from public.pos_journal_files where storage_deleted_at is null and store_partition_key in (${list})
    union select store_partition_key from public.saved_reports where deleted_at is null and store_partition_key in (${list})
  ) select store_partition_key from live where store_partition_key in (select k from candidates)
    or store_partition_key in (${slots(mapped, keys.length + 1)})`;
  const visible = new Set(
    (await read(files, [...keys, ...mapped])).map((r) => r.store_partition_key),
  );
  if (google) {
    const extra = keys.filter((k) => !visible.has(k) || !catalog.has(k));
    if (extra.length) {
      const manual = new Map<string, string | null>();
      const filter = `lower(store_partition_key) in (${
        slots(extra)
      }) and gross_sales_yen is not null`;
      const rows = await read(
        `select distinct store_partition_key from public.line_sales_manual_day where ${filter} and sales_date is not null union select distinct store_partition_key from public.line_sales_manual_month_gross where ${filter} and sales_month is not null`,
        extra,
      );
      for (const row of rows) {
        const raw = String(row.store_partition_key), k = raw.toLowerCase();
        if (
          !validJournalDataKey(raw) ||
          catalog.has(k) && catalog.get(k)!.store_partition_key !== raw
        ) continue;
        manual.set(k, manual.has(k) && manual.get(k) !== raw ? null : raw);
      }
      const checks: string[] = [];
      for (const k of extra) {
        const raw = manual.get(k), src = catalog.get(k);
        if (raw) {
          visible.add(k);
          if (!src) {
            catalog.set(k, {
              store_partition_key: raw,
              display_name: k,
              receipt_table: null,
            });
          }
        } else if (src?.receipt_table && !visible.has(k)) {
          checks.push(
            `select '${k}' as store_partition_key where exists(select 1 from ${
              table(src)
            } where receipt_date is not null and gross_sales_yen is not null)`,
          );
        }
      }
      if (checks.length) {
        for (const row of await read(checks.join(" union all "), [])) {
          visible.add(row.store_partition_key);
        }
      }
    }
  }
  return keys.map((k) => {
    const src = catalog.get(k);
    if (!visible.has(k) || (!src?.receipt_table && invalidTables.has(k))) {
      throw denied;
    }
    if (!src || (!google && !src.receipt_table)) return null;
    if (src.receipt_table) table(src);
    return src;
  });
}
async function pages(read: Read, sql: string, args: string[]) {
  const result: Row[] = [];
  for (let offset = 0; offset < 100000; offset += 1000) {
    const rows = await read(`${sql} limit 1000 offset ${offset}`, args);
    result.push(...rows);
    if (rows.length < 1000) return result;
  }
  throw unavailable;
}
async function sales(
  read: Read,
  sources: JournalSalesSource[],
  from: string,
  to: string,
  monthly: boolean,
): Promise<Column> {
  const keys = sources.map((s) => s.store_partition_key),
    bounds = [from, nextSalesDate(to)];
  const parts = sources.filter((s) => s.receipt_table).map((s) =>
    `select '${s.store_partition_key}' as store_partition_key,id,receipt_date,gross_sales_yen from ${
      table(s)
    } where receipt_date >= $1 and receipt_date < $2`
  );
  const [receipts, manual] = await Promise.all([
    parts.length
      ? pages(
        read,
        parts.join(" union all ") +
          " order by store_partition_key,receipt_date,id",
        bounds,
      )
      : [],
    pages(
      read,
      `select store_partition_key,sales_date,gross_sales_yen,party_count,guest_count,tax_amount_yen,source,journal_values,manual_values from public.line_sales_manual_day where sales_date >= $1 and sales_date < $2 and store_partition_key in (${
        slots(keys, 3)
      }) order by store_partition_key,sales_date`,
      [...bounds, ...keys],
    ),
  ]);
  const out: Column = new Map(), fallback: string[] = [];
  for (const k of keys) {
    const overrides = new Map<string, ManualDaySalesRecord>();
    for (const row of manual) {
      if (row.store_partition_key === k) {
        const parsed = manualDaySalesFromRow(row);
        if (parsed) overrides.set(String(row.sales_date), parsed);
      }
    }
    const days = reconcileDailySales(
      receipts.filter((r) => r.store_partition_key === k),
      overrides,
    // Reconciliation zero-fills absent fields. Count only sourced amounts.
    ).filter((d) => d.manual_gross || d.receipt_values?.gross_sales_yen != null);
    out.set(
      k,
      days.length ? days.reduce((n, d) => n + d.gross_sales_yen, 0) : null,
    );
    if (monthly && !days.length) fallback.push(k);
  }
  if (fallback.length) {
    try {
      for (
        const row of await read(
          `select store_partition_key,gross_sales_yen from public.line_sales_manual_month_gross where sales_month=$1 and store_partition_key in (${
            slots(fallback, 2)
          })`,
          [from.slice(0, 7), ...fallback],
        )
      ) {
        if (row.gross_sales_yen != null) {
          out.set(
            String(row.store_partition_key),
            manualMonthSalesFromRow(row)?.gross_sales_yen ?? null,
          );
        }
      }
    } catch {
      for (const k of fallback) out.delete(k);
    }
  }
  return out;
}
import {
  allocateDailyBudgetMap,
  salesBudgetFromRow,
} from "./admin_receipt_sales.ts";
import { parseOptionalNonNegativeInt } from "./manual_day_sales.ts";
async function goals(
  read: Read,
  keys: string[],
  from: string,
  to: string,
  monthly: boolean,
): Promise<Column> {
  const range = [from.slice(0, 7), to.slice(0, 7), ...keys];
  const budgets = read(
    `select store_partition_key,target_month,budget_yen,mon_weight,tue_weight,wed_weight,thu_weight,fri_weight,sat_weight,sun_weight,holiday_weight,pre_holiday_weight,store_closed_dates from public.line_sales_month_budgets where target_month between $1 and $2 and store_partition_key in (${
      slots(keys, 3)
    })`,
    range,
  );
  if (monthly) {
    const rows = await budgets;
    return new Map(
      keys.map((k) => [
        k,
        parseOptionalNonNegativeInt(
          rows.find((r) => r.store_partition_key === k)?.budget_yen,
        ),
      ]),
    );
  }
  const [rows, closed, overrides] = await Promise.all([
    budgets,
    pages(
      read,
      `select store_partition_key,target_month,closed_on from public.line_sales_month_store_closed_days where target_month between $1 and $2 and store_partition_key in (${
        slots(keys, 3)
      }) order by store_partition_key,target_month,closed_on`,
      range,
    ),
    pages(
      read,
      `select store_partition_key,sales_date,budget_yen from public.line_sales_manual_day_budget where sales_date between $1 and $2 and store_partition_key in (${
        slots(keys, 3)
      }) order by store_partition_key,sales_date`,
      [from, to, ...keys.map(canonicalStorePartitionKeyForDb)],
    ),
  ]);
  const out: Column = new Map();
  for (const k of keys) {
    const days = new Map<string, number>();
    for (const row of rows) {
      if (row.store_partition_key === k) {
        const month = String(row.target_month);
        const dates = closed.filter((r) =>
          r.store_partition_key === k && r.target_month === month
        ).map((r) => String(r.closed_on));
        for (
          const [day, v] of await allocateDailyBudgetMap(
            month,
            salesBudgetFromRow(month, row, dates),
          )
        ) days.set(day, v);
      }
    }
    for (const row of overrides) {
      if (row.store_partition_key === canonicalStorePartitionKeyForDb(k)) {
        const v = parseOptionalNonNegativeInt(row.budget_yen);
        if (v !== null) days.set(String(row.sales_date), v);
      }
    }
    let total: number | null = 0;
    for (let day = from; day <= to; day = nextSalesDate(day)) {
      const v = days.get(day);
      if (v === undefined) {
        total = null;
        break;
      }
      total += v;
    }
    out.set(k, total);
  }
  return out;
}
export async function compareStores(
  db: Parameters<typeof journalSalesSources>[0],
  read: Read,
  q: URLSearchParams,
  google: boolean,
) {
  const period = comparisonPeriod(
    q.get("mode") ?? "",
    q.get("date") ?? "",
    q.get("basis") ?? "",
  );
  const keys = (q.get("stores") ?? "").split(",");
  if (
    !period || q.size !== 4 || new Set(keys).size !== keys.length ||
    keys.some((k) => k !== k.toLowerCase() || !validJournalDataKey(k))
  ) throw { status: 400, message: "Invalid comparison" };
  const sources = await directory(db, read, keys, google).catch((e) => {
    throw e === denied ? denied : unavailable;
  });
  const { from, to, prior_from, prior_to, mode } = period;
  const monthly = mode === "month", failed = () => new Map<string, Amount>();
  const registered = sources.filter((s): s is JournalSalesSource => s !== null);
  const loadSales = (start: string, end: string) => registered.length
    ? sales(read, registered, start, end, monthly).catch(failed)
    : new Map<string, Amount>();
  const [actual, prior, goal] = await Promise.all([
    loadSales(from, to),
    prior_from && prior_to
      ? loadSales(prior_from, prior_to)
      : null,
    goals(read, keys, from, to, monthly).catch(failed),
  ]);
  const rows = keys.map((store_key, i) => {
    const k = sources[i]?.store_partition_key, errors: string[] = [];
    function amount(name: string, v: Amount) {
      if (v === null) return null;
      if (!Number.isSafeInteger(v)) {
        errors.push(name);
        return null;
      }
      return v!;
    }
    return {
      store_key,
      actual: amount("actual", k ? actual.get(k) : null),
      goal: amount("goal", goal.get(store_key)),
      prior: amount("prior", prior && k ? prior.get(k) : null),
      errors,
    };
  });
  return { ok: true, ...period, rows };
}
