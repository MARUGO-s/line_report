import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import {
  annotateReservationChronology,
  aggregateReservationAiItems,
  enumerateReservationDateKeys,
  mergeReservationAiFactsPayloads,
  reservationJstDateKey,
} from "../supabase/functions/_shared/reservation_ai_cache.ts"

async function reservationTestSource() {
  const { stripTypeScriptTypes } = await import("node:module")
  const { runInNewContext } = await import("node:vm")
  const src = await readFile(new URL("../supabase/functions/admin-api/index.ts", import.meta.url), "utf8")
  return { stripTypeScriptTypes, runInNewContext, src }
}

test("Journal booking pace: JST, original notifications only, complete denominator and privacy", async () => {
  const { stripTypeScriptTypes, runInNewContext, src } = await reservationTestSource()
  const start = src.indexOf("async function reservationBookingPace(")
  assert.ok(start >= 0, "booking pace must be implemented")
  const compute = runInNewContext(stripTypeScriptTypes(src.slice(start, src.indexOf("async function fetchReservationAiFactsLive(", start))) + "\nreservationBookingPace", {
    reservationJstDateKey, parseReservationCalendarDetail: JSON.parse,
  })
  const row = (id: string, extra = {}) => ({ source: "tabelog", gmail_message_id: id,
    visit_at: "2026-06-30T15:30:00Z", created_at: "2026-06-30T15:20:00Z", customer_name: "PRIVATE",
    reservation_detail: JSON.stringify({ v: 1, source: "tabelog", eventType: null }), ...extra })
  const rows = [row("a"), row("b"), row("c"), row("d"), row("missing"), row("late"),
    row("manual", { source: "manual" }), row("changed", { reservation_detail: '{"v":1,"source":"tabelog","eventType":"予約変更"}' }),
    row("cancel", { _is_cancelled: true }), row("edited", { manual_edited_at: "2026-06-30" })]
  const stamps: Record<string,string> = { a:"2026-06-30T15:00:00Z", b:"2026-06-30T14:59:59Z", c:"2026-06-23T15:00:00Z", d:"2026-05-30T15:00:00Z", late:"2026-06-30T16:00:00Z" }
  const db = { from(table: string) {
    assert.equal(table, "gmail_reservation_alert_logs")
    return { select(cols: string) {
      assert.equal(cols.replaceAll(" ", ""), "gmail_message_id,gmail_internal_date")
      return { in(key: string, ids: string[]) {
        assert.equal(key, "gmail_message_id")
        assert.deepEqual([...ids], ["a", "b", "c", "d", "missing", "late"])
        return { data: Object.entries(stamps).map(([gmail_message_id, gmail_internal_date]) => ({gmail_message_id, gmail_internal_date})) }
      } }
    } }
  } }
  const result = JSON.parse(JSON.stringify(await compute(db, rows)))
  assert.deepEqual(result.total, { known:4, unknown:5, mean:9.8, median:4, buckets:[1,1,0,1,0,0,1] })
  assert.deepEqual(result.months["2026-07"], result.total)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|gmail|2026-06-30/)
  const offline = await compute({ from() { throw Error("offline") } }, rows)
  assert.equal(offline.unavailable, true)
  assert.equal(offline.total.unknown, 9)
  assert.equal(offline.total.mean, null)
  assert.match(src, /await reservationBookingPace\(supabase, rawItems\)/)
})

// Run the real route, paged visit filters and aggregation without starting the Edge server.
async function reservationFactsAtMidnight(store = "bistrocavacava") {
  const { stripTypeScriptTypes, runInNewContext, src } = await reservationTestSource()
  const helpers = ["normalizeReservationStoreScope", "normalizeCalendarMonthParam", "listCalendarMonthsInclusive",
    "buildJstMonthRange", "normalizeReservationSourceFilter", "getReservationSourceTables", "buildCalendarVisitMonthLabel",
    "parseReservationPartySize", "isRecord", "toSafeString", "clampInt"].map(name => {
    const start = src.indexOf(`function ${name}(`)
    assert.ok(start >= 0, name)
    return src.slice(start, src.indexOf("\n}", start) + 2)
  })
  const route = src.slice(src.indexOf("async function reservationBookingPace("), src.indexOf("async function rebuildReservationAiDailyCache("))
  const now = "2026-06-30T15:00:00.000Z" // July 1 00:00 JST
  const fetchFacts = runInNewContext(stripTypeScriptTypes([...helpers, route, "fetchReservationAiFacts"].join("\n")), {
    Date: class extends Date {
      constructor(value: string | number = now) { super(value) }
      static now() { return Date.parse(now) }
    }, URL, reservationJstDateKey, annotateReservationChronology, mergeReservationAiFactsPayloads,
    RESERVATION_AI_FACTS_MAX_MONTHS: 24, RESERVATION_AI_FACTS_DEFAULT_LIMIT: 300, RESERVATION_AI_FACTS_MAX_LIMIT: 500,
    RESERVATION_EVENT_FETCH_MAX_ROWS: 100000, RESERVATION_EVENT_PAGE_SIZE: 1000, RESERVATION_AI_CACHE_STALE_MS: 3600000,
    RESERVATION_EVENT_SELECT_COLUMNS: "*", MANUAL_RESERVATION_SELECT_COLUMNS: "*",
    buildReservationCalendarItem: (source: string, row: object) => ({ source, ...row }),
    reservationCalendarItemMatchesStoreScope: () => true, resolveReservationCalendarItemStoreKey: () => store,
    isReservationCancellationRow: () => false, extractReservationNoFromReservationRow: () => "",
    buildReservationEffectiveSummaryLookup: () => null, parseReservationCalendarDetail: JSON.parse,
  })
  const visits = ["2026-06-30T14:59:59.999Z", now, "2026-06-30T15:00:00.001Z", "2026-07-15T09:00:00Z", "2026-07-31T15:00:00Z"]
  const tables: string[] = []
  const notifications: string[] = []
  const db = { from(table: string) {
    tables.push(table)
    let rows = table === "tabelog_reservation_visit_events" ? visits.map((visit_at, id) => ({
      id: id + 1, visit_at, gmail_message_id: `msg${id}`, party_size_label: "2名",
      reservation_detail: JSON.stringify({ v: 1, source: "tabelog", eventType: null }),
    })) : []
    return {
      select() { return this }, order() { return this }, range() { return this }, eq() { return this }, limit() { return this },
      gte(key: string, at: string) { assert.equal(key, "visit_at"); rows = rows.filter(r => r.visit_at >= at); return this },
      lt(key: string, at: string) { assert.equal(key, "visit_at"); rows = rows.filter(r => r.visit_at < at); return this },
      lte(key: string, at: string) { assert.equal(key, "visit_at"); rows = rows.filter(r => r.visit_at <= at); return this },
      get data() { return rows },
      in(_key: string, ids: string[]) {
        notifications.push(...ids)
        return { data: ids.map(gmail_message_id => ({ gmail_message_id, gmail_internal_date: "2026-06-30T01:00:00Z" })) }
      },
    }
  } }
  async function request(params: string) {
    const url = new URL(`https://test.invalid/reservations/ai-facts?store_key=${store}&${params}`)
    return JSON.parse(JSON.stringify(await fetchFacts(db, url)))
  }
  return { request, tables, notifications, visits }
}

test("Journal booking pace: include JST midnight itself but not later today, later this month or next month", async () => {
  const { request, notifications, visits } = await reservationFactsAtMidnight()
  const facts = await request("booking_pace=1&month_from=2026-06&month_to=2026-08&include_items=1")
  assert.deepEqual(facts.booking_pace.total, { known: 2, unknown: 0, mean: 0.5, median: 0.5, buckets: [1, 1, 0, 0, 0, 0, 0] })
  assert.deepEqual(Object.keys(facts.booking_pace.months), ["2026-06", "2026-07"])
  assert.equal(facts.booking_pace.months["2026-07"].known, 1)
  assert.equal(facts.totals.reservation_count, 2)
  assert.equal(facts.totals.guest_total, 4)
  assert.deepEqual(facts.by_month.map((m: {year_month: string; reservation_count: number}) => [m.year_month, m.reservation_count]), [["2026-06", 1], ["2026-07", 1]])
  assert.deepEqual(facts.items.map((item: {visit_at: string}) => item.visit_at), visits.slice(0, 2))
  assert.deepEqual(notifications, ["msg0", "msg1"])
  assert.equal(facts.period.month_to, "2026-07")
  assert.match(facts.notes.join("\n"), /2026-07-01 00:00:00.*JST.*まで.*部分集計/)
})

test("Journal booking pace: preserve earlier visit_to and month end, cap today's summary", async () => {
  const { request } = await reservationFactsAtMidnight()
  const past = await request("booking_pace=1&month=2026-06&visit_from=2026-06-29&visit_to=2026-06-29")
  assert.equal(past.totals.reservation_count, 0)
  assert.equal(past.booking_pace.total.known, 0)
  assert.doesNotMatch(past.notes.join("\n"), /部分集計|未到来/)
  const june = await request("booking_pace=1&month=2026-06")
  assert.equal(june.totals.reservation_count, 1)
  assert.doesNotMatch(june.notes.join("\n"), /部分集計|未到来/)
  const today = await request("booking_pace=1&month=2026-07&visit_from=2026-07-01&visit_to=2026-07-01")
  assert.equal(today.totals.reservation_count, 1)
  assert.equal(today.booking_pace.total.mean, 1)
  assert.deepEqual(today.items, [])
  assert.match(today.notes.join("\n"), /部分集計/)
})

test("Journal booking pace: future-only months and days are not yet due, not zero results", async () => {
  const { request, tables } = await reservationFactsAtMidnight()
  for (const period of ["month=2026-08", "month=2026-07&visit_from=2026-07-02&visit_to=2026-07-03"]) {
    const facts = await request(`booking_pace=1&include_items=1&${period}`)
    assert.equal(facts.totals, null)
    assert.equal(facts.booking_pace.total, null)
    assert.equal(facts.booking_pace.status, "not_yet")
    assert.deepEqual(facts.by_month, [])
    assert.deepEqual(facts.items, [])
    assert.match(facts.notes.join("\n"), /未到来/)
  }
  assert.deepEqual(tables, [])
})

test("Journal day lookup: upcoming appointments, scoped summary without customer items or notification reads", async () => {
  const { request, notifications, visits } = await reservationFactsAtMidnight()
  const q = "month=2026-07&visit_from=2026-07-15&visit_to=2026-07-15"
  const counts = await request(q + "&include_items=0")
  assert.equal(counts.totals.reservation_count, 1)
  assert.deepEqual(counts.items, [])
  assert.equal(counts.booking_pace, undefined)
  assert.equal(counts.visit_range.from, "2026-07-15")
  const list = await request(q + "&include_items=1")
  assert.deepEqual(list.items.map((row: {visit_at:string}) => row.visit_at), [visits[3]])
  assert.deepEqual(notifications, [])
  await assert.rejects(request(q.replace("07-15", "06-15")), { status: 400 })
})

for (const query of [
  "booking_pace=1",
  "visit_from=2026-07-01&visit_to=2026-07-01",
  "visit_from=2026-07-01",
  "visit_to=2026-07-01",
  "booking_pace=1&visit_from=2026-07-01&visit_to=2026-07-01&source=tabelog",
]) {
  test(`Journal rejects unsupported stores before any DB read: ${query}`, async () => {
    const { request, tables } = await reservationFactsAtMidnight("other-store")
    for (const items of ["", "&include_items=0", "&include_items=1"]) {
      await assert.rejects(request(`month=2026-07&${query}${items}`), {
        status: 400, message: "Unsupported store for reservation aggregates.",
      })
      assert.deepEqual(tables, [])
    }
  })
}

test("Journal keeps ordinary monthly and admin detail requests for other stores", async () => {
  const { request, tables, visits } = await reservationFactsAtMidnight("other-store")
  const monthly = await request("month=2026-08&include_items=0")
  assert.ok(tables.includes("reservation_ai_cache_runs"))
  assert.equal(monthly.totals.reservation_count, 1)
  assert.deepEqual(monthly.items, [])
  const admin = await request("month=2026-08&source=tabelog&include_hidden=1&include_items=1")
  assert.equal(admin.store_key, "other-store")
  assert.equal(admin.source_filter, "tabelog")
  assert.equal(admin.items[0].visit_at, visits[4])
})

test("Journal ordinary facts still check the cache and include future reservations", async () => {
  const { request, tables, visits } = await reservationFactsAtMidnight()
  const facts = await request("month=2026-08&include_items=1")
  assert.ok(tables.includes("reservation_ai_cache_runs"))
  assert.equal(facts.cache.future_live, true)
  assert.equal(facts.items[0].visit_at, visits[4])
  assert.equal(facts.booking_pace, undefined)
  assert.doesNotMatch(facts.notes.join("\n"), /部分集計|未到来/)
})

test("reservation chronology is store-scoped, cross-channel, and time-relative", () => {
  const annotations = annotateReservationChronology([
    {
      source: "tabelog",
      id: 1,
      store_key: "store-a",
      customer_name: "山田 太郎",
      customer_phone: "090-1111-2222",
      visit_at: "2026-01-10T09:00:00Z",
      reservation_key: "A-1",
    },
    {
      source: "ikyu",
      id: 2,
      store_key: "store-a",
      customer_name: "山田太郎",
      customer_phone: "09011112222",
      visit_at: "2026-02-10T09:00:00Z",
      reservation_key: "I-1",
    },
    {
      source: "tabelog",
      id: 3,
      store_key: "store-b",
      customer_name: "山田太郎",
      customer_phone: "09011112222",
      visit_at: "2026-03-10T09:00:00Z",
      reservation_key: "B-1",
    },
    {
      source: "manual",
      id: 4,
      store_key: "store-a",
      customer_name: "山田太郎",
      customer_phone: "09011112222",
      visit_at: "2026-04-10T09:00:00Z",
      reservation_key: "M-1",
    },
  ])

  assert.deepEqual(annotations.get("tabelog:1"), {
    visit_count: 1,
    last_visit_at: null,
    guest_type: "new",
  })
  assert.deepEqual(annotations.get("ikyu:2"), {
    visit_count: 2,
    last_visit_at: "2026-01-10T09:00:00Z",
    guest_type: "repeat",
  })
  assert.deepEqual(annotations.get("tabelog:3"), {
    visit_count: 1,
    last_visit_at: null,
    guest_type: "new",
  })
  assert.deepEqual(annotations.get("manual:4"), {
    visit_count: 3,
    last_visit_at: "2026-02-10T09:00:00Z",
    guest_type: "repeat",
  })
})

test("reservation chronology excludes cancelled and hidden rows and de-duplicates a reservation", () => {
  const annotations = annotateReservationChronology([
    {
      source: "tabelog", id: 1, store_key: "store-a", customer_name: "A",
      customer_phone: "0901", visit_at: "2026-01-01T00:00:00Z", reservation_key: "R-1",
    },
    {
      source: "tabelog", id: 2, store_key: "store-a", customer_name: "A",
      customer_phone: "0901", visit_at: "2026-01-02T00:00:00Z", reservation_key: "R-1",
    },
    {
      source: "ikyu", id: 3, store_key: "store-a", customer_name: "A",
      customer_phone: "0901", visit_at: "2026-01-03T00:00:00Z", reservation_key: "R-2",
      is_cancelled: true,
    },
    {
      source: "manual", id: 4, store_key: "store-a", customer_name: "A",
      customer_phone: "0901", visit_at: "2026-01-04T00:00:00Z", reservation_key: "R-3",
      is_hidden: true,
    },
  ])
  assert.equal(annotations.get("tabelog:1")?.visit_count, 1)
  assert.equal(annotations.get("tabelog:2")?.visit_count, 1)
  assert.equal(annotations.has("ikyu:3"), false)
  assert.equal(annotations.has("manual:4"), false)
})

test("reservation cache aggregates cancelled, guests, channels, and customer types", () => {
  const totals = aggregateReservationAiItems([
    { source: "tabelog", party_size: 2, guest_type: "new", allergy_label: "" },
    { source: "ikyu", party_size: 4, guest_type: "repeat", allergy_label: "甲殻類" },
    { source: "manual", party_size: null, guest_type: "unknown" },
    { source: "tabelog", party_size: 3, guest_type: "repeat", is_cancelled: true },
  ])
  assert.deepEqual(totals, {
    reservation_count: 3,
    cancelled_count: 1,
    new_count: 1,
    repeat_count: 1,
    unknown_count: 1,
    by_channel: { tabelog: 1, ikyu: 1, manual: 1 },
    allergy_noted_count: 1,
    guest_total: 6,
    guest_unknown_count: 1,
  })
})

test("reservation cache merges daily facts without re-reading or double-counting", () => {
  const merged = mergeReservationAiFactsPayloads([
    {
      totals: {
        reservation_count: 1,
        cancelled_count: 0,
        new_count: 1,
        repeat_count: 0,
        unknown_count: 0,
        by_channel: { tabelog: 1, ikyu: 0, manual: 0 },
        allergy_noted_count: 0,
        guest_total: 2,
        guest_unknown_count: 0,
      },
      items: [{ visit_at: "2026-08-01T09:00:00Z", customer_name: "A" }],
      notes: ["cached"],
    },
    {
      totals: {
        reservation_count: 1,
        cancelled_count: 1,
        new_count: 0,
        repeat_count: 1,
        unknown_count: 0,
        by_channel: { tabelog: 0, ikyu: 1, manual: 0 },
        allergy_noted_count: 1,
        guest_total: 3,
        guest_unknown_count: 0,
      },
      items: [{ visit_at: "2026-08-02T09:00:00Z", customer_name: "B" }],
      notes: ["live"],
    },
  ], 10)

  assert.equal(merged.totals.reservation_count, 2)
  assert.equal(merged.totals.cancelled_count, 1)
  assert.equal(merged.totals.guest_total, 5)
  assert.deepEqual(merged.totals.by_channel, { tabelog: 1, ikyu: 1, manual: 0 })
  assert.deepEqual(merged.notes, ["cached", "live"])
  assert.equal(merged.items.length, 2)
})

test("JST date keys and cache date ranges keep midnight boundaries stable", () => {
  assert.equal(reservationJstDateKey("2026-08-03T15:00:00.000Z"), "2026-08-04")
  assert.deepEqual(
    enumerateReservationDateKeys("2026-08-01", "2026-08-04"),
    ["2026-08-01", "2026-08-02", "2026-08-03"],
  )
})

test("reservation cache schema, cron time, and protected hybrid route are wired", async () => {
  const [migration, summaryMigration, runsMigration, compactMigration, config, ownership, admin, cron, html] = await Promise.all([
    readFile(new URL("../supabase/migrations/20260804035330_reservation_ai_daily_cache.sql", import.meta.url), "utf8"),
    readFile(new URL("../supabase/migrations/20260804040905_reservation_ai_cache_summary.sql", import.meta.url), "utf8"),
    readFile(new URL("../supabase/migrations/20260804115447_reservation_ai_cache_runs.sql", import.meta.url), "utf8"),
    readFile(new URL("../supabase/migrations/20260804115934_reservation_ai_cache_compact.sql", import.meta.url), "utf8"),
    readFile(new URL("../supabase/config.toml", import.meta.url), "utf8"),
    readFile(new URL("../knowledge/supabase-ownership.json", import.meta.url), "utf8"),
    readFile(new URL("../supabase/functions/admin-api/index.ts", import.meta.url), "utf8"),
    readFile(new URL("../supabase/functions/reservation-ai-cache-cron/index.ts", import.meta.url), "utf8"),
    readFile(new URL("../public/jnm/jnl2txt.html", import.meta.url), "utf8"),
  ])

  assert.match(migration, /create table if not exists public\.reservation_ai_store_cache/)
  assert.match(migration, /create table if not exists public\.reservation_ai_cache_dirty_dates/)
  assert.match(migration, /'37 20 \* \* \*'/)
  assert.match(summaryMigration, /add column if not exists summary_facts jsonb/)
  assert.match(runsMigration, /create table if not exists public\.reservation_ai_cache_runs/)
  assert.match(compactMigration, /create table if not exists public\.reservation_ai_cache_coverage/)
  assert.match(compactMigration, /timeout_milliseconds := 300000/)
  assert.match(config, /\[functions\.reservation-ai-cache-cron\][\s\S]*verify_jwt = false/)
  assert.match(ownership, /"reservation-ai-cache-cron"/)
  assert.match(admin, /past_cache_plus_live_future/)
  assert.match(admin, /キャッシュ未作成の過去.*DBを直接参照/)
  assert.match(admin, /本日以降の予約は最新DBを直接参照/)
  assert.match(admin, /RESERVATION_AI_CACHE_STALE_MS/)
  assert.match(admin, /reservation_ai_cache_runs/)
  assert.match(admin, /fetchReservationEventRowsPaged/)
  const aiFactsStart = admin.indexOf("async function fetchReservationAiFactsLive(")
  const aiFactsEnd = admin.indexOf("function jstTodayDateKey(", aiFactsStart)
  assert.ok(aiFactsStart >= 0 && aiFactsEnd > aiFactsStart)
  assert.doesNotMatch(admin.slice(aiFactsStart, aiFactsEnd), /\.limit\(2000\)/)
  assert.match(admin, /select\(includeItems \? "fact_date, facts" : "fact_date, summary_facts"\)/)
  assert.match(admin, /path === "\/reservations\/ai-cache\/rebuild"/)
  assert.match(admin, /authResult\.scopeKind !== "cron"/)
  assert.match(cron, /from "\.\.\/_shared\/internal_cron_auth\.ts"/)
  assert.match(cron, /if \(!\(await isInternalCronAuthorized\(req, supabase\)\)\)[\s\S]{0,120}401/)
  assert.match(cron, /const bearer = extractBearerToken\(req\)/)
  assert.match(cron, /"Authorization": `Bearer \$\{bearer\}`/)
  assert.match(cron, /\/reservations\/ai-cache\/rebuild/)
  assert.match(html, /function wantsReservationAiDetail\(query\)/)
  assert.match(html, /params\.set\('include_items', includeItems \? '1' : '0'\)/)
  assert.match(html, /通常分析では省略/)
})

test("reservation-based visitor structure is limited to the actual store and import start month", async () => {
  const [html, admin, coverageDoc] = await Promise.all([
    readFile(new URL("../public/jnm/jnl2txt.html", import.meta.url), "utf8"),
    readFile(new URL("../supabase/functions/ai-analyze/index.ts", import.meta.url), "utf8"),
    readFile(new URL("../docs/RESERVATION-AI-COVERAGE.md", import.meta.url), "utf8"),
  ])

  assert.match(html, /const RESERVATION_IMPORT_COVERAGE/)
  assert.match(html, /bistrocavacava/)
  assert.match(html, /startMonth:\s*'2026-05'/)
  assert.match(html, /function getReservationImportCoverage\(storeKey = STORE_KEY\)/)
  assert.match(html, /function formatReservationImportCoverageForAi\(storeKey = STORE_KEY\)/)
  const enrichStart = html.indexOf("async function enrichReservationFacts(")
  const enrichEnd = html.indexOf("function formatSignedDelta(", enrichStart)
  assert.ok(enrichStart >= 0 && enrichEnd > enrichStart)
  const enrich = html.slice(enrichStart, enrichEnd)
  assert.match(
    enrich,
    /const requestedStoreKey = String\(options\.storeKey \|\| STORE_KEY \|\| ''\)\.trim\(\)\.toLowerCase\(\)/,
  )
  assert.match(enrich, /const coverage = getReservationImportCoverage\(requestedStoreKey\)/)
  assert.match(enrich, /if \(!coverage\) return null/)
  assert.match(enrich, /filter\(\(m\) => String\(m\?\.key \|\| ''\) >= coverage\.startMonth\)/)
  assert.match(enrich, /buildReservationWalkInMonthlyFlow\(coveredMonthlyBreakdown,\s*byMonth\.filter\(m => months\.includes\(m\.year_month\)\)\)/)
  assert.match(html, /利用開始前を予約0件・飛び込み100%・予約減少として扱わない/)
  assert.match(admin, /function buildReservationImportCoveragePolicy\(storeKey: string\)/)
  assert.match(
    admin,
    /buildJournalAiServerPolicy\(\s*"analyze",\s*locationBlock,\s*canonicalStoreKey \|\| "",/,
  )
  assert.match(
    admin,
    /buildJournalAiServerPolicy\([\s\S]{0,180}isFoodcourtIntegration \? "integrate_foodcourt" : "chat"[\s\S]{0,180}canonicalStoreKey \|\| ""/,
  )
  assert.doesNotMatch(
    admin,
    /buildJournalAiServerPolicy\([^\n]*effectiveStoreKey/,
  )
  assert.match(coverageDoc, /Bistro CAVACAVA \(`bistrocavacava`\).*2026-05/)
  assert.match(coverageDoc, /それ以外の店舗 \| 未開始/)
})
