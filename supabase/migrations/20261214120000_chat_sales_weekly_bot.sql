-- M-talk: 全店舗売上の週次ふりかえりを届ける専用Bot「売上週報」と、その投稿先のルーム「全店舗売上 週報」。
--
-- - Bot は「貸借管理 報告」（…b074）と同じ形式の auth.users（ログイン不可: banned_until = infinity、@marugo.invalid）。
--   store_key は持たない（店舗Botではないため chat-knowledge の起動対象にならず、店舗ルームにも入れない）。
-- - ふりかえりには全店舗の売上が載るため、このBotとの1対1・ルームへの招待は「現在の全権管理者」だけに許す
--   （chat_shares_affiliation に b074 と同じ例外を足す。それ以外の判定は変えない）。
-- - ルーム「全店舗売上 週報」を1つ作り、Bot を参加させる。全権管理者は既存のトリガー
--   （chat_groups_add_full_admins）で自動的に参加する。ほかの人は全権管理者があとから招待する。
--   同じ名前で Bot が作ったルームが既にあれば作り直さない（何度流しても1つ）。
-- - 毎週月曜 8:00（JST、= 日曜 23:00 UTC）に mtalk-sales-weekly-cron を起動し、先週（月〜日）分を投稿する。
--   同じルームに同じ週は1回だけ（chat_alert_dispatches、kind = sales_weekly_report）。
-- 既存の Bot・ルーム・週報（gourmet の /store-post、LINE の週報）・cron には触れない。

insert into auth.users (
  instance_id,
  id,
  aud,
  role,
  email,
  encrypted_password,
  email_confirmed_at,
  created_at,
  updated_at,
  raw_app_meta_data,
  raw_user_meta_data,
  is_sso_user,
  is_anonymous,
  banned_until
) values (
  '00000000-0000-0000-0000-000000000000',
  '00000000-0000-4000-8000-00000000b075',
  'authenticated',
  'authenticated',
  'sales-weekly-bot@marugo.invalid',
  extensions.crypt(gen_random_uuid()::text, extensions.gen_salt('bf')),
  now(),
  now(),
  now(),
  '{"provider":"email","providers":["email"]}'::jsonb,
  '{"bot":true,"sales_weekly":true}'::jsonb,
  false,
  false,
  'infinity'
)
on conflict (id) do nothing;

insert into public.chat_users (id, username, is_bot)
values ('00000000-0000-4000-8000-00000000b075', '売上週報', true)
on conflict (id) do update
  set is_bot = true,
      username = excluded.username;

comment on column public.chat_users.is_bot is
  'Bot。…b071 予約通知、…b072 管理者通知、…b073 AI分析（外部のAI分析レポート配信）、…b074 貸借管理 報告（貸借管理アプリの重複チェック報告。全権管理者だけ1対1・招待可）、…b075 売上週報（全店舗売上の週次ふりかえり。全権管理者だけ1対1・招待可）、store_key 付きは店舗Bot。';

-- 20261007120000 の定義に b075 を足しただけ（ほかの判定は同じ）
create or replace function public.chat_shares_affiliation(p_a uuid, p_b uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_bot boolean;
  v_store text;
  v_loan_report_bot constant uuid := '00000000-0000-4000-8000-00000000b074';
  v_sales_weekly_bot constant uuid := '00000000-0000-4000-8000-00000000b075';
begin
  if p_a is null or p_b is null or p_a = p_b then
    return false;
  end if;

  -- 「貸借管理 報告」「売上週報」Bot は全店舗の情報を扱うため、相手が現在の全権管理者のときだけ
  if p_b = v_loan_report_bot or p_b = v_sales_weekly_bot then
    return public.chat_is_full_admin(p_a);
  end if;
  if p_a = v_loan_report_bot or p_a = v_sales_weekly_bot then
    return public.chat_is_full_admin(p_b);
  end if;

  select coalesce(is_bot, false), nullif(btrim(store_key), '')
    into v_bot, v_store
  from public.chat_users
  where id = p_b;
  if not found then return false; end if;

  if v_bot then
    if v_store is null then return false; end if;
    return exists (
      select 1 from public.chat_user_stores s
      where s.user_id = p_a and s.store_key = v_store
    );
  end if;

  select coalesce(is_bot, false), nullif(btrim(store_key), '')
    into v_bot, v_store
  from public.chat_users
  where id = p_a;
  if not found then return false; end if;
  if v_bot then
    if v_store is null then return false; end if;
    return exists (
      select 1 from public.chat_user_stores s
      where s.user_id = p_b and s.store_key = v_store
    );
  end if;

  return exists (
    select 1
    from public.chat_user_stores a
    join public.chat_user_stores b on b.store_key = a.store_key
    where a.user_id = p_a and b.user_id = p_b
  );
end;
$fn$;

revoke all on function public.chat_shares_affiliation(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.chat_shares_affiliation(uuid, uuid)
  to postgres, service_role;

comment on function public.chat_shares_affiliation(uuid, uuid) is
  '2人（またはBotと利用者）が同じ店舗に所属しているか。店舗Botは店舗の所属者、「貸借管理 報告」Bot（…b074）と「売上週報」Bot（…b075）は現在の全権管理者だけ。chat_open_direct・招待の判定に使う。';

-- ルーム「全店舗売上 週報」（店舗に属さない共有ルーム）と Bot の参加
do $$
declare
  v_bot constant uuid := '00000000-0000-4000-8000-00000000b075';
  v_name constant text := '全店舗売上 週報';
  v_id bigint;
begin
  select g.id into v_id
  from public.chat_groups g
  where g.created_by = v_bot
    and g.group_name = v_name
    and coalesce(g.is_direct, false) = false
    and g.trashed_at is null
  order by g.id
  limit 1;

  if v_id is null then
    -- 全権管理者は chat_groups_add_full_admins（after insert）で自動的に参加する
    insert into public.chat_groups (group_name, created_by, is_direct, direct_key)
    values (v_name, v_bot, false, null)
    returning id into v_id;
  end if;

  insert into public.chat_group_members (
    group_id, user_id, can_view, can_send, can_invite, can_manage
  ) values (
    v_id, v_bot, true, true, false, false
  )
  on conflict (group_id, user_id) do nothing;
end
$$;

-- 毎週月曜 8:00（JST）に先週分を投稿する
create or replace function public.invoke_mtalk_sales_weekly_cron()
returns void
language plpgsql
security definer
set search_path = public
as $fn$
declare
  edge_function_url text;
  cron_auth_token text;
  request_id bigint;
begin
  edge_function_url := nullif(current_setting('custom.mtalk_sales_weekly_edge_function_url', true), '');
  if edge_function_url is null then
    edge_function_url := 'https://hocbnifuactbvmyjraxy.supabase.co/functions/v1/mtalk-sales-weekly-cron';
  end if;
  cron_auth_token := public.resolve_edge_cron_auth_token();
  if cron_auth_token is null then
    raise warning 'invoke_mtalk_sales_weekly_cron skipped: cron auth token is not configured';
    return;
  end if;
  select net.http_post(
    url := edge_function_url,
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || cron_auth_token),
    body := '{}'::jsonb
  ) into request_id;
  raise log 'invoke_mtalk_sales_weekly_cron: request_id=%', request_id;
end;
$fn$;

-- SECURITY DEFINER は anon/authenticated に EXECUTE を渡さない
revoke all on function public.invoke_mtalk_sales_weekly_cron() from public, anon, authenticated;

do $$ begin
  begin perform cron.unschedule('mtalk-sales-weekly-cron-job'); exception when others then null; end;
end $$;

-- JST 月曜 08:00 = UTC 日曜 23:00
select cron.schedule('mtalk-sales-weekly-cron-job', '0 23 * * 0', $$ select public.invoke_mtalk_sales_weekly_cron(); $$);
