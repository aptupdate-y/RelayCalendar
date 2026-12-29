# RelayCalendar

Telegram WEB 私人中继 · Cloudflare Pages + Workers · GPL-3.0-only

为支持 WEB 代理选项的 Telegram 客户端提供独立入口。中继只连接固定的 Telegram 数据中心和媒体端点。默认每 23 天换一次地址，通知服务验证新地址可用后，把添加按钮发到已绑定的私聊。你需要在客户端确认切换。

| 你想做什么 | 从这里开始 |
| --- | --- |
| 只在本地看效果 | 安装 Node.js 24，在源码目录执行下方的构建和测试，再打开生成的 `Preview.html`。无需账户或令牌。 |
| 在 Windows 新建服务 | 选择 **Code → Download ZIP** 并完整解压，按下文准备权限，再运行 `Deploy.cmd`。 |
| 只用一个地址 | 执行 `Deploy.cmd --single`。不安装定时任务或机器人。 |
| 已有独立部署 | 请保留原来的本地目录和配置。从全新目录部署会创建另一套资源。 |

> **公开仓库只放源码。** 不要上传部署目录、私聊邀请、访问链接、令牌或日志。各实例在本地随机生成凭据。请先阅读 [安全说明](SECURITY.md) 和服务商条款。

## 本地构建与测试

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

测试前自动构建三个运行文件和预览页。构建使用 Wrangler 的本地 dry-run，测试使用模拟接口及本地 workerd，不需要操作线上项目。单独构建可运行 `npm run build`。不要把当前仓库根目录作为静态网站发布目录。

## 在 Windows 上首次部署

1. 安装 [Node.js 24 LTS](https://nodejs.org/)（含 npm）。把压缩包全部解压到新的私人目录。请勿覆盖原有项目、导入旧 private 文件夹或在已同步到网盘的目录里部署。
2. 按需在 [BotFather](https://t.me/BotFather) 发送 `/newbot` 创建本项目专用机器人。记下用户名和令牌。务必新建，避免和现有程序竞争读取消息。安装时可跳过，之后再双击 **EnableBot.cmd**。安装不会创建机器人账号。
3. 打开 [Cloudflare 令牌页](https://dash.cloudflare.com/profile/api-tokens)。创建自定义令牌，选择目标账号的 **Account → Cloudflare Pages → Edit**。这个令牌供后台轮换使用。请勿使用 Global API Key 或已有项目的凭据。后台从 Cloudflare 发起请求，不要将令牌限定在家里电脑的出口 IP 上。令牌到期后需要替换。授权范围可能涵盖同账号下其他 Pages 项目，想隔离账号级风险可用独立账号。
4. 双击 **Deploy.cmd**。程序安装锁定版本的依赖并运行本地测试。按提示在本机隐藏输入框填入上面的 Pages 令牌。随后在 Cloudflare 官方页面完成本项目专用的 Wrangler 授权。首次创建和部署需要账号及用户只读、Pages 管理、Workers 脚本管理权限。有多个账号时请核实选择。登录完成可关闭浏览器。自动轮换不依赖 Google 登录，也不依赖本地电脑。
5. 创建成功后在本机输入 BotFather 令牌和机器人的 @用户名。程序会核对机器人身份和 Webhook 状态。本机访问不到 Bot API 时，由新建的通知服务再次核对。选择跳过时直接回车。**密码、令牌、配对链接和 private 目录都不要发到聊天中。**
6. 打开自动生成的 **private/Pair.html**，用自己的 Telegram 点一次“在 Telegram 绑定通知”，然后按“开始”。首次配对邀请有效 24 小时。也可按 private/Pair.txt 私聊发送命令。最先持有效配对码完成私聊的账号会收到代理链接，请保管好邀请。配对后不需要每天重新绑定。机器人无法主动发起首次对话。
7. 等待 HTTPS 证书签发和检查完成。在 Telegram 内点击收到的按钮并确认添加，用自己的网络测试收发、图片、视频和重新连接。若 Telegram 还没有可用线路，先打开 **private/Telegram.html** 或通过 **Check.cmd** 获取连接，再回到第 6 步。

若 DNS 暂未就绪，无需重新部署。稍后运行 **Check.cmd**。若首次配对超过了 24 小时，运行 **NewPair.cmd** 可重发过期邀请，已经绑定的账号不会被替换。重复运行 **EnableBot.cmd** 可重新生成本地配对页。仅安装了代理而跳过机器人的用户，也可以通过这个命令补装。

## 以后从哪里找地址

| 场景 | 操作 |
| --- | --- |
| 正常使用 | 新地址通过检测后收到私聊，点“在 Telegram 中添加 WEB 代理”，按客户端提示确认。 |
| 想收藏固定入口 | 在配对页收藏第二个链接，形式为 `https://t.me/机器人用户名?start=latest`。它只依赖机器人用户名。若显示“开始”，再点一下。 |
| 想手动刷新或复制 | 发 `/now` 重新验证并取得按钮，发 `/link` 取得完整的 WEB 导入链接。 |
| 查询状态 | `/status` 查看轮换期、最近检查、故障环节及下次计划。时间为北京时间。 |
| 不想收自动消息 | `/mute` 暂停自动提醒和后台连通性检查，`/resume` 恢复并检查。主动查询仍有效，域名轮换照常进行。 |
| TG 整个连不上 | 事先将 private/Telegram.html 安全保存到手机。使用支持本地脚本的浏览器打开，可以看到当期候选域名。手机有网络时会向候选地址校验部署身份，通过后才开放导入或手填。 |
| 手机不能打开本地 HTML | 在电脑运行 Check.cmd。检测成功会更新 private/Telegram.txt，包含 Server、Secret 和两种导入链接。旧文本可能过期，请核对检测结果。 |
| 只想离线看计划 | 可选导入 private/Telegram.ics 到私人日历。含候选名称和日期，无密码、密钥或闹钟，无法证明地址有效。导入云端日历会让日历服务商看到候选域名。 |

机器人查询和推送都需要能连上 Telegram。固定入口只用于查询，客户端保存的代理域名不会自动改写。手机文件无需联网即可展示计划，连接和安全校验仍需联网。切换时，上期地址在本期开始后的约 5 天内也会列为备用候选。文件含生成当期及其后 51 期的计划，约三年。运行 Check.cmd 会重新生成本地文件，需要手动更新手机里的副本。

## 地址轮换

- 默认在 Cloudflare 新建随机名称的 Pages 项目，并申请一个独立的 Sitey 子域名。每小时第 17 分检查一次。每 23 天用同一份 Sitey 所有者凭据为本项目创建下一期 CNAME 和 Pages 绑定。不会创建新身份规避限额。默认入口不会使用 pages.dev 或 workers.dev，Pages 默认名称仍用作 DNS 目标。外部网络可能限制这个 DNS 链，实际可用性取决于网络环境。
- 旧地址过期且新地址通过 HTTPS 和部署身份验证后，轮换服务才会清理与本项目匹配的到期记录及绑定。若服务商已移除旧记录，至少等到旧周期开始 33 天后才清理其 Pages 绑定。证书延迟、授权失效、限额或域名冲突均可能使轮换失败。请勿在自动模式下把匿名地址转移至其他账号。出现未识别的记录时，程序会停止变更。
- 希望只保留一个地址时，可在全新的解压目录运行 `Deploy.cmd --single`。这个模式只部署 Pages 和首个地址，无需后台令牌，没有定时器和机器人。按 Sitey 网页提示认领，使用 private/state.json 中的 resource 和 owner，在 My page 手动续期。续期后请按网站实际到期时间更新该文件的 expires 字段。两种模式不能在同一目录直接互换。

## 独立资源和隐私

| 资源 | 权限和行为 |
| --- | --- |
| `tg-随机值` Pages | 只上传 pages 子目录中的两个文件。校验主机名及 WEB 会话。没有 Cloudflare 管理令牌、机器人令牌或域名管理权限。 |
| `-calendar` Worker | 每小时检查本项目的绑定、域名和证书。持有专用的 PAGES_TOKEN、SITEY_OWNER 和轮换计划，没有 TG 代理密钥或机器人令牌。 |
| `-notice` Worker 与 Inbox | 可选。每分钟向 Telegram 取更新，用独立 SQLite Durable Object 记录配对的聊天 ID、更新位置、健康状态及送达记录。只持有通知凭据、代理密钥、配对校验值和验证计划，不持有 Cloudflare 或 Sitey 管理令牌。 |

两个定时 Worker 均关闭默认访问地址及预览，没有公共通知 Webhook。通知服务只使用 getMe、getWebhookInfo、getUpdates、sendMessage。发现已设置的 Webhook 会停止轮询，不会修改或删除它。Telegram 无法可靠识别其他长轮询程序，务必新建专用机器人。机器人私聊仅限已配对账号，群聊、机器人消息和带转发标识的消息不能配对。

新地址验证包括 HTTPS 项目签名、WEB 会话、WebSocket 和 DC2 初始随机数应答，无需登录 Telegram 用户账号。健康时约 6 小时复检一次，换期或主动查询时立即安排检测。失败时约 10 分钟重试，持续 2 小时后自动提醒，每天最多一次持续故障提醒。主动查询即时返回当前检查结果。备用地址也必须重新验证。恢复后发一次通知。Telegram 限流时按返回的等待时间退避，网络超时导致的送达不确定性仍可能产生重复消息。

WEB 导入链接形如 `https://t.me/webproxy?server=地址&secret=密钥`。按钮和完整链接含使用代理的密钥，会由 Telegram Bot API 处理。已关闭链接预览并请求消息保护，仍应避免转发、截图、粘贴到在线工具或公开 private 文件夹。任何获得代理链接的人都有机会使用代理，私聊配对只限制通知对象。使用密钥泄露时请及时停用本项目。Windows 本地文件继承所在目录权限。

项目创建、同名检查、重新执行和清理都会核对本项目的标识。发现同名 Worker、陌生计划、未确认的部署或项目 ID 不匹配时会停止。请保留 private/state.json 供重试。各项目仍共享 Cloudflare 账号额度和适用条款。部署前请核实 [Cloudflare 自助服务协议第 2.2.1(j) 条](https://www.cloudflare.com/terms/) 对中继服务的限制，确认你的使用方式已获许可。

## 故障和维护

- 初次创建结果不明确或新项目名冲突时，先在控制台按 private/state.json 中的项目名和 ID 核对。不要强行覆盖其他资源。启动后可在控制台检查这两个新 Worker 的 Triggers 和定时调用结果。
- 私聊无回复时确认已经点“开始”、机器人用户名与令牌对应、从未被其他服务占用，检查 -notice 的触发记录。若已过去 24 小时且尚未绑定，运行 NewPair.cmd。正常查询需等下一次轮询。提醒会在机器人令牌失效、服务受限或用户屏蔽机器人时停止。
- Pages 令牌到期时，仅在新建的 -calendar Worker 更新 PAGES_TOKEN Secret。若更换同一个机器人的令牌，仅在新建的 -notice Worker 更新 BOT_TOKEN Secret。不要把部署令牌写入任一后台任务。
- 需要停用时，先从 Telegram 移除代理，再按项目 ID 核对并停止本项目的两个 Cron 触发器。清理仅限本项目的域名绑定、Pages、Worker 和托管数据。不要撤销其他应用的授权。
- Linux 和 macOS 用户可通过受信任的本地密钥管理器提供 TG_PAGES_TOKEN，按需提供 TG_BOT_TOKEN 与 TG_BOT_NAME。也可单独提供部署用 CLOUDFLARE_API_TOKEN 和 CLOUDFLARE_ACCOUNT_ID。部署凭据与长期 Pages 令牌必须不同。不要把令牌直接写进命令历史、源码或上传目录。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run deploy
```

现有自动项目补装通知用 `node deploy.mjs --enable-bot`，重发过期配对邀请用 `node deploy.mjs --new-pair`，本地检查用 `node check.mjs`。不启用通知可在首次运行时用 `--no-bot`。
## 维护与许可

2026-12-29 发布源码版 1.2.2。新增 Git 暂存内容检查，去掉预构建产物，测试凭据在运行时生成。主入口使用 `pages-rotation.js`，后台使用 `rotation.js`。修改轮换周期时请同步两份文件并重新测试。

代理核心基于 [ToiCF/CF-Workers-TGProxy](https://github.com/ToiCF/CF-Workers-TGProxy/tree/e565c57ff58656fd544755f67e1c266148c0b88f)，GPL-3.0，许可证见 LICENSE。2026-12-27 至 28 日修改了主机白名单、会话、续期和安全上限，增加独立轮换、私聊通知、连通性检查、安装程序及手机地址簿。安装锁定依赖后，可运行 `node build.mjs` 以 Wrangler dry-run 重建 pages/_worker.js、cron/cron.js、cron/bot.js 和预览，再运行 `npm test`。构建本身不会部署。

[Telegram WEB 协议](https://github.com/telegramdesktop/tproxy-server) · [Telegram Bot API](https://core.telegram.org/bots/api) · [机器人链接](https://core.telegram.org/bots/features#deep-linking) · [Sitey 接口](https://sitey.my/openapi.json) · [Cloudflare 定时器](https://developers.cloudflare.com/workers/configuration/cron-triggers/) · [Cloudflare 协议](https://www.cloudflare.com/terms/)
