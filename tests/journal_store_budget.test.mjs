import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
const page=fs.readFileSync(new URL('../public/jnm/jnl2txt.html',import.meta.url),'utf8');
const source=page.split('<script id="journal-store-budget">')[1]?.split('</script>')[0];
assert.ok(source,'店舗比較のスクリプトをJournalに同梱');
const api=vm.runInNewContext(source+'; StoreBudget',{URLSearchParams});
test('同期は対象外パス・他店舗・余計な引数を拒否',()=>{
 const src=page.split('<script id="journal-sync">')[1]?.split('</script>')[0];
 assert.ok(src);
 const allowed=vm.runInNewContext(src+'; JournalSync.allowed',{URLSearchParams});
 const path='/pos-journals/download?store_key=a&id=123';
 assert.ok(allowed(path,['a']));
 for(const bad of [path+'&id=2',path+'&extra=1',path.replace('=a','=b'),'/reservations/ai-facts?store_key=a','/pos-journals/upload?store_key=a'])assert.equal(allowed(bad,['a']),false);
});
test('期間と月跨ぎの手動日予算',async()=>{
 assert.equal(typeof api.period,'function');
 const p=api.period('2027-01-01','week');
 assert.equal(p.from,'2026-12-28'); assert.equal(p.to,'2027-01-03');
 assert.equal(api.period('2024-02-01','month').to,'2024-02-29');
 assert.equal(api.period('2027-01-01','day').to,'2027-01-01');
 const read=async url=>{const month=url.split('month=')[1];return {month,selected_store_key:'a',daily_budget_yen_by_date:Object.fromEntries(p.days.filter(d=>d.startsWith(month)).map(d=>[d,d==='2027-01-01'?200:100]))}};
 assert.equal(await api.budget('a',p,read),800);
 assert.equal(await api.budget('a',p,async url=>({...await read(url),daily_budget_yen_by_date:{}})),null);
});
test('店舗・期間の照合、未登録と0円、合計比率',async()=>{
 const p=api.period('2026-12-04','day');
 const data={store_key:'a',from:p.from,to:p.to,series:[{date:p.from,gross_sales_yen:0}],monthly_fallbacks:[],totals:{gross_sales_yen:0}};
 assert.equal(typeof api.sales,'function');
 assert.equal(await api.sales('a',p,async()=>data),0);
 assert.equal(await api.sales('a',p,async()=>({...data,series:[]})),null);
 await assert.rejects(api.sales('b',p,async()=>data));
 assert.equal(api.total([{actual:150,goal:100},{actual:50,goal:300}]).rate,50);
 assert.equal(api.total([{actual:0,goal:0}]).rate,null);
 assert.equal(api.total([{actual:null,goal:50}]).rate,null);
});
test('前年同月売上と合計比率、欠損・ゼロ',async()=>{
 const p=api.period('2025-02-10','month');
 assert.equal(typeof api.priorMonth,'function');
 assert.equal(api.priorMonth(p).to,'2024-02-29');
 assert.equal(api.priorMonth(api.period('2024-02-29','month')).to,'2023-02-28');
 assert.equal(api.priorMonth(api.period('2026-01-01','week')),null);
 const items=[{actual:150,prior:100},{actual:50,prior:300}];
 assert.equal(api.total(items).yoy,50);
 assert.equal(api.total(items).prior,400);
 for(const prior of [null,0,-1]) assert.equal(api.total([{actual:20,prior}]).yoy,null);
 assert.equal(api.total([{actual:0,prior:100}]).yoy,0);
 assert.equal(api.total([...items,{actual:0,prior:null}]).yoy,null);
});
test('364日前と前年同日付、閏日、前年差額',()=>{
 const p=api.period('2024-02-29','day');
 assert.equal(api.previous(p).from,'2023-03-02');
 assert.equal(api.previous(p,'date'),null);
 assert.equal(api.previous(api.period('2025-03-01','day'),'date').from,'2024-03-01');
 const week=api.previous(api.period('2027-01-01','week'));
 assert.equal(week.from,'2025-12-29');assert.equal(week.to,'2026-01-04');
 assert.equal(api.total([{actual:0,prior:-10},{actual:3,prior:0}]).change,13);
 assert.equal(api.total([{actual:null,prior:10}]).change,null);
});
const query={mode:'day',date:'2024-02-29',basis:'date'};
const item={store_key:'a',actual:0,goal:null,prior:null,errors:['goal']};
const reply={ok:true,...query,from:query.date,to:query.date,prior_from:null,prior_to:null,rows:[item]};
test('一括GETは店舗・期間・失敗項目を照合する',async()=>{
 const calls=[];
 const rows=await api.compare(query,['a'],async url=>{calls.push(url);return reply});
 assert.deepEqual(calls,['/pos-journals/store-comparison?mode=day&date=2024-02-29&basis=date&stores=a']);
 assert.equal(rows[0].actual,0);
 for(const invalid of [{ok:false},{prior_from:'2023-03-01'},{basis:'weekday'},{rows:[]},{rows:[item,item]},
   ...[{store_key:'b'},{errors:undefined},{actual:1.2},{goal:1},{prior:0},{errors:['other']}].map(x=>({rows:[{...item,...x}]}))]){
   await assert.rejects(api.compare(query,['a'],async()=>({...reply,...invalid})));
 }
});
test('404/405限定の旧GETは同時4件以内・部分表示',async()=>{
 for(const status of [401,403,429,500,404,405]){
   let calls=0, pending=0, peak=0, partial=false;
   const read=async url=>{
     if(++calls===1)throw Object.assign(Error('HTTP 404'),{status});
     peak=Math.max(peak,++pending);await new Promise(resolve=>setImmediate(resolve));pending--;
     const {store_key,month,from,to}=Object.fromEntries(new URLSearchParams(url.split('?')[1]));
     return month?{selected_store_key:store_key,month,daily_budget_yen_by_date:{[query.date]:10}}:
       {store_key,from,to,series:[{date:from,gross_sales_yen:5}],monthly_fallbacks:[],totals:{gross_sales_yen:5}};
   };
   const task=api.compare({...query,basis:'weekday'},['a','b','c'],read,rows=>{if(rows[0].actual===5 && rows[2].prior===undefined)partial=true});
   if(![404,405].includes(status)){await assert.rejects(task);assert.equal(calls,1);continue}
   const rows=await task;
   assert.ok(partial && peak>1 && peak<=4);assert.equal(calls,10);
   assert.equal(api.total(rows).prior,15);assert.equal(api.total(rows).goal,30);
 }
});
test('キャッシュ即時表示と再検証・期限・強制更新・遅延排除',async()=>{
 let now=0, valid=true, value=1;
 const seen=[];
 const cache=api.cacheFor(()=>valid,()=>now);
 const load=(read=async()=>value,force=false,ttl=60000)=>cache.load('a',ttl,force,read,(v,at,busy)=>seen.push([v,at,busy]));
 await load();now=59999;value=2;
 const updating=load();assert.deepEqual(seen.at(-1),[1,0,true]);await updating;
 assert.deepEqual(seen.at(-1),[2,59999,false]);
 const forced=load(undefined,true);assert.equal(seen.at(-1)[0],null);await forced;
 now+=60000;const expired=load();assert.equal(seen.at(-1)[0],null);await expired;
 let release;const old=load(()=>new Promise(resolve=>{release=resolve}));
 value=3;await load();release(4);await old;assert.equal(seen.at(-1)[0],3);
 await assert.rejects(load(async()=>{throw Error('invalid')}));
 const retry=load();assert.equal(seen.at(-1)[0],null);await retry;
 valid=false;const count=seen.length;await load();assert.equal(seen.length,count);
});
test('比較用admin GETは空のJSONでもHTTPステータスを伝える',async()=>{
 const src=page.slice(page.indexOf('async function adminApiFetch(')).split('\n}')[0]+'\n}';
 const request=vm.runInNewContext(src+';adminApiFetch',{
   PAGES:{adminApiUrl:path=>path},getAdminToken:()=>true,FormData:class{},
   fetch:async()=>({status:405,ok:false,json:async()=>null})
 });
 await assert.rejects(request('/pos-journals/store-comparison?mode=day',{maxAttempts:1,storeComparison:true}),e=>e.status===405);
});
test('Journal から開く',()=>{
 const html=fs.readFileSync(new URL('../public/jnm/jnl2txt.html',import.meta.url),'utf8');
 assert.ok(html.includes('id="storeBudgetBtn"') && html.includes('StoreBudget.open('));
});
