import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const html = readFileSync(new URL("../publish/index.html", import.meta.url), "utf8");

function extractFunction(name) {
  const start = html.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `function ${name} が見つかること`);
  const end = html.indexOf("\n}", start);
  assert.ok(end >= 0, `function ${name} の終わりが見つかること`);
  return html.slice(start + 1, end + 2);
}

const reducedMotion = extractFunction("prefersReducedMotion");
const navigateStep = extractFunction("navigateStep");

function navigateHarness({ active = "import", reduced = false, startViewTransition } = {}) {
  const calls = [];
  const document = { documentElement: { dataset: {} } };
  if (startViewTransition) document.startViewTransition = startViewTransition;
  const context = {
    document,
    window: { matchMedia: () => ({ matches: reduced }) },
    setActiveStep: (id, options) => calls.push([id, options]),
  };
  new vm.Script(`let activeStepId = ${JSON.stringify(active)};\nconst STEP_IDS = ["import", "library", "quiz", "stats", "settings"];\n${reducedMotion}\n${navigateStep}\nglobalThis.__navigateStep = navigateStep;`).runInNewContext(context);
  return { ...context, calls, navigate: (id, options) => context.__navigateStep(id, options) };
}

test("navigateStep は View Transitions が無ければ直接切り替える", () => {
  const harness = navigateHarness();
  harness.navigate("quiz", { scroll: true });
  assert.deepEqual(harness.calls, [["quiz", { scroll: true }]]);
});

test("navigateStep は視差効果を減らす設定なら View Transitions を使わない", () => {
  let transitions = 0;
  const harness = navigateHarness({ reduced: true, startViewTransition: () => { transitions += 1; } });
  harness.navigate("quiz");
  assert.equal(transitions, 0);
  assert.equal(harness.calls.length, 1);
});

test("navigateStep はタブ方向を設定し、遷移完了後に消す", async () => {
  for (const [active, target, direction] of [["import", "quiz", "forward"], ["settings", "library", "back"]]) {
    let finish;
    const finished = new Promise((resolve) => { finish = resolve; });
    let dataset;
    const harness = navigateHarness({
      active,
      startViewTransition: (callback) => {
        callback();
        dataset = harness.document.documentElement.dataset;
        return { finished };
      },
    });
    harness.navigate(target);
    assert.equal(dataset.stepDir, direction);
    finish();
    await finished;
    await Promise.resolve();
    assert.equal(dataset.stepDir, undefined);
  }
});

test("navigateStep は同じタブなら View Transitions を使わない", () => {
  let transitions = 0;
  const harness = navigateHarness({ active: "quiz", startViewTransition: () => { transitions += 1; } });
  harness.navigate("quiz");
  assert.equal(transitions, 0);
  assert.equal(harness.calls.length, 1);
});

test("ステップタブと表示中パネルに View Transition 名がある", () => {
  assert.match(html, /\.step-tab\.active\s*\{[^}]*view-transition-name:\s*step-tab-active;/s);
  assert.match(html, /\[data-step-panel\]:not\(\[hidden\]\)\s*\{[^}]*view-transition-name:\s*step-panel;/s);
});

test("countUp は動きを減らす設定ならすぐ最終値を表示する", () => {
  const el = { textContent: "" };
  new vm.Script(`${reducedMotion}\n${extractFunction("countUp")}\ncountUp(el, 12, 600);`).runInNewContext({
    el,
    window: { matchMedia: () => ({ matches: true }) },
    requestAnimationFrame: () => assert.fail("視差効果を減らす設定では RAF を使わない"),
  });
  assert.equal(el.textContent, "12");
});

test("countUp は requestAnimationFrame の最後に正確な最終値を表示する", () => {
  const el = { textContent: "" };
  const callbacks = [];
  new vm.Script(`${reducedMotion}\n${extractFunction("countUp")}\ncountUp(el, 13, 600);`).runInNewContext({
    el,
    window: { matchMedia: () => ({ matches: false }) },
    requestAnimationFrame: (callback) => callbacks.push(callback),
  });
  assert.equal(el.textContent, "0");
  callbacks.shift()(100);
  callbacks.shift()(400);
  const finish = callbacks.shift();
  assert.equal(typeof finish, "function");
  finish(700);
  assert.equal(el.textContent, "13");
});

test("burstSparks は動きを減らす設定なら火花を追加しない", () => {
  let appended = 0;
  new vm.Script(`${reducedMotion}\n${extractFunction("burstSparks")}\nburstSparks({});`).runInNewContext({
    window: { matchMedia: () => ({ matches: true }) },
    document: { body: { append: () => { appended += 1; } } },
  });
  assert.equal(appended, 0);
});
