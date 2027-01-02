import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { compileFunction } from "node:vm";
import {
  isLikelyReservationNotificationMail,
  resolveReservationYear,
} from "../supabase/functions/_shared/reservation_mail_rules.ts";

test("accepts new, modified, and cancelled reservation subjects", () => {
  assert.equal(
    isLikelyReservationNotificationMail(
      "【新規予約】新しい予約が入りました。",
      "7月18日 2名",
      "予約番号: 12345",
    ),
    true,
  );
  assert.equal(
    isLikelyReservationNotificationMail(
      "【変更_現地決済】予約変更受付のお知らせ [予約NO：IR0544995091]",
      "",
      "来店日時: 2026年7月23日 18:30",
    ),
    true,
  );
  assert.equal(
    isLikelyReservationNotificationMail(
      "【予約キャンセル】予約がキャンセルされました。",
      "",
      "予約番号: 65486673",
    ),
    true,
  );
});

test("rejects review replies, promotions, and reservation digests", () => {
  assert.equal(
    isLikelyReservationNotificationMail(
      "【一休.comレストラン】「クチコミ」に対する返信",
      "予約したお客様のクチコミです",
      "ご予約内容と来店日時が引用されています",
    ),
    false,
  );
  assert.equal(
    isLikelyReservationNotificationMail(
      "【一休レストラン】7月開催 一休の日タイムセールのご案内",
      "予約を増やすキャンペーン",
      "コースと来店情報のお知らせ",
    ),
    false,
  );
  assert.equal(
    isLikelyReservationNotificationMail(
      "【Vポイント利用予約まとめ情報】本日、Vポイントのご利用が1件あります。",
      "",
      "予約番号: 12345",
    ),
    false,
  );
});

test("yearless dates use the received date instead of unrelated body years", () => {
  assert.equal(
    resolveReservationYear(null, 7, 10, "2026-07-07T22:18:00.000Z"),
    2026,
  );
  assert.equal(
    resolveReservationYear(null, 1, 5, "2026-12-20T03:00:00.000Z"),
    2027,
  );
  assert.equal(
    resolveReservationYear(2028, 7, 10, "2026-07-07T22:18:00.000Z"),
    2028,
  );
});

// Real Tabelog mails (2026-10, PII replaced with placeholders).
const fixture = (name: string) =>
  readFileSync(
    new URL(`./fixtures/reservation_mails/${name}`, import.meta.url),
    "utf8",
  );

test("accepts Tabelog V-point new/change notifications despite discount banner", () => {
  const newBody = fixture("tabelog_vpoint_new.txt");
  assert.equal(
    isLikelyReservationNotificationMail(
      "【新規予約 Vポイント利用アリ】新しい予約が入りました。 (10月24日(土) 17:00- 2名様)【食べログネット予約】",
      newBody.slice(0, 200),
      newBody,
    ),
    true,
  );
  const changeBody = fixture("tabelog_vpoint_change.txt");
  assert.equal(
    isLikelyReservationNotificationMail(
      "【予約変更 Vポイント利用アリ】予約内容が変更されました。 (10月24日(土) 19:00 2名様)【食べログネット予約】",
      changeBody.slice(0, 200),
      changeBody,
    ),
    true,
  );
});

test("still rejects real Tabelog digest mails", () => {
  const digest = fixture("tabelog_vpoint_digest.txt");
  assert.equal(
    isLikelyReservationNotificationMail(
      "【Vポイント利用予約まとめ情報】本日、Vポイントのご利用が1件あります。【食べログネット予約】",
      digest.slice(0, 200),
      digest,
    ),
    false,
  );
  const daily = fixture("tabelog_daily_list.txt");
  assert.equal(
    isLikelyReservationNotificationMail(
      "【本日のご来店一覧】10月13日のネット予約一覧です【食べログネット予約】",
      daily.slice(0, 200),
      daily,
    ),
    false,
  );
  // Digest body with an unusual (non-transaction) subject is still rejected.
  assert.equal(
    isLikelyReservationNotificationMail("食べログからのお知らせ", "", daily),
    false,
  );
});

// Exercise the checked-out DTO functions; synthetic values are arguments, never code.
const api = readFileSync(new URL("../supabase/functions/admin-api/index.ts", import.meta.url), "utf8");
function between(start: string, end: string) {
  const a = api.indexOf(start), b = api.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a);
  return api.slice(a, b);
}
const slim = compileFunction(stripTypeScriptTypes([
  between("function slimChatScheduleReservation(", "async function listChatScheduleRoomIds("),
  between("function parseReservationCalendarDetail(", "function buildCalendarVisitTimeLabel("),
  between("function isRecord(", "function toNonNegativeInteger("),
].join("\n")) + "\nreturn slimChatScheduleReservation;")();

for (const source of ["ikyu", "tabelog"]) {
  test(`${source}: monthly supplement retains only the exact structured request, without changing edit/history`, () => {
    for (const key of ["requestNote", "request_note"]) {
      for (const raw of ["一休の合成入力。\n" + "長い要望。".repeat(42) + "\n一休の末尾：油の共用不可。",
        "  卵は確認中。\r\n\r\n  加熱の可否も未定です。\t", "あ".repeat(159) + "🍳別器具のみ"]) {
        const detail = { [key]: raw, note: "非対象", mailBody: "非対象", phone: "非対象" };
        const item = { source, id: 5, reservation_detail: JSON.stringify(detail) };
        const legacy = slim(item);
        assert.ok(!("request_note_display_label" in legacy));
        assert.deepEqual(slim(item, "cavacava-month"), { ...legacy, request_note_display_label: raw });
        assert.doesNotMatch(JSON.stringify(slim(item, "cavacava-month")), /非対象/);
      }
    }
  });
}

test("a clipped food field is carried whole under requests, not as a permissive display excerpt", () => {
  const allergy = "洗えば可。".repeat(25) + "\r\nただし熱湯消毒も必要。";
  const dislikes = "一部は可。".repeat(25) + "\n詳細は保留。";
  const item = { source: "ikyu", id: 6, allergy_label: allergy.slice(0, 120) + "...",
    reservation_detail: JSON.stringify({ requestNote: "席は窓際", allergy, dislikes }) };
  const prior = slim(item);
  assert.equal(prior.request_note_label, "席は窓際");
  assert.equal(prior.dislikes_label, dislikes.slice(0, 120) + "...");
  assert.deepEqual(slim(item, "cavacava-month"), { ...prior,
    request_note_display_label: `アレルギー欄（原文・要確認）\n${allergy}\n\n苦手欄（原文・要確認）\n${dislikes}`,
    allergy_display_label: "要望欄で原文を確認", dislikes_display_label: "要望欄で原文を確認" });
});

test("no display expansion for unchanged, placeholder, generic, invalid or non-mail fields", () => {
  const tail = "共用不可".repeat(60);
  for (const detail of [{ requestNote: "要確認" }, { requestNote: "　 " }, { requestNote: "なし" },
    { requestNote: "不明" }, { requestNote: "あ".repeat(160), dislikes: "い".repeat(120) },
    { notes: tail, note: tail, mailBody: tail }, { requestNote: {}, request_note: tail },
    { requestNote: "席を希望", request_note: tail }, { request_note: [tail] }]) {
    const item = { source: "tabelog", id: 7, reservation_detail: JSON.stringify(detail) };
    assert.deepEqual(slim(item, "cavacava-month"), slim(item));
  }
  for (const source of ["manual", "toreta", null, "unknown"]) {
    const item = { source, id: 8, reservation_detail: JSON.stringify({ requestNote: tail, dislikes: tail }) };
    assert.deepEqual(slim(item, "cavacava-month"), slim(item));
  }
});
