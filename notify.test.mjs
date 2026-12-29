import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { apiClient, tick, ensureBot, lookup, digest } from "./bot.js";
import {
  setupBot,
  pairingText,
  pairingPage,
  replaceInvitation,
} from "./activate.mjs";
import { portal, calendar, demo } from "./portal.mjs";
import { hostAt, DAY, PERIOD } from "./rotation.js";
const MIN = 60000,
  owner = 25000959,
  stranger = 98765063;
const BOT_NAME = "privateDemoBot",
  BOT_TOKEN = "11557330:" + "x".repeat(35);
const plan = () => ({
  name: "tg-0123456789abcd",
  plan: randomBytes(32).toString("hex"),
  start: Date.now() - 5000,
});
const invitation = () => ({
  name: BOT_NAME,
  code: randomBytes(24).toString("base64url"),
  until: Date.now() + DAY,
});
const config = () => {
  const s = plan();
  return {
    ...s,
    account: "a".repeat(32),
    id: "b".repeat(32),
    host: s.name + ".sitey.my",
    target: s.name + ".pages.dev",
    auto: true,
    scheduler: true,
    secret: randomBytes(16).toString("hex"),
    owner: "anon_example",
    boot: randomBytes(32).toString("hex"),
    bot: invitation(),
  };
};
const success = (v) => Response.json({ ok: true, result: v });
const binding = async (s) => ({
  BOT_NAME,
  BOT_TOKEN,
  LINK_SECRET: s.secret,
  BOT_PLAN: JSON.stringify({ start: s.start, name: s.name, plan: s.plan }),
  PAIR_DIGEST: await digest(s.bot.code),
  PAIR_UNTIL: String(s.bot.until),
});
function msg(id, t, user = owner, now = Date.now(), extras = {}) {
  return {
    update_id: id,
    message: {
      date: Math.floor(now / 1000),
      text: t,
      from: { id: user, is_bot: false },
      chat: { id: user, type: "private" },
      ...extras,
    },
  };
}
const self = () => ({ is_bot: true, id: 11557330, username: BOT_NAME });
const pair = (s) => "/start pair_" + s.bot.code;
async function harness() {
  const s = config(),
    env = await binding(s),
    now = Date.now();
  const h = {
    s,
    env,
    now,
    sent: [],
    probed: [],
    data: {},
    updates: [],
    calls: [],
    available: () => true,
  };
  const storage = {
    get: async (k) => structuredClone(h.data[k]),
    put: async (k, v) => {
      h.data[k] = structuredClone(v);
    },
  };
  const call = async (method, body) => {
    h.calls.push([method, body]);
    if (method === "getMe") return self();
    if (method === "getWebhookInfo") return { url: h.hook || "" };
    if (method === "getUpdates") {
      if (body.offset)
        h.updates = h.updates.filter((m) => m.update_id >= body.offset);
      return h.updates;
    }
    assert.equal(method, "sendMessage");
    assert.equal(body.chat_id, owner);
    if (h.failure) {
      const failure = h.failure;
      h.failure = null;
      throw failure;
    }
    h.sent.push(body);
    return { chat: { id: owner, type: "private" }, message_id: h.sent.length };
  };
  const probe = async (p, host, key) => {
    assert.equal(key, s.secret);
    h.probed.push(host);
    if (!h.available(host)) throw Error("identity");
    return true;
  };
  h.run = (time = now, ...next) => {
    h.updates.push(...next);
    return tick(env, storage, { now: time, call, probe });
  };
  h.pair = () => h.run(now, msg(10, pair(s)));
  h.url = () => h.sent.at(-1).reply_markup.inline_keyboard[0][0].url;
  return h;
}
test("invalid invitation, group, bot, forwarded or stale message cannot bind the project", async () => {
  const h = await harness(),
    p = pair(h.s),
    t = h.now;
  assert.equal(
    await h.run(
      t,
      msg(1, "/start"),
      msg(2, p + "X"),
      msg(3, p, owner, t, { forward_origin: {} }),
      msg(4, p, owner, t, { forward_date: 100 }),
      msg(5, p, owner, t, { chat: { id: owner, type: "group" } }),
      msg(6, p, owner, t, { from: { id: owner, is_bot: true } }),
      msg(7, p, owner, t - 2 * DAY),
      msg(8, p, owner, t, { chat: { type: "private", id: stranger } }),
      msg(9, p, owner, t, { via_bot: {} }),
    ),
    "waiting-pair",
  );
  assert.equal(h.sent.length, 0);
  assert.equal(h.data.v1.chat, undefined);
  assert.equal(
    await h.run(t + 2 * DAY, msg(10, p, owner, t + 2 * DAY)),
    "pair-expired",
  );
  assert.equal(h.data.v1.chat, undefined);
});
test("one private pairing, no rebind, no duplicate on next cron or same-host probes, reset offset", async () => {
  const h = await harness(),
    t = h.now;
  assert.equal(await h.pair(), "ready");
  assert.equal(
    h.url(),
    "https://t.me/webproxy?server=" + h.s.host + "&secret=" + h.s.secret,
  );
  assert.equal(h.sent[0].protect_content, true);
  assert.equal(h.sent[0].link_preview_options.is_disabled, true);
  assert.ok(h.sent[0].text.includes(lookup(BOT_NAME)));
  assert.equal(
    await h.run(
      t + MIN,
      msg(11, pair(h.s), stranger),
      msg(12, "/now", stranger),
    ),
    "idle",
  );
  assert.equal(h.data.v1.chat, owner);
  assert.equal(await h.run(t + 2 * MIN), "idle");
  assert.equal(h.data.v1.offset, undefined);
  assert.equal(await h.run(t + 7 * 60 * MIN), "ready");
  assert.equal(h.sent.length, 1);
  const at = t + 9 * DAY;
  assert.equal(await h.run(at, msg(1, "/start latest", owner, at)), "ready");
  assert.equal(h.sent.length, 2);
  const stored = JSON.stringify(h.data);
  for (const k of [h.s.bot.code, h.s.secret, h.s.plan, BOT_TOKEN, h.s.owner])
    assert.ok(!stored.includes(k));
});
test("change at day 23 sends the right host & WEB link only once, then status and manual refresh", async () => {
  const h = await harness(),
    t = h.now + PERIOD;
  await h.pair();
  assert.equal(await h.run(t), "ready");
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1].text, /地址已更新/);
  assert.equal(
    h.url(),
    "https://t.me/webproxy?server=" +
      (await hostAt(h.s, 1)) +
      "&secret=" +
      h.s.secret,
  );
  assert.equal(await h.run(t + MIN), "idle");
  assert.equal(h.sent.length, 2);
  assert.equal(
    await h.run(t + 2 * MIN, msg(11, "/status", owner, t)),
    "command",
  );
  assert.match(h.sent.at(-1).text, /第 2 期/);
  assert.ok(!h.sent.at(-1).reply_markup);
  await h.run(t + 3 * MIN, msg(12, "/now", owner, t));
  assert.equal(h.sent.length, 4);
  assert.equal(h.probed.length, 3);
});
test("mute suppresses scheduled sends, /now still works and /resume restores notifications", async () => {
  const h = await harness(),
    t = h.now + PERIOD;
  await h.pair();
  assert.equal(await h.run(h.now + MIN, msg(11, "/mute")), "command");
  assert.equal(await h.run(t), "idle");
  assert.equal(h.sent.length, 2);
  await h.run(t + MIN, msg(12, "/now", owner, t));
  assert.equal(h.sent.length, 3);
  assert.equal(h.data.v1.muted, true);
  await h.run(t + 2 * MIN, msg(13, "/resume", owner, t));
  assert.equal(h.data.v1.muted, false);
  assert.equal(h.sent.length, 4);
  assert.match(h.sent.at(-1).text, /已恢复自动通知/);
  await h.run(t + PERIOD);
  assert.equal(h.sent.length, 5);
});
test("DNS failure defers alert, only healthy previous address is sent, recovery fires once", async () => {
  const h = await harness(),
    t = h.now + PERIOD;
  await h.pair();
  h.available = (host) => host === h.s.host;
  assert.equal(await h.run(t), "waiting");
  assert.equal(h.sent.length, 1);
  await h.run(t + 100 * MIN);
  assert.equal(h.sent.length, 1);
  await h.run(t + 120 * MIN);
  assert.equal(h.sent.length, 2);
  assert.ok(h.url().includes(h.s.host));
  assert.match(h.sent.at(-1).text, /上期地址/);
  await h.run(t + 140 * MIN);
  assert.equal(h.sent.length, 2);
  h.available = () => true;
  await h.run(t + 160 * MIN);
  assert.equal(h.sent.length, 3);
  assert.match(h.sent.at(-1).text, /已恢复/);
  assert.ok(h.url().includes(await hostAt(h.s, 1)));
  await h.run(t + 170 * MIN);
  assert.equal(h.sent.length, 3);
});
test("outage without verified fallback returns no link or secret and rate-limits repeat alerts", async () => {
  const h = await harness();
  h.available = () => false;
  await h.pair();
  assert.equal(h.sent.length, 1);
  await h.run(h.now + 3 * 60 * MIN);
  assert.equal(h.sent.length, 1);
  await h.run(h.now + DAY);
  assert.equal(h.sent.length, 2);
  await h.run(
    h.now + PERIOD + 7 * DAY,
    msg(20, "/now", owner, h.now + PERIOD + 7 * DAY),
  );
  for (const m of h.sent) {
    assert.ok(!m.reply_markup);
    assert.ok(!m.text.includes(h.s.secret));
    assert.ok(!m.text.includes(".sitey.my"));
  }
  assert.equal(h.probed.filter((x) => x === h.s.host).length, 3);
});
test("429 backoff preserves undelivered message and secret-free error details", async () => {
  const h = await harness();
  h.failure = Object.assign(Error("telegram-429"), { wait: 175 });
  await assert.rejects(h.pair(), /telegram-429/);
  assert.equal(h.data.v1.pending, "now");
  assert.equal(h.sent.length, 0);
  assert.equal(await h.run(h.now + 2 * MIN), "backoff");
  assert.equal(await h.run(h.now + 3 * MIN), "ready");
  assert.equal(h.sent.length, 1);
  assert.equal(await h.run(h.now + 4 * MIN), "idle");
});
test("400 keyboard failure falls back to plain private link, preserving content protection", async () => {
  const h = await harness();
  h.failure = Error("telegram-400");
  await h.pair();
  assert.ok(!h.sent[0].reply_markup);
  assert.ok(
    h.sent[0].text.includes("https://t.me/webproxy?server=" + h.s.host),
  );
  assert.equal(h.sent[0].protect_content, true);
});
test("a pre-existing external webhook stops polling and forbids modifying Telegram configuration", async () => {
  const h = await harness();
  h.hook = "https://unrelated.example";
  await assert.rejects(h.pair(), /webhook-present/);
  assert.deepEqual(
    h.calls.map((r) => r[0]),
    ["getMe", "getWebhookInfo"],
  );
  const api = apiClient(BOT_TOKEN, async () => {
    throw Error("unexpected request");
  });
  await assert.rejects(api("setWebhook"), /method/);
  await assert.rejects(api("deleteWebhook"), /method/);
  await assert.rejects(
    ensureBot(async () => self(), "otherDemoBot", BOT_TOKEN),
    /bot-mismatch/,
  );
  assert.throws(() => lookup("example.org/test"));
  const limited = apiClient(BOT_TOKEN, async () =>
    Response.json(
      {
        ok: false,
        error_code: 429,
        description: BOT_TOKEN,
        parameters: { retry_after: 170 },
      },
      { status: 429 },
    ),
  );
  await assert.rejects(
    limited("getMe"),
    (e) => e.wait === 170 && e.message === "telegram-429",
  );
});
function fakeCF(s) {
  const h = { scripts: [], calls: [], schedules: [], secrets: [] };
  const ok = (result) => Response.json({ result, success: true });
  h.send = async (url, init) => {
    const base = "https://api.cloudflare.com/client/v4/accounts/" + s.account;
    assert.ok(url.startsWith(base));
    assert.equal(init.headers.authorization, "Bearer deploy");
    const path = url.slice(base.length);
    h.calls.push([init.method, path]);
    if (path === "/pages/projects/" + s.name) {
      assert.equal(init.method, "GET");
      return ok({
        id: h.wrong || s.id,
        name: s.name,
        production_branch: "main",
        subdomain: s.target,
      });
    }
    const script = "/workers/scripts/" + s.name + "-notice";
    assert.ok(path.startsWith(script));
    if (path === script + "/settings")
      return h.settings
        ? ok(h.settings)
        : Response.json(
            { success: false, errors: [{ code: 10007 }] },
            { status: 404 },
          );
    if (path === script && init.method === "PUT") {
      const meta = JSON.parse(init.body.get("metadata"));
      h.scripts.push(meta);
      assert.ok(init.body.has("bot.js"));
      h.settings = { tags: meta.tags };
      return ok({});
    }
    if (path === script + "/schedules") {
      if (init.method === "PUT") h.schedules = JSON.parse(init.body);
      return ok({ schedules: h.schedules });
    }
    if (path === script + "/subdomain") {
      assert.deepEqual(JSON.parse(init.body), {
        enabled: false,
        previews_enabled: false,
      });
      return ok({});
    }
    if (path === script + "/secrets") {
      h.secrets.push(JSON.parse(init.body));
      return ok({});
    }
    throw Error("unexpected endpoint");
  };
  return h;
}
test("new notification Worker receives only its secrets, SQLite migration and private minute schedule", async () => {
  const s = config(),
    h = fakeCF(s);
  await setupBot(s, "deploy", BOT_TOKEN, () => {}, h.send);
  assert.equal(s.bot.installed, true);
  assert.deepEqual(h.schedules, [{ cron: "* * * * *" }]);
  const meta = h.scripts[0];
  assert.deepEqual(meta.migrations, {
    new_tag: "v1",
    new_sqlite_classes: ["Inbox"],
  });
  const data = Object.fromEntries(
    meta.bindings
      .filter((b) => b.type === "secret_text")
      .map(({ name, text }) => [name, text]),
  );
  assert.deepEqual(data, await binding(s));
  for (const secret of [s.boot, s.owner, s.account, s.bot.code])
    assert.ok(!JSON.stringify(data).includes(secret));
  assert.equal(meta.bindings[0].class_name, "Inbox");
  await setupBot(s, "deploy", BOT_TOKEN, () => {}, h.send);
  assert.equal(h.scripts.length, 1);
  assert.equal(
    h.calls.filter(([m, path]) => m === "PUT" && path.endsWith("/schedules"))
      .length,
    1,
  );
});
test("unrelated project ID, worker and schedules each halt before writes", async () => {
  const s = config(),
    h = fakeCF(s),
    run = () => setupBot(s, "deploy", BOT_TOKEN, () => {}, h.send);
  h.wrong = "c".repeat(32);
  await assert.rejects(run(), /身份/);
  delete h.wrong;
  h.settings = { tags: ["another-project"] };
  await assert.rejects(run(), /同名/);
  h.settings = { tags: ["tgnotice-" + s.id] };
  await assert.rejects(run(), /同名/);
  s.bot.created = true;
  h.schedules = [{ cron: "0 0 1 * *" }];
  await assert.rejects(run(), /未知/);
  assert.ok(h.calls.every(([m]) => m === "GET"));
});
test("only expired invitation on our Worker can be replaced, old chat cannot be overridden", async () => {
  const s = config(),
    h = fakeCF(s),
    code = s.bot.code;
  await setupBot(s, "deploy", BOT_TOKEN, () => {}, h.send);
  const reissue = () => replaceInvitation(s, "deploy", () => {}, h.send);
  await assert.rejects(reissue(), /过期/);
  s.bot.until = Date.now() - DAY;
  h.settings = { tags: ["different"] };
  await assert.rejects(reissue(), /身份/);
  h.settings = { tags: ["tgnotice-" + s.id] };
  await reissue();
  assert.notEqual(code, s.bot.code);
  assert.deepEqual(
    h.secrets.map((v) => v.name),
    ["PAIR_DIGEST", "PAIR_UNTIL"],
  );
  assert.equal(h.secrets[0].text, await digest(s.bot.code));
  const t = pairingText(s);
  assert.ok(t.includes(lookup(BOT_NAME)));
  assert.ok(t.includes(s.bot.code));
  assert.ok(!t.includes(BOT_TOKEN));
  assert.ok(!t.includes(s.secret));
});
test("offline address book covers 52 intervals, calendar contains no access secret or pairing code", async () => {
  const s = config();
  s.bot.installed = true;
  const html = await portal(s),
    ics = await calendar(s),
    preview = demo();
  assert.ok(html.includes(lookup(BOT_NAME)));
  assert.ok(html.includes(await hostAt(s, 51)));
  assert.ok(!html.includes(s.bot.code));
  assert.equal(ics.match(/BEGIN:VEVENT/g).length, 52);
  assert.equal(ics.match(/END:VEVENT/g).length, 52);
  assert.equal(new Set(ics.match(/UID:[^\r]+/g)).size, 52);
  assert.ok(ics.split("\r\n").every((line) => Buffer.byteLength(line) <= 75));
  assert.ok(ics.includes(await hostAt(s, 0)));
  assert.ok(ics.includes(await hostAt(s, 51)));
  for (const secret of [
    s.plan,
    s.secret,
    s.owner,
    s.bot.code,
    s.boot,
    BOT_TOKEN,
  ]) {
    assert.ok(!ics.includes(secret));
    assert.ok(!preview.includes(secret));
  }
  assert.equal(preview, readFileSync("Preview.html", "utf8"));
});
test(
  "compiled notification Worker + SQLite inbox on workerd uses one private reply in two triggers",
  { timeout: 30000 },
  async (t) => {
    const s = config(),
      env = await binding(s),
      received = [],
      calls = [];
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        cf: false,
        workers: [
          {
            name: "tgnotification",
            modules: true,
            compatibilityDate: "2026-12-01",
            script: readFileSync("cron/bot.js", "utf8"),
            durableObjects: { INBOX: { className: "Inbox", useSQLite: true } },
            bindings: env,
            outboundService: async (req) => {
              const u = new URL(req.url);
              if (u.hostname === s.host && u.pathname.startsWith("/ready/"))
                return new Response("wrong");
              assert.equal(u.origin, "https://api.telegram.org");
              assert.equal(req.method, "POST");
              const method = u.pathname.split("/").at(-1),
                body = await req.json();
              calls.push(method);
              if (method === "getMe") return success(self());
              if (method === "getWebhookInfo") return success({ url: "" });
              if (method === "getUpdates")
                return success(body.offset ? [] : [msg(105, pair(s))]);
              if (method === "sendMessage") {
                received.push(body);
                return success({
                  chat: { id: owner, type: "private" },
                  message_id: 1,
                });
              }
              throw Error("unexpected method");
            },
          },
        ],
      }),
    );
    t.after(() => mf.dispose());
    const w = await mf.getWorker("tgnotification");
    for (let n = 0; n < 2; n++) {
      const result = await w.scheduled({
        scheduledTime: Date.now(),
        cron: "* * * * *",
      });
      assert.equal(result.outcome, "ok");
    }
    assert.equal(received.length, 1);
    assert.equal(received[0].chat_id, owner);
    assert.match(received[0].text, /已绑定/);
    assert.equal(calls.filter((m) => m === "getUpdates").length, 2);
    assert.ok(!JSON.stringify(received).includes(s.secret));
  },
);

test("local pairing page has two clickable destinations, expired invitation is hidden", () => {
  const s = config(),
    full = pairingPage(s),
    old = pairingPage(s, Date.now() + 2 * DAY);
  assert.equal(full.match(/href="/g).length, 2);
  assert.ok(
    full.includes("https://t.me/" + BOT_NAME + "?start=pair_" + s.bot.code),
  );
  assert.ok(old.includes(lookup(BOT_NAME)));
  assert.ok(!old.includes(s.bot.code));
  for (const v of [s.owner, s.secret, BOT_TOKEN, s.plan, s.boot])
    assert.ok(!full.includes(v));
  s.bot.name = "bad</a>";
  assert.throws(() => pairingPage(s));
});
test("/link is a private owner-only plain URL and rechecks the host before replying", async () => {
  const h = await harness(),
    t = h.now;
  await h.pair();
  await h.run(t + MIN, msg(11, "/link", stranger, t));
  assert.equal(h.sent.length, 1);
  await h.run(t + 2 * MIN, msg(12, "/link", owner, t));
  const out = h.sent.at(-1);
  assert.ok(!out.reply_markup);
  assert.equal(h.probed.length, 2);
  assert.ok(
    out.text.endsWith(
      "https://t.me/webproxy?server=" + h.s.host + "&secret=" + h.s.secret,
    ),
  );
  h.available = () => false;
  await h.run(t + 3 * MIN, msg(13, "/link", owner, t));
  assert.ok(!h.sent.at(-1).text.includes(h.s.secret));
});

test("status never reports an earlier period's successful result as current", async () => {
  const h = await harness(),
    t = h.now + PERIOD;
  await h.pair();
  await h.run(h.now + MIN, msg(11, "/mute"));
  await h.run(t, msg(12, "/status", owner, t));
  assert.match(h.sent.at(-1).text, /本期尚未检查/);
  assert.ok(!h.sent.at(-1).text.includes("地址通过 DC2 测试"));
  h.available = () => false;
  await h.run(t + MIN, msg(13, "/now", owner, t));
  assert.match(h.sent.at(-1).text, /域名、证书或项目身份/);
  assert.ok(!h.sent.at(-1).reply_markup);
});
test("dashboard enrollment keeps credentials unset and begins pairing only after adding a bot",async()=>{
 const s=config(); delete s.bot.name;
 const cf=fakeCF(s);
 await setupBot(s,'deploy',null,()=>{},cf.send);
 const meta=cf.scripts[0];
 const map=Object.fromEntries(meta.bindings.filter(x=>x.type==='secret_text').map(x=>[x.name,x.text]));
 assert.equal(map.PAIR_MODE,'on-activation');
 assert.ok(!map.BOT_TOKEN && !map.BOT_NAME && !map.PAIR_UNTIL);
 assert.ok(s.bot.staged && !s.bot.installed);
 const h=await harness();
 delete h.env.BOT_NAME;delete h.env.PAIR_UNTIL;h.env.PAIR_MODE='on-activation';
 const later=h.now+7*DAY;
 assert.equal(await h.run(later,msg(5,pair(h.s),owner,later)),'ready');
 assert.equal(h.data.v1.chat,owner);
 assert.equal(h.data.v1.activeUntil,later+DAY);
 assert.ok(h.sent[0].text.includes(lookup(BOT_NAME)));
 h.env.BOT_TOKEN='2234411:'+'a'.repeat(35);
 await assert.rejects(h.run(later+MIN),/bot-mismatch/);
});
