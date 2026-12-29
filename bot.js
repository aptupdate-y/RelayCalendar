// Telegram API calls are outbound only. No webhooks or account management.
import { DAY, PERIOD, slot, hostAt, validate } from "./rotation.js";
import { verifyLink } from "./edge-probe.js";
const MIN = 60000;
export const nameOK = (name) =>
  typeof name === "string" &&
  /^[a-z][a-z0-9_]{1,28}bot$/i.test(name) &&
  name.length >= 5;
export const tokenOK = (v) =>
  typeof v === "string" && /^[1-9]\d{4,15}:[a-zA-Z0-9_-]{30,100}$/.test(v);
const apiMethods = new Set([
  "getMe",
  "getWebhookInfo",
  "getUpdates",
  "sendMessage",
]);
export const lookup = (name) => {
  if (!nameOK(name)) throw Error("bot-name");
  return "https://t.me/" + name + "?start=latest";
};
export async function digest(v) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v));
  return Array.from(new Uint8Array(h), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}
export function apiClient(token, send = fetch) {
  if (!tokenOK(token)) throw Error("bot-token");
  return async (method, body = {}) => {
    if (!apiMethods.has(method)) throw Error("method");
    let response, data;
    try {
      response = await send(
        "https://api.telegram.org/bot" + token + "/" + method,
        {
          method: "POST",
          redirect: "manual",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(13000),
        },
      );
      data = await response.json();
    } catch {
      throw Error("telegram-transport");
    }
    if (!response.ok || !data?.ok) {
      const code = Number(data?.error_code) || response.status;
      const error = Error("telegram-" + code);
      error.wait = Math.max(
        0,
        Math.min(86400, Number(data?.parameters?.retry_after) || 0),
      );
      throw error;
    }
    return data.result;
  };
}
const safeChat = (id) => Number.isSafeInteger(id) && id > 0;
export async function ensureBot(call, name, token) {
  const me = await call("getMe");
  if (
    !me?.is_bot ||
    String(me.id) !== token.split(":")[0] ||
    !nameOK(name) ||
    me.username?.toLowerCase() !== name.toLowerCase()
  )
    throw Error("bot-mismatch");
  const info = await call("getWebhookInfo");
  if (info?.url !== "") throw Error("webhook-present");
}
const timeCN = (t) =>
  new Date(t + 8 * 3600000).toISOString().slice(0, 16).replace("T", " ");
const help =
  "发 /now 获取地址，/link 显示完整导入链接，/status 查看状态，/mute 暂停自动提醒，/resume 恢复。";
const safeError = (msg) =>
  ["upstream", "bridge", "websocket", "session", "identity", "host"].includes(
    msg,
  )
    ? msg
    : "unknown";
const commandOf = (t) =>
  ({
    "/start": "now",
    "/start latest": "now",
    "/now": "now",
    "/link": "link",
    "/status": "status",
    "/mute": "mute",
    "/resume": "resume",
    "/help": "help",
  })[t];
async function consume(list, d, env, now) {
  let bound = false,
    cmd = null;
  if (!Array.isArray(list)) throw Error("invalid-updates");
  for (const item of list) {
    if (
      !Number.isSafeInteger(item?.update_id) ||
      item.update_id < 0 ||
      item.update_id < (d.offset || 0)
    )
      continue;
    const m = item.message;
    if (
      m?.chat?.type !== "private" ||
      !safeChat(m.from?.id) ||
      m.from?.id !== m.chat.id ||
      m.from?.is_bot !== false ||
      m.forward_origin ||
      m.forward_date ||
      m.forward_from ||
      m.forward_from_chat ||
      m.is_automatic_forward ||
      m.via_bot ||
      m.sender_chat ||
      typeof m.text !== "string" ||
      !Number.isSafeInteger(m.date) ||
      Math.abs(m.date * 1000 - now) > DAY
    )
      continue;
    const t = m.text.trim();
    if (!d.chat) {
      const match = /^\/start pair_([A-Za-z0-9_-]{32})$/.exec(t);
      if (
        match &&
        now <= Number(env.PAIR_UNTIL) &&
        (await digest(match[1])) === env.PAIR_DIGEST
      ) {
        d.chat = m.from.id;
        bound = true;
        d.welcome = true;
        d.nextProbe = 0;
      }
      continue;
    }
    if (m.from.id !== d.chat) continue;
    const c = commandOf(t);
    if (typeof c === "string") cmd = c;
  }
  // Nothing gets acknowledged before the one-use private pairing completes.
  if (d.chat)
    for (const item of list)
      if (Number.isSafeInteger(item?.update_id) && item.update_id >= 0)
        d.offset = Math.max(d.offset || 0, item.update_id + 1);
  if (cmd === "mute") d.muted = true;
  if (cmd === "resume") {
    d.muted = false;
    d.nextProbe = 0;
  }
  if (cmd || bound) d.pending = bound ? "now" : cmd;
}
function buttons(host, secret) {
  if (
    !/^tg-[a-f0-9]{14}\.sitey\.my$/.test(host) ||
    !/^[a-f0-9]{32}$/.test(secret)
  )
    throw Error("link");
  const url = "https://t.me/webproxy?server=" + host + "&secret=" + secret;
  return { inline_keyboard: [[{ text: "在 Telegram 中添加 WEB 代理", url }]] };
}
async function deliver(call, chat, text, link) {
  if (!safeChat(chat)) throw Error("owner");
  const args = {
    chat_id: chat,
    text,
    protect_content: true,
    link_preview_options: { is_disabled: true },
  };
  let result;
  try {
    result = await call("sendMessage", {
      ...args,
      ...(link ? { reply_markup: link } : {}),
    });
  } catch (e) {
    if (!link || e.message !== "telegram-400") throw e;
    result = await call("sendMessage", {
      ...args,
      text: text + "\n\n" + link.inline_keyboard[0][0].url,
    });
  }
  if (
    result?.chat?.type !== "private" ||
    result.chat.id !== chat ||
    !Number.isSafeInteger(result.message_id)
  )
    throw Error("delivery");
}
function diagnostic(d) {
  return (
    {
      identity: "域名、证书或项目身份尚未核实。",
      host: "当前域名与轮换计划不符。",
      bridge: "未能打开 WEB 桥接页。",
      session: "WEB 会话握手未完成。",
      websocket: "WebSocket 连接未建立。",
      upstream: "Telegram DC2 未返回匹配应答。",
    }[d.stage] || "检测未完成，请稍后重试。"
  );
}
function info(d, s, now) {
  const i = slot(s, now);
  return [
    "WEB 代理 · 第 " + (i + 1) + " 期",
    "自动提醒" + (d.muted ? "已暂停" : "已开启"),
    d.checked
      ? "上次检查 " + timeCN(d.checked) + "（北京时间）"
      : "尚未完成首次检查",
    d.cycle !== i
      ? "本期尚未检查。发 /now 立即检查。"
      : d.healthy
        ? "本期地址通过 DC2 测试"
        : diagnostic(d),
    "下次计划 " + timeCN(s.start + (i + 1) * PERIOD),
    help,
  ]
    .filter(Boolean)
    .join("\n");
}
export async function tick(env, storage, opts = {}) {
  const now = opts.now ?? Date.now(),
    call = opts.call ?? apiClient(env.BOT_TOKEN),
    test = opts.probe ?? verifyLink;
  const s = JSON.parse(env.BOT_PLAN);
  validate(s);
  const d = (await storage.get("v1")) || {};
  if (d.blockedUntil > now) return "backoff";
  if (!env.BOT_NAME && env.PAIR_MODE === "on-activation") {
    if(!d.chat && d.activeUntil && now > d.activeUntil) return "pair-expired";
    const id = env.BOT_TOKEN.split(":")[0];
    if (d.botId && id !== d.botId) throw Error("bot-mismatch");
    if (!d.botName) {
      const me = await call("getMe");
      if (!me?.is_bot || String(me.id)!==id || !nameOK(me.username)) throw Error("bot-mismatch");
      d.botName = me.username;
      d.botId = id;
      d.activeUntil = now+DAY;
      await storage.put("v1",d);
    }
    env={...env, BOT_NAME:d.botName, PAIR_UNTIL:String(d.activeUntil)};
  }
  if (
    !nameOK(env.BOT_NAME) ||
    !tokenOK(env.BOT_TOKEN) ||
    !/^[a-f0-9]{32}$/.test(env.LINK_SECRET)
  )
    throw Error("configuration");
  if (!d.chat && !(now <= Number(env.PAIR_UNTIL))) return "pair-expired";
  const save = () => storage.put("v1", d);
  try {
    if (!d.checkedBot) {
      await ensureBot(call, env.BOT_NAME, env.BOT_TOKEN);
      d.checkedBot = true;
    } else if ((await call("getWebhookInfo"))?.url !== "")
      throw Error("webhook-present");
    const list = await call("getUpdates", {
      limit: 100,
      timeout: 2,
      ...(d.chat && d.offset ? { offset: d.offset } : {}),
    });
    await consume(list, d, env, now);
    if (!d.chat) {
      if (!d.waiting) {
        d.waiting = true;
        await save();
      }
      return "waiting-pair";
    }
    // Once confirmed, discard the offset. After a week of inactivity Telegram
    // may choose a random update_id below the previously confirmed number.
    if (!list.length && d.offset) {
      delete d.offset;
      await save();
    }
    if (list.length) await save();
    const cmd = d.pending,
      query = lookup(env.BOT_NAME);
    const reply = (text, host) => {
      const link = host ? buttons(host, env.LINK_SECRET) : null;
      if (cmd === "link" && link)
        return deliver(
          call,
          d.chat,
          text +
            "\n\n私人导入链接，请勿转发\n" +
            link.inline_keyboard[0][0].url,
          null,
        );
      return deliver(call, d.chat, text, link);
    };
    const i = slot(s, now);
    if (cmd && cmd !== "now" && cmd !== "link" && cmd !== "resume") {
      await reply(
        (cmd === "mute"
          ? "自动通知已暂停，仍可以随时查询。"
          : cmd === "status"
            ? info(d, s, now)
            : help) +
          "\n\n固定入口 " +
          query,
      );
      d.pending = null;
      await save();
      return "command";
    }
    if (!cmd && (d.muted || (d.cycle === i && now < d.nextProbe)))
      return "idle";
    const host = await hostAt(s, i);
    let ok = false;
    try {
      ok = await test(s, host, env.LINK_SECRET, opts.send, now);
    } catch (e) {
      d.stage = safeError(e.message);
    }
    const greet = d.welcome
      ? "已绑定这条私人会话。\n"
      : cmd === "resume"
        ? "已恢复自动通知。\n"
        : "";
    const footer = "\n\n固定查询 " + query + "\n也可直接发 /now";
    d.checked = now;
    d.cycle = i;
    d.healthy = !!ok;
    if (ok) {
      const changed = d.delivered !== host;
      if (changed || cmd || d.warned) {
        const title = d.warned
          ? "WEB 代理已恢复"
          : changed && d.delivered
            ? "WEB 代理地址已更新"
            : "WEB 代理当前可用";
        await reply(
          greet +
            title +
            " · 第 " +
            (i + 1) +
            " 期\n\n" +
            host +
            "\n已验证 WEB 会话和 Telegram DC2 应答。\n下次计划 " +
            timeCN(s.start + (i + 1) * PERIOD) +
            "（北京时间）\n" +
            (cmd === "link"
              ? "请点开下方链接并确认添加。"
              : "请点击下方按钮并确认添加。") +
            footer,
          host,
        );
        d.delivered = host;
      }
      d.nextProbe = now + 6 * 60 * MIN;
      d.firstFailure = 0;
      d.warned = 0;
      d.stage = null;
    } else {
      if (!d.firstFailure || d.failedCycle !== i) {
        d.firstFailure = now;
        d.warned = 0;
      }
      d.failedCycle = i;
      d.nextProbe = now + 10 * MIN;
      if (
        cmd ||
        (now - d.firstFailure >= 2 * 60 * MIN &&
          (!d.warned || now - d.warned >= DAY))
      ) {
        let backup = "";
        if (i > 0 && now < s.start + (i - 1) * PERIOD + 28 * DAY) {
          const prev = await hostAt(s, i - 1);
          try {
            if (await test(s, prev, env.LINK_SECRET, opts.send, now))
              backup = prev;
          } catch {}
        }
        await reply(
          greet +
            "本期 WEB 代理暂未通过检查。\n" +
            diagnostic(d) +
            "\n" +
            (backup
              ? "上期地址仍可用，已重新验证。\n" + backup
              : "暂时没有通过验证的地址，请保留当前设置。") +
            "\n" +
            (d.muted
              ? "自动提醒已暂停。"
              : "约 10 分钟后重试，恢复后通知你。") +
            footer,
          backup,
        );
        d.warned = now;
      }
    }
    d.pending = null;
    d.welcome = false;
    d.blockedUntil = 0;
    d.attempts = 0;
    await save();
    return ok ? "ready" : "waiting";
  } catch (e) {
    d.attempts = Math.min(6, (d.attempts || 0) + 1);
    d.blockedUntil =
      now +
      Math.max((e.wait || 0) * 1000, Math.min(30, 2 ** (d.attempts - 1)) * MIN);
    if (!d.chat) d.checkedBot = false;
    if (
      d.chat &&
      (e.message === "delivery" || e.message.startsWith("telegram-"))
    )
      d.nextProbe = 0;
    await save();
    throw Error(
      /^(telegram-(?:[0-9]{3}|transport)|bot-mismatch|webhook-present|delivery)$/.test(
        e.message,
      )
        ? e.message
        : "tick-failed",
    );
  }
}
