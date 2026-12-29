const StoreBudget = (() => {
  const iso = d => d.toISOString().slice(0,10);
  const shift = (s,n) => iso(new Date(Date.parse(s)+n*86400000));
  function period(date,mode) {
    let from=date, count=1;
    if(mode==='week') {
      from=shift(date,-((new Date(date).getUTCDay()+6)%7)); count=7;
    } else if(mode==='month') {
      from=date.slice(0,7)+'-01';
      const d=new Date(from); d.setUTCMonth(d.getUTCMonth()+1,0); count=d.getUTCDate();
    }
    const days=Array.from({length:count},(_,i)=>shift(from,i));
    return {mode,from,to:days.at(-1),days};
  }
  function sum(values) {
    return values.length && values.every(Number.isSafeInteger)?values.reduce((a,b)=>a+b,0):null;
  }
  async function budget(key,p,read) {
    const amounts=[];
    for(const month of new Set(p.days.map(d=>d.slice(0,7)))) {
      const data=await read('/receipts/sales?'+new URLSearchParams({store_key:key,month}));
      if(data.error || data.selected_store_key?.toLowerCase()!==key || data.month!==month) throw Error('budget');
      if(p.mode==='month') amounts.push(data.month_budget_yen);
      else for(const d of p.days) if(d.startsWith(month)) amounts.push(data.daily_budget_yen_by_date?.[d]);
    }
    return amounts.every(v=>v>=0)?sum(amounts):null;
  }
  async function sales(key,p,read) {
    const {from,to}=p;
    const data=await read('/pos-journals/sales-summary?'+new URLSearchParams({store_key:key,from,to}));
    if(data.error || data.store_key?.toLowerCase()!==key || data.from!==from || data.to!==to) throw Error('sales');
    const {series,monthly_fallbacks:f}=data;
    const gross=data.totals.gross_sales_yen;
    if(!series.length && !f.length && gross===0) return null;
    if(f.length) {
      if(p.mode!=='month'||series.length||f.length!==1||f[0].month!==from.slice(0,7)||f[0].gross_sales_yen!==gross) throw Error('monthly');
    } else if(series.some(r=>!p.days.includes(r.date)) || new Set(series.map(r=>r.date)).size!==series.length || sum(series.map(r=>r.gross_sales_yen))!==gross) throw Error('series');
    if(!Number.isSafeInteger(gross)) throw Error('amount');
    return gross;
  }
  function total(rows) {
    const actual=sum(rows.map(r=>r.actual)), goal=sum(rows.map(r=>r.goal));
    const diff=actual!==null && goal!==null ? actual-goal : null;
    return {actual,goal,diff,rate:diff!==null && goal>0 ? actual/goal*100 : null};
  }
  let panel;
  function close() { panel?.close(); panel?.remove(); panel=null; }
  function open(stores,read,valid,sample=false) {
    close();
    if(!valid()) return;
    const d=panel=document.createElement('dialog');
    d.setAttribute('aria-label','店舗別 売上と予算');
    d.style.cssText='padding:0;border:0;border-radius:15px;color:var(--text,#28251f);background:var(--surface,#fff);width:min(1020px,98vw);max-width:98vw;max-height:96dvh;margin:auto';
    const host=document.createElement('div');d.append(host);
    const root=host.attachShadow({mode:'open'});
    root.innerHTML=`<style>
    *{box-sizing:border-box}section{padding:clamp(12px,3vw,32px);font:14px/1.5 'Hiragino Sans','Yu Gothic',sans-serif;font-variant-numeric:tabular-nums;--line:var(--border,#e5dfd4)}
    header,nav,.tools,.tabs{display:flex;align-items:center;gap:6px;flex-wrap:wrap}header,nav{justify-content:space-between}h2{margin:0;font-size:clamp(17px,3vw,23px)}nav{margin:16px 0}button,input{min-height:44px;min-width:44px;font:inherit;color:inherit;background:transparent;border:1px solid var(--line);border-radius:8px;padding:0 10px;cursor:pointer}button:hover{border-color:#ad823c}button[aria-pressed=true]{background:#855915;color:white;border-color:transparent}.tabs button{padding:0 17px}input{width:150px}small,p{color:var(--text-2,#6b645a)}p{margin:10px 0}table{width:100%;border-collapse:collapse;table-layout:fixed;text-align:right}th,td{padding:16px 8px;border-bottom:1px solid var(--line);overflow-wrap:anywhere}th:first-child{text-align:left}thead{font-size:12px;color:var(--text-2,#6b645a)}tbody td:nth-child(2){font-weight:650}tbody tr:first-child{background:color-mix(in srgb,#c09746 13%,transparent);font-weight:bold}strong{font-size:17px;color:#148163}.bad{color:#ce3636}i{display:block;background:var(--line);height:5px;margin-top:5px;border-radius:3px;overflow:hidden}i b{display:block;height:100%;background:currentColor}small{display:block;font-weight:400}
    @media(max-width:740px){thead{display:none}tr{display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:12px 8px;border-bottom:1px solid var(--line)}td,th{display:block;border:0;padding:0}td:nth-child(4){grid-area:1/2}td:nth-child(2),td:last-child{text-align:left}td:not(:nth-child(4)):before{content:attr(data-label)' ';font-size:11px;font-weight:400;color:var(--text-2,#6b645a)}td:last-child{grid-column:1/-1}.tools{gap:4px}.tools input{width:139px;padding:0 2px}.tools button{padding:0 5px}.tabs{flex:1 0 100%;flex-wrap:nowrap}.tabs button{flex:1;padding:0 4px}.tools{width:100%;justify-content:space-between}p{font-size:12px;text-wrap:pretty}}
    </style><section><header><h2>店舗別 売上と予算</h2><button id="close">閉じる</button></header>
    <nav><div class="tabs"><button data-mode="month">月別</button><button data-mode="week">週別</button><button data-mode="day">日別</button></div>
    <div class="tools"><button id="back" aria-label="前の期間">‹</button><input type="date" aria-label="基準日" min="2000-01-01" max="2099-12-31"><button id="next" aria-label="次の期間">›</button><button id="now">今日</button></div></nav>
    <p role="status"></p><table><thead><tr><th>店舗</th><th>売上</th><th>予算</th><th>予算達成率</th><th>予算差額</th></tr></thead><tbody></tbody></table>
    <p>達成率 ＝ 売上 ÷ 期間予算。週は月曜〜日曜。進行中の期間も予算は全期間分です。</p><small>「—」は未登録・取得不可・計算対象外。未取得分を0円として合計しません。</small></section>`;
    const $=s=>root.querySelector(s), body=$('tbody'), date=$('input');
    const today=()=>iso(new Date(Date.now()+9*3600000));
    let mode='month',version=0;
    const money=v=>v===null?'—':v.toLocaleString('ja-JP')+'円';
    function row(name,values,note='') {
      const tr=body.insertRow(), title=document.createElement('th');
      title.scope='row'; title.textContent=name; tr.append(title);
      if(note){const n=document.createElement('small');n.textContent=note;title.append(n)}
      const {actual,goal,diff,rate}=values;
      function cell(label,text,bad){const td=tr.insertCell();td.dataset.label=label;td.textContent=text;if(bad)td.className='bad';return td}
      cell('売上',money(actual),actual<0);cell('予算',money(goal));
      const td=cell('達成率',rate===null?'—':'');
      if(rate!==null){
        const num=document.createElement('strong');
        num.textContent=(rate<100 && rate>=99.95?'<100':rate.toFixed(1))+'%';
        if(rate<100)num.className='bad';
        const track=document.createElement('i'),bar=document.createElement('b');
        bar.style.width=Math.max(0,Math.min(rate,100))+'%';track.append(bar);num.append(track);td.append(num);
      }
      cell('予算差額',(diff>0?'+':'')+money(diff),diff<0);
    }
    async function load() {
      const id=++version;
      body.replaceChildren();
      if(!valid())return close();
      if(!date.value || !date.validity.valid){$('p').textContent='基準日を選択してください';return}
      const p=period(date.value,mode);
      const label=(sample?'サンプルデータ ｜ ':'')+p.from+(p.from===p.to?'':' 〜 '+p.to);
      for(const b of root.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed',String(b.dataset.mode===mode));
      const active=()=>id===version && d.open && panel===d && valid();
      const get=url=>{if(!active())throw Error('expired');return read(url)};
      $('p').textContent=label+'　集計中…';
      const rows=[];
      for(let i=0;i<stores.length && active();i+=3){
        rows.push(...await Promise.all(stores.slice(i,i+3).map(async s=>{
          const k=s.store_key;
          const [a,b]=await Promise.allSettled([sales(k,p,get),budget(k,p,get)]);
          return {name:s.store_name,actual:a.value??null,goal:b.value??null,note:[a.status==='rejected'?'売上取得不可':a.value===null?'売上未登録':'',b.status==='rejected'?'予算取得不可':b.value===null?'予算未設定':''].filter(Boolean).join('・')};
        })));
      }
      if(!active())return;
      $('p').textContent=label+'　'+rows.length+'店舗';
      if(rows.length>1)row('合計',total(rows));
      for(const r of rows)row(r.name,total([r]),r.note);
    }
    function move(dir){if(!date.value)return;const p=period(date.value,mode);date.value=shift(dir<0?p.from:p.to,dir);load()}
    $('#back').onclick=()=>move(-1);$('#next').onclick=()=>move(1);
    date.onchange=load;$('#now').onclick=()=>{date.value=today();load()};
    for(const b of root.querySelectorAll('[data-mode]'))b.onclick=()=>{mode=b.dataset.mode;load()};
    $('#close').onclick=close;d.onclose=()=>{if(panel===d)close()};
    document.body.append(d);d.showModal();date.value=today();load();
  }
  return {period,budget,sales,total,open,close};
})();
