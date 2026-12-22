import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { applyBarPelotaSettlementCounts } from '../supabase/functions/_shared/barpelota_receipt.ts'
import { normalizeLineImageReceiptAnalysis, parseCurrencyAmount } from '../supabase/functions/_shared/receipt_parse.ts'
import { reviewSaleBeforeSave, receiptUsageRecorder } from '../supabase/functions/_shared/receipt_sales_gate.ts'
import { requestOpenAIVisionText } from '../supabase/functions/_shared/receipt_vision.ts'

const image = { bytes: new Uint8Array([1]), contentType: 'image/jpeg' }
const sale = (n: number, tax: number, guest = 5) => normalizeLineImageReceiptAnalysis({
  store_name: 'synthetic', date: '2026-12-10', net_sales: String(n), tax_amount: String(tax),
  gross_sales: String(n + n / 10), party_count: '2', guest_count: String(guest),
})!
const options = { ...image, storeKey: 'test', fileName: 'test.jpg', apiKey: 'synthetic', countsAlreadyReviewed: false }

test('generated consistent sales are identity operations, while inferred tax cannot erase an OCR conflict', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ output_text: '{}' }) })
  for (let k = 1; k <= 100; k++) {
    const clean = Object.freeze(sale(k * 100, k * 10, k + 1))
    const ok = await reviewSaleBeforeSave({ ...options, receipt: clean, original: clean })
    assert.equal(ok.receipt, clean)
    assert.equal(ok.reviewed, false)
    assert.equal(calls, k - 1)
    const dirty = Object.freeze(sale(k * 100, k * 20, k + 1))
    assert.equal(parseCurrencyAmount(dirty.taxAmount), k * 10, 'legacy normalizer inferred the tax')
    const merged = { ...dirty, storeName: 'aligned' }
    const held = await reviewSaleBeforeSave({ ...options, receipt: merged, original: dirty })
    assert.equal(held.receipt, null)
    assert.equal(calls, k)
    const once = await reviewSaleBeforeSave({ ...options, receipt: merged, original: dirty, countsAlreadyReviewed: true })
    assert.equal(once.receipt, null)
    assert.equal(calls, k)
  }
})

test('自店売上は税率別内訳・購入明細・併写があっても客数欠落で金額照合を省略しない', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ output_text: '{}' }))
  const base = { ...sale(1000, 100), guestCount: null, unitPrice: null }
  const details = [
    { taxBreakdown: [{ rate: 10, total: '1100', tax: '100' }] },
    { lineItems: [{ name: '商品', price: '1100' }] },
    { subReceipts: [base, base] },
  ]
  let calls = 0
  for (const detail of details) {
    for (const delta of [1, -1, 0]) {
      const original = Object.freeze({ ...base, ...detail, taxAmount: String(100 + delta) })
      const result = await reviewSaleBeforeSave({ ...options, original, receipt: original })
      assert.equal(result.reviewed, delta !== 0, JSON.stringify({ detail, delta }))
      assert.equal(result.receipt, delta === 0 ? original : null)
      if (delta !== 0) calls++
      assert.equal(fetch.mock.callCount(), calls)
    }
  }
  assert.equal(calls, 6)
})

test('補助読取で初回の全角組数・客数が変わると照合し、表記差だけなら照合しない', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    output_text: JSON.stringify({ party_count: '2', guest_count: '5' }),
  }))
  let calls = 0
  for (const [field, value, changed] of [
    ['partyCount', '２組', '3組'], ['partyCount', '　２　組', '３'],
    ['guestCount', '５人', '6人'], ['guestCount', '５ 名', '６名'],
  ] as const) {
    const original = Object.freeze({ ...sale(1000, 100), partyCount: null, guestCount: null, [field]: value })
    const data = { ...options, original, priorCounts: original }
    const same = await reviewSaleBeforeSave({ ...data, receipt: sale(1000, 100) })
    assert.equal(same.reviewed, false)
    assert.ok(same.receipt)
    const receipt = { ...sale(1000, 100), [field]: changed }
    const result = await reviewSaleBeforeSave({ ...data, receipt })
    assert.equal(result.reviewed, true, value)
    assert.equal(result.receipt?.[field], field === 'partyCount' ? '2' : '5')
    assert.equal((await reviewSaleBeforeSave({ ...data, receipt, countsAlreadyReviewed: true })).receipt, null)
    assert.equal(fetch.mock.callCount(), ++calls)
  }
})

test('初回の計算単価だけを補助読取・Sol確定後に更新し、補助値と一致する印字単価も保持', async t => {
  let answer: Record<string, string>
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ output_text: JSON.stringify(answer) }))
  let cases = 0
  for (const gross of [1150, 1100]) {
    for (const finalGuests of [5, 10]) {
      for (const printed of [null, gross / 10, 188]) {
        const original = Object.freeze(normalizeLineImageReceiptAnalysis({
          net_sales: '1000', tax_amount: '100', gross_sales: String(gross), guest_count: '5', unit_price: printed,
        })!)
        const receipt = Object.freeze({ ...original, partyCount: '2', guestCount: '10' })
        answer = { party_count: '2', guest_count: String(finalGuests) }
        if (gross !== 1100) Object.assign(answer, { net_sales: '1000', tax_amount: '100', gross_sales: '1100' })
        const result = await reviewSaleBeforeSave({ ...options, original, priorCounts: original, receipt })
        assert.equal(result.reviewed, true)
        assert.equal(result.receipt?.guestCount, String(finalGuests))
        assert.equal(parseCurrencyAmount(result.receipt!.grossSales), 1100)
        assert.equal(parseCurrencyAmount(result.receipt!.unitPrice), printed ?? (finalGuests === 5 ? 220 : 110),
          JSON.stringify({ gross, finalGuests, printed }))
        assert.equal(fetch.mock.callCount(), ++cases)
      }
    }
  }
  assert.equal(cases, 12)
})

test('Solを要しない補助変更でも旧計算単価を残さず、別単価は維持', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline') })
  for (const unitPrice of [undefined, '¥188']) {
    const original = Object.freeze(normalizeLineImageReceiptAnalysis({
      net_sales: '1000', tax_amount: '100', gross_sales: '1100', guest_count: '5', unit_price: unitPrice,
    })!)
    const receipt = Object.freeze({ ...original, guestCount: '7' })
    const result = await reviewSaleBeforeSave({ ...options, original, receipt })
    assert.equal(result.reviewed, false)
    assert.deepEqual(result.receipt, { ...receipt, unitPrice: unitPrice ?? '¥157' })
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('a corrected gross refreshes unit price; Sol cannot change the Bar Pelota net anchor', async t => {
  let answer = { net_sales: '1000', tax_amount: '100', gross_sales: '1100' }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ output_text: JSON.stringify(answer) }))
  const original = normalizeLineImageReceiptAnalysis({ net_sales: '1000', tax_amount: '100', gross_sales: '1500', party_count: '3', guest_count: '5' })!
  const ok = await reviewSaleBeforeSave({ ...options, receipt: original, original })
  assert.equal(parseCurrencyAmount(ok.receipt!.unitPrice), 220)
  answer = { net_sales: '1400', tax_amount: '100', gross_sales: '1500' }
  const held = await reviewSaleBeforeSave({ ...options, storeKey: 'barpelota', receipt: { ...original, barPelotaCountsVerified: true }, original })
  assert.equal(held.receipt, null)
})

test('OpenAI cache usage is bounded and recorded once without image or response data on both surfaces', async t => {
  let cached = 0
  t.mock.method(globalThis, 'fetch', async () => Response.json({ output_text: '{"ok":true}', usage: {
    input_tokens: 100, output_tokens: 8, input_tokens_details: { cached_tokens: cached },
  } }))
  for (const surface of ['mtalk_image', undefined] as const) {
    const rows: Record<string, unknown>[] = []
    const record = receiptUsageRecorder(async row => { rows.push(row); return { error: null } }, 'test', 'sample', surface)
    await record('openai', 'gpt-6.2-sol', null)
    for (cached of [-1, 0, 5, 99, 100, 101]) {
      const result = await requestOpenAIVisionText(image.bytes, image.contentType, 'example', 'synthetic', 'JSON')
      await record('openai', 'gpt-6.1-terra', result.usage)
    }
    assert.deepEqual(rows.map(r => r.cached_tokens), [0, 0, 5, 99, 100, 100])
    assert.equal(rows[0].surface, surface)
    assert.equal(rows[0].model, 'gpt-6.1-terra')
    assert.equal(rows[0].total_tokens, 108)
    assert.ok(!JSON.stringify(rows).includes('synthetic'))
  }
})

test('通常売上・バルペロタ専用照合ともに9999組・99999人までを通す', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline') })
  const original = sale(1000000, 100000)
  for (const partyCount of [9998, 9999, 10000]) {
    for (const guestCount of [10000, 99998, 99999, 100000]) {
      const valid = partyCount <= 9999 && guestCount <= 99999
      const verified = applyBarPelotaSettlementCounts(original, { settlement: true, partyCount, guestCount })
      assert.equal(verified !== null, valid)
      const current = { ...original, partyCount: String(partyCount), guestCount: String(guestCount) }
      for (const storeKey of ['barpelota', 'test']) {
        const receipt = storeKey === 'barpelota' ? verified ?? { ...current, barPelotaCountsVerified: true as const } : current
        const result = await reviewSaleBeforeSave({ ...options, original, receipt, storeKey })
        assert.equal(result.reviewed, false)
        assert.equal(result.receipt !== null, valid, JSON.stringify({ storeKey, partyCount, guestCount }))
        if (valid) {
          assert.equal(result.receipt?.partyCount, String(partyCount))
          assert.equal(result.receipt?.guestCount, String(guestCount))
        }
      }
    }
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('invalid count strings cannot get past the matched sale gate as missing counts', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ output_text: '{}' }))
  for (const partyCount of ['-1', '1.5', '20261223', '十組', '3名', '１００００', '2組/4組']) {
    const receipt = { ...sale(100, 10), partyCount }
    assert.equal((await reviewSaleBeforeSave({ ...options, original: receipt, receipt })).receipt, null, partyCount)
  }
  assert.equal(fetch.mock.callCount(), 0)
  const valid = { ...sale(100, 10), partyCount: '２組', guestCount: '５名' }
  const ok = await reviewSaleBeforeSave({ ...options, original: valid, receipt: valid })
  assert.equal(ok.receipt?.partyCount, '2組')
  assert.equal(ok.receipt?.guestCount, '5名')
})

test('both image routes gate registration and keep the specialist review budget independent of usage', () => {
  for (const path of ['line-webhook/index.ts', '_shared/chat_store_file_bridge.ts']) {
    const s = readFileSync(new URL('../supabase/functions/' + path, import.meta.url), 'utf8')
    const code = s.slice(s.indexOf('await verifyBarPelotaSettlementCounts('), s.indexOf('await attemptReceiptRegistration('))
    assert.match(code, /await reviewSaleBeforeSave\([\s\S]*countsAlreadyReviewed: settlementCounts\?\.reviewed === true/)
    assert.match(code, /if \(!review\.receipt\)[\s\S]*return [\s\S]*receipt = review\.receipt/)
    assert.match(code, /recordAiUsage\('openai', RECEIPT_REVIEW_MODEL, review\.usage\)/)
  }
})
