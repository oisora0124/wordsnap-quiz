// 取り消しうる保存（persistAppStateChecked）の途中は、通常の送信・取得の合流を新しく始めない（1.0.142）。
// 設計書: docs/DESIGN-2026-10-21-account-recovery.md §4.4 の 5
//
// 送信待ち（pushQueued）や 503 の再試行が保存の途中で発火すると、保存前の変更（削除記録を含む）が送られ、
// 保存に失敗して取り消しても同期先に残っていた。保存中の pull・409 の合流は、取り消しで他端末の変更を捨てていた。
// 公開HTMLの実物の関数を、通信・保存・時計だけ差し替えて走らせる。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, "..", "publish", "index.html"), "utf8");

function extractFunction(name) {
  const marker = html.indexOf(`\nfunction ${name}(`) >= 0 ? `\nfunction ${name}(` : `\nasync function ${name}(`;
  const start = html.indexOf(marker);
  assert.ok(start >= 0, `function ${name} が見つかること`);
  const bodyBrace = html.indexOf(") {", start) + 2;
  let depth = 0;
  for (let k = bodyBrace; k < html.length; k += 1) {
    if (html[k] === "{") depth += 1;
    else if (html[k] === "}" && --depth === 0) return html.slice(start + 1, k + 1);
  }
  throw new Error(`unbalanced braces for ${name}`);
}

const LEGACY = `ws_${"c".repeat(32)}`;
const ROOM = `wr_${"a".repeat(32)}`;
const ROOM_B = `wr_${"b".repeat(32)}`;
const TOMBSTONE = "d1 imported-away";
const copy = (v) => JSON.parse(JSON.stringify(v));
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

// 遅延と取り消しを再現する偽の時計
function fakeClock() {
  let now = 20000;
  let seq = 0;
  const pending = new Map();
  return {
    now: () => now,
    pending,
    setTimeout: (fn, ms = 0) => { seq += 1; pending.set(seq, { at: now + (Number(ms) || 0), fn }); return seq; },
    clearTimeout: (id) => { pending.delete(id); },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await settle();
        let next = null;
        for (const [id, t] of pending) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        pending.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
      await settle();
    },
  };
}

function sandbox() {
  const clock = fakeClock();
  const puts = [];
  const gets = [];
  const idbWaits = [];
  const ctx = {
    clock,
    puts,
    gets,
    route: ROOM,
    putErrors: [],
    // 同期先（サーバー）の内容。PUT は baseRev が違えば 409 で最新を返す
    server: { rev: 3, state: { words: [{ term: "keep" }], decks: [], deletions: {}, trash: [] } },
    appState: { words: [{ term: "keep" }], decks: [], deletions: {}, trash: [] },
    syncState: {
      connected: true, pushing: false, pulling: false, rev: 3, dirtyGen: 0, syncedGen: 0, requestGen: 0,
      pushQueued: false, pushTimer: 0, retryTimer: 0, applyingRemote: false, abortControllers: new Set(),
      lastPushStartedAt: 0, pushTimerWaitingForInterval: false,
      persistInFlight: 0, persistEditGen: 0, syncedEditGen: 0, checkedPersistInFlight: 0, pushHeld: null, pullHeld: null,
      id: "",
    },
    Date: class extends Date { static now() { return clock.now(); } },
    window: { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout },
    document: { visibilityState: "visible" },
    STORAGE_KEY: "state",
    SYNC_ID_KEY: "sync-id",
    SYNC_V2_CREDENTIAL_KEY: "cred",
    localStorage: {
      setItem: () => { if (ctx.localFails) throw new Error("quota"); },
      removeItem: () => {},
    },
    // 保存の完了はテストが決める（finishIdb(true/false)、または返さない）。true で完了した内容を idbStore に残す
    idbWaits,
    idbStore: new Map(),
    idb: {
      set: (key, value) => new Promise((r) => {
        idbWaits.push({ key, value, done: (ok) => { if (ok === true) ctx.idbStore.set(key, value); r(ok); } });
      }),
    },
    sanitizeDeletions: (d) => d || {},
    sanitizeTrash: (t) => t || [],
    showRuntimeStorageWarning: () => {},
    syncRequestRoute: () => ({ expectedSyncId: ctx.route }),
    syncServerAvailable: () => true,
    syncRequest: async (method) => {
      gets.push(method);
      if (ctx.holdGet) await new Promise((r) => { ctx.releaseGet = r; });
      return { stateRev: ctx.server.rev, state: copy(ctx.server.state) };
    },
    // 送信内容は送る瞬間の appState（buildSyncPayloadState と同じく呼ばれた時点で作る）
    syncPutState: async (baseRev, opts = {}) => {
      const body = copy(ctx.appState);
      puts.push({ to: ctx.route, body });
      if (ctx.holdPut) await new Promise((r) => { ctx.releasePut = r; });
      const error = ctx.putErrors.shift();
      if (error) throw error;
      if (!opts.force && baseRev !== ctx.server.rev) {
        throw Object.assign(new Error("conflict"), {
          status: 409, data: { state: copy(ctx.server.state), stateRev: ctx.server.rev, syncId: ctx.route },
        });
      }
      ctx.server = { rev: ctx.server.rev + 1, state: body };
      return { stateRev: ctx.server.rev, verifiedSyncTarget: ctx.route };
    },
    merges: [],
    // 合流: 語を term で和にする（他端末の語を残す）。合流した時点の保存中の件数を記録する
    applyMergedRemoteState: (remote) => {
      ctx.merges.push(ctx.syncState.checkedPersistInFlight);
      const have = new Set(ctx.appState.words.map((w) => w.term));
      const add = (remote.words || []).filter((w) => !have.has(w.term));
      ctx.appState.words.push(...add);
      return add.length > 0;
    },
    recordVerifiedSync: () => {},
    setSyncStatus: (m, mode) => { ctx.status = m; ctx.statusMode = mode; },
    setRestoreHistoryStatus: () => {},
    setSyncBusy: () => {},
    armDangerButton: () => true,
    elements: {},
    isStaleSyncError: () => false,
    validSyncGetResponse: () => true,
    connectWordsnapSync: async () => {},
    writeV2Credential: () => { ctx.route = ROOM; },
    normalizeState: (s) => copy(s),
    // 単語帳IDと削除記録の扱いは data-core-guards が本物の関数で確かめる
    consolidateSameNameDecks: (s) => s,
    buildDeckIdRemap: () => (id) => id,
    reviveRestoredWords: () => {},
    reviveRestoredDecks: () => {},
    reviveRestoredMeanings: () => {},
    persistAppState: () => {},
    renderV2CredentialUi: () => {},
    applySyncIdentityUi: () => {},
    renderAll: () => {},
    clearSavedList: () => {},
    confusionIdentityPending: false,
    // 過去の版の復元が置き換えまで進んだときに使う（復元の途中の中止を確かめるため）
    snapshotState: () => copy(ctx.appState),
    offerUndo: () => {},
    invalidatePersonalFactorCache: () => {},
    selectedIds: new Set(),
    removeSyncIdFromUrl: () => {},
    startSyncPolling: () => {},
    normalizeStreak: (s) => s,
  };
  vm.createContext(ctx);
  vm.runInContext([
    "let storageWriteGeneration = 0;",
    "function compactStateForStorage(state) { return state; }",
    html.match(/^const SYNC_PUSH_MIN_INTERVAL_MS = .*;$/m)[0],
    // 直す前のソースでも他のテストが走るよう、無ければ空にする
    html.match(/^const UNCONFIRMED_SWITCH_MESSAGE = .*;$/m)?.[0] ?? "",
    ...[
      "beginLocalPersist", "endLocalPersist", "persistAppStateCheckedOnce", "persistAppStateChecked",
      "holdSyncPush", "holdSyncPull", "heldSyncTargetMatches", "resumeHeldSync",
      "scheduleSyncPush", "reserveSyncPush", "flushPendingSyncPush", "flushPendingSyncPushBeforeSwitch",
      "scheduleSyncRetry", "pushWordsnapState", "pullWordsnapState", "bumpSyncRequestGen",
      "forcePushOverwrite", "restoreFromRevision", "restoreNativeV2AfterFailedLegacySwitch", "markSyncedThrough",
      "stateSignature", "aiSecretNewerThan",
    ].map(extractFunction),
  ].join("\n"), ctx);
  ctx.finishIdb = (ok) => idbWaits.shift().done(ok);
  return ctx;
}

// 取り込み（置換）と同じ形: 語を消して削除記録を付け、保存の完了を待つ
function importReplace(ctx) {
  const before = copy(ctx.appState);
  ctx.appState.words = [{ term: "imported" }];
  ctx.appState.deletions = { [TOMBSTONE]: 1 };
  const saving = ctx.persistAppStateChecked();
  return { saving, rollback: () => { ctx.appState = before; } };
}

const sentTombstone = (ctx) => ctx.puts.some((p) => p.body.deletions && p.body.deletions[TOMBSTONE]);
const service503 = () => Object.assign(new Error("busy"), { status: 503 });

// PUT の応答待ち中に別の編集で pushQueued が立ち、そのあと取り込みの保存が始まる
async function queuedDuringSave(ctx) {
  ctx.holdPut = true;
  ctx.pushWordsnapState();
  await settle();
  ctx.appState.words.push({ term: "earlier-edit" });
  ctx.scheduleSyncPush();
  assert.equal(ctx.syncState.pushQueued, true);
  await ctx.clock.advance(1000);
  const imp = importReplace(ctx);
  ctx.holdPut = false;
  ctx.releasePut();
  await ctx.clock.advance(9000);
  return imp;
}

// 503 の後の再試行待ちの間に、取り込みの保存が始まる
async function retryDuringSave(ctx) {
  ctx.putErrors.push(service503());
  await ctx.pushWordsnapState();
  assert.equal(ctx.clock.pending.size, 1, "再試行を予約している");
  const imp = importReplace(ctx);
  await ctx.clock.advance(2000); // 再試行（1500ms）の発火
  return imp;
}

test("(a) pushQueued の再送は、保存が終わるまで送らず、保存成功後に 1 回だけ送る", async () => {
  const ctx = sandbox();
  const imp = await queuedDuringSave(ctx);
  assert.equal(ctx.puts.length, 1, "保存の途中は新しく送らない");
  assert.ok(ctx.syncState.pushHeld, "保留にしている");
  ctx.finishIdb(true);
  assert.equal(await imp.saving, true);
  await ctx.clock.advance(1000);
  assert.equal(ctx.puts.length, 2, "1 回だけ送る");
  assert.ok(ctx.puts[1].body.words.some((w) => w.term === "imported"));
  assert.equal(ctx.syncState.pushHeld, null);
  assert.equal(ctx.clock.pending.size, 0);
});

test("(b) 503 の再試行は、発火時に保存中なら送らず、保存成功後に送る", async () => {
  const ctx = sandbox();
  const imp = await retryDuringSave(ctx);
  assert.equal(ctx.puts.length, 1, "保存の途中は再試行を送らない");
  ctx.finishIdb(true);
  assert.equal(await imp.saving, true);
  await ctx.clock.advance(1000);
  assert.equal(ctx.puts.length, 2, "保存後に 1 回だけ送る");
  assert.ok(sentTombstone(ctx), "保存できた削除記録は送る");
});

for (const [name, setup] of [["(a)", queuedDuringSave], ["(b)", retryDuringSave]]) {
  test(`(c) ${name} で保存に失敗して取り消した削除記録は、一度も送られない（それ以前の未送信分は送る）`, async () => {
    const ctx = sandbox();
    ctx.localFails = true;
    const imp = await setup(ctx);
    const gen = ctx.syncState.dirtyGen;
    ctx.finishIdb(false);
    assert.equal(await imp.saving, false);
    assert.equal(ctx.syncState.dirtyGen, gen, "失敗した保存では送信を予約しない");
    imp.rollback(); // 呼び出し側（取り込み）の取り消し
    const before = ctx.puts.length;
    await ctx.clock.advance(1000);
    assert.equal(sentTombstone(ctx), false, "取り消した削除記録を送らない");
    assert.equal(ctx.puts.length, before + 1, "止めていた送信は取り消し後の状態で送る");
    assert.ok(ctx.puts.at(-1).body.words.some((w) => w.term === "keep"));
  });
}

test("(d) PUT 中の編集は送信開始から 10 秒後に再送し、pull・409 は合流後に送る", async () => {
  const ctx = sandbox();
  ctx.scheduleSyncPush();
  await ctx.clock.advance(399);
  assert.equal(ctx.puts.length, 0, "初回の編集は 400ms 待つ");
  await ctx.clock.advance(1);
  assert.equal(ctx.puts.length, 1, "編集は 1 回送る");

  ctx.holdPut = true;
  ctx.pushWordsnapState();
  await ctx.clock.advance(3000);
  ctx.scheduleSyncPush();
  assert.equal(ctx.syncState.pushQueued, true);
  assert.equal(ctx.syncState.pushTimer, 0);
  ctx.holdPut = false;
  ctx.releasePut();
  await ctx.clock.advance(6999);
  assert.equal(ctx.syncState.pushQueued, false);
  assert.equal(ctx.puts.length, 2);
  await ctx.clock.advance(1);
  assert.equal(ctx.puts.length, 3, "PUT 中の編集は応答後に送り直す");

  ctx.server.state.words.push({ term: "other-device" });
  ctx.server.rev += 1;
  ctx.appState.words.push({ term: "local-only" }); // 受信内容と違うときだけ送る
  assert.equal(await ctx.pullWordsnapState({ silent: true }), true, "pull は合流する");
  assert.equal(ctx.puts.length, 4, "合流後に送る");

  ctx.server.rev += 1; // 他端末が先に送った
  await ctx.pushWordsnapState();
  assert.equal(ctx.merges.length, 2, "409 は合流する");
  assert.equal(ctx.puts.length, 6, "合流後に再送する");
  assert.equal(ctx.syncState.pushHeld, null);
  assert.equal(ctx.syncState.pullHeld, null);
  assert.equal(ctx.clock.pending.size, 0);
});

for (const [label, hide, fail] of [["", true, false], ["（送信が失敗しても）", true, true], ["（表に出ている間は 10 秒待つ）", false, false]]) {
  test(`PUT 中に編集して背面に回ったら、応答の直後に残りを 1 回送る${label}`, async () => {
    const ctx = sandbox();
    ctx.holdPut = true;
    ctx.pushWordsnapState();
    await ctx.clock.advance(1000);
    ctx.appState.words.push({ term: "answered-during-put" });
    ctx.scheduleSyncPush();
    if (hide) ctx.document.visibilityState = "hidden";
    ctx.flushPendingSyncPush(); // visibilitychange から。送信中なので、ここでは送れない
    assert.equal(ctx.puts.length, 1);
    if (fail) ctx.putErrors.push(service503());
    ctx.holdPut = false;
    ctx.releasePut();
    await ctx.clock.advance(0);
    assert.equal(ctx.puts.length, hide ? 2 : 1);
    await ctx.clock.advance(20000);
    assert.equal(ctx.puts.length, 2, "二重に送らない");
    assert.deepEqual(ctx.puts[1].body.words, ctx.appState.words);
    assert.equal(ctx.syncState.syncedGen, ctx.syncState.dirtyGen);
  });
}

test("409 の再送中に編集して背面に回っても、残りの PUT を並行して走らせない", async () => {
  const ctx = sandbox();
  const release = async () => { const go = ctx.releasePut; ctx.releasePut = null; go(); await ctx.clock.advance(0); };
  ctx.holdPut = true;
  ctx.server.rev += 1; // 他端末が先に送った
  ctx.pushWordsnapState();
  await ctx.clock.advance(0);
  await release(); // 409 → 合流して再送
  assert.equal(ctx.puts.length, 2);
  ctx.scheduleSyncPush();
  ctx.document.visibilityState = "hidden";
  ctx.flushPendingSyncPush();
  await release(); // 再送の成功 → 残りをすぐ送る
  assert.equal(ctx.puts.length, 3);
  assert.equal(ctx.syncState.pushing, true, "残りの PUT の間は送信中のまま");
  ctx.scheduleSyncPush();
  ctx.flushPendingSyncPush();
  await ctx.clock.advance(0);
  assert.equal(ctx.puts.length, 3, "応答前に次を送らない");
  await release();
  assert.equal(ctx.puts.length, 4);
});

test("前回の送信から間隔が空いた後の変更は 400ms で送る", async () => {
  const ctx = sandbox();
  await ctx.pushWordsnapState();
  await ctx.clock.advance(15000);
  ctx.scheduleSyncPush();
  await ctx.clock.advance(399);
  assert.equal(ctx.puts.length, 1);
  await ctx.clock.advance(1);
  assert.equal(ctx.puts.length, 2);
});

test("連続変更は前回の送信開始から 10 秒後にまとめて 1 回送る", async () => {
  const ctx = sandbox();
  await ctx.pushWordsnapState();
  assert.equal(ctx.syncState.lastPushStartedAt, ctx.clock.now());
  for (const [elapsed, term] of [[100, "one"], [2900, "two"], [3000, "three"], [3900, "four"]]) {
    await ctx.clock.advance(elapsed);
    ctx.appState.words.push({ term });
    ctx.scheduleSyncPush();
  }
  await ctx.clock.advance(99);
  assert.equal(ctx.puts.length, 1);
  assert.ok(ctx.syncState.dirtyGen > ctx.syncState.syncedGen);
  await ctx.clock.advance(1);
  assert.deepEqual(ctx.puts[1]?.body.words, ctx.appState.words);
  assert.equal(ctx.syncState.syncedGen, ctx.syncState.dirtyGen);
  await ctx.clock.advance(10000);
  assert.equal(ctx.puts.length, 2);
});

test("間隔待ちでも flushPendingSyncPush はすぐに送る", async () => {
  const ctx = sandbox();
  await ctx.pushWordsnapState();
  ctx.appState.words.push({ term: "before-hide" });
  ctx.scheduleSyncPush();
  await ctx.clock.advance(1000);
  assert.equal(ctx.puts.length, 1);
  ctx.flushPendingSyncPush();
  assert.equal(ctx.puts.length, 2);
  assert.deepEqual(ctx.puts[1].body.words, ctx.appState.words);
  assert.equal(ctx.clock.pending.size, 0);
  await ctx.clock.advance(10000);
  assert.equal(ctx.puts.length, 2);
});

test("時計が戻っても送信の予約は最長 10 秒で発火する", async () => {
  const ctx = sandbox();
  await ctx.pushWordsnapState();
  await ctx.clock.advance(-30000);
  ctx.scheduleSyncPush();
  await ctx.clock.advance(9999);
  assert.equal(ctx.puts.length, 1);
  await ctx.clock.advance(1);
  assert.equal(ctx.puts.length, 2);
});

test("取得失敗で消えた送信予約は、版が同じでも接続回復時に立て直す", async () => {
  const ctx = sandbox();
  await ctx.pushWordsnapState();
  ctx.appState.words.push({ term: "unsent" });
  ctx.scheduleSyncPush();
  const dirtyGen = ctx.syncState.dirtyGen;
  ctx.syncRequest = async () => { throw service503(); };
  await ctx.pullWordsnapState({ silent: true });
  assert.equal(ctx.syncState.connected, false);
  await ctx.clock.advance(10000);
  assert.equal(ctx.syncState.pushTimer, 0);
  assert.equal(ctx.puts.length, 1);

  ctx.syncRequest = async () => ({ stateRev: ctx.server.rev, state: null });
  await ctx.pullWordsnapState({ silent: true });
  assert.equal(ctx.syncState.connected, true);
  assert.equal(ctx.syncState.dirtyGen, dirtyGen);
  await ctx.clock.advance(399);
  assert.equal(ctx.puts.length, 1);
  await ctx.clock.advance(1);
  assert.deepEqual(ctx.puts[1]?.body.words, ctx.appState.words);
  assert.equal(ctx.syncState.syncedGen, dirtyGen);
});

test("定期取得の合流で PUT を始めたら通常の送信予約を取り消す", async () => {
  const ctx = sandbox();
  await ctx.pushWordsnapState();
  ctx.appState.words.push({ term: "local" });
  ctx.scheduleSyncPush();
  assert.equal(ctx.syncState.pushTimerWaitingForInterval, true);
  ctx.server.rev += 1;
  ctx.server.state.words.push({ term: "remote" });

  assert.equal(await ctx.pullWordsnapState({ silent: true }), true);
  assert.deepEqual(ctx.puts[1]?.body.words.map(({ term }) => term), ["keep", "local", "remote"]);
  assert.equal(ctx.syncState.pushTimer, 0);
  assert.equal(ctx.syncState.pushTimerWaitingForInterval, false);
  await ctx.clock.advance(10000);
  assert.equal(ctx.puts.length, 2);
});

test("PUT を始めても保存後の強制送信と再試行回数を持つ予約は残す", async () => {
  const ctx = sandbox();
  ctx.holdSyncPush({ force: true, retryAttempt: 2 }, ROOM);
  ctx.resumeHeldSync();
  const timer = ctx.syncState.pushTimer;
  await ctx.pushWordsnapState();
  assert.equal(ctx.syncState.pushTimer, timer);
  ctx.syncState.connected = false;
  ctx.putErrors.push(service503());
  await ctx.clock.advance(400);
  assert.equal(ctx.puts.length, 2);
  assert.equal(ctx.clock.pending.size, 0);
});

test("同期先がない場合や未接続の場合は送信を予約しない", async () => {
  for (const [connected, route] of [[true, ""], [false, ROOM]]) {
    const ctx = sandbox();
    ctx.syncState.connected = connected;
    ctx.route = route;
    ctx.scheduleSyncPush();
    ctx.flushPendingSyncPush();
    assert.equal(ctx.clock.pending.size, 0);
    assert.equal(ctx.puts.length, 0);
    assert.equal(ctx.syncState.lastPushStartedAt, 0);
    assert.equal(ctx.syncState.dirtyGen, 1);
  }
});

test("(e) 保存待ちの間の pull・409 は合流せず、取り消しの後に合流する（他端末の変更を同期先から消さない）", async () => {
  const ctx = sandbox();
  ctx.localFails = true;
  // PUT の応答待ちの間に他端末が送っている（この PUT は 409 になる）
  ctx.server.state.words.push({ term: "other-device" });
  ctx.server.rev += 1;
  ctx.holdPut = true;
  ctx.holdGet = true;
  ctx.pushWordsnapState();
  const pulling = ctx.pullWordsnapState({ silent: true }); // 応答待ちの間に保存が始まる
  await settle();
  const imp = importReplace(ctx);
  ctx.holdPut = false;
  ctx.holdGet = false;
  ctx.releasePut();
  ctx.releaseGet();
  assert.equal(await pulling, false, "保存中に届いた pull の応答は合流しない");
  assert.equal(await ctx.pullWordsnapState({ silent: true }), false, "保存中の pull は保留");
  await ctx.clock.advance(1000);
  assert.deepEqual(ctx.merges, [], "保存待ちの間は合流しない");
  assert.equal(ctx.syncState.rev, 3, "rev も進めない");
  ctx.finishIdb(false);
  assert.equal(await imp.saving, false);
  imp.rollback();
  await ctx.clock.advance(1000);
  assert.ok(ctx.merges.length >= 1 && ctx.merges.every((n) => n === 0), "取り消しの後に合流する");
  assert.ok(ctx.appState.words.some((w) => w.term === "other-device"), "他端末の語が手元に残る");
  assert.ok(ctx.server.state.words.some((w) => w.term === "other-device"), "同期先から消さない");
  assert.equal(sentTombstone(ctx), false);
});

test("(f) 強制上書き・過去の版の復元は、保存待ちの間は受け付けない", async () => {
  const ctx = sandbox();
  const imp = importReplace(ctx);
  await ctx.forcePushOverwrite();
  assert.equal(ctx.puts.length, 0, "保存待ちの内容で同期先を上書きしない");
  assert.match(ctx.status, /保存の完了を待って/);
  ctx.status = "";
  await ctx.restoreFromRevision(2);
  assert.deepEqual(ctx.gets, [], "復元を始めない");
  assert.match(ctx.status, /保存の完了を待って/);
  ctx.finishIdb(true);
  await imp.saving;
  await ctx.forcePushOverwrite();
  assert.equal(ctx.puts.length, 1, "保存後は従来どおり上書きする");

  // 版の取得を待つ間に保存が始まったら、取得後に置き換えず中止する
  const ctx2 = sandbox();
  ctx2.holdGet = true;
  const restoring = ctx2.restoreFromRevision(2);
  await settle();
  assert.deepEqual(ctx2.gets, ["GET"]);
  const imp2 = importReplace(ctx2);
  ctx2.holdGet = false;
  ctx2.releaseGet();
  await restoring;
  assert.match(ctx2.status, /保存の完了を待って/);
  assert.deepEqual(ctx2.puts, [], "保存待ちの間に過去の版で同期先を上書きしない");
  assert.deepEqual(ctx2.appState.words, [{ term: "imported" }], "appState を置き換えない");
  ctx2.finishIdb(true);
  await imp2.saving;
});

test("(g) 保留した送信・取得は、再開時に同期先が変わっていたら行わず、同期先の切り替えで捨てる", async () => {
  const ctx = sandbox();
  // 保存成功後の通常の予約（従来どおりの経路）と混ぜないため、送信を予約しない保存で確かめる
  const saving = ctx.persistAppStateChecked({ sync: false });
  ctx.pushWordsnapState();
  ctx.pullWordsnapState({ silent: true });
  ctx.finishIdb(true);
  await saving;
  ctx.route = ROOM_B; // 再開のタイマーまでに同期先が変わった（別タブ・復元など）
  await ctx.clock.advance(1000);
  assert.deepEqual(ctx.puts, [], "別の部屋へ送らない");
  assert.deepEqual(ctx.gets, [], "別の部屋から取り込まない");

  const ctx2 = sandbox();
  const imp2 = importReplace(ctx2);
  ctx2.pushWordsnapState();
  ctx2.pullWordsnapState({ silent: true });
  ctx2.bumpSyncRequestGen();
  assert.equal(ctx2.syncState.pushHeld, null, "同期先の切り替えで送信の保留を捨てる");
  assert.equal(ctx2.syncState.pullHeld, null, "取得の保留も捨てる");
  ctx2.finishIdb(true);
  await imp2.saving;
});

test("(h) native→legacy 切替の失敗復元で、元の V2 の部屋へ legacy 側の内容を送らない", async () => {
  const ctx = sandbox();
  ctx.route = LEGACY;
  ctx.localFails = true;
  ctx.appState = { words: [{ term: "legacy-only" }], decks: [], deletions: {}, trash: [] };
  // 切替先の保存（sync:false）の途中に、再接続の送信が来る
  const saving = ctx.persistAppStateChecked({ sync: false });
  ctx.pushWordsnapState({ force: true });
  assert.ok(ctx.syncState.pushHeld);
  ctx.finishIdb(false);
  assert.equal(await saving, false);
  // 切替の catch と同じ: 資格情報を戻し、IndexedDB への資格情報の保存を待ってから rev と appState を戻す
  const restoring = ctx.restoreNativeV2AfterFailedLegacySwitch({ roomId: ROOM }, 3, { words: [{ term: "keep" }] });
  assert.equal(ctx.syncState.pushTimer, 0, "再開の予約を無効にする");
  assert.equal(ctx.syncState.requestGen, 1, "世代を進める");
  await ctx.clock.advance(2000); // 資格情報の保存が遅い
  assert.deepEqual(ctx.puts, [], "元の V2 の部屋へ legacy の内容を送らない");
  ctx.finishIdb(true);
  assert.equal(await restoring, true);
});

test("(i) IndexedDB が応答しなくても、10 秒で localStorage の結果で確定し、止めていた送信を再開する", { timeout: 5000 }, async () => {
  for (const localFails of [false, true]) {
    const ctx = sandbox();
    ctx.localFails = localFails;
    const saving = ctx.persistAppStateChecked({ sync: false });
    ctx.pushWordsnapState();
    await ctx.clock.advance(9999);
    assert.equal(ctx.syncState.checkedPersistInFlight, 1);
    await ctx.clock.advance(1);
    assert.equal(await saving, !localFails, "localStorage に書けていれば成功、書けていなければ失敗");
    assert.equal(ctx.syncState.checkedPersistInFlight, 0, "件数を戻す");
    await ctx.clock.advance(400);
    assert.equal(ctx.puts.length, 1, "通常の同期が止まり続けない");
  }

  // 打ち切った書き込みが取り消しの後に遅れて書けても、IndexedDB に取り消した内容を残さない
  for (const laterPersist of [false, true]) {
    const ctx = sandbox();
    ctx.localFails = true;
    const imp = importReplace(ctx);
    await ctx.clock.advance(10000);
    assert.equal(await imp.saving, false);
    imp.rollback(); // 呼び出し側（取り込み）の取り消し
    const gen = ctx.syncState.dirtyGen;
    if (laterPersist) ctx.persistAppStateChecked({ sync: false }); // 遅れた完了の前に次の保存が始まった
    assert.equal(ctx.idbWaits.length, laterPersist ? 2 : 1);
    ctx.finishIdb(true); // 打ち切った書き込み（削除記録入り）が遅れて書けた
    await settle();
    assert.ok(JSON.parse(ctx.idbStore.get("state")).deletions[TOMBSTONE], "いったんは取り消した内容が書かれる");
    assert.equal(ctx.idbWaits.length, 1, laterPersist ? "後の保存があれば上書きしない" : "いまの状態で上書きする");
    ctx.finishIdb(true);
    await ctx.clock.advance(1000);
    const stored = JSON.parse(ctx.idbStore.get("state"));
    assert.equal(stored.deletions[TOMBSTONE], undefined, "IndexedDB に取り消した削除記録を残さない");
    assert.deepEqual(stored.words, [{ term: "keep" }], "取り消し後の状態が残る");
    assert.equal(ctx.idbWaits.length, 0, "上書きは 1 回だけ");
    assert.equal(ctx.syncState.dirtyGen, gen, "上書きで送信を予約しない");
    assert.deepEqual(ctx.puts, []);
    assert.equal(ctx.clock.pending.size, 0);
  }
});

test("(j) 背面に回っているときは、保存後の再開をすぐ送る（400ms 待ちで凍結されない）", async () => {
  const ctx = sandbox();
  const imp = importReplace(ctx);
  ctx.document.visibilityState = "hidden";
  ctx.pushWordsnapState(); // flushPendingSyncPush から
  ctx.finishIdb(true);
  await imp.saving;
  await ctx.clock.advance(0);
  assert.equal(ctx.puts.length, 1, "待たずに送る");
  await ctx.clock.advance(1000);
  assert.equal(ctx.puts.length, 1, "二重に送らない");
});

const FOREIGN = `ws_${"b".repeat(32)}`;

function legacySwitchSandbox(id = LEGACY) {
  const ctx = sandbox();
  const requests = [];
  const store = new Map([[ctx.SYNC_ID_KEY, id]]);
  const states = new Map([
    [LEGACY, copy(ctx.appState)],
    [FOREIGN, { ...copy(ctx.appState), words: [{ term: "foreign" }] }],
  ]);
  ctx.syncState.id = id;
  ctx.elements = { syncIdInput: { value: id }, syncSwitchBanner: {}, syncMergeBanner: {} };
  ctx.window.location = new URL(`https://wordbank.example/?w=${id}`);
  ctx.window.history = { replaceState: (_, __, url) => { ctx.window.location = url; } };
  Object.assign(ctx, {
    URL, LEARNING_SCHEMA_VERSION: 1,
    recoverPersistedSettled: true, recoveryGeneration: 0,
    localStorage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k),
    },
    getActiveV2Credential: () => null, updateSyncKeySecurityWarning() {}, stopSyncPolling() {},
    syncShouldCompress: () => false, stateSignature: JSON.stringify,
    mergeAppStates: (local, remote) => {
      const have = new Set(local.words.map((w) => w.term));
      return { ...local, words: [...local.words, ...remote.words.filter((w) => !have.has(w.term))] };
    },
    applySyncIdentityUi: (identity) => { ctx.uiKey = identity.legacyId; },
    async fetch(endpoint, options) {
      const params = new URL(endpoint, ctx.window.location).searchParams;
      const key = params.get("sync") ?? params.get("room");
      const { method } = options;
      const state = options.body && JSON.parse(options.body).state;
      requests.push([method, key, state?.words.map((w) => w.term)]);
      if (method === "GET" && ctx.failGet?.(key)) throw new Error("offline");
      if (method === "PUT") {
        if (ctx.failPut) throw new Error("offline");
        states.set(key, state);
      }
      const data = method === "GET" ? { state: copy(states.get(key)) } : { ok: true };
      return { ok: true, json: async () => ({ ...data, syncId: key, stateRev: states.get(key) ? 3 : 0 }) };
    },
  });
  vm.runInContext([
    html.slice(html.indexOf("\nfunction syncRequestRoute("), html.indexOf("\nfunction syncEndpoint(")),
    "let pendingSyncMergeOffer = null, confusionIdentityPending = false;",
    "let pendingSyncSwitchWarning = null;",
    "let connectedSyncTarget = '', syncTargetHalted = false;",
    "let loadedSwitchTarget = ''; const SYNC_SWITCH_KEY = 'wordsnap-sync-switching:v1';",
    ...[
      "saveSetting", "storeSyncId", "hasLocalContent", "hasMergeableContent", "putSyncSwitchMark", "adoptForeignSyncId", "blockLegacySwitchWhileV2", "hideSyncMergeOffer", "showSyncMergeOffer",
      "connectWordsnapSync", "markSyncedThrough", "personalLinkIsStale", "syncSwitchWarningFor", "hasUnsentSyncChanges",
      "shouldPauseSyncSwitch", "switchNativeV2ToForeignLegacy",
      "showSyncSwitchConfirm", "armDangerButton", "extractSyncIdFromJoinInput",
      "legacySyncEndpoint", "v2SyncEndpoint", "syncRequest", "syncPutState", "buildSyncPayloadState",
      "readSyncSwitchMark", "clearSyncSwitchMark", "recoverInterruptedSyncSwitch", "personalKeyChangedElsewhere",
      "resetConnectedSyncTarget", "syncTargetChangedElsewhere", "haltSyncForForeignTarget", "syncSendGuardHolds", "syncHeaders",
      "syncStateExceedsLimits", "validSyncGetResponse", "validSyncPutResponse", "staleSyncError", "isStaleSyncError",
      "cleanSyncId", "rememberSyncIdInUrl", "applyEstablishedIdentityToUi", "applyLegacyIdentityToUi",
    ].map(extractFunction),
  ].join("\n"), ctx);
  return { ctx, states, requests };
}

for (const failManualPut of [false, true]) {
  test(`★の送信が3回失敗した後の手動同期は1回送り、${failManualPut ? "エラー" : "保存成功"}を表示する`, async () => {
    const { ctx, states, requests } = legacySwitchSandbox();
    ctx.appState.words[0].favorite = true;
    ctx.failPut = true;
    ctx.scheduleSyncPush();
    await ctx.clock.advance(5000);
    assert.deepEqual(requests.map(([method]) => method), ["PUT", "PUT", "PUT"]);
    assert.equal(ctx.clock.pending.size, 0);

    ctx.failPut = failManualPut;
    await ctx.pullWordsnapState();
    assert.deepEqual(requests.slice(3).map(([method]) => method), ["GET", "PUT"]);
    assert.equal(ctx.status, failManualPut ? "offline" : "✓ サーバーに保存しました");
    if (!failManualPut) assert.equal(states.get(LEGACY).words[0].favorite, true);
  });
}

test("開き直した直後の手動同期でも、サーバーにない変更を送る（state が空の場合も含む）", async () => {
  for (const empty of [false, true]) {
    const { ctx, states, requests } = legacySwitchSandbox();
    if (empty) states.set(LEGACY, null);
    ctx.appState.words[0].favorite = true;
    assert.equal(ctx.syncState.dirtyGen, 0);
    assert.equal(ctx.syncState.syncedGen, 0);
    await ctx.pullWordsnapState();
    assert.deepEqual(requests.map(([method]) => method), ["GET", "PUT"]);
    assert.equal(states.get(LEGACY).words[0].favorite, true);
  }
});

test("手動同期でサーバーの変更を取り込んだ後の PUT 失敗もエラーのままにする", async () => {
  const { ctx, states, requests } = legacySwitchSandbox();
  states.get(LEGACY).words.push({ term: "remote" });
  ctx.appState.words[0].favorite = true;
  ctx.failPut = true;
  assert.equal(await ctx.pullWordsnapState(), true);
  assert.deepEqual(requests.at(-1), ["PUT", LEGACY, ["keep", "remote"]]);
  assert.equal(ctx.status, "offline");
});

test("未送信がなければ手動同期は GET だけで最新と表示する", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  await ctx.pullWordsnapState();
  assert.deepEqual(requests, [["GET", LEGACY, undefined]]);
  assert.equal(ctx.status, "✓ サーバーに保存済み（最新です）");
});

test("silent の取得では端末だけにある変更を送らない", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  ctx.syncState.rev = 2;
  ctx.appState.words[0].favorite = true;
  await ctx.pullWordsnapState({ silent: true });
  assert.deepEqual(requests, [["GET", LEGACY, undefined]]);
});

test("編集直後の手動同期は、予約済みの PUT と二重に送らない", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  ctx.appState.words[0].favorite = true;
  ctx.scheduleSyncPush();
  await ctx.pullWordsnapState();
  await ctx.clock.advance(5000);
  assert.deepEqual(requests.map(([method]) => method), ["GET", "PUT"]);
});

test("端末データの持ち主が未確認なら手動同期は取得も送信もせず、理由を表示する", async () => {
  const { ctx, requests } = legacySwitchSandbox(FOREIGN);
  vm.runInContext("confusionIdentityPending = true", ctx);
  assert.equal(await ctx.pullWordsnapState(), false);
  assert.deepEqual(requests, []);
  assert.match(ctx.status, /この端末の単語は送っていません/);
  assert.equal(ctx.statusMode, "error");
});

test("旧キーの切り替え先を取得できなければ元へ戻り、手動同期も元のキーだけに送受信する", async () => {
  const { ctx, states, requests } = legacySwitchSandbox();
  ctx.failGet = (key) => key === FOREIGN && requests.length === 1;
  await ctx.adoptForeignSyncId(FOREIGN);
  const rollbackStatus = ctx.status;
  ctx.appState.words[0].favorite = true;
  states.get(LEGACY).words.push({ term: "from-own-server" });
  await ctx.pullWordsnapState();
  assert.deepEqual(requests, [
    ["GET", FOREIGN, undefined], ["GET", LEGACY, undefined],
    ["GET", LEGACY, undefined], ["PUT", LEGACY, ["keep", "from-own-server"]],
  ]);
  assert.equal(ctx.syncState.id, LEGACY);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), LEGACY);
  assert.equal(ctx.elements.syncIdInput.value, LEGACY);
  assert.equal(ctx.window.location.searchParams.get("w"), LEGACY);
  assert.equal(ctx.uiKey, LEGACY);
  assert.equal(ctx.elements.syncSwitchBanner.hidden, true);
  assert.equal(ctx.elements.syncMergeBanner.hidden, true);
  assert.equal(vm.runInContext("confusionIdentityPending", ctx), false);
  assert.match(rollbackStatus, /元のキーで同期を再開しました/);
});

test("旧キーの切り替えは予約済みの PUT を元のキーへ送り、応答を待つ", async () => {
  for (const failPut of [false, true]) {
    const { ctx, states, requests } = legacySwitchSandbox();
    await ctx.pushWordsnapState();
    ctx.appState.words.push({ term: "unsent" });
    ctx.beginLocalPersist();
    ctx.endLocalPersist();
    ctx.scheduleSyncPush();
    assert.equal(ctx.syncState.pushTimerWaitingForInterval, true);
    const local = JSON.stringify(ctx.appState);
    ctx.localStorage.setItem(ctx.STORAGE_KEY, local);
    const requestGen = ctx.syncState.requestGen;

    const fetch = ctx.fetch;
    let releasePut;
    ctx.fetch = async (endpoint, options) => {
      if (options.method === "PUT") await new Promise((resolve) => { releasePut = resolve; });
      return fetch(endpoint, options);
    };
    ctx.failPut = failPut;
    const switching = ctx.adoptForeignSyncId(FOREIGN);
    await settle();
    assert.equal(ctx.syncState.id, LEGACY);
    assert.deepEqual(requests.map(([method]) => method), ["PUT"]);

    releasePut();
    if (failPut) {
      assert.equal(await switching, "pending");
      assert.deepEqual(requests.slice(1), [["PUT", LEGACY, ["keep", "unsent"]]]);
      assert.deepEqual(states.get(LEGACY).words.map(({ term }) => term), ["keep"]);
      assert.deepEqual(ctx.appState.words.map(({ term }) => term), ["keep", "unsent"]);
      assert.equal(ctx.localStorage.getItem(ctx.STORAGE_KEY), local);
      assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), LEGACY);
      assert.equal(ctx.window.location.searchParams.get("w"), LEGACY);
      assert.equal(ctx.syncState.id, LEGACY);
      assert.equal(ctx.syncState.requestGen, requestGen);
      assert.equal(ctx.elements.syncIdInput.value, LEGACY);
      assert.equal(ctx.elements.syncSwitchBanner.hidden, undefined);
      assert.equal(ctx.status, "まだ送れていない変更があります。通信を確かめて少し待つか、このまま切り替えるなら、もう一度切り替えの操作をしてください。");
      assert.equal(ctx.statusMode, "error");
      assert.ok(ctx.clock.pending.has(ctx.syncState.retryTimer));
      ctx.fetch = fetch; // 2回目は送信を待たせない
      await ctx.adoptForeignSyncId(FOREIGN);
    } else {
      await switching;
      assert.deepEqual(states.get(LEGACY).words.map(({ term }) => term), ["keep", "unsent"]);
    }
    // 失敗したときは、2回目の操作でももう一度送ってみてから切り替える
    assert.deepEqual(requests.slice(1), [
      ...Array(failPut ? 2 : 1).fill(["PUT", LEGACY, ["keep", "unsent"]]),
      ["GET", FOREIGN, undefined],
    ]);
    assert.deepEqual(ctx.appState.words.map(({ term }) => term), ["foreign"]);
    assert.equal(ctx.syncState.id, FOREIGN);
    assert.equal(ctx.syncState.retryTimer, 0);
    const count = requests.length;
    await ctx.clock.advance(10000);
    assert.equal(requests.length, count);
  }
});

const gets = (requests) => requests.filter(([method]) => method === "GET").map(([, key]) => key);

test("起動時の保存で付いた印だけなら、送って確かめ、警告せずに切り替わる", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  ctx.syncState.dirtyGen = 1;
  ctx.syncState.persistEditGen = 1;
  assert.notEqual(await ctx.adoptForeignSyncId(FOREIGN), "pending");
  assert.deepEqual(requests, [["PUT", LEGACY, ["keep"]], ["GET", FOREIGN, undefined]]);
  assert.equal(ctx.syncState.id, FOREIGN);
});

test("切り替え先の読み込みを待つ間の変更も、合流用の控えに残る", async () => {
  const { ctx } = legacySwitchSandbox();
  const fetch = ctx.fetch;
  let releaseGet;
  ctx.fetch = async (endpoint, options) => {
    await new Promise((resolve) => { releaseGet = resolve; });
    return fetch(endpoint, options);
  };
  const switching = ctx.adoptForeignSyncId(FOREIGN);
  await settle();
  ctx.appState.words.push({ term: "answered while waiting" });
  releaseGet();
  await switching;
  assert.deepEqual(ctx.appState.words, [{ term: "foreign" }]);
  const offer = vm.runInContext("pendingSyncMergeOffer", ctx);
  assert.deepEqual(offer.snapshot.words.map(({ term }) => term), ["keep", "answered while waiting"]);
  assert.equal(offer.wordCount, 2);
});

test("警告後に編集の世代が片方でも進んだら、もう一度止まる", async () => {
  for (const gen of ["dirtyGen", "persistEditGen"]) {
    const { ctx, requests } = legacySwitchSandbox();
    ctx.syncState.dirtyGen = 1;
    ctx.failPut = true;
    assert.equal(await ctx.adoptForeignSyncId(FOREIGN), "pending");
    ctx.syncState[gen] += 1;
    assert.equal(await ctx.adoptForeignSyncId(FOREIGN), "pending");
    assert.equal(ctx.syncState.id, LEGACY);
    assert.deepEqual(gets(requests), []);
    await ctx.adoptForeignSyncId(FOREIGN);
    assert.deepEqual(gets(requests), [FOREIGN]);
  }
});

test("警告は別の切り替え先や要求の世代には引き継がない", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  ctx.failPut = true;
  ctx.syncState.dirtyGen = 1;
  assert.equal(await ctx.adoptForeignSyncId(FOREIGN), "pending");
  assert.equal(await ctx.adoptForeignSyncId(ROOM_B), "pending");
  ctx.bumpSyncRequestGen();
  assert.equal(await ctx.adoptForeignSyncId(ROOM_B), "pending");
  assert.deepEqual(gets(requests), []);
});

test("送信中・送信の保留・端末保存中・再送待ちは世代が同じでも止まる", async () => {
  for (const [flag, value] of [["pushing", true], ["pushQueued", true], ["persistInFlight", 1], ["retryTimer", 1]]) {
    const { ctx, requests } = legacySwitchSandbox();
    ctx.syncState[flag] = value;
    ctx.failPut = true;
    assert.equal(await ctx.adoptForeignSyncId(FOREIGN), "pending", flag);
    assert.equal(ctx.syncState.id, LEGACY);
    assert.deepEqual(gets(requests), []);
  }
});

test("今の同期先が無いときは未送信の印があっても止まらない", async () => {
  const { ctx, requests } = legacySwitchSandbox("");
  ctx.syncState.dirtyGen = 1;
  ctx.syncState.persistEditGen = 1;
  await ctx.adoptForeignSyncId(FOREIGN);
  assert.deepEqual(gets(requests), [FOREIGN]);
  assert.equal(ctx.syncState.id, FOREIGN);
});

test("起動時の復元が終わるまでは何度操作しても切り替えず、終われば端末だけの内容も控えに入る", async () => {
  for (const id of [LEGACY, ""]) {
    const { ctx, requests } = legacySwitchSandbox(id);
    let finishRead;
    const oldRead = new Promise((resolve) => { finishRead = resolve; });
    Object.assign(ctx, {
      recoverPersistedSettled: false, syncInitStarted: true,
      // 許可の確認に答えないままでも、復元は進む。
      navigator: { storage: { persist: () => new Promise(() => {}) } }, CLIENT_KEY: "client", clientIdWasNew: false,
      settleV2RecoveryFromIdb: async () => false,
      idb: { get: async (key) => key === ctx.STORAGE_KEY ? oldRead : null, set: async () => true },
    });
    vm.runInContext(extractFunction("recoverPersisted"), ctx);
    ctx.elements.syncSwitchWarning = { hidden: true };
    const recovering = ctx.recoverPersisted();
    await ctx.clock.advance(4000);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.equal(await ctx.adoptForeignSyncId(FOREIGN), "pending");
      assert.equal(ctx.syncState.id, id);
      assert.deepEqual(gets(requests), []);
      assert.equal(ctx.elements.syncSwitchWarning.hidden, false);
      assert.match(ctx.status, /^この端末に保存した内容をまだ読み込んでいます。/);
      assert.equal(ctx.elements.syncSwitchWarning.textContent, ctx.status);
    }

    finishRead(JSON.stringify({ ...copy(ctx.appState), words: [{ term: "old device only" }] }));
    await recovering;
    ctx.recoverPersistedSettled = true;
    // 復元で未送信の変更が増えたので、送れないときの確認は改めて出てよい。
    if (await ctx.adoptForeignSyncId(FOREIGN) === "pending") await ctx.adoptForeignSyncId(FOREIGN);
    assert.deepEqual(gets(requests).at(-1), FOREIGN);
    assert.deepEqual(ctx.appState.words, [{ term: "foreign" }]);
    const offer = vm.runInContext("pendingSyncMergeOffer", ctx);
    assert.ok(offer.snapshot.words.some(({ term }) => term === "old device only"));
  }
});

test("切り替え先を取得できず元のキーへ戻ったら、未送信の世代を保つ", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  ctx.failPut = true;
  ctx.syncState.dirtyGen = 2;
  ctx.syncState.persistEditGen = 3;
  ctx.failGet = () => true;
  assert.equal(await ctx.adoptForeignSyncId(FOREIGN), "pending");
  await ctx.adoptForeignSyncId(FOREIGN);
  assert.deepEqual(gets(requests), [FOREIGN, LEGACY]);
  assert.equal(ctx.syncState.id, LEGACY);
  assert.equal(ctx.syncState.syncedGen, 0);
  assert.equal(ctx.syncState.syncedEditGen, 0);
});

test("共有リンクのバナーと貼り付け欄は警告で残り、もう一度2回押すと切り替わる", async () => {
  for (const fromLink of [true, false]) {
    const { ctx, requests } = legacySwitchSandbox();
    const button = {
      dataset: {},
      addEventListener: (event, handler) => { button[event] = handler; },
    };
    const banner = ctx.elements.syncSwitchBanner;
    if (fromLink) {
      ctx.elements.syncSwitchAdoptButton = button;
      ctx.elements.syncSwitchWarning = { hidden: true };
      ctx.elements.syncSwitchKeepButton = { addEventListener() {} };
      ctx.showSyncSwitchConfirm(FOREIGN, LEGACY);
    } else {
      ctx.elements.syncJoinButton = button;
      ctx.elements.syncJoinInput = { value: FOREIGN };
      const start = html.indexOf('  elements.syncJoinButton?.addEventListener("click"');
      const end = html.indexOf("\n  // 入力を書き換えたら", start);
      assert.ok(start >= 0 && end > start);
      vm.runInContext(html.slice(start, end), ctx);
    }
    ctx.syncState.dirtyGen = 1;
    ctx.failPut = true;
    await button.click();
    assert.equal(button.dataset.armed, "1");
    await button.click();
    assert.deepEqual(gets(requests), []);
    assert.equal(ctx.statusMode, "error");
    if (fromLink) {
      assert.equal(banner.hidden, false);
      assert.equal(ctx.elements.syncSwitchWarning.hidden, false);
      assert.match(ctx.elements.syncSwitchWarning.textContent, /^まだ送れていない変更があります。/);
    }
    else assert.equal(ctx.elements.syncJoinInput.value, FOREIGN);
    await ctx.clock.advance(5000);
    await button.click();
    assert.deepEqual(gets(requests), []); // 警告のあとも、1回の誤タップでは切り替えない
    const switching = button.click();
    if (fromLink) assert.equal(ctx.elements.syncSwitchKeepButton.disabled, true, "待っている間に取り消しを押せる");
    await switching;
    if (fromLink) assert.equal(ctx.elements.syncSwitchKeepButton.disabled, false);
    assert.deepEqual(gets(requests), [FOREIGN]);
    if (fromLink) assert.equal(banner.hidden, true);
    else assert.equal(ctx.elements.syncJoinInput.value, "");
  }
});

test("V2から旧キーへの取得中は退役前に止め、再操作で退役を待つ間の変更も残す", async () => {
  for (const outcome of ["merge", "rollback", "fallback"]) {
    const { ctx, states } = legacySwitchSandbox("");
    const saveSucceeds = outcome !== "rollback";
    ctx.failPut = true;
    const credential = { roomId: ROOM };
    let active = credential;
    let claim = null;
    let loads = 0;
    let retirements = 0;
    let finishRetire;
    Object.assign(ctx, {
      getActiveV2Credential: () => active,
      hasV2NativeProvenance: () => true,
      setSyncBusy: (busy) => { ctx.syncState.busy = busy; },
      setV2Status() {},
      acquireIdentityClaim: async () => {
        assert.equal(claim, null);
        claim = "claim";
        return claim;
      },
      releaseIdentityClaim: (token) => {
        assert.equal(token, claim);
        claim = null;
      },
      loadForeignLegacyStateForNativeSwitch: async () => {
        loads += 1;
        if (loads === 1) ctx.syncState.persistEditGen += 1;
        return { state: states.get(FOREIGN), stateRev: 3 };
      },
      retireNativeV2Credential: async () => {
        retirements += 1;
        await new Promise((resolve) => { finishRetire = resolve; });
        active = null;
        return true;
      },
      snapshotState: () => {
        if (outcome === "fallback" && retirements) throw new Error("snapshot failed");
        return copy(ctx.appState);
      },
      persistAppStateChecked: async () => saveSucceeds,
      writeV2Credential: (previous) => { active = previous; },
      idb: { set: async () => true },
    });
    assert.equal(await ctx.switchNativeV2ToForeignLegacy(FOREIGN, ROOM), false);
    assert.equal(claim, null);
    assert.equal(ctx.syncState.busy, false);
    assert.equal(active, credential);
    assert.equal(retirements, 0);
    assert.equal(ctx.syncState.requestGen, 0);
    assert.deepEqual(ctx.appState.words.map(({ term }) => term), ["keep"]);
    assert.match(ctx.status, /^まだ送れていない変更があります。/);
    assert.equal(ctx.statusMode, "error");
    const switching = ctx.switchNativeV2ToForeignLegacy(FOREIGN, ROOM);
    await settle();
    ctx.appState.words.push({ term: "answered while retiring" });
    const genWhileRetiring = ctx.syncState.requestGen;
    finishRetire();
    assert.equal(await switching, saveSucceeds);
    assert.equal(claim, null);
    assert.equal(ctx.syncState.busy, false);
    assert.equal(retirements, 1);
    assert.equal(active, saveSucceeds ? null : credential);
    const keptWords = outcome === "fallback" ? ["keep"] : ["keep", "answered while retiring"];
    const offer = vm.runInContext("pendingSyncMergeOffer", ctx);
    assert.deepEqual(ctx.appState.words.map(({ term }) => term), saveSucceeds ? ["foreign"] : keptWords);
    if (saveSucceeds) {
      assert.deepEqual(offer.snapshot.words.map(({ term }) => term), keptWords);
      assert.equal(offer.wordCount, keptWords.length);
    }
    assert.ok(ctx.syncState.requestGen > genWhileRetiring, "退役を待つ間に始まった旧V2の取得を捨てる");
  }
});

for (const [name, args, result] of [
  ["adoptForeignSyncId", [FOREIGN], "pending"],
  ["switchNativeV2ToForeignLegacy", [FOREIGN, ROOM], false],
  ["issueNewSyncId", [], undefined],
  ["connectWordsnapSync", [], undefined],
]) {
  test(`別タブによる停止中の ${name} は、保存先を書き換えず再読み込みを案内する`, async () => {
    const { ctx, requests } = legacySwitchSandbox();
    vm.runInContext(`${extractFunction("issueNewSyncId")}\nsyncTargetHalted = true;`, ctx);
    ctx.localStorage.setItem(ctx.SYNC_ID_KEY, ROOM_B);
    const writes = [];
    const setItem = ctx.localStorage.setItem;
    ctx.localStorage.setItem = (key, value) => { writes.push([key, value]); setItem(key, value); };
    const url = ctx.window.location.href;
    ctx.elements.syncIdInput.value = FOREIGN;
    ctx.elements.syncSwitchWarning = { hidden: true };
    Object.assign(ctx, {
      generateSyncId: () => FOREIGN, updateSyncBadge() {},
      hasV2NativeProvenance: () => true,
      loadForeignLegacyStateForNativeSwitch: async () => { requests.push(["GET", FOREIGN]); throw new Error("offline"); },
    });
    if (name === "switchNativeV2ToForeignLegacy") ctx.getActiveV2Credential = () => ({ roomId: ROOM });

    assert.equal(await ctx[name](...args), result);
    assert.deepEqual(writes, []);
    assert.deepEqual(requests, []);
    assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), ROOM_B);
    assert.equal(ctx.window.location.href, url);
    assert.equal(ctx.syncState.adoptInFlight, null);
    assert.match(ctx.status, /同期先が別のタブで変わりました。このタブを再読み込みしてください。/);
    assert.equal(ctx.elements.syncSwitchWarning.hidden, false, "設定の外のバナーにも出す");
    assert.equal(ctx.elements.syncSwitchWarning.textContent, ctx.status);
  });
}

test("旧キーの切り替えが成功したら、端末を置き換え、合流を選ぶまでは送信しない", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  await ctx.adoptForeignSyncId(FOREIGN);
  assert.deepEqual(requests, [["GET", FOREIGN, undefined]]);
  assert.deepEqual(ctx.appState.words, [{ term: "foreign" }]);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), FOREIGN);
  assert.equal(ctx.elements.syncMergeBanner.hidden, false);
  const offer = vm.runInContext("pendingSyncMergeOffer", ctx);
  assert.equal(offer.forId, FOREIGN);
  assert.deepEqual(offer.snapshot.words, [{ term: "keep" }]);
});

test("元のキーの再接続にも失敗したら、元の版を保ち、切り替え先への再送予約を捨てる", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  ctx.syncState.rev = 17;
  ctx.failGet = (key) => {
    if (key === FOREIGN) ctx.scheduleSyncRetry(ctx.syncState.requestGen, FOREIGN, 1);
    return true;
  };
  await ctx.adoptForeignSyncId(FOREIGN);
  assert.equal(ctx.syncState.rev, 17);
  assert.equal(ctx.syncState.connected, false);
  assert.equal(ctx.clock.pending.size, 0);
  assert.deepEqual(requests, [["GET", FOREIGN, undefined], ["GET", LEGACY, undefined]]);
  assert.match(ctx.status, /通信が戻ったら再接続してください/);
});

test("初回採用に失敗したらそのキーで保留し、次の切り替えも失敗したときは未確認のキーへ自動接続しない", async () => {
  const { ctx, requests } = legacySwitchSandbox("");
  ctx.failGet = () => true;
  await ctx.adoptForeignSyncId(FOREIGN);
  assert.equal(ctx.syncState.id, FOREIGN);
  assert.equal(ctx.status, "offline");
  assert.equal(vm.runInContext("confusionIdentityPending", ctx), true);
  await ctx.adoptForeignSyncId(LEGACY);
  assert.equal(ctx.syncState.id, FOREIGN);
  assert.equal(vm.runInContext("confusionIdentityPending", ctx), true);
  assert.deepEqual(requests, [["GET", FOREIGN, undefined], ["GET", LEGACY, undefined]]);
});

test("新しい世代に移った後で切り替え先の GET が失敗しても、元のキーへ巻き戻さない", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  ctx.failGet = () => { ctx.bumpSyncRequestGen(); return true; };
  await ctx.adoptForeignSyncId(FOREIGN);
  assert.deepEqual(requests, [["GET", FOREIGN, undefined]]);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), FOREIGN);
  assert.equal(vm.runInContext("confusionIdentityPending", ctx), true);
});

test("GET を待つ間に別タブが同期先を変更したら、復元処理からその部屋へ送らない", async () => {
  for (const v2 of [true, false]) {
    const { ctx, requests } = legacySwitchSandbox();
    ctx.failGet = () => {
      if (v2) ctx.getActiveV2Credential = () => ({ roomId: ROOM });
      else ctx.localStorage.setItem(ctx.SYNC_ID_KEY, "another-legacy-key");
      return true;
    };
    await ctx.adoptForeignSyncId(FOREIGN);
    await ctx.pullWordsnapState();
    assert.deepEqual(requests, [["GET", FOREIGN, undefined]]);
    assert.equal(vm.runInContext("syncTargetHalted", ctx), true);
    if (!v2) assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), "another-legacy-key");
  }
});

test("元のキーを書き戻す容量が足りない場合も、保存領域から切り替え先を除き、URL を元に戻す", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  ctx.failGet = () => {
    ctx.localStorage.setItem = () => { throw new Error("quota"); };
    return true;
  };
  await ctx.adoptForeignSyncId(FOREIGN);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), null);
  assert.equal(ctx.window.location.searchParams.get("w"), LEGACY);
  assert.match(ctx.status, /個人リンクを保管してください/);
  assert.deepEqual(requests, [["GET", FOREIGN, undefined]]);
});

test("旧キーも残る V2 移行済み端末では、旧方式のキー切り替え・発行は何も変えずに断る", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  vm.runInContext(extractFunction("issueNewSyncId"), ctx);
  Object.assign(ctx, { generateSyncId: () => "new-key-0000000000000000000000", updateSyncBadge() {} });
  ctx.getActiveV2Credential = () => ({ roomId: ROOM });
  const url = ctx.window.location.href;
  const before = copy(ctx.syncState.id);
  ctx.elements.syncSwitchWarning = { hidden: true };
  let click;
  ctx.elements.syncSwitchAdoptButton = { hidden: false, addEventListener: (_, fn) => { click = fn; } };
  assert.equal(await ctx.adoptForeignSyncId(FOREIGN), "pending");
  await ctx.issueNewSyncId();
  ctx.showSyncSwitchConfirm(FOREIGN, LEGACY);
  assert.ok(click);
  assert.equal(ctx.elements.syncSwitchAdoptButton.hidden, true, "効かないボタンを出さない");
  assert.match(ctx.elements.syncSwitchWarning.textContent, /引き継ぎコードを使ってください/);
  assert.match(ctx.status, /引き継ぎコードを使ってください/);
  assert.deepEqual(requests, []);
  assert.equal(ctx.syncState.id, before);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), LEGACY);
  assert.equal(ctx.window.location.href, url);
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["keep"]);
});

test("切り替え先の GET を待つ間は同期を止め、失敗して戻ったあとも切り替え先のデータを元のキーへ送らない", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  ctx.failGet = () => false;
  const realFetch = ctx.fetch;
  let failForeign;
  ctx.fetch = (endpoint, options) => requests.length === 0
    ? new Promise((_, reject) => { requests.push(["GET", FOREIGN, undefined]); failForeign = () => reject(new Error("offline")); })
    : realFetch(endpoint, options);
  const adopting = ctx.adoptForeignSyncId(FOREIGN);
  await Promise.resolve();
  // 待ちの間の手動同期（バッジ）・送信・接続は、どれも通信しない。
  assert.equal(await ctx.pullWordsnapState(), false);
  await ctx.pushWordsnapState({ force: true });
  await ctx.connectWordsnapSync({ silent: true });
  assert.equal(requests.length, 1);
  failForeign();
  await adopting;
  assert.equal(ctx.syncState.adoptInFlight, null);
  assert.equal(ctx.syncState.id, LEGACY);
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["keep"]);
  assert.ok(requests.every(([method, key]) => method === "GET" || key === LEGACY));
});

test("待ちの途中でさらに別のキーへ切り替えて失敗したら、読み込めていない途中のキーではなく最初のキーへ戻る", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  const THIRD = "third-key-00000000000000000000";
  ctx.failGet = (key) => key !== LEGACY;
  const first = ctx.adoptForeignSyncId(FOREIGN);
  await ctx.adoptForeignSyncId(THIRD);
  await first;
  assert.equal(ctx.syncState.adoptInFlight, null);
  assert.equal(ctx.syncState.id, LEGACY);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), LEGACY);
  assert.ok(requests.every(([method]) => method === "GET"));
});

test("切り替えの読み込み中に新しいキーの発行が失敗したら、読み込めていないキーではなく切り替え前のキーへ戻る", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  const NEW = "new-key-0000000000000000000000";
  vm.runInContext(extractFunction("issueNewSyncId"), ctx);
  Object.assign(ctx, { generateSyncId: () => NEW, startSyncPolling() {}, updateSyncBadge() {} });
  const realFetch = ctx.fetch;
  // 切り替え先の GET は返らないまま。新しいキーへの PUT は失敗させる。
  ctx.fetch = (endpoint, options) => {
    if (options.method === "PUT") { requests.push(["PUT", NEW]); return Promise.reject(new Error("offline")); }
    if (!String(endpoint).includes(FOREIGN)) return realFetch(endpoint, options);
    requests.push(["GET", FOREIGN]);
    return requests.length === 1 ? new Promise(() => {}) : Promise.reject(new Error("offline"));
  };
  ctx.adoptForeignSyncId(FOREIGN);
  await Promise.resolve();
  await ctx.issueNewSyncId();
  assert.equal(ctx.syncState.adoptInFlight, null);
  assert.equal(ctx.syncState.id, LEGACY);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), LEGACY);
});

test("409 の応答を処理している間に同期先が切り替わったら、合流も再送もしない", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  ctx.fetch = async (endpoint, { method }) => {
    requests.push([method]);
    return { ok: false, status: 409, json: async () => ({ syncId: LEGACY, stateRev: 9, state: { ...copy(ctx.appState), words: [{ term: "other-device" }] } }) };
  };
  // AIキーの封筒を処理している間に、別の同期先へ切り替わった
  ctx.adoptAiSecretsFromState = async () => { ctx.bumpSyncRequestGen(); ctx.syncState.id = FOREIGN; };
  await ctx.pushWordsnapState({ force: true });
  assert.equal(requests.length, 1);
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["keep"]);
});

test("初回採用に失敗したあと新しいキーを発行できたら、手動同期でまた送れるようになる", async () => {
  const { ctx, states, requests } = legacySwitchSandbox("");
  const NEW = "new-key-0000000000000000000000";
  vm.runInContext(extractFunction("issueNewSyncId"), ctx);
  Object.assign(ctx, { generateSyncId: () => NEW, startSyncPolling() {}, updateSyncBadge() {} });
  ctx.failGet = (key) => key === FOREIGN;
  await ctx.adoptForeignSyncId(FOREIGN);
  assert.equal(vm.runInContext("confusionIdentityPending", ctx), true);
  await ctx.issueNewSyncId();
  ctx.appState.words[0].favorite = true;
  await ctx.pullWordsnapState();
  assert.deepEqual(requests.at(-1).slice(0, 2), ["PUT", NEW]);
  assert.equal(states.get(NEW).words[0].favorite, true);
});

test("過去の版の復元で送信に失敗したら未送信の印を残し、つながったら戻した内容を送る", async () => {
  const ctx = sandbox();
  ctx.syncRequest = async (method, body, opts) => (opts?.revision
    ? { stateRev: 3, state: { words: [{ term: "restored" }], decks: [], deletions: {}, trash: [] } }
    : { stateRev: ctx.server.rev });
  ctx.putErrors.push(service503());
  await ctx.restoreFromRevision(2);
  assert.equal(ctx.status, "この端末は戻しました。サーバーへは、つながったときに送ります。");
  assert.ok(ctx.syncState.dirtyGen > ctx.syncState.syncedGen, "未送信の印が残る");
  await ctx.pullWordsnapState({ silent: true });
  await ctx.clock.advance(20000);
  assert.deepEqual(ctx.server.state.words, [{ term: "restored" }]);
});

test("通信できないときは、ブラウザの英語文ではなく日本語で知らせる（再送は残す）", async () => {
  const { ctx } = legacySwitchSandbox();
  ctx.fetch = async () => { throw new TypeError("Failed to fetch"); };
  await ctx.pushWordsnapState({ force: true });
  assert.match(ctx.status, /^通信できませんでした。/);
  assert.doesNotMatch(ctx.status, /再送します/, "再送されない操作でも出る文なので約束しない");
  assert.equal(ctx.clock.pending.size, 1, "再送を予約する");
});

test("起動時の接続に失敗したあとの取得で、前回からの端末だけの単語を送り、表示を戻す", async () => {
  const ctx = sandbox();
  Object.assign(ctx.syncState, { connected: false, rev: 0 });
  Object.assign(ctx, { stateSignature: JSON.stringify, mergeAppStates: (a, b) => {
    const merged = copy(a);
    for (const w of b.words) if (!merged.words.some((m) => m.term === w.term)) merged.words.push(w);
    return merged;
  } });
  ctx.appState.words.push({ term: "local-only" });
  await ctx.pullWordsnapState({ silent: true });
  assert.deepEqual(ctx.server.state.words.map((w) => w.term), ["keep", "local-only"]);
  assert.equal(ctx.statusMode, "live");

  const same = sandbox();
  Object.assign(same.syncState, { connected: false, rev: 0 });
  Object.assign(same, { stateSignature: JSON.stringify, mergeAppStates: (a) => copy(a) });
  await same.pullWordsnapState({ silent: true });
  assert.equal(same.puts.length, 0);
  assert.equal(same.statusMode, "live", "同期済みなら「未同期」を消す");
});

const MARK = "wordsnap-sync-switching:v1";
// 読み込み直し後の起動（initWordsnapSync の冒頭と同じ呼び出し）
function reboot(ctx) {
  Object.assign(ctx, {
    hasLocalContent: (state) => state.words.length > 0,
    identityClaimBlocksDecision: () => false,
    generatePrivateKey: () => `ws_${"9".repeat(60)}`,
    removeSyncIdFromUrl() {},
  });
  ctx.recoverInterruptedSyncSwitch();
}

test("切り替え先の読み込み中に読み込み直すと、前のキーに戻して始める（前の単語を新しいキーへ混ぜない）", async () => {
  const { ctx } = legacySwitchSandbox();
  ctx.fetch = () => new Promise(() => {});
  ctx.adoptForeignSyncId(FOREIGN);
  await settle();
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), FOREIGN);
  reboot(ctx);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), LEGACY);
  assert.equal(ctx.localStorage.getItem(MARK), null);
});

test("前のキーが無い切り替えの途中で読み込み直すと、端末の単語は新しい専用キーに置く", async () => {
  const { ctx } = legacySwitchSandbox("");
  ctx.failGet = () => true;
  await ctx.adoptForeignSyncId(FOREIGN);
  await ctx.adoptForeignSyncId(LEGACY); // 読めないまま次へ進んでも、持ち主は引き継ぐ
  reboot(ctx);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), `ws_${"9".repeat(60)}`);
});

test("切り替えが終わる・元へ戻ると印は消え、壊れた印は切り替え先のキーを使わない", async () => {
  const done = legacySwitchSandbox().ctx;
  Object.assign(done, {
    STORAGE_KEY: "state", storageWriteGeneration: 0, idb: { set: async () => true }, showRuntimeStorageWarning() {},
    sanitizeDeletions: (value) => value, sanitizeTrash: (value) => value, compactStateForStorage: (value) => value,
  });
  vm.runInContext(extractFunction("persistAppState"), done);
  await done.adoptForeignSyncId(FOREIGN);
  assert.equal(done.localStorage.getItem(MARK), null);

  const back = legacySwitchSandbox().ctx;
  back.failGet = (key) => key === FOREIGN;
  await back.adoptForeignSyncId(FOREIGN);
  assert.equal(back.localStorage.getItem(MARK), null);

  const broken = legacySwitchSandbox().ctx;
  broken.localStorage.setItem(MARK, "{");
  reboot(broken);
  assert.equal(broken.localStorage.getItem(broken.SYNC_ID_KEY), `ws_${"9".repeat(60)}`);
});

test("切り替え先の内容を保存できないうちは印を残す", async () => {
  const { ctx } = legacySwitchSandbox();
  ctx.persistAppState = () => {};
  await ctx.adoptForeignSyncId(FOREIGN);
  assert.equal(JSON.parse(ctx.localStorage.getItem(MARK)).from, LEGACY);
});

test("同期先が別のタブで変わって止まったタブは、端末の保存へ書かない", async () => {
  const writes = [];
  const ctx = vm.createContext({
    syncTargetHalted: true, loadedSwitchTarget: "",
    localStorage: { setItem: (k) => writes.push(k) },
    idb: { set: async (k) => writes.push(k) },
  });
  vm.runInContext(["persistAppState", "persistAppStateCheckedOnce"].map(extractFunction).join("\n"), ctx);
  ctx.persistAppState();
  assert.equal(await ctx.persistAppStateCheckedOnce({}), false);
  assert.deepEqual(writes, []);
});

test("切り替え先の読み込み中に別のタブが起動してキーを戻したら、切り替え先の単語を端末に置かない", async () => {
  const { ctx } = legacySwitchSandbox();
  const reply = ctx.fetch;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  ctx.fetch = async (...args) => { await gate; return reply(...args); };
  let halted = 0;
  ctx.showSyncHaltDialog = () => { halted += 1; };
  const switching = ctx.adoptForeignSyncId(FOREIGN);
  await settle();
  reboot(ctx); // 別のタブの起動処理。このタブのメモリは切り替え先のまま
  release();
  assert.equal(await switching, "pending");
  assert.equal(halted, 1);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), LEGACY);
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["keep"]);
});

test("別のタブが個人キーを切り替えたら、storage イベントでも保存の直前でも止まって端末に書かない", async () => {
  for (const viaEvent of [true, false]) {
    const { ctx } = legacySwitchSandbox();
    const written = [];
    let listener;
    Object.assign(ctx, {
      STORAGE_KEY: "state", storageWriteGeneration: 0, idb: { set: async () => true }, showRuntimeStorageWarning() {},
      sanitizeDeletions: (v) => v, sanitizeTrash: (v) => v, compactStateForStorage: (v) => v,
    });
    ctx.window.addEventListener = (_, fn) => { listener = fn; };
    const start = html.indexOf('window.addEventListener("storage"');
    vm.runInContext([
      extractFunction("persistAppState"),
      extractFunction("persistAppStateCheckedOnce"),
      html.slice(start, html.indexOf("\n});", start) + 4),
    ].join("\n"), ctx);
    ctx.localStorage.setItem(ctx.SYNC_ID_KEY, FOREIGN);
    ctx.localStorage.setItem("state", "B の単語");
    if (viaEvent) listener({ key: ctx.SYNC_ID_KEY });
    ctx.persistAppState();
    assert.equal(await ctx.persistAppStateCheckedOnce({}), false);
    written.push(ctx.localStorage.getItem("state"));
    assert.deepEqual(written, ["B の単語"]);
    assert.equal(vm.runInContext("syncTargetHalted", ctx), true);
  }
});

test("新方式から個人リンクへの切り替えは、localStorage に書けた時点で印を消す（IndexedDB を待たない）", async () => {
  const writes = [];
  const marks = [];
  const ctx = vm.createContext({
    loadedSwitchTarget: "ws_f", STORAGE_KEY: "state", storageWriteGeneration: 0, appState: {},
    localStorage: { setItem: (k) => writes.push(k) },
    idb: { set: () => new Promise(() => {}) },
    window: { setTimeout: () => 0, clearTimeout() {} },
    sanitizeDeletions: (v) => v, sanitizeTrash: (v) => v, compactStateForStorage: (v) => v,
    clearSyncSwitchMark: (target) => marks.push(target),
  });
  vm.runInContext(extractFunction("persistAppStateCheckedOnce"), ctx);
  ctx.persistAppStateCheckedOnce({ sync: false });
  assert.deepEqual(marks, ["ws_f"]);
  assert.match(extractFunction("switchNativeV2ToForeignLegacy"), /loadedSwitchTarget = foreignId;\s+const persisted/);
});

test("一覧を作り直しても、入力途中の訳と焦点は残る", () => {
  const calls = [];
  const input = (value, defaultValue) => ({
    value, defaultValue, selectionStart: 1, selectionEnd: 2,
    closest: (s) => (s === "form" ? { dataset: { meaningForm: "w1" } } : { hidden: false }),
    focus() { calls.push("focus"); },
    setSelectionRange: (a, b) => calls.push([a, b]),
  });
  let current = input("打ちかけ", "元の訳");
  const form = {
    querySelector: () => current,
    closest: () => ({ querySelector: () => ({ click: () => calls.push("open") }) }),
  };
  const ctx = vm.createContext({
    document: { activeElement: current },
    elements: { savedList: { querySelectorAll: () => [current], querySelector: () => form } },
  });
  vm.runInContext(["rememberMeaningDrafts", "restoreMeaningDrafts"].map(extractFunction).join("\n"), ctx);
  const drafts = ctx.rememberMeaningDrafts();
  current = input("届いた訳", "届いた訳");
  ctx.restoreMeaningDrafts(drafts);
  assert.equal(current.value, "打ちかけ");
  assert.deepEqual(calls, ["open", "focus", [1, 2]]);
  assert.match(extractFunction("renderSavedWords"), /restoreMeaningDrafts\(meaningDrafts\)/);
});

test("訳の変換中は一覧を作り直さず、終わったら（終わりが届かなくても）一度だけ描く", async () => {
  const clock = fakeClock();
  const listeners = {};
  const input = {};
  let draws = 0;
  const ctx = vm.createContext({
    window: { setTimeout: clock.setTimeout },
    document: { activeElement: input, addEventListener: (type, fn) => { listeners[type] = fn; } },
    elements: { savedList: { addEventListener: (type, fn) => { listeners[type] = fn; } } },
    appState: { words: [{}] }, wordSearchQuery: "", wordSortMode: "added", favoritesOnly: false, libraryCefrLevel: "all",
    savedListSignature: "", savedListVisibleCount: 0, savedListWindowStart: 0, SAVED_LIST_PAGE_SIZE: 100,
    activeStepId: "library", dirtyPanels: new Set(),
    invalidateLibraryMetadataWork() {}, renderSelection() {}, renderTrash() {},
    visibleSavedWords: () => { draws += 1; return []; },
  });
  const from = html.indexOf("\n// 訳の変換が終わった");
  vm.runInContext([
    "let composingMeaningInput = null;",
    ...["renderSavedWords", "renderDirtyActivePanel", "renderStepPanel"].map(extractFunction),
    from < 0 ? "" : html.slice(from, html.indexOf("\n\n", from)),
  ].join("\n"), ctx);
  const start = () => { ctx.document.activeElement = input; listeners.compositionstart?.({ target: input }); };
  const expectDrawnOnce = async (message) => { await clock.advance(1000); assert.equal(draws, 1, message); draws = 0; };

  for (const end of ["compositionend", "focusout", "visibilitychange"]) {
    start();
    ctx.renderSavedWords();
    ctx.renderSavedWords();
    await clock.advance(5000);
    assert.equal(draws, 0, "変換中は作り直さない");
    listeners[end]({ target: input });
    await expectDrawnOnce(end);
  }

  // 確定してすぐ次の変換を始めたら、その変換が終わるまで待つ
  start();
  ctx.renderSavedWords();
  listeners.compositionend();
  start();
  await clock.advance(1000);
  assert.equal(draws, 0);
  listeners.compositionend();
  await expectDrawnOnce("続けた変換の後");

  // 欄が焦点を失っていれば、終わりの知らせが何も無くても描く
  start();
  ctx.document.activeElement = {};
  ctx.renderSavedWords();
  await expectDrawnOnce("焦点なし");

  // 別の画面にいる間は描かず、戻ったときに描く
  start();
  ctx.renderSavedWords();
  ctx.activeStepId = "candidates";
  listeners.focusout();
  await clock.advance(1000);
  assert.equal(draws, 0);
  ctx.activeStepId = "library";
  ctx.renderDirtyActivePanel();
  await expectDrawnOnce("画面に戻ったとき");
  assert.match(extractFunction("saveWordMeaning"), /composingMeaningInput = null;[\s\S]*saveState\(\);/, "保存の描画は止めない");
});

// 同期先は無いが、ゴミ箱に単語がある端末で B に参加し、最初の GET が失敗した直後
const confirmSwitch = (ctx) => vm.runInContext("confusionIdentityPending = false", ctx);

async function failedJoin(words = []) {
  const box = legacySwitchSandbox("");
  const { ctx } = box;
  ctx.appState.words = words;
  ctx.appState.trash = [{ id: "t" }];
  Object.assign(ctx, {
    STORAGE_KEY: "state", storageWriteGeneration: 0, idb: { set: async () => !ctx.saveFails }, showRuntimeStorageWarning() {},
    sanitizeDeletions: (v) => v, sanitizeTrash: (v) => v, compactStateForStorage: (v) => v,
    remoteStatePromotionDone: true, pruneSelection() {}, scopedWords: () => ctx.appState.words, renderV2RecoveryNotice() {},
  });
  const { setItem } = ctx.localStorage;
  ctx.localStorage.setItem = (k, v) => {
    if (ctx.saveFails && k === "state") throw new Error("quota");
    setItem(k, v);
  };
  vm.runInContext(["persistAppState", "applyMergedRemoteState", "recordVerifiedSync"].map(extractFunction).join("\n"), ctx);
  ctx.failGet = () => true;
  await ctx.adoptForeignSyncId(FOREIGN);
  ctx.failGet = null;
  assert.ok(ctx.localStorage.getItem(MARK));
  return box;
}

test("参加の最初の取得に失敗しても、後の同期で内容を保存できたら、読み込み直しても参加先から外れない", async () => {
  for (const how of ["pullWordsnapState", "connectWordsnapSync"]) {
    for (const words of [[], [{ term: "foreign" }]]) { // 取り込んで変わる場合と、変化が無い場合
      const { ctx } = await failedJoin(words);
      confirmSwitch(ctx);
      await ctx[how]();
      await settle();
      assert.equal(ctx.localStorage.getItem(MARK), null, how);
      assert.deepEqual(JSON.parse(ctx.localStorage.getItem("state")).words, [{ term: "foreign" }]);
      reboot(ctx);
      assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), FOREIGN);
    }
  }
});

test("何も無い端末で参加の最初の取得に失敗し、単語を足してから読み込み直しても、参加先から外れない", async () => {
  const { ctx } = legacySwitchSandbox("");
  ctx.appState.words = [];
  ctx.failGet = () => true;
  await ctx.adoptForeignSyncId(FOREIGN);
  assert.equal(ctx.localStorage.getItem(MARK), null, "混ざるものが無いので印を残さない");
  ctx.appState.words = [{ term: "added-after-join" }];
  reboot(ctx);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), FOREIGN);
});

test("後の同期の内容を端末に保存できないうちは印を残し、保存できた同期で消す", async () => {
  const { ctx } = await failedJoin();
  confirmSwitch(ctx);
  ctx.saveFails = true;
  await ctx.pullWordsnapState();
  await ctx.pullWordsnapState(); // 2回目はメモリの内容に変化が無い
  await settle();
  assert.ok(ctx.localStorage.getItem(MARK));
  ctx.saveFails = false;
  await ctx.pullWordsnapState();
  await settle();
  assert.equal(ctx.localStorage.getItem(MARK), null);
});

test("別の部屋（引き継ぎコード）の内容を合流しても、参加先の印は消さない", async () => {
  const { ctx } = await failedJoin();
  ctx.applyMergedRemoteState({ words: [{ term: "other-room" }] }, { sync: false });
  await settle();
  assert.ok(ctx.localStorage.getItem(MARK));
});

for (const viaEvent of [true, false]) {
  test(`新しいキーの送信を待つ間に別のタブが同期先を変えたら、元のキーを書き戻さない（${viaEvent ? "storage イベントあり" : "イベント前"}）`, async () => {
    const { ctx, requests } = legacySwitchSandbox();
    vm.runInContext(extractFunction("issueNewSyncId"), ctx);
    Object.assign(ctx, { generateSyncId: () => "new-key-0000000000000000000000", updateSyncBadge() {} });
    let polls = 0;
    ctx.startSyncPolling = () => { polls += 1; };
    ctx.fetch = async (_, { method }) => {
      requests.push([method]);
      ctx.localStorage.setItem(ctx.SYNC_ID_KEY, FOREIGN);
      if (viaEvent) ctx.haltSyncForForeignTarget();
      throw new Error("offline");
    };
    await ctx.issueNewSyncId();
    assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), FOREIGN);
    assert.deepEqual(requests, [["PUT"]], "元のキーへつなぎ直さない");
    assert.equal(polls, 0);
    assert.match(ctx.status, /同期先が別のタブで変わりました/);
  });
}

test("新しいキーの送信を待つ間にこのタブで別のキーへ切り替えたら、発行の後始末で巻き戻さない", async () => {
  const { ctx } = legacySwitchSandbox();
  vm.runInContext(extractFunction("issueNewSyncId"), ctx);
  Object.assign(ctx, { generateSyncId: () => "new-key-0000000000000000000000", updateSyncBadge() {} });
  ctx.pushWordsnapState = async () => {
    ctx.bumpSyncRequestGen();
    ctx.syncState.id = FOREIGN;
    ctx.syncState.connected = false;
    ctx.localStorage.setItem(ctx.SYNC_ID_KEY, FOREIGN);
  };
  await ctx.issueNewSyncId();
  assert.equal(ctx.syncState.id, FOREIGN);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), FOREIGN);
});

for (const v2 of [false, true]) {
  test(`新方式から個人リンクへの切り替えの保存を待つ間に、別のタブが${v2 ? "引き継ぎコード" : "個人キー"}を変えたら元へ戻さない`, async () => {
    const { ctx } = legacySwitchSandbox("");
    let active = { roomId: ROOM };
    const written = [];
    Object.assign(ctx, {
      getActiveV2Credential: () => active, hasV2NativeProvenance: () => true, setV2Status() {},
      acquireIdentityClaim: async () => "claim", releaseIdentityClaim() {},
      loadForeignLegacyStateForNativeSwitch: async () => ({ state: { words: [], decks: [] }, stateRev: 3 }),
      retireNativeV2Credential: async () => { active = null; return true; },
      writeV2Credential: (credential) => written.push(credential),
      persistAppStateChecked: async () => {
        if (v2) active = { roomId: ROOM_B };
        else ctx.localStorage.setItem(ctx.SYNC_ID_KEY, "another-legacy-key");
        return false;
      },
      idb: { set: async () => true },
    });
    assert.equal(await ctx.switchNativeV2ToForeignLegacy(FOREIGN, ROOM), false);
    assert.deepEqual(written, []);
    assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), v2 ? FOREIGN : "another-legacy-key");
    assert.equal(vm.runInContext("syncTargetHalted", ctx), true);
  });
}

test("新方式の資格情報を外すのを待つ間に別のタブが別の部屋へ切り替えたら、その資格情報を消さず、控えも戻す", async () => {
  const { ctx } = legacySwitchSandbox("");
  let active = { roomId: ROOM };
  const removed = [];
  const backups = [];
  const { removeItem } = ctx.localStorage;
  ctx.localStorage.removeItem = (k) => { removed.push(k); removeItem(k); };
  Object.assign(ctx, {
    getActiveV2Credential: () => active, hasV2NativeProvenance: () => true, setV2Status() {},
    syncRequestRoute: () => ({ isV2: true, isV2Native: true, roomId: active.roomId, expectedSyncId: active.roomId, legacyId: "" }),
    acquireIdentityClaim: async () => "claim", releaseIdentityClaim() {},
    loadForeignLegacyStateForNativeSwitch: async () => ({ state: { words: [], decks: [] }, stateRev: 3 }),
    readV2Credential: () => active, backupActiveV2Credential: (credential) => backups.push(credential.roomId),
    idb: { delete: async () => { active = { roomId: ROOM_B }; return true; }, get: async () => null, set: async (_, v) => backups.push(v) },
  });
  vm.runInContext(extractFunction("retireNativeV2Credential"), ctx);
  assert.equal(await ctx.switchNativeV2ToForeignLegacy(FOREIGN, ROOM), false);
  assert.equal(removed.includes(ctx.SYNC_V2_CREDENTIAL_KEY), false);
  assert.deepEqual(backups, [ROOM_B]);
  assert.equal(vm.runInContext("syncTargetHalted", ctx), true);
});

test("端末に保存できないまま送信だけ成功しても切り替えの印を残し、保存できた送信で消す", async () => {
  const { ctx, requests } = await failedJoin([{ term: "foreign" }]);
  confirmSwitch(ctx);
  requests.length = 0;
  ctx.saveFails = true;
  await ctx.pushWordsnapState({ force: true });
  await ctx.clock.advance(60000);
  assert.ok(ctx.localStorage.getItem(MARK));
  assert.equal(requests.length, 1, "保存の確認から送信を予約しない");
  ctx.saveFails = false;
  await ctx.pushWordsnapState({ force: true });
  await ctx.clock.advance(60000);
  assert.equal(ctx.localStorage.getItem(MARK), null);
  assert.deepEqual(JSON.parse(ctx.localStorage.getItem("state")).words, [{ term: "foreign" }]);
  assert.equal(requests.length, 2);
});

test("古い版として保存を断られ続けても、端末の変更は残り、再送は数回で止まる", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  ctx.appState.words.push({ term: "only-here" });
  const reply = ctx.fetch;
  ctx.fetch = async (endpoint, options) => {
    if (options.method !== "PUT") return reply(endpoint, options);
    requests.push(["PUT"]);
    return { ok: false, status: 409, json: async () => ({
      error: "アプリが古いため保存できません。", code: "downgrade_conflict", syncId: LEGACY, stateRev: 9,
      state: { words: [{ term: "keep" }], decks: [], deckDeletions: {} },
    }) };
  };
  ctx.scheduleSyncPush();
  await ctx.clock.advance(600000);
  assert.equal(requests.length, 6);
  assert.equal(ctx.clock.pending.size, 0);
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["keep", "only-here"]);
  assert.match(ctx.status, /アプリが古いため/);
});

// 変換中の訳の欄が 1 つある一覧。描き直しは本物の renderSavedWords が決める（描くと欄は作り直される）
function composingMeaningSandbox(id) {
  const box = legacySwitchSandbox(id);
  const { ctx } = box;
  const input = {
    value: "打ちかけ", defaultValue: "元の訳",
    closest: (s) => (s === "form" ? { dataset: { meaningForm: "w1" } } : { hidden: false }),
  };
  ctx.inputs = [input];
  ctx.document.activeElement = input;
  ctx.elements.savedList = {
    set innerHTML(_) { ctx.inputs = []; }, set textContent(_) { ctx.inputs = []; },
    querySelectorAll: () => ctx.inputs, contains: (el) => ctx.inputs.includes(el), setAttribute() {},
    focus() { ctx.document.activeElement = this; },
  };
  Object.assign(ctx, {
    wordSearchQuery: "", wordSortMode: "added", favoritesOnly: false, libraryCefrLevel: "all",
    savedListSignature: "", savedListVisibleCount: 0, savedListWindowStart: 0, SAVED_LIST_PAGE_SIZE: 100, dirtyPanels: new Set(),
    invalidateLibraryMetadataWork() {}, renderSelection() {}, visibleSavedWords: () => [],
    generateSyncId: () => "new-key-0000000000000000000000", updateSyncBadge() {},
    renderAll: () => ctx.renderSavedWords(),
  });
  vm.runInContext([
    "let composingMeaningInput = document.activeElement; const SAVED_ROW_FOCUS_ATTRS = [];",
    ...["renderSavedWords", "rememberMeaningDrafts", "rememberSavedListFocus", "restoreSavedListFocus", "clearSavedList", "issueNewSyncId"].map(extractFunction),
  ].join("\n"), ctx);
  return box;
}

test("訳の変換中でも、別の同期先の内容に入れ替わったら、前の部屋の入力欄を残さない（保存を待つ間も）", async () => {
  const adopt = composingMeaningSandbox();
  await adopt.ctx.adoptForeignSyncId(FOREIGN);
  assert.deepEqual(adopt.ctx.appState.words, [{ term: "foreign" }]);
  assert.equal(adopt.ctx.inputs.length, 0);
  assert.equal(adopt.ctx.document.activeElement, adopt.ctx.elements.savedList, "焦点は一覧に残す");

  const { ctx } = composingMeaningSandbox("");
  let active = { roomId: ROOM };
  let leftWhileSaving;
  Object.assign(ctx, {
    getActiveV2Credential: () => active, hasV2NativeProvenance: () => true, setV2Status() {},
    acquireIdentityClaim: async () => "claim", releaseIdentityClaim() {},
    loadForeignLegacyStateForNativeSwitch: async () => ({ state: { words: [{ term: "foreign" }], decks: [] }, stateRev: 3 }),
    retireNativeV2Credential: async () => { active = null; return true; },
    persistAppStateChecked: async () => { leftWhileSaving = ctx.inputs.length; return true; },
  });
  assert.equal(await ctx.switchNativeV2ToForeignLegacy(FOREIGN, ROOM), true);
  assert.equal(leftWhileSaving, 0);
  assert.equal(ctx.inputs.length, 0);
});

test("切り替え先を読み込めずに元へ戻ったとき・同じ内容のまま新しいキーを発行したときは、入力途中の訳を残す", async () => {
  const failed = composingMeaningSandbox();
  failed.ctx.failGet = (key) => key === FOREIGN;
  await failed.ctx.adoptForeignSyncId(FOREIGN);
  assert.equal(failed.ctx.rememberMeaningDrafts()[0]?.value, "打ちかけ");

  const { ctx } = composingMeaningSandbox();
  await ctx.issueNewSyncId();
  assert.equal(ctx.syncRequestRoute().expectedSyncId, "new-key-0000000000000000000000");
  ctx.renderAll();
  assert.equal(ctx.inputs.length, 1, "変換中の欄は作り直さない");
  assert.equal(ctx.rememberMeaningDrafts()[0]?.value, "打ちかけ", "変換の後の描き直しにも持ち越す");
});

test("別の部屋の内容に入れ替える所は、すべて入れ替えの直前に一覧の入力欄を捨てる", () => {
  for (const [name, replace] of [
    ["adoptV2Room", "appState = normalizeState(adopted.state"],
    ["adoptForeignSyncId", "appState = normalizeState(remote.state"],
    ["switchNativeV2ToForeignLegacy", "appState = normalizeState(remote.state"],
    ["restoreImportedV2Room", "appState = merged;"],
    ["performUndoOnce", "appState = restored;"],
    // 保存に失敗して元の部屋へ戻すとき
    ["performUndoOnce", "appState = before;"],
    ["restoreNativeV2AfterFailedLegacySwitch", "appState = normalizeState(previousSnapshot"],
    // 切り替え先を読み込めなかった後は、画面の語がまだ前の部屋のもの
    ["forcePullReplace", "appState = normalizeState(remote.state"],
  ]) {
    const source = extractFunction(name);
    const before = source.slice(0, source.indexOf(replace)).trimEnd().split("\n").at(-1);
    assert.match(before, /^\s*(if \((switching|replaced|confusionIdentityPending)\) )?clearSavedList\(\);/, name);
  }
});

test("もう残っていない版を戻そうとしたら、日本語で知らせる", async () => {
  const ctx = sandbox();
  ctx.syncRequest = async () => {
    throw Object.assign(new Error("revision not found"), { status: 404, data: { code: "no_such_revision" } });
  };
  await ctx.restoreFromRevision(2);
  assert.equal(ctx.status, "この版はもう残っていません。履歴を読み込み直してください。");
});

test("他の端末の変更を取り込んで受信内容と同じになったら送り返さない（選択中の単語帳の違いは数えない）", async () => {
  const ctx = sandbox();
  ctx.appState.activeDeckId = "d1";
  ctx.server.rev += 1;
  ctx.server.state.words.push({ term: "remote" });
  assert.equal(await ctx.pullWordsnapState({ silent: true }), true);
  await ctx.clock.advance(10000);
  assert.equal(ctx.puts.length, 0);
});

test("取り込みのとき、手元の未送信の単語・解答・削除・単語帳・APIキーが1つでもあれば送る", async () => {
  for (const [name, change] of [
    ["単語", (c) => c.appState.words.push({ term: "local" })],
    ["解答", (c) => { c.appState.words[0].stats = { correct: 1 }; }],
    ["削除", (c) => { c.appState.deletions[TOMBSTONE] = 1; }],
    ["単語帳の削除", (c) => { c.appState.deckDeletions = { d9: 1 }; }],
    ["単語帳", (c) => c.appState.decks.push({ id: "d9" })],
    ["APIキー", (c) => { c.syncState.aiSecretDirtyGen = 1; }],
  ]) {
    const ctx = sandbox();
    change(ctx);
    ctx.server.rev += 1;
    ctx.server.state.words.push({ term: "remote" });
    await ctx.pullWordsnapState({ silent: true });
    assert.equal(ctx.puts.length, 1, name);
  }
});

function issueSandbox(name) {
  const ctx = sandbox();
  Object.assign(ctx, {
    requests: [],
    LEARNING_SCHEMA_VERSION: 1,
    getActiveV2Credential: () => null,
    setV2Status: () => {}, setV2Busy: () => {}, trackUsage: () => {},
    pendingV2Credential: () => ({ roomId: ROOM, secret: "s" }),
    writeV2Credential: (c) => c,
    v2SyncEndpoint: () => "/v2?x=1",
    legacySyncEndpoint: () => "/legacy?x=1",
    syncRequestRoute: () => ({ expectedSyncId: ROOM, legacyId: LEGACY }),
    readJsonResponse: async (r) => r.data,
    validSyncPutResponse: () => true,
    buildSyncPayloadState: () => copy(ctx.appState),
    syncShouldCompress: () => false,
    gzipJsonToBase64: async () => "GZ",
    v2Fetch: async (url, options) => {
      ctx.requests.push(JSON.parse(options.body));
      return { status: 200, data: { ok: true, syncId: ROOM, stateRev: ctx.server.rev, updatedAt: 1 } };
    },
    activateV2Credential: (credential, rev) => {
      ctx.bumpSyncRequestGen();
      ctx.syncState.rev = rev;
      ctx.syncState.connected = true;
    },
  });
  ctx.syncTargetChangedElsewhere = () => false;
  vm.runInContext([name, "stopV2SetupIfTargetMoved", "syncSendGuardHolds"].map(extractFunction).join("\n"), ctx);
  return ctx;
}

test("発行は圧縮できる環境では圧縮して送る", async () => {
  const ctx = issueSandbox("createV2Room");
  ctx.syncShouldCompress = () => true;
  await ctx.createV2Room();
  assert.equal(ctx.requests[0].stateGz, "GZ");
  assert.equal(ctx.requests[0].format, "gzip-base64");
  assert.equal("state" in ctx.requests[0], false);

  const fallback = issueSandbox("createV2Room");
  fallback.syncShouldCompress = () => true;
  fallback.gzipJsonToBase64 = async () => { throw new Error("no gzip"); };
  await fallback.createV2Room();
  assert.equal(fallback.requests[0].state.words.length, 1);
});

test("発行・新方式への移行で送信予約が消えても、成功したら送る", async () => {
  for (const name of ["createV2Room", "upgradeToV2"]) {
    const ctx = issueSandbox(name);
    ctx.scheduleSyncPush();
    await ctx[name]();
    await ctx.clock.advance(10000);
    assert.equal(ctx.puts.length, 1, name);
  }
});

test("移行の直後の送信は、まだ読んでいない他の端末の変更を上書きしない", async () => {
  const ctx = issueSandbox("upgradeToV2");
  ctx.server.rev += 1;
  ctx.server.state.words.push({ term: "remote" });
  await ctx.upgradeToV2();
  await ctx.clock.advance(10000);
  assert.deepEqual(ctx.server.state.words.map(({ term }) => term), ["keep", "remote"]);
});

test("受信内容に封筒が無く手元にあるなら、単語が同じでも送る", async () => {
  const ctx = sandbox();
  ctx.aiSecretEnvelopeForPayload = () => ({ updatedAt: 1 });
  ctx.server.rev += 1;
  await ctx.pullWordsnapState({ silent: true });
  assert.equal(ctx.puts.length, 1);
});

test("発行の押し直しで前からある部屋につながったら、読んでいない他の端末の変更を上書きせず、合流してから送る", async () => {
  const ctx = issueSandbox("createV2Room");
  const verified = [];
  ctx.recordVerifiedSync = (id, count) => verified.push(count);
  ctx.v2Fetch = async () => ({ status: 200, data: { ok: true, syncId: ROOM, stateRev: ctx.server.rev } });
  ctx.server.rev += 1;
  ctx.server.state.words.push({ term: "remote" });
  ctx.appState.words.push({ term: "local" });
  await ctx.createV2Room();
  assert.deepEqual(verified, [], "読む前に保存済みと記録しない");
  await ctx.clock.advance(10000);
  assert.deepEqual(ctx.server.state.words.map(({ term }) => term), ["keep", "local", "remote"]);
  assert.deepEqual(verified, [3]);
});

test("新しく作った部屋への発行は、合流のやり直しなしで1回だけ送る", async () => {
  const ctx = issueSandbox("createV2Room");
  await ctx.createV2Room();
  await ctx.clock.advance(10000);
  assert.equal(ctx.puts.length, 1);
  assert.equal(ctx.merges.length, 0);
});

// 個人キーで同期中の端末で、新方式の操作と個人キーの切り替えを重ねる
function v2DuringSwitchSandbox() {
  const box = legacySwitchSandbox();
  const { ctx } = box;
  const said = [];
  const sent = [];
  let stored = null;
  let release = () => {};
  Object.assign(ctx, {
    setV2Status: (message) => said.push(message), setV2Busy() {}, trackUsage() {},
    getActiveV2Credential: () => (stored?.status === "active" ? stored : null),
    pendingV2Credential: () => stored || { status: "pending", roomId: ROOM, secret: "s" },
    writeV2Credential: (credential) => (stored = credential),
    activateV2Credential: (credential, rev) => {
      stored = { ...credential, status: "active" };
      ctx.bumpSyncRequestGen();
      Object.assign(ctx.syncState, { rev, connected: true });
    },
    v2Fetch: async (url) => {
      sent.push(url);
      if (ctx.holdV2) await new Promise((resolve) => { release = resolve; });
      return { status: 200, json: async () => ({ ok: true, syncId: ROOM, stateRev: 3 }) };
    },
  });
  vm.runInContext(["upgradeToV2", "createV2Room", "stopV2SetupIfTargetMoved", "readJsonResponse"].map(extractFunction).join("\n"), ctx);
  return { ...box, said, sent, release: () => release(), credential: () => stored };
}

for (const name of ["upgradeToV2", "createV2Room"]) {
  test(`${name}: 同期先の切り替え中は始めず、待つ間に切り替わっても有効にも送信もしない`, async () => {
    // 切り替え先を読み込んでいる間に押す
    const during = v2DuringSwitchSandbox();
    during.ctx.fetch = () => new Promise(() => {});
    during.ctx.adoptForeignSyncId(FOREIGN);
    await settle();
    assert.ok(during.ctx.syncState.adoptInFlight);
    await during.ctx[name]();
    assert.deepEqual(during.sent, []);
    assert.equal(during.credential(), null);
    assert.ok(during.ctx.syncState.adoptInFlight, "切り替えは続ける");
    assert.match(during.said.at(-1), /中止しました/);

    // 応答を待つ間に切り替わる
    const { ctx, requests, said, release, credential, states } = v2DuringSwitchSandbox();
    ctx.holdV2 = true;
    const running = ctx[name]();
    await settle();
    await ctx.adoptForeignSyncId(FOREIGN);
    release();
    await running;
    await ctx.clock.advance(20000);
    assert.equal(credential().status, "pending", "押し直せるよう資格情報は残す");
    assert.match(said.at(-1), /中止しました/);
    assert.ok(requests.every(([method]) => method === "GET"));
    assert.deepEqual(states.get(FOREIGN).words, [{ term: "foreign" }]);
  });
}

test("切り替えに失敗して元のキーへ戻ったら、新方式への移行は同じ資格情報で押し直して続けられる", async () => {
  const { ctx, release, credential } = v2DuringSwitchSandbox();
  ctx.failGet = (key) => key === FOREIGN;
  ctx.holdV2 = true;
  const running = ctx.upgradeToV2();
  await settle();
  await ctx.adoptForeignSyncId(FOREIGN);
  release();
  await running;
  assert.equal(ctx.syncState.id, LEGACY);
  const pending = credential();
  assert.equal(pending.status, "pending");
  ctx.holdV2 = false;
  await ctx.upgradeToV2();
  assert.equal(credential().status, "active");
  assert.equal(credential().roomId, pending.roomId);
});

test("移行済みの端末の起動時の接続でも、部屋に無いAPIキーの封筒を送る", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  ctx.aiSecretEnvelopeForPayload = () => ({ updatedAt: 1 });
  await ctx.connectWordsnapSync({ silent: true });
  assert.deepEqual(requests.map(([method]) => method), ["GET", "PUT"]);
});

test("移行の途中で残った資格情報は、移行の押し直しだけで使い、発行では使わない（元の部屋へ別のキーの単語を送らない）", () => {
  let stored = null;
  const ctx = vm.createContext({
    readV2Credential: () => stored,
    generateV2Credential: (secret, origin) => ({ status: "pending", roomId: "new", origin }),
  });
  vm.runInContext(extractFunction("pendingV2Credential"), ctx);
  stored = { status: "pending", roomId: "old", origin: "upgrade" };
  assert.equal(ctx.pendingV2Credential("upgrade").roomId, "old");
  assert.equal(ctx.pendingV2Credential("create").roomId, "new");
  stored = { status: "pending", roomId: "old", origin: "create" };
  assert.equal(ctx.pendingV2Credential("create").roomId, "old");
});

// ---- 切り替え先を読み込めなかった後（確認待ち）は、本人が選んだ操作のほかでは混ぜない・送らない・印を消さない

const NEW_KEY = "new-key-0000000000000000000000";
const pendingFlag = (ctx) => vm.runInContext("confusionIdentityPending", ctx);

// 前のキーが無く端末に単語がある状態で、切り替え先の取得に失敗する（＝確認待ち）
async function unconfirmed({ words = [{ term: "mine" }] } = {}) {
  const box = legacySwitchSandbox("");
  const { ctx } = box;
  ctx.appState.words = words;
  Object.assign(ctx, {
    STORAGE_KEY: "state", storageWriteGeneration: 0, idb: { set: async () => !ctx.saveFails }, showRuntimeStorageWarning() {},
    compactStateForStorage: (v) => v, renderV2RecoveryNotice() {}, updateSyncBadge() {}, generateSyncId: () => NEW_KEY,
    polls: 0, startSyncPolling: () => { ctx.polls += 1; }, readV2Credential: () => null,
  });
  const { setItem } = ctx.localStorage;
  ctx.localStorage.setItem = (k, v) => {
    if (ctx.saveFails && k === "state") throw new Error("quota");
    setItem(k, v);
  };
  vm.runInContext(["persistAppState", "recordVerifiedSync", "issueNewSyncId"].map(extractFunction).join("\n"), ctx);
  ctx.failGet = () => true;
  await ctx.adoptForeignSyncId(FOREIGN);
  ctx.failGet = null;
  box.requests.length = 0;
  return box;
}

async function editAndWait(ctx) {
  ctx.appState.words.push({ term: "edited" });
  ctx.scheduleSyncPush();
  await ctx.clock.advance(20000);
}

test("確認待ちでは、手動同期・編集・接続・送信のどれでも混ぜず送らず、読み込み直すと専用キーに戻る", async () => {
  const { ctx, states, requests } = await unconfirmed();
  assert.equal(pendingFlag(ctx), true);
  await ctx.pullWordsnapState();
  await ctx.connectWordsnapSync({ silent: true });
  await ctx.pushWordsnapState({ force: true });
  await editAndWait(ctx);
  assert.deepEqual(requests, []);
  assert.deepEqual(states.get(FOREIGN).words.map((w) => w.term), ["foreign"]);
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["mine", "edited"]);
  assert.ok(ctx.localStorage.getItem(MARK));
  reboot(ctx);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), `ws_${"9".repeat(60)}`);
});

test("確認待ちで新しいキーの発行に失敗しても、戻り先へ混ぜず送らない", async () => {
  const { ctx, states, requests } = await unconfirmed();
  ctx.failPut = true;
  await ctx.issueNewSyncId();
  ctx.failPut = false;
  await editAndWait(ctx);
  assert.deepEqual(requests.map(([method, key]) => [method, key]), [["PUT", NEW_KEY]]);
  assert.deepEqual(states.get(FOREIGN).words.map((w) => w.term), ["foreign"]);
  assert.equal(pendingFlag(ctx), true);
  assert.match(ctx.status, /中止して元のキーに戻しました。.*この端末の単語は送っていません/);
  assert.ok(ctx.localStorage.getItem(MARK));
});

test("切り替えの読み込み中の発行失敗で切り替え前のキーへ戻ったら、確認待ちも解けて同期する", async () => {
  const { ctx, requests } = legacySwitchSandbox();
  Object.assign(ctx, { generateSyncId: () => NEW_KEY, updateSyncBadge() {} });
  vm.runInContext(extractFunction("issueNewSyncId"), ctx);
  const realFetch = ctx.fetch;
  ctx.fetch = (endpoint, options) => {
    if (options.method === "PUT") return Promise.reject(new Error("offline"));
    return String(endpoint).includes(FOREIGN) ? new Promise(() => {}) : realFetch(endpoint, options);
  };
  ctx.adoptForeignSyncId(FOREIGN);
  await Promise.resolve();
  await ctx.issueNewSyncId();
  assert.equal(pendingFlag(ctx), false);
  assert.ok(requests.some(([method, key]) => method === "GET" && key === LEGACY));
});

for (const op of ["forcePushOverwrite", "forcePullReplace"]) {
  test(`確認待ちで ${op} が成功したら、印を消して定期取得を再開し、以後の編集を送る`, async () => {
    const { ctx, states, requests } = await unconfirmed();
    ctx.offerUndo = () => {};
    vm.runInContext(extractFunction("forcePullReplace"), ctx);
    await ctx[op]();
    assert.equal(pendingFlag(ctx), false);
    assert.equal(ctx.polls, 1);
    assert.equal(ctx.localStorage.getItem(MARK), null);
    requests.length = 0;
    await editAndWait(ctx);
    assert.deepEqual(requests.map(([method, key]) => [method, key]), [["PUT", FOREIGN]]);
    assert.ok(states.get(FOREIGN).words.some((w) => w.term === "edited"));
  });
}

test("確認待ちの過去の版の復元は始めない", async () => {
  const { ctx, requests } = await unconfirmed();
  await ctx.restoreFromRevision(1);
  assert.deepEqual(requests, []);
  assert.match(ctx.status, /この端末の単語は送っていません/);
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["mine"]);
});

function loadUndo(ctx) {
  Object.assign(ctx, {
    UNDO_STORAGE_KEY: "undo", UNDO_EPOCH_KEY: "epoch",
    undoSignature: (state) => JSON.stringify(state.words), setStatus: (m) => { ctx.undoStatus = m; }, setV2JoinUndoVisible() {},
    mergeTrashPurges: () => ({}), trashKeyForWord: (word) => word?.term,
  });
  vm.runInContext([
    "let undoSnapshot = null, undoAfterSignature = null, undoCreatedAt = 0, undoTarget = null, undoEpoch = null, undoPrevious;",
    "let undoInFlight = false, undoSuspended = false, undoClaimToken = null, awaitingFirstWord = false;",
    ...["nonNegativeNumber", "snapshotState", "readUndoEpoch", "currentUndoTarget", "offerUndo", "storeUndo", "clearUndo", "withdrawStaleUndo",
      "readUndoPrevious", "readLocalUndoRecordMeta", "resumeAfterUndoSyncSwitch", "performUndoOnce", "performUndo",
      "putSyncSwitchMark"].map(extractFunction),
  ].join("\n"), ctx);
}

// 再読込と同じく、端末に保存した控えから読み直す
const reloadUndo = (ctx) => vm.runInContext(
  "({ after: undoAfterSignature, createdAt: undoCreatedAt, target: undoTarget, epoch: undoEpoch, previous: undoPrevious } = readLocalUndoRecordMeta())", ctx);

async function replacedWhilePending() {
  const box = await unconfirmed();
  const { ctx } = box;
  loadUndo(ctx);
  vm.runInContext(extractFunction("forcePullReplace"), ctx);
  const mark = ctx.localStorage.getItem(MARK);
  await ctx.forcePullReplace();
  box.requests.length = 0;
  return { ...box, mark };
}

test("確認待ちの置き換えを元に戻すと、印と確認待ちも戻り、戻した単語は送らない（控えを読み直しても）", async () => {
  const { ctx, states, requests, mark } = await replacedWhilePending();
  reloadUndo(ctx);
  await ctx.performUndo();
  await settle();
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["mine"]);
  assert.equal(pendingFlag(ctx), true);
  assert.equal(ctx.syncState.connected, false);
  assert.equal(ctx.localStorage.getItem(MARK), mark);
  await ctx.pullWordsnapState();
  await editAndWait(ctx);
  assert.deepEqual(requests, []);
  assert.deepEqual(states.get(FOREIGN).words.map((w) => w.term), ["foreign"]);
});

test("確認待ちへ戻す取り消しを端末に保存できなければ、印も確認待ちも戻す前のままにする", async () => {
  const { ctx } = await replacedWhilePending();
  ctx.saveFails = true;
  ctx.idb = { set: async () => false };
  const polls = ctx.polls;
  await ctx.performUndo();
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["foreign"]);
  assert.equal(pendingFlag(ctx), false);
  assert.equal(ctx.localStorage.getItem(MARK), null);
  assert.equal(ctx.syncState.connected, true);
  assert.equal(ctx.polls, polls + 1);
});

test("印の無い以前の控えは、これまでどおり確認待ちにせず戻す", async () => {
  const { ctx } = await replacedWhilePending();
  const record = JSON.parse(ctx.localStorage.getItem("undo"));
  delete record.previous.switchMark;
  ctx.localStorage.setItem("undo", JSON.stringify(record));
  reloadUndo(ctx);
  await ctx.performUndo();
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["mine"]);
  assert.equal(pendingFlag(ctx), false);
  assert.equal(ctx.localStorage.getItem(MARK), null);
});

async function joinedWhilePending() {
  const { ctx, states, requests } = await unconfirmed();
  loadUndo(ctx);
  const mark = ctx.localStorage.getItem(MARK);
  let credential = null;
  states.set(ROOM, { words: [{ term: "room" }], decks: [], deletions: {}, trash: [] });
  Object.assign(ctx, {
    getActiveV2Credential: () => credential, readV2Credential: () => credential,
    writeV2Credential: (c) => { credential = c; return c; }, preserveV2NativeProvenance: (c) => c,
    renderV2CredentialUi() {}, startSyncForFirstWord() {}, setV2Busy() {}, setV2Status() {},
    setRestoreHistoryStatus() {}, defaultState: () => ({ words: [] }),
    // 元に戻す側の資格情報の外し方
    idb: { set: async () => true, get: async () => undefined, delete: async () => true },
    acquireIdentityClaim: async () => "t", releaseIdentityClaim() {}, backupActiveV2Credential() {},
    v2Fetch: async (url, options) => ctx.fetch(url, options),
    readJsonResponse: async (response) => response.json(),
  });
  const realFetch = ctx.fetch;
  ctx.fetch = async (...args) => ({ status: 200, ...(await realFetch(...args)) });
  const { removeItem } = ctx.localStorage;
  ctx.localStorage.removeItem = (k) => { if (k === ctx.SYNC_V2_CREDENTIAL_KEY) credential = null; removeItem(k); };
  vm.runInContext(["activateV2Credential", "adoptV2Room", "applyUndoCredential", "prepareUndoSyncSwitch"].map(extractFunction).join("\n"), ctx);
  await ctx.adoptV2Room({ roomId: ROOM, secret: "s", status: "pending" });
  return { ctx, states, requests, mark, room: () => credential };
}

test("確認待ちで引き継ぎコードの部屋に合流すると送れるようになり、元に戻すと確認待ちに戻って送らない", async () => {
  const { ctx, requests, mark, room } = await joinedWhilePending();
  assert.equal(pendingFlag(ctx), false);
  requests.length = 0;
  await editAndWait(ctx);
  assert.deepEqual(requests.map(([method, key]) => [method, key]), [["PUT", ROOM]]);

  // 取り消しは、合流の直後の内容でだけ受け付ける
  ctx.appState.words.pop();
  requests.length = 0;
  await ctx.performUndo();
  assert.equal(room(), null, ctx.undoStatus);
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["mine"]);
  assert.equal(pendingFlag(ctx), true);
  assert.equal(ctx.localStorage.getItem(MARK), mark);
  await ctx.pullWordsnapState();
  await editAndWait(ctx);
  assert.deepEqual(requests, []);
});

test("何も無い端末の参加で最初の取得に失敗したら、確認待ちにせず、通信が戻れば同期する", async () => {
  const { ctx, requests } = await unconfirmed({ words: [] });
  assert.equal(pendingFlag(ctx), false);
  assert.equal(ctx.polls, 1);
  await ctx.pullWordsnapState({ silent: true });
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["foreign"]);
  requests.length = 0;
  await editAndWait(ctx);
  assert.deepEqual(requests.map(([method, key]) => [method, key]), [["PUT", FOREIGN]]);
});

test("確認待ちで同期バッジを押すと、案内のある設定を開く", () => {
  assert.match(html, /syncBadge\?\.addEventListener[\s\S]{0,400}if \(confusionIdentityPending\) setActiveStep\("settings", \{ scroll: true \}\);\s*pullWordsnapState\(\);/);
});

// 確認待ち(B)のまま、別のキー(C)の取得を応答待ちにする
function switchAgain(ctx) {
  const realFetch = ctx.fetch;
  const hung = `ws_${"c".repeat(32)}`;
  ctx.fetch = (endpoint, options) => (String(endpoint).includes(hung) ? new Promise(() => {}) : realFetch(endpoint, options));
  ctx.adoptForeignSyncId(hung);
}

test("確認待ちから別のキーを読み込み中の発行失敗は、印と確認待ちを切り替え前に戻し、読み込み直しても混ぜない", async () => {
  const { ctx, states, requests } = await unconfirmed();
  const mark = ctx.localStorage.getItem(MARK);
  switchAgain(ctx);
  await settle();
  ctx.failPut = true;
  await ctx.issueNewSyncId();
  assert.equal(pendingFlag(ctx), true);
  assert.equal(ctx.localStorage.getItem(MARK), mark);
  assert.ok(!requests.some(([, key]) => key === FOREIGN));
  reboot(ctx);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), `ws_${"9".repeat(60)}`);
  assert.deepEqual(states.get(FOREIGN).words.map((w) => w.term), ["foreign"]);
});

test("確認待ちから別のキーを読み込み中に元のキーを選び直して失敗しても、読み込み直すと専用キーに戻る", async () => {
  const { ctx } = await unconfirmed();
  switchAgain(ctx);
  await settle();
  ctx.failGet = () => true;
  await ctx.adoptForeignSyncId(FOREIGN);
  await ctx.adoptForeignSyncId(FOREIGN); // 未送信の警告が出た場合の2回目
  reboot(ctx);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), `ws_${"9".repeat(60)}`);
});

test("別のタブは、確認待ちの切り替え先を採用せず、混ぜず送らない", async () => {
  const { ctx, states, requests } = await unconfirmed();
  vm.runInContext("confusionIdentityPending = false", ctx); // 別のタブは確認待ちを知らない
  Object.assign(ctx, { issueV2NativeCredential: async () => false, updateSyncBadge() {} });
  vm.runInContext(["bootstrapNewUserIdentity", "startSyncWithEstablishedIdentity"].map(extractFunction).join("\n"), ctx);
  await ctx.bootstrapNewUserIdentity({ foreignSyncId: "", identityDecisionDeferred: false });
  await editAndWait(ctx);
  assert.deepEqual(requests, []);
  assert.deepEqual(states.get(FOREIGN).words.map((w) => w.term), ["foreign"]);
  assert.match(ctx.status, /この端末の単語は送っていません/);
  assert.ok(ctx.localStorage.getItem(MARK));
});

for (const field of ["deletions", "deckDeletions", "trashPurges"]) {
  test(`削除の記録(${field})だけが残る端末は、何も無い端末として扱わず合流させない`, async () => {
    const box = legacySwitchSandbox("");
    const { ctx, requests } = box;
    Object.assign(ctx.appState, { words: [], trash: [], [field]: { foreign: 1 } });
    Object.assign(ctx, { startSyncPolling() {}, updateSyncBadge() {} });
    ctx.failGet = () => true;
    await ctx.adoptForeignSyncId(FOREIGN);
    ctx.failGet = null;
    requests.length = 0;
    await ctx.pullWordsnapState({ silent: true });
    assert.deepEqual(requests, []);
    assert.ok(ctx.localStorage.getItem(MARK));
    reboot(ctx);
    assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), `ws_${"9".repeat(60)}`);
  });
}

test("何も無い端末の参加の読み込みが別の操作で中断されても、確認待ちにならず定期取得が戻る", async () => {
  const { ctx } = legacySwitchSandbox("");
  Object.assign(ctx.appState, { words: [], trash: [] });
  Object.assign(ctx, { polls: 0, startSyncPolling: () => { ctx.polls += 1; }, updateSyncBadge() {} });
  let abort;
  ctx.fetch = () => new Promise((_, reject) => { abort = reject; });
  const joining = ctx.adoptForeignSyncId(FOREIGN);
  await settle();
  assert.equal(pendingFlag(ctx), false);
  ctx.bumpSyncRequestGen(); // 「他の端末に合わせる」などの割り込み
  abort(new Error("aborted"));
  await joining;
  assert.equal(ctx.polls, 1);
});

test("確認待ちへ戻す取り消しで印を書けなければ、単語も同期先も確認待ちも変えない", async () => {
  const { ctx } = await replacedWhilePending();
  const { setItem } = ctx.localStorage;
  ctx.localStorage.setItem = (k, v) => {
    if (k === MARK) throw new Error("quota");
    setItem(k, v);
  };
  await ctx.performUndo();
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["foreign"]);
  assert.equal(pendingFlag(ctx), false);
  assert.match(ctx.undoStatus, /同期の設定を保存できないため/);
});

test("確認待ちへ戻す取り消しで資格情報を外せなければ、書いた印を戻し、部屋の同期を続ける", async () => {
  const { ctx, room } = await joinedWhilePending();
  ctx.localStorage.removeItem(MARK); // 部屋の内容を保存できて、印が消えた後
  const { removeItem } = ctx.localStorage;
  ctx.localStorage.removeItem = (k) => {
    if (k === ctx.SYNC_V2_CREDENTIAL_KEY) throw new Error("quota");
    removeItem(k);
  };
  await ctx.performUndo();
  assert.match(ctx.undoStatus, /同期の設定を保存できないため/);
  assert.ok(room());
  assert.equal(pendingFlag(ctx), false);
  assert.equal(ctx.localStorage.getItem(MARK), null);
});

test("置き換えの保存が遅れて終わっても、「元に戻す」が書き戻した印を消さない", async () => {
  const box = await unconfirmed();
  const { ctx } = box;
  loadUndo(ctx);
  vm.runInContext(extractFunction("forcePullReplace"), ctx);
  const mark = ctx.localStorage.getItem(MARK);
  const { set } = ctx.idb;
  let saved;
  ctx.idb.set = () => new Promise((resolve) => { saved = resolve; });
  await ctx.forcePullReplace();
  const finishReplace = saved;
  ctx.idb.set = set;
  await ctx.performUndo();
  finishReplace(true);
  await settle();
  assert.equal(ctx.localStorage.getItem(MARK), mark);
});

test("確認待ちで同じキーをもう一度読み込むと、置き換わって確認待ちが解け、前の単語は合流を選ぶまで送らない", async () => {
  const { ctx, states, requests } = await unconfirmed();
  ctx.failGet = () => true;
  await ctx.adoptForeignSyncId(FOREIGN);
  assert.equal(pendingFlag(ctx), true);
  assert.match(ctx.status, /この端末の単語は送っていません/);
  assert.ok(ctx.localStorage.getItem(MARK));
  ctx.failGet = null;
  await ctx.adoptForeignSyncId(FOREIGN);
  assert.equal(pendingFlag(ctx), false);
  assert.equal(ctx.localStorage.getItem(MARK), null);
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["foreign"]);
  assert.deepEqual(vm.runInContext("pendingSyncMergeOffer", ctx).snapshot.words.map((w) => w.term), ["mine"]);
  assert.ok(requests.every(([method]) => method === "GET"));
  assert.deepEqual(states.get(FOREIGN).words.map((w) => w.term), ["foreign"]);
  assert.match(html, /id === syncRequestRoute\(\)\.legacyId && !confusionIdentityPending/);
});

test("確認待ちの上書きの送信中に足した編集も、続けて送る", async () => {
  const { ctx, states } = await unconfirmed();
  const realFetch = ctx.fetch;
  ctx.fetch = async (...args) => {
    ctx.fetch = realFetch;
    const response = await realFetch(...args);
    ctx.appState.words.push({ term: "during" });
    ctx.scheduleSyncPush();
    return response;
  };
  await ctx.forcePushOverwrite();
  await ctx.clock.advance(20000);
  assert.ok(states.get(FOREIGN).words.some((w) => w.term === "during"));
});

test("別のタブが「元に戻す」でいまの同期先の印を戻したら、このタブは止まり、戻した単語と印を消さない", async () => {
  const { ctx } = legacySwitchSandbox(FOREIGN);
  let listener;
  ctx.window.addEventListener = (_, fn) => { listener = fn; };
  Object.assign(ctx, { STORAGE_KEY: "state", storageWriteGeneration: 0, idb: { set: async () => true }, showRuntimeStorageWarning() {}, compactStateForStorage: (v) => v });
  const start = html.indexOf('window.addEventListener("storage"');
  vm.runInContext(`${extractFunction("persistAppState")}\n${html.slice(start, html.indexOf("\n});", start) + 4)}`, ctx);
  const halted = () => vm.runInContext("syncTargetHalted", ctx);
  // これから別のキーへ切り替えるタブの印では止めない（キーが変わった時に止まる）
  ctx.localStorage.setItem(MARK, JSON.stringify({ from: FOREIGN, to: LEGACY }));
  listener({ key: MARK });
  assert.equal(halted(), false);
  const mark = JSON.stringify({ from: "", to: FOREIGN });
  ctx.localStorage.setItem(MARK, mark);
  ctx.localStorage.setItem("state", "戻した単語");
  listener({ key: MARK });
  assert.equal(halted(), true);
  await ctx.pullWordsnapState();
  ctx.persistAppState();
  await settle();
  assert.equal(ctx.localStorage.getItem("state"), "戻した単語");
  assert.equal(ctx.localStorage.getItem(MARK), mark);
});

test("確認待ちの読み込み直しで、端末の保存をまだ読めていなくても、切り替え先には戻らない", async () => {
  const { ctx } = await unconfirmed();
  ctx.appState = { words: [], trash: [], decks: [] };
  reboot(ctx);
  assert.equal(ctx.localStorage.getItem(ctx.SYNC_ID_KEY), `ws_${"9".repeat(60)}`);
});

test("起動時は、切り替えの途中を片付けてから URL のキーを読む（戻せずに消したキーを採用し直さない）", () => {
  const init = extractFunction("initWordsnapSync");
  assert.ok(init.indexOf("recoverInterruptedSyncSwitch();") < init.indexOf("new URLSearchParams("));
});

test("確認待ちの置き換えを元に戻すとき、切り替え先の完全削除・削除・訳の変更は当てない", async () => {
  const { ctx } = await replacedWhilePending();
  const revived = [];
  Object.assign(ctx, {
    mergeTrashPurges: ([, current]) => current,
    reviveRestoredWords: (_, deletions) => revived.push(copy(deletions)),
    reviveRestoredDecks: (_, deletions, decks) => revived.push(copy(deletions), copy(decks)),
    reviveRestoredMeanings: () => revived.push("訳"),
  });
  Object.assign(ctx.appState, { trashPurges: { mine: 9 }, deletions: { mine: 9 }, deckDeletions: { d: 9 }, decks: [{ id: "d" }] });
  vm.runInContext("undoAfterSignature = undoSignature(appState)", ctx);
  await ctx.performUndo();
  assert.deepEqual(ctx.appState.words.map((w) => w.term), ["mine"], ctx.undoStatus);
  assert.deepEqual(revived, [{}, {}, []]);
  assert.deepEqual(copy(ctx.appState.trashPurges), {});
});
