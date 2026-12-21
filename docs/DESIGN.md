# floodzone 設計書

floodzone は、1 つの [USI](http://shogidokoro2.stars.ne.jp/usi.html) エンジンを **[floodgate](http://wdoor.c.u-tokyo.ac.jp/shogi/floodgate.html)** と **[ShogiZone](https://shogizone.com/)** の 2 つの [CSA プロトコル](http://www2.computer-shogi.org/protocol/tcp_ip_server_121.html)の対局サーバーに自動で振り分けて連続対局させる CLI ツールです。名前は floodgate + ShogiZone から取っています。

- 終局（または起動）した時点で「すぐに floodgate の対局が始まる」なら floodgate に接続して待機します。
- そうでなければ ShogiZone に接続し、ロビー方式のマッチングで対局します。

**最重要の要求:** このツール自体の不具合で勝敗に影響が出てはいけない。したがって設計の第一原則は「対局中の経路に独自ロジックを入れない」「対局が始まり得る状態では一切介入しない」です。

この設計書は、設計者と実装者のレビュー（[REVIEW.md](REVIEW.md)）で合意した内容を反映しています。

---

## 1. 前提（調査結果）

| 項目 | floodgate | ShogiZone |
| --- | --- | --- |
| ホスト | `wdoor.c.u-tokyo.ac.jp:4081` | `shogizone.com:4081` |
| ログイン | `LOGIN <name> <game>,<trip>` | 同じ書式（[ShogiMultiAgent](https://github.com/yaneurao/ShogiMultiAgent) の実装より） |
| 既定の対局名 | `floodgate-300-10F` | `hayazashi-300-2F` |
| マッチング | 毎時 0 分と 30 分に一斉ペアリング | ロビー方式（待機 15 秒） |
| 開始局面 | 平手（指し手なし） | `Position` に定跡の手順が入ることがある |

- 両サイトとも開発環境のネットワーク制限で直接は確認できていません。スケジュールや対局名は**設定で上書き可能**にし、既定値は上記とします。実サーバーでの確認手順は [README の「初回の確認」](../README.md#初回の確認必ず行ってください)にあります。
- ベースとする [ShogiHome](https://github.com/sunfish-shogi/shogihome) の [`usi-csa-bridge`](https://github.com/sunfish-shogi/shogihome/tree/v1.30.0/src/command/usi-csa-bridge) は [npm パッケージ](https://www.npmjs.com/package/usi-csa-bridge)（MIT）として公開されており、**1.30.0 に固定**します。
  - 1.30.0 では消費時間 `T` の小数（CSA V3 のミリ秒表現）を正しく解釈する修正が入っています。
  - 依存パッケージはキャレット指定なので、`package-lock.json` をコミットし、インストールは `npm ci` で行います。

### 1.1 `usi-csa-bridge@1.30.0` の挙動（ソースと実測で確認済み）

実測は、実物のブリッジをモック CSA サーバーとモック USI エンジンにつないで行いました。

- 起動するとまずエンジンを起動して `isready` まで済ませ、その後で CSA サーバーへ接続して `LOGIN` します。
- 完結した `Game_Summary`（`END Game_Summary` まで）を受け取ると、約 5 ms で `AGREE` を返します。`END Game_Summary` を受け取らない限り `AGREE` は送りません。
- `repeat: 1` の場合、1 局終わると終局結果の受信から数 ms でソケットを閉じ、エンジンを終了させて、プロセスが終了します。エンジンが `quit` に応じない場合は 5 秒後に kill されます。
- `v121_floodgate` の場合、ログアウト時は `LOGOUT` を送らず FIN でソケットを閉じます。
- `autoRelogin: false` の場合、接続拒否・`LOGIN:incorrect`・待機中の切断のいずれでも、再試行せずに終了します。
- `REJECT:` を受け取った場合だけは、ソケットを閉じたうえで 10 秒後に同じプロセスのまま再接続します。
- **終了コードは対局完了でも接続失敗でも 0 です**（設定エラーとエンジンの起動失敗だけが 1）。結果の判定に終了コードは使えません。
- コマンドライン引数の `--port` は 1024〜49151 に制限されています。設定ファイルの `server.port` にはこの制限がありません。
- `uncaughtException` はログに出すだけで動き続けます。シグナルのハンドラはありません。
- エンジンは同じプロセスグループの子プロセスとして起動されます。エンジンの作業ディレクトリは実行ファイルのあるディレクトリです。
- CSA の送受信行は自身のログに出力し、パスワードは `*****` に置き換えます。
- 残り時間の計算は floodgate の方式です。`Position` に指し手が含まれると、その 1 手ごとに消費時間を引き、**加算秒（Increment）を足します**（[§2.4](#24-ブリッジへの唯一の修正開始局面の指し手と加算秒)）。
- 時間設定は `BEGIN Time` / `BEGIN Time+` / `BEGIN Time-` ブロックの中でしか読みません。読めなかった場合は黙って「持ち時間 0 秒」として動きます（[§2.5](#25-game_summary-ガード)）。

## 2. アーキテクチャ

```
                 floodzone (Node.js / TypeScript)
 ┌──────────────────────────────────────────────────────────┐
 │ Supervisor ── decide() ── どちらのサーバーに行くか決める      │
 │     │                                                    │
 │     ▼  1 局 = 1 セッション                                 │
 │ SessionRunner                                             │
 │     ├─ Relay (127.0.0.1:ephemeral) ──────TCP──┐           │
 │     │     └ CsaObserver（サーバー→ブリッジを観測）│           │
 │     └─ spawn ─┐                               │           │
 └───────────────│───────────────────────────────│───────────┘
                 ▼                               ▼
     usi-csa-bridge@1.30.0（子プロセス、1 か所だけ修正） floodgate / ShogiZone
         └─ USI エンジン（孫プロセス）
```

### 2.1 対局は ShogiHome の実績あるコードに任せる

対局そのもの（USI ⇔ CSA の変換、時間管理、ponder、棋譜保存）は `usi-csa-bridge` が子プロセスとして行います。floodzone は対局ロジックを持ちません。ブリッジへの変更は [§2.4](#24-ブリッジへの唯一の修正開始局面の指し手と加算秒) の 1 か所だけです。

### 2.2 透過リレーで状態を正確に知る

floodzone はブリッジと本物のサーバーの間に**ローカル TCP リレー**を挟みます。ブリッジにはサーバーとして `127.0.0.1:<リレーのポート>` を指定します。

- リレーは**バイト列を改変・挿入・並べ替えしません**。できるのは「転送をやめて両側を閉じる」ことだけです。
- サーバー → ブリッジ方向のデータを `CsaObserver` が行単位で観測し、セッションのフェーズを追跡します。ブリッジ → サーバー方向は解析せずに転送します。
- フロー制御（pause / resume）は使いません。CSA の流量は毎秒数バイトで、止める仕組みは対局を止める事故の原因にしかなりません。
- 両側のソケットに `setNoDelay(true)` を設定します。FIN は方向ごとに相手へ伝えます（`allowHalfOpen: true`）。

**離脱（切断）はリレーで原子的に行います。** 安全性の確認、転送の停止、両ソケットの破棄を 1 回の同期処理で行うので、確認と切断の間にサーバーからのデータがブリッジへ届くことはありません。ブリッジは完結した `Game_Summary` を受け取っていないので `AGREE` を送れず、対局は成立しません。

### 2.3 1 局ごとにブリッジを起動しなおす

サーバーを切り替えるため、1 セッション（ログインから 1 局終わるまで）ごとにブリッジとエンジンを起動します。エンジンが毎局新しい状態から始まる点でも堅牢です。エンジンの起動時間は floodgate の `minLeadSeconds` で吸収します。

### 2.4 ブリッジへの唯一の修正（開始局面の指し手と加算秒）

ShogiZone は `Position` に定跡の手順を入れて対局を始めることがあり、その場合も両者の時計は `Total_Time` から始まります（[ShogiMultiAgent の仕様](https://github.com/yaneurao/ShogiMultiAgent/blob/main/spec/protocol.md)より）。無修正のブリッジは `Position` 内の 1 手ごとに加算秒を足すため、エンジンに実際より多い残り時間を伝えます。

実測（`Total_Time:300`、`Increment:2`、開始局面に 4 手、消費時間 0）:

| | エンジンへの `go` |
| --- | --- |
| 無修正 | `btime 304000 wtime 304000 binc 2000 winc 2000` |
| 修正後 | `btime 300000 wtime 300000 binc 2000 winc 2000` |

24 手の定跡なら 24 秒多く伝わり、長い対局で時間切れ負けになります。そこで floodzone は、固定したバンドルの該当箇所 1 つだけを置き換えたコピーを作って起動します。

- 修正内容: `Position` 内の指し手は、消費時間を引くだけで加算秒を足さない。
- この値は、ShogiZone の方式（消費時間が 0 なら同じ値）と CSA 標準の方式（1 手につき加算秒ぶん少ない）のどちらと比べても多くなりません。食い違いがあっても「早く指す」側にしか倒れません。
- floodgate は通常 `Position` に指し手を入れないので、同じコピーを両方のサーバーに使います。
- 手順（起動時に 1 回、[`src/bridge-patch.ts`](../src/bridge-patch.ts)）:
  1. `package.json` のバージョンが 1.30.0 であることを確認する。
  2. 元の `index.js` の SHA-256 が既知の値と一致することを確認する。
  3. 置き換え対象の文字列がちょうど 1 回だけ現れることを確認して置き換える。
  4. 結果の SHA-256 が既知の値と一致することを確認する。
  5. 元のファイルと同じディレクトリに一時ファイルとして書き、rename で `index.floodzone-1.js` にする（`require` の解決先を元と同じにするため）。
  6. 書いたファイルを読み直して SHA-256 を確認する。
- どれか 1 つでも失敗したら起動しません。

### 2.5 Game_Summary ガード

ブリッジは、時間設定を読めなかった `Game_Summary` でも `AGREE` して、持ち時間 0 秒として指し始めます。これを防ぐため、リレーは `BEGIN Game_Summary` から `END Game_Summary` までのバイト列を**ブリッジに渡さずに保留**し、次を確認します。

- `Game_ID` がある。
- `Your_Turn` が `+` か `-` である。
- 先手・後手それぞれについて、`BEGIN Time` / `BEGIN Time+` / `BEGIN Time-` ブロックの中に数値の `Total_Time` がある。
- `Time_Unit` がある場合は、ブリッジが読める形式（`<正の整数>msec|sec|min`）である。省略は可（CSA プロトコルでもブリッジでも既定は 1sec）。

問題がなければ、保留したバイト列をそのまま 1 回の書き込みでブリッジへ渡します。問題がある場合、または確認処理が失敗した場合は、何も渡さずに両側を閉じます。ブリッジは `END Game_Summary` を見ていないので `AGREE` できません。発動したサーバーはその実行中は使わず、ERROR としてログに残します。`csa.summaryGuard: false` で無効にできます。

保留するのは `AGREE` の前だけです。対局中は先に転送し、その後で観測します。

## 3. 安全性の不変条件（最重要）

| ID | 不変条件 |
| --- | --- |
| **S1** | リレーは CSA のバイト列を改変・挿入・並べ替えしない。対局中（`START:` 以降）は転送が観測より先で、観測で例外が起きても転送は止めない（フェーズは `UNKNOWN` になり、以後は介入しない）。保留するのは `Game_Summary` を確認する間（`AGREE` の前）だけ。 |
| **S2** | 生きているセッションをリレーが自分から閉じる経路は 2 つだけ。(1) 関門 `Relay.cut()`。`isSafeToAbort()` が false なら何もせず false を返す。(2) `Game_Summary` ガード。保留中のサマリーをブリッジに渡す前にだけ発動する。ブリッジのプロセスを止める処理は、必ず先に `cut()` が成功していること、またはブリッジのソケットが既に閉じていることを条件にする。 |
| **S3** | `isSafeToAbort()` が true になるのは次の場合だけ: (a) ブリッジがまだ接続していない、または上流への接続が完了していない、(b) `LOGIN` の応答待ち、(c) ログイン済みで `Game_Summary` の兆候をまだ 1 バイトも観測していない待機中、(d) `LOGIN:incorrect` の後、(e) `REJECT:` の後、(f) 終局結果行（`#WIN` `#LOSE` `#DRAW` `#CENSORED` `#CHUDAN`）を転送した後、(g) 上流ソケットが完全に閉じた後、(h) 既に切断済み。`OFFERED` / `PLAYING` / `UNKNOWN` では常に false。 |
| **S4** | `Game_Summary` の兆候を観測した後は、そのセッションに対するタイムアウトやスケジュール判定をすべて止める。セッションを終わらせるのはサーバーとブリッジだけ。 |
| **S5** | 同時に動くセッションは常に 1 つ。前のブリッジとエンジンが消えたことを確認してから次を起動する（手順は [§5.1](#51-ブリッジとエンジンが消えたことの確認s5)、Windows は [§13.2](#132-セッションのプロセスを追うs5)）。エンジンの CPU 競合を防ぐため。 |
| **S6** | イベントループを止めない。ログはすべて非同期のファイルストリームに書く。コンソールへの出力は `fs.write` による上限付きキューで行い、詰まったら捨てる（端末の一時停止や止まったパイプでループが止まると、リレーも止まるため）。`src` で `console.*` は使わない。ブリッジの stdout/stderr にはログファイルの fd を直接渡す。 |
| **S7** | 想定外の例外（`uncaughtException` / `unhandledRejection`）が起きても、対局中ならプロセスを落とさない。ログを出して「この対局が終わったら終了する」と予約し、終局後に終了コード 70 で終了する。対局中でなければ後片付けして終了する。 |
| **S8** | trip（パスワード）をログやコマンドライン引数に出さない。ブリッジ用の設定ファイルは権限 0600 の一時ディレクトリに作り、セッション終了時に消す。floodzone は CSA の行をログに書かない（ブリッジのログが伏せ字付きで出す）。 |
| **S9** | シグナルで対局を落とさない。SIGINT / SIGTERM / SIGHUP の 1 回目は終了予約。ブリッジは別のプロセスグループで動かし、端末からの Ctrl-C が直接届かないようにする（[§7](#7-supervisor)、Windows は [§13.1](#131-コンソールs9)）。 |

### 3.1 判定の非対称性

`CsaObserver` とブリッジの解釈が食い違っても「介入しない」側にしか倒れないようにします。

- **切ってはいけない状態への遷移は、ブリッジより緩く検出する。** `BEGIN` で始まる行、`Game_Summary` を含む行、`START:` で始まる行のどれでも、以後は切りません。行の区切りは LF・CR・CRLF のどれでも認めます（ブリッジは `node:readline` で行を読むため）。
- **切ってよい状態への遷移は、ブリッジと同じかそれより厳しく検出する。** 終局は `START:` の後の、結果行との完全一致だけです。
- 行が途中まで届いている間は切りません（`BEGIN Game_Summary` の先頭かもしれないため）。

### 3.2 残る競合

待機中に離脱を決めた瞬間、サーバーが既に `Game_Summary` を送出していた場合、サーバーから見ると「`AGREE` の前に切断した」ことになります。CSA サーバーはこれを対局不成立として扱う想定ですが、相手は 1 局を失います。この競合は原理的に消せないので、次のようにします。

- 離脱後も上流ソケットを最大 2 秒読み続け、`Game_Summary` が届いたら「競合が起きた」とログに残す（内容は捨てる）。
- floodgate での離脱はペアリング時刻の 180 秒後なので、ほぼ起きません。ShogiZone のロビーからの離脱は、往復遅延ぶんの窓があります。

### 3.3 このツールが新しく持ち込む危険

リレーが対局の経路上にあるため、floodzone のプロセスが止まると対局中の接続も切れます。SIGKILL やメモリ不足には対処できません。対処できる原因（シグナル、端末の切断、コンソールの詰まり、想定外の例外）は S6・S7・S9 で防ぎます。リレーを別プロセスに分離して supervisor の障害から切り離す案は、今後の課題とします。

## 4. 振り分けルール `decide()`（純粋関数）

```ts
decide(nowMs: number, cfg: ScheduleConfig): Decision
type Decision =
  | { target: "floodgate"; slotAtMs: number; reason: string }
  | { target: "shogizone"; reason: string };
```

- floodgate のスロット: `floodgate.slotMinutes`（既定 `[0, 30]`）の各分 0 秒。
  - 日本時間は UTC からちょうど 9 時間ずれているだけなので、「毎時 m 分」は UTC で計算しても同じです。実行環境のタイムゾーンには依存しません。
- `s` は `s - now >= minLeadSeconds`（既定 60 秒）を満たす最初のスロット。それより近いスロットには、エンジンの起動とログインが間に合わないので参加しません。
- 両方有効な場合: `s - now <= joinWithinMinutes`（既定 5 分）なら floodgate、そうでなければ ShogiZone。
- floodgate のみ有効: 常に floodgate（次のスロットまで待つ）。ShogiZone のみ有効: 常に ShogiZone。

`joinWithinMinutes` を大きくすると floodgate を優先します。小さいと、スロットの直前に始まった ShogiZone の対局がスロットをまたぎ、その回の floodgate には参加できません。

この判定は次のタイミングで評価します。

1. 起動時と、各セッションの終了時（終局直後）。これがユーザーの要求そのものです。
2. **ShogiZone のロビーで待機中**（未マッチ）に定期的に（既定 5 秒ごと）。結果が floodgate に変わったら離脱して floodgate へ移ります（`shogizone.leaveLobbyForFloodgate`、既定 true）。
3. **floodgate で `slot + matchGraceSeconds`（既定 180 秒）を過ぎても対局が付かなかった**場合（参加者が奇数だった等）。離脱して判定しなおします。`matchGraceSeconds: 0` にすると floodgate からは離脱しません。

2 と 3 はどちらも `cut()` を通るので、対局が始まり得る状態では発動しません。

## 5. セッションの流れ（SessionRunner）

1. リレーを `127.0.0.1:0` で listen します。最初の 1 本だけをブリッジの接続として扱い、それ以降の接続は即座に破棄します。listen はセッションが終わるまで続けます（ポートを他のプロセスに取られないようにするため）。
2. ブリッジ用の設定 JSON を `<logDir>/run/<セッション ID>/conf/bridge.json` に生成します（ディレクトリ 0700、ファイル 0600）。セッションが終わると、このディレクトリごと削除します。ブリッジの作業ディレクトリは `<logDir>/run/<セッション ID>` です。
   - `server.host = 127.0.0.1`、`server.port = <リレーのポート>`（設定ファイルに書く。`--port` は使わない）
   - `server.id` と `server.password = "<gameName>,<trip>"`（trip が空なら `<gameName>`）。`--password` は使わない
   - `repeat: 1`、`autoRelogin: false`、`restartPlayerEveryGame: false`
   - エンジン設定と棋譜関連の設定はユーザー設定から
3. ブリッジを起動します: `<process.execPath> <index.floodzone-1.js> <config.json> --record-dir <絶対パス> [--save-record] --engine-timeout <n> --log-level info`
   - `detached: true` で新しいプロセスグループにします。終了させるときはグループごとシグナルを送ります（エンジンも確実に止めるため）。Windows ではランチャーを挟みます（[§13](#13-windows)）。
   - stdout/stderr にはセッションごとのログファイルの fd を直接渡します（S6）。
   - 棋譜を保存しない場合は、設定の `saveRecordFile` を false にし、`--save-record` も付けません。
4. リレーがブリッジの接続を受けたら、上流（本物のサーバー）に接続します（タイムアウト 20 秒、`setNoDelay(true)`、`setKeepAlive(true, …)`）。接続が完了するまでにブリッジから届いたデータは溜めておき、完了後に送ります。
5. フェーズを追跡します（[§6](#6-csaobserver-のフェーズ)）。安全なフェーズの間だけ、次のタイムアウトと離脱ポリシーが働きます。経過時間は単調時計で測ります。
   - ブリッジがリレーに接続してこない: `engineTimeoutSeconds + 30` 秒
   - `LOGIN` の応答がない: 30 秒
   - 離脱ポリシー（[§4](#4-振り分けルール-decide純粋関数) の 2 と 3）
6. 終了します。
   - ブリッジが自分で終了するのを待ちます。終局・ログイン失敗・切断のどの場合も、ブリッジは通常 1 秒以内に終了します。
   - リレーが閉じてから `exitGraceSeconds`（既定 10 秒）たってもブリッジが残っていれば、プロセスグループに SIGTERM、5 秒後に SIGKILL を送ります。
   - `REJECT:` を観測した場合は、ブリッジの 10 秒後の再接続を待たず、`cut()` してからブリッジを止めます。
   - **セッションを途中で終わらせる経路は 1 つだけです。** まず `relay.cut()` を呼び、true が返ったときだけブリッジのプロセスグループに SIGTERM を送ります。false のときは何もしません（ログに残します）。リレーが中継中で安全でないときにブリッジを止めることはありません。唯一の例外は、利用者が明示的に求めた強制終了（対局中の 3 回目の SIGINT）です。
7. `SessionOutcome` を返します: `played`（結果付き）/ `withdrawn`（離脱）/ `guardRejected` / `rejected` / `connectFailed` / `loginFailed` / `bridgeFailed` / `disconnected`。判定は observer のフェーズとリレーの終了原因から行い、ブリッジの終了コードは参考情報としてだけ記録します。

### 5.1 ブリッジとエンジンが消えたことの確認（S5）

1. ブリッジのプロセスの `exit` を待つ。
2. `process.kill(-pgid, 0)` が `ESRCH` になるまで確認する（グループにプロセスが残っていない）。Linux では、回収待ちのゾンビだけが残っている場合も「残っていない」と判断します（`/proc/<pid>/stat` で確認）。ゾンビは動いておらず、親がいなくなった後に init が回収しない環境では消えないためです。
3. 残っていれば、グループに SIGTERM を送り、`killGraceSeconds`（既定 5 秒）後に SIGKILL を送って再度確認する。
4. それでも消えなければ、新しいセッションを起動せずに floodzone を止める（エンジンが 2 つ動くと時間切れの原因になるため）。
5. `ESRCH` を確認した後は、そのグループには二度とシグナルを送らない（pgid の再利用による誤爆を防ぐ）。

起動時には、エンジンの起動時間（spawn からリレーへの接続まで）を計測し、`minLeadSeconds` の半分を超えた場合は警告します。

## 6. CsaObserver のフェーズ

サーバー → ブリッジ方向の行だけを見ます。

```
PRE_LOGIN ─(LOGIN:* OK)→ WAITING
PRE_LOGIN ─(LOGIN:incorrect)→ LOGIN_FAILED
PRE_LOGIN / WAITING ─(BEGIN で始まる行、Game_Summary を含む行)→ OFFERED
PRE_LOGIN / WAITING / OFFERED ─(START: で始まる行)→ PLAYING
OFFERED ─(サマリー完結後の REJECT:)→ REJECTED
PLAYING ─(#WIN | #LOSE | #DRAW | #CENSORED | #CHUDAN と完全一致)→ GAME_OVER
観測側の例外 → UNKNOWN（以後は介入しない）
```

- `LOGIN_FAILED` / `REJECTED` / `GAME_OVER` / `UNKNOWN` は終端です。
- `isSafeToAbort()`: `LOGIN_FAILED` `REJECTED` `GAME_OVER` は true。`PRE_LOGIN` と `WAITING` は、未完の行がないときだけ true。`OFFERED` `PLAYING` `UNKNOWN` は false。
- 行バッファと保留バッファには上限（64 KiB）があります。超えた場合、保留中ならガードとして切断し、それ以外は `UNKNOWN` になります。
- 記録用に `Game_ID`、`Name+` / `Name-`、`Your_Turn`、時間設定、開始局面の手数、終局理由（`#RESIGN` `#TIME_UP` など）、結果、手数を保持します。

ソケットの状態（接続前、接続中、切断済み、クローズ済み）は observer ではなくリレーが持ちます。

## 7. Supervisor

```
loop:
  if 停止要求あり: break
  d = decide(now)
  対象がバックオフ中なら、バックオフが明けるか判定が変わるまで 1 秒刻みで待つ
  outcome = runSession(d)
  バックオフを更新（接続失敗・ログイン失敗・ブリッジの起動失敗・対局前の切断が続くと
                    10s→20s→…→最大 300s。対局・離脱・REJECT は失敗に数えない）
  対局結果を logs/games.jsonl に追記し、コンソールに 1 行で表示
```

- **停止:** SIGINT / SIGTERM / SIGHUP の 1 回目は「終了予約」です。待機中なら `cut()` で離脱して終了し、対局中なら終局を待ってから終了します。対局中の 2 回目の SIGINT は警告を出すだけで、3 回目で強制終了します（対局中なら負けになると警告します）。
- **端末:** `process.stdout` / `process.stderr` のエラー（EPIPE / EIO）は握りつぶします。端末が閉じても対局は続きます。
- **systemd:** 既定の `KillMode=control-group` は、停止時にブリッジとエンジンへ直接 SIGTERM を送り、対局を落とします。ユニットには `KillMode=mixed` と十分に長い `TimeoutStopSec` を指定します（[README に例](../README.md#systemd-で動かす)。`KillMode` は [systemd.kill(5)](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html)）。
- **二重起動の防止:** `<logDir>/floodzone.lock` に PID を書きます。同じアカウントで 2 つ動くと、対局中の接続を互いに切る可能性があるためです。残っていたロックは、書かれている PID への `kill(pid, 0)` が `ESRCH` になるときだけ引き継ぎます（`EPERM` や読めない内容のときは起動しません）。
- **内部エラー:** `uncaughtException` と `unhandledRejection` では即座に終了せず、ログに記録して終了を予約します。対局中なら終局まで続け、その後に終了コード 70 で終了します。
- **リスナーの例外:** リレーのイベントを受ける側（セッション、ログ）で例外が起きても、リレーのデータ処理には伝わりません（リレーが捕まえて、非同期に投げなおします）。
- **コンソール出力:** ログのファイルは非同期のストリームに書きます。コンソール（標準エラー出力）には 1 行ずつ非同期に書き、端末が詰まって行がたまったら捨てます（上限 1000 行）。`console.*` と同期書き込みは、起動時と終了時以外では使いません（テストで確認しています）。
- **時計:** スロットの判定は壁時計（`Date.now()`）で行い、長い `setTimeout` には頼らず 1 秒程度の間隔で見直します。テスト用に `Clock` を注入できるようにします。
- **ログの保持:** セッションごとのログは直近 200 件を残して削除します（ディスクが埋まると、対局中のブリッジのログ書き込みが失敗するため）。
- **ガードが発動したサーバー:** その実行中は無効にします。両方とも無効になったら終了します。

## 8. 設定ファイル（YAML。JSON も同じパーサーで読めます）

```yaml
engine:
  name: MyEngine
  path: /path/to/engine            # 設定ファイルからの相対パスも可
  options:                         # usi-csa-bridge と同じ形式
    USI_Hash: { type: spin, value: 1024 }
    USI_Ponder: { type: check, value: true }
    Threads: { type: spin, value: 4 }
  enableEarlyPonder: false
  engineTimeoutSeconds: 180

floodgate:
  enabled: true
  host: wdoor.c.u-tokyo.ac.jp
  port: 4081
  id: MyEngine
  gameName: floodgate-300-10F
  trip: ""                         # tripEnv: FLOODGATE_TRIP で環境変数から読むことも可
  protocolVersion: v121_floodgate
  slotMinutes: [0, 30]
  joinWithinMinutes: 5
  minLeadSeconds: 60
  matchGraceSeconds: 180           # 0 で「floodgate からは離脱しない」

shogizone:
  enabled: true
  host: shogizone.com
  port: 4081
  id: MyEngine
  gameName: hayazashi-300-2F
  trip: ""
  protocolVersion: v121_floodgate
  leaveLobbyForFloodgate: true

csa:                               # 両サーバー共通の接続設定
  tcpKeepaliveInitialDelaySeconds: 10
  blankLinePing: { initialDelay: 40, interval: 40 }   # 30 秒以上（CSA の規定）
  summaryGuard: true

record:
  save: true
  dir: records                     # records/floodgate, records/shogizone に分けて保存
  format: .csa
  fileNameTemplate: "{datetime}{_title}{_sente}{_gote}"
  enableComment: true

logDir: logs

# 内部のタイミング。通常は変更しません（E2E テストが短い値を使います）。
advanced:
  tickSeconds: 1                   # 判定とタイムアウトを見直す間隔
  connectTimeoutSeconds: 20        # サーバーへの接続
  loginTimeoutSeconds: 30          # LOGIN の応答
  bridgeConnectExtraSeconds: 30    # engineTimeoutSeconds に足して、ブリッジの接続を待つ
  exitGraceSeconds: 10             # リレーが閉じてからブリッジの終了を待つ
  killGraceSeconds: 5              # SIGTERM から SIGKILL まで
  summaryTimeoutSeconds: 60        # Game_Summary が完結しないときに断るまで
  backoffInitialSeconds: 10
  backoffMaxSeconds: 300
  keepSessionLogs: 200
```

ファイルの配置:

```
<logDir>/floodzone.log            floodzone のログ
<logDir>/floodzone.lock           二重起動防止
<logDir>/floodzone.stop           floodzone stop による終了の依頼（§9）
<logDir>/games.jsonl              対局ごとに 1 行
<logDir>/sessions/<ID>-<server>.log   ブリッジのログ（CSA と USI の全行）。ID は <UTC の日時>-<連番>
<logDir>/run/<ID>/                実行中のセッションの作業ディレクトリ（終了時に削除）
<record.dir>/<server>/            棋譜
```

- 検証は厳密に行います（未知のキーはエラー、型・範囲チェック、エンジンの実行ファイルの存在確認、id や password に空白がないか、`blankLinePing` が 30 秒以上か）。
- 想定外の設定で動き出すより、起動時にエラーで止まる方が安全です。

## 9. CLI

```
floodzone run <config> [--only floodgate|shogizone] [--once]
                              常駐して対局を続ける
floodzone start <config> [--only floodgate|shogizone] [--once]
                              run を端末なしの別プロセスとして起動して戻る
floodzone stop <config>       動いている floodzone に終了を依頼する（対局中なら終局後）
floodzone validate <config>   設定を検証して終了（trip は伏せて表示）
```

- `stop` は `<logDir>/floodzone.stop` を作ります。`run` はこのファイルを 1 秒ごとに探し、見つけたら SIGTERM の 1 回目と同じ「終了予約」をして、ファイルを消します。起動時に残っていたファイルは、前の実行あての依頼なので消します。シグナルを送れない環境（Windows、端末のない `start`）のための入口で、強制終了はできません。
- `start` は設定とブリッジの検証を自分で行い、ロックが取られていないことを確かめてから、`run` を `detached`・標準入出力なしで起動します。ロックファイルに子プロセスの PID が書かれるのを待って戻ります。
- `--only`: 片方のサーバーだけを使います。初回の動作確認用です。
- `--once`: 対局を 1 局行ったセッションの後で終了します。
- `floodzone plan <config>`（各時刻の振り分け結果を表示）は未実装です（[§12](#12-今後の課題)）。
- 終了コード: 0 = 正常終了、1 = 設定・起動のエラー、強制終了、プロセスが残って続行できない場合、70 = 内部エラー。

## 10. テスト計画

- **単体テスト:**
  - `decide()`: 境界値（ちょうど `joinWithin` / `minLead`、時の境目、`slotMinutes` が 1 つだけ / 未ソート、片方だけ有効）。`TZ` を変えても結果が変わらないこと。
  - `CsaObserver`: 1 バイトずつ分割、CRLF と CR、未完の行、REJECT、LOGIN:incorrect、各終局パターン、ガードの許可と拒否。
  - ブリッジの修正: ハッシュの確認、対象が 0 個や 2 個のときの拒否、バージョン違いや改変された元ファイルの拒否。
  - 設定の検証。
- **リレーの結合テスト（実ソケット）:** ランダムに分割したデータでも両方向とも完全に同じバイト列が届くこと。FIN の伝播。`cut()` がサマリーの 1 バイト目から終局まで拒否され、拒否された後も接続が無傷であること。ガードが不正なサマリーをブリッジに渡さないこと。
- **E2E テスト:** モック CSA サーバー（floodgate 型・ShogiZone 型）＋モック USI エンジン＋**本物の `usi-csa-bridge@1.30.0`（修正版）** で次を確認します。
  - ShogiZone で 1 局 → 終局 → スロットが近いので floodgate へ → 1 局。
  - 開始局面に 4 手（消費時間 0）がある 300 秒 + 2 秒加算の対局で、最初の `go` が `btime 300000` であること。
  - floodgate で未マッチのまま `matchGrace` を超過 → 離脱して ShogiZone へ。
  - ShogiZone のロビーで待機中にスロットが近づく → 離脱して floodgate へ。
  - 離脱判定と `Game_Summary` 到着が競合しても、対局が成立した場合は最後まで指すこと。
  - ガードが発動したサーバーが無効になること。
  - SIGTERM 1 回目で終局を待ってから終了すること。
  - 時刻はテスト用の Clock（オフセット）で操作します。
  - Windows のランチャーだけが対局中に終了しても、ブリッジが接続している間は後片付けをせず、対局を最後まで指すこと（ランチャーの代わりを使って全 OS で確認）。
  - 加えて、ビルドしたコマンドを別プロセスとして起動し、実際のシグナル（SIGTERM / SIGHUP / SIGINT）、ロック、終了コード、trip がログ・棋譜・コマンドライン引数のどこにも現れないことを確認します。

## 11. 実装方針

- TypeScript（strict、ESM、Node.js 22 以上）。ランタイム依存は `usi-csa-bridge@1.30.0`（完全固定）と `yaml` のみ。テストは vitest。
- **対応 OS は Linux、macOS、Windows です。** Windows はプロセスグループとシグナルの挙動が異なるため、同じ不変条件を別の手段で満たします（[§13](#13-windows)）。
- 起動時に、ブリッジのバージョンとハッシュを確認してログに出します（不一致なら起動しません、[§2.4](#24-ブリッジへの唯一の修正開始局面の指し手と加算秒)）。
- 役割分担: 設計者が設計とレビュー、実装者が実装を担当し、合意した内容を [REVIEW.md](REVIEW.md) に記録します。

## 12. 今後の課題

- リレーを別プロセスに分離し、supervisor の障害や停止が対局中の接続に波及しないようにする。
- ShogiZone のロビーから離脱するときに `LOGOUT` を送るオプション。
- `floodzone plan <config>`（各時刻の振り分け結果を表示）。

## 13. Windows

Windows には、まとめてシグナルを送れるプロセスグループも、ほかのプロセスに届く SIGTERM もありません。親が終了しても子は残ります。S5 と S9 を次のように満たします。

### 13.1 コンソール（S9）

Windows の Ctrl-C と「窓を閉じる」は、そのコンソールにつながっている全プロセスに届きます。この PC での実測:

| ブリッジの起動方法 | 結果 |
| --- | --- |
| [`detached`](https://nodejs.org/api/child_process.html#optionsdetached)（コンソールなし）で直接 | エンジン（`cmd.exe /c engine.bat`）のために、対局ごとに新しいコンソールの窓が開く。閉じるとエンジンが落ちる。 |
| `detached` なし | floodzone のコンソールを共有する。そこでの Ctrl-C がブリッジとエンジンに直接届く。 |
| `detached` のランチャー → `windowsHide` でブリッジ | ブリッジが窓の見えない専用コンソールを持ち、エンジンはそれを引き継ぐ。窓は出ない。 |

3 つ目を使います。ランチャーは `node -e` で渡す 4 文の処理で、ブリッジを起動して終了コードを引き継ぐだけです（[`src/bridge-process.ts`](../src/bridge-process.ts) の `WINDOWS_LAUNCHER`）。ランチャーは対局の経路（リレー ⇔ ブリッジの TCP、ブリッジ ⇔ エンジンのパイプ）には入りません。floodzone 自身がコンソールを持つ場合も持たない場合も、ブリッジとエンジンのコンソールは別になります。

floodzone 自身を端末から切り離すために `start` があります（[§9](#9-cli)）。`run` を端末で動かした場合、その端末を閉じると Windows が floodzone を終了させ、リレーも止まります。これは防げません。

### 13.2 セッションのプロセスを追う（S5）

`process.kill(-pgid, 0)` の代わりに、プロセスの一覧（PowerShell の `Get-CimInstance Win32_Process`）から、ランチャーを根とする木をたどって覚えます（[`src/win-process.ts`](../src/win-process.ts)）。

- Windows は PID を使い回すので、プロセスは「PID と作成時刻」の組で覚えます。あるプロセスを子と認めるのは、親として覚えているプロセスより後に作られ、かつ親の PID が別のプロセスに使い回されていても、その新しいプロセスより前に作られている場合だけです。
- 親が終了すると、一覧から子をたどれなくなります。そこで、ブリッジが生きている間に見ます。ブリッジがリレーに接続したとき（エンジンの準備ができたとき）と、起動の 1.5 秒後（まだ接続していない場合だけ）です。接続した後に 1.5 秒後の確認を省くのは、接続時に見ているうえ、すぐに対局が始まり得るためです。その後に起動されて親を失ったプロセスは見つけられません。
- 「消えたことの確認」は、覚えた PID がどれも使われていなければ、それで終わりです。使われている PID があれば一覧を読みなおし、作成時刻が一致するものだけを「残っている」と数えます。
- 終了させる手段は強制終了だけです。ランチャーが生きていれば `taskkill /T /F` で木ごと、その後は覚えているプロセスのうち作成時刻が一致するものだけを終了させます。穏やかな終了の手段がないので、ブリッジが自分で終了した後に残ったプロセスには、先に `killGraceSeconds` だけ待ちます。
- floodzone が待つのはランチャーの終了で、ブリッジの終了ではありません。ランチャーだけが終了してもブリッジがリレーに接続したままなら、そのブリッジは対局中かもしれません。この場合は、ブリッジが接続を閉じるか、`cut()` の判定が通る（対局がない）まで待ってから後片付けをします（強制終了の 3 回目の Ctrl-C を除く）。下のジョブの仕組みにより通常は起きませんが、S2 を Windows の内部動作に頼らずに守るためです。
- ブリッジとエンジン（`.bat` の場合は `cmd.exe`）は、Node.js（libuv）が子プロセスに付ける[ジョブ](https://github.com/libuv/libuv/blob/v1.x/src/win/process.c)によって、親が終了すると一緒に終了します。`cmd.exe` から先（スクリプトが起動したエンジン本体）は残り得るので、上の確認が必要です。

### 13.3 そのほか

- シグナルは SIGINT（Ctrl-C）と SIGBREAK（Ctrl-Break。SIGTERM と同じ扱い）を受けます。ほかのプロセスから穏やかに止める手段は `floodzone stop` だけです。
- ブリッジ用の一時ファイルの権限（0700 / 0600）は Windows では効きません。
- テストは、シグナルを別プロセスへ送るもの 3 件と、パイプを詰まらせるもの 1 件を Windows では実行しません。`start` / `stop` のテストは全 OS で実行します。

## 参考資料

- [CSA サーバプロトコル 1.2.1](http://www2.computer-shogi.org/protocol/tcp_ip_server_121.html)（コンピュータ将棋協会）
- [USI プロトコル](http://shogidokoro2.stars.ne.jp/usi.html)（将棋所）
- [usi-csa-bridge 1.30.0](https://github.com/sunfish-shogi/shogihome/tree/v1.30.0/src/command/usi-csa-bridge)（[ShogiHome](https://github.com/sunfish-shogi/shogihome) の一部。[npm](https://www.npmjs.com/package/usi-csa-bridge)）
- [ShogiMultiAgent](https://github.com/yaneurao/ShogiMultiAgent): ShogiZone の接続方式と、[開始局面と持ち時間の扱い](https://github.com/yaneurao/ShogiMultiAgent/blob/main/spec/protocol.md)
- [floodgate](http://wdoor.c.u-tokyo.ac.jp/shogi/floodgate.html)、[ShogiZone](https://shogizone.com/)
- Node.js の [`child_process`](https://nodejs.org/api/child_process.html)（`detached`、`windowsHide`）と、Windows で子プロセスをジョブに入れる [libuv の実装](https://github.com/libuv/libuv/blob/v1.x/src/win/process.c)
- [systemd.kill(5)](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html)（`KillMode`）
