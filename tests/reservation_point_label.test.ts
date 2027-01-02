import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

// Extract the production point-redemption label helper from admin-api source and
// run it directly. Point redemption (一休/食べログ) must always surface the number
// so staff apply the discount at checkout. new Function receives only the trusted,
// checked-out TS source — never fixture or user input.
const source = readFileSync(
  new URL("../supabase/functions/admin-api/index.ts", import.meta.url),
  "utf8",
);
function code(start: string, end: string) {
  const i = source.indexOf(start);
  const j = source.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, `missing source ${start}`);
  return source.slice(i, j);
}
const { reservationPointLabel } = new Function(
  stripTypeScriptTypes(
    code("function reservationPointLabel(", "function slimChatScheduleReservation("),
  ) + "\nreturn { reservationPointLabel }",
)();

test("dedicated numeric/string point field becomes a 'N ポイント利用' label", () => {
  assert.equal(reservationPointLabel({ points: 4000 }, ""), "4000ポイント利用");
  assert.equal(reservationPointLabel({ points: "4,000" }, ""), "4000ポイント利用");
  assert.equal(reservationPointLabel({ points: "4000" }, ""), "4000ポイント利用");
  assert.equal(reservationPointLabel({ points: "4000ポイント" }, ""), "4000ポイント利用");
  // Alternate importer key names the cron/Dots side may emit.
  assert.equal(reservationPointLabel({ pointUsage: 4000 }, ""), "4000ポイント利用");
  assert.equal(reservationPointLabel({ point_usage: "2,500" }, ""), "2500ポイント利用");
  assert.equal(reservationPointLabel({ vPointUsage: 1200 }, ""), "1200ポイント利用");
});

test("when no dedicated field, the number is recovered from the mail/request text", () => {
  for (const t of [
    "当日は4000ポイント利用でお願いします。",
    "利用ポイント：4000",
    "ご利用ポイント 4,000",
    "Vポイント利用 4000",
    "ポイント利用：4000pt 相当を値引き",
    "4000ポイントを利用します",
    // Abbreviated "p / P / pt" usage (real Toreta memo wording, e.g. なかつぼ様 一休Web).
    "4000p利用",
    "4000P利用",
    "4000pt利用",
    "4000ｐ利用",
  ]) {
    assert.equal(reservationPointLabel(null, t), "4000ポイント利用", t);
  }
  // Real provider wording from tests/fixtures/reservation_mails/tabelog_vpoint_new.txt
  // (full-width space, number after, suffix ポイント) — lock the production Tabelog format.
  assert.equal(reservationPointLabel(null, "利用Vポイント　：1,760ポイント"), "1760ポイント利用");
  assert.equal(reservationPointLabel(null, "ご利用ポイント数：4,000"), "4000ポイント利用");
  assert.equal(reservationPointLabel(null, "4,000ポイントをご利用"), "4000ポイント利用");
  // Real Toreta booking memo (remarks_text) — "3P" is the plan's earn, "4000p利用" is the
  // redemption; must grab 4000, not 3.
  assert.equal(
    reservationPointLabel(null,
      "座席指定あり, ポイント割引\nシェフおすすめ(8品) ¥10,000 3P\n一休Web\n4000p利用\nReservation Number: 9438"),
    "4000ポイント利用",
  );
  // Dedicated field wins over the text fallback.
  assert.equal(
    reservationPointLabel({ points: 4000 }, "本文には3000ポイント利用と記載"),
    "4000ポイント利用",
  );
});

test("no label when there is no point redemption, or the amount is zero/absent", () => {
  assert.equal(reservationPointLabel(null, ""), "");
  assert.equal(reservationPointLabel(null, "窓際の席を希望します。"), "");
  assert.equal(reservationPointLabel({}, "アレルギー：えび"), "");
  assert.equal(reservationPointLabel({ points: 0 }, ""), "");
  assert.equal(reservationPointLabel({ points: "なし" }, ""), "");
  assert.equal(reservationPointLabel({ points: -100 }, ""), "");
  // A bare "ポイント" mention with no number must not fabricate an amount.
  assert.equal(reservationPointLabel(null, "ポイントカードはお持ちですか"), "");
  // "3P" (plan point-earn) and "ポイント割引" (no number) must NOT become a redemption.
  assert.equal(reservationPointLabel(null, "シェフおすすめ(8品) ¥10,000 3P"), "");
  assert.equal(reservationPointLabel(null, "座席指定あり, ポイント割引"), "");
  assert.equal(reservationPointLabel(null, "ポイント5倍進呈"), "");
});
