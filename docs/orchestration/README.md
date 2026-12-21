# WordBank 開発オーケストレーション

WordBank を**開発・監査・バッチ処理**するときに、タスクをモード A〜E で回すための実行基盤。
利用者のブラウザで動くものではない（ロードマップ Phase 5 の実体化）。

## 構成

| ファイル | 役割 |
|---|---|
| [product_constitution.md](product_constitution.md) | 製品憲法。対象・KPI・学習原則・不変条件。委任時の `SOURCE_OF_TRUTH` |
| [lexical_constitution.md](lexical_constitution.md) | 語彙・スキーマ・出題品質・出典の規則 |
| [review_checklists.md](review_checklists.md) | 差分レビューの観点。委任時の `ONLY_REVIEW_FOR` |
| [../ORCHESTRATION_POLICY.md](../ORCHESTRATION_POLICY.md) | ルーティング方針とモード定義 |
| [../../tools/route.mjs](../../tools/route.mjs) | 決定論的ルーター兼実績ログCLI |
| routing-log.jsonl | 実績（decision と outcome）を追記するJSONL |

## 使い方

```bash
# 1. タスクの経路を決める（decision をログに残し task_id を得る）
node tools/route.mjs decide '{"task_type":"impl","goal":"...","risk":"medium","testable":true,"spec_known":true}'

# 2. 委任・実装する（憲法ファイル＋差分だけを渡す。リポジトリ全体を渡さない）

# 3. 実績を記録する（後で経路を見直すため）
node tools/route.mjs record <task_id> '{"chosen_model":"gpt-6.2-sol","pass_fail":"pass","retries":0,"input_tokens":120000,"output_tokens":9000,"limit_pct":7}'

# 4. たまったら集計して経路を寄せる
node tools/route.mjs stats
```

## 原則

- 低〜中リスクで自動検査できる機械的な処理は E を選ぶ。`risk` を省略した場合は `high` として扱う。低リスク変更が自動検査に合格したら、追加モデルによるレビューは省く。
- 実装（D の作成を含む）と第1案は Sol が担当する。A の直接処理と C・D の審査は Astra が担当する。Luna は B の低リスク・量産と C の第2案を担当する。作成者とレビュアーは別モデルにする。
- `limit_pct` には、その作業で Codex の 5 時間枠が何 % 増えたかを書く（実行記録 `~/.codex/sessions/**.jsonl` の `rate_limits.primary.used_percent` の開始と終了の差）。モデルごとに枠の重さが違うので、トークン数だけでは比べられない。
- `avoid_models` の指定を優先する。優先候補が尽きて別のモデルを割り当てた場合は、理由と代替モデルを警告に出す。
- 実績が同じ `task_type` で 30 件以上たまったら、一発合格率が高くトークンの小さい経路へ寄せる。

## モード早見

| モード | 使いどころ | 既定ルート（Codex主軸・Claude最小） |
|---|---|---|
| A | 前例のない設計・未確定仕様を直接処理 | 直接処理は Astra（gpt-6.3-astra）、レビューは Sol（gpt-6.2-sol） |
| B | 低〜中リスクの委任・量産 | 中リスクは Sol。`risk: low` と `bulk: true` は Luna（gpt-6-luna、予備は gpt-5.6-luna） |
| C | 独立案の比較価値が高い | 第1案は Sol、第2案は Luna、比較審査は Astra |
| D | 高リスクだが仕様は明確 | 作成は Sol、差分レビューは Astra。作成が 2 回失敗したら作成 Astra・レビュー Sol に上げる |
| E | 型・ルール・テスト・SQLで機械処理 | モデル不使用 |
