import assert from 'node:assert/strict'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.44.0'
import { applyBarPelotaSettlementCounts, verifyBarPelotaSettlementCounts } from '../supabase/functions/_shared/barpelota_receipt.ts'
import { handleStoreRoomReceiptCommand } from '../supabase/functions/_shared/chat_store_file_bridge.ts'
import { handleStoreReceiptTextMessage } from '../supabase/functions/_shared/receipt_correction.ts'
import { loadPendingReceiptDuplicate } from '../supabase/functions/_shared/receipt_duplicate.ts'
import { attemptReceiptRegistration } from '../supabase/functions/_shared/receipt_save_flow.ts'

const DB = 'https://receipt-test.invalid'
const PENDING = 'store_receipt_duplicate_pending'
const DATE = '2026-06-06'
const NEW_DATE = '2026-06-07'
const EVIDENCE = 'normal-transactions-v1'
const USER = 'fixture-user'
const UPDATED = '2026-06-06T01:10:00.123456+00:00'
const EXPIRES = '2099-06-06T01:40:00.123456+00:00'
const receipt = {
  storeName: 'BAR PELOTA', storePhone: null, date: DATE,
  netSales: '¥64,000', taxAmount: '¥6,400', grossSales: '¥70,400',
  partyCount: '19', guestCount: '43', unitPrice: null, items: [],
}
// Old reader stored total transactions (19) as parties instead of normal transactions (18).
const legacyReceipt = { ...receipt, barPelotaCountsVerified: true as const }

type Pending = Record<string, unknown>
type Trace = { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> }

function fixture(channel: 'LINE' | 'M-talk', storeKey = 'barpelota') {
  const mtalk = channel === 'M-talk'
  const room = mtalk ? 'mtalk-group-6' : 'Cfixture'
  const table = `fixture_receipts_${storeKey}`
  const registry = { store_partition_key: storeKey, receipt_table: table, display_name: receipt.storeName, webhook_raw_table: 'fixture_raw' }
  const payload = {
    room_id: room, user_id: USER, line_message_id: 'new-receipt', receipt_date: DATE,
    receipt_payload: receipt, store_display_name: receipt.storeName, sender_display_name: null, summary_text: null,
  }
  const existing = { id: 1, line_message_id: 'existing-receipt', receipt_date: DATE, party_count: 7, guest_count: 13 }
  const pending = new Map<string, Pending>()
  let beforePendingDelete: (() => Promise<Response | void> | Response | void) | undefined
  const calls: Trace[] = []
  const unexpected: string[] = []
  const sales: Record<string, unknown>[] = [existing]
  const originalFetch = globalThis.fetch
  const originalUrl = Deno.env.get('SUPABASE_URL')
  Deno.env.set('SUPABASE_URL', DB)
  const mockFetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init)
    const url = new URL(req.url)
    const method = req.method
    const path = url.pathname.replace(/^\/rest\/v1\//, '')
    const body = req.body ? await req.json() : {}
    const query = url.searchParams
    calls.push({ method, path, query, body })
    if (url.origin === 'https://api.openai.com' && path === '/v1/responses' && method === 'POST') {
      const output = JSON.stringify(String(body.instructions).includes('numbers は固定の5枠')
        ? { anchor: 64000, numbers: [156, 2, 19, 43, 18] }
        : { store_name: 'BAR PELOTA', heading: '精算', rows: ['客数 43', '通常取引数 18'] })
      return Response.json({ status: 'completed', output_text: output })
    }
    if (url.origin === DB) {
      if (path === '/functions/v1/chat-push' && method === 'POST') return Response.json({ ok: true })
      if (path === PENDING) {
        if (method === 'POST') {
          const key = String(body.conversation_key)
          pending.set(key, { id: crypto.randomUUID(), ...pending.get(key), ...body })
        } else {
          const filter = query.get('conversation_key') ?? ''
          assert.match(filter, /^eq\./)
          const key = filter.slice(3)
          if (method === 'DELETE' && beforePendingDelete) {
            const before = beforePendingDelete
            beforePendingDelete = undefined
            const response = await before()
            if (response) return response
          }
          const row = pending.get(key)
          if (method === 'DELETE') {
            const matches = row && [...query].every(([column, value]) =>
              column === 'select' || value === `eq.${row[column]}`)
            if (matches) pending.delete(key)
            if (req.headers.get('Prefer')?.includes('return=representation')) {
              const columns = (query.get('select') ?? '*').split(',')
              const result = columns.includes('*') ? row : Object.fromEntries(columns.map(column => [column, row?.[column]]))
              return Response.json(matches ? [result] : [])
            }
          }
          if (row) {
            if (method === 'GET') return Response.json([row])
            if (method === 'PATCH') Object.assign(row, body)
          }
        }
        return method === 'GET' ? Response.json([]) : new Response(null, { status: 204 })
      }
      if (path === table) {
        if (method === 'GET') {
          const filter = query.get('receipt_date')
          return Response.json(filter?.startsWith('eq.') ? sales.filter(row => row.receipt_date === filter.slice(3)) : [])
        }
        if (method === 'POST') {
          sales.push(body)
          return Response.json({ id: 2 })
        }
        if (method === 'DELETE') {
          assert.equal(query.get('receipt_date'), `eq.${DATE}`)
          assert.equal(query.get('line_message_id'), 'neq.new-receipt')
          sales.shift()
          return new Response(null, { status: 204 })
        }
      }
      if (method === 'GET') {
        if (path === 'store_webhook_tables') return Response.json([registry])
        if (path === 'chat_users') return Response.json([{ id: 'fixture-bot', username: 'fixture bot' }])
        if (path === 'chat_push_internal_config') return Response.json([{ dispatch_secret: 'fixture' }])
        if (['store_receipt_store_mismatch_pending', 'store_receipt_correction_pending',
          'store_receipt_delete_pending', 'line_sales_manual_day', 'line_sales_month_budgets',
          'line_sales_manual_month_gross'].includes(path)) return Response.json([])
      }
      if (method === 'DELETE' && path === 'line_room_receipt_search') return new Response(null, { status: 204 })
      if (method === 'POST') {
        if (path === 'chat_messages') return 'payload' in body ? Response.json({ id: 3 }) : new Response(null, { status: 204 })
        if (['rpc/upsert_line_room_receipt_search', 'rpc/write_daily_sales_source', 'admin_dashboard_auth_tokens'].includes(path)) {
          return new Response(null, { status: 204 })
        }
      }
    }
    unexpected.push(`${method} ${req.url}`)
    throw new Error(`Unexpected request: ${method} ${req.url}`)
  }
  globalThis.fetch = mockFetch
  const db = createClient(DB, 'fixture-api-key', { auth: { persistSession: false }, global: { fetch: mockFetch } })
  return {
    db, registry, payload, room, sales, existing, calls,
    beforePendingDelete: (callback: typeof beforePendingDelete) => { beforePendingDelete = callback },
    pendingRows: pending,
    seed: (data: Pending, awaiting = false, pendingRoom = room, pendingUser = USER) => {
      const key = `${pendingRoom}::${pendingUser}`
      pending.set(key, {
        ...payload, ...registry, room_id: pendingRoom, user_id: pendingUser,
        id: crypto.randomUUID(), conversation_key: key, updated_at: UPDATED, expires_at: EXPIRES,
        receipt_payload: data, awaiting_date_change: awaiting,
      })
    },
    command: (text: string, user = USER) => mtalk
      ? handleStoreRoomReceiptCommand(db, { storeKey, groupId: 6, senderUserId: user, text })
      : handleStoreReceiptTextMessage(db, registry, room, user, text),
    close: () => {
      globalThis.fetch = originalFetch
      if (originalUrl === undefined) Deno.env.delete('SUPABASE_URL')
      else Deno.env.set('SUPABASE_URL', originalUrl)
      assert.deepEqual(unexpected, [])
    },
  }
}

for (const channel of ['LINE', 'M-talk'] as const) {
  Deno.test(`${channel}: explicit cancel clears only the authorized old pending awaiting a date`, async () => {
    const f = fixture(channel)
    try {
      f.seed(legacyReceipt, true)
      assert.equal(await f.command('中止', 'unrelated-user'), channel === 'LINE' ? null : false)
      assert.ok(await loadPendingReceiptDuplicate(f.db, f.room, USER))
      assert.ok(f.calls.every(call => call.method === 'GET'))

      f.seed(legacyReceipt, true, f.room, 'another-user')
      f.seed(legacyReceipt, true, 'another-room')
      const otherUser = await loadPendingReceiptDuplicate(f.db, f.room, 'another-user')
      const otherRoom = await loadPendingReceiptDuplicate(f.db, 'another-room', USER)
      assert.ok(otherUser && otherRoom)

      const reply = await f.command('中止')
      const posts = f.calls.filter(call => call.path === 'chat_messages')
      if (channel === 'M-talk') {
        assert.equal(reply, true)
        assert.equal(posts.length, 1)
        assert.equal(posts[0].body.kind, 'text')
      }
      assert.equal(channel === 'M-talk' ? posts[0].body.content : reply, '登録を中止しました。')
      assert.equal(await loadPendingReceiptDuplicate(f.db, f.room, USER), null)
      assert.deepEqual(await loadPendingReceiptDuplicate(f.db, f.room, 'another-user'), otherUser)
      assert.deepEqual(await loadPendingReceiptDuplicate(f.db, 'another-room', USER), otherRoom)
      assert.deepEqual(f.sales, [f.existing])
      const writes = f.calls.filter(call => call.method !== 'GET')
      assert.deepEqual(writes.map(call => [call.method, call.path]), [
        ['DELETE', PENDING],
        ...(channel === 'M-talk' ? [['POST', 'chat_messages']] : []),
      ])
      const filters = writes[0].query
      assert.equal(filters.get('conversation_key'), `eq.${f.room}::${USER}`)
      assert.equal(filters.get('store_partition_key'), 'eq.barpelota')
      assert.equal(filters.get('line_message_id'), `eq.${f.payload.line_message_id}`)
      assert.equal(filters.get('updated_at'), `eq.${UPDATED}`)
      assert.equal(filters.get('expires_at'), `eq.${EXPIRES}`)
    } finally {
      f.close()
    }
  })

  Deno.test(`${channel}: cancel preserves a receipt rescanned after loading the old date-wait row`, async () => {
    const f = fixture(channel)
    try {
      f.seed(legacyReceipt, true)
      const key = `${f.room}::${USER}`
      const oldId = f.pendingRows.get(key)?.id
      let rescanned: Pending | undefined
      f.beforePendingDelete(async () => {
        const result = await attemptReceiptRegistration(f.db, f.registry, {
          ...f.payload,
          line_message_id: 'rescanned-receipt',
          receipt_payload: { ...receipt, partyCount: '18', barPelotaCountsVerified: true, barPelotaCountsEvidenceVersion: EVIDENCE },
        })
        assert.match(JSON.stringify(result.reply), /同日重複の確認/)
        rescanned = structuredClone(f.pendingRows.get(key))
      })
      const reply = await f.command('中止')
      assert.ok(rescanned, 'rescan reached the actual receipt upsert')
      assert.equal(rescanned?.id, oldId, 'upsert keeps the pending row UUID')
      assert.deepEqual(f.pendingRows.get(key), rescanned, 'stale cancellation must not delete or modify the rescan')
      assert.deepEqual(f.sales, [f.existing])
      const posts = f.calls.filter(call => call.path === 'chat_messages')
      if (channel === 'M-talk') {
        assert.equal(reply, true)
        assert.equal(posts.length, 1)
        assert.equal(posts[0].body.kind, 'text')
      }
      assert.match(String(channel === 'M-talk' ? posts[0].body.content : reply), /保留.*変更.*中止できませんでした/s)
      assert.deepEqual(f.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]), [
        ['DELETE', PENDING], ['POST', PENDING], ...(channel === 'M-talk' ? [['POST', 'chat_messages']] : []),
      ])
    } finally {
      f.close()
    }
  })

  for (const scenario of ['version changed', 'disappeared', 'database error', 'wrong delete receipt'] as const) {
    Deno.test(`${channel}: cancel does not report success when the pending row ${scenario}`, async () => {
      const f = fixture(channel)
      try {
        f.seed(legacyReceipt, true)
        const key = `${f.room}::${USER}`
        const row = f.pendingRows.get(key)!
        let expected: Pending | undefined = structuredClone(row)
        f.beforePendingDelete(() => {
          if (scenario === 'version changed') {
            expected = { ...row, updated_at: '2026-06-06T01:11:00.123456+00:00' }
            f.pendingRows.set(key, expected)
          } else if (scenario === 'disappeared') {
            f.pendingRows.delete(key)
            expected = undefined
          } else if (scenario === 'database error') {
            return Response.json({ code: 'XX000', message: 'fixture delete failed' }, { status: 500 })
          } else {
            return Response.json([{ ...row, line_message_id: 'unexpected-receipt' }])
          }
        })
        const reply = await f.command('中止')
        const posts = f.calls.filter(call => call.path === 'chat_messages')
        if (channel === 'M-talk') {
          assert.equal(reply, true)
          assert.equal(posts.length, 1)
          assert.equal(posts[0].body.kind, 'text')
        }
        const message = channel === 'M-talk' ? posts[0].body.content : reply
        assert.match(String(message), scenario === 'version changed' || scenario === 'disappeared'
          ? /保留.*変更.*中止できませんでした/s
          : /保留の中止を確認できませんでした/)
        assert.deepEqual(f.pendingRows.get(key), expected)
        assert.deepEqual(f.sales, [f.existing])
        assert.deepEqual(f.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]), [
          ['DELETE', PENDING], ...(channel === 'M-talk' ? [['POST', 'chat_messages']] : []),
        ])
      } finally {
        f.close()
      }
    })
  }

  Deno.test(`${channel}: cancel cannot delete a newer row during expiry cleanup of the old pending`, async () => {
    const f = fixture(channel)
    try {
      f.seed(legacyReceipt, true)
      const key = `${f.room}::${USER}`
      const row = f.pendingRows.get(key)!
      row.expires_at = '2000-01-01T00:00:00.123456+00:00'
      const newer = { ...row, expires_at: EXPIRES }
      f.beforePendingDelete(() => { f.pendingRows.set(key, newer) })
      const reply = await f.command('中止')
      assert.deepEqual(f.pendingRows.get(key), newer)
      assert.deepEqual(f.sales, [f.existing])
      assert.equal(reply, channel === 'LINE' ? null : false)
    } finally {
      f.close()
    }
  })

  for (const [text, awaiting] of [['加算', false], ['置き換え', false], ['日付変更', false], [NEW_DATE, true]] as const) {
    Deno.test(`${channel}: old four-slot pending requires rescan on ${text}`, async () => {
      const f = fixture(channel)
      try {
        f.seed(legacyReceipt, awaiting)
        const reply = await f.command(text)
        const posts = f.calls.filter(call => call.path === 'chat_messages')
        const writes = f.calls.filter(call => call.method !== 'GET')
        assert.deepEqual(f.sales, [f.existing], 'old counts must not be written or replace an existing sale')
        assert.deepEqual(writes, channel === 'M-talk' ? posts : [], 'no pending/sale/index mutation or push dispatch')
        assert.ok(f.calls.every(call => ['store_webhook_tables', 'store_receipt_store_mismatch_pending',
          'store_receipt_correction_pending', PENDING, 'chat_users', 'chat_messages'].includes(call.path)))
        if (channel === 'M-talk') {
          assert.equal(reply, true)
          assert.equal(posts.length, 1)
          assert.equal(posts[0].body.kind, 'text')
        }
        assert.match(String(channel === 'M-talk' ? posts[0].body.content : reply), /旧.*売上登録していません。.*精算票.*もう一度.*送ってください/s)
      } finally {
        f.close()
      }
    })
  }

  for (const command of ['加算', '置き換え', '日付変更']) {
    Deno.test(`${channel}: current proof survives capture, pending JSON, and ${command}`, async () => {
      const f = fixture(channel)
      try {
        const input = { ...receipt, partyCount: null }
        const detail = { bytes: new Uint8Array([1]), contentType: 'image/jpeg' }
        const counts = await verifyBarPelotaSettlementCounts(input, {
          ...detail, countsDetail: detail, countNumberColumn: detail,
        }, 'fixture.jpg', '', '', { openai: { apiKey: 'fixture-key', model: 'gpt-6.1-terra' } })
        const verified = applyBarPelotaSettlementCounts(input, counts)
        assert.ok(verified)
        const registration = await attemptReceiptRegistration(f.db, f.registry, { ...f.payload, receipt_payload: verified })
        assert.equal(registration.saved, false)
        assert.match(JSON.stringify(registration.reply), /同日重複の確認/)
        assert.deepEqual(f.sales, [f.existing])
        const reloaded = await loadPendingReceiptDuplicate(f.db, f.room, USER)
        assert.ok(reloaded)
        assert.equal(reloaded.receipt_payload.barPelotaCountsEvidenceVersion, EVIDENCE)
        assert.deepEqual([reloaded.receipt_payload.partyCount, reloaded.receipt_payload.guestCount], ['18', '43'])
        await f.command(command)
        if (command === '日付変更') {
          assert.deepEqual(f.sales, [f.existing])
          await f.command(NEW_DATE)
        }
        assert.deepEqual(f.sales.map(row => [row.line_message_id, row.receipt_date, row.party_count, row.guest_count]), [
          ...(command === '置き換え' ? [] : [['existing-receipt', DATE, 7, 13]]),
          ['new-receipt', command === '日付変更' ? NEW_DATE : DATE, 18, 43],
        ])
        assert.equal(await loadPendingReceiptDuplicate(f.db, f.room, USER), null)
        assert.equal(f.calls.filter(call => call.path === '/v1/responses').length, 2, 'confirmation does not call vision')
      } finally {
        f.close()
      }
    })
  }
}

Deno.test('a different user cannot finish BAR PELOTA pending, and explicit cancellation still works', async () => {
  const f = fixture('LINE')
  try {
    f.seed(legacyReceipt)
    assert.equal(await f.command('置き換え', 'different-user'), null)
    assert.equal(f.calls.some(call => call.method !== 'GET'), false)
    assert.equal(await f.command('中止'), '登録を中止しました。')
    assert.equal(await loadPendingReceiptDuplicate(f.db, f.room, USER), null)
    assert.deepEqual(f.sales, [f.existing])
  } finally {
    f.close()
  }
})

Deno.test('a different store can still add a pending sale without BAR PELOTA proof', async () => {
  const f = fixture('LINE', 'bistrocavacava')
  try {
    f.seed(receipt)
    await f.command('加算')
    assert.deepEqual(f.sales.map(row => row.line_message_id), ['existing-receipt', 'new-receipt'])
  } finally {
    f.close()
  }
})

Deno.test('a different store awaiting a date still uses the date input flow', async () => {
  const f = fixture('LINE', 'bistrocavacava')
  try {
    f.seed(receipt, true)
    assert.match(String(await f.command('中止')), /^日付が認識できませんでした。/)
    assert.ok(f.calls.every(call => call.method === 'GET'))
    await f.command(NEW_DATE)
    assert.deepEqual(f.sales.map(row => [row.line_message_id, row.receipt_date]), [
      ['existing-receipt', DATE], ['new-receipt', NEW_DATE],
    ])
  } finally {
    f.close()
  }
})

Deno.test('old counts passed to registration cannot write even a new pending record', async () => {
  const f = fixture('LINE')
  try {
    const result = await attemptReceiptRegistration(f.db, f.registry, { ...f.payload, receipt_payload: legacyReceipt })
    assert.equal(result.saved, false)
    assert.deepEqual(f.calls, [])
  } finally {
    f.close()
  }
})
