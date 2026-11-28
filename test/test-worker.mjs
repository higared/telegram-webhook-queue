// 本地测试，不用联网、不用 Cloudflare 账户。
// 用法：npm test
// 用 Node 自带的 SQLite 模拟 D1，测的是 v3.1 的改动：
// 租借+确认（取走不删、确认才删、过期重投）、Bearer 头取消息、
// 白名单覆盖编辑消息和按钮回调、体积上限、类型过滤、/status。
import worker from "../src/index.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

// 按 D1 的用法（prepare/bind/run/all/first）包一层真正的 SQLite
class FakeD1 {
  constructor() {
    this.db = new DatabaseSync(":memory:");
    for (const file of ["0001_init.sql", "0002_lease.sql"]) {
      this.db.exec(
        readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf-8"),
      );
    }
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
          first() {
            const row = stmt.get(...params);
            return Promise.resolve(row ?? null);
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
  xiaohong: {
    webhook_secret: "xiaohong-hook-secret",
    pull_secret: "xiaohong-pull-secret",
    chat_ids: [222],
  },
});

const env = { DB: new FakeD1(), USERS_CONFIG };
const ctx = { waitUntil: (p) => p.catch(() => null) };
const base = "https://example.workers.dev";

function postWebhook(userKey, update, secret, rawBody) {
  return worker.fetch(
    new Request(`${base}/webhook/${userKey}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": secret,
      },
      body: rawBody ?? JSON.stringify(update),
    }),
    env,
    ctx,
  );
}

async function getPull(secret, useHeader = true) {
  const headers = useHeader ? { Authorization: `Bearer ${secret}` } : {};
  const url = useHeader
    ? `${base}/pull`
    : `${base}/pull?secret=${encodeURIComponent(secret)}`;
  const res = await worker.fetch(new Request(url, { headers }), env, ctx);
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function postAck(secret, ids, useHeader = true) {
  const headers = { "Content-Type": "application/json" };
  if (useHeader) headers.Authorization = `Bearer ${secret}`;
  const url = useHeader
    ? `${base}/ack`
    : `${base}/ack?secret=${encodeURIComponent(secret)}`;
  const res = await worker.fetch(
    new Request(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ update_ids: ids }),
    }),
    env,
    ctx,
  );
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function getStatus(secret) {
  const res = await worker.fetch(
    new Request(`${base}/status`, {
      headers: { Authorization: `Bearer ${secret}` },
    }),
    env,
    ctx,
  );
  return { status: res.status, body: await res.json().catch(() => null) };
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
  assert.equal((await postWebhook("xiaoming", msg(1, 111, "x"), "xiaohong-hook-secret")).status, 403);
}

// 3. 收消息：普通消息、编辑过的消息、按钮回调都存；
//    白名单外的人、只带 my_chat_member 的、超大体积的都不存
{
  assert.equal((await postWebhook("xiaoming", msg(1001, 111, "你好"), "xiaoming-hook-secret")).status, 200);
  assert.equal(
    (
      await postWebhook(
        "xiaoming",
        { update_id: 1002, edited_message: { message_id: 2, chat: { id: 111 }, text: "改过了" } },
        "xiaoming-hook-secret",
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await postWebhook(
        "xiaoming",
        {
          update_id: 1003,
          callback_query: {
            id: "cb1",
            from: { id: 111 },
            message: { message_id: 3, chat: { id: 111 }, text: "按了按钮" },
            data: "yes",
          },
        },
        "xiaoming-hook-secret",
      )
    ).status,
    200,
  );
  // 白名单外的人发来的不存
  assert.equal((await postWebhook("xiaoming", msg(1004, 999, "陌生人"), "xiaoming-hook-secret")).status, 200);
  // 只有 my_chat_member 的不在处理类型里，不存
  assert.equal(
    (
      await postWebhook(
        "xiaoming",
        { update_id: 1005, my_chat_member: { chat: { id: 111 } } },
        "xiaoming-hook-secret",
      )
    ).status,
    200,
  );
  // 超过 64KB 的不存
  const big = { update_id: 1006, message: { message_id: 6, chat: { id: 111 }, text: "x".repeat(70000) } };
  assert.equal((await postWebhook("xiaoming", big, "xiaoming-hook-secret")).status, 200);
  // 同一条重复推，不会重复存
  assert.equal((await postWebhook("xiaoming", msg(1001, 111, "你好"), "xiaoming-hook-secret")).status, 200);
  // 另一个人的消息存在他自己的队列里
  assert.equal((await postWebhook("xiaohong", msg(2001, 222, "在吗"), "xiaohong-hook-secret")).status, 200);
}

// 4. /status：小明有 3 条待取，最老的是 1001；口令不对看不到
{
  const bad = await getStatus("wrong-secret");
  assert.equal(bad.status, 403);
  const st = await getStatus("xiaoming-pull-secret");
  assert.equal(st.status, 200);
  assert.equal(st.body.pending, 3);
  assert.equal(st.body.oldest_update_id, 1001);
  assert.ok(st.body.oldest_wait_seconds >= 0);
}

// 5. 取消息：Bearer 头取到 3 条，按顺序，带 5 分钟租期；
//    马上再取是空的（租出去了）；别人用 ?secret= 也能取到自己的
{
  const bad = await getPull("wrong-secret");
  assert.equal(bad.status, 403);
  const first = await getPull("xiaoming-pull-secret");
  assert.equal(first.status, 200);
  assert.equal(first.body.updates.length, 3);
  assert.equal(first.body.updates[0].update_id, 1001);
  assert.equal(first.body.updates[1].update_id, 1002);
  assert.equal(first.body.updates[2].update_id, 1003);
  assert.equal(first.body.lease_seconds, 300);
  const leased = await getPull("xiaoming-pull-secret");
  assert.equal(leased.body.updates.length, 0);
  const hong = await getPull("xiaohong-pull-secret", false);
  assert.equal(hong.status, 200);
  assert.equal(hong.body.updates.length, 1);
  assert.equal(hong.body.updates[0].update_id, 2001);
}

// 6. 确认：确认 1001、1002 后删掉；确认不存在的返回 0；口令不对、格式不对都拒绝
{
  const badSecret = await postAck("wrong-secret", [1001]);
  assert.equal(badSecret.status, 403);
  const badBody = await worker.fetch(
    new Request(`${base}/ack`, {
      method: "POST",
      headers: { Authorization: "Bearer xiaoming-pull-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ update_ids: "nope" }),
    }),
    env,
    ctx,
  );
  assert.equal(badBody.status, 400);
  const acked = await postAck("xiaoming-pull-secret", [1001, 1002]);
  assert.equal(acked.status, 200);
  assert.equal(acked.body.acked, 2);
  const ackNone = await postAck("xiaoming-pull-secret", [9999]);
  assert.equal(ackNone.body.acked, 0);
  // 1003 还在租期内，再取还是空的
  assert.equal((await getPull("xiaoming-pull-secret")).body.updates.length, 0);
}

// 7. 租期过了自动重投：把租期改成过去，再取就能取到 1003；确认后就彻底没了
{
  env.DB.db.prepare("UPDATE updates SET leased_until = 0 WHERE update_id = 1003").run();
  const again = await getPull("xiaoming-pull-secret");
  assert.equal(again.body.updates.length, 1);
  assert.equal(again.body.updates[0].update_id, 1003);
  const acked = await postAck("xiaoming-pull-secret", [1003]);
  assert.equal(acked.body.acked, 1);
  assert.equal((await getPull("xiaoming-pull-secret")).body.updates.length, 0);
  const st = await getStatus("xiaoming-pull-secret");
  assert.equal(st.body.pending, 0);
  assert.equal(st.body.oldest_wait_seconds, 0);
}

// 8. 保留期 30 天：31 天前没人认领的行会被清掉，29 天前的留着
{
  const now = Math.floor(Date.now() / 1000);
  const oldMsg = (id) => JSON.stringify(msg(id, 111, "旧消息"));
  env.DB.db
    .prepare(
      "INSERT INTO updates (user_key, update_id, payload, created_at, delivered, leased_until) VALUES ('xiaoming', 9001, ?, ?, 0, 0)",
    )
    .run(oldMsg(9001), now - 31 * 86400);
  env.DB.db
    .prepare(
      "INSERT INTO updates (user_key, update_id, payload, created_at, delivered, leased_until) VALUES ('xiaoming', 9002, ?, ?, 0, 0)",
    )
    .run(oldMsg(9002), now - 29 * 86400);
  await getPull("xiaoming-pull-secret");
  // 等后台清理跑完
  await new Promise((r) => setTimeout(r, 20));
  const count = (id) =>
    env.DB.db.prepare("SELECT COUNT(*) AS n FROM updates WHERE update_id = ?").get(id).n;
  assert.equal(count(9001), 0);
  assert.equal(count(9002), 1);
  // 清理现场：确认掉 9002
  await postAck("xiaoming-pull-secret", [9002]);
}

// 9. 并发拉取不重投：两个拉取同时撞上来，每条只投出去一次
{
  assert.equal((await postWebhook("xiaohong", msg(2002, 222, "并发1"), "xiaohong-hook-secret")).status, 200);
  assert.equal((await postWebhook("xiaohong", msg(2003, 222, "并发2"), "xiaohong-hook-secret")).status, 200);
  const [a, b] = await Promise.all([
    getPull("xiaohong-pull-secret"),
    getPull("xiaohong-pull-secret"),
  ]);
  const delivered = [
    ...(a.body.updates || []).map((u) => u.update_id),
    ...(b.body.updates || []).map((u) => u.update_id),
  ];
  assert.equal(delivered.length, 2);
  assert.deepEqual([...delivered].sort(), [2002, 2003]);
}

console.log("全部通过：租借+确认、Bearer 头、白名单全类型、体积上限、类型过滤、/status、30 天保留期、并发不重投都正常。");
