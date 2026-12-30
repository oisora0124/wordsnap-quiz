import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(resolve(scriptDir, "..", "publish", "index.html"), "utf8");

function sourceBetween(startNeedle, endNeedle) {
  const start = html.indexOf(startNeedle);
  assert.ok(start >= 0, `${startNeedle} が見つかること`);
  const end = html.indexOf(endNeedle, start);
  assert.ok(end > start, `${startNeedle} の終端が見つかること`);
  return html.slice(start, end);
}

// 波括弧の対応を取り、公開HTML内の関数をスタブへ置き換えず丸ごと実行する。
function extractFunction(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} が見つかること`);
  const bodyBrace = html.indexOf("{", html.indexOf(")", start));
  let depth = 0;
  for (let index = bodyBrace; index < html.length; index += 1) {
    if (html[index] === "{") depth += 1;
    if (html[index] !== "}") continue;
    depth -= 1;
    if (depth === 0) return html.slice(start, index + 1);
  }
  assert.fail(`function ${name} の終端が見つかること`);
}

// 上限などの定数は手書きせずHTMLから抜き出す。手書きすると本体だけ変わったときに
// 砂場だけ古い値のまま通り、上限まわりの挙動を試していないのに緑になる。
function extractConstant(name) {
  const match = html.match(new RegExp(`^const ${name} = [^;\n]+;$`, "m"));
  assert.ok(match, `const ${name} が見つかること`);
  return match[0];
}

function makeWordRuntime() {
  const pieces = [
    "const LEARNING_SCHEMA_VERSION = 1;",
    "const SRS_INTERVAL_DAYS = [0, 1, 3, 7, 14, 30, 60, 120];",
    "const SRS_DAY_MS = 24 * 60 * 60 * 1000;",
    "const SRS_MAX_FUTURE_DAYS = 400;",
    "const DAY_MS = 24 * 60 * 60 * 1000;",
    "const DELETION_TTL_MS = 90 * DAY_MS;",
    "const TRASH_TTL_MS = 30 * DAY_MS;",
    "const SAFE_CEFR_LEVELS = new Set(['A1', 'A2', 'B1', 'B2', 'C1', 'C2']);",
    "const SAFE_POS_TAGS = new Set(['n', 'v', 'adj', 'adv']);",
    extractConstant("HISTORY_RAW_MAX"),
    extractConstant("HISTORY_DAILY_MAX_ENTRIES"),
    "const selectedIds = new Set();",
    "const clearSavedReviewProgress = () => false;",
    extractFunction("createId"),
    extractFunction("sanitizeId"),
    extractFunction("normalizeTerm"),
    extractFunction("nonNegativeNumber"),
    extractFunction("nonNegativeInteger"),
    extractFunction("emptyEnrich"),
    extractFunction("normalizeEnrich"),
    extractFunction("safeCefrLevel"),
    extractFunction("normalizeCefr"),
    extractFunction("normalizePos"),
    extractFunction("compareHistoryEntries"),
    extractFunction("historyEntryKey"),
    extractFunction("dedupeHistoryEntries"),
    extractFunction("normalizeHistoryEntries"),
    extractFunction("emptyHistoryDaily"),
    extractFunction("compareHistoryDailyTokens"),
    extractFunction("normalizeHistoryDailyTokens"),
    extractFunction("validHistoryDailyKey"),
    extractFunction("historyDailyDayCount"),
    extractFunction("trimHistoryDailyDays"),
    extractFunction("normalizeHistoryDaily"),
    extractFunction("historyDailyTokenFor"),
    extractFunction("foldHistoryIntoDaily"),
    extractFunction("repairFarFutureReviewAt"),
    extractFunction("normalizeLearning"),
    extractFunction("normalizeWord"),
    extractFunction("compactStateForStorage"),
    extractFunction("localDateString"),
    extractFunction("normalizeStreak"),
    extractFunction("isNextDayString"),
    extractFunction("mergeStreaks"),
    extractFunction("sanitizeDeletions"),
    extractFunction("trashKeyForWord"),
    extractFunction("sanitizeTrash"),
    extractFunction("sanitizeTrashPurges"),
    extractFunction("mergeTrashPurges"),
    extractFunction("wordAddedMs"),
    extractFunction("wordProgressMs"),
    extractFunction("deletionKeyForWord"),
    extractFunction("defaultState"),
    extractFunction("normalizeState"),
    extractFunction("stateSignature"),
    extractFunction("mergeAppStates"),
    extractFunction("mergeTrashEntries"),
    extractFunction("absorbSameCard"),
    extractFunction("mergeDeckPlacement"),
    extractFunction("mergeWord"),
    extractFunction("mergeHistoryEntries"),
    extractFunction("mergeHistoryDaily"),
    extractFunction("mergeEnrichData"),
    extractFunction("mergeLearningState"),
    extractFunction("minPositiveNumber"),
    extractFunction("revivedAddedAtIso"),
    extractFunction("reviveRestoredDecks"),
    "globalThis.__wordRuntime = {" +
      " reviveRestoredDecks, defaultState," +
      " compactStateForStorage, normalizeHistoryEntries, foldHistoryIntoDaily, normalizeHistoryDaily," +
      " normalizeLearning, normalizeWord, normalizeState, stateSignature," +
      " mergeHistoryEntries, mergeHistoryDaily, mergeLearningState, mergeEnrichData, mergeWord, mergeAppStates," +
      " repairFarFutureReviewAt, normalizeStreak, mergeStreaks, mergeDeckPlacement, localDateString };",
  ];
  const context = {};
  vm.runInNewContext(pieces.join("\n\n"), context, { filename: "word-merge-runtime.js" });
  return context.__wordRuntime;
}

function makeLearningRuntime(clock = Date) {
  const schedulerSource = sourceBetween("function scheduleReview(", "\nfunction shuffle(");
  const pieces = [
    "const SRS_DAY_MS = 86400000;",
    "const SRS_INTERVAL_DAYS = [0, 1, 3, 7, 14, 30, 60, 120];",
    "const SLOW_ANSWER_MS = 5000;",
    "const MAX_TIMED_ANSWER_MS = 60000;",
    "const FAST_ANSWER_MS = 3000;",
    "const adaptiveSrsEnabled = () => false;",
    "const wordAccuracyFactor = () => 1;",
    "const personalAccuracyFactorCached = () => 1;",
    "const adaptiveSrsMultiplier = () => 1;",
    "const appState = { quizCounter: 10 };",
    "const quizSelectedDeckWords = () => appState.words;",
    extractFunction("eligibleReviewWords"),
    extractFunction("eligibleSrsWords"),
    extractFunction("availableQuizWords"),
    extractConstant("WRONG_COOLDOWN_MS"),
    extractFunction("nonNegativeNumber"),
    extractFunction("nonNegativeInteger"),
    "Math.random = () => 0.5;",
    schedulerSource,
    "globalThis.__learningRuntime = { applyLearningResult, availableQuizWords, appState, WRONG_COOLDOWN_MS };",
  ];
  // 期限の丸めが new Date(時刻) を使うので、偽の時計も組み立てられる形にする。
  const context = { Date: clock === Date ? Date : Object.assign(class extends Date {}, clock) };
  vm.runInNewContext(pieces.join("\n\n"), context, { filename: "learning-update-runtime.js" });
  return context.__learningRuntime;
}

const runtime = makeWordRuntime();

test("誤答から5分後に正解した語は、古いタイマーが同期で戻っても次の候補を譲る", () => {
  let now = Date.now() - 600_000;
  const s = makeLearningRuntime({ now: () => now });
  const a = word({ id: "A" });
  const b = word({ id: "B", learning: learning({ status: "new", nextReviewAt: 0 }) });
  s.appState.words = [a, b];
  const candidates = () => Array.from(s.availableQuizWords(), (w) => w.id);
  s.appState.quizCounter += 1;
  s.applyLearningResult(a, false, false, now);
  a.learning.blockedUntil = now + s.WRONG_COOLDOWN_MS;
  const old = structuredClone(a);
  assert.deepEqual(candidates(), ["B"]);
  now = old.learning.blockedUntil;
  assert.deepEqual(candidates(), ["A"]);
  now += 6000;
  s.appState.quizCounter += 1;
  s.applyLearningResult(a, true, false, now, { responseMs: 6000 });
  assert.deepEqual(candidates(), ["B"]);

  a.learning.blockedUntil = 0;
  const merged = runtime.mergeWord(a, old);
  assert.equal(merged.learning.blockedUntil, old.learning.blockedUntil);
  s.appState.words = [merged, b];
  assert.deepEqual(candidates(), ["B"]);
  delete merged.learning.lastSrsResult;
  s.appState.words[0] = runtime.normalizeWord(merged);
  assert.equal(s.appState.words[0].learning.lastSrsResult, "");
  assert.deepEqual(candidates(), ["A"], "旧データは5分経過で再出題する");
});

test("おまかせは期限30語なら5問ごと、31語なら10問ごとに新しい語を混ぜる", () => {
  const now = Date.now();
  const { appState, availableQuizWords } = makeLearningRuntime({ now: () => now });
  const fresh = word({ id: "fresh", learning: learning({ status: "new", nextReviewAt: 0 }) });

  for (const [dueCount, mixAt] of [[30, 5], [31, 10]]) {
    const due = Array.from({ length: dueCount }, (_, index) => word({
      id: `due-${index}`,
      learning: learning({ status: "mastered", nextReviewAt: now - dueCount + index }),
    }));
    appState.words = [...due, fresh];
    for (let question = 1; question <= mixAt; question += 1) {
      appState.quizCounter = question - 1;
      const expected = question === mixAt ? [fresh] : due;
      assert.deepEqual(Array.from(availableQuizWords()), expected, `期限${dueCount}語、${question}問目`);
    }
  }
});

test("おまかせの混ぜる枠は期限外の出し直し、新しい語、期限の来た復習の順", () => {
  const now = Date.now();
  const { appState, availableQuizWords } = makeLearningRuntime({ now: () => now });
  const due = word({ id: "due", learning: learning({ reviewAt: 4, nextReviewAt: now - 1 }) });
  const retry = word({ id: "retry", learning: learning({ reviewAt: 4, nextReviewAt: now + 1 }) });
  const fresh = word({ id: "fresh", learning: learning({ status: "new", nextReviewAt: 0 }) });
  appState.quizCounter = 4;

  appState.words = [due, retry, fresh];
  assert.deepEqual(Array.from(availableQuizWords()), [retry]);
  appState.words = [due, fresh];
  assert.deepEqual(Array.from(availableQuizWords()), [fresh], "期限の来た語は出し直しの候補から外す");
  appState.words = [due];
  assert.deepEqual(Array.from(availableQuizWords()), [due]);
});

test("おまかせの出し直し枠は、間違え続けた1語に独占されない", () => {
  const now = Date.now();
  const { appState, availableQuizWords, applyLearningResult } = makeLearningRuntime({ now: () => now });
  const due = word({ id: "due", learning: learning({ status: "mastered", nextReviewAt: now - 1 }) });
  const a = word({ id: "A", learning: learning({ reviewAt: 3, nextReviewAt: now + 1 }) });
  const b = word({ id: "B", learning: learning({ reviewAt: 4, nextReviewAt: now + 1 }) });
  appState.words = [a, b, due];
  const picked = [];
  for (const counter of [4, 9, 14]) {
    appState.quizCounter = counter;
    const [next] = availableQuizWords();
    picked.push(next.id);
    appState.quizCounter += 1;
    applyLearningResult(next, false, false, now);
  }
  assert.deepEqual(picked, ["A", "B", "A"]);
});

test("おまかせは期限の来た復習が0語なら従来の優先順で出題する", () => {
  const now = Date.now();
  const { appState, availableQuizWords } = makeLearningRuntime({ now: () => now });
  const retry = word({ id: "retry", learning: learning({ reviewAt: 4, nextReviewAt: 0 }) });
  const fresh = word({ id: "fresh", learning: learning({ status: "new", nextReviewAt: 0 }) });
  const unstarted = word({ id: "unstarted", learning: learning({ status: "mastered", nextReviewAt: 0 }) });
  const waiting = word({ id: "waiting", learning: learning({ reviewAt: 5, nextReviewAt: now + 1 }) });
  appState.quizCounter = 4;
  appState.words = [retry, fresh, unstarted, waiting];

  for (const expected of [retry, fresh, unstarted, waiting]) {
    assert.deepEqual(Array.from(availableQuizWords()), [expected]);
    appState.words.shift();
  }
});

function learning(overrides = {}) {
  return {
    status: "review",
    firstAttempted: true,
    reviewAt: 12,
    blockedUntil: 0,
    correctStreak: 1,
    srsStage: 2,
    nextReviewAt: Date.now() + 86_400_000,
    srsUpdatedAt: Date.now() - 10_000,
    lastSrsResult: "correct",
    ...overrides,
  };
}

function word(overrides = {}) {
  return {
    id: "word-1",
    term: "apple",
    meaning: "りんご",
    addedAt: "2026-07-01T00:00:00.000Z",
    deckId: "deck-1",
    cefr: { level: "A1", estimated: false },
    pos: { tag: "n", tags: ["n"] },
    enrich: {
      pronunciation: "/ˈæpəl/",
      collocations: null,
      examples: null,
      etymology: null,
      synonyms: null,
    },
    favorite: false,
    favoriteUpdatedAt: 0,
    progressUpdatedAt: Date.now() - 10_000,
    stats: { correct: 3, wrong: 1 },
    history: [
      { at: "2026-07-20T00:00:00.000Z", correct: true },
      { at: "2026-07-21T00:00:00.000Z", correct: false },
    ],
    learning: learning(),
    ...overrides,
  };
}

function state(words, deletions = {}) {
  return {
    learningSchemaVersion: 1,
    words,
    decks: [{ id: "deck-1", name: "単語帳1", updatedAt: 0 }],
    quizCounter: 0,
    activeDeckId: "all",
    savedAt: 0,
    deletions,
    trash: [],
    streak: { count: 0, last: "" },
  };
}

test("古い保存データのお気に入りと進捗の更新時刻は0として正規化する", () => {
  assert.equal(runtime.normalizeWord({ term: "apple", meaning: "りんご", favorite: true }).favoriteUpdatedAt, 0);
  assert.equal(runtime.normalizeWord({ favoriteUpdatedAt: -1 }).favoriteUpdatedAt, 0);
  assert.equal(runtime.normalizeWord({ favoriteUpdatedAt: 12.9 }).favoriteUpdatedAt, 12);
  assert.equal(runtime.normalizeWord({ term: "apple", meaning: "りんご" }).progressUpdatedAt, 0);
  assert.equal(runtime.normalizeWord({ progressUpdatedAt: -1 }).progressUpdatedAt, 0);
  assert.equal(runtime.normalizeWord({ progressUpdatedAt: 12.9 }).progressUpdatedAt, 12);
});

test("新しい端末のお気に入り追加と解除を時刻順に採用する", () => {
  const addedRemotely = runtime.mergeWord(
    word({ favorite: false, favoriteUpdatedAt: 100 }),
    word({ favorite: true, favoriteUpdatedAt: 200 }),
    "remote",
  );
  assert.equal(addedRemotely.favorite, true, "新しい追加を採用すること");
  assert.equal(addedRemotely.favoriteUpdatedAt, 200);

  const removedRemotely = runtime.mergeWord(
    word({ favorite: true, favoriteUpdatedAt: 300 }),
    word({ favorite: false, favoriteUpdatedAt: 400 }),
    "remote",
  );
  assert.equal(removedRemotely.favorite, false, "新しい解除を採用すること");
  assert.equal(removedRemotely.favoriteUpdatedAt, 400);
});

test("お気に入り更新時刻が同値またはローカルの方が新しければローカルを守る", () => {
  for (const remoteUpdatedAt of [500, 499, 0]) {
    const merged = runtime.mergeWord(
      word({ favorite: true, favoriteUpdatedAt: 500 }),
      word({ favorite: false, favoriteUpdatedAt: remoteUpdatedAt }),
      "remote",
    );
    assert.equal(merged.favorite, true, `時刻${remoteUpdatedAt}でローカルを維持すること`);
    assert.equal(merged.favoriteUpdatedAt, 500);
  }
});

test("更新時刻を持たない既存データ同士はローカルのお気に入りを維持する", () => {
  const local = runtime.normalizeWord(word({ favorite: true, favoriteUpdatedAt: undefined }));
  const remote = runtime.normalizeWord(word({ favorite: false, favoriteUpdatedAt: undefined }));
  const merged = runtime.mergeWord(local, remote, "remote");
  assert.equal(merged.favorite, true);
  assert.equal(merged.favoriteUpdatedAt, 0);
});

test("実コードの単語マージは成績・履歴・学習状態・補足情報を欠落させない", () => {
  const now = Date.now();
  const local = runtime.normalizeWord(word({
    stats: { correct: 7, wrong: 1 },
    history: [{ at: "2026-07-20T00:00:00.000Z", correct: true }],
    enrich: { pronunciation: "/local/", etymology: "local-origin" },
    learning: learning({
      status: "review",
      srsUpdatedAt: now - 2_000,
      lastSrsResult: "wrong",
    }),
  }));
  const remote = runtime.normalizeWord(word({
    stats: { correct: 4, wrong: 6 },
    history: [{ at: "2026-07-21T00:00:00.000Z", correct: false }],
    enrich: { examples: ["remote-example"], synonyms: ["remote-synonym"] },
    learning: learning({
      status: "mastered",
      correctStreak: 4,
      srsStage: 4,
      srsUpdatedAt: now - 1_000,
      lastSrsResult: "correct",
    }),
  }));
  const merged = runtime.mergeWord(local, remote, "remote");

  assert.deepEqual(
    { ...merged.stats },
    { correct: 7, wrong: 6 },
    "両端末の実回数を失わないこと",
  );
  assert.deepEqual(
    Array.from(merged.history, (entry) => ({ ...entry })),
    [
      { at: "2026-07-20T00:00:00.000Z", correct: true },
      { at: "2026-07-21T00:00:00.000Z", correct: false },
    ],
    "両端末の回答履歴を残すこと",
  );
  assert.equal(merged.learning.status, "mastered");
  assert.equal(merged.learning.srsStage, 4);
  assert.equal(merged.learning.lastSrsResult, "correct");
  assert.equal(merged.enrich.pronunciation, "/local/");
  assert.equal(merged.enrich.etymology, "local-origin");
  assert.deepEqual([...merged.enrich.examples], ["remote-example"]);
  assert.deepEqual([...merged.enrich.synonyms], ["remote-synonym"]);
});

test("回答時の進捗更新時刻は端末時計が戻っても巻き戻さない", () => {
  const { applyLearningResult } = makeLearningRuntime();
  const target = word({
    progressUpdatedAt: 2_000,
    learning: learning({ nextReviewAt: 0, srsUpdatedAt: 0 }),
  });

  applyLearningResult(target, true, false, 1_000, { responseMs: 1_000 });
  assert.equal(target.progressUpdatedAt, 2_000);
  applyLearningResult(target, false, false, 3_000, { responseMs: 1_000 });
  assert.equal(target.progressUpdatedAt, 3_000);
});

test("削除後に別端末で学習した単語は成績・履歴・SRS状態ごと残す", () => {
  const deletedAt = Date.now() - 20_000;
  const addedAt = new Date(deletedAt - 20_000).toISOString();
  const learnedAt = deletedAt + 5_000;
  const local = runtime.normalizeState(state([], {
    "deck-1 apple": deletedAt,
    "deck-1 orange": deletedAt,
    "deck-1 pear": deletedAt,
  }));
  const remote = runtime.normalizeState(state([
    word({
      term: "apple",
      addedAt,
      progressUpdatedAt: learnedAt,
      stats: { correct: 8, wrong: 3 },
      history: [{ at: new Date(learnedAt).toISOString(), correct: true }],
      learning: learning({
        status: "mastered",
        correctStreak: 3,
        srsUpdatedAt: learnedAt,
        lastSrsResult: "correct",
      }),
      enrich: { examples: ["kept"] },
    }),
    word({
      id: "word-2",
      term: "orange",
      meaning: "オレンジ",
      addedAt,
      progressUpdatedAt: undefined,
      stats: { correct: 2, wrong: 1 },
      history: [{ at: new Date(learnedAt + 1_000).toISOString(), correct: false }],
      learning: learning({ srsUpdatedAt: learnedAt + 1_000, lastSrsResult: "wrong" }),
    }),
    word({
      id: "word-3",
      term: "pear",
      meaning: "梨",
      addedAt,
      progressUpdatedAt: deletedAt - 1_000,
      history: [{ at: new Date(deletedAt - 1_000).toISOString(), correct: true }],
    }),
  ]));

  const merged = runtime.mergeAppStates(local, remote, { normalized: true });
  assert.deepEqual(
    Array.from(merged.words, (entry) => entry.term).sort(),
    ["apple", "orange"],
    "削除後に学習した語だけを残すこと",
  );
  const apple = merged.words.find((entry) => entry.term === "apple");
  assert.deepEqual({ ...apple.stats }, { correct: 8, wrong: 3 });
  assert.equal(apple.history.length, 1);
  assert.equal(apple.learning.status, "mastered");
  assert.deepEqual([...apple.enrich.examples], ["kept"]);
  assert.equal(
    merged.words.find((entry) => entry.term === "orange").progressUpdatedAt,
    0,
    "新フィールドが無い既存データは履歴の最新時刻で保護すること",
  );
});

// マージが収束しないと、端末は毎回「差分あり」と判断してPUTを送り続ける。
// 旧データ（進捗更新時刻を持たない）が履歴由来の値を得たあと、値が動かないことを固定する。
test("旧データのマージは1往復で収束し、以後は差分を出し続けない", () => {
  const legacyWord = (id, term) => {
    const entry = word({ id, term });
    delete entry.progressUpdatedAt;
    return entry;
  };
  const local = runtime.normalizeState(state([legacyWord("w1", "apple"), legacyWord("w2", "banana")]));
  const remote = runtime.normalizeState(state([legacyWord("w1", "apple"), legacyWord("w2", "banana")]));

  const first = runtime.mergeAppStates(local, remote, { normalized: true });
  const second = runtime.mergeAppStates(
    runtime.normalizeState(first),
    runtime.normalizeState(first),
    { normalized: true },
  );
  assert.equal(
    runtime.stateSignature(first),
    runtime.stateSignature(second),
    "2回目のマージで差分が出ないこと（収束）",
  );
  assert.ok(first.words[0].progressUpdatedAt > 0, "旧データにも履歴由来の進捗時刻が入ること");
});

test("マージは左右を入れ替えても同じ結果になる", () => {
  const a = runtime.normalizeState(state([word({ id: "w1" })]));
  const b = runtime.normalizeState(state([
    word({
      id: "w1",
      stats: { correct: 9, wrong: 0 },
      history: [{ at: "2026-07-25T00:00:00.000Z", correct: true }],
      progressUpdatedAt: Date.parse("2026-07-25T00:00:00.000Z"),
    }),
  ]));

  const ab = runtime.mergeAppStates(a, b, { normalized: true });
  const ba = runtime.mergeAppStates(b, a, { normalized: true });
  assert.deepEqual({ ...ab.words[0].stats }, { ...ba.words[0].stats }, "成績が順序に依存しないこと");
  assert.equal(
    ab.words[0].progressUpdatedAt,
    ba.words[0].progressUpdatedAt,
    "進捗の更新時刻が順序に依存しないこと",
  );
  assert.equal(
    ab.words[0].history.length,
    ba.words[0].history.length,
    "履歴の件数が順序に依存しないこと",
  );
});

// 単語帳の移動（単語帳の削除に伴う移動を含む）で単語が複製されないこと。
// ID一致の判定に単語帳まで含めると、移動前後の2件へ割れる。
test("単語帳を移動した単語は、未同期の端末と合流しても複製されない", () => {
  const twoDecks = (words) => ({
    ...state(words),
    decks: [
      { id: "deck-1", name: "単語帳1", updatedAt: 0 },
      { id: "deck-2", name: "単語帳2", updatedAt: 0 },
    ],
  });
  // 端末A: appleを単語帳2へ移動済み／端末B: 移動前のまま単語帳1
  const local = runtime.normalizeState(twoDecks([word({ deckId: "deck-2" })]));
  const remote = runtime.normalizeState(twoDecks([word({ deckId: "deck-1" })]));

  const merged = runtime.mergeAppStates(local, remote, { normalized: true });

  assert.equal(merged.words.length, 1, "移動した単語が2件へ複製されないこと");
  assert.equal(merged.words[0].deckId, "deck-2", "移動先の単語帳が残ること");
  assert.equal(
    new Set(merged.words.map((entry) => entry.id)).size,
    merged.words.length,
    "idが重複しないこと",
  );
});

test("重複IDの再採番順が逆でも成績を同じ単語にだけ結び付ける", () => {
  const now = Date.now();
  const local = runtime.normalizeState(state([
    word({
      id: "duplicate-id",
      term: "apple",
      stats: { correct: 4, wrong: 1 },
      history: [{ at: "2026-07-20T00:00:00.000Z", correct: true }],
      enrich: { pronunciation: "/apple-local/" },
      learning: learning({ status: "review", srsUpdatedAt: now - 4_000 }),
    }),
    word({
      id: "duplicate-id",
      term: "banana",
      meaning: "バナナ",
      stats: { correct: 1, wrong: 3 },
      history: [{ at: "2026-07-20T00:00:01.000Z", correct: false }],
      enrich: { pronunciation: "/banana-local/" },
      learning: learning({
        status: "review",
        srsUpdatedAt: now - 3_000,
        lastSrsResult: "wrong",
      }),
    }),
  ]));
  const remote = runtime.normalizeState(state([
    word({
      id: "duplicate-id",
      term: "banana",
      meaning: "バナナ",
      stats: { correct: 2, wrong: 9 },
      history: [{ at: "2026-07-21T00:00:01.000Z", correct: false }],
      enrich: { examples: ["banana-remote"] },
      learning: learning({
        status: "review",
        correctStreak: 0,
        srsStage: 1,
        srsUpdatedAt: now - 1_000,
        lastSrsResult: "wrong",
      }),
    }),
    word({
      id: "duplicate-id",
      term: "apple",
      stats: { correct: 8, wrong: 2 },
      history: [{ at: "2026-07-21T00:00:00.000Z", correct: true }],
      enrich: { examples: ["apple-remote"] },
      learning: learning({
        status: "mastered",
        correctStreak: 4,
        srsStage: 4,
        srsUpdatedAt: now - 2_000,
        lastSrsResult: "correct",
      }),
    }),
  ]));

  const merged = runtime.mergeAppStates(local, remote, { normalized: true });
  assert.equal(merged.words.length, 2);
  const apple = merged.words.find((entry) => entry.term === "apple");
  const banana = merged.words.find((entry) => entry.term === "banana");
  assert.deepEqual({ ...apple.stats }, { correct: 8, wrong: 2 });
  assert.deepEqual({ ...banana.stats }, { correct: 2, wrong: 9 });
  assert.deepEqual(
    Array.from(apple.history, (entry) => entry.at),
    ["2026-07-20T00:00:00.000Z", "2026-07-21T00:00:00.000Z"],
  );
  assert.deepEqual(
    Array.from(banana.history, (entry) => entry.at),
    ["2026-07-20T00:00:01.000Z", "2026-07-21T00:00:01.000Z"],
  );
  assert.equal(apple.learning.status, "mastered");
  assert.equal(banana.learning.lastSrsResult, "wrong");
  assert.deepEqual([...apple.enrich.examples], ["apple-remote"]);
  assert.deepEqual([...banana.enrich.examples], ["banana-remote"]);
});

test("順序が崩れた履歴も時刻順に並べてから最新50件を残す", () => {
  const base = Date.parse("2026-07-01T00:00:00.000Z");
  const unordered = Array.from({ length: 60 }, (_, index) => ({
    at: new Date(base + index * 1_000).toISOString(),
    correct: index % 2 === 0,
  })).reverse();
  const normalized = runtime.foldHistoryIntoDaily(unordered, null).history;

  assert.equal(normalized.length, 50);
  assert.equal(normalized[0].at, new Date(base + 10_000).toISOString());
  assert.equal(normalized[49].at, new Date(base + 59_000).toISOString());
  assert.ok(
    normalized.every((entry, index) => index === 0 || normalized[index - 1].at <= entry.at),
    "保存された50件も時刻順であること",
  );
});

test("お気に入りのUI操作は値と更新時刻を同時に保存する", () => {
  const handlerSource = sourceBetween(
    '  const favoriteButton = event.target.closest("[data-favorite-word]");',
    "\n  const deleteButton",
  );
  const savedWord = word({ favorite: false, favoriteUpdatedAt: 0 });
  let saveCount = 0;
  const context = {
    appState: { words: [savedWord] },
    Date: { now: () => 987654321 },
    saveState: () => { saveCount += 1; },
    setStatus() {},
  };
  vm.runInNewContext(
    `globalThis.__handleFavorite = (event) => {\n${handlerSource}\n};`,
    context,
  );
  context.__handleFavorite({
    target: {
      closest: (selector) =>
        selector === "[data-favorite-word]"
          ? { dataset: { favoriteWord: "word-1" } }
          : null,
    },
  });
  assert.equal(savedWord.favorite, true);
  assert.equal(savedWord.favoriteUpdatedAt, 987654321);
  assert.equal(saveCount, 1);
});


// ---- 2026-08-02 機能レビュー（Codex指摘）で入れた修正の凍結ゲート ----

test("時計が未来にずれた端末の復習予定は取り込み時に0へ戻す", () => {
  const runtime = makeWordRuntime();
  const day = 24 * 60 * 60 * 1000;
  const farFuture = Date.now() + 4 * 365 * day;
  const repaired = runtime.normalizeLearning({
    learning: { status: "mastered", srsStage: 5, correctStreak: 2, nextReviewAt: farFuture },
  });
  // 0 は旧データと同じ「SRS未開始」。availableQuizWords の救済分岐に乗り、
  // 次に解いた時点で正しい時計から予定が引き直される。
  assert.equal(repaired.nextReviewAt, 0, "実現しえない未来の復習予定は0へ戻す");
  assert.equal(repaired.srsStage, 5, "段階（学習の積み上げ）は捨てない");
  assert.equal(repaired.status, "mastered", "習得済みの判定も捨てない");

  // 正常に付きうる範囲（最長120日×ばらつき×個人適応で約215日）はそのまま残す。
  const legit = Date.now() + 200 * day;
  const kept = runtime.normalizeLearning({
    learning: { status: "mastered", srsStage: 7, nextReviewAt: legit },
  });
  assert.equal(kept.nextReviewAt, legit, "正常な範囲の復習予定は書き換えない");
});

test("単語帳の移動は後から動かした方を採用し、旧データ同士ではローカルを守る", () => {
  const runtime = makeWordRuntime();
  const older = 1000;
  const newer = 2000;
  const remoteNewer = runtime.mergeDeckPlacement(
    { deckId: "d1", deckUpdatedAt: older },
    { deckId: "d2", deckUpdatedAt: newer },
    "remote",
  );
  const plain = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(remoteNewer), { deckId: "d2", deckUpdatedAt: newer }, "新しい移動を採用する");

  // 左右を入れ替えても同じ結果になる（同期の収束に必要）。
  const swapped = runtime.mergeDeckPlacement(
    { deckId: "d2", deckUpdatedAt: newer },
    { deckId: "d1", deckUpdatedAt: older },
    "remote",
  );
  assert.deepEqual(plain(swapped), { deckId: "d2", deckUpdatedAt: newer }, "引数順で結果が変わらない");

  // 移動時刻を持たない旧データ同士は従来どおりローカル優先（既存の合流結果を変えない）。
  assert.deepEqual(
    plain(runtime.mergeDeckPlacement({ deckId: "d1", deckUpdatedAt: 0 }, { deckId: "d2", deckUpdatedAt: 0 }, "remote")),
    { deckId: "d1", deckUpdatedAt: 0 },
    "旧データ同士はローカルの所属を維持する",
  );

  // 時計が未来にずれた端末の移動時刻は「主張なし」として扱う。
  const future = Date.now() + 60 * 60 * 1000;
  assert.equal(
    runtime.mergeDeckPlacement({ deckId: "d1", deckUpdatedAt: 1000 }, { deckId: "d2", deckUpdatedAt: future }, "remote").deckId,
    "d1",
    "未来のタイムスタンプに移動の優先権を与えない",
  );
});

test("未来日付のストリークは今日へ丸め、同期のたびに連続日数が止まるのを防ぐ", () => {
  const runtime = makeWordRuntime();
  const today = runtime.localDateString(new Date());
  const far = "2030-01-01";

  const repaired = runtime.normalizeStreak({ count: 5, last: far, best: 9 });
  assert.equal(repaired.last, today, "未来日付は今日へ丸める");
  assert.equal(repaired.count, 5, "連続日数は捨てない");
  assert.equal(repaired.best, 9, "過去最高も残す");

  // 未来日付が文字列比較で常に勝ち、正しい日付の記録を負かし続けるのを止める。
  const merged = runtime.mergeStreaks({ count: 5, last: far, best: 9 }, { count: 3, last: today, best: 3 });
  assert.notEqual(merged.last, far, "未来日付をマージ結果に残さない");
  assert.equal(merged.last, today, "現実の日付へ収束する");
});

test("実コードのマージでも、後から動かした単語帳が採用される", () => {
  // mergeDeckPlacement 単体だけを見ていると、mergeWord 側の呼び出しを旧実装へ戻しても
  // 気づけない（2026-08-02の突然変異テストで実際に空振りした）。実経路で固定する。
  const runtime = makeWordRuntime();
  const base = { id: "wordone", term: "apple", meaning: "りんご", addedAt: "2026-01-01T00:00:00.000Z" };
  const inDeck1 = runtime.normalizeWord({ ...base, deckId: "deckone", deckUpdatedAt: 1000 });
  const inDeck2 = runtime.normalizeWord({ ...base, deckId: "decktwo", deckUpdatedAt: 2000 });

  assert.equal(runtime.mergeWord(inDeck1, inDeck2, "remote").deckId, "decktwo",
    "リモート側の新しい移動を採用する");
  assert.equal(runtime.mergeWord(inDeck2, inDeck1, "remote").deckId, "decktwo",
    "ローカル側が新しければローカルの移動を守る（引数順で結果が変わらない）");
  assert.equal(runtime.mergeWord(inDeck1, inDeck2, "remote").deckUpdatedAt, 2000,
    "採用した移動の時刻を残す（次の合流でも勝てるように）");

  // 移動時刻を持たない旧データ同士は従来どおりローカル維持。
  const legacy1 = runtime.normalizeWord({ ...base, deckId: "deckone" });
  const legacy2 = runtime.normalizeWord({ ...base, deckId: "decktwo" });
  assert.equal(runtime.mergeWord(legacy1, legacy2, "remote").deckId, "deckone",
    "旧データ同士は既存の合流結果を変えない");
});

// ---- 2端末の往復（実機同期の代わりに、実コードのマージで往復させる） ----

function twoDeviceWord(overrides) {
  return {
    id: "wordone",
    term: "apple",
    meaning: "りんご",
    addedAt: "2026-01-01T00:00:00.000Z",
    stats: { correct: 3, wrong: 1 },
    history: [{ at: "2026-07-01T00:00:00.000Z", correct: true }],
    learning: { status: "review", srsStage: 2, correctStreak: 1, firstAttempted: true, nextReviewAt: 0 },
    ...overrides,
  };
}

function twoDeviceState(runtime, word, extra) {
  return runtime.normalizeState({
    words: [word],
    decks: [{ id: "deckone", name: "A帳" }, { id: "decktwo", name: "B帳" }],
    activeDeckId: "all",
    ...(extra || {}),
  });
}

for (const addedFirst of [false, true]) {
  test(`移動元に追加した同名カードを別に残し、新規カードの順序を保つ（${addedFirst ? "追加が先" : "移動が先"}）`, () => {
    const original = twoDeviceWord({ deckId: "deckone" });
    const moved = { ...original, term: "Apple", deckId: "decktwo", deckUpdatedAt: 2000 };
    const added = { ...original, id: "wordtwo", stats: { correct: 0, wrong: 0 }, history: [] };
    const other = { ...added, id: "wordthree", term: "pear" };
    const words = addedFirst ? [added, other, moved] : [moved, other, added];
    const local = twoDeviceState(runtime, original);
    const remote = twoDeviceState(runtime, moved, { words });

    const merged = runtime.mergeAppStates(local, remote, { normalized: true });
    const newCard = ["wordtwo", "deckone", 0, 0];
    const otherCard = ["wordthree", "deckone", 0, 0];
    assert.deepEqual(Array.from(merged.words, (w) => [w.id, w.deckId, w.stats.correct, w.history.length]), [
      ["wordone", "decktwo", 3, 1],
      ...(addedFirst ? [newCard, otherCard] : [otherCard, newCard]),
    ]);
  });
}

test("2端末の往復: 単語帳の移動が反映され、往復しても元へ戻らない", () => {
  const runtime = makeWordRuntime();
  const knowsNothing = twoDeviceState(runtime, twoDeviceWord({ deckId: "deckone", deckUpdatedAt: 0 }));
  const moved = twoDeviceState(runtime, twoDeviceWord({ deckId: "decktwo", deckUpdatedAt: 2000 }));

  // 端末Aが端末Bの状態を取り込む
  const a1 = runtime.mergeAppStates(knowsNothing, moved, { normalized: true });
  assert.equal(a1.words[0].deckId, "decktwo", "別端末での移動が反映される");

  // Aが押し戻し、Bが取り込む（ここで元へ戻っていたのが今回の不具合）
  const b1 = runtime.mergeAppStates(moved, a1, { normalized: true });
  assert.equal(b1.words[0].deckId, "decktwo", "往復しても移動が消えない");

  // もう1往復して両端末が一致する（収束する）
  const a2 = runtime.mergeAppStates(a1, b1, { normalized: true });
  assert.equal(
    runtime.stateSignature(a2),
    runtime.stateSignature(b1),
    "2往復で両端末の状態が一致する",
  );

  // 移動を運ぶために学習データを失っていないこと
  assert.equal(a2.words[0].stats.correct, 3, "成績を失わない");
  assert.equal(a2.words[0].stats.wrong, 1, "成績を失わない");
  assert.equal(a2.words[0].history.length, 1, "回答履歴を失わない");
  assert.equal(a2.words[0].learning.srsStage, 2, "SRSの段階を失わない");
  assert.equal(a2.words[0].learning.status, "review", "学習状態を失わない");
});

test("2端末の往復: 時計の狂った端末の値が、正常な端末の学習を壊さない", () => {
  const runtime = makeWordRuntime();
  const day = 24 * 60 * 60 * 1000;
  const healthy = twoDeviceState(
    runtime,
    twoDeviceWord({ deckId: "deckone", learning: { status: "mastered", srsStage: 5, correctStreak: 2, firstAttempted: true, nextReviewAt: Date.now() + 3 * day } }),
    { streak: { count: 4, last: runtime.localDateString(new Date()), best: 9 } },
  );
  // 時計を2030年に設定した端末が作った状態
  const skewed = twoDeviceState(
    runtime,
    twoDeviceWord({ deckId: "deckone", learning: { status: "mastered", srsStage: 5, correctStreak: 2, firstAttempted: true, nextReviewAt: Date.now() + 4 * 365 * day } }),
    { streak: { count: 1, last: "2030-01-01", best: 1 } },
  );

  // 危ないのは「壊れた値しか存在しない」語。両端末に同じ語があると
  // mergeLearningState が小さい方（正常値）を採るため、修復が無くても通ってしまう。
  // 実際の事故は、狂った端末にしか無い語や、自分の端末の保存値が狂っていた場合に起きる。
  const onlyOnSkewed = runtime.normalizeState({
    ...skewed,
    words: [
      ...skewed.words,
      twoDeviceWord({
        id: "wordtwo",
        term: "banana",
        meaning: "バナナ",
        deckId: "deckone",
        learning: { status: "mastered", srsStage: 5, correctStreak: 2, firstAttempted: true, nextReviewAt: Date.now() + 4 * 365 * day },
      }),
    ],
  });

  // 読み込みの時点（自分の保存値が狂っていた場合）で直っていること
  const lone = onlyOnSkewed.words.find((word) => word.id === "wordtwo");
  assert.equal(lone.learning.nextReviewAt, 0, "壊れた復習予定は読み込み時に0へ戻す");
  assert.equal(lone.learning.srsStage, 5, "段階は保つ");

  const merged = runtime.mergeAppStates(healthy, onlyOnSkewed, { normalized: true });
  const carried = merged.words.find((word) => word.id === "wordtwo");
  assert.ok(carried, "狂った端末にしかない語も失わない");
  assert.ok(
    carried.learning.nextReviewAt <= Date.now() + 400 * day,
    "未来へ飛んだ復習予定を同期で持ち込ませない（習得語が出題から消えない）",
  );
  assert.equal(carried.learning.srsStage, 5, "同期後も段階は保つ");
  assert.ok(
    merged.words[0].learning.nextReviewAt <= Date.now() + 400 * day,
    "両端末にある語も未来へ飛ばさない",
  );
  assert.notEqual(merged.streak.last, "2030-01-01", "未来日付のストリークを残さない");
  assert.ok(merged.streak.count > 0, "連続日数を0にはしない");

  // 逆順でも同じ結論になる（どちらが先に同期しても壊れない）
  const reversed = runtime.mergeAppStates(onlyOnSkewed, healthy, { normalized: true });
  const reversedCarried = reversed.words.find((word) => word.id === "wordtwo");
  assert.ok(
    reversedCarried.learning.nextReviewAt <= Date.now() + 400 * day,
    "取り込む向きが逆でも未来の復習予定を残さない",
  );
  assert.notEqual(reversed.streak.last, "2030-01-01", "向きが逆でも未来日付を残さない");
});

// ===== 端末に保存する形の省略（compactStateForStorage） =====

const AT = "2026-01-01T00:00:00.000Z";
const save = (state) => JSON.stringify(runtime.compactStateForStorage(state));
const plain = (value) => JSON.parse(JSON.stringify(value));
function assertRoundTrip(state) {
  const before = JSON.stringify(state);
  const saved = save(state);
  assert.equal(JSON.stringify(state), before, "元の状態は変えない（送信・書き出しの形が変わらない）");
  assert.deepStrictEqual(
    plain(runtime.normalizeState(JSON.parse(saved))),
    plain(runtime.normalizeState(JSON.parse(before))),
  );
  assert.deepStrictEqual(
    plain(runtime.normalizeState(runtime.compactStateForStorage(state))),
    plain(runtime.normalizeState(state)),
  );
}

const baseState = (words, extra = {}) => ({
  learningSchemaVersion: 1,
  words,
  decks: [{ id: "d1", name: "単語帳1", updatedAt: 0 }, { id: "d2", name: "別", updatedAt: 5 }],
  quizCounter: 3,
  activeDeckId: "all",
  savedAt: 1,
  deletions: {},
  trash: [],
  trashPurges: {},
  streak: { count: 1, last: "2026-01-01" },
  ...extra,
});

test("保存の往復: 代表的な語と壊れた値を含んでも normalizeState の結果が変わらない", () => {
  const word = (id, extra = {}) => runtime.normalizeWord({ id, term: id, meaning: "意味", addedAt: AT, deckId: "d1", ...extra });
  const words = [
    word("fresh"),
    word("learning", { stats: { correct: 1, wrong: 1 }, history: [{ at: AT, correct: true }] }),
    word("mastered", { learning: { status: "mastered", masteryVerify: "flashcard", srsStage: 3 } }),
    word("wrongonly", { stats: { correct: 0, wrong: 2 } }),
    word("fav", { favorite: true, favoriteUpdatedAt: 9, deckId: "d2", deckUpdatedAt: 4 }),
    word("rich", { cefr: { level: "B1" }, pos: { tag: "n" }, enrich: { examples: ["x"] }, historyDaily: { days: { "2026-01-01": "1+" } } }),
    // stats があるのに learning が未学習の既定値（省くと推定で mastered に変わる組み合わせ）
    { ...word("statsonly"), stats: { correct: 3, wrong: 0 } },
    { ...word("attempted"), learning: { ...word("x").learning, firstAttempted: true } },
    { id: "bare", term: "bare", meaning: "意味", addedAt: AT, deckId: "d1", stats: { correct: 2, wrong: 0 } },
    { id: "broken", term: "broken", meaning: "意味", addedAt: AT, deckId: "d1", stats: { correct: -1, wrong: "2" },
      history: "abc", historyDaily: { days: null }, enrich: "x", cefr: { level: "Z9" }, pos: 3, favorite: "",
      learning: { status: "zzz", nextReviewAt: 9e15 } },
    null,
  ];
  assertRoundTrip(baseState(words, { trash: [{ id: "t1", word: word("gone"), deletedAt: Date.now() }] }));
  const saved = JSON.parse(save(baseState([{ ...word("fresh"), future: 1 }])));
  assert.deepStrictEqual(Object.keys(saved.words[0]).sort(), ["addedAt", "deckId", "future", "id", "meaning", "term"]);
  assert.ok(JSON.parse(save(baseState([words[6]]))).words[0].stats);
});

test("保存の往復: 乱数で作った 600 語", () => {
  let seed = 7;
  const pick = (list) => list[(seed = (seed * 48271) % 2147483647) % list.length];
  const words = Array.from({ length: 600 }, (_, i) => ({
    id: `r${i}`, term: `term${i}`, meaning: "意味", addedAt: AT, deckId: pick(["d1", "d2"]),
    deckUpdatedAt: pick([0, 0, 5, undefined]),
    cefr: pick([null, undefined, { level: "A1", estimated: false }]),
    pos: pick([null, { tag: "v", tags: ["v"] }]),
    enrich: pick([null, undefined, { pronunciation: null }, { examples: ["e"] }]),
    favorite: pick([false, true, undefined]),
    favoriteUpdatedAt: pick([0, 3]),
    progressUpdatedAt: pick([0, 8]),
    stats: pick([undefined, { correct: 0, wrong: 0 }, { correct: 2, wrong: 0 }, { correct: 0, wrong: 1 }]),
    history: pick([undefined, [], [{ at: AT, correct: false }]]),
    historyDaily: pick([undefined, { days: {} }, { days: { "2026-01-02": "a+" } }]),
    learning: pick([undefined, runtime.normalizeLearning({}), runtime.normalizeLearning({ stats: { correct: 1 } })]),
  }));
  assertRoundTrip(baseState(words));
  assertRoundTrip(runtime.normalizeState(baseState(words)));
});

test("保存の大きさ: 未学習 11,000 語 + 学習済み 200 語が 500 万文字未満", () => {
  const uuid = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const words = Array.from({ length: 11200 }, (_, i) => runtime.normalizeWord({
    id: uuid(i), term: `vocabulary${i}`, meaning: "意味の説明はこのくらいの長さ（名詞）", addedAt: AT, deckId: uuid(0),
    ...(i < 200 ? { stats: { correct: 5, wrong: 1 }, history: Array.from({ length: 6 }, (_, n) => ({ at: `2026-01-0${n + 1}T00:00:00.000Z`, correct: true })) } : {}),
  }));
  const size = save(baseState(words)).length;
  assert.ok(size < 5_000_000, String(size));
});

test("端末への保存はすべて省略した形を通す", () => {
  assert.doesNotMatch(html, /(const json =|idb\.set\(STORAGE_KEY,) JSON\.stringify\(appState\)/);
  assert.match(html, /state: compactStateForStorage\(undoSnapshot\),/);
});

// ===== 生の履歴からあふれた解答を通算に数える =====

const answers = (from, count) => Array.from({ length: count }, (_, i) => ({
  at: new Date(Date.UTC(2026, 0, 1) + (from + i) * 3_600_000).toISOString(),
  correct: (from + i) % 3 !== 0,
}));
const solved = (entries, stats) => runtime.normalizeWord({
  id: "w", term: "apple", meaning: "りんご", addedAt: AT, history: entries,
  stats: stats || { correct: entries.filter((e) => e.correct).length, wrong: entries.filter((e) => !e.correct).length },
});
const total = (word) => word.stats.correct + word.stats.wrong;

test("通算: 同じ 60 回を持つ 2 台が別々に 10 回ずつ解くと 80。順番・再合流でも同じ", () => {
  const a = solved([...answers(0, 60), ...answers(100, 10)]);
  const b = solved([...answers(0, 60), ...answers(200, 10)]);
  const ab = runtime.mergeWord(a, b);
  const all = [...answers(0, 60), ...answers(100, 10), ...answers(200, 10)];
  assert.equal(total(ab), 80);
  assert.equal(ab.stats.correct, all.filter((e) => e.correct).length);
  assert.deepStrictEqual(plain(runtime.mergeWord(b, a).stats), plain(ab.stats));
  for (const again of [a, b, ab]) assert.deepStrictEqual(plain(runtime.mergeWord(ab, again).stats), plain(ab.stats));
  const c = solved([...answers(0, 60), ...answers(300, 10)]);
  assert.equal(total(runtime.mergeWord(ab, c)), 90);
  assert.equal(total(runtime.mergeWord(a, runtime.mergeWord(b, c))), 90);
});

test("通算: 片方の生の履歴と他方の日別にある同じ解答は 1 回だけ数える", () => {
  const long = solved(answers(0, 70));
  const short = solved(answers(0, 30));
  assert.equal(total(runtime.mergeWord(long, short)), 70);
  assert.equal(total(runtime.mergeWord({ ...short, historyDaily: long.historyDaily }, short)), 30);
});

test("通算: 日別の古い日が上限で落ちても減らない", () => {
  const big = solved(answers(0, 2500), { correct: 1700, wrong: 800 });
  const merged = runtime.mergeWord(big, solved(answers(3000, 10)));
  assert.ok(merged.stats.correct >= 1700 && merged.stats.wrong >= 800);
});

// ---- 単語帳の削除の同期・訳の書き換え ----
const deckState = (decks, words = [], extra = {}) => ({ decks, words, activeDeckId: "all", ...extra });
const d1 = { id: "d1", name: "単語帳1", updatedAt: 0 };
const x = { id: "x", name: "消す", updatedAt: 100 };
const ids = (state) => Array.from(state.decks, (deck) => deck.id);

test("削除した単語帳は、古い状態を持つ端末と合流しても戻らない", () => {
  const at = Date.now() - 1000;
  const a = deckState([d1], [word({ deckId: "d1", deckUpdatedAt: at })], { deckDeletions: { x: at } });
  const b = deckState([d1, x], [word({ deckId: "x" })], { activeDeckId: "x" });
  for (const [l, r] of [[a, b], [b, a]]) {
    const merged = runtime.mergeAppStates(l, r);
    assert.deepEqual(ids(merged), ["d1"]);
    assert.equal(merged.words.length, 1);
    assert.equal(merged.words[0].deckId, "d1");
    assert.equal(merged.activeDeckId, "all");
    assert.equal(merged.deckDeletions.x, at);
    assert.notEqual(runtime.stateSignature(merged), runtime.stateSignature(runtime.normalizeState(b)));
  }
});

test("語がある・削除より後に改名した・同名の別の単語帳があるときは残して、残した記録は消す", () => {
  const at = Date.now() - 1000;
  const a = deckState([d1], [], { deckDeletions: { x: at } });
  const withWord = runtime.mergeAppStates(a, deckState([d1, x], [word({ id: "new", term: "pear", deckId: "x" })]));
  assert.deepEqual(ids(withWord), ["d1", "x"]);
  assert.equal(withWord.deckDeletions.x, undefined);
  assert.deepEqual(ids(runtime.mergeAppStates(a, deckState([d1, { ...x, updatedAt: at + 1 }]))), ["d1", "x"]);
  const sameName = { id: "y", name: "消す", updatedAt: at + 1 };
  const merged = runtime.mergeAppStates(deckState([d1, x]), deckState([d1, sameName], [], { deckDeletions: { x: at } }));
  assert.equal(merged.decks.length, 2);
});

test("全部の単語帳が削除されていても1冊残す。__proto__ のIDでも壊れない", () => {
  const at = Date.now() - 1000;
  const records = JSON.parse(`{"d1":${at},"x":${at},"__proto__":${at}}`);
  const merged = runtime.mergeAppStates(deckState([d1], [], { deckDeletions: records }), deckState([x]));
  assert.deepEqual(ids(merged), ["x"]);
  assert.equal(merged.deckDeletions.x, undefined);
  assert.equal(merged.deckDeletions.__proto__, at);
});

test("戻した単語帳は、他の端末に残る削除記録に負けない", () => {
  const at = Date.now() - 1000;
  const restored = runtime.normalizeState(deckState([d1, x]));
  runtime.reviveRestoredDecks(restored, { x: at, gone: at });
  assert.equal(restored.deckDeletions.x, undefined);
  assert.equal(restored.deckDeletions.gone, at);
  const merged = runtime.mergeAppStates(restored, deckState([d1], [], { deckDeletions: { x: at } }));
  assert.deepEqual(ids(merged), ["d1", "x"]);
});

test("直した訳は新しい方が勝ち、成績は変わらない。順番を入れ替えても同じ", () => {
  const old = word({ meaning: "古い訳" });
  const edited = word({ meaning: "新しい訳／別の訳", meaningUpdatedAt: 2000 });
  for (const [l, r] of [[old, edited], [edited, old]]) {
    const merged = runtime.mergeWord(l, r);
    assert.equal(merged.meaning, "新しい訳／別の訳");
    assert.equal(merged.meaningUpdatedAt, 2000);
    assert.deepEqual(merged.learning, runtime.mergeWord(old, old).learning);
  }
  const other = word({ meaning: "同時刻の訳", meaningUpdatedAt: 2000 });
  assert.equal(runtime.mergeWord(edited, other).meaning, runtime.mergeWord(other, edited).meaning);
  assert.equal(runtime.mergeWord(old, word({ meaning: "相手" })).meaning, "古い訳");
  assert.ok(!("meaningUpdatedAt" in runtime.normalizeWord(old)));
});

test("進んだ時計の端末が直した訳も、受け取ってから直せば訂正が勝つ", () => {
  const ahead = word({ meaning: "Aの訳", meaningUpdatedAt: Date.now() + 3600000 });
  const onB = runtime.normalizeWord(ahead);
  assert.equal(onB.meaningUpdatedAt, ahead.meaningUpdatedAt);
  // saveWordMeaning の時刻の付け方（前の時刻より後）
  const fixed = { ...onB, meaning: "Bの訂正", meaningUpdatedAt: Math.max(Date.now(), onB.meaningUpdatedAt + 1) };
  assert.equal(runtime.mergeWord(ahead, fixed).meaning, "Bの訂正");
  assert.equal(runtime.mergeWord(fixed, ahead).meaning, "Bの訂正");
});

test("削除より後に訳を直した語は、古い削除記録を持つ端末と合流しても残る", () => {
  const at = Date.now();
  const make = (meaningUpdatedAt) => runtime.normalizeState({
    decks: [{ id: "d1", name: "A" }],
    words: [word({ deckId: "d1", progressUpdatedAt: 0, history: [], addedAt: new Date(at - 60000).toISOString(), meaning: "直した訳", ...(meaningUpdatedAt ? { meaningUpdatedAt } : {}) })],
  });
  const deleted = () => runtime.normalizeState({
    decks: [{ id: "d1", name: "A" }],
    words: [],
    deletions: { "d1 apple": at - 30000 },
  });
  const meanings = (state) => Array.from(state.words, (item) => item.meaning);
  for (const merge of [(a, b) => runtime.mergeAppStates(a, b), (a, b) => runtime.mergeAppStates(b, a)]) {
    assert.deepEqual(meanings(merge(make(at - 1000), deleted())), ["直した訳"]);
    assert.deepEqual(meanings(merge(make(at - 40000), deleted())), [], "直した後の削除は効く");
    assert.deepEqual(meanings(merge(make(), deleted())), []);
  }
});

test("訳を直した端末へ同じ内容が戻っても「変化なし」になる", () => {
  const edited = runtime.normalizeState(deckState([d1], [word({ deckId: "d1" })]));
  Object.assign(edited.words[0], { meaning: "直した訳", meaningUpdatedAt: Date.now() }); // 編集は末尾へ足す
  const returned = JSON.parse(JSON.stringify(runtime.normalizeState(JSON.parse(JSON.stringify(edited)))));
  const merged = runtime.mergeAppStates(edited, returned);
  assert.equal(runtime.stateSignature(merged), runtime.stateSignature(edited));
});

test("訳の保存は空・長すぎる値を受け付けない", () => {
  const target = word({ meaning: "元の訳" });
  let value = "";
  let saved = 0;
  const error = { textContent: "" };
  const form = {
    dataset: { meaningForm: target.id },
    querySelector: (selector) => (selector === "input" ? { value } : error),
  };
  const context = {
    appState: { words: [target] }, currentQuiz: {}, setStatus() {}, saveState: () => { saved += 1; },
    elements: { savedList: { querySelector: () => null } },
  };
  vm.runInNewContext(`${extractFunction("saveWordMeaning")}; globalThis.save = saveWordMeaning;`, context);
  for (value of ["", "  ", "／", "あ".repeat(201)]) context.save(form);
  assert.equal(saved, 0);
  assert.equal(target.meaning, "元の訳");
  const learningBefore = JSON.stringify(target.learning);
  value = "  新しい訳／別の訳 ";
  context.save(form);
  assert.equal(target.meaning, "新しい訳／別の訳");
  assert.ok(target.meaningUpdatedAt > 0);
  assert.equal(JSON.stringify(target.learning), learningBefore);
  assert.equal(context.currentQuiz, null);
  assert.equal(saved, 1);
});

test("無くなった単語帳のゴミ箱の語は、先頭の単語帳に同じ語があっても合流で消えない", () => {
  const deletedAt = Date.now() - 1000;
  const entry = { id: "t", word: word({ id: "gone", deckId: "x" }), deletedAt };
  const a = deckState([d1], [word({ deckId: "d1" })], { trash: [entry] });
  const b = deckState([d1], [word({ deckId: "d1" })]);
  for (const [l, r] of [[a, b], [b, a], [a, a]]) {
    const merged = runtime.mergeAppStates(l, r);
    assert.deepEqual(Array.from(merged.trash, (item) => [item.id, item.word.deckId]), [["t", "x"]]);
    assert.equal(runtime.normalizeState(plain(merged)).trash[0].word.deckId, "x");
  }
  const purged = runtime.mergeAppStates(a, { ...b, trashPurges: { "x:apple": deletedAt } });
  assert.equal(purged.trash.length, 0, "完全削除は届く");
});

test("送る state は、単語帳を削除したことが無くても deckDeletions を必ず持つ（サーバーが 1.8.0 以前と見分ける）", () => {
  const old = deckState([d1], [word({ deckId: "d1" })]);
  assert.ok(!("deckDeletions" in old));
  for (const appState of [runtime.defaultState(), runtime.normalizeState(old), runtime.normalizeState(null), runtime.mergeAppStates(old, old)]) {
    const context = { appState, LEARNING_SCHEMA_VERSION: 1 };
    vm.runInNewContext(`${extractFunction("buildSyncPayloadState")}; globalThis.sent = JSON.stringify({ state: buildSyncPayloadState() });`, context);
    assert.deepEqual(JSON.parse(context.sent).state.deckDeletions, {});
  }
});

// ---- 外れる写し（ゴミ箱・削除に負けた語）にだけある解答を、残る同じカードへ移す ----
const DAY = 86_400_000;
const START = Date.now() - 10 * DAY;
// answersAt は START からの日数。偶数番目を正解にする
const card = (answersAt, extra = {}) => runtime.normalizeWord({
  id: "w1", term: "apple", meaning: "元の訳", deckId: "d1", addedAt: new Date(START).toISOString(),
  progressUpdatedAt: answersAt.length ? START + Math.max(...answersAt) * DAY : 0,
  stats: { correct: Math.ceil(answersAt.length / 2), wrong: Math.floor(answersAt.length / 2) },
  history: answersAt.map((at, i) => ({ at: new Date(START + at * DAY).toISOString(), correct: i % 2 === 0 })),
  learning: answersAt.length
    ? learning({ srsStage: answersAt.length, srsUpdatedAt: START + Math.max(...answersAt) * DAY })
    : { status: "new" },
  ...extra,
});
const device = (words, extra) => runtime.normalizeState(deckState([d1], words, extra));
const deletedDevice = (id, at, copy) => device([], {
  deletions: { "d1 apple": START + at * DAY },
  trash: copy ? [{ id, word: copy, deletedAt: START + at * DAY }] : [],
});
const answeredAt = (target) => Array.from(target.history, (entry) => (Date.parse(entry.at) - START) / DAY);
const permutations = (list) => list.length < 2 ? [list]
  : list.flatMap((item, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [item, ...rest]));

test("削除より後に別の端末で直した（解答した）語へ、ゴミ箱の写しにだけある解答・成績・復習状態を移す", () => {
  const a = deletedDevice("t1", 5, card([1, 2, 3], { favorite: true, favoriteUpdatedAt: START }));
  const edited = device([card([], { meaning: "直した訳", meaningUpdatedAt: START + 6 * DAY })]);
  const answered = device([card([6])]);
  for (const [b, meaning, days] of [[edited, "直した訳", [1, 2, 3]], [answered, "元の訳", [1, 2, 3, 6]]]) {
    for (const [l, r] of [[a, b], [b, a]]) {
      const merged = runtime.mergeAppStates(l, r);
      assert.equal(merged.words.length, 1);
      const [live] = merged.words;
      assert.equal(live.meaning, meaning);
      assert.deepEqual(answeredAt(live), days);
      assert.equal(total(live), days.length);
      assert.equal(live.learning.srsUpdatedAt, START + days.at(-1) * DAY);
      assert.equal(live.favorite, true);
      assert.equal(merged.trash.length, 0);
      for (const again of [a, b, merged]) {
        for (const state of [runtime.mergeAppStates(merged, again), runtime.mergeAppStates(again, merged)]) {
          assert.equal(runtime.stateSignature(state), runtime.stateSignature(merged), "合流し直しても変わらない");
        }
      }
    }
  }
});

test("古い写しの訳・お気に入り・所属は、残った語の新しいものに勝たない。追加し直した語（別のID）や完全削除した写しは混ぜない", () => {
  const old = card([1], { meaning: "古い訳", meaningUpdatedAt: START + DAY, favorite: true, favoriteUpdatedAt: START + DAY, deckUpdatedAt: START });
  const live = card([], {
    meaning: "新しい訳", meaningUpdatedAt: START + 6 * DAY, favorite: false, favoriteUpdatedAt: START + 6 * DAY, deckUpdatedAt: START + 4 * DAY,
  });
  const a = deletedDevice("t1", 5, old);
  for (const [l, r] of [[a, device([live])], [device([live]), a]]) {
    const [word] = runtime.mergeAppStates(l, r).words;
    assert.deepEqual([word.meaning, word.favorite, word.deckId, word.deckUpdatedAt], ["新しい訳", false, "d1", START + 4 * DAY]);
    assert.deepEqual(answeredAt(word), [1]);
  }
  const readded = card([], { id: "w2", addedAt: new Date(START + 6 * DAY).toISOString() });
  const purged = { ...a, trash: [], trashPurges: { "d1:apple": START + 5 * DAY } };
  for (const states of [[a, device([readded])], [runtime.mergeAppStates(purged, a), device([live])]]) {
    for (const [l, r] of [states, [...states].reverse()]) {
      const merged = runtime.mergeAppStates(l, r);
      assert.deepEqual(answeredAt(merged.words[0]), []);
      assert.equal(merged.trash.length, 0);
    }
  }
});

test("ゴミ箱から戻した直後に、削除記録と古い写しを持つ端末と合流しても、戻した語は消えず成績も二重にならない", () => {
  const copy = card([1, 2, 3]);
  const b = deletedDevice("t1", 5, copy);
  const restoredAt = new Date(START + 7 * DAY).toISOString();
  let a = device([{ ...copy, addedAt: restoredAt }]); // restoreTrashWord: 追加時刻を今にし、手元の記録を消す
  let server = b;
  for (let i = 0; i < 3; i += 1) {
    a = runtime.mergeAppStates(a, server);
    server = runtime.mergeAppStates(b, a);
    for (const state of [a, server]) {
      assert.equal(state.words[0]?.addedAt, restoredAt, "写しの古い追加時刻へ戻すと、次の合流で削除記録に負ける");
      assert.equal(total(state.words[0]), 3);
      assert.equal(state.trash.length, 0);
    }
  }
});

test("単語帳を消した後に別の単語帳へ戻した語へ、完全削除の記録で外れる写しの解答を移す", () => {
  // restoreTrashWord は、元の単語帳が無ければ d1 へ戻して d9 の写しに完全削除の記録を付ける
  const purges = { "d9:apple": START + 7 * DAY };
  const b = device([], { trash: [{ id: "t1", word: card([1, 2], { deckId: "d9" }), deletedAt: START + 5 * DAY }] });
  const live = device([card([1], { addedAt: new Date(START + 7 * DAY).toISOString() })], { trashPurges: purges });
  const again = device([], { trash: [{ id: "t2", word: card([1]), deletedAt: START + 8 * DAY }], trashPurges: purges });
  const other = device([card([], { id: "w2", addedAt: new Date(START + 7 * DAY).toISOString() })], { trashPurges: purges });
  for (const [a, days] of [[live, [1, 2]], [again, [1, 2]], [other, []]]) {
    for (const [l, r] of [[a, b], [b, a]]) {
      const merged = runtime.mergeAppStates(l, r);
      const cards = [...merged.words, ...merged.trash.map((entry) => entry.word)];
      assert.equal(cards.length, 1);
      assert.deepEqual(answeredAt(cards[0]), days);
      assert.equal(total(cards[0]), days.length);
    }
  }
});

test("時計の進んだ端末で解答して消した写しは、中身が同じなら合流で変わらない（送り合いを続けない）", () => {
  const ahead = Date.now() + DAY / 24;
  const copy = card([1]);
  copy.learning = { ...copy.learning, srsUpdatedAt: ahead };
  const a = deletedDevice("t1", 5, copy);
  assert.equal(a.trash[0].word.learning.srsUpdatedAt, ahead);
  assert.equal(runtime.mergeAppStates(a, a).trash[0].word.learning.srsUpdatedAt, ahead);
});

test("同じカードの削除・編集・未送信の解答がどの順で合流しても、同じ結果になり、解答を失わない", () => {
  const states = [
    deletedDevice("t1", 5, card([1, 2])), // 削除した
    deletedDevice("t2", 5.5, card([1, 3])), // 別に削除した
    device([card([1, 4])]), // 削除の前の解答をまだ送っていない
    device([card([1], { meaning: "直した訳", meaningUpdatedAt: START + 6 * DAY })]), // 削除の後に直した
  ];
  const results = permutations(states).map((order) => order.reduce((l, r) => runtime.mergeAppStates(l, r)));
  for (const merged of results) {
    assert.deepEqual(answeredAt(merged.words[0]), [1, 2, 3, 4]);
    assert.equal(total(merged.words[0]), 4);
    assert.equal(merged.words[0].meaning, "直した訳");
    assert.equal(runtime.stateSignature(merged), runtime.stateSignature(results[0]));
  }
  // 残る語が無ければ、ゴミ箱の写しへ集める（戻したときに成績が残る）
  for (const order of permutations(states.slice(0, 3))) {
    const merged = order.reduce((l, r) => runtime.mergeAppStates(l, r));
    assert.equal(merged.words.length, 0);
    assert.deepEqual(Array.from(merged.trash, (entry) => [entry.id, answeredAt(entry.word)]), [["t2", [1, 2, 3, 4]]]);
  }
});

test("中身の違うゴミ箱の写しを持つ端末どうしは、送り合いを続けずにそろう", () => {
  const make = (days) => deletedDevice("t1", 5, card(days));
  let server = make([1]);
  const devices = [make([1, 2]), make([1, 3])];
  let pushes = 0;
  for (let round = 0; round < 6; round += 1) {
    pushes = 0;
    devices.forEach((local, i) => {
      devices[i] = runtime.mergeAppStates(local, server);
      if (runtime.stateSignature(devices[i]) === runtime.stateSignature(server)) return;
      server = devices[i];
      pushes += 1;
    });
  }
  assert.equal(pushes, 0);
  for (const state of [server, ...devices]) assert.deepEqual(answeredAt(state.trash[0].word), [1, 2, 3]);
});

test("改名した単語帳の旧名で作り直した単語帳は、並び順がどちらでも別の1冊として残る", () => {
  const word = (id, term, meaning, deckId) => ({ id, term, meaning, deckId, addedAt: new Date().toISOString() });
  const d1Old = { id: "d1", name: "英語", updatedAt: 0 };
  const d1 = { id: "d1", name: "英検", updatedAt: 1000 };
  const d2 = { id: "d2", name: "英語", updatedAt: 0 };
  const stale = { decks: [d1Old], words: [word("a", "run", "走る", "d1")] };
  for (const decks of [[d1, d2], [d2, d1]]) {
    const merged = runtime.mergeAppStates(stale, {
      decks,
      words: [word("a", "run", "走る", "d1"), word("b", "run", "経営する", "d2"), word("c", "new", "新しい", "d2")],
    });
    assert.deepEqual(Array.from(merged.decks, (deck) => `${deck.id}:${deck.name}`).sort(), ["d1:英検", "d2:英語"]);
    assert.deepEqual(Array.from(merged.words, (w) => `${w.deckId}:${w.meaning}`).sort(), ["d1:走る", "d2:新しい", "d2:経営する"]);
  }
});

test("改名後の名前と同じ単語帳が受信側に別IDであっても、1冊にまとまる", () => {
  const merged = runtime.mergeAppStates(
    { decks: [{ id: "d1", name: "英語", updatedAt: 0 }], words: [] },
    { decks: [{ id: "d1", name: "英検", updatedAt: 1000 }, { id: "d9", name: "英検", updatedAt: 0 }], words: [] },
  );
  assert.deepEqual(Array.from(merged.decks, (deck) => `${deck.id}:${deck.name}`), ["d1:英検"]);
});
