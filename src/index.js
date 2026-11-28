// Telegram Webhook 排队器 v3：多用户版，消息存在 D1 数据库里。
// 一个 Worker 给最多 5 个人共用，每人有自己的 bot、自己的队列、自己的口令。
//
// 每个人是这样分开的：
//   - webhook 地址按人分：POST /webhook/<人名拼音>，例如 /webhook/xiaoming
//   - 取消息按口令分：GET /pull?secret=<自己的 PULL_SECRET>，只能取到自己的
//   - 白名单：只存各人自己发来的消息，别人的不存
//
// 所有人的配置都放在一个 Worker Secret USERS_CONFIG 里，是一个 JSON：
//   {"xiaoming": {"webhook_secret": "...", "pull_secret": "...", "chat_ids": [123456789]}}
// 这个 JSON 从 GitHub 的 Repository Secret 里来，不要写进任何文件。
// Bot Token 不要放进这里，Worker 里只有上面这些口令。
//
// 注意：运营者（搭这个 Worker 的人）在 D1 里能看到所有人的消息原文，
// 所以只分享给信得过的人。

function loadUsers(env) {
  try {
    const users = JSON.parse(env.USERS_CONFIG || "{}");
    if (users && typeof users === "object") return users;
  } catch {
    // 配置坏了就当作没有用户，全部拒绝
  }
  return {};
}

function findUserByPullSecret(users, secret) {
  for (const [key, cfg] of Object.entries(users)) {
    if (cfg && cfg.pull_secret && cfg.pull_secret === secret) return key;
  }
  return null;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const users = loadUsers(env);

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
      const update = await request.json().catch(() => null);
      if (!update || typeof update.update_id !== "number") {
        // 格式不对也回 200，避免 Telegram 反复重试同一条
        return new Response("ok");
      }
      // 白名单：如果配了 chat_ids，只存白名单里的聊天发来的消息
      if (Array.isArray(cfg.chat_ids) && cfg.chat_ids.length > 0) {
        const chatId = update.message?.chat?.id;
        if (!cfg.chat_ids.includes(chatId)) {
          return new Response("ok");
        }
      }
      // 同一条重复推也不会重复存（user_key + update_id 唯一）
      await env.DB.prepare(
        "INSERT OR IGNORE INTO updates (user_key, update_id, payload, created_at, delivered) VALUES (?, ?, ?, ?, 0)",
      )
        .bind(
          userKey,
          update.update_id,
          JSON.stringify(update),
          Math.floor(Date.now() / 1000),
        )
        .run();
      return new Response("ok");
    }

    // 各人来取自己的消息：GET /pull?secret=<自己的 PULL_SECRET>
    if (request.method === "GET" && url.pathname === "/pull") {
      const userKey = findUserByPullSecret(users, url.searchParams.get("secret"));
      if (!userKey) {
        return new Response("forbidden", { status: 403 });
      }
      const rows = await env.DB.prepare(
        "SELECT id, update_id, payload FROM updates WHERE user_key = ? AND delivered = 0 ORDER BY update_id ASC LIMIT 500",
      )
        .bind(userKey)
        .all();
      const updates = (rows.results || []).map((row) => JSON.parse(row.payload));
      if (rows.results && rows.results.length > 0) {
        const ids = rows.results.map((row) => row.id);
        const marks = ids.map(() => "?").join(",");
        await env.DB.prepare(
          `UPDATE updates SET delivered = 1 WHERE id IN (${marks})`,
        )
          .bind(...ids)
          .run();
      }
      // 顺手清掉 7 天前已经取走的消息，数据库不会越长越大
      ctx.waitUntil(
        env.DB.prepare(
          "DELETE FROM updates WHERE delivered = 1 AND created_at < ?",
        )
          .bind(Math.floor(Date.now() / 1000) - 7 * 86400)
          .run()
          .catch(() => null),
      );
      return Response.json({ updates });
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
