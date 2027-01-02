import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

const page = readFileSync(new URL('../public/foodcourt-evolution.html', import.meta.url), 'utf8')

test('AI evolution page follows the five-tab design handoff with overview as default', () => {
  const tabs = [...page.matchAll(/data-tab="([^"]+)"/g)].map(match => match[1])
  assert.deepEqual(tabs, ['overview', 'curve', 'records', 'settings', 'evolution'])
  assert.match(page, /id="tabOverview"[^>]*data-panel="overview">/)
  for (const panel of ['tabCurve', 'tabRecords', 'tabSettings', 'tabEvolution']) {
    assert.match(page, new RegExp(`id="${panel}"[^>]*hidden`))
  }
  assert.match(page, /selectTab\('overview', false\)/)
})

test('each existing live-data block remains assigned to the intended tab', () => {
  assert.match(page, /id="tabOverview"[\s\S]*id="kpiGrid"[\s\S]*<\/section>/)
  assert.match(page, /id="tabCurve"[\s\S]*id="mapeSvg"[\s\S]*<\/section>/)
  assert.match(page, /id="tabRecords"[\s\S]*id="histTbody"[\s\S]*<\/section>/)
  assert.match(page, /id="tabSettings"[\s\S]*id="passingScoreRange"[\s\S]*<\/section>/)
  assert.match(page, /id="tabEvolution"[\s\S]*id="readinessCard"[\s\S]*id="ragCard"[\s\S]*id="loopCard"[\s\S]*<\/section>/)
  assert.match(page, /\/foodcourt\/evolution-history\?store_key=marugoS/)
  assert.match(page, /\/foodcourt\/prompt-evaluation-sets\/bootstrap/)
})

test('records default to twelve rows and can expand to all rows', () => {
  assert.match(page, /let showAllHistory = false/)
  assert.match(page, /allRows\.slice\(0,12\)/)
  assert.match(page, /直近12件だけ表示/)
})

test('evaluation distinguishes issued forecasts from retrospective results without demo values', () => {
  assert.match(page, /本番・事前予測/)
  assert.match(page, /参考・過去の再計算/)
  assert.match(page, /評価条件切替・比較不可/)
  assert.match(page, /prev\.evaluation_version===row\.evaluation_version/)
  assert.doesNotMatch(page, /最高精度モード|stars =|24\.5<small>|27\.5<small>/)
  assert.doesNotMatch(page, /<script>\s*document\.getElementById\('authCard'\)\.hidden = true/)
})

test('page ids remain unique after the layout reorganization', () => {
  const ids = [...page.matchAll(/\sid="([^"]+)"/g)].map(match => match[1])
  assert.equal(new Set(ids).size, ids.length)
})
test('issued error history, event bias and shadow model are separate from retrospective estimates',()=>{
  assert.match(page,/id="learningDiagnostics"[\s\S]*id="mapeSvg"/)
  assert.match(page,/evaluation\?\.learning/)
  assert.match(page,/event-calibration-v1/)
  assert.match(page,/税抜.*税込/)
})

const endpoints = {
  history: '/foodcourt/evolution-history?store_key=marugoS',
  loop: '/foodcourt/ai-loop-runs?limit=30&store_key=marugoS',
  rag: '/foodcourt/ai-rag?limit=100&store_key=marugoS',
  readiness: '/foodcourt/evolution-readiness?store_key=marugoS',
  prompts: '/foodcourt/prompt-evaluation-sets?store_key=marugoS',
}

// Run the actual page controller and renderers. Only the DOM, session and transport are synthetic.
async function openPage(initial = 'session-A', urlLogin = Promise.resolve(false)) {
  const script = page.match(/<script>\s*('use strict';[\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const dom = Object.fromEntries([...page.matchAll(/\sid="([^"]+)"([^>]*)>/g)].map(([, id, attrs]) => {
    const events = new Map<string, () => void>()
    return [id, {
      hidden: /\bhidden\b/.test(attrs), style: {}, value: '', textContent: '', innerHTML: '',
      addEventListener(type: string, fn: () => void) { events.set(type, fn) },
      click() { events.get('click')!() },
    }]
  }))
  const session = { value: initial }
  const logins: {input: string, url: string, surface: string, gate: PromiseWithResolvers<string>}[] = []
  const requests: {path: string, method: string, token: string, reply: (response: unknown) => void}[] = []
  runInNewContext(script, {
    document: { getElementById: (id: string) => dom[id], querySelectorAll: () => [], body: { getAttribute: () => null } },
    localStorage: { getItem: () => null },
    window: {
      LINE_REPORT_PAGES: { receiptAdminApiUrl: (p: string) => p, adminApiUrl: (p: string) => p },
      LINE_REPORT_AUTH: {
        getToken: () => session.value,
        consumeUrlAuthParams: () => urlLogin,
        loginWithToken(input: string, options: {sessionUrl: string, adminSurface: string}) {
          const gate = Promise.withResolvers<string>()
          logins.push({input, url: options.sessionUrl, surface: options.adminSurface, gate})
          return gate.promise.then(value => session.value = value)
        },
      },
    },
    fetch: (path: string, init: {method?: string, headers: Record<string, string>}) => new Promise(reply => {
      requests.push({path, method: init.method ?? 'GET', token: init.headers['x-admin-token'], reply})
    }),
  }, {filename: 'foodcourt-evolution.html'})
  await nextTurn()

  function batch() {
    const sent = requests.splice(0)
    assert.deepEqual(sent.map(r => r.path).sort(), Object.values(endpoints).sort())
    for (const request of sent) {
      assert.equal(request.method, 'GET')
      assert.equal(request.token, session.value)
    }
    const pending = new Map(sent.map(r => [r.path, r.reply]))
    function respond(path: string, status: number, body: unknown) {
      const reply = pending.get(path)
      assert.ok(reply, path)
      pending.delete(path)
      reply({status, ok: status === 200, json: async () => body})
    }
    return {
      async fail(branch: keyof typeof endpoints, status: number) {
        respond(endpoints[branch], status, {error: `HTTP ${status}`})
        await nextTurn()
      },
      async finish(label: string | null, score = 65) {
        const history = {
          rows: [{model_version: label}], passing_score: score, model_selection: {chosen: label},
          forecast_audit: label ? {chosen_model: label, evaluation: {reference_drivers: [{date: label, points: 1}]}} : undefined,
        }
        for (const path of pending.keys()) respond(path, 200, path === endpoints.history ? history : {})
        await nextTurn()
      },
    }
  }
  function reload() { dom.reloadBtn.click(); return batch() }
  function login() {
    dom.tokenInput.value = ' synthetic '
    dom.tokenBtn.click()
    const call = logins.shift()!
    assert.deepEqual([call.input, call.url, call.surface], ['synthetic', '/auth/session', 'line_report'])
    return call.gate
  }
  function visible(label: string, score = 65) {
    assert.equal(dom.resultArea.hidden, false, 'results should be visible')
    assert.equal(dom.authCard.hidden, true, 'login form should be hidden')
    assert.match(dom.authBadge.innerHTML, /接続済み/)
    assert.equal(dom.loadMsg.textContent, '')
    assert.equal(dom.authMsg.textContent, '')
    assert.ok(dom.kpiGrid.innerHTML.includes(`採用: ${label}`), `expected forecast ${label}`)
    assert.ok(dom.referenceDrivers.textContent.includes(label))
    assert.ok(dom.histTbody.innerHTML.includes(label))
    assert.ok(dom.modelSelWrap.innerHTML.includes(label))
    assert.equal(Number(dom.passingScoreLabel.textContent), score)
  }
  function denied() {
    assert.equal(dom.resultArea.hidden, true, 'unauthorized results must remain hidden')
    assert.equal(dom.authCard.hidden, false)
    assert.equal(dom.authBadge.innerHTML, '未接続')
  }
  return {dom, session, requests, batch, reload, login, visible, denied}
}

async function connectedPage() {
  const app = await openPage()
  await app.batch().finish('initial')
  app.visible('initial')
  return app
}

test('initial connection and refresh replace the displayed audit, including an absent audit', async () => {
  const app = await connectedPage()
  const update = app.reload()
  await update.fail('rag', 503) // optional, not an authorization error
  await update.finish('updated', 71)
  app.visible('updated', 71)
  await app.reload().finish(null)
  assert.equal(app.dom.resultArea.hidden, false)
  assert.match(app.dom.kpiGrid.innerHTML, /事前予測の記録を準備中/)
  assert.equal(app.dom.referenceDrivers.textContent, '')
})

for (const status of [200, 401, 403, 500]) {
  test(`late refresh ${status} cannot replace a newer successful refresh or its auth state`, async () => {
    const app = await connectedPage()
    const old = app.reload()
    await app.reload().finish('latest', 78)
    app.visible('latest', 78)
    if (status !== 200) await old.fail(status === 403 ? 'rag' : 'history', status)
    await old.finish('stale', 42)
    app.visible('latest', 78)
  })
}

for (const source of ['initial', 'refresh']) {
  test(`late ${source} success cannot reopen the page after a newer denial`, async () => {
    const app = await openPage()
    if (source === 'refresh') await app.batch().finish('initial')
    const old = source === 'refresh' ? app.reload() : app.batch()
    const latest = app.reload()
    await latest.fail('history', source === 'refresh' ? 401 : 403)
    app.denied()
    await latest.finish('denied')
    await old.finish('stale', 42)
    app.denied()
    assert.match(app.dom.loadMsg.textContent, /認証/)
    assert.doesNotMatch(app.dom.kpiGrid.innerHTML, /stale|denied/)
  })
}

for (const branch of ['loop', 'rag', 'readiness', 'prompts'] as const) {
  test(`optional ${branch} authorization failure blocks the entire initial load and refresh`, async () => {
    const app = await openPage()
    const initial = app.batch()
    await initial.fail(branch, 401)
    await initial.finish('denied')
    app.denied()
    await app.reload().finish('recovered')
    app.visible('recovered')
    const update = app.reload()
    await update.fail(branch, 403)
    app.denied()
    await update.finish('forbidden')
    app.denied()
    assert.match(app.dom.loadMsg.textContent, /認証/)
    assert.doesNotMatch(app.dom.kpiGrid.innerHTML, /forbidden/)
  })
}

test('late initial failure cannot disconnect a successful manual refresh', async () => {
  const app = await openPage()
  const initial = app.batch()
  await app.reload().finish('latest')
  await initial.fail('history', 500)
  await initial.finish('ignored')
  app.visible('latest')
})

test('a refresh queued at initial data commit takes precedence over the outer init continuation', async () => {
  const app = await openPage()
  Object.defineProperty(app.dom.passingScoreRange, 'value', {
    set(value) { if (value === 72) queueMicrotask(() => app.dom.reloadBtn.click()) },
  })
  await app.batch().finish('initial', 72)
  assert.equal(app.dom.resultArea.hidden, true)
  assert.equal(app.dom.loadMsg.textContent, '読み込み中…')
  await app.batch().finish('latest')
  app.visible('latest')
})

for (const status of [200, 403, 500]) {
  test(`a different session discards a pending refresh ${status} without another click`, async () => {
    const app = await connectedPage()
    const old = app.reload()
    app.session.value = 'session-B'
    if (status !== 200) await old.fail('history', status)
    await old.finish('stale')
    assert.equal(app.dom.resultArea.hidden, true)
    assert.equal(app.dom.authCard.hidden, true)
    assert.equal(app.dom.loadMsg.textContent, '読み込み中…')
    assert.doesNotMatch(app.dom.kpiGrid.innerHTML, /stale/)
    await app.reload().finish('latest')
    app.visible('latest')
  })
}

test('starting login invalidates initial reads even before the session exchange completes', async () => {
  const app = await openPage()
  const initial = app.batch()
  const login = app.login()
  await initial.finish('stale')
  assert.equal(app.dom.resultArea.hidden, true)
  assert.equal(app.dom.authMsg.textContent, '接続中…')
  login.resolve('session-B')
  await nextTurn()
  await app.batch().finish('reconnected')
  app.visible('reconnected')
})

test('superseded URL login and login success/error cannot start reads or change a newer login', async () => {
  const url = Promise.withResolvers<boolean>()
  const app = await openPage('', url.promise)
  const oldSuccess = app.login()
  const oldFailure = app.login()
  app.login().resolve('session-B')
  await nextTurn()
  await app.batch().finish('latest')
  app.visible('latest')
  url.reject(new Error('expired link'))
  oldSuccess.resolve('session-B')
  oldFailure.reject(new Error('obsolete login'))
  await nextTurn()
  assert.equal(app.requests.length, 0, 'superseded authentication must not launch a read')
  app.visible('latest')
})

test('a stale reconnect failure must not write to the login form after a newer refresh', async () => {
  const app = await openPage('')
  app.login().resolve('session-B')
  await nextTurn()
  const old = app.batch()
  await app.reload().finish('latest')
  await old.fail('history', 401)
  await old.finish('ignored')
  app.visible('latest')
})
