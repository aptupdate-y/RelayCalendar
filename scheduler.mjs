import { readFileSync } from "node:fs";
import { validate } from "./rotation.js";
export async function install(s, deployToken, pagesToken, save, send = fetch) {
  validate(s);
  const deferred = pagesToken === null;
  if (
    !/^[0-9a-f]{32}$/.test(s.account) ||
    !/^[0-9a-f-]{32,36}$/.test(s.id) ||
    !s.owner?.startsWith("anon_") ||
    !s.domainAdded ||
    !s.uploaded ||
    (!deferred && !pagesToken) ||
    pagesToken === deployToken
  )
    throw Error("拒绝复用部署凭据或未完成的项目");
  const base = "https://api.cloudflare.com/client/v4/accounts/" + s.account;
  const name = s.name + "-calendar",
    path = "/workers/scripts/" + name;
  async function api(route, method = "GET", data, token = deployToken) {
    const form = data instanceof FormData;
    const r = await send(base + route, {
      method,
      redirect: "error",
      headers: {
        authorization: "Bearer " + token,
        ...(form ? {} : { "content-type": "application/json" }),
      },
      body: form ? data : JSON.stringify(data),
      signal: AbortSignal.timeout(45000),
    });
    const reply = await r.json();
    if (
      route === path + "/settings" &&
      r.status === 404 &&
      reply.errors?.some((e) => e.code === 10007)
    )
      return null;
    if (!r.ok || !reply.success)
      throw Error(
        "CF 定时器配置失败 " +
          r.status +
          " / " +
          String(reply.errors?.[0]?.code ?? "unknown"),
      );
    return reply.result;
  }
  const p = await api(
    "/pages/projects/" + s.name,
    "GET",
    undefined,
    deferred ? deployToken : pagesToken,
  );
  if (
    p.id !== s.id ||
    p.name !== s.name ||
    p.subdomain !== s.target ||
    p.production_branch !== "main"
  )
    throw Error("项目 ID 或授权不匹配");
  const tag = "tgplan-" + s.id.replaceAll("-", "");
  const owns = (settings) => settings?.tags?.includes(tag);
  const settings = await api(path + "/settings");
  if (settings && (!s.schedulerCreated || !owns(settings)))
    throw Error("发现同名 Worker，已停止");
  if (!settings) {
    if (s.schedulerCreated) throw Error("定时器身份不明，停止");
    const { account, id, name: projectName, plan, start, target } = s;
    const secrets = {
      PLAN_JSON: JSON.stringify({
        account,
        id,
        name: projectName,
        plan,
        start,
        target,
      }),
      SITEY_OWNER: s.owner,
      ...(deferred?{}:{PAGES_TOKEN: pagesToken}),
    };
    const data = new FormData();
    data.append(
      "metadata",
      JSON.stringify({
        main_module: "cron.js",
        compatibility_date: "2026-12-01",
        tags: [tag],
        bindings: Object.entries(secrets).map(([name, text]) => ({
          type: "secret_text",
          name,
          text,
        })),
      }),
    );
    data.append(
      "cron.js",
      new Blob([readFileSync(new URL("./cron/cron.js", import.meta.url))], {
        type: "application/javascript+module",
      }),
      "cron.js",
    );
    await api(path, "PUT", data);
    s.schedulerCreated = true;
    save();
    if (!owns(await api(path + "/settings")))
      throw Error("定时器标记未确认，请稍后再试");
  }
  const cron = "17 * * * *";
  const read = await api(path + "/schedules");
  const list = read.schedules ?? read;
  if (!Array.isArray(list) || list.some((x) => x.cron !== cron))
    throw Error("发现未知定时计划，不修改");
  await api(path + "/subdomain", "POST", {
    enabled: false,
    previews_enabled: false,
  });
  if (!list.length) await api(path + "/schedules", "PUT", [{ cron }]);
  const final = await api(path + "/schedules");
  if (!(final.schedules ?? final).some((x) => x.cron === cron))
    throw Error("定时任务尚未确认");
  s.scheduler = true;
  if (deferred) s.waitingForPagesSecret = true;
  save();
  console.log("定时器已登记，每小时运行一次。");
}
