#!/usr/bin/env node
// WordBank 開発オーケストレーションのルーター兼実績ログ。
//
// WordBank の開発・監査・バッチ処理をモード A〜E に振り分け、実績を追記する。
// 作成は Claude（Sonnet、前例のない設計は Opus）、審査は Codex の Astra、低リスクの委任と量産は Luna を優先する。
// 量の多い作成を契約枠の大きい Claude 側に置き、枠の小さい Codex は短い審査に使う（根拠は ORCHESTRATION_POLICY.md）。
//
// 使い方:
//   node tools/route.mjs decide '<task json>'     経路を決めてログへ decision を追記、task_id を出力
//   node tools/route.mjs record <task_id> '<json>' 実績（pass/fail・retry・token・limit_pct 等）を追記
//   node tools/route.mjs stats [task_type]         集計（一発合格率・平均再実行・件数）
//   node tools/route.mjs show <task_id>            そのタスクの decision と outcome を表示
//   node tools/route.mjs help
//
// task json の項目（すべて任意。risk 省略時は high として扱う）:
//   { "task_type": "impl|review|generate|analyze|experiment|migrate|fix|chore",
//     "goal": "...",                     一行の目的
//     "risk": "low|medium|high",         失敗時の影響（学習履歴/同期/教材/秘密情報は high 寄り）
//     "testable": true|false,            自動検査で合否を機械判定できるか
//     "spec_known": true|false,          受入条件が明確か
//     "novel": true|false,               前例のない設計判断を含むか
//     "bulk": true|false,                大量の構造化処理か
//     "context": "small|medium|large",   必要なコード・履歴の範囲
//     "avoid_models": ["..."] }          使わないモデル（ユーザー指定を必ず優先）
//
// JSON は引数で渡すか、省略して stdin からも読める。

import { appendFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const LOG_PATH = resolve(dirname(SCRIPT_PATH), "../docs/orchestration/routing-log.jsonl");

// 配列内は優先順。claude-opus / claude-sonnet は版を固定しない名前で、呼び出すときは別名 opus / sonnet を使う。
const ROLES = {
  design: ["claude-opus"],
  audit: ["gpt-6.3-astra", "claude-opus"],
  standard: ["claude-sonnet", "gpt-6.2-sol"],
  light: ["gpt-6-luna", "gpt-5.6-luna"],
};

// 推奨トークン幅（上限ではなく運用レンジ）。憲法どおり長文常用を避ける。
// D で作成がこの回数失敗したら、作成者を Opus に上げる（作成者とは別のモデルが審査する）。
const ESCALATE_AFTER_FAILURES = 2;

const TOKEN_BUDGET = {
  A: { input: [4000, 40000], output: [1000, 8000] },
  B: { input: [1000, 20000], output: [500, 6000] },
  C: { input: [4000, 32000], output: [1000, 8000] },
  D: { input: [2000, 24000], output: [800, 6000] },
  E: { input: [0, 2000], output: [0, 500] },
};

const norm = (v, def = "") => (v == null ? def : String(v).trim().toLowerCase());
const DEFAULT_RISK = "high";
const withoutAvoided = (models, avoid) =>
  models.filter((m) => !avoid.some((a) => m.includes(a) || a.includes(m)));

// ---- 決定論的ルーティング。上から順に最初に当たった規則を採る。 ----
export function decideMode(t) {
  const risk = norm(t.risk, DEFAULT_RISK);
  const testable = t.testable === true;
  const specKnown = t.spec_known !== false; // 既定は「仕様あり」
  const novel = t.novel === true;
  const bulk = t.bulk === true;
  const type = norm(t.task_type, "impl");

  // E: 型・ルール・テスト・SQLで機械的に処理でき、新規設計判断を含まない
  if (testable && !novel && ["chore", "analyze", "migrate"].includes(type) && risk !== "high") {
    return { mode: "E", why: "自動検査で合否判定でき、新規設計判断を含まない機械的処理" };
  }
  // A/C: 前例のない設計・未確定仕様。比較価値が高ければ C（並列比較）、そうでなければ A
  if (novel || (!specKnown && risk === "high")) {
    if (type === "experiment" || type === "analyze") {
      return { mode: "C", why: "新規性が高く、独立案の比較がトークン増を上回る" };
    }
    return { mode: "A", why: "前例のない設計・未確定仕様を高位モデルが直接処理" };
  }
  // D: 高リスクだが受入条件が明確 → 作成者と差分レビュアーを分ける
  if (risk === "high" && specKnown) {
    return { mode: "D", why: "高リスクだが仕様は明確。作成者と差分レビュアーを分離" };
  }
  // B(+E): 低〜中リスクで委任可能。量産は bulk 経路
  if (bulk) {
    return { mode: "B", why: "大量の構造化処理。単一モデルへ委任し、検査はE（バッチ）" };
  }
  return { mode: "B", why: "低〜中リスクで受入条件あり。単一モデルへ委任" };
}

// 役割の優先候補が尽きたときに使う代替候補。重要・標準・軽作業の順。
const ALL_MODELS = Object.values(ROLES).flat();

export function routeModels(mode, t) {
  const avoid = Array.isArray(t.avoid_models) ? t.avoid_models.map((m) => norm(m)) : [];
  const notes = [];
  const pickOr = (preferred, roleLabel, exclude = []) => {
    const selected = withoutAvoided(preferred.filter((m) => !exclude.includes(m)), avoid);
    if (!selected.length) {
      const fallback = withoutAvoided(ALL_MODELS, avoid).find((m) => !exclude.includes(m));
      if (fallback) selected.push(fallback);
    }
    const [first] = selected;
    if (!first) {
      notes.push(`${roleLabel}: 他の役割との重複や avoid_models の指定により、使えるモデルがない`);
    } else if (first !== preferred[0]) {
      const reason = exclude.includes(preferred[0]) ? "他の役割との重複" : "avoid_models の指定";
      const model = ROLES.light.includes(first) ? `Luna（${first}）` : first;
      notes.push(`${roleLabel}: ${reason}で第一候補を使えないため、代替に ${model} を割り当てた`);
    }
    return selected;
  };
  let result;
  switch (mode) {
    case "A": {
      const orchestrator = pickOr(ROLES.design, "orchestrator");
      result = { orchestrator, worker: [], reviewer: pickOr(ROLES.audit, "reviewer", orchestrator) };
      break;
    }
    case "C": {
      // 比較審査を取りまとめるモデルと、2 本の案を出すモデルを分ける。
      const reviewer = pickOr(ROLES.audit, "reviewer");
      const main = pickOr(ROLES.standard, "worker（第1案）", reviewer).slice(0, 1);
      const second = pickOr(ROLES.light, "worker（第2案）", [...reviewer, ...main]).slice(0, 1);
      result = { orchestrator: [...reviewer], worker: [...main, ...second], reviewer };
      break;
    }
    case "D": {
      const worker = pickOr(ROLES.standard, "worker");
      const reviewer = pickOr(ROLES.audit, "reviewer", worker);
      const escWorker = withoutAvoided(ROLES.design, avoid).filter((m) => !worker.includes(m));
      const escReviewer = withoutAvoided([...ROLES.audit, ...ROLES.standard], avoid)
        .filter((m) => !escWorker.includes(m))
        .slice(0, 1);
      result = { orchestrator: [], worker, reviewer };
      if (escWorker.length && escReviewer.length) {
        result.escalation = { after_failures: ESCALATE_AFTER_FAILURES, worker: escWorker, reviewer: escReviewer };
      }
      break;
    }
    case "E":
      result = { orchestrator: [], worker: [], reviewer: [] }; // 人手/コードのみ、モデル不使用
      break;
    case "B":
    default:
      // 低リスクと量産は Luna（枠の消費はほぼ 0）。B は AI の審査が付かないので、中リスクは Sonnet にする。
      const light = t.bulk === true || norm(t.risk, DEFAULT_RISK) === "low";
      result = { orchestrator: [], worker: pickOr(light ? ROLES.light : ROLES.standard, "worker"), reviewer: [] };
      break;
  }
  result.notes = notes;
  return result;
}

function nowIso() {
  return new Date().toISOString();
}
function genId() {
  const stamp = nowIso().replace(/[-:TZ.]/g, "").slice(2, 14);
  const rand = Math.random().toString(36).slice(2, 6);
  return `WB-${stamp}-${rand}`;
}

function appendLog(record) {
  mkdirSync(dirname(LOG_PATH), { recursive: true });
  appendFileSync(LOG_PATH, JSON.stringify(record) + "\n");
}
function readLog() {
  if (!existsSync(LOG_PATH)) return [];
  const records = [];
  let skipped = 0;
  let incomplete = 0;
  for (const line of readFileSync(LOG_PATH, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    if (
      (record?.kind === "decision" &&
        (record.task_id == null || typeof record.task_type !== "string" || typeof record.mode !== "string")) ||
      (record?.kind === "outcome" && (record.task_id == null || typeof record.pass_fail !== "string"))
    ) {
      incomplete += 1;
      continue;
    }
    if (record) records.push(record);
  }
  if (skipped) console.warn(`警告: routing-log.jsonl の不正な JSON ${skipped} 行を読み飛ばした`);
  if (incomplete) console.warn(`警告: routing-log.jsonl の必須項目が欠けた ${incomplete} 行を読み飛ばした`);
  return records;
}

function readJsonArg(arg) {
  if (arg && arg.trim()) return JSON.parse(arg);
  const stdin = readFileSync(0, "utf8");
  return stdin.trim() ? JSON.parse(stdin) : {};
}

function cmdDecide(arg) {
  const t = readJsonArg(arg);
  // 書き間違いは「高リスクでない」扱いになって審査が外れるので、ここで止める
  if (!["high", "medium", "low"].includes(norm(t.risk, DEFAULT_RISK))) throw new Error(`risk は high / medium / low のどれか: ${t.risk}`);
  if (t.avoid_models != null && !Array.isArray(t.avoid_models)) throw new Error("avoid_models は配列で指定する");
  const { mode, why } = decideMode(t);
  const models = routeModels(mode, t);
  const taskId = t.task_id || genId();
  const budget = TOKEN_BUDGET[mode];
  const record = {
    kind: "decision",
    task_id: taskId,
    ts: nowIso(),
    task_type: norm(t.task_type, "impl"),
    goal: t.goal || "",
    risk: norm(t.risk, DEFAULT_RISK),
    testable: t.testable === true,
    spec_known: t.spec_known !== false,
    novel: t.novel === true,
    bulk: t.bulk === true,
    context: norm(t.context, "medium"),
    mode,
    rationale: why,
    models,
    token_budget: budget,
    avoid_models: Array.isArray(t.avoid_models) ? t.avoid_models : [],
  };
  appendLog(record);
  console.log(`task_id: ${taskId}`);
  console.log(`mode:    ${mode}  — ${why}`);
  if (models.orchestrator.length) console.log(`orchestrator: ${models.orchestrator.join(", ")}`);
  if (models.worker.length) console.log(`worker:       ${models.worker.join(", ")}`);
  if (models.reviewer.length) console.log(`reviewer:     ${models.reviewer.join(", ")}`);
  if (models.escalation) {
    const e = models.escalation;
    console.log(`昇格:         作成が ${e.after_failures} 回失敗したら worker ${e.worker.join(", ")} / reviewer ${e.reviewer.join(", ") || "(なし)"}`);
  }
  if (mode === "E") console.log(`(モデル不使用: ルール/テスト/SQL/型で処理)`);
  for (const n of models.notes || []) console.log(`⚠ ${n}`);
  console.log(`token幅: 入力 ${budget.input[0]}–${budget.input[1]} / 出力 ${budget.output[0]}–${budget.output[1]}`);
  console.log(`記録:    ${LOG_PATH}  → node tools/route.mjs record ${taskId} '{...}'`);
}

export function normalizeOutcome(o) {
  const { pass_fail, retries = 0, handoffs = 0 } = o;
  if (!["pass", "fail", "partial"].includes(pass_fail)) {
    throw new Error("pass_fail は pass、fail、partial のいずれかを指定する");
  }
  for (const [field, count] of Object.entries({ retries, handoffs })) {
    if (!Number.isInteger(count) || count < 0) throw new Error(`${field} は 0 以上の整数を指定する`);
  }
  const tokens = { input_tokens: null, output_tokens: null };
  for (const field of Object.keys(tokens)) {
    if (!Object.hasOwn(o, field) || o[field] === null) continue;
    const count = o[field];
    if (!Number.isSafeInteger(count) || count < 0) throw new Error(`${field} は 0 以上の安全な整数を指定する`);
    tokens[field] = count;
  }

  // 5 時間枠の消費率（%）。モデルごとに枠の重さが違うため、トークン数と別に残す。
  let limit_pct = null;
  if (Object.hasOwn(o, "limit_pct") && o.limit_pct !== null) {
    if (typeof o.limit_pct !== "number" || !Number.isFinite(o.limit_pct) || o.limit_pct < 0) {
      throw new Error("limit_pct は 0 以上の数値（5 時間枠の消費率 %）を指定する");
    }
    limit_pct = o.limit_pct;
  }

  return {
    chosen_model: o.chosen_model || "",
    ...tokens,
    limit_pct,
    retries,
    handoffs,
    pass_fail,
    human_edit_distance: o.human_edit_distance == null ? null : Number(o.human_edit_distance),
    downstream_bug: o.downstream_bug === true,
    notes: o.notes || "",
  };
}

function cmdRecord(taskId, arg) {
  if (!taskId) throw new Error("task_id が必要: node tools/route.mjs record <task_id> '<json>'");
  if (!readLog().some((r) => r.kind === "decision" && r.task_id === taskId)) {
    throw new Error(`task_id ${taskId} の decision がログにない`);
  }
  const outcome = normalizeOutcome(readJsonArg(arg));
  const record = { kind: "outcome", task_id: taskId, ts: nowIso(), ...outcome };
  appendLog(record);
  console.log(`recorded outcome for ${taskId}: ${record.pass_fail} (retries ${record.retries})`);
}

export function summarizeStats(log, filterType) {
  const decisions = new Map();
  const outcomes = new Map();
  for (const r of log) {
    if (r.kind === "decision") decisions.set(r.task_id, r);
    if (r.kind === "outcome") outcomes.set(r.task_id, r);
  }
  if (filterType) {
    const type = norm(filterType);
    for (const [taskId, decision] of decisions) {
      if (decision.task_type !== type) decisions.delete(taskId);
    }
  }
  const rows = new Map(); // key = task_type|mode
  for (const r of outcomes.values()) {
    const d = decisions.get(r.task_id);
    if (!d) continue;
    const key = `${d.task_type}|${d.mode}`;
    const row = rows.get(key) || { type: d.task_type, mode: d.mode, n: 0, firstPass: 0, retries: 0, bugs: 0 };
    row.n += 1;
    if (r.pass_fail === "pass" && r.retries === 0) row.firstPass += 1;
    row.retries += r.retries || 0;
    if (r.downstream_bug) row.bugs += 1;
    rows.set(key, row);
  }
  return { rows: [...rows.values()], decisionCount: decisions.size };
}

function cmdStats(filterType) {
  const { rows, decisionCount } = summarizeStats(readLog(), filterType);
  if (!rows.length) {
    console.log("まだ集計できる outcome がない（record で実績を追記すると集計される）。");
    console.log(`decisions のみ: ${decisionCount} 件`);
    return;
  }
  console.log("task_type | mode | 件数 | 一発合格率 | 平均再実行 | 後工程バグ");
  console.log("----------|------|------|-----------|-----------|----------");
  for (const row of rows.sort((a, b) => b.n - a.n)) {
    const passRate = row.n ? Math.round((row.firstPass / row.n) * 100) : 0;
    const avgRetry = row.n ? (row.retries / row.n).toFixed(1) : "0";
    console.log(
      `${row.type.padEnd(9)} | ${row.mode.padEnd(4)} | ${String(row.n).padStart(4)} | ${String(passRate + "%").padStart(9)} | ${String(avgRetry).padStart(9)} | ${String(row.bugs).padStart(8)}`,
    );
  }
  console.log("\n目安: 同じ task_type で 30 件以上たまったら、一発合格率が高くトークンの小さい経路へ寄せる。");
}

function cmdShow(taskId) {
  const log = readLog().filter((r) => r.task_id === taskId);
  if (!log.length) return console.log(`${taskId} の記録はない。`);
  const outcomes = log.filter((r) => r.kind === "outcome");
  for (const r of log) {
    if (outcomes.length > 1 && r === outcomes.at(-1)) console.log("採用結果（ログの最後の outcome）");
    console.log(JSON.stringify(r, null, 2));
  }
}

const HELP = `WordBank 開発オーケストレーションのルーター兼実績ログ

  node tools/route.mjs decide '<task json>'      経路(A〜E)を決めてログに記録し task_id を出力
  node tools/route.mjs record <task_id> '<json>' 実績(pass_fail/retries/tokens/limit_pct 等)を追記
  node tools/route.mjs stats [task_type]         一発合格率・平均再実行・後工程バグを集計
  node tools/route.mjs show <task_id>            そのタスクの decision/outcome を表示

task json 例:
  { "task_type":"impl", "goal":"CSVをsense形式へ変換", "risk":"medium",
    "testable":true, "spec_known":true, "novel":false, "bulk":false, "context":"medium" }

モード: A=高位直接 / B=単一委任 / C=並列比較 / D=作成者+レビュアー分離 / E=ルール・テストのみ
方針は docs/orchestration/ を参照。`;

function main() {
  const [cmd, a, b] = process.argv.slice(2);
  try {
    switch (cmd) {
      case "decide":
        return cmdDecide(a);
      case "record":
        return cmdRecord(a, b);
      case "stats":
        return cmdStats(a);
      case "show":
        return cmdShow(a);
      case "help":
      case "--help":
      case "-h":
      case undefined:
        return console.log(HELP);
      default:
        console.error(`unknown command: ${cmd}\n`);
        console.log(HELP);
        process.exit(2);
    }
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(1);
  }
}

if (import.meta.main ?? (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH)) main();
