// TikTalk, the game at /play. One page, redrawn from `ui` + room state.
// Host: /play → name → lobby. Players: /play?room=CODE → name + team → lobby.
// Then turns (ready → playing → results) until a team reaches the target.

import qrcode from 'qrcode-generator';
import bankJson from '../words/en.json';
import {
  type Action, type State, type WordBank,
  CODE_CHARS, MAX_PLAYERS, activeTeams, canStart, defaultSettings, moveBlock, newCode, teamMembers, targetReached, thinTeams, timeLeft, turnPoints,
} from '../shared/logic';
import { type Conn, type CreateInfo, type Status, TEST_MODE, connect, playerId, roomExistsLocally } from './net';

const bank = bankJson as WordBank;
const GAME = 'TikTalk';
const BRAND = 'Pocket Party';

document.documentElement.lang = bank.lang;
document.documentElement.dir = bank.dir;

const app = document.getElementById('app')!;
const pid = playerId();

type Step = 'host' | 'code' | 'room';

const ui = {
  step: 'host' as Step,
  name: localStorage.getItem('pp-name') || '',
  code: '',
  codeInput: '',
  state: null as State | null,
  status: 'connecting' as Status,
  sheet: '' as '' | 'menu' | 'rules' | 'invite' | 'remove' | 'close' | 'teams',
  watch: false,   // opened as a spectator link: read-only, never joins
  wasIn: false,   // was a player at some point, so a later absence means "removed"
  joinTeam: -1,
  lastTurn: 0,
  toast: '',
};
let conn: Conn | null = null;
let creating: CreateInfo | undefined;
let toastTimer = 0;

/* ---------- helpers ---------- */

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const teamName = (t: number) => `Team ${t + 1}`;
const me = () => ui.state?.players.find((p) => p.id === pid);
const isHost = () => !!ui.state && ui.state.hostId === pid;
const roomLink = () => `${location.origin}/play?room=${ui.code}`;
const watchLink = () => `${roomLink()}&watch`;
const act = (a: Action) => conn?.act(a);
const catById = (id: string) => bank.categories.find((c) => c.id === id);
const nameOf = (s: State, id: string) => esc(s.players.find((p) => p.id === id)?.name || 'Someone');

function toast(msg: string) {
  ui.toast = msg;
  const el = document.querySelector('.toast');
  if (el) el.textContent = msg;
  else render();
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { ui.toast = ''; render(); }, 2200);
}

async function copy(text: string, done = 'Link copied') {
  try { await navigator.clipboard.writeText(text); toast(done); }
  catch { prompt('Copy this link:', text); }
}

async function share() {
  const data = { title: `${GAME} on ${BRAND}`, text: `Join my ${GAME} room: ${ui.code}`, url: roomLink() };
  if (navigator.share) { try { await navigator.share(data); } catch { /* cancelled */ } return; }
  copy(roomLink());
}

/* ---------- connection ---------- */

function openRoom(code: string, create?: CreateInfo) {
  ui.code = code;
  ui.step = 'room';
  ui.state = null;
  ui.status = 'connecting';
  creating = create;
  history.replaceState(null, '', `/play?room=${code}${ui.watch ? '&watch' : ''}`);
  conn?.close();
  conn = connect(code, pid, bank, { state: onState, status: onStatus }, create);
  render();
}

function onStatus(st: Status) {
  if (st === 'taken' && creating && !ui.state) { openRoom(newCode(), creating); return; }
  ui.status = st;
  render();
}

function onState(s: State) {
  ui.state = s;
  const mine = s.players.find((p) => p.id === pid);
  if (mine) ui.wasIn = true;
  // A short buzz when your team's turn comes up.
  if (s.phase === 'ready' && s.turn && mine && mine.team === s.turn.team && s.turn.n !== ui.lastTurn) {
    ui.lastTurn = s.turn.n;
    navigator.vibrate?.(80);
  }
  render();
}

function createRoom() {
  const name = ui.name.trim();
  if (!name) return;
  localStorage.setItem('pp-name', name);
  let code = newCode();
  while (TEST_MODE && roomExistsLocally(code)) code = newCode();
  openRoom(code, { name, settings: defaultSettings(bank) });
}

/* ---------- pieces ---------- */

const top = () => `<header class="top">
  <a class="logo" href="/">${BRAND}</a>
  <span class="tag">${GAME}</span>
  ${ui.step === 'room' && ui.state && ui.state.phase !== 'closed' && me() ? `<span class="top-end">
    <button type="button" class="ghost" data-do="menu" aria-haspopup="dialog">Menu</button>
  </span>` : ''}
</header>`;

const nameField = (id: string) => `<label class="label" for="${id}">Your name</label>
  <input class="input" id="${id}" data-model="name" maxlength="16" placeholder="Name your friends know" autocomplete="given-name" enterkeyhint="done" value="${esc(ui.name)}">`;

function stepper(value: string, minus: string, plus: string, aria: string) {
  return `<div class="stepper" role="group" aria-label="${aria}">
    <button type="button" data-do="${minus}" aria-label="Less">−</button>
    <output>${value}</output>
    <button type="button" data-do="${plus}" aria-label="More">+</button>
  </div>`;
}

/** host: draggable names · join: pick a team once, when entering · view: read-only (only the host moves people). */
function teamBoxes(s: State, mode: 'host' | 'view' | 'join') {
  const boxes = [];
  for (let t = 0; t < s.settings.teams; t++) {
    const members = teamMembers(s, t);
    const chosen = mode === 'join' && ui.joinTeam === t;
    const names = members.length
      ? members.map((p) => (mode === 'host'
        ? `<button type="button" class="chip drag" data-do="move" data-arg="${esc(p.id)}" title="Drag to another team, or tap to send to the next team">${esc(p.name)}${p.id === s.hostId ? ' (host)' : ''}</button>`
        : `<span class="chip${p.online ? '' : ' away'}">${esc(p.name)}</span>`)).join('')
      : '<span class="muted">Empty</span>';
    const head = `<span class="team-h"><i class="dot t${t}"></i><b>${teamName(t)}</b><small>${members.length}</small></span>`;
    boxes.push(mode === 'join'
      ? `<button type="button" class="team" aria-pressed="${chosen}" data-do="joinTeam" data-arg="${t}">${head}<span class="chips">${names}</span></button>`
      : `<div class="team${mode === 'view' && me()?.team === t ? ' mine' : ''}" data-team="${t}">${head}<span class="chips">${names}</span></div>`);
  }
  return `<div class="teams">${boxes.join('')}</div>`;
}

function qrSvg(text: string) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
}

/* ---------- views: before the room ---------- */

function hostView() {
  return `<main class="wrap">${top()}
  <h1 class="title">Host a ${GAME} game</h1>
  <p class="lead">Add your name and we'll make a room. Friends join with a code or by scanning your screen.</p>
  <section class="card">${nameField('host-name')}</section>
  <button type="button" class="btn primary big" data-do="create" data-enable="name">Make a room</button>
  <p class="alt">Got a code already? <button type="button" class="link" data-do="toCode">Join a game</button></p>
</main>`;
}

function codeView() {
  return `<main class="wrap">${top()}
  <h1 class="title">Join a game</h1>
  <section class="card"><label class="label" for="code-in">Room code</label>
    <input class="input code-in" id="code-in" data-model="codeInput" maxlength="4" placeholder="····" autocomplete="off" autocapitalize="characters" spellcheck="false" enterkeyhint="go" value="${esc(ui.codeInput)}">
    <p class="note">It's the 4 characters on the host's screen.</p></section>
  <button type="button" class="btn primary big" data-do="codeGo" data-enable="code">Find the room</button>
  <p class="alt">Running it yourself? <a class="link" href="/play">Host a game</a></p>
</main>`;
}

function joinView(s: State) {
  if (ui.joinTeam < 0 || ui.joinTeam >= s.settings.teams) {
    // Start on the smallest team so groups stay even. In a running game a team with only
    // 1 player comes first: the game is on hold until it has company.
    const sizes = Array.from({ length: s.settings.teams }, (_, t) => teamMembers(s, t).length);
    const needy = s.phase === 'lobby' ? [] : thinTeams(s);
    ui.joinTeam = needy.length ? needy[0] : sizes.indexOf(Math.min(...sizes));
  }
  const waiting = s.phase !== 'lobby' && thinTeams(s).length
    ? `<p class="note">${thinTeams(s).map(teamName).join(' and ')} ${thinTeams(s).length > 1 ? 'are' : 'is'} waiting for a player, and the game is on hold until someone joins.</p>` : '';
  const full = s.players.length >= MAX_PLAYERS;
  return `<main class="wrap">${top()}
  <h1 class="title">Room <span class="code-chip">${esc(s.code)}</span></h1>
  ${full ? `<section class="card"><p class="lead">This room already has ${MAX_PLAYERS} players. Ask the host to open a new one.</p></section>` : `
  <section class="card">${nameField('join-name')}
    <p class="label gap">Pick a team</p>${teamBoxes(s, 'join')}${waiting}</section>
  <button type="button" class="btn primary big" data-do="join" data-enable="name">Join the room</button>`}
</main>`;
}

/* ---------- views: lobby ---------- */

const testNote = () => (TEST_MODE
  ? '<p class="note test"><b>Test mode:</b> rooms only live in this browser. Open the link in another tab to add players. Phones can join once the room server is online.</p>'
  : '');

function hostLobby(s: State) {
  const cats = s.settings.categories.map(catById).filter(Boolean) as WordBank['categories'];
  const words = cats.reduce((n, c) => n + c.words.length, 0);
  const reason = canStart(s);
  return `<main class="wrap">${top()}
  <section class="card invite">
    <div class="invite-text">
      <p class="label">Room code</p>
      <p class="bigcode">${esc(s.code)}</p>
      <p class="note">Scan the square, or go to <b>${esc(location.host)}/play</b> and type the code.</p>
    </div>
    <div class="qr" role="img" aria-label="QR code for the room link">${qrSvg(roomLink())}</div>
    <div class="row"><button type="button" class="btn" data-do="copy">Copy link</button><button type="button" class="btn" data-do="share">Share</button></div>
    ${testNote()}
  </section>

  <section class="card">
    <div class="card-h"><h2>Teams</h2>${stepper(String(s.settings.teams), 'teams-', 'teams+', 'Number of teams')}</div>
    <p class="note">${s.players.length} of ${MAX_PLAYERS} players. Drag a name onto another team, or tap it to send them to the next team.</p>
    ${teamBoxes(s, 'host')}
    <button type="button" class="btn" data-do="shuffle"${s.players.length < 2 ? ' disabled' : ''}>Shuffle teams</button>
  </section>

  <section class="card">
    <div class="card-h"><h2>Word categories</h2><span class="muted">${words} words</span></div>
    <div class="cats">${bank.categories.map((c) => {
      const on = s.settings.categories.includes(c.id);
      return `<button type="button" class="cat" aria-pressed="${on}" data-do="cat" data-arg="${c.id}"><span aria-hidden="true">${c.emoji}</span>${esc(c.name)}<small>${c.words.length}</small></button>`;
    }).join('')}</div>
    <div class="row"><button type="button" class="link" data-do="catsAll">Select all</button><button type="button" class="link" data-do="catsNone">Clear</button><a class="link" href="/library" target="_blank" rel="noopener">Browse all words</a></div>
  </section>

  <section class="card">
    <h2>Words from earlier games</h2>
    <div class="set"><span><b>Include them</b><small>${(s.pastCount ?? 0) ? `${s.pastCount} words already used in this room` : 'None yet. This fills up after your first game.'}</small></span><button type="button" class="switch" role="switch" aria-checked="${!!s.settings.includePast}" aria-label="Include words from earlier games" data-do="includePast"${(s.pastCount ?? 0) ? '' : ' disabled'}><i></i></button></div>
  </section>

  <section class="card">
    <h2>Rules for this game</h2>
    <div class="set"><span><b>Turn length</b><small>Seconds per turn</small></span>${stepper(`${s.settings.turnSeconds}s`, 'secs-', 'secs+', 'Turn length')}</div>
    <div class="set"><span><b>Target</b><small>Points needed to win</small></span>${stepper(String(s.settings.pointsToWin), 'pts-', 'pts+', 'Points to win')}</div>
    <div class="set"><span><b>Show categories</b><small>Mark each word with its category</small></span><button type="button" class="switch" role="switch" aria-checked="${s.settings.showCategories}" aria-label="Show categories" data-do="showCats"><i></i></button></div>
  </section>

  <button type="button" class="btn primary big" data-do="start"${reason ? ' disabled' : ''}>Start the game</button>
  ${reason ? `<p class="why">${reason}</p>` : ''}
</main>`;
}

function playerLobby(s: State) {
  const mine = me()!;
  return `<main class="wrap">${top()}
  <section class="card">
    <h1 class="title sm">You're in, ${esc(mine.name)}</h1>
    <p class="lead">${nameOf(s, s.hostId)} starts the game when everyone's here. Wrong team? Ask the host to move you.</p>
    ${teamBoxes(s, 'view')}
  </section>
  <p class="note center">${s.settings.turnSeconds}-second turns · target ${s.settings.pointsToWin} points${s.pastCount ? ` · words from earlier games ${s.settings.includePast ? 'included' : 'left out'}` : ''}</p>
</main>`;
}

/* ---------- views: turns ---------- */

function scoreboard(s: State) {
  const playing = s.turn?.team ?? -1;
  const myTeam = me()?.team ?? -1;
  const list = activeTeams(s).length ? activeTeams(s) : Array.from({ length: s.settings.teams }, (_, t) => t);
  return `<section class="card scores" aria-label="Scores">
    ${list.map((t) => {
      const score = s.scores[t] || 0;
      const pct = Math.min(100, (score / s.settings.pointsToWin) * 100);
      return `<div class="score${t === playing ? ' on' : ''}">
        <span class="score-h"><i class="dot t${t}"></i><b>${teamName(t)}</b>${t === myTeam ? '<small>you</small>' : ''}</span>
        <span class="score-names">${teamMembers(s, t).map((p) => esc(p.name)).join(', ')}</span>
        <span class="bar"><i style="inline-size:${pct}%"></i></span>
        <b class="score-n">${score}</b>
        ${isHost() ? `<span class="adj"><button type="button" data-do="adjust" data-arg="${t}:-1" aria-label="Take a point from ${teamName(t)}">−1</button><button type="button" data-do="adjust" data-arg="${t}:1" aria-label="Give ${teamName(t)} a point">+1</button></span>` : ''}
      </div>`;
    }).join('')}
    <p class="note">Turn ${s.turn?.n ?? '–'} · target ${s.settings.pointsToWin}${targetReached(s) ? ' · target reached, finishing the round' : ''}</p>
  </section>`;
}

const timer = () => `<div class="timer"><span class="clock" data-left>--</span><span class="track"><i data-bar></i></span></div>`;

function wordList(s: State) {
  return `<ol class="words">${s.turn!.words.map((w) => {
    const cat = s.settings.showCategories ? catById(w.cat) : undefined;
    return `<li><b>${esc(w.text)}</b>${cat ? `<small>${cat.emoji} ${esc(cat.name)}</small>` : ''}</li>`;
  }).join('')}</ol>`;
}

function hostControls(s: State) {
  if (!isHost()) return '';
  const t = s.turn!;
  if (s.phase === 'ready') {
    return `<div class="host"><p class="label">Host</p><div class="row">
      ${t.describer !== pid ? '<button type="button" class="btn" data-do="go">Start their turn</button>' : ''}
      <button type="button" class="btn" data-do="skip">Skip turn</button></div></div>`;
  }
  return `<div class="host"><p class="label">Host</p><div class="row">
    <button type="button" class="btn" data-do="${t.pausedLeft ? 'resume' : 'pause'}">${t.pausedLeft ? 'Resume' : 'Pause'}</button>
    <button type="button" class="btn" data-do="subTime">−10 s</button>
    <button type="button" class="btn" data-do="addTime">+10 s</button>
    <button type="button" class="btn" data-do="endTurn">End turn</button>
    <button type="button" class="btn" data-do="redo">New words</button>
    <button type="button" class="btn" data-do="skip">Skip</button></div></div>`;
}

function stage(body: string, s: State) {
  return `<main class="wrap">${top()}<section class="card stage">${body}</section>${scoreboard(s)}</main>`;
}

function readyView(s: State) {
  const t = s.turn!;
  const who = nameOf(s, t.describer);
  const mine = me();
  if (t.describer === pid) {
    return stage(`<p class="kicker">Turn ${t.n} · ${teamName(t.team)}</p>
      <h1 class="title">You're describing</h1>
      <p class="lead">You'll get 5 words. Explain them so your team can guess, but never say the word itself.</p>
      <button type="button" class="btn primary big" data-do="go">Show my words</button>
      ${hostControls(s)}`, s);
  }
  const ours = mine && mine.team === t.team;
  return stage(`<p class="kicker">Turn ${t.n} · ${teamName(t.team)}</p>
    <h1 class="title">${who} is describing</h1>
    <p class="lead">${ours ? 'That\'s your team. Get ready to shout guesses.' : 'You\'ll see their words. Call it out if a word slips.'}</p>
    ${hostControls(s)}`, s);
}

function playingView(s: State) {
  const t = s.turn!;
  const who = nameOf(s, t.describer);
  const mine = me();
  const paused = t.pausedLeft ? '<p class="paused">Paused</p>' : '';
  if (t.describer === pid) {
    return stage(`${timer()}${paused}
      <p class="kicker">Explain these. Don't say them.</p>
      ${wordList(s)}
      <button type="button" class="link" data-do="endTurn">I'm done</button>
      ${hostControls(s)}`, s);
  }
  if (mine && mine.team === t.team) {
    return stage(`${timer()}${paused}
      <div class="guess"><b>Guess!</b><p>${who} is explaining. Shout your answers.</p></div>
      ${hostControls(s)}`, s);
  }
  return stage(`${timer()}${paused}
    <p class="kicker">${teamName(t.team)} is playing · ${who} describes</p>
    ${wordList(s)}
    <p class="note">These are their words. If ${who} says one, call it.</p>
    ${hostControls(s)}`, s);
}

function resultsView(s: State) {
  const t = s.turn!;
  const host = isHost();
  const pts = turnPoints(t);
  const label = (m: number) => (m === 1 ? 'Got it +1' : m === -1 ? 'Said it −1' : 'Missed');
  return stage(`<p class="kicker">Turn ${t.n} is over</p>
    <h1 class="title">${teamName(t.team)}: ${pts > 0 ? '+' : pts < 0 ? '−' : ''}${Math.abs(pts)}</h1>
    <p class="lead">${host ? 'Tap a word to change its score, then go on.' : 'The host is scoring this turn.'}</p>
    <div class="results">${t.words.map((w, i) => `<button type="button" class="res m${w.mark < 0 ? 'n' : w.mark}" data-do="mark" data-arg="${i}"${host ? '' : ' disabled'}>
      <b>${esc(w.text)}</b><span>${label(w.mark)}</span></button>`).join('')}</div>
    ${host ? '<button type="button" class="btn primary big" data-do="continue">Next turn</button><button type="button" class="btn" data-do="redo">Redo this turn with new words</button>' : ''}`, s);
}

function overView(s: State) {
  const order = activeTeams(s).sort((a, b) => (s.scores[b] || 0) - (s.scores[a] || 0));
  const w = s.winner ?? order[0];
  const mine = me();
  return `<main class="wrap">${top()}<section class="card stage">
    <p class="kicker">Game over</p>
    <h1 class="title">${teamName(w)} wins</h1>
    <p class="lead">${mine && mine.team === w ? 'That\'s you. Well played!' : 'Thanks for playing.'}</p>
    <ol class="standings">${order.map((t) => `<li${t === w ? ' class="win"' : ''}><i class="dot t${t}"></i><span><b>${teamName(t)}</b><small>${teamMembers(s, t).map((p) => esc(p.name)).join(', ')}</small></span><b>${s.scores[t] || 0}</b></li>`).join('')}</ol>
    ${isHost() ? '<button type="button" class="btn primary big" data-do="again">Play again</button>' : '<p class="note center">The host can start a new round.</p>'}
  </section></main>`;
}

function closedView() {
  return `<main class="wrap">${top()}<section class="card stage">
    <h1 class="title">This game is closed</h1>
    <p class="lead">The host ended it. Thanks for playing!</p>
    <a class="btn primary big" href="/play">${isHost() ? 'Host a new game' : 'Back to start'}</a>
  </section></main>`;
}

function removedView() {
  return `<main class="wrap">${top()}<section class="card stage">
    <h1 class="title">You were removed</h1>
    <p class="lead">The host took you out of this game. You can ask to join again.</p>
    <button type="button" class="btn primary big" data-do="rejoin">Join again</button>
    <a class="link" href="/">Leave</a>
  </section></main>`;
}

/* Spectator: scores and whose turn it is, never the words (the room server doesn't send them). */
function watchView(s: State) {
  const t = s.turn;
  const open = (body: string) => `<main class="wrap">${top()}<section class="card stage">${body}</section>${scoreboard(s)}
    <p class="alt"><button type="button" class="link" data-do="unwatch">Join as a player instead</button></p></main>`;
  if (s.phase === 'lobby') return open(`<p class="kicker">Room ${esc(s.code)}</p><h1 class="title">Waiting for the host</h1><p class="lead">The game starts soon.</p>`);
  if (s.phase === 'results' && t) return resultsView(s);
  if (s.phase === 'over') return overView(s);
  if (!t) return open('');
  if (s.held) return open(`<p class="kicker">Game on hold</p><h1 class="title">Waiting for a player</h1><p class="lead">${thinTeams(s).map(teamName).join(' and ')} need${thinTeams(s).length > 1 ? '' : 's'} another player. Room code ${esc(s.code)}.</p>`);
  const who = nameOf(s, t.describer);
  if (s.phase === 'ready') return open(`<p class="kicker">Turn ${t.n} · ${teamName(t.team)}</p><h1 class="title">${who} is describing next</h1>`);
  return open(`${timer()}${t.pausedLeft ? '<p class="paused">Paused</p>' : ''}<p class="kicker">${teamName(t.team)} is playing · ${who} describes</p><p class="note">Spectators don't see the words.</p>`);
}

function holdCard(s: State) {
  const thin = thinTeams(s);
  const names = thin.map(teamName).join(' and ');
  return `<section class="card hold" role="status"><h2>Game on hold</h2>
    <p class="lead">${names} ${thin.length > 1 ? 'have' : 'has'} only 1 player. It carries on as soon as someone joins ${thin.length > 1 ? 'them' : 'that team'}.</p>
    <p class="note">Room code <b>${esc(s.code)}</b></p>
    ${isHost() ? `<div class="row"><button type="button" class="btn" data-do="invite">Invite someone</button><button type="button" class="btn" data-do="teamsSheet">Change teams</button><button type="button" class="btn" data-do="removeList">Remove a player</button><button type="button" class="btn" data-do="again">Back to lobby</button></div>
    <p class="note">Back to lobby resets the scores.</p>` : ''}
  </section>`;
}

function roomView() {
  const s = ui.state;
  if (!s) {
    if (ui.status === 'denied') {
      return `<main class="wrap">${top()}<h1 class="title">Couldn't verify you</h1>
      <section class="card"><p class="lead">The room didn't accept this tab. Close it and open the room link again to join as yourself.</p></section>
      <button type="button" class="btn primary big" data-do="toCode">Enter a code</button></main>`;
    }
    if (ui.status === 'missing') {
      return `<main class="wrap">${top()}<h1 class="title">No room with that code</h1>
      <section class="card"><p class="lead">Room <b>${esc(ui.code)}</b> isn't open. Check the code with your host.</p>
      ${TEST_MODE ? '<p class="note">Test mode: rooms only exist in the browser that made them.</p>' : ''}</section>
      <button type="button" class="btn primary big" data-do="toCode">Try another code</button></main>`;
    }
    return `<main class="wrap">${top()}<div class="wait"><span class="spin" aria-hidden="true"></span><p>${ui.status === 'offline' ? 'Waiting for the host…' : 'Connecting…'}</p></div></main>`;
  }
  if (s.phase === 'closed') return closedView();
  if (!me()) return ui.watch ? watchView(s) : ui.wasIn ? removedView() : joinView(s);
  const banner = ui.status === 'offline' || ui.status === 'connecting' ? '<p class="net" role="status">Reconnecting…</p>' : '';
  let body = s.phase === 'lobby' ? (isHost() ? hostLobby(s) : playerLobby(s))
    : s.phase === 'ready' ? readyView(s)
    : s.phase === 'playing' ? playingView(s)
    : s.phase === 'results' ? resultsView(s)
    : overView(s);
  if (s.held && (s.phase === 'ready' || s.phase === 'playing' || s.phase === 'results')) {
    // Show why nothing moves, and grey out the buttons that would move the game on.
    body = body.replace('</header>', `</header>${holdCard(s)}`).replace(/data-do="(go|continue|skip|resume)"/g, '$& disabled');
  }
  return banner + body;
}

const sheet = (inner: string, label: string) => `<div class="shade" data-do="close"></div>
  <div class="sheet" role="dialog" aria-modal="true" aria-label="${label}">${inner}</div>`;

const row = (action: string, label: string, hint = '', arg = '') =>
  `<button type="button" class="menu-row" data-do="${action}"${arg ? ` data-arg="${esc(arg)}"` : ''}><span><b>${label}</b>${hint ? `<small>${hint}</small>` : ''}</span><i aria-hidden="true">›</i></button>`;

function sheetView() {
  const s = ui.state;
  if (!ui.sheet) return '';
  if (ui.sheet === 'rules') {
    return sheet(`<h2>How ${GAME} works</h2>
    <ol class="rules">
      <li>Split into teams. Teams play one after another.</li>
      <li>Each turn, one player from the playing team is picked at random to describe.</li>
      <li>The describer gets 5 words and explains them without saying them.</li>
      <li>Their teammates see only a "Guess!" screen and shout answers.</li>
      <li>Every other team sees the 5 words too, so they can catch a slip.</li>
      <li>The host scores each turn. When a team reaches the target the round is finished, so every team gets the same number of turns. Highest score wins, and a tie plays another round.</li>
    </ol>
    <button type="button" class="btn primary" data-do="close">Got it</button>`, 'How to play');
  }
  if (!s) return '';
  if (ui.sheet === 'invite') {
    return sheet(`<h2>Invite others</h2>
    <p class="bigcode">${esc(s.code)}</p>
    <div class="qr qr-lg" role="img" aria-label="QR code for the room link">${qrSvg(roomLink())}</div>
    <p class="note">Scan the square, or go to <b>${esc(location.host)}/play</b> and type the code.</p>
    <div class="row"><button type="button" class="btn" data-do="copy">Copy link</button><button type="button" class="btn" data-do="share">Share</button></div>
    <button type="button" class="link" data-do="menu">Back</button>`, 'Invite others');
  }
  if (ui.sheet === 'remove') {
    const others = s.players.filter((p) => p.id !== s.hostId);
    return sheet(`<h2>Remove players</h2>
    ${others.length ? `<ul class="remove-list">${others.map((p) => `<li><span><i class="dot t${p.team}"></i>${esc(p.name)}<small>${teamName(p.team)}${p.online ? '' : ' · away'}</small></span><button type="button" class="ghost danger" data-do="kick" data-arg="${esc(p.id)}">Remove</button></li>`).join('')}</ul>`
      : '<p class="lead">Nobody else is in the room yet.</p>'}
    <button type="button" class="link" data-do="menu">Back</button>`, 'Remove players');
  }
  if (ui.sheet === 'teams') {
    const t = s.turn;
    const running = s.phase === 'playing' && t && !t.pausedLeft;
    return sheet(`<h2>Change teams</h2>
    <p class="note">Drag a name onto another team, or tap it to send them to the next team.</p>
    ${running ? '<p class="note test"><b>The clock is running.</b> Pause the game to move players.</p><button type="button" class="btn" data-do="pause">Pause now</button>' : ''}
    ${teamBoxes(s, 'host')}
    <p class="note">Moves only work while the clock is stopped. The describer stays put during their turn, and at least 2 teams must stay in play.</p>
    <button type="button" class="btn primary" data-do="close">Done</button>`, 'Change teams');
  }
  if (ui.sheet === 'close') {
    return sheet(`<h2>Close this game?</h2>
    <p class="lead">Everyone is told the game is over, and the room code stops working. This can't be undone.</p>
    <button type="button" class="btn danger big" data-do="closeGame">Close the game</button>
    <button type="button" class="link" data-do="menu">Keep playing</button>`, 'Close the game');
  }
  // main menu
  const host = isHost();
  const canFull = !!document.fullscreenEnabled;
  return sheet(`<h2>Menu</h2>
    <div class="menu-list">
      ${canFull ? `<div class="menu-row static"><span><b>Play in fullscreen mode</b></span><button type="button" class="switch" role="switch" aria-checked="${!!document.fullscreenElement}" aria-label="Fullscreen" data-do="fullscreen"><i></i></button></div>` : ''}
      ${row('rules', 'Help', 'How the game works')}
      ${row('invite', 'Invite others', 'Show the code and QR to add players')}
      ${host ? row('spectator', 'Copy spectator link', 'For a screen or anyone watching. They never see the words') : ''}
      ${host && s && s.phase !== 'lobby' && s.phase !== 'over' ? row('teamsSheet', 'Change teams', 'Move players between teams while the game is paused') : ''}
      ${host ? row('removeList', 'Remove players') : ''}
      ${host ? row('closeAsk', 'Close game', 'End it for everyone') : ''}
      ${host ? '' : row('leave', 'Leave game')}
    </div>
    <button type="button" class="btn" data-do="close">Close menu</button>`, 'Menu');
}

/* ---------- render ---------- */

function view() {
  const main = ui.step === 'host' ? hostView() : ui.step === 'code' ? codeView() : roomView();
  return `${main}${sheetView()}${ui.toast ? `<p class="toast" role="status">${esc(ui.toast)}</p>` : ''}`;
}

function syncEnabled() {
  for (const el of app.querySelectorAll<HTMLButtonElement>('[data-enable]')) {
    const need = el.dataset.enable;
    el.disabled = need === 'name' ? !ui.name.trim() : need === 'code' ? ui.codeInput.length !== 4 : false;
  }
}

function render() {
  const active = document.activeElement as HTMLInputElement | null;
  const focusId = active && app.contains(active) && active.id ? active.id : '';
  const sel = focusId && typeof active!.selectionStart === 'number' ? [active!.selectionStart, active!.selectionEnd] : null;
  const typed = focusId && active!.tagName === 'INPUT' ? active!.value : null;
  app.innerHTML = view();
  if (focusId) {
    const el = document.getElementById(focusId) as HTMLInputElement | null;
    if (el) {
      if (typed !== null) el.value = typed;
      el.focus({ preventScroll: true });
      if (sel) try { el.setSelectionRange(sel[0], sel[1]); } catch { /* not a text field */ }
    }
  }
  syncEnabled();
  updateTimer();
}

function updateTimer() {
  const s = ui.state;
  if (!s || s.phase !== 'playing' || !s.turn || !conn) return;
  const left = timeLeft(s.turn, conn.now());
  const secs = Math.ceil(left / 1000);
  const total = s.settings.turnSeconds * 1000;
  for (const el of app.querySelectorAll<HTMLElement>('[data-left]')) {
    el.textContent = String(secs);
    el.classList.toggle('low', secs <= 10);
  }
  for (const el of app.querySelectorAll<HTMLElement>('[data-bar]')) {
    el.style.inlineSize = `${Math.min(100, (left / total) * 100)}%`;
    el.classList.toggle('low', secs <= 10);
  }
}
setInterval(updateTimer, 200);

/* ---------- drag a player onto a team (host, lobby) ---------- */
// Pointer events, so it works with a finger as well as a mouse. The dragged name
// is a floating copy; the real list keeps redrawing as room updates arrive.

/** Move a player (host). In a live game the rules may say no; tell the host why. */
function moveTo(id: string, team: number) {
  const s = ui.state;
  if (!s) return;
  const why = s.phase === 'lobby' ? null : moveBlock(s, id, team);
  if (why) toast(why);
  else act({ t: 'setTeam', player: id, team });
}

let suppressTapUntil = 0;
let drag: { id: string; label: string; x: number; y: number; moved: boolean; ghost: HTMLElement | null; over: number } | null = null;

const teamAt = (x: number, y: number) => {
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('.team[data-team]');
  return el ? Number(el.dataset.team) : -1;
};

function markDropTarget(team: number) {
  for (const el of app.querySelectorAll<HTMLElement>('.team[data-team]')) el.classList.toggle('drop', Number(el.dataset.team) === team);
}

function endDrag(apply: boolean) {
  if (!drag) return;
  const d = drag;
  drag = null;
  d.ghost?.remove();
  markDropTarget(-1);
  document.body.classList.remove('dragging');
  if (!d.moved) return;
  suppressTapUntil = Date.now() + 350;
  const p = ui.state?.players.find((x) => x.id === d.id);
  if (apply && p && d.over >= 0 && d.over !== p.team) moveTo(d.id, d.over);
}

app.addEventListener('pointerdown', (e) => {
  if (!isHost() || !ui.state || (ui.state.phase !== 'lobby' && ui.sheet !== 'teams') || (e.pointerType === 'mouse' && e.button !== 0)) return;
  const chip = (e.target as Element).closest<HTMLElement>('.chip.drag');
  if (!chip) return;
  drag = { id: chip.dataset.arg!, label: chip.textContent || '', x: e.clientX, y: e.clientY, moved: false, ghost: null, over: -1 };
});

document.addEventListener('pointermove', (e) => {
  if (!drag) return;
  if (!drag.moved) {
    if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 8) return;
    drag.moved = true;
    drag.ghost = Object.assign(document.createElement('div'), { className: 'chip ghost-chip', textContent: drag.label });
    document.body.append(drag.ghost);
    document.body.classList.add('dragging');
  }
  drag.ghost!.style.transform = `translate(${e.clientX}px, ${e.clientY}px) translate(-50%, -130%)`;
  drag.over = teamAt(e.clientX, e.clientY);
  markDropTarget(drag.over);
});
document.addEventListener('pointerup', () => endDrag(true));
document.addEventListener('pointercancel', () => endDrag(false));

/* ---------- actions ---------- */

const settings =(patch: Partial<State['settings']>) => act({ t: 'settings', patch });

const handlers: Record<string, (arg: string) => void> = {
  create: () => createRoom(),
  toCode: () => { conn?.close(); conn = null; ui.step = 'code'; ui.codeInput = ''; history.replaceState(null, '', '/play?join'); render(); },
  codeGo: () => { if (ui.codeInput.length === 4) openRoom(ui.codeInput); },
  copy: () => copy(roomLink()),
  share: () => share(),
  menu: () => { ui.sheet = 'menu'; render(); },
  rules: () => { ui.sheet = 'rules'; render(); },
  invite: () => { ui.sheet = 'invite'; render(); },
  removeList: () => { ui.sheet = 'remove'; render(); },
  teamsSheet: () => { ui.sheet = 'teams'; render(); },
  closeAsk: () => { ui.sheet = 'close'; render(); },
  close: () => { ui.sheet = ''; render(); },
  spectator: () => { ui.sheet = ''; render(); copy(watchLink(), 'Spectator link copied'); },
  fullscreen: () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen?.().catch(() => toast('Fullscreen is blocked here'));
  },
  kick: (id) => {
    const p = ui.state?.players.find((x) => x.id === id);
    if (p && confirm(`Remove ${p.name} from the game?`)) act({ t: 'kick', player: id });
  },
  closeGame: () => { ui.sheet = ''; act({ t: 'close' }); },
  unwatch: () => { ui.watch = false; history.replaceState(null, '', `/play?room=${ui.code}`); render(); },
  rejoin: () => { ui.wasIn = false; render(); },
  'teams-': () => settings({ teams: ui.state!.settings.teams - 1 }),
  'teams+': () => settings({ teams: ui.state!.settings.teams + 1 }),
  'secs-': () => settings({ turnSeconds: ui.state!.settings.turnSeconds - 10 }),
  'secs+': () => settings({ turnSeconds: ui.state!.settings.turnSeconds + 10 }),
  'pts-': () => settings({ pointsToWin: ui.state!.settings.pointsToWin - 5 }),
  'pts+': () => settings({ pointsToWin: ui.state!.settings.pointsToWin + 5 }),
  showCats: () => settings({ showCategories: !ui.state!.settings.showCategories }),
  includePast: () => settings({ includePast: !ui.state!.settings.includePast }),
  cat: (id) => {
    const cur = ui.state!.settings.categories;
    settings({ categories: cur.includes(id) ? cur.filter((c) => c !== id) : [...cur, id] });
  },
  catsAll: () => settings({ categories: bank.categories.map((c) => c.id) }),
  catsNone: () => settings({ categories: [] }),
  shuffle: () => { act({ t: 'shuffle' }); toast('Teams shuffled'); },
  move: (id) => {
    if (Date.now() < suppressTapUntil) return; // the pointer-up of a drag, not a tap
    const s = ui.state!;
    const p = s.players.find((x) => x.id === id);
    if (p) moveTo(id, (p.team + 1) % s.settings.teams);
  },
  joinTeam: (t) => { ui.joinTeam = Number(t); render(); },
  join: () => {
    const name = ui.name.trim();
    if (!name) return;
    localStorage.setItem('pp-name', name);
    act({ t: 'join', name, team: ui.joinTeam });
  },
  leave: () => { act({ t: 'leave' }); setTimeout(() => { location.href = '/'; }, 150); },
  start: () => act({ t: 'start' }),
  go: () => act({ t: 'go' }),
  skip: () => act({ t: 'skip' }),
  redo: () => {
    const t = ui.state?.turn;
    if (t && confirm(`Throw this turn away and give ${nameOf(ui.state!, t.describer)} new words? Nothing from it is scored.`)) act({ t: 'redo' });
  },
  pause: () => act({ t: 'pause' }),
  resume: () => act({ t: 'resume' }),
  addTime: () => act({ t: 'addTime', seconds: 10 }),
  subTime: () => act({ t: 'addTime', seconds: -10 }),
  endTurn: () => act({ t: 'endTurn' }),
  mark: (i) => {
    const w = ui.state?.turn?.words[Number(i)];
    if (!w) return;
    // Tap cycles: missed → got it → said it → missed.
    const next = w.mark === 0 ? 1 : w.mark === 1 ? -1 : 0;
    act({ t: 'mark', index: Number(i), mark: next });
  },
  continue: () => act({ t: 'continue' }),
  adjust: (arg) => {
    const [t, d] = arg.split(':').map(Number);
    act({ t: 'adjust', team: t, delta: d });
  },
  again: () => act({ t: 'toLobby' }),
};

app.addEventListener('click', (e) => {
  const el = (e.target as Element).closest<HTMLElement>('[data-do]');
  if (!el || (el as HTMLButtonElement).disabled) return;
  handlers[el.dataset.do!]?.(el.dataset.arg || '');
});

app.addEventListener('input', (e) => {
  const el = e.target as HTMLInputElement;
  const model = el.dataset.model;
  if (model === 'name') ui.name = el.value;
  if (model === 'codeInput') {
    const clean = [...el.value.toUpperCase()].filter((c) => CODE_CHARS.includes(c)).join('').slice(0, 4);
    if (clean !== el.value) el.value = clean;
    ui.codeInput = clean;
  }
  syncEnabled();
});

app.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const id = (e.target as HTMLElement).id;
  if (id === 'host-name') handlers.create('');
  else if (id === 'join-name') handlers.join('');
  else if (id === 'code-in') handlers.codeGo('');
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && ui.sheet) { ui.sheet = ''; render(); }
});

/* ---------- start ---------- */

const params = new URLSearchParams(location.search);
const room = (params.get('room') || '').toUpperCase();
ui.watch = params.has('watch');
document.addEventListener('fullscreenchange', () => { if (ui.sheet === 'menu') render(); });
if (room.length === 4 && [...room].every((c) => CODE_CHARS.includes(c))) openRoom(room);
else if (params.has('join')) { ui.step = 'code'; render(); }
else render();
