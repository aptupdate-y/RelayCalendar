import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { demo } from "./portal.mjs";
import { copyFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
mkdirSync("pages", { recursive: true });
writeFileSync("pages/robots.txt", "User-agent: *\nDisallow: /\n");
mkdirSync("cron", { recursive: true });
for (const [config, name, to] of [
  ["local.jsonc", "worker.js", "pages/_worker.js"],
  ["cron-local.jsonc", "cron-entry.js", "cron/cron.js"],
  ["bot-local.jsonc", "bot-entry.js", "cron/bot.js"],
]) {
  const wrangler = join(
    dirname(require.resolve("wrangler/package.json")),
    "bin",
    "wrangler.js",
  );
  const r = spawnSync(
    process.execPath,
    [
      wrangler,
      "deploy",
      "--dry-run",
      "-c",
      config,
      "--outdir",
      ".wrangler/release",
    ],
    {
      stdio: "inherit",
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) =>
          !/^(TG_|CF_|CLOUDFLARE_|GITHUB_|GH_)|TOKEN|SECRET|PASSWORD/i.test(k)
        )),
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_HIDE_BANNER: "true",
      },
    },
  );
  if (r.status !== 0) process.exit(1);
  copyFileSync(".wrangler/release/" + name, to);
}

writeFileSync("Preview.html", demo());
