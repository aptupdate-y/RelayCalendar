import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  lstatSync,
  renameSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import { checkLatest, writeKit } from "./check.mjs";
import { activate, hidden } from "./activate.mjs";
import { install } from "./scheduler.mjs";
import { unwrap, sitey as owned } from "./rotation.js";
const require = createRequire(import.meta.url);
const rand = (n) => randomBytes(n).toString("hex");
const validId = (id) => /^[a-f0-9]{32}$/i.test(id);
function cli(args, capture = false, extra = {}) {
  const path = join(
    dirname(require.resolve("wrangler/package.json")),
    "bin",
    "wrangler.js",
  );
  const r = spawnSync(process.execPath, [path, ...args], {
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit",
    env: {
      ...process.env,
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_HIDE_BANNER: "true",
      ...extra,
    },
  });
  if (capture) return r.status === 0 ? JSON.parse(r.stdout).token : null;
  if (r.status !== 0) throw Error("Wrangler 操作失败，已停止");
}
async function cf(token, path, body) {
  const res = await fetch("https://api.cloudflare.com/client/v4" + path, {
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    method: body ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const r = await res.json();
  if (!res.ok || !r.success)
    throw Error(
      "Cloudflare " +
        res.status +
        " / " +
        (r.errors?.[0]?.code ?? "请求失败") +
        " " +
        path.split("/").pop(),
    );
  return r.result;
}
async function sitey(label, target) {
  const r = await fetch("https://sitey.my/api/v1/subdomains", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(25000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      subdomain: label,
      domain: "sitey.my",
      type: "CNAME",
      value: target,
    }),
  });
  if (!r.ok)
    throw Error("Sitey 创建失败，HTTP " + r.status + "。未替换任何现有记录。");
  return unwrap(await r.json());
}
async function pick(token) {
  if (
    process.env.CLOUDFLARE_ACCOUNT_ID &&
    validId(process.env.CLOUDFLARE_ACCOUNT_ID)
  )
    return process.env.CLOUDFLARE_ACCOUNT_ID;
  const accounts = await cf(token, "/accounts?per_page=50");
  if (!accounts.length) throw Error("没有可用账号");
  if (accounts.length === 1) return accounts[0].id;
  accounts.forEach((a, i) => console.log(i + 1, a.name, a.id.slice(-6)));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return accounts[Number(await rl.question("选择目标账号序号 > ")) - 1]?.id;
  } finally {
    rl.close();
  }
}
export async function provision(s, api, upload, dns, save) {
  if (
    !validId(s.account) ||
    !/^tg-[0-9a-f]{14}$/.test(s.name) ||
    s.host !== s.name + ".sitey.my"
  )
    throw Error("项目标识不合法");
  const root = "/accounts/" + s.account + "/pages/projects",
    current = root + "/" + s.name;
  const binding = (value, type = "secret_text") => ({ type, value });
  if (!s.id) {
    if (s.started)
      throw Error(
        "上次创建结果不确定，已停止以避免覆盖。请在控制台核实 " + s.name,
      );
    s.started = true;
    save();
    const p = await api(root, {
      name: s.name,
      production_branch: "main",
      deployment_configs: {
        production: {
          compatibility_date: "2026-12-01",
          env_vars: {
            HOST: binding(s.host, "plain_text"),
            SECRET: binding(s.secret),
            BOOT: binding(s.boot),
            ...(s.auto
              ? {
                  PLAN_JSON: binding(
                    JSON.stringify({
                      name: s.name,
                      start: s.start,
                      plan: s.plan,
                    }),
                  ),
                }
              : {}),
          },
        },
      },
    });
    if (
      !p.id ||
      p.name !== s.name ||
      !/^[a-z0-9-]+\.pages\.dev$/.test(p.subdomain)
    )
      throw Error("项目创建回执异常");
    s.id = p.id;
    s.target = p.subdomain;
    save();
  }
  const p = await api(current);
  if (
    p.id !== s.id ||
    p.name !== s.name ||
    p.subdomain !== s.target ||
    p.production_branch !== "main"
  )
    throw Error("项目身份变化，停止操作");
  if (!s.uploaded) {
    if (p.latest_deployment || p.canonical_deployment)
      throw Error("发现未记录的部署，停止覆盖");
    await upload();
    s.uploaded = true;
    save();
  }
  if (!s.domainAdded) {
    const d = await api(current + "/domains", { name: s.host });
    if (d.name !== s.host) throw Error("域名绑定回执异常");
    s.domainAdded = true;
    save();
  }
  if (!s.owner) {
    const rec = unwrap(await dns(s.name, s.target));
    s.owner = rec.owner_token;
    s.resource = rec.resource_id;
    s.expires = rec.expires_at;
    s.fqdn = rec.fqdn;
    save();
  }
  if (s.owner && !s.resource) {
    const data = await owned(s.owner);
    const matched = data.subdomains.find(
      (v) =>
        v.domain === "sitey.my" &&
        v.subdomain === s.name &&
        v.type === "CNAME" &&
        v.value === s.target,
    );
    if (matched) {
      s.resource = matched.resource_id;
      s.expires = matched.expires_at;
      save();
    }
  }
  if (
    !s.owner ||
    s.fqdn !== s.host ||
    !s.expires ||
    (s.auto && !s.owner.startsWith("anon_"))
  )
    throw Error("请核对 Sitey 域名回执");
}
async function run() {
  process.chdir(dirname(fileURLToPath(import.meta.url)));
  if (
    readdirSync("pages").sort().join() !== "_worker.js,robots.txt" ||
    ["_worker.js", "robots.txt"].some((n) => !lstatSync("pages/" + n).isFile())
  )
    throw Error("发布目录有额外内容或缺文件，停止上传");
  mkdirSync("private", { recursive: true, mode: 0o700 });
  const f = "private/state.json";
  const botOnly =
    process.argv.includes("--enable-bot") ||
    process.argv.includes("--new-pair");
  if (botOnly && !existsSync(f)) throw Error("请先在本目录运行 Deploy.cmd");
  if (!existsSync(f)) {
    const name = "tg-" + rand(7);
    writeFileSync(
      f,
      JSON.stringify({
        name,
        host: name + ".sitey.my",
        auto: !process.argv.includes("--single"),
        plan: rand(32),
        secret: rand(16),
        boot: rand(32),
      }),
      { flag: "wx", mode: 0o600 },
    );
  }
  const s = JSON.parse(readFileSync(f, "utf8"));
  const save = () => {
    writeFileSync(f + ".tmp", JSON.stringify(s, null, 2), { mode: 0o600 });
    renameSync(f + ".tmp", f);
  };
  if (botOnly && !s.scheduler) throw Error("请先完成轮换任务部署");
  const botKey = process.env.TG_BOT_TOKEN?.trim();
  delete process.env.TG_BOT_TOKEN;
  if (s.owner && (!s.auto || s.scheduler) && !botOnly) return checkLatest(s);
  if (botOnly && s.bot?.installed && !process.argv.includes("--new-pair")) {
    await activate(s, null, null, save);
    await writeKit(s);
    return;
  }
  if (s.auto && s.started && !s.start) throw Error("未找到本项目的轮换计划");
  let pagesToken = process.env.TG_PAGES_TOKEN?.trim();
  delete process.env.TG_PAGES_TOKEN;
  if (s.auto && !botOnly) {
    pagesToken =
      pagesToken ||
      hidden("请单独输入目标账号的 Cloudflare Pages 编辑令牌，输入不会显示。");
    if (!/^[A-Za-z0-9._~-]{20,256}$/.test(pagesToken || ""))
      throw Error("缺少独立的 Pages 编辑令牌 TG_PAGES_TOKEN，未继续部署");
  }
  if (!/^tg-[a-f0-9]{14}$/.test(s.name)) throw Error("本地项目名不合法");
  let token = process.env.CLOUDFLARE_API_TOKEN;
  const profile = ["--profile", s.name];
  if (!token) token = cli(["auth", "token", "--json", ...profile], true);
  if (!token) {
    console.log(
      "请在打开的 Cloudflare 官方授权页选择目标账号。需要用户与账号只读、Pages 管理。自动轮换另需 Workers 脚本管理。",
    );
    cli([
      "auth",
      "create",
      s.name,
      "--scopes",
      "account:read",
      "user:read",
      "pages:write",
      ...(s.auto ? ["workers_scripts:write"] : []),
    ]);
    token = cli(["auth", "token", "--json", ...profile], true);
  }
  if (!token) throw Error("未获得部署授权");
  if (!s.account) {
    s.account = await pick(token);
    save();
  }
  if (!validId(s.account)) throw Error("账号选择无效");
  if (botOnly) {
    await activate(s, token, botKey, save, process.argv.includes("--new-pair"));
    await writeKit(s);
    return;
  }
  if (s.auto) {
    if (token === pagesToken) throw Error("请使用独立的 Pages 令牌");
    if (!s.started) {
      await cf(
        pagesToken,
        "/accounts/" + s.account + "/pages/projects?per_page=1",
      );
      s.start = Date.now();
      save();
    }
  }
  console.log("检查独立 Pages 项目 " + s.name);
  const upload = () =>
    cli(
      [
        "pages",
        "deploy",
        "pages",
        "--project-name",
        s.name,
        "--branch",
        "main",
        "--no-bundle",
        "--commit-dirty=true",
      ],
      false,
      {
        CLOUDFLARE_API_TOKEN: token,
        CLOUDFLARE_ACCOUNT_ID: s.account,
        CI: "true",
      },
    );
  await provision(s, (p, b) => cf(token, p, b), upload, sitey, save);
  console.log("等待独立地址的 DNS 与证书生效。域名到期时间 " + s.expires);
  if (s.auto && !s.scheduler) await install(s, token, pagesToken, save);
  if (s.auto) {
    await writeKit(s);
    if (!process.argv.includes("--no-bot")) {
      try {
        await activate(s, token, botKey, save);
      } catch (e) {
        console.error(
          "通知未就绪，现有部署保留。请用 EnableBot.cmd 补装。",
          e.message,
        );
      }
    }
  }
  await checkLatest(s, 30);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  run().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
