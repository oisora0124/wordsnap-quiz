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
    persistAppState: () => {},
    renderV2CredentialUi: () => {},
    applySyncIdentityUi: () => {},
    renderAll: () => {},
    // 過去の版の復元が置き換えまで進んだときに使う（復元の途中の中止を確かめるため）
    snapshotState: () => copy(ctx.appState),
    offerUndo: () => {},
    invalidatePersonalFactorCache: () => {},
    selectedIds: new Set(),
    removeSyncIdFromUrl: () => {},
    startSyncPolling: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext([
    "let storageWriteGeneration = 0;",
    "function compactStateForStorage(state) { return state; }",
    html.match(/^const SYNC_PUSH_MIN_INTERVAL_MS = .*;$/m)[0],
    ...[
      "beginLocalPersist", "endLocalPersist", "persistAppStateCheckedOnce", "persistAppStateChecked",
      "holdSyncPush", "holdSyncPull", "heldSyncTargetMatches", "resumeHeldSync",
      "scheduleSyncPush", "reserveSyncPush", "flushPendingSyncPush", "flushPendingSyncPushBeforeSwitch",
      "scheduleSyncRetry", "pushWordsnapState", "pullWordsnapState", "bumpSyncRequestGen",
      "forcePushOverwrite", "restoreFromRevision", "restoreNativeV2AfterFailedLegacySwitch", "markSyncedThrough",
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
    ...[
      "saveSetting", "storeSyncId", "adoptForeignSyncId", "blockLegacySwitchWhileV2", "hideSyncMergeOffer", "showSyncMergeOffer",
      "connectWordsnapSync", "markSyncedThrough", "personalLinkIsStale", "syncSwitchWarningFor", "hasUnsentSyncChanges",
      "shouldPauseSyncSwitch", "switchNativeV2ToForeignLegacy",
      "showSyncSwitchConfirm", "armDangerButton", "extractSyncIdFromJoinInput",
      "legacySyncEndpoint", "v2SyncEndpoint", "syncRequest", "syncPutState", "buildSyncPayloadState",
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

test("端末データの持ち主が未確認なら手動同期で別のキーへ送らず、未送信と表示する", async () => {
  const { ctx, requests } = legacySwitchSandbox(FOREIGN);
  vm.runInContext("confusionIdentityPending = true", ctx);
  await ctx.pullWordsnapState();
  assert.deepEqual(requests, [["GET", FOREIGN, undefined]]);
  assert.equal(ctx.status, "サーバーから読み込みましたが、この端末の変更はまだ送っていません。");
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
