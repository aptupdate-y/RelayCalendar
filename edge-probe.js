// Minimal interoperability probe. Only requests the initial unregistered DC2
// response. No account, authorization-key exchange or message traffic.
import { validHost, verifyAddress } from "./rotation.js";
const te = new TextEncoder();
const nonceBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
const bytes = (hex) =>
  Uint8Array.from(hex.match(/../g), (p) => parseInt(p, 16));
const b64u = (b) =>
  btoa(String.fromCharCode(...b))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
async function bridgeId(key, host) {
  const k = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return b64u(
    new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        k,
        te.encode("tdesktop-web-proxy-bridge-v1\n" + host),
      ),
    ),
  );
}
async function transport(mat, secret, body) {
  const combined = new Uint8Array(48);
  combined.set(mat.subarray(0, 32));
  combined.set(secret, 32);
  const key = await crypto.subtle.importKey(
    "raw",
    await crypto.subtle.digest("SHA-256", combined),
    "AES-CTR",
    false,
    ["encrypt"],
  );
  return new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-CTR", length: 128, counter: mat.slice(32, 48) },
      key,
      body,
    ),
  );
}
async function dc2(socket, secret, now) {
  const plain = new Uint8Array(108),
    dv = new DataView(plain.buffer),
    nonce = nonceBytes(16);
  do {
    plain.set(nonceBytes(64));
  } while (
    plain[0] === 239 ||
    ["HEAD", "POST", "GET ", "OPTI"].includes(
      String.fromCharCode(...plain.slice(0, 4)),
    ) ||
    !dv.getUint32(4)
  );
  plain.fill(0xee, 56, 60);
  dv.setInt16(60, 2, true);
  dv.setUint32(64, 40, true);
  dv.setBigUint64(76, ((BigInt(now) * 4294967296n) / 1000n) & ~3n, true);
  dv.setUint32(84, 20, true);
  dv.setUint32(88, 0xbe7e8ef1, true);
  plain.set(nonce, 92);
  const mat = plain.slice(8, 56);
  const wire = await transport(mat, secret, plain);
  wire.set(plain.slice(0, 56));
  const frame = new Uint8Array(116);
  frame.set([2, 0, 0, 1, 0, 0, 0, 108]);
  frame.set(wire, 8);
  const data = await new Promise((resolve, reject) => {
    const received = new Uint8Array(44);
    let n = 0;
    function fail() {
      clearTimeout(deadline);
      reject(Error("upstream"));
    }
    const deadline = setTimeout(fail, 14000);
    socket.binaryType = "arraybuffer";
    socket.addEventListener("close", fail);
    socket.addEventListener("error", fail);
    socket.addEventListener("message", (ev) => {
      if (n === 44) return;
      const b = new Uint8Array(ev.data),
        v = new DataView(b.buffer, b.byteOffset, b.byteLength);
      if (
        b.length < 8 ||
        b.length > 65544 ||
        b[1] ||
        b[2] ||
        b[3] !== 1 ||
        v.getUint32(4) !== b.length - 8
      )
        return fail();
      if (b[0] === 4 && b.length === 12) return;
      if (b[0] !== 2 || b.length === 8) return fail();
      const take = Math.min(44 - n, b.length - 8);
      received.set(b.subarray(8, 8 + take), n);
      n += take;
      if (n === 44) {
        clearTimeout(deadline);
        resolve(received);
      }
    });
    try {
      socket.accept();
      socket.send(Uint8Array.of(1, 0, 0, 1, 0, 0, 0, 0));
      socket.send(frame);
    } catch {
      fail();
    }
  });
  const reply = await transport(mat.reverse(), secret, data);
  const view = new DataView(reply.buffer);
  if (
    view.getUint32(0, true) < 40 ||
    view.getBigUint64(4, true) !== 0n ||
    view.getUint32(24, true) !== 0x05162463 ||
    !nonce.every((v, i) => reply[i + 28] === v)
  )
    throw Error("upstream");
}
export async function verifyLink(
  s,
  host,
  secret,
  send = fetch,
  now = Date.now(),
) {
  if (!/^[a-f0-9]{32}$/.test(secret) || !(await validHost(s, host, now)))
    throw Error("host");
  const key = bytes(secret),
    base = "https://" + host;
  let step = "identity",
    ws,
    token;
  const call = (path, opts = {}) =>
    send(base + path, {
      redirect: "manual",
      signal: AbortSignal.timeout(9000),
      ...opts,
    });
  try {
    if (!(await verifyAddress(s, host, send))) throw Error();
    step = "bridge";
    const page = await call("/?bridge=" + (await bridgeId(key, host)));
    if (page.status !== 200) throw Error();
    const boot = (await page.text()).match(/boot="([\w-]{43})"/)?.[1];
    if (!boot) throw Error();
    step = "session";
    const r = await call("/api/v1/session", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        Authorization: "Bearer " + boot,
      },
      body: Uint8Array.of(16, 0, 0, 0, 0, 0, 0, 1, 1),
    });
    const welcome = new Uint8Array(await r.arrayBuffer()),
      t = r.headers.get("X-Session-Token");
    if (
      r.status !== 200 ||
      welcome.length !== 8 ||
      welcome[0] !== 17 ||
      !welcome.slice(1).every((x) => x === 0) ||
      !t ||
      !/^[\w-]{43}$/.test(t) ||
      r.headers.get("X-Carrier-Mode") !== "websocket-lanes"
    )
      throw Error();
    token = t;
    step = "websocket";
    const proto = "tproxy-lane-v1." + token + ".1";
    const upgraded = await call("/api/v1/ws", {
      headers: {
        Upgrade: "websocket",
        Origin: base,
        "Sec-WebSocket-Protocol": proto,
      },
    });
    ws = upgraded.webSocket;
    if (
      upgraded.status !== 101 ||
      !ws ||
      upgraded.headers.get("Sec-WebSocket-Protocol") !== proto
    )
      throw Error();
    step = "upstream";
    await dc2(ws, key, Date.now());
    return true;
  } catch {
    throw Error(step);
  } finally {
    try {
      ws?.close(1000);
    } catch {}
    if (token)
      try {
        await call("/api/v1/session", {
          method: "DELETE",
          headers: { Authorization: "Bearer " + token },
        });
      } catch {}
  }
}
