import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decideMode, normalizeOutcome, routeModels, summarizeStats } from "./route.mjs";

const ASTRA = "gpt-6.3-astra";
const OPUS = "claude-opus";
const SONNET = "claude-sonnet";
const SOL = "gpt-6.2-sol";
const LUNA = "gpt-6-luna";
const LUNA_BACKUP = "gpt-5.6-luna";

function routeFixture(t, records) {
  const dir = mkdtempSync(join(tmpdir(), "wordsnap-route-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "tools", "route.mjs");
  const log = join(dir, "docs", "orchestration", "routing-log.jsonl");
  mkdirSync(join(dir, "tools"));
  mkdirSync(join(dir, "docs", "orchestration"), { recursive: true });
  copyFileSync(new URL("./route.mjs", import.meta.url), script);
  writeFileSync(log, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  return { log, run: (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" }) };
}

test("A・B・C・D・E を既定のモデルに割り当てる", () => {
  const expected = {
    A: { orchestrator: [OPUS], worker: [], reviewer: [ASTRA] },
    B: { orchestrator: [], worker: [SONNET, SOL], reviewer: [] },
    C: { orchestrator: [ASTRA, OPUS], worker: [SONNET, LUNA], reviewer: [ASTRA, OPUS] },
    D: {
      orchestrator: [],
      worker: [SONNET, SOL],
      reviewer: [ASTRA, OPUS],
      escalation: { after_failures: 2, worker: [OPUS], reviewer: [ASTRA] },
    },
    E: { orchestrator: [], worker: [], reviewer: [] },
  };
  for (const [mode, roles] of Object.entries(expected)) {
    assert.deepEqual(routeModels(mode, {}), { ...roles, notes: [] }, mode);
  }
  assert.deepEqual(routeModels("B", { bulk: true }).worker, [LUNA, LUNA_BACKUP]);
  const backupTask = { avoid_models: [LUNA] };
  assert.deepEqual(routeModels("B", { ...backupTask, bulk: true }).worker, [LUNA_BACKUP]);
  assert.deepEqual(routeModels("C", backupTask).worker, [SONNET, LUNA_BACKUP]);
});

test("代替モデルを含めて、作成者とレビュアーを別モデルにする", () => {
  const modelIds = [OPUS, ASTRA, SONNET, SOL, LUNA, LUNA_BACKUP];
  for (let mask = 0; mask < 2 ** modelIds.length; mask += 1) {
    const avoid_models = modelIds.filter((_, index) => mask & (1 << index));
    for (const mode of ["A", "B", "C", "D", "E"]) {
      const { orchestrator, worker, reviewer, escalation } = routeModels(mode, { avoid_models });
      const authors = mode === "A" ? orchestrator : worker;
      const assignments = [...authors, ...reviewer];
      assert.equal(new Set(assignments).size, assignments.length, mode);
      assert.ok(assignments.every((model) => !avoid_models.includes(model)), mode);
      if (!escalation) continue;
      const escalated = [...escalation.worker, ...escalation.reviewer];
      assert.equal(new Set(escalated).size, escalated.length, "escalation");
      assert.ok(escalated.every((model) => !avoid_models.includes(model)), "escalation");
    }
  }
});

test("Opus を避けると A は Astra が処理し、役割重複で Sonnet がレビューすると警告する", () => {
  const { orchestrator, reviewer, notes } = routeModels("A", { avoid_models: ["opus"] });
  assert.deepEqual(orchestrator, [ASTRA]);
  assert.deepEqual(reviewer, [SONNET]);
  assert.ok(notes.some((note) => /orchestrator.*avoid_models.*gpt-6\.3-astra/.test(note)));
  assert.ok(notes.some((note) => /reviewer.*重複.*claude-sonnet/.test(note)));
});

test("risk を省略した機械検証可能な移行は D に振り分ける", () => {
  const task = { task_type: "migrate", testable: true };
  assert.equal(decideMode(task).mode, "D");
  assert.equal(decideMode({ ...task, risk: "low" }).mode, "E");
});

test("pass かつ retries が明示的に 0 の場合だけ一発合格に数える", () => {
  const outcomes = [
    { pass_fail: "pass", retries: 0 },
    { pass_fail: "pass", retries: 2 },
    { pass_fail: "pass" },
    { pass_fail: "partial", retries: 0 },
  ];
  const log = outcomes.flatMap((outcome, task_id) => [
    { kind: "decision", task_id, task_type: "impl", mode: "B" },
    { kind: "outcome", task_id, ...outcome },
  ]);
  assert.deepEqual(summarizeStats(log).rows, [
    { type: "impl", mode: "B", n: 4, firstPass: 1, retries: 2, bugs: 0 },
  ]);
});

test("同じ task_id の outcome はログの最後の 1 行で集計する", () => {
  const log = [
    { kind: "decision", task_id: "a", task_type: "fix", mode: "D" },
    { kind: "outcome", task_id: "a", pass_fail: "fail", retries: 3, downstream_bug: true },
    { kind: "outcome", task_id: "a", pass_fail: "pass", retries: 0 },
    { kind: "outcome", task_id: "orphan", pass_fail: "pass", retries: 0 },
  ];
  assert.deepEqual(summarizeStats(log).rows, [
    { type: "fix", mode: "D", n: 1, firstPass: 1, retries: 0, bugs: 0 },
  ]);
  assert.deepEqual(summarizeStats(log, "impl").rows, []);
});

test("実績の結果・回数・トークン数を追記前に検証する", () => {
  for (const pass_fail of ["pass", "fail", "partial"]) {
    const outcome = normalizeOutcome({ pass_fail });
    assert.equal(outcome.pass_fail, pass_fail);
    assert.equal(outcome.retries, 0);
    assert.equal(outcome.handoffs, 0);
  }
  for (const pass_fail of [undefined, "unknown", "PASS"]) {
    assert.throws(() => normalizeOutcome({ pass_fail }), /pass_fail/);
  }
  for (const field of ["retries", "handoffs"]) {
    for (const count of [-1, 1.5, "1", null]) {
      assert.throws(() => normalizeOutcome({ pass_fail: "pass", [field]: count }), new RegExp(field));
    }
    assert.equal(normalizeOutcome({ pass_fail: "pass", [field]: 2 })[field], 2);
  }
  for (const field of ["input_tokens", "output_tokens"]) {
    assert.throws(() => normalizeOutcome({ pass_fail: "pass", [field]: -1 }), new RegExp(field));
    assert.equal(normalizeOutcome({ pass_fail: "pass", [field]: 100 })[field], 100);
  }
});

test("必須項目が欠けたログ行は警告して読み飛ばし、unknown の実績は読む", (t) => {
  const { run } = routeFixture(t, [
    { kind: "decision", task_id: "valid", task_type: "fix", mode: "B" },
    { kind: "decision", task_type: "fix", mode: "B" },
    { kind: "decision", task_id: "missing-type", mode: "B" },
    { kind: "decision", task_id: "missing-mode", task_type: "fix" },
    { kind: "outcome", pass_fail: "pass", retries: 0 },
    { kind: "outcome", task_id: "valid", pass_fail: "unknown", retries: 2 },
    { kind: "outcome", task_id: "valid", retries: 7 },
  ]);
  const result = run("stats");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /警告.*必須項目.*5 行/);
  assert.match(result.stdout, /^fix\s+\| B\s+\|\s+1 \|\s+0% \|\s+2\.0/m);
});

test("Luna の第一候補を避けたら予備モデルと理由を notes に記録する", () => {
  for (const mode of ["B", "C"]) {
    const { worker, notes } = routeModels(mode, { bulk: true, avoid_models: [LUNA] });
    assert.equal(worker.at(-1), LUNA_BACKUP);
    assert.match(notes.join("\n"), /worker.*avoid_models.*gpt-5\.6-luna/, mode);
  }
});

test("トークン数は 0 を保持し、省略と null を除いて安全な整数だけを受け付ける", () => {
  const outcome = { pass_fail: "pass" };
  for (const field of ["input_tokens", "output_tokens"]) {
    assert.equal(normalizeOutcome(outcome)[field], null);
    assert.equal(normalizeOutcome({ ...outcome, [field]: null })[field], null);
    assert.equal(normalizeOutcome({ ...outcome, [field]: 0 })[field], 0);
    assert.equal(normalizeOutcome({ ...outcome, [field]: Number.MAX_SAFE_INTEGER })[field], Number.MAX_SAFE_INTEGER);
    for (const count of [undefined, -1, 1.5, "1", "", false, [], Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => normalizeOutcome({ ...outcome, [field]: count }), new RegExp(field));
    }
  }
});

test("record は同じ task_id の decision がなければ追記せずエラー終了する", (t) => {
  const { log, run } = routeFixture(t, [
    { kind: "decision", task_id: "known", task_type: "fix", mode: "B" },
    { kind: "outcome", task_id: "orphan", pass_fail: "unknown" },
  ]);
  const before = readFileSync(log, "utf8");
  const result = run("record", "orphan", '{"pass_fail":"pass"}');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /error:.*orphan.*decision/);
  assert.equal(readFileSync(log, "utf8"), before);
});

test("stats は task_type で絞った decision 件数を表示する", () => {
  const log = [
    { kind: "decision", task_id: "a", task_type: "fix", mode: "B" },
    { kind: "decision", task_id: "b", task_type: "impl", mode: "B" },
    { kind: "outcome", task_id: "b", pass_fail: "pass", retries: 0 },
  ];
  assert.deepEqual(summarizeStats(log, " FIX "), { rows: [], decisionCount: 1 });
});

test("B は risk が low か量産なら Luna、medium と省略（high 扱い）は Sonnet に振り分ける", () => {
  assert.deepEqual(routeModels("B", { risk: "low" }).worker, [LUNA, LUNA_BACKUP]);
  assert.deepEqual(routeModels("B", { risk: " LOW " }).worker, [LUNA, LUNA_BACKUP]);
  assert.deepEqual(routeModels("B", { risk: "medium" }).worker, [SONNET, SOL]);
  assert.deepEqual(routeModels("B", { risk: "medium", bulk: true }).worker, [LUNA, LUNA_BACKUP]);
  assert.deepEqual(routeModels("B", {}).worker, [SONNET, SOL]);
});

test("Codex か Claude の片方が使えなくても、D の作成と審査が埋まる", () => {
  const noCodex = routeModels("D", { avoid_models: ["gpt"] });
  assert.deepEqual([noCodex.worker, noCodex.reviewer], [[SONNET], [OPUS]]);
  assert.deepEqual(noCodex.escalation, { after_failures: 2, worker: [OPUS], reviewer: [SONNET] });
  const noClaude = routeModels("D", { avoid_models: ["claude"] });
  assert.deepEqual([noClaude.worker, noClaude.reviewer], [[SOL], [ASTRA]]);
  assert.equal(noClaude.escalation, undefined);
});

test("limit_pct は省略・null を null とし、0 以上の有限な数値だけを受け付ける", () => {
  const outcome = { pass_fail: "pass" };
  assert.equal(normalizeOutcome(outcome).limit_pct, null);
  assert.equal(normalizeOutcome({ ...outcome, limit_pct: null }).limit_pct, null);
  assert.equal(normalizeOutcome({ ...outcome, limit_pct: 0 }).limit_pct, 0);
  assert.equal(normalizeOutcome({ ...outcome, limit_pct: 43.5 }).limit_pct, 43.5);
  for (const v of [-1, "7", NaN, Infinity, undefined, true]) {
    assert.throws(() => normalizeOutcome({ ...outcome, limit_pct: v }), /limit_pct/);
  }
});

test("decide は risk の書き間違いと配列でない avoid_models を記録せずに断る", (t) => {
  const { log, run } = routeFixture(t, []);
  const before = readFileSync(log, "utf8");
  for (const input of [{ risk: "critical" }, { risk: "高" }, { risk: "hihg" }, { avoid_models: "gpt" }]) {
    assert.notEqual(run("decide", JSON.stringify(input)).status, 0, JSON.stringify(input));
  }
  assert.equal(readFileSync(log, "utf8"), before);
  assert.equal(run("decide", JSON.stringify({ risk: "HIGH", avoid_models: ["gpt"] })).status, 0);
});
