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
