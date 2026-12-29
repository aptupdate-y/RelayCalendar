import { tick } from "./bot.js";
export class Inbox {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.busy = false;
  }
  async fetch() {
    if (this.busy) return new Response("busy");
    this.busy = true;
    try {
      return new Response(await tick(this.env, this.state.storage));
    } catch (e) {
      const msg = String(e?.message);
      return new Response(
        /^[a-z-]{1,30}\d{0,3}$/.test(msg) ? msg : "bot-error",
        { status: 503 },
      );
    } finally {
      this.busy = false;
    }
  }
}
export default {
  async scheduled(controller, env) {
    if (!env.BOT_TOKEN) return;
    const id = env.INBOX.idFromName("only-private-chat");
    const r = await env.INBOX.get(id).fetch("https://internal/tick");
    const result = await r.text();
    if (!r.ok) throw Error(result);
    if (!["idle", "waiting-pair", "backoff", "pair-expired"].includes(result))
      console.log(result);
  },
};
