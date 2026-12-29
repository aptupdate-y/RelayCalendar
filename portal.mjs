import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostAt, proof, slot, PERIOD, DAY } from "./rotation.js";
import { lookup } from "./bot.js";

function render(data) {
  const safe = JSON.stringify(data).replaceAll("<", "\\u003c");
  return readFileSync(new URL("address.html", import.meta.url), "utf8").replace(
    "/*DATA*/null",
    () => safe,
  );
}
export async function portal(s, now = Date.now()) {
  if (!/^[a-f0-9]{32}$/.test(s.secret)) throw Error("Secret 无效");
  const entries = [],
    first = slot(s, now);
  for (let i = Math.max(first - 1, 0); i < first + 52; i++) {
    const host = await hostAt(s, i),
      nonce = randomBytes(16).toString("hex"),
      from = s.start + i * PERIOD;
    entries.push({
      host,
      nonce,
      signed: await proof(s.plan, "ready|" + host + "|" + nonce),
      n: i + 1,
      from,
      until: from + 28 * DAY,
    });
  }
  return render({
    entries,
    secret: s.secret,
    bot: s.bot?.installed ? lookup(s.bot.name) : "",
    demo: false,
  });
}
export function demo() {
  const from = Date.UTC(2026, 11, 26, 1, 30);
  return render({
    entries: ["june", "ocean", "maple"].map((h, i) => ({
      host: "tg-" + h + ".example",
      n: i + 4,
      from: from + (i - 1) * PERIOD,
      until: from + (i - 1) * PERIOD + 28 * DAY,
    })),
    demo: true,
    at: from + DAY,
    bot: "demo",
    secret: "",
  });
}
const stamp = (t) => new Date(t).toISOString().replace(/[:-]|\.\d{3}/g, "");
function fold(s) {
  let line = "",
    lines = [];
  for (const c of s) {
    if (Buffer.byteLength(line + c) > 75) {
      lines.push(line);
      line = " ";
    }
    line += c;
  }
  return lines.concat(line).join("\r\n");
}
export async function calendar(s, now = Date.now()) {
  const first = slot(s, now);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Personal WEB//Address plan 1.2//ZH",
    "CALSCALE:GREGORIAN",
    "X-WR-CALNAME:WEB 地址计划",
  ];
  for (let i = first; i < first + 52; i++) {
    const host = await hostAt(s, i),
      from = s.start + i * PERIOD;
    lines.push(
      "BEGIN:VEVENT",
      "UID:" + stamp(from) + "@" + host,
      "DTSTAMP:" + stamp(now),
      "DTSTART:" + stamp(from),
      "DTEND:" + stamp(from + 15 * 60000),
      "TRANSP:TRANSPARENT",
      "CLASS:PRIVATE",
      "SUMMARY:WEB 候选地址 · 第 " + (i + 1) + " 期 · " + host,
      "DESCRIPTION:计划时间和地址仅供查询。请通过私人地址簿或机器人验证成功后再添加。",
      "END:VEVENT",
    );
  }
  return lines.concat("END:VCALENDAR", "").map(fold).join("\r\n");
}
