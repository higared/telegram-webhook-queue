// Telegram Webhook 排队器 v3.1：多用户版，消息存在 D1 数据库里。
// 一个 Worker 给最多 5 个人共用，每人有自己的 bot、自己的队列、自己的口令。
//
// 每个人是这样分开的：
//   - webhook 地址按人分：POST /webhook/<人名拼音>，例如 /webhook/xiaoming
//   - 取消息按口令认人：口令优先放请求头 Authorization: Bearer，
//     浏览器里不方便时也可以继续用 ?secret=（过渡兼容，以后会去掉）
//   - 白名单：只存各人自己发来的消息，别人的不存
//
// 取消息是租借+确认模式，不是取走就删：
//   - GET /pull 只把消息租出去 5 分钟，取件端落盘后再调 POST /ack 确认，
//     确认了才真正删掉；5 分钟内没确认的，到期自动重新投递，
//     就算取件端中途断网或崩溃，消息也不会丢。
//   - 确认后直接删掉原文，不用再留 7 天；超过 7 天没人认领的消息
//     会被顺手清掉，数据库不会越长越大。
//
// 所有人的配置都放在一个 Worker Secret USERS_CONFIG 里，是一个 JSON：
//   {"xiaoming": {"webhook_secret": "...", "pull_secret": "...", "chat_ids": [123456789]}}
// 这个 JSON 从 GitHub 的 Repository Secret 里来，不要写进任何文件。
// Bot Token 不要放进这里，Worker 里只有上面这些口令。
//
// 注意：运营者（搭这个 Worker 的人）在 D1 里能看到所有人的消息原文，
// 所以只分享给信得过的人。

const LEASE_SECONDS = 300;
const MAX_UPDATE_BYTES = 65536;
const ALLOWED_UPDATE_TYPES = [
  "message",
  "edited_message",
  "channel_post",
  "edited_channel_post",
  "callback_query",
];

function loadUsers(env) {
  try {
    const users = JSON.parse(env.USERS_CONFIG || "{}");
    if (users && typeof users === "object") return users;
  } catch {
    // 配置坏了就当作没有用户，全部拒绝
  }
  return {};
}

// 取消息的口令优先从 Authorization: Bearer 头里认，
// 浏览器里不方便带头时，也认 ?secret=（过渡兼容）。
function findUserByPullSecret(request, users) {
  const url = new URL(request.url);
  const header = request.headers.get("Authorization") || "";
  const bearer = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const secret = bearer || url.searchParams.get("secret") || "";
  if (!secret) return null;
  for (const [key, cfg] of Object.entries(users)) {
    if (cfg && cfg.pull_secret && cfg.pull_secret === secret) return key;
  }
  return null;
}

// 从各种 update 类型里统一提取可能表示“这是谁发来的”的 id：
// 普通消息、编辑过的消息、频道消息、按钮回调都在内，只看
// message.chat.id 的话，编辑消息和按钮回调会被静默丢掉。
function collectChatIds(update) {
  const ids = new Set();
  const add = (value) => {
    if (typeof value === "number") ids.add(value);
  };
  for (const key of ["message", "edited_message", "channel_post", "edited_channel_post"]) {
    add(update[key]?.chat?.id);
    add(update[key]?.from?.id);
  }
  add(update.callback_query?.message?.chat?.id);
  add(update.callback_query?.from?.id);
  add(update.my_chat_member?.chat?.id);
  add(update.chat_member?.chat?.id);
  return [...ids];
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const users = loadUsers(env);
    const now = Math.floor(Date.now() / 1000);

    // Telegram 推消息进来：POST /webhook/<人名拼音>
    if (request.method === "POST" && url.pathname.startsWith("/webhook/")) {
      const userKey = decodeURIComponent(url.pathname.slice("/webhook/".length));
      const cfg = users[userKey];
      if (!cfg) return new Response("not found", { status: 404 });
      if (
        request.headers.get("X-Telegram-Bot-Api-Secret-Token") !==
        cfg.webhook_secret
      ) {
        return new Response("forbidden", { status: 403 });
      }
      const raw = await request.text();
      // 体积上限：超过 64KB 的不存，防止口令泄漏时有人刷爆 D1 的写配额。
      // 照样回 200，避免 Telegram 反复重试同一条。
      if (raw.length > MAX_UPDATE_BYTES) {
        return new Response("ok");
      }
      let update = null;
      try {
        update = JSON.parse(raw || "null");
      } catch {
        // 解析不出也回 200，避免 Telegram 反复重试同一条
        return new Response("ok");
      }
      if (!update || typeof update.update_id !== "number") {
        // 格式不对也回 200，避免 Telegram 反复重试同一条
        return new Response("ok");
      }
      // 类型过滤：只存机器人会处理的那几种，其他的直接丢掉。
      if (!ALLOWED_UPDATE_TYPES.some((type) => update[type])) {
        return new Response("ok");
      }
      // 白名单：如果配了 chat_ids，只存白名单里的聊天发来的消息
      if (Array.isArray(cfg.chat_ids) && cfg.chat_ids.length > 0) {
        const chatIds = collectChatIds(update);
        if (!chatIds.some((id) => cfg.chat_ids.includes(id))) {
          return new Response("ok");
        }
      }
      // 同一条重复推也不会重复存（user_key + update_id 唯一）
      await env.DB.prepare(
        "INSERT OR IGNORE INTO updates (user_key, update_id, payload, created_at, delivered, leased_until) VALUES (?, ?, ?, ?, 0, 0)",
      )
        .bind(userKey, update.update_id, JSON.stringify(update), now)
        .run();
      return new Response("ok");
    }

    // 各人来取自己的消息：GET /pull，口令放 Authorization: Bearer 头里
    if (request.method === "GET" && url.pathname === "/pull") {
      const userKey = findUserByPullSecret(request, users);
      if (!userKey) {
        return new Response("forbidden", { status: 403 });
      }
      const rows = await env.DB.prepare(
        "SELECT id, update_id, payload FROM updates WHERE user_key = ? AND delivered = 0 AND leased_until <= ? ORDER BY update_id ASC LIMIT 500",
      )
        .bind(userKey, now)
        .all();
      const updates = (rows.results || []).map((row) => JSON.parse(row.payload));
      if (rows.results && rows.results.length > 0) {
        const ids = rows.results.map((row) => row.id);
        const marks = ids.map(() => "?").join(",");
        // 只租出去 5 分钟，不标记已送达；确认了才删，没确认到期重投。
        await env.DB.prepare(
          `UPDATE updates SET leased_until = ? WHERE id IN (${marks})`,
        )
          .bind(now + LEASE_SECONDS, ...ids)
          .run();
      }
      // 顺手清掉 7 天前没人认领的消息，数据库不会越长越大
      ctx.waitUntil(
        env.DB.prepare("DELETE FROM updates WHERE created_at < ?")
          .bind(now - 7 * 86400)
          .run()
          .catch(() => null),
      );
      return Response.json({ updates, lease_seconds: LEASE_SECONDS });
    }

    // 取件端落盘后确认：POST /ack，Body 是 {"update_ids": [1, 2, 3]}
    if (request.method === "POST" && url.pathname === "/ack") {
      const userKey = findUserByPullSecret(request, users);
      if (!userKey) {
        return new Response("forbidden", { status: 403 });
      }
      const body = await request.json().catch(() => null);
      const ids = body?.update_ids;
      if (
        !Array.isArray(ids) ||
        ids.length === 0 ||
        ids.length > 500 ||
        !ids.every((id) => typeof id === "number")
      ) {
        return new Response("bad request", { status: 400 });
      }
      const marks = ids.map(() => "?").join(",");
      const result = await env.DB.prepare(
        `DELETE FROM updates WHERE user_key = ? AND update_id IN (${marks})`,
      )
        .bind(userKey, ...ids)
        .run();
      return Response.json({ acked: result.meta?.changes ?? 0 });
    }

    // 查自己的队列状态：GET /status
    if (request.method === "GET" && url.pathname === "/status") {
      const userKey = findUserByPullSecret(request, users);
      if (!userKey) {
        return new Response("forbidden", { status: 403 });
      }
      const row = await env.DB.prepare(
        "SELECT COUNT(*) AS pending, MIN(created_at) AS oldest_at, MIN(update_id) AS oldest_id FROM updates WHERE user_key = ? AND delivered = 0",
      )
        .bind(userKey)
        .first();
      const pending = row?.pending ?? 0;
      return Response.json({
        pending,
        oldest_wait_seconds: pending > 0 && row?.oldest_at ? now - row.oldest_at : 0,
        oldest_update_id: row?.oldest_id ?? null,
      });
    }

    // 打开 Worker 地址看是不是活着
    if (
      request.method === "GET" &&
      (url.pathname === "/" || url.pathname === "/health")
    ) {
      return new Response("ok");
    }

    return new Response("not found", { status: 404 });
  },
};
