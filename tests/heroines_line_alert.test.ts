import assert from "node:assert/strict"
import test from "node:test"
import {
  handleHeroinesLineAlert,
  type HeroinesAlertConfig,
} from "../supabase/functions/heroines-line-alert/index.ts"

const config: HeroinesAlertConfig = {
  authToken: "a".repeat(40),
  channelAccessToken: "b".repeat(40),
  userId: "U00000000000000000000000000000000",
}
const request = (body: string, token = config.authToken) => new Request("https://example.test/alert", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  },
  body,
})
const readJson = async (response: Response) => await response.json() as Record<string, unknown>

test("Heroines LINE alert accepts one authenticated text and uses only the configured user", async () => {
  const sent: unknown[][] = []
  const response = await handleHeroinesLineAlert(request(JSON.stringify({ text: "公演のお知らせ" })), config,
    async (...args) => { sent.push(args); return { ok: true } })
  assert.equal(response.status, 200)
  assert.deepEqual(await readJson(response), { ok: true })
  assert.deepEqual(sent, [[config.userId, "公演のお知らせ", config.channelAccessToken]])
})

test("Heroines LINE alert rejects non-POST and invalid credentials without sending", async () => {
  let sends = 0
  const send = async () => { sends += 1; return { ok: true } }
  const get = await handleHeroinesLineAlert(new Request("https://example.test/alert"), config, send)
  assert.equal(get.status, 405)
  const unauthorized = await handleHeroinesLineAlert(request(JSON.stringify({ text: "test" }), "wrong"), config, send)
  assert.equal(unauthorized.status, 401)
  assert.equal(sends, 0)
})

test("Heroines LINE alert fails closed when dedicated secrets are missing or invalid", async () => {
  const send = async () => ({ ok: true })
  for (const partial of [
    { ...config, authToken: "short" },
    { ...config, channelAccessToken: "b".repeat(20) + " " + "b".repeat(20) },
    { ...config, userId: "not-a-line-user" },
  ]) {
    const response = await handleHeroinesLineAlert(request(JSON.stringify({ text: "test" })), partial, send)
    assert.equal(response.status, 503)
  }
})

test("Heroines LINE alert rejects malformed, extra, empty, and oversized input", async () => {
  const send = async () => ({ ok: true })
  const malformed = await handleHeroinesLineAlert(request("{"), config, send)
  assert.equal(malformed.status, 400)
  const extra = await handleHeroinesLineAlert(request(JSON.stringify({ text: "test", userId: config.userId })), config, send)
  assert.equal(extra.status, 400)
  const empty = await handleHeroinesLineAlert(request(JSON.stringify({ text: "  " })), config, send)
  assert.equal(empty.status, 400)
  const tooLong = await handleHeroinesLineAlert(request(JSON.stringify({ text: "x".repeat(4_501) })), config, send)
  assert.equal(tooLong.status, 400)
  const wrongType = await handleHeroinesLineAlert(new Request("https://example.test/alert", {
    method: "POST", headers: { Authorization: `Bearer ${config.authToken}`, "Content-Type": "text/plain" }, body: "test",
  }), config, send)
  assert.equal(wrongType.status, 415)
  const oversized = await handleHeroinesLineAlert(new Request("https://example.test/alert", {
    method: "POST",
    headers: { Authorization: `Bearer ${config.authToken}`, "Content-Type": "application/json" },
    body: "x".repeat(8 * 1024 + 1),
  }), config, send)
  assert.equal(oversized.status, 413)
})

test("Heroines LINE alert does not expose LINE API failures", async () => {
  const response = await handleHeroinesLineAlert(request(JSON.stringify({ text: "test" })), config,
    async () => ({ ok: false }))
  assert.equal(response.status, 502)
  assert.deepEqual(await readJson(response), { ok: false, error: "line_send_failed" })
})
