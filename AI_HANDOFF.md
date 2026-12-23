# LINE Report AI Handoff

## 2026-12-23 - バルペロタの会計組数を「通常取引数」に戻す（本番反映済み）

- 2026-06-06 の同店固有ルール（通常取引数＝会計組数）に戻す。出金等を含む総取引数を会計組数に使うと売上の会計件数が水増しされる。客数は「客数」行のまま。
- 旧指定は `95aa5ad`、LINE v1352、M-talk v463および店舗追記に残っていた。LINE `line-webhook` v1353、M-talk `chat-knowledge` v464とSupabaseのbarpelota用追加指示の一文を更新し、配備ソースと設定を読み戻した。他店舗設定・既存売上は変更していない。
- 通常解析・強制再読取・専用件数確認を同じ意味に統一。純売上を基準に販売点数・返品点数・総取引数・客数・通常取引数の5枠を照合し、正立のラベル付き結果では純売上を含む6行を確認。会計組数は5枠目から取得する。通常取引数が欠ける旧4枠の結果、客数を超える組数、総取引数を超える通常取引数は保留する。推測・差引による補完は禁止。
- 既存 Terra/Azure/Sol の照合経路・Sol最大1回・認証・店別保存・重複防止はそのまま。全体テスト1,497件と独立レビューが通過。原票は印字を目視確認したが、実モデルでの再解析・実売上へのテスト登録は行っていない。
- ラベル付きの同一読取で件数が矛盾する場合は、Solで補わず保留する。LINE・M-talkの旧形式の重複確認待ちは売上・日付を変更せず精算票の再送を案内する。現行の照合済み保留と明示中止は既存手順を維持する。
- この記録を会計組数の最新仕様とする。以下の過去記録にある「総取引数＝会計組数」は履歴として残すが、現行仕様として扱わない。

## 2026-12-23｜Terra＋Sol 公開前候補（以下のLuna候補を更新）

初版パッチは独立レビュー不合格。5件の指摘を反映した再検証版と区別すること。M-talk画像の記録は `mtalk_image`。既存の `mtalk` の雑談・検索集計に含めない。現行の集計APIはモデル別キャッシュ内訳を返さない。

`feat/receipt-terra-sol-20261223` はLuna先行分を含む未公開候補。LINE・M-talkの売上の既定はTerra 6.1。矛盾時はSol 6.2を最大1回、裏付け不足なら保留。詳細は `docs/LINE-RECEIPT-ANALYSIS.md`。公開には別途承認が必要。mainの再比較、新規共有モジュール・テストの取り込み、`RECEIPT_OPENAI_MODEL` が未設定またはTerraであること、実際の使用モデル・登録結果を要確認。旧main単独の再配備は禁止。過去の保留を自動再送しない。

## 2026-12-23 - Luna 引き継ぎの再検証（公開前）

- **本番との差分**: 配備ソース一致は引き継ぎ時点の確認。以後、LINEの初回LunaにWebhook受信から30秒の期限を追加した。`line-webhook` v1351にはこの追加修正はない。公開後は新しい関数で再照合する。

- 下記の書込403は前環境の記録。現環境は対象リポジトリの push 権限あり。`28ece43d` 基点の `fix/receipt-luna-20261223` に累積差分をローカル適用。GitHub main と Pages は未反映。旧 main のまま Edge を再配備しない。
- 本番の2関数から取得した配備ファイルとパッチ適用版が一致。実画像でのモデル選択・照合・売上登録は未確認。保留分の再処理はしない。

## 2026-12-23 - 全店舗の売上画像解析をLunaへ移行（本番反映済み・実画像再送待ち）

- ユーザー指定モデルは `gpt-6-luna`。LINEとM-talkの最初の通常売上解析を Luna → 既存Azure → Claude とする。バルペロタ専用件数確認は Luna → Azure。売上の人数・時刻・レシート強制再読取、M-talkの同じ画像入口からのメニュー再読取もLunaへ変更するが、従来どおり単発の再確認で失敗時は初回結果を保持し、新たな退避経路は追加しない。これらの売上画像経路からGemini呼出を外す。
- `line_client.ts` の `resolveReceiptOpenAiApiKey()` は `RECEIPT_OPENAI_API_KEY` → `OPENAI_API_KEY` → `FOODCOURT_OPENAI_API_KEY` の順で解決する。`resolveReceiptOpenAiModel()` は `RECEIPT_OPENAI_MODEL` → `gpt-6-luna`。キーの既存設定は利用できるが、他業務のモデル設定を通常売上へ混入させない。
- 共通の基本プロンプト、店舗別組込み規則、DB追記を引き継ぐ。保存先店舗は従来のレジストリで決定し、店名照合・重複確認・信頼度・バルペロタの印字4行照合を維持する。会計組数には「総取引数」を使い、数値を読めない場合に検証を省略しない。
- 先行修正後の再送ではAPI障害とは別の印字照合保留が残った。バルペロタの2行用・5行用プロンプトを分け、正立画像で相反する行数を要求しない。診断は失敗理由と確認呼出回数に限定し、レシート値・本文・画像・秘密情報をログに追加しない。
- 小口経費のGemini Flash/Pro、フードコートのテナント表など別業務は今回の対象外で、既存ルーティングを維持する。アプリ全体のGemini停止と解釈しない。
- 検証: `npm run check`、`npm run test:ci`、重点103件（`receipt_vision` 48件／`receipt_barpelota` 55件）、変更した共有2モジュールのDeno型検証が成功。
- 本番: `line-webhook` v1351 / `chat-knowledge` v462 をACTIVE・全配備ファイル一致まで確認。一時診断コードは最終bundleに含めていない。Lunaによる実画像の解析・登録成功は未確認で、ユーザーへ通常経路への再送を依頼済み。
- 新版の起動・認証確認: 署名なしLINEリクエストは403、認証なしM-talk処理は401。売上登録・Bot返信を発生させずに確認した。
- 一時診断の配備は、自動承認審査が「新しい本番の情報取得経路とレシート情報返却には明示承認がない」として拒否した。制限を回避せず、一時コードを削除して通常Luna変更だけを配備。診断経路を無断で再導入せず、今回の実画像検証が成功済みとも記載しない。
- `public/ai-usage.html` のLuna表示・専用料金修正は準備済み、関連検証21件成功。GitHub書込403によりPagesは未反映で、費用画面の本番表示は未修正。
- GitHub書込403のため先行修正 `149c69` からmain同期が残っている。次のmain自動配備で本番修正が戻らないよう、今回の変更と合わせた取り込みが必要。Graphify・Obsidian同期も対応環境へ引き継ぐ。

## 2026-12-23 - 先行対応: バルペロタ件数確認のAzure退避（本番反映済み・GitHub同期待ち）

- 本番調査で Gemini の前払い残高不足による HTTP 402 を確認。初回の通常解析は Azure へ退避しても、専用の件数確認が Gemini 固定で再び失敗していた。
- `_shared/receipt_vision.ts` に専用プロンプト・追加画像に対応する `requestAzureFoundryVisionText` を抽出。既存の通常レシート解析・モデル設定・認証を維持し、HTTP 402 は同じプロバイダーで再試行しない。応答未完了・拒否は読取成功にしない。
- `_shared/barpelota_receipt.ts` の確認経路は通常解析の Gemini 障害を引き継ぎ、利用可能な Azure から開始する。途中で Azure へ退避した場合も、同じ確認処理中の数字列・再照合で Gemini へ戻らない。LINE と M-talk の呼出元を同期する。
- 4行の印字照合・会計組数＝「総取引数」・判定不成立時の登録保留を維持。LINE の `ai_usage_events` は実プロバイダー・モデルで記録する。M-talk の新しい使用量記録は今回の範囲外。
- 最終失敗が HTTP 401/402/403/404 または設定不足なら利用設定・課金の管理者確認、印字不明や矛盾なら撮り直し、一時障害なら再送を案内する。本文や資格情報を診断ログへ追加しない。
- 検証: `npm run check`、`npm run test:ci`、レシート関連Nodeテスト79件、変更した共有2モジュールのDeno型検証、`ai-analyze`のDeno型検証が成功。LINE/M-talk呼出元を含む型検証には変更前HEADでも同じ20件の既存エラーがあり、新規エラーは確認していない。
- 先行修正 `149c69` は Supabase 接続で `line-webhook` v1350 / `chat-knowledge` v461 へ反映し、ACTIVEと配備全ファイルの一致を確認。署名なしLINEは403、認証なしM-talk処理は401。その後の再送で印字照合の保留を確認し、上記Luna対応へ継続した。過去の保留画像を自動再処理していない。
- GitHub接続はbranch作成が403 `Resource not accessible by integration`、`push:false` のため同期未完了。次回main自動配備で修正が戻らないよう、書込権限を回復してこの変更をmainへ取り込むこと。Graphify未導入・生成物とObsidian vault未配置のため `knowledge:search` / `knowledge:update` / `knowledge:check` とObsidian書き戻しも対応環境へ引き継ぐ。

## 2026-10-04 - LINE予約画像登録ゲート

- `room_summary_settings.reservation_image_registration_enabled`（既定true）。Webhookのルーム個別とセルフ設定で変更、店舗/全体一括では既存値維持。ユーザーは機能追加を依頼しており、マルゴ四谷の実設定をOFFにはしていない。
- `_shared/reservation_image_registration.ts` はキャッシュせず最新設定を確認し、エラー時に登録拒否。画像確認カード作成前と予約postbackで使用。postbackの元ルーム・店舗を照合し、過去カードの登録/更新も停止。
- 予約関連テスト `npm run test:reservation` に実ハンドラのモック実行7件追加。実LINE送信・顧客データは使わない。

## 現行（2026-09-21）フードコートQ&A・分析

本番反映済み。最新SHA `ee775547`。日次/期間キャッシュは `foodcourt-analysis-ai-v32-generic-kpi-labels`。保存済み回答・旧PDFは自動では変わらない。画面更新後に再質問する。

- 【重要・不具合修正】無関係な重ね聞きへ前回選んだ「目標・損益分岐・撤退」「粗利・採算」を無条件に引き継いでいたため、クロワッサン導入のKPI試算を1回行った後、全く話題の違う質問（例:「客数不足を解消する施策は？」）を同じ会話で聞いても、その質問文自体はKPI試算を一切求めていないにもかかわらず、前回のクロワッサンKPI試算（前回入力した売価・焼成前提を使った新商品トライアルの表）がそのまま付録に付いてしまい、しかも本題の回答が空（「回答を生成できませんでした」）になる実例が見つかった。`public/foodcourt-qa-planner.js`の`nextTurn()`で、重ね聞き時に前回の`state.methods`を無条件に引き継ぐ`skipMethods`ロジックを修正: 今回の質問自体が`wantsKpiTargets()`でKPI試算を求めていない場合は、引き継ぐ手法から`kpi`・`margin`だけを外す（他の軽い分析角度はそのまま引き継ぐ）。今回の質問が改めてKPIを求めていれば従来通り追加される。回帰テスト追加（`foodcourt_qa_planner.test.mjs`）。この修正は「話題が変わったのに前回の重い数値試算だけが居座る」ケースを防ぐもので、本題の回答が空になる件は、巨大化した無関係プロンプトが一因の可能性はあるが未確証。再発時は新しいログで別途調査する。
- KPI試算前提の項目名をクロワッサン（焼成）専用の言葉からどの商品にも使える言葉へ変更した。「1回に焼ける個数」→「1回の仕込みで作れる数量」、「1日の焼成回数」→「1日の仕込み回数」、「仕込み・焼成に割ける人員」→「仕込み・提供に割ける人員」、「1日の仕込み・焼成時間」→「1日の仕込み・提供時間」。表・AI回答中の「焼成上限」も「仕込み上限」に統一。`public/foodcourt.html`のQ&A入力欄、`public/jnm/jnl2txt.html`の店舗設定タブ、`kpi_scenario.ts`の`KPI_ASSUMPTION_LABELS`の3箇所を揃えて変更。内部のフィールド名（`bakeBatchUnits`等）・保存済みDB値は変更していないため、既存の店舗設定は引き続き有効。
- 新商品のKPI付録テーブルの「予想販売数/日」で、仕込み上限×廃棄控除に頭打ちしたシナリオは「◯個（観測◯個／仕込み上限◯個）」とセル内に観測値（丸め前の類似商品アンカー）と上限を併記する。従来は表の上に1行だけ「観測◯個→上限◯個」と書いており、保守/標準/強気の個数差が小さく見えても、それが需要差ではなく生産能力の頭打ちだと表単体では分かりにくかった。表示ロジックと`FOODCOURT_KPI_POLICY`の指示はいずれも商品名に依存しない汎用実装（`row.outlookExceedsCapacity`/`row.observedUnits`/`row.capacityUnits`）で、クロワッサン以外の今後の商品分析にも自動的に適用される。
- 【重要・AI構成の変更】新商品の想定販売数（焼成上限で頭打ち済み）を、店内で最も個数の出ている既存商品の実績（当店の実測値、業界目安ではない）と比較する「前提の妥当性チェック」を追加した。想定が既存の最多販売商品の実績以上なら過大評価の可能性として付録テーブル・AI回答の両方に明記する。反証AI④（品質管理担当）は従来「新しい施策のKPI試算は後段のサーバー確定ブロックが担当する」として試算の中身を一切見ていなかったが、この比較結果だけは受け取り、過大/過小評価の可能性を指摘する担当を新たに持つ。算術（掛け算・割り算）自体は引き続きサーバー確定計算（`kpi_scenario.ts`）の担当で、反証AIは前提の目利きだけを行う。詳細は `docs/フードコートAI分析システム_設計解説.md`（反証AI④の節）。
- 新商品のKPI見込み（予想売上/日・寄与率・上積み）は「単品のみ」と「セット込み（ドリンク・ワインの上乗せを加重平均）」の両方を付録テーブルに併記する。セット選択比率・上乗せ額（ドリンク+◯円／ワイン+◯円）は表の上の注釈で開示し、実測のセット購入率ではないことを明記する。純増ギャップも両基準で出す。v28では単品のみで計算しながら「セット込み」と説明しており、実際の値と説明が食い違っていた。
- 新商品のKGIは店舗の最終成果（現状の店舗日次売上＋純増目標）。施策のセット込み売上そのものはKPIであり店舗KGIではない。単品売上とだけ比較していたv27以前の混同を修正済み。
- 新商品のKPI見込み（予想販売数/日・寄与率・上積み）は焼成上限×廃棄控除（`sellableCapacityUnits`）で頭打ち。類似商品アンカーが他商品合算で上限を超えたら「観測◯個→上限◯個」と付録テーブルに開示する。v26では未クランプで、既存トップ商品（カレー・ビール等）の合算日販がそのまま新商品の見込みに使われ、焼成能力を大幅に超過していた。

- 流れ: 質問 → 期間 → 分析手法 →（KPI/粗利なら）売価・原価の確認 → 分析。重ね聞きは前回回答が本文。
- 売価・原価が要る分析の前に、入力欄・チャット数値・「全部お任せ」を確認する。任意で最終目標KGI。客単価や類似SKUの単価を新商品の店頭価格にしない。
- 選んだ手法の短い知識パックだけを分析前に読む。倉庫は `docs/management-warehouse/`。ベクトルRAGではない。
- KPIはKGI→ギャップ→CSF1つ。売上だけで評価しない。人時売上は労働時間があるときだけ。業界目安を当店目標にしない。
- Q&AのPDFは金茶色の分析例レイアウト。「この回答を出力」と「会話をPDF」。シナリオ表は注釈を表の上に1行、セルへ【仮定(シナリオ)】を複製しない。
- 新しい施策は実績なし前提で、今の店舗日次売上と類似商品から寄与・上積みをコード計算する。試算が動いたら末尾に表を必ず付ける。
- 正本: `docs/BUSINESS-GOAL-METRICS.md`、`docs/FOODCOURT-JOURNAL-LINK.md`、`docs/management-warehouse/README.md`。

以下の「未配備」は当時の記録。上記現行が配備状態の正本。

## 2026-09-21 新商品販売分析はジャーナル推移から見込みを出す

- 販売分析・販売戦略・見込みはKPI試算ゲートに入れる。ゼロからの創作ではなく、照合済み商品の日次個数と月次売上比で3シナリオをコード計算。
- 会話文脈に「導入」があれば「販売分析をお願い」でも起動。重ね聞きでも確定ブロックの目標・撤退を省略しない。配備済み（現行節）。

## 2026-09-21 フードコートQ&Aは前回回答への重ね聞き

- 直前のassistant回答がある同じ会話は follow-up。前回回答が本文、今回質問はその内容への質問、今回集計は裏付け。全体書き直しと「次の一手」必須化を外す。
- 「最初から」「やり直して」「新しく分析」は通常の全体分析。数値創作禁止は維持。回帰は foodcourt_kpi の journal follow-up と判定テスト。配備済み（現行節）。

## 2026-09-20 フードコートQ&Aの追加質問が対象を失う

- ブラウザは直前8件を送っていたが、商品抜粋と専門AIは今回の質問文だけを見ていた。全期間の上位商品に埋もれると、追加質問で「それ」の商品明細が消える。
- 会話テキストを商品名マッチと併売に使い、専門AI/反証にも直前会話を渡す。金額は今回の集計、対象は引き継ぐ。回帰は journal_link / foodcourt_kpi / qa_route。
- 本番反映済み: `0778268`、Edge `35516945177`、`admin-api v1215`。未認証POSTは401。保存済み回答は更新しない。

## 2026-09-20 分析は目的に応じた手法選択。KPIは改善管理時のみ

- KGI・KPI・KFIは目標と行動の枠組みであり、全分析の骨格にしない。手順は質問理解 → 使えるデータで適した方法 → 改善策が必要な場合にだけKPI。手法を毎回全部並べない。
- 売上構成比のABCは原価なしで可。人気×採算の分類と合成原価率だけ原価を要求する。導入相談は既存商品の実績・時間帯・併売を先に見る。
- 共通指示は `business_goal_metrics.ts`。品質評価も「観察なのにKPIで結論を決める」「原価不足で売上ABCを拒否する」を禁止に変更。日次/期間キャッシュv23。保存済み回答は更新しない。
- 数値創作禁止・明示試算以外のシナリオ計算・固定見出しは維持。回帰は `foodcourt_goal_metrics` / `foodcourt_kpi` / Journal統合テスト。正本は `docs/BUSINESS-GOAL-METRICS.md`。
- 本番反映済み: `972f516`、Pages `35514156846`、Edge `35514156878`。`admin-api v1212` / `ai-analyze v292`。未認証POSTは401。保存済み回答は更新しない。

## 2026-09-20 フードコートQ&Aの全期間・商品明細連携

- `/foodcourt/ask` は認可後、`foodcourt_sales_context.ts` で全保存範囲を解決しJournalと共通の `fetchUnifiedSalesSummary` を取得。KPIも同じ範囲・キャッシュを使用し、比較表の日数だけに戻さない。
- `foodcourt_journal_detail.ts` はPOSと共有Journalの既存マージ/日計照合を利用し、商品・時間帯・併売をサーバー集計。原本伝票番号やテーブル番号はAIへ渡さない。時間帯は会計時刻で、注文/来店時刻とは異なる。
- 他店比較と自店売上は別の出典/税区分。欠測・除外・商品抜粋を明示。通常相談は数値を仮置きせず、明示KPI試算のみ観測会計分布による時間別配分案を3シナリオで追加。
- 回帰: `foodcourt_journal_link.test.ts`、実ルート/プロンプト接続テスト。POSのTypeScriptパラメータプロパティを読むためNodeテストは `--experimental-transform-types` を使用。詳細/上限/再質問手順は `docs/FOODCOURT-JOURNAL-LINK.md`。DB・認可変更なし。保存済み回答は更新しない。

## 2026-09-20 フードコートQ&AのEnter送信を停止

- `public/foodcourt.html` のQ&A欄を`textarea`へ変更。Enterは改行、日本語入力中はブラウザ標準の変換確定として動作し、Q&A入力の`keydown`では`askQuestion()`を呼ばない。
- AI解析の開始経路は「質問する」ボタンと明示的な候補選択に限定。ボタンには`type="button"`を指定し、フォーム送信への暗黙依存も避けた。
- 回帰は `tests/foodcourt_qa_input.test.mjs`。Q&A期間対話・KPI・PDF出力テストと合わせて確認する。画面文言は操作マニュアルへ反映済み。

## 2026-09-20 フードコートPDF白紙化

- `openReportWindow` は全ブラウザーで `showReportOverlay` → 接続済みsrcdoc iframe。SafariではBlob別タブ/空タブdocument.writeの保存が白紙となるため戻さない。60秒後revoke撤去だけでは修正にならない。
- Safari/Chromeで合成長文の実PDF保存を確認。全出力入口、エスケープ、表示/置換/閉じる、本文フォールバックの回帰は `tests/foodcourt_pdf_export.test.mjs`。検証用実店舗データやPDF原本はコミットしない。
- 最新画面で保存済み分析から再出力。AI/DBの再実行・移行なし。配備確認は対応PR/Pages Actions。見えるプレビューだけでPDF保存成功と判断しない。

## 2026-09-20 分析整合性監査（先行v21への追補）

- 本番反映済み（2026-09-20）: PR #245 / `57c5f8a`、Edge `35504384002`・Pages `35504384026` 成功。`admin-api v1207` / `ai-analyze v290` の主要分析ソースと公開3ファイルが修正版に一致、未認証POSTは401。配備確認と実AI回答品質の確認を混同しない。
- 正本は `docs/ANALYSIS-INTEGRITY-AUDIT.md`。KPI pack v2: breakEven/縮小個数は不成立時null、checkUpliftYenはproductSpendPerPurchasingCheckYenへ変更。店舗純増と呼ばない。
- 実績は同日対応・重複なしの観測値、月日数は全暦日観測月の売上発生日数で代替。部分月を営業日数にしない。廃棄後能力と整数配分/円丸めを保持する。
- 通常提案・達成状況確認では試算しない。型/範囲外を入力値に丸め込まない。評価用確定ブロックは `evaluationProtectedPrefixLength` で3シナリオを保護。FC日次/期間v22。
- 既存回答は自動変更しない。実AI文章・店舗全体の採算は別検証。認可・DB/URLは変更なし。

## 2026-09-20 KGI/KPI/KFIの分析モデル

- KFIは利用者指定により現場行動。財務指標へ変更しない。定義・数値境界・出力は `business_goal_metrics.ts` と `docs/BUSINESS-GOAL-METRICS.md` を正本にする。指標名だけで試算起動しない。
- 共通ルールはFC統合/品質評価、Journalサーバー固定規則へ接続。固定7/5見出しは増やさず、試算器の計算式・既定値・認可/入力取得は変更しない。日次/期間v21、保存済みQ&A/週次/Journal履歴は自動変更しない。
- 回帰は `foodcourt_goal_metrics` / `foodcourt_kpi` / `kpi_scenario` / `journal_store_context_integration`。外部AIモックであり、実AI回答品質の検証と混同しない。

## 2026-09-21 新しい施策の上積み推測

- 新しい施策・新商品に施策実績は無い。`buildFoodCourtInitiativeUplift` が今の店舗日次売上【実績】を分母に、類似商品見込みから寄与率と上積みを出す。上積み率は保守0.3／標準0.55／強気0.85の仮定。
- `isKpiScenarioRequest` に施策の貢献・上積み・分析を追加。配備済み（現行節）。

## 2026-09-21 フードコートQ&Aの分析手法選択

- 期間確定のあと、質問内容から候補にした分析手法をチップで選ぶ。選んだ角度だけを専門AI/統合AIの本題にする。重ね聞きは前回の手法を引き継ぎ、「最初から」で選び直す。
- 粗利・目標を選ぶと `prepareFoodCourtKpiScenario({ force: true })`。原価未登録でも【仮定(シナリオ)】の推測値で目標を出す。実績だけ/試算不要なら起動しない。
- 回帰は `foodcourt_qa_planner.test.mjs` / `foodcourt_qa_route.test.mjs` / `foodcourt_kpi.test.ts`。配備済み（現行節）。

## 2026-09-20 Q&Aの入力参照と試算許可の分離

- `buildFoodCourtKpiInputs` は今回入力を試算の有無によらず統合AI・評価・数値監査へ渡す。これを `isKpiScenarioRequest` の早期returnの後ろへ戻さない。入力は仮定であって実績ではない。
- 導入相談＋今回入力は `kpi_use` 対話で試算同意を確認。同意時は元の相談を保持した明示依頼へ変換し、分析のみでは目標数値を生成しない。新しい実績照会へ試算同意を自動継承しない。回答末尾と `source_ref.kpi_inputs` に数値・出所を残す。

## 2026-09-20 フードコートQ&Aの期間対話・KPI試算

- PR #240のJournal限定を拡張。通常Q&Aでは引き続きAIの数値創作は禁止し、明示的試算依頼のみ認可済み店舗の保存前提・統一売上＋画面入力で `kpi_scenario.ts` を使う。質問自由文・過去回答の数字を前提へ昇格しない。詳細は `docs/JOURNAL-AI-CHAT-RULES.md` §10、ヘルプFCT-02。
- `public/foodcourt-qa-planner.js` が期間未指定・KPI前提不足を対話確認。確認文を分析質問へ置換しない。`period_mode/requested_ranges` をサーバー再検証し、売上日（報告日−1日）で抽出。履歴へ確定期間を残し、異なる期間の実績を合算しない。
- 範囲比較は間の未指定月を除外。保存済み全期間は比較レポート500件・日別詳細45日上限。KPI店舗前提・売上取得失敗は503で停止。試算ブロックは統合・監査・評価だけに渡す。回帰は `foodcourt_kpi.test.ts` / `foodcourt_qa_planner.test.mjs` / `foodcourt_qa_route.test.mjs`。

## 2026-09-20 KPI試算の数値境界

- 通常分析ではAIによる数値創作を禁止。例外は明示的なKPI目標設定・試算依頼時の `kpi_scenario.ts` による確定計算だけ。保守／標準／強気と【仮定(入力)】【仮定(シナリオ)】を実績から分離する。
- ブラウザーの `wantsKpiTargets` とサーバーの `isKpiScenarioRequest` は同じ判定。指標名だけ・過去実績・用語説明は対象外。両者の一致と実ハンドラーの二重条件を回帰テストで固定した。
- フードコートの施策書式・統合AIに包括的な試算許可を戻さない。正本は `docs/JOURNAL-AI-CHAT-RULES.md` §10。PR #240 の配備状態はActionsで確認する。

## 2026-09-12 小口レシートの割引符号修正

- 小口経費解析で、レシートの割引／値引行を数字抽出時に正数化していたため、通常明細として税・出金額へ加算される不具合を修正した。
- `petty_cash_flow.ts` で符号保持＋割引語による負数正規化、`receipt_prompt.ts` で符号付き出力規約、`admin-api/index.ts` と `public/petty_cash.html` で負の割引明細の保存・表示・計算を追加。
- 回帰テストは匿名化した同型データで、割引後の明細合計・税・出金額が一致することを確認。保存済みの誤登録データは自動訂正せず、管理画面での確認・訂正が必要。

## 2026-09-11 3アプリ連携監査

- 正本: `docs/THREE-APP-DATA-INTEGRATION-AUDIT.md`。現行3アプリは同一hocbn。SQLiteは別の旧Express用途であり、移行・削除しない。
- 保存後同期失敗は`ok:false,saved:true,code:journal_sales_sync_failed`。設定取得エラーをOFFにしない。再保存/同一原本再取込で再試行。0円補完migrationは既存日次行を更新しない。
- Journalは共通JSを一度だけ読み、期限切れ一覧・詳細を失敗時に返さず、updated_at/画面復帰/AI検索で再確認する。
- 利用者が送信先OpenAI／Anthropicと対象を明示承認済み。`journal_store_context.ts`をai-analyzeの認可後へ接続。毎回同じ店舗を8秒以内に取得し、期間内カレンダー・共有メモ・ワイン換算をprivacy処理後に既存統合AIへ付与。検索引数・個人メモ・他店・設定API allowlistは拡張しない。共有情報/統一売上の失敗時はUIも安全停止。
- 回帰はthree_app_integration、zero_journal_backfill、journal_sales_sync_runtime。実運用値は公開fixtureに含めない。配備完了の根拠は対応PR/Pages/Edge履歴。

## 2026-09-11 LINE予約リンクのM-talk統一（先のM-talk内変換への追補）

- 利用者承認済み。共通URLビルダーは `chat.html?calendar=reservations&store_key=...&month=...`。Gmail/当日予約/「予約確認」は予約用管理トークンを発行しない。
- `startSession` はルーム取得成功後に `openRequestedReservationCalendar`。本人のcan_view付き店舗固定ルームだけを一意に選び、APIの既存認可を使う。URLの店舗キーは資格ではない。読み込み失敗や曖昧な店舗を別ルームで補わない。
- `reservation.html` は旧LINEマーカー付きURLから旧lt等を破棄してM-talkへ。通常の管理予約表は維持。DBや旧通知は書き換えない。
- 回帰: reservation_calendar_link_command / chat_file_links / chat_web_push。PWA v65。正本は `docs/RESERVATION-GMAIL-GUIDE.md`、本番反映は対応PRとPages/Edgeの記録で確認。

## 2026-09-11 M-talk予約カードのリンク先

- `public/chat/rooms.js` の `resolveMtalkCardScheduleLink` が旧 `reservation.html` をメッセージの所属ルームの `mtalk_schedule.html` 予約タブへ変換する。描画時の変換なので過去カードも対象。DBやLINE用リンク生成を変更しない。
- 自アプリのorigin/pathだけを受け、対象月以外のLINEパラメータを破棄する。M-talk予定リンクは明示ルーム/予定タブを維持。閲覧can_view、変更はAPIのcan_manageを維持。
- 回帰テストは `tests/chat_file_links.test.mjs`、手順は `docs/CHAT-TALK-GUIDE.md`。配備状態は対応PR/Pagesの記録を確認。

## 2026-09-11 利用状況

- 正本: [USAGE-METRICS.md](./docs/USAGE-METRICS.md)。migration `20260911120000_usage_accuracy.sql`。配信ログ≠LINE利用枠。固定200残量計算へ戻さない。
- `get_usage_monthly`はSQL一括集計、成功未確認の送信予約記録を明示。M-talk専用を除外。公式quotaは管理者の手動取得のみ、60秒キャッシュ、秘密非露出。未取得/失敗を0にしない。
- 容量はpublic全実体を計上。他機能のpublic表も含むので「LINE Reportだけの容量」と呼ばない。本番状態はPR/Actionsを参照。

## 2026-09-11 統一売上・差異通知

- 2026-09-11に利用者が公開GitHub/本番配備と既存OpenAI/Anthropic/Groqへの統一集計連携を承認。[PR #230](https://github.com/MARUGO-s/line_report/pull/230)を統合しEdge配備成功。既存1,014行の金額・更新日時不変とRPC権限を本番確認。追補 `20260911110000` は予測ビューの部分欠損税額/税抜を未確認扱いへ統一。作業ブランチ `codex/unified-sales-reconciliation-20260911`。最新本番状態はPR/Actionsで確認。

- 現行仕様: [UNIFIED-SALES-SOURCE-POLICY.md](./docs/UNIFIED-SALES-SOURCE-POLICY.md)。日別修正→ジャーナル→レシートの項目別採用。JSON出所を独立保持し、書込みはロック付き `write_daily_sales_source`。直接日別upsertへ戻さない。
- 定型報告/画面/シート/新規AIは共通集計、原本・保存済みAI/PDFは区別。AIの店舗・期間はサーバー検証し、原本内訳を修正額へ按分しない。提供元とモデルは既存のまま。
- 過去復旧用 `backfill-marugos-journal-sales-20260911.sql` は新RPC前の手順。手修正を壊すため再実行しない。

## 2026-09-11 Journal → 売上分析の連携

- PR #228を本番反映済み。MARUGO SのONと過去分反映を確定し、日次/月次の原本不一致0・再実行不変・他店データ/設定不変・Safariの4月集計を確認した。表示追補では、レシート0件のJournal日次も曜日・天候グラフへ含める。未入力の0円と明示実績を混同しない。

- 同期は `journal_sales_sync.ts`。大容量レポートの `posJournalDays` 日計を優先し、`sales` と二重加算しない。欠損を0円へ変換せず、不正・矛盾した日計では同期前に拒否する。
- `store_operation_profiles` はJournal側の小文字キー。日次・月次売上表は正式キー（MARUGO Sは `marugoS`）。両者を混同しない。他店は明示ON以外に広げない。
- MARUGO Sの過去分取り込みはユーザー承認済み。当時の固定範囲復旧記録（現行では再使用不可）: `scripts/backfill-marugos-journal-sales-20260911.sql`。生データのバックアップは実チェックアウトの `.local/backups/restore-work/` のみ。GitやGraphifyへ入れない。
- 税抜月別集計も同日のJournal値へ置換。ジャーナルの無い日のレシートは保持する。ONだけで過去全履歴が自動補完されると案内しない。詳細は `docs/JOURNAL-REPORT-FEATURES.md` §5.3。

## 2026-09-10 フードコートAIの安定化

- 現行モデル・設定・検証の正本: [FOODCOURT-AI-RELIABILITY.md](./docs/FOODCOURT-AI-RELIABILITY.md)。反証Gemini、評価Groq、画像Gemini→Azure。統合OpenAIは維持。
- Claude HTTP 400の反復は確認したが、課金・設定などの詳細原因は未確定。画像の過去全滅も旧ログから詳細は復元できない。ゼロ障害や長期精度改善を保証しない。
- 新設定は `FOODCOURT_CRITIC_PROVIDER` / `FOODCOURT_EVALUATOR_PROVIDER` / `FOODCOURT_TENANT_GEMINI_MODEL`。旧 `FOODCOURT_LOOP_EVALUATOR_PROVIDER` を復活させない。通常レシート・Journalのモデルは別。
- 後続段階の時間確保、同じ期限内の一時HTTP再試行1回、本文受信の期限、表／非表・途中切れ・MIME・5軸JSON検査を追加。履歴の自動確認済み化や削除は禁止。

## 2026-09-10 数値予測の本番反映と文書整合

- 現行正本: [事前予測台帳・5方式・評価](./docs/FOODCOURT-FORECAST-AUDIT.md)。[PR #225](https://github.com/MARUGO-s/line_report/pull/225) はマージ済み。main `f9b3a809620ed12e9914e8f4691fb0162e43749d` のEdge/Pages反映を確認済み。
- 毎朝05:00 JSTに5方式×15日を発行し、当初予測と入力を固定する。本番WAPE/MAE・偏り・母数と参考再計算を分離。方式切替は月曜・共通21日以上・客数/売上のMAEとも5%を超える改善・前後半改善・28日冷却。
- 本番の初回1発行/75予測、二重実行の不変性、認証拒否、RLS/RPC権限、ログイン済みUIを確認した。夜間の初回は採点対象外。残る運用は朝の事前予測と確定実績の蓄積であり、デプロイ未完了ではない。
- README、学習構造、モデル解説、ループ・設計資料を現行へ更新。旧数式は [旧方式履歴](./docs/フードコート来客予測モデル_旧方式履歴.md) へ分離。歴史的な数値を現在値と読まない。
- 生成AIの回答合格点・RAG・`manual_only` は数値予測と別系統。Journalの `sales_forecasts` も別機能。未検証の「最高精度」や台風の因果を断定しない。

以下の過去項目は各日付時点の記録。数値予測に関して矛盾する場合は上記の現行正本を優先する。

## 2026-09-02 M-talkメニュー画像の解析・確認登録

- 店舗にひも付くM-talkルームへ画像をドロップすると、既存の1回目の画像AI判定で`receipt / reservation / menu / general`を分類する。メニュー時はJournal資料画面と同じ「全店共通＋メニュー共通＋認証済み店舗専用」プロンプトブロックと、同じメニュー正規化・品質検査を使う。商品・価格が不足するメニューだけ同じGeminiで1回再確認し、非メニュー画像へ追加の外部AI送信は行わない。
- 結果は店舗BotのカードとしてM-talkへ返し、価格付き商品数、商品一覧、判読注意を表示する。利用者が「この内容で資料へ登録」または「今回は登録しない」を押すまで`store_knowledge_documents`へ保存しない。
- 登録操作はカード文字列を通常投稿として扱わず、M-talk JWTを付けた`POST /chat-menu-knowledge-decision`へ送る。APIは画像の投稿者本人、送信権限、ルームと店舗の結び付き、下書きID・期限・状態を再検査する。ブラウザから資料テーブルやStorageへ直接書かせない。
- 登録時だけ元画像を正しいMIME・拡張子のまま非公開`store-knowledge`へ複製し、SHA-256重複確認後に既存`saveStoreKnowledge`を通して本文・タグ・RAGチャンクを保存する。M-talk入力時のHEIC/HEIFは既存の画像送信処理でJPEGへ変換済み。見送り時も元画像はM-talkの非公開メディアへ残る。
- 下書きの正本は`chat_menu_knowledge_drafts`。同一画像メッセージにつき1件、7日で期限切れ、RLSとGRANTはservice-roleだけ。カードは解決後にボタンを除去し、二重クリックもクライアント・DB状態遷移の両方で防ぐ。

## 2026-09-02 メニュー画像の構造化抽出と品質ゲート

- プロンプトは「全店共通資料規約＋全店共通メニュー規約＋店舗専用規約＋共通JSON Schema」の独立ブロックで組み立てる。小口レシートの共通コア＋仕入先／形式別ブロック＋店舗固有追記と同じ加算式設計で、店舗固有修正を共通規約へ混ぜない。
- MARUGO S専用規約は認証済み店舗キー`marugos`だけに適用し、ワイン区分、生産者・銘柄・品種、Glass／Decanter／Bottle価格、容量をセル単位で対応付ける。他店舗は共通ブロックだけを使う。
- `admin-api /pos-journals/knowledge/analyze-image` はメニュー画像を概要だけにせず、`menu_items`の区分・商品名・価格・説明と全文文字起こしを返す。RAGへ保存する本文は価格付き商品一覧を先頭に置く。
- 画像メニューで構造化商品または価格が無いときは、同じ全体deadline内で1回再解析する。再解析後も不足なら`needs_review`を返し、Web側は価格を追記するまで確定・保存を拒否する。
- 価格や文字が読めない場合は推測で埋めない。`extraction_notes`と「判読不可」で利用者確認へ回す。
- 新しい正規化・品質判定の正本は`supabase/functions/_shared/knowledge_menu_extract.ts`。HEIC/HEIFも資料画面の選択対象。
- ブロック設計・追加手順の正本は[docs/JOURNAL-KNOWLEDGE-MENU-PROMPT-BLOCKS.md](./docs/JOURNAL-KNOWLEDGE-MENU-PROMPT-BLOCKS.md)。実装commitは`747dda9`、本番`admin-api` v1166。

## 2026-09-01 フードコートブーストの加算統合・ワイン復旧

- ブースト時も `GET /foodcourt/journal-brief` を外さない。これは別レポートとして残すものではなく、通常分析で使う会場・イベント・コート内比較の基準情報である。
- 最終 `integrate_foodcourt` は、基準brief、Journal確定分析、フードコート専門分析を単純併記せず、結論・確定売上・会場／競合／イベント・ワイン／商品・施策へ織り込んだ1本の完成分析にする。
- `wineVolumeAnalysis` は対象期間の全商品明細から表示上限の前に算出し、compact salesDataと最終統合payloadへ構造化して渡す。画面で別レポートを開いていても、質問で検索した期間の値を優先する。
- フードコート深掘りは `expected_day_count` / `covered_day_count` / `missing_dates` / 税抜基準を返す。期間不足や税込・税抜差で売上合計が違っても、同期間のイベント・競合・順位・客層の根拠まで捨てない。
- イベント全件数と最大36件の詳細一覧は別フィールド。詳細配列長を期間内イベント総数として表示しない。

## 2026-09-01 マルゴエスAIチャットの任意フードコート深掘り

- 通常のマルゴエスAI分析／チャットは、既存 `GET /foodcourt/journal-brief` の軽量な東京ドーム・コート内順位背景を維持する。
- Web版AIチャットで会場・競合要因が有効な質問だけ、「現在のAI分析でもかなり踏まえている」と説明してから、さらにブーストするかを1回確認する。追加時間・API料金増加・失敗／再試行分の課金可能性を同意前に表示する。他店・M-talk・単純照会は対象外。
- 同意時はJournal分析と専用 `POST /foodcourt/journal-deep-analysis` を並列開始し、両方成功時だけ `ai-analyze action=integrate_foodcourt` を別呼出しする。Journal確定集計が数値の正本。
- dedicated routeは `marugos` とJournal店舗スコープに限定し、通常 `/foodcourt/ask` を開放しない。会話履歴を使わず `foodcourt_qa_history` に保存しない。
- 部分失敗は成功結果を捨てない。専門側失敗はJournal、統合失敗は未統合2本＋警告、Journal側失敗は専門結果だけを完成分析にせずローカル確定集計へフォールバックする。
- 詳細は [docs/HANDOFF-2026-09-01-JOURNAL-FOODCOURT-CLASSIFICATION.md](./docs/HANDOFF-2026-09-01-JOURNAL-FOODCOURT-CLASSIFICATION.md) の3.5。

## 2026-09-01 Journal分類拡張とマルゴエスAIのフードコート要約

- 正本の続き: [docs/HANDOFF-2026-09-01-JOURNAL-FOODCOURT-CLASSIFICATION.md](./docs/HANDOFF-2026-09-01-JOURNAL-FOODCOURT-CLASSIFICATION.md)
- 分類UI改善（移動済みを隠す、1件戻す、大分類確定、中身閲覧、未分類へ戻す、チャージ上書き禁止、赤／白デキャンタml）はすでに `main`（`70950dc`〜`8a034f3`）。
- この続きで、ロゼ／オレンジデキャンタ、ハイボール→アルコール／有名カクテル→カクテルの名前自動分類、マルゴエス専用 `GET /foodcourt/journal-brief` を Journal AI へ要約注入した。
- 追記: ワインmlはグラス赤／ボトル赤など細分類も数える。大分類「飲料」のままの銘柄は0点のまま。分類済みでも「ワイン判断不可」と出たら、細分類まで入っているか確認する。
- **禁止:** `foodcourt.html` 全件・期間サマリーGroq再生成を Journal に載せない。コート売上をジャーナル正本にしない。他店へドーム要因を付けない。ハイボール判定でカタカナ `ー` を消さない。
- 作業コピーは Dropbox の `line_report-main`。Codex の `line-report-mtalk-release` ではない。

## 2026-08-28 CAVACAVA実LZHと店舗コード1020

- 実LZH`101520260605221707610001.lzh`を共通パーサーで解析し、本番の同一SHA-256原本ID 162と照合した。営業日2026-06-05、総売上70,400円、2組・6名・2会計が一致する。
- 本番には旧コード`1020`のCAVACAVA原本が35件あり、全件`bistrocavacava`、ファイル名・Storage原本・SHA-256も整合する。2025年2月／11月のKIOXIA再アップロード待ち35行という既存記録に該当する。
- `20260910020000_pos_journal_store_code_1020.sql`と`POS_JOURNAL_STORE_CODE_MAP`で、1020をBistro CAVACAVAへ追加する。別店舗へ誤登録済みならmigrationは上書きせず失敗する。
- 10分限定のCAVACAVA店舗セッションでStorage原本を読み、35/35件の再解析に成功。2025-02は13件・940,010円・42会計、2025-11は22件・1,383,300円・72会計。セッションは削除済み（残存0）。
- `npm run test:ci`、`npm run check`、POS関連76件、PC／390px実画面、Graphify／knowledge（SQL coverage 287/287）は成功済み。
- PR #215の本番反映後に35原本のファイル名・容量・SHA-256を再照合し、既存プレースホルダへ修復済み。新規0・重複0・失敗0、保存レポート4件と過去売上日次／月次を同じ確定額で更新し、一時セッションも残存0件。
- 2025-11-12は正常解析済みの売上0円・会計0件。今後これを未解析と誤認しないよう、パーサー出力に`parsed_complete=true`を付け、`20260910030000_pos_journal_zero_sales_complete_marker.sql`は検証済みファイル名・SHA-256・全ゼロ集計が一致する当該行だけを補正する。

## 2026-08-28 M-talk専用の委任管理者

- 優先度4「M-talk専用管理者」を実装した。本部は`public/chat-admin.html`から、M-talk全体／選択店舗／選択ルームと、8つの操作能力を組み合わせて最小権限の管理リンクを発行できる。初期値は閲覧だけ、有効期限は必須（画面初期値30日）。
- 委任セッションは`scope=mtalk_admin`に固定し、`/chat-admin/*`以外の売上・予約・資料・ファイル・店舗設定APIを入口で403にする。従来の店舗・ルーム・cronセッションからM-talk管理APIへ入る逆方向の横展開も拒否する。
- 表示データは許可ルーム・所属ユーザー・店舗Bot・監査ログへ絞ってからJSON化する。投稿本文、添付パス、署名URLは委任管理レスポンスへ含めない。
- 書込みはAPIの能力確認だけで終わらせず、service-role専用`chat_admin_delegated_execute`が委任行を`FOR SHARE`でロックし、有効性・対象範囲の再確認と既存管理RPCの実行を同一DBトランザクションで行う。停止完了後に古い判定の変更が滑り込まない。
- 管理範囲・能力・期限の変更、停止・再開はDBトリガで`session_version`を進める。停止前のログインリンク／セッションは再開しても復活せず、新しいリンクが必要。復元不能なルーム完全削除は本部だけ。
- ローカル実DBの攻撃テストは、許可店舗の更新成功、他店舗・期限切れ・停止済み・一般`authenticated`ロール・完全削除の拒否、監査範囲、世代更新を確認して全成功。`npm run test:chat`はDeno 63/63・Node 137/137、`npm run check`成功。`admin-api`の既存型エラー内訳は基準ブランチと完全一致し、新規増加なし。
- 正本は`docs/CHAT-ADMIN-PERMISSIONS.md`。DB攻撃テストは`tests/chat_admin_delegation_security.sql`。

## 2026-08-27 chat.html分割・M-talk最小権限化

- `public/chat.html`は約10,600行の単一ファイルから、画面構造497行＋`public/chat/`のCSS・11責務別JSへ分割した。読込順と`chat-sw.js`の`CHAT_SHELL`はセットで保つ。
- フロントの権限判定は`public/chat/permissions.js`へ集約したが、正本の強制はDBのRLS・RPC・Storage policy。UIの非表示だけを認可に使わない。
- `20260909010000_chat_least_privilege_cleanup.sql`でanonの`chat_*` GRANT、トリガ専用関数の公開EXECUTE、停止ユーザーのKeep・個人メモ経路を追加で閉じる。`20260909020000_chat_keep_private_active_policy_helper.sql`で、Keep・個人メモのRLSをauthenticatedから実行可能な本人固定ゲート`chat_is_registered()`へ接続する。
- `20260909030000_revoke_authenticated_internal_rpcs.sql`で、M-talk JWTからチャット外のAI使用量・予約再集計・cron／trigger内部関数へ到達する経路を閉じ、service_role/postgresだけを残す。
- `20260909040000_lock_public_write_policies.sql`で、無条件ALLだった週次経営レポートと試合結果のRLSを修正する。週次経営レポートは内部専用、試合結果は公開SELECTのみで、書込みはservice_role専用。
- `20260909050000_harden_security_advisor_boundaries.sql`で、公開SELECT可能だった`foodcourt_daily_features`をsecurity_invoker＋service_role専用へ変更し、予約番号抽出・PV cron関数の`search_path`とEXECUTEも内部ロールへ限定する。
- `20260909060000_revoke_authenticated_chat_internal_helpers.sql`で、画面・RLSから直接使わない内部helper 9件をauthenticatedから剥がした。`20260909070000_self_scope_admin_notice_gate.sql`で、管理者通知の可視性判定を本人またはservice-roleへ固定した。
- 本番Advisorのauthenticated向けSECURITY DEFINERは42件から33件。残りは画面用20 RPC＋RLS/Storage用13 gateに全件分類済みで、anon/public実行可0件・固定`search_path`漏れ0件。架空非メンバー、別ルーム、transaction内停止ユーザー、管理者なりすましをDBで再検証済み。
- 静的テストが実装全体を読めるよう`tests/helpers/chat-page-source.mjs`を追加。`npm run test:chat`はDeno 57/57・Node 132/132（最終権限監査テストを含む）。

## Project

- Production: `https://marugo-s.github.io/line_report/`
- Repository: `MARUGO-s/line_report`, branch `main`
- Working copy: `/Users/yoshito/Library/CloudStorage/Dropbox/web/line_report-main`
- Supabase production project: `hocbnifuactbvmyjraxy`
- Main surfaces: static GitHub Pages, `admin-api`, store-scoped `line-webhook`, cron Functions, Postgres/RLS, private `line-media` Storage.

## 引き継ぎメモ（2026-08-24 時点、複数セッション分を統合・更新済み）

**この節を最初に読むこと。** 前々セッションが利用上限で中断し、その後別セッションが
15コミット分の機能追加を行い、今のセッションがドキュメント整合を取った。

### 本番反映済み（確認済み）

| PR | コミット | 内容 |
| --- | --- | --- |
| [#161](https://github.com/MARUGO-s/line_report/pull/161) | `52d5312` | 権限テンプレート一括適用／ユーザー別アクセス一覧／監査ログ復元 |
| [#162](https://github.com/MARUGO-s/line_report/pull/162) | `07d3fae` | `chat_admin_normalize_member_permissions` の search_path 固定＋反映記録 |
| [#163](https://github.com/MARUGO-s/line_report/pull/163) | — | `docs/M-TALK-COMPLETE-GUIDE.md`（M-talk統合ガイド）追加。**マージ済み** |

その後、別セッションが以下を追加・本番反映済み（migration `20260825030000`〜`20260826040000`）:

- 感情イラストの予約配信・cronディスパッチ統合
- メッセージ単位のサイレント送信（`chat_messages.is_silent`、通知🔔/🔕トグル）
- 検索ランチャー（投稿・通知を発生させないダイアログ直接起動）
- カレンダー予定リマインダーの複数スロット化（最大5件・前日/当日）

検証済み: migration ドリフト0（リポジトリとDBが7件で一致）、Supabase Advisors 210件で
前回セッション終了時から増減なし、`npm run test:chat` 77/77、`npm run check` 成功。

### 今回のセッションで直したこと

前セッションが機能を追加した際、**運用ログ（PROJECT_PROGRESS.md・店舗運用修正記録.md）は
更新したが、機能仕様書2つの更新が漏れていた。** 以下を追随させた。

- `docs/CHAT-TALK-GUIDE.md`（正本）: サイレント送信の新セクション、検索ランチャーの説明、
  予定リマインダーの複数スロット化を反映。
- `docs/M-TALK-COMPLETE-GUIDE.md`（統合版）: 同じ3点を同期。

**この文書自体の記述も是正**: このメモが「#163未マージ」と誤って書いたままになっていたため
更新した（実際は前々セッション終了直後にマージ済みだった）。

### 未着手（ユーザーが依頼済み・繰り越し）

1. **店舗スタッフ向けの共有Webページ** — **実装済み（2026-08-27）**。
   `public/mtalk-help.html`（本番 `/mtalk-help.html`）。使い方だけ。
   テーブル名・管理APIパス・内部構造は載せない。`chat.html` のログイン画面と
   アカウントメニュー「使い方」から開ける。

### 未実施の検証（重要・繰り越し）

- **本番 dry_run の通し実行** — **ユーザー実施済み（2026-08-27）**。
  `chat-admin.html` でルームを選び「変更内容を確認」（`dry_run:true`）を押した。
  管理トークン → admin-api → RPC の配列渡し（`group_ids` / `user_ids`）は本番で通った。

### 次に勧める実装

**検索ジャンプ中の新着穴** — **実装済み（2026-08-27）**。
途中へジャンプ中に新着が来たら `fillLatestGap()` が間を読み足す。見ていた位置は維持。

**一覧の参加ボタン** — **実装済み（2026-08-27）**。
「招待で参加」に改称し、招待リンクを貼ると `chat_join_by_invite` で入る。
グループIDでの無断参加はしない。

複数ルームへの一括適用UIは実装済み（2026-08-27）。

ロードマップ7（実効権限チェック）はアクセス一覧で実質達成済み。
8・9は現在の規模（有効ルーム26・参加行57、2026-08-24時点）では時期尚早。
4・6・7は実装済み。5・8・9・10は今後の判断対象。

### 教訓（次のセッションへ）

機能追加のたびに、運用ログ（PROJECT_PROGRESS.md・店舗運用修正記録.md）と
**機能仕様書（CHAT-TALK-GUIDE.md・必要なら統合ガイド）の両方**を更新する。
片方だけ更新して終わると、次のセッションが仕様書だけを見て古い情報のまま作業する。

### 注意

- migration `20260825*` はファイル名の日付が実施日（2026-08-24 JST）より1日進んでいる。
  適用済みのため改名しない。
- ローカルのプレビューサーバー（ポート8765）が起動したままの可能性がある。
  `lsof -ti tcp:8765 | xargs kill` で停止する。

---

## Active handoff — M-talk管理画面の次期改善（2026-08-24 / 2026-08-24更新）

### 次のAIが最初に知ること

- ユーザーは、実装済みのM-talk専用管理画面を土台に、追加すると便利な管理機能を次のAIへ引き継ぎたい。
- 2026-08-24時点の管理・権限機能は本番反映済み。
- **推奨3点セット（権限テンプレート／ユーザー別アクセス一覧／監査ログ復元）は本番反映済み（2026-08-24）。**
  詳細は下の「2026-08-24 実装・反映」を読む。優先度4のM-talk専用管理者、6の承認制、7の実効権限表示も実装済み。
- 作業対象は必ず `/Users/yoshito/Library/CloudStorage/Dropbox/web/line_report-main`。古いアーカイブ側を編集しない。
- 引き継ぎ開始コミットは `eef3c09`（`feat(chat): add M-talk admin permissions`）。このコミットは`main`へpush済み。
- 管理画面: `https://marugo-s.github.io/line_report/chat-admin.html`
- 詳細設計の正本: `docs/CHAT-ADMIN-PERMISSIONS.md`

### 現在、本番で利用できる機能

- ユーザー単位のM-talk利用停止、期限付き停止、理由表示、復元。
- M-talk全体の`1対1開始 / ルーム作成 / ユーザー一覧表示`権限。
- 1対1・通常ルームの参加者単位の`閲覧 / 送信 / 招待 / 管理`権限。
- 「M-talkから削除」による論理削除。過去発言、ルーム、Supabase Auth、LINE Reportの他画面は保持する。
- Bot保護、1対1の2人固定、管理操作の監査ログ。
- RLS、RPC、Storage、Realtime、検索、既読・未読、Web Push、予約送信まで同じ権限を強制。
- 管理者同士の同時更新は、ユーザー全体権限で`updated_at`競合を検出しHTTP 409、ルーム権限はDB行ロック後の部分更新で保護。

### おすすめ機能の優先順位

| 優先 | 機能 | 目的 |
| --- | --- | --- |
| 1 | 権限テンプレート・一括設定 | **本番反映済み（2026-08-24）** |
| 2 | ユーザー別アクセス一覧 | **本番反映済み（2026-08-24）** |
| 3 | 監査ログから元に戻す | **本番反映済み（2026-08-24）** |
| 4 | M-talk専用管理者 | **実装済み（2026-08-28）。M-talk全体／店舗／ルーム＋操作能力を最小付与** |
| 5 | 期限付きルーム権限 | 指定日時まで閲覧のみ／送信停止などを設定し、DB判定で自動解除する |
| 6 | 新規ユーザー承認制 | **実装済み（2026-08-27）。許可後は閲覧のみ** |
| 7 | 実効権限チェック | **実装済み。全体停止、削除、期限、ルーム権限の拒否理由を表示** |
| 8 | 利用状況・休眠ユーザー | 最終利用日、参加ルーム数、Push登録状態を本文なしで表示する |
| 9 | 通報・モデレーション | 投稿の通報、管理者による論理非表示、理由記録、復元を行う |
| 10 | 権限変更通知 | 停止・閲覧専用等の理由と期限を対象ユーザーへ通知する |

### 2026-08-24 実装・本番反映

推奨3点セットを1つの改善単位として実装し、本番へ反映済み。
PR [#161](https://github.com/MARUGO-s/line_report/pull/161)、コミット `52d5312`。

追加・変更したもの:

- `supabase/migrations/20260825010000_chat_admin_templates_access_revert.sql`（新規）
  - `chat_admin_normalize_member_permissions`: ルーム4権限の正規化を1か所へ集約。既存の
    `chat_admin_update_member_permissions` もこの関数を通すよう `create or replace` した（署名は不変）。
  - `chat_permission_templates`: 組込3件（`viewer` / `member` / `room_admin`）。service_role専用。
  - `chat_admin_apply_room_template`: 一括適用。`dry_run`はプレビュー専用、上限100件、
    Botと論理削除済みユーザーはスキップ、書き込みは既存の単体更新RPCへ委譲。
  - `chat_admin_user_effective_access`: 実効アクセスと拒否理由コード、ページネーション。
  - `chat_admin_audit_log.source_audit_id` と `chat_admin_revert_audit`: ホワイトリスト＋409競合検出＋二重復元防止。
- `supabase/functions/admin-api/index.ts`: `/chat-admin/templates`、`/chat-admin/templates/apply`、
  `/chat-admin/users/:id/access`、`/chat-admin/audit/:id/revert` を本部専用ブロック内へ追加。
  `dry_run`の既定はtrue。`40001`は409へ。`/chat-admin/state` の監査ログへ `revertible` を付与。
- `public/chat-admin.html`: テンプレート適用バー＋プレビュー、ユーザー別アクセスダイアログ
  （ルーム名・店舗・種別・権限状態で絞り込み）、監査ログの「元に戻す」＋差分ダイアログ。
  メンバー表に一括適用の対象を選ぶチェックボックス列を追加。
- `tests/chat_admin_templates.test.mjs`（新規、`test:chat`へ登録済み）。
- `docs/CHAT-ADMIN-PERMISSIONS.md` に設計を追記（正本）。

ローカル検証の結果:

- `npm run test:chat` 66/66成功（従来57 + 新規9）。
- `npm run check` 成功。`deno check supabase/functions/chat-push/index.ts` 成功。
  `admin-api/index.ts` の `deno check` エラー数は変更前後とも184で、新規コード起因の型エラーはなし。
- `git diff --check` クリーン。
- `./scripts/local-line-report-pages.sh` でPC(1280) / 390px / 320px を実画面確認済み。
  行内ボタンの折返し、テンプレートバーの高さ、差分表の列幅を修正済み。

実DB試験（2026-08-24・本番hocbn・`BEGIN → 適用 → 試験 → ROLLBACK` を1トランザクションで実行）:

- **42アサーションすべて成功**。想定外の例外なし。
- ROLLBACK後の確認: テーブル・列・関数いずれも残存0、`chat_admin_audit_log` 0件、
  参加行57件のまま、`can_view=false` の行0、`supabase_migrations` 未記録、残留トランザクション0。
- 権限: 新4RPCすべて `anon=false / authenticated=false / service_role=true`。
  `chat_permission_templates` はRLS有効・policyなし・anon/authenticatedはSELECT不可。
- 挙動: dry_runは行も監査ログも書かない／viewer適用と`can_view=false`カスケード／
  1対1に`room_admin`を適用しても招待・管理はfalse／Botは`skipped`で変更0件／
  実効アクセスが`room_view_denied`を返す／復元で値が戻り`audit_revert`が`source_audit_id`付きで残る。
- 拒否: 二重復元、ホワイトリスト外(`template_apply`)の復元、対象未指定、不明テンプレート。
- 競合: 後から更新済みの復元は本実行・dry_runとも `40001`。
- 攻撃試験: `set local role anon` / `authenticated` から新3RPC・テンプレート表・監査ログの
  すべてが `42501` で拒否。

Advisors（適用前ベースライン・security）: 209件 / ERROR 1（`foodcourt_daily_features` の
SECURITY DEFINER view。本件と無関係の既存）/ WARN 54 / INFO 154。
`chat_admin_audit_log` の `rls_enabled_no_policy` は INFO で、service-role専用という意図的な構成。
反映後は `chat_permission_templates` の同種INFOが1件増えるのが想定どおりで、
新規のWARN/ERRORは出ない見込み（新4RPCはanon/authenticatedへEXECUTEを渡していないため）。

反映結果（2026-08-24）:

- Deploy Edge Functions `32655472145` 成功、Deploy GitHub Pages `32655472135` 成功。
- migration `20260825010000` 適用済み（`supabase_migrations` の最新）。
- 本番の新4RPCは `anon=false / authenticated=false / service_role=true`。
  `chat_permission_templates` はRLS有効・policyなし・組込3件。
- Pages `chat-admin.html` HTTP 200 で新UI（テンプレート／アクセス／復元）を配信中。
  未認証の `/chat-admin/templates`・`/chat-admin/state`・`/chat-admin/audit/1/revert` は401、
  不正トークンでの `POST /chat-admin/templates/apply` も401。
- `admin-api` v1005 ACTIVE、`chat-push` v123 ACTIVE。
- 既存データは無変化（参加行57件、`can_view=false` の行0、監査ログ0件）。

反映後のAdvisors差分（209 → 211）:

- `chat_permission_templates` の `rls_enabled_no_policy`（INFO）＝ service-role専用の意図的な構成。
- `chat_admin_normalize_member_permissions` の `function_search_path_mutable`（WARN）
  ＝ **付け忘れ**。`20260825020000_chat_admin_normalize_search_path.sql` で修正した
  （判定ロジックは不変、実行権限も service_role 専用のまま）。

**注意**: migration `20260825010000` / `20260825020000` はファイル名の日付が実施日
（2026-08-24 JST）より1日進んでいる。適用済みのため改名しない。次に追加する
chat系 migration は `20260825020000` より後の版番号にすること。

### 実装内容の要点（設計判断）

#### 1. 権限テンプレート・一括設定

- 初期テンプレートは`閲覧のみ / 一般メンバー / ルーム管理者`。将来は管理者が追加・編集できるようにする。
- 適用前に、対象ユーザー数、対象ルーム数、変更される項目をプレビューする。
- 一括処理はDBトランザクション内で行い、成功／失敗の混在を避ける。
- 監査ログへ、テンプレート名、対象、変更前後、操作者、日時を残す。
- Botは変更不可。1対1では`can_invite=false / can_manage=false`をDB側で維持する。
- `can_view=false`のとき他3権限もfalseにする既存制約を回避しない。

#### 2. ユーザー別アクセス一覧

- ユーザー詳細に、参加ルーム、ルーム種別、4権限、全体利用状態を一覧表示する。
- 単なるチェック値だけでなく、`全体停止 / 論理削除 / 停止期限 / can_view=false`などの実効的な拒否理由を表示する。
- ルーム名、店舗、1対1／グループ、権限状態で絞り込めるようにする。
- 現在の`GET /chat-admin/state`は最大件数付き一括取得なので、規模増加を考え、必要ならユーザー詳細専用のページネーションAPIへ分ける。
- メッセージ本文や顧客情報を管理一覧へ追加しない。

#### 3. 監査ログから元に戻す

- 実行前に「現在値→復元後」の差分と対象を表示する。
- 監査ログの`after_state`と現在値が一致する場合だけ復元し、別の管理者が更新済みなら409で止める。
- 復元操作自体も新しい監査ログとして記録する。元ログIDも関連付ける。
- 物理削除、ルーム完全削除、メッセージ消去のような復元不能操作は対象外。
- ユーザー論理削除には既存の復元RPCがあるため、重複実装せず共通化を検討する。

### 第2段階以降の設計注意

#### M-talk専用管理者

- 現在の`/chat-admin/*`は本部フル管理セッションだけが利用可能。
- 委任する場合は`全M-talk / 指定ルーム / 監査閲覧のみ`などの明示的なスコープを新設する。
- M-talk専用管理セッションから、売上、予約、店舗設定など他の`admin-api`経路へ到達できないことをAPI側で強制する。
- `STORE_SCOPED_ALLOWED_PATHS`へ安易に`/chat-admin/*`を追加しない。別の専用スコープとして認証・認可を設計する。
- 画面でボタンを隠すだけでは不可。管理RPCとAPIの両方でスコープを確認する。

#### 期限付き権限・承認制

- 有効期限はブラウザのタイマーではなく、DBヘルパー関数とRLSで判定する。
- 期限終了後のRealtime、Storage署名URL、Push、予約送信も同じ判定にする。
- 新規登録を承認待ちへ変える場合、現在のセルフ登録・既定有効という運用変更になる。実装前にユーザーへ確認する。

### 変更時に壊してはいけない安全条件

- 権限は`chat.html`関連だけに効かせ、LINE Botの`line_user_permissions`や他画面の権限を変更しない。
- `auth.users`のban／削除、`chat_users`の物理削除を使わない。作成ルームや履歴をcascadeで失う危険がある。
- `service_role`をブラウザへ渡さない。管理変更は`admin-api`とservice-role専用RPCを経由する。
- UIだけでなくRLS、RPC、Storage、Push、予約送信、Realtime、未読・検索まで同じ権限を強制する。
- 1対1は当事者2人固定。第三者追加、招待、`is_direct`等の保護列変更を許可しない。
- 予約画像payloadの数値正規化と、画面側での安全なDOMスタイル設定を維持する。過去に保存型XSS経路を修正済み。
- ユーザー全体更新の`expected_updated_at`と、ルーム権限の部分PATCH＋行ロックを維持する。
- ルーム完全削除は従来どおり、管理権限を持つ作成者だけ。便利機能の対象に含めない。

### 主に確認・変更するファイル

- `supabase/migrations/20260825010000_chat_admin_templates_access_revert.sql`: 2026-08-24追加分の基準。
- `tests/chat_admin_templates.test.mjs`: テンプレート／アクセス一覧／復元の契約テスト。
- `public/chat-admin.html`: 管理UI、ユーザー／ルーム／監査画面。
- `public/chat.html`: 利用者側の権限反映、停止理由、Realtime再評価。
- `supabase/functions/admin-api/index.ts`: `/chat-admin/*`管理APIと認証スコープ。
- `supabase/functions/chat-push/index.ts`: Push対象者の全体・ルーム権限判定。
- `supabase/migrations/20260824010000_chat_admin_permissions.sql`: 現行権限モデルの基準。既存migrationは編集せず、新しいmigrationを追加する。
- `tests/chat_admin_permissions.test.mjs`: 管理API・RLS・UI契約テスト。
- `tests/chat_web_push.test.ts`: Push権限の回帰テスト。
- `docs/CHAT-ADMIN-PERMISSIONS.md`: 設計・運用の正本。
- `docs/CHAT-TALK-GUIDE.md`: M-talk利用者側の正本。

### 推奨する実装順序

1. `AGENTS.md`と下記の知識環境を読み、`knowledge:search`／`knowledge:check`を行う。
2. 現行migration、管理API、管理UIをGraphifyと直接読取で確認する。
3. 新migrationでデータモデル、service-role専用RPC、RLSを先に実装する。
4. `admin-api`を実装し、一般ユーザー、店舗スコープ、ルームスコープからの拒否をテストする。
5. `chat-admin.html`へプレビュー、差分、エラー表示を実装する。
6. 実DBでanon、一般ユーザー、非メンバー、停止ユーザー、競合更新を攻撃テストする。
7. PCと320／390pxスマホで実画面確認する。
8. 文書、Graphify、Obsidianを更新し、commit／push後にPages、migration、Functionsを確認する。

### 必須検証

```bash
npm run knowledge:search -- "M-talk 管理 権限 テンプレート 一括 復元"
npm run knowledge:check
npm run test:chat
npm run check
deno check --no-lock supabase/functions/chat-push/index.ts
git diff --check
npm run knowledge:update
npm run knowledge:check
```

- UI変更は`./scripts/local-line-report-pages.sh`でPC・スマホを確認する。
- DB変更は既存chat migration群から新migrationまでをトランザクション適用し、RLS impersonation試験後にROLLBACKする。
- 本番反映後は、管理画面HTTP 200、未認証管理API 401、migration存在、管理RPCのauthenticated実行不可／service_role実行可、Edge Functions ACTIVEを確認する。
- Supabase Advisorsを確認する。`chat_admin_audit_log`のRLS有効・一般向けpolicyなしはservice-role専用という意図的な構成。

### 現行実装の検証記録

- `npm run test:chat`: 57/57成功。
- 管理画面のinline JavaScriptと、`public/chat/`へ外部化した全JavaScriptの構文解析成功。
- 実DB試験: 停止ユーザーの閲覧・送信拒否、閲覧専用の送信拒否、非メンバー自己参加拒否、管理RPCの一般実行拒否、競合更新409、部分PATCH保持を確認。
- 予約画像payloadを使った保存型XSS試験を、登録時・配信時・表示時の三層防御で通過。
- Pages workflow: `32649962831`成功。
- Edge Functions／DB migration workflow: `32649962818`成功。
- 本番`admin-api`と`chat-push`はACTIVE、migration `20260824010000`適用済み。

### 次のAIがユーザーへ最初に確認すること

- 2026-08-24のローカル実装を、実DB試験のうえ本番へ反映してよいか。
- 一括適用の上限は100件。2026-08-24の本番実測（全参加行57、1ルーム最大3人、
  1ユーザー最大27ルーム）に対する被害範囲の制限として設定した。利用者が増えたら見直す。
- M-talk専用管理者を誰へ委任したいか。本部全体、店舗責任者、指定ルーム管理者のどれが必要か。
- 新規登録を現在どおり即時有効にするか、承認待ちへ変えるか。

## Knowledge environment

- AI rules: `AGENTS.md`
- Current state: `PROJECT_PROGRESS.md`
- Security source: `docs/SECURITY.md`
- Documentation index: `docs/DOCS-INDEX.md`
- Talk (chat.html) guide: `docs/CHAT-TALK-GUIDE.md`
- Repository layout: `docs/REPOSITORY_STRUCTURE.md`
- Architecture model: `knowledge/system-architecture.json`
- Public system page source: `public/system-map.html`
- Generated code/SQL graph: `public/system-map/graph.html`
- Generated environment diagrams: `public/system-map/environment.html`
- Obsidian app folder: `アプリ知識/10_アプリ別/LINE Report`
- AI entry note: `70_AI作業環境/00_AI_START_HERE.md`
- Repository docs mirror: `80_リポジトリ文書/`
- Graphify notes: `90_Graphify/`

## Commands

```bash
npm run knowledge:search -- "<task or symptom>"
npm run knowledge:check
graphify query "<question>"
graphify path "<A>" "<B>"
graphify explain "<node>"
npm run knowledge:update
```

## Required investigation order

1. Search Obsidian/manual repository docs.
2. Check Graphify freshness and SQL coverage.
3. Use Graphify to locate relevant code/migrations.
4. Read exact source sections and live service state.
5. Implement and verify.
6. Write durable knowledge back and regenerate.

## Important boundaries

- `public/pages-config.js` is the frontend URL/store catalog source.
- `public/auth-session.js` manages scoped `lrst_` sessions and one-time `lrlt_` exchange.
- Public Pages never read business tables directly; use protected Edge Functions.
- `docs/SECURITY.md` invariants remain mandatory.
- Own-store reviews (`store_review_*`) and competitor reviews remain separate.
- Talk cards (`chat_messages.kind='card'`) are service-role only; browser inserts are forced to `text`/`image` by trigger.
- Talk images live in the private `chat-images` bucket and are read through signed URLs, unlike the public `chat-icons`.
- `line_receipt__*` source rows and `line_room_receipt_search` index are separate.
- Graphify excludes vendor/node_modules/generated/secret paths but includes SQL migrations.
- GitHub Actions publishes `public/` to GitHub Pages at the existing `/line_report/*` URLs. Local DBs and backups belong under `.local/`.
