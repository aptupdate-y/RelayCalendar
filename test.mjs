import { test } from "node:test";
import assert from "node:assert/strict";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createHmac, createCipheriv, createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import worker from "./worker.js";
// Derive temporary test inputs independently with the Node crypto API.
const S = randomBytes(16).toString("hex"),
  HOST = "proxy.example.com",
  origin = "https://" + HOST;
const env = { SECRET: S, BOOT: randomBytes(32).toString("hex"), HOST };
const caps = [S, "dd" + S].map(value =>
  createHmac("sha256", Buffer.from(value, "hex"))
    .update("tdesktop-web-proxy-bridge-v1\n" + HOST)
    .digest("base64url")
);
const bridge = "/?bridge=" + caps[0],
  session = "/api/v1/session",
  hello = Buffer.from("100000000000000101", "hex");
const call = (path, init = {}, bindings = env) =>
  worker.fetch(new Request(origin + path, init), bindings);
const post = (token, body = hello, headers = {}) => ({
  method: "POST",
  headers: {
    authorization: "Bearer " + token,
    "content-type": "application/octet-stream",
    ...headers,
  },
  body,
});
const extract = (page) => page.match(/boot="([\w-]{43})"/)[1];
const tokenOf = (r) => r.headers.get("x-session-token");
test("Telegram v1 official vectors, CSP and no embedded secrets", async () => {
  for (const [i, cap] of caps.entries()) {
    const r = await call(
      "/?bridge=" + cap,
      {},
      { ...env, SECRET: (i ? "dd" : "") + S },
    );
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.ok(extract(html));
    assert.ok(!html.includes(S) && !html.includes(env.BOOT));
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.ok(
      r.headers
        .get("content-security-policy")
        .includes(html.match(/nonce="([^"]+)"/)[1]),
    );
  }
});
test("reject unconfigured, default host, alternate hostname, bad secret, noncanonical bridge", async () => {
  for (const HOST of [
    "a.pages.dev",
    "a.b.workers.dev",
    "other.example.com",
    "",
  ])
    assert.equal(
      (
        await worker.fetch(
          new Request("https://" + (HOST || "proxy.example.com") + bridge),
          { ...env, HOST: HOST === "other.example.com" ? env.HOST : HOST },
        )
      ).status,
      404,
    );
  assert.equal((await call(bridge, {}, { ...env, SECRET: S.slice(0, 3) })).status, 500);
  for (const p of [
    bridge + "&a=b",
    "/?bridge=" + caps[1],
    "/other",
    "/health?x",
  ])
    assert.equal((await call(p)).status, 404);
});
test("bad authorization, oversized HELLO, cookies, invalid origin, host binding", async () => {
  const boot = extract(await (await call(bridge)).text());
  for (const opts of [
    post(env.BOOT),
    post("x"),
    post(boot, Buffer.alloc(65)),
    post(boot, Buffer.alloc(9)),
    post(boot, hello, { Cookie: "abc" }),
    post(boot, hello, { Origin: "https://wrong.example.com" }),
  ])
    assert.equal((await call(session, opts)).status, 404);
  const other = "second.example.org";
  assert.equal(
    (
      await worker.fetch(
        new Request("https://" + other + session, post(boot)),
        { ...env, HOST: other },
      )
    ).status,
    404,
  );
});
test("idempotent session, correct WELCOME, renewal and local deletion", async () => {
  const boot = extract(await (await call(bridge)).text());
  const r = await call(session, post(boot));
  assert.equal(
    Buffer.from(await r.arrayBuffer()).toString("hex"),
    "1100000000000000",
  );
  const token = tokenOf(r);
  assert.equal(token.length, 43);
  assert.equal(tokenOf(await call(session, post(boot))), token);
  assert.equal((await call("/api/v1/renew", post(token, null))).status, 404);
  const renewed = await call("/api/v1/renew", post(caps[0], null));
  assert.equal(renewed.status, 204);
  assert.notEqual(tokenOf(renewed), token);
  assert.equal(
    (
      await call(session, {
        method: "DELETE",
        headers: { Authorization: "Bearer " + token },
      })
    ).status,
    204,
  );
  assert.equal((await call(session, post(boot))).status, 404);
});
test("native WebView receives WELCOME and two later lanes share one refresh", async () => {
  const page = await (await call(bridge)).text(),
    sent = [],
    lanes = [];
  let now = Date.now(),
    renewals = 0;
  class Fake {
    constructor(url, proto) {
      lanes.push([url, proto]);
    }
  }
  const android = { postMessage: (m) => sent.push(m) };
  const context = {
    TelegramWebProxy: android,
    location: {
      search: bridge.slice(1),
      hash: "#android=" + caps[0],
      pathname: "/",
    },
    history: { replaceState() {} },
    addEventListener() {},
    ArrayBuffer,
    WebSocket: Fake,
    Date: { now: () => now },
    fetch: (u, opts) => {
      if (u.endsWith("/renew")) renewals++;
      return worker.fetch(new Request(u, opts), env);
    },
  };
  vm.runInNewContext(
    page.match(/<script[^>]*>([\s\S]+)<\/script>/)[1],
    context,
  );
  const incoming = (b) =>
    android.onmessage({ data: Uint8Array.from(b).buffer });
  incoming(hello);
  await delay(180);
  assert.ok(
    sent.some((x) => x instanceof ArrayBuffer && new Uint8Array(x)[0] === 17),
  );
  incoming([1, 0, 0, 1, 0, 0, 0, 0]);
  now += 360000;
  incoming([1, 0, 0, 2, 0, 0, 0, 0, 1, 0, 0, 3, 0, 0, 0, 0]);
  await delay(180);
  assert.equal(lanes.length, 3);
  assert.equal(renewals, 1);
  assert.notEqual(lanes[0][1].split(".")[1], lanes[1][1].split(".")[1]);
});
const source =
  readFileSync("worker.js", "utf8").replace(
    /^import [\s\S]*?rotation[.]js["'];/m,
    "",
  ) +
  "\n" +
  readFileSync("rotation.js", "utf8")
    .split("export default")[0]
    .replace(/export /g, "");
async function exercise(t, script, peer = false) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      cf: false,
      workers: [
        {
          name: "tgtest",
          modules: true,
          compatibilityDate: "2026-12-01",
          script,
          bindings: env,
        },
      ],
    }),
  );
  t.after(() => mf.dispose());
  const get = (p, opts) => mf.dispatchFetch(origin + p, opts);
  const page = await (await get(bridge)).text();
  const r = await get(session, post(extract(page)));
  assert.equal(r.status, 200);
  const proto = "tproxy-lane-v1." + tokenOf(r) + ".1";
  const upgrade = (p = proto) =>
    get("/api/v1/ws", {
      headers: {
        Upgrade: "websocket",
        Origin: origin,
        "Sec-WebSocket-Protocol": p,
      },
    });
  assert.equal((await upgrade(proto + "2bad")).status, 404);
  const response = await upgrade();
  assert.equal(response.status, 101);
  const ws = response.webSocket;
  ws.accept();
  assert.equal((await upgrade()).status, 409);
  const closed = new Promise((resolve) =>
    ws.addEventListener("close", (e) => resolve(e.code)),
  );
  if (!peer) {
    ws.send(new Uint8Array([1, 0, 0, 2, 0, 0, 0, 0]));
    assert.equal(await closed, 1008);
    return;
  }
  const header = randomBytes(64);
  header.fill(0xee, 56, 60);
  header.writeInt16LE(-2, 60);
  const crypt = (mat, secret) =>
    createCipheriv(
      "aes-256-ctr",
      secret
        ? createHash("sha256")
            .update(mat.subarray(0, 32))
            .update(Buffer.from(S, "hex"))
            .digest()
        : mat.subarray(0, 32),
      mat.subarray(32),
    );
  const c = crypt(header.subarray(8, 56), true),
    d = crypt(Buffer.from(header.subarray(8, 56)).reverse(), true);
  const wire = c.update(header);
  header.copy(wire, 0, 0, 56);
  const payload = Buffer.from("080000001122334455667788", "hex");
  const data = Buffer.concat([wire, c.update(payload)]);
  const frame = (b) =>
    Buffer.concat([Buffer.from([2, 0, 0, 1, 0, 0, 0, b.length]), b]);
  let reply;
  const got = new Promise((resolve) =>
    ws.addEventListener("message", (e) => {
      const b = Buffer.from(e.data);
      if (b[0] === 2) {
        reply = d.update(b.subarray(8));
        resolve();
      }
    }),
  );
  ws.send(new Uint8Array([1, 0, 0, 1, 0, 0, 0, 0]));
  ws.send(frame(data.subarray(0, 19)));
  ws.send(frame(data.subarray(19)));
  await got;
  assert.deepEqual(reply, payload);
  ws.close(1000);
}
test(
  "workerd release build accepts WS, rejects cross-lane frame and duplicate",
  { timeout: 15000 },
  (t) => exercise(t, readFileSync("pages/_worker.js", "utf8")),
);
test(
  "workerd to simulated official media endpoint, bidirectional fragmented packet",
  { timeout: 15000 },
  (t) =>
    exercise(
      t,
      source.replace("new WebSocket(url,", "new TestPeer(url,") +
        `
class TestPeer extends EventTarget {
 constructor(url,protocol){super();if(url!=='wss://kws2-1.web.telegram.org/apiws'||protocol!=='binary')throw Error();this.protocol=protocol;queueMicrotask(()=>this.dispatchEvent(new Event('open')))}
 send(b){if(!this.incoming){this.incoming=cipher(b,nil,false).then(async c=>{await c.crypt(b);return c});this.reply=cipher(b,nil,true);return}
 (async()=>{let msg=await (await this.incoming).crypt(b);this.dispatchEvent(new MessageEvent('message',{data:await (await this.reply).crypt(msg)}))})()}
 close(){}
}`,
      true,
    ),
);

import { provision } from "./deploy.mjs";
const fresh = () => ({
  name: "tg-0123456789abcd",
  host: "tg-0123456789abcd.sitey.my",
  account: "a".repeat(32),
  secret: S,
  boot: env.BOOT,
});
const sample = (s) => ({
  name: s.name,
  subdomain: s.name + ".pages.dev",
  id: "b".repeat(32),
  production_branch: "main",
});
test("create only, bind only the new Pages host, no changes on second run", async () => {
  const s = fresh(),
    p = sample(s),
    log = [];
  const root = "/accounts/" + s.account + "/pages/projects";
  const api = async (path, body) => {
    if (path === root) {
      assert.equal(body.name, s.name);
      assert.equal(
        body.deployment_configs.production.env_vars.SECRET.type,
        "secret_text",
      );
      log.push("create");
      return p;
    }
    if (path === root + "/" + s.name && !body) return p;
    assert.equal(path, root + "/" + s.name + "/domains");
    assert.deepEqual(body, { name: s.host });
    log.push("domain");
    return body;
  };
  const dns = async (label, target) => {
    assert.equal(label, s.name);
    assert.equal(target, p.subdomain);
    log.push("dns");
    return {
      resource_id: "test",
      owner_token: "test",
      expires_at: "2099-01-01",
      fqdn: s.host,
    };
  };
  for (let i = 0; i < 2; i++)
    await provision(
      s,
      api,
      () => log.push("publish"),
      dns,
      () => {},
    );
  assert.deepEqual(log, ["create", "publish", "domain", "dns"]);
});
test("name conflict, unconfirmed result and project ID mismatch stop before upload", async () => {
  const s = fresh();
  let wrote = 0;
  const no = () => {
    wrote++;
  };
  await assert.rejects(
    provision(
      s,
      () => {
        throw Error("conflict");
      },
      no,
      no,
      () => {},
    ),
    /conflict/,
  );
  await assert.rejects(
    provision(s, no, no, no, () => {}),
    /不确定/,
  );
  s.id = "x";
  s.target = sample(s).subdomain;
  await assert.rejects(
    provision(
      s,
      () => sample(s),
      no,
      no,
      () => {},
    ),
    /身份变化/,
  );
  s.name = "old-project";
  await assert.rejects(
    provision(s, no, no, no, () => {}),
    /不合法/,
  );
  assert.equal(wrote, 0);
});
const diagnosticSource =
  source.replace("new WebSocket(url,", "new TestPeer(url,") +
  `
class TestPeer extends EventTarget {
 constructor(url,protocol){super();if(url!=='wss://kws2.web.telegram.org/apiws') throw Error();this.protocol=protocol;queueMicrotask(()=>this.dispatchEvent(new Event('open')))}
 send(b){
 if(!this.incoming){this.incoming=cipher(b,nil,false).then(async c=>{await c.crypt(b);return c});this.reply=cipher(b,nil,true);return}
 (async()=>{const msg=await (await this.incoming).crypt(b);if(msg.length!==44 || new DataView(msg.buffer,msg.byteOffset).getUint32(24,true)!==0xbe7e8ef1)throw Error();
 const response=new Uint8Array(96),v=new DataView(response.buffer);v.setUint32(0,92,true);v.setUint32(20,72,true);v.setUint32(24,0x05162463,true);response.set(msg.slice(28),28);
 this.dispatchEvent(new MessageEvent('message',{data:await (await this.reply).crypt(response)}))})()}
 close(){}
}`;
import { verifyLink } from "./edge-probe.js";
import { upstream } from "./check.mjs";
test(
  "installer and notification diagnostics through workerd with simulated DC2, checks nonce",
  { timeout: 35000 },
  async (t) => {
    const script = diagnosticSource;
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        cf: false,
        workers: [
          {
            name: "tgtest",
            modules: true,
            compatibilityDate: "2026-12-01",
            script,
            bindings: env,
          },
        ],
      }),
    );
    t.after(() => mf.dispose());
    const boot = extract(
      await (await mf.dispatchFetch(origin + bridge)).text(),
    );
    const tok = tokenOf(await mf.dispatchFetch(origin + session, post(boot)));
    class LocalSocket {
      constructor(url, proto) {
        mf.dispatchFetch(url.replace(/^wss:/, "https:"), {
          headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": proto },
        })
          .then((r) => {
            this.ws = r.webSocket;
            this.ws.accept();
            this.ws.addEventListener("message", (e) => this.onmessage(e));
            this.ws.addEventListener("close", () => this.onclose());
            this.onopen();
          })
          .catch(() => this.onerror());
      }
      send(b) {
        this.ws.send(b);
      }
      close() {
        this.ws?.close(1000);
      }
    }
    await upstream(HOST, Buffer.from(S, "hex"), tok, LocalSocket);
    const s = config();
    const mf2 = new Miniflare(
      convertV4MiniflareOptions({
        cf: false,
        workers: [
          {
            name: "edgetest",
            modules: true,
            compatibilityDate: "2026-12-01",
            script,
            bindings: {
              ...env,
              HOST: s.host,
              PLAN_JSON: JSON.stringify({
                name: s.name,
                start: s.start,
                plan: s.plan,
              }),
            },
          },
        ],
      }),
    );
    t.after(() => mf2.dispose());
    const calls = [];
    const local = (u, { signal, ...o }) => {
      calls.push([o.method || "GET", new URL(u).pathname]);
      return mf2.dispatchFetch(u, o);
    };
    assert.equal(await verifyLink(s, s.host, S, local), true);
    assert.deepEqual(calls.at(-1), ["DELETE", "/api/v1/session"]);
    await assert.rejects(
      verifyLink(s, s.host, "f".repeat(32), local),
      /bridge/,
    );
    await assert.rejects(
      verifyLink(s, s.host, S, async () => new Response("wrong")),
      /identity/,
    );
    await assert.rejects(
      verifyLink(s, "tg-00000000000000.sitey.my", S, local),
      /host/,
    );
  },
);

import {
  rotate,
  slot,
  DAY,
  PERIOD,
  hostAt,
  proof,
  validHost,
  verifyAddress,
} from "./rotation.js";
import { portal } from "./portal.mjs";
import { install } from "./scheduler.mjs";
const config = () => {
  const s = {
    ...fresh(),
    start: Date.now() - 1000,
    plan: randomBytes(32).toString("hex"),
    auto: true,
    owner: "anon_example",
    domainAdded: true,
    uploaded: true,
  };
  return { ...s, id: sample(s).id, target: sample(s).subdomain };
};
function rig(s) {
  const p = sample(s),
    domains = [],
    records = [],
    actions = [];
  const env = {
    PLAN_JSON: JSON.stringify(s),
    SITEY_OWNER: s.owner,
    PAGES_TOKEN: "only-pages",
  };
  let now = s.start;
  const make = (host) => {
    const row = {
      subdomain: host.split(".")[0],
      domain: "sitey.my",
      type: "CNAME",
      value: s.target,
      resource_id: randomBytes(16).toString("hex"),
      expires_at: new Date(now + 30 * DAY).toISOString(),
    };
    records.push(row);
    return { ...row, fqdn: host };
  };
  const bind = (host) => {
    const domain = {
      name: host,
      id: randomBytes(8).toString("hex"),
      status: "active",
    };
    domains.push(domain);
    return domain;
  };
  bind(s.host);
  make(s.host);
  let healthy = true;
  async function send(url, opts) {
    const u = new URL(url),
      method = opts.method ?? "GET",
      body = opts.body ? JSON.parse(opts.body) : null;
    if (method !== "GET")
      actions.push([
        u.hostname,
        method,
        body?.name ?? body?.subdomain ?? u.pathname,
      ]);
    if (u.hostname === "api.cloudflare.com") {
      assert.equal(opts.headers.authorization, "Bearer " + env.PAGES_TOKEN);
      const root =
        "/client/v4/accounts/" + s.account + "/pages/projects/" + s.name;
      assert.ok(u.pathname.startsWith(root));
      const path = u.pathname.slice(root.length);
      const ok = (result) => Response.json({ success: true, result });
      if (!path) return ok(p);
      if (path === "/domains")
        return ok(method === "POST" ? bind(body.name) : domains);
      const idx = domains.findIndex((d) => path === "/domains/" + d.name);
      assert.ok(idx >= 0);
      return ok(method === "DELETE" ? domains.splice(idx, 1)[0] : domains[idx]);
    }
    if (u.hostname === "sitey.my") {
      assert.equal(opts.headers.authorization, "Bearer " + s.owner);
      const ok = (data) => Response.json({ success: true, data });
      if (method === "GET") return ok({ subdomains: records });
      if (method === "POST") {
        assert.equal(body.value, s.target);
        return ok(make(body.subdomain + ".sitey.my"));
      }
      const idx = records.findIndex((r) =>
        u.pathname.endsWith("/" + r.subdomain + "/sitey.my"),
      );
      assert.ok(idx >= 0);
      return ok({
        deleted: true,
        fqdn: records.splice(idx, 1)[0].subdomain + ".sitey.my",
      });
    }
    assert.ok(!opts.headers);
    assert.equal(method, "GET");
    return new Response(
      healthy
        ? await proof(
            s.plan,
            "ready|" + u.hostname + "|" + u.pathname.split("/").pop(),
          )
        : "wrong",
    );
  }
  return {
    env,
    p,
    domains,
    records,
    actions,
    send,
    setHealthy: (x) => (healthy = x),
    run: (days) => {
      now = s.start + DAY * days;
      return rotate(env, now, send);
    },
  };
}
test("Sitey wrapped create reply retains ownership", async () => {
  const s = fresh(),
    p = sample(s);
  const api = async (path, body) => (path.endsWith("/domains") ? body : p);
  await provision(
    s,
    api,
    () => {},
    async () => ({
      success: true,
      data: {
        owner_token: "anon_test",
        expires_at: "2099-01-01",
        resource_id: "r",
        fqdn: s.host,
      },
    }),
    () => {},
  );
  assert.equal(s.owner, "anon_test");
  assert.equal(s.resource, "r");
});
test("two years of rotation, bounded records and no duplicate writes", async () => {
  const s = config(),
    r = rig(s);
  for (let d = 0; d < 731; d++) {
    const outcome = await r.run(d);
    if (d > 0 && d % 23 === 0) assert.equal(outcome, "waiting-dns");
    const n = r.actions.length;
    assert.equal(await r.run(d), "healthy");
    assert.equal(r.actions.length, n);
    assert.ok(r.records.length <= 2);
    assert.equal(r.domains.length, r.records.length);
    assert.ok(
      r.domains.some(
        (dmn) =>
          dmn.name === r.records[r.records.length - 1].subdomain + ".sitey.my",
      ),
    );
  }
  assert.equal(
    r.actions.filter((x) => x[0] === "sitey.my" && x[1] === "POST").length,
    31,
  );
});
test("DNS failure or unverified next host preserves old address", async () => {
  const s = config(),
    r = rig(s);
  await r.run(23);
  r.setHealthy(false);
  assert.equal(await r.run(31), "waiting-https");
  assert.equal(r.records.length, 2);
  assert.equal(r.domains.length, 2);
  r.setHealthy(true);
  assert.equal(await r.run(32), "retired-one");
  assert.equal(r.records.length, 1);
});
test("no action when project identity, hostname or CNAME target differs", async () => {
  for (const f of [
    (r) => (r.p.id = "wrong"),
    (r) => r.domains.push({ name: "unrelated.example" }),
    (r) => (r.records[0].value = "other.pages.dev"),
  ]) {
    const r = rig(config());
    f(r);
    await assert.rejects(r.run(23));
    assert.equal(r.actions.length, 0);
  }
});
test("release Worker verifies its host and rejects public default names", async (t) => {
  const s = config();
  s.start -= 24 * DAY;
  const current = await hostAt(s, 1);
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      cf: false,
      workers: [
        {
          name: "release",
          modules: true,
          compatibilityDate: "2026-12-01",
          script: readFileSync("pages/_worker.js", "utf8"),
          bindings: {
            ...env,
            HOST: s.host,
            PLAN_JSON: JSON.stringify({
              name: s.name,
              start: s.start,
              plan: s.plan,
            }),
          },
        },
      ],
    }),
  );
  t.after(() => mf.dispose());
  const send = (url) => mf.dispatchFetch(url);
  assert.equal(await verifyAddress(s, current, send), true);
  assert.equal(await verifyAddress(s, s.host, send), true);
  assert.equal(await verifyAddress(s, s.target, send), false);
  assert.equal(await verifyAddress(s, await hostAt(s, 2), send), false);
});
test("local mobile file carries no CF, signing or domain management token", async () => {
  const s = config();
  const html = await portal(s);
  for (const secret of [s.plan, s.owner, s.boot, s.id, s.account])
    assert.ok(!html.includes(secret));
  assert.ok(html.includes(s.secret));
  assert.ok(html.includes("tg://webproxy?server="));
  new vm.Script(html.match(/<script>([\s\S]+)<\/script>/)[1]);
});
test("private schedule install checks ownership, never passes Telegram key, no reset of existing schedules", async () => {
  const s = config(),
    project = sample(s);
  let schedule = [],
    meta;
  let writes = 0;
  const mock = async (url, opts) => {
    const u = new URL(url);
    const ok = (result) => Response.json({ success: true, result });
    if (opts.method !== "GET") writes++;
    if (u.pathname.endsWith("/settings"))
      return meta
        ? ok({ tags: meta.tags })
        : Response.json({ errors: [{ code: 10007 }] }, { status: 404 });
    if (u.pathname.includes("/pages/projects/")) return ok(project);
    if (u.pathname.endsWith("/subdomain")) {
      assert.equal(JSON.parse(opts.body).enabled, false);
      return ok({});
    }
    if (u.pathname.endsWith("/schedules")) {
      if (opts.method === "PUT") schedule = JSON.parse(opts.body);
      return ok({ schedules: schedule });
    }
    assert.ok(u.pathname.endsWith(s.name + "-calendar"));
    meta = JSON.parse(opts.body.get("metadata"));
    assert.ok(!JSON.stringify(meta).includes(s.secret));
    assert.ok(!JSON.stringify(meta).includes(s.boot));
    assert.equal(meta.bindings.length, 3);
    return ok({});
  };
  await install(s, "deploy", "pages", () => {}, mock);
  assert.ok(s.scheduler);
  assert.equal(schedule[0].cron, "17 * * * *");
  const before = writes;
  meta.tags = ["other"];
  await assert.rejects(install(s, "deploy", "pages", () => {}, mock));
  assert.equal(writes, before);
});

test("installer keeps a foreign schedule unchanged and rejects deployment secret reuse", async () => {
  const s = config(),
    writes = [];
  s.schedulerCreated = true;
  await assert.rejects(
    install(
      s,
      "X",
      "X",
      () => {},
      () => {
        throw Error("unexpected request");
      },
    ),
    /凭据/,
  );
  const answer = async (url, options) => {
    const path = new URL(url).pathname;
    if (options.method !== "GET") writes.push(path);
    const result = path.endsWith("/settings")
      ? { tags: ["tgplan-" + s.id] }
      : path.endsWith("/schedules")
        ? { schedules: [{ cron: "0 7 * * *" }] }
        : sample(s);
    return Response.json({ success: true, result });
  };
  await assert.rejects(
    install(s, "deploy", "pages", () => {}, answer),
    /定时计划/,
  );
  assert.equal(writes.length, 0);
});
test("no Cloudflare credentials or site management code embedded in Pages artifact", () => {
  const code = readFileSync("pages/_worker.js", "utf8");
  for (const text of [
    "PAGES_TOKEN",
    "SITEY_OWNER",
    "api.cloudflare.com",
    "api/v1/subdomains",
  ])
    assert.ok(!code.includes(text));
  const cron = readFileSync("cron/cron.js", "utf8");
  assert.ok(!cron.includes("TelegramWebProxy"));
  assert.ok(cron.includes("scheduled"));
});
test(
  "compiled cron in workerd creates exactly one pair after repeated scheduled triggers",
  { timeout: 20000 },
  async (t) => {
    const s = config();
    s.start -= 24 * DAY;
    const local = rig(s);
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        cf: false,
        workers: [
          {
            name: "tgcron",
            modules: true,
            compatibilityDate: "2026-12-01",
            script: readFileSync("cron/cron.js", "utf8"),
            bindings: local.env,
            outboundService: async (req) => {
              const opts = { method: req.method, body: await req.text() };
              if (req.headers.has("authorization"))
                opts.headers = {
                  authorization: req.headers.get("authorization"),
                };
              const resp = await local.send(req.url, opts);
              return new Response(await resp.text(), { status: resp.status });
            },
          },
        ],
      }),
    );
    t.after(() => mf.dispose());
    const w = await mf.getWorker("tgcron");
    for (let i = 0; i < 2; i++) {
      const ret = await w.scheduled({
        scheduledTime: Date.now(),
        cron: "17 * * * *",
      });
      assert.equal(ret.outcome, "ok");
    }
    assert.equal(local.actions.length, 2);
    assert.equal(local.records.length, 2);
  },
);

import { digest } from "./bot.js";
test(
  "full successful notification in two workerd isolates with a fake Telegram API and DC2",
  { timeout: 40000 },
  async (t) => {
    const s = config(),
      code = randomBytes(24).toString("base64url"),
      owner = 1234509;
    const plan = JSON.stringify({ name: s.name, start: s.start, plan: s.plan });
    const credentials = {
      BOT_TOKEN: "1556511:" + "z".repeat(35),
      BOT_NAME: "privateExampleBot",
      BOT_PLAN: plan,
      LINK_SECRET: s.secret,
      PAIR_DIGEST: await digest(code),
      PAIR_UNTIL: String(Date.now() + DAY),
    };
    const messages = [],
      attempts = [];
    const endpoint = diagnosticSource.replace(
      "=> route(req, env)",
      "=> new URL(req.url).hostname === 'api.telegram.org' ? fetch(req) : route(req, env)",
    );
    const mf3 = new Miniflare(
      convertV4MiniflareOptions({
        cf: false,
        workers: [
          {
            name: "notifier",
            modules: true,
            compatibilityDate: "2026-12-01",
            script: readFileSync("cron/bot.js", "utf8"),
            bindings: credentials,
            durableObjects: { INBOX: { className: "Inbox", useSQLite: true } },
            outboundService: "tgateway",
          },
          {
            name: "tgateway",
            modules: true,
            compatibilityDate: "2026-12-01",
            script: endpoint,
            bindings: { ...env, HOST: s.host, PLAN_JSON: plan },
            outboundService: async (req) => {
              assert.equal(new URL(req.url).origin, "https://api.telegram.org");
              const ok = (result) => Response.json({ ok: true, result });
              const method = new URL(req.url).pathname.split("/").at(-1);
              const body = await req.json();
              attempts.push(method);
              if (method === "getMe")
                return ok({
                  is_bot: true,
                  id: 1556511,
                  username: credentials.BOT_NAME,
                });
              if (method === "getWebhookInfo") return ok({ url: "" });
              if (method === "getUpdates")
                return ok(
                  body.offset
                    ? []
                    : [
                        {
                          update_id: 701,
                          message: {
                            text: "/start pair_" + code,
                            from: { id: owner, is_bot: false },
                            chat: { type: "private", id: owner },
                            date: Math.floor(Date.now() / 1000),
                          },
                        },
                      ],
                );
              if (method === "sendMessage") {
                messages.push(body);
                return ok({
                  chat: { id: owner, type: "private" },
                  message_id: 79,
                });
              }
              throw Error("unexpected call");
            },
          },
        ],
      }),
    );
    t.after(() => mf3.dispose());
    const notify = await mf3.getWorker("notifier");
    const ret = await notify.scheduled({
      scheduledTime: Date.now(),
      cron: "* * * * *",
    });
    assert.equal(ret.outcome, "ok");
    assert.deepEqual(attempts, [
      "getMe",
      "getWebhookInfo",
      "getUpdates",
      "sendMessage",
    ]);
    assert.equal(messages.length, 1);
    assert.ok(messages[0].text.includes(s.host));
    assert.equal(
      messages[0].reply_markup.inline_keyboard[0][0].url,
      "https://t.me/webproxy?server=" + s.host + "&secret=" + s.secret,
    );
  },
);
