# Telegram Webhook 排队器（多用户版）
>
> **版本：v3.1.1（2026-11-28），对应文件 `webhook-queue-v3.1.1-2026-11-28.zip`**
>
> **上传到 GitHub 时，包里的文件一个字都不用改。**
> 所有人的配置（每人的两个口令、白名单）都放在一个 GitHub Repository
> Secret `USERS_CONFIG` 里，D1 的 ID、Cloudflare 的 Token 和账户 ID
> 也都放在 Repository Secrets 里，部署时才由 GitHub Actions 读出来用，
> 不会写进文件，也不会提交回仓库。
> 想确认是不是最新版，看包里的 `VERSION.txt`，或者看 `package.json` 里的
> `"version"` 是不是 `"3.1.1"`。

> 给非 IT 人员写的教程：不用写代码，不用装软件，不用命令行。
> 全程只在网页上点鼠标，照着一步一步做就行。
>
> 这个项目是干什么的：Telegram 发来的消息，先由 Cloudflare Worker
> 收下来存在 D1 数据库里排队，各人的 Muse 醒着的时候再来取自己的。
> 一个 Worker 最多给 5 个人共用，每人有自己的 bot、自己的队列、
> 自己的口令，白名单只存各人自己发来的消息。
>
> 它**只收消息、不回消息、不做 AI**。回消息、想事情还是各人的 Muse 做，
> Bot Token **不要**放进这个项目。
>
> **公开仓库、密钥安全**：这个仓库是公开的也没关系。
> 所有密钥都**不写进任何文件**，用 GitHub 的 Repository Secrets 存，
> 部署时才由 GitHub Actions 读出来用，不会打印到日志里，也不会提交回仓库。
>
> **先提醒一句**：所有人的消息都要先存在运营者（搭这个 Worker 的人）
> 的 D1 数据库里，运营者在后台是能看到原文的。所以只分享给信得过的人。

## 开始之前，先准备这些东西

1. **一个 Cloudflare 账户**：打开 https://dash.cloudflare.com ，点 Sign Up，
   用邮箱注册就行。免费计划不用绑卡。
2. **一个 GitHub 账户**：打开 https://github.com ，点 Sign up，
   用邮箱注册就行。
3. **每人一个测试用的 Telegram bot**：在 Telegram 里找 `@BotFather`，
   发 `/newbot`，按提示起个名字，就会得到一串 Token。
   **先拿测试 bot 走完全流程，确认没问题，再切正式 bot。**
   Token 不要发给任何人、不要贴在聊天里、不要写进这个项目的文件里。
4. **每人两个口令**（自己编，两串要不一样，只用字母、数字、`_`、`-`）：
   - `webhook_secret`：Telegram 推消息时用的口令，例如 `tg-hook-abc123XYZ`
   - `pull_secret`：各人的 Muse 来取消息时用的口令，例如 `tg-pull-def456XYZ`
   把口令记在你自己的备忘录里，后面好几步都要用。
5. **每人自己的 Telegram 数字 id**（用来做白名单，只存这个人发来的消息）：
   在 Telegram 里找 `@userinfobot`，发任意消息，它回的 `Id` 就是。
   不知道也可以先不填，只是白名单就不生效。

## 第 0 步：加 4 个 Repository Secret

在 GitHub 仓库页面点 `Settings` → `Secrets and variables` → `Actions` →
`New repository secret`，一个一个加（名字要一字不差，值贴进去后点 `Add secret`）：

| Secret 名字 | 值从哪来 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare 的 API Token，做法见下面 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 的账户 ID：打开 Cloudflare 面板，左边 `Workers & Pages`，右边 `Account details` 里就有；或者看浏览器地址栏，`dash.cloudflare.com/<这串就是账户ID>/` |
| `D1_DATABASE_ID` | 第 2 步建好 D1 数据库后复制的 ID |
| `USERS_CONFIG` | 所有人的配置，是一个 JSON，格式见下面 |

**USERS_CONFIG 的格式**（照着改，名字用人名拼音，口令和数字 id 换成各人自己的）：

```json
{
  "xiaoming": {"webhook_secret": "xiaoming的第一个口令", "pull_secret": "xiaoming的第二个口令", "chat_ids": [123456789]},
  "ming": {"webhook_secret": "ming的第一个口令", "pull_secret": "ming的第二个口令", "chat_ids": [222222222]}
}
```

不知道数字 id 的人，可以先不写 `chat_ids` 这一项，只写两个口令。

**Cloudflare API Token 怎么做**（只做一次）：

1. 打开 Cloudflare 面板，右上角头像 → `My Profile` → `API Tokens` → `Create Token`。
2. 在 `Custom token` 那一行点 `Get started`（或者选模板 `Edit Cloudflare Workers`）。
3. 权限至少要有这三项：`Account - Workers Scripts: Edit`、
   `Account - Workers D1: Edit`、`Account - Workers KV Storage: Edit`。
   Account Resources 选你的账户。
4. 点 `Continue to summary` → `Create Token`，**只会显示一次**，马上复制下来，
   贴进上面那个 `CLOUDFLARE_API_TOKEN` 的 Secret 里。丢了就只能重新建一个。
5. 这个 Token 只能用来部署这个 Worker，不要拿去干别的，也不要发给别人。

加好 4 个 Secret 之后，把文件推到 GitHub（第 1 步），
点仓库顶上的 `Actions` 标签页，就会看到 `Deploy Worker` 在跑，
变绿勾就是部署成功了。以后每次改了文件再推上去，也会自动重新部署。

**不要同时开两条部署路线。** 不要再用 Cloudflare 的“Import a repository”
部署，两边同时开会互相覆盖。只用 GitHub Actions 这一条。

## 第 1 步：把文件传到 GitHub（网页上操作，不用装 Git）

1. 打开 https://github.com ，登录，点右上角 `+` → `New repository`。
2. Repository name 填 `telegram-webhook-queue`。
3. 选 `Public`（公开仓库才能让 Cloudflare 免费导入，里面没有你的 Token 和口令，放心）。
4. 点 `Create repository`。
5. 在新仓库页面点 `uploading an existing file`（或者 `Add file` → `Upload files`）。
6. 把我给你的 zip 包解压，**把解压出来的 `telegram-webhook-queue-v3` 文件夹里的所有文件**
   （`README.md`、`package.json`、`wrangler.toml`、`migrations` 文件夹、
   `src` 文件夹、`test` 文件夹、`muse-fetcher` 文件夹、
   `.gitignore`、`.github` 文件夹）一起拖进上传框。
   注意：不要只传 zip 包本身，也不要只传外层文件夹，要传里面的文件。
   `.github` 是以点开头的文件夹，有的电脑上会藏起来，传完后在仓库里
   检查一下有没有 `.github/workflows/deploy.yml` 这个文件；
   如果没有，就在仓库里点 `Add file` → `Create new file`，
   文件名填 `.github/workflows/deploy.yml`，把解压出来的同名文件内容贴进去保存。
7. 点下面的绿色 `Commit changes` 按钮。看到文件列表出现，就完成了。
   这一步推完，部署就自动开始了，去仓库顶上的 `Actions` 看结果。

## 第 2 步：建一个 D1 数据库（就是网上存消息的数据库）

1. 打开 https://dash.cloudflare.com ，登录。
2. 左边点 `Workers & Pages`（有的版本叫 `Compute` → `Workers & Pages`）。
3. 左边点 `D1`。
4. 点 `Create database`，名字填 `telegram-webhook-queue`，点 `Create`。
5. 建好后点进这个数据库，**复制它的 Database ID**（一串字母数字，
   在页面上有 `Database ID` 字样），贴进第 0 步的 `D1_DATABASE_ID` 那个 Secret 里。
   建表的步骤不用你动手，部署时工作流会自动跑 `migrations` 里的建表文件。

## 第 3 步：每人给自己的 bot 设 webhook

> 这一步先用**测试 bot**做，不要用正式 bot。

每个人都做一遍，把 `<人名拼音>` 换成自己在 `USERS_CONFIG` 里的名字，
Token 换成自己测试 bot 的 Token，口令换成自己的第一个口令：

1. 先在浏览器地址栏打开下面这个网址，把尖括号里的内容换成你自己的，
   **不要把这串网址发给别人**（里面有测试 bot 的 Token）：
   ```
   https://api.telegram.org/bot<测试bot的Token>/getWebhookInfo
   ```
   第一次打开应该看到 `"url": ""`，表示还没设 webhook，是正常的。
2. 再打开下面这个网址，同样换成你自己的 Token、Worker 网址、人名和口令：
   ```
   https://api.telegram.org/bot<测试bot的Token>/setWebhook?url=https://<你的Worker网址>/webhook/<人名拼音>&secret_token=<自己的第一个口令>&drop_pending_updates=false
   ```
   看到 `{"ok":true,"result":true}` 就是设上了。
   Worker 网址是你部署好后的地址，例如 `https://telegram-webhook-queue.<你的子域名>.workers.dev`，
   或者你绑的自己的域名。
3. 再打开一次第 1 步的 `getWebhookInfo` 网址，
   看到 `"url"` 变成了你的 Worker 网址加 `/webhook/<人名拼音>`，就对了。

## 第 4 步：测试

取消息现在是租借+确认模式：取一次只把消息租出去 5 分钟，取件端
落盘后再确认，确认了 Worker 才真正删掉；5 分钟内没确认的，到期
自动重新投递，就算中途断网也不会丢消息。

1. 在 Telegram 里给测试 bot 发一条消息，例如“你好，测试”。
2. 等几十秒，在电脑上打开命令行（Windows 按 `Win+R` 输入 `cmd`，
   Mac 打开终端），跑下面这行，换成你的 Worker 网址和自己的第二个口令：
   ```
   curl -H "Authorization: Bearer <自己的第二个口令>" https://<你的Worker网址>/pull
   ```
   应该看到你刚发的那条消息的内容，而且只看到自己的，看不到别人的。
   马上再跑一次，应该变回 `{"updates":[]}`，表示租出去了。
   如果没有命令行，也可以在浏览器打开
   `https://<你的Worker网址>/pull?secret=<自己的第二个口令>`，
   网址里带口令只是过渡办法，正式取消息要用上面请求头的方式。
3. 查一下队列状态，跑下面这行：
   ```
   curl -H "Authorization: Bearer <自己的第二个口令>" https://<你的Worker网址>/status
   ```
   应该看到待取条数和最老的消息等了多久。
4. 在浏览器打开 Worker 网址本身（不带 `/pull`），应该看到 `ok`，
   表示 Worker 还活着。

都通过了，再告诉我一声，我来做各人 Muse 那边：把取消息的工具装好，
让 Muse 每隔一会儿自动来取自己的消息，写进原来的收件箱，
后面的处理、回消息都不用改。**正式 bot 的切换也由我来做，
你不要自己给正式 bot 设 webhook。**

---

## 从 v3.1 换到 v3.1.1 要注意的事

v3.1.1 只改了 Worker 里面取消息的两处，不用你动手改配置、不用重新设
webhook、口令也不用换，部署完就生效：

1. **取消息改成一条原子语句。** 以前是先查再租，两个拉取同时撞上来
   可能把同一条投两次；现在查和租是一条语句，不会重投。
2. **没取走的消息保留 30 天。** 以前 7 天没人认领就清掉，现在放宽到
   30 天，长假、长时间停机也不怕丢消息；确认过的还是马上删。

## 从 v3 换到 v3.1 要注意的事

v3.1 改了取消息的方式，换之前先看这三件：

1. **取消息改成租借+确认。** 以前取到就标记已送达，现在只租 5 分钟，
   取件端落盘后调 `/ack` 确认才删，没确认的到期重投。取消息的工具
   （`muse-fetcher/fetch_queue.py`）也要换成新版的。
2. **口令改走请求头。** 取消息、确认、查状态，口令都优先放
   `Authorization: Bearer` 请求头里，不放网址上。网址里带 `?secret=`
   还能用，只是过渡办法，以后会去掉。
3. **部署会自动建新表。** 部署时工作流会自动跑 `migrations` 里的建表文件，
   不用你动手；旧的消息不受影响，部署完照常取。

## 从 v2（KV 单用户）换到 v3 要注意的事

如果你已经在用 v2，换 v3 之前先做这两件：

1. **先把 KV 队列里的消息取完。** 用 v2 的 `/pull` 打开一次，把剩下的消息取出来，
   再部署 v3，不然 KV 里没取走的消息在 v3 里是看不到的。
2. **重新设 webhook。** v3 的 webhook 地址多了人名，例如从 `/webhook`
   变成 `/webhook/xiaoming`，部署完 v3 要按第 3 步重新设一次，不然消息推不过来。
3. **USERS_CONFIG 里把原来的两个口令原样放进去。** 如果你原来的
   `WEBHOOK_SECRET` 和 `PULL_SECRET` 还在备忘录里，就按第 0 步的格式
   写进 JSON，取消息的工具不用换，还能继续用。
   如果原来的口令找不到了，就重新编两串新的，旧的作废，按新的来。

## 切回来（随时能反悔）

如果不想用了，在浏览器打开：

```
https://api.telegram.org/bot<测试bot的Token>/deleteWebhook?drop_pending_updates=false
```

看到 `{"ok":true,"result":true}`，再让 Muse 把原来的轮询服务重启，
就回到以前的样子了。

## 常见问题

- **部署失败，报错说 D1 的 id 不对**：检查 `D1_DATABASE_ID` 这个 Secret
  是不是从第 2 步完整复制的。
- **跑测试报错 `No such built-in module: node:sqlite`**：测试用的是 Node
  自带的 SQLite，Node 20 没有。v3.0.2 已经把工作流改成 Node 24，
  用新版的包就不会再报这个错。
- **部署失败，报错说 USERS_CONFIG 的 JSON 不对**：检查 JSON 的括号、逗号、
  引号有没有错，最后一项后面不要多一个逗号。可以用网上的 JSON 检查工具先验一下。
- **发消息后 `/pull` 看不到**：先查 `getWebhookInfo`，
  看 `url` 对不对、有没有 `/webhook/<人名拼音>`、`last_error_message` 有没有报错；
  再查 `USERS_CONFIG` 里这个人的两个口令有没有写对。
- **`/pull` 打开是 `forbidden`**：口令错了，检查请求头
  `Authorization: Bearer` 后面是不是自己的第二个口令，不是第一个口令，
  也不是别人的；用网址 `?secret=` 的方式时也一样。
- **取到的消息 5 分钟后又出现了一次**：这是租借到期重新投递，是正常的，
  说明上次取完没有确认成功；取件端已经落盘的不会重复回。
- **只能看到自己的消息吗**：是的，`/pull` 凭口令认人，只能取到自己的。
  如果看到了别人的，马上告诉我，那是 bug。
- **正式 bot 收不到消息了**：是不是同时开了轮询和 webhook？
  两者不能同时用。停掉轮询再设 webhook，或者删掉 webhook 再开轮询。
- **一天能收多少条消息**：免费额度是 Worker 每天 100,000 次请求，
  D1 每天写 100,000 行、读 5,000,000 行、存 5 GB。5 个人共用也完全够。

## 包里都有什么

```
telegram-webhook-queue-v3/
├── .github/
│   └── workflows/
│       └── deploy.yml         # GitHub Actions：推到 main 就自动部署，密钥全从 Repository Secrets 读
├── README.md                  # 就是这份教程
├── VERSION.txt                # 版本号和日期，看这里确认是不是最新版
├── package.json               # 项目信息，Cloudflare 部署时用
├── wrangler.toml              # Worker 配置，上传时不用改，D1 的 ID 由工作流自动填
├── .dev.vars.example          # 本地测试用的配置示例，不要用在正式部署上
├── .gitignore
├── migrations/
│   └── 0001_init.sql          # D1 建表文件，部署时自动跑
├── src/
│   └── index.js               # Worker 的全部代码：按人分流、存 D1、按口令取消息
├── test/
│   └── test-worker.mjs        # 本地测试：不用联网，npm test 就能跑
└── muse-fetcher/
    └── fetch_queue.py         # Muse 那边用的取件脚本，各人不用自己跑
```

## 费用

Cloudflare 免费账户就能用，不用绑卡。免费额度：Worker 每天 100,000 次请求，
每次调用 CPU 时间 10 毫秒；D1 每天读 5,000,000 行、写 100,000 行、存 5 GB。
额度每天 00:00 UTC 重置。
