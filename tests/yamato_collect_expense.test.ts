import { extractExpenseFromReceipt } from "../supabase/functions/_shared/petty_cash_flow.ts";
import { normalizeLineImageAnalysisResult, parseFirstJsonObject } from "../supabase/functions/_shared/receipt_parse.ts";

function assertEquals(actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`assertEquals failed\nactual: ${a}\nexpected: ${e}`);
}

Deno.test("Yamato horizontal collect receipt keeps its sender item and tax-inclusive amount", () => {
  const expense = extractExpenseFromReceipt({
    storeName: "木次乳業有限会社",
    date: "2026年8月13日",
    netSales: null,
    taxAmount: null,
    grossSales: "¥5,670",
    partyCount: null,
    guestCount: null,
    unitPrice: null,
    storePhone: null,
    items: ["木次パスチャライズ牛乳 1000ml"],
    lineItems: [{
      name: "木次パスチャライズ牛乳 1000ml",
      price: "¥5,670",
      rate: 8,
    }],
    taxBreakdown: [],
  });

  assertEquals(expense && {
    amount: expense.amount,
    tax: expense.tax,
    spentOn: expense.spentOn,
    supplier: expense.supplier,
    taxMode: expense.taxMode,
    item: expense.item,
    items: expense.items,
  }, {
    amount: 5_670,
    tax: 420,
    spentOn: "2026-08-13",
    supplier: "木次乳業有限会社",
    taxMode: "in",
    item: "・木次パスチャライズ牛乳 1000ml ¥5,250",
    items: [{
      n: "木次パスチャライズ牛乳 1000ml",
      p: 5_250,
      acct: "shokuzai",
      rate: 8,
    }],
  });
});

Deno.test("supplier receipt discounts stay negative and reconcile the cash-out total", () => {
  const expense = extractExpenseFromReceipt({
    storeName: "業務食材店",
    date: "2026年9月11日",
    netSales: "¥2,664",
    taxAmount: "¥212",
    grossSales: "¥2,876",
    partyCount: null,
    guestCount: null,
    unitPrice: null,
    storePhone: null,
    items: [],
    lineItems: [
      { name: "ねぎ (6個 x @167)", price: "¥1,002", rate: 8 },
      { name: "きゅうり (2個 x @286)", price: "¥572", rate: 8 },
      { name: "料理酒", price: "¥199", rate: 8 },
      { name: "すりゴマ白", price: "¥219", rate: 8 },
      { name: "片栗粉", price: "¥189", rate: 8 },
      { name: "和風キムチ (2個 x @299)", price: "¥598", rate: 8 },
      { name: "割引 20%", price: "¥120", rate: 8 },
      { name: "レジ袋3L", price: "¥5", rate: 10 },
    ],
    taxBreakdown: [],
  });

  assertEquals(expense && {
    amount: expense.amount,
    tax: expense.tax,
    taxMode: expense.taxMode,
    items: expense.items,
  }, {
    amount: 2_876,
    tax: 212,
    taxMode: "ex",
    items: [
      { n: "ねぎ (6個 x @167)", p: 1_002, acct: "shokuzai", rate: 8 },
      { n: "きゅうり (2個 x @286)", p: 572, acct: "shokuzai", rate: 8 },
      { n: "料理酒", p: 199, acct: "shokuzai", rate: 8 },
      { n: "すりゴマ白", p: 219, acct: "shokuzai", rate: 8 },
      { n: "片栗粉", p: 189, acct: "shokuzai", rate: 8 },
      { n: "和風キムチ (2個 x @299)", p: 598, acct: "shokuzai", rate: 8 },
      { n: "割引 20%", p: -120, acct: "shokuzai", rate: 8 },
      { n: "レジ袋3L", p: 5, acct: "shomohin", rate: 10 },
    ],
  });
});

Deno.test("merges two co-photographed supplier receipts (tax-inclusive flying tiger + tax-exclusive SEIYU) and ignores the own cash-out slip", () => {
  const rawModelOutput = JSON.stringify({
    kind: "receipt",
    summary: "レジ出金 flying tiger copenhagen / SEIYU 保谷 今回出金額 ¥3,439",
    receipt_confidence: 0.96,
    receipt: {
      store_name: "flying tiger copenhagen",
      date: "2026-12-03",
      gross_sales: "¥1,980",
    },
    receipts: [
      {
        store_name: "flying tiger copenhagen",
        date: "2026-12-03",
        net_sales: null,
        tax_amount: "¥0",
        gross_sales: "¥1,980",
        line_items: [
          { name: "サンタパラシュート", price: "¥880", rate: 10 },
          { name: "カチューシャ（トナカイ）", price: "¥440", rate: 10 },
          { name: "ライトチェーン（ジンジャーブレ", price: "¥550", rate: 10 },
          { name: "ショッピングバッグ", price: "¥110", rate: 10 },
        ],
        // クレジット決済で下部の「現金等 ¥0（内消費税等額 ¥0）」が読まれた誤読ケースも再現
        tax_breakdown: [{ rate: 10, total: "¥1,980", tax: "¥0" }],
      },
      {
        store_name: "SEIYU（保谷）",
        date: "2026-12-03",
        net_sales: "¥1,352",
        tax_amount: "¥107",
        gross_sales: "¥1,459",
        line_items: [
          { name: "シンショクヒンヨウL.", price: "¥6", rate: 10 },
          { name: "マルチャンヤキソバ ×6", price: "¥1,254", rate: 8 },
          { name: "モヤシ ×2", price: "¥92", rate: 8 },
        ],
        tax_breakdown: [
          { rate: 10, total: "¥6", tax: "¥0" },
          { rate: 8, total: "¥1,453", tax: "¥107" },
        ],
      },
      {
        store_name: "Claudia2 レジ出金",
        date: "2026-12-04",
        gross_sales: "¥3,439",
        line_items: [
          { name: "仕入食材", price: "¥1,459", rate: 8 },
          { name: "消耗品", price: "¥1,980", rate: 10 },
        ],
      },
    ],
  });

  const parsed = parseFirstJsonObject(rawModelOutput) as Record<string, unknown>;
  const analysis = normalizeLineImageAnalysisResult(parsed);
  const expense = extractExpenseFromReceipt(analysis?.receipt ?? null);

  assertEquals(expense && {
    amount: expense.amount,
    tax: expense.tax,
    spentOn: expense.spentOn,
    supplier: expense.supplier,
    taxMode: expense.taxMode,
    items: expense.items,
  }, {
    amount: 3_439,
    tax: 287,
    spentOn: "2026-12-03",
    supplier: "flying tiger copenhagen / SEIYU（保谷）",
    taxMode: "ex",
    items: [
      { n: "サンタパラシュート", p: 800, acct: "shomohin", rate: 10 },
      { n: "カチューシャ（トナカイ）", p: 400, acct: "shomohin", rate: 10 },
      { n: "ライトチェーン（ジンジャーブレ", p: 500, acct: "shomohin", rate: 10 },
      { n: "ショッピングバッグ", p: 100, acct: "shomohin", rate: 10 },
      { n: "シンショクヒンヨウL.", p: 6, acct: "shomohin", rate: 10 },
      { n: "マルチャンヤキソバ ×6", p: 1_254, acct: "shokuzai", rate: 8 },
      { n: "モヤシ ×2", p: 92, acct: "shokuzai", rate: 8 },
    ],
  });
});

Deno.test("parses a top-level JSON array of multiple receipts without dropping line_items", () => {
  const topLevelArrayJson = JSON.stringify([
    {
      kind: "receipt",
      summary: "flying tiger copenhagen ¥1,980",
      receipt_confidence: 0.95,
      receipt: {
        store_name: "flying tiger copenhagen",
        date: "2026-12-03",
        gross_sales: "¥1,980",
        line_items: [
          { name: "サンタパラシュート", price: "¥880", rate: 10 },
          { name: "カチューシャ（トナカイ）", price: "¥440", rate: 10 },
          { name: "ライトチェーン（ジンジャーブレ", price: "¥550", rate: 10 },
          { name: "ショッピングバッグ", price: "¥110", rate: 10 },
        ],
      },
    },
    {
      kind: "receipt",
      summary: "SEIYU 保谷 ¥1,459",
      receipt_confidence: 0.95,
      receipt: {
        store_name: "SEIYU（保谷）",
        date: "2026-12-03",
        net_sales: "¥1,352",
        tax_amount: "¥107",
        gross_sales: "¥1,459",
        line_items: [
          { name: "シンショクヒンヨウL.", price: "¥6", rate: 10 },
          { name: "マルチャンヤキソバ ×6", price: "¥1,254", rate: 8 },
          { name: "モヤシ ×2", price: "¥92", rate: 8 },
        ],
        tax_breakdown: [
          { rate: 10, total: "¥6", tax: "¥0" },
          { rate: 8, total: "¥1,453", tax: "¥107" },
        ],
      },
    },
  ]);

  const extracted = parseFirstJsonObject(topLevelArrayJson) as unknown[];
  const analysis = normalizeLineImageAnalysisResult(extracted);
  const expense = extractExpenseFromReceipt(analysis?.receipt ?? null);
  assertEquals(expense?.amount, 3_439);
  assertEquals(expense?.tax, 287);
  assertEquals(expense?.supplier, "flying tiger copenhagen / SEIYU（保谷）");
  assertEquals(expense?.items.length, 7);
});
