import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.44.0'
import { BAR_PELOTA_COUNTS_EVIDENCE_VERSION, type LineImageReceiptAnalysis, type LineReplyPayload } from './receipt_types.ts'
import {
  hasCurrentBarPelotaCountsEvidence,
  isBarPelotaReceiptStore,
} from './barpelota_receipt.ts'
import {
  buildReceiptFlexMessage,
  type ReceiptReplyVisibilityOptions,
} from './receipt_flex_reply.ts'
import { loadReceiptReplyContext } from './receipt_reply_context.ts'
import { normalizeInlineText, parseReceiptDateToIso } from './receipt_parse.ts'
import {
  deleteReceiptsForDateExcludingLineMessageId,
  getLineMessageIdsForDate,
  hasExistingReceiptForDate,
  saveStoreReceiptEntry,
  type StoreRegistryRow,
} from './store_receipt.ts'

const PENDING_TABLE = 'store_receipt_duplicate_pending'
const PENDING_TTL_MIN = 30
const BAR_PELOTA_PENDING_RESCAN_MESSAGE = 'バルペロタの旧形式または件数未確認の保留分は、売上登録していません。通常取引数と客数を確認し直すため、精算票の画像をもう一度送ってください。'

export type PendingStoreReceiptDuplicate = {
  store_partition_key: string
  receipt_table: string
  room_id: string
  user_id: string | null
  line_message_id: string
  receipt_date: string
  receipt_payload: LineImageReceiptAnalysis
  summary_text: string | null
  store_display_name: string
  sender_display_name: string | null
  awaiting_date_change: boolean
  existing_line_message_ids: string[]
}

type LoadedPendingReceiptDuplicate = PendingStoreReceiptDuplicate & {
  id: string
  updated_at: string
  expires_at: string
}

function isLegacyBarPelotaPending(pending: PendingStoreReceiptDuplicate): boolean {
  return isBarPelotaReceiptStore(pending.store_partition_key) &&
    !hasCurrentBarPelotaCountsEvidence(pending.receipt_payload)
}

function conversationKey(roomId: string, userId: string | null): string {
  return `${roomId || '__unknown_room__'}::${userId || '__anonymous__'}`
}

function normalizeForRuleParsing(raw: string): string {
  return normalizeInlineText(String(raw ?? '').normalize('NFKC'))
}

function formatJapaneseReceiptDateFromIso(iso: string | null): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso ?? '').trim())
  if (!m) return null
  return `${m[1]}年${Number(m[2])}月${Number(m[3])}日`
}

function capText(raw: string | null | undefined, max: number): string {
  const s = String(raw ?? '').trim()
  if (!s) return '-'
  return s.length > max ? `${s.slice(0, max)}…` : s
}

export function buildReceiptDuplicateConfirmationFlexReply(
  receipt: LineImageReceiptAnalysis,
  receiptDateIso: string,
): Record<string, unknown> {
  const parsedDateIso = parseReceiptDateToIso(receipt.date)
  const displayDate = formatJapaneseReceiptDateFromIso(parsedDateIso) ?? capText(receipt.date, 80)
  const rows = [
    { label: '店名', value: capText(receipt.storeName, 120) },
    { label: '日付', value: displayDate },
    { label: '総売上', value: capText(receipt.grossSales, 40) },
    { label: '会計組数', value: capText(receipt.partyCount, 20) },
    { label: '客数', value: capText(receipt.guestCount, 20) },
  ]
  const detailRows = rows.map((row) => ({
    type: 'box',
    layout: 'horizontal',
    spacing: 'md',
    margin: 'xs',
    contents: [
      { type: 'text', text: row.label, size: 'sm', color: '#7A7A7A', flex: 4, wrap: true },
      {
        type: 'text',
        text: row.value,
        size: 'sm',
        color: '#1F1F1F',
        flex: 6,
        align: 'start',
        wrap: true,
        weight: 'bold',
      },
    ],
  }))

  const altText = [
    'レシート解析（同日重複の確認）',
    receipt.storeName,
    receipt.grossSales,
    `${receiptDateIso}は登録済み`,
  ].filter(Boolean).join(' / ').slice(0, 400)

  return {
    type: 'flex',
    altText: altText || 'レシート解析（同日重複の確認）',
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          {
            type: 'text',
            text: '同日のレシートが既に登録されています。次のいずれかを選んでください。',
            size: 'sm',
            weight: 'bold',
            wrap: true,
          },
          { type: 'box', layout: 'vertical', spacing: 'xs', margin: 'md', contents: detailRows },
          {
            type: 'text',
            text: `同じ店舗・同じレシート日（${receiptDateIso}）のデータがあります。`,
            size: 'xs',
            color: '#B45309',
            weight: 'bold',
            wrap: true,
            margin: 'md',
          },
          {
            type: 'text',
            text: 'ボタンまたは「加算」「中止」「置き換え」「日付変更」、番号 1／2／3／4 で返信できます。',
            size: 'xs',
            color: '#555555',
            wrap: true,
          },
          {
            type: 'text',
            text: '1・加算 … 既存のまま今回も追加。2・中止 … 登録しない。3・置き換え … 同日分を削除して今回のみ。4・日付変更 … 登録日付を変更して登録。',
            size: 'xs',
            color: '#333333',
            wrap: true,
            margin: 'md',
          },
          {
            type: 'text',
            text: '※「はい」＝加算、「いいえ」＝中止',
            size: 'xs',
            color: '#888888',
            wrap: true,
          },
        ],
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'button', style: 'secondary', height: 'sm', action: { type: 'message', label: '1 加算', text: '加算' } },
          { type: 'button', style: 'secondary', height: 'sm', action: { type: 'message', label: '2 中止', text: '中止' } },
          { type: 'button', style: 'secondary', height: 'sm', action: { type: 'message', label: '3 置き換え', text: '置き換え' } },
          { type: 'button', style: 'primary', height: 'sm', action: { type: 'message', label: '4 日付変更', text: '日付変更' } },
        ],
      },
    },
  }
}

export async function savePendingReceiptDuplicate(
  supabase: SupabaseClient,
  payload: PendingStoreReceiptDuplicate,
): Promise<boolean> {
  const expiresAt = new Date(Date.now() + PENDING_TTL_MIN * 60 * 1000).toISOString()
  const existingIds = await getLineMessageIdsForDate(supabase, payload.receipt_table, payload.receipt_date)
  const { error } = await supabase.from(PENDING_TABLE).upsert({
    conversation_key: conversationKey(payload.room_id, payload.user_id),
    store_partition_key: payload.store_partition_key,
    receipt_table: payload.receipt_table,
    room_id: payload.room_id,
    user_id: payload.user_id,
    line_message_id: payload.line_message_id,
    receipt_date: payload.receipt_date,
    receipt_payload: payload.receipt_payload,
    summary_text: normalizeInlineText(payload.summary_text ?? '').slice(0, 240) || null,
    store_display_name: payload.store_display_name,
    sender_display_name: payload.sender_display_name,
    awaiting_date_change: false,
    existing_line_message_ids: existingIds.length > 0 ? JSON.stringify(existingIds) : null,
    expires_at: expiresAt,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'conversation_key' })
  if (error) {
    console.error('savePendingReceiptDuplicate failed:', error.message)
    return false
  }
  return true
}

export async function loadPendingReceiptDuplicate(
  supabase: SupabaseClient,
  roomId: string,
  userId: string | null,
): Promise<LoadedPendingReceiptDuplicate | null> {
  const key = conversationKey(roomId, userId)
  const { data, error } = await supabase
    .from(PENDING_TABLE)
    .select('*')
    .eq('conversation_key', key)
    .maybeSingle()
  if (error || !data) return null
  const expiresAt = String((data as { expires_at?: unknown }).expires_at ?? '')
  const existingIdsRaw = (data as { existing_line_message_ids?: unknown }).existing_line_message_ids
  let existingIds: string[] = []
  if (existingIdsRaw != null) {
    try {
      const parsed = JSON.parse(String(existingIdsRaw))
      existingIds = Array.isArray(parsed) ? parsed.map(String) : []
    } catch {
      existingIds = []
    }
  }
  const pending: LoadedPendingReceiptDuplicate = {
    id: String((data as { id?: unknown }).id ?? ''),
    updated_at: String((data as { updated_at?: unknown }).updated_at ?? ''),
    expires_at: expiresAt,
    store_partition_key: String((data as { store_partition_key?: unknown }).store_partition_key ?? ''),
    receipt_table: String((data as { receipt_table?: unknown }).receipt_table ?? ''),
    room_id: String((data as { room_id?: unknown }).room_id ?? roomId),
    user_id: (data as { user_id?: unknown }).user_id != null
      ? String((data as { user_id?: unknown }).user_id)
      : null,
    line_message_id: String((data as { line_message_id?: unknown }).line_message_id ?? ''),
    receipt_date: String((data as { receipt_date?: unknown }).receipt_date ?? '').slice(0, 10),
    receipt_payload: normalizeReceiptPayload((data as { receipt_payload?: unknown }).receipt_payload),
    summary_text: (data as { summary_text?: unknown }).summary_text != null
      ? String((data as { summary_text?: unknown }).summary_text)
      : null,
    store_display_name: String((data as { store_display_name?: unknown }).store_display_name ?? ''),
    sender_display_name: (data as { sender_display_name?: unknown }).sender_display_name != null
      ? String((data as { sender_display_name?: unknown }).sender_display_name)
      : null,
    awaiting_date_change: !!(data as { awaiting_date_change?: unknown }).awaiting_date_change,
    existing_line_message_ids: existingIds,
  }
  if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
    if (isLegacyBarPelotaPending(pending)) await deleteLoadedPendingReceiptDuplicate(supabase, key, pending)
    else await clearPendingReceiptDuplicate(supabase, roomId, userId)
    return null
  }
  return pending
}

function normalizeReceiptPayload(raw: unknown): LineImageReceiptAnalysis {
  const source = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {}
  const currentEvidence = source.barPelotaCountsVerified === true &&
    source.barPelotaCountsEvidenceVersion === BAR_PELOTA_COUNTS_EVIDENCE_VERSION
  return {
    storeName: source.storeName != null ? String(source.storeName) : null,
    storePhone: source.storePhone != null ? String(source.storePhone) : null,
    date: source.date != null ? String(source.date) : null,
    netSales: source.netSales != null ? String(source.netSales) : null,
    taxAmount: source.taxAmount != null ? String(source.taxAmount) : null,
    grossSales: source.grossSales != null ? String(source.grossSales) : null,
    partyCount: source.partyCount != null ? String(source.partyCount) : null,
    guestCount: source.guestCount != null ? String(source.guestCount) : null,
    ...(currentEvidence ? {
      barPelotaCountsVerified: true,
      barPelotaCountsEvidenceVersion: BAR_PELOTA_COUNTS_EVIDENCE_VERSION,
    } : {}),
    unitPrice: source.unitPrice != null ? String(source.unitPrice) : null,
    items: Array.isArray(source.items) ? source.items.map(String) : [],
  }
}

export async function clearPendingReceiptDuplicate(
  supabase: SupabaseClient,
  roomId: string,
  userId: string | null,
): Promise<void> {
  await supabase.from(PENDING_TABLE).delete().eq('conversation_key', conversationKey(roomId, userId))
}

async function deleteLoadedPendingReceiptDuplicate(
  supabase: SupabaseClient,
  key: string,
  pending: LoadedPendingReceiptDuplicate,
): Promise<'deleted' | 'stale' | 'failed'> {
  if (!pending.id || !pending.line_message_id || !pending.updated_at || !pending.expires_at) return 'failed'
  // A rescan upserts on conversation_key and can keep the same row UUID.
  const version = {
    id: pending.id,
    conversation_key: key,
    store_partition_key: pending.store_partition_key,
    receipt_table: pending.receipt_table,
    line_message_id: pending.line_message_id,
    receipt_date: pending.receipt_date,
    awaiting_date_change: pending.awaiting_date_change,
    updated_at: pending.updated_at,
    expires_at: pending.expires_at,
  }
  const { data, error } = await supabase.from(PENDING_TABLE).delete()
    .match(version)
    .select(Object.keys(version).join(','))
  if (error) {
    console.error('deleteLoadedPendingReceiptDuplicate failed:', error.code)
    return 'failed'
  }
  if (Array.isArray(data) && data.length === 0) return 'stale'
  const deleted = Array.isArray(data) && data.length === 1 ? data[0] as Partial<typeof version> : null
  if (!deleted || !Object.entries(version).every(([column, value]) => deleted[column as keyof typeof version] === value)) {
    console.error('deleteLoadedPendingReceiptDuplicate: unexpected delete receipt')
    return 'failed'
  }
  return 'deleted'
}

export function normalizeReceiptDuplicateDecision(rawText: string): 'add' | 'cancel' | 'replace' | 'date_change' | null {
  const compact = normalizeForRuleParsing(rawText)
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[。．.!！?？、,]/g, '')
  if (!compact) return null
  if (/^(置換|置き換え|上書き|差し替え|入れ替え|3|３|replace|overwrite)$/.test(compact)) return 'replace'
  if (/^(中止|キャンセル|やめる|不要|登録しない|しない|いいえ|no|n|2|２)$/.test(compact)) return 'cancel'
  if (/^(日付変更|日付を変更|日付修正|日付を修正|変更|4|４|datechange|changedate)$/.test(compact)) return 'date_change'
  if (/^(加算|重複登録|重複|追加|累積|複数|1|１|add|はい|ok|okay|yes|y|登録|登録して|お願いします|おねがいします|お願い|おねがい)$/.test(compact)) {
    return 'add'
  }
  return null
}

async function completePendingDuplicateAndReply(
  supabase: SupabaseClient,
  registry: StoreRegistryRow,
  pending: PendingStoreReceiptDuplicate,
  replyVisibility: ReceiptReplyVisibilityOptions = {},
): Promise<LineReplyPayload> {
  const saveResult = await saveStoreReceiptEntry(supabase, pending.receipt_table, {
    lineMessageId: pending.line_message_id,
    roomId: pending.room_id,
    userId: pending.user_id,
    senderDisplayName: pending.sender_display_name,
    storeDisplayName: pending.store_display_name,
    storePartitionKey: pending.store_partition_key,
    receipt: pending.receipt_payload,
    summary: pending.summary_text ?? '',
  })
  if (!saveResult.ok) {
    return 'レシートの登録に失敗しました。しばらくしてから、もう一度「加算」または「置き換え」を送ってください。'
  }
  await clearPendingReceiptDuplicate(supabase, pending.room_id, pending.user_id)
  const replyContext = await loadReceiptReplyContext(supabase, {
    storePartitionKey: registry.store_partition_key,
    storeDisplayName: pending.store_display_name,
    receiptTable: pending.receipt_table,
    receipt: pending.receipt_payload,
    receiptDateIso: pending.receipt_date,
    lineMessageId: pending.line_message_id,
  })
  return buildReceiptFlexMessage(replyContext, {
    ...replyVisibility,
    receiptRowId: saveResult.receiptRowId ?? null,
  })
}

async function markPendingReceiptDuplicateAwaitingDateChange(
  supabase: SupabaseClient,
  roomId: string,
  userId: string | null,
): Promise<void> {
  await supabase
    .from(PENDING_TABLE)
    .update({ awaiting_date_change: true, updated_at: new Date().toISOString() })
    .eq('conversation_key', conversationKey(roomId, userId))
}

async function updatePendingReceiptDuplicateDate(
  supabase: SupabaseClient,
  roomId: string,
  userId: string | null,
  newDateIso: string,
): Promise<void> {
  await supabase
    .from(PENDING_TABLE)
    .update({ receipt_date: newDateIso, awaiting_date_change: false, updated_at: new Date().toISOString() })
    .eq('conversation_key', conversationKey(roomId, userId))
}

export async function tryHandlePendingReceiptDuplicateConfirmation(
  supabase: SupabaseClient,
  registry: StoreRegistryRow,
  roomId: string,
  userId: string | null,
  text: string,
  replyVisibility: ReceiptReplyVisibilityOptions = {},
): Promise<LineReplyPayload | null> {
  const pending = await loadPendingReceiptDuplicate(supabase, roomId, userId)
  if (!pending) return null
  if (pending.store_partition_key !== registry.store_partition_key) return null

  const requiresRescan = isLegacyBarPelotaPending(pending)
  // 旧保留の日付は更新できないが、明示的な中止だけは再読取案内より優先する。
  const choice = pending.awaiting_date_change && !requiresRescan ? null : normalizeReceiptDuplicateDecision(text)
  if (!pending.awaiting_date_change && choice == null) return null
  if (choice === 'cancel') {
    if (requiresRescan) {
      const result = await deleteLoadedPendingReceiptDuplicate(supabase, conversationKey(roomId, userId), pending)
      if (result === 'stale') return '保留が変更されたか、すでにありません。読み込んだ保留は中止できませんでした。'
      if (result === 'failed') return '保留の中止を確認できませんでした。現在の保留内容を確認してください。'
    } else {
      await clearPendingReceiptDuplicate(supabase, roomId, userId)
    }
    return '登録を中止しました。'
  }

  // 旧保留の件数は読み替えず、日付変更・既存行の削除・登録を行う前に再読取を案内する。
  // 保留分は更新せず、画像の再送または通常の期限切れに任せる。
  if (requiresRescan) {
    return BAR_PELOTA_PENDING_RESCAN_MESSAGE
  }

  // 日付変更待機中: 入力を新しい日付として解析する
  if (pending.awaiting_date_change) {
    const newDateIso = parseReceiptDateToIso(text)
    if (!newDateIso) {
      return '日付が認識できませんでした。次の形式で入力してください（例: 2026年7月10日 / 2026-07-10 / 7/10）'
    }
    await updatePendingReceiptDuplicateDate(supabase, roomId, userId, newDateIso)
    const updatedReceipt = {
      ...pending.receipt_payload,
      date: formatJapaneseReceiptDateFromIso(newDateIso) ?? newDateIso,
    }
    const updatedPending = { ...pending, receipt_date: newDateIso, receipt_payload: updatedReceipt, awaiting_date_change: false }
    const sameDateExists = await hasExistingReceiptForDate(supabase, pending.receipt_table, newDateIso)
    if (sameDateExists) {
      return buildReceiptDuplicateConfirmationFlexReply(updatedPending.receipt_payload, newDateIso)
    }
    return completePendingDuplicateAndReply(supabase, registry, updatedPending, replyVisibility)
  }

  if (choice === 'date_change') {
    await markPendingReceiptDuplicateAwaitingDateChange(supabase, roomId, userId)
    return '新しい日付を入力してください（例: 2026年7月10日 / 2026-07-10 / 7/10）'
  }
  if (choice === 'replace') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pending.receipt_date)) {
      return '置き換え対象の日付が確定できないため、他のデータを消さないよう中止しました。'
    }
    await deleteReceiptsForDateExcludingLineMessageId(
      supabase,
      pending.receipt_table,
      pending.receipt_date,
      pending.line_message_id,
    )
  }
  await clearPendingReceiptDuplicate(supabase, roomId, userId)
  return completePendingDuplicateAndReply(supabase, registry, pending, replyVisibility)
}
