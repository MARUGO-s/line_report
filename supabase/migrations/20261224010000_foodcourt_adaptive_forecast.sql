-- v1 remains usable during rollout. Reuse the same transaction, ACL and daily lock.
create or replace function public.publish_foodcourt_forecast_v2(payload jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  issue_date date := (now() at time zone 'Asia/Tokyo')::date;
  run_id uuid;
  adaptive boolean := payload->>'engine_version' = 'forecast-audit-v2';
  models text[] := array['mult-factor-v4-safe','weekday-4-v1','similar-days-v1','ridge-direct-v1','ensemble-v1'];
  chosen text := payload->>'chosen_model';
  f public.foodcourt_forecast_factors;
  h public.foodcourt_forecast_history;
begin
  if payload->>'tenant_name' is distinct from 'MARUGO S'
     or (payload->>'issued_on')::date is distinct from issue_date
     or (payload->>'train_through')::date is null
     or (payload->>'train_through')::date >= issue_date
     or chosen is null or coalesce(payload->>'engine_version','') not in ('forecast-audit-v1','forecast-audit-v2') then
    raise exception 'Invalid forecast publication scope or cutoff';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('foodcourt-forecast:MARUGO S', 0));
  select id into run_id from public.foodcourt_forecast_issuances where tenant_name='MARUGO S' and issued_on=issue_date;
  if found then return jsonb_build_object('ok', true, 'already_published', true, 'issuance_id', run_id); end if;
  if adaptive then models := array_append(models, 'event-calibration-v1'); end if;
  if not (chosen = any(models))
     or jsonb_array_length(payload->'snapshots') is distinct from 15 * cardinality(models)
     or exists (select 1 from jsonb_array_elements(payload->'snapshots') s
       where (s->>'target_date')::date is distinct from issue_date + (s->>'horizon_days')::integer
          or (s->>'horizon_days')::integer not between 0 and 14
          or s->>'horizon_days' is null
          or not (coalesce(s->>'model_version','') = any(models)))
     or (select count(distinct (s->>'model_version',(s->>'horizon_days')::integer))
           from jsonb_array_elements(payload->'snapshots') s) <> 15 * cardinality(models) then
    raise exception 'Expected all five or six models for all fifteen horizons';
  end if;
  insert into public.foodcourt_forecast_issuances(tenant_name,issued_on,evaluation_eligible,train_through,engine_version,chosen_model,evaluation,data_quality)
  values ('MARUGO S',issue_date,(now() at time zone 'Asia/Tokyo')::time < time '09:00',
    (payload->>'train_through')::date,payload->>'engine_version',chosen,payload->'evaluation',payload->'data_quality')
  returning id into run_id;
  insert into public.foodcourt_forecast_snapshots(issuance_id,target_date,horizon_days,model_version,guests,sales,guests_low,guests_high,sales_low,sales_high,input_snapshot)
  select run_id,s.target_date,s.horizon_days,s.model_version,s.guests,s.sales,s.guests_low,s.guests_high,s.sales_low,s.sales_high,s.input_snapshot
  from jsonb_to_recordset(payload->'snapshots') as s(target_date date,horizon_days integer,model_version text,guests numeric,sales numeric,guests_low numeric,guests_high numeric,sales_low numeric,sales_high numeric,input_snapshot jsonb);

  -- Preserve old predictions. Only actual fields are reconciled; never rewrite historical predicted values.
  update public.forecast_predictions p set actual = case when p.metric='guests' then a.guests else a.sales end
  from public.foodcourt_base_daily a where p.tenant_name='MARUGO S' and p.metric in ('guests','sales')
    and p.target_date=a.business_date and a.business_date<issue_date
    and a.sales between 0 and a.sales_gross and (a.guests>0 or (a.guests=0 and a.sales=0));
  insert into public.forecast_predictions(target_date,tenant_name,metric,predicted,predicted_low,predicted_high,model_version,features,actual)
  select s.target_date,'MARUGO S',m.metric,
    case when m.metric='guests' then s.guests else s.sales end,
    case when m.metric='guests' then s.guests_low else s.sales_low end,
    case when m.metric='guests' then s.guests_high else s.sales_high end,
    chosen, s.input_snapshot || jsonb_build_object('evaluation_kind','issued','issuance_id',run_id,'issued_on',issue_date,'horizon_days',s.horizon_days),null
  from public.foodcourt_forecast_snapshots s cross join (values ('guests'),('sales')) m(metric)
  where s.issuance_id=run_id and s.model_version=chosen
  on conflict (target_date,tenant_name,metric) do update set predicted=excluded.predicted,predicted_low=excluded.predicted_low,
    predicted_high=excluded.predicted_high,model_version=excluded.model_version,features=excluded.features,actual=null;

  f := jsonb_populate_record(null::public.foodcourt_forecast_factors,payload->'factors');
  insert into public.foodcourt_forecast_factors(tenant_name,model_version,mean_guests,wday_factors,wday_counts,event_factors,event_counts,weather_factors,weather_counts,median_spend,history_days,backtest_days,mape_guests,mape_sales,rolling_mape_guests,rolling_mape_sales,advanced_stats,model_selection,updated_at)
  values ('MARUGO S',f.model_version,f.mean_guests,f.wday_factors,f.wday_counts,f.event_factors,f.event_counts,f.weather_factors,f.weather_counts,f.median_spend,f.history_days,f.backtest_days,f.mape_guests,f.mape_sales,f.rolling_mape_guests,f.rolling_mape_sales,f.advanced_stats,f.model_selection,now())
  on conflict (tenant_name) do update set model_version=excluded.model_version,mean_guests=excluded.mean_guests,wday_factors=excluded.wday_factors,wday_counts=excluded.wday_counts,event_factors=excluded.event_factors,event_counts=excluded.event_counts,weather_factors=excluded.weather_factors,weather_counts=excluded.weather_counts,median_spend=excluded.median_spend,history_days=excluded.history_days,backtest_days=excluded.backtest_days,mape_guests=excluded.mape_guests,mape_sales=excluded.mape_sales,rolling_mape_guests=excluded.rolling_mape_guests,rolling_mape_sales=excluded.rolling_mape_sales,advanced_stats=excluded.advanced_stats,model_selection=excluded.model_selection,updated_at=now();
  h := jsonb_populate_record(null::public.foodcourt_forecast_history,payload->'history');
  insert into public.foodcourt_forecast_history(tenant_name,log_date,model_version,history_days,backtest_days,mape_guests,mape_sales,wape_guests,wape_sales,mae_guests,mae_sales,rolling_mape_guests,rolling_mape_sales,rolling_wape_guests,rolling_wape_sales,rolling_mae_guests,rolling_mae_sales,mean_guests,evaluation_version)
  values ('MARUGO S',issue_date,chosen,h.history_days,h.backtest_days,h.mape_guests,h.mape_sales,h.wape_guests,h.wape_sales,h.mae_guests,h.mae_sales,h.rolling_mape_guests,h.rolling_mape_sales,h.rolling_wape_guests,h.rolling_wape_sales,h.rolling_mae_guests,h.rolling_mae_sales,h.mean_guests,payload->>'engine_version')
  on conflict (tenant_name,log_date) do update set model_version=excluded.model_version,history_days=excluded.history_days,backtest_days=excluded.backtest_days,mape_guests=excluded.mape_guests,mape_sales=excluded.mape_sales,wape_guests=excluded.wape_guests,wape_sales=excluded.wape_sales,mae_guests=excluded.mae_guests,mae_sales=excluded.mae_sales,rolling_mape_guests=excluded.rolling_mape_guests,rolling_mape_sales=excluded.rolling_mape_sales,rolling_wape_guests=excluded.rolling_wape_guests,rolling_wape_sales=excluded.rolling_wape_sales,rolling_mae_guests=excluded.rolling_mae_guests,rolling_mae_sales=excluded.rolling_mae_sales,mean_guests=excluded.mean_guests,evaluation_version=excluded.evaluation_version;
  return jsonb_build_object('ok',true,'already_published',false,'issuance_id',run_id);
end $$;
revoke all on function public.publish_foodcourt_forecast_v2(jsonb) from public, anon, authenticated;
grant execute on function public.publish_foodcourt_forecast_v2(jsonb) to service_role;
