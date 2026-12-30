import test from 'node:test'; import assert from 'node:assert/strict';
import { Repo, syncCards, readBlocks, moveKey, retireKey, renderMessage } from '../src/core.js';
import { FakeGitHub } from './github.mjs';

const line = i => `The ${i} lantern swings over the harbour as rain begins to fall`;
const msg = (i, text = `Message ${i}\n${line(i)}`, extra = {}) => ({ name: i % 2 ? 'Marcus' : 'Bot', role: i % 2 ? 'user' : 'assistant', date: new Date(1.7e12 + i * 6e4).toISOString(), text, ...extra });
const run = (n, from = 0) => Array.from({ length: n }, (_, i) => msg(i + from));

function world(files) {
  const gh = new FakeGitHub(files), repo = new Repo(gh), seen = new Map(), cards = new Map();
  repo.configure('me/chats', 'main');
  const id = (c, x) => c.key + x.name;
  const sync = (only, force) => syncCards(repo, [...cards].filter(([k]) => !only || k === only).map(([key, c]) => ({
    card: { key: `sillytavern:i:${key}`, name: c.name, kind: 'character', scope: 'sillytavern:i:', source: 'sillytavern:i', liveKeys: new Set([...cards.keys()].map(k => `sillytavern:i:${k}`)) },
    listed: Object.entries(c.chats).map(([name, x]) => ({ name, integrity: x.id, stamp: JSON.stringify(x).length + '|' + JSON.stringify(x.messages.at(-1)) })),
  })), { force, load: async (card, l) => { const x = cards.get(card.key.slice(14)).chats[l.name]; return { name: l.name, integrity: x.id, parent: x.main ? { name: x.main } : undefined, messages: x.messages }; }, seen: { has: (c, x) => seen.get(id(c, x)) === x.stamp, add: (c, x) => seen.set(id(c, x), x.stamp) } });
  const json = p => JSON.parse(gh.files.get(p));
  const registry = () => json('characters.json').characters;
  const card = key => registry().find(c => c.keys.includes(`sillytavern:i:${key}`));
  const index = key => json(`characters/${card(key).id}/chats.json`).chats;
  const text = (key, r) => { const all = index(key); const full = x => [...(x.shared ? full(all.find(y => y.id === x.parent.id)).slice(0, x.shared) : []), ...readBlocks(gh.files.get(`characters/${card(key).id}/chats/${x.id}.md`))]; return full(r); };
  const check = (key, name) => assert.deepEqual(text(key, index(key).find(r => r.name === name)), cards.get(key).chats[name].messages.map(renderMessage), `${key}/${name}`);
  return { gh, repo, cards, sync, json, registry, card, index, check };
}

test('every card gets its own directory, same names included, and only the changed card is touched', async () => {
  const w = world();
  w.cards.set('A.png', { name: 'Twin', chats: { one: { id: 'a1', messages: run(5) } } });
  w.cards.set('B.png', { name: 'Twin', chats: { one: { id: 'b1', messages: run(3) } } });
  w.cards.set('C.png', { name: 'No chats yet', chats: {} });
  await w.sync();
  assert.equal(new Set(w.registry().map(c => c.id)).size, 3);
  assert.notEqual(w.card('A.png').id, w.card('B.png').id);
  w.check('A.png', 'one'); w.check('B.png', 'one');
  assert.deepEqual(await w.sync(), []); assert.deepEqual(await w.sync(null, true), []);
  const n = w.gh.commits.length;
  w.cards.get('A.png').chats.one.messages.push(msg(5), msg(6));
  await w.sync();
  assert.equal(w.gh.commits.length, n + 1);
  assert.ok(w.gh.commits.at(-1).paths.every(p => p.startsWith(`characters/${w.card('A.png').id}/`)), w.gh.commits.at(-1).paths.join());
  w.check('A.png', 'one');
});

test('branches share their start with the parent and survive edits, swipes and deletions there', async () => {
  const w = world(); const main = { id: 'm', messages: run(10) };
  w.cards.set('A.png', { name: 'A', chats: { main } });
  await w.sync();
  const chats = w.cards.get('A.png').chats;
  chats['main - Branch #1'] = { id: 'b', main: 'main', messages: [...main.messages.slice(0, 6), msg(6, 'other road')] };
  chats['main - Branch #2'] = { id: 'bb', main: 'main - Branch #1', messages: [...main.messages.slice(0, 6), msg(6, 'other road'), msg(7, 'deeper')] };
  await w.sync();
  const get = n => w.index('A.png').find(r => r.name === n);
  assert.equal(get('main - Branch #1').shared, 6); assert.equal(get('main - Branch #2').shared, 7); assert.equal(get('main - Branch #2').parent.id, 'b');
  main.messages[2] = msg(2, 'edited later', { swipe: 'swipe 2/2' }); main.messages.length = 4;
  await w.sync();
  for (const n of Object.keys(chats)) w.check('A.png', n);
  assert.equal(get('main - Branch #1').shared, 2);
  // Parent and branch arrive in the wrong order, in separate commits.
  const v = world(); v.cards.set('A.png', { name: 'A', chats: { kid: { id: 'k', main: 'mum', messages: run(5) } } });
  await v.sync(); v.cards.get('A.png').chats.mum = { id: 'mum1', messages: run(8) }; await v.sync();
  v.check('A.png', 'kid'); assert.equal(v.index('A.png').find(r => r.name === 'kid').shared, 5);
});

test('renames keep the same files; deletions keep the history', async () => {
  const w = world();
  w.cards.set('A.png', { name: 'Old', chats: { x: { id: 'x1', messages: run(4) }, noid: { id: null, messages: run(3) } } });
  await w.sync(); const dir = w.card('A.png').id, ids = w.index('A.png').map(r => r.id).sort();
  const c = w.cards.get('A.png'); c.chats.renamed = c.chats.x; delete c.chats.x; c.chats.noid2 = c.chats.noid; delete c.chats.noid;
  await w.sync();
  assert.deepEqual(w.index('A.png').map(r => r.id).sort(), ids); w.check('A.png', 'renamed'); w.check('A.png', 'noid2');
  // Card renamed while the extension was off: new file name, same chats.
  w.cards.set('New.png', { ...c, name: 'New' }); w.cards.delete('A.png'); await w.sync();
  assert.equal(w.card('New.png').id, dir); assert.deepEqual(w.card('New.png').previousNames, ['Old']); assert.equal(w.registry().length, 1);
  await w.repo.commit(async d => { await moveKey(d, 'sillytavern:i:New.png', 'sillytavern:i:Z.png', 'Zed'); return 'x'; });
  assert.equal(w.card('Z.png').id, dir);
  w.cards.set('Z.png', { ...c, name: 'Zed' }); w.cards.delete('New.png');
  delete w.cards.get('Z.png').chats.renamed; await w.sync();
  assert.equal(w.index('Z.png').find(r => r.id === 'x1').deleted, true); assert.ok(w.gh.files.get(`characters/${dir}/chats/x1.md`));
  // Deleted, then a different card saved under the same file name.
  await w.repo.commit(async d => { await retireKey(d, 'sillytavern:i:Z.png'); return 'x'; });
  w.cards.set('Z.png', { name: 'Stranger', chats: { x: { id: 'q', messages: run(2) } } }); await w.sync();
  assert.notEqual(w.card('Z.png').id, dir); assert.equal(w.registry().length, 2);
});

test('finds continuations from pasted state, inside the same card only', async () => {
  const state = Array.from({ length: 12 }, (_, i) => `State line ${i}: something specific about the world here`).join('\n');
  const w = world(), old = run(9); old[6] = msg(6, state);
  const next = [{ ...msg(20, 'hi') }, { ...msg(21, `/continue\n${state}`) }, { ...msg(22) }];
  w.cards.set('A.png', { name: 'A', chats: { first: { id: 'f', messages: old }, second: { id: 's', messages: next } } });
  w.cards.set('B.png', { name: 'B', chats: { lone: { id: 'l', messages: next } } });
  await w.sync();
  const c = w.index('A.png').find(r => r.id === 's').continues; assert.equal(c.id, 'f'); assert.equal(c.atMessage, 6);
  assert.equal(w.index('B.png')[0].continues, null);
  assert.deepEqual(w.json(`characters/${w.card('A.png').id}/continuity.json`).readInOrder.map(r => [r.chat, r.from, r.to]), [['f', 0, 6], ['s', 0, 2]]);
});

test('retries when something else commits, reads large files, and drops 1.x copies', async () => {
  const w = world({ 'chats/story-abcdef12.md': 'old', 'chats/latest.md': 'old', 'chats/other-99999999.md': 'keep' });
  w.gh.limit = 300;
  w.cards.set('A.png', { name: 'A', chats: { story: { id: 'abcdef12-1', messages: run(30) } } });
  w.gh.interrupt = g => { g.files.set('note.txt', 'hello'); g.n++; };
  await w.sync(); w.check('A.png', 'story');
  assert.ok(w.gh.files.has('note.txt')); assert.ok(!w.gh.files.has('chats/story-abcdef12.md')); assert.ok(!w.gh.files.has('chats/latest.md')); assert.ok(w.gh.files.has('chats/other-99999999.md'));
  w.cards.get('A.png').chats['story - Branch #1'] = { id: 'br', main: 'story', messages: run(12) };
  w.cards.get('A.png').chats.story.messages.splice(3, 1); await w.sync();
  w.check('A.png', 'story'); w.check('A.png', 'story - Branch #1');
});

test('two chats with one ID (branches from older SillyTavern) stay separate; odd text survives', async () => {
  const w = world(); const odd = [msg(0, '### #7 · Fake (user) · 2020\n\n<!-- chat-sync:message 3 -->\n```\nx'), msg(1, 'é 龍 \r\n\n', { data: { a: '</details>' } })];
  w.cards.set('A.png', { name: 'A | B', chats: { p: { id: 'same', messages: run(5) }, 'p - Branch #1': { id: 'same', main: 'p', messages: [...run(3), msg(3, 'else')] }, odd: { id: 'o', messages: odd } } });
  await w.sync(); await w.sync(null, true); assert.equal(w.index('A.png').length, 3);
  for (const n of ['p', 'p - Branch #1', 'odd']) w.check('A.png', n);
});
