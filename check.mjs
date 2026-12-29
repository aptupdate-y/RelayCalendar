import { sitey, slot, hostAt, isOurs, verifyAddress } from "./rotation.js";
import { portal, calendar } from "./portal.mjs";
import {
  createHmac,
  createCipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
const request = (url, opts) =>
  fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(12000),
    ...opts,
  });
const auth = (t) => ({ authorization: "Bearer " + t });
export async function writeKit(s) {
  writeFileSync("private/Telegram.ics", await calendar(s), { mode: 0o600 });
  writeFileSync("private/Telegram.html", await portal(s), { mode: 0o600 });
  console.log("私人入口已保存为 private/Telegram.html。");
}
export async function checkLatest(s, attempts = 1) {
  if (!s.auto) return probe(s, attempts);
  await writeKit(s);
  const { subdomains } = await sitey(s.owner);
  const n = slot(s);
  for (const i of [n, n - 1]) {
    if (i < 0) break;
    const host = await hostAt(s, i);
    const row = subdomains.find(
      (r) =>
        isOurs(s, r) &&
        r.subdomain + ".sitey.my" === host &&
        Date.parse(r.expires_at) > Date.now(),
    );
    if (!row) continue;
    try {
      await probe({ ...s, host, expires: row.expires_at }, attempts);
      return;
    } catch (e) {
      console.error(e.message);
    }
  }
  throw Error("没有通过验证的地址。请检查域名状态和轮换任务。");
}
export async function probe(s, attempts = 1) {
  const { host, secret, expires } = s;
  if (
    !/^tg-[a-f0-9]{14}\.sitey\.my$/.test(host) ||
    !/^[0-9a-f]{32}$/.test(secret)
  )
    throw Error("本地参数不合法");
  if (!expires || !(Date.parse(expires) > Date.now()))
    throw Error("地址到期或缺少到期时间。请先核实域名所有权。");
  const base = "https://" + host;
  let ready = false;
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await request(base + "/health");
      if (r.status === 200 && (await r.json()).ok === true) {
        ready = true;
        break;
      }
    } catch {}
    if (i + 1 < attempts) await sleep(5000);
  }
  if (!ready)
    throw Error(
      "域名、证书或网络尚未就绪。请稍后运行 Check.cmd，勿重复创建项目。",
    );
  if (s.auto && !(await verifyAddress(s, host))) throw Error("入口身份未通过");
  console.log("HTTPS 正常，正在检查 WEB 握手");
  const key = Buffer.from(secret, "hex");
  const cap = createHmac("sha256", key)
    .update("tdesktop-web-proxy-bridge-v1\n" + host)
    .digest("base64url");
  const page = await request(base + "/?bridge=" + cap);
  const boot = (await page.text()).match(/boot="([\w-]{43})"/)?.[1];
  if (!boot) throw Error("WEB 桥接页未通过验证");
  const sess = base + "/api/v1/session";
  const res = await request(sess, {
    method: "POST",
    headers: { ...auth(boot), "Content-Type": "application/octet-stream" },
    body: Buffer.from("100000000000000101", "hex"),
  });
  const token = res.headers.get("x-session-token");
  if (
    !token ||
    res.headers.get("x-carrier-mode") !== "websocket-lanes" ||
    Buffer.from(await res.arrayBuffer()).toString("hex") !== "1100000000000000"
  )
    throw Error("未收到 WELCOME");
  try {
    await upstream(host, key, token);
  } finally {
    await request(sess, { method: "DELETE", headers: auth(token) }).catch(
      () => {},
    );
  }
  console.log(
    "已收到 Telegram DC2 返回的匹配随机数。请在 Telegram 内再测试消息和媒体。",
  );
  const link = "tg://webproxy?server=" + host + "&secret=" + secret;
  writeFileSync(
    "private/Telegram.txt",
    [
      "Telegram WEB",
      "Server = " + host,
      "Secret = " + secret,
      link,
      "https://t.me/webproxy?server=" + host + "&secret=" + secret,
      "Sitey expiry = " + expires,
    ].join("\r\n"),
    { mode: 0o600 },
  );
  console.log(
    "私人导入链接和手填参数已保存到 private/Telegram.txt，请勿分享。",
  );
}
export function upstream(host, key, token, Socket = WebSocket) {
  return new Promise((resolve, reject) => {
    const ws = new Socket(
      "wss://" + host + "/api/v1/ws",
      "tproxy-lane-v1." + token + ".1",
    );
    ws.binaryType = "arraybuffer";
    let done = false,
      received = Buffer.alloc(0),
      down;
    const nonce = randomBytes(16);
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      if (err) reject(Error(err));
      else resolve();
    };
    const timer = setTimeout(() => finish("Telegram 连接超时"), 25000);
    ws.onclose = ws.onerror = () =>
      finish("WebSocket 或 Telegram 上游连接中断");
    ws.onopen = () => {
      let h;
      do {
        h = randomBytes(64);
      } while (
        h[0] === 239 ||
        ["HEAD", "POST", "GET ", "OPTI"].includes(h.toString("ascii", 0, 4)) ||
        !h.readUInt32LE(4)
      );
      h.fill(0xee, 56, 60);
      h.writeInt16LE(2, 60);
      const mat = h.subarray(8, 56);
      const cipher = (m) =>
        createCipheriv(
          "aes-256-ctr",
          createHash("sha256").update(m.subarray(0, 32)).update(key).digest(),
          m.subarray(32),
        );
      const up = cipher(mat);
      down = cipher(Buffer.from(mat).reverse());
      const hdr = up.update(h);
      h.copy(hdr, 0, 0, 56);
      const pkt = Buffer.alloc(44);
      pkt.writeUInt32LE(40);
      pkt.writeBigUInt64LE(
        ((BigInt(Date.now()) * 4294967296n) / 1000n) & ~3n,
        12,
      );
      pkt.writeUInt32LE(20, 20);
      pkt.writeUInt32LE(0xbe7e8ef1, 24);
      nonce.copy(pkt, 28);
      ws.send(Buffer.from([1, 0, 0, 1, 0, 0, 0, 0]));
      ws.send(
        Buffer.concat([
          Buffer.from([2, 0, 0, 1, 0, 0, 0, 108]),
          hdr,
          up.update(pkt),
        ]),
      );
    };
    ws.onmessage = (e) => {
      const b = Buffer.from(e.data);
      if (
        b.length < 8 ||
        b.readUIntBE(1, 3) !== 1 ||
        b.readUInt32BE(4) !== b.length - 8
      )
        return finish("返回帧错误");
      if (b[0] === 4) return;
      if (b[0] !== 2 || b.length > 65536) return finish("未收到 Telegram 数据");
      received = Buffer.concat([received, down.update(b.subarray(8))]);
      if (received.length >= 44)
        finish(
          received.readUInt32LE(24) === 0x05162463 &&
            received.subarray(28, 44).equals(nonce)
            ? null
            : "Telegram 应答不匹配",
        );
    };
  });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await checkLatest(JSON.parse(readFileSync("private/state.json", "utf8")));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
