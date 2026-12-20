// Game rules shared by the room server (Cloudflare Durable Object) and the
// in-browser test host. Pure functions: state in, state out.

export type Phase = 'lobby' | 'ready' | 'playing' | 'results' | 'over' | 'closed';
export type Mark = 0 | 1 | -1; // missed, point, penalty (said the word)

export interface Category { id: string; name: string; emoji: string; words: string[] }
export interface WordBank { lang: string; dir: 'ltr' | 'rtl'; categories: Category[] }

export interface Player { id: string; name: string; team: number; online: boolean; joinedAt: number }

export interface Settings {
  teams: number;          // 2..6
  turnSeconds: number;    // 20..120
  wordsPerTurn: number;   // fixed at 5 for now
  pointsToWin: number;    // 5..50
  showCategories: boolean;
  categories: string[];   // selected category ids
  includePast?: boolean;  // allow words this room used in earlier games (default: no)
}

export interface TurnWord { text: string; cat: string; mark: Mark }

export interface Turn {
  n: number;              // 1-based turn counter
  team: number;           // playing team index
  describer: string;      // player id
  words: TurnWord[];
  endsAt: number;         // epoch ms while running
  pausedLeft: number;     // ms left while paused, 0 when running
}

export interface State {
  code: string;
  hostId: string;
  phase: Phase;
  settings: Settings;
  players: Player[];
  scores: number[];
  turn: Turn | null;
  used: string[];         // words already drawn this game
  before?: string[];      // words drawn in earlier games of this room
  pastCount?: number;     // view only: how many words earlier games used (the lists themselves never reach players)
  lastDescriber: Record<number, string>;
  nextTeam: number;
  held?: boolean;         // on hold: a team has only 1 player (waiting for someone to join)
  heldPause?: boolean;    // the hold paused the timer, so resume it when the hold ends
  winner: number | null;
  rev: number;
}

export type Action =
  | { t: 'join'; name: string; team: number }
  | { t: 'rename'; name: string }
  | { t: 'setTeam'; team: number; player?: string }
  | { t: 'shuffle' }
  | { t: 'kick'; player: string }
  | { t: 'close' }
  | { t: 'leave' }
  | { t: 'settings'; patch: Partial<Settings> }
  | { t: 'start' }
  | { t: 'go' }
  | { t: 'pause' }
  | { t: 'resume' }
  | { t: 'addTime'; seconds: number }
  | { t: 'endTurn' }
  | { t: 'skip' }
  | { t: 'redo' }
  | { t: 'mark'; index: number; mark: Mark }
  | { t: 'adjust'; team: number; delta: number }
  | { t: 'continue' }
  | { t: 'toLobby' }
  | { t: 'tick' };

export const HOST_ONLY = new Set<Action['t']>([
  'settings', 'setTeam', 'shuffle', 'kick', 'close', 'start', 'pause', 'resume', 'addTime', 'skip', 'redo', 'mark', 'adjust', 'continue', 'toLobby',
]);

export const CODE_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const MAX_PLAYERS = 18;
export const MAX_TEAMS = 6;

/** Someone has reached the target. The game still plays out the round so every team gets the same number of turns. */
export function targetReached(s: State): boolean {
  return Math.max(0, ...s.scores) >= s.settings.pointsToWin;
}

export function newCode(rand: () => number = Math.random): string {
  let c = '';
  for (let i = 0; i < 4; i++) c += CODE_CHARS[Math.floor(rand() * CODE_CHARS.length)];
  return c;
}

export function defaultSettings(bank: WordBank): Settings {
  return {
    teams: 3,
    turnSeconds: 60,
    wordsPerTurn: 5,
    pointsToWin: 20,
    showCategories: true,
    categories: bank.categories.map((c) => c.id),
    includePast: false,
  };
}

export function createState(code: string, hostId: string, hostName: string, settings: Settings, now: number): State {
  return {
    code,
    hostId,
    phase: 'lobby',
    settings,
    players: [{ id: hostId, name: cleanName(hostName), team: 0, online: true, joinedAt: now }],
    scores: Array(settings.teams).fill(0),
    turn: null,
    used: [],
    before: [],
    lastDescriber: {},
    nextTeam: 0,
    winner: null,
    rev: 1,
  };
}

export function cleanName(name: string): string {
  return String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 16) || 'Player';
}

// Number(v) || 0 keeps junk from a client (NaN, strings) out of the state.
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number(v) || 0));

export function teamMembers(s: State, team: number): Player[] {
  return s.players.filter((p) => p.team === team);
}

export function activeTeams(s: State): number[] {
  const out: number[] = [];
  for (let t = 0; t < s.settings.teams; t++) if (teamMembers(s, t).length) out.push(t);
  return out;
}

/** Teams that have exactly 1 player. A game can't run with one of these. */
export function thinTeams(s: State): number[] {
  const out: number[] = [];
  for (let t = 0; t < s.settings.teams; t++) if (teamMembers(s, t).length === 1) out.push(t);
  return out;
}

/**
 * Why the host can't move `target` to `team` right now, or null when they can.
 * Mid-game moves are only allowed while the clock isn't running (between turns, or paused),
 * and never in a way that breaks the turn (the describer stays put while the turn is on).
 */
export function moveBlock(s: State, target: string, team: number): string | null {
  const pl = s.players.find((p) => p.id === target);
  if (!pl || pl.team === team || team < 0 || team >= s.settings.teams) return 'Nothing to move.';
  if (s.phase === 'lobby') return null;
  if (s.phase === 'over' || s.phase === 'closed') return 'The game is over.';
  const t = s.turn;
  if (s.phase === 'playing' && t) {
    if (!t.pausedLeft) return 'Pause the game first.';
    if (target === t.describer) return "The describer can't move during their turn.";
  }
  const after = s.players.map((p) => (p.id === target ? { ...p, team } : p));
  if (activeTeams({ ...s, players: after }).length < 2) return 'At least 2 teams have to stay in the game.';
  return null;
}

export function canStart(s: State): string | null {
  if (activeTeams(s).length < 2) return 'You need players in at least 2 teams.';
  const thin = thinTeams(s);
  if (thin.length) return `Team ${thin[0] + 1} needs at least 2 players. Move someone over or ask a friend to join.`;
  if (!s.settings.categories.length) return 'Pick at least one word pack.';
  return null;
}

export function timeLeft(turn: Turn, now: number): number {
  if (turn.pausedLeft > 0) return turn.pausedLeft;
  return Math.max(0, turn.endsAt - now);
}

export function turnPoints(turn: Turn): number {
  return turn.words.reduce((sum, w) => sum + w.mark, 0);
}

function pickDescriber(s: State, team: number, rand: () => number): string {
  const members = teamMembers(s, team);
  const online = members.filter((p) => p.online);
  let pool = online.length ? online : members;
  const last = s.lastDescriber[team];
  if (pool.length > 1) pool = pool.filter((p) => p.id !== last);
  return pool[Math.floor(rand() * pool.length)].id;
}

function nextPlayingTeam(s: State, after: number): number {
  const teams = activeTeams(s);
  if (!teams.length) return 0;
  for (let i = 1; i <= s.settings.teams; i++) {
    const t = (after + i) % s.settings.teams;
    if (teams.includes(t)) return t;
  }
  return teams[0];
}

/**
 * Draw a turn's words. Every selected category is equally likely, whatever its size:
 * each word comes from a category picked at random (different categories within a turn while
 * there are enough of them), then a random word of that category not shown yet this game.
 * When a category runs out it starts over on its own, so it keeps its share all game long.
 */
function drawWords(s: State, bank: WordBank, count: number, rand: () => number): { words: TurnWord[]; used: string[] } {
  // A word that sits in two selected categories (e.g. "Kebab") only counts once.
  const seen = new Set<string>();
  const cats: { id: string; words: string[] }[] = [];
  for (const c of bank.categories) {
    if (!s.settings.categories.includes(c.id)) continue;
    const words = c.words.filter((w) => { const k = w.toLowerCase(); return seen.has(k) ? false : (seen.add(k), true); });
    if (words.length) cats.push({ id: c.id, words });
  }
  const total = cats.reduce((n, c) => n + c.words.length, 0);
  const used = new Set(s.used);
  // Words from earlier games are left out unless the host allows them.
  const past = s.settings.includePast ? new Set<string>() : new Set(s.before ?? []);
  const words: TurnWord[] = [];
  let order: typeof cats = [];
  while (words.length < count && words.length < total) {
    if (!order.length) order = cats.slice();
    const [c] = order.splice(Math.floor(rand() * order.length), 1);
    const open = (w: string) => !words.some((x) => x.text === w);
    let fresh = c.words.filter((w) => !used.has(w) && !past.has(w) && open(w));
    // Nothing new left in this category: use its earlier-game words before starting over.
    if (!fresh.length) fresh = c.words.filter((w) => !used.has(w) && open(w));
    if (!fresh.length) {
      for (const w of c.words) used.delete(w);
      fresh = c.words.filter(open);
      if (!fresh.length) continue;
    }
    const text = fresh[Math.floor(rand() * fresh.length)];
    used.add(text);
    words.push({ text, cat: c.id, mark: 0 });
  }
  return { words, used: [...used] };
}

function beginTurn(s: State, team: number, n: number, rand: () => number): State {
  const describer = pickDescriber(s, team, rand);
  return {
    ...s,
    phase: 'ready',
    turn: { n, team, describer, words: [], endsAt: 0, pausedLeft: 0 },
    lastDescriber: { ...s.lastDescriber, [team]: describer },
  };
}

/** Apply one action from player `from`. Returns the same object when nothing changed. */
export function reduce(s: State, a: Action, from: string, bank: WordBank, now: number, rand: () => number = Math.random): State {
  const isHost = from === s.hostId;
  if (s.phase === 'closed') return s; // a closed game takes no more actions
  if (HOST_ONLY.has(a.t) && !isHost) return s;
  // While a team has only 1 player the game is on hold: nothing moves on until someone joins.
  if (s.held && HELD_BLOCKS.has(a.t)) return s;
  const me = s.players.find((p) => p.id === from);
  const next = apply(s, a, from, me, isHost, bank, now, rand);
  return next === s ? s : { ...settleHold(next, now), rev: s.rev + 1 };
}

const HELD_BLOCKS = new Set<Action['t']>(['go', 'resume', 'continue', 'skip']);

/** Start or end the hold after any change. Pauses a running timer on hold and resumes it afterwards. */
function settleHold(s: State, now: number): State {
  const live = s.phase === 'ready' || s.phase === 'playing' || s.phase === 'results';
  const hold = live && thinTeams(s).length > 0;
  if (hold && !s.held) {
    const t = s.turn;
    if (s.phase === 'playing' && t && !t.pausedLeft) {
      return { ...s, held: true, heldPause: true, turn: { ...t, pausedLeft: Math.max(1, t.endsAt - now) } };
    }
    return { ...s, held: true, heldPause: false };
  }
  if (!hold && s.held) {
    const t = s.turn;
    if (s.heldPause && s.phase === 'playing' && t && t.pausedLeft) {
      return { ...s, held: false, heldPause: false, turn: { ...t, endsAt: now + t.pausedLeft, pausedLeft: 0 } };
    }
    return { ...s, held: false, heldPause: false };
  }
  return s;
}

/** Take a player out (kicked, or left) and fix the turn if they were the describer. */
function removePlayer(s: State, id: string, rand: () => number): State {
  const rest: State = { ...s, players: s.players.filter((p) => p.id !== id) };
  if (rest.phase === 'lobby' || rest.phase === 'over' || !rest.turn) return rest;
  if (activeTeams(rest).length < 2) {
    // Not enough teams left to play on: back to the lobby.
    return { ...rest, phase: 'lobby', turn: null, winner: null, scores: Array(rest.settings.teams).fill(0) };
  }
  const t = rest.turn;
  if (t.describer !== id || rest.phase === 'results') return rest;
  return teamMembers(rest, t.team).length
    ? beginTurn(rest, t.team, t.n, rand)                              // same team, new describer
    : beginTurn(rest, nextPlayingTeam(rest, t.team), t.n + 1, rand); // that team is empty now
}

function apply(s: State, a: Action, from: string, me: Player | undefined, isHost: boolean, bank: WordBank, now: number, rand: () => number): State {
  const turn = s.turn;
  switch (a.t) {
    case 'join': {
      const team = clamp(Math.floor(a.team), 0, s.settings.teams - 1);
      if (me) {
        // Coming back keeps your team: only the host moves people after they have joined.
        return { ...s, players: s.players.map((p) => (p.id === from ? { ...p, name: cleanName(a.name), online: true } : p)) };
      }
      if (s.players.length >= MAX_PLAYERS) return s;
      return { ...s, players: [...s.players, { id: from, name: cleanName(a.name), team, online: true, joinedAt: now }] };
    }
    case 'rename':
      if (!me) return s;
      return { ...s, players: s.players.map((p) => (p.id === from ? { ...p, name: cleanName(a.name) } : p)) };
    case 'setTeam': {
      const target = a.player || from; // host only (see HOST_ONLY)
      const team = clamp(Math.floor(a.team), 0, s.settings.teams - 1);
      if (!s.players.some((p) => p.id === target)) return s;
      if (s.phase !== 'lobby' && moveBlock(s, target, team)) return s;
      const moved: State = { ...s, players: s.players.map((p) => (p.id === target ? { ...p, team } : p)) };
      // Between turns the describer may be moved: pick a new one for the same team.
      if (moved.phase === 'ready' && moved.turn && moved.turn.describer === target && team !== moved.turn.team) {
        return teamMembers(moved, moved.turn.team).length
          ? beginTurn(moved, moved.turn.team, moved.turn.n, rand)
          : beginTurn(moved, nextPlayingTeam(moved, moved.turn.team), moved.turn.n + 1, rand);
      }
      return moved;
    }
    case 'shuffle': {
      // Lobby only. Deal everyone out at random, round-robin, so teams differ by at most one.
      if (s.phase !== 'lobby' || s.players.length < 2) return s;
      const order = s.players.map((_, i) => i);
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      // Start the deal on a random team so the odd player out isn't always on team 1.
      const first = Math.floor(rand() * s.settings.teams);
      const team = new Map<number, number>();
      order.forEach((playerIndex, n) => team.set(playerIndex, (first + n) % s.settings.teams));
      return { ...s, players: s.players.map((p, i) => ({ ...p, team: team.get(i)! })) };
    }
    case 'kick':
      // Host removes someone (never themselves).
      if (a.player === s.hostId || !s.players.some((p) => p.id === a.player)) return s;
      return removePlayer(s, a.player, rand);
    case 'close':
      return { ...s, phase: 'closed', turn: null, winner: null };
    case 'leave':
      if (!me || isHost) return s;
      return removePlayer(s, from, rand);
    case 'settings': {
      if (s.phase !== 'lobby') return s;
      const p = a.patch || {};
      const settings: Settings = { ...s.settings };
      if (p.teams !== undefined) settings.teams = clamp(Math.round(p.teams), 2, MAX_TEAMS);
      if (p.turnSeconds !== undefined) settings.turnSeconds = clamp(Math.round(p.turnSeconds), 20, 120);
      if (p.pointsToWin !== undefined) settings.pointsToWin = clamp(Math.round(p.pointsToWin), 5, 50);
      if (p.showCategories !== undefined) settings.showCategories = !!p.showCategories;
      if (p.includePast !== undefined) settings.includePast = !!p.includePast;
      if (Array.isArray(p.categories)) settings.categories = p.categories.filter((id) => bank.categories.some((c) => c.id === id));
      const players = s.players.map((pl) => (pl.team >= settings.teams ? { ...pl, team: pl.team % settings.teams } : pl));
      return { ...s, settings, players, scores: Array(settings.teams).fill(0) };
    }
    case 'start': {
      if (s.phase !== 'lobby' || canStart(s)) return s;
      // This game's words join the earlier ones, so later games can leave them out.
      const before = [...new Set([...(s.before ?? []), ...s.used])];
      const fresh: State = { ...s, scores: Array(s.settings.teams).fill(0), used: [], before, lastDescriber: {}, winner: null };
      const first = activeTeams(fresh)[0];
      return beginTurn(fresh, first, 1, rand);
    }
    case 'go': {
      if (s.phase !== 'ready' || !turn) return s;
      if (from !== turn.describer && !isHost) return s;
      const { words, used } = drawWords(s, bank, s.settings.wordsPerTurn, rand);
      return { ...s, phase: 'playing', used, turn: { ...turn, words, endsAt: now + s.settings.turnSeconds * 1000, pausedLeft: 0 } };
    }
    case 'pause':
      if (s.phase !== 'playing' || !turn || turn.pausedLeft) return s;
      return { ...s, turn: { ...turn, pausedLeft: Math.max(1, turn.endsAt - now) } };
    case 'resume':
      if (s.phase !== 'playing' || !turn || !turn.pausedLeft) return s;
      return { ...s, turn: { ...turn, endsAt: now + turn.pausedLeft, pausedLeft: 0 } };
    case 'addTime': {
      if (s.phase !== 'playing' || !turn) return s;
      const ms = clamp(a.seconds, -60, 60) * 1000;
      return turn.pausedLeft
        ? { ...s, turn: { ...turn, pausedLeft: Math.max(1000, turn.pausedLeft + ms) } }
        : { ...s, turn: { ...turn, endsAt: Math.max(now + 1000, turn.endsAt + ms) } };
    }
    case 'endTurn':
      if (s.phase !== 'playing' || !turn) return s;
      if (!isHost && from !== turn.describer) return s;
      return { ...s, phase: 'results', turn: { ...turn, endsAt: now, pausedLeft: 0 } };
    case 'tick':
      if (s.phase !== 'playing' || !turn || turn.pausedLeft || turn.endsAt > now) return s;
      return { ...s, phase: 'results', turn: { ...turn, pausedLeft: 0 } };
    case 'skip': {
      if (!turn || (s.phase !== 'ready' && s.phase !== 'playing')) return s;
      return beginTurn(s, nextPlayingTeam(s, turn.team), turn.n + 1, rand);
    }
    case 'redo': {
      // Same team, same describer, fresh words. Words already shown stay in `used`, so they don't come back.
      if (!turn || (s.phase !== 'playing' && s.phase !== 'results')) return s;
      return { ...s, phase: 'ready', turn: { ...turn, words: [], endsAt: 0, pausedLeft: 0 } };
    }
    case 'mark': {
      if (s.phase !== 'results' || !turn || !turn.words[a.index]) return s;
      const mark: Mark = a.mark === 1 || a.mark === -1 ? a.mark : 0;
      return { ...s, turn: { ...turn, words: turn.words.map((w, i) => (i === a.index ? { ...w, mark } : w)) } };
    }
    case 'adjust': {
      if (s.phase === 'lobby' || s.scores[a.team] === undefined) return s;
      const scores = s.scores.slice();
      scores[a.team] = Math.max(0, (scores[a.team] || 0) + clamp(Math.round(a.delta), -5, 5));
      return { ...s, scores };
    }
    case 'continue': {
      if (s.phase !== 'results' || !turn) return s;
      const scores = s.scores.slice();
      scores[turn.team] = Math.max(0, scores[turn.team] + turnPoints(turn));
      const best = Math.max(...scores);
      // Teams play in order, so the round is done once the last team has had its turn.
      // Reaching the target earlier doesn't end it: everyone gets the same number of turns.
      const teams = activeTeams(s);
      const roundDone = turn.team >= teams[teams.length - 1];
      if (best >= s.settings.pointsToWin && roundDone) {
        const leaders = scores.flatMap((v, t) => (v === best ? [t] : []));
        // A tie at the top plays another round.
        if (leaders.length === 1) return { ...s, scores, phase: 'over', winner: leaders[0], turn: null };
      }
      return beginTurn({ ...s, scores }, nextPlayingTeam(s, turn.team), turn.n + 1, rand);
    }
    case 'toLobby':
      return { ...s, phase: 'lobby', turn: null, winner: null, scores: Array(s.settings.teams).fill(0) };
  }
  return s;
}

/**
 * What one player may see. The describer's teammates never receive the words
 * while the turn is running; everyone sees them once the turn is over.
 */
export function viewFor(s: State, playerId: string): State {
  // `used` holds the words just dealt, so no one gets it: only the rules need it.
  const v: State = { ...s, used: [], before: [], pastCount: new Set([...(s.before ?? []), ...s.used]).size };
  const turn = s.turn;
  if (!turn || (s.phase !== 'playing' && s.phase !== 'ready')) return v;
  const me = s.players.find((p) => p.id === playerId);
  // Someone who hasn't joined yet gets no words either.
  const hidden = !me || (me.team === turn.team && me.id !== turn.describer);
  if (!hidden) return v;
  return { ...v, turn: { ...turn, words: turn.words.map((w) => ({ ...w, text: '' })) } };
}

export function setOnline(s: State, id: string, online: boolean): State {
  if (!s.players.some((p) => p.id === id && p.online !== online)) return s;
  return { ...s, players: s.players.map((p) => (p.id === id ? { ...p, online } : p)), rev: s.rev + 1 };
}
