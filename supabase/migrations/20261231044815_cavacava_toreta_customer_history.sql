-- CAVACAVA-only customer and booking history imported read-only from Toreta.
-- Separate from the transient daily list and existing native mail events.
create table public.cavacava_toreta_customers (
  customer_ref text primary key check (customer_ref ~ '^[a-f0-9]{32}$'),
  display_name text not null,
  phonetic_name text not null default '',
  formal_name text not null default '',
  phone text not null default '',
  phone_key text not null default '',
  captured_at timestamptz not null,
  check (length(display_name) between 1 and 300),
  check (length(phonetic_name)<=300 and length(formal_name)<=300 and length(phone)<=100 and length(phone_key)<=30)
);
create index cavacava_toreta_customers_phone_key_idx on public.cavacava_toreta_customers(phone_key);
create table public.cavacava_toreta_customer_reservations (
  toreta_id bigint primary key check (toreta_id>0),
  customer_ref text not null references public.cavacava_toreta_customers(customer_ref),
  visit_at timestamptz not null,
  status_label text not null check(length(status_label) between 1 and 100),
  party_size integer not null check (party_size between 1 and 250),
  route text not null,
  plan text not null default '',
  tables text not null default '',
  remarks_text text not null,
  history jsonb not null check (jsonb_typeof(history)='array' and jsonb_array_length(history) between 1 and 200),
  detail_captured_at timestamptz not null,
  profile_snapshot_at timestamptz not null,
  check(length(remarks_text)<=20000)
);
create index cavacava_toreta_customer_reservations_ref_idx on public.cavacava_toreta_customer_reservations(customer_ref,profile_snapshot_at,visit_at);
alter table public.cavacava_toreta_customers enable row level security;
alter table public.cavacava_toreta_customer_reservations enable row level security;
revoke all on public.cavacava_toreta_customers, public.cavacava_toreta_customer_reservations from public, anon, authenticated;
grant select,insert,update on public.cavacava_toreta_customers, public.cavacava_toreta_customer_reservations to service_role;

-- A complete profile plus its verified same-store reservations is committed atomically.
-- A missing or reassigned reservation never silently deletes or reassigns older data.
create function public.cavacava_toreta_store_customer_history(p_customer jsonb,p_reservations jsonb)
returns boolean language plpgsql security invoker set search_path=public,pg_temp as $$
declare
  ref text := p_customer->>'customer_ref';
  stamp timestamptz := (p_customer->>'captured_at')::timestamptz;
  previous_stamp timestamptz;
  n integer;
begin
  if p_reservations is null or jsonb_typeof(p_reservations) is distinct from 'array' or jsonb_array_length(p_reservations) not between 1 and 200 then
    raise exception 'complete customer reservation list required';
  end if;
  if ref is null or stamp is null or ref !~ '^[a-f0-9]{32}$' then raise exception 'invalid profile identity'; end if;
  perform pg_advisory_xact_lock(hashtext('cavacava-toreta-customer:'||ref));
  select captured_at into previous_stamp from public.cavacava_toreta_customers where customer_ref=ref for update;
  if found and previous_stamp>=stamp then return false; end if;
  select count(distinct x.toreta_id) into n from jsonb_to_recordset(p_reservations) as x(toreta_id bigint);
  if n<>jsonb_array_length(p_reservations) then raise exception 'duplicate or missing reservation ID'; end if;
  if exists(select 1 from jsonb_to_recordset(p_reservations) as x(toreta_id bigint)
    join public.cavacava_toreta_customer_reservations r on r.toreta_id=x.toreta_id where r.customer_ref<>ref) then
    raise exception 'reservation identity conflict';
  end if;
  if exists(select 1 from jsonb_to_recordset(p_reservations) as x(toreta_id bigint,detail_captured_at timestamptz)
    join public.cavacava_toreta_customer_reservations r on r.toreta_id=x.toreta_id
    where x.detail_captured_at<r.detail_captured_at) then raise exception 'older reservation details'; end if;
  insert into public.cavacava_toreta_customers(customer_ref,display_name,phonetic_name,formal_name,phone,phone_key,captured_at)
    values(ref,p_customer->>'display_name',coalesce(p_customer->>'phonetic_name',''),coalesce(p_customer->>'formal_name',''),coalesce(p_customer->>'phone',''),coalesce(p_customer->>'phone_key',''),stamp)
  on conflict(customer_ref) do update set display_name=excluded.display_name,phonetic_name=excluded.phonetic_name,formal_name=excluded.formal_name,phone=excluded.phone,phone_key=excluded.phone_key,captured_at=excluded.captured_at;
  insert into public.cavacava_toreta_customer_reservations(toreta_id,customer_ref,visit_at,status_label,party_size,route,plan,tables,remarks_text,history,detail_captured_at,profile_snapshot_at)
    select x.toreta_id,ref,x.visit_at,x.status_label,x.party_size,x.route,x.plan,x.tables,x.remarks_text,x.history,x.detail_captured_at,stamp
    from jsonb_to_recordset(p_reservations) as x(toreta_id bigint,visit_at timestamptz,status_label text,party_size int,route text,plan text,tables text,remarks_text text,history jsonb,detail_captured_at timestamptz)
  on conflict(toreta_id) do update set visit_at=excluded.visit_at,status_label=excluded.status_label,party_size=excluded.party_size,route=excluded.route,plan=excluded.plan,tables=excluded.tables,
    remarks_text=case when excluded.detail_captured_at>=cavacava_toreta_customer_reservations.detail_captured_at then excluded.remarks_text else cavacava_toreta_customer_reservations.remarks_text end,
    history=case when excluded.detail_captured_at>=cavacava_toreta_customer_reservations.detail_captured_at then excluded.history else cavacava_toreta_customer_reservations.history end,
    detail_captured_at=greatest(excluded.detail_captured_at,cavacava_toreta_customer_reservations.detail_captured_at),profile_snapshot_at=excluded.profile_snapshot_at
  where cavacava_toreta_customer_reservations.customer_ref=ref;
  get diagnostics n=row_count;
  if n<>jsonb_array_length(p_reservations) then raise exception 'reservation identity conflict'; end if;
  return true;
end;
$$;
revoke all on function public.cavacava_toreta_store_customer_history(jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.cavacava_toreta_store_customer_history(jsonb,jsonb) to service_role;
