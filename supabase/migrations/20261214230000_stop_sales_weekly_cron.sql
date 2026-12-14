-- 全店舗売上の週次ふりかえり: 毎週月曜 8:00 の自動送信を止める（2026-12-14、利用者の依頼）
--
-- - pg_cron のジョブ mtalk-sales-weekly-cron-job だけを外す。
-- - Bot「売上週報」・ルーム「全店舗売上 週報」・これまでの投稿・週報ページ・共有リンク・
--   Edge Function mtalk-sales-weekly-cron・invoke_mtalk_sales_weekly_cron() はそのまま残す
--   （手動の送り直しや、あとで再開するときに使える）。
-- - 再開するときは 20261214120000_chat_sales_weekly_bot.sql と同じ cron.schedule を新しい migration で足す。

do $$ begin
  begin perform cron.unschedule('mtalk-sales-weekly-cron-job'); exception when others then null; end;
end $$;
