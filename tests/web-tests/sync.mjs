import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const html=fs.readFileSync(['../../public/jnm/','../web/','../web/public/jnm/'].map(dir=>new URL(dir+'jnl2txt.html',import.meta.url)).find(url=>fs.existsSync(url)),'utf8');
const browser=await chromium.launch({channel:'chrome',args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
try {
 console.log('Chrome',browser.version());
 const failures=[];
 function check(name,ok){console.log(name,ok?'PASS':'FAIL');if(!ok)failures.push(name)}
 let gross=333,actual=123456;
 let salesAttempts=0,localRole=false;
 const ctx=await browser.newContext({serviceWorkers:'block'});
 ctx.setDefaultTimeout(4000);
 const errors=[],calls=[],origin='https://fixture.invalid';
 ctx.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
 const base={ok:true,version:1,owner:'a'.repeat(64),scope:'b'.repeat(64)},revision='c'.repeat(64);
 const key=Buffer.alloc(32,7).toString('base64');
 const download='/pos-journals/download?store_key=a&id=123';
 let stores=['a'];
 let access=200,verify=200,hold=null,denyRead=false,modeOverride='',indexed=true;
 let bookingStatus=200,bookingHold,verifyCount=0,accessCount=0;
 await ctx.addInitScript(()=>{
   if(location.origin!=='https://fixture.invalid')return;
   localStorage.setItem('jnl2txt_selected_store_v1','a');
   window.LINE_REPORT_AUTH={getToken:()=>window.loggedOut?'':'synthetic'};
   window.LINE_REPORT_PAGES={adminApiUrl:p=>'/api'+p,STORE_NAMES:{a:'合成店',B:'第二店'}};
 });
 await ctx.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url());
   if(u.origin!==origin)return route.abort();
   if(u.pathname==='/')return route.fulfill({contentType:'text/html; charset=utf-8',body:html});
   if(!u.pathname.startsWith('/api/'))return route.abort();
   const path=u.pathname.slice(4);
   if(path==='/reservations/ai-facts'&&bookingStatus!==200){const status=bookingStatus;await bookingHold;return route.fulfill({status,json:{error:'denied'}})}
   let json={ok:true},status=200;
   if(path==='/reservations/ai-facts')json={totals:{reservation_count:8,guest_total:22},items:[{name:'NEVER-PERSIST'}]};
   if(path==='/auth/verify'){
     verifyCount++;if(!verify)return route.abort('internetdisconnected');
     status=verify;json={ok:true,scopeKind:localRole?'admin':'journal_google',role:'viewer'};
   }
   if(localRole&&path.endsWith('/sales-summary')){
     assert.equal(req.method(),'GET');
     return ++salesAttempts===1?route.fulfill({status:502,json:{error:'temporary'}}):route.fulfill({json:{totals:{gross_sales_yen:444}}});
   }
   if(path.endsWith('/sync-access'))accessCount++;
   if(path.endsWith('/sync-access')){status=access;await hold;json=status===200?{...base,key,stores}:{error:status===503?'sync_unavailable':'unavailable'}}
   if(path.endsWith('/sync-index'))json={...base,items:indexed?[{path:download}]:[],next:null};
   if(path.endsWith('/sync-read')){
     if(denyRead)return route.fulfill({status:403,json:{error:'sync_denied'}});
     const {items}=req.postDataJSON();calls.push(...items);
     json={...base,items:items.map(({id,path,known})=>{
       if(modeOverride)return {id,[modeOverride]:true};
       if(known===revision&&gross===333&&actual===123456)return {id,revision,unchanged:true};
       const p=new URL(path,origin).searchParams;
       let data={ok:true,store_key:'a',id:'123',bytes_base64:Buffer.from('SAMPLE-ORIGINAL').toString('base64')};
       if(path.includes('/sales-summary'))data={ok:true,store_key:p.get('store_key'),from:p.get('from'),to:p.get('to'),totals:{gross_sales_yen:gross}};
       if(path.includes('/sales-summary'))data.series=['journal','manual','receipt'].map((source,i)=>({date:p.get('from').slice(0,8)+'0'+(i+1),source_by_field:{gross_sales_yen:source}}));
       if(path.includes('/day-detail'))data={ok:true,store_key:'a',date:p.get('date'),available:true,gross_sales_yen:333,guest_count:2,tax_yen:30,meals:[{label:'ランチ',amount:333}],products:[{name:'合成商品',qty:1,amount:333}]};
       if(path.startsWith('/pos-journals?'))data={ok:true,files:[{id:123,original_file_name:'fixture.txt'}]};
       if(path.includes('store-comparison')){
         const date=p.get('date'),mode=p.get('mode'),basis=p.get('basis');
         const period=awaitPeriod(date,mode,basis);
         data={ok:true,date,mode,basis,...period,rows:[{store_key:'a',actual,goal:230000,prior:100000,errors:[]}]};
       }
       return {id,revision,unchanged:false,data};
     })};
   }
   await route.fulfill({json,status});
 });
 const page=await ctx.newPage();
 const sales=()=>page.evaluate(()=>{
   window.LINE_REPORT_SALES={render:(el,data)=>el.textContent=String(data.totals.gross_sales_yen)};
   const box=document.createElement('div');box.id='unifiedReportSales';document.body.append(box);
   currentReport={period:'2026-02-01'};
   window.doneSales=refreshUnifiedReportSales(currentReport,document).then(()=>box.textContent);
 });
 localRole=true;await page.goto(origin);await page.waitForFunction(()=>JournalSync.ready());
 await sales();check('non-Google GET retry',await page.evaluate(()=>doneSales)==='444'&&salesAttempts===2);
 await page.evaluate(()=>applySelectedStore('b',{silent:true,skipOverrides:true}));
 await page.reload();await page.waitForFunction(()=>JournalSync.ready());
 check('legacy restoration',await page.evaluate(()=>STORE_KEY==='b'&&document.querySelector('#storeSelect').value==='B'));
 localRole=false;
 const api=await import('node:vm').then(vm=>vm.runInNewContext(html.split('<script id="journal-store-budget">')[1].split('</script>')[0]+';StoreBudget',{URLSearchParams}));
 function awaitPeriod(date,mode,basis){const p=api.period(date,mode),q=api.previous(p,basis);return {from:p.from,to:p.to,prior_from:q?.from??null,prior_to:q?.to??null}}

 stores=['a','b'];
 const fav=page.locator('#journalStar');
 const reload=async()=>{await page.reload();await page.waitForFunction(()=>JournalSync.ready())};
 await reload();await page.selectOption('#storeSelect','B');await fav.click();
 const first=()=>page.locator('#storeSelect option').first().textContent();
 assert.match(await first(),/^★.*第二店/);
 await reload();assert.match(await first(),/^★.*第二店/);
 await page.selectOption('#storeSelect','B');await fav.click();assert.doesNotMatch(await first(),/★/);
 console.log('star priority, persistence, removal PASS');
 await fav.click();await page.evaluate(()=>JournalSync.browse('2024-02'));
 await page.evaluate(()=>setAuthUiState(false));
 let resumeAccess;hold=new Promise(r=>resumeAccess=r);
 const reqAccess=page.waitForRequest(r=>r.url().endsWith('/sync-access'));
 await page.reload();await reqAccess;
 assert.ok(await fav.isHidden());assert.ok(await page.locator('#journalResume').isHidden());
 assert.equal(await page.locator('#storeSelect option').count(),0);
 resumeAccess();hold=null;await page.waitForFunction(()=>JournalSync.ready());
 assert.equal(await page.inputValue('#storeSelect'),'B');
 assert.equal(await page.locator('dialog[open]').count(),0);
 assert.equal(await page.locator('#journalResume input').inputValue(),'2024-02');
 await page.locator('#journalResume').getByText(/333円/).waitFor();
 const ownerA=base.owner;
 await page.evaluate(()=>JournalSync.browse('2024-02'));
 stores=['a'];await page.evaluate(()=>JournalSync.refresh());await page.waitForFunction(()=>JournalSync.ready());
 assert.equal(await page.locator('dialog[open]').count(),0,'revoked store must not reopen');
 stores=['a','b'];base.owner='f'.repeat(64);await reload();
 assert.equal(await page.inputValue('#storeSelect'),'a');assert.doesNotMatch(await first(),/★/);
 assert.ok(await page.locator('#journalResume').isHidden());
 base.owner=ownerA;stores=['a'];await reload();
 assert.equal(await page.inputValue('#storeSelect'),'a');assert.ok(await page.locator('#journalResume').isHidden());
 check('rejected selection',await page.evaluate(async()=>{document.querySelector('#storeSelect').value='B';await applySelectedStore('b');return STORE_KEY==='a'&&document.querySelector('#storeSelect').value==='a'}));
 console.log('safe inline re-entry, owner + permissions PASS');
 stores=['a'];
 const probe=await ctx.newPage();
 const online=()=>probe.evaluate(()=>dispatchEvent(new Event('online')));
 const locked=async()=>assert.equal(await probe.evaluate(()=>JournalSync.ready()),false);
 verify=0;
 for(const scenario of ['login','reload','logout','switch','denial']){
   const before=accessCount;
   if(scenario==='login'){
     await probe.addInitScript(()=>{window.loggedOut=!sessionStorage.reloading;sessionStorage.reloading='1'});
     await probe.goto(origin);
     await probe.evaluate(async()=>{window.loggedOut=false;setAuthUiState(true);await initJournalStoreSelect()});
   }else{
     verify=0;
     await probe.reload();
   }
   await probe.waitForFunction(()=>document.querySelector('#journalSyncStatus').textContent.includes('認証を確認できません'));
   await locked();assert.equal(accessCount,before);
   const n=verifyCount;verify=200;
   if(scenario==='logout')await probe.evaluate(()=>setAuthUiState(false));
   if(scenario==='switch')await probe.evaluate(()=>{LINE_REPORT_AUTH.getToken=()=>'other';dispatchEvent(new Event('storage'));LINE_REPORT_AUTH.getToken=()=>'synthetic'});
   if(scenario==='denial')verify=403;
   if(scenario==='reload')await probe.evaluate(()=>{const now=Date.now();Date.now=()=>now+301000});
   else await online();
   if(scenario==='login'||scenario==='reload'){
     await probe.waitForFunction(()=>JournalSync.ready());
     assert.equal(accessCount,before+1);
   }else{
     if(scenario==='denial')await probe.waitForFunction(()=>!document.querySelector('#authCard').hidden);
     verify=200;await online();await probe.waitForTimeout(150);await locked();
     assert.equal(accessCount,before);
   }
   assert.equal(verifyCount,n+Number(!['logout','switch'].includes(scenario)),scenario);
 }
 await probe.close();calls.length=0;
 console.log('F04-R1 Chrome: login/online, reload/periodic, logout, account change, denial');
 await page.goto(origin);
 const open=()=>page.evaluate(()=>document.getElementById('storeBudgetBtn').click());
 const amount=page.getByText('123,456円',{exact:true}).first();
 await page.waitForFunction(()=>document.querySelector('#journalSyncStatus')?.textContent.includes('確認済'));
 await page.evaluate(()=>{window.answer=namedScope();namedPanel={close(){window.pdfClosed=true}}});
 await page.evaluate(()=>refreshAuthScope());
 assert.equal(await page.evaluate(()=>answer.epoch===namedEpoch&&!window.pdfClosed),true,'F03 same auth');
 await page.evaluate(()=>{window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));window.dispatchEvent(new Event('pageshow'))});
 await page.waitForFunction(()=>JournalSync.ready());
 assert.equal(await page.evaluate(()=>answer.epoch===namedEpoch&&!window.pdfClosed),true,'F03 resume');
 await page.evaluate(()=>{namedPanel=null});
 await open();assert.deepEqual(errors,[]);
 await amount.waitFor();
 const records=()=>page.evaluate(async()=>{
   const db=await new Promise(r=>{const q=indexedDB.open('journal-ui-v1');q.onsuccess=()=>r(q.result)});
   const rows=await new Promise(r=>{const q=db.transaction('entries').objectStore('entries').getAll();q.onsuccess=()=>r(q.result)});db.close();return rows.map(row=>({...row,cipher:Array.from(new Uint8Array(row.cipher))}));
 });
 const rows=await records();assert.ok(rows.length);
 const stamp=()=>page.locator('#journalSyncStatus').textContent().then(v=>v.match(/最終同期成功 [^・]+JST/)?.[0]);
 const size=()=>page.locator('#journalSyncSize').textContent();
 await page.evaluate(()=>document.querySelector('#journalSettingsOpen').click());
 await page.waitForFunction(n=>document.querySelector('#journalSyncSize')?.textContent.includes(n+' B'),rows.reduce((n,r)=>n+r.cipher.length,0));
 assert.match(await size(),/暗号文.*概算/);
 await page.locator('#journalSettingsClose').click();
 const firstStamp=await stamp();assert.ok(firstStamp,'successful sync JST');
 await page.evaluate(()=>{const Real=Date;window.Date=class extends Real{constructor(...args){super(...(args.length?args:[Real.now()+86400000]))}}});
 modeOverride='removed';await page.evaluate(path=>JournalSync.read(path).catch(()=>{}),download);modeOverride='';
 assert.equal(await stamp(),firstStamp);
 await page.evaluate(()=>window.Date=Object.getPrototypeOf(Date));
 console.log('JST retained on failed read + actual ciphertext bytes PASS');
 for(const row of rows){assert.equal(row.iv.length,12);assert.ok(row.cipher.length>16)}
 for(const value of [key,revision,'123456','synthetic','pos-journals'])assert.ok(!JSON.stringify(rows).includes(value));
 await page.evaluate(()=>{window.loggedOut=true;setAuthUiState(false)});
 assert.ok(!(await amount.isVisible()));assert.ok((await records()).length);
 let release;hold=new Promise(r=>release=r);calls.length=0;
 const starting=page.waitForRequest(r=>r.url().endsWith('/sync-access'));
 await page.reload();await starting;
 // レポートと認可対象を同じ店舗に固定。店舗変更による破棄とは分ける。
 await page.evaluate(()=>applySelectedStore('a',{silent:true,skipOverrides:true}));
 await sales();await open();assert.equal(calls.length,0);assert.ok(!(await amount.isVisible()));
 const indexResponse=page.waitForResponse(r=>r.url().includes('/sync-index'),{timeout:10000});
 release();await page.waitForFunction(()=>document.querySelector('#journalSyncStatus')?.textContent.includes('確認済'));
 check('sales await access',await page.evaluate(()=>doneSales)==='333');
 await page.evaluate(()=>{currentReport=null;document.querySelector('#unifiedReportSales').remove()});
 await open();await amount.waitFor();assert.ok(calls.some(i=>i.path.includes('comparison')&&i.known===revision));
 for(const mode of ['week','day']){
   await page.locator(`[data-mode=${mode}]`).click();await amount.waitFor();
   assert.ok(calls.some(i=>i.path.includes('mode='+mode)));
 }
 const revisit=()=>page.evaluate(()=>{
   const root=document.querySelector('dialog[open] div').shadowRoot;
   root.querySelector('[data-mode=week]').click();
   return root.textContent.includes('123,456円');
 });
 const updated=page.waitForResponse(r=>r.url().endsWith('/sync-read'));
 check('TTL preview on revisit',await revisit());await updated;await amount.waitFor();
 await page.locator('#close:visible').first().click();
 await indexResponse;
 await page.waitForTimeout(500);
 assert.ok(calls.some(i=>i.path===download));
 await page.evaluate(async()=>{
   window.LINE_REPORT_SALES={render:(el,data)=>el.textContent=String(data.totals.gross_sales_yen)};
   const box=document.createElement('div');box.id='unifiedReportSales';document.body.append(box);
   currentReport={period:'2026-02-01'};await refreshUnifiedReportSales(currentReport,document);
 });
 assert.equal(await page.locator('#unifiedReportSales').innerText(),'333');
 assert.ok(calls.some(i=>i.path.includes('/sales-summary')));
 await page.evaluate(()=>document.querySelector('#journalBrowse').click());
 await page.getByText('予約 8件・22名').waitFor();
 await page.getByText('fixture.txt').click();
 await page.getByText('SAMPLE-ORIGINAL').waitFor();
 assert.ok(calls.some(i=>i.path===download&&i.known===revision));
 const sealed=await records();
 assert.equal(new Set(sealed.map(r=>String(r.iv))).size,sealed.length);
 assert.equal(await page.evaluate(async({key,base})=>{
   const secret=await crypto.subtle.importKey('raw',Uint8Array.from(atob(key),c=>c.charCodeAt(0)),'AES-GCM',false,['decrypt']);
   const db=await new Promise(r=>{const q=indexedDB.open('journal-ui-v1');q.onsuccess=()=>r(q.result)});
   const rows=await new Promise(r=>{const q=db.transaction('entries').objectStore('entries').getAll();q.onsuccess=()=>r(q.result)});db.close();
   const aad=new TextEncoder().encode(base.owner+':'+base.scope+':/pos-journals/download?store_key=a&id=123');
   for(const row of rows)try{
     const payload=JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',additionalData:aad,iv:row.iv},secret,row.cipher)));
     return atob(payload.data.bytes_base64)==='SAMPLE-ORIGINAL'&&!payload.data.signed_url;
   }catch{}
   return false;
 },{key,base}),true);
 const beforeAI=calls.length;
 await page.evaluate(()=>fetchJournalFilesForMonth('2026-02'));
 assert.equal(calls.length,beforeAI);
 await page.locator('dialog input[type=month]').fill('2024-02');
 await page.evaluate(()=>{window.answer=namedScope()});
 const accessCheck=page.waitForResponse(r=>r.url().endsWith('/sync-access'));
 await page.evaluate(()=>{document.querySelector('dialog [data-refresh]').click();JournalSync.refresh()});
 await accessCheck;
 await page.waitForFunction(()=>JournalSync.ready());
 check('duplicate refresh restores month',await page.locator('dialog input[type=month]').count()===1);
 await page.getByText('fixture.txt').waitFor();
 assert.equal(await page.locator('dialog input[type=month]').inputValue(),'2024-02');
 const detail=page.getByRole('button',{name:/日別詳細 2024-02-01/});
 await detail.click();await page.getByText(/合成商品/).waitFor();
 assert.equal(await page.getByRole('button',{name:/日別詳細 /}).count(),1);
 await detail.click();await page.getByText(/合成商品/).waitFor();
 assert.deepEqual(calls.filter(i=>i.path==='/pos-journals/day-detail?store_key=a&date=2024-02-01').map(i=>i.known),[null,revision]);
 modeOverride='removed';await detail.click();await page.getByText('日別詳細を確認できません').waitFor();modeOverride='';
 assert.equal(await page.getByText(/合成商品/).count(),0);
 await page.getByText('fixture.txt').click();await page.getByText('SAMPLE-ORIGINAL').waitFor();
 const refresh=()=>page.evaluate(()=>document.querySelector('#journalSyncRefresh').click());
 await page.evaluate(()=>window.dispatchEvent(new Event('offline')));
 assert.equal(await page.getByText('SAMPLE-ORIGINAL').count(),0);
 access=502;await refresh();await page.waitForFunction(()=>document.querySelector('#journalSyncStatus').textContent.includes('確認できません'));
 assert.ok((await records()).length);
 const tick=()=>page.evaluate(()=>{const now=Date.now();Date.now=()=>now+301000});
 access=200;await tick();await page.waitForFunction(()=>JournalSync.ready());
 verify=502;await page.evaluate(()=>refreshAuthScope());
 assert.equal(await page.evaluate(()=>JournalSync.ready()),false);
 verify=200;await tick();await page.waitForFunction(()=>JournalSync.ready());
 assert.equal(await page.evaluate(()=>answer.epoch===namedEpoch),true);
 await open();await amount.waitFor();
 const other=await ctx.newPage();await other.goto(origin);await other.waitForFunction(()=>JournalSync.ready());
 async function settings(p){
   assert.equal(await p.locator('#journalSyncClear').isVisible(),false);
   await p.getByRole('button',{name:'同期設定'}).click();
   const panel=p.getByRole('dialog',{name:'同期設定'});
   await panel.locator('#journalSyncStatus').waitFor();
   return panel;
 }
 const panel=await settings(other);
 const beforeCancel=await records();
 await panel.locator('#journalSyncClear').click();
 await panel.getByText(/クラウド/).waitFor();
 await panel.getByRole('button',{name:'取消'}).click();
 assert.deepEqual(await records(),beforeCancel);
 assert.ok(await amount.isVisible());
 await panel.locator('#journalSyncClear').click();
 await panel.getByRole('button',{name:'削除する',exact:true}).click();
 await amount.waitFor({state:'hidden'});
 await other.waitForFunction(()=>document.querySelector('#journalSyncStatus').textContent.includes('削除しました'));
 assert.equal((await records()).length,0);
 await refresh();await page.waitForFunction(()=>JournalSync.ready());await open();await amount.waitFor();
 access=403;await refresh();await amount.waitFor({state:'hidden'});
 await page.waitForTimeout(200);assert.equal((await records()).length,0);
 access=200;await refresh();await page.waitForFunction(()=>JournalSync.ready());await open();await amount.waitFor();
 await page.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
 assert.ok(!(await amount.isVisible()));
 await page.evaluate(()=>window.dispatchEvent(new Event('pageshow')));
 await amount.waitFor();
 const pull=async(selector,dy=110,dx=0)=>page.locator(selector).first().evaluate((node,{dy,dx})=>{
   for(const type of ['touchstart','touchmove','touchend']){
     const start=type==='touchstart';
     const touch=new Touch({identifier:1,target:node,clientX:50+(start?0:dx),clientY:50+(start?0:dy)});
     node.dispatchEvent(new TouchEvent(type,{touches:type==='touchend'?[]:[touch],changedTouches:[touch],bubbles:true,composed:true,cancelable:true}));
   }
 },{dy,dx});
 const compareCount=()=>calls.filter(i=>i.path.includes('store-comparison')).length;
 const oldCount=compareCount();
 await pull('dialog[open] tbody',20);await pull('dialog[open] tbody',110,170);
 await page.waitForTimeout(100);assert.equal(compareCount(),oldCount);
 actual=678900;
 await pull('dialog[open] tbody');await pull('dialog[open] tbody');
 await page.getByText('678,900円',{exact:true}).first().waitFor();assert.equal(compareCount(),oldCount+1);
 actual=123456;
 console.log('comparison pull fresh + single flight PASS');
 const beforeButton=calls.length;
 await page.evaluate(()=>document.querySelector('dialog[open] div').shadowRoot.querySelector('#refresh').click());
 await page.waitForTimeout(300);assert.ok(calls.length>beforeButton);
 access=403;
 await page.evaluate(()=>document.querySelector('dialog[open] div').shadowRoot.querySelector('#refresh').click());
 await amount.waitFor({state:'hidden'});
 await page.waitForTimeout(200);assert.equal((await records()).length,0);
 access=200;await refresh();await page.waitForFunction(()=>JournalSync.ready());await open();await amount.waitFor();
 denyRead=true;await page.locator('[data-mode=week]').click();await amount.waitFor({state:'hidden'});
 await page.waitForTimeout(200);assert.equal((await records()).length,0);
 denyRead=false;await refresh();await page.waitForFunction(()=>JournalSync.ready());await open();await amount.waitFor();
 base.scope='d'.repeat(64);await refresh();await page.waitForFunction(()=>JournalSync.ready());
 await amount.waitFor();assert.equal(calls.at(-1).known,null);
 await page.evaluate(()=>{window.loggedOut=true;setAuthUiState(false)});
 assert.equal(await page.evaluate(()=>document.querySelector('#journalSyncTools').hidden),true);
 await page.evaluate(()=>{window.loggedOut=false;setAuthUiState(true)});await refresh();await page.waitForFunction(()=>JournalSync.ready());
 const direct=()=>page.evaluate(async path=>{try{return (await JournalSync.read(path)).ok}catch(e){return e.status}},download);
 assert.equal(await direct(),true);modeOverride='removed';assert.equal(await direct(),410);
 modeOverride='';assert.equal(await direct(),true);assert.equal(calls.at(-1).known,null);
 modeOverride='bypass';assert.equal(await direct(),true);
 modeOverride='';assert.equal(await direct(),true);assert.equal(calls.at(-1).known,null);
 let unblock;hold=new Promise(r=>unblock=r);
 const inFlight=page.waitForRequest(r=>r.url().endsWith('/sync-access'));await refresh();await inFlight;
 await page.evaluate(()=>{setAuthUiState(false);setAuthUiState(true)});hold=null;access=403;await refresh();
 await page.waitForTimeout(200);unblock();await page.waitForTimeout(200);
 assert.equal(await page.evaluate(()=>!!JournalSync.ready()),false);
 check('unknown owner access 403 keeps storage',(await records()).length>0);
 assert.equal(await page.locator('#journalSyncTools').isVisible(),false);
 access=200;await refresh();await page.waitForFunction(()=>JournalSync.ready());
 const cleanup=await settings(page);
 await cleanup.locator('#journalSyncClear').click();
 await cleanup.getByRole('button',{name:'削除する',exact:true}).click();
 await page.waitForFunction(()=>document.querySelector('#journalSyncStatus').textContent.includes('削除しました'));
 access=200;await refresh();await page.waitForFunction(()=>JournalSync.ready());
 await page.evaluate(()=>{window.loggedOut=true;setAuthUiState(false)});
 await page.evaluate(()=>{window.loggedOut=false;setAuthUiState(true)});
 assert.equal(await page.evaluate(()=>!!JournalSync.ready()),false);
 access=404;await refresh();await page.waitForFunction(()=>JournalSync.ready());
 const count=calls.length;assert.equal(await direct(),true);assert.equal(count,calls.length);
 assert.equal((await records()).length,0);
 access=200;await refresh();await page.waitForFunction(()=>JournalSync.ready());await open();await amount.waitFor();
 await page.evaluate(()=>{window.loggedOut=true;setAuthUiState(false)});
 await page.evaluate(()=>{window.loggedOut=false;setAuthUiState(true)});
 await refresh();await page.waitForFunction(()=>JournalSync.ready());
 await page.evaluate(()=>{window.dispatchEvent(new Event('offline'))});
 assert.ok((await records()).length);
 await page.evaluate(()=>window.dispatchEvent(new Event('online')));await page.waitForFunction(()=>JournalSync.ready());
 await page.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
 await page.evaluate(()=>window.dispatchEvent(new Event('pageshow')));await page.waitForFunction(()=>JournalSync.ready());
 assert.ok((await records()).length);
 await page.evaluate(()=>{window.loggedOut=true;setAuthUiState(false)});
 await page.evaluate(()=>{window.loggedOut=false;setAuthUiState(true)});await refresh();await page.waitForFunction(()=>JournalSync.ready());
 await page.evaluate(()=>window.dispatchEvent(new Event('offline')));
 assert.equal(await page.evaluate(()=>Boolean(JournalSync.ready())),false);
 await page.evaluate(()=>window.dispatchEvent(new Event('online')));await page.waitForFunction(()=>JournalSync.ready());
 await page.evaluate(()=>document.querySelector('#journalBrowse').click());await page.getByText('fixture.txt').waitFor();
 assert.equal(await page.evaluate(()=>document.querySelector('#journalSyncStatus').textContent.includes('最終同期')),true);
 // 画面から取得した原本が次の起動時に索引から消えている場合。
 await page.reload();await page.waitForFunction(()=>JournalSync.ready());
 modeOverride='removed';assert.equal(await direct(),410);modeOverride='';
 const beforeOriginal=await records();
 assert.equal(await direct(),true);assert.equal(calls.at(-1).known,null);
 const original=(await records()).filter(row=>!beforeOriginal.some(old=>JSON.stringify(old.iv)===JSON.stringify(row.iv)));
 assert.equal(original.length,1);
 assert.equal(await direct(),true);assert.equal(calls.at(-1).known,revision);
 indexed=false;await page.reload();
 await page.waitForFunction(()=>document.querySelector('#journalSyncStatus').textContent.includes('履歴同期完了'));
 assert.ok(!(await records()).some(row=>JSON.stringify(row.iv)===JSON.stringify(original[0].iv)));
 modeOverride='removed';assert.equal(await direct(),410);
 assert.equal(calls.at(-1).known,null,'deleted original retained after restart');
 modeOverride='';await direct();
 const owners=()=>page.evaluate(async()=>{
   const db=await new Promise(r=>{const q=indexedDB.open('journal-ui-v1');q.onsuccess=()=>r(q.result)});
   const keys=await new Promise(r=>{const q=db.transaction('entries').objectStore('entries').getAllKeys();q.onsuccess=()=>r(q.result)});
   db.close();return [...new Set(keys.map(k=>k.split(':')[0]))];
 });
 const oldOwner=base.owner;
 bookingStatus=401;bookingHold=new Promise(r=>unblock=r);
 const pending=page.waitForRequest(r=>r.url().includes('/reservations/ai-facts'));
 const denied=()=>page.evaluate(()=>adminApiFetch('/reservations/ai-facts').catch(()=>null));
 const old=denied();await pending;
 await page.evaluate(()=>{setAuthUiState(false);setAuthUiState(true)});
 base.owner='e'.repeat(64);await refresh();await page.waitForFunction(()=>JournalSync.ready());await direct();
 unblock();await old;assert.ok(await page.evaluate(()=>JournalSync.ready()),'F05 stale denial');
 assert.equal((await owners()).length,2);
 bookingStatus=403;await page.evaluate(()=>JournalSync.browse());
 await page.waitForFunction(()=>!JournalSync.ready());await page.waitForTimeout(150);
 assert.deepEqual(await owners(),[oldOwner],'F05 scoped deletion');
 base.owner=oldOwner;await refresh();await page.waitForFunction(()=>JournalSync.ready());
 bookingStatus=401;await denied();await page.waitForTimeout(150);assert.deepEqual(await owners(),[]);
 bookingStatus=200;
 for(const status of [401,403]){
   for(const owner of [oldOwner,'e'.repeat(64)]){
     base.owner=owner;await page.reload();await page.waitForFunction(()=>JournalSync.ready());await direct();
   }
   const saved=await owners();assert.equal(saved.length,2);
   verify=status;await page.reload();await page.waitForFunction(()=>!document.querySelector('#authCard').hidden);
   assert.equal(await page.evaluate(()=>!!JournalSync.ready()),false);
   check('unknown owner verify '+status,JSON.stringify(await owners())===JSON.stringify(saved));verify=200;
 }
 access=503;await page.reload();await page.waitForFunction(()=>JournalSync.ready());
 const recovery=await settings(page);assert.match(await size(),/未取得/);
 assert.match(await recovery.innerText(),/一時停止/);
 assert.ok(await recovery.locator('#journalSyncClear').isDisabled());
 access=200;
 const n=accessCount;
 await recovery.getByRole('button',{name:'今すぐ同期'}).click();
 await recovery.getByText(/履歴同期完了/).waitFor();
 assert.equal(accessCount,n+1);
 assert.match(await recovery.innerText(),/最終同期/);
 await page.waitForFunction(()=>document.querySelector('#journalSyncSize').textContent.endsWith('：0 B'));
 console.log('unknown vs zero, excluding other owner PASS');
 // 空の索引の巡回後、本人の削除対象を改めて作る。
 assert.equal(await direct(),true);
 assert.equal((await owners()).length,2);
 await recovery.locator('#journalSyncClear').click();
 await recovery.getByRole('button',{name:'削除する',exact:true}).click();
 await recovery.getByText(/削除しました/).waitFor();
 assert.deepEqual(await owners(),[oldOwner]);
 console.log('503 recovery, manual sync, cancellation and owner-only clear PASS');
 await reload();
 await page.evaluate(async()=>{
   window.LINE_REPORT_SALES={render:(el,data)=>el.textContent=String(data.totals.gross_sales_yen)};
   const view=document.getElementById('reportView');view.hidden=false;
   view.innerHTML='<div id="unifiedReportSales"></div><div style="height:300vh"></div>';
   currentReport={period:'2026-02-01'};await refreshUnifiedReportSales(currentReport,view);
   view.scrollTop=100;
 });
 const salesCount=()=>calls.filter(i=>i.path.includes('sales-summary')).length;
 const beforePull=salesCount();gross=987;
 await pull('#reportView');await page.waitForTimeout(100);assert.equal(salesCount(),beforePull);
 await page.evaluate(()=>document.getElementById('reportView').scrollTop=0);
 await pull('#reportView');await page.waitForFunction(()=>document.querySelector('#unifiedReportSales').textContent==='987');
 assert.equal(salesCount(),beforePull+1);assert.match(calls.filter(i=>i.path.includes('sales-summary')).at(-1).path,/store_key=a&from=2026-02-01/);
 console.log('sales top only + fresh + selection PASS');
 gross=333;
 await page.evaluate(()=>openBudget({date:'2025-04-02',mode:'day',dayBasis:'date'}));
 await amount.waitFor();await reload();
 await page.locator('#journalResume').getByText(/123,456円/).waitFor();
 assert.equal(await page.locator('#journalResume input').inputValue(),'2025-04');
 assert.equal(await page.locator('dialog[open]').count(),0);
 assert.deepEqual(await page.evaluate(owner=>JSON.parse(localStorage.getItem('journal.view:'+owner)),base.owner),{store:'a',screen:'comparison',month:'2025-04'});
 console.log('comparison inline month, allowlisted state PASS');
 const retry=async status=>{access=status;await page.evaluate(()=>document.querySelector('#journalSyncRefresh').onclick())};
 const picker=page.locator('#storeSelect'),monthInput=page.locator('dialog[open] input[type=month]');
 const snapshot=()=>page.evaluate(()=>StoreBudget.snapshot());
 const choice={date:'2025-03-08',mode:'day',dayBasis:'date'};
 await settings(page);
 await retry(503);
 check('online picker after 503',await picker.inputValue()==='a'&&await fav.isHidden());
 assert.ok(await page.locator('#journalResume').isHidden());
 await retry(200);
 check('inline after 503',await page.locator('#journalResume input').count()===1);
 await page.locator('#journalSettingsClose').click();
 await page.evaluate(x=>openBudget(x),choice);await amount.waitFor();
 await retry(503);assert.equal(await snapshot(),null);
 await retry(200);check('comparison after 503',!!await snapshot());
 if(await snapshot()){assert.deepEqual(await snapshot(),choice);await amount.waitFor()}
 await page.evaluate(()=>{StoreBudget.close();JournalSync.browse('2023-06')});
 await page.getByText('fixture.txt').waitFor();
 await retry(503);assert.equal(await monthInput.count(),0);
 await retry(503);await retry(200);
 check('viewer after repeated 503',await monthInput.count()===1);
 if(await monthInput.count()){assert.equal(await monthInput.inputValue(),'2023-06');await page.getByText('fixture.txt').waitFor()}
 await retry(503);
 await page.evaluate(()=>JournalSync.browse('2022-05'));
 await retry(200);assert.equal(await monthInput.inputValue(),'2022-05');
 await retry(503);
 await page.evaluate(()=>{JournalSync.browse('2021-04');JournalSync.closeViewer()});
 await retry(200);assert.equal(await monthInput.count(),0);
 stores=['a','b'];await retry(200);
 await page.evaluate(()=>JournalSync.browse('2023-06'));await retry(503);
 await picker.selectOption('B');await retry(200);
 assert.equal(await picker.inputValue(),'B');assert.equal(await monthInput.count(),0);
 console.log('503 newer month, close and store switch PASS');
 await page.evaluate(()=>JournalSync.browse('2023-06'));await retry(503);
 stores=['a'];await retry(200);assert.equal(await picker.inputValue(),'a');
 assert.equal(await monthInput.count(),0);
 const originalOwner=base.owner;
 await page.evaluate(x=>openBudget(x),choice);await amount.waitFor();await retry(503);
 base.owner='9'.repeat(64);await retry(200);assert.equal(await snapshot(),null);
 base.owner=originalOwner;await retry(200);assert.equal(await snapshot(),null);
 await page.evaluate(()=>JournalSync.browse('2023-06'));await retry(503);
 await retry(403);await page.waitForFunction(()=>!JournalSync.ready());
 await page.waitForFunction(owner=>!localStorage.getItem('journal.view:'+owner),base.owner);
 await retry(200);assert.equal(await monthInput.count(),0);
 console.log('503 removed store, owner change and denial PASS');
 stores=['a','b'];await retry(200);
 const viewKey='journal.view:'+base.owner;
 const peer=await ctx.newPage();await peer.goto(origin);await peer.waitForFunction(()=>JournalSync.ready());
 const shared=()=>peer.evaluate(k=>localStorage.getItem(k),viewKey);
 await peer.selectOption('#storeSelect','B');
 for(const denied of [false,true]){
   if(denied)await page.evaluate(k=>{
     const set=Storage.prototype.setItem;
     window.deniedWrites=0;
     Storage.prototype.setItem=function(name,value){
       if(name===k){window.deniedWrites++;throw new DOMException('blocked','SecurityError')}
       return set.call(this,name,value);
     };
     window.allowWrites=()=>{Storage.prototype.setItem=set};
   },viewKey);
   await picker.selectOption('B');await page.evaluate(()=>JournalSync.browse('2023-09'));
   await page.getByText('fixture.txt').waitFor();
   if(denied)assert.ok(await page.evaluate(()=>window.deniedWrites>0));
   else assert.equal(JSON.parse(await shared()).store,'b');
   await retry(503);assert.equal(await monthInput.count(),0);
   if(!denied)await peer.selectOption('#storeSelect','a');
   const saved=await shared();assert.equal(JSON.parse(saved).store,'a');
   await retry(503);assert.equal(await picker.inputValue(),'B');
   const before=calls.length;
   await retry(200);
   const restored=await picker.inputValue()==='B'&&await monthInput.count()===1;
   check(denied?'503 denied view storage':'503 peer store switch',restored);
   if(restored){
     assert.equal(await monthInput.inputValue(),'2023-09');await page.getByText('fixture.txt').waitFor();
     assert.ok(calls.slice(before).some(i=>i.path.startsWith('/pos-journals?')&&i.path.includes('store_key=b')));
   }
   assert.equal(await shared(),saved);assert.equal(await peer.inputValue('#storeSelect'),'a');
   await page.evaluate(()=>JournalSync.closeViewer());
   if(denied)await page.evaluate(()=>window.allowWrites());
   await picker.selectOption('a');
 }
 await peer.close();
 assert.deepEqual(failures,[]);
 assert.deepEqual(errors,[]);console.log('Chrome: encrypted re-entry OK');
} finally {await browser.close()}
