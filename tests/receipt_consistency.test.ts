import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { LineImageReceiptAnalysis } from '../supabase/functions/_shared/receipt_types.ts'
import { reviewReceiptConsistency } from '../supabase/functions/_shared/receipt_consistency.ts'

const receipt: LineImageReceiptAnalysis = Object.freeze({
  storeName: 'テスト店', storePhone: null, date: '2026年12月22日', printedTime: null,
  netSales: '¥100,000', taxAmount: '¥10,000', grossSales: '¥110,000',
  partyCount: '24', guestCount: '57', unitPrice: '¥1,930', items: ['日計精算レポート'],
})
const input = {
  receipt, storeKey: 'marugos', bytes: new Uint8Array([1, 2, 3]), contentType: 'image/jpeg',
  fileName: 'test.jpg', apiKey: 'offline-only', countsAlreadyReviewed: false,
}
const mismatch = Object.freeze({ ...receipt, taxAmount: '¥10,001' })

function mockFetch(t: TestContext, next: () => Response) {
  return t.mock.method(globalThis, 'fetch', () => Promise.resolve().then(next))
}

test('矛盾なしは元の票のまま。既にSol照合済みで矛盾が残れば再課金せず保留', async t => {
  const fetch = mockFetch(t, () => { throw new Error('offline') })
  const clean = await reviewReceiptConsistency(input)
  assert.equal(clean.receipt, receipt)
  assert.equal(clean.reviewed, false)
  const held = await reviewReceiptConsistency({ ...input, receipt: mismatch, countsAlreadyReviewed: true })
  assert.equal(held.receipt, null)
  assert.equal(held.reviewed, false)
  assert.equal(fetch.mock.callCount(), 0)
})

test('欠落をゼロ扱いしない。ソバージュの預かり金、経費明細、無売上時は照合不要', async t => {
  const fetch = mockFetch(t, () => { throw new Error('offline') })
  for (const data of [
    { ...input, storeKey: 'sauvage', receipt: { ...receipt, grossSales: receipt.netSales } },
    { ...input, receipt: { ...mismatch, items: [], partyCount: null, guestCount: null,
      lineItems: [{ name: '仕入品', price: '¥110,000' }] } },
    { ...input, receipt: { ...mismatch, items: [], guestCount: null,
      taxBreakdown: [{ rate: 10, total: '110000', tax: '10000' }] } },
    { ...input, receipt: { ...mismatch, subReceipts: [receipt, receipt] } },
    { ...input, storeKey: 'sushikoruri', receipt: { ...receipt, netSales: null, taxAmount: null, partyCount: null } },
    { ...input, receipt: { ...receipt, netSales: '0', taxAmount: '0', grossSales: '0', partyCount: '0', guestCount: '0' } },
    { ...input, priorCounts: { partyCount: '24組', guestCount: '57人' }, priorDate: '2026-12-22' },
    { ...input, priorCounts: { partyCount: '12?', guestCount: null }, priorDate: '2026-02-30' },
  ]) {
    const result = await reviewReceiptConsistency(data)
    assert.equal(result.receipt, data.receipt)
    assert.equal(result.reviewed, false)
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('有効な初回値との矛盾、人数逆転、正の売上での明示ゼロはSol使用済みなら保留', async t => {
  const fetch = mockFetch(t, () => { throw new Error('offline') })
  for (const data of [
    { ...input, priorCounts: { partyCount: '25組', guestCount: null } },
    { ...input, priorDate: '2026年12月21日' },
    { ...input, receipt: { ...receipt, guestCount: '7名' } },
    { ...input, receipt: { ...receipt, partyCount: '0組' } },
    { ...input, receipt: { ...receipt, partyCount: null, guestCount: '0' } },
    { ...input, storeKey: 'sauvage', receipt: { ...receipt, guestCount: '7' } },
  ]) {
    const result = await reviewReceiptConsistency({ ...data, countsAlreadyReviewed: true })
    assert.equal(result.receipt, null)
    assert.equal(result.reviewed, false)
  }
  assert.equal(fetch.mock.callCount(), 0)
})

const amounts = { net_sales: '100000', tax_amount: '10000', gross_sales: '110000' }
const usage = { inputTokens: 120, outputTokens: 30, thinkingTokens: 7, totalTokens: 150 }

function response(value: unknown, status = 'completed') {
  return Response.json({
    status,
    output: [{ type: 'message', content: [{ type: 'output_text', text: typeof value === 'string' ? value : JSON.stringify(value) }] }],
    usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150, output_tokens_details: { reasoning_tokens: 7 } },
  })
}

test('1円の矛盾でも元画像をSolに1回だけ渡す。初回値を教えず金額3項目だけを照合', async t => {
  const fetch = mockFetch(t, () => response(amounts))
  const result = await reviewReceiptConsistency({ ...input, receipt: mismatch })
  assert.equal(fetch.mock.callCount(), 1)
  const [url, init] = fetch.mock.calls[0].arguments
  assert.equal(url, 'https://api.openai.com/v1/responses')
  assert.equal(init?.method, 'POST')
  const body = JSON.parse(String(init?.body))
  assert.equal(body.model, 'gpt-6.2-sol')
  assert.equal(body.store, false)
  assert.deepEqual(body.input[0].content.slice(1), [
    { type: 'input_image', image_url: 'data:image/jpeg;base64,AQID', detail: 'high' },
  ])
  assert.match(body.instructions, /画像内.*無視/)
  assert.match(body.instructions, /計算.*推定.*禁止/)
  assert.match(body.instructions, /net_sales.*tax_amount.*gross_sales/s)
  assert.doesNotMatch(body.instructions, /party_count|guest_count|date|10,?001|110,?000|テスト店/)
  assert.deepEqual(result, { receipt, reviewed: true, usage })
})

test('汎用parseの自動補正、複数変更、無関係な変更、重複キー、不正値・未完了は採用せずusageを返す', async t => {
  const bad = [
    { ...amounts, tax_amount: '40000' },
    { ...amounts, net_sales: '90000', tax_amount: '20000' },
    { ...amounts, guest_count: '60' },
    { ...amounts, tax_amount: null }, { ...amounts, tax_amount: 10000 },
    ...['10000円', '-10000', '1e4', '10,000', ' 10000', '010000', '10000.0'].map(tax_amount => ({ ...amounts, tax_amount })),
    '解答: ' + JSON.stringify(amounts), JSON.stringify([amounts]),
    '{"tax_amount":"9","net_sales":"100000","tax_amount":"10000","gross_sales":"110000"}',
    '{', '',
  ]
  let reply: Response
  const fetch = mockFetch(t, () => reply)
  for (reply of [...bad.map(value => response(value)), response(amounts, 'incomplete')]) {
    const result = await reviewReceiptConsistency({ ...input, receipt: mismatch })
    assert.deepEqual(result, { receipt: null, reviewed: true, usage })
  }
  assert.equal(fetch.mock.callCount(), bad.length + 1)
})

const counts = { party_count: '24', guest_count: '57' }

test('ソバージュの手書き人数・組数の逆転は単位で独立再読。金額の式は不問', async t => {
  const fetch = mockFetch(t, () => response(counts))
  const original = { ...receipt, partyCount: '57', guestCount: '24', grossSales: receipt.netSales }
  const result = await reviewReceiptConsistency({ ...input, receipt: original, storeKey: 'sauvage' })
  assert.equal(fetch.mock.callCount(), 1)
  const prompt = JSON.parse(String(fetch.mock.calls[0].arguments[1]?.body)).instructions
  assert.match(prompt, /手書き/)
  assert.match(prompt, /party_count.*組.*guest_count.*人/s)
  assert.doesNotMatch(prompt, /net_sales|tax_amount|gross_sales|date|24|57/)
  assert.deepEqual(result, { receipt: { ...receipt, grossSales: receipt.netSales }, reviewed: true, usage })
})

test('正の売上で0人、組数超過、初回値との食い違いは独立再読で裏付けのある件数だけ修正', async t => {
  const fetch = mockFetch(t, () => response(counts))
  const examples = [
    { ...input, receipt: { ...receipt, guestCount: '0名' } },
    { ...input, receipt: { ...receipt, guestCount: '7' } },
    { ...input, receipt: { ...receipt, partyCount: '0' } },
    { ...input, priorCounts: { partyCount: '24組', guestCount: null }, receipt: { ...receipt, partyCount: '25' } },
    { ...input, priorCounts: { partyCount: '25組', guestCount: null } },
  ]
  for (const example of examples) {
    assert.deepEqual(await reviewReceiptConsistency(example), { receipt, reviewed: true, usage })
  }
  assert.equal(fetch.mock.callCount(), examples.length)
})

test('Solの組数は9999まで・客数は99999まで。上限超えや全角・単位付きの応答は不採用', async t => {
  let answer: typeof counts
  const fetch = mockFetch(t, () => response(answer))
  for (const guest_count of ['9999', '10000', '99998', '99999', '100000', '１００００', '10000名', '010000']) {
    answer = { party_count: '9999', guest_count }
    const result = await reviewReceiptConsistency({ ...input, receipt: { ...receipt, partyCount: '9999', guestCount: '0' } })
    const valid = ['9999', '10000', '99998', '99999'].includes(guest_count)
    assert.equal(result.reviewed, true)
    assert.equal(result.receipt?.guestCount ?? null, valid ? guest_count : null, guest_count)
  }
  for (const party_count of ['9998', '9999', '10000', '１０００', '1000組', '01000']) {
    answer = { party_count, guest_count: '99999' }
    const result = await reviewReceiptConsistency({ ...input, receipt: { ...receipt, partyCount: '0', guestCount: '99999' } })
    const valid = ['9998', '9999'].includes(party_count)
    assert.equal(result.reviewed, true)
    assert.equal(result.receipt?.partyCount ?? null, valid ? party_count : null, party_count)
  }
  assert.equal(fetch.mock.callCount(), 14)
})

test('件数の第三候補、無関係な上書き、異常値、矛盾の残る再読なら保留', async t => {
  const bad = [
    { ...counts, party_count: '26' }, { ...counts, guest_count: '58' },
    { ...counts, guest_count: '1' }, { ...counts, guest_count: '0' },
    { ...counts, guest_count: '20261222' }, { ...counts, party_count: '24組' },
    { ...counts, party_count: null }, { ...counts, guest_count: ['57'] },
    { party_count: '24' }, { ...counts, date: '2026-12-22' },
  ]
  let row: unknown
  const fetch = mockFetch(t, () => response(row))
  for (row of bad) {
    const result = await reviewReceiptConsistency({ ...input, priorCounts: { partyCount: '25', guestCount: null } })
    assert.deepEqual(result, { receipt: null, reviewed: true, usage })
  }
  assert.equal(fetch.mock.callCount(), bad.length)
})

test('バルペロタ専用照合済みの組数・客数は変更しない。Sol未使用時の金額照合は可能', async t => {
  const fetch = mockFetch(t, () => response(amounts))
  const verified = { ...receipt, barPelotaCountsVerified: true as const }
  const bar = { ...input, storeKey: 'barpelota', receipt: { ...mismatch, barPelotaCountsVerified: true as const } }
  const result = await reviewReceiptConsistency(bar)
  assert.deepEqual(result, { receipt: verified, reviewed: true, usage })
  const invalid = await reviewReceiptConsistency({ ...bar, receipt: { ...verified, guestCount: '0' } })
  assert.equal(invalid.receipt, null)
  assert.equal(invalid.reviewed, false)
  assert.equal(fetch.mock.callCount(), 1)
})

test('金額と件数と日付が同時に矛盾してもSolは1回。解消できない欄があれば全体を保留', async t => {
  const data = { ...input, receipt: { ...mismatch, guestCount: '7' }, priorDate: '2026年12月21日' }
  const row = { ...amounts, ...counts, date: '2026-12-21' }
  let answer = row
  const fetch = mockFetch(t, () => response(answer))
  assert.deepEqual(await reviewReceiptConsistency(data), {
    receipt: { ...receipt, date: data.priorDate }, reviewed: true, usage,
  })
  assert.equal(fetch.mock.callCount(), 1)
  answer = { ...row, guest_count: '7' }
  assert.deepEqual(await reviewReceiptConsistency(data), { receipt: null, reviewed: true, usage })
  assert.equal(fetch.mock.callCount(), 2)
})

test('日付だけの再読は営業日付を優先し、正しい暦日かつ元の二候補に限る', async t => {
  const data = { ...input, priorDate: '2026-12-21' }
  let date: unknown = '2026-12-22'
  const fetch = mockFetch(t, () => response({ date }))
  assert.deepEqual(await reviewReceiptConsistency(data), { receipt, reviewed: true, usage })
  const prompt = JSON.parse(String(fetch.mock.calls[0].arguments[1]?.body)).instructions
  assert.match(prompt, /営業日付/)
  assert.doesNotMatch(prompt, /2026|gross_sales|party_count|guest_count/)
  const bad = ['2026-12-23', '2026-02-29', '2026年12月22日', '2026-12-22 02:00', null, 20261222]
  for (date of bad) {
    assert.deepEqual(await reviewReceiptConsistency(data), { receipt: null, reviewed: true, usage })
  }
  assert.equal(fetch.mock.callCount(), bad.length + 1)
})

test('バルペロタの深夜精算は印字日と時刻から1回だけ前営業日へ。時刻を上書きしない', async t => {
  const original = { ...receipt, printedTime: '00:12:02', barPelotaCountsVerified: true as const }
  const data = { ...input, receipt: original, storeKey: 'barpelota', priorDate: '2026年12月23日' }
  let time = original.printedTime
  const fetch = mockFetch(t, () => response({ date: '2026-12-23', receipt_time: time }))
  assert.deepEqual(await reviewReceiptConsistency(data), { receipt: original, reviewed: true, usage })
  const prompt = JSON.parse(String(fetch.mock.calls[0].arguments[1]?.body)).instructions
  assert.match(prompt, /receipt_time/)
  assert.doesNotMatch(prompt, /00:12|2026|guest_count|party_count/)
  time = '00:12:03'
  assert.deepEqual(await reviewReceiptConsistency(data), { receipt: null, reviewed: true, usage })
  assert.equal(fetch.mock.callCount(), 2)
})

test('合計金額修正に伴う再検査で0人のままの正の売上を拒否。税抜だけでも正なら0組を再読', async t => {
  let reply: unknown = amounts
  const fetch = mockFetch(t, () => response(reply))
  const zero = { ...receipt, grossSales: '0', partyCount: '0', guestCount: '0' }
  const held = await reviewReceiptConsistency({ ...input, receipt: zero })
  assert.deepEqual(held, { receipt: null, reviewed: true, usage })
  reply = counts
  const netOnly = { ...receipt, grossSales: null, taxAmount: null }
  assert.deepEqual(await reviewReceiptConsistency({ ...input, receipt: { ...netOnly, partyCount: '0' } }), {
    receipt: netOnly, reviewed: true, usage,
  })
  assert.equal(fetch.mock.callCount(), 2)
})

test('初回件数のみを渡した照合も補助客数で単価の由来を判定しない', async t => {
  const fetch = mockFetch(t, () => response({
    net_sales: '1000', tax_amount: '100', gross_sales: '1100', party_count: '2', guest_count: '5',
  }))
  const merged = { ...receipt, netSales: '1000', taxAmount: '100', grossSales: '1150', partyCount: '2', guestCount: '10' }
  for (const [unitPrice, expected] of [['¥230', '¥220'], ['¥115', '¥115']]) {
    const result = await reviewReceiptConsistency({
      ...input, receipt: { ...merged, unitPrice }, priorCounts: { partyCount: null, guestCount: '５人' },
    })
    assert.equal(result.receipt?.unitPrice, expected)
  }
  assert.equal(fetch.mock.callCount(), 2)
})

test('客数を修正したときだけ、旧売上÷旧客数由来の客単価を更新。無関係な印字単価は保持', async t => {
  const fetch = mockFetch(t, () => response(counts))
  const original = { ...receipt, guestCount: '7' }
  for (const [unitPrice, expected] of [['¥15,714', '¥1,930'], ['¥1,888', '¥1,888']]) {
    const result = await reviewReceiptConsistency({ ...input, receipt: { ...original, unitPrice } })
    assert.deepEqual(result.receipt, { ...receipt, unitPrice: expected })
  }
  assert.equal(fetch.mock.callCount(), 2)
})

test('期限切れ・キー未設定は送信せず保留。通信失敗や429でも暗黙の再試行をしない', async t => {
  let error = false
  const fetch = mockFetch(t, () => {
    if (error) throw new TypeError('offline')
    return new Response(null, { status: 429 })
  })
  const data = { ...input, receipt: mismatch }
  for (const option of [{ deadlineMs: Date.now() - 1 }, { apiKey: '' }]) {
    const held = await reviewReceiptConsistency({ ...data, ...option })
    assert.equal(held.receipt, null)
    assert.equal(held.reviewed, false)
  }
  assert.equal(fetch.mock.callCount(), 0)
  for (error of [false, true]) {
    const held = await reviewReceiptConsistency(data)
    assert.equal(held.receipt, null)
    assert.equal(held.reviewed, true)
  }
  assert.equal(fetch.mock.callCount(), 2)
})

test('初回値のある片方だけ上書きされ他方は欠落したままなら、欠落欄を推測させない', async t => {
  const fetch = mockFetch(t, () => response({ party_count: '24' }))
  const partial = { ...receipt, guestCount: null }
  const result = await reviewReceiptConsistency({
    ...input, receipt: { ...partial, partyCount: '25' }, priorCounts: { partyCount: '24', guestCount: null },
  })
  assert.deepEqual(result, { receipt: partial, reviewed: true, usage })
  assert.equal(fetch.mock.callCount(), 1)
  const prompt = JSON.parse(String(fetch.mock.calls[0].arguments[1]?.body)).instructions
  assert.match(prompt, /party_count/)
  assert.doesNotMatch(prompt, /guest_count/)
})

test('総売上だけの修正は確認済みの組数、客数を保持し、計算済みの単価も整合させる', async t => {
  const fetch = mockFetch(t, () => response(amounts))
  const verified = { ...receipt, barPelotaCountsVerified: true as const }
  const result = await reviewReceiptConsistency({
    ...input, storeKey: 'barpelota', receipt: { ...verified, grossSales: '¥114,000', unitPrice: '¥2,000' },
  })
  assert.deepEqual(result, { receipt: verified, reviewed: true, usage })
  assert.equal(fetch.mock.callCount(), 1)
})
