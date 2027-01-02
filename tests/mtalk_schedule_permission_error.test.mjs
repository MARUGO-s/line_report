import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from "node:module";
import { compileFunction } from "node:vm";
import { JSDOM } from "jsdom";

const readSchedule = (relative) => readFile(new URL(relative, new URL("../", import.meta.url)), "utf8");

const html = await readFile(new URL('../public/mtalk_schedule.html', import.meta.url), 'utf8');
const start = html.indexOf('    const PERMISSION_DENIED_MESSAGE');
const end = html.indexOf('    async function apiSend(');
const apiErrorFromResponse = new Function(html.slice(start, end) + '\nreturn apiErrorFromResponse;')();

test('403 with server permission message is shown with guidance', () => {
  const e = apiErrorFromResponse({ status: 403 }, { error: 'この店舗の機能を利用する権限がありません。' });
  assert.equal(e.message, 'この店舗の機能を利用する権限がありません。管理者に権限の付与を依頼してください。');
  assert.equal(e.status, 403);
});

test('403 without clear message falls back to permission text', () => {
  const e = apiErrorFromResponse({ status: 403 }, {});
  assert.equal(e.message, 'この店舗の閲覧権限がありません。管理者に権限の付与を依頼してください。');
});

test('other errors keep server message', () => {
  assert.equal(apiErrorFromResponse({ status: 500 }, { error: 'x' }).message, 'x');
  assert.equal(apiErrorFromResponse({ status: 502 }, {}).message, 'HTTP 502');
});

test('all schedule fetches use the helper', () => {
  assert.doesNotMatch(html, /throw new Error\(result\.error \|\| \('HTTP '/);
});

test("reservation timing DTO never presents an unverified OCR date or the visit fallback", async () => {
  const api = await readSchedule("supabase/functions/admin-api/index.ts")
  const between = (start, end) => {
    const a = api.indexOf(start), b = api.indexOf(end, a + start.length)
    assert.ok(a >= 0 && b > a)
    return api.slice(a, b)
  }
  const code = [
    between("function reservationPointLabel(", "function slimChatScheduleReservation("),
    between("function slimChatScheduleReservation(", "async function listChatScheduleRoomIds("),
    between("function buildReservationCalendarItem(", "function normalizeReservationStoreScope("),
    between("function parseReservationCalendarDetail(", "function buildCalendarVisitTimeLabel("),
  ].join("\n")
  // Execute only checked-out source slices in this offline test; no payload text is evaluated.
  const { buildReservationCalendarItem: build, slimChatScheduleReservation: slim } = compileFunction(
    stripTypeScriptTypes(code) + "\nreturn { buildReservationCalendarItem, slimChatScheduleReservation };",
    ["toSafeString", "isRecord", "buildCalendarVisitTimeLabel", "buildCalendarVisitMonthLabel"],
  )((v) => typeof v === "string" ? v.trim() : "", (v) => v !== null && typeof v === "object" && !Array.isArray(v), () => "", () => "")
  const event = { visit_at: "2026-12-02T10:00:00Z", reservation_detail: '{"bookingDate":"2026-11-25"}' }
  const row = slim(build("manual", event, null, true))
  assert.equal(Object.hasOwn(row, "booking_date"), false, "an OCR bookingDate is not a verified booking day")
  assert.equal(row.booking_recorded_at, null)
  assert.equal(row.created_at, event.visit_at, "legacy wire field remains unchanged")
  const known = slim(build("ikyu", { ...event, reservation_detail: '{"bookingDate":"2026-02-30"}', created_at: "2026-11-28T15:06:00Z" }, null, true))
  assert.equal(known.booking_recorded_at, "2026-11-28T15:06:00Z")
  assert.equal(Object.hasOwn(known, "booking_date"), false)
  assert.ok(!Object.hasOwn(build("manual", event, null), "booking_recorded_at"), "ordinary admin calendar is unchanged")
  assert.match(api, /fetchReservationCalendarState\(supabase, calendarUrl, true\)/)
})

test("schedule shows timing on the real cards and sheets, never changes the visit order", async () => {
  const html = await readSchedule("public/mtalk_schedule.html")
  const reservations = [
    { id: 3, source: "tabelog", customer_name: "受付不明", visit_at: "2026-12-02T12:00:00Z", created_at: "2026-12-02T12:00:00Z", booking_date: "2026-02-30", booking_recorded_at: "2026-02-30T08:00:00Z" },
    { id: 2, source: "ikyu", customer_name: "通知予約", visit_at: "2026-12-02T11:00:00Z", booking_recorded_at: "2026-11-29T15:05:00Z" },
    { id: 1, source: "manual", customer_name: "予約日あり", visit_at: "2026-12-02T10:00:00Z", booking_date: "2026-11-25", booking_recorded_at: "2026-12-01T01:00:00Z" },
    { id: 4, source: "manual", customer_name: "手入力予約", visit_at: "2026-12-02T13:00:00Z", booking_recorded_at: "2026-12-01T01:23:00Z" },
  ]
  const history = { items: [{ ...reservations[1], id: 21, visit_at: '2020-01-03T03:00:00Z' }], summary: {} }
  const requests = []
  const { window } = new JSDOM(html, {
    url: "https://offline.invalid/mtalk_schedule.html?group_id=10&month=2026-12", runScripts: "dangerously",
    beforeParse(w) {
      Object.assign(w, {
        supabase: { createClient: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: "synthetic" } } }) } }) },
        LINE_REPORT_PAGES: { adminApiUrl: (p) => p },
        fetch: async (url, init) => {
          const path = new URL(url, "https://offline.invalid")
          assert.equal(path.origin, "https://offline.invalid")
          assert.equal(init?.method ?? "GET", "GET")
          requests.push(path.pathname)
          if (path.pathname === "/chat-schedule/reservation-history") return { ok: true, json: async () => history }
          assert.equal(path.pathname, "/chat-schedule")
          return { ok: true, json: async () => ({ reservations, reservation_available: true, events: [
            { title: "合成予定", starts_at: "2026-12-02T03:00:00Z", booking_date: "2026-11-25" },
          ] }) }
        },
      })
    },
  })
  try {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
    await flush()
    const d = window.document
    const cards = [...d.querySelectorAll(".card-resv")]
    assert.deepEqual(cards.map(b => b.querySelector(".name")?.textContent), ["予約日あり", "通知予約", "受付不明", "手入力予約"])
    const known = [[0, "登録日時", "2026/12/01 10:00"], [1, "取込日時", "2026/11/30 00:05"], [3, "登録日時", "2026/12/01 10:23"]]
    assert.doesNotMatch(cards[0].textContent, /予約受付日|2026\/11\/25/)
    for (const [i, label, value] of known) {
      assert.ok(cards[i].textContent?.includes(`${label}: ${value}`))
      cards[i].click()
      await flush()
      const rows = [...d.querySelectorAll("#detailSheet .row")]
      assert.equal(rows[0].querySelector("span")?.textContent, "来店")
      assert.equal(rows[1].querySelector("span")?.textContent, label)
      assert.equal(rows[1].querySelector("div")?.textContent, value)
      assert.ok(d.querySelector("#detailEditBtn") && d.querySelector("#detailCancelBtn"))
      assert.match(d.querySelector(".history-item").textContent, /取込日時: 2026\/11\/30 00:05/)
      d.querySelector("#detailSheet .close").click()
    }
    const timing = /予約受付日|取込日時|登録日時/
    assert.doesNotMatch(cards[2].textContent, timing)
    cards[2].click()
    assert.doesNotMatch([...d.querySelectorAll("#detailSheet .row")].map(r => r.textContent).join(""), timing)
    d.querySelector("#detailSheet .close").click()
    d.querySelector('[data-tab="events"]').click()
    assert.doesNotMatch(d.querySelector(".card-evt").textContent, timing)
    assert.equal(requests.filter(p => p === "/chat-schedule").length, 1)
  } finally { window.close() }
})

test("CAVACAVA shows incoming mail pending and read-only Toreta phone booking",async()=>{
  const reservations=[
    {id:1,source:"tabelog",customer_name:"未反映テスト",visit_at:"2027-01-07T09:00:00Z",party_size_label:"2名",route_label:"食べログ",sync_status:"トレタ反映待ち"},
    {id:2,source:"toreta",customer_name:"電話テスト",visit_at:"2027-01-07T10:00:00Z",party_size_label:"5名",route_label:"電話予約",sync_status:"トレタのみ",toreta_readonly:true},
  ];
  const paths=[];
  const {window}=new JSDOM(html,{url:"https://offline.invalid/mtalk_schedule.html?group_id=5&month=2027-01",runScripts:"dangerously",
    beforeParse(w){Object.assign(w,{
      supabase:{createClient:()=>({auth:{getSession:async()=>({data:{session:{access_token:"synthetic"}}})}})},
      LINE_REPORT_PAGES:{adminApiUrl:p=>p},
      fetch:async(url,init)=>{const path=new URL(url,"https://offline.invalid");paths.push(path.pathname);assert.equal(init?.method??"GET","GET");return {ok:true,json:async()=>({reservations,reservation_available:true,events:[],reservation_note:"照合要確認の件数は重複候補を含みます。"})}}
    })}});
  try{
    await new Promise(r=>setTimeout(r,0));
    const d=window.document,cards=[...d.querySelectorAll(".card-resv")];
    assert.equal(cards.length,2);
    assert.match(cards[0].textContent,/トレタ反映待ち/);
    assert.match(cards[1].textContent,/5名.*電話予約.*トレタのみ/);
    cards[1].click();
    assert.match(d.querySelector("#detailSheet").textContent,/トレタ台帳で操作/);
    assert.match(d.querySelector("#detailSheet").textContent,/アレルギー.*トレタで確認/);
    assert.equal(d.querySelector("#detailCancelBtn"),null);
    assert.equal(d.querySelector("#detailEditBtn"),null);
    assert.deepEqual(paths,["/chat-schedule"]);
  }finally{window.close()}
});
