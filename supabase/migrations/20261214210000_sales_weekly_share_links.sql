-- M-talk 全店舗売上 週報: ログインなしで開ける期限付きの共有リンク。
--
-- - 週報カードのボタンに推測できない鍵（32バイト乱数）を付け、その鍵を持つ人だけが、その週の週報ページを
--   ログインなしで読めるようにする。鍵そのものは保存せず、SHA-256 のハッシュだけを持つ。
-- - 期限は発行から2週間（expires_at）。revoked_at を入れると、期限前でもすぐ使えなくなる。
-- - 読み書きは Edge Function（service role）だけ。anon / authenticated からは触れない。
-- 既存の週報・ルーム・cron・ログイン付きのページ（/chat-sales-weekly）には触れない。

create table if not exists public.sales_weekly_share_links (
  id bigserial primary key,
  token_hash text not null unique,
  chat_group_id bigint not null,
  week_start date not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists sales_weekly_share_links_expires_idx
  on public.sales_weekly_share_links (expires_at desc);

alter table public.sales_weekly_share_links enable row level security;
revoke all on public.sales_weekly_share_links from public, anon, authenticated;
revoke all on sequence public.sales_weekly_share_links_id_seq from public, anon, authenticated;
