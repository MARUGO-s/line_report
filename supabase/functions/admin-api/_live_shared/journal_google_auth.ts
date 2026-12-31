// Journal Report 専用 Google ログイン（admin-api）の認証・認可ロジック。
//
// 設計方針（design.md / contract.md 準拠）:
//  - 共用 Supabase Auth の Google 設定には一切触れない。Google IDトークン(JWT)を
//    admin-api 側で JWKS により RS256 署名検証する独立方式。
//  - 署名検証は WebCrypto で実際に行う（base64url デコードだけで済ませない）。
//  - 許可アドレスは journal_login_allowed_emails（追加テーブル）で管理。全店閲覧＋AI＋チャット履歴新規保存。
//  - 外部 I/O（JWKS fetch / セッション発行 / 認証 / 監査記録）は呼び出し側から注入し、
//    テスト時は固定JWKS・fake PostgREST で実Google通信なしに検証できるようにする。

export const JOURNAL_GOOGLE_SCOPE = "journal_google"

export const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs"
export const GOOGLE_ALLOWED_ISSUERS = [
  "accounts.google.com",
  "https://accounts.google.com",
] as const

export const ALLOWED_EMAILS_TABLE = "journal_login_allowed_emails"

export type JournalRole = "admin" | "viewer"

// ---------------------------------------------------------------------------
// 共通ユーティリティ
// ---------------------------------------------------------------------------
export function normalizeEmail(raw: unknown): string {
  if (typeof raw !== "string") return ""
  return raw.trim().toLowerCase()
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function base64UrlToBytes(input: string): Uint8Array {
  const pad = input.length % 4 === 0 ? "" : "=".repeat(4 - (input.length % 4))
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/") + pad
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
  return out
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  try {
    const text = new TextDecoder().decode(base64UrlToBytes(segment))
    const parsed = JSON.parse(text)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Google IDトークン検証（RS256 / JWKS）
// ---------------------------------------------------------------------------
export type GoogleJwks = { keys: JsonWebKey[] }

export type VerifyGoogleOptions = {
  jwks: GoogleJwks
  allowedAudiences: string[]
  allowedIssuers?: readonly string[]
  now?: number // epoch 秒（テスト用）
  clockSkewSec?: number
}

export type GoogleClaims = {
  iss: string
  aud: string
  sub: string
  email: string
  email_verified: boolean
  exp: number
  [k: string]: unknown
}

export type VerifyGoogleResult =
  | { ok: true; email: string; claims: GoogleClaims }
  | { ok: false; reason: string }

export async function verifyGoogleIdToken(
  idToken: string,
  opts: VerifyGoogleOptions,
): Promise<VerifyGoogleResult> {
  const token = String(idToken ?? "").trim()
  if (!token) return { ok: false, reason: "missing_token" }

  const parts = token.split(".")
  if (parts.length !== 3) return { ok: false, reason: "malformed_token" }
  const [headerSeg, payloadSeg, signatureSeg] = parts

  const header = decodeJsonSegment(headerSeg)
  if (!header) return { ok: false, reason: "malformed_header" }
  if (header.alg !== "RS256") return { ok: false, reason: "unsupported_alg" }
  const kid = typeof header.kid === "string" ? header.kid : ""
  if (!kid) return { ok: false, reason: "missing_kid" }

  const jwk = (opts.jwks?.keys ?? []).find((k) => (k as { kid?: string }).kid === kid)
  if (!jwk) return { ok: false, reason: "unknown_kid" }

  // 1) 署名を WebCrypto で実際に検証する（RS256 = RSASSA-PKCS1-v1_5 / SHA-256）。
  let signatureValid = false
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { ...jwk, alg: "RS256", ext: true } as JsonWebKey,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    )
    const signingInput = new TextEncoder().encode(`${headerSeg}.${payloadSeg}`)
    const signature = base64UrlToBytes(signatureSeg)
    signatureValid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      signature as unknown as BufferSource,
      signingInput as unknown as BufferSource,
    )
  } catch {
    return { ok: false, reason: "signature_error" }
  }
  if (!signatureValid) return { ok: false, reason: "invalid_signature" }

  // 2) 署名が正しい場合に限り、クレームを検証する。
  const payload = decodeJsonSegment(payloadSeg)
  if (!payload) return { ok: false, reason: "malformed_payload" }

  const issuers = opts.allowedIssuers ?? GOOGLE_ALLOWED_ISSUERS
  const iss = typeof payload.iss === "string" ? payload.iss : ""
  if (!issuers.includes(iss)) return { ok: false, reason: "invalid_iss" }

  const aud = typeof payload.aud === "string" ? payload.aud : ""
  const allowedAuds = (opts.allowedAudiences ?? []).map((a) => String(a).trim()).filter(Boolean)
  if (!aud || !allowedAuds.includes(aud)) return { ok: false, reason: "invalid_aud" }

  const now = Number.isFinite(opts.now) ? Number(opts.now) : Math.floor(Date.now() / 1000)
  const skew = Number.isFinite(opts.clockSkewSec) ? Number(opts.clockSkewSec) : 60
  const exp = Number(payload.exp)
  if (!Number.isFinite(exp) || exp + skew <= now) return { ok: false, reason: "expired" }

  const emailVerified = payload.email_verified === true || payload.email_verified === "true"
  if (!emailVerified) return { ok: false, reason: "email_not_verified" }

  const email = normalizeEmail(payload.email)
  if (!email) return { ok: false, reason: "missing_email" }

  return { ok: true, email, claims: { ...(payload as GoogleClaims), email } }
}

// 実運用向け: JWKS を取得して検証する verifier を作る。
// certsUrl は contract の https://www.googleapis.com/oauth2/v3/certs（本番でのみ実通信）。
let cachedJwks: { url: string; fetchedAt: number; jwks: GoogleJwks } | null = null
export function createGoogleIdTokenVerifier(cfg: {
  certsUrl?: string
  allowedAudiences: string[]
  allowedIssuers?: readonly string[]
  fetchImpl?: typeof fetch
  cacheTtlMs?: number
}): (idToken: string) => Promise<VerifyGoogleResult> {
  const url = cfg.certsUrl ?? GOOGLE_CERTS_URL
  const doFetch = cfg.fetchImpl ?? fetch
  const ttl = cfg.cacheTtlMs ?? 60 * 60 * 1000
  return async (idToken: string) => {
    try {
      if (!cachedJwks || cachedJwks.url !== url || (Date.now() - cachedJwks.fetchedAt) > ttl) {
        const res = await doFetch(url)
        if (!res.ok) return { ok: false, reason: "jwks_fetch_failed" }
        const jwks = await res.json() as GoogleJwks
        cachedJwks = { url, fetchedAt: Date.now(), jwks }
      }
      return await verifyGoogleIdToken(idToken, {
        jwks: cachedJwks.jwks,
        allowedAudiences: cfg.allowedAudiences,
        allowedIssuers: cfg.allowedIssuers,
      })
    } catch {
      return { ok: false, reason: "verifier_error" }
    }
  }
}

// Google OAuth クライアントID（公開識別子。秘密ではないためコード既定として安全）。
// Edge Function Secrets が上限(100)のため環境変数を追加できない。GOOGLE_ALLOWED_AUDIENCES
// が設定されていればそれを優先し、無ければこの既定を使う。
export const DEFAULT_GOOGLE_AUDIENCES: readonly string[] = [
  "537567343222-e7v7c3ssivbubakcu023gu7v5u55f9t4.apps.googleusercontent.com", // Web
  "537567343222-on3dq9ll38tte59a46c1k8rc4jmgqj4p.apps.googleusercontent.com", // iOS
  "537567343222-1vnn09pogu4c174ct4agsvj2op1rkju7.apps.googleusercontent.com", // Android
]

export function parseAllowedAudiences(envValue: string | null | undefined): string[] {
  const fromEnv = String(envValue ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  return fromEnv.length ? fromEnv : [...DEFAULT_GOOGLE_AUDIENCES]
}

// ---------------------------------------------------------------------------
// allowlist（journal_login_allowed_emails）アクセス
// ---------------------------------------------------------------------------
export type AllowlistEntry = {
  email: string
  role: JournalRole
  note: string | null
  created_at: string | null
  created_by: string | null
}

// deno-lint-ignore no-explicit-any
type SupabaseLike = { from: (table: string) => any }

function coerceRole(raw: unknown): JournalRole {
  return raw === "admin" ? "admin" : "viewer"
}

export async function lookupAllowedEmail(
  supabase: SupabaseLike,
  rawEmail: string,
  strict = false,
): Promise<AllowlistEntry | null> {
  const email = normalizeEmail(rawEmail)
  if (!email) return null
  const { data, error } = await supabase
    .from(ALLOWED_EMAILS_TABLE)
    .select("email, role, note, created_at, created_by")
    .eq("email", email)
    .maybeSingle()
  if (strict && error) throw { status: 503 }
  if (error || !data) return null
  return {
    email: String(data.email),
    role: coerceRole(data.role),
    note: data.note == null ? null : String(data.note),
    created_at: data.created_at == null ? null : String(data.created_at),
    created_by: data.created_by == null ? null : String(data.created_by),
  }
}

export async function listAllowedEmails(supabase: SupabaseLike): Promise<AllowlistEntry[]> {
  const { data, error } = await supabase
    .from(ALLOWED_EMAILS_TABLE)
    .select("email, role, note, created_at, created_by")
    .order("created_at", { ascending: true })
  if (error || !Array.isArray(data)) return []
  return data.map((row: Record<string, unknown>) => ({
    email: String(row.email),
    role: coerceRole(row.role),
    note: row.note == null ? null : String(row.note),
    created_at: row.created_at == null ? null : String(row.created_at),
    created_by: row.created_by == null ? null : String(row.created_by),
  }))
}

export async function upsertAllowedEmail(
  supabase: SupabaseLike,
  params: { email: string; role: JournalRole; note?: string | null; createdBy?: string | null },
): Promise<void> {
  const email = normalizeEmail(params.email)
  const { error } = await supabase
    .from(ALLOWED_EMAILS_TABLE)
    .upsert({
      email,
      role: params.role,
      note: params.note ?? null,
      created_by: params.createdBy ?? null,
    }, { onConflict: "email" })
  if (error) throw new Error(`Failed to upsert allowed email: ${error.message}`)
}

export async function deleteAllowedEmail(supabase: SupabaseLike, rawEmail: string): Promise<void> {
  const email = normalizeEmail(rawEmail)
  const { error } = await supabase.from(ALLOWED_EMAILS_TABLE).delete().eq("email", email)
  if (error) throw new Error(`Failed to delete allowed email: ${error.message}`)
}

// 失効即時反映: 特権リクエストごとに在籍と role を再確認する。
export async function recheckJournalGoogleSession(
  supabase: SupabaseLike,
  rawEmail: string,
  strict = false,
): Promise<{ ok: true; role: JournalRole } | { ok: false }> {
  const entry = await lookupAllowedEmail(supabase, rawEmail, strict)
  if (!entry) return { ok: false }
  return { ok: true, role: entry.role }
}

// ---------------------------------------------------------------------------
// POST /auth/google-session（2段階ログイン）
// ---------------------------------------------------------------------------
export type GoogleSessionDeps = {
  supabase: SupabaseLike
  verifyIdToken: (idToken: string) => Promise<VerifyGoogleResult>
  authenticateRawAdminToken: (
    token: string,
  ) => Promise<{ ok: true } | { ok: false; status: number; message: string }>
  issueSession: (
    opts: { rememberLogin?: boolean; metadata?: Record<string, unknown> },
  ) => Promise<{ token: string; expires_at: string }>
  recordAccess: (ev: Record<string, unknown>) => Promise<void>
}

export type HandlerResult = { ok: boolean; status: number; body: Record<string, unknown> }

// 監査ログの失敗は本処理（ログイン・CRUD）を壊さない。
async function safeRecord(
  record: (ev: Record<string, unknown>) => Promise<void>,
  ev: Record<string, unknown>,
): Promise<void> {
  try {
    await record(ev)
  } catch (err) {
    console.error("journal allowlist access log failed:", err instanceof Error ? err.message : String(err))
  }
}

export async function handleGoogleSession(
  body: unknown,
  deps: GoogleSessionDeps,
): Promise<HandlerResult> {
  if (!isRecord(body)) {
    return { ok: false, status: 400, body: { error: "入力が不正です。" } }
  }
  const idToken = typeof body.google_id_token === "string" ? body.google_id_token.trim() : ""
  const adminToken = typeof body.admin_token === "string" ? body.admin_token.trim() : ""
  const rememberLogin = body.remember_login === true // 既定: 保存しない
  if (!idToken || !adminToken) {
    return { ok: false, status: 400, body: { error: "google_id_token と admin_token は必須です。" } }
  }

  // 1段目: Google IDトークンの署名・クレーム検証。
  const verified = await deps.verifyIdToken(idToken)
  if (!verified.ok) {
    return { ok: false, status: 401, body: { error: "Googleログインの確認に失敗しました。" } }
  }
  const email = verified.email

  // allowlist 照合（無→403）。
  const entry = await lookupAllowedEmail(deps.supabase, email)
  if (!entry) {
    return { ok: false, status: 403, body: { error: "このアドレスは許可されていません。" } }
  }

  // 2段目: 既存の管理トークン検証（不一致→401）。
  const adminAuth = await deps.authenticateRawAdminToken(adminToken)
  if (!adminAuth.ok) {
    return { ok: false, status: 401, body: { error: "管理トークンが正しくありません。" } }
  }

  // 両方OK → セッション発行（scope=journal_google, email, role を metadata へ）。
  const session = await deps.issueSession({
    rememberLogin,
    metadata: {
      scope: JOURNAL_GOOGLE_SCOPE,
      email,
      role: entry.role,
      exchanged_via: "google_session",
    },
  })

  // 監査ログの失敗はログイン本体を壊さない（契約: 記録失敗でも発行は成功させる）。
  try {
    await deps.recordAccess({
      eventKind: "login",
      action: "login",
      page: "admin",
      method: "POST",
      apiPath: "/auth/google-session",
      actorKind: JOURNAL_GOOGLE_SCOPE,
      actorLabel: email,
    })
  } catch (err) {
    console.error("journal google-session access log failed:", err instanceof Error ? err.message : String(err))
  }

  return {
    ok: true,
    status: 200,
    body: { ok: true, session_token: session.token, expires_at: session.expires_at, email, role: entry.role },
  }
}

// ---------------------------------------------------------------------------
// 許可アドレス管理 GET/POST/DELETE /journal/allowed-emails（role=admin のみ）
// ---------------------------------------------------------------------------
export type AllowedEmailsRequest = {
  method: string
  body: unknown
  sessionEmail: string
  sessionRole: JournalRole
  supabase: SupabaseLike
  recordChange: (ev: Record<string, unknown>) => Promise<void>
}

export async function handleJournalAllowedEmails(
  req: AllowedEmailsRequest,
): Promise<HandlerResult> {
  const sessionEmail = normalizeEmail(req.sessionEmail)
  // viewer / その他スコープは不可。
  if (req.sessionRole !== "admin") {
    return { ok: false, status: 403, body: { error: "この操作は管理者のみ可能です。" } }
  }
  const method = String(req.method || "").toUpperCase()

  if (method === "GET") {
    const emails = await listAllowedEmails(req.supabase)
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        emails: emails.map((e) => ({ email: e.email, role: e.role, note: e.note, created_at: e.created_at })),
      },
    }
  }

  if (method === "POST") {
    const body = isRecord(req.body) ? req.body : {}
    const email = normalizeEmail(body.email)
    const role = body.role
    if (!email) {
      return { ok: false, status: 400, body: { error: "email は必須です。" } }
    }
    if (role !== "admin" && role !== "viewer") {
      return { ok: false, status: 400, body: { error: "role は admin または viewer を指定してください。" } }
    }
    // 自分自身の admin→viewer 降格はロックアウト防止のため不可。
    if (email === sessionEmail && role !== "admin") {
      return { ok: false, status: 400, body: { error: "自分の管理者権限は変更できません。" } }
    }
    const note = typeof body.note === "string" ? body.note.slice(0, 2000) : null
    await upsertAllowedEmail(req.supabase, { email, role, note, createdBy: sessionEmail })
    await safeRecord(req.recordChange, {
      eventKind: "action",
      action: "allowlist_upsert",
      page: "admin",
      method: "POST",
      apiPath: "/journal/allowed-emails",
      actorKind: JOURNAL_GOOGLE_SCOPE,
      actorLabel: sessionEmail,
      detail: { target_email: email, role },
    })
    return { ok: true, status: 200, body: { ok: true } }
  }

  if (method === "DELETE") {
    const body = isRecord(req.body) ? req.body : {}
    const email = normalizeEmail(body.email)
    if (!email) {
      return { ok: false, status: 400, body: { error: "email は必須です。" } }
    }
    // 自分自身の削除はロックアウト防止のため不可。
    if (email === sessionEmail) {
      return { ok: false, status: 400, body: { error: "自分の管理者権限は変更できません。" } }
    }
    await deleteAllowedEmail(req.supabase, email)
    await safeRecord(req.recordChange, {
      eventKind: "action",
      action: "allowlist_delete",
      page: "admin",
      method: "DELETE",
      apiPath: "/journal/allowed-emails",
      actorKind: JOURNAL_GOOGLE_SCOPE,
      actorLabel: sessionEmail,
      detail: { target_email: email },
    })
    return { ok: true, status: 200, body: { ok: true } }
  }

  return { ok: false, status: 405, body: { error: "対応していないメソッドです。" } }
}

// ---------------------------------------------------------------------------
// 通常APIの権限ゲート（journal_google = 全店閲覧 + AI系 + チャット履歴新規保存）
// ---------------------------------------------------------------------------
// 履歴の新規保存のみ追加。item の変更・削除・復元は許可しない。
const JOURNAL_GOOGLE_ALLOWED_POST = new Set<string>([
  "/pos-journals/sync-read",
  "/pos-journals/chat-pdf-history",
  "/pos-journals/chat-pdf-history/archive-only",
  "/pos-journals/chat-pdf-history/archive-review",
  "/auth/logout",
  "/access/events", // ページ閲覧ログの記録（page_view）。
  "/pos-journals/ai-ask",
  "/pos-journals/ai-analysis",
  "/pos-journals/cohort-compare",
  "/pos-journals/knowledge/items", // 集計専用の読取（最大20IDのナレッジ本文取得。POSTだが参照）。
  "/foodcourt/ask",
  "/foodcourt/journal-brief",
  "/foodcourt/journal-deep-analysis",
  "/pos-journals/knowledge/generate-insight",
  "/pos-journals/knowledge/analyze-image",
])

// 閲覧(GET)でも横展開させないプレフィックス（設定・権限・chat-admin・ルーム設定）。
const JOURNAL_GOOGLE_DENIED_PREFIXES = [
  "/chat-admin",
  "/settings",
  "/permissions",
  "/rooms",
  "/room-config",
  "/room-settings",
]

function matchesPrefix(path: string, prefixes: string[]): boolean {
  return prefixes.some((p) => path === p || path.startsWith(`${p}/`))
}

export function journalGoogleRequestAllowed(method: string, path: string): boolean {
  const m = String(method || "").toUpperCase()
  const p = String(path || "")
  // 許可アドレス管理は別途 role=admin ゲートで判定する。
  if (p === "/journal/allowed-emails") return true
  if (m === "POST" && p === "/auth/logout") return true
  if (matchesPrefix(p, JOURNAL_GOOGLE_DENIED_PREFIXES)) return false
  if (m === "GET") return true // 全店閲覧
  if (m === "POST") return JOURNAL_GOOGLE_ALLOWED_POST.has(p)
  // 書込・更新・削除（PUT/PATCH/DELETE）は不可。
  return false
}
