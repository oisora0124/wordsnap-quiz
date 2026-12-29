// サーバーの容量上限・例外の扱いと、更新のお知らせを固定する。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { timingSafeEqual } from "node:crypto";
import { createTestDatabase } from "./sqlite-d1.mjs";
import { onRequest } from "../functions/api/wordsnap-state.js";

// Workers だけにある API を Node で補う。
crypto.subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(a, b);

const html = readFileSync(new URL("../publish/index.html", import.meta.url), "utf8");
function extractFunction(name) {
  const match = html.match(new RegExp(`\\n(async )?function ${name}\\(`));
  assert.ok(match, name);
  return html.slice(match.index + 1, html.indexOf("\n}", match.index) + 2);
}

const room = (c) => `wr_${c.repeat(32)}`;
const SECRET = `wk_${"b".repeat(60)}`;
const STATE = { version: 1, words: [], decks: [], trashPurges: [], learningSchemaVersion: 1 };
const envFor = (DB) => ({
  DB,
  SYNC_V2_ENABLED: "1",
  SYNC_AUTH_SECRETS: JSON.stringify([{ kid: "k1", secret: "s".repeat(32) }]),
});

async function call(env, query, { method = "GET", body } = {}) {
  const response = await onRequest({
    env,
    request: new Request(`https://x.example/api/wordsnap-state?${query}`, {
      method,
      headers: { "x-room-key": SECRET, "CF-Connecting-IP": "203.0.113.5" },
      body: body && JSON.stringify(body),
    }),
  });
  return { status: response.status, data: await response.json() };
}

// 本番の D1 が返す meta.size_after を足す。
function withSize(db, size) {
  return {
    batch: (statements) => db.batch(statements),
    prepare(sql) {
      const statement = db.prepare(sql);
      const run = statement.run.bind(statement);
      statement.run = async () => {
        const result = await run();
        result.meta.size_after = size();
        return result;
      };
      return statement;
    },
  };
}

test("容量がいっぱいでも既存の部屋は読み書きでき、新しい部屋の作成だけを断る", async () => {
  const db = createTestDatabase();
  let size = 1;
  const env = envFor(withSize(db, () => size));
  const create = { method: "PUT", body: { state: STATE } };
  assert.equal((await call(env, "sync=old-key", { method: "PUT", body: { baseRev: 0, state: STATE } })).status, 200);
  assert.equal((await call(env, `room=${room("a")}&create=1`, create)).status, 200);

  size = 400 * 1024 * 1024;
  for (const [query, init] of [
    ["sync=new-key", { method: "PUT", body: { baseRev: 0, state: STATE } }],
    [`room=${room("c")}&create=1`, create],
  ]) {
    const refused = await call(env, query, init);
    assert.equal(refused.status, 507, query);
    assert.equal(refused.data.code, "storage-full");
    assert.match(refused.data.error, /単語はこの端末に保存されています/);
  }
  assert.equal((await call(env, "sync=old-key", { method: "PUT", body: { baseRev: 1, state: STATE } })).status, 200);
  assert.equal((await call(env, "sync=old-key")).status, 200);
  assert.equal((await call(env, `room=${room("a")}&create=1`, create)).status, 200, "作成の再送は既存の部屋");
  assert.equal((await call(env, `room=${room("a")}`, { method: "PUT", body: { baseRev: 1, state: STATE } })).status, 200);
  db.close();
});

test("GET の create=1 は V2 の作成枠を使わない", async () => {
  const db = createTestDatabase();
  const env = envFor(db);
  for (let i = 0; i < 10; i += 1) await call(env, `room=${room("a")}&create=1`);
  assert.equal((await call(env, `room=${room("a")}&create=1`, { method: "PUT", body: { state: STATE } })).status, 200);
  db.close();
});

test("D1 の例外は、旧方式でも V2 でも JSON の 500 になる", async (t) => {
  t.mock.method(console, "error", () => {});
  const db = createTestDatabase();
  let broken = false;
  const env = envFor({
    batch: (statements) => db.batch(statements),
    prepare(sql) {
      if (broken && /\bstates\b/.test(sql)) throw new Error("D1_ERROR");
      return db.prepare(sql);
    },
  });
  assert.equal((await call(env, `room=${room("a")}&create=1`, { method: "PUT", body: { state: STATE } })).status, 200);
  broken = true;
  for (const query of ["sync=old-key", `room=${room("a")}`]) {
    for (const init of [{}, { method: "PUT", body: { baseRev: 0, state: STATE } }]) {
      const failed = await call(env, query, init);
      assert.equal(failed.status, 500, query);
      assert.equal(failed.data.code, "storage-unavailable");
    }
  }
  db.close();
});

test("フィードバックは、この端末の AI キーを形に関係なく伏せる", () => {
  const redact = vm.runInNewContext(`${extractFunction("redactOwnSecretsForFeedback")}\nredactOwnSecretsForFeedback`, {
    getAiKey: (id) => `custom-${id}-key`,
  });
  assert.equal(redact("a custom-gemini-key b custom-groq-key"), "a [伏せ字] b [伏せ字]");
});

test("候補の綴りを直した後に届いた古い CEFR 応答は、バッジを書き換えない", async () => {
  const badge = { dataset: { cefrTerm: "appl" }, isConnected: true };
  const resolve = vm.runInNewContext(`${extractFunction("resolveCefrBadges")}\nresolveCefrBadges`, {
    CEFR_BADGE_LOOKUP_LIMIT: 60,
    window: { Cefr: { key: (term) => term, peek: () => null } },
    resolveCefrOnce: async () => {
      badge.dataset.cefrTerm = "apple";
      return { level: "B1" };
    },
    updateCefrBadge: () => assert.fail("古い綴りの結果で更新した"),
  });
  await resolve({ querySelectorAll: () => [badge] });
  assert.match(html, /result && badge\.isConnected && badge\.dataset\.cefrTerm === window\.Cefr\.key\(term\)\s*&& updateCefrBadge/);
});

function updateSandbox(cachedRev) {
  const nodes = {};
  for (const id of ["updateNotice", "updateNoticeText", "updateReloadButton", "updateLaterButton", "runtimeStorageWarning"]) {
    nodes[id] = { hidden: true, textContent: "", dataset: {}, addEventListener(type, handler) { this[type] = handler; } };
  }
  const context = {
    nodes,
    reloads: 0,
    syncState: { persistInFlight: 0 },
    candidates: [],
    editorImg: null,
    timers: [],
    document: {
      getElementById: (id) => nodes[id],
      querySelector: () => ({ textContent: "バージョン 1.0.9" }),
      querySelectorAll: () => [],
    },
    caches: {
      keys: async () => ["wordbank-ocr-assets-v1", "wordsnap-v7-x"],
      match: async () => ({ text: async () => `const APP_REV = "${cachedRev}";` }),
    },
  };
  context.window = {
    location: { reload: () => { context.reloads += 1; } },
    setTimeout: (callback) => context.timers.push(callback),
    clearTimeout() {},
  };
  vm.createContext(context);
  vm.runInContext(["showUpdateNoticeIfStale", "initUpdateNotice", "armDangerButton", "disarmDangerButton"]
    .map(extractFunction).join("\n"), context);
  return context;
}

test("更新のお知らせは、キャッシュの本体が表示中より新しいときだけ出る", async () => {
  for (const [rev, hidden] of [["1.0.10", false], ["1.0.9", true], ["1.0.8", true]]) {
    const sandbox = updateSandbox(rev);
    await sandbox.showUpdateNoticeIfStale();
    assert.equal(sandbox.nodes.updateNotice.hidden, hidden, rev);
    assert.equal(sandbox.reloads, 0, "自動では再読み込みしない");
  }
});

test("読み込み直しは、保存中は止め、入力中の内容があれば一度確かめる", () => {
  const sandbox = updateSandbox("1.0.10");
  sandbox.initUpdateNotice();
  const press = () => sandbox.nodes.updateReloadButton.click();
  sandbox.syncState.persistInFlight = 1;
  press();
  sandbox.syncState.persistInFlight = 0;
  sandbox.nodes.runtimeStorageWarning.hidden = false;
  press();
  sandbox.nodes.runtimeStorageWarning.hidden = true;
  sandbox.candidates.push({ term: "apple" });
  press();
  assert.equal(sandbox.reloads, 0);
  press();
  assert.equal(sandbox.reloads, 1);
});

test("同期先の切り替え中は読み込み直さない", () => {
  const sandbox = updateSandbox("1.0.10");
  sandbox.initUpdateNotice();
  sandbox.syncState.adoptInFlight = { origin: {} };
  sandbox.nodes.updateReloadButton.click();
  assert.equal(sandbox.reloads, 0);
  assert.equal(sandbox.nodes.updateNoticeText.textContent, "切り替えの途中です。少し待ってから押してください。");
});

test("読み込み直しの確認は時間で解け、調整中の画像も対象になる", () => {
  const sandbox = updateSandbox("1.0.10");
  sandbox.editorImg = {};
  sandbox.initUpdateNotice();
  const press = () => sandbox.nodes.updateReloadButton.click();
  press();
  sandbox.timers.at(-1)(); // 4秒後
  press();
  assert.equal(sandbox.reloads, 0);
  press();
  assert.equal(sandbox.reloads, 1);
});

test("507 の後 10 分は、まだ無い部屋への自動送信をせず、手動と既存の部屋は通す", async () => {
  let puts = 0;
  const context = {
    syncState: { rev: 0, connected: true, dirtyGen: 0 },
    appState: { words: [] },
    document: { visibilityState: "visible" },
    window: { clearTimeout() {} },
    syncServerAvailable: () => true,
    syncPutState: async () => {
      puts += 1;
      throw Object.assign(new Error("満杯です"), { status: 507 });
    },
    isStaleSyncError: () => false,
    setSyncStatus() {},
  };
  vm.createContext(context);
  vm.runInContext(extractFunction("pushWordsnapState"), context);
  await context.pushWordsnapState();
  await context.pushWordsnapState();
  assert.equal(puts, 1);
  await context.pushWordsnapState({ force: true, manual: true });
  assert.equal(puts, 2);
  context.syncState.rev = 3;
  await context.pushWordsnapState();
  assert.equal(puts, 3);
  // 取り消しで元の部屋へ戻ると rev は 0 になるが、既にある部屋なので止めない
  Object.assign(context, {
    SYNC_V2_CREDENTIAL_KEY: "k",
    localStorage: { removeItem() {} },
    syncRequestRoute: () => ({ expectedSyncId: "ws_a" }),
  });
  vm.runInContext(extractFunction("applyUndoCredential"), context);
  context.applyUndoCredential(null);
  await context.pushWordsnapState();
  assert.equal(puts, 4);
});

test("更新のお知らせのボタンは、通知を素通しにする指定があっても押せる", () => {
  assert.match(html, /\.save-notice \{\s*pointer-events: none/);
  assert.match(html, /#updateNotice:not\(\[hidden\]\) \{[^}]*pointer-events: auto/);
});

test("1.8.0 の保存は、V2 の部屋・強制上書き・新方式へ移した個人キーのどの経路でも deckDeletions を消せない", async () => {
  const db = createTestDatabase();
  const env = envFor(db);
  const current = { ...STATE, deckDeletions: { x: 1 } };
  const put = (query, state, baseRev) => call(env, query, { method: "PUT", body: { baseRev, state } });
  assert.equal((await put(`room=${room("a")}&create=1`, current)).status, 200);
  assert.equal((await put("sync=old-key", current, 0)).status, 200);
  const upgraded = await call(env, "sync=old-key&op=upgrade", { method: "PUT", body: { roomId: room("b") } });
  assert.equal(upgraded.status, 200);
  for (const [query, baseRev] of [
    [`room=${room("a")}`, 1], [`room=${room("a")}&force=1`], [`room=${room("a")}&op=upgrade`, 1],
    ["sync=old-key", 1], ["sync=old-key"], ["sync=old-key&force=1"],
    [`room=${room("b")}`, 1], [`room=${room("b")}&force=1`],
  ]) {
    const refused = await put(query, STATE, baseRev);
    assert.equal(refused.status, 409, query);
    assert.equal(refused.data.code, "downgrade_conflict", query);
  }
  // 作成のやり直しは、既にある部屋の中身を変えない
  assert.equal((await put(`room=${room("a")}&create=1`, STATE)).status, 200);
  for (const query of [`room=${room("a")}`, `room=${room("b")}`, "sync=old-key"]) {
    const { data } = await call(env, query);
    assert.deepEqual([data.stateRev, data.state.deckDeletions], [1, { x: 1 }], query);
  }
  db.close();
});
