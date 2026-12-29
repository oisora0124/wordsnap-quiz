import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const html = readFileSync(new URL("../publish/index.html", import.meta.url), "utf8");

function extractFunction(name) {
  const start = html.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `function ${name} が見つかること`);
  const end = html.indexOf("\n}", start);
  assert.ok(end >= 0, `function ${name} の終わりが見つかること`);
  return html.slice(start + 1, end + 2);
}

const script = new vm.Script(`${extractFunction("startOtherTabWatch")}\nstartOtherTabWatch();`);
const settle = () => new Promise((resolve) => setImmediate(resolve));
let nextId = 0;

function startTab(globals = {}) {
  const notice = { hidden: true };
  const window = new EventTarget();
  script.runInNewContext({
    elements: { otherTabNotice: notice },
    createId: () => `tab-${++nextId}`,
    window,
    ...globals,
  });
  return { notice, window };
}

function fakeTabs() {
  const channels = new Set();
  class FakeBroadcastChannel {
    constructor(name) {
      this.name = name;
      channels.add(this);
    }

    postMessage(data) {
      for (const channel of channels) {
        if (channel === this || channel.name !== this.name) continue;
        queueMicrotask(() => {
          if (channels.has(channel)) channel.onmessage?.({ data });
        });
      }
    }

    close() {
      channels.delete(this);
    }
  }
  return () => startTab({ BroadcastChannel: FakeBroadcastChannel });
}

test("1タブだけなら注意を表示しない", async () => {
  assert.match(html, /<div id="otherTabNotice" class="status other-tab-notice" hidden>\s*<p role="alert">このアプリを別のタブでも開いています。両方で操作すると、片方の変更が消えることがあります。使わないタブを閉じてください。<\/p>\s*<button id="otherTabNoticeClose"/);
  const open = fakeTabs();
  const a = open();
  await settle();
  assert.equal(a.notice.hidden, true);
});

test("タブを追加すると両方に注意が出て、閉じると残ったタブの注意が消える", async () => {
  const open = fakeTabs();
  const a = open();
  await settle();
  const b = open();
  await settle();
  assert.equal(a.notice.hidden, false);
  assert.equal(b.notice.hidden, false);

  b.window.dispatchEvent(new Event("pagehide"));
  await settle();
  assert.equal(a.notice.hidden, true);
});

test("キャッシュから復帰すると古いタブの記録を消して別タブを検出し直す", async () => {
  const open = fakeTabs();
  const a = open();
  const b = open();
  await settle();
  assert.equal(b.notice.hidden, false);

  b.window.dispatchEvent(new Event("pagehide"));
  a.window.dispatchEvent(new Event("pagehide"));
  const c = open();
  await settle();
  assert.equal(c.notice.hidden, true);

  b.window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  await settle();
  assert.equal(b.notice.hidden, false);
  assert.equal(c.notice.hidden, false);

  c.window.dispatchEvent(new Event("pagehide"));
  await settle();
  assert.equal(b.notice.hidden, true);
});

test("BroadcastChannel が無い場合は例外も注意も出ない", () => {
  assert.equal(startTab().notice.hidden, true);
});

test("BroadcastChannel の生成が拒否された場合は例外も注意も出ない", () => {
  class UnavailableBroadcastChannel {
    constructor() {
      throw new DOMException("チャネルを開けません", "SecurityError");
    }
  }
  const tab = startTab({ BroadcastChannel: UnavailableBroadcastChannel });
  assert.equal(tab.notice.hidden, true);
});
