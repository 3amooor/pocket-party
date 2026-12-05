// The site's pages as plain HTML strings. Two real pages: the home page and
// the game at /play (which the game script fills in), plus a 404.

export const BRAND = 'Pocket Party';
export const GAME = 'TikTalk';

const ICON = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='9' fill='%230b1530'/%3E%3Ccircle cx='16' cy='16' r='8' fill='%2322d3ee'/%3E%3C/svg%3E`;

function doc({ title, desc, body, robots = '' }) {
  return `<!doctype html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${title}</title>
<meta name="description" content="${desc}">
<meta name="theme-color" content="#0b1530">
${robots ? `<meta name="robots" content="${robots}">\n` : ''}<link rel="stylesheet" href="/assets/style.css">
<link rel="icon" href="${ICON}">
</head>
<body>
${body}
</body>
</html>`;
}

const header = `<header class="site-top"><a class="logo" href="/">${BRAND}</a></header>`;
const footer = `<footer class="site-foot">${BRAND} · party games for one room and a handful of phones.</footer>`;

export function home(bank) {
  return doc({
    title: `${BRAND} | Party games on your phones`,
    desc: `${BRAND}: quick word games for groups. One person hosts, everyone else joins from their phone. No sign-up, nothing to install.`,
    robots: 'noindex, nofollow',
    body: `${header}
<main class="home">
  <section class="intro">
    <h1>Games for the whole <em>room</em>.</h1>
    <p class="lead">One person hosts on any screen. Everyone else joins on their phone with a short code. No sign-up, nothing to install.</p>
  </section>
  <article class="game-card" aria-labelledby="tt">
    <h2 id="tt">${GAME}</h2>
    <p class="lead">Explain five words before the clock runs out, without saying any of them. Your team guesses; the other teams watch for slips.</p>
    <ul class="facts"><li>Teams of 2–3</li><li>Best with 8–9 players</li><li>${bank.categories.length} word categories</li></ul>
    <ol class="steps">
      <li>The host makes a room and picks the categories.</li>
      <li>Players scan the QR code or type the room code, then pick a team.</li>
      <li>Teams take turns. The host keeps score.</li>
    </ol>
    <div class="row">
      <a class="btn primary" href="/play">Host a game</a>
      <a class="btn" href="/play?join">Join a game</a>
    </div>
    <p class="note"><a class="link" href="/library">Browse the word library</a></p>
  </article>
</main>
${footer}`,
  });
}

export function play() {
  return doc({
    title: `${GAME} | ${BRAND}`,
    desc: `Host or join a game of ${GAME}. No sign-up, nothing to install.`,
    robots: 'noindex, nofollow',
    body: `<div id="app"><noscript><p style="padding:2rem;text-align:center">${GAME} needs JavaScript to run.</p></noscript></div>
<script src="/assets/game.js" defer></script>`,
  });
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** The word library, one collapsible section per category. Works without JavaScript; the script only adds search. */
export function library(bank) {
  const total = bank.categories.reduce((n, c) => n + c.words.length, 0);
  const sections = bank.categories.map((c) => `<details class="lib-cat" id="${esc(c.id)}">
    <summary><span aria-hidden="true">${c.emoji}</span> ${esc(c.name)} <small>${c.words.length}</small></summary>
    <ul class="lib-words">${c.words.map((w) => `<li data-t="${esc(w.toLowerCase())}">${esc(w)}</li>`).join('')}</ul>
  </details>`).join('\n  ');
  return doc({
    title: `Word library | ${BRAND}`,
    desc: `Every word ${GAME} can pick, by category.`,
    robots: 'noindex, nofollow',
    body: `${header}
<main class="lib">
  <section class="intro">
    <h1>The word library</h1>
    <p class="lead">${total} words in ${bank.categories.length} categories. Heads up: this shows words the game might pick, so don't look mid-round.</p>
  </section>
  <label class="label" for="lib-q">Search the words</label>
  <input class="input" id="lib-q" type="search" placeholder="Try a name, place or brand" autocomplete="off" enterkeyhint="search">
  <p class="note" id="lib-count" role="status" aria-live="polite"></p>
  ${sections}
  <p class="lib-none" id="lib-none" hidden>No words match that.</p>
  <p><a class="btn" href="/">Back to ${BRAND}</a></p>
</main>
<script src="/assets/library.js" defer></script>
${footer}`,
  });
}

export function notFound() {
  return doc({
    title: `Page not found | ${BRAND}`,
    desc: `This page doesn't exist on ${BRAND}.`,
    robots: 'noindex, nofollow',
    body: `${header}
<main class="home"><section class="intro"><h1>Nothing here.</h1><p class="lead">That page doesn't exist.</p><p><a class="btn primary" href="/">Back to the start</a></p></section></main>
${footer}`,
  });
}
