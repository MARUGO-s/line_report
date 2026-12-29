import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
const page=fs.readFileSync(new URL('../public/jnm/jnl2txt.html',import.meta.url),'utf8');
const source=page.split('<script id="journal-store-budget">')[1]?.split('</script>')[0];
assert.ok(source,'店舗比較のスクリプトをJournalに同梱');
const api=vm.runInNewContext(source+'; StoreBudget',{URLSearchParams});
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
test('Journal から開く',()=>{
 const html=fs.readFileSync(new URL('../public/jnm/jnl2txt.html',import.meta.url),'utf8');
 assert.ok(html.includes('id="storeBudgetBtn"') && html.includes('StoreBudget.open('));
});
