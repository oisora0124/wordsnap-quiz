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
node tools/route.mjs record <task_id> '{"chosen_model":"claude-sonnet","pass_fail":"pass","retries":0,"input_tokens":120000,"output_tokens":9000,"limit_pct":7}'

# 4. たまったら集計して経路を寄せる
node tools/route.mjs stats
```

## 原則

- 低〜中リスクで自動検査できる機械的な処理は E を選ぶ。`risk` を省略した場合は `high` として扱う。低リスク変更が自動検査に合格したら、追加モデルによるレビューは省く。
- 実装（D の作成を含む）と第1案は Claude の Sonnet、前例のない設計は Opus が担当する。C・D と A の審査は Codex の Astra が担当し、使えないときは Opus（作成者が Opus なら Sonnet）が代わる。Luna は B の低リスク・量産と C の第2案を担当し、審査には使わない。作成者とレビュアーは別モデルにする。
- 配列は優先順。先頭のモデルを使い、使えないときだけ次へ移る。effort は Sonnet が medium、Opus は設計が high・それ以外は medium、Codex は high を既定にする。
- Codex の 5 時間枠が残り少ないときは `"avoid_models":["gpt"]` を付けて decide すると、Claude だけの経路になる。
- `limit_pct` には、その作業で Codex の 5 時間枠が何 % 増えたか（Codex を使わなければ省略）を書く（実行記録 `~/.codex/sessions/**.jsonl` の `rate_limits.primary.used_percent` の開始と終了の差）。モデルごとに枠の重さが違うので、トークン数だけでは比べられない。
- `avoid_models` の指定を優先する。優先候補が尽きて別のモデルを割り当てた場合は、理由と代替モデルを警告に出す。
- 実績が同じ `task_type` で 30 件以上たまったら、一発合格率が高くトークンの小さい経路へ寄せる。

## モード早見

| モード | 使いどころ | 既定ルート（作成は Claude・審査は Codex） |
|---|---|---|
| A | 前例のない設計・未確定仕様を直接処理 | 直接処理は Opus、レビューは Astra（gpt-6.3-astra） |
| B | 低〜中リスクの委任・量産 | 中リスクは Sonnet（予備は gpt-6.2-sol）。`risk: low` と `bulk: true` は Luna（gpt-6-luna、予備は gpt-5.6-luna） |
| C | 独立案の比較価値が高い | 第1案は Sonnet、第2案は Luna、比較審査は Astra |
| D | 高リスクだが仕様は明確 | 作成は Sonnet、差分レビューは Astra。作成が 2 回失敗したら作成を Opus に上げる（レビューは Astra のまま） |
| E | 型・ルール・テスト・SQLで機械処理 | モデル不使用 |
