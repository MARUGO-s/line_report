-- CAVACAVA only. The original email/manual event tables remain unmodified.
create table public.cavacava_toreta_daily_snapshots (
  visit_date date primary key,
  captured_at timestamptz not null,
  rows jsonb not null check (jsonb_typeof(rows) = 'array' and jsonb_array_length(rows) <= 250)
);
alter table public.cavacava_toreta_daily_snapshots enable row level security;
revoke all on public.cavacava_toreta_daily_snapshots from public, anon, authenticated;
grant select, insert, update on public.cavacava_toreta_daily_snapshots to service_role;
comment on table public.cavacava_toreta_daily_snapshots is
  'CAVACAVA only: full verified calendar-day Toreta snapshots; empty rows is a verified empty day, absent is unknown.';

-- Scope at the database before retrieving identity details. This is not a public API.
create function public.cavacava_toreta_native_inputs(p_start timestamptz, p_end timestamptz)
returns table(source text, id bigint, customer_name text, customer_phone text,
  visit_at timestamptz, created_at timestamptz, reservation_type text,
  reservation_detail text, manual_hidden boolean, manual_store_key text)
language sql stable security invoker
set search_path = pg_catalog, public
as $$
  select q.source,q.id,q.customer_name,q.customer_phone,q.visit_at,q.created_at,
    q.reservation_type,q.reservation_detail,q.manual_hidden,q.manual_store_key
  from (
    select 'tabelog'::text source,e.id,e.customer_name,e.customer_phone,e.visit_at,e.created_at,
      e.reservation_type,e.reservation_detail,e.manual_hidden,e.manual_store_key
    from public.tabelog_reservation_visit_events e
    where e.visit_at >= p_start and e.visit_at < p_end
    union all
    select 'ikyu',e.id,e.customer_name,e.customer_phone,e.visit_at,e.created_at,
      e.reservation_type,e.reservation_detail,e.manual_hidden,e.manual_store_key
    from public.ikyu_reservation_visit_events e
    where e.visit_at >= p_start and e.visit_at < p_end
    union all
    select 'manual',e.id,e.customer_name,e.customer_phone,e.visit_at,e.created_at,
      e.reservation_type,e.reservation_detail,e.manual_hidden,e.manual_store_key
    from public.manual_reservation_visit_events e
    where e.visit_at >= p_start and e.visit_at < p_end
  ) q
  where p_end > p_start and p_end <= p_start + interval '32 days'
    and (q.manual_store_key = 'bistrocavacava' or
      (coalesce(q.manual_store_key,'') = '' and
       lower(regexp_replace(coalesce(public.reservation_visit_store_name(q.reservation_detail),''),'[^[:alnum:]ぁ-んァ-ヶ一-龠]','','g'))
       in ('bistrocavacava','cavacava','ビストロサヴァサヴァ','ビストロサバサバ','サヴァサヴァ')))
  order by q.visit_at, q.source, q.id
$$;
revoke all on function public.cavacava_toreta_native_inputs(timestamptz,timestamptz) from public, anon, authenticated;
grant execute on function public.cavacava_toreta_native_inputs(timestamptz,timestamptz) to service_role;

-- Cross-day/month evidence. Return only stable web references and date/status metadata,
-- never the other day's customer details. Use the database's canonical reservationNo.
-- Hidden historical notices cannot establish a new active date. Multiple currently
-- visible dates remain conflicts; do not infer which is correct from created_at alone.
create function public.cavacava_toreta_date_evidence(p_start timestamptz, p_end timestamptz)
returns table(source text, external_no text, native_dates text[], toreta_dates text[], latest_cancelled boolean)
language sql stable security invoker
set search_path = pg_catalog, public
as $$
  with bounds as (
    select (p_start at time zone 'Asia/Tokyo')::date as start_day,
           (p_end at time zone 'Asia/Tokyo')::date as end_day
    where p_end > p_start and p_end <= p_start + interval '32 days'
      and p_start = date_trunc('day',p_start at time zone 'Asia/Tokyo') at time zone 'Asia/Tokyo'
      and p_end = date_trunc('day',p_end at time zone 'Asia/Tokyo') at time zone 'Asia/Tokyo'
  ), mail as materialized (
    select q.source,trim(normalize(public.reservation_visit_extract_reservation_no(q.reservation_detail), NFKC)) external_no,
      (q.visit_at at time zone 'Asia/Tokyo')::date visit_date,q.created_at,q.id,
      coalesce(q.manual_hidden,false) hidden,
      public.reservation_visit_looks_cancelled(q.reservation_type,q.reservation_detail) cancelled
    from (
      select 'tabelog'::text source,e.id,e.visit_at,e.created_at,e.reservation_type,e.reservation_detail,e.manual_hidden,e.manual_store_key
      from public.tabelog_reservation_visit_events e
      union all
      select 'ikyu',e.id,e.visit_at,e.created_at,e.reservation_type,e.reservation_detail,e.manual_hidden,e.manual_store_key
      from public.ikyu_reservation_visit_events e
    ) q cross join bounds b
    where (q.manual_store_key = 'bistrocavacava' or
      (coalesce(q.manual_store_key,'') = '' and
       lower(regexp_replace(coalesce(public.reservation_visit_store_name(q.reservation_detail),''),'[^[:alnum:]ぁ-んァ-ヶ一-龠]','','g'))
       in ('bistrocavacava','cavacava','ビストロサヴァサヴァ','ビストロサバサバ','サヴァサヴァ')))
  ), tt as materialized (
    select case when normalize(r->>'route', NFKC) ~* '(食べログ|tabelog)' then 'tabelog'
                when normalize(r->>'route', NFKC) ~* '(一休|ikyu)' then 'ikyu' end source,
      trim(normalize(r->>'external_no', NFKC)) external_no,s.visit_date
    from public.cavacava_toreta_daily_snapshots s cross join bounds b
    cross join lateral jsonb_array_elements(s.rows) r
    where r->>'status' = 'active'
  ), keys as (
    select m.source,m.external_no from mail m cross join bounds b
    where m.visit_date >= b.start_day and m.visit_date < b.end_day and not m.hidden and not m.cancelled
      and m.external_no is not null and m.external_no <> ''
    union
    select t.source,t.external_no from tt t cross join bounds b
    where t.visit_date >= b.start_day and t.visit_date < b.end_day
      and t.source is not null and t.external_no is not null and t.external_no <> ''
  ), latest as (
    select distinct on (m.source,m.external_no) m.source,m.external_no,m.cancelled
    from mail m join keys k using(source,external_no)
    order by m.source,m.external_no,m.created_at desc nulls last,m.id desc
  )
  select k.source,k.external_no,
    array(select distinct m.visit_date::text from mail m where m.source=k.source and m.external_no=k.external_no
      and not m.hidden and not m.cancelled and m.visit_date is not null order by 1),
    array(select distinct t.visit_date::text from tt t where t.source=k.source and t.external_no=k.external_no order by 1),
    coalesce(l.cancelled,false)
  from keys k left join latest l using(source,external_no)
  order by k.source,k.external_no
$$;
revoke all on function public.cavacava_toreta_date_evidence(timestamptz,timestamptz) from public, anon, authenticated;
grant execute on function public.cavacava_toreta_date_evidence(timestamptz,timestamptz) to service_role;
