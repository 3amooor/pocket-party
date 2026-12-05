// Cloudflare Worker + Durable Object that hosts one game room per object.
// Each room is addressed by its 4-character code. Uses the WebSocket
// Hibernation API so idle rooms cost nothing, and an alarm for the turn timer
// and for deleting rooms nobody has touched in 6 hours.

import bankJson from '../../src/words/en.json';
import {
  type Action, type State, type WordBank, type Settings,
  CODE_CHARS, createState, defaultSettings, reduce, setOnline, viewFor,
} from '../../src/shared/logic';

const bank = bankJson as WordBank;
const IDLE_MS = 6 * 60 * 60 * 1000;
const CLOSED_MS = 10 * 60 * 1000; // a closed game's room is wiped 10 minutes later

interface Env { ROOMS: DurableObjectNamespace; ALLOWED_ORIGINS?: string }

// Player ids are public (every client sees them in the room state), so an id alone proves nothing.
// Each browser also holds a secret key and sends it as its first message ("hello"). The first key
// seen for an id is remembered (as a hash only, never sent out) and every later connection with
// that id has to match it. Until a socket has said hello it gets no state and its actions are ignored.
const KEY_RE = /^[a-zA-Z0-9]{16,64}$/;
const MAX_KEYS = 100; // a room is at most 18 players plus spectators; this only stops junk filling storage

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

type ClientMsg =
  | { t: 'hello'; key: string }
  | { t: 'create'; name: string; settings?: Partial<Settings> }
  | { t: 'act'; a: Action }
  | { t: 'ping' };

const validCode = (c: string) => c.length === 4 && [...c].every((ch) => CODE_CHARS.includes(ch));

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/room\/([A-Z0-9]{4})$/);
    if (!m || !validCode(m[1])) return new Response('Not found', { status: 404 });
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (allowed.length && !allowed.includes(origin)) return new Response('Forbidden', { status: 403 });
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
    const stub = env.ROOMS.get(env.ROOMS.idFromName(m[1]));
    return stub.fetch(req);
  },
};

export class Room implements DurableObject {
  private state: State | null = null;
  private loaded = false;

  constructor(private ctx: DurableObjectState, private env: Env) {}

  private async load(): Promise<State | null> {
    if (!this.loaded) {
      this.state = (await this.ctx.storage.get<State>('state')) ?? null;
      this.loaded = true;
    }
    return this.state;
  }

  private async save(s: State) {
    this.state = s;
    await this.ctx.storage.put({ state: s, touched: Date.now() });
    await this.schedule(s);
  }

  private async schedule(s: State) {
    const now = Date.now();
    let at = now + (s.phase === 'closed' ? CLOSED_MS : IDLE_MS);
    if (s.phase === 'playing' && s.turn && !s.turn.pausedLeft) at = Math.min(at, s.turn.endsAt + 50);
    await this.ctx.storage.setAlarm(at);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const pid = (url.searchParams.get('pid') || '').slice(0, 32);
    if (!/^[a-zA-Z0-9]{8,32}$/.test(pid)) return new Response('Bad player id', { status: 400 });
    const pair = new WebSocketPair();
    const code = url.pathname.slice(-4);
    this.ctx.acceptWebSocket(pair[1], [pid, code]);
    // Nothing is sent until the client proves who it is with its "hello" message.
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private authed(ws: WebSocket): boolean {
    return (ws.deserializeAttachment() as { ok?: boolean } | null)?.ok === true;
  }

  private deny(ws: WebSocket) {
    try { ws.send('{"t":"denied"}'); ws.close(4403, 'Denied'); } catch { /* closed */ }
  }

  private async hello(ws: WebSocket, pid: string, key: unknown) {
    if (this.authed(ws)) return;
    if (typeof key !== 'string' || !KEY_RE.test(key)) return this.deny(ws);
    const hash = await sha256(key);
    const keys = (await this.ctx.storage.get<Record<string, string>>('keys')) ?? {};
    if (keys[pid] === undefined) {
      if (Object.keys(keys).length >= MAX_KEYS) return this.deny(ws);
      keys[pid] = hash;
      await this.ctx.storage.put('keys', keys);
    } else if (keys[pid] !== hash) {
      return this.deny(ws); // someone else is using this id
    }
    ws.serializeAttachment({ ok: true });
    const s = await this.load();
    if (!s) { ws.send(JSON.stringify({ t: 'empty' })); return; }
    const next = setOnline(s, pid, true);
    if (next !== s) await this.save(next);
    this.send(ws, pid);
    if (next !== s) this.broadcast();
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== 'string' || raw.length > 4000) return;
    const [pid] = this.ctx.getTags(ws);
    let msg: ClientMsg;
    try { msg = JSON.parse(raw); } catch { return; }
    const now = Date.now();
    const s = await this.load();

    if (msg.t === 'ping') { ws.send(JSON.stringify({ t: 'pong', now })); return; }
    if (msg.t === 'hello') { await this.hello(ws, pid, msg.key); return; }
    if (!this.authed(ws)) return;

    if (msg.t === 'create') {
      if (s) { ws.send(JSON.stringify({ t: 'taken' })); return; }
      const code = this.ctx.getTags(ws)[1];
      // Run the client's settings through the reducer so they get the same limits.
      const fresh = createState(code, pid, String(msg.name || ''), defaultSettings(bank), now);
      await this.save(reduce(fresh, { t: 'settings', patch: msg.settings || {} }, pid, bank, now));
      this.broadcast();
      return;
    }

    if (msg.t === 'act' && s && msg.a && typeof msg.a.t === 'string') {
      const next = reduce(s, msg.a, pid, bank, now);
      if (next !== s) { await this.save(next); this.broadcast(); }
    }
  }

  async webSocketClose(ws: WebSocket) {
    if (!this.authed(ws)) return; // never said hello, so it never counted as online
    const [pid] = this.ctx.getTags(ws);
    const stillHere = this.ctx.getWebSockets(pid).some((w) => w !== ws && this.authed(w));
    const s = await this.load();
    if (s && !stillHere) {
      const next = setOnline(s, pid, false);
      if (next !== s) { await this.save(next); this.broadcast(); }
    }
  }

  async alarm() {
    const s = await this.load();
    if (!s) return;
    const now = Date.now();
    const next = reduce(s, { t: 'tick' }, s.hostId, bank, now);
    if (next !== s) { await this.save(next); this.broadcast(); return; }
    const touched = (await this.ctx.storage.get<number>('touched')) ?? 0;
    const closed = s.phase === 'closed';
    if ((closed ? now - touched >= CLOSED_MS : !this.ctx.getWebSockets().some((w) => this.authed(w)) && now - touched >= IDLE_MS)) {
      // Closed by the host, or nobody connected and the idle alarm fired: drop the room.
      await this.ctx.storage.deleteAll();
      this.state = null;
      return;
    }
    await this.schedule(s);
  }

  private send(ws: WebSocket, pid: string) {
    if (!this.state) return;
    try { ws.send(JSON.stringify({ t: 'state', s: viewFor(this.state, pid), now: Date.now() })); } catch { /* closed */ }
  }

  private broadcast() {
    for (const ws of this.ctx.getWebSockets()) if (this.authed(ws)) this.send(ws, this.ctx.getTags(ws)[0]);
  }
}
