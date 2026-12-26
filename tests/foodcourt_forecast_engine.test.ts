import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { mapeDrivers, adaptivePrediction, ADAPTIVE_MODEL, validTotals, learningDiagnostics, accuracy, candidatePredictions, retrospective, scoreLedger, selectChampion, predictionInterval, weekdayBaseline,
  similarDays, LEGACY_MODEL, BASELINE_MODEL, MODEL_IDS, shiftDate, type Observation, type Scored } from '../supabase/functions/_shared/foodcourt_forecast_engine.ts'
import { normalizeBaseballCategory, parseTokyoDomeSchedule } from '../supabase/functions/_shared/tokyo_dome_schedule.ts'

const row = (date: string, guests = 100, sales = guests * 2000): Observation => ({ date,
  dow: new Date(date+'T00:00:00Z').getUTCDay() || 7, evType: 'none', rainy: false, precipMm: 0,
  hotDay: false, attendance: 0, weatherKnown: true, guests, sales, spend: guests ? sales/guests : 0 })
const history = Array.from({length:90}, (_,i) => row(shiftDate('2026-06-01',i), 70 + (i%7)*15))
const legacy = (train: Observation[], target: Observation) => weekdayBaseline(train, target)
const scored = (date: string, model: string, error: number): Scored => ({ date,model,horizon:1,
  guests:100+error,sales:200000+error*2000,actualGuests:100,actualSales:200000,evType:'none',rainy:false,weatherKnown:true })

test('zero actuals contribute to WAPE and MAE, while MAPE reports its smaller denominator',()=>{
  const m=accuracy([[10,0],[120,100]])
  assert.equal(m.wape,0.3); assert.equal(m.mae,15); assert.equal(m.bias,0.3)
  assert.equal(m.mape,0.2); assert.equal(m.mape_n,1); assert.equal(m.zero_actual_days,1)
  assert.equal(accuracy([[5,0]]).wape,null)
  assert.equal(accuracy([]).mae,null)
})
test('invalid numbers never become zero-error observations',()=>{
  assert.equal(accuracy([[NaN,5],[10,-1],[2,Infinity]]).n,0)
  assert.equal(accuracy([[10,10,9,11],[10,20,null,null]]).coverage,1)
  assert.equal(accuracy([[10,10,9,11],[10,20,null,null]]).interval_n,1)
})
test('weekday baseline uses last four matching weekdays and ignores future records',()=>{
  const target=row('2026-09-01')
  const a=candidatePredictions(history,target,legacy)
  const b=candidatePredictions([...history,row('2026-09-01',1e9),row('2026-10-01',1e9)],target,legacy)
  assert.deepEqual(a,b)
  assert.equal(a[BASELINE_MODEL].guests,85)
})
test('candidate models are finite, nonnegative, deterministic, and do not mutate their input',()=>{
  const original=JSON.stringify(history)
  const target=row('2026-09-01')
  const first=candidatePredictions(history,target,legacy)
  assert.deepEqual(first,candidatePredictions(history,target,legacy))
  assert.equal(JSON.stringify(history),original)
  for(const point of Object.values(first)) for(const value of Object.values(point)) assert.ok(Number.isFinite(value) && value>=0)
})
test('unknown weather is marginalized by the similar-day model',()=>{
  const a=similarDays(history,{...row('2026-09-01'),weatherKnown:false,precipMm:0})
  const b=similarDays(history,{...row('2026-09-01'),weatherKnown:false,precipMm:500})
  assert.deepEqual(a,b)
})
test('hindsight attendance never enters the new model features',()=>{
  const a=candidatePredictions(history,row('2026-09-01'),legacy)
  const b=candidatePredictions(history.map(h=>({...h,attendance:999999})),{...row('2026-09-01'),attendance:999999},legacy)
  assert.deepEqual(a,b)
})
test('every retrospective origin excludes issuance day and later actuals, for each horizon',()=>{
  let calls=0
  retrospective(history,'2026-09-01',(train,target)=>{
    assert.ok(train.length>=28)
    assert.ok(train.every(h=>h.date<target.date))
    calls++
    return weekdayBaseline(train,target)
  })
  assert.ok(calls>0)
  const before=retrospective(history,'2026-08-10',legacy)
  const after=retrospective([...history,row('2026-09-01',1e9)],'2026-08-10',legacy)
  assert.deepEqual(before,after)
  const target='2026-08-09'
  const seven=before.find(r=>r.date===target&&r.horizon===7&&r.model===BASELINE_MODEL)!
  assert.deepEqual({guests:seven.guests,sales:seven.sales},candidatePredictions(history.filter(h=>h.date<'2026-08-02'),row(target),legacy)[BASELINE_MODEL])
})
test('a target outcome cannot change its own prediction or interval calibration',()=>{
  const mutated=history.map(h=>h.date==='2026-08-10'?{...h,guests:999999,sales:99999999}:h)
  const a=retrospective(history,'2026-09-01',legacy).filter(r=>r.date==='2026-08-10')
  const b=retrospective(mutated,'2026-09-01',legacy).filter(r=>r.date==='2026-08-10')
  assert.deepEqual(a.map(r=>[r.guests,r.sales]),b.map(r=>[r.guests,r.sales]))
})
test('prospective ledger does not invent actuals, include the current partial day, or double-count',()=>{
  const item={target_date:'2026-09-01',horizon_days:1,model_version:LEGACY_MODEL,guests:110,sales:220000,guests_low:null,guests_high:null,sales_low:null,sales_high:null,input_snapshot:row('2026-09-01'),foodcourt_forecast_issuances:{issued_on:'2026-08-31',evaluation_eligible:true}}
  assert.equal(scoreLedger([item],[row('2026-09-01')],'2026-09-01').length,0)
  assert.equal(scoreLedger([item],[],'2026-09-02').length,0)
  assert.equal(scoreLedger([item,item],[row('2026-09-01')],'2026-09-02').length,1)
  assert.equal(scoreLedger([{...item,foodcourt_forecast_issuances:{issued_on:'2026-08-31',evaluation_eligible:false}}],[row('2026-09-01')],'2026-09-02').length,0)
  assert.equal(scoreLedger([{...item,horizon_days:7}],[row('2026-09-01')],'2026-09-02').length,0)
})
test('champion cannot change on a flattering retrospective result or insufficient evidence',()=>{
  assert.equal(selectChampion([],'2026-09-14').chosen,LEGACY_MODEL)
  assert.equal(selectChampion([scored('2026-09-13',LEGACY_MODEL,30)],'2026-09-14').changed,false)
})
function evidence(asOf:string) {
  return Array.from({length:28},(_,i)=>shiftDate(asOf,i-28)).flatMap(date=>[
    scored(date,LEGACY_MODEL,30),scored(date,BASELINE_MODEL,25),scored(date,'ridge-direct-v1',15)])
}
test('weekly promotion requires paired improvement in both metrics and both halves',()=>{
  const rows=evidence('2026-09-14')
  assert.equal(selectChampion(rows,'2026-09-14').chosen,'ridge-direct-v1')
  assert.equal(selectChampion(rows,'2026-09-15').changed,false)
  assert.equal(selectChampion(rows,'2026-09-14',LEGACY_MODEL,'2026-09-01').changed,false)
  const badSales=rows.map(r=>r.model==='ridge-direct-v1'?{...r,sales:400000}:r)
  assert.notEqual(selectChampion(badSales,'2026-09-14').chosen,'ridge-direct-v1')
  const unstable=rows.map(r=>r.model==='ridge-direct-v1'&&r.date<'2026-08-31'?{...r,guests:150,sales:300000}:r)
  assert.notEqual(selectChampion(unstable,'2026-09-14').chosen,'ridge-direct-v1')
})
test('missing candidate days cannot win by selecting easier targets',()=>{
  const rows=evidence('2026-09-14').filter(r=>r.model!=='ridge-direct-v1'||r.date<'2026-08-28')
  assert.notEqual(selectChampion(rows,'2026-09-14').chosen,'ridge-direct-v1')
})
test('prediction intervals are unavailable with insufficient same-horizon errors',()=>{
  assert.equal(predictionInterval(100,[],'guests').low,null)
  const rows=Array.from({length:25},(_,i)=>scored(shiftDate('2026-08-01',i),LEGACY_MODEL,10))
  assert.deepEqual(predictionInterval(100,rows,'guests'),{low:90,high:110,n:25,nominal_coverage:0.8})
})
test('city tournament is amateur baseball in both deterministic and fallback classifications',()=>{
  assert.equal(normalizeBaseballCategory('第97回都市対抗野球大会','プロ野球'),'アマ野球')
  assert.equal(normalizeBaseballCategory('巨人ー中日','プロ野球'),'プロ野球')
  const events=parseTokyoDomeSchedule('2026年9月\n1\n(火)\n野球\n第97回都市対抗野球大会')
  assert.equal(events[0]?.category,'アマ野球')
})
test('cron publishes atomically without backfilling immutable predictions',()=>{
  const cron=readFileSync(new URL('../supabase/functions/foodcourt-forecast-cron/index.ts',import.meta.url),'utf8')
  const migration=readFileSync(new URL('../supabase/migrations/20260910140000_foodcourt_forecast_issuance.sql',import.meta.url),'utf8')
  assert.match(cron,/isInternalCronAuthorized\(req, supabase\)/)
  assert.match(cron,/\.lt\("business_date", todayJst\)/)
  assert.match(cron,/publish_foodcourt_forecast_v2/)
  assert.doesNotMatch(cron,/\.from\("forecast_predictions"\)/)
  assert.match(migration,/pg_advisory_xact_lock/)
  assert.match(migration,/unique \(tenant_name, issued_on\)/)
  assert.match(migration,/revoke all on public.foodcourt_forecast_issuances, public.foodcourt_forecast_snapshots from public, anon, authenticated, service_role/)
  assert.match(migration,/before update or delete/)
  assert.match(migration,/grant execute on function public.publish_foodcourt_forecast_v2\(jsonb\) to service_role/)
  assert.equal(MODEL_IDS.length,6)
})
test('calibration only learns bounded corrections from prior matching issued errors',()=>{
  const asOf='2026-09-14', target=row(shiftDate(asOf,1)), initial={guests:130,sales:260000}
  const train=Array.from({length:20},(_,i)=>scored(shiftDate(asOf,-i-1),LEGACY_MODEL,30))
  const learn=(xs:Scored[])=>adaptivePrediction(initial,target,1,asOf,xs)
  const pred=learn(train)
  assert.ok(pred.guests<130 && pred.guests>=85 && pred.sales<260000)
  assert.deepEqual(learn(train.slice(0,2)),initial)
  assert.deepEqual(learn(train.map(r=>({...r,date:asOf}))),initial)
  assert.deepEqual(learn(train.map(r=>({...r,horizon:7}))),initial)
  assert.deepEqual(learn(train.map(r=>({...r,evType:'live'}))),initial)
  assert.deepEqual(learn(train.map(r=>({...r,featureMissing:true}))),initial)
  assert.deepEqual(learn(train.map(r=>({...r,model:ADAPTIVE_MODEL}))),initial)
  assert.deepEqual(learn([...train,...train]),pred)
  assert.deepEqual(learn(train.map(r=>({...r,date:'2026-03-01'}))),initial)
  const high=learn(train.map(r=>({...r,actualGuests:1000000,actualSales:999999999})))
  assert.ok(high.guests>130 && high.guests<=176 && high.sales<=351000)
})
test('impossible sales never enter paired training and zero-day actuals remain valid',()=>{
  assert.equal(validTotals(12,100000,12000),false)
  assert.equal(validTotals(0,0,0),true)
  assert.equal(validTotals(1,0,null),false)
  assert.equal(validTotals(0,100,110),false)
  assert.equal(validTotals(12,10000,11000),true)
})
test('curve compares actual deployed forecasts, not today’s best model or future values',()=>{
  const rows=[{...scored('2026-09-12',LEGACY_MODEL,20),deployed:true},scored('2026-09-12',ADAPTIVE_MODEL,0),
    {...scored('2026-08-10',ADAPTIVE_MODEL,-10),deployed:true},{...scored('2026-09-14',ADAPTIVE_MODEL,70),deployed:true}]
  const report=learningDiagnostics(rows,'2026-09-14')
  assert.equal(report.current.guests.wape,0.2)
  assert.equal(report.previous.guests.wape,0.1)
  assert.equal(report.events[0].guests.bias,0.2)
  assert.equal(report.trend.at(-1)?.guests,0.2)
  assert.equal(report.paired.n,1)
  assert.equal(report.paired.adaptive.guests.mae,0)
})
test('local median separates weekends, borrows only small venues for no-event days and resists a spike',()=>{
  const base={guests:100,sales:200000}, d='2026-09-14', target=row('2026-09-15')
  const xs=Array.from({length:40},(_,i)=>({...scored(shiftDate(d,-1-i),LEGACY_MODEL,0),evType:'hall_other',actualGuests:50,actualSales:100000}))
  const predict=(rs:Scored[])=>adaptivePrediction(base,target,1,d,rs)
  const weekend=xs.filter(r=>row(r.date).dow>=6)
  assert.deepEqual(predict(weekend),base)
  assert.ok(predict(xs).guests<100)
  assert.deepEqual(predict(xs),predict(xs.map((r,i)=>i===2?{...r,actualGuests:999999}:r)))
  assert.deepEqual(predict(xs),predict([...xs].reverse()))
  assert.deepEqual(adaptivePrediction(base,{...target,featureMissing:true},1,d,xs),base)
})
test('adaptive comparison must cover all incumbent days, not just 21 easy results',()=>{
  const asOf='2026-09-14'
  const xs=evidence(asOf).filter(r=>r.model!=='ridge-direct-v1'||r.date!==shiftDate(asOf,-1))
  assert.notEqual(selectChampion(xs,asOf).chosen,'ridge-direct-v1')
})
test('reference MAPE contributors use the positive denominator and never mix in issued or other horizons',()=>{
  const day=scored('2026-08-31',LEGACY_MODEL,20)
  const xs=[day,{...day,date:'2026-08-30',actualGuests:0},{...day,horizon:7},{...day,model:BASELINE_MODEL},
    {...day,date:'2026-08-29',guests:140}]
  const out=mapeDrivers(xs,LEGACY_MODEL)
  assert.equal(out[0].date,'2026-08-29')
  assert.equal(out[0].points,20)
  assert.equal(out[1].points,10)
  assert.equal(out.length,2)
  assert.deepEqual(mapeDrivers([],LEGACY_MODEL),[])
})
test('diagnostics separate weekday and weekend live errors with opposite signs',()=>{
  const samples=['2026-09-10','2026-09-12'].map((date,i)=>({
    ...scored(date,LEGACY_MODEL,i?10:-30),evType:'live',deployed:true,
  }))
  const {events}=learningDiagnostics(samples,'2026-09-14')
  assert.equal(events.find(x=>x.label==='live_weekday')?.guests.bias,-0.3)
  assert.equal(events.find(x=>x.label==='live_weekend')?.guests.bias,0.1)
})
