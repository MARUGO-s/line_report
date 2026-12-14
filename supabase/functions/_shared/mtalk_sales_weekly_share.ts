/**
 * 全店舗売上 週報ページの共有リンク（ログインなしで開ける、期限付き）。
 *
 * - 鍵は 32 バイトの乱数（base64url、43文字）。保存するのは SHA-256 のハッシュだけ。
 * - 鍵は URL のフラグメント（#k=…）に入れる。フラグメントはサーバーへ送られず、Referer にも載らない。
 * - 1つの鍵で開けるのは、発行した週・ルームの週報だけ。期限は発行から2週間。
 * - URL にはログインで開くときと同じ group_id / week_start も入れる。M-talk にログインしている人は
 *   鍵の期限に関係なく、これまでどおりログインで開く（ほかの週にも切り替えられる）。
 */
import { salesWeeklyPageUrl } from './mtalk_sales_weekly.ts'

// deno-lint-ignore no-explicit-any
type DbClient = any

export const SALES_WEEKLY_SHARE_TTL_DAYS = 14
export const SALES_WEEKLY_SHARE_TABLE = 'sales_weekly_share_links'
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/

function base64Url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function generateSalesWeeklyShareToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return base64Url(bytes)
}

export function isSalesWeeklyShareToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value)
}

export async function hashSalesWeeklyShareToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function salesWeeklyShareExpiresAt(now: Date = new Date()): Date {
  return new Date(now.getTime() + SALES_WEEKLY_SHARE_TTL_DAYS * 86400000)
}

/** カードのボタンから開くページ。ログインしていればログインで、していなければ鍵（フラグメント）で開く。 */
export function salesWeeklySharePageUrl(token: string, groupId: number, weekStart: string): string {
  return `${salesWeeklyPageUrl(groupId, weekStart)}#k=${token}`
}

/** 共有リンクを発行して保存する。返すのは鍵そのもの（保存はハッシュだけ）。 */
export async function issueSalesWeeklyShareLink(
  supabase: DbClient,
  input: { groupId: number; weekStart: string; now?: Date },
): Promise<{ token: string; expiresAt: string }> {
  const token = generateSalesWeeklyShareToken()
  const expiresAt = salesWeeklyShareExpiresAt(input.now ?? new Date()).toISOString()
  const { error } = await supabase.from(SALES_WEEKLY_SHARE_TABLE).insert({
    token_hash: await hashSalesWeeklyShareToken(token),
    chat_group_id: input.groupId,
    week_start: input.weekStart,
    expires_at: expiresAt,
  })
  if (error) throw new Error('sales weekly share link insert failed')
  return { token, expiresAt }
}

/** 鍵から、開ける週とルームを引く。形が違う・見つからない・期限切れ・取り消し済みは null。 */
export async function resolveSalesWeeklyShareLink(
  supabase: DbClient,
  token: unknown,
  now: Date = new Date(),
): Promise<{ groupId: number; weekStart: string; expiresAt: string } | null> {
  if (!isSalesWeeklyShareToken(token)) return null
  const { data, error } = await supabase.from(SALES_WEEKLY_SHARE_TABLE)
    .select('chat_group_id, week_start, expires_at, revoked_at')
    .eq('token_hash', await hashSalesWeeklyShareToken(token))
    .maybeSingle()
  if (error) throw new Error('sales weekly share link lookup failed')
  if (!data || data.revoked_at) return null
  const expiresAt = String(data.expires_at ?? '')
  const expiresMs = Date.parse(expiresAt)
  if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) return null
  const groupId = Number(data.chat_group_id)
  const weekStart = String(data.week_start ?? '').slice(0, 10)
  if (!Number.isSafeInteger(groupId) || groupId <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) return null
  return { groupId, weekStart, expiresAt: new Date(expiresMs).toISOString() }
}
