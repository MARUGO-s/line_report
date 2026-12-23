import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { PGlite } from '@electric-sql/pglite';
import { receiptUsageRecorder } from '../supabase/functions/_shared/receipt_sales_gate.ts';
import { fetchLineQuotaChannels, fetchMonthlyUsage } from '../supabase/functions/_shared/usage_metrics.ts';

const fullAdmin = { ok: true, scopeKind: null, storeScope: null, roomScope: null, chatAdminAuthority: null };
const usageDayUrl = (date = '2026-12-23') => new URL('https://local.invalid/usage/ai-cost/day?date=' + date);
function dayHandler() {
  const source = readFileSync(new URL('../supabase/functions/admin-api/index.ts', import.meta.url), 'utf8');
  const start = source.indexOf('async function fetchAiUsageDay(');
  assert.ok(start > 0, 'missing daily usage reader');
  const end = source.indexOf('async function fetchAiUsageCostState(', start);
  assert.ok(end > start);
  assert.match(source, /req.method === "GET" && path === "\/usage\/ai-cost\/day"[\s\S]{0,120}fetchAiUsageDay\(supabase, url, authResult\)/);
  return vm.runInNewContext(stripTypeScriptTypes(source.slice(start, end)) + '\nfetchAiUsageDay');
}

test('day log: full admin only, validated JST date, no fallback to a wider scope', async () => {
  const day = dayHandler();
  const noDB = { from() { assert.fail('unexpected read'); } };
  for (const override of [{ ok: false }, { storeScope: 'fixture' }, { scopeKind: 'cron' },
    { roomScope: 'fixture' }, { chatAdminAuthority: {} }, { scopeKind: 'mtalk_admin' }]) {
    await assert.rejects(day(noDB, usageDayUrl(), { ...fullAdmin, ...override }), { status: 403 });
  }
  for (const value of ['', '2026-02-29', '2026-2-3', '2026/12/23', '2026-12-23&date=2026-12-24']) {
    await assert.rejects(day(noDB, usageDayUrl(value), fullAdmin), { status: 400 });
  }
});

test('day log: actual JST boundaries, stable ordering, more than 1000 logs and no message IDs', async () => {
  const day = dayHandler();
  const db = new PGlite();
  try {
    await db.exec(`create table ai_usage_events(id bigint primary key, created_at timestamptz, store_partition_key text default 'fixture',
      provider text default 'openai', model text default 'gpt-6.1-terra', surface text, input_tokens bigint default 1000,
      output_tokens bigint, cached_tokens bigint default 500, line_message_id text default 'PRIVATE');
      insert into ai_usage_events(id,created_at,output_tokens) select i,'2026-12-22T15:00Z',i from generate_series(1,1001) i;
      insert into ai_usage_events(id,created_at,output_tokens) values (1002,'2026-12-23T14:59:59.999999Z',1002),
        (1003,'2026-12-23T15:00Z',1003),(1004,'2026-12-22T14:59:59.999999Z',1004);
      insert into ai_usage_events(id,created_at,provider) values (1005,'2026-12-23T12:00Z','groq');`);
    let failAt = Infinity;
    const api = { from(name) {
      assert.equal(name, 'ai_usage_events');
      let fields, where = [], params = [], sort = [];
      function filter(column, op, value) { params.push(value); where.push(`${column} ${op} $${params.length}`); }
      return {
        select(s, o) { assert.equal(o.count, 'exact'); assert.doesNotMatch(s, /line_message_id|\*/); fields = s; return this; },
        gte(k,v) { filter(k,'>=',v); return this; }, lt(k,v) { filter(k,'<',v); return this; },
        neq(k,v) { filter(k,'<>',v); return this; }, order(k,o) { sort.push(k+(o.ascending?' asc':' desc')); return this; },
        async range(from,to) {
          if (from >= failAt) return { error: { message: 'PRIVATE' } };
          const condition = where.join(' and ');
          const count = (await db.query(`select count(*) as n from ai_usage_events where ${condition}`, params)).rows[0].n;
          const {rows} = await db.query(`select ${fields} from ai_usage_events where ${condition} order by ${sort.join(',')} limit ${to-from+1} offset ${from}`,params);
          return { count: Number(count), data: rows, error: null };
        },
      };
    } };
    const result = await day(api, usageDayUrl(), fullAdmin);
    assert.equal(result.date, '2026-12-23');
    assert.equal(result.events.length, 1002);
    assert.equal(result.events[0].cached_tokens, 500);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|line_message_id/);
    assert.deepEqual(Array.from(result.events, x => x.output_tokens), Array.from({length:1002}, (_,i)=>1002-i));
    assert.equal((await day(api, usageDayUrl('2026-12-25'), fullAdmin)).events.length, 0);
    failAt = 1;
    await assert.rejects(day(api, usageDayUrl(), fullAdmin), e => e.status === 503 && !e.message.includes('PRIVATE'));
  } finally { await db.close(); }
});

test('day log: date control opens JST costs, excludes inactive rows, escapes fields, handles empty/error and stale reads', async t => {
  const html = readFileSync(new URL('../public/ai-usage.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: 'https://sample.invalid/line_report/ai-usage.html', runScripts: 'outside-only' });
  const { window: w } = dom, doc = w.document;
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const data = { provider: 'openai', model: 'gpt-6.1-terra', store_partition_key: '<img src=x>', surface: null,
    created_at: '2026-12-22T15:00:00Z', input_tokens: 18270, cached_tokens: 16284, output_tokens: 211, event_count: 1 };
  const log = (events, date='2026-12-23') => ({ date, count: events.length, events });
  const apiPaths = [];
  let answer = () => log([data, {...data, provider:'kimi'}]);
  w.localStorage.setItem('line_report_ai_usage_rates_v7', JSON.stringify({jpyPerUsd:160}));
  w.LINE_REPORT_PAGES = { adminApiUrl: path => path };
  w.LINE_REPORT_AUTH = {getToken: ()=>'fixture', consumeUrlAuthParams: async ()=>{}};
  w.Chart = class { destroy() {} };
  w.HTMLDialogElement.prototype.showModal = function () {this.open = true;};
  w.HTMLDialogElement.prototype.close = function () {this.open = false; this.dispatchEvent(new w.Event('close'));};
  w.fetch = async (url,opts) => {
    assert.equal(opts.headers['x-admin-token'],'fixture');
    apiPaths.push(url);
    if (url.startsWith('/usage/ai-cost?')) return Response.json({daily_totals:[{ ...data, period_date:'2026/12/23' }],
      monthly_totals:[{ ...data, period_date:'2026/12' }]});
    assert.equal(url,'/usage/ai-cost/day?date=2026-12-23');
    const result = await answer();
    return result instanceof Response ? result : Response.json(result);
  };
  try {
    w.eval([...doc.scripts].find(s=>s.textContent.includes('function modelUsd(')).textContent);
    await turn();
    assert.equal(apiPaths.length,1);
    const date = doc.querySelector('#timeSeriesBody button');
    assert.ok(date, 'daily date must be an interactive button');
    date.click(); await turn();
    const detail = doc.querySelector('#usageDayDialog');
    assert.ok(detail.open);
    assert.match(detail.textContent, /00:00:00/);
    assert.match(detail.textContent, /¥0\.62/);
    assert.match(detail.textContent, /16,284/);
    assert.match(detail.textContent, /キャッシュ割引 ¥2\.48/);
    assert.equal(detail.querySelectorAll('tbody tr').length, 1);
    assert.equal(detail.querySelector('img'), null);
    detail.close();
    answer = () => log([{...data, input_tokens:1, output_tokens:1, cached_tokens:null}]);
    date.click(); await turn();
    assert.match(detail.querySelector('tbody').textContent,/¥0\.01未満/);
    assert.match(detail.querySelector('tbody').textContent,/—/);
    detail.close();
    let resume;
    answer = () => new Promise(resolve => {resume = resolve;});
    date.click(); await turn(); detail.close();
    answer = () => log([]);
    date.click(); await turn(); resume(log([data])); await turn();
    assert.match(detail.textContent,/利用記録がありません/);
    assert.doesNotMatch(detail.textContent,/00:00:00/);
    for (const value of [new Response('{}',{status:503}),{count:1,events:[],date:'2026-12-23'},log([data],'2026-12-22')]) {
      detail.close(); answer=()=>value; date.click(); await turn();
      assert.match(detail.textContent,/取得できません/);
      assert.doesNotMatch(detail.textContent,/¥0|記録がありません/);
    }
    const action = detail.querySelector('#dayAction');
    function assertDaily() {
      assert.ok(detail.open);
      assert.ok(doc.querySelector('.ts-tab.active[data-mode="day"]'));
      assert.equal(doc.querySelector('#timeSeriesBody button[data-day]')?.dataset.day, '2026/12/23');
    }
    detail.close();
    await t.test('show more keeps the daily tab and table', async () => {
      answer = () => log(Array(51).fill(data));
      date.click(); await turn();
      assert.equal(detail.querySelectorAll('#dayRows tr').length, 50);
      assert.equal(action.hidden, false);
      assert.match(action.textContent, /さらに表示/);
      action.click(); await turn();
      assert.equal(detail.querySelectorAll('#dayRows tr').length, 51);
      assert.equal(action.hidden, true);
      assertDaily();
    });
    detail.close(); doc.querySelector('.ts-tab[data-mode="month"]').click();
    assert.equal(doc.querySelector('#timeSeriesBody button'), null);
    assert.match(doc.querySelector('#timeSeriesBody').textContent, /2026\/12/);
    await t.test('failed and successful retries keep the daily tab and table', async () => {
      doc.querySelector('.ts-tab[data-mode="day"]').click();
      answer = () => new Response('{}', {status:503});
      doc.querySelector('#timeSeriesBody button[data-day]').click(); await turn();
      for (const retry of [1, 2]) {
        assertDaily();
        assert.match(detail.querySelector('#dayStatus').textContent, /取得できません/);
        assert.equal(action.hidden, false);
        assert.equal(action.textContent, '再試行');
        if (retry === 2) answer = () => log([data]);
        const before = apiPaths.length;
        action.click(); await turn();
        assert.deepEqual(apiPaths.slice(before), ['/usage/ai-cost/day?date=2026-12-23']);
      }
      assertDaily();
      assert.equal(detail.querySelectorAll('#dayRows tr').length, 1);
      assert.equal(action.hidden, true);
    });
  } finally { w.close(); }
});



test('monthly SQL: >1000 rows, JST boundaries, exclusions, unassigned totals and permissions', async () => {
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create table room_summary_settings(room_id text primary key,room_name text,receipt_report_store_partition_key text);
      create table line_webhook_delivery_logs(target_room_id text,store_partition_key text,method text,context text,line_send_success bool,created_at timestamptz);
      create table summary_delivery_logs(target_room_id text,details jsonb,reason text,line_send_attempted bool,line_send_success bool,run_at timestamptz);
      create table gmail_reservation_alert_logs(line_target_room_id text,line_message_sent_at timestamptz);
      create table reservation_today_alert_logs(room_id text,store_partition_key text,sent_at timestamptz);
      create table calendar_tomorrow_reminder_logs(room_id text,store_partition_key text,sent_at timestamptz);
      create table tokyo_dome_weekly_logs(room_id text,store_partition_key text,sent_at timestamptz,event_count int);
      create table line_receipt_mid_reports(room_id text,report_kind text,sent_at timestamptz);
      create table future_feature(id int);
      create table partition_parent(id int) partition by range(id);
      create table partition_leaf partition of partition_parent for values from (0) to (10);
      insert into room_summary_settings values ('Ctest','架空店舗','Test');
      insert into line_webhook_delivery_logs select 'Ctest','Test','push','test',true,'2026-09-01T00:00:00+09' from generate_series(1,1105);
      insert into line_webhook_delivery_logs values
        ('Ctest',null,'reply','test',true,'2026-09-30T14:59:59Z'),
        ('Ctest',null,'push','test',true,'2026-09-30T15:00:00Z'),
        ('Ctest',null,'push','test',true,'2026-08-31T14:59:59Z'),
        ('Ctest',null,'unknown','test',true,'2026-09-01T00:00:00Z'),
        ('Ctest',null,'push','test',false,'2026-09-01T00:00:00Z');
      insert into gmail_reservation_alert_logs values ('Unassigned','2026-09-01T00:00:00Z');
      insert into line_receipt_mid_reports values ('mtalk-group-12','monthly','2026-09-01T00:00:00Z'),('Ctest','monthly','2026-09-01T00:00:00Z');
      insert into tokyo_dome_weekly_logs values ('Ctest','Test','2026-09-01T00:00:00Z',0),('Ctest','Test','2026-09-01T00:00:00Z',1);`);
    await db.exec(readFileSync(new URL('../supabase/migrations/20260911120000_usage_accuracy.sql',import.meta.url),'utf8'));
    const usage = (await db.query(`select get_usage_monthly('2026-09') as data`)).rows[0].data;
    assert.equal(usage.total_push_rows,1108);
    assert.equal(usage.webhook_reply_rows,1);
    assert.equal(usage.unverified_push_rows,2);
    assert.equal(usage.unassigned_rows,1);
    assert.equal(usage.free_quota_remaining,null);
    assert.equal(usage.by_store.reduce((n,r)=>n+r.total,0),1109);
    assert.equal(usage.by_room.reduce((n,r)=>n+r.total,0),1109);
    assert.equal(usage.by_source_context.reduce((n,r)=>n+r.count,0),1108);
    const empty = (await db.query(`select get_usage_monthly('2026-12') as data`)).rows[0].data;
    assert.equal(empty.total_push_rows,0);
    assert.equal(Date.parse(empty.period_end),Date.parse('2026-12-31T15:00:00Z'));
    await assert.rejects(db.query(`select get_usage_monthly('2026-13')`));
    const sizes = (await db.query(`select get_storage_usage_stats() as data`)).rows[0].data;
    assert.equal(sizes.scope,'public_relations');
    assert(sizes.managed_tables.some(r=>r.table_name==='future_feature'));
    assert(sizes.managed_tables.some(r=>r.table_name==='partition_leaf'));
    assert(!sizes.managed_tables.some(r=>r.table_name==='partition_parent'));
    assert.equal(sizes.managed_tables.reduce((n,r)=>n+r.size_bytes,0),sizes.managed_tables_total_bytes);
    for (const role of ['anon','authenticated']) {
      await db.exec(`set role ${role}`);
      await assert.rejects(db.query(`select get_usage_monthly('2026-09')`));
      await assert.rejects(db.query(`select get_storage_usage_stats()`));
      await db.exec('reset role');
    }
    await db.exec('set role service_role');
    assert.equal((await db.query(`select get_usage_monthly('2026-09') as data`)).rows[0].data.total_push_rows,1108);
  } finally { await db.close(); }
});

test('quota: same token grouped, no global sum, 80%/zero/unlimited/failed/missing preserved', async () => {
  let calls=0;
  const channels=[{label:'A',token:'fake-shared'},{label:'B',token:'fake-shared'},{label:'C',token:'fake-none'},{label:'D',token:'fake-fail'},{label:'E',token:''}];
  const result=await fetchLineQuotaChannels(channels,async (url,init)=>{
    calls++;
    const token=init.headers.Authorization;
    if(token.includes('fail')) return new Response('private upstream error',{status:401});
    assert.equal(init.body,undefined);
    return Response.json(url.endsWith('consumption') ? {totalUsage:160} : token.includes('none') ? {type:'none'} : {type:'limited',value:200});
  });
  assert.equal(calls,6);
  assert.equal(result.channels.length,4);
  const first=result.channels.find(r=>r.labels.includes('A'));
  assert.deepEqual(first.labels,['A','B']); assert.equal(first.remaining,40);
  assert.equal(result.channels.find(r=>r.labels.includes('C')).limit,null);
  assert.equal(result.channels.find(r=>r.labels.includes('D')).used,null);
  assert.equal(result.channels.find(r=>r.labels.includes('E')).status,'not_configured');
  assert(!JSON.stringify(result).includes('fake-')); assert(!JSON.stringify(result).includes('private'));
});

test('quota: malformed/timeout/negative replies are unavailable, genuine zero remains zero', async()=>{
  for (const value of [null,{}, {totalUsage:-1},{totalUsage:'0'}]) {
    const r=await fetchLineQuotaChannels([{label:'A',token:'fake'}],async()=>Response.json(value));
    assert.equal(r.channels[0].used,null);
  }
  const r=await fetchLineQuotaChannels([{label:'A',token:'fake'}],async url=>Response.json(url.endsWith('consumption')?{totalUsage:0}:{type:'limited',value:0}));
  assert.equal(r.channels[0].remaining,0);
  const failure=await fetchLineQuotaChannels([{label:'A',token:'fake'}],async()=>{throw new Error('timeout')});
  assert.equal(failure.channels[0].status,'unavailable');
});

test('RPC failure and invalid counts never become 0', async()=>{
  for (const response of [{data:null,error:{message:'private'}},{data:{status:'ok'},error:null}]) {
    const result=await fetchMonthlyUsage({rpc:async()=>response});
    assert.equal(result.status,'unavailable'); assert.equal(result.total_push_rows,null);
    assert(!JSON.stringify(result).includes('private'));
  }
  const result=await fetchMonthlyUsage({rpc:async()=>{throw new Error('network')}});
  assert.equal(result.status,'unavailable');
});

// Run the actual usage page up to event registration, without auth, Chart.js or network.
function usagePage(savedRates = {}) {
  const html = readFileSync(new URL('../public/ai-usage.html', import.meta.url), 'utf8');
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .find(match => match[1].includes('function modelUsd('))?.[1];
  const end = script?.indexOf('dom.periodTabs.addEventListener');
  assert.ok(end > 0, 'missing usage page script or startup boundary');
  const nodes = new Map();
  const document = { getElementById(id) {
    if (id === 'timeSeriesChart') return null;
    if (!nodes.has(id)) nodes.set(id, {});
    return nodes.get(id);
  } };
  const context = vm.createContext({ document, window: {}, localStorage: {
    getItem: key => key === 'line_report_ai_usage_rates_v7' ? JSON.stringify(savedRates) : null,
  } });
  const page = vm.runInContext(script.slice(0, end) + '\n({ state, modelUsd, providerUsdAccurate, renderAll, renderTimeSeries })', context);
  return { ...page, html, markup: id => nodes.get(id).innerHTML };
}

// Exercise the image entry point's actual recorder wiring without starting Deno or calling a provider.
async function mtalkImageEvents(count) {
  const source = readFileSync(new URL('../supabase/functions/_shared/chat_store_file_bridge.ts', import.meta.url), 'utf8');
  const setup = source.match(/const recordAiUsage = receiptUsageRecorder\([\s\S]*?\n  \)/)?.[0];
  const firstResponse = source.match(/await recordAiUsage\([^\n]*analyzed\.usage\)/)?.[0];
  assert.ok(setup && firstResponse, 'missing M-talk image usage wiring');
  const rows = [];
  const record = vm.runInNewContext(`(async media => { ${setup}\n${firstResponse} })`, {
    receiptUsageRecorder, registry: { store_partition_key: 'test' }, openAiModel: 'gpt-6.1-terra',
    analyzed: { usage: { inputTokens: 1000, outputTokens: 1000, totalTokens: 2000, thinkingTokens: 0 } },
    supabase: { from: table => ({ insert: row => { assert.equal(table, 'ai_usage_events'); rows.push(row); return { error: null }; } }) },
  });
  for (let i = 0; i < count; i++) await record({ lineMessageId: `image-${i}` });
  assert.equal(rows.length, count);
  return rows;
}

test('M-talk image usage is recorded once on its own surface', async () => {
  const [row] = await mtalkImageEvents(1);
  assert.equal(row.surface, 'mtalk_image');
  assert.equal(row.line_message_id, 'image-0');
  assert.equal(row.total_tokens, 2000);
});

test('M-talk: ten images increase overall and model costs but not the price of one Web search', async () => {
  const db = new PGlite();
  try {
    await db.exec('create role anon; create role authenticated; create role service_role;');
    for (const migration of ['20260604030000_ai_usage_events', '20260622180000_ai_usage_model_totals',
      '20260622190000_ai_usage_surface', '20260709120000_ai_usage_time_series', '20260911020000_ai_usage_cached_tokens']) {
      await db.exec(readFileSync(new URL(`../supabase/migrations/${migration}.sql`, import.meta.url), 'utf8'));
    }
    await db.exec(`insert into ai_usage_events (store_partition_key,surface,provider,model,input_tokens,output_tokens,total_tokens)
      values ('test','mtalk','perplexity','sonar',1000,1000,2000), ('test','mtalk','groq','openai/gpt-oss-120b',1000,1000,2000)`);

    // Run the admin mapper against the real RPCs, then render its response in the actual usage page.
    const api = readFileSync(new URL('../supabase/functions/admin-api/index.ts', import.meta.url), 'utf8');
    const start = api.indexOf('const AI_USAGE_GEMINI_MODEL =');
    const end = api.indexOf('function asAppError(', start);
    assert.ok(start >= 0 && end > start);
    const fetchUsage = vm.runInNewContext(stripTypeScriptTypes(api.slice(start, end)) + '\nfetchAiUsageCostState',
      { AZURE_FOUNDRY_VISION_MODEL: 'gpt-5.4-nano' });
    const supabase = { async rpc(name, params) {
      if (name === 'ai_usage_image_counts') return { data: [] }; // unused legacy counts
      assert.match(name, /^ai_usage_(token_totals|model_totals|surface_model_totals|time_series)$/);
      const args = Object.keys(params).map((key, i) => `${key} => $${i + 1}`);
      return { data: (await db.query(`select * from ${name}(${args.join(',')})`, Object.values(params))).rows };
    } };
    const page = usagePage();
    async function render() {
      page.state.data = await fetchUsage(supabase, new URL('https://usage.invalid/'));
      page.renderAll();
      return page.markup('mtalkBrkBody');
    }
    const before = await render();
    assert.match(before, /Web検索 <strong>1回<\/strong>／検索1回あたり <strong>¥1<\/strong>/);
    assert.match(before, /openai\/gpt-oss-120b/);
    assert.match(page.markup('modelBrkBody'), /<tfoot>.*>¥1<.*<\/tfoot>/);
    await db.query(`insert into ai_usage_events (store_partition_key,surface,provider,model,input_tokens,output_tokens,
      total_tokens,thinking_tokens,cached_tokens,line_message_id)
      select store_partition_key,surface,provider,model,input_tokens,output_tokens,total_tokens,thinking_tokens,cached_tokens,line_message_id
      from jsonb_populate_recordset(null::ai_usage_events,$1::jsonb)`, [JSON.stringify(await mtalkImageEvents(10))]);
    const after = await render();
    assert.equal(after, before);
    assert.equal(page.state.data.openai.event_count, 10);
    assert.equal(page.providerUsdAccurate('openai'), 0.06);
    assert.match(page.markup('modelBrkBody'), /<tfoot>.*>¥10<.*<\/tfoot>/);
    const terra = page.markup('allAiTotalRow').split('<div class="total-card ').find(card => card.includes('>gpt-6.1-terra<'));
    assert.match(terra, />\$0\.06 \/ 10件</);
  } finally { await db.close(); }
});

test('Terra bills cache reads once, independent of Luna settings and Sol long-context rates', () => {
  const { modelUsd } = usagePage({ openai: { inUsd: 7, outUsd: 11 } });
  const row = { provider: 'openai', model: 'gpt-6.1-terra', event_count: 1,
    input_tokens: 100000, output_tokens: 10000, thinking_tokens: 5000 };
  assert.equal(modelUsd(row), 0.15);
  assert.equal(modelUsd({ ...row, cached_tokens: 50000 }), 0.1025);
  assert.equal(modelUsd({ ...row, cached_tokens: -1 }), 0.15);
  assert.equal(modelUsd({ ...row, cached_tokens: 100001 }), 0.055);
  assert.equal(modelUsd({ ...row, event_count: 1, input_tokens: 300000, cached_tokens: 50000 }), 0.58);
  assert.equal(modelUsd({ ...row, event_count: 3, input_tokens: 300000, cached_tokens: 50000 }), 0.3025);
  assert.equal(modelUsd({ ...row, model: 'gpt-5.6-luna' }), 0.81);
  assert.equal(modelUsd({ ...row, model: 'gpt-6-luna', cached_tokens: 50000 }), 0.015);
});

test('Terra, Sol rechecks and historical Luna stay separate in cards, breakdown and daily/monthly totals', () => {
  const page = usagePage();
  const cases = [
    ['gpt-6.1-terra', /売上レシート画像解析・件数確認/, '$1 / $5', '$1.03', '¥159'],
    ['gpt-6.2-sol', /Journal Report の分析・チャット・確認質問・深掘り統合.*売上.*矛盾.*再照合/, '$2 / $10', '$3.00', '¥465'],
    ['gpt-6-luna', /過去.*売上レシート画像解析・件数確認/, '$0.1 / $0.5', '$0.15', '¥23'],
    ['gpt-5.6-luna', /フードコート分析の最終統合/, '$1 / $6', '$1.60', '¥248'],
    ['gemini-3.1-flash-lite', /レシート通常解析/, '$0.25 / $1.5', '$0.40', '¥62'],
  ];
  const models = cases.map(([model]) => ({
    provider: model.startsWith('gemini') ? 'gemini' : 'openai', model,
    event_count: 10, input_tokens: 1000000, output_tokens: 100000,
  }));
  models[0].cached_tokens = 500000;
  models.push({ ...models[0], model: 'unknown-legacy' });
  page.state.data = {
    models,
    daily_totals: models.map(m => ({ ...m, period_date: '2026-12-23' })),
    monthly_totals: models.map(m => ({ ...m, period_date: '2026-12' })),
  };
  page.renderAll();
  const cards = page.markup('allAiTotalRow').split('<div class="total-card ');
  const breakdown = page.markup('modelBrkBody');
  const rows = breakdown.match(/<tbody>(.*?)<\/tbody>/)[1].match(/<tr>.*?<\/tr>/g);
  assert.equal(rows.length, cases.length);
  for (const [model, usage, rate, usd, jpy] of cases) {
    const matches = cards.filter(c => c.includes(`>${model}<`));
    assert.equal(matches.length, 1, model);
    const card = matches[0];
    if (model === 'gpt-6.1-terra') assert.match(card, /^openai"><div class="tc-prov">OpenAI \/ GPT-6\.1 Terra</);
    assert.match(card, usage);
    assert.ok(card.includes(`>${usd} / 10件<`) && card.includes(`>${jpy}<`), card);
    const row = rows.find(r => r.includes(`>${model}<`));
    assert.match(row, usage);
    assert.ok(row.includes(`>${rate}<`) && row.includes(`>${jpy}<`), row);
  }
  assert.equal(page.providerUsdAccurate('openai'), 5.775);
  assert.match(breakdown, /<tfoot>.*>¥957<.*<\/tfoot>/);
  assert.doesNotMatch(page.markup('allAiTotalRow'), /unknown-legacy/);
  for (const [mode, date] of [['day', '2026-12-23'], ['month', '2026-12']]) {
    page.state.timeSeriesMode = mode;
    page.renderTimeSeries();
    const body = page.markup('timeSeriesBody').match(/<tbody>(.*?)<\/tbody>/)[1];
    const table = JSDOM.fragment(`<table><tbody>${body}</tbody></table>`);
    assert.equal(table.querySelectorAll('button[data-day]').length, mode === 'day' ? 1 : 0);
    assert.deepEqual([...table.querySelectorAll('td')].map(cell => cell.textContent),
      [date, '5,000,000', '500,000', '5,500,000', '¥957']);
  }
  assert.equal(/現行本番モデルのみ|現在使用中のAIモデル一覧/.test(page.html), false);
});
