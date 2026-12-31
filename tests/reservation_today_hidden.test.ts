import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import vm from "node:vm";
import { externalReservationNo } from "../supabase/functions/_shared/reservation_cavacava_toreta_reconcile.ts";

// Exercise the actual loader without starting Deno's server or sending messages.
const source = readFileSync(new URL("../supabase/functions/reservation-today-cron/index.ts", import.meta.url), "utf8");
const executable = stripTypeScriptTypes(source.slice(source.indexOf("type DbClient =")));
const context = vm.createContext({
  Deno: { serve() {} }, console, Intl, Date, externalReservationNo,
  resolveReceiptNamePartitionKey: () => "test-store",
});
vm.runInContext(executable, context);

function database(rows: Record<string, unknown>[]) {
  return { from(table: string) {
    let columns: string[] = [];
    const query = {
      select(value: string) { columns = value.split(",").map((v) => v.trim()); return query; },
      gte() { return query; }, lt() { return query; }, order() { return query; }, limit() { return query; },
      then(resolve: (value: unknown) => unknown) {
        return Promise.resolve({ error: null, data: rows.filter((r) => r.table === table).map((r) =>
          Object.fromEntries(columns.map((key) => [key, r[key]]))) }).then(resolve);
      },
    };
    return query;
  } };
}

for (const route of ["tabelog", "ikyu", "manual"]) {
  const base = { table: `${route}_reservation_visit_events`, customer_name: "テスト予約", visit_at: "2026-12-01T08:00:00Z", reservation_type: "course", reservation_detail: JSON.stringify({ storeName: "Test", partySize: "2名", plan: "コース" }), manual_store_key: "test-store" };
  test(`${route}: hidden reservations with ordinary original details are excluded`, async () => {
    const result = await context.loadReservationsInRange(database([{ ...base, manual_hidden: true }]), "2026-11-30T15:00:00Z", "2026-12-01T15:00:00Z");
    assert.equal(result.length, 0);
  });
  test(`${route}: active and legacy null flags remain visible; cancelled text is excluded`, async () => {
    const result = await context.loadReservationsInRange(database([
      { ...base, manual_hidden: false }, { ...base, manual_hidden: null },
      { ...base, manual_hidden: false, reservation_type: "キャンセル" },
      { ...base, manual_hidden: false, reservation_detail: JSON.stringify({ storeName: "Test", status: "cancelled" }) },
    ]), "2026-11-30T15:00:00Z", "2026-12-01T15:00:00Z");
    assert.equal(result.length, 2);
    assert.ok(result.every((r: { source: string }) => r.source === route));
  });
}
