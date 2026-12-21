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

const reducedMotion = extractFunction("prefersReducedMotion");

test("countUp は動きを減らす設定ならすぐ最終値を表示する", () => {
  const el = { textContent: "" };
  new vm.Script(`${reducedMotion}\n${extractFunction("countUp")}\ncountUp(el, 12, 600);`).runInNewContext({
    el,
    window: { matchMedia: () => ({ matches: true }) },
    requestAnimationFrame: () => assert.fail("視差効果を減らす設定では RAF を使わない"),
  });
  assert.equal(el.textContent, "12");
});

test("countUp は requestAnimationFrame の最後に正確な最終値を表示する", () => {
  const el = { textContent: "" };
  const callbacks = [];
  new vm.Script(`${reducedMotion}\n${extractFunction("countUp")}\ncountUp(el, 13, 600);`).runInNewContext({
    el,
    window: { matchMedia: () => ({ matches: false }) },
    requestAnimationFrame: (callback) => callbacks.push(callback),
  });
  assert.equal(el.textContent, "0");
  callbacks.shift()(100);
  callbacks.shift()(400);
  const finish = callbacks.shift();
  assert.equal(typeof finish, "function");
  finish(700);
  assert.equal(el.textContent, "13");
});

test("burstSparks は動きを減らす設定なら火花を追加しない", () => {
  let appended = 0;
  new vm.Script(`${reducedMotion}\n${extractFunction("burstSparks")}\nburstSparks({});`).runInNewContext({
    window: { matchMedia: () => ({ matches: true }) },
    document: { body: { append: () => { appended += 1; } } },
  });
  assert.equal(appended, 0);
});
