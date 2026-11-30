# HEROINES公演情報のLINE通知

## 目的・現在の状態

HEROINES系ライブ監視から、都内開催の日曜・月曜公演だけを本人のLINEへ送るための、固定宛先の受け口です。LINE Reportの`_shared/line_client.ts`にある既存`pushLineText()`を再利用しますが、送信先LINE公式アカウントが異なる可能性があるため、LINE Report既存のチャネルアクセストークンは使いません。

Edge Functionと回帰テストの実装だけでは本番通知は有効になりません。専用Secrets、対象関数のデプロイ、Mac Keychainの呼出し資格、監視ジョブ更新、実LINE送信確認が全て済むまで、既存のチャット配信を維持します。

## 認証・宛先

`POST /functions/v1/heroines-line-alert`のみを受け付け、`Authorization: Bearer <専用送信資格>`を定数時間比較で検証します。JSON本文は`{"text":"..."}`のみ。宛先ID・チャネルアクセストークン・認証値をリクエスト本文から受け取らず、以下のEdge Secretsから固定します。

- `HEROINES_ALERT_AUTH_TOKEN`: 外部ジョブ呼出し専用（32文字以上）。Mac側の呼出しプログラムはmacOS Keychainからのみ読む。
- `HEROINES_LINE_CHANNEL_ACCESS_TOKEN`: 友だち追加した公式アカウントのMessaging APIチャネルアクセストークン。
- `HEROINES_LINE_USER_ID`: 固定の受信先（`U`＋32桁hex）。

LINE Reportの既存Secrets、`CRON_AUTH_TOKEN`、service-roleキーは再利用しません。新規DBオブジェクトはありません。関数は`verify_jwt=false`で、関数内認証を必須にします。LINE API本文やトークンはログ／応答へ出しません。

## 本番反映と運用

`.github/workflows/validate-heroines-line-alert.yml`は関連PRで`npm run check`、`npm run test:ci`、専用ハンドラーの型検査を実行し、Function本体と共有importを含む変更を検証します。この検証Workflowを先に`main`へ追加し、その後の機能PRでCIを通します。`.github/workflows/deploy-heroines-line-alert.yml`は`main`上で同じ検証が成功した後、対象Functionだけを`--no-verify-jwt`で配備します。共有プロジェクトの既存Edge全体デプロイは、このFunctionだけの変更では起動しないよう、既存Workflowから除外します。対象Secretsが未設定なら関数は503で停止します。

本番運用の開始条件:

1. LINE Developersで、友だち追加した同じ公式アカウントのMessaging APIチャネルアクセストークンを発行する（チャネルシークレットとは別物）。
2. 上記3つの専用Edge Secretsを登録し、他の既存Secretsは変更しない。`HEROINES_ALERT_AUTH_TOKEN`には暗号学的にランダムな32バイト以上の値を使い、チャネルアクセストークンとは別にする。
3. 同じ送信資格をMac KeychainのGeneric Passwordとして保存する（サービス名`com.heroines.alert.sender`、アカウント名はmacOSの現在のユーザー名）。呼出しプログラムはそこからのみ読み取る。
4. ダミーの短いテスト通知を本人のLINEで受信し、Edge応答200を確認してから、2時間ごとの監視ジョブへLINE送信を追加する。
5. 送信エラー時はチャット通知を維持し、未達を成功扱いしない。重複の疑いがある場合は自動再送しない。

資格情報はGit、Graphify、Obsidian、チャット、ログへ書き込まない。
