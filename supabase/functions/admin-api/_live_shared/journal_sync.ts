import { validJournalDataKey } from "./journal_sales_directory.ts";
const unavailable = { status: 503 },
  invalid = { status: 400 },
  forbidden = { status: 403 };
const utf = new TextEncoder();
// Edge runtimes do not all implement the new Uint8Array codecs.
const hex = (b: ArrayBuffer) =>
  Array.from(new Uint8Array(b), (v) => v.toString(16).padStart(2, "0")).join("");
function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}
type Principal = {
  email: string;
  role: "admin" | "viewer";
  environment: string;
  master: string;
};
export async function syncAccess(
  { email, role, environment, master }: Principal,
  keys: string[],
) {
  if (!email || !environment || !(/^[A-Za-z0-9+/]{43}=$/.test(master))) {
    throw unavailable;
  }
  const raw = Uint8Array.from(atob(master), (c) => c.charCodeAt(0));
  if (base64(raw) !== master) throw unavailable;
  const h = await crypto.subtle.importKey(
    "raw",
    raw,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const stores = [...new Set(keys)].sort();
  if (stores.some((k) => !validJournalDataKey(k) || k !== k.toLowerCase())) {
    throw unavailable;
  }
  const derive = (purpose: string) =>
    crypto.subtle.sign(
      "HMAC",
      h,
      utf.encode(
        JSON.stringify([
          "journal-sync-v1",
          purpose,
          environment,
          email,
          ...(purpose === "owner" ? [] : [role, stores]),
        ]),
      ),
    );
  return {
    ok: true,
    version: 1,
    owner: hex(await derive("owner")),
    scope: hex(await derive("scope")),
    key: base64(new Uint8Array(await derive("key"))),
    stores,
  };
}
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.44.0";
type Access = Awaited<ReturnType<typeof syncAccess>>;
type Row = Record<string, unknown>;
const digest = async (text: string) =>
  hex(await crypto.subtle.digest("SHA-256", utf.encode(text)));
const hash = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
function exact(v: unknown, names: string): v is Row {
  return !!v && typeof v === "object" && !Array.isArray(v) &&
    Object.keys(v).sort().join(",") === names;
}
import { comparisonPeriod } from "./journal_comparison.ts";
import { validSalesDate } from "./sales_reconciliation.ts";
function resource(path: unknown, stores: string[]) {
  if (
    typeof path !== "string" || path.length > 4096 ||
    !/^\/[a-z/-]+\?[A-Za-z0-9_=,&%\-]+$/.test(path)
  ) throw invalid;
  const url = new URL(path, "https://sync.invalid");
  const q = url.searchParams;
  const names = [...q.keys()].sort().join(",");
  if (path.includes("&&") || path.endsWith("&") || path.includes("?&")) {
    throw invalid;
  }
  const key = q.get("store_key") ?? "",
    date = q.get("date") ?? "",
    from = q.get("from") ?? "",
    to = q.get("to") ?? "";
  const check = (k: string) => {
    if (!validJournalDataKey(k) || k.toLowerCase() !== k) throw invalid;
    if (!stores.includes(k)) throw forbidden;
  };
  switch (url.pathname) {
    case "/pos-journals/download": {
      const id = q.get("id") ?? "";
      if (
        names !== "id,store_key" || !/^[1-9]\d*$/.test(id) ||
        !Number.isSafeInteger(Number(id))
      ) throw invalid;
      break;
    }
    case "/pos-journals":
    case "/receipts/sales":
      if (
        names !== "month,store_key" || !validSalesDate(q.get("month") + "-01")
      ) throw invalid;
      break;
    case "/pos-journals/day-detail":
      if (names !== "date,store_key" || !validSalesDate(date)) throw invalid;
      break;
    case "/pos-journals/sales-summary":
      if (
        names !== "from,store_key,to" || !validSalesDate(from) ||
        !validSalesDate(to) || from > to ||
        Date.parse(to) - Date.parse(from) > 3660 * 86400000
      ) throw invalid;
      break;
    case "/pos-journals/store-comparison": {
      const keys = (q.get("stores") ?? "").split(",");
      if (
        names !== "basis,date,mode,stores" ||
        new Set(keys).size !== keys.length ||
        !comparisonPeriod(q.get("mode")!, date, q.get("basis")!)
      ) throw invalid;
      keys.forEach(check);
      return { key, url };
    }
    default:
      throw invalid;
  }
  check(key);
  return { key, url };
}
async function original(
  db: SupabaseClient,
  key: string,
  url: URL,
  id: string,
  known: unknown,
): Promise<Row> {
  const file = url.searchParams.get("id")!;
  const { data: r, error } = await db.from("pos_journal_files").select(
    "id,store_partition_key,storage_bucket,storage_path,storage_deleted_at,file_size_bytes,sha256_hex",
  ).eq("id", Number(file)).eq("store_partition_key", key).is(
    "storage_deleted_at",
    null,
  ).maybeSingle();
  if (error) throw unavailable;
  if (
    !r || r.storage_deleted_at != null || r.store_partition_key !== key ||
    String(r.id) !== file
  ) return { id, removed: true };
  const p = r.storage_path, size = Number(r.file_size_bytes);
  if (
    r.storage_bucket !== "pos-journals" || typeof p !== "string" ||
    !p.startsWith(key + "/") || /[\\%?#\x00-\x1f]/.test(p) ||
    p.split("/").some((v) => !v || v === "." || v === "..") ||
    !Number.isSafeInteger(size) || size < 1 || size > 768 * 1024 ||
    !hash(r.sha256_hex)
  ) return { id, bypass: true };
  // Upload records the content SHA-256. Revalidation never needs a signed URL or blob transfer.
  const revision = await digest(
    JSON.stringify(["journal-original-v1", key, file, r.sha256_hex]),
  );
  if (known === revision) return { id, revision, unchanged: true };
  const result = await db.storage.from("pos-journals").download(p);
  if (
    result.error &&
    String((result.error as { statusCode?: unknown }).statusCode) === "404"
  ) return { id, removed: true };
  if (result.error || !result.data || result.data.size !== size) {
    throw unavailable;
  }
  const bytes = await result.data.arrayBuffer();
  if (hex(await crypto.subtle.digest("SHA-256", bytes)) !== r.sha256_hex) {
    throw unavailable;
  }
  return {
    id,
    revision,
    unchanged: false,
    data: {
      ok: true,
      store_key: key,
      id: file,
      bytes_base64: base64(new Uint8Array(bytes)),
    },
  };
}
export async function syncRead(
  { owner, scope, stores }: Access,
  body: unknown,
  db: SupabaseClient,
  load: (url: URL, key: string) => Promise<Row | null>,
) {
  if (
    !exact(body, "items,owner,scope,version") || body.version !== 1 ||
    !hash(body.owner) || !hash(body.scope) || !Array.isArray(body.items) ||
    !body.items.length || body.items.length > 8
  ) throw invalid;
  if (owner !== body.owner || scope !== body.scope) throw forbidden;
  const ids = new Set<string>();
  const batch = body.items.map((i) => {
    if (
      !exact(i, "id,known,path") || typeof i.id !== "string" ||
      !/^(0|[1-9]\d{0,2})$/.test(i.id) || ids.has(i.id) ||
      i.known !== null && !hash(i.known)
    ) throw invalid;
    ids.add(i.id);
    return { ...resource(i.path, stores), id: i.id, known: i.known };
  });
  const items: Row[] = [];
  for (const { key, url, id, known } of batch) {
    if (url.pathname === "/pos-journals/download") {
      items.push(await original(db, key, url, id, known));
      continue;
    }
    try {
      let data = await load(url, key);
      if (!data) {
        items.push({ id, bypass: true });
        continue;
      }
      if (url.pathname === "/receipts/sales") {
        const {
          selected_store_key,
          month,
          month_budget_yen,
          daily_budget_yen_by_date,
        } = data;
        if (
          typeof selected_store_key !== "string" ||
          selected_store_key.toLowerCase() !== key ||
          month !== url.searchParams.get("month")
        ) throw forbidden;
        data = {
          ok: true,
          selected_store_key,
          month,
          month_budget_yen,
          daily_budget_yen_by_date,
        };
      }
      const text = JSON.stringify(data);
      if (
        text.length > 1024 * 1024 || utf.encode(text).length > 1024 * 1024 ||
        /"signed_?url"\s*:/i.test(text)
      ) {
        items.push({ id, bypass: true });
        continue;
      }
      // Exclude generation clocks only, not business timestamps or the wire data.
      const revision = await digest(
        JSON.stringify(
          data,
          (name, value) =>
            name === "generated_at" || name === "autoGeneratedAt"
              ? undefined
              : value,
        ),
      );
      items.push(
        known === revision
          ? { id, revision, unchanged: true }
          : { id, revision, unchanged: false, data },
      );
    } catch (e) {
      if ((e as Row)?.status !== 404) throw e;
      items.push({ id, removed: true });
    }
  }
  return { ok: true, version: 1, owner, scope, items };
}
import { type Read } from "./journal_comparison.ts";
import { journalSalesSources } from "./journal_sales_directory.ts";
import { POS_JOURNAL_STORE_CODE_MAP } from "../../_shared/pos_journal.ts";
const slots = (keys: string[]) => keys.map((_, i) => "$" + (i + 1)).join(",");
// Mirror rev1 discovery windows; a catalog/code alone is not a live store.
export async function syncDirectory(db: SupabaseClient, read: Read) {
  const mapped = Object.values(POS_JOURNAL_STORE_CODE_MAP).map((s) =>
    s.storeKey.toLowerCase()
  );
  const live = await read(
    `with file_keys as (select distinct store_partition_key from public.pos_journal_files where storage_deleted_at is null order by store_partition_key limit 60),
 report_keys as (select distinct store_partition_key from public.saved_reports where deleted_at is null order by store_partition_key limit 60),
 candidates as (select lower(trim(store_partition_key)) as k from file_keys union select lower(trim(store_partition_key)) from report_keys union select lower(trim(store_partition_key)) from public.pos_journal_store_codes),
 live as (select distinct store_partition_key from public.pos_journal_files where storage_deleted_at is null union select distinct store_partition_key from public.saved_reports where deleted_at is null)
 select store_partition_key from live where store_partition_key in (select k from candidates) or store_partition_key in (${
      slots(mapped)
    })`,
    mapped,
  );
  const keys = new Set<string>();
  for (const { store_partition_key: k } of live) {
    if (
      typeof k === "string" && validJournalDataKey(k) && k === k.toLowerCase()
    ) keys.add(k);
  }
  const catalog = await journalSalesSources(db);
  const manual = await read(
    `select distinct store_partition_key from public.line_sales_manual_day where sales_date is not null and gross_sales_yen is not null union select distinct store_partition_key from public.line_sales_manual_month_gross where sales_month is not null and gross_sales_yen is not null`,
    [],
  );
  const raw = new Map<string, string | null>();
  for (const { store_partition_key: k } of manual) {
    if (typeof k !== "string" || !validJournalDataKey(k)) continue;
    const key = k.toLowerCase();
    if (catalog.has(key) && catalog.get(key)!.store_partition_key !== k) {
      continue;
    }
    raw.set(key, raw.has(key) ? null : k);
  }
  for (const [key, value] of raw) if (value) keys.add(key);
  const checks: string[] = [];
  for (const [key, source] of catalog) {
    const table = source.receipt_table;
    if (!table || keys.has(key)) continue;
    if (
      !validJournalDataKey(source.store_partition_key) ||
      table !== `line_receipt__${source.store_partition_key}` ||
      table.length > 63
    ) throw unavailable;
    checks.push(
      `select '${key}' as store_partition_key where exists(select 1 from public."${table}" where receipt_date is not null and gross_sales_yen is not null)`,
    );
  }
  if (checks.length) {
    for (const row of await read(checks.join(" union all "), [])) {
      keys.add(String(row.store_partition_key));
    }
  }
  return [...keys].sort();
}
export async function syncIndex(
  read: Read,
  stores: string[],
  cursor: number,
  reports: Map<string, string[]>,
) {
  const items: { path: string }[] = [];
  if (!stores.length) return { items, next: null };
  const where = `storage_deleted_at is null and store_partition_key in (${
    slots(stores)
  })`;
  const groups = await read(
    `select store_partition_key,year_month,count(*) as n from public.pos_journal_files where ${where} group by store_partition_key,year_month`,
    stores,
  );
  const months = new Map<string, number>();
  for (const [key, list] of reports) {
    if (stores.includes(key)) {
      for (const m of list) months.set(m + ":" + key, 0);
    }
  }
  for (const row of groups) {
    months.set(
      row.year_month + ":" + String(row.store_partition_key),
      Number(row.n),
    );
  }
  const limit = 96;
  let skip = cursor, fileOffset = 0;
  for (const group of [...months.keys()].sort().reverse()) {
    const [m, k] = group.split(":"), n = months.get(group)!;
    if (
      !validSalesDate(m + "-01") || !stores.includes(k) ||
      !Number.isSafeInteger(n)
    ) throw unavailable;
    if (skip >= n + 3) {
      skip -= n + 3;
      fileOffset += n;
      continue;
    }
    const last = new Date(Date.parse(m + "-01") + 31 * 86400000);
    last.setUTCDate(0);
    for (
      const path of [
        `/pos-journals?store_key=${k}&month=${m}`,
        `/pos-journals/sales-summary?store_key=${k}&from=${m}-01&to=${
          last.toISOString().slice(0, 10)
        }`,
        `/receipts/sales?store_key=${k}&month=${m}`,
      ]
    ) {
      if (skip) skip--;
      else items.push({ path });
    }
    if (items.length <= limit && n > skip) {
      const take = Math.min(n - skip, limit + 1 - items.length);
      const rows = await read(
        `select id,store_partition_key,year_month from public.pos_journal_files where ${where} order by year_month desc,store_partition_key desc,business_date desc,id desc limit ${take} offset ${
          fileOffset + skip
        }`,
        stores,
      );
      if (rows.length !== take) throw unavailable;
      for (const row of rows) {
        if (
          row.store_partition_key !== k || row.year_month !== m ||
          !Number.isSafeInteger(Number(row.id)) || Number(row.id) <= 0
        ) throw unavailable;
        items.push({
          path: `/pos-journals/download?store_key=${k}&id=${row.id}`,
        });
      }
    }
    if (items.length > limit) break;
    skip = 0;
    fileOffset += n;
  }
  return {
    items: items.slice(0, limit),
    next: items.length > limit ? cursor + limit : null,
  };
}
