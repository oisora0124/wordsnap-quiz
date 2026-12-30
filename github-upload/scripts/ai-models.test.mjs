// AI抽出（写真の文字起こし）・例文生成に使うモデルの指定（1.0.116）。
// Gemini はキーごとに使える最新 Flash を一覧GETで自動選択する（既存）。Groq は新しい順に試し、
// 「そのモデルが無い」応答のときだけ次へ進む。レート制限などでは別モデルへ再送しない（二重課金しない）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Script } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, "..", "publish", "index.html"), "utf8");

function extractConst(name) {
  const start = html.indexOf(`const ${name} = `);
  if (start < 0) throw new Error(`const ${name} not found`);
  return html.slice(start, html.indexOf(";\n", start) + 1);
}
function extractFunction(name) {
  const start = html.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  const bodyBrace = html.indexOf("{", html.indexOf(")", start));
  let depth = 0;
  for (let i = bodyBrace; i < html.length; i += 1) {
    if (html[i] === "{") depth += 1;
    else if (html[i] === "}") {
      depth -= 1;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces for ${name}`);
}

function groqSandbox(respond) {
  const calls = [];
  const storage = {};
  const sandbox = {
    localStorage: { getItem: (k) => (k in storage ? storage[k] : null), setItem: (k, v) => { storage[k] = String(v); } },
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push(body.model);
      const r = respond(body.model, calls.length);
      return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
    },
  };
  new Script(
    [
      extractConst("GROQ_MODELS"),
      extractConst("GROQ_MODEL_PREF_KEY"),
      "let groqModelMemory = '';",
      extractFunction("rememberedGroqModel"),
      extractFunction("rememberGroqModel"),
      extractFunction("groqModelOrder"),
      extractFunction("isGroqModelUnavailable"),
      "async " + extractFunction("groqChatCompletion"),
      "globalThis.__g = { groqChatCompletion, groqModelOrder, isGroqModelUnavailable };",
    ].join("\n\n"),
    { filename: "ai-models-groq.js" },
  ).runInNewContext(sandbox);
  return { ...sandbox.__g, calls, storage };
}

test("Gemini: 自動選択の候補は最新の 3.8 Flash から順に、最後は 2.5 Flash", () => {
  const sandbox = {};
  new Script(`${extractConst("GEMINI_MODELS")}\nglobalThis.__m = GEMINI_MODELS;`, { filename: "gemini.js" }).runInNewContext(sandbox);
  const list = Array.from(sandbox.__m);
  assert.equal(list[0], "gemini-3.8-flash");
  assert.equal(list.at(-1), "gemini-2.5-flash", "古いキーでも動くよう 2.5 は残す");
  assert.deepEqual(list, ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-2.5-flash"]);
});

test("Groq: 第一候補は Qwen 3.8。そのモデルが無い応答（404）のときだけ 3.6 で1回やり直し、使えたモデルを覚える", async () => {
  const g = groqSandbox((model) => (model === "qwen/qwen3.8-27b" ? { status: 404, body: { error: { message: "The model `qwen/qwen3.8-27b` does not exist" } } } : { status: 200, body: { choices: [{ message: { content: "ok" } }] } }));
  assert.equal(JSON.stringify(g.groqModelOrder()), JSON.stringify(["qwen/qwen3.8-27b", "qwen/qwen3.6-27b"])); // vm の別レルム
  const data = await g.groqChatCompletion("gsk_x", { messages: [] }, undefined);
  assert.equal(data.choices[0].message.content, "ok");
  assert.deepEqual(g.calls, ["qwen/qwen3.8-27b", "qwen/qwen3.6-27b"]);
  assert.equal(g.storage["wordsnap-groq-model:v1"], "qwen/qwen3.6-27b", "使えたモデルを端末に控える");
  await g.groqChatCompletion("gsk_x", { messages: [] }, undefined);
  assert.equal(g.calls.at(-1), "qwen/qwen3.6-27b", "次回は覚えたモデルを最初に使う（無いモデルを叩き直さない）");
  assert.equal(g.calls.length, 3);
});

test("Groq: レート制限（429）や本文の問題では別モデルへ再送しない（同じ画像で二重に課金しない）", async () => {
  const g = groqSandbox(() => ({ status: 429, body: { error: { message: "Rate limit reached" } } }));
  await assert.rejects(g.groqChatCompletion("gsk_x", { messages: [] }, undefined), (e) => e.status === 429 && /Rate limit/.test(e.message));
  assert.deepEqual(g.calls, ["qwen/qwen3.8-27b"], "1回だけ");
  const g2 = groqSandbox(() => ({ status: 400, body: { error: { message: "Invalid image data" } } }));
  await assert.rejects(g2.groqChatCompletion("gsk_x", { messages: [] }, undefined), (e) => e.status === 400);
  assert.equal(g2.calls.length, 1, "400 でもモデルの問題でなければ再送しない");
});

test("Groq: 「モデルが無い」判定は 404 と、model を含む 400 の文言（提供終了・権限なし）だけ", () => {
  const g = groqSandbox(() => ({ status: 200, body: {} }));
  assert.equal(g.isGroqModelUnavailable(404, ""), true);
  assert.equal(g.isGroqModelUnavailable(400, "The model `x` has been decommissioned"), true);
  assert.equal(g.isGroqModelUnavailable(400, "The model `x` does not exist or you do not have access to it."), true);
  assert.equal(g.isGroqModelUnavailable(400, "Invalid image data"), false);
  assert.equal(g.isGroqModelUnavailable(429, "Rate limit reached for model x"), false);
  assert.equal(g.isGroqModelUnavailable(500, "model overloaded"), false);
});

test("両方の呼び出し（写真の文字起こし・例文生成）が共通の Groq 呼び出しを通り、固定のモデル名を持たない", () => {
  assert.match(extractFunction("extractWithGroq"), /groqChatCompletion\(/);
  assert.match(extractFunction("generateContextWithGroq"), /groqChatCompletion\(/);
  assert.doesNotMatch(html, /model: GROQ_MODEL\b/);
  assert.match(html, /name: "Groq Qwen 3\.8 Vision（無料枠・使えないときは 3\.6）"/);
});

test("Groq: 200 でも本文が読めなければ「使えた」と覚えない（1.0.117）", async () => {
  const storage = {};
  const sandbox = {
    localStorage: { getItem: (k) => (k in storage ? storage[k] : null), setItem: (k, v) => { storage[k] = String(v); } },
    fetch: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token <"); } }),
  };
  new Script(
    [
      extractConst("GROQ_MODELS"),
      extractConst("GROQ_MODEL_PREF_KEY"),
      "let groqModelMemory = '';",
      extractFunction("rememberedGroqModel"),
      extractFunction("rememberGroqModel"),
      extractFunction("groqModelOrder"),
      extractFunction("isGroqModelUnavailable"),
      "async " + extractFunction("groqChatCompletion"),
      "globalThis.__g = { groqChatCompletion };",
    ].join("\n\n"),
    { filename: "ai-models-groq-json.js" },
  ).runInNewContext(sandbox);
  await assert.rejects(sandbox.__g.groqChatCompletion("gsk_x", { messages: [] }, undefined));
  assert.equal(storage["wordsnap-groq-model:v1"], undefined);
});

test("Groq: キーを差し替えたら使えたモデルの記憶を忘れて先頭から試し直す（1.0.122）", () => {
  const storage = { "wordsnap-groq-model:v1": "qwen/qwen3.6-27b" };
  const sandbox = {
    localStorage: { getItem: (k) => (k in storage ? storage[k] : null), setItem: (k, v) => { storage[k] = String(v); }, removeItem: (k) => { delete storage[k]; } },
  };
  new Script(
    [
      extractConst("GROQ_MODELS"),
      extractConst("GROQ_MODEL_PREF_KEY"),
      "let groqModelMemory = '';",
      extractFunction("rememberedGroqModel"),
      extractFunction("forgetGroqModel"),
      extractFunction("groqModelOrder"),
      "globalThis.__g = { groqModelOrder, forgetGroqModel };",
    ].join("\n\n"),
    { filename: "ai-models-forget.js" },
  ).runInNewContext(sandbox);
  assert.equal(sandbox.__g.groqModelOrder()[0], "qwen/qwen3.6-27b", "前のキーで使えたモデルが先頭");
  sandbox.__g.forgetGroqModel();
  assert.equal(sandbox.__g.groqModelOrder()[0], "qwen/qwen3.8-27b", "忘れたら最新から");
  assert.equal(storage["wordsnap-groq-model:v1"], undefined);
  assert.match(extractFunction("setAiKey"), /if \(id === "groq" && previous !== v\) forgetGroqModel\(\);/, "キー差し替えで忘れる配線");
});

test("設定の説明と起動: 保存先の文言は同期ONの場合に触れ、テーマ・設定の初期化は保存領域の例外で止まらない（1.0.122）", () => {
  assert.match(html, /キーは<strong>既定ではこの端末のブラウザにだけ<\/strong>保存され[^<]*（下の「APIキーも他の端末と同期する」をオンにした場合だけ、暗号化して自分の端末どうしで同期します）/);
  assert.match(html, /for \(const init of \[initTheme, initSettingsAccordionState, initQuizSetupDisclosure, initSettings, initContextGenSettings\]\) \{\s*try \{\s*init\(\);\s*\} catch \{/);
});

function discoverySandbox(respond) {
  const storage = {};
  const calls = [];
  const sandbox = {
    localStorage: { getItem: (k) => (k in storage ? storage[k] : null), setItem: (k, v) => { storage[k] = String(v); }, removeItem: (k) => { delete storage[k]; } },
    shortKeyFingerprint: () => "fp",
    fetch: async () => { calls.push(1); return respond(calls.length); },
  };
  new Script(
    [
      extractConst("GEMINI_MODELS"),
      extractConst("GEMINI_MODEL_DISCOVERY_FAILURE_KEY"),
      extractConst("GEMINI_MODEL_DISCOVERY_BACKOFF_MS"),
      "const geminiModelDiscoveryFailures = new Map();",
      "const geminiModelDiscoveryInflight = new Map();",
      "const geminiUnavailableModels = new Map();",
      "const rememberGeminiModel = () => {};",
      extractFunction("contextGenerationError"),
      extractFunction("rememberedGeminiModelDiscoveryFailure"),
      extractFunction("rememberGeminiModelDiscoveryFailure"),
      extractFunction("clearGeminiModelDiscoveryFailure"),
      "async " + extractFunction("discoverGeminiModel"),
      "globalThis.__d = discoverGeminiModel;",
    ].join("\n\n"),
  ).runInNewContext(sandbox);
  return { discover: sandbox.__d, calls, storage };
}

test("Gemini: 一覧GETの429・5xx・通信断は、覚えた失敗の2回目も一時的な失敗のまま", async () => {
  for (const [status, message] of [[503, "The service is currently unavailable."], [429, "Resource has been exhausted (e.g. check quota)."], [500, "Internal error"]]) {
    const d = discoverySandbox(() => ({ ok: false, status, json: async () => ({ error: { message } }) }));
    await assert.rejects(d.discover("k"), (e) => e.transient === true);
    await assert.rejects(d.discover("k"), (e) => e.transient === true && e.message === message);
    assert.equal(d.calls.length, 1);
  }
  const offline = discoverySandbox(() => { throw new TypeError("Failed to fetch"); });
  await assert.rejects(offline.discover("k"));
  await assert.rejects(offline.discover("k"), (e) => e.transient === true);
  const invalid = discoverySandbox(() => ({ ok: false, status: 400, json: async () => ({ error: { message: "API key not valid." } }) }));
  await assert.rejects(invalid.discover("k"), (e) => e.transient === false);
  await assert.rejects(invalid.discover("k"), (e) => e.transient === false);
});

test("Gemini: 一覧GETの時間切れは一時的な失敗として覚え、語ごとに取得し直さない", async () => {
  const d = discoverySandbox(() => { throw new DOMException("timeout", "TimeoutError"); });
  await assert.rejects(d.discover("k"), (e) => e.name === "TimeoutError");
  await assert.rejects(d.discover("k"), (e) => e.transient === true);
  assert.equal(d.calls.length, 1);
  assert.match(extractFunction("generateContextWithAI"), /controller\.abort\(new DOMException\("timeout", "TimeoutError"\)\)/, "時間切れを中断と区別する配線");
});

test("Gemini: 利用者の中断は失敗として覚えず、押し直すとすぐ通信し直す", async () => {
  const d = discoverySandbox((n) => {
    if (n === 1) throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
    return { ok: true, status: 200, json: async () => ({ models: [{ name: "models/gemini-3.8-flash" }] }) };
  });
  await assert.rejects(d.discover("k"), (e) => e.name === "AbortError");
  assert.deepEqual(Object.keys(d.storage), []);
  assert.equal(await d.discover("k"), "gemini-3.8-flash");
});
