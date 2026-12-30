// クイズ画面と案内の表示（通知・終了画面・0語・次の復習日など）
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const html = readFileSync(new URL("../publish/index.html", import.meta.url), "utf8");

function extractFunction(name) {
  const start = html.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `function ${name} が見つかること`);
  return html.slice(start + 1, html.indexOf("\n}", start) + 2);
}

function run(names, context, before = "") {
  new vm.Script(`${before}\n${names.map(extractFunction).join("\n")}`).runInNewContext(context);
  return context;
}

test("setStatus: 取り込み以外の画面では通知にも出す（取り込み画面・quiet・保存失敗の表示中は出さない）", () => {
  const notices = [];
  const context = {
    activeStepId: "library",
    elements: { status: { textContent: "" } },
    window: { clearTimeout() {}, setTimeout() {} },
    showInlineSaveNotice: (message, state) => notices.push([message, state]),
  };
  run(["setStatus", "showStatusNotice"], context, "var statusRepeatTimer = 0, inlineSaveErrorVisibleUntil = 0;");
  context.setStatus("削除できません。");
  context.setStatus("再生しています。", { quiet: true });
  context.activeStepId = "import";
  context.setStatus("読み込みました。");
  context.activeStepId = "quiz";
  context.inlineSaveErrorVisibleUntil = Date.now() + 10000;
  context.setStatus("削除しました。");
  assert.deepEqual(notices, [["削除できません。", "info"]]);
  assert.equal(context.elements.status.textContent, "削除しました。");
});

test("発音の再生の成功は通知にしない・例文の送信の同意文はボタンの下に残す", () => {
  assert.match(extractFunction("speakWord"), /発音を再生しています。`, \{ quiet: true \}/);
  assert.match(extractFunction("startContextQuiz"), /contextConsentNote\.textContent = consentMessage/);
  assert.match(html, /<p id="contextConsentNote"/);
});

test("連続日数: 未来の日付の記録は、1問解いても1に戻らない", () => {
  const context = {
    appState: { streak: { count: 30, last: "", best: 30 } },
    renderStreakBadge() {},
  };
  run(["localDateString", "normalizeStreak", "currentStreakCount", "updateStreakOnAnswer"], context);
  const now = new Date();
  const tomorrow = context.localDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  context.appState.streak.last = tomorrow;
  assert.equal(context.currentStreakCount(context.appState.streak), 30);
  context.updateStreakOnAnswer();
  assert.equal(context.appState.streak.count, 30);
});

test("出せる問題が無いとき: いちばん早い次の復習日を示し、無ければ出さない", () => {
  const at = new Date(2999, 2, 5).getTime();
  let words = [{ learning: { nextReviewAt: at + 86400000 } }, { learning: { nextReviewAt: at } }];
  const context = {
    quizEmptyReason: "",
    document: { querySelector: () => null },
    elements: { quizWord: {}, quizFeedback: {}, choices: {} },
    quizSelectedDeckWords: () => words,
  };
  run(["renderQuizEmpty", "nextReviewDateText"], context);
  context.renderQuizEmpty();
  assert.equal(context.elements.quizWord.textContent, "今日の分は終わりました");
  assert.match(context.elements.quizFeedback.textContent, /^次の復習日は3\/5です。/);
  words = [{ learning: { nextReviewAt: 0 } }];
  context.renderQuizEmpty();
  assert.doesNotMatch(context.elements.quizFeedback.textContent, /次の復習日/);
});

test("意味の4択は品詞が未保存でも同梱の表で補う（空所補充は補わない）", () => {
  const tags = { run: "v", eat: "v", walk: "v", sing: "v", desk: "n", lamp: "n", rice: "n" };
  const context = {
    builtinPosTag: (term) => tags[term] || null,
    shuffle: (list) => list.slice(),
    normalizeTerm: (value) => value,
    normalizeMeaning: (value) => value,
    spellingDistance: () => 9,
    meaningsTooClose: () => false,
  };
  run(["pickDistractors"], context);
  const word = (term) => ({ id: term, term, meaning: term });
  const pool = ["desk", "lamp", "rice", "eat", "walk", "sing"].map(word);
  assert.equal(context.pickDistractors(pool, word("run")).map((w) => w.term).sort().join(), "eat,sing,walk");
  assert.equal(
    context.pickDistractors(pool, word("run"), 3, [], { preferDifferentPos: true }).map((w) => w.term).join(),
    "desk,lamp,rice",
  );
});

test("学習の記録を開いている間は制限時間を止める", () => {
  let stopped = 0;
  const context = {
    quizTimeLimitSeconds: () => 10,
    document: { hidden: false, hasFocus: () => true },
    currentQuiz: {},
    activeStepId: "quiz",
    elements: { streakPanel: { hidden: false } },
    stopQuizTimer: () => { stopped += 1; },
  };
  run(["syncQuizTimer"], context);
  context.syncQuizTimer(true);
  assert.equal(stopped, 1);
});

test("順番どおりの復習は、結果にも順番の指定を残す", () => {
  const context = { appState: { words: [] }, normalizeQuizContextAmount: () => "none" };
  run(["buildReviewResult"], context);
  const result = context.buildReviewResult({ keepOrder: true, easyOrder: true, allIds: ["a"] });
  assert.equal(result.keepOrder, true);
  assert.equal(result.easyOrder, true);
  assert.match(extractFunction("renderReviewResult"), /shuffle: result\.keepOrder \? false : undefined/);
  assert.match(extractFunction("startReview"), /if \(flashcardSession\) quizStarted = false;\s*flashcardSession = null;/);
});

test("おまかせを1問以上で終えると結果画面を出し、0問なら出さない", () => {
  const start = html.indexOf('elements.exitQuizButton?.addEventListener("click"');
  const source = html.slice(start, html.indexOf("\n});", start) + 4);
  for (const answered of [2, 0]) {
    let handler;
    const context = {
      elements: { exitQuizButton: { addEventListener: (_, fn) => { handler = fn; } }, startQuizButton: { focus() {} } },
      appState: { words: [{ id: "a", term: "apple", meaning: "りんご" }] },
      reviewResult: null,
      flashcardSession: null,
      clearAutoNextTimer() {},
      renderQuiz() {},
      setStatus() {},
      dailyGoalWords: () => 0,
    };
    new vm.Script(
      `var quizStarted = true, currentQuiz = {}, quizEmptyReason = "", normalQuizQuestionNumber = 2,
        quizSessionStats = { answered: ${answered}, correct: ${answered / 2}, missedIds: ${answered ? '["a"]' : "[]"} };\n${source}`,
    ).runInNewContext(context);
    handler();
    if (answered) {
      assert.equal(context.reviewResult.total, 2);
      assert.equal(context.reviewResult.missedCount, 1);
      assert.equal(context.reviewResult.allIds.join(), "a");
    } else {
      assert.equal(context.reviewResult, null);
    }
  }
});

test("すでに習得済みの語には「習得済みになりました」と言わない", () => {
  const source = extractFunction("gradeQuiz");
  assert.match(source, /const wasMastered = word\.learning\.status === "mastered";[\s\S]*applyLearningResult/);
  assert.doesNotMatch(source, /習得済みになりました/);
});

// イベント登録の1件を丸ごと取り出す
function extractListener(head) {
  const start = html.indexOf(`\n${head}`);
  assert.ok(start >= 0, `${head} が見つかること`);
  return html.slice(start + 1, html.indexOf("\n});", start) + 4);
}

// どの要素名でも使える、値と焦点だけを覚える偽の要素
function fakeElements(focused) {
  const all = {};
  return new Proxy(all, {
    get: (_, name) => (all[name] ??= {
      hidden: false, dataset: {}, style: {}, classList: { toggle() {} },
      setAttribute() {}, removeAttribute() {}, contains: () => false, focus: () => focused.push(name),
    }),
  });
}

function fakeNode() {
  return {
    hidden: false, style: { setProperty() {} }, children: [],
    append(...nodes) { this.children.push(...nodes); },
    addEventListener(_, fn) { this.click = fn; },
    focus() { this.focused = true; },
  };
}

test("単語が0語から1語になると、取り込みボタンが消えて設定画面に戻る", () => {
  const context = {
    appState: { words: [] },
    elements: fakeElements([]),
    document: { body: { classList: { toggle() {} } } },
    window: {},
    syncQuizTimer() {},
    renderQuizTodaySummary() {},
  };
  run(["updateQuizControls"], context,
    "var reviewSession = null, flashcardSession = null, currentQuiz = null, quizStarted = false, reviewResult = null;");
  context.updateQuizControls();
  assert.equal(context.elements.quizSetup.hidden, true);
  assert.equal(context.elements.quizImportButton.hidden, false);
  context.appState.words.push({ id: "a" });
  context.updateQuizControls();
  assert.equal(context.elements.quizSetup.hidden, false);
  assert.equal(context.elements.quizImportButton.hidden, true);
  assert.match(html, /id="quizImportButton" type="button" data-goto-step="import"/);
});

test("おまかせ全問正解の結果: 成績の文はおまかせで、焦点は「通常クイズに戻る」、戻り先は見えている要素", () => {
  const focused = [];
  let box;
  const context = {
    reviewResult: { endless: true, label: "間違えた単語", total: 5, missedCount: 0, missedWords: [], allIds: [] },
    elements: Object.assign(
      { choices: { replaceChildren: (node) => { box = node; } }, quizWord: { focus: () => focused.push("word") }, quizFeedback: {} },
      { startQuizButton: { hidden: true, focus: () => focused.push("start") } },
    ),
    document: { querySelector: () => null, createElement: fakeNode, activeElement: null },
    shouldMoveFocusToReviewResult: () => true,
    playSound() {},
    renderQuiz() {},
  };
  run(["renderReviewResult"], context);
  context.renderReviewResult();
  assert.equal(box.children[0].textContent, "おまかせ：5問中5問正解");
  const [again, close] = box.children.at(-1).children;
  assert.equal(again.hidden, true);
  assert.equal(close.focused, true);
  close.click();
  assert.deepEqual(focused, ["word"]);
});

test("今の条件に当てはまる語が無いときは「終わりました」と言わない", () => {
  const context = {
    quizEmptyReason: "",
    document: { querySelector: () => null },
    elements: { quizWord: {}, quizFeedback: {}, choices: {} },
    quizSelectedDeckWords: () => [],
  };
  run(["renderQuizEmpty", "nextReviewDateText"], context);
  context.renderQuizEmpty();
  assert.equal(context.elements.quizWord.textContent, "出題できる単語がありません");
  assert.match(context.elements.quizFeedback.textContent, /条件を変える/);
});

test("「この設定で出題」の送信の同意文は、ボタンの近くに残す", () => {
  const notices = [];
  const context = {
    elements: { quizRangeConsentNote: { textContent: "" }, quizDeckSelect: { value: "all" } },
    quizSelectedDeckWords: () => [{ id: "a" }],
    selectedQuizContextAmount: () => "all",
    contextGenMode: () => "auto",
    contextNetworkConsented: () => false,
    armDangerButton: () => false,
    setStatus: (message, options) => notices.push([message, options?.quiet]),
  };
  run(["startQuizFromRange"], context);
  context.startQuizFromRange();
  assert.match(context.elements.quizRangeConsentNote.textContent, /外部サービス/);
  assert.equal(notices[0][1], true);
  context.quizSelectedDeckWords = () => [];
  context.startQuizFromRange();
  assert.equal(context.elements.quizRangeConsentNote.textContent, "");
});

test("フラッシュカード: Enter の長押しは次の操作を起こさない", () => {
  let handler;
  const context = {
    document: { addEventListener: (_, fn) => { handler = fn; }, querySelector: () => null },
    activeStepId: "quiz",
    elements: {},
    flashcardSession: null,
    currentQuiz: null,
  };
  new vm.Script(extractListener('document.addEventListener("keydown", (event) => {\n  // ダイアログ')).runInNewContext(context);
  context.elements = { choices: { contains: () => false } };
  const button = { matches: () => false, closest: (selector) => (selector === "[hidden]" ? null : button) };
  for (const repeat of [false, true]) {
    let prevented = false;
    handler({ key: "Enter", repeat, target: button, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, repeat);
  }
});

test("確信度モードで申告したあとは「次へ」に焦点を移す", () => {
  const focused = [];
  const context = {
    elements: fakeElements(focused),
    flashcardSession: { midIds: [] },
    currentQuiz: { answer: { id: "a" } },
    flashcardRevealed: false,
    flashcardSessionConfidenceMode: () => true,
    gradeQuiz: () => { context.currentQuiz.answered = true; },
    trackUsage() {},
    recordConfidenceTally() {},
    renderQuiz() {},
  };
  run(["gradeFlashcardConfidence"], context);
  context.gradeFlashcardConfidence("mid");
  assert.deepEqual(focused, ["flashcardNextButton"]);
});

test("次の問題: 利用者が押したら焦点がどこでも見出しへ移し、自動送りは移さない", () => {
  for (const isTrusted of [true, false]) {
    const focused = [];
    let handler;
    const elements = fakeElements(focused);
    elements.nextQuizButton.addEventListener = (_, fn) => { handler = fn; };
    const context = {
      elements,
      document: { activeElement: {} },
      reviewSession: null,
      currentQuiz: {},
      clearAutoNextTimer() {},
      renderQuiz() {},
      playSound() {},
    };
    new vm.Script(extractListener('elements.nextQuizButton.addEventListener("click"')).runInNewContext(context);
    handler({ isTrusted });
    assert.deepEqual(focused, isTrusted ? ["quizWord"] : []);
  }
});

test("OCRの進み具合は通知に出さない", () => {
  const calls = [];
  const context = {
    ensureOcrRunActive() {},
    updateOcrProgress() {},
    setStatus: (message, options) => calls.push(options?.quiet),
  };
  run(["setOcrRunStage"], context);
  context.setOcrRunStage({}, "読み取り中… 37%", 37);
  assert.deepEqual(calls, [true]);
});

test("学習の記録を開いたまま復習を始めたら、記録を閉じる", () => {
  const context = {
    appState: { words: [{ id: "a" }] },
    elements: { streakPanel: { hidden: false } },
    closeStreakPanel: () => { throw new Error("閉じた"); },
    clearAutoNextTimer() {},
  };
  run(["startReview"], context);
  assert.throws(() => context.startReview(["a"]), /閉じた/);
});

test("解答後の案内は、守れない問数を約束しない", () => {
  assert.doesNotMatch(html, /問後にもう一度(出し|確認し)ます/);
});
