// The scheduled Worker has no fetch handler or Telegram credentials.
// The first hostname is the project's name. Each later slot is deterministic.
export const DAY = 86400000,
  PERIOD = 23 * DAY;
const goodName = /^tg-[0-9a-f]{14}$/;
export function validate(s) {
  if (
    !goodName.test(s.name) ||
    !/^[a-f0-9]{64}$/.test(s.plan) ||
    !Number.isSafeInteger(s.start) ||
    s.start < 1700000000000 ||
    s.start > 4102444800000
  )
    throw Error("plan");
}
export function slot(s, now = Date.now()) {
  validate(s);
  return Math.max(0, Math.floor((now - s.start) / PERIOD));
}
export async function proof(plan, txt) {
  const te = new TextEncoder();
  const k = await crypto.subtle.importKey(
    "raw",
    te.encode(plan),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const out = await crypto.subtle.sign("HMAC", k, te.encode(txt));
  return Array.from(new Uint8Array(out), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
}
const cache = new Map();
export async function label(s, i) {
  validate(s);
  if (!Number.isInteger(i) || i < 0 || i > 10000) throw Error("slot");
  if (i === 0) return s.name;
  const context = "host|" + s.name + "|" + s.start + "|" + i;
  const k = s.plan + context;
  if (cache.has(k)) return cache.get(k);
  const value = "tg-" + (await proof(s.plan, context)).slice(0, 14);
  if (cache.size > 512) cache.clear();
  cache.set(k, value);
  return value;
}
export async function hostAt(s, i) {
  return (await label(s, i)) + ".sitey.my";
}
export async function validHost(s, host, now = Date.now()) {
  if (!/^tg-[0-9a-f]{14}\.sitey\.my$/.test(host)) return false;
  const i = slot(s, now);
  return (
    host === (await hostAt(s, i)) ||
    (i > 0 && host === (await hostAt(s, i - 1)))
  );
}
export function unwrap(value) {
  if (!value || value.error || value.success === false)
    throw Error("provider-response");
  return value.data ?? value;
}
export async function verifyAddress(s, host, send = fetch) {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const r = await send("https://" + host + "/ready/" + nonce, {
    signal: AbortSignal.timeout(10000),
    redirect: "manual",
  });
  return (
    r.status === 200 &&
    (await r.text()) === (await proof(s.plan, "ready|" + host + "|" + nonce))
  );
}
export async function sitey(
  owner,
  method = "GET",
  labelName,
  target,
  send = fetch,
) {
  if (!/^anon_[a-zA-Z0-9._~-]+$/.test(owner)) throw Error("sitey-token");
  if (!["GET", "POST", "DELETE"].includes(method)) throw Error("method");
  if (method !== "GET" && !goodName.test(labelName)) throw Error("name");
  const url =
    "https://sitey.my/api/v1/subdomains" +
    (method === "DELETE" ? "/" + labelName + "/sitey.my" : "");
  const r = await send(url, {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(18000),
    headers: {
      authorization: "Bearer " + owner,
      "content-type": "application/json",
    },
    body:
      method === "POST"
        ? JSON.stringify({
            type: "CNAME",
            domain: "sitey.my",
            subdomain: labelName,
            value: target,
          })
        : undefined,
  });
  if (!r.ok) throw Error("sitey-" + r.status);
  return unwrap(await r.json());
}
export function isOurs(s, row) {
  return (
    row.domain === "sitey.my" &&
    goodName.test(row.subdomain) &&
    row.type === "CNAME" &&
    row.value === s.target &&
    Number.isFinite(Date.parse(row.expires_at))
  );
}
export async function rotate(env, now = Date.now(), send = fetch) {
  const s = JSON.parse(env.PLAN_JSON);
  validate(s);
  if (
    !/^[a-f0-9]{32}$/.test(s.account) ||
    !/^[a-f0-9-]{32,36}$/.test(s.id) ||
    !/^[a-z0-9-]+\.pages\.dev$/.test(s.target) ||
    !env.PAGES_TOKEN
  )
    throw Error("project");
  const base =
    "https://api.cloudflare.com/client/v4/accounts/" +
    s.account +
    "/pages/projects/" +
    s.name;
  const cf = async (suffix = "", method = "GET", body) => {
    const r = await send(base + suffix, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
      headers: {
        authorization: "Bearer " + env.PAGES_TOKEN,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw Error("pages-" + r.status);
    const obj = await r.json();
    if (!obj.success || obj.result_info?.total_pages > 1)
      throw Error("pages-result");
    return obj.result;
  };
  const project = async () => {
    const p = await cf();
    if (
      p.id !== s.id ||
      p.name !== s.name ||
      p.subdomain !== s.target ||
      p.production_branch !== "main"
    )
      throw Error("identity");
  };
  await project();
  const list = async () => {
    const rows = (await sitey(env.SITEY_OWNER, "GET", null, null, send))
      .subdomains;
    if (!Array.isArray(rows) || rows.some((row) => !isOurs(s, row)))
      throw Error("ownership");
    return rows;
  };
  const records = await list();
  const domains = await cf("/domains?per_page=25");
  const i = slot(s, now),
    name = await label(s, i),
    host = name + ".sitey.my";
  // Permit only addresses derived for THIS deployment, never a suffix match.
  const expected = new Map();

  for (let j = 0; j <= i; j++) expected.set(await hostAt(s, j), j);
  if (
    !Array.isArray(domains) ||
    domains.some((d) => !expected.has(d.name)) ||
    records.some((d) => !expected.has(d.subdomain + ".sitey.my"))
  )
    throw Error("foreign-record");
  const row = records.find((d) => d.subdomain === name);
  const domain = domains.find((d) => d.name === host);
  if (!domain || !row) {
    if (i === 0) throw Error("initial-record-missing");
    if (!domain) {
      if (row) throw Error("missing-binding");
      if (records.length >= 5) throw Error("sitey-quota");
      const d = await cf("/domains", "POST", { name: host });
      if (d.name !== host) throw Error("binding-response");
    }
    if (!row) {
      const created = await sitey(
        env.SITEY_OWNER,
        "POST",
        name,
        s.target,
        send,
      );
      if (
        created.fqdn !== host ||
        created.value !== s.target ||
        created.type !== "CNAME" ||
        !(Date.parse(created.expires_at) > now)
      )
        throw Error("unexpected-record");
    }
    return "waiting-dns";
  }
  if (
    domain.status !== "active" ||
    Date.parse(row.expires_at) <= now ||
    !(await verifyAddress(s, host, send))
  )
    return "waiting-https";
  // Never remove a valid lease or a foreign record. Re-read ownership before deletion.
  for (const old of domains) {
    const j = expected.get(old.name);
    if (j >= i) continue;
    const candidate = records.find(
      (d) => d.subdomain + ".sitey.my" === old.name,
    );
    if (candidate && Date.parse(candidate.expires_at) > now) continue;
    if (!candidate && now < s.start + j * PERIOD + 33 * DAY) continue;
    await project();
    const fresh = (await list()).find(
      (d) => d.subdomain + ".sitey.my" === old.name,
    );
    const current = await cf("/domains/" + old.name);
    if (current.name !== old.name || !old.id || current.id !== old.id)
      throw Error("binding-identity");
    if (fresh) {
      if (
        !candidate ||
        !fresh.resource_id ||
        fresh.resource_id !== candidate.resource_id ||
        Date.parse(fresh.expires_at) > now
      )
        continue;
      const del = await sitey(
        env.SITEY_OWNER,
        "DELETE",
        fresh.subdomain,
        null,
        send,
      );
      if (del.fqdn !== old.name || del.deleted !== true)
        throw Error("retirement");
    }
    await cf("/domains/" + old.name, "DELETE");
    return "retired-one";
  }
  return "healthy";
}
export default {
  async scheduled(_controller, env) {
    if (!env.PAGES_TOKEN) return;
    try {
      const result = await rotate(env);
      console.log(result);
      if (result === "waiting-https") throw Error(result);
    } catch (err) {
      const msg = String(err?.message);
      throw Error(
        /^[a-z0-9-]{1,40}$/.test(msg) ? msg : "scheduled-check-failed",
      );
    }
  },
};
