import type { LineImageAnalysisResult, LineImageVisionFailure } from '../../_shared/receipt_types.ts'
import { GROQ_VISION_BASE64_MAX_BYTES } from '../../_shared/receipt_types.ts'
import {
  normalizeInlineText,
  normalizeLineImageAnalysisResult,
  parseFirstJsonObject,
  salvageLineImageAnalysisResultFromText,
} from './receipt_parse.ts'
import { buildReceiptVisionSystemPrompt } from '../../_shared/receipt_prompt.ts'

const VISION_IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png'])
export const GROQ_VISION_MODEL = 'qwen/qwen3.6-27b'
export const AZURE_FOUNDRY_VISION_MODEL = 'gpt-5.4-nano'
export const OPENAI_RECEIPT_VISION_MODEL = 'gpt-6.1-terra'
export const RECEIPT_REVIEW_MODEL = 'gpt-6.2-sol'

function isVisionAnalyzableImageMime(contentType: string | null): boolean {
  return VISION_IMAGE_MIME_TYPES.has(String(contentType ?? '').trim().toLowerCase())
}

/** 同じ画像バイト列の base64 を1リクエスト内で使い回すキャッシュ。 */
const visionImageBase64Cache = new WeakMap<Uint8Array, string>()

/**
 * 画像バイト列を base64 化する（同一 Uint8Array なら再エンコードしない）。
 *
 * 1枚のレシートは Gemini Flash → Pro再判定 → Azure → Claude → 各種リトライと
 * 最大7回まで同じ画像を渡すため、数MBの中間文字列を毎回作ると worker の CPU を
 * 食い潰す。Edge Runtime が「CPU Time exceeded」で worker を落とすと処理途中の
 * レシートは返信されず、LINE から見て無反応になる（2026-08-12〜13 に実発生）。
 *
 * ※ 呼び出し側は渡した配列を書き換えないこと（書き換えてもキャッシュは更新されない）。
 */
export function encodeVisionImageBase64(bytes: Uint8Array): string {
  const cached = visionImageBase64Cache.get(bytes)
  if (cached !== undefined) return cached
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  const encoded = btoa(binary)
  visionImageBase64Cache.set(bytes, encoded)
  return encoded
}

/** AI解析1回の実測トークン使用量（課金推定用）。output は思考トークン込みの課金対象出力。 */
export type LineImageVisionUsage = {
  inputTokens: number
  cachedTokens?: number
  outputTokens: number
  thinkingTokens: number | null
  totalTokens: number
}

type ExpenseVisionFallbackOptions = {
  geminiApiKey?: string | null
  geminiModel?: string | null
  recordAzureUsage?: (usage: LineImageVisionUsage) => Promise<void>
  hasRawAmountConflict?: (payload: unknown) => boolean
}

type ExpenseVisionResult = {
  analysis: LineImageAnalysisResult | null
  failure: LineImageVisionFailure | null
  usage?: LineImageVisionUsage | null
  /** Azure結果が不完全な西友票だけで使うGemini救済分。呼び出し側で別プロバイダーとして記録する。 */
  fallbackUsage?: LineImageVisionUsage | null
}

function toTokenCount(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

/** Gemini レスポンスの usageMetadata から実測トークンを取り出す。 */
function extractGeminiUsage(payload: unknown): LineImageVisionUsage | null {
  const u = (payload as { usageMetadata?: Record<string, unknown> })?.usageMetadata
  if (!u || typeof u !== 'object') return null
  const input = toTokenCount(u.promptTokenCount)
  const total = toTokenCount(u.totalTokenCount)
  const thinking = u.thoughtsTokenCount == null ? null : toTokenCount(u.thoughtsTokenCount)
  // 課金対象の出力は「思考込み」。candidatesTokenCount が思考を含む版/含まない版があるため、
  // total - prompt で堅牢に算出する（APIの版差を吸収）。
  const output = Math.max(0, total - input)
  if (input <= 0 && total <= 0) return null
  return { inputTokens: input, outputTokens: output, thinkingTokens: thinking, totalTokens: total }
}

/** Groq（OpenAI互換）レスポンスの usage から実測トークンを取り出す。 */
function extractGroqUsage(payload: unknown): LineImageVisionUsage | null {
  const u = (payload as { usage?: Record<string, unknown> })?.usage
  if (!u || typeof u !== 'object') return null
  const input = toTokenCount(u.prompt_tokens)
  const output = toTokenCount(u.completion_tokens)
  const total = toTokenCount(u.total_tokens) || (input + output)
  if (input <= 0 && output <= 0 && total <= 0) return null
  return { inputTokens: input, outputTokens: output, thinkingTokens: null, totalTokens: total }
}

/** OpenAI / Azure Responses API の usage から実測トークンを取り出す。 */
function extractResponsesUsage(payload: unknown): LineImageVisionUsage | null {
  const u = (payload as { usage?: Record<string, unknown> })?.usage
  if (!u || typeof u !== 'object') return null
  const input = toTokenCount(u.input_tokens)
  const output = toTokenCount(u.output_tokens)
  const total = toTokenCount(u.total_tokens) || (input + output)
  const details = u.output_tokens_details as Record<string, unknown> | undefined
  const thinking = details?.reasoning_tokens == null ? null : toTokenCount(details.reasoning_tokens)
  if (input <= 0 && output <= 0 && total <= 0) return null
  const inputDetails = u.input_tokens_details as Record<string, unknown> | undefined
  const cachedTokens = Math.min(input, toTokenCount(inputDetails?.cached_tokens))
  return { inputTokens: input, outputTokens: output, thinkingTokens: thinking, totalTokens: total,
    ...(cachedTokens > 0 ? { cachedTokens } : {}) }
}

function extractResponsesOutputText(payload: unknown): string {
  const direct = (payload as { output_text?: unknown })?.output_text
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  const output = (payload as { output?: unknown })?.output
  const messages = Array.isArray(output) ? output : []
  const parts: string[] = []
  for (const message of messages) {
    const content = (message as { content?: unknown })?.content
    for (const part of (Array.isArray(content) ? content : [])) {
      const text = (part as { text?: unknown })?.text
      if (typeof text === 'string' && text.trim()) parts.push(text)
    }
  }
  return parts.join('\n').trim()
}

export function isTransientLineImageVisionFailure(
  failure: LineImageVisionFailure | null | undefined,
): boolean {
  if (!failure) return false
  const status = Number(failure.httpStatus ?? 0)
  if (status === 429 || status >= 500) return true
  return /(?:network_error|fetch_error|timeout|invalid_json|empty_content|unparsable_model_output)$/.test(
    String(failure.stage ?? ''),
  )
}

/** Groq側の障害・設定不整合なら、入力画像自体の不備を除いて別プロバイダーへ退避する。 */
export function shouldFallbackLineImageVisionFailure(
  failure: LineImageVisionFailure | null | undefined,
): boolean {
  if (!failure) return false
  return !/^(?:invalid_image_size|unsupported_mime)$/.test(String(failure.stage ?? ''))
}

export async function analyzeLineImageWithGroqScout(
  bytes: Uint8Array,
  contentType: string | null,
  fileName: string,
  groqApiKey: string,
  systemPromptAddition = '',
  timeoutMs = 25000,
  retryDelayMs = 600,
): Promise<{ analysis: LineImageAnalysisResult | null; failure: LineImageVisionFailure | null; usage?: LineImageVisionUsage | null }> {
  if (!groqApiKey) {
    return { analysis: null, failure: { stage: 'missing_api_key', message: 'GROQ_API_KEY is missing.' } }
  }
  if (bytes.byteLength <= 0 || bytes.byteLength > GROQ_VISION_BASE64_MAX_BYTES) {
    return {
      analysis: null,
      failure: { stage: 'invalid_image_size', message: `Image bytes out of range: ${bytes.byteLength}` },
    }
  }
  const mime = String(contentType ?? '').trim().toLowerCase()
  if (!isVisionAnalyzableImageMime(mime)) {
    return {
      analysis: null,
      failure: { stage: 'unsupported_mime', message: `Unsupported image mime: ${mime || '(empty)'}` },
    }
  }

  const imageDataUrl = `data:${mime};base64,${encodeVisionImageBase64(bytes)}`
  const requestBody = JSON.stringify({
    model: GROQ_VISION_MODEL,
    response_format: { type: 'json_object' },
    temperature: 0.1,
    // 経費(line_items)など明細つきJSONが途中切断されないよう余裕を持たせる
    // （max_tokensは上限であり実出力分しか課金されない。380では明細つきで切れる）。
    max_tokens: 1500,
    messages: [
      {
        role: 'system',
        content: buildReceiptVisionSystemPrompt(systemPromptAddition),
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: `この画像を解析してください。ファイル名: ${fileName || '(unknown)'}` },
          { type: 'image_url', image_url: { url: imageDataUrl } },
        ],
      },
    ],
  })

  // Groq はスパイク時に 503/500/429 を一時的に返すことがある（実障害: 2026-07-01 bistrocavacava の
  // レシートが 503 で保存されず消失。Groq単独店はフォールバック先が無いためそのまま取りこぼす）。
  // 一過性の 5xx/429・ネットワーク断だけ、短い待機で1回だけ再試行する。恒久エラー(4xx)は再試行しない。
  const maxAttempts = 2
  let response: Response | null = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController()
    const boundedTimeoutMs = Math.max(250, Math.min(timeoutMs, 60000))
    const timer = setTimeout(() => controller.abort(), boundedTimeoutMs)
    try {
      response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${groqApiKey}`,
          'Content-Type': 'application/json',
        },
        body: requestBody,
        signal: controller.signal,
      })
    } catch (e) {
      const timedOut = controller.signal.aborted
      if (attempt < maxAttempts) {
        console.error(
          timedOut ? 'Groq image vision timeout, retrying:' : 'Groq image vision network error, retrying:',
          String(e).slice(0, 200),
        )
        if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs))
        continue
      }
      return {
        analysis: null,
        failure: {
          stage: timedOut ? 'groq_timeout' : 'groq_network_error',
          message: timedOut
            ? `Groq image vision timed out after ${boundedTimeoutMs}ms`
            : String(e).slice(0, 300),
        },
      }
    } finally {
      clearTimeout(timer)
    }

    if (response.ok) break

    const transient = response.status === 429 || response.status >= 500
    if (transient && attempt < maxAttempts) {
      const errBody = await response.text().catch(() => '')
      console.error('Groq image vision transient error, retrying:', response.status, errBody.slice(0, 200))
      if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs))
      continue
    }

    const err = await response.text()
    console.error('Groq image vision failed:', response.status, err)
    return {
      analysis: null,
      failure: {
        stage: 'groq_http_error',
        httpStatus: response.status,
        message: normalizeInlineText(err).slice(0, 500) || 'Groq API request failed.',
      },
    }
  }

  if (!response) {
    return { analysis: null, failure: { stage: 'groq_http_error', message: 'Groq API request failed.' } }
  }

  // response.ok でも本文が空/切断されていて JSON として不正な場合がある（Groq側の一過性障害）。
  // ここで例外を投げると呼び出し元まで伝播し「レシート処理中にエラーが発生しました」を返してしまうため、
  // 5xx/429 と同様に failure として扱う（未捕捉例外にしない）。
  // deno-lint-ignore no-explicit-any
  let json: any
  try {
    json = await response.json()
  } catch (e) {
    console.error('Groq image vision response JSON parse failed:', String(e).slice(0, 200))
    return {
      analysis: null,
      failure: { stage: 'groq_invalid_json', message: String(e).slice(0, 300) },
    }
  }
  const usage = extractGroqUsage(json)
  const content = String(json?.choices?.[0]?.message?.content ?? '').trim()
  if (!content) {
    return { analysis: null, failure: { stage: 'empty_model_content', message: 'Groq response content is empty.' }, usage }
  }

  const extracted = parseFirstJsonObject(content)
  if (extracted && typeof extracted === 'object') {
    const normalized = normalizeLineImageAnalysisResult(extracted as Record<string, unknown>)
    if (normalized) return { analysis: normalized, failure: null, usage }
  }

  const salvaged = salvageLineImageAnalysisResultFromText(content)
  if (salvaged) {
    return { analysis: salvaged, failure: null, usage }
  }

  const fallbackSummary = normalizeInlineText(content).slice(0, 240)
  if (!fallbackSummary) {
    return {
      analysis: null,
      failure: { stage: 'unparsable_model_output', message: 'Groq response could not be parsed.' },
      usage,
    }
  }
  return { analysis: { summary: fallbackSummary, receipt: null, receiptModelConfidence: null }, failure: null, usage }
}

type VisionTextResult = {
  content: string | null
  failure: LineImageVisionFailure | null
  usage?: LineImageVisionUsage | null
}

type ResponsesVisionTransport = {
  endpoint: string
  headers: Record<string, string>
  model: string
  systemPrompt: string
  providerName: 'Azure Foundry' | 'OpenAI'
  failurePrefix: 'azure_foundry' | 'openai'
  deadlineMs?: number
  requestOptions?: { store: false; reasoning: { effort: 'low' } }
}

/** Request raw Azure vision JSON so each document reader can validate its own schema. */
export async function requestAzureFoundryVisionText(
  bytes: Uint8Array,
  contentType: string | null,
  fileName: string,
  projectEndpoint: string,
  apiKey: string,
  systemPrompt: string,
  deployment = AZURE_FOUNDRY_VISION_MODEL,
  timeoutMs = 40000,
  maxOutputTokens = 4000,
  detailImage?: { bytes: Uint8Array; contentType: string },
  retryDelayMs = 600,
): Promise<VisionTextResult> {
  if (!projectEndpoint || !apiKey) {
    return { content: null, failure: { stage: 'azure_foundry_missing_config', message: 'Azure Foundry endpoint or API key is missing.' } }
  }
  return requestResponsesVisionText(bytes, contentType, fileName, {
    endpoint: `${projectEndpoint.replace(/\/+$/, '')}/openai/v1/responses`,
    headers: { 'api-key': apiKey },
    model: deployment || AZURE_FOUNDRY_VISION_MODEL,
    systemPrompt,
    providerName: 'Azure Foundry',
    failurePrefix: 'azure_foundry',
  }, timeoutMs, maxOutputTokens, detailImage, retryDelayMs)
}

/** Request OpenAI vision JSON without changing a document reader's extraction rules. */
export async function requestOpenAIVisionText(
  bytes: Uint8Array,
  contentType: string | null,
  fileName: string,
  apiKey: string,
  systemPrompt: string,
  model = OPENAI_RECEIPT_VISION_MODEL,
  timeoutMs = 30000,
  maxOutputTokens = 4000,
  detailImage?: { bytes: Uint8Array; contentType: string },
  retryDelayMs = 600,
  deadlineMs?: number,
): Promise<VisionTextResult> {
  if (!apiKey) {
    return { content: null, failure: { stage: 'openai_missing_api_key', message: 'OpenAI API key is missing.' } }
  }
  const result = await requestResponsesVisionText(bytes, contentType, fileName, {
    endpoint: 'https://api.openai.com/v1/responses',
    headers: { Authorization: `Bearer ${apiKey}` },
    model: model || OPENAI_RECEIPT_VISION_MODEL,
    systemPrompt,
    providerName: 'OpenAI',
    failurePrefix: 'openai',
    deadlineMs,
    requestOptions: { store: false, reasoning: { effort: 'low' } },
  }, timeoutMs, maxOutputTokens, detailImage, retryDelayMs)
  if (!result.failure && result.content && !parseFirstJsonObject(result.content)) {
    return {
      ...result,
      content: null,
      failure: { stage: 'openai_invalid_json', message: 'OpenAI response content is not a JSON object.' },
    }
  }
  return result
}

/** Shared Responses transport; provider-specific endpoints, auth and defaults stay in the wrappers. */
async function requestResponsesVisionText(
  bytes: Uint8Array,
  contentType: string | null,
  fileName: string,
  transport: ResponsesVisionTransport,
  timeoutMs: number,
  maxOutputTokens: number,
  detailImage: { bytes: Uint8Array; contentType: string } | undefined,
  retryDelayMs: number,
): Promise<VisionTextResult> {
  if (bytes.byteLength <= 0 || bytes.byteLength > GROQ_VISION_BASE64_MAX_BYTES) {
    return { content: null, failure: { stage: 'invalid_image_size', message: `Image bytes out of range: ${bytes.byteLength}` } }
  }
  const mime = String(contentType ?? '').trim().toLowerCase()
  if (!isVisionAnalyzableImageMime(mime)) {
    return { content: null, failure: { stage: 'unsupported_mime', message: `Unsupported image mime: ${mime || '(empty)'}` } }
  }
  const detailMime = String(detailImage?.contentType ?? '').trim().toLowerCase()
  if (detailImage && (!isVisionAnalyzableImageMime(detailMime) ||
    detailImage.bytes.byteLength === 0 || detailImage.bytes.byteLength > GROQ_VISION_BASE64_MAX_BYTES)) {
    return { content: null, failure: { stage: 'invalid_detail_image', message: 'Invalid detail image.' } }
  }

  const { endpoint, providerName, failurePrefix, deadlineMs } = transport
  const remainingMs = () => deadlineMs === undefined ? Infinity : deadlineMs - Date.now()
  const deadlineFailure: VisionTextResult = {
    content: null,
    failure: { stage: `${failurePrefix}_timeout`, message: `${providerName} image vision deadline exceeded.` },
  }
  if (remainingMs() <= 0) return deadlineFailure
  const body = JSON.stringify({
    model: transport.model,
    instructions: transport.systemPrompt,
    input: [{
      role: 'user',
      content: [
        { type: 'input_text', text: `この画像を解析し、結果は必ず有効な JSON オブジェクトのみで返してください。ファイル名: ${fileName || '(unknown)'}` },
        { type: 'input_image', image_url: `data:${mime};base64,${encodeVisionImageBase64(bytes)}`, detail: 'high' },
        ...(detailImage ? [{
          type: 'input_image', image_url: `data:${detailMime};base64,${encodeVisionImageBase64(detailImage.bytes)}`, detail: 'high',
        }] : []),
      ],
    }],
    text: { format: { type: 'json_object' } },
    max_output_tokens: maxOutputTokens,
    ...transport.requestOptions,
  })

  // A disputed read gets one independent review, not a second fallback chain.
  const maxAttempts = failurePrefix === 'openai' && transport.model === RECEIPT_REVIEW_MODEL ? 1 : 2
  let response: Response | null = null
  let json: unknown = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // LINE初回のみ、画像準備・再試行待ちも含む共通期限を各回の下限より優先する。
    const remaining = remainingMs()
    if (remaining <= 0) return deadlineFailure
    const controller = new AbortController()
    const boundedTimeoutMs = Math.min(remaining, Math.max(250, Math.min(timeoutMs, 60000)))
    const timer = setTimeout(() => controller.abort(), boundedTimeoutMs)
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { ...transport.headers, 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      })
      if (remainingMs() <= 0) {
        controller.abort()
        return deadlineFailure
      }
      if (response.ok) {
        try {
          // Keep the deadline active until the response body has arrived as well.
          json = await response.json()
        } catch (error) {
          if (remainingMs() <= 0) return deadlineFailure
          if (controller.signal.aborted || !(error instanceof SyntaxError)) throw error
          return { content: null, failure: { stage: `${failurePrefix}_invalid_json`, message: `${providerName} response is not valid JSON.` } }
        }
      } else {
        // Only the HTTP status is needed; do not retain or log provider error bodies.
        await response.body?.cancel().catch(() => {})
      }
    } catch {
      const timedOut = controller.signal.aborted
      if (remainingMs() <= 0) return deadlineFailure
      if (attempt < maxAttempts) {
        if (remainingMs() <= retryDelayMs) return deadlineFailure
        console.error(timedOut ? `${providerName} image vision timeout, retrying` : `${providerName} image vision network error, retrying`)
        if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
        continue
      }
      return {
        content: null,
        failure: {
          stage: timedOut ? `${failurePrefix}_timeout` : `${failurePrefix}_network_error`,
          message: timedOut ? `${providerName} image vision timed out after ${boundedTimeoutMs}ms` : `${providerName} image vision network request failed.`,
        },
      }
    } finally {
      clearTimeout(timer)
    }
    if (remainingMs() <= 0) return { ...deadlineFailure, usage: extractResponsesUsage(json) }
    if (response.ok) break
    const transient = response.status === 429 || response.status >= 500
    if (transient && attempt < maxAttempts) {
      if (remainingMs() <= retryDelayMs) return deadlineFailure
      console.error(`${providerName} image vision transient error, retrying:`, response.status)
      if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
      continue
    }
    console.error(`${providerName} image vision failed:`, response.status)
    return {
      content: null,
      failure: {
        stage: `${failurePrefix}_http_error`,
        httpStatus: response.status,
        message: `${providerName} API request failed (HTTP ${response.status}).`,
      },
    }
  }
  if (!response) return { content: null, failure: { stage: `${failurePrefix}_http_error`, message: `${providerName} API request failed.` } }

  const usage = extractResponsesUsage(json)
  const fields = json && typeof json === 'object' ? json as Record<string, unknown> : {}
  const output = Array.isArray(fields.output) ? fields.output : []
  const refused = output.some((item) => {
    const parts = (item as { content?: unknown })?.content
    return Array.isArray(parts) && parts.some((part) =>
      part?.type === 'refusal' || (typeof part?.refusal === 'string' && part.refusal.trim()),
    )
  })
  if (refused) {
    return { content: null, failure: { stage: `${failurePrefix}_refusal`, message: `${providerName} declined to read this image.` }, usage }
  }
  const unfinishedOutput = output.some((item) => {
    const status = (item as { status?: unknown })?.status
    return typeof status === 'string' && status !== 'completed'
  })
  if ((typeof fields.status === 'string' && fields.status !== 'completed') ||
    fields.incomplete_details != null || fields.error != null || unfinishedOutput) {
    return { content: null, failure: { stage: `${failurePrefix}_incomplete_response`, message: `${providerName} response was not completed.` }, usage }
  }
  const content = extractResponsesOutputText(json)
  if (!content) {
    return { content: null, failure: { stage: `${failurePrefix}_empty_content`, message: `${providerName} response content is empty.` }, usage }
  }
  return { content, failure: null, usage }
}

/** Azure AI Foundry の Responses API を使う標準レシート画像解析。 */
export async function analyzeLineImageWithAzureFoundry(
  bytes: Uint8Array,
  contentType: string | null,
  fileName: string,
  projectEndpoint: string,
  apiKey: string,
  deployment = AZURE_FOUNDRY_VISION_MODEL,
  systemPromptAddition = '',
  timeoutMs = 40000,
  retryDelayMs = 600,
  hasRawAmountConflict?: (payload: unknown) => boolean,
): Promise<{ analysis: LineImageAnalysisResult | null; failure: LineImageVisionFailure | null; usage?: LineImageVisionUsage | null }> {
  const { content, ...requestResult } = await requestAzureFoundryVisionText(
    bytes, contentType, fileName, projectEndpoint, apiKey,
    buildReceiptVisionSystemPrompt(systemPromptAddition), deployment, timeoutMs,
    // 商品行の多い経費レシートでも明細が途中で切れない既存上限を維持する。
    4000, undefined, retryDelayMs,
  )
  if (!content) return { analysis: null, ...requestResult }
  const { usage } = requestResult
  const extracted = parseFirstJsonObject(content)
  if (extracted && typeof extracted === 'object') {
    if (hasRawAmountConflict?.(extracted)) {
      return { analysis: null, failure: { stage: 'azure_foundry_expense_amount_conflict', message: 'レシートの金額が一致しません。' }, usage }
    }
    const normalized = normalizeLineImageAnalysisResult(extracted as Record<string, unknown>)
    if (normalized) return { analysis: normalized, failure: null, usage }
  }
  const salvaged = salvageLineImageAnalysisResultFromText(content)
  if (salvaged) return { analysis: salvaged, failure: null, usage }
  const fallbackSummary = normalizeInlineText(content).slice(0, 240)
  if (!fallbackSummary) {
    return { analysis: null, failure: { stage: 'azure_foundry_unparsable_model_output', message: 'Azure Foundry response could not be parsed.' }, usage }
  }
  return { analysis: { summary: fallbackSummary, receipt: null, receiptModelConfidence: null }, failure: null, usage }
}

/** OpenAI Luna に既存の共通・店舗別レシート規則を渡して解析する。 */
export async function analyzeLineImageWithOpenAI(
  bytes: Uint8Array,
  contentType: string | null,
  fileName: string,
  apiKey: string,
  systemPromptAddition = '',
  model = OPENAI_RECEIPT_VISION_MODEL,
  timeoutMs = 30000,
  retryDelayMs = 600,
  deadlineMs?: number,
): Promise<{ analysis: LineImageAnalysisResult | null; failure: LineImageVisionFailure | null; usage?: LineImageVisionUsage | null }> {
  const { content, ...requestResult } = await requestOpenAIVisionText(
    bytes, contentType, fileName, apiKey,
    buildReceiptVisionSystemPrompt(systemPromptAddition), model, timeoutMs,
    4000, undefined, retryDelayMs, deadlineMs,
  )
  if (!content) return { analysis: null, ...requestResult }
  const { usage } = requestResult
  const extracted = parseFirstJsonObject(content)
  if (extracted && typeof extracted === 'object') {
    const normalized = normalizeLineImageAnalysisResult(extracted as Record<string, unknown>)
    if (normalized) return { analysis: normalized, failure: null, usage }
  }
  const salvaged = salvageLineImageAnalysisResultFromText(content)
  if (salvaged) return { analysis: salvaged, failure: null, usage }
  const fallbackSummary = normalizeInlineText(content).slice(0, 240)
  if (!fallbackSummary) {
    return { analysis: null, failure: { stage: 'openai_unparsable_model_output', message: 'OpenAI response could not be parsed.' }, usage }
  }
  return { analysis: { summary: fallbackSummary, receipt: null, receiptModelConfidence: null }, failure: null, usage }
}

function mergeVisionUsage(...items: Array<LineImageVisionUsage | null | undefined>): LineImageVisionUsage | null {
  let inputTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  let thinkingTokens = 0
  let hasThinking = false
  let hasAny = false
  for (const item of items) {
    if (!item) continue
    hasAny = true
    inputTokens += item.inputTokens
    outputTokens += item.outputTokens
    totalTokens += item.totalTokens
    if (item.thinkingTokens != null) {
      hasThinking = true
      thinkingTokens += item.thinkingTokens
    }
  }
  return hasAny ? { inputTokens, outputTokens, totalTokens, thinkingTokens: hasThinking ? thinkingTokens : null } : null
}

function isCashOutLikeText(text: string): boolean {
  return /レジ出金|出金伝票|今回出金額|現金出金|小口出金/.test(text)
}

function hasSupplierReceiptEvidence(analysis: LineImageAnalysisResult | null): boolean {
  const receipt = analysis?.receipt
  if (!receipt) return false
  const storeName = String(receipt.storeName ?? '').trim()
  // Claudia2 はこのフローでは自店の出金伝票であり、仕入先名には使わない。
  if (storeName && !isCashOutLikeText(storeName) && !/claudia/i.test(storeName)) return true
  const itemText = [
    ...(receipt.items ?? []),
    ...((receipt.lineItems ?? []).map((item) => String(item?.name ?? '').trim()).filter(Boolean)),
  ].join(' ')
  return !!itemText && !isCashOutLikeText(itemText)
}

function isCashOutLikeAnalysis(analysis: LineImageAnalysisResult | null): boolean {
  if (!analysis?.receipt) return false
  // 仕入先レシートの店名・明細が取れているなら、要約文に出金票への言及があっても仕入先を優先する。
  if (hasSupplierReceiptEvidence(analysis)) return false
  const text = [
    analysis.summary ?? '',
    analysis.receipt.storeName ?? '',
    ...(analysis.receipt.items ?? []),
    ...((analysis.receipt.lineItems ?? []).map((it) => String(it?.name ?? '').trim()).filter(Boolean)),
  ].join(' ')
  return isCashOutLikeText(text)
}

function buildExpenseIgnoreCashOutPrompt(
  basePromptAddition: string,
  analysis: LineImageAnalysisResult,
): string {
  const lines = [
    String(basePromptAddition || '').trim(),
    '【再確認・複数伝票対策】画像に複数の紙が写っている場合、店舗自身の「レジ出金」「今回出金額」「出金伝票」「仕入食材」「消耗品」などの紙は完全に無視してください。',
    '【最重要】store_name・line_items・税率は、必ず仕入先の領収書/レシート側だけから読み直してください。レジ出金伝票の科目名を商品名に使ってはいけません。',
  ]
  const storeName = String(analysis.receipt?.storeName || '').trim()
  if (storeName && !isCashOutLikeText(storeName)) {
    lines.push(`【今回の集中対象】仕入先は「${storeName}」側の紙です。この紙の店名・商品名・税率だけを優先して再抽出してください。`)
  }
  const storePhone = String(analysis.receipt?.storePhone || '').trim()
  if (storePhone) {
    lines.push(`【補助手がかり】電話番号「${storePhone}」が見える紙があれば、その紙を仕入先レシートとして優先してください。`)
  }
  return lines.filter(Boolean).join('\n')
}

function buildExpenseSupplierRescuePrompt(basePromptAddition: string): string {
  return [
    String(basePromptAddition || '').trim(),
    '【仕入先レシート救済再解析・最重要】この画像には自店のレジ出金伝票だけでなく、仕入先の領収書／レシートが写っている可能性があります。紙の左右・上下・大きさ・配置では一切判断せず、画像内の各紙を独立して確認してください。',
    '【選択規則】「レジ出金」「今回出金額」「仕入食材」「消耗品」等だけが印字された自店伝票は仕入先レシートに選ばない。仕入先ロゴ、登録番号、電話番号、商品明細、税率別集計、合計のいずれかを持つ紙を優先し、その紙だけから store_name・line_items・税率を抽出すること。',
    '【出力規則】仕入先レシートが1枚でもある場合、必ずその仕入先を receipt.store_name にして kind="receipt" を返す。自店出金票の金額は仕入先レシートの合計との照合にのみ使ってよい。仕入先側が小さくてもロゴ・合計・税率集計を読み直し、空の receipt や自店名だけの receipt を返さないこと。',
  ].join('\n')
}

function isSeiyuExpenseAnalysis(analysis: LineImageAnalysisResult | null): boolean {
  const receipt = analysis?.receipt
  if (!receipt) return false
  const text = [
    analysis.summary ?? '',
    receipt.storeName ?? '',
    receipt.storePhone ?? '',
    ...(receipt.items ?? []),
    ...((receipt.lineItems ?? []).map((item) => String(item?.name ?? '').trim()).filter(Boolean)),
  ].join(' ')
  return /(seiyu|西友|T8011503002037|T4290001110641)/i.test(text)
}

function parseReceiptAmount(value: string | null | undefined): number | null {
  const digits = String(value ?? '').replace(/[^0-9]/g, '')
  if (!digits) return null
  const amount = Number(digits)
  return Number.isFinite(amount) && amount > 0 ? amount : null
}

function needsSeiyuDetailRetry(analysis: LineImageAnalysisResult | null): boolean {
  if (!isSeiyuExpenseAnalysis(analysis)) return false
  const receipt = analysis?.receipt
  if (!receipt) return false
  const rows = (receipt.lineItems ?? []).filter((item) => String(item?.name ?? '').trim())
  // 西友の食品＋レジ袋のような混在票で1商品行しか取れない、または商品価格に小計/合計を
  // 流用している結果は登録に使わず、専用の短い指示で再確認する。
  if (rows.length < 2 || !(receipt.taxBreakdown?.length)) return true
  const aggregateAmounts = new Set([
    parseReceiptAmount(receipt.netSales),
    parseReceiptAmount(receipt.grossSales),
  ].filter((amount): amount is number => amount != null))
  return rows.some((row) => {
    const price = parseReceiptAmount(row?.price)
    return price != null && aggregateAmounts.has(price)
  })
}

/**
 * 小口の通常経路（Gemini Flash）でPro再解析が必要かを判定する。
 * 西友以外は金額が取れていればFlashの結果を採用し、西友だけは明細・税率別集計を厳格に確認する。
 * 複数の仕入先レシートが併写されている場合は、レシート単位で金額と西友明細の整合性を検査する。
 */
export function needsGeminiProPettyCashReview(analysis: LineImageAnalysisResult | null): boolean {
  const receipt = analysis?.receipt
  if (!receipt) return true
  if (Array.isArray(receipt.subReceipts) && receipt.subReceipts.length >= 2) {
    return receipt.subReceipts.some((sub) => {
      if (parseReceiptAmount(sub.grossSales) == null && parseReceiptAmount(sub.netSales) == null) return true
      return needsSeiyuDetailRetry({
        summary: sub.storeName ?? '',
        receipt: sub,
        receiptModelConfidence: analysis.receiptModelConfidence,
      })
    })
  }
  if (parseReceiptAmount(receipt.grossSales) == null) return true
  return needsSeiyuDetailRetry(analysis)
}

function isCompleteSeiyuDetail(analysis: LineImageAnalysisResult | null): boolean {
  if (!isSeiyuExpenseAnalysis(analysis)) return false
  const receipt = analysis?.receipt
  if (!receipt) return false
  const rows = (receipt.lineItems ?? []).filter((item) => String(item?.name ?? '').trim())
  if (rows.length < 2) return false
  const aggregateAmounts = new Set([
    parseReceiptAmount(receipt.netSales),
    parseReceiptAmount(receipt.grossSales),
  ].filter((amount): amount is number => amount != null))
  return !rows.some((row) => {
    const price = parseReceiptAmount(row?.price)
    return price != null && aggregateAmounts.has(price)
  })
}

function buildSeiyuExpenseDetailPrompt(): string {
  return [
    '【西友（SEIYU）小口レシート専用の再確認】この画像から、西友ロゴまたは登録番号 T8011503002037 の領収書だけを読み取る。自店のレジ出金票は総額照合以外に使わない。紙の左右・上下・大きさでは選ばない。',
    '必ず JSON の receipt.line_items を商品行単位で返す。「合計42点」は購入個数であり明細42行ではない。商品行先頭の売場/商品コードの数字（例「49」「94」）と軽減税率印「※」は name に含めず、税率判定だけに使う。例: 「※94 パプリカ ¥99 ×40 ¥3,960」は name="パプリカ ×40", price="¥3,960", rate=8 の1行。「49 シンショクヒンヨウ ¥6 ×2 = ¥12」の袋代行は、品名が読みにくくても name="レジ袋 ×2", price="¥12", rate=10 の1行として絶対に落とさない。',
    '先頭に※がある商品だけが食材・8%。※無しは10%で、酒類名以外は消耗品（レジ袋を含む）。パプリカという品名だけで税率を推測せず、※印を正本にする。',
    '「小計」「税抜金額対象」「消費税額」「合計」を商品価格に使わない。お預り金（例:¥5,000）とお釣りは支払合計ではない。合計を gross_sales、税率別の税込小計と税額を tax_breakdown に入れる。画像に「8%対象¥3,960、10%対象¥11、8%税¥316、10%税¥1、合計¥4,288」が印字されていれば、その数値をそのまま使う。',
  ].join('\n')
}

function scoreExpenseReceiptAnalysis(result: { analysis: LineImageAnalysisResult | null; failure: LineImageVisionFailure | null }): number {
  const analysis = result.analysis
  const receipt = analysis?.receipt
  if (!analysis || !receipt) return -100
  const lineItemCount = Array.isArray(receipt.lineItems) ? receipt.lineItems.filter((it) => String(it?.name ?? '').trim()).length : 0
  const itemCount = Array.isArray(receipt.items) ? receipt.items.filter((v) => String(v ?? '').trim()).length : 0
  const summaryText = [
    analysis.summary ?? '',
    receipt.storeName ?? '',
    ...(receipt.items ?? []),
    ...((receipt.lineItems ?? []).map((it) => String(it?.name ?? '').trim()).filter(Boolean)),
  ].join(' ')
  let score = 20
  if (receipt.storeName) score += 6
  if (receipt.grossSales || receipt.netSales) score += 4
  if (receipt.taxAmount) score += 2
  if (receipt.taxBreakdown?.length) score += 6
  score += lineItemCount * 4
  score += itemCount
  if (isCashOutLikeText(summaryText)) score -= 30
  if (lineItemCount === 0 && itemCount === 0) score -= 8
  return score
}

function mergeExpenseReceiptAnalyses(
  base: LineImageAnalysisResult,
  detail: LineImageAnalysisResult,
): LineImageAnalysisResult {
  if (!base.receipt) return detail
  if (!detail.receipt) return base
  return {
    summary: detail.summary || base.summary,
    receiptModelConfidence: Math.max(base.receiptModelConfidence ?? 0, detail.receiptModelConfidence ?? 0),
    reservation: detail.reservation ?? base.reservation ?? null,
    receipt: {
      storeName: detail.receipt.storeName || base.receipt.storeName,
      storePhone: detail.receipt.storePhone || base.receipt.storePhone,
      date: detail.receipt.date || base.receipt.date,
      printedTime: detail.receipt.printedTime || base.receipt.printedTime,
      netSales: detail.receipt.netSales || base.receipt.netSales,
      taxAmount: detail.receipt.taxAmount || base.receipt.taxAmount,
      grossSales: detail.receipt.grossSales || base.receipt.grossSales,
      partyCount: detail.receipt.partyCount || base.receipt.partyCount,
      guestCount: detail.receipt.guestCount || base.receipt.guestCount,
      unitPrice: detail.receipt.unitPrice || base.receipt.unitPrice,
      items: (detail.receipt.items?.length ? detail.receipt.items : base.receipt.items) ?? [],
      lineItems: detail.receipt.lineItems?.length ? detail.receipt.lineItems : base.receipt.lineItems,
      taxBreakdown: detail.receipt.taxBreakdown?.length ? detail.receipt.taxBreakdown : base.receipt.taxBreakdown,
    },
  }
}

export async function analyzeExpenseReceiptWithGroqScout(
  bytes: Uint8Array,
  contentType: string | null,
  fileName: string,
  groqApiKey: string,
  systemPromptAddition = '',
): Promise<{ analysis: LineImageAnalysisResult | null; failure: LineImageVisionFailure | null; usage?: LineImageVisionUsage | null }> {
  const full = await analyzeLineImageWithGroqScout(bytes, contentType, fileName, groqApiKey, systemPromptAddition)
  if (!full.analysis?.receipt) return full

  const focused = await analyzeLineImageWithGroqScout(
    bytes,
    contentType,
    `${fileName || 'receipt'}#focused`,
    groqApiKey,
    buildExpenseIgnoreCashOutPrompt(systemPromptAddition, full.analysis),
  )
  let rescue: typeof focused | null = null
  if (isCashOutLikeAnalysis(full.analysis) && (!focused.analysis || isCashOutLikeAnalysis(focused.analysis))) {
    rescue = await analyzeLineImageWithGroqScout(
      bytes,
      contentType,
      `${fileName || 'receipt'}#supplier-rescue`,
      groqApiKey,
      buildExpenseSupplierRescuePrompt(systemPromptAddition),
    )
  }
  let seiyuDetail: typeof focused | null = null
  if (needsSeiyuDetailRetry(full.analysis) || needsSeiyuDetailRetry(focused.analysis)) {
    seiyuDetail = await analyzeLineImageWithGroqScout(
      bytes,
      contentType,
      `${fileName || 'receipt'}#seiyu-detail`,
      groqApiKey,
      buildSeiyuExpenseDetailPrompt(),
    )
  }
  const combinedUsage = mergeVisionUsage(full.usage, focused.usage, rescue?.usage, seiyuDetail?.usage)
  const baseScore = Math.max(
    isCashOutLikeAnalysis(full.analysis) ? -1000 : scoreExpenseReceiptAnalysis(full),
    isCashOutLikeAnalysis(focused.analysis) ? -1000 : scoreExpenseReceiptAnalysis(focused),
    rescue?.analysis && !isCashOutLikeAnalysis(rescue.analysis) ? scoreExpenseReceiptAnalysis(rescue) : -1000,
  )
  if (seiyuDetail?.analysis && !isCashOutLikeAnalysis(seiyuDetail.analysis) && scoreExpenseReceiptAnalysis(seiyuDetail) >= baseScore) {
    const base = focused.analysis && scoreExpenseReceiptAnalysis(focused) > scoreExpenseReceiptAnalysis(full)
      ? focused.analysis
      : full.analysis!
    return { analysis: mergeExpenseReceiptAnalyses(base, seiyuDetail.analysis), failure: null, usage: combinedUsage ?? seiyuDetail.usage }
  }
  if (rescue?.analysis && !isCashOutLikeAnalysis(rescue.analysis)) {
    return { analysis: mergeExpenseReceiptAnalyses(full.analysis!, rescue.analysis), failure: null, usage: combinedUsage ?? rescue.usage }
  }
  if (!focused.analysis) return { ...full, usage: combinedUsage ?? full.usage }

  const fullScore = isCashOutLikeAnalysis(full.analysis) ? -1000 : scoreExpenseReceiptAnalysis(full)
  const focusedScore = isCashOutLikeAnalysis(focused.analysis) ? -1000 : scoreExpenseReceiptAnalysis(focused)
  if (focusedScore <= fullScore + 1) return { ...full, usage: combinedUsage ?? full.usage }

  return {
    analysis: mergeExpenseReceiptAnalyses(full.analysis, focused.analysis),
    failure: null,
    usage: combinedUsage ?? focused.usage,
  }
}

/** Azure Foundry を使う小口・経費向けの二段階再解析。 */
export async function analyzeExpenseReceiptWithAzureFoundry(
  bytes: Uint8Array,
  contentType: string | null,
  fileName: string,
  projectEndpoint: string,
  apiKey: string,
  deployment = AZURE_FOUNDRY_VISION_MODEL,
  systemPromptAddition = '',
  fallbackOptions: ExpenseVisionFallbackOptions = {},
): Promise<ExpenseVisionResult> {
  const readAzure = async (image: Uint8Array, mime: string | null, name: string, endpoint: string, key: string, model: string, prompt: string) => {
    const result = await analyzeLineImageWithAzureFoundry(image, mime, name, endpoint, key, model, prompt,
      undefined, undefined, fallbackOptions.hasRawAmountConflict)
    if (result.usage) await fallbackOptions.recordAzureUsage?.(result.usage)
    return result
  }
  const full = await readAzure(
    bytes, contentType, fileName, projectEndpoint, apiKey, deployment, systemPromptAddition,
  )
  if (!full.analysis?.receipt) return full
  const focused = await readAzure(
    bytes,
    contentType,
    `${fileName || 'receipt'}#focused`,
    projectEndpoint,
    apiKey,
    deployment,
    buildExpenseIgnoreCashOutPrompt(systemPromptAddition, full.analysis),
  )
  let rescue: typeof focused | null = null
  if (isCashOutLikeAnalysis(full.analysis) && (!focused.analysis || isCashOutLikeAnalysis(focused.analysis))) {
    rescue = await readAzure(
      bytes,
      contentType,
      `${fileName || 'receipt'}#supplier-rescue`,
      projectEndpoint,
      apiKey,
      deployment,
      buildExpenseSupplierRescuePrompt(systemPromptAddition),
    )
  }
  let seiyuDetail: typeof focused | null = null
  if (needsSeiyuDetailRetry(full.analysis) || needsSeiyuDetailRetry(focused.analysis)) {
    seiyuDetail = await readAzure(
      bytes,
      contentType,
      `${fileName || 'receipt'}#seiyu-detail`,
      projectEndpoint,
      apiKey,
      deployment,
      buildSeiyuExpenseDetailPrompt(),
    )
  }
  let geminiDetail: Awaited<ReturnType<typeof analyzeLineImageWithGemini>> | null = null
  const geminiApiKey = String(fallbackOptions.geminiApiKey ?? '').trim()
  if (
    !isCompleteSeiyuDetail(seiyuDetail?.analysis ?? null) &&
    geminiApiKey &&
    (needsSeiyuDetailRetry(full.analysis) || needsSeiyuDetailRetry(focused.analysis))
  ) {
    // Azure nanoで明細が1行に潰れた時だけ、同じ画像をGeminiで精度救済する。
    // 通常経路・他仕入先のコストや役割分担には影響しない。
    geminiDetail = await analyzeLineImageWithGemini(
      bytes,
      contentType,
      `${fileName || 'receipt'}#seiyu-gemini-rescue`,
      geminiApiKey,
      buildSeiyuExpenseDetailPrompt(),
      String(fallbackOptions.geminiModel ?? '').trim() || 'gemini-3.1-pro-preview',
    )
  }
  const selectedSeiyuDetail = isCompleteSeiyuDetail(geminiDetail?.analysis ?? null)
    ? geminiDetail
    : isCompleteSeiyuDetail(seiyuDetail?.analysis ?? null)
    ? seiyuDetail
    : null
  const combinedUsage = mergeVisionUsage(full.usage, focused.usage, rescue?.usage, seiyuDetail?.usage)
  const fallbackUsage = geminiDetail?.usage ?? null
  const baseScore = Math.max(
    isCashOutLikeAnalysis(full.analysis) ? -1000 : scoreExpenseReceiptAnalysis(full),
    isCashOutLikeAnalysis(focused.analysis) ? -1000 : scoreExpenseReceiptAnalysis(focused),
    rescue?.analysis && !isCashOutLikeAnalysis(rescue.analysis) ? scoreExpenseReceiptAnalysis(rescue) : -1000,
  )
  if (selectedSeiyuDetail?.analysis && scoreExpenseReceiptAnalysis(selectedSeiyuDetail) >= baseScore) {
    const base = focused.analysis && scoreExpenseReceiptAnalysis(focused) > scoreExpenseReceiptAnalysis(full)
      ? focused.analysis
      : full.analysis!
    return {
      analysis: mergeExpenseReceiptAnalyses(base, selectedSeiyuDetail.analysis),
      failure: null,
      usage: combinedUsage ?? selectedSeiyuDetail.usage,
      fallbackUsage,
    }
  }
  if (rescue?.analysis && !isCashOutLikeAnalysis(rescue.analysis)) {
    return { analysis: mergeExpenseReceiptAnalyses(full.analysis!, rescue.analysis), failure: null, usage: combinedUsage ?? rescue.usage, fallbackUsage }
  }
  if (!focused.analysis) return { ...full, usage: combinedUsage ?? full.usage, fallbackUsage }

  const fullScore = isCashOutLikeAnalysis(full.analysis) ? -1000 : scoreExpenseReceiptAnalysis(full)
  const focusedScore = isCashOutLikeAnalysis(focused.analysis) ? -1000 : scoreExpenseReceiptAnalysis(focused)
  if (focusedScore <= fullScore + 1) return { ...full, usage: combinedUsage ?? full.usage, fallbackUsage }
  return {
    analysis: mergeExpenseReceiptAnalyses(full.analysis, focused.analysis),
    failure: null,
    usage: combinedUsage ?? focused.usage,
    fallbackUsage,
  }
}

function extractTextFromGeminiResponse(payload: unknown): string {
  const candidates = (payload as { candidates?: unknown })?.candidates
  const list = Array.isArray(candidates) ? candidates : []
  const parts: string[] = []
  for (const candidate of list) {
    const contentParts = (candidate as { content?: { parts?: unknown } })?.content?.parts
    const partList = Array.isArray(contentParts) ? contentParts : []
    for (const part of partList) {
      const text = (part as { text?: unknown })?.text
      if (typeof text === 'string' && text.trim()) parts.push(text)
    }
  }
  return parts.join('\n').trim()
}

/** Request raw Gemini vision output so each document reader can validate its own schema. */
export async function requestGeminiVisionText(
  bytes: Uint8Array,
  contentType: string | null,
  fileName: string,
  geminiApiKey: string,
  systemPrompt: string,
  model: string,
  timeoutMs = 30000,
  maxOutputTokens = 16384,
  detailImage?: { bytes: Uint8Array; contentType: string },
): Promise<{ content: string | null; failure: LineImageVisionFailure | null; usage?: LineImageVisionUsage | null }> {
  if (!geminiApiKey) {
    return { content: null, failure: { stage: 'missing_api_key', message: 'GEMINI_API_KEY is missing.' } }
  }
  if (bytes.byteLength <= 0 || bytes.byteLength > GROQ_VISION_BASE64_MAX_BYTES) {
    return {
      content: null,
      failure: { stage: 'invalid_image_size', message: `Image bytes out of range: ${bytes.byteLength}` },
    }
  }
  const mime = String(contentType ?? '').trim().toLowerCase()
  if (!isVisionAnalyzableImageMime(mime)) {
    return {
      content: null,
      failure: { stage: 'unsupported_mime', message: `Unsupported image mime: ${mime || '(empty)'}` },
    }
  }

  if (detailImage && (!isVisionAnalyzableImageMime(detailImage.contentType) ||
    detailImage.bytes.byteLength === 0 || detailImage.bytes.byteLength > GROQ_VISION_BASE64_MAX_BYTES)) {
    return { content: null, failure: { stage: 'invalid_detail_image', message: 'Invalid detail image.' } }
  }

  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
  const body = {
    system_instruction: { parts: [{ text: systemPrompt }] },
    contents: [
      {
        role: 'user',
        parts: [
          { text: `この画像を解析してください。ファイル名: ${fileName || '(unknown)'}` },
          { inline_data: { mime_type: mime, data: encodeVisionImageBase64(bytes) } },
          ...(detailImage ? [{
            inline_data: { mime_type: detailImage.contentType, data: encodeVisionImageBase64(detailImage.bytes) },
          }] : []),
        ],
      },
    ],
    generationConfig: {
      temperature: 0.1,
      // Gemini 3.x Pro は思考型のため、思考トークンで本出力が枯渇しないよう余裕を持たせる
      // （枯渇すると空応答→Groqへ無言フォールバックになり精度が落ちる）。
      maxOutputTokens,
      responseMimeType: 'application/json',
    },
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response: Response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': geminiApiKey,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
  } catch (err) {
    const aborted = err instanceof DOMException && err.name === 'AbortError'
    return {
      content: null,
      failure: {
        stage: aborted ? 'gemini_timeout' : 'gemini_network_error',
        message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      },
    }
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    const err = await response.text().catch(() => '')
    console.error('Gemini image vision failed:', model, response.status, err.slice(0, 500))
    return {
      content: null,
      failure: {
        stage: 'gemini_http_error',
        httpStatus: response.status,
        message: normalizeInlineText(err).slice(0, 500) || 'Gemini API request failed.',
      },
    }
  }

  const json = await response.json().catch(() => null)
  const usage = extractGeminiUsage(json)
  const content = extractTextFromGeminiResponse(json)
  if (!content) {
    const finishReason = String(
      (json as { candidates?: Array<{ finishReason?: unknown }> })?.candidates?.[0]?.finishReason ?? '',
    )
    console.error('Gemini image vision empty content:', model, 'finishReason=', finishReason)
    return { content: null, failure: { stage: 'gemini_empty_content', message: `Gemini response content is empty (finishReason=${finishReason}).` }, usage }
  }
  return { content, failure: null, usage }
}

/** Gemini（Google Generative Language API）で汎用のレシート画像を解析する。 */
export async function analyzeLineImageWithGemini(
  bytes: Uint8Array,
  contentType: string | null,
  fileName: string,
  geminiApiKey: string,
  systemPromptAddition = '',
  model = 'gemini-3.1-pro-preview',
  timeoutMs = 30000,
): Promise<{ analysis: LineImageAnalysisResult | null; failure: LineImageVisionFailure | null; usage?: LineImageVisionUsage | null }> {
  const { content, ...requestResult } = await requestGeminiVisionText(
    bytes,
    contentType,
    fileName,
    geminiApiKey,
    buildReceiptVisionSystemPrompt(systemPromptAddition),
    model,
    timeoutMs,
  )
  if (!content) return { analysis: null, ...requestResult }
  const { usage } = requestResult

  const extracted = parseFirstJsonObject(content)
  if (extracted && typeof extracted === 'object') {
    const normalized = normalizeLineImageAnalysisResult(extracted as Record<string, unknown>)
    if (normalized) return { analysis: normalized, failure: null, usage }
  }

  const salvaged = salvageLineImageAnalysisResultFromText(content)
  if (salvaged) return { analysis: salvaged, failure: null, usage }

  const fallbackSummary = normalizeInlineText(content).slice(0, 240)
  if (!fallbackSummary) {
    return {
      analysis: null,
      failure: { stage: 'unparsable_model_output', message: 'Gemini response could not be parsed.' },
      usage,
    }
  }
  return { analysis: { summary: fallbackSummary, receipt: null, receiptModelConfidence: null }, failure: null, usage }
}

function extractTextFromClaudeResponse(payload: unknown): string {
  const content = (payload as { content?: unknown })?.content
  const list = Array.isArray(content) ? content : []
  const parts: string[] = []
  for (const block of list) {
    const b = block as { type?: unknown; text?: unknown }
    if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) parts.push(b.text)
  }
  return parts.join('\n').trim()
}

function extractClaudeUsage(payload: unknown): LineImageVisionUsage | null {
  const u = (payload as { usage?: unknown })?.usage as { input_tokens?: unknown; output_tokens?: unknown } | undefined
  if (!u) return null
  const input = Number(u.input_tokens ?? 0) || 0
  const output = Number(u.output_tokens ?? 0) || 0
  return { inputTokens: input, outputTokens: output, thinkingTokens: null, totalTokens: input + output }
}

/**
 * Anthropic Claude（vision）でレシート画像を解析する。
 * 戻り値は analyzeLineImageWithGroqScout / analyzeLineImageWithGemini と同型なので、呼び出し側は差し替えるだけでよい。
 * 失敗（キー無し/HTTP/空/解析不能/タイムアウト）時は failure を返し、呼び出し側で Groq へフォールバックできる。
 */
export async function analyzeLineImageWithClaude(
  bytes: Uint8Array,
  contentType: string | null,
  fileName: string,
  anthropicApiKey: string,
  systemPromptAddition = '',
  model = 'claude-haiku-4-5',
  timeoutMs = 30000,
): Promise<{ analysis: LineImageAnalysisResult | null; failure: LineImageVisionFailure | null; usage?: LineImageVisionUsage | null }> {
  if (!anthropicApiKey) {
    return { analysis: null, failure: { stage: 'missing_api_key', message: 'Anthropic API key (claude_haiku) is missing.' } }
  }
  if (bytes.byteLength <= 0 || bytes.byteLength > GROQ_VISION_BASE64_MAX_BYTES) {
    return { analysis: null, failure: { stage: 'invalid_image_size', message: `Image bytes out of range: ${bytes.byteLength}` } }
  }
  const mime = String(contentType ?? '').trim().toLowerCase()
  if (!isVisionAnalyzableImageMime(mime)) {
    return { analysis: null, failure: { stage: 'unsupported_mime', message: `Unsupported image mime: ${mime || '(empty)'}` } }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response: Response
  try {
    response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': anthropicApiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        // 経費(line_items)の明細つきJSONは1024だと途中切断され、品目が毎回5〜6個で
        // 打ち切られる実害が出た（2026-06-11 TOBU 8品）。上限であり実出力分のみ課金。
        max_tokens: 4096,
        system: buildReceiptVisionSystemPrompt(systemPromptAddition),
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: mime, data: encodeVisionImageBase64(bytes) } },
              { type: 'text', text: `この画像を解析し、指定のJSONだけを返してください（前後に文章やコードブロックを付けない）。ファイル名: ${fileName || '(unknown)'}` },
            ],
          },
        ],
      }),
    })
  } catch (e) {
    clearTimeout(timer)
    const aborted = (e as { name?: string })?.name === 'AbortError'
    return {
      analysis: null,
      failure: {
        stage: aborted ? 'claude_timeout' : 'claude_fetch_error',
        message: aborted ? `Claude request timed out after ${timeoutMs}ms` : String(e).slice(0, 300),
      },
    }
  }
  clearTimeout(timer)

  if (!response.ok) {
    const err = await response.text()
    console.error('Claude image vision failed:', response.status, err.slice(0, 500))
    return {
      analysis: null,
      failure: {
        stage: 'claude_http_error',
        httpStatus: response.status,
        message: normalizeInlineText(err).slice(0, 500) || 'Anthropic API request failed.',
      },
    }
  }

  // deno-lint-ignore no-explicit-any
  let json: any
  try {
    json = await response.json()
  } catch (e) {
    console.error('Claude image vision response JSON parse failed:', String(e).slice(0, 200))
    return {
      analysis: null,
      failure: { stage: 'claude_invalid_json', message: String(e).slice(0, 300) },
    }
  }
  const usage = extractClaudeUsage(json)
  const content = extractTextFromClaudeResponse(json)
  if (!content) {
    return { analysis: null, failure: { stage: 'claude_empty_content', message: 'Claude response content is empty.' }, usage }
  }

  const extracted = parseFirstJsonObject(content)
  if (extracted && typeof extracted === 'object') {
    const normalized = normalizeLineImageAnalysisResult(extracted as Record<string, unknown>)
    if (normalized) return { analysis: normalized, failure: null, usage }
  }
  const salvaged = salvageLineImageAnalysisResultFromText(content)
  if (salvaged) return { analysis: salvaged, failure: null, usage }

  const fallbackSummary = normalizeInlineText(content).slice(0, 240)
  if (!fallbackSummary) {
    return { analysis: null, failure: { stage: 'unparsable_model_output', message: 'Claude response could not be parsed.' }, usage }
  }
  return { analysis: { summary: fallbackSummary, receipt: null, receiptModelConfidence: null }, failure: null, usage }
}
