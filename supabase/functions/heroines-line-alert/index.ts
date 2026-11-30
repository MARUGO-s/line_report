import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { constantTimeEqualSecret, extractBearerToken } from "../_shared/internal_cron_auth.ts"

const MAX_REQUEST_BYTES = 8 * 1024
const MAX_MESSAGE_CHARS = 4_500
const LINE_USER_ID_RE = /^U[0-9a-f]{32}$/i
const PRINTABLE_SECRET_RE = /^[\x21-\x7e]{32,}$/

export type HeroinesAlertConfig = {
  authToken: string
  channelAccessToken: string
  userId: string
}

type SendText = (userId: string, text: string, channelAccessToken: string) => Promise<{ ok: boolean }>

const sendLineText: SendText = async (userId, text, channelAccessToken) => {
  const { pushLineText } = await import("../_shared/line_client.ts")
  return pushLineText(userId, text, channelAccessToken)
}

function json(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  })
}

async function readBodyLimited(req: Request): Promise<Uint8Array | null> {
  const reader = req.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_REQUEST_BYTES) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const body = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

export async function handleHeroinesLineAlert(
  req: Request,
  config: HeroinesAlertConfig,
  sendText: SendText = sendLineText,
): Promise<Response> {
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405)

  const authToken = String(config.authToken ?? "").trim()
  const channelAccessToken = String(config.channelAccessToken ?? "").trim()
  const userId = String(config.userId ?? "").trim()
  if (!PRINTABLE_SECRET_RE.test(authToken) || !PRINTABLE_SECRET_RE.test(channelAccessToken) || !LINE_USER_ID_RE.test(userId)) {
    return json({ ok: false, error: "service_not_configured" }, 503)
  }
  const provided = extractBearerToken(req)
  if (!provided || !constantTimeEqualSecret(provided, authToken)) {
    return json({ ok: false, error: "unauthorized" }, 401)
  }

  const contentType = String(req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()
  if (contentType !== "application/json") return json({ ok: false, error: "unsupported_media_type" }, 415)
  const declaredLength = Number(req.headers.get("content-length") ?? 0)
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
    return json({ ok: false, error: "request_too_large" }, 413)
  }
  const bytes = await readBodyLimited(req)
  if (!bytes) return json({ ok: false, error: "request_too_large" }, 413)

  let payload: unknown
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400)
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return json({ ok: false, error: "invalid_payload" }, 400)
  }
  const record = payload as Record<string, unknown>
  if (Object.keys(record).some((key) => key !== "text")) {
    return json({ ok: false, error: "invalid_payload" }, 400)
  }
  const text = typeof record.text === "string" ? record.text.trim() : ""
  if (!text || text.length > MAX_MESSAGE_CHARS) return json({ ok: false, error: "invalid_text" }, 400)

  try {
    const result = await sendText(userId, text, channelAccessToken)
    if (!result.ok) return json({ ok: false, error: "line_send_failed" }, 502)
    return json({ ok: true }, 200)
  } catch {
    return json({ ok: false, error: "line_send_failed" }, 502)
  }
}

if (import.meta.main) {
  Deno.serve((req: Request) => handleHeroinesLineAlert(req, {
    authToken: Deno.env.get("HEROINES_ALERT_AUTH_TOKEN") ?? "",
    channelAccessToken: Deno.env.get("HEROINES_LINE_CHANNEL_ACCESS_TOKEN") ?? "",
    userId: Deno.env.get("HEROINES_LINE_USER_ID") ?? "",
  }))
}
