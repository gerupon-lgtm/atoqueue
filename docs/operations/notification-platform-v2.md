# 通知共通基盤v2 運用手順

対象: F-013、F-014、F-015、F-019、NF-005、NF-006、NF-014。
本リリースの検証・公開状態は [mvp-1.27.0](releases/mvp-1.27.0.md) を参照。

## 設定

既存の`DATABASE_URL`、`ALLOWED_ORIGIN`、`VAPID_*`はあとキューv1専用として維持する。

v1とv2のVAPID鍵は起動時に検証する。不正な鍵対を「起動成功・配送時だけ失敗」として扱わず、秘密値をログへ出さずに設定修正を求める。既存の有効な鍵は再生成・置換しない。

| 変数 | 初期値 | 用途 |
| --- | --- | --- |
| `NOTIFICATION_V2_ENABLED` | `false` | `true`のときv2 routeを公開。`true`/`false`以外は起動時エラー |
| `NOTIFICATION_APPLICATIONS_JSON` | `[]` | 管理下の別アプリのRegistry配列 |
| `NOTIFICATION_PAUSED_APPS` | 空 | 停止するappIdのカンマ区切り。RegistryにないappId、`atoqueue`、空要素は起動時エラー |
| `NOTIFICATION_SCHEDULE_APPS` | 空 | 繰り返し規則（F-022）を許可するappIdのカンマ区切り。Registryにない値は起動時エラー |
| `NODE_ENV` | 未指定 | `development`の場合だけlocalhostのHTTP Originを許可 |

Registry要素は次の全フィールドを持つ。未知フィールド、重複appId・Origin、予約名`atoqueue`、不正キー、非HTTPS Originは起動時に拒否する。

```json
{
  "appId": "sample-app",
  "origins": ["https://sample.example.com"],
  "vapidPublicKey": "アプリ専用の公開鍵",
  "vapidPrivateKey": "アプリ専用の秘密鍵",
  "vapidSubject": "mailto:operator@example.com",
  "notificationKeys": ["review_due"],
  "routeKeys": ["review"]
}
```

これは説明用の要素であり、そのまま起動に使える鍵ではない。実設定はこの要素を配列に入れた一行JSONとして、root管理の`/etc/atoqueue/notification-api.env`に保存する。秘密鍵をリポジトリ、Actionsログ、利用アプリへコピーしない。systemd EnvironmentFileではJSONの二重引用符を維持するため、値全体を単一引用符で囲む。

## API先行配置

1. リリース記録の単体・結合・実PostgreSQL・E2E・型検査・lint・build・独立レビューの完了を確認する。
2. 本番変更の承認を得てから、[DB復旧手順](notification-db-recovery.md)に従い手動dumpと現在のAPIリリースSHAを保存する。
3. 初回配置は新アプリ設定を空にし、`NOTIFICATION_V2_ENABLED=false`を維持する。あとキューの既存VAPID鍵・資格情報を変更しない。
4. `Deploy`の`ref`へ検証したSHA、`target`へ`api`を指定して手動実行し、production environmentの承認を行う。PWA公開はスキップされる。
5. migration 004はdeviceに`app_id DEFAULT 'atoqueue'`、`protocol_version DEFAULT 1`、予約に`route_key NULL`、再試行前の予定時刻を保持する`repeat_anchor_at NULL`とindexを追加する。旧列の削除・変更、端末内schemaVersionの変更は行わない。
6. healthzのAPI版、v1公開鍵の不変、既存端末の予約更新・取消、実機への汎用Push到着を確認する。Push成功ログだけでOS表示成功とは判断しない。
7. v1安定確認後に新アプリの設定を追加し、v2を有効化する。APIを再起動し、当該アプリのOriginから登録・予約・配送・クリック遷移・取消を確認する。

`target=all`は従来どおりPWAとAPIの両方、`target=pwa`はPWAだけを配置する。API先行期間はPWAの版とAPIの版が異なるため、公開中のPWAを未更新と誤診しない。

## 再起動前の設定確認

設定に誤りがあるとAPI全体が起動せず、あとキューの通知も止まる。`/etc/atoqueue/notification-api.env`を直接書き換えて再起動せず、候補ファイルで起動時と同じ検査を通してから置き換える。DBへ接続せず、値も表示しない。

```bash
sudo install -o root -g root -m 0600 /etc/atoqueue/notification-api.env /etc/atoqueue/notification-api.env.next
sudoedit /etc/atoqueue/notification-api.env.next
sudo systemd-run --wait --collect --pipe --quiet \
  --property=User=atoqueue --property=Group=atoqueue \
  --property=EnvironmentFile=/etc/atoqueue/notification-api.env.next \
  --property=WorkingDirectory=/opt/atoqueue/releases/current/apps/api \
  /opt/atoqueue/runtime/node/bin/node --input-type=module \
  --eval 'const { loadConfig } = await import("./dist/config.js"); try { loadConfig(process.env); console.log("OK"); } catch { console.log("NG"); process.exitCode = 1; }'
```

`OK`の場合だけ、現在のファイルを控えてから置き換えて再起動する。再起動後に`/healthz`を確認し、異常なら控えへ戻して再起動する。

## アプリ単位の停止

`NOTIFICATION_PAUSED_APPS=アプリID`を設定してAPIを再起動する。他のアプリの受付と配送は続く。ただし再起動中の短い中断は全アプリに及ぶ。

- 停止中は、そのアプリの端末登録と予約作成・変更に`503 PUSH_UNAVAILABLE`と`Retry-After: 300`を返す。クライアントは操作を保持して後で再送する。
- 予約の取消、端末の無効化、購読更新、公開鍵取得は受け付ける。
- 予約は配送せず、試行回数も増やさずに残す。再開すると、取消されていない予約だけを配送する。繰り返し予約の過ぎた回は1回にまとめる。
- この設定を知らない旧版は値を無視して配送を始める。停止を保ったまま旧版へ戻してはならない。

## 繰り返し規則（F-022）

- migration 005は表`notification_schedules`の追加だけを行う。配備前に[DB復旧手順](notification-db-recovery.md)の手動バックアップを取る。
- 配備後、`NOTIFICATION_SCHEDULE_APPS`が空の間は規則の受付も配送も行わない。既存アプリの通知を確認してから対象アプリを加え、再起動する。
- migration 006は端末の連携と配送待ちの表を追加し、`notification_schedules`に`space_id`を足して`device_id`を空でもよい列にする。登録済みの規則は1台だけの集まりへ移す。mvp-1.39.0へ戻すと、各規則は作成した端末だけに届き、連携と役割は使われない。
- migration 007は表`notification_recovery_codes`の追加だけを行う。旧版へ戻しても残り、使われない。
- 対象から外すと受付と配送が止まり、保存済みの規則は残る。`NOTIFICATION_PAUSED_APPS`で止めた場合は、回答と変更だけを受け付ける。どちらも戻したときに、過ぎた回は1回にまとめて送る。
- この機能を知らない旧版へ戻すと、規則は残るが配送されない。既存の予約には影響しない。
- 祝日は`apps/api/src/schedules/calendar.ts`に2027年末まで登録している。内閣府の公表後に翌年分を追加する。

## v2停止とロールバック

通常のv2停止は`NOTIFICATION_V2_ENABLED=false`として新コードのAPIを再起動する。v2のHTTP受付だけが止まり、v1のHTTP受付と両protocolの既存予約配送は継続する。既存v2予約を引き続き配送するため、Registryの対応アプリ設定は残す。

旧バイナリへのロールバックは別操作である。旧DispatcherはappId・protocolVersionを認識しないため、v2端末がactiveのままでは、別アプリへv1 payloadとあとキュー用鍵を使って送ろうとする。v2が一度も利用されていない初回先行配置なら、追加列を残して従来のrollback手順で戻せる。

v2利用開始後に旧コードへ戻す場合は、管理者がサービス停止後にv2端末とその未配送予約だけを退避・無効化する手順を確認する。v1端末には触れない。この操作はv2通知を止めるため、影響対象アプリを確認してから実施する。通常は新コードを維持してv2受付だけを停止する方が、既存予約とアプリ別鍵の対応を保てる。破壊的down migrationは行わない。

## 別アプリへ渡すもの

- [連携仕様](../integration/notification-platform-v2.md)、共通クライアントREADMEと固定版の配布物。
- API Origin、appId、許可Origin、notificationKey、routeKey。
- VAPID公開鍵はAPIから取得する。VAPID秘密鍵、既存端末のシークレット、Push購読、DB接続情報は渡さない。

## ローカルの実DB検証

空のローカルPostgreSQL DB `atoqueue_v2_test`を用意する。接続先はloopbackだけを許可し、各実行はUUID付きの専用schemaを作成・削除する。

```powershell
pnpm --filter @atoqueue/api build
$env:ATOQUEUE_TEST_DATABASE_URL='postgresql://atoqueue_test@127.0.0.1:55439/atoqueue_v2_test'
node deploy/scripts/verify-notification-platform-postgres.mjs
```

この検証は実SQL、移行、排他claim、HTTP API、偽Pushへのpayloadまでを確認する。ブラウザPushサービス、VAPIDの本番設定、OS表示は別途実機で確認する。
