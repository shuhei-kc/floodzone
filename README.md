# floodzone

USI エンジン 1 つを、[floodgate](http://wdoor.c.u-tokyo.ac.jp/shogi/floodgate.html) と [ShogiZone](https://shogizone.com/) の両方で対局させ続けるツールです。

1 局終わるたびに時計を見て、floodgate の対局がまもなく始まる時刻なら floodgate に、そうでなければ ShogiZone に接続します。

- 対局そのもの（CSA プロトコルと USI のやり取り、持ち時間の管理、棋譜の保存）は、[ShogiHome](https://github.com/sunfish-shogi/shogihome) の [`usi-csa-bridge`](https://www.npmjs.com/package/usi-csa-bridge) 1.30.0 に任せています。
- floodzone は、1 局ごとに usi-csa-bridge を起動し、サーバーとの間にリレーを挟んで状態を見ます。対局が始まり得る状態になったら、floodzone の側からは一切手を出しません。
- 設計と安全性の考え方は [docs/DESIGN.md](docs/DESIGN.md)、設計レビューの記録は [docs/REVIEW.md](docs/REVIEW.md) にあります。

> [!WARNING]
> 開発環境からは floodgate にも ShogiZone にも接続できなかったため、実際のサーバーでの対局は未確認です。使い始めるときは、必ず下の「[初回の確認](#初回の確認必ず行ってください)」を行ってください。

## 目次

- [必要なもの](#必要なもの)
- [セットアップ](#セットアップ)
- [使い方](#使い方)（[振り分けのルール](#振り分けのルール)、[止め方](#止め方)、[Windows で動かす](#windows-で動かす)）
- [設定](#設定)（[Game_Summary ガード](#game_summary-ガード)）
- [初回の確認](#初回の確認必ず行ってください)
- [ログと棋譜](#ログと棋譜)
- [systemd で動かす](#systemd-で動かす)
- [制限と注意](#制限と注意)
- [開発](#開発)
- [参考資料](#参考資料)
- [ライセンスと謝辞](#ライセンスと謝辞)

## 必要なもの

- Linux、macOS または Windows（Windows での使い方は「[Windows で動かす](#windows-で動かす)」）
- [Node.js](https://nodejs.org/) 22 以上
- [USI プロトコル](http://shogidokoro2.stars.ne.jp/usi.html)に対応した将棋エンジン
- floodgate と ShogiZone に接続できるネットワーク（どちらも TCP のポート 4081）

## セットアップ

```sh
git clone https://github.com/shuhei-kc/floodzone.git
cd floodzone
npm ci
npm run build
cp floodzone.example.yaml config.yaml   # config.yaml は .gitignore 済み
$EDITOR config.yaml
node dist/cli.js validate config.yaml
```

`npm ci` を使ってください（`package-lock.json` のとおりにインストールします）。usi-csa-bridge はバージョン 1.30.0 に固定しています。floodzone は起動時にこのファイルのハッシュを確認し、1 か所だけ修正したコピーを `node_modules/usi-csa-bridge/index.floodzone-1.js` として作ります（内容は [DESIGN.md の 2.4 節](docs/DESIGN.md#24-ブリッジへの唯一の修正開始局面の指し手と加算秒)）。バージョンやハッシュが違う場合は起動しません。

## 使い方

```sh
node dist/cli.js run config.yaml                    # 対局を続ける
node dist/cli.js run config.yaml --only shogizone   # 片方のサーバーだけを使う
node dist/cli.js run config.yaml --once             # 1 局指したら終了する
node dist/cli.js start config.yaml                  # run と同じことを、端末なしで裏で行う
node dist/cli.js stop config.yaml                   # 動いている floodzone を、いまの対局が終わったら終了させる
node dist/cli.js validate config.yaml               # 設定を検証して表示する（trip は伏せます）
```

`start` は `--only` と `--once` も受け付けます。設定の誤りはその場で表示し、裏では起動しません。`start` と `stop` は Linux と macOS でも使えます。

`npm link` すると `floodzone` コマンドとして使えます。

終了コードは、正常終了が 0、設定や起動のエラー・強制終了が 1、内部エラーが 70 です。コマンドの詳細は [DESIGN.md の 9 節](docs/DESIGN.md#9-cli)にあります。

### 振り分けのルール

1 局終わるたび（および起動時）に、次のように決めます。

1. floodgate の次の開始時刻（既定では毎時 0 分と 30 分）まで `joinWithinMinutes`（既定 5 分）以内で、かつ `minLeadSeconds`（既定 60 秒）以上あるなら、floodgate に接続します。
2. それ以外は ShogiZone に接続します。

対局が付く前であれば、次の場合に接続を切って決めなおします。

- ShogiZone のロビーで待っている間に、1 の条件を満たした（`leaveLobbyForFloodgate: false` で無効にできます）。
- floodgate で、開始時刻から `matchGraceSeconds`（既定 180 秒）たっても対局が付かなかった（`0` にすると floodgate からは離れません）。

サーバーから `Game_Summary` の最初の 1 バイトが届いた後は、このどちらも行いません。その対局は最後まで指します。判定の詳細は [DESIGN.md の 4 節](docs/DESIGN.md#4-振り分けルール-decide純粋関数)にあります。

### 止め方

| 操作 | 動作 |
| --- | --- |
| `floodzone stop <config>`、Ctrl-C（SIGINT）、SIGTERM、SIGHUP の 1 回目 | 終了を予約します。対局中なら終局まで指してから終了します。待機中ならすぐに終了します。 |
| 対局中の Ctrl-C 2 回目 | 警告を表示するだけです。 |
| 対局中の Ctrl-C 3 回目 | 強制終了します。**その対局は負けになります。** |

SIGTERM と SIGHUP は、何回送っても強制終了にはなりません。端末を閉じても対局は続きます。

`kill -9` で floodzone だけを止めると、対局中のサーバーとの接続も切れます（リレーが floodzone のプロセスの中にあるため。[DESIGN.md の 3.3 節](docs/DESIGN.md#33-このツールが新しく持ち込む危険)）。止めるときは上の方法を使ってください。

### Windows で動かす

Windows では `start` で起動し、`stop` で止めます。

```bat
node dist\cli.js start config.yaml
node dist\cli.js stop config.yaml
```

- `start` で起動した floodzone は端末を持ちません。ブリッジとエンジンは、見えないコンソールの中で動きます。窓は出ないので、窓を閉じたり Ctrl-C を押したりして対局を落とすことがありません。
- 様子はログファイルで見ます（例: `Get-Content logs\floodzone.log -Wait -Tail 30`。`logs` は設定ファイルのあるフォルダーからの相対パスです）。
- `run` を端末で直接動かすこともできます。Ctrl-C は Linux と同じ扱いで、ブリッジとエンジンには届きません。ただし **その端末を閉じると floodzone が終了し、対局中なら負けになります**（Windows は、閉じられた端末のプロセスを数秒で終了させます）。
- Windows にはほかのプロセスへ SIGTERM を送る手段がありません。タスクマネージャーや `taskkill` で floodzone を終了させると、対局中の接続も切れます。止めるときは `stop` を使ってください。
- サインアウト、シャットダウン、スリープでも対局は切れます。
- エンジンに `.bat` / `.cmd` を指定できます（`cmd.exe /c` で起動されます）。

Windows での仕組み（コンソールの分け方、プロセスの追い方）は [DESIGN.md の 13 節](docs/DESIGN.md#13-windows)にあります。

## 設定

設定ファイルは YAML（JSON も可）です。全項目とその説明は [floodzone.example.yaml](floodzone.example.yaml) にあります。未知のキー、型や範囲の誤りは、起動時にすべてまとめてエラーになります。

| 項目 | 既定値 | 説明 |
| --- | --- | --- |
| `engine.path` | （必須） | USI エンジンの実行ファイル。相対パスは設定ファイルの場所から解決します。 |
| `engine.name` | `engine` | 表示用の名前。 |
| `engine.options` | なし | `setoption` で送る値。`{ type: spin \| check \| string \| combo \| filename, value: … }`（[usi-csa-bridge の設定](https://github.com/sunfish-shogi/shogihome/tree/v1.30.0/src/command/usi-csa-bridge)と同じ形式） |
| `engine.enableEarlyPonder` | `false` | usi-csa-bridge の同名の設定。 |
| `engine.engineTimeoutSeconds` | `180` | エンジンの起動に許す秒数。 |
| `floodgate.enabled` / `shogizone.enabled` | `true` | そのサーバーを使うか。 |
| `*.host` / `*.port` | 例のとおり | 接続先。 |
| `*.id` | （必須） | ログイン名。 |
| `*.gameName` | `floodgate-300-10F` / `hayazashi-300-2F` | 対局条件。`LOGIN <id> <gameName>,<trip>` として送ります。 |
| `*.trip` / `*.tripEnv` | 空 | trip（パスワード）。`tripEnv` に環境変数名を書くと、そこから読みます。どちらか一方だけ指定できます。空なら `LOGIN <id> <gameName>` になります。 |
| `*.protocolVersion` | `v121_floodgate` | `v121`（[CSA プロトコル 1.2.1](http://www2.computer-shogi.org/protocol/tcp_ip_server_121.html) 標準）/ `v121_floodgate`（評価値と読み筋をコメントで送る）。 |
| `floodgate.slotMinutes` | `[0, 30]` | 対局が始まる時刻（分）。 |
| `floodgate.joinWithinMinutes` | `5` | 開始時刻の何分前から floodgate を選ぶか。 |
| `floodgate.minLeadSeconds` | `60` | 開始時刻までこの秒数を切っていたら見送ります。エンジンの起動時間より十分長くしてください。 |
| `floodgate.matchGraceSeconds` | `180` | 開始時刻の後、対局が付くのを待つ秒数。`0` で無期限。 |
| `shogizone.leaveLobbyForFloodgate` | `true` | ロビーで待機中に floodgate の時刻が近づいたら移るか。 |
| `csa.tcpKeepaliveInitialDelaySeconds` | `10` | TCP keepalive。 |
| `csa.blankLinePing` | `{ initialDelay: 40, interval: 40 }` | 無通信時に空行を送る間隔（30 秒以上）。`false` で無効。 |
| `csa.summaryGuard` | `true` | 時間設定を読み取れない `Game_Summary` の対局を、開始前に断ります（[下記](#game_summary-ガード)）。 |
| `record.save` / `dir` / `format` / `fileNameTemplate` / `enableComment` | `true` / `records` / `.csa` / … | 棋譜の保存。`dir` の相対パスは設定ファイルの場所から解決します。 |
| `logDir` | `logs` | ログの保存先。相対パスは設定ファイルの場所から解決します。 |

`advanced` 以下には内部のタイムアウトなどがあります（一覧は [DESIGN.md の 8 節](docs/DESIGN.md#8-設定ファイルyamljson-も同じパーサーで読めます)。`validate` の出力でも確認できます）。通常は変更しないでください。

trip はログにもコマンドライン引数にも出しません。対局中だけ、`logs/run/<セッション>/conf/bridge.json`（ディレクトリ 0700、ファイル 0600）に書かれ、セッションが終わると削除されます。

### Game_Summary ガード

usi-csa-bridge は、`Game_Summary` の時間設定を読み取れなかったとき、エラーにせず「持ち時間 0 秒」として対局を始めます。そのままでは時間切れで負けるので、floodzone は `Game_Summary` を最後まで受け取ってからブリッジに渡し、次のどれかに当たる場合は渡さずに接続を切ります（`AGREE` を送らないので、対局は始まりません）。

- 先手・後手の持ち時間（`BEGIN Time` ブロックの中の `Total_Time`）を読み取れない
- `Time_Unit` が解釈できない
- `Your_Turn` がない

ガードが働いたサーバーは、その実行の間は使いません（もう一方のサーバーだけで続けます）。ログにエラーが出るので、セッションログの `Game_Summary` を確認してください。詳細は [DESIGN.md の 2.5 節](docs/DESIGN.md#25-game_summary-ガード)にあります。

## 初回の確認（必ず行ってください）

実際のサーバーが送る `Game_Summary` と、エンジンに渡る持ち時間が合っていることを、サーバーごとに 1 回、自分の目で確認してください。**そばで見ていられるときに**行います。

```sh
node dist/cli.js run config.yaml --only shogizone --once
node dist/cli.js run config.yaml --only floodgate --once   # 開始時刻の数分前に実行
```

1. 対局が始まると、コンソールと `logs/floodzone.log` に次の行が出ます。

   ```
   [shogizone …] time as announced by the server: black total 300 byoyomi 0 increment 2 (unit 1sec), white total 300 …, 4 move(s) in the starting position
   ```

2. `logs/sessions/<日時>-<連番>-<サーバー>.log`（例: `20261218-003000-0001-shogizone.log`。日時は UTC）を開き、`< BEGIN Game_Summary` から `< END Game_Summary` までの `Total_Time`、`Byoyomi`、`Increment` が、申し込んだ対局条件のとおりか確認します。
3. 同じファイルの最初の `> go` の行を見ます。持ち時間 300 秒・加算 2 秒なら、次のようになっているはずです。

   ```
   > go btime 300000 wtime 300000 binc 2000 winc 2000
   ```

   - `btime` と `wtime` が持ち時間（ミリ秒）と合っていること。開始局面に指し手が含まれる対局（定跡指定局面など）でも、その手数ぶんの加算秒が上乗せされていないこと。
   - 秒読みなら `byoyomi`、加算なら `binc` / `winc` が合っていること。
   - `btime 0 wtime 0` になっていたら、すぐに使用をやめてください。
4. 終局後、コンソールに `[shogizone] WIN vs 相手 (#RESIGN, 112 plies, id …)` のような行が出て、`records/<サーバー>/` に棋譜が保存されていること。サーバー側の棋譜と、終局理由・消費時間が合っていること。
5. `--once` を外して 2〜3 局続け、対局と対局の間でサーバーが切り替わること、エンジンのプロセスが 1 つだけであることを確認します。

ShogiZone については、ロビーで待機中に接続を切ること（floodgate へ移るとき）がサーバー側で問題にならないかも、最初のうちに確認してください。気になる場合は `leaveLobbyForFloodgate: false` にします。

確認できていない点の一覧は [REVIEW.md の「未確認の事項」](docs/REVIEW.md#未確認の事項)にあります。

## ログと棋譜

| 場所 | 内容 |
| --- | --- |
| コンソール（標準エラー出力） | セッションの開始理由、ログイン、対局開始、1 局 1 行の結果、警告とエラー。 |
| `logs/floodzone.log` | 上と同じ内容に、デバッグ用の行を加えたもの。 |
| `logs/games.jsonl` | 対局ごとに 1 行の JSON（サーバー、結果、終局理由、相手、手数、対局 ID など）。 |
| `logs/sessions/<日時>-<連番>-<サーバー>.log` | usi-csa-bridge のログ。CSA と USI の全行が入ります（trip は伏せ字）。直近 200 件を残して削除します。ファイル名の日時は UTC です。 |
| `logs/run/` | 実行中のセッションの作業ディレクトリ。終了時に空になります。 |
| `logs/floodzone.lock` | 二重起動を防ぐためのロック。 |
| `logs/floodzone.stop` | `floodzone stop` が作る終了の依頼。floodzone が見つけると消します。 |
| `records/floodgate/`、`records/shogizone/` | 棋譜。 |

同じ `logDir` で 2 つ目の floodzone は起動できません。同じアカウントで 2 つ動かすと、対局中の接続を互いに切ってしまうためです。異常終了でロックが残った場合、そのプロセスがもう存在しなければ、次の起動時に自動で引き継ぎます。

## systemd で動かす

```ini
[Unit]
Description=floodzone
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=shogi
WorkingDirectory=/home/shogi/floodzone
# trip を環境変数で渡す場合（config.yaml では tripEnv: FLOODGATE_TRIP と書く）
# EnvironmentFile=/home/shogi/floodzone.env
ExecStart=/usr/bin/node dist/cli.js run config.yaml
# 重要: 既定の control-group では、停止時にエンジンとブリッジにも直接 SIGTERM が届き、対局を落とします。
KillMode=mixed
# 対局中に止めたとき、終局まで待てる長さにします。
TimeoutStopSec=3600
Restart=on-failure
RestartSec=30

[Install]
WantedBy=multi-user.target
```

`systemctl stop floodzone` は、対局中なら終局を待ってから止まります（最長で `TimeoutStopSec`）。`KillMode` の意味は [systemd.kill(5)](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html) を参照してください。

`Restart=on-failure` なので、正常終了（終了コード 0）では再起動しません。設定の誤りでも終了コード 1 で再起動を繰り返すので、先に `validate` で確認してください。

## 制限と注意

- 実際の floodgate と ShogiZone では未確認です（上の「[初回の確認](#初回の確認必ず行ってください)」）。ShogiZone のプロトコルについての前提（ポート 4081、`LOGIN <id> <gameName>,<trip>`、ロビーで待機する方式、`hayazashi-300-2F`、開始局面に指し手があっても時計は `Total_Time` から始まること）は、[ShogiMultiAgent](https://github.com/yaneurao/ShogiMultiAgent) の実装と[仕様](https://github.com/yaneurao/ShogiMultiAgent/blob/main/spec/protocol.md)を読んで得たものです。
- Windows では、プロセスグループの代わりにプロセスの一覧（PowerShell の `Get-CimInstance Win32_Process`）で、セッションが起動したプロセスを追います（[DESIGN.md の 13.2 節](docs/DESIGN.md#132-セッションのプロセスを追うs5)）。セッションごとに 1〜2 回、PowerShell を短時間起動します。一覧を読めない環境では、ブリッジが消えた後に残ったエンジンを見つけられません（ログに警告が出ます）。
- Windows では、trip を書いたブリッジ用の一時ファイル（`logs/run/…/conf/bridge.json`）の権限を絞れません。フォルダーのアクセス権をそのまま引き継ぎます。
- 対局中にネットワークが切れた場合、再接続はしません（CSA プロトコルに再開の手段がないため）。その対局はサーバーの判定に従い、floodzone は次のセッションに進みます。
- エンジンが対局中に落ちた場合の動作は usi-csa-bridge に従います。floodzone はセッションの終了を待って、次のセッションを新しいエンジンで始めます。
- エンジンは 1 局ごとに起動しなおします。起動（`isready` の完了）に時間がかかるエンジンでは、`floodgate.minLeadSeconds` をその時間より十分長くしてください。起動時間が `minLeadSeconds` の半分を超えると警告が出ます。
- floodzone のプロセスが落ちると、対局中の接続も切れます。リレーを別プロセスにする案は今後の課題です（[DESIGN.md の 12 節](docs/DESIGN.md#12-今後の課題)）。
- 接続やログインの失敗が続くと、そのサーバーへの再試行の間隔を 10 秒から最大 300 秒まで延ばします。

## 開発

```sh
npm test              # 単体テストと E2E テスト
npm run test:unit     # 単体テストだけ
npm run test:e2e      # E2E テストだけ
npm run typecheck     # src と test の型チェック
npm run build         # dist/ に出力
```

E2E テストは、モックの CSA サーバーとモックの USI エンジンを使い、本物の usi-csa-bridge（修正版）を動かします。テストの方針は [DESIGN.md の 10 節](docs/DESIGN.md#10-テスト計画)にあります。

ソースの構成:

| ファイル | 役割 |
| --- | --- |
| [`src/cli.ts`](src/cli.ts) | コマンドライン（`run` / `start` / `stop` / `validate`） |
| [`src/supervisor.ts`](src/supervisor.ts) | セッションを続けて起動する本体。振り分け、バックオフ、シグナル |
| [`src/schedule.ts`](src/schedule.ts) | 振り分けの判定 `decide()` |
| [`src/session.ts`](src/session.ts) | 1 セッション（ブリッジの起動から終了まで） |
| [`src/relay.ts`](src/relay.ts) | ブリッジとサーバーの間のリレーと、切断の関門 `cut()` |
| [`src/csa-observer.ts`](src/csa-observer.ts) | サーバーからの行を見て対局の状態を追う |
| [`src/bridge-patch.ts`](src/bridge-patch.ts) | usi-csa-bridge の確認と修正版の作成 |
| [`src/bridge-process.ts`](src/bridge-process.ts) | ブリッジのプロセスの起動と後片付け |
| [`src/win-process.ts`](src/win-process.ts) | Windows でのプロセスの追跡 |
| [`src/config.ts`](src/config.ts) | 設定の読み込みと検証 |
| [`src/logger.ts`](src/logger.ts)、[`src/lock.ts`](src/lock.ts)、[`src/clock.ts`](src/clock.ts) | ログ、二重起動防止のロック、時計 |

## 参考資料

- [CSA サーバプロトコル 1.2.1](http://www2.computer-shogi.org/protocol/tcp_ip_server_121.html)（コンピュータ将棋協会）
- [USI プロトコル](http://shogidokoro2.stars.ne.jp/usi.html)（将棋所）
- [usi-csa-bridge 1.30.0 のソースと説明](https://github.com/sunfish-shogi/shogihome/tree/v1.30.0/src/command/usi-csa-bridge)（ShogiHome）
- [ShogiMultiAgent の通信仕様](https://github.com/yaneurao/ShogiMultiAgent/blob/main/spec/protocol.md)（ShogiZone での開始局面と持ち時間の扱い）
- [floodgate](http://wdoor.c.u-tokyo.ac.jp/shogi/floodgate.html)、[ShogiZone](https://shogizone.com/)

## ライセンスと謝辞

floodzone は [MIT License](LICENSE) で公開しています。

- [ShogiHome](https://github.com/sunfish-shogi/shogihome)（MIT License）: 対局は同プロジェクトの `usi-csa-bridge` をそのまま利用しています。floodzone が起動時に加える修正は 1 か所だけで、内容は [DESIGN.md の 2.4 節](docs/DESIGN.md#24-ブリッジへの唯一の修正開始局面の指し手と加算秒)に記載しています。修正版は利用者の環境の `node_modules` の中に作るもので、このリポジトリには含みません。
- [ShogiMultiAgent](https://github.com/yaneurao/ShogiMultiAgent): ShogiZone のプロトコルに関する前提の出典です。
