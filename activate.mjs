import { readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { spawnSync } from "node:child_process";
import {
  digest,
  nameOK,
  tokenOK,
  lookup,
  apiClient,
  ensureBot,
} from "./bot.js";
import { validate, DAY } from "./rotation.js";

export function hidden(label) {
  if (process.platform !== "win32") return "";
  console.log(label);
  const prompt = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "$v=Read-Host -AsSecureString; [Console]::Out.Write([System.Net.NetworkCredential]::new('', $v).Password)",
    ],
    { stdio: ["inherit", "pipe", "inherit"], encoding: "utf8" },
  );
  if (prompt.status !== 0) throw Error("无法读取安全输入");
  return prompt.stdout.trim();
}

export function pairingText(s) {
  const b = s.bot;
  if (!b || !nameOK(b.name) || !/^[\w-]{32}$/.test(b.code))
    throw Error("配对参数不完整");
  return [
    "Telegram WEB · 私人通知",
    "",
    "首次绑定请用自己的 Telegram 打开下面的链接，再按“开始”。仅第一次使用。不要转发。",
    "https://t.me/" + b.name + "?start=pair_" + b.code,
    "如无法打开链接，直接私聊 @" + b.name + " 发送下面一整行",
    "/start pair_" + b.code,
    "绑定截止时间（北京时间） " +
      new Date(b.until + 28800000).toISOString().slice(0, 16).replace("T", " "),
    "绑定后不受此截止时间影响。",
    "",
    "固定入口，绑定后可以收藏",
    lookup(b.name),
    "私聊命令   /now   /link   /status   /mute   /resume   /help",
    "若 Telegram 已无法连接，请先打开你保存的 Telegram.html，或查询地址日历。",
  ].join("\r\n");
}

export function pairingPage(s, now = Date.now()) {
  pairingText(s);
  const { name, code, until } = s.bot;
  const link = "https://t.me/" + name + "?start=pair_" + code;
  if (!Number.isSafeInteger(until)) throw Error("配对时间格式错误");
  const expiry = new Date(until + 28800000)
    .toISOString()
    .slice(0, 16)
    .replace("T", " ");
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';base-uri 'none';form-action 'none'">
<title>Telegram · 绑定通知</title>
<style>
body{background:#edf3f7;color:#152e43;font:16px/1.65 system-ui,sans-serif;margin:0}
main{max-width:480px;margin:6vh auto;padding:18px}
article{padding:22px;background:white;border-radius:18px;box-shadow:0 5px 18px #143b5410;margin:16px 0}
h1{font-size:26px;margin:0}h2{margin:0;font-size:18px}p{font-size:15px;color:#455d70;margin:10px 0}
a{display:block;color:white;background:#0767ad;text-decoration:none;padding:12px 5px;font-weight:bold;border-radius:12px;text-align:center}
article+article a{background:#dfebf4;color:#134e7d}small{color:#52697b}code{display:block;user-select:all;overflow-wrap:anywhere;margin-top:8px}
</style></head>
<body><main><small>Telegram WEB · @${name}</small><h1>私人通知</h1><article>
<h2>第一次使用</h2>
${
  now <= until
    ? `<p>请用自己的 Telegram 打开，点击“开始”。首次成功绑定的私人会话将接收代理链接。请勿分享配对链接。</p>
<a href="${link}" rel="noreferrer">在 Telegram 绑定通知</a>
<p>有效至北京时间 ${expiry}。绑定成功后无需续期。</p>
<details><summary>改用私聊命令</summary>私聊 @${name}，发送下面一整行<code>/start pair_${code}</code></details>`
    : "<p>这份邀请已到期。已配对的账号可继续查询，未配对请运行 NewPair.cmd。</p>"
}
</article><article><h2>已完成配对</h2><p>收藏下面的入口。地址换了以后，在同一私人会话中发 /now 即可获取。发 /link 可查看完整链接。</p>
<a rel="noreferrer" href="${lookup(name)}">查询当前代理</a>
<code>${lookup(name)}</code></article>
<small>代理链接内含密钥。请勿转发聊天记录或上传 private 文件夹。</small></main></body></html>`;
}

export async function setupBot(s, deployToken, botToken, save, send = fetch) {
  validate(s);
  if (
    !s.scheduler ||
    !s.auto ||
    !/^[a-f0-9]{32}$/.test(s.account) ||
    !/^[a-f0-9-]{32,36}$/.test(s.id) ||
    s.host !== s.name + ".sitey.my" ||
    !/^[a-f0-9]{32}$/.test(s.secret) ||
    !s.target
  )
    throw Error("项目配置不完整");
  if (
    !deployToken ||
    (botToken !== null && !tokenOK(botToken)) ||
    !s.bot ||
    (botToken !== null && !nameOK(s.bot.name)) ||
    !/^[\w-]{32}$/.test(s.bot.code) ||
    s.bot.until < Date.now()
  )
    throw Error("机器人或配对信息无效");
  const base = "https://api.cloudflare.com/client/v4/accounts/" + s.account;
  const path = "/workers/scripts/" + s.name + "-notice";
  const tag = "tgnotice-" + s.id.replaceAll("-", "");
  async function cf(route, method = "GET", data) {
    const form = data instanceof FormData;
    const r = await send(base + route, {
      method,
      redirect: "error",
      headers: {
        authorization: "Bearer " + deployToken,
        ...(form ? {} : { "content-type": "application/json" }),
      },
      body: form ? data : JSON.stringify(data),
      signal: AbortSignal.timeout(45000),
    });
    const resp = await r.json();
    if (
      route === path + "/settings" &&
      r.status === 404 &&
      resp.errors?.some((e) => e.code === 10007)
    )
      return null;
    if (!resp.success || !r.ok)
      throw Error(
        "CF 通知任务安装失败 " +
          r.status +
          " / " +
          String(resp.errors?.[0]?.code ?? "unknown"),
      );
    return resp.result;
  }
  const p = await cf("/pages/projects/" + s.name);
  if (
    p.name !== s.name ||
    p.id !== s.id ||
    p.subdomain !== s.target ||
    p.production_branch !== "main"
  )
    throw Error("Pages 项目身份不符");
  const settings = await cf(path + "/settings");
  if (settings && (!s.bot.created || !settings.tags?.includes(tag)))
    throw Error("发现同名 Worker，未修改");
  if (!settings) {
    if (s.bot.created) throw Error("已记录的通知 Worker 不存在，停止");
    const secrets = {
      ...(botToken === null ? {PAIR_MODE:"on-activation"} : {BOT_TOKEN:botToken,BOT_NAME:s.bot.name}),
      BOT_PLAN: JSON.stringify({ start: s.start, name: s.name, plan: s.plan }),
      LINK_SECRET: s.secret,
      PAIR_DIGEST: await digest(s.bot.code),
      ...(botToken === null ? {} : {PAIR_UNTIL: String(s.bot.until)}),
    };
    const fd = new FormData();
    fd.append(
      "metadata",
      JSON.stringify({
        main_module: "bot.js",
        compatibility_date: "2026-12-01",
        tags: [tag],
        migrations: { new_tag: "v1", new_sqlite_classes: ["Inbox"] },
        observability: { enabled: false },
        bindings: [
          {
            type: "durable_object_namespace",
            class_name: "Inbox",
            name: "INBOX",
          },
          ...Object.entries(secrets).map(([name, text]) => ({
            name,
            type: "secret_text",
            text,
          })),
        ],
      }),
    );
    fd.append(
      "bot.js",
      new Blob([readFileSync(new URL("./cron/bot.js", import.meta.url))], {
        type: "application/javascript+module",
      }),
      "bot.js",
    );
    await cf(path, "PUT", fd);
    s.bot.created = true;
    save();
    if (!(await cf(path + "/settings"))?.tags?.includes(tag))
      throw Error("通知任务身份未核实，稍后重试");
  }
  const cron = "* * * * *";
  const before = await cf(path + "/schedules"),
    entries = before.schedules ?? before;
  if (!Array.isArray(entries) || entries.some((e) => e.cron !== cron))
    throw Error("发现未知定时计划，未修改");
  await cf(path + "/subdomain", "POST", {
    enabled: false,
    previews_enabled: false,
  });
  if (!entries.length) await cf(path + "/schedules", "PUT", [{ cron }]);
  const after = await cf(path + "/schedules");
  if (!(after.schedules ?? after).some((e) => e.cron === cron))
    throw Error("请稍后核实定时器注册情况");
  if(botToken === null) s.bot.staged=true; else s.bot.installed = true;
  save();
}

// Expired, unused invitations can be replaced without deleting chat state.
// A paired object ignores any later invitation, even if it contains the new code.
export async function replaceInvitation(s, token, save, send = fetch) {
  if (
    !s.bot?.installed ||
    !s.scheduler ||
    !/^tg-[0-9a-f]{14}$/.test(s.name) ||
    !/^[a-f0-9]{32}$/.test(s.account) ||
    !/^[a-f0-9-]{32,36}$/.test(s.id) ||
    Date.now() < s.bot.until
  )
    throw Error("仅允许重发本项目已过期的邀请");
  const root =
    "https://api.cloudflare.com/client/v4/accounts/" +
    s.account +
    "/workers/scripts/" +
    s.name +
    "-notice";
  const req = async (route, body) => {
    const r = await send(root + route, {
      method: body ? "PUT" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(25000),
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json();
    if (!r.ok || !data.success) throw Error("重发配对邀请失败");
    return data.result;
  };
  const info = await req("/settings");
  if (!info.tags?.includes("tgnotice-" + s.id.replaceAll("-", "")))
    throw Error("通知任务身份未匹配");
  const code = randomBytes(24).toString("base64url"),
    until = Date.now() + DAY;
  await req("/secrets", {
    name: "PAIR_DIGEST",
    type: "secret_text",
    text: await digest(code),
  });
  await req("/secrets", {
    name: "PAIR_UNTIL",
    type: "secret_text",
    text: String(until),
  });
  s.bot.code = code;
  s.bot.until = until;
  save();
}

export async function activate(
  s,
  deployToken,
  botToken,
  save,
  reissue = false,
) {
  if (!s.auto || !s.scheduler) throw Error("请先完成本项目部署");
  if (reissue) await replaceInvitation(s, deployToken, save);
  if (!s.bot?.installed) {
    console.log(
      "仅使用新建的专用机器人。配对后 WEB 导入链接包含代理密钥，将发往你绑定的 Telegram 私聊。",
    );
    const key =
      botToken || hidden("输入 BotFather 签发的 Bot Token，直接回车跳过通知。");
    if (!key) {
      console.log("未安装通知服务，可稍后运行 EnableBot.cmd");
      return;
    }
    if (!tokenOK(key)) throw Error("机器人令牌格式不符");
    let name = s.bot?.name || process.env.TG_BOT_NAME?.trim().replace(/^@/, "");
    if (!name && process.stdin.isTTY) {
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      try {
        name = (await rl.question("新机器人的 @用户名 > "))
          .trim()
          .replace(/^@/, "");
      } finally {
        rl.close();
      }
    }
    if (!nameOK(name)) throw Error("请指定正确的机器人用户名 TG_BOT_NAME");
    try {
      await ensureBot(apiClient(key), name, key);
    } catch (e) {
      if (e.message !== "telegram-transport")
        throw Error(
          "请核实专用机器人用户名、令牌和 Webhook。未修改其他机器人的设置。",
        );
      console.log(
        "本机无法访问 Bot API，通知服务会在 CF 端复核机器人身份和 Webhook 状态。",
      );
    }
    if (!s.bot || !s.bot.created) {
      s.bot = {
        name,
        code: randomBytes(24).toString("base64url"),
        until: Date.now() + DAY,
      };
      save();
    }
    await setupBot(s, deployToken, key, save);
  }
  writeFileSync("private/Pair.html", pairingPage(s), { mode: 0o600 });
  writeFileSync("private/Pair.txt", pairingText(s), { mode: 0o600 });
  console.log(
    "请打开 private/Pair.html 私聊绑定，通知任务登记完成。固定入口 " +
      lookup(s.bot.name),
  );
}
