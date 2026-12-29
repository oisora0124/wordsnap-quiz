// 画面と案内の手直し: タブ切替の位置、空の端末の設定、背面の inert、閉じられる注意、色の濃さ。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../publish/index.html", import.meta.url), "utf8");

// トップレベルの関数は行頭の "}" で閉じる
function fn(name) {
  const start = html.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, name);
  return html.slice(start, html.indexOf("\n}\n", start) + 3);
}

function stepSandbox(position) {
  const moved = [];
  const nav = { scrollIntoView: () => moved.push("nav") };
  const tabs = ["quiz", "library"].map((id) => ({
    dataset: { stepTab: id },
    classList: { active: id === "quiz", contains() { return this.active; }, toggle(_, on) { this.active = on; } },
    setAttribute() {},
    closest: () => nav,
  }));
  const context = {
    STEP_IDS: ["quiz", "library"],
    elements: { stepTabs: tabs, stepPanels: [] },
    activeStepId: "quiz",
    currentQuiz: null,
    dirtyPanels: new Set(),
    getComputedStyle: () => ({ position }),
    window: { scrollTo: (to) => moved.push(to.top) },
    prefersReducedMotion: () => true,
    invalidateLibraryMetadataWork() {}, clearAutoNextTimer() {}, stopQuizTimer() {},
    syncSafeShareStripVisibility() {}, syncV2BackupStripVisibility() {}, renderDirtyActivePanel() {},
    scheduleAutoNextIfNeeded() {}, scheduleLibraryMetadataBackfill() {}, playSound() {},
    saveSetting() {},
    ACTIVE_STEP_KEY: "step",
  };
  runInNewContext(fn("setActiveStep"), context);
  return { context, moved };
}

test("タブで別の画面へ移ると先頭を見せ、同じタブや移動指定の無い切替では動かさない", () => {
  for (const [position, expected] of [["fixed", 0], ["static", "nav"]]) {
    const { context, moved } = stepSandbox(position);
    context.setActiveStep("quiz", { scroll: true });
    context.setActiveStep("library");
    assert.deepEqual(moved, []);
    context.setActiveStep("quiz", { scroll: true });
    assert.deepEqual(moved, [expected]);
  }
  // 特定の欄へ送る導線は、後回しになるタブの click ではなく直接切り替える
  assert.match(fn("openSyncV2Section"), /setActiveStep\("settings"\);[\s\S]*scrollIntoView/);
});

function identityUi(identity, search = "") {
  const make = (ui, inTools = false) => ({ ui, hidden: null, closest: () => (inTools ? {} : null) });
  const legacy = make("legacy");
  const tools = make("legacy", true);
  const native = make("v2-native");
  const context = {
    elements: {},
    window: { location: { search } },
    refreshAiKeySyncToggleVisibility() {},
    document: {
      querySelector: () => null,
      querySelectorAll: (selector) => (selector.includes('"legacy"') ? [legacy, tools] : [native]),
    },
  };
  runInNewContext(fn("applySyncIdentityUi"), context);
  context.applySyncIdentityUi(identity);
  return [legacy.hidden, tools.hidden, native.hidden];
}

test("同期先の無い端末には旧方式の案内を出さず、キーの貼り付けと ?w= の警告は残す", () => {
  const none = { isV2Native: false, legacyId: "", roomId: "" };
  assert.deepEqual(identityUi(none), [true, false, false]);
  assert.deepEqual(identityUi(none, "?w=ws_x"), [false, false, true]);
  assert.deepEqual(identityUi({ ...none, legacyId: "ws_x" }), [false, false, true]);
  assert.match(fn("renderV2CredentialUi"), /Boolean\(active\) \|\| !syncRequestRoute\(\)\.legacyId/);
});

test("モーダルが開いている間だけ背面を inert にする", () => {
  let open = true;
  const main = {};
  const classes = [];
  const context = {
    document: {
      body: { classList: { toggle: (_, on) => classes.push(on) } },
      querySelector: (selector) => (selector === "main" ? main : open ? {} : null),
    },
  };
  runInNewContext(fn("syncModalState"), context);
  context.syncModalState();
  assert.equal(main.inert, true);
  open = false;
  context.syncModalState();
  assert.equal(main.inert, false);
  assert.deepEqual(classes, [true, false]);
  // 戻し先へ focus する前に解除する
  for (const name of ["completeTutorial", "dismissV2Announce", "dismissRecoveryPrompt", "closePasskeyDialog"]) {
    const body = fn(name);
    assert.ok(body.indexOf("syncModalState()") < body.indexOf("?.focus?.()"), name);
  }
});

test("別タブの注意は閉じたら同じタブでは出し直さず、新しいタブが増えたら出す", () => {
  const notice = { hidden: true };
  let channel;
  runInNewContext(`${fn("startOtherTabWatch")}\nstartOtherTabWatch();`, {
    elements: { otherTabNotice: notice },
    createId: () => "me",
    window: { addEventListener() {} },
    BroadcastChannel: class {
      constructor() { channel = this; }
      postMessage() {}
    },
  });
  const receive = (type, id) => channel.onmessage({ data: { type, id } });
  receive("hello", "a");
  assert.equal(notice.hidden, false);
  notice.hidden = true; // 「閉じる」
  receive("here", "a");
  assert.equal(notice.hidden, true);
  receive("hello", "b");
  assert.equal(notice.hidden, false);
});

test("単語が無い間は一覧の道具を隠し、入ったら戻す", () => {
  const source = fn("renderSavedWords");
  const loop = source.slice(source.indexOf("  for (const tool of ["), source.indexOf("  if (words.length === 0) {"));
  const tools = [{}, {}, {}];
  const context = {
    appState: { words: [] },
    elements: {
      bulkActionsToggle: tools[0],
      wordSearchInput: { closest: () => tools[1] },
      wordSortSelect: { closest: () => tools[2] },
    },
  };
  runInNewContext(loop, context);
  assert.deepEqual(tools.map((t) => t.hidden), [true, true, true]);
  context.appState.words = [{}];
  runInNewContext(loop, context);
  assert.deepEqual(tools.map((t) => t.hidden), [false, false, false]);
});

test("CEFR バッジは白文字で 4.5:1 以上", () => {
  const luminance = (hex) => [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  for (const level of ["A1", "A2", "B1", "B2", "C1", "C2"]) {
    const hex = html.match(new RegExp(`\\.cefr-${level} \\{ background: (#[0-9a-f]{6})`))[1];
    assert.ok(1.05 / (luminance(hex) + 0.05) >= 4.5, level);
  }
});

test("復元の案内は「はじめる」が先で、引き継ぎコードの帯は出題中に隠す", () => {
  assert.match(html, />はじめる<\/button>\s*<button id="recoveryPromptRestoreButton"[^>]*>以前のデータを引き継ぐ</);
  assert.match(html, /body\.quiz-active \.v2-backup-strip \{\s*display: none;/);
  assert.match(html, />控え方を見る</);
});
