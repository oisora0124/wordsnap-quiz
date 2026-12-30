// 取り込みの読み取り・入口の不具合を、実コードのまま固定する。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";

const html = readFileSync(new URL("../publish/index.html", import.meta.url), "utf8");

function fn(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} not found`);
  let depth = 0;
  for (let i = html.indexOf(") {", start) + 2; i < html.length; i += 1) {
    if (html[i] === "{") depth += 1;
    else if (html[i] === "}" && !--depth) return html.slice(start, i + 1);
  }
  throw new Error(`unbalanced ${name}`);
}
const constOf = (name) => {
  const start = html.indexOf(`const ${name} `);
  return html.slice(start, html.indexOf(";\n", start) + 1);
};
function load(pieces, context = {}) {
  new Script(pieces.join("\n\n")).runInNewContext(context);
  return context;
}

const { parse } = load([
  ...["JP_CHAR", "IPA_CHARS", "POS_HEAD", "SENTENCE_END_CHARS", "TERM_POS_PAREN"].map(constOf),
  "const appState = { words: [], trash: [] };",
  ...["normalizeTerm", "normalizeMeaning", "stripNoise", "cleanTermText", "firstMeaning", "droppedEnglishTail",
    "looksLikeHeadword", "validPair", "parseVocabulary"].map(fn),
  "globalThis.parse = parseVocabulary;",
]);
const read = (line) => Array.from(parse(line, null).candidates, (c) => `${c.term}|${c.meaning}`).join(";");
const check = (cases) => {
  for (const [line, expected] of cases) assert.equal(read(line), expected, line);
};

test("訳の先頭や中の英数字で、語と訳の境目がずれない", () => {
  check([
    ["decade 10年間", "decade|10年間"],
    ["T-shirt Tシャツ", "T-shirt|Tシャツ"],
    ["X-ray X線", "X-ray|X線"],
    ["DNA DNA鑑定", "DNA|DNA鑑定"],
    ["3D printer 3Dプリンター", "3D printer|3Dプリンター"],
    ["September 9月", "September|9月"],
    ["vitamin C ビタミンC", "vitamin C|ビタミンC"],
    ["take A for B AをBと思う", "take A for B|AをBと思う"],
    ["Bank3 銀行", "Bank3|銀行"],
    ["CO2 二酸化炭素", "CO2|二酸化炭素"],
    ["plan B 代案", "plan B|代案"],
    ["thirty 30", ""],
  ]);
});

test("空白なしで日本語が続く語の末尾の英数字は、見出し語に残す", () => {
  check([
    ["World War II第二次世界大戦", "World War II|第二次世界大戦"],
    ["the UK英国", "the UK|英国"],
    ["the UN国連", "the UN|国連"],
    ["the USA米国", "the USA|米国"],
    ["Windows 11ウィンドウズ", "Windows 11|ウィンドウズ"],
    ["grade A最高級", "grade A|最高級"],
    ["vitamin Cビタミン", "vitamin C|ビタミン"],
    ["e-mail Eメール", "e-mail|Eメール"],
  ]);
});

test("カタカナの読み /…/ は外し、2つ目以降の品詞の訳はつなげない", () => {
  check([
    ["apple /アップル/ りんご", "apple|りんご"],
    ["run /ラン/ 走る", "run|走る"],
    ["run/ラン/【動】走る", "run|走る"],
    ["travel 旅行する【名】旅行", "travel|旅行する"],
    ["abandon 捨てる 【名】放棄", "abandon|捨てる"],
    ["travel 【動】旅行する【名】旅行", "travel|旅行する"],
    ["run 【自】【他】走る", "run|走る"],
  ]);
  assert.deepEqual(Array.from(parse("apple /アップル/\nりんご", null).candidates, (c) => c.meaning), ["りんご"]);
});

test("品詞の表記は語にも訳にも残さない（訳そのものの場合は残す）", () => {
  check([
    ["apple 【名】りんご", "apple|りんご"],
    ["run 〔自〕走る", "run|走る"],
    ["apple 名詞 りんご", "apple|りんご"],
    ["abandon／他動詞 捨てる", "abandon|捨てる"],
    ["abandon (動詞) 捨てる", "abandon|捨てる"],
    ["apple n. りんご", "apple|りんご"],
    ["light 1. 光 2. 軽い", "light|光"],
    ["noun 名詞", "noun|名詞"],
    ["name（名）", "name|名"],
  ]);
});

test("アクセント付きの綴り・スラッシュ・引用符・訳の区切り", () => {
  check([
    ["café カフェ", "cafe|カフェ"],
    ["cafe\u0301 カフェ", "cafe|カフェ"],
    ["naïve 世間知らずの", "naive|世間知らずの"],
    ["が\u3099ん 無視", ""],
    ["run /rʌn/ 走る", "run|走る"],
    ["have /hav/ 持つ", "have|持つ"],
    ["run 走る/経営する/流れる", "run|走る"],
    ["and/or および/または", "and or|および"],
    ['"apple","りんご"', "apple|りんご"],
    ["book 本／予約を入れる", "book|本／予約を入れる"],
    ["moon 月（天体）", "moon|月（天体）"],
  ]);
});

test("1行に2組あるときは、1組目を作りつつ知らせる", () => {
  const r = parse("apple りんご banana バナナ\ndog 犬 He has a dog. 彼は犬を飼う。", null);
  assert.deepEqual(Array.from(r.candidates, (c) => c.term), ["apple", "dog"]);
  assert.deepEqual(Array.from(r.unreadableLines), [1]);
  for (const line of ["apple,りんご,banana,バナナ", "apple りんご,banana,バナナ"]) {
    assert.deepEqual(Array.from(parse(line, null).unreadableLines), [1], line);
  }
});

test("正答率が低い順: 未出題は末尾", () => {
  const { sort } = load(["const wordSortMode = 'accuracy';", fn("wordAccuracy"), fn("sortWordsForList"), "globalThis.sort = sortWordsForList;"]);
  const word = (id, correct, wrong) => ({ id, stats: { correct, wrong } });
  const sorted = sort([word("new1", 0, 0), word("good", 3, 0), word("new2", 0, 0), word("bad", 0, 2)]);
  assert.deepEqual(Array.from(sorted, (w) => w.id), ["bad", "good", "new1", "new2"]);
});

test("受け取れない大きさの単語帳は共有しない", async () => {
  const context = load(
    [
      "const DECK_SHARE_MAX_WORDS = 2, DECK_SHARE_MAX_FILE_BYTES = 1000;",
      "const appState = { activeDeckId: 'd' };",
      "let words = []; const sent = [], status = [];",
      "const deckSharePayload = () => ({ deck: { name: 'x' }, words });",
      "const safeDeckFileName = () => 'x.json'; const navigator = {};",
      "const downloadJsonBlob = () => sent.push(1); const setStatus = (m) => status.push(m);",
      `async ${fn("shareActiveDeck")}`,
      "globalThis.run = async (list) => { words = list; await shareActiveDeck(); return sent.length; };",
    ],
    { Blob },
  );
  assert.equal(await context.run([1, 2, 3]), 0, "語数の上限");
  assert.equal(await context.run(["x".repeat(2000)]), 0, "容量の上限");
  assert.equal(await context.run([1, 2]), 1);
});

test("直した候補があるとき、再変換は2回押してから", () => {
  const anchor = 'elements.parseButton.addEventListener("click", () => {';
  const at = html.indexOf(anchor);
  assert.match(html.slice(at, at + 400), /if \(candidatesEdited && candidates\.length > 0 && !armDangerButton\(elements\.parseButton,[\s\S]*?return;/);
  assert.match(html, /candidate\[field\] = event\.target\.value;\s*candidatesEdited = true;/);
  assert.match(html, /candidatesEdited = true;\s*candidates\.splice\(index, 1\);/);
});

test("単語帳の名前: prompt を使わず、誤りがあれば入力を残す", () => {
  assert.doesNotMatch(html, /window\.prompt\(/);
  const context = load([
    "let n = 0; const createId = () => `id${++n}`; const selectedIds = new Set(); let currentQuiz = null;",
    "const appState = { decks: [{ id: 'd1', name: 'A' }], activeDeckId: 'd1' };",
    "const status = []; const setStatus = (m) => status.push(m); const saveState = () => {};",
    "const elements = { deckNameForm: { hidden: true }, deckBar: { querySelector: () => null }," +
      " deckNameInput: { value: '', setAttribute() {}, focus() {}, select() {} } };",
    "let deckNameTargetId = null;",
    ...["validateDeckName", "openDeckNameForm", "closeDeckNameForm", "addDeck", "renameDeck", "submitDeckName"].map(fn),
    "globalThis.t = { addDeck, renameDeck, submitDeckName, appState, elements };",
  ]);
  const { addDeck, renameDeck, submitDeckName, appState, elements } = context.t;
  addDeck();
  elements.deckNameInput.value = "a";
  submitDeckName();
  assert.equal(appState.decks.length, 1, "重複は作らない");
  assert.equal(elements.deckNameForm.hidden, false);
  assert.equal(elements.deckNameInput.value, "a");
  elements.deckNameInput.value = "B";
  submitDeckName();
  assert.equal(appState.activeDeckId, "id1");
  assert.equal(elements.deckNameForm.hidden, true);
  renameDeck();
  assert.equal(elements.deckNameInput.value, "B");
  elements.deckNameInput.value = "C";
  submitDeckName();
  assert.equal(appState.decks[1].name, "C");
});

test("写真: 長辺4000へ縮める。小さい画像はそのまま", () => {
  const context = load([fn("downscaleCanvas"), "globalThis.shrink = downscaleCanvas;"], {
    document: { createElement: () => ({ getContext: () => ({ drawImage() {} }) }) },
  });
  const small = { width: 4000, height: 3000 };
  assert.equal(context.shrink(small, 4000), small);
  const big = context.shrink({ width: 8000, height: 6000 }, 4000);
  assert.deepEqual([big.width, big.height], [4000, 3000]);
  assert.match(fn("loadEditorImage"), /editorImg = downscaleCanvas\(img, 4000\);/);
});

test("品詞: 訳の形に合う品詞を選び、合わなければ先頭のまま", () => {
  const { pick } = load([fn("pickPosTag"), "globalThis.pick = pickPosTag;"]);
  const all = ["v", "n", "adj", "adv"];
  for (const [meaning, tag] of [
    ["時計", "n"], ["見る", "v"], ["注意する", "v"], ["多い", "adj"], ["かわいた", "adj"], ["静かな", "adj"],
    ["早く", "adv"], ["後ろへ", "adv"], ["近く", "adv"], ["違い", "n"], ["祝い", "n"], ["食べもの", "n"],
    ["本／予約する", "n"], ["月（天体）", "n"],
  ]) assert.equal(pick(all, meaning), tag, meaning);
  assert.equal(pick(["v", "n"], "時計"), "n");
  assert.equal(pick(["n", "v"], "書く"), "v");
  assert.equal(pick(["v", "adj"], "違い"), "v", "合う品詞が無ければ先頭");
  assert.equal(pick(undefined, "時計"), null);
});

test("常用漢字の「𠮟」や、週・部・点などの助数詞でも、訳の先頭が欠けない", () => {
  check([
    ["scold 𠮟る", "scold|𠮟る"],
    ["scold𠮟る", "scold|𠮟る"],
    ["fortnight 2週間", "fortnight|2週間"],
    ["trilogy 3部作", "trilogy|3部作"],
    ["duet 2重奏", "duet|2重奏"],
    ["bilingual 2言語", "bilingual|2言語"],
    ["pentagon 5角形", "pentagon|5角形"],
    ["sprint 100メートル走", "sprint|100メートル走"],
    ["perfect score 100点", "perfect score|100点"],
  ]);
  assert.deepEqual(Array.from(parse("scold\n𠮟る", null).candidates, (c) => c.meaning), ["𠮟る"]);
});

test("訳が「～を」「（…）」「【動】」で始まる行も、写真読み取りの組として数える", () => {
  const { metrics } = load([
    ...["isOcrHeadwordLine", "isOcrMeaningLine", "isOcrPairLine", "ocrTextMetrics"].map(fn),
    "globalThis.metrics = ocrTextMetrics;",
  ]);
  const text = ["abandon ～を捨てる", "adopt …を採用する", "cancel （計画など）を中止する", "obey 【動】従う", "praise 「ほめる」"].join("\n");
  assert.equal(metrics(text).pairCount, 5);
  assert.equal(metrics("これは日本語の文です").pairCount, 0);
});
