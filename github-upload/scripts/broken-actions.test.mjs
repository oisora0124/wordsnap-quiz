// 「押しても動かない／誤った結果になる」不具合の回帰テスト。公開HTML内の実コードを抽出して動かす。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../publish/index.html", import.meta.url), "utf8");

// 行頭の宣言から、同じ字下げの閉じ括弧の行までを取り出す。
function block(head, close) {
  const start = html.indexOf(head);
  assert.ok(start >= 0, `${head} が見つかること`);
  return html.slice(start, html.indexOf(close, start) + close.length);
}
const fn = (name) => block(html.includes(`\nasync function ${name}(`) ? `\nasync function ${name}(` : `\nfunction ${name}(`, "\n}\n");
const run = (ctx, ...sources) => { vm.createContext(ctx); vm.runInContext(sources.join("\n"), ctx); return ctx; };

// addEventListener に渡している式を、本物の行ごと取り出して受け取る。
function listen(ctx, button, close) {
  let handler;
  ctx.elements ??= {};
  ctx.elements[button] = { addEventListener: (_type, f) => { handler = f; } };
  if (!ctx.__run) run(ctx);
  vm.runInContext(block(`elements.${button}?.addEventListener(`, close), ctx);
  return handler;
}

test("「苦手だけ解く」は Event を単語の配列として渡さない", () => {
  let ids;
  const ctx = { difficultQuizWords: () => [{ id: "w1" }], startReview: (v) => { ids = v; }, setStatus: () => {} };
  run(ctx, fn("startDifficultQuiz"));
  ctx.__run = true;
  const click = listen(ctx, "difficultQuizButton", ";\n");
  click({ type: "click" });
  assert.deepEqual([...ids], ["w1"]);
});

test("辞書キャッシュは constructor のような単語でも壊れない", async () => {
  const entry = [{ word: "constructor", phonetic: "/kənˈstɹʌktə/", meanings: [] }];
  const ctx = {
    window: {}, AbortController, setTimeout, clearTimeout,
    fetch: async () => ({ ok: true, status: 200, json: async () => entry }),
  };
  run(ctx, block("const Enrich = (() => {", "\n})();\n"), "globalThis.__e = Enrich;");
  const pron = await ctx.__e.fetch("pronunciation", "constructor");
  assert.equal(JSON.stringify(pron.texts), '["/kənˈstɹʌktə/"]');
});

test("単語がキーの表は constructor を継承プロパティと取り違えない（CEFR・削除記録）", () => {
  const ctx = { localStorage: { getItem: () => null, setItem() {} }, DELETION_TTL_MS: 1e15 };
  run(ctx, block("const Cefr = (() => {", "\n})();\n"), fn("sanitizeDeletions"), "globalThis.__c = Cefr;");
  assert.equal(ctx.__c.peek("constructor"), null);
  const deletions = ctx.sanitizeDeletions({}, 1);
  assert.equal(deletions.constructor, undefined);
});

test("確信度モードを途中で終えると、採点済みの枚数を分母にする", () => {
  let message;
  const ctx = {
    elements: {}, clearAutoNextTimer() {}, renderQuiz() {}, setStatus: (m) => { message = m; },
    flashcardSession: { index: 1, knownIds: ["a", "b"], midIds: [], unknownIds: [] },
  };
  listen(ctx, "exitQuizButton", "\n});\n")();
  assert.match(message, /2語中2語/);
});

// keydown ハンドラを、押した要素を指定して動かす
function keydown({ key, control = null, inChoices = false, dialog = false, flashcard = false, step = "quiz", prevented = false, answered = true, panel = false }) {
  const done = [];
  let handler;
  const ctx = {
    document: {
      addEventListener: (_t, f) => { handler = f; },
      querySelector: () => (dialog ? {} : null),
    },
    elements: {
      tutorialBackdrop: { hidden: true },
      choices: { querySelectorAll: () => [], contains: () => inChoices },
      nextQuizButton: { hidden: false, click: () => done.push("next") },
      dontKnowButton: { hidden: true },
    },
    activeStepId: step,
    flashcardSession: flashcard ? {} : null,
    flashcardRevealed: false,
    flashcardSessionConfidenceMode: () => false,
    flipFlashcard: () => done.push("flip"),
  };
  ctx.currentQuiz = { answered };
  ctx.elements.streakPanel = { hidden: !panel, contains: () => panel === "focused" };
  if (control === "card") {
    ctx.flashcardRevealed = true;
    ctx.flashcardSessionConfidenceMode = () => true;
    ctx.advanceFlashcard = () => done.push("advance");
  }
  run(ctx, block('document.addEventListener("keydown", (event) => {\n  //', "\n});\n"));
  const element = control && {
    matches: () => control === "current-tab",
    closest: () => null,
  };
  if (control === "card") ctx.elements.flashcardFlipButton = element;
  handler({ key, defaultPrevented: prevented, preventDefault() {}, target: { tagName: "BUTTON", closest: () => element } });
  return done;
}

test("ダイアログが開いている間は、背後をキー操作しない", () => {
  assert.deepEqual(keydown({ key: "Enter", dialog: true }), []);
});

test("フォーカス中のボタンの Enter / Space は横取りしない（選択肢と開いている手順タブは例外）", () => {
  assert.deepEqual(keydown({ key: "Enter", control: "button" }), []);
  assert.deepEqual(keydown({ key: " ", control: "button", flashcard: true }), []);
  assert.deepEqual(keydown({ key: "Enter", control: "button", inChoices: true }), ["next"]);
  assert.deepEqual(keydown({ key: "Enter", control: "current-tab" }), ["next"]);
  assert.deepEqual(keydown({ key: "n", control: "button" }), ["next"]);
  assert.deepEqual(keydown({ key: " ", flashcard: true }), ["flip"]);
});

test("画面設定の保存が容量超過で失敗しても、表示は切り替わる", () => {
  const done = [];
  const ctx = {
    THEME_KEY: "t", SOUND_KEY: "s",
    localStorage: { getItem: () => null, setItem() { throw new Error("quota"); } },
    document: { documentElement: { getAttribute: () => "light" } },
    applyTheme: (m) => done.push(m), refreshAutoThemeWatch() {}, playSound() {},
    applySoundEnabled: (v) => done.push(v),
  };
  run(ctx, "let unsavedSound = null;", fn("saveSetting"), fn("soundEnabled"), fn("toggleTheme"), fn("toggleSound"));
  ctx.toggleTheme();
  ctx.toggleSound();
  assert.deepEqual(done, ["dark", false]);
});

test("URLの接続キーの保存に失敗しても起動を止めない", () => {
  assert.match(fn("initWordsnapSync"), /saveSetting\(SYNC_ACCESS_KEY, keyFromUrl\)/);
});

async function sendFeedback(fetchImpl) {
  const status = {};
  let reset = false;
  const ctx = {
    AbortController,
    WordBankTelemetry: { APP_REV: "9.9.9" },
    elements: {
      feedbackForm: { setAttribute() {}, removeAttribute() {}, reset: () => { reset = true; } },
      feedbackMessage: { value: "要望", removeAttribute() {} },
      feedbackStatus: status,
    },
    window: { setTimeout: (f, ms) => { ctx.timeout = { f, ms }; return 1; }, clearTimeout() {} },
    redactOwnSecretsForFeedback: (v) => v,
    updateFeedbackCharCount() {},
    fetch: (url, options) => fetchImpl(ctx, options),
  };
  run(ctx, fn("submitFeedback"));
  await ctx.submitFeedback();
  return { status: status.textContent, reset, ctx };
}

test("フィードバックは実際の版を送る", async () => {
  let body;
  await sendFeedback(async (_ctx, options) => { body = JSON.parse(options.body); return { ok: true }; });
  assert.equal(body.appVersion, "9.9.9");
  assert.match(html, /return \{ trackUsage, captureError, optedOut, setOptOut, APP_REV \};/);
});

test("フィードバックの応答が返らなければ打ち切り、内容を残して「確認できません」と伝える", async () => {
  const result = await sendFeedback((ctx, options) => new Promise((_resolve, reject) => {
    assert.ok(options.signal, "中断できること");
    options.signal.addEventListener("abort", () => reject(new Error("aborted")));
    ctx.timeout.f();
  }));
  assert.equal(result.ctx.timeout.ms, 15000);
  assert.match(result.status, /送れたか確認できませんでした/);
  assert.equal(result.reset, false);
});

test("クイズ以外の画面や、処理済みのキーでは、裏のクイズを操作しない", () => {
  assert.deepEqual(keydown({ key: "n", step: "library" }), []);
  assert.deepEqual(keydown({ key: "n", step: "settings" }), []);
  assert.deepEqual(keydown({ key: "n", prevented: true }), []);
});

test("未解答の問題は自動で次へ進めない", () => {
  let scheduled = 0;
  const ctx = {
    autoNextTimer: 0, clearAutoNextTimer() {}, autoNextEnabled: () => true, autoNextDelay: () => 1000,
    elements: { nextQuizButton: { hidden: false } }, window: { setTimeout: () => { scheduled += 1; } },
    currentQuiz: { answered: false },
  };
  run(ctx, fn("scheduleAutoNextIfNeeded"));
  ctx.scheduleAutoNextIfNeeded();
  assert.equal(scheduled, 0);
  ctx.currentQuiz.answered = true;
  ctx.scheduleAutoNextIfNeeded();
  assert.equal(scheduled, 1);
});

test("時間切れの問題は、タブを離れて戻っても自動送りを予約しない（案内も）", () => {
  let scheduled = 0;
  const ctx = {
    autoNextTimer: 0, clearAutoNextTimer() {}, autoNextEnabled: () => true, autoNextDelay: () => 1000,
    stopQuizTimer() {}, currentQuiz: { answered: false },
    elements: { nextQuizButton: { hidden: false }, quizFeedback: { textContent: "" } },
    window: { setTimeout: () => { scheduled += 1; } },
  };
  run(ctx, fn("handleQuizTimeout"), fn("scheduleAutoNextIfNeeded"));
  ctx.gradeQuiz = () => { ctx.currentQuiz.answered = true; ctx.scheduleAutoNextIfNeeded(); };
  ctx.handleQuizTimeout();
  ctx.scheduleAutoNextIfNeeded(); // タブへ戻ったときの呼び出し
  assert.equal(scheduled, 0);
  assert.match(html, /if \(autoNextEnabled\(\) && !currentQuiz\.timedOut\) \{\n        elements\.quizNextHint/);
});

test("復帰カードの「全部まとめて復習する」で復習が始まる", () => {
  const card = run(
    {
      loadRecoveryState: () => null, quizSelectedDeckWords: () => [{}], eligibleSrsWords: () => [{}],
      daysSinceLastStudy: () => 30, shouldOfferRecovery: () => true, RECOVERY_PROBE_SIZE: 10,
      statsCardHeader: () => "", escapeHtml: String,
    },
    fn("statsRecoveryCard"),
  ).statsRecoveryCard();
  const id = card.match(/id="(\w+)">全部まとめて復習する/)[1];
  let started = 0;
  const ctx = { statsWeakWords: () => [], closeStreakPanel() {}, startGeneralReview: () => { started += 1; }, saveRecoveryState() {}, setStatus() {}, renderStatsCharts() {}, buildDailyActivity() {} };
  const click = listen(ctx, "statsGrid", "\n});\n");
  click({ target: { closest: (selector) => (selector.split(/,\s*/).includes(`#${id}`) ? { id } : null) } });
  assert.equal(started, 1);
});

test("保存済みの CEFR キャッシュがあっても constructor を取り違えない", () => {
  const ctx = { localStorage: { getItem: () => '{"apple":{"level":"A1","estimated":true}}', setItem() {} } };
  run(ctx, block("const Cefr = (() => {", "\n})();\n"), "globalThis.__c = Cefr;");
  assert.equal(ctx.__c.peek("constructor"), null);
  assert.equal(ctx.__c.peek("apple").level, "A1");
});

test("学習の記録を操作している間はクイズを動かさず、記録を開いたままのクイズは操作できる", () => {
  assert.deepEqual(keydown({ key: "n", panel: "focused" }), []);
  assert.deepEqual(keydown({ key: "n", panel: "open" }), ["next"]);
  assert.match(html, /<section id="streakPanel"[^>]* tabindex="-1"/, "文字やグラフを押しても、フォーカスが記録の中に残る");
  const cell = { dataset: { day: "2026-12-29" } };
  const focused = [];
  let click;
  run(
    {
      streakCalSelected: "", renderStreakCalendar() {},
      elements: { streakCalendar: {
        addEventListener: (_, f) => { click = f; },
        querySelector: (q) => ({ focus: () => focused.push(q) }),
      } },
    },
    block('elements.streakCalendar?.addEventListener("click"', "\n});\n"),
  );
  click({ target: { closest: () => cell } });
  assert.deepEqual(focused, ['[data-day="2026-12-29"]'], "日付を選んだあとも、フォーカスは記録の中");
});

test("未解答の選択肢の Enter はその選択肢に任せ、次の問題へ進めない", () => {
  assert.deepEqual(keydown({ key: "Enter", control: "button", inChoices: true, answered: false }), []);
  assert.deepEqual(keydown({ key: "Enter", control: "button", inChoices: true }), ["next"]);
});

test("確信度の申告後は、カードにフォーカスがあってもスペースで次へ進む", () => {
  assert.deepEqual(keydown({ key: " ", control: "card", flashcard: true }), ["advance"]);
});

test("自動送りは、予約した問題が解答済みのまま残っているときだけ進む", () => {
  for (const change of [(c) => { c.currentQuiz = { answered: true }; }, (c) => { c.currentQuiz.answered = false; }, null]) {
    let timer;
    let clicked = 0;
    const ctx = {
      autoNextTimer: 0, clearAutoNextTimer() {}, autoNextEnabled: () => true, autoNextDelay: () => 1000,
      activeStepId: "quiz", currentQuiz: { answered: true },
      elements: { nextQuizButton: { hidden: false, click: () => { clicked += 1; } } },
      window: { setTimeout: (f) => { timer = f; } },
    };
    run(ctx, fn("scheduleAutoNextIfNeeded"));
    ctx.scheduleAutoNextIfNeeded();
    change?.(ctx);
    timer();
    assert.equal(clicked, change ? 0 : 1);
  }
});

test("音の設定を保存できなくても、OFF が実際の音に効き、もう一度で ON に戻る", () => {
  const shown = [];
  const ctx = {
    SOUND_KEY: "s",
    localStorage: { getItem: () => null, setItem() { throw new Error("quota"); } },
    applySoundEnabled: (v) => shown.push(v), playSound() {},
  };
  run(ctx, "let unsavedSound = null;", fn("saveSetting"), fn("soundEnabled"), fn("toggleSound"));
  ctx.toggleSound();
  assert.equal(ctx.soundEnabled(), false);
  ctx.toggleSound();
  assert.equal(ctx.soundEnabled(), true);
  assert.deepEqual(shown, [false, true]);
});

test("同期先を保存できないときは、同期を始めず、切り替えもせず、今の同期先のまま残す", async () => {
  const said = [];
  const make = (stored) => ({
    SYNC_ID_KEY: "k", SYNC_SWITCH_KEY: "s", loadedSwitchTarget: "", syncState: { id: "ws_a", rev: 3, connected: true, requestGen: 0 },
    localStorage: { getItem: () => stored, setItem() { throw new Error("quota"); } },
    elements: { syncIdInput: { value: "ws_b" }, syncSwitchWarning: { hidden: true } }, confusionIdentityPending: false,
    syncTargetChangedElsewhere: () => false, syncSwitchWarningFor: () => null, hasUnsentSyncChanges: () => false,
    shouldPauseSyncSwitch: () => false, cleanSyncId: String,
    syncRequestRoute: () => ({ isV2Native: false, legacyId: "ws_a", expectedSyncId: "ws_a" }),
    getActiveV2Credential: () => null,
    bumpSyncRequestGen() { throw new Error("同期先を変え始めた"); },
    setSyncStatus: (m) => said.push(m),
  });
  const ctx = make("ws_a");
  run(ctx, fn("saveSetting"), fn("storeSyncId"), fn("hasLocalContent"), fn("hasMergeableContent"), fn("blockLegacySwitchWhileV2"), fn("readSyncSwitchMark"), fn("adoptForeignSyncId"), fn("connectWordsnapSync"), fn("startSyncWithEstablishedIdentity"));
  assert.equal(ctx.storeSyncId("ws_a"), true, "保存済みなら書き直さない");
  assert.equal(await ctx.adoptForeignSyncId("ws_b"), "pending");
  assert.equal(ctx.elements.syncSwitchWarning.hidden, false, "バナーにも理由を出す");
  await assert.rejects(ctx.connectWordsnapSync(), /保存できない/);
  assert.deepEqual({ ...ctx.syncState }, { id: "ws_a", rev: 3, connected: true, requestGen: 0 });
  ctx.syncRequestRoute = () => ({ expectedSyncId: "" });
  ctx.startSyncWithEstablishedIdentity({ syncIdUnsaved: true });
  assert.equal(said.filter((m) => /保存できない/.test(m)).length, 3);
  const init = fn("initWordsnapSync");
  assert.match(init, /syncState\.id = identityDecisionDeferred \|\| syncIdUnsaved \? "" : /);
  assert.match(init, /startSyncWithEstablishedIdentity\(\{[^}]*syncIdUnsaved/);
});

// 接続の実コードを、同じ内容を返すサーバーに対して動かす
async function reconcile(name, { duringGet, aiSecretDirtyGen = 0, confusionIdentityPending = false } = {}) {
  const syncState = { id: "ws_x", rev: 1, dirtyGen: 2, syncedGen: 0, persistEditGen: 2, syncedEditGen: 0, requestGen: 0, connected: true, aiSecretDirtyGen };
  const ctx = {
    syncState, confusionIdentityPending, appState: { words: [] }, SYNC_ID_KEY: "k", localStorage: { setItem() {} },
    elements: { syncIdInput: { value: "ws_x" } },
    syncTargetChangedElsewhere: () => false,
    syncRequestRoute: () => ({ isV2Native: name === "connectV2NativeSync", expectedSyncId: "ws_x", legacyId: "ws_x" }),
    syncServerAvailable: () => true, cleanSyncId: String, storeSyncId: () => true,
    setSyncBusy() {}, setSyncStatus() {}, startSyncPolling() { ctx.polls = (ctx.polls || 0) + 1; }, recordVerifiedSync() {},
    syncRequest: async () => { duringGet?.(syncState); return { stateRev: 1, state: {} }; },
    stateSignature: () => "same", normalizeState: (v) => v, mergeAppStates: (a) => a, applyMergedRemoteState: () => false,
    isStaleSyncError: () => false,
  };
  run(ctx, fn("markSyncedThrough"), fn("aiSecretNewerThan"), fn(name), fn("hasUnsentSyncChanges"));
  await ctx[name]();
  return ctx;
}

test("サーバーと一致して送信不要なら、未送信の扱いを解く（照合中の編集は残す）", async () => {
  for (const name of ["connectV2NativeSync", "connectWordsnapSync", "pullWordsnapState"]) {
    assert.equal((await reconcile(name)).hasUnsentSyncChanges(), false, name);
    const edited = await reconcile(name, { duringGet: (s) => { s.dirtyGen += 1; s.persistEditGen += 1; } });
    assert.equal(edited.hasUnsentSyncChanges(), true, `${name}: 照合中の編集`);
    const secret = await reconcile(name, { aiSecretDirtyGen: 1 });
    assert.equal(secret.hasUnsentSyncChanges(), true, `${name}: 送っていないAPIキーの変更`);
  }
});

test("オンラインに戻ったら、取得に失敗しても定期取得を始める（切り替え中・合流の停止中・別タブで停止中は始めない）", async () => {
  const src = /const syncOnReconnect = async \(\) => \{[\s\S]*?\n  \};/.exec(fn("initWordsnapSync"))[0];
  for (const [connected, adoptInFlight, elsewhere, expected, confusionIdentityPending = false] of [
    [true, null, false, 1], [false, null, false, 1], [true, {}, false, 0], [true, null, true, 0], [true, null, false, 0, true],
  ]) {
    let started = 0;
    let traffic = 0;
    const ctx = {
      syncState: { connected: false, adoptInFlight }, confusionIdentityPending,
      startSyncForFirstWord() {}, syncRequestRoute: () => ({ expectedSyncId: "ws_a" }), syncServerAvailable: () => true,
      pullWordsnapState: async () => { traffic += 1; ctx.syncState.connected = connected; return true; },
      pushWordsnapState: async () => { traffic += 1; }, updateSyncBadge() {},
      syncTargetChangedElsewhere: () => elsewhere, startSyncPolling: () => { started += 1; },
    };
    run(ctx, src, "globalThis.go = syncOnReconnect;");
    await ctx.go();
    assert.equal(started, expected, JSON.stringify([connected, adoptInFlight, elsewhere]));
    if (confusionIdentityPending) assert.equal(traffic, 0, "持ち主が未確認の間は取得も送信もしない");
  }
});

test("起動時の接続に失敗しても定期取得を始める（持ち主が未確認の間は始めない）", async () => {
  for (const name of ["connectV2NativeSync", "connectWordsnapSync"]) {
    const fail = () => { throw new Error("500"); };
    assert.equal((await reconcile(name, { duringGet: fail })).polls, 1, name);
    assert.equal((await reconcile(name, { duringGet: fail, confusionIdentityPending: true })).polls, undefined, name);
  }
});

test("端末を揃える手順は、余分な単語を出てきた端末で削除するよう案内する", () => {
  assert.match(html, /余分な単語は、出てきた端末で選んで削除してください（削除は全端末に伝わります）/);
  assert.doesNotMatch(html, /②もう一方の端末で「他の端末に合わせる」/);
  assert.doesNotMatch(fn("forcePushOverwrite"), /「他の端末に合わせる」を押して|と他の端末の内容を上書き/);
});
