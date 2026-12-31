import {
  extractExpenseFromReceipt,
  parsePrintedPettyYen as yen,
  reconcileMixedPettyCashLines,
  unroundedPettyTax,
} from './petty_cash_flow.ts'
import {
  amountsBeforeReceiptCorrection,
  hasPrintedCashOutSlipMarker,
  isCashOutSlipReceiptElement,
  looksLikeSalesSettlementReceipt,
  normalizeLineImageAnalysisResult,
  normalizeLineImageReceiptAnalysis,
  parseFirstJsonObject,
  receiptDocumentEvidence,
} from './receipt_parse.ts'
import { EXPENSE_RECEIPT_PROMPT_ADDITION } from '../../_shared/receipt_prompt.ts'
import type { LineImageAnalysisResult, LineImageReceiptAnalysis, LineImageVisionFailure } from '../../_shared/receipt_types.ts'
import {
  analyzeExpenseReceiptWithAzureFoundry,
  AZURE_FOUNDRY_VISION_MODEL,
  needsGeminiProPettyCashReview,
  OPENAI_RECEIPT_VISION_MODEL,
  RECEIPT_REVIEW_MODEL,
  requestOpenAIVisionText,
  type LineImageVisionUsage,
} from './receipt_vision.ts'

type RecordUsage = (provider: 'openai' | 'azure_openai', model: string, usage: LineImageVisionUsage) => Promise<void>
type ExpenseImage = { bytes: Uint8Array; contentType: string | null; fileName: string }
type RoutingOptions = ExpenseImage & {
  openAiKey: string
  azure?: { projectEndpoint: string; apiKey: string; deployment?: string }
  recordUsage: RecordUsage
}
export type PettyCashImageRead = {
  analysis: LineImageAnalysisResult | null
  failure: LineImageVisionFailure | null
  blockOriginalFallback: boolean
}

type Fields = Record<string, unknown>
function fields(value: unknown): Fields | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : null
}

function readAmounts(raw: Fields | null, normalized: LineImageReceiptAnalysis | null): readonly [number | null, number | null, number | null] {
  return raw ? [
    yen(raw.gross_sales ?? raw.total_amount ?? raw.total_sales),
    yen(raw.net_sales ?? raw.subtotal ?? raw.net_amount),
    yen(raw.tax_amount ?? raw.consumption_tax ?? raw.tax),
  ] : amountsBeforeReceiptCorrection(normalized) ?? [
    yen(normalized?.grossSales), yen(normalized?.netSales), yen(normalized?.taxAmount),
  ]
}

function maxTaxOnGross(gross: number): number {
  // Allow rounding up once per rate group. Moving ¥11 from the 8% group to
  // the 10% group cannot decrease this upper bound, so only the residues matter.
  let maxTax = 0
  for (let gross8 = 0; gross8 <= Math.min(gross, 10); gross8++) {
    maxTax = Math.max(maxTax, Math.ceil(gross8 * 2 / 27) + Math.ceil((gross - gross8) / 11))
  }
  return maxTax
}

function inspectDocument(receipt: LineImageReceiptAnalysis | null, raw: Fields | null) {
  const amounts = readAmounts(raw, receipt)
  const [gross, net, tax] = amounts
  const mixed = reconcileMixedPettyCashLines(receipt, amounts)
  const expense = mixed == null ? extractExpenseFromReceipt(receipt)
    : mixed.kind === 'verified' ? mixed.expense : null
  const breakdown = receipt?.taxBreakdown ?? []
  const breakdownComplete = breakdown.length > 0 && breakdown.every(row => {
    const total = yen(row.total), rowTax = yen(row.tax)
    return total != null && total > 0 && rowTax != null && rowTax >= 0 && rowTax <= total
  })
  const impossibleGroupTax = breakdown.some(row => {
    const total = yen(row.total), rowTax = yen(row.tax)
    if (total == null || rowTax == null) return false
    const calculated = unroundedPettyTax(total, row.rate === 8 ? 8 : 10, true)
    return total < 0 || rowTax < 0 || rowTax > total || rowTax < Math.floor(calculated) || rowTax > Math.ceil(calculated)
  })
  const breakdownGross = breakdown.reduce((sum, row) => sum + (yen(row.total) ?? 0), 0)
  const breakdownTax = breakdown.reduce((sum, row) => sum + (yen(row.tax) ?? 0), 0)
  const amountAnchor = gross ?? (net != null && tax != null ? net + tax : breakdownComplete ? breakdownGross : null)
  const declaredTax = tax ?? (gross != null && net != null ? gross - net : null)
  // Even unpriced/incomplete lines cannot make an impossible printed tax usable.
  // Do not impose a lower percentage without evidence that all spend is taxable.
  const conflictingTotals = impossibleGroupTax || (declaredTax != null && (declaredTax < 0 ||
    (amountAnchor != null && (declaredTax > amountAnchor || declaredTax > maxTaxOnGross(amountAnchor))))) ||
    (gross != null && net != null && (net > gross || (tax != null && net + tax !== gross))) ||
    (breakdownComplete && (
      (gross != null && Math.abs(breakdownGross - gross) > 2) ||
      (tax != null && Math.abs(breakdownTax - tax) > 2) ||
      (net != null && Math.abs(breakdownGross - breakdownTax - net) > 3)
    )) ||
    (expense != null && amountAnchor != null && Math.abs(expense.amount - amountAnchor) > 3)

  const lines = receipt?.lineItems ?? []
  const priced = lines.length > 0 && lines.every(line => line.name && yen(line.price) != null)
  const sum = lines.reduce((n, line) => n + (yen(line.price) ?? 0), 0)
  // Check legacy uniform bases separately from exactly reconciled mixed lines.
  const anchors = [gross, net, gross != null && tax != null ? gross - tax : null,
    breakdownComplete ? breakdownGross - breakdownTax : null]
  const hasLineRates = lines.every(line => line.rate === 8 || line.rate === 10)
  const lineGroups = [8, 10].map(rate => lines.reduce((n, line) => n + (line.rate === rate ? yen(line.price) ?? 0 : 0), 0))
  const printedTax = tax ?? (breakdownComplete ? breakdownTax : null)
  const mixedBasisMatches = mixed?.kind === 'verified'
  const lineSumDisagrees = priced && !mixedBasisMatches && !anchors.some(n => n != null && Math.abs(sum - n) <= 3) &&
    (tax != null || net != null || breakdownComplete)
  const lineTaxCandidates = [
    gross != null && Math.abs(sum - gross) <= 3
      ? Math.floor(lineGroups[0] * 8 / 108) + Math.floor(lineGroups[1] * 10 / 110) : null,
    anchors.slice(1).some(n => n != null && Math.abs(sum - n) <= 3)
      ? Math.floor(lineGroups[0] * 8 / 100) + Math.floor(lineGroups[1] * 10 / 100) : null,
  ].filter(n => n != null)
  const lineTaxDisagrees = priced && hasLineRates && printedTax != null && !mixedBasisMatches &&
    !lineTaxCandidates.some(n => Math.abs(n - printedTax) <= 3)
  // When priced lines match a printed basis, incompatible tax is contradictory.
  // Unmatched lines may simply be incomplete, so they still permit a safe total.
  const hardConflict = conflictingTotals || mixed?.kind === 'unresolved' || (lineTaxDisagrees && lineTaxCandidates.length > 0)
  const usableAmount = amountAnchor != null && amountAnchor > 0
  const supplier = receipt?.storeName?.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '') ?? ''
  return {
    amounts, amountAnchor, supplier, mixedBasisMatches,
    conflictingTotals: hardConflict,
    usable: !!expense && usableAmount && !hardConflict,
    complete: !!expense && !hardConflict && !!supplier && gross != null && gross > 0 &&
      priced && hasLineRates && !lineSumDisagrees && !lineTaxDisagrees &&
      (!breakdown.length || breakdownComplete) &&
      !needsGeminiProPettyCashReview({ receipt, summary: '', receiptModelConfidence: null }),
  }
}

function unreconciledMixedPhoto(receipt: LineImageReceiptAnalysis | null, documents: ReturnType<typeof inspectDocument>[]) {
  return documents.length > 1 && documents.some(doc => doc.mixedBasisMatches) &&
    (documents.some(doc => !doc.complete) || !extractExpenseFromReceipt(receipt))
}

/** The existing LINE classification fallback must not reintroduce a rejected total. */
export function hasContradictoryPettyCashTotals(receipt: LineImageReceiptAnalysis | null): boolean {
  if (!receipt) return false
  const docs = receipt.subReceipts?.length ? receipt.subReceipts : [receipt]
  const checks = docs.map(doc => inspectDocument(doc, null))
  return checks.some(check => check.conflictingTotals) || (checks.length > 1 && checks.some(check => !check.usable)) ||
    unreconciledMixedPhoto(receipt, checks)
}

function positiveYen(value: unknown): number[] {
  const n = yen(value)
  return n != null && n > 0 ? [n] : []
}

function summaryCashOutTotals(summary: unknown): number[] {
  // Only a printed amount label immediately followed by explicit yen is evidence.
  // A slip heading, supplier total, date or document number is not the slip amount.
  if (typeof summary !== 'string') return []
  const bounded = summary.slice(0, 2048).normalize('NFKC')
  const digits = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)`
  const amount = String.raw`(¥\s*${digits}(?:\s*円)?|${digits}\s*円)`
  const printed = new RegExp(String.raw`(?:今回出金額|レジ出金額)[」』]?\s*[:=]?\s*${amount}(?![./]\d)(?=$|[\s/。、;:|()」』】])`, 'g')
  return [...bounded.matchAll(printed)].flatMap(match =>
    summary.length > 2048 && match.index + match[0].length === bounded.length ? [] : positiveYen(match[1]))
}

export function classifiedPettyCashEvidence(analysis: LineImageAnalysisResult | null | undefined) {
  if (!analysis || looksLikeSalesSettlementReceipt(analysis.receipt)) return null
  const evidence = receiptDocumentEvidence(analysis)
  if (!evidence) return null
  const slips = evidence.sources.filter(hasPrintedCashOutSlipMarker)
  return {
    suppliers: evidence.sources.filter(doc => !isCashOutSlipReceiptElement(doc) && doc.storeName?.trim()),
    slipTotals: [...new Set([
      ...positiveYen(evidence.cashOutSlipAmount),
      ...evidence.summaries.flatMap(summaryCashOutTotals),
      ...slips.flatMap(doc => positiveYen(readAmounts(null, doc)[0])),
    ])],
    hasPrintedSlip: slips.length > 0,
  }
}

type ClassificationEvidence = NonNullable<ReturnType<typeof classifiedPettyCashEvidence>>

function preservesClassifiedDocuments(receipt: LineImageReceiptAnalysis | null, evidence: ClassificationEvidence) {
  if (evidence.slipTotals.length) {
    const total = extractExpenseFromReceipt(receipt)?.amount
    if (evidence.slipTotals.some(amount => amount !== total)) return false
  }
  // Store-name corrections on an ordinary single receipt are expected. Multiple
  // supplier documents, however, must each survive as a separate document.
  if (evidence.suppliers.length < 2) return true
  if (!receipt?.subReceipts?.length) return false
  const supplier = (doc: LineImageReceiptAnalysis) => doc.storeName?.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
  const remaining = receipt.subReceipts.filter(doc => !isCashOutSlipReceiptElement(doc))
  for (const source of evidence.suppliers) {
    const name = supplier(source)
    const repeatedSupplier = evidence.suppliers.some(other => other !== source && supplier(other) === name)
    const match = remaining.findIndex(doc => {
      if (supplier(doc) !== name || (source.date && doc.date && source.date !== doc.date)) return false
      if (!repeatedSupplier) return true
      // For several receipts from the same supplier, do not reuse a different
      // priced document as another copy of the one already matched.
      const [sourceGross] = readAmounts(null, source)
      const [readGross] = readAmounts(null, doc)
      return sourceGross == null || sourceGross === readGross
    })
    if (match < 0) return false
    remaining.splice(match, 1)
  }
  return true
}

export function preservePettyCashClassification(
  read: PettyCashImageRead,
  original: LineImageReceiptAnalysis | null,
  sources: ClassificationEvidence[],
) {
  const receipt = read.analysis?.receipt ?? null
  if (receipt && sources.some(source => !preservesClassifiedDocuments(receipt, source))) {
    return { receipt: null, blockOriginalFallback: true }
  }
  return {
    receipt,
    blockOriginalFallback: read.blockOriginalFallback || hasContradictoryPettyCashTotals(original) ||
      sources.some(source => !preservesClassifiedDocuments(original, source)),
  }
}

function inspectExpensePayload(payload: unknown) {
  const body = fields(payload)
  const list = Array.isArray(payload) ? payload : body?.receipts ?? (Array.isArray(body?.receipt) ? body.receipt : null)
  const raw: Fields | null = Array.isArray(list) && list.length > 0
    ? { ...body, kind: body?.kind ?? 'receipt', receipts: list.map(source => fields(source)?.receipt ?? source) }
    : body
  if (!raw || (raw.kind !== 'receipt' && raw.kind !== 'general')) return null
  if (raw.kind === 'general') return { analysis: null, documents: [], namedSuppliers: 0, supplierTotal: null, slipTotals: [], slipConflict: false, usable: false, complete: false, hold: true, nonReceipt: true }
  // The expense prompt defines receipts[] as the individual source documents;
  // the top-level receipt only repeats the first. Never validate a combined tax basis.
  const sources = Array.isArray(raw.receipts) && raw.receipts.length > 0 ? raw.receipts : [raw.receipt]
  let analysis = normalizeLineImageAnalysisResult(raw)
  const reads = sources.map(source => {
    const doc = fields(source)
    return { raw: doc, receipt: normalizeLineImageReceiptAnalysis(doc) }
  })
  const suppliers = reads.filter(({ receipt }) => !receipt || !isCashOutSlipReceiptElement(receipt))
  const selected = suppliers.length ? suppliers : reads
  if (analysis && sources.length > 1 && selected.length === 1) {
    // When a supplier and a cash-out slip are co-photographed, prefer the
    // standalone supplier evidence over the top-level summary receipt.
    analysis = { ...analysis, receipt: selected[0].receipt }
  }
  const documents = selected.map(({ raw, receipt }) => inspectDocument(receipt, raw))
  const namedSuppliers = suppliers.filter(({ receipt }) => receipt?.storeName?.trim()).length
  // A combined cash-out slip corroborates the supplier sum only. It is never
  // part of the expense, and its tax/lines are not supplier evidence.
  const slipTotals = suppliers.length ? [...new Set([
    ...positiveYen(raw.cash_out_slip_amount),
    ...summaryCashOutTotals(raw.summary),
    ...reads.flatMap(({ raw, receipt }) => receipt && hasPrintedCashOutSlipMarker(receipt)
      ? positiveYen(readAmounts(raw, receipt)[0]) : []),
  ])] : []
  const supplierTotal = documents.every(doc => doc.amountAnchor != null)
    ? documents.reduce((sum, doc) => sum + doc.amountAnchor!, 0) : null
  const slipConflict = supplierTotal != null && slipTotals.some(total => total !== supplierTotal)
  const hold = slipConflict || documents.some(doc => doc.conflictingTotals) ||
    (selected.length > 1 && (!documents.every(doc => doc.usable) || analysis?.receipt?.subReceipts?.length !== selected.length)) ||
    unreconciledMixedPhoto(analysis?.receipt ?? null, documents)
  const usable = !!analysis?.receipt && !hold && documents.every(doc => doc.usable)
  return { analysis, documents, namedSuppliers, supplierTotal, slipTotals, slipConflict, usable, complete: usable && documents.every(doc => doc.complete), hold, nonReceipt: false }
}

type Inspection = NonNullable<ReturnType<typeof inspectExpensePayload>>
function corroboratesReview(terra: Inspection, sol: Inspection): boolean {
  if (!sol.complete || looksLikeSalesSettlementReceipt(sol.analysis?.receipt ?? null)) return false
  if (terra.documents.length === 0) return true
  if (terra.documents.length !== sol.documents.length) return false
  // Compare to a separate document at most once; accept whole Sol readings, never mix fields.
  const matchesDocuments = (requireAmounts: boolean) => {
    const remaining = [...sol.documents]
    return terra.documents.every(original => {
      const match = remaining.findIndex(review => {
        if (!requireAmounts) return !!original.supplier && original.supplier === review.supplier
        if (original.supplier && original.supplier !== review.supplier) return false
        const sharedAmounts = original.amounts.flatMap((amount, i) =>
          amount != null && review.amounts[i] != null ? [amount === review.amounts[i]] : [])
        if (original.conflictingTotals) return sharedAmounts.filter(Boolean).length >= 2
        return sharedAmounts.every(Boolean)
      })
      if (match < 0) return false
      remaining.splice(match, 1)
      return true
    })
  }
  if (!terra.slipConflict) return matchesDocuments(true)
  if (sol.slipTotals.length < terra.slipTotals.length || !matchesDocuments(false)) return false
  // Resolve with a balanced independent read, anchored either to the original
  // suppliers or to the same independently read printed slip total.
  return matchesDocuments(true) || (terra.documents.every(doc => doc.usable) &&
    terra.slipTotals.every(total => total === sol.slipTotals[0]))
}

function allowsAzure(failure: LineImageVisionFailure | null): boolean {
  if (!failure) return false
  if (['openai_missing_api_key', 'openai_network_error', 'openai_timeout'].includes(failure.stage)) return true
  const status = failure.httpStatus ?? 0
  return failure.stage === 'openai_http_error' && ([401, 402, 403, 404, 408, 429].includes(status) || status >= 500)
}

function expenseVisionPrompt(addition: string): string {
  return [
    'あなたは小口経費の画像読取担当です。横・逆向きの画像は正立にして読みます。',
    'JSONオブジェクトだけを返してください。売上集計・予約・メニューは対象外。対象書類は kind="receipt"、対象外は kind="general"。売上精算票は登録対象外と識別できるよう kind="receipt" とし、印字された日計精算・営業日・純売上等の見出しを summary と receipt.items に残してください。未確認の数値を推測しないでください。',
    '{"kind":"receipt|general","summary":"string","receipt_confidence":0.0,"cash_out_slip_amount":"string|null","receipt":{"store_name":"string|null","store_phone":"string|null","date":"string|null","net_sales":"string|null","tax_amount":"string|null","gross_sales":"string|null","items":["string"],"line_items":[{"name":"string|null","price":"string|null","rate":10}],"tax_breakdown":[{"rate":10,"total":"string|null","tax":"string|null"}]}}',
    addition,
    '別紙のレジ出金伝票が併写されている場合、印字「今回出金額」を cash_out_slip_amount に独立して記録してください。無い・読めない場合は null。仕入先の合計を転記せず、伝票は receipts に含めないでください。両者が不一致でも、印字の金額を調整しないでください。',
  ].join('\n')
}

async function readOpenAIExpense(options: RoutingOptions, addition: string, model: string, deadlineMs: number) {
  const result = await requestOpenAIVisionText(options.bytes, options.contentType, options.fileName, options.openAiKey,
    expenseVisionPrompt(addition), model, 30_000, 4000, undefined, 600, deadlineMs)
  if (result.usage) await options.recordUsage('openai', model, result.usage)
  return { failure: result.failure, read: result.content ? inspectExpensePayload(parseFirstJsonObject(result.content)) : null }
}

function requestExpenseReview(options: RoutingOptions, addition: string, deadlineMs: number) {
  const instructions = [addition,
    '【独立再確認】前の読取値は使わず、この画像の印字から明細・税率・支払合計を確認してください。読めない値は null。別の仕入先・税込と税抜・預り金と支払額を混ぜないでください。',
  ].join('\n')
  return readOpenAIExpense(options, instructions, RECEIPT_REVIEW_MODEL, deadlineMs)
}

/** An explicit, already-reserved user request always reads with Sol, never with a fallback. */
export async function rereadPettyCashReceiptWithSol(options: RoutingOptions, deadlineMs: number): Promise<LineImageAnalysisResult | null> {
  const { read, failure } = await requestExpenseReview(options, EXPENSE_RECEIPT_PROMPT_ADDITION,
    Math.min(deadlineMs, Date.now() + 25_000))
  if (failure || !read?.complete || looksLikeSalesSettlementReceipt(read.analysis?.receipt ?? null)) return null
  return read.analysis
}

/** One router per image, shared across all of that image's LINE petty-cash entry cases. */
export function createPettyCashReceiptRouter(options: RoutingOptions) {
  const reads = new Map<string, Promise<PettyCashImageRead>>()
  let startedAt: number | undefined
  let reviewed = false

  async function run(addition: string): Promise<PettyCashImageRead> {
    // Preserve the separate sales deadlines. Expense has its own budget from its first
    // dedicated call (which can be after classification); never reset it on reuse.
    const start = startedAt ??= Date.now()
    const terra = await readOpenAIExpense(options, addition, OPENAI_RECEIPT_VISION_MODEL, start + 30_000)
    if (allowsAzure(terra.failure) && options.azure?.projectEndpoint && options.azure.apiKey) {
      const { projectEndpoint, apiKey, deployment = AZURE_FOUNDRY_VISION_MODEL } = options.azure
      const result = await analyzeExpenseReceiptWithAzureFoundry(options.bytes, options.contentType, options.fileName,
        projectEndpoint, apiKey, deployment, addition, {
          recordAzureUsage: (usage) => options.recordUsage('azure_openai', deployment, usage),
          hasRawAmountConflict: (payload) => {
            const root = fields(payload)
            return inspectExpensePayload(root ? { ...root, kind: 'receipt' } : payload)?.hold ?? false
          },
        })
      const receipt = result.analysis?.receipt
      const hold = result.failure?.stage === 'azure_foundry_expense_amount_conflict' || hasContradictoryPettyCashTotals(receipt ?? null)
      const usable = looksLikeSalesSettlementReceipt(receipt ?? null) || (receipt && inspectDocument(receipt, null).usable) ||
        (receipt?.subReceipts?.length && !hold)
      return { analysis: !hold && usable ? result.analysis : null, failure: result.failure, blockOriginalFallback: hold }
    }
    const initial = terra.read
    if (!initial) return { analysis: null, failure: terra.failure, blockOriginalFallback: false }
    if (initial.nonReceipt) return { analysis: null, failure: null, blockOriginalFallback: true }
    // A settlement passed to the early petty path must still fall through to sales.
    if (looksLikeSalesSettlementReceipt(initial.analysis?.receipt ?? null)) {
      return { analysis: initial.analysis, failure: null, blockOriginalFallback: false }
    }
    if (!initial.complete && !reviewed && Date.now() < start + 50_000) {
      reviewed = true // reserve before awaiting the wire call; 429/abort cannot release it
      const sol = await requestExpenseReview(options, addition, start + 50_000)
      if (sol.read && corroboratesReview(initial, sol.read)) {
        return { analysis: sol.read.analysis, failure: null, blockOriginalFallback: false }
      }
      // A separately identified supplier is evidence even when its item/tax read is incomplete.
      if (sol.read && !looksLikeSalesSettlementReceipt(sol.read.analysis?.receipt ?? null) && (
        sol.read.namedSuppliers > initial.documents.length ||
        (sol.read.namedSuppliers > 0 && initial.namedSuppliers > sol.read.documents.length) ||
        sol.read.slipTotals.some(total => total !== initial.supplierTotal) ||
        (initial.documents.length > 1 && sol.read.complete)
      )) {
        return { analysis: null, failure: null, blockOriginalFallback: true }
      }
    }
    const analysis = initial.usable ? initial.analysis : null
    return { analysis, failure: null, blockOriginalFallback: initial.hold }
  }

  return (addition = EXPENSE_RECEIPT_PROMPT_ADDITION): Promise<PettyCashImageRead> => {
    let read = reads.get(addition)
    if (!read) {
      read = run(addition)
      reads.set(addition, read)
    }
    return read
  }
}
