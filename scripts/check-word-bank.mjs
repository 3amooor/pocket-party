import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createState, defaultSettings, reduce } from '../src/shared/logic.ts';

const bank = JSON.parse(fs.readFileSync(new URL('../src/words/en.json', import.meta.url), 'utf8'));
const ids = new Set();
for (const c of bank.categories) {
  assert(c.id && c.name && c.emoji && c.words.length);
  assert(!ids.has(c.id), `Duplicate category ID: ${c.id}`);
  ids.add(c.id);
  for (const word of c.words) assert(typeof word === 'string' && word.trim() === word && word.length);
}
for (const id of ['egyptian-movies-tv', 'egyptian-places', 'egyptian-football', 'egyptian-childhood']) {
  assert(ids.has(id), `Missing ${id}`);
  const settings = { ...defaultSettings(bank), teams: 2, categories: [id] };
  let state = createState('TEST', 'host', 'Host', settings, 0);
  for (const [player, team] of [['a', 0], ['b', 1], ['c', 1]]) {
    state = reduce(state, { t: 'join', name: player, team }, player, bank, 0);
  }
  state = reduce(state, { t: 'start' }, 'host', bank, 0, () => 0);
  assert.equal(state.phase, 'ready');
  state = reduce(state, { t: 'go' }, 'host', bank, 0, () => 0);
  assert.equal(state.turn.words.length, 5);
  assert(state.turn.words.every(w => w.cat === id));
  assert.equal(new Set(state.turn.words.map(w => w.text)).size, 5);
}
console.log(`Validated ${bank.categories.length} categories and drew five unique words from each new category.`);
