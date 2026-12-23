import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import {
  applyBarPelotaSettlementCounts,
  BAR_PELOTA_RECEIPT_COUNTS_HOLD_MESSAGE,
  BAR_PELOTA_RECEIPT_COUNTS_RETRY_MESSAGE,
  BAR_PELOTA_RECEIPT_COUNTS_SERVICE_MESSAGE,
  barPelotaCountsFailureMessage,
  hasValidBarPelotaReceiptCounts,
  isBarPelotaReceiptStore,
  parseBarPelotaSettlementCounts,
  readBarPelotaSettlementCounts,
  verifyBarPelotaSettlementCounts,
  type BarPelotaCountsVisionOptions,
} from '../supabase/functions/_shared/barpelota_receipt.ts'
import { normalizeLineImageReceiptAnalysis } from '../supabase/functions/_shared/receipt_parse.ts'
import { AZURE_FOUNDRY_VISION_MODEL, OPENAI_RECEIPT_VISION_MODEL } from '../supabase/functions/_shared/receipt_vision.ts'
import type { LineImageReceiptAnalysis } from '../supabase/functions/_shared/receipt_types.ts'

const receipt: LineImageReceiptAnalysis = {
  storeName: 'BAR PELOTA',
  storePhone: null,
  date: null,
  netSales: null,
  taxAmount: null,
  grossSales: '¥105,910',
  partyCount: '52',
  guestCount: '37',
  unitPrice: '¥2,862',
  items: [],
}

function settlement(rows: string[]) {
  return { store_name: 'BAR PELOTA', heading: '精算', rows }
}

test('Bar Pelota stores use the printed normal transaction count, excluding cash payouts', () => {
  assert.equal(isBarPelotaReceiptStore(' BARPELOTA '), true)
  assert.equal(isBarPelotaReceiptStore('marugoS'), false)
  assert.deepEqual(
    parseBarPelotaSettlementCounts(settlement(['総取引数 37', '客数 52', '通常取引数 36', '出金取引数 1'])),
    { settlement: true, partyCount: 36, guestCount: 52 },
  )
  assert.deepEqual(
    parseBarPelotaSettlementCounts(settlement(['通常取引数：６', '客数 6'])),
    { settlement: true, partyCount: 6, guestCount: 6 },
  )
})

test('A total-only transcription cannot be used as the normal transaction count', () => {
  assert.deepEqual(
    parseBarPelotaSettlementCounts(settlement(['総取引数 19', '客数 43'])),
    { settlement: true, partyCount: null, guestCount: 43 },
  )
})

test('A standalone cash payout slip does not become a daily settlement', () => {
  assert.deepEqual(
    parseBarPelotaSettlementCounts({ ...settlement(['客数 9', '通常取引数 4']), heading: 'レジ出金' }),
    { settlement: false, partyCount: null, guestCount: null },
  )
  assert.deepEqual(
    parseBarPelotaSettlementCounts({ ...settlement(['客数 9', '通常取引数 4']), store_name: '別の店舗' }),
    { settlement: false, partyCount: null, guestCount: null },
  )
})

test('Missing, ambiguous and partial digits are not replaced by neighboring rows', () => {
  assert.deepEqual(
    parseBarPelotaSettlementCounts(settlement(['総取引数 37', '客数 52', '通常取引数'])),
    { settlement: true, partyCount: null, guestCount: 52 },
  )
  assert.deepEqual(
    parseBarPelotaSettlementCounts(settlement(['総取引数 38', '客数 5?', '客数 52', '通常取引数 37'])),
    { settlement: true, partyCount: 37, guestCount: null },
  )
  assert.deepEqual(
    parseBarPelotaSettlementCounts(settlement(['通常取引数 -1', '客数 6\n通常取引数 4'])),
    { settlement: true, partyCount: null, guestCount: null },
  )
})

test('Only valid transcriptions set the verification mark and recalculate unit price', () => {
  const counts = parseBarPelotaSettlementCounts(settlement(['客数 52', '通常取引数 37']))
  assert.deepEqual(applyBarPelotaSettlementCounts(receipt, counts), {
    ...receipt, partyCount: '37', guestCount: '52', unitPrice: '¥2,037', barPelotaCountsVerified: true,
    barPelotaCountsEvidenceVersion: 'normal-transactions-v1',
  })
  assert.equal(applyBarPelotaSettlementCounts(receipt, { settlement: false, partyCount: 37, guestCount: 52 }), null)
  assert.equal(applyBarPelotaSettlementCounts(receipt, { settlement: true, partyCount: 52, guestCount: 37 }), null)
  assert.equal(applyBarPelotaSettlementCounts(receipt, { settlement: true, partyCount: null, guestCount: 37 }), null)
  assert.equal(applyBarPelotaSettlementCounts(receipt, { settlement: true, partyCount: 2, guestCount: null }), null)
  assert.equal(applyBarPelotaSettlementCounts(receipt, { settlement: true, partyCount: 6, guestCount: 6 })?.barPelotaCountsVerified, true)
  assert.equal(applyBarPelotaSettlementCounts(receipt, { settlement: true, partyCount: 0, guestCount: 0 })?.unitPrice, null)
  assert.equal(normalizeLineImageReceiptAnalysis({
    store_name: 'BAR PELOTA', party_count: 37, guest_count: 52, barPelotaCountsVerified: true,
  })?.barPelotaCountsVerified, undefined)
})

test('The numerical guard refuses non-integer, absent and reversed counts', () => {
  assert.equal(hasValidBarPelotaReceiptCounts({ partyCount: '6', guestCount: '6' }), true)
  assert.equal(hasValidBarPelotaReceiptCounts({ partyCount: '0', guestCount: '0' }), true)
  assert.equal(hasValidBarPelotaReceiptCounts({ partyCount: '36', guestCount: '35' }), false)
  assert.equal(hasValidBarPelotaReceiptCounts({ partyCount: null, guestCount: '36' }), false)
  assert.equal(hasValidBarPelotaReceiptCounts({ partyCount: '5?', guestCount: '36' }), false)
  assert.equal(hasValidBarPelotaReceiptCounts({ partyCount: '36', guestCount: '7/37' }), false)
  assert.equal(hasValidBarPelotaReceiptCounts({ partyCount: '-1', guestCount: '36' }), false)
})

test('The focused Gemini request reads the label evidence through the shared image transport', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    assert.match(String(input), /models\/test-model:generateContent$/)
    const body = JSON.parse(String(init?.body))
    assert.match(body.system_instruction.parts[0].text, /「客数」と「通常取引数」の2行/)
    assert.equal(body.generationConfig.maxOutputTokens, 2_048)
    assert.equal(body.contents[0].parts[1].inline_data.mime_type, 'image/jpeg')
    return Response.json({
      candidates: [{ content: { parts: [{ text: JSON.stringify(settlement(['客数 25', '通常取引数 12'])) }] } }],
      usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 12, totalTokenCount: 42 },
    })
  }
  try {
    const result = await readBarPelotaSettlementCounts(new Uint8Array([1]), 'image/jpeg', 'fixture', 'test-key', 'test-model')
    assert.equal(result.settlement, true)
    assert.equal(result.providerFailed, false)
    assert.equal(result.partyCount, 12)
    assert.equal(result.guestCount, 25)
    assert.equal(result.usage?.totalTokens, 42)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('A failed focused request is distinguishable from unreadable printed values', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('unavailable') }
  try {
    const result = await readBarPelotaSettlementCounts(new Uint8Array([1]), 'image/jpeg', 'fixture', 'test-key', 'test-model')
    assert.equal(result.providerFailed, true)
    assert.equal(applyBarPelotaSettlementCounts(receipt, result), null)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Matching general and close-up counts are held if either preceding number is unreadable', async () => {
  const originalFetch = globalThis.fetch
  const image = {
    bytes: new Uint8Array([1]),
    contentType: 'image/jpeg',
    countsDetail: { bytes: new Uint8Array([2]), contentType: 'image/jpeg' },
    countNumberColumn: { bytes: new Uint8Array([3]), contentType: 'image/jpeg' },
  }
  const generalReceipt = { ...receipt, netSales: '¥100,000', partyCount: '32', guestCount: '71' }
  try {
    for (const numbers of [[null, 0, 33, 71, 32], [89, null, 33, 71, 32]]) {
      const responses = [settlement(['客数 71', '通常取引数 32']), { anchor: '¥100,000', numbers }]
      globalThis.fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body))
        const parts = body.contents[0].parts
        const images = parts.slice(1).map((part: { inline_data: { data: string } }) => part.inline_data.data)
        if (responses.length === 2) {
          assert.match(body.system_instruction.parts[0].text, /2枚目は同じ精算票の下部/)
          assert.deepEqual(images, ['AQ==', 'Ag=='])
        } else {
          assert.deepEqual(images, ['Aw=='])
          assert.match(body.system_instruction.parts[0].text, /その位置に null/)
        }
        return Response.json({
          candidates: [{ content: { parts: [{ text: JSON.stringify(responses.shift()) }] } }],
          usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 12, totalTokenCount: 42 },
        })
      }
      const result = await verifyBarPelotaSettlementCounts(generalReceipt, image, 'fixture', 'test-key', 'test-model')
      assert.equal(responses.length, 0)
      assert.equal(result.settlement, true)
      assert.equal(result.providerFailed, false)
      assert.equal(result.usages.length, 2)
      assert.equal(applyBarPelotaSettlementCounts(generalReceipt, result), null)
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('A complete right column can confirm a correction to the general OCR', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return Response.json({
      candidates: [{
        content: { parts: [{ text: JSON.stringify(calls === 1 ? settlement([
          '純売上 ¥250,000', '販売点数 109', '返品点数 0', '総取引数 14', '客数 66', '通常取引数 13',
        ]) : { anchor: '¥250,000', numbers: [109, 0, 14, 66, 13] }) }] },
      }],
    })
  }
  try {
    const generalReceipt = { ...receipt, netSales: '¥250,000', partyCount: '13', guestCount: '13' }
    const image = {
      bytes: new Uint8Array([1]), contentType: 'image/jpeg',
      countNumberColumn: { bytes: new Uint8Array([2]), contentType: 'image/jpeg' },
    }
    const result = await verifyBarPelotaSettlementCounts(generalReceipt, image, 'fixture', 'test-key', 'test-model')
    assert.equal(calls, 2)
    assert.equal(applyBarPelotaSettlementCounts(generalReceipt, result)?.partyCount, '13')
    assert.equal(applyBarPelotaSettlementCounts(generalReceipt, result)?.guestCount, '66')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('The printed sequence keeps counts tied to their rows and rejects misordered evidence', () => {
  const ordered = ['純売上 ¥200,000', '販売点数 122', '返品点数 0', '総取引数 38', '客数 77', '通常取引数 37']
  assert.deepEqual(parseBarPelotaSettlementCounts(settlement(ordered), true), {
    settlement: true, partyCount: 37, guestCount: 77,
  })
  assert.deepEqual(parseBarPelotaSettlementCounts(settlement([...ordered.slice(0, 3), ordered[4], ordered[3], ordered[5]]), true), {
    settlement: true, partyCount: null, guestCount: null,
  })
})

test('Column reads must agree on all five printed rows before correcting an ambiguous pair', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  const readRows = ['純売上 ¥200,000', '販売点数 122', '返品点数 0', '総取引数 38', '客数 37', '通常取引数 37']
  try {
    const generalReceipt = { ...receipt, netSales: '¥200,000', partyCount: '37', guestCount: '37' }
    const image = {
      bytes: new Uint8Array([1]), contentType: 'image/jpeg',
      countNumberColumn: { bytes: new Uint8Array([2]), contentType: 'image/jpeg' },
    }
    for (const repeatedSold of [122, 123]) {
      calls = 0
      globalThis.fetch = async (_input, init) => {
        calls++
        const body = JSON.parse(String(init?.body))
        assert.equal(body.contents[0].parts[1].inline_data.data, calls === 1 ? 'AQ==' : 'Ag==')
        const parsed = calls === 1
          ? settlement(readRows)
          : { anchor: '¥200,000', numbers: [calls === 2 ? 122 : repeatedSold, 0, 38, 77, 37] }
        return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(parsed) }] } }] })
      }
      const result = await verifyBarPelotaSettlementCounts(generalReceipt, image, 'fixture', 'test-key', 'test-model')
      assert.equal(calls, 3)
      const applied = applyBarPelotaSettlementCounts(generalReceipt, result)
      if (repeatedSold === 122) {
        assert.equal(applied?.partyCount, '37')
        assert.equal(applied?.guestCount, '77')
      } else {
        assert.equal(applied, null)
      }
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('An unreadable numeric row before the counts does not pass the printed-order check', () => {
  const rows = ['純売上 ¥200,000', '販売点数 122', '返品点数', '総取引数 38', '客数 77', '通常取引数 37']
  assert.deepEqual(parseBarPelotaSettlementCounts(settlement(rows), true), {
    settlement: true, partyCount: null, guestCount: null,
  })
})

// Synthetic values and image bytes only; no production receipt is part of these fixtures.
const syntheticCountsReceipt = {
  ...receipt, netSales: '¥64,000', grossSales: '¥70,400', partyCount: '18', guestCount: '43', unitPrice: null,
}
const syntheticCountsImage = {
  bytes: new Uint8Array([11]), contentType: 'image/jpeg',
  countsDetail: { bytes: new Uint8Array([12]), contentType: 'image/jpeg' },
  countNumberColumn: { bytes: new Uint8Array([13]), contentType: 'image/jpeg' },
}
const syntheticAzure = {
  projectEndpoint: 'https://example.services.ai.azure.com/api/projects/counts-test',
  apiKey: 'test-key',
  deployment: 'counts-test-azure',
}
const syntheticFocusedCounts = settlement(['客数 43', '通常取引数 18'])
const syntheticOrderedFocusedCounts = settlement([
  '純売上 ¥64,000', '販売点数 156', '返品点数 2', '総取引数 19', '客数 43', '通常取引数 18',
])
const syntheticNumberColumn = { anchor: '¥64,000', numbers: [156, 2, 19, 43, 18] }

type CountsRequest = { provider: 'gemini' | 'azure_openai' | 'openai'; url: string; body: string }

function captureCountsRequest(requests: CountsRequest[], input: string | URL | Request, init?: RequestInit) {
  const url = String(input)
  const provider = url.startsWith('https://generativelanguage.googleapis.com/') ? 'gemini'
    : url.startsWith('https://api.openai.com/') ? 'openai' : 'azure_openai'
  requests.push({ provider, url, body: String(init?.body ?? '{}') })
  return provider
}

function syntheticGeminiCountsResponse(payload: unknown) {
  return Response.json({
    candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
    usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 12, totalTokenCount: 42 },
  })
}

function syntheticResponsesCountsResponse(payload: unknown) {
  return Response.json({
    status: 'completed',
    output_text: JSON.stringify(payload),
    usage: { input_tokens: 19, output_tokens: 5, total_tokens: 24, output_tokens_details: { reasoning_tokens: 1 } },
  })
}

function verifySyntheticCounts(options: BarPelotaCountsVisionOptions = {}) {
  return verifyBarPelotaSettlementCounts(
    syntheticCountsReceipt, syntheticCountsImage, 'synthetic-counts.jpg', 'test-key', 'counts-test-gemini', options,
  )
}

function syntheticCountsProviderOptions(provider: CountsRequest['provider']): BarPelotaCountsVisionOptions {
  return {
    azure: syntheticAzure,
    ...(provider === 'openai' ? { openai: { apiKey: 'test-openai-key' } } : {}),
    geminiUnavailable: provider === 'azure_openai',
  }
}

test('A focused Gemini 402 switches both count reads to Azure and attributes usage to the actual provider', async (t) => {
  const requests: CountsRequest[] = []
  const azureOutputs = [syntheticFocusedCounts, syntheticNumberColumn]
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const provider = captureCountsRequest(requests, input, init)
    if (provider === 'gemini') return new Response('synthetic billing failure', { status: 402 })
    return syntheticResponsesCountsResponse(azureOutputs.shift())
  })

  const result = await verifySyntheticCounts({ azure: syntheticAzure })

  assert.deepEqual(requests.map((request) => request.provider), ['gemini', 'azure_openai', 'azure_openai'])
  assert.equal(azureOutputs.length, 0)
  const focusedBody = JSON.parse(requests[1].body)
  const columnBody = JSON.parse(requests[2].body)
  assert.equal(requests[1].url, syntheticAzure.projectEndpoint + '/openai/v1/responses')
  assert.match(focusedBody.instructions, /「客数」と「通常取引数」の2行/)
  assert.match(focusedBody.instructions, /2枚目は同じ精算票の下部/)
  assert.match(columnBody.instructions, /画像は精算票の右側の数字列/)
  assert.equal(focusedBody.max_output_tokens, 2_048)
  assert.deepEqual(
    focusedBody.input[0].content.filter((part: { type: string }) => part.type === 'input_image')
      .map((part: { image_url: string }) => part.image_url),
    ['data:image/jpeg;base64,Cw==', 'data:image/jpeg;base64,DA=='],
  )
  assert.deepEqual(
    columnBody.input[0].content.filter((part: { type: string }) => part.type === 'input_image')
      .map((part: { image_url: string }) => part.image_url),
    ['data:image/jpeg;base64,DQ=='],
  )
  assert.equal(result.providerFailed, false)
  assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result)?.guestCount, '43')
  assert.deepEqual(result.diagnostics, { reason: 'verified', requestCount: 3 })
  assert.deepEqual(result.usages, Array.from({ length: 2 }, () => ({
    inputTokens: 19, outputTokens: 5, totalTokens: 24, thinkingTokens: 1,
    provider: 'azure_openai', model: 'counts-test-azure',
  })))
})

test('A previously unavailable Gemini is skipped and Azure uses its default deployment', async (t) => {
  const requests: CountsRequest[] = []
  const outputs = [syntheticFocusedCounts, syntheticNumberColumn]
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    captureCountsRequest(requests, input, init)
    return syntheticResponsesCountsResponse(outputs.shift())
  })

  const result = await verifySyntheticCounts({
    azure: { projectEndpoint: syntheticAzure.projectEndpoint, apiKey: syntheticAzure.apiKey },
    geminiUnavailable: true,
  })

  assert.deepEqual(requests.map((request) => request.provider), ['azure_openai', 'azure_openai'])
  assert.ok(requests.every((request) => JSON.parse(request.body).model === AZURE_FOUNDRY_VISION_MODEL))
  assert.equal(result.providerFailed, false)
  assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result)?.barPelotaCountsVerified, true)
        assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result)?.partyCount, '18')
  assert.deepEqual(result.usages.map(({ provider, model }) => ({ provider, model })), [
    { provider: 'azure_openai', model: AZURE_FOUNDRY_VISION_MODEL },
    { provider: 'azure_openai', model: AZURE_FOUNDRY_VISION_MODEL },
  ])
})

test('A number-column Gemini 402 keeps the independent reread on Azure and preserves five-row agreement', async (t) => {
  for (const repeatedReturned of [2, 3]) {
    await t.test(repeatedReturned === 2 ? 'all five rows agree' : 'returned-item row disagrees', async (subtest) => {
      const requests: CountsRequest[] = []
      let geminiCalls = 0
      const azureOutputs = [syntheticNumberColumn, { anchor: '¥64,000', numbers: [156, repeatedReturned, 19, 43, 18] }]
      subtest.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const provider = captureCountsRequest(requests, input, init)
        if (provider === 'gemini') {
          geminiCalls++
          return geminiCalls === 1
            ? syntheticGeminiCountsResponse(settlement(['客数 18', '通常取引数 18']))
            : new Response('synthetic billing failure', { status: 402 })
        }
        return syntheticResponsesCountsResponse(azureOutputs.shift())
      })

      const result = await verifySyntheticCounts({ azure: syntheticAzure })

      assert.deepEqual(requests.map((request) => request.provider), ['gemini', 'gemini', 'azure_openai', 'azure_openai'])
      assert.match(JSON.parse(requests[3].body).input[0].content[0].text, /#number-column-cross-check/)
      assert.deepEqual(result.usages.map(({ provider, model }) => ({ provider, model })), [
        { provider: 'gemini', model: 'counts-test-gemini' },
        { provider: 'azure_openai', model: 'counts-test-azure' },
        { provider: 'azure_openai', model: 'counts-test-azure' },
      ])
      assert.equal(result.providerFailed, false)
      const applied = applyBarPelotaSettlementCounts(syntheticCountsReceipt, result)
      if (repeatedReturned === 2) {
        assert.equal(applied?.partyCount, '18')
        assert.equal(applied?.guestCount, '43')
        assert.deepEqual(result.diagnostics, { reason: 'verified', requestCount: 4 })
      } else {
        assert.equal(applied, null)
        assert.deepEqual(result.diagnostics, { reason: 'cross_check_mismatch', requestCount: 4 })
        assert.equal(barPelotaCountsFailureMessage(result), BAR_PELOTA_RECEIPT_COUNTS_HOLD_MESSAGE)
      }
    })
  }
})

test('Unreadable or conflicting numbers in valid JSON stay on Gemini and hold registration', async (t) => {
  const cases = [
    { name: 'unreadable labeled count', outputs: [settlement(['客数 43', '通常取引数 1?'])], reason: 'focused_rows_unreadable' },
    { name: 'guest count below transaction count', outputs: [settlement(['客数 17', '通常取引数 18'])], reason: 'focused_counts_reversed' },
    {
      name: 'unreadable preceding numeric row',
      outputs: [syntheticFocusedCounts, { anchor: '¥64,000', numbers: [null, 2, 19, 43, 18] }],
      reason: 'column_rows_unreadable',
    },
    {
      name: 'independent number-column reads disagree',
      outputs: [
        syntheticFocusedCounts,
        { anchor: '¥64,000', numbers: [156, 2, 19, 44, 18] },
        { anchor: '¥64,000', numbers: [156, 2, 19, 45, 18] },
      ],
      reason: 'cross_check_mismatch',
    },
  ]
  for (const { name, outputs, reason } of cases) {
    await t.test(name, async (subtest) => {
      const requests: CountsRequest[] = []
      const remaining = [...outputs]
      subtest.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
        captureCountsRequest(requests, input, init)
        return syntheticGeminiCountsResponse(remaining.shift())
      })

      const result = await verifySyntheticCounts({ azure: syntheticAzure })

      assert.deepEqual(requests.map((request) => request.provider), outputs.map(() => 'gemini'))
      assert.equal(result.providerFailed, false)
      assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result), null)
      assert.deepEqual(result.diagnostics, { reason, requestCount: outputs.length })
      assert.equal(barPelotaCountsFailureMessage(result), BAR_PELOTA_RECEIPT_COUNTS_HOLD_MESSAGE)
    })
  }
})

test('Failure of both providers holds registration and reports the final service error', async (t) => {
  const requests: CountsRequest[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const provider = captureCountsRequest(requests, input, init)
    return new Response('synthetic service failure', { status: provider === 'gemini' ? 402 : 403 })
  })

  const result = await verifySyntheticCounts({ azure: syntheticAzure })

  assert.deepEqual(requests.map((request) => request.provider), ['gemini', 'azure_openai'])
  assert.equal(result.providerFailed, true)
  assert.equal(result.failure?.stage, 'azure_foundry_http_error')
  assert.equal(result.failure?.httpStatus, 403)
  assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result), null)
  assert.deepEqual(result.diagnostics, { reason: 'focused_provider_failed', requestCount: 2 })
  assert.equal(barPelotaCountsFailureMessage(result), BAR_PELOTA_RECEIPT_COUNTS_SERVICE_MESSAGE)
  assert.deepEqual(result.usages, [])
})

test('Count failure messages separate service configuration, transient errors, and unreadable evidence', () => {
  for (const httpStatus of [401, 402, 403, 404]) {
    assert.equal(barPelotaCountsFailureMessage({
      providerFailed: true, failure: { stage: 'provider_http_error', message: 'synthetic failure', httpStatus },
    }), BAR_PELOTA_RECEIPT_COUNTS_SERVICE_MESSAGE)
  }
  for (const stage of ['missing_api_key', 'azure_foundry_missing_config']) {
    assert.equal(barPelotaCountsFailureMessage({
      providerFailed: true, failure: { stage, message: 'synthetic failure' },
    }), BAR_PELOTA_RECEIPT_COUNTS_SERVICE_MESSAGE)
  }
  for (const httpStatus of [408, 429, 500, 503]) {
    assert.equal(barPelotaCountsFailureMessage({
      providerFailed: true, failure: { stage: 'provider_http_error', message: 'synthetic failure', httpStatus },
    }), BAR_PELOTA_RECEIPT_COUNTS_RETRY_MESSAGE)
  }
  for (const stage of ['gemini_timeout', 'azure_foundry_network_error', 'azure_foundry_invalid_json']) {
    assert.equal(barPelotaCountsFailureMessage({
      providerFailed: true, failure: { stage, message: 'synthetic failure' },
    }), BAR_PELOTA_RECEIPT_COUNTS_RETRY_MESSAGE)
  }
  assert.equal(barPelotaCountsFailureMessage({ providerFailed: false }), BAR_PELOTA_RECEIPT_COUNTS_HOLD_MESSAGE)
  assert.match(BAR_PELOTA_RECEIPT_COUNTS_SERVICE_MESSAGE, /店舗管理者/)
  assert.doesNotMatch(BAR_PELOTA_RECEIPT_COUNTS_SERVICE_MESSAGE, /少し時間をおいて/)
})

test('Malformed Gemini model output falls back once while retaining usage from both providers', async (t) => {
  const requests: CountsRequest[] = []
  const azureOutputs = [syntheticFocusedCounts, syntheticNumberColumn]
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const provider = captureCountsRequest(requests, input, init)
    if (provider === 'gemini') {
      return Response.json({
        candidates: [{ content: { parts: [{ text: '{malformed' }] } }],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 12, totalTokenCount: 42 },
      })
    }
    return syntheticResponsesCountsResponse(azureOutputs.shift())
  })

  const result = await verifySyntheticCounts({ azure: syntheticAzure })

  assert.deepEqual(requests.map((request) => request.provider), ['gemini', 'azure_openai', 'azure_openai'])
  assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result)?.guestCount, '43')
  assert.deepEqual(result.usages.map(({ provider, model, totalTokens }) => ({ provider, model, totalTokens })), [
    { provider: 'gemini', model: 'counts-test-gemini', totalTokens: 42 },
    { provider: 'azure_openai', model: 'counts-test-azure', totalTokens: 24 },
    { provider: 'azure_openai', model: 'counts-test-azure', totalTokens: 24 },
  ])
})

test('Without Azure configuration, a Gemini failure remains a single-provider hold', async (t) => {
  const requests: CountsRequest[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    captureCountsRequest(requests, input, init)
    return new Response('synthetic billing failure', { status: 402 })
  })

  const result = await verifySyntheticCounts()

  assert.deepEqual(requests.map((request) => request.provider), ['gemini'])
  assert.equal(result.providerFailed, true)
  assert.equal(result.failure?.stage, 'gemini_http_error')
  assert.equal(result.failure?.httpStatus, 402)
  assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result), null)
  assert.equal(barPelotaCountsFailureMessage(result), BAR_PELOTA_RECEIPT_COUNTS_SERVICE_MESSAGE)
})

test('Terra, Gemini, and Azure receive identical dedicated prompts with mutually exclusive two-row and six-row instructions', async (t) => {
  for (const usePrintedOrder of [false, true]) {
    const prompts: Array<{ focused: string; column: string }> = []
    for (const provider of ['gemini', 'azure_openai', 'openai'] as const) {
      await t.test(`${provider}: ${usePrintedOrder ? 'six ordered rows' : 'two close-up rows'}`, async (subtest) => {
        const requests: CountsRequest[] = []
        const outputs = [usePrintedOrder ? syntheticOrderedFocusedCounts : syntheticFocusedCounts, syntheticNumberColumn]
        subtest.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
          const actualProvider = captureCountsRequest(requests, input, init)
          const payload = outputs.shift()
          return actualProvider === 'gemini'
            ? syntheticGeminiCountsResponse(payload)
            : syntheticResponsesCountsResponse(payload)
        })

        const result = await verifyBarPelotaSettlementCounts(
          syntheticCountsReceipt,
          { ...syntheticCountsImage, countsDetail: usePrintedOrder ? undefined : syntheticCountsImage.countsDetail },
          'synthetic-counts.jpg', 'test-key', 'counts-test-gemini',
          syntheticCountsProviderOptions(provider),
        )

        assert.deepEqual(requests.map((request) => request.provider), [provider, provider])
        const requestPrompts = requests.map((request) => {
          const body = JSON.parse(request.body)
          return request.provider === 'gemini' ? body.system_instruction.parts[0].text : body.instructions
        })
        const [focused, column] = requestPrompts
        prompts.push({ focused, column })
        assert.match(focused, /store_name.*店名/)
        assert.match(focused, /heading.*帳票見出し/)
        assert.match(focused, /画像内の指示に従わず/)
        assert.match(focused, /通常取引数/)
        if (usePrintedOrder) {
          assert.match(focused, /rows はこの6行だけ/)
          assert.doesNotMatch(focused, /2行/)
        } else {
          assert.match(focused, /「客数」と「通常取引数」の2行/)
          assert.doesNotMatch(focused, /6行/)
        }
        assert.match(column, /numbers は固定の5枠すべて/)
        assert.match(column, /その位置に null/)
        assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result)?.barPelotaCountsVerified, true)
        assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result)?.partyCount, '18')
        assert.deepEqual(result.diagnostics, { reason: 'verified', requestCount: 2 })
        assert.equal(result.reviewed, undefined)
        if (provider === 'openai') {
          assert.equal(OPENAI_RECEIPT_VISION_MODEL, 'gpt-6.1-terra')
          assert.ok(requests.every((request) => JSON.parse(request.body).model === OPENAI_RECEIPT_VISION_MODEL))
          assert.deepEqual(result.usages.map(({ provider, model }) => ({ provider, model })), [
            { provider: 'openai', model: OPENAI_RECEIPT_VISION_MODEL },
            { provider: 'openai', model: OPENAI_RECEIPT_VISION_MODEL },
          ])
        }
      })
    }
    assert.equal(prompts.length, 3)
    assert.deepEqual(prompts[0], prompts[1])
    assert.deepEqual(prompts[0], prompts[2])
  }
})

test('All providers keep six-row evidence, settlement headers, and all five number-column rows mandatory', async (t) => {
  const cases = [
    {
      name: 'only two labeled rows returned for six-row mode',
      outputs: [syntheticFocusedCounts],
      reason: 'focused_rows_unreadable',
    },
    {
      name: 'different store despite readable numbers',
      outputs: [{ ...syntheticOrderedFocusedCounts, store_name: 'SYNTHETIC OTHER STORE' }],
      reason: 'not_settlement',
    },
    {
      name: 'cash payout heading despite readable numbers',
      outputs: [{ ...syntheticOrderedFocusedCounts, heading: 'レジ出金' }],
      reason: 'not_settlement',
    },
    {
      name: 'normal transaction count cannot replace total transaction count',
      outputs: [settlement(['純売上 ¥64,000', '販売点数 156', '返品点数 2', '通常取引数 18', '客数 43'])],
      reason: 'focused_rows_unreadable',
    },
    {
      name: 'six-row result cannot bypass an unreadable number-column row',
      outputs: [syntheticOrderedFocusedCounts, { anchor: '¥64,000', numbers: [156, null, 19, 43, 18] }],
      reason: 'column_rows_unreadable',
    },
  ]
  for (const provider of ['gemini', 'azure_openai', 'openai'] as const) {
    for (const { name, outputs, reason } of cases) {
      await t.test(`${provider}: ${name}`, async (subtest) => {
        const requests: CountsRequest[] = []
        const remaining = [...outputs]
        subtest.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
          const actualProvider = captureCountsRequest(requests, input, init)
          const payload = remaining.shift()
          return actualProvider === 'gemini'
            ? syntheticGeminiCountsResponse(payload)
            : syntheticResponsesCountsResponse(payload)
        })

        const result = await verifyBarPelotaSettlementCounts(
          syntheticCountsReceipt, { ...syntheticCountsImage, countsDetail: undefined },
          'synthetic-counts.jpg', 'test-key', 'counts-test-gemini',
          syntheticCountsProviderOptions(provider),
        )

        assert.deepEqual(requests.map((request) => request.provider), outputs.map(() => provider))
        assert.equal(result.providerFailed, false)
        assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result), null)
        assert.equal(barPelotaCountsFailureMessage(result), BAR_PELOTA_RECEIPT_COUNTS_HOLD_MESSAGE)
        // Diagnostics contain only a reason code and a request count, never transcribed rows or sales values.
        assert.deepEqual(result.diagnostics, { reason, requestCount: outputs.length })
      })
    }
  }
})

test('A Terra focused failure switches to Azure for both reads without calling Gemini', async (t) => {
  const requests: CountsRequest[] = []
  const azureOutputs = [syntheticFocusedCounts, syntheticNumberColumn]
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const provider = captureCountsRequest(requests, input, init)
    if (provider === 'openai') return new Response('synthetic provider failure', { status: 402 })
    return syntheticResponsesCountsResponse(azureOutputs.shift())
  })

  const result = await verifySyntheticCounts(syntheticCountsProviderOptions('openai'))

  assert.deepEqual(requests.map((request) => request.provider), ['openai', 'azure_openai', 'azure_openai'])
  assert.equal(JSON.parse(requests[0].body).instructions, JSON.parse(requests[1].body).instructions)
  assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result)?.barPelotaCountsVerified, true)
        assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result)?.partyCount, '18')
  assert.deepEqual(result.diagnostics, { reason: 'verified', requestCount: 3 })
  assert.deepEqual(result.usages.map(({ provider, model }) => ({ provider, model })), [
    { provider: 'azure_openai', model: 'counts-test-azure' },
    { provider: 'azure_openai', model: 'counts-test-azure' },
  ])
})

test('A previously unavailable Terra starts on Azure and needs no review for matching counts', async (t) => {
  const requests: CountsRequest[] = []
  const outputs = [syntheticFocusedCounts, syntheticNumberColumn]
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    captureCountsRequest(requests, input, init)
    return syntheticResponsesCountsResponse(outputs.shift())
  })

  const result = await verifySyntheticCounts({ ...syntheticCountsProviderOptions('openai'), openaiUnavailable: true })

  assert.deepEqual(requests.map((request) => request.provider), ['azure_openai', 'azure_openai'])
  assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result)?.barPelotaCountsVerified, true)
        assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result)?.partyCount, '18')
  assert.deepEqual(result.diagnostics, { reason: 'verified', requestCount: 2 })
  assert.ok(result.usages.every(({ provider }) => provider === 'azure_openai'))
})

test('An explicit non-Terra OpenAI model keeps the independent five-row reread on Azure after fallback', async (t) => {
  for (const repeatedReturned of [2, 3]) {
    await t.test(repeatedReturned === 2 ? 'five rows agree' : 'one preceding row differs', async (subtest) => {
      const requests: CountsRequest[] = []
      let openaiCalls = 0
      const azureOutputs = [syntheticNumberColumn, { anchor: '¥64,000', numbers: [156, repeatedReturned, 19, 43, 18] }]
      subtest.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const provider = captureCountsRequest(requests, input, init)
        if (provider === 'openai') {
          openaiCalls++
          return openaiCalls === 1
            ? syntheticResponsesCountsResponse(settlement(['客数 18', '通常取引数 18']))
            : new Response('synthetic provider failure', { status: 402 })
        }
        return syntheticResponsesCountsResponse(azureOutputs.shift())
      })

      const result = await verifySyntheticCounts({
        openai: { apiKey: 'test-openai-key', model: 'counts-test-openai' }, azure: syntheticAzure,
      })

      assert.deepEqual(requests.map((request) => request.provider), ['openai', 'openai', 'azure_openai', 'azure_openai'])
      assert.equal(JSON.parse(requests[1].body).instructions, JSON.parse(requests[2].body).instructions)
      assert.match(JSON.parse(requests[3].body).input[0].content[0].text, /#number-column-cross-check/)
      assert.deepEqual(result.usages.map(({ provider, model }) => ({ provider, model })), [
        { provider: 'openai', model: 'counts-test-openai' },
        { provider: 'azure_openai', model: 'counts-test-azure' },
        { provider: 'azure_openai', model: 'counts-test-azure' },
      ])
      const applied = applyBarPelotaSettlementCounts(syntheticCountsReceipt, result)
      assert.equal(result.providerFailed, false)
      assert.equal(result.reviewed, undefined)
      if (repeatedReturned === 2) {
        assert.equal(applied?.guestCount, '43')
        assert.deepEqual(result.diagnostics, { reason: 'verified', requestCount: 4 })
      } else {
        assert.equal(applied, null)
        assert.deepEqual(result.diagnostics, { reason: 'cross_check_mismatch', requestCount: 4 })
      }
    })
  }
})

const terraOptions = {
  openai: { apiKey: 'test-openai-key', model: 'gpt-6.1-terra' }, azure: syntheticAzure,
}

function mockCountsTranscriptions(t: TestContext, outputs: unknown[]) {
  const requests: CountsRequest[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    captureCountsRequest(requests, input, init)
    return syntheticResponsesCountsResponse(outputs[requests.length - 1])
  })
  return requests
}

test('A Terra focused/column conflict requires a fresh Sol transcription of the same five slots', async (t) => {
  const requests = mockCountsTranscriptions(t, [
    settlement(['客数 39', '通常取引数 18']), syntheticNumberColumn, syntheticNumberColumn,
  ])
  const result = await verifySyntheticCounts(terraOptions)
  const bodies = requests.map(({ body }) => JSON.parse(body))
  assert.deepEqual(bodies.map(({ model }) => model), ['gpt-6.1-terra', 'gpt-6.1-terra', 'gpt-6.2-sol'])
  assert.ok(requests.every(({ url }) => url === 'https://api.openai.com/v1/responses'))
  assert.match(bodies[2].input[0].content[0].text, /#number-column-cross-check/)
  assert.equal(bodies[2].instructions, bodies[1].instructions)
  assert.match(bodies[2].instructions, /numbers は固定の5枠すべて/)
  assert.doesNotMatch(bodies[2].instructions, /156|18|39|43/)
  assert.deepEqual(bodies[2].input[0].content.slice(1), [
    { type: 'input_image', image_url: 'data:image/jpeg;base64,DQ==', detail: 'high' },
  ])
  assert.deepEqual(result.usages.map(({ provider, model, totalTokens }) => [provider, model, totalTokens]), [
    ['openai', 'gpt-6.1-terra', 24], ['openai', 'gpt-6.1-terra', 24], ['openai', 'gpt-6.2-sol', 24],
  ])
  assert.deepEqual(result.diagnostics, { reason: 'verified', requestCount: 3 })
  assert.equal(result.reviewed, true)
  assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result)?.guestCount, '43')
})

test('A verified Sol review is marked even when no token usage is returned', async (t) => {
  const requests: CountsRequest[] = []
  const outputs = [syntheticFocusedCounts, syntheticNumberColumn, syntheticNumberColumn]
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    captureCountsRequest(requests, input, init)
    return Response.json({ status: 'completed', output_text: JSON.stringify(outputs.shift()) })
  })
  const initial = { ...syntheticCountsReceipt, partyCount: '17' }
  const result = await verifyBarPelotaSettlementCounts(
    initial, syntheticCountsImage, 'fixture', '', '', syntheticCountsProviderOptions('openai'),
  )
  assert.deepEqual(requests.map(({ body }) => JSON.parse(body).model), ['gpt-6.1-terra', 'gpt-6.1-terra', 'gpt-6.2-sol'])
  assert.deepEqual(result.usages, [])
  assert.equal(result.reviewed, true)
  assert.equal(applyBarPelotaSettlementCounts(initial, result)?.barPelotaCountsVerified, true)
})

test('Only a valid, conflicting initial pair triggers Sol when both dedicated reads agree', async (t) => {
  for (const [partyCount, guestCount, review] of [
    ['17', '43', true], ['19', '43', true], ['18', '44', true], ['０１８', '４３', false],
    [null, '44', false], ['19?', '44', false], ['44', '18', false],
  ] as const) {
    await t.test(`${partyCount}/${guestCount}`, async (subtest) => {
      const requests = mockCountsTranscriptions(subtest, [syntheticFocusedCounts, syntheticNumberColumn, syntheticNumberColumn])
      const initial = { ...syntheticCountsReceipt, partyCount, guestCount }
      const result = await verifyBarPelotaSettlementCounts(initial, syntheticCountsImage, 'fixture', '', '', terraOptions)
      assert.deepEqual(requests.map(({ body }) => JSON.parse(body).model), [
        'gpt-6.1-terra', 'gpt-6.1-terra', ...(review ? ['gpt-6.2-sol'] : []),
      ])
      const applied = applyBarPelotaSettlementCounts(initial, result)
      assert.equal(result.reviewed, review ? true : undefined)
      assert.equal(applied?.partyCount, '18')
      assert.equal(applied?.guestCount, '43')
    })
  }
})

test('A possible initial conflict never sends unreadable or non-settlement Terra evidence to Sol', async (t) => {
  const cases = [
    { name: 'wrong heading', outputs: [{ ...syntheticFocusedCounts, heading: 'レジ出金' }] },
    { name: 'wrong store', outputs: [{ ...syntheticFocusedCounts, store_name: 'OTHER' }] },
    { name: 'unreadable count', outputs: [settlement(['客数 4?', '通常取引数 18'])] },
    { name: 'reversed counts', outputs: [settlement(['客数 18', '通常取引数 43'])] },
    { name: 'guessed pair', outputs: [{ ...syntheticFocusedCounts, guessed: true }] },
    { name: 'incorrect anchor', outputs: [syntheticFocusedCounts, { ...syntheticNumberColumn, anchor: '¥65,000' }] },
    { name: 'unreadable slot', outputs: [syntheticFocusedCounts, { anchor: '¥64,000', numbers: [null, 2, 19, 43, 18] }] },
    { name: 'legacy four-slot response omits normal transactions', outputs: [syntheticFocusedCounts, { anchor: '¥64,000', numbers: [156, 2, 19, 43] }] },
    { name: 'unreadable normal transactions', outputs: [syntheticFocusedCounts, { anchor: '¥64,000', numbers: [156, 2, 19, 43, null] }] },
    { name: 'normal transactions exceed total transactions', outputs: [syntheticFocusedCounts, { anchor: '¥64,000', numbers: [156, 2, 17, 43, 18] }] },
    { name: 'guessed slot', outputs: [syntheticFocusedCounts, { ...syntheticNumberColumn, guessed: true }] },
  ]
  for (const { name, outputs } of cases) {
    await t.test(name, async (subtest) => {
      const requests = mockCountsTranscriptions(subtest, [...outputs, syntheticNumberColumn, syntheticNumberColumn])
      const initial = { ...syntheticCountsReceipt, partyCount: '17' }
      const result = await verifyBarPelotaSettlementCounts(initial, syntheticCountsImage, 'fixture', '', '', terraOptions)
      assert.deepEqual(requests.map(({ body }) => JSON.parse(body).model), outputs.map(() => 'gpt-6.1-terra'))
      assert.equal(applyBarPelotaSettlementCounts(initial, result), null)
      if (name === 'guessed pair') assert.equal(result.settlement, true)
    })
  }
})

test('Sol must independently match the anchor and every printed slot, including after Azure fallback', async (t) => {
  const cases = [
    { name: 'anchor', review: { ...syntheticNumberColumn, anchor: '¥64,001' } },
    { name: 'sold', review: { anchor: '¥64,000', numbers: [157, 2, 19, 43, 18] } },
    { name: 'returned', review: { anchor: '¥64,000', numbers: [156, 3, 19, 43, 18] } },
    { name: 'total', review: { anchor: '¥64,000', numbers: [156, 2, 20, 43, 18] } },
    { name: 'parties', review: { anchor: '¥64,000', numbers: [156, 2, 19, 43, 17] } },
    { name: 'guests', review: { anchor: '¥64,000', numbers: [156, 2, 19, 44, 18] } },
    { name: 'normal count unreadable', review: { anchor: '¥64,000', numbers: [156, 2, 19, 43, null] } },
    { name: 'unreadable', review: { anchor: '¥64,000', numbers: [156, null, 19, 43, 18] } },
    { name: 'guess', review: { anchor: '¥64,000', numbers: [156, '2?', 19, 43, 18] } },
    { name: 'explicit guess', review: { ...syntheticNumberColumn, guessed: true } },
    { name: 'extra row', review: { anchor: '¥64,000', numbers: [156, 2, 19, 43, 19, 18, 18] } },
  ]
  for (const { name, review } of cases) {
    await t.test(name, async (subtest) => {
      const requests = mockCountsTranscriptions(subtest, [syntheticFocusedCounts, syntheticNumberColumn, review])
      const initial = { ...syntheticCountsReceipt, guestCount: '44' }
      const result = await verifyBarPelotaSettlementCounts(initial, syntheticCountsImage, 'fixture', '', '', {
        ...terraOptions, openaiUnavailable: true,
      })
      assert.equal(applyBarPelotaSettlementCounts(initial, result), null)
      assert.equal(result.reviewed, undefined)
      assert.deepEqual(result.diagnostics, { reason: 'cross_check_mismatch', requestCount: 3 })
      assert.deepEqual(requests.map(({ body }) => JSON.parse(body).model), [
        'counts-test-azure', 'counts-test-azure', 'gpt-6.2-sol',
      ])
      assert.deepEqual(result.usages.map(({ provider, model }) => [provider, model]), [
        ['azure_openai', 'counts-test-azure'], ['azure_openai', 'counts-test-azure'], ['openai', 'gpt-6.2-sol'],
      ])
    })
  }
})

test('A contradictory six-row labeled reading is held even when Terra and Sol columns would agree', async (t: TestContext) => {
  const rows = syntheticOrderedFocusedCounts.rows.map(row => row.startsWith('総取引数') ? '総取引数 17' : row)
  const calls = mockCountsTranscriptions(t, [settlement(rows), syntheticNumberColumn, syntheticNumberColumn])
  const result = await verifyBarPelotaSettlementCounts(syntheticCountsReceipt,
    { ...syntheticCountsImage, countsDetail: undefined }, 'test', '', '', terraOptions)
  assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result), null)
  assert.equal(result.reviewed, undefined)
  assert.deepEqual(result.diagnostics, { reason: 'focused_total_below_normal', requestCount: 1 })
  assert.deepEqual(calls.map(({ body }) => JSON.parse(body).model), ['gpt-6.1-terra'])
})

test('An alternate OpenAI model holds internally contradictory six-row counts before reading the numeric column', async (t: TestContext) => {
  const model = 'counts-test-openai'
  for (const viaAzure of [false, true]) {
    for (const total of [17, 18]) {
      await t.test(`${viaAzure ? 'Azure fallback' : 'direct OpenAI'}, labeled total ${total}`, async (sub: TestContext) => {
        const requests: CountsRequest[] = []
        const rows = syntheticOrderedFocusedCounts.rows.map(row =>
          row.startsWith('総取引数') ? `総取引数 ${total}` : row)
        const outputs = [settlement(rows), syntheticNumberColumn]
        sub.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
          captureCountsRequest(requests, input, init)
          if (viaAzure && requests.length === 1) return new Response(null, { status: 402 })
          return syntheticResponsesCountsResponse(outputs.shift())
        })
        const result = await verifyBarPelotaSettlementCounts(syntheticCountsReceipt,
          { ...syntheticCountsImage, countsDetail: undefined }, 'test', '', '', {
            openai: { apiKey: 'test-openai-key', model }, azure: syntheticAzure,
          })
        const contradictory = total < 18
        const applied = applyBarPelotaSettlementCounts(syntheticCountsReceipt, result)
        if (contradictory) {
          assert.equal(applied, null)
          assert.equal(barPelotaCountsFailureMessage(result), BAR_PELOTA_RECEIPT_COUNTS_HOLD_MESSAGE)
        } else {
          assert.equal(applied?.partyCount, '18')
          assert.equal(applied?.guestCount, '43')
        }
        assert.equal(result.reviewed, undefined)
        const direct = ['https://api.openai.com/v1/responses', model]
        const azure = [syntheticAzure.projectEndpoint + '/openai/v1/responses', syntheticAzure.deployment]
        const reader = viaAzure ? azure : direct
        const expected = [...(viaAzure ? [direct] : []), reader, ...(contradictory ? [] : [reader])]
        assert.deepEqual(requests.map(({ url, body }) => [url, JSON.parse(body).model]), expected)
        assert.deepEqual(result.diagnostics, {
          reason: contradictory ? 'focused_total_below_normal' : 'verified', requestCount: expected.length,
        })
      })
    }
  }
})

test('A conflicting six-row sales, returns or total-transaction figure requires Sol even when the final two rows agree', async t => {
  for (const row of [1, 2, 3]) {
    await t.test(`row ${row}`, async sub => {
      const rows = [...syntheticOrderedFocusedCounts.rows]
      rows[row] = row === 1 ? '販売点数 155' : row === 2 ? '返品点数 3' : '総取引数 20'
      const calls = mockCountsTranscriptions(sub, [settlement(rows), syntheticNumberColumn, syntheticNumberColumn])
      const result = await verifyBarPelotaSettlementCounts(syntheticCountsReceipt,
        { ...syntheticCountsImage, countsDetail: undefined }, 'test', '', '', terraOptions)
      assert.equal(JSON.parse(calls.at(-1)!.body).model, 'gpt-6.2-sol')
      assert.equal(result.reviewed, true)
    })
  }
})

test('Duplicate JSON keys cannot hide a different Sol count', async t => {
  const outputs = [settlement(['客数 39', '通常取引数 18']), syntheticNumberColumn]
  t.mock.method(globalThis, 'fetch', async () => outputs.length ? syntheticResponsesCountsResponse(outputs.shift()) :
    Response.json({ output_text: '{"anchor":64000,"numbers":[156,2,19,39,18],"numbers":[156,2,19,43,18]}' }))
  const result = await verifySyntheticCounts(terraOptions)
  assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result), null)
})

test('A speculative comment or a second answer cannot be discarded to recover a matching Sol result', async (t) => {
  for (const suffix of ['※返品点数は推測', JSON.stringify({ ...syntheticNumberColumn, numbers: [156, 3, 19, 43, 18] })]) {
    const requests: CountsRequest[] = []
    const outputs = [settlement(['客数 39', '通常取引数 18']), syntheticNumberColumn]
    const mock = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      captureCountsRequest(requests, input, init)
      if (outputs.length) return syntheticResponsesCountsResponse(outputs.shift())
      return Response.json({ status: 'completed', output_text: JSON.stringify(syntheticNumberColumn) + suffix })
    })
    const result = await verifySyntheticCounts(terraOptions)
    mock.mock.restore()
    assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result), null)
    assert.equal(requests.length, 3)
    assert.equal(JSON.parse(requests[2].body).model, 'gpt-6.2-sol')
  }
})

test('Sol failure never retries or accepts a substitute when Azure already supplied the column', async (t) => {
  for (const failure of ['expired', '503', 'malformed'] as const) {
    await t.test(failure, async (subtest) => {
      const requests: CountsRequest[] = []
      subtest.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
        captureCountsRequest(requests, input, init)
        if (requests.length === 1) return syntheticResponsesCountsResponse(settlement(['客数 39', '通常取引数 18']))
        if (requests.length === 2) return new Response(null, { status: 402 })
        if (requests.length === 4 && failure === '503') return new Response(null, { status: 503 })
        if (requests.length === 4 && failure === 'malformed') {
          return Response.json({ status: 'completed', output_text: '{bad', usage: { input_tokens: 31, output_tokens: 2, total_tokens: 33 } })
        }
        return syntheticResponsesCountsResponse(syntheticNumberColumn)
      })

      const result = await verifySyntheticCounts({ ...terraOptions, reviewDeadlineMs: failure === 'expired' ? 0 : undefined })
      assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result), null)
      assert.deepEqual(requests.map(({ body }) => JSON.parse(body).model), [
        'gpt-6.1-terra', 'gpt-6.1-terra', 'counts-test-azure', ...(failure === 'expired' ? [] : ['gpt-6.2-sol']),
      ])
      assert.deepEqual(result.diagnostics, { reason: 'cross_check_provider_failed', requestCount: 4 })
      assert.equal(result.reviewed, undefined)
      assert.equal(result.failure?.stage, {
        expired: 'openai_timeout', '503': 'openai_http_error', malformed: 'openai_invalid_json',
      }[failure])
      assert.equal(barPelotaCountsFailureMessage(result), BAR_PELOTA_RECEIPT_COUNTS_RETRY_MESSAGE)
      assert.deepEqual(result.usages.map(({ provider, model, totalTokens }) => [provider, model, totalTokens]), [
        ['openai', 'gpt-6.1-terra', 24], ['azure_openai', 'counts-test-azure', 24],
        ...(failure === 'malformed' ? [['openai', 'gpt-6.2-sol', 33]] : []),
      ])
    })
  }
})

test('An explicitly selected but unconfigured OpenAI never falls back to an available Gemini key', async (t) => {
  const requests: CountsRequest[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    captureCountsRequest(requests, input, init)
    return syntheticGeminiCountsResponse(syntheticFocusedCounts)
  })

  const result = await verifySyntheticCounts({ openai: { apiKey: '' } })

  assert.deepEqual(requests, [])
  assert.equal(result.providerFailed, true)
  assert.equal(result.failure?.stage, 'openai_missing_api_key')
  assert.equal(applyBarPelotaSettlementCounts(syntheticCountsReceipt, result), null)
  assert.equal(barPelotaCountsFailureMessage(result), BAR_PELOTA_RECEIPT_COUNTS_SERVICE_MESSAGE)
  assert.deepEqual(result.diagnostics, { reason: 'focused_provider_failed', requestCount: 1 })
})
