// 本地测试，不用联网、不用 Cloudflare 账户。
// 用法：npm test
// 用 Node 自带的 SQLite 模拟 D1，测的是：按人分流、口令不对拒绝、
// 白名单、每人只取自己的、取完标记、再取是空的、重复推不重复存。
import worker from "../src/index.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

// 按 D1 的用法（prepare/bind/run/all）包一层真正的 SQLite
class FakeD1 {
  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec(
      readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf-8"),
    );
  }
  prepare(sql) {
    const stmt = this.db.prepare(sql);
    return {
      bind(...params) {
        return {
          run() {
            const info = stmt.run(...params);
            return Promise.resolve({ success: true, meta: { changes: info.changes } });
          },
          all() {
            return Promise.resolve({ results: stmt.all(...params) });
          },
        };
      },
    };
  }
}

const USERS_CONFIG = JSON.stringify({
  xiaoming: {
    webhook_secret: "xiaoming-hook-secret",
    pull_secret: "xiaoming-pull-secret",
    chat_ids: [111],
  },
  ming: {
    webhook_secret: "ming-hook-secret",
    pull_secret: "ming-pull-secret",
    chat_ids: [222],
  },
});

const env = { DB: new FakeD1(), USERS_CONFIG };
const ctx = { waitUntil: (p) => p.catch(() => null) };
const base = "https://example.workers.dev";

function postWebhook(userKey, update, secret) {
  return worker.fetch(
    new Request(`${base}/webhook/${userKey}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": secret,
      },
      body: JSON.stringify(update),
    }),
    env,
    ctx,
  );
}

async function getPull(secret) {
  const res = await worker.fetch(
    new Request(`${base}/pull?secret=${secret}`),
    env,
    ctx,
  );
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, body, text };
}

function msg(updateId, chatId, text) {
  return {
    update_id: updateId,
    message: { message_id: updateId, chat: { id: chatId }, text },
  };
}

// 1. 打开首页是 ok
{
  const res = await worker.fetch(new Request(`${base}/`), env, ctx);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "ok");
}

// 2. 没有这个人、口令不对，都拒绝
{
  assert.equal((await postWebhook("nobody", msg(1, 111, "x"), "xiaoming-hook-secret")).status, 404);
  assert.equal((await postWebhook("xiaoming", msg(1, 111, "x"), "wrong-secret")).status, 403);
  assert.equal((await postWebhook("xiaoming", msg(1, 111, "x"), "ming-hook-secret")).status, 403);
}

// 3. 各收一条；白名单外的人发来的不存；同一条重复推不重复存
{
  assert.equal((await postWebhook("xiaoming", msg(1001, 111, "你好"), "xiaoming-hook-secret")).status, 200);
  assert.equal((await postWebhook("xiaoming", msg(1002, 999, "陌生人"), "xiaoming-hook-secret")).status, 200);
  assert.equal((await postWebhook("xiaoming", msg(1001, 111, "你好"), "xiaoming-hook-secret")).status, 200);
  assert.equal((await postWebhook("ming", msg(2001, 222, "在吗"), "ming-hook-secret")).status, 200);
}

// 4. 每人只取到自己的，口令不对取不到
{
  const bad = await getPull("wrong-secret");
  assert.equal(bad.status, 403);
  const xiaoming = await getPull("xiaoming-pull-secret");
  assert.equal(xiaoming.status, 200);
  assert.equal(xiaoming.body.updates.length, 1);
  assert.equal(xiaoming.body.updates[0].update_id, 1001);
  assert.equal(xiaoming.body.updates[0].message.text, "你好");
  const ming = await getPull("ming-pull-secret");
  assert.equal(ming.status, 200);
  assert.equal(ming.body.updates.length, 1);
  assert.equal(ming.body.updates[0].update_id, 2001);
}

// 5. 再取一次都是空的，说明取完标记了
{
  assert.equal((await getPull("xiaoming-pull-secret")).body.updates.length, 0);
  assert.equal((await getPull("ming-pull-secret")).body.updates.length, 0);
}

console.log("全部通过：按人分流、白名单、各人只取自己的、取完标记都正常。");
