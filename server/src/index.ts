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
// Each browser also holds a secret key and sends it as its first message ("hello"). Until a socket
// has said hello it gets no state and its actions are ignored.
// A key is only saved (as a hash, never sent out) once its id is a player in the game, and dropped
// again when that player leaves. So strangers poking at a room can't fill its storage, and a room
// with no game in it never writes anything. Every later connection with a saved id has to match, and when an
// id's key is saved, any other connection that used a different key for it is cut off.
// A game that was already running before keys existed has no keys to check, so it is ended (see load).
const KEY_RE = /^[a-zA-Z0-9]{16,64}$/;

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
      const s = (await this.ctx.storage.get<State>('state')) ?? null;
      if (s && (await this.ctx.storage.get('keys')) === undefined) {
        // A game from before keys existed. Nobody in it can prove who they are, and trusting whoever
        // reconnects first would let a stranger take a seat, so it ends here (see the note above KEY_RE).
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        this.state = null;
      } else {
        this.state = s;
      }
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
    try {
      ws.serializeAttachment({ ok: false }); // a refused connection never counts as that player being here
      ws.send('{"t":"denied"}');
      ws.close(4403, 'Denied');
    } catch { /* closed */ }
  }

  private keys: Record<string, string> | null = null; // player id -> hash of that player's key

  private async loadKeys(): Promise<Record<string, string>> {
    if (!this.keys) this.keys = (await this.ctx.storage.get<Record<string, string>>('keys')) ?? {};
    return this.keys;
  }

  /** Save the key of anyone who is now a player, and forget the keys of people who are not (any more). */
  private async bind(ws: WebSocket, pid: string) {
    const s = this.state;
    if (!s) return;
    const keys = await this.loadKeys();
    const inGame = new Set(s.players.map((p) => p.id));
    let changed = false;
    const hash = (ws.deserializeAttachment() as { h?: string } | null)?.h;
    if (hash && inGame.has(pid) && keys[pid] === undefined) {
      keys[pid] = hash;
      changed = true;
      // Any other connection that said hello for this id with a different key (before the id was
      // taken) is cut off: from now on only the key that joined may act as this player.
      for (const other of this.ctx.getWebSockets(pid)) {
        if (other === ws) continue;
        if ((other.deserializeAttachment() as { h?: string } | null)?.h !== hash) {
          other.serializeAttachment({ ok: false });
          this.deny(other);
        }
      }
    }
    for (const id of Object.keys(keys)) if (!inGame.has(id)) { delete keys[id]; changed = true; }
    if (changed) await this.ctx.storage.put('keys', keys);
  }

  /** Said hello, and (when this id has a saved key) is still using that key. */
  private async verified(ws: WebSocket, pid: string): Promise<boolean> {
    if (!this.authed(ws)) return false;
    const saved = (await this.loadKeys())[pid];
    if (saved === undefined) {
      // No key on file is only fine for someone who isn't in the game yet (about to join or create).
      // A seated player with no key can't be told from an impostor, so it fails closed.
      if (this.state?.players.some((p) => p.id === pid)) { this.deny(ws); return false; }
      return true;
    }
    if ((ws.deserializeAttachment() as { h?: string } | null)?.h === saved) return true;
    this.deny(ws);
    return false;
  }

  private async hello(ws: WebSocket, pid: string, key: unknown) {
    if (this.authed(ws)) return;
    if (typeof key !== 'string' || !KEY_RE.test(key)) return this.deny(ws);
    const hash = await sha256(key);
    const saved = (await this.loadKeys())[pid];
    if (saved !== undefined && saved !== hash) return this.deny(ws); // someone else is using this id
    const s = await this.load();
    if (saved === undefined && s?.players.some((p) => p.id === pid)) return this.deny(ws); // seated, but no key on file
    // Remembered on the socket for now; saved for good once this id joins the game (see bind).
    ws.serializeAttachment({ ok: true, h: hash });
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
    if (!(await this.verified(ws, pid))) return;

    if (msg.t === 'create') {
      if (s) { ws.send(JSON.stringify({ t: 'taken' })); return; }
      const code = this.ctx.getTags(ws)[1];
      // Run the client's settings through the reducer so they get the same limits.
      const fresh = createState(code, pid, String(msg.name || ''), defaultSettings(bank), now);
      const made = reduce(fresh, { t: 'settings', patch: msg.settings || {} }, pid, bank, now);
      this.state = made;
      await this.bind(ws, pid); // keys first, then the game: a game without keys would count as pre-key and be wiped
      await this.save(made);
      this.broadcast();
      return;
    }

    if (msg.t === 'act' && s && msg.a && typeof msg.a.t === 'string') {
      const next = reduce(s, msg.a, pid, bank, now);
      if (next !== s) { this.state = next; await this.bind(ws, pid); await this.save(next); this.broadcast(); }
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
      this.keys = null;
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
