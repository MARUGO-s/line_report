-- 全店舗売上の日次売上ダッシュボード：ログインなしで開ける期限付きの共有リンク（2026-12-21）
--
-- - 鍵そのものは保存しない（SHA-256 のハッシュだけ）。期限は発行から2週間。
-- - 1つの鍵で開けるのは、発行したルームのダッシュボードだけ（admin-api POST /chat-sales-dashboard-shared）。
-- - 週報の共有リンク（sales_weekly_share_links）とは別の表。互いの鍵では開けない。
-- - anon / authenticated からは読めない・書けない（Edge Function の service role だけ）。
-- - 既存の表・関数・cron には触れない。

create table if not exists public.sales_dashboard_share_links (
  id bigserial primary key,
  token_hash text not null unique,
  chat_group_id bigint not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists sales_dashboard_share_links_expires_at_idx
  on public.sales_dashboard_share_links (expires_at desc);

alter table public.sales_dashboard_share_links enable row level security;

revoke all on table public.sales_dashboard_share_links from public, anon, authenticated;
revoke all on sequence public.sales_dashboard_share_links_id_seq from public, anon, authenticated;
