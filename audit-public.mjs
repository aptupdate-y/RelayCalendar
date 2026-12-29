// Check the actual staged blobs. Never echo a matching value or a source line.
import { execFileSync } from "node:child_process";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
if (process.argv.includes("--install")) {
  const {writeFileSync, mkdirSync} = await import("node:fs");
  const {dirname} = await import("node:path");
  const hook = git("rev-parse", "--git-path", "hooks/pre-commit").trim();
  mkdirSync(dirname(hook), {recursive:true});
  writeFileSync(hook, "#!/bin/sh\nexec node audit-public.mjs\n", {flag:"wx", mode:0o755});
  console.log("Installed pre-commit check.");
  process.exit(0);
}
const files = git("ls-files", "--stage", "-z").split("\0").filter(Boolean);
const rules = [
  ["private output", /(?:^|\/)(?:private|node_modules|\.wrangler|\.cloudflare|cron|dist|coverage|\.env[^/]*|\.dev\.vars[^/]*|\.npmrc|state\.json[^/]*|Pair\..*|Telegram\..*|TG-WEB\..*|Preview\.html|pages)(?:\/|$)/i],
  ["unsafe file", /\.(?:key|pem|jwk|p12|pfx|sqlite\d*|db|zip|7z|gz|ics|har|log|tmp|bak|bundle)$/i],
];
const checks = [
  ["private key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ["Telegram bot credential", /\b\d{5,16}:[\w-]{30,100}/],
  ["pairing code", /pair_[\w-]{32}/],
  ["private link", /[?&]secret=(?:dd)?[a-f0-9]{32}/i],
  ["provider credential", /\b(?:cfat_|cfut_|anon_|gh[pousr]_|github_pat_)[\w.~-]{15,}/i],
  ["credential literal", /\b(?:token|password|secret|api_key|bot_token|pages_token|boot|owner|plan|authorization)["']?\s*[:=]\s*["'][^"'\r\n]{20,}["']/i],
  ["bearer token", /Bearer\s+[\w.~-]{20,}/i],
  ["deployment ID or key", /\b(?:[0-9a-f]{32}|[0-9a-f]{64})\b/i],
  ["deployment hostname", /\btg-(?!0123456789abcd\b|0{14}\b)[0-9a-f]{14}\b/i],
  ["URL credential", /https?:\/\/[^/\s]+:[^/\s]+@/i],
];
let failures = 0;
for (const entry of files) {
  const [,mode,oid,stage,path] = /^(\d+) ([0-9a-f]+) (\d+)\t([\s\S]+)$/.exec(entry);
  function block(reason) {
    failures++;
    console.error("Blocked", JSON.stringify(path), "—", reason);
  }
  if (!/^100(644|755)$/.test(mode) || stage !== "0") { block("file mode"); continue; }
  for (const [name, pattern] of rules) if (pattern.test(path)) block(name);
  const body = git("cat-file", "blob", oid);
  if (body.includes("\0")) block("binary file");
  for (const [name, pattern] of checks) if (pattern.test(body)) block(name);
}
if (!files.length || failures) process.exit(1);
console.log("Staged source checks passed for", files.length, "files.");
