import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  analyzeLineImageWithAzureFoundry,
  analyzeLineImageWithGroqScout,
  analyzeLineImageWithOpenAI,
  encodeVisionImageBase64,
  isTransientLineImageVisionFailure,
  needsGeminiProPettyCashReview,
  OPENAI_RECEIPT_VISION_MODEL,
  requestAzureFoundryVisionText,
  requestOpenAIVisionText,
  shouldFallbackLineImageVisionFailure,
} from "../supabase/functions/_shared/receipt_vision.ts";
import {
  buildReceiptVisionSystemPrompt,
  EXPENSE_RECEIPT_PROMPT_ADDITION,
  resolveBuiltinStoreReceiptPrompt,
  STORE_RECEIPT_PROMPT_MAX_CHARS,
} from "../supabase/functions/_shared/receipt_prompt.ts";
import {
  normalizeLineImageReceiptAnalysis,
  isSingleDayPeriodSettlementReport,
  resolveReceiptDateIsoForPersist,
} from "../supabase/functions/_shared/receipt_parse.ts";
import { resolveReceiptReplyDayValues } from "../supabase/functions/_shared/receipt_reply_context.ts";

test("expense prompt keeps the SEIYU supplier rule within the configured limit", () => {
  assert.match(EXPENSE_RECEIPT_PROMPT_ADDITION, /SEIYU（西友）/);
  assert.match(EXPENSE_RECEIPT_PROMPT_ADDITION, /T8011503002037/);
  assert.match(EXPENSE_RECEIPT_PROMPT_ADDITION, /税抜金額対象/);
  assert.match(EXPENSE_RECEIPT_PROMPT_ADDITION, /購入した\*\*個数\*\*であり、line_items の件数ではない/);
  assert.match(EXPENSE_RECEIPT_PROMPT_ADDITION, /総額¥4,288を「パプリカ」等の単一商品 price にしてはいけない/);
  assert.match(EXPENSE_RECEIPT_PROMPT_ADDITION, /商品コードの数字（例「49」「94」）と軽減税率印「※」は税率判定だけに使い、name には絶対に含めない/);
  assert.ok(EXPENSE_RECEIPT_PROMPT_ADDITION.length <= STORE_RECEIPT_PROMPT_MAX_CHARS);
});

test("expense prompt preserves discount signs", () => {
  assert.match(EXPENSE_RECEIPT_PROMPT_ADDITION, /割引・値引の符号/);
  assert.match(EXPENSE_RECEIPT_PROMPT_ADDITION, /割引 20% -120/);
  assert.match(EXPENSE_RECEIPT_PROMPT_ADDITION, /符号付き合計/);
});

test("expense prompt reads the horizontal Yamato Collect sender item and top-right amount", () => {
  assert.match(
    EXPENSE_RECEIPT_PROMPT_ADDITION,
    /横長領収証・発送元欄＋品名欄＋右上金額/,
  );
  assert.match(
    EXPENSE_RECEIPT_PROMPT_ADDITION,
    /後続の一般ヤマトブロックの「品名＝発送元」規則は適用しない/,
  );
  assert.match(
    EXPENSE_RECEIPT_PROMPT_ADDITION,
    /store_name="木次乳業有限会社"/,
  );
  assert.match(
    EXPENSE_RECEIPT_PROMPT_ADDITION,
    /木次パスチャライズ牛乳 1000ml/,
  );
  assert.match(
    EXPENSE_RECEIPT_PROMPT_ADDITION,
    /右上の「代金引換額（税込）」枠内の金額/,
  );
  assert.match(EXPENSE_RECEIPT_PROMPT_ADDITION, /5,670円→"¥5,670"/);
  assert.match(
    EXPENSE_RECEIPT_PROMPT_ADDITION,
    /下部のヤマト運輸株式会社.*store_name にしない/,
  );
  assert.match(
    EXPENSE_RECEIPT_PROMPT_ADDITION,
    /横長形式は直前の専用ブロックだけを適用し、本ブロックは適用しない/,
  );
  assert.ok(
    EXPENSE_RECEIPT_PROMPT_ADDITION.length <= STORE_RECEIPT_PROMPT_MAX_CHARS,
  );
});

test("classifies provider failures that should use a fallback", () => {
  assert.equal(
    isTransientLineImageVisionFailure({
      stage: "groq_http_error",
      message: "rate limited",
      httpStatus: 429,
    }),
    true,
  );
  assert.equal(
    isTransientLineImageVisionFailure({
      stage: "groq_http_error",
      message: "invalid key",
      httpStatus: 401,
    }),
    false,
  );
  assert.equal(
    isTransientLineImageVisionFailure({
      stage: "groq_timeout",
      message: "timed out",
    }),
    true,
  );
});

test("falls back for retired models but not invalid image input", () => {
  assert.equal(
    shouldFallbackLineImageVisionFailure({
      stage: "groq_http_error",
      message: "model_not_found",
      httpStatus: 404,
    }),
    true,
  );
  assert.equal(
    shouldFallbackLineImageVisionFailure({
      stage: "invalid_image_size",
      message: "image too large",
    }),
    false,
  );
});

test("upgrades incomplete petty cash analyses to Gemini Pro", () => {
  assert.equal(needsGeminiProPettyCashReview(null), true);
  assert.equal(needsGeminiProPettyCashReview({
    summary: "receipt",
    receipt: { storeName: "SEIYU 練馬Part1", grossSales: "¥4,288", lineItems: [{ name: "パプリカ", price: "¥3,960", rate: 8 }] },
    receiptModelConfidence: 0.9,
  }), true);
  assert.equal(needsGeminiProPettyCashReview({
    summary: "receipt",
    receipt: {
      storeName: "SEIYU 練馬Part1",
      grossSales: "¥4,288",
      lineItems: [
        { name: "レジ袋", price: "¥12", rate: 10 },
        { name: "パプリカ", price: "¥3,960", rate: 8 },
      ],
      taxBreakdown: [{ rate: 8, total: "¥4,276", tax: "¥316" }, { rate: 10, total: "¥12", tax: "¥1" }],
    },
    receiptModelConfidence: 0.9,
  }), false);

  // 2店舗併写（flying tiger + SEIYU）で SEIYU 側の明細・税率別集計が揃っていれば Flash 1回で完了し Pro 再解析不要
  assert.equal(needsGeminiProPettyCashReview({
    summary: "flying tiger / SEIYU",
    receipt: {
      storeName: "flying tiger copenhagen / SEIYU（保谷）",
      date: "2026年12月3日",
      storePhone: null,
      netSales: null,
      taxAmount: null,
      grossSales: "¥3,439",
      partyCount: null,
      guestCount: null,
      unitPrice: null,
      items: [],
      lineItems: [],
      taxBreakdown: [],
      subReceipts: [
        {
          storeName: "flying tiger copenhagen",
          storePhone: "0368045723",
          date: "2026年12月3日",
          netSales: null,
          taxAmount: null,
          grossSales: "¥1,980",
          partyCount: null,
          guestCount: null,
          unitPrice: null,
          items: [],
          lineItems: [
            { name: "サンタパラシュート", price: "¥880", rate: 10 },
            { name: "ショッピングバッグ", price: "¥110", rate: 10 },
          ],
          taxBreakdown: [],
        },
        {
          storeName: "SEIYU（保谷）",
          storePhone: "0424386211",
          date: "2026年12月3日",
          netSales: "¥1,352",
          taxAmount: "¥107",
          grossSales: "¥1,459",
          partyCount: null,
          guestCount: null,
          unitPrice: null,
          items: [],
          lineItems: [
            { name: "シンショクヒンヨウL.", price: "¥6", rate: 10 },
            { name: "マルチャンヤキソバ ×6", price: "¥1,254", rate: 8 },
          ],
          taxBreakdown: [
            { rate: 10, total: "¥6", tax: "¥0" },
            { rate: 8, total: "¥1,453", tax: "¥107" },
          ],
        },
      ],
    },
    receiptModelConfidence: 0.95,
  }), false);
});

test("Marugo S prompt requires both party and guest counts from the daily report footer", () => {
  const prompt = resolveBuiltinStoreReceiptPrompt("marugoS");
  assert.match(prompt, /会計組数・客数/);
  assert.match(prompt, /party_count="106"/);
  assert.match(prompt, /guest_count="112"/);
});

test("Marugo daily-settlement prompt preserves both digits of the guest count", () => {
  const prompt = resolveBuiltinStoreReceiptPrompt("marugo");
  assert.match(prompt, /24組 57名/);
  assert.match(prompt, /客数の十の位を落とさない/);
});

test("treats a one-day all-term period report as a reissued daily settlement", () => {
  const oneDay = '売上点検[期間] 取引別点検 日付範囲 開始:2026年07月14日(火) 終了:2026年07月14日(火) 曜日指定:全指定（1日） 分析レベル:合計値';
  const multiDay = '売上点検[期間] 日付範囲 開始:2026年07月01日 終了:2026年07月14日 曜日指定:全指定（14日）';
  assert.equal(isSingleDayPeriodSettlementReport(oneDay), true);
  assert.equal(isSingleDayPeriodSettlementReport(multiDay), false);
  assert.match(resolveBuiltinStoreReceiptPrompt("marugoyotsuya"), /後日再発行/);
});

test("Sauvage prompt maps its handwritten footer by unit, not left-to-right position", () => {
  const prompt = resolveBuiltinStoreReceiptPrompt("sauvage");
  assert.match(prompt, /39人 27組/);
  assert.match(prompt, /guest_count="39"/);
  assert.match(prompt, /party_count="27"/);
});

test("uses the previous business date for receipts printed before 05:00 JST", () => {
  assert.equal(resolveReceiptDateIsoForPersist("2026-07-11 00:12:02"), "2026-07-10");
  assert.equal(resolveReceiptDateIsoForPersist("2026年7月11日 4時59分"), "2026-07-10");
  assert.equal(resolveReceiptDateIsoForPersist("2026-07-11 05:00:00"), "2026-07-11");

  const normalized = normalizeLineImageReceiptAnalysis({
    store_name: "BAR PELOTA",
    date: "2026-07-11 00:12:02",
    gross_sales: "¥489,050",
  });
  assert.equal(normalized?.date, "2026年7月10日");

  const separatelyTimed = normalizeLineImageReceiptAnalysis({
    store_name: "BAR PELOTA",
    date: "2026-07-11",
    receipt_time: "00:12:02",
    gross_sales: "¥489,050",
  });
  assert.equal(separatelyTimed?.date, "2026年7月10日");
  assert.equal(separatelyTimed?.printedTime, "00:12:02");
});

test("Groq image analysis stops after its bounded timeout", async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (_input, init) => {
    attempts += 1;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  };

  try {
    const result = await analyzeLineImageWithGroqScout(
      new Uint8Array([1, 2, 3]),
      "image/jpeg",
      "test.jpg",
      "test-key",
      "",
      250,
      0,
    );
    assert.equal(attempts, 2);
    assert.equal(result.analysis, null);
    assert.equal(result.failure?.stage, "groq_timeout");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Azure Foundry image analysis sends Responses API image input and parses JSON", async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl = "";
  let requestBody: Record<string, unknown> | null = null;
  globalThis.fetch = async (input, init) => {
    requestUrl = String(input);
    requestBody = JSON.parse(String(init?.body ?? "{}"));
    return new Response(JSON.stringify({
      output_text: JSON.stringify({
        summary: "receipt",
        receipt: { store_name: "Test Store", gross_sales: 1200, items: ["item"] },
      }),
      usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const result = await analyzeLineImageWithAzureFoundry(
      new Uint8Array([1, 2, 3]),
      "image/jpeg",
      "test.jpg",
      "https://example.services.ai.azure.com/api/projects/test",
      "test-key",
      "gpt-5.4-nano",
    );
    assert.equal(requestUrl, "https://example.services.ai.azure.com/api/projects/test/openai/v1/responses");
    assert.equal(requestBody?.model, "gpt-5.4-nano");
    const input = requestBody?.input as Array<{ content?: Array<{ type?: string; text?: string }> }>;
    assert.match(String(input?.[0]?.content?.find((part) => part.type === "input_text")?.text ?? ""), /JSON/);
    assert.equal(result.failure, null);
    assert.equal(result.analysis?.receipt?.storeName, "Test Store");
    assert.equal(result.usage?.totalTokens, 30);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Azure Foundry image analysis stops after its bounded timeout", async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (_input, init) => {
    attempts += 1;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  };

  try {
    const result = await analyzeLineImageWithAzureFoundry(
      new Uint8Array([1, 2, 3]),
      "image/jpeg",
      "test.jpg",
      "https://example.services.ai.azure.com/api/projects/test",
      "test-key",
      "gpt-5.4-nano",
      "",
      250,
      0,
    );
    assert.equal(attempts, 2);
    assert.equal(result.analysis, null);
    assert.equal(result.failure?.stage, "azure_foundry_timeout");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function requestSyntheticAzureVisionText(
  systemPrompt = 'Return only JSON with a synthetic test result.',
  detailImage?: { bytes: Uint8Array; contentType: string },
) {
  return requestAzureFoundryVisionText(
    new Uint8Array([1, 2, 3]),
    "image/jpeg",
    "synthetic.jpg",
    "https://example.services.ai.azure.com/api/projects/test/",
    "test-key",
    systemPrompt,
    "test-deployment",
    250,
    512,
    detailImage,
    0,
  );
}

test("Azure text requests preserve a dedicated prompt and original/detail image order", async (t) => {
  let requestUrl = "";
  let requestBody: Record<string, unknown> | null = null;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    requestUrl = String(input);
    requestBody = JSON.parse(String(init?.body ?? "{}"));
    return new Response(JSON.stringify({
      status: "completed",
      output: [{
        type: "message",
        status: "completed",
        content: [{ type: "output_text", text: '{"synthetic":true}' }],
      }],
      usage: {
        input_tokens: 13,
        output_tokens: 5,
        total_tokens: 18,
        output_tokens_details: { reasoning_tokens: 2 },
      },
    }), { status: 200 });
  });

  const prompt = "専用テスト用の確認結果だけを JSON で返してください。";
  const result = await requestSyntheticAzureVisionText(prompt, {
    bytes: new Uint8Array([4, 5, 6]),
    contentType: "image/png",
  });

  assert.equal(requestUrl, "https://example.services.ai.azure.com/api/projects/test/openai/v1/responses");
  assert.equal(requestBody?.instructions, prompt);
  assert.equal(requestBody?.model, "test-deployment");
  assert.equal(requestBody?.max_output_tokens, 512);
  const input = requestBody?.input as Array<{
    content: Array<{ type: string; image_url?: string; detail?: string }>;
  }>;
  assert.deepEqual(input[0].content.filter((part) => part.type === "input_image"), [
    { type: "input_image", image_url: "data:image/jpeg;base64,AQID", detail: "high" },
    { type: "input_image", image_url: "data:image/png;base64,BAUG", detail: "high" },
  ]);
  assert.deepEqual(result, {
    content: '{"synthetic":true}',
    failure: null,
    usage: { inputTokens: 13, outputTokens: 5, totalTokens: 18, thinkingTokens: 2 },
  });
});

test("Azure text requests return HTTP 402 without retrying the same provider", async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts += 1;
    return new Response("PROVIDER_BODY_MUST_NOT_LEAK", { status: 402 });
  });

  const result = await requestSyntheticAzureVisionText();

  assert.equal(attempts, 1);
  assert.equal(result.content, null);
  assert.equal(result.failure?.stage, "azure_foundry_http_error");
  assert.equal(result.failure?.httpStatus, 402);
  assert.doesNotMatch(result.failure?.message ?? "", /PROVIDER_BODY_MUST_NOT_LEAK/);
  assert.equal(shouldFallbackLineImageVisionFailure(result.failure), true);
});

test("Azure text requests retry a transient HTTP 503 once and retain the successful output", async (t) => {
  const requestBodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    requestBodies.push(String(init?.body));
    if (requestBodies.length === 1) return new Response("unavailable", { status: 503 });
    return new Response(JSON.stringify({
      status: "completed",
      output_text: '{"synthetic":true}',
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    }), { status: 200 });
  });

  const result = await requestSyntheticAzureVisionText();

  assert.equal(requestBodies.length, 2);
  assert.equal(requestBodies[0], requestBodies[1]);
  assert.equal(result.content, '{"synthetic":true}');
  assert.equal(result.failure, null);
  assert.deepEqual(result.usage, {
    inputTokens: 7, outputTokens: 3, totalTokens: 10, thinkingTokens: null,
  });
});

test("Azure text requests classify invalid JSON and interrupted response bodies as failures", async (t) => {
  await t.test("malformed response JSON", async (subtest) => {
    subtest.mock.method(globalThis, "fetch", async () => new Response('{"output":', { status: 200 }));
    const result = await requestSyntheticAzureVisionText();
    assert.equal(result.content, null);
    assert.equal(result.failure?.stage, "azure_foundry_invalid_json");
  });

  await t.test("response body read rejection", async (subtest) => {
    subtest.mock.method(globalThis, "fetch", async () => {
      const response = new Response("", { status: 200 });
      response.json = async () => { throw new TypeError("PROVIDER_BODY_MUST_NOT_LEAK"); };
      return response;
    });
    const result = await requestSyntheticAzureVisionText();
    assert.equal(result.content, null);
    assert.equal(result.failure?.stage, "azure_foundry_network_error");
    assert.doesNotMatch(result.failure?.message ?? "", /PROVIDER_BODY_MUST_NOT_LEAK/);
  });
});

test("Azure text requests reject empty, incomplete, or refused output and preserve usage", async (t) => {
  const cases = [
    {
      name: "empty completed response",
      payload: { status: "completed", output: [] },
      stage: "azure_foundry_empty_content",
    },
    {
      name: "incomplete response with otherwise valid JSON text",
      payload: {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output_text: '{"synthetic":true}',
      },
      stage: "azure_foundry_incomplete_response",
    },
    {
      name: "incomplete message inside a completed response",
      payload: {
        status: "completed",
        output: [{
          type: "message",
          status: "incomplete",
          content: [{ type: "output_text", text: '{"synthetic":true}' }],
        }],
      },
      stage: "azure_foundry_incomplete_response",
    },
    {
      name: "refusal alongside otherwise valid JSON text",
      payload: {
        status: "completed",
        output_text: '{"synthetic":true}',
        output: [{
          type: "message",
          status: "completed",
          content: [{ type: "refusal", refusal: "Synthetic refusal." }],
        }],
      },
      stage: "azure_foundry_refusal",
    },
  ];
  for (const { name, payload, stage } of cases) {
    await t.test(name, async (subtest) => {
      subtest.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({
        ...payload,
        usage: { input_tokens: 13, output_tokens: 5, total_tokens: 18 },
      }), { status: 200 }));
      const result = await requestSyntheticAzureVisionText();
      assert.equal(result.content, null);
      assert.equal(result.failure?.stage, stage);
      assert.deepEqual(result.usage, {
        inputTokens: 13, outputTokens: 5, totalTokens: 18, thinkingTokens: null,
      });
    });
  }
});

test("Azure text requests keep the timeout active while reading the response body", { timeout: 2500 }, async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    attempts += 1;
    const response = new Response("", { status: 200 });
    response.json = () => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      }, { once: true });
    });
    return response;
  });

  const result = await requestSyntheticAzureVisionText();

  assert.equal(attempts, 2);
  assert.equal(result.content, null);
  assert.equal(result.failure?.stage, "azure_foundry_timeout");
});

function requestSyntheticOpenAIVisionText(
  systemPrompt = "Return only JSON with a synthetic test result.",
  detailImage?: { bytes: Uint8Array; contentType: string },
) {
  return requestOpenAIVisionText(
    new Uint8Array([1, 2, 3]), "image/jpeg", "synthetic.jpg", "test-openai-key",
    systemPrompt, undefined, 250, 512, detailImage, 0,
  );
}

test("Sol conflict review is single-shot even on a transient HTTP failure", async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    attempts++;
    assert.equal(JSON.parse(init.body).model, "gpt-6.2-sol");
    return new Response(null, { status: 503 });
  });
  const r = await requestOpenAIVisionText(new Uint8Array([1]), "image/png", "sample.png",
    "test-openai-key", "Return JSON", "gpt-6.2-sol");
  assert.equal(r.content, null);
  assert.equal(r.failure?.stage, "openai_http_error");
  assert.equal(attempts, 1);
});

test("OpenAI Terra sends the dedicated prompt and two ordered images through non-stored Responses JSON", async (t) => {
  let requestUrl = "";
  let requestHeaders: Headers | null = null;
  let requestBody: Record<string, unknown> | null = null;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    requestUrl = String(input);
    requestHeaders = new Headers(init?.headers);
    requestBody = JSON.parse(String(init?.body ?? "{}"));
    return Response.json({
      status: "completed",
      output: [{
        type: "message", status: "completed",
        content: [{ type: "output_text", text: '{"synthetic":true}' }],
      }],
      usage: { input_tokens: 13, output_tokens: 5, total_tokens: 18, output_tokens_details: { reasoning_tokens: 2 } },
    });
  });

  const prompt = "件数確認の専用テスト用 JSON だけを返してください。";
  const result = await requestSyntheticOpenAIVisionText(prompt, {
    bytes: new Uint8Array([4, 5, 6]), contentType: "image/png",
  });

  assert.equal(requestUrl, "https://api.openai.com/v1/responses");
  assert.equal(requestHeaders?.get("authorization"), "Bearer test-openai-key");
  assert.equal(requestHeaders?.get("api-key"), null);
  assert.equal(OPENAI_RECEIPT_VISION_MODEL, "gpt-6.1-terra");
  assert.equal(requestBody?.model, "gpt-6.1-terra");
  assert.equal(requestBody?.instructions, prompt);
  assert.equal(requestBody?.store, false);
  assert.deepEqual(requestBody?.reasoning, { effort: "low" });
  assert.deepEqual(requestBody?.text, { format: { type: "json_object" } });
  assert.equal(requestBody?.max_output_tokens, 512);
  const input = requestBody?.input as Array<{
    content: Array<{ type: string; image_url?: string; detail?: string }>;
  }>;
  assert.deepEqual(input[0].content.filter((part) => part.type === "input_image"), [
    { type: "input_image", image_url: "data:image/jpeg;base64,AQID", detail: "high" },
    { type: "input_image", image_url: "data:image/png;base64,BAUG", detail: "high" },
  ]);
  assert.deepEqual(result, {
    content: '{"synthetic":true}', failure: null,
    usage: { inputTokens: 13, outputTokens: 5, totalTokens: 18, thinkingTokens: 2 },
  });
});

test("OpenAI Terra receipt analysis preserves the existing common and store-specific rules", async (t) => {
  let requestBody: Record<string, unknown> | null = null;
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    requestBody = JSON.parse(String(init?.body ?? "{}"));
    return Response.json({
      status: "completed",
      output_text: JSON.stringify({
        summary: "synthetic receipt",
        receipt: { store_name: "Synthetic Store", gross_sales: 2200, items: ["synthetic item"] },
      }),
      usage: { input_tokens: 12, output_tokens: 9, total_tokens: 21 },
    });
  });

  const addition = "【店舗専用テスト規則】印字の数字をそのまま読み取る。";
  const result = await analyzeLineImageWithOpenAI(
    new Uint8Array([1, 2, 3]), "image/jpeg", "synthetic.jpg", "test-openai-key", addition,
  );

  assert.equal(requestBody?.model, "gpt-6.1-terra");
  assert.equal(requestBody?.instructions, buildReceiptVisionSystemPrompt(addition));
  assert.equal(requestBody?.max_output_tokens, 4000);
  assert.equal(result.failure, null);
  assert.equal(result.analysis?.receipt?.storeName, "Synthetic Store");
  assert.equal(result.analysis?.receipt?.grossSales, "¥2,200");
  assert.equal(result.usage?.totalTokens, 21);
});

test("LINE Terra has its own webhook budget; Sol has a separate cutoff", () => {
  const source = readFileSync(new URL("../supabase/functions/line-webhook/index.ts", import.meta.url), "utf8")
    .replace(/\s+/g, " ");
  assert.ok(source.includes("Deno.serve(async (req) => { const initialTerraDeadlineMs = Date.now() + 30_000 "));
  assert.ok(source.includes("await processReceiptImageEvent( registry as StoreRegistryRow, event, initialTerraDeadlineMs,"));
  assert.ok(source.includes("function processReceiptImageEvent( registry: StoreRegistryRow, event: LineEvent, initialTerraDeadlineMs: number,"));
  const initial = source.match(/analyzed = await analyzeLineImageWithOpenAI\(([^)]*)\)/)?.[1];
  assert.ok(initial?.endsWith("normalReceiptOpenAiModel, undefined, undefined, initialTerraDeadlineMs, "));
  assert.ok(source.includes("const reviewDeadlineMs = initialTerraDeadlineMs + 20_000"));
  assert.equal(source.match(/\binitialTerraDeadlineMs\b/g)?.length, 5);
  assert.equal(source.match(/\breviewDeadlineMs\b/g)?.length, 3);
  assert.ok(source.includes("const receiptOpenAiUnavailable = !analyzed.analysis && shouldFallbackLineImageVisionFailure(analyzed.failure)"));
  assert.ok(/if \(receiptOpenAiUnavailable\) \{ .*?const fallback = await analyzeLineImageWithAzureFoundry\(/.test(source));
});

function analyzeSyntheticTerra(deadlineMs?: number) {
  return analyzeLineImageWithOpenAI(
    new Uint8Array([1, 2, 3]), "image/jpeg", "synthetic.jpg", "test-openai-key",
    "", undefined, undefined, undefined, deadlineMs,
  );
}

const flushPromises = () => new Promise<void>((resolve) => setImmediate(resolve));

for (const withDeadline of [true, false]) {
  const name = withDeadline ? "releases a stalled fetch to fallback at 30s" : "keeps per-attempt timeouts without a deadline";
  test(`LINE Terra ${name}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
    const starts: number[] = [];
    t.mock.method(globalThis, "fetch", (_input: unknown, init: RequestInit) => {
      starts.push(Date.now());
      return new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      });
    });
    const pending = analyzeSyntheticTerra(withDeadline ? Date.now() + 30_000 : undefined)
      .then((result) => ({ result, end: Date.now() }));
    // Advance through both legacy per-attempt timers, even if the request already finished.
    for (const ms of [30_000, 600, 30_000]) {
      t.mock.timers.tick(ms);
      await flushPromises();
    }
    const { result, end } = await pending;
    assert.equal(end, withDeadline ? 30_000 : 60_600);
    assert.deepEqual(starts, withDeadline ? [0] : [0, 30_600]);
    assert.equal(result.analysis, null);
    assert.equal(result.failure?.stage, "openai_timeout");
    assert.equal(shouldFallbackLineImageVisionFailure(result.failure), true);
  });
}

test("LINE Terra charges preparation, HTTP retry delay and a stalled response body to one deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const deadline = Date.now() + 30_000;
  t.mock.timers.tick(29_300); // Earlier webhook events and image preparation.
  const starts: number[] = [];
  let aborted = false;
  t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
    starts.push(Date.now());
    if (starts.length === 1) return new Response(null, { status: 503 });
    const response = new Response();
    response.json = () => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => {
        aborted = true;
        reject(init.signal!.reason);
      }, { once: true });
    });
    return response;
  });
  const pending = analyzeSyntheticTerra(deadline);
  await flushPromises();
  t.mock.timers.tick(600);
  await flushPromises();
  assert.deepEqual(starts, [29_300, 29_900]);
  t.mock.timers.tick(99);
  assert.equal(aborted, false);
  t.mock.timers.tick(1); // The usual 250ms minimum must not extend the last 100ms.
  assert.equal(aborted, true);
  assert.equal((await pending).failure?.stage, "openai_timeout");
});

test("LINE Terra skips dispatch if the deadline expires before or during image encoding", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 30_000 });
  const encode = globalThis.btoa;
  const encoding = t.mock.method(globalThis, "btoa", (data: string) => {
    t.mock.timers.tick(10);
    return encode(data);
  });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 402 }));
  assert.equal((await analyzeSyntheticTerra(30_000)).failure?.stage, "openai_timeout");
  assert.equal(encoding.mock.callCount(), 0);
  assert.equal((await analyzeSyntheticTerra(30_005)).failure?.stage, "openai_timeout");
  assert.equal(encoding.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 0);
});

for (const cause of ["network", "429"]) {
  test(`LINE Terra skips ${cause} backoff when it would consume the remaining budget`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 29_500 });
    const fetch = t.mock.method(globalThis, "fetch", async () => {
      if (cause === "network") throw new TypeError("offline");
      return new Response(null, { status: 429 });
    });
    const pending = analyzeSyntheticTerra(30_000).then((result) => ({ result, end: Date.now() }));
    await flushPromises();
    t.mock.timers.tick(600);
    const { result, end } = await pending;
    assert.equal(end, 29_500);
    assert.equal(result.failure?.stage, "openai_timeout");
    assert.equal(fetch.mock.callCount(), 1);
  });
}

test("LINE Terra rejects a late body even if the abort timer has not run yet", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 29_500 });
  t.mock.method(globalThis, "fetch", async () => {
    const response = new Response();
    response.json = async () => {
      t.mock.timers.setTime(30_001);
      return { output_text: '{"summary":"late"}' };
    };
    return response;
  });
  const result = await analyzeSyntheticTerra(30_000);
  assert.equal(result.analysis, null);
  assert.equal(result.failure?.stage, "openai_timeout");
});

test("LINE Terra accepts a successful retry after a fast network failure", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 500 });
  const starts: number[] = [];
  t.mock.method(globalThis, "fetch", async () => {
    starts.push(Date.now());
    if (starts.length === 1) throw new TypeError("offline");
    return Response.json({ output_text: '{"summary":"recovered"}' });
  });
  const pending = analyzeSyntheticTerra(30_000);
  await flushPromises();
  t.mock.timers.tick(600);
  assert.equal((await pending).analysis?.summary, "recovered");
  assert.deepEqual(starts, [500, 1_100]);
});

test("OpenAI failures preserve their provider stage and reject incomplete or refused content", async (t) => {
  const usage = { input_tokens: 13, output_tokens: 5, total_tokens: 18 };
  const cases = [
    {
      name: "HTTP 402 is not retried",
      response: () => new Response("PROVIDER_BODY_MUST_NOT_LEAK", { status: 402 }),
      stage: "openai_http_error", hasUsage: false,
    },
    {
      name: "invalid response JSON",
      response: () => new Response('{"output":', { status: 200 }),
      stage: "openai_invalid_json", hasUsage: false,
    },
    {
      name: "invalid model JSON inside a valid response envelope",
      response: () => Response.json({ status: "completed", output_text: "{malformed", usage }),
      stage: "openai_invalid_json", hasUsage: true,
    },
    {
      name: "empty response",
      response: () => Response.json({ status: "completed", output: [], usage }),
      stage: "openai_empty_content", hasUsage: true,
    },
    {
      name: "incomplete response with valid text",
      response: () => Response.json({
        status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
        output_text: '{"synthetic":true}', usage,
      }),
      stage: "openai_incomplete_response", hasUsage: true,
    },
    {
      name: "refusal alongside valid text",
      response: () => Response.json({
        status: "completed", output_text: '{"synthetic":true}', usage,
        output: [{ type: "message", status: "completed", content: [{ type: "refusal", refusal: "Synthetic refusal." }] }],
      }),
      stage: "openai_refusal", hasUsage: true,
    },
  ];
  for (const { name, response, stage, hasUsage } of cases) {
    await t.test(name, async (subtest) => {
      let attempts = 0;
      subtest.mock.method(globalThis, "fetch", async () => { attempts++; return response(); });
      const result = await requestSyntheticOpenAIVisionText();
      assert.equal(result.content, null);
      assert.equal(result.failure?.stage, stage);
      assert.doesNotMatch(result.failure?.message ?? "", /PROVIDER_BODY_MUST_NOT_LEAK/);
      if (stage === "openai_http_error") {
        assert.equal(attempts, 1);
        assert.equal(result.failure?.httpStatus, 402);
      }
      if (hasUsage) {
        assert.deepEqual(result.usage, { inputTokens: 13, outputTokens: 5, totalTokens: 18, thinkingTokens: null });
      }
    });
  }
});

test("OpenAI Terra bounds the response-body wait and classifies its timeout", { timeout: 2500 }, async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    attempts++;
    const response = new Response("", { status: 200 });
    response.json = () => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
    return response;
  });

  const result = await requestSyntheticOpenAIVisionText();

  assert.equal(attempts, 2);
  assert.equal(result.content, null);
  assert.equal(result.failure?.stage, "openai_timeout");
});

test("keeps evening settlements on the printed day (22時 is not 2時)", () => {
  // 実害: "2026年7月19日 22:36:00" の 22 が 2 と読まれ、マルゴ四谷の日計が 07-18 に登録された。
  assert.equal(resolveReceiptDateIsoForPersist("2026年7月19日 22:36:00"), "2026-07-19");
  assert.equal(resolveReceiptDateIsoForPersist("2026年 7月19日(日)22時36分000101"), "2026-07-19");
  assert.equal(resolveReceiptDateIsoForPersist("2026-07-19 21:05:00"), "2026-07-19");
  // 深夜の精算は従来どおり前営業日へ寄せる。
  assert.equal(resolveReceiptDateIsoForPersist("2026年7月20日 01:09:01"), "2026-07-19");

  const normalized = normalizeLineImageReceiptAnalysis({
    store_name: "マルゴ 四谷",
    date: "2026年7月19日",
    receipt_time: "22:36:00",
    gross_sales: "¥353,900",
  });
  assert.equal(normalized?.date, "2026年7月19日");
});

test("moves a 「◯組」 misread out of guest_count and drops the derived unit price", () => {
  const receipt = normalizeLineImageReceiptAnalysis({
    store_name: "マルゴ 四谷",
    date: "2026年7月19日",
    gross_sales: "¥353,900",
    guest_count: "33組",
    unit_price: "¥10,724",
  });
  assert.equal(receipt?.partyCount, "33組");
  assert.equal(receipt?.guestCount, null);
  assert.equal(receipt?.unitPrice, null);
});

test("keeps 組数 and 客数 in their own fields", () => {
  const receipt = normalizeLineImageReceiptAnalysis({
    gross_sales: "¥913,900",
    party_count: "86組",
    guest_count: "220名",
  });
  assert.equal(receipt?.partyCount, "86組");
  assert.equal(receipt?.guestCount, "220名");
  assert.equal(receipt?.unitPrice, "¥4,154");
});

test("uses the stored daily aggregate in the reply after a duplicate receipt is added", () => {
  const values = resolveReceiptReplyDayValues({
    net: 444_018,
    tax: 44_382,
    gross: 488_400,
    party: 48,
    guest: 114,
  }, {
    storeName: "マルゴ",
    storePhone: null,
    date: "2026年7月19日",
    netSales: "¥222,009",
    taxAmount: "¥22,191",
    grossSales: "¥244,200",
    partyCount: "24組",
    guestCount: "57名",
    unitPrice: "¥4,284",
    items: [],
  });
  assert.deepEqual(values, {
    taxAmountYen: 44_382,
    grossSalesYen: 488_400,
    partyCount: 48,
    guestCount: 114,
    unitPriceYen: 4_284,
  });
});

test("swaps 組数/客数 when the model puts them in the wrong fields", () => {
  const receipt = normalizeLineImageReceiptAnalysis({
    party_count: "220名",
    guest_count: "86組",
  });
  assert.equal(receipt?.partyCount, "86組");
  assert.equal(receipt?.guestCount, "220名");
});

test("un-swaps 純売上/総売上 when net = gross + tax", () => {
  // 実害: マルゴグランデ 2026-07-19（純¥830,858 税¥83,042 総¥913,900）が逆転して登録された。
  const receipt = normalizeLineImageReceiptAnalysis({
    net_sales: "¥913,900",
    tax_amount: "¥83,042",
    gross_sales: "¥830,858",
  });
  assert.equal(receipt?.netSales, "¥830,858");
  assert.equal(receipt?.grossSales, "¥913,900");
  assert.equal(receipt?.taxAmount, "¥83,042");
});

test("leaves 純売上/総売上 alone when they are already consistent", () => {
  const receipt = normalizeLineImageReceiptAnalysis({
    net_sales: "¥830,858",
    tax_amount: "¥83,042",
    gross_sales: "¥913,900",
  });
  assert.equal(receipt?.netSales, "¥830,858");
  assert.equal(receipt?.grossSales, "¥913,900");
});

test("keeps 総売上 as printed when it is not a tax-swapped pair", () => {
  // 出前の預かり金などで net > gross でも、gross + tax と一致しなければ触らない。
  const receipt = normalizeLineImageReceiptAnalysis({
    net_sales: "¥500,000",
    tax_amount: "¥30,000",
    gross_sales: "¥400,000",
  });
  assert.equal(receipt?.netSales, "¥500,000");
  assert.equal(receipt?.grossSales, "¥400,000");
});

test("recomputes 消費税 from 総売上 − 純売上 when the model misreads a digit", () => {
  // 実害: マルゴエス 2026-07-19 で 消費税¥21,029 が ¥41,029 と読まれた。
  const receipt = normalizeLineImageReceiptAnalysis({
    net_sales: "¥211,886",
    tax_amount: "¥41,029",
    gross_sales: "¥232,915",
  });
  assert.equal(receipt?.taxAmount, "¥21,029");
});

test("leaves 消費税 alone on tax-inclusive receipts where net equals gross", () => {
  const receipt = normalizeLineImageReceiptAnalysis({
    net_sales: "¥10,000",
    tax_amount: "¥909",
    gross_sales: "¥10,000",
  });
  assert.equal(receipt?.taxAmount, "¥909");
});

test("encodes image bytes to base64 and reuses the result for the same array", () => {
  // 1枚のレシートは Gemini→Pro再判定→Azure→Claude と同じ Uint8Array を何度も渡す。
  // 数MBの再エンコードを繰り返すと worker が「CPU Time exceeded」で落ち、
  // 返信されないまま無反応になる（2026-08-12〜13 実発生）ため使い回す。
  const bytes = new Uint8Array([72, 101, 108, 108, 111]); // "Hello"
  assert.equal(encodeVisionImageBase64(bytes), "SGVsbG8=");
  assert.equal(encodeVisionImageBase64(bytes), "SGVsbG8=");

  // 別インスタンスは別途エンコードされる（キャッシュが値を取り違えない）。
  assert.equal(encodeVisionImageBase64(new Uint8Array([87, 111, 114, 108, 100])), "V29ybGQ=");
  assert.equal(encodeVisionImageBase64(new Uint8Array()), "");
});

test("encodes images larger than the 32KB chunk boundary", () => {
  // チャンク境界（0x8000）をまたぐ実サイズでも欠落・重複が出ないこと。
  const size = 0x8000 * 2 + 5;
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = i % 256;
  const encoded = encodeVisionImageBase64(bytes);
  assert.equal(encoded, Buffer.from(bytes).toString("base64"));
  assert.equal(encodeVisionImageBase64(bytes), encoded);
});
