// Getting room state in and actions out. Two ways:
//  - ROOM_SERVER set: a WebSocket to the Cloudflare room server.
//  - ROOM_SERVER empty ("test mode"): the host's tab runs the rules itself and
//    talks to other tabs in the same browser over a BroadcastChannel.

import { ROOM_SERVER } from '../config';
import {
  type Action, type State, type WordBank, type Settings,
  createState, reduce, setOnline, viewFor,
} from '../shared/logic';

export type Status = 'connecting' | 'open' | 'offline' | 'missing' | 'taken' | 'denied';

export interface Handlers {
  state(s: State): void;
  status(st: Status): void;
}

export interface CreateInfo { name: string; settings: Settings }

export interface Conn {
  act(a: Action): void;
  close(): void;
  /** Clock lined up with whoever runs the rules, for the turn timer. */
  now(): number;
}

export const TEST_MODE = !ROOM_SERVER;

const IDLE_MS = 6 * 60 * 60 * 1000;
const storeKey = (code: string) => `pp-room-${code}`;

/** Per-tab player id, so two tabs on one device are two players. */
export function playerId(): string {
  let id = sessionStorage.getItem('pp-pid');
  if (!id) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    id = Array.from(bytes, (b) => (b % 36).toString(36)).join('');
    sessionStorage.setItem('pp-pid', id);
  }
  return id;
}

/**
 * Secret that proves this tab is the player it says it is. The player id is public (everyone sees
 * it in the room state), so the room server also asks for this key. It never goes into the state
 * and the server only keeps a hash of it.
 */
function playerKey(): string {
  let key = sessionStorage.getItem('pp-key');
  if (!key) {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    key = Array.from(bytes, (b) => (b % 36).toString(36)).join('');
    sessionStorage.setItem('pp-key', key);
  }
  return key;
}

export function roomExistsLocally(code: string): boolean {
  return localStorage.getItem(storeKey(code)) !== null;
}

export function connect(code: string, pid: string, bank: WordBank, h: Handlers, create?: CreateInfo): Conn {
  return TEST_MODE ? connectLocal(code, pid, bank, h, create) : connectServer(code, pid, playerKey(), h, create);
}

/* ---------- room server ---------- */

function connectServer(code: string, pid: string, key: string, h: Handlers, create?: CreateInfo): Conn {
  const url = `${ROOM_SERVER.replace(/\/$/, '')}/room/${code}?pid=${pid}`;
  let ws: WebSocket | null = null;
  let closed = false;
  let retry = 0;
  let offset = 0;
  let queue: string[] = [];
  let pending = create; // dropped once the room exists, so a reconnect never re-creates it

  const send = (m: unknown) => {
    const raw = JSON.stringify(m);
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(raw);
    else queue.push(raw);
  };

  const open = () => {
    h.status('connecting');
    ws = new WebSocket(url);
    ws.onopen = () => {
      retry = 0;
      ws!.send(JSON.stringify({ t: 'hello', key })); // must come first: the server ignores everything until it
      for (const raw of queue) ws!.send(raw);
      queue = [];
    };
    ws.onmessage = (e) => {
      let m: { t: string; s?: State; now?: number };
      try { m = JSON.parse(String(e.data)); } catch { return; }
      if (typeof m.now === 'number') offset = m.now - Date.now();
      if (m.t === 'state' && m.s) { pending = undefined; h.status('open'); h.state(m.s); }
      else if (m.t === 'empty') {
        if (pending) ws!.send(JSON.stringify({ t: 'create', name: pending.name, settings: pending.settings }));
        else h.status('missing');
      } else if (m.t === 'taken') h.status('taken');
      else if (m.t === 'denied') { closed = true; h.status('denied'); } // not retried: the answer won't change
    };
    ws.onclose = () => {
      if (closed) return;
      h.status('offline');
      setTimeout(() => { if (!closed) open(); }, Math.min(8000, 500 * 2 ** retry++));
    };
  };

  open();
  // Mobile networks drop quiet sockets; a light ping keeps the line up.
  const ping = setInterval(() => { if (ws && ws.readyState === WebSocket.OPEN) ws.send('{"t":"ping"}'); }, 25000);
  const wake = () => { if (document.visibilityState === 'visible' && ws && ws.readyState > WebSocket.OPEN && !closed) { retry = 0; open(); } };
  document.addEventListener('visibilitychange', wake);

  return {
    act: (a) => send({ t: 'act', a }),
    close: () => { closed = true; clearInterval(ping); document.removeEventListener('visibilitychange', wake); ws?.close(); },
    now: () => Date.now() + offset,
  };
}

/* ---------- test mode: tabs in one browser ---------- */

type Msg =
  | { t: 'hello'; from: string }
  | { t: 'bye'; from: string }
  | { t: 'act'; from: string; a: Action }
  | { t: 'state'; to: string; s: State };

function sweepOldRooms() {
  const now = Date.now();
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (!k || !k.startsWith('pp-room-')) continue;
    try {
      const { touched } = JSON.parse(localStorage.getItem(k) || '{}');
      if (!touched || now - touched > IDLE_MS) localStorage.removeItem(k);
    } catch { localStorage.removeItem(k); }
  }
}

function connectLocal(code: string, pid: string, bank: WordBank, h: Handlers, create?: CreateInfo): Conn {
  sweepOldRooms();
  const ch = new BroadcastChannel(`pp-${code}`);
  let state: State | null = null;
  try {
    const saved = JSON.parse(localStorage.getItem(storeKey(code)) || 'null');
    if (saved && saved.s && saved.s.hostId === pid) state = saved.s;
  } catch { /* corrupt entry: treated as missing */ }
  if (!state && create) {
    state = reduce(createState(code, pid, create.name, create.settings, Date.now()), { t: 'settings', patch: create.settings }, pid, bank, Date.now());
  }

  if (state) return runHost(ch, state, pid, bank, h);
  return runGuest(ch, code, pid, h);
}

function runHost(ch: BroadcastChannel, first: State, pid: string, bank: WordBank, h: Handlers): Conn {
  let state = first;
  const peers = new Set<string>();

  const publish = () => {
    h.state(viewFor(state, pid));
    for (const id of peers) ch.postMessage({ t: 'state', to: id, s: viewFor(state, id) } satisfies Msg);
  };
  const commit = (next: State) => {
    if (next === state) return;
    state = next;
    localStorage.setItem(storeKey(state.code), JSON.stringify({ s: state, touched: Date.now() }));
    publish();
  };

  ch.onmessage = (e: MessageEvent<Msg>) => {
    const m = e.data;
    if (!m || m.t === 'state' || typeof m.from !== 'string') return;
    if (m.t === 'hello') {
      peers.add(m.from);
      const next = setOnline(state, m.from, true);
      if (next !== state) commit(next);
      else ch.postMessage({ t: 'state', to: m.from, s: viewFor(state, m.from) } satisfies Msg);
    } else if (m.t === 'bye') {
      commit(setOnline(state, m.from, false));
    } else if (m.t === 'act' && m.a && typeof m.a.t === 'string') {
      peers.add(m.from);
      commit(reduce(state, m.a, m.from, bank, Date.now()));
    }
  };

  const timer = setInterval(() => commit(reduce(state, { t: 'tick' }, state.hostId, bank, Date.now())), 250);
  commit({ ...setOnline(state, pid, true) });
  h.status('open');
  publish();

  return {
    act: (a) => commit(reduce(state, a, pid, bank, Date.now())),
    close: () => { clearInterval(timer); ch.close(); },
    now: () => Date.now(),
  };
}

function runGuest(ch: BroadcastChannel, code: string, pid: string, h: Handlers): Conn {
  let heard = false;
  const hello = () => ch.postMessage({ t: 'hello', from: pid } satisfies Msg);
  const bye = () => ch.postMessage({ t: 'bye', from: pid } satisfies Msg);

  ch.onmessage = (e: MessageEvent<Msg>) => {
    const m = e.data;
    if (m && m.t === 'state' && m.to === pid) {
      if (!heard) { heard = true; h.status('open'); }
      h.state(m.s);
    }
  };

  h.status('connecting');
  hello();
  // The host tab may be reloading; keep asking for a while before giving up.
  let tries = 0;
  const poll = setInterval(() => {
    if (heard) { clearInterval(poll); return; }
    tries++;
    hello();
    if (tries === 4) h.status(roomExistsLocally(code) ? 'offline' : 'missing');
  }, 700);

  const show = () => { if (document.visibilityState === 'visible') hello(); };
  addEventListener('pagehide', bye);
  addEventListener('pageshow', hello);
  document.addEventListener('visibilitychange', show);

  return {
    act: (a) => ch.postMessage({ t: 'act', from: pid, a } satisfies Msg),
    close: () => {
      clearInterval(poll);
      bye();
      removeEventListener('pagehide', bye);
      removeEventListener('pageshow', hello);
      document.removeEventListener('visibilitychange', show);
      ch.close();
    },
    now: () => Date.now(),
  };
}
