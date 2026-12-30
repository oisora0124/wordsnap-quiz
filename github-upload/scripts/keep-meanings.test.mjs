// 取り込みで別の訳を捨てない・読めなかった行を確認画面で知らせる修正を、実コードのまま固定する。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";

const html = readFileSync(new URL("../publish/index.html", import.meta.url), "utf8");

// トップレベルの宣言は行頭の閉じ括弧で終わる
function extractFunction(name) {
  const start = html.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `function ${name} not found`);
  return html.slice(start, html.indexOf("\n}\n", start) + 3);
}
const extractConst = (name) => {
  const start = html.indexOf(`const ${name} `);
  return html.slice(start, html.indexOf(";\n", start) + 1);
};

function load(consts, functions, prelude = "", globals = {}) {
  const sandbox = { ...globals };
  new Script(
    [prelude, ...consts.map(extractConst), ...functions.map(extractFunction),
      `globalThis.__x = { ${functions.join(", ")} };`].join("\n"),
  ).runInNewContext(sandbox);
  return sandbox.__x;
}

const PARSE = ["normalizeTerm", "normalizeMeaning", "stripNoise", "cleanTermText", "firstMeaning",
  "droppedEnglishTail", "looksLikeHeadword", "validPair", "parseVocabulary", "formatLineNumbers", "formatSavedDiffs",
  "buildParseResultMessage"];
const parser = (words = [], trash = []) =>
  load(["JP_CHAR", "IPA_CHARS", "POS_HEAD", "SENTENCE_END_CHARS", "TERM_POS_PAREN"], PARSE,
    `const appState = ${JSON.stringify({ words, trash })};`);

const meanings = (result) => Array.from(result.candidates, (c) => c.meaning);
const INPUT = "book 本\nbook 予約を入れる\nissue 問題\nissue 発行する\nrun 走る\nrun 経営する\nlook up 調べる\nbanana";

test("同じ単語の別の訳は ／ でまとめ、読めない行を返す", () => {
  const result = parser().parseVocabulary(INPUT);
  assert.deepEqual(meanings(result), ["本／予約を入れる", "問題／発行する", "走る／経営する", "調べる"]);
  assert.equal(result.mergedCount, 3);
  assert.equal(result.dupInputCount, 0);
  assert.equal(result.mergedExample, "本／予約を入れる");
  assert.deepEqual(Array.from(result.unreadableLines), [8]);
});

test("同じ訳の繰り返しと5つ目以降は重複。訳が次の行の形でもまとめる", () => {
  const p = parser();
  const same = p.parseVocabulary("book 本\nBook 本\nbook 本／予約\nbook 予約");
  assert.deepEqual(meanings(same), ["本／予約"]);
  assert.deepEqual([same.mergedCount, same.dupInputCount], [1, 2]);
  const many = p.parseVocabulary("run 一\nrun 二\nrun 三\nrun 四\nrun 五");
  assert.deepEqual(meanings(many), ["一／二／三／四"]);
  assert.deepEqual([many.mergedCount, many.dupInputCount], [3, 1]);
  const multi = p.parseVocabulary("book\n本\nbook\n予約を入れる");
  assert.deepEqual(meanings(multi), ["本／予約を入れる"]);
  assert.deepEqual(Array.from(multi.unreadableLines), []);
});

test("保存済み・ごみ箱の語はまとめない", () => {
  const result = parser([{ term: "book", meaning: "本" }], [{ word: { term: "run" } }])
    .parseVocabulary("book 予約\nbook 帳簿\nrun 走る\nrun 経営する");
  assert.equal(result.candidates.length, 0);
  assert.deepEqual([result.dupSavedCount, result.dupTrashCount, result.mergedCount], [2, 2, 0]);
});

test("保存済みの語を違う訳で取り込んだら知らせる。保存済みは書き換えない", () => {
  const words = [{ term: "book", meaning: "本／帳簿" }, { term: "run", meaning: "走る、駆ける" }];
  const p = parser(words);
  const result = p.parseVocabulary("book 本\nbook 予約を入れる\nbook 予約を入れる\nrun 走る");
  assert.deepEqual(JSON.parse(JSON.stringify(result.dupSavedDiffs)),
    [{ term: "book", saved: "本／帳簿", incoming: "予約を入れる" }]);
  assert.equal(result.dupSavedCount, 4);
  const note = "保存済みの単語と訳が違うもの: book（保存済み: 本／帳簿 → 入力: 予約を入れる）。";
  assert.ok(p.buildParseResultMessage(result).endsWith(note));
  const many = Array.from({ length: 7 }, (_, i) => ({ term: `w${"abcdefg"[i]}`, saved: "a", incoming: "b" }));
  assert.ok(p.formatSavedDiffs(many).endsWith("、ほか2語"));
});

test("保存できる候補が無ければ、成功表示も「元に戻す」の破棄もせずに戻る", async () => {
  const anchor = 'elements.saveParsedButton.addEventListener("click", async () => {';
  const start = html.indexOf(anchor) + anchor.length;
  const body = html.slice(start, html.indexOf("\n});\n", start));
  const log = [];
  const sandbox = {
    window: { clearTimeout: (id) => log.push(`clear:${id}`) },
    inlineSaveNoticeTimer: 7,
    saveParsedBusy: false,
    candidates: [{ term: "book", meaning: "" }],
    appState: { words: [], decks: [{ id: "d" }] },
    elements: {},
    validPair: () => null,
    normalizeTerm: (t) => t,
  };
  for (const name of ["renderCandidates", "setStatus", "showInlineSaveNotice", "playSound", "clearUndo", "scheduleInlineSaveSuccess"]) {
    sandbox[name] = () => log.push(name);
  }
  await new Script(`(async () => {${body}})()`).runInNewContext(sandbox);
  assert.deepEqual(log, ["clear:7", "renderCandidates", "setStatus", "showInlineSaveNotice", "playSound"]);
  assert.equal(sandbox.saveParsedBusy, false);
});

test("対応の取れた括弧は残し、余った閉じ括弧だけを外す", () => {
  const p = parser();
  const merged = p.parseVocabulary("book 本（書籍）\nbook 予約する");
  assert.deepEqual(meanings(merged), ["本（書籍）／予約する"]);
  assert.deepEqual(meanings(p.parseVocabulary("apple(りんご)\nbank 銀行（川岸））")), ["りんご", "銀行（川岸）"]);
  const { meaningsTooClose } = load([], ["normalizeMeaning", "meaningsTooClose"]);
  assert.equal(meaningsTooClose(merged.candidates[0].meaning, "本"), true);
});

test("1行の訳に「／」で並んでいても、空と重複を除いて4つまで", () => {
  const p = parser();
  assert.deepEqual(meanings(p.parseVocabulary("run 走る／経営する／動く／流れる／立候補する")), ["走る／経営する／動く／流れる"]);
  assert.deepEqual(meanings(p.parseVocabulary("run 走る／／走る／走る／")), ["走る"]);
});

test("保存時の重複の理由に、違うときだけ保存済みの訳を添える", async () => {
  const anchor = 'elements.saveParsedButton.addEventListener("click", async () => {';
  const start = html.indexOf(anchor) + anchor.length;
  const body = html.slice(start, html.indexOf("\n});\n", start));
  const candidates = [{ term: "book", meaning: "予約する" }, { term: "run", meaning: "走る" }];
  const noop = () => {};
  await new Script(`(async () => {${body}})()`).runInNewContext({
    saveParsedBusy: false,
    candidates,
    appState: { decks: [{ id: "d" }], words: [
      { deckId: "d", term: "book", meaning: "本" }, { deckId: "d", term: "run", meaning: "走る／経営する" }] },
    elements: {}, window: { clearTimeout: noop }, inlineSaveNoticeTimer: 0,
    validPair: (term, meaning) => ({ term, meaning }), normalizeTerm: (t) => t, deckName: () => "D",
    renderCandidates: noop, setStatus: noop, showInlineSaveNotice: noop, playSound: noop,
  });
  assert.deepEqual(candidates.map((c) => c.problem),
    ["「D」に同じ単語があります（保存済みの訳: 本）。", "「D」に同じ単語があります。"]);
});

test("まとめた訳のどれかと同じ訳の語は誤答にしない", () => {
  const { meaningsTooClose, pickDistractors } = load([],
    ["shuffle", "normalizeTerm", "normalizeMeaning", "spellingDistance", "meaningsTooClose", "pickDistractors"]);
  const word = (term, meaning) => ({ id: term, term, meaning });
  const answer = word("book", "本／予約を入れる");
  const picked = pickDistractors(
    [word("tome", "本"), word("reserve", "予約を入れる"), word("volume", "本／巻"), word("cat", "猫")], answer);
  assert.deepEqual(Array.from(picked, (w) => w.term), ["cat"]);
  assert.equal(meaningsTooClose("予約を入れる", "本／予約を入れる"), true);
  // 訳の編集で「、」区切りにした語も同じ扱い。
  assert.equal(meaningsTooClose("得る、手に入れる", "得る"), true);
  // ／ の無い訳どうしは従来どおり
  assert.equal(meaningsTooClose("本", "本棚"), false);
  assert.equal(meaningsTooClose("変える", "部分的に変える"), true);
});

test("まとめた訳は書き出しと読み込み・再貼り付けで壊れない", () => {
  const p = parser();
  const merged = "本／予約を入れる";
  const words = [{ term: "book", meaning: merged, deckId: "d" }];
  const exporter = load([], ["csvEscapeCell", "buildCsvExport", "ankiField", "ankiTag", "ankiQuote", "buildAnkiExport"],
    'const wordAddedMs = () => 0; const posLabel = () => ""; const localDateString = () => "";');
  for (const text of [
    exporter.buildCsvExport(words, []).split("\r\n")[1],
    `book ${merged}`,
  ]) {
    assert.deepEqual(meanings(p.parseVocabulary(text)), [merged], text);
  }
  // Anki は貼り付け直す形式ではないので、書き出した欄がそのままかだけ見る
  assert.ok(exporter.buildAnkiExport(words, []).includes(`"${merged}"`));
  const share = load([], ["normalizeTerm", "validPair", "parseDeckSharePayload"],
    "const DECK_SHARE_MAX_WORDS = 10; const uniqueImportedDeckName = (n) => n;");
  const payload = { kind: "wordbank-deck", version: 1, deck: { name: "d" }, words };
  assert.equal(share.parseDeckSharePayload(JSON.parse(JSON.stringify(payload))).words[0].meaning, merged);
});

test("確認画面の案内は必要なときだけ出て、候補が空なら消える。貼った文字は要素にしない", () => {
  const element = (tag) => ({
    tag, children: [], textContent: "", attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    set innerHTML(_) { throw new Error("innerHTML は使わない"); },
  });
  const box = { hidden: true, children: [], replaceChildren(...c) { this.children = c; } };
  const sandbox = { document: { createElement: element }, elements: { candidateNotice: box } };
  new Script(`var candidates = [1]; var candidateNotice = null;${extractFunction("formatSavedDiffs")}${extractFunction("renderCandidateNotice")}`)
    .runInNewContext(sandbox);
  const show = (notice) => {
    sandbox.candidateNotice = notice;
    sandbox.renderCandidateNotice();
    return box.children.map((c) => c.textContent);
  };
  assert.deepEqual(show({ mergedCount: 0, dupSavedCount: 0, dupTrashCount: 0, unreadable: [] }), []);
  assert.equal(box.hidden, true);
  const evil = "<img src=x onerror=alert(1)>";
  const unreadable = [evil, "あ".repeat(40), "c", "d", "e", "f"].map((text, i) => ({ lineNo: i + 1, text }));
  const texts = show({ mergedCount: 3, mergedExample: "本／予約", dupSavedCount: 2, dupTrashCount: 1, unreadable });
  assert.equal(box.hidden, false);
  assert.deepEqual(texts.slice(0, 3), [
    "同じ単語の別の訳を 3 件まとめました（例: 本／予約）。",
    "2 語は保存済みのため入れていません。",
    "1 語は削除済みのため入れていません。",
  ]);
  assert.ok(texts[3].startsWith(`6 行を読み取れませんでした: 1行目「${evil}」、2行目「${"あ".repeat(30)}…」`));
  assert.ok(texts[3].endsWith("、ほか1行"));
  assert.equal(box.children[4].attrs["data-goto-step"], "import");
  sandbox.candidates = [];
  sandbox.renderCandidateNotice();
  assert.equal(box.hidden, true);
  sandbox.candidates = [1];
  sandbox.renderCandidateNotice();
  assert.equal(box.hidden, true, "消した案内は戻らない");
  assert.match(html, /id="candidateNotice" class="ocr-notice candidate-notice" role="status" hidden/);
  assert.match(extractFunction("renderCandidates"), /renderCandidateNotice\(\);/);
});

test("保存直後の通知は「編集した」と言わない", () => {
  assert.match(html, /scheduleInlineSaveSuccess\(`\$\{cleaned\.length\}件を保存しました。`\);/);
});
