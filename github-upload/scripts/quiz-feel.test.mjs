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
    elements: { stepPanels: ["import", "library", "quiz", "stats", "settings"].map((stepPanel) => ({ dataset: { stepPanel } })) },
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

test("navigateStep は行き先の画面だけに向きを付け、中断されてもエラーにしない", async () => {
  for (const [active, target, direction] of [["import", "quiz", "forward"], ["settings", "library", "back"]]) {
    const harness = navigateHarness({
      active,
      startViewTransition: (callback) => {
        callback();
        return { ready: Promise.reject(new Error("Transition was skipped")) };
      },
    });
    harness.navigate(target);
    await new Promise((resolve) => setImmediate(resolve)); // 未処理の拒否ならここでテストが落ちる
    assert.equal(harness.calls.length, 1);
    for (const panel of harness.elements.stepPanels) {
      assert.equal(panel.dataset.stepEnter, panel.dataset.stepPanel === target ? direction : undefined);
    }
  }
});

test("navigateStep は同じタブなら View Transitions を使わない", () => {
  let transitions = 0;
  const harness = navigateHarness({ active: "quiz", startViewTransition: () => { transitions += 1; } });
  harness.navigate("quiz");
  assert.equal(transitions, 0);
  assert.equal(harness.calls.length, 1);
});

test("切り替え中もタップできるよう、View Transitions の対象はタブの下地だけにする", () => {
  assert.match(html, /\.step-tab\.active\s*\{[^}]*view-transition-name:\s*step-tab-active;/s);
  assert.match(html, /\nhtml\s*\{\s*view-transition-name:\s*none;/);
  assert.match(html, /html::view-transition\s*\{\s*pointer-events:\s*none;/);
  assert.deepEqual([...html.matchAll(/view-transition-name:\s*([\w-]+)/g)].map((m) => m[1]).sort(), ["none", "step-tab-active"]);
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

test("updateStreakOnAnswer は日数が増えたときだけバッジを動かす", () => {
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const dateKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const classes = new Set();
  let bumpAdds = 0;
  const badge = {
    offsetWidth: 10,
    classList: {
      add: (name) => { if (name === "streak-bump") bumpAdds += 1; classes.add(name); },
      remove: (name) => classes.delete(name),
    },
  };
  const context = {
    appState: { streak: { count: 4, last: dateKey(yesterday), best: 4 } },
    elements: { streakBadge: badge },
    renderStreakBadge() {},
  };
  new vm.Script(`${extractFunction("localDateString")}\n${extractFunction("normalizeStreak")}\n${extractFunction("updateStreakOnAnswer")}`).runInNewContext(context);
  context.updateStreakOnAnswer();
  assert.equal(context.appState.streak.count, 5);
  assert.ok(classes.has("streak-bump"), "日数が増えた初回の回答でクラスを付ける");
  assert.equal(bumpAdds, 1);
  context.updateStreakOnAnswer();
  assert.equal(context.appState.streak.count, 5);
  assert.equal(bumpAdds, 1, "同日の2回目はクラスを付け直さない");
});

test("openStreakPanel は視差効果を減らす設定では stats-enter を付けない", () => {
  const classes = new Set();
  const panel = { hidden: true, scrollIntoView() {} };
  const grid = {
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
    querySelectorAll: () => [],
  };
  const context = {
    elements: { streakPanel: panel, streakBadge: { setAttribute() {} }, statsGrid: grid },
    trackUsage() {},
    localDateString: () => "2026-12-22",
    renderStreakBadge() {},
    renderStreakCalendar() {},
    prefersReducedMotion: () => true,
    updateQuizControls() {},
    statsDeckIds: new Set(),
    statsFilterOpen: false,
    statsCefrGuideOpen: false,
    statsFilter: { dataset: {} },
    clearTimeout() {},
    setTimeout() { assert.fail("動きを減らす設定ではタイマーを作らない"); },
  };
  new vm.Script(`let statsEnterTimer = 0;\n${extractFunction("openStreakPanel")}`).runInNewContext(context);
  context.openStreakPanel();
  assert.equal(panel.hidden, false);
  assert.ok(!classes.has("stats-enter"));
});

test("7日平均の polyline に pathLength=1 がある", () => {
  assert.match(html, /<polyline\b[^>]*\bpathLength="1"[^>]*vector-effect="non-scaling-stroke"/);
});
