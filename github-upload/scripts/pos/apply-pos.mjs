// 確認済みの品詞（reviewed-pos.json）を publish/index.html の内蔵品詞表へ差しこむ。
// 取り得る品詞が2つ以上ある語は、手検証済み300語でもすべて残す（空所補充で正解が2つになるのを防ぐ）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const HTML = path.join(DIR, "..", "..", "publish", "index.html");

let html = fs.readFileSync(HTML, "utf8");
const reviewed = JSON.parse(fs.readFileSync(path.join(DIR, "reviewed-pos.json"), "utf8"));

// --- 手検証済み表は固定ファイルから読む ---
// 現在のHTMLから読むと、一度差しこんだあとは機械導出の結果まで
// 「手検証済み」と誤認してしまう（再実行で基準が壊れる）。
const handData = JSON.parse(
  fs.readFileSync(path.join(DIR, "hand-verified-pos.json"), "utf8"),
);
const handGroups = handData.groups;
const hand = new Map();
for (const [tag, words] of Object.entries(handGroups)) for (const w of words) hand.set(w, tag);
console.log(`手検証済み: ${hand.size}語`);

// --- 品詞の数で振り分ける。空は「n・v・adj・adv のどれでもない」と確認済みの語 ---
const TAGS = ["n", "v", "adj", "adv"];
const addSingle = Object.fromEntries(TAGS.map((t) => [t, []]));
const addMulti = {};
const none = [];
for (const [w, value] of Object.entries(reviewed)) {
  const tags = value.split(" ").filter(Boolean);
  if (tags.some((t) => !TAGS.includes(t))) throw new Error(`不正な品詞: ${w} ${value}`);
  if (tags.length === 0) none.push(w);
  else if (tags.length > 1) addMulti[w] = tags;
  else if (hand.get(w) !== tags[0]) addSingle[tags[0]].push(w);
}

// --- 単一品詞は既存グループへ併合（重複排除・辞書順） ---
const mergedGroups = {};
for (const tag of TAGS) {
  mergedGroups[tag] = [...new Set([...(handGroups[tag] || []).filter((w) => !addMulti[w]), ...addSingle[tag]])].sort();
}
const groupsBlock =
  "const BUILTIN_POS_GROUPS = {\n" +
  TAGS.map((t) => `  ${t}: "${mergedGroups[t].join(" ")}",`).join("\n") +
  "\n};";
html = html.replace(/const BUILTIN_POS_GROUPS = \{[\s\S]*?\n\};/, groupsBlock);

// --- 多品詞は品詞の組み合わせごとにまとめる ---
const byCombo = new Map();
for (const [w, tags] of Object.entries(addMulti)) {
  const key = tags.join(" ");
  if (!byCombo.has(key)) byCombo.set(key, []);
  byCombo.get(key).push(w);
}
const comboLines = [...byCombo]
  .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
  .map(([combo, words]) => `  "${combo}": "${words.sort().join(" ")}",`);

const multiBlock = `// 複数の品詞を取る語（訳から確認した品詞と、Datamuseのmd=pが挙げる品詞）。単一の品詞として登録すると
// 「品詞が違うから空所に入らない」という根拠を誤って作り、正解が2つある問題に
// なってしまう。取り得る品詞をそのまま持たせ、根拠判定はその全体で行う。
// キーは品詞の並び。先頭が代表の品詞（訳に合うもの）。
const BUILTIN_POS_MULTI_GROUPS = {
${comboLines.join("\n")}
};
const BUILTIN_POS_MULTI = (() => {
  const map = new Map();
  for (const [combo, terms] of Object.entries(BUILTIN_POS_MULTI_GROUPS)) {
    const tags = combo.split(" ");
    for (const term of terms.split(" ")) map.set(term, tags);
  }
  return map;
})();

// 前置詞・代名詞・数など、上のどの品詞でもないと確認した語。通信せずに「品詞なし」とする。
const BUILTIN_POS_NONE = new Set("${none.sort().join(" ")}".split(" "));

`;

// BUILTIN_POS の直後（= BUILTIN_POS_NOUN_AND_VERB のコメントの前）に挿入する。
const anchor = "// 名詞としても動詞としても普通に使う語。";
if (!html.includes("const BUILTIN_POS_MULTI_GROUPS")) {
  html = html.replace(anchor, multiBlock + anchor);
} else {
  html = html.replace(
    /\/\/ 複数の品詞を取る語（[\s\S]*?(?=\/\/ 名詞としても動詞としても普通に使う語。)/,
    multiBlock,
  );
}

fs.writeFileSync(HTML, html);
const totalSingle = TAGS.reduce((s, t) => s + mergedGroups[t].length, 0);
console.log(
  `差しこみ完了: 単一品詞 ${totalSingle}語 ` +
    `(n=${mergedGroups.n.length} v=${mergedGroups.v.length} adj=${mergedGroups.adj.length}) / ` +
    `多品詞 ${Object.keys(addMulti).length}語 / 組み合わせ ${byCombo.size}種`,
);
