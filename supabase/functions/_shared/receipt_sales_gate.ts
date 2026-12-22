import { parseSaleCount, reviewReceiptConsistency } from './receipt_consistency.ts'
import { parseCurrencyAmount, taxBeforeReceiptCorrection } from './receipt_parse.ts'
import type { LineImageReceiptAnalysis } from './receipt_types.ts'
import type { LineImageVisionUsage } from './receipt_vision.ts'

export const SALE_REVIEW_HOLD_MESSAGE = '印字の読み取り結果が一致しないため、売上を登録していません。日付・金額・組数・客数がはっきり写るように撮り直してお送りください。'

type SaleInput = Parameters<typeof reviewReceiptConsistency>[0] & { original: LineImageReceiptAnalysis }

/** Only for matched, in-scope sales. Do not let inferred tax hide a conflict from the second reader. */
export async function reviewSaleBeforeSave({ original, ...input }: SaleInput) {
  const { receipt } = input
  const partyCount = receipt.partyCount?.normalize('NFKC').trim() || null
  const guestCount = receipt.guestCount?.normalize('NFKC').trim() || null
  if ((partyCount && parseSaleCount(partyCount, 'party') == null) ||
    (guestCount && parseSaleCount(guestCount, 'guest') == null)) {
    return { receipt: null, reviewed: false, usage: null }
  }
  const before = partyCount === receipt.partyCount && guestCount === receipt.guestCount
    ? receipt : { ...receipt, partyCount, guestCount }
  const tax = taxBeforeReceiptCorrection(original)
  const result = await reviewReceiptConsistency({
    ...input,
    originalSale: original,
    receipt: tax === undefined ? before : { ...before, taxAmount: tax },
  })
  if (!result.receipt) return result
  if (!result.reviewed && tax !== undefined) {
    // 照合用の補正前税額だけを戻し、補助読取で更新した単価は維持する。
    return { ...result, receipt: { ...result.receipt, taxAmount: before.taxAmount } }
  }
  const after = result.receipt
  if (before.barPelotaCountsVerified && parseCurrencyAmount(after.netSales) !== parseCurrencyAmount(before.netSales)) {
    // The specialized number column was anchored to the previous net amount.
    return { ...result, receipt: null }
  }
  return result
}

/** One measured usage event per response, including failed reviews. Never store prompts or image data here. */
export function receiptUsageRecorder(
  insert: (row: Record<string, unknown>) => PromiseLike<{ error: unknown }>,
  storeKey: string,
  messageId: string,
  surface?: 'mtalk_image',
) {
  return async (
    provider: 'openai' | 'azure_openai' | 'gemini' | 'claude',
    model: string,
    usage: LineImageVisionUsage | null | undefined,
  ): Promise<void> => {
    if (!usage) return
    try {
      const { error } = await insert({
        store_partition_key: storeKey, provider, model,
        input_tokens: usage.inputTokens, output_tokens: usage.outputTokens,
        cached_tokens: usage.cachedTokens ?? 0,
        thinking_tokens: usage.thinkingTokens, total_tokens: usage.totalTokens,
        line_message_id: messageId, ...(surface ? { surface } : {}),
      })
      if (error) console.error('receipt usage insert failed')
    } catch {
      console.error('receipt usage insert unavailable')
    }
  }
}
