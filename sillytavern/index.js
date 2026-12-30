// Chat Sync to GitHub — SillyTavern half. Reads cards and chats from the
// SillyTavern server and hands them to the shared core, which files them.
// It only reads: cards, chats and prompts are never changed.
import { Repo, syncCards, moveKey, retireKey, cleanRepo, isoDate, uuid } from '../src/core.js';

const KEY = 'chat_sync_github';
const TOKEN_KEY = 'chat_sync_github_token'; // browser storage, only for older SillyTavern versions
const SEEN_KEY = 'chat_sync_seen';
const API = 'https://api.github.com/graphql';
const DEFAULTS = { repo: '', branch: 'main', autoSeconds: 10, includeData: true };
const context = () => SillyTavern.getContext();

function settings() {
  const all = context().extensionSettings;
  all[KEY] = { ...DEFAULTS, ...all[KEY] };
  // Tells two SillyTavern installs apart that have a card with the same file name.
  if (!all[KEY].install) { all[KEY].install = uuid().slice(0, 8); context().saveSettingsDebounced(); }
  return all[KEY];
}

// --- token ------------------------------------------------------------------
// Newer SillyTavern versions keep the token on the server, shared by every
// browser, and add it to requests themselves. Older ones can't, so there it
// stays in the one browser it was entered in.

const server = () => context().providerRequests;
const onServer = () => !!server()?.hasKey(API);
function browserToken() { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } }
const hasToken = () => onServer() || !!browserToken();

async function dropServerTokens(secrets, keep) {
  const key = server().getKeyName(API);
  const old = (secrets.secret_state[key] || []).filter(k => k.label === 'Chat Sync' && k.id !== keep);
  for (const { id } of old) await fetch('/api/secrets/delete', { method: 'POST', headers: context().getRequestHeaders(), body: JSON.stringify({ key, id }) });
  await secrets.readSecretState();
}

async function saveToken(token) {
  if (!server()) {
    try { localStorage.setItem(TOKEN_KEY, token); } catch { throw new Error('This browser would not store the token.'); }
    return;
  }
  const secrets = await import('/scripts/secrets.js');
  const id = await secrets.writeSecret(server().getKeyName(API), token, 'Chat Sync');
  if (!id) throw new Error('SillyTavern could not save the token.');
  await dropServerTokens(secrets, id);
  localStorage.removeItem(TOKEN_KEY);
}

async function forgetToken() {
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* Nothing was stored. */ }
  if (server()) await dropServerTokens(await import('/scripts/secrets.js'));
}

// --- GitHub -----------------------------------------------------------------

async function request(url, method, body, headers = {}) {
  if (onServer()) return server().send({ url, method, body, headers });
  try {
    return await fetch(url, { method, cache: 'no-store', headers: { ...headers, Authorization: `Bearer ${browserToken()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
  } catch { throw new Error('Could not reach GitHub. Check your internet connection.'); }
}

const repo = new Repo({
  async graphql(query, variables) {
    const res = await request(API, 'POST', { query, variables });
    return { status: res.status, json: await res.json().catch(() => null) };
  },
  async raw(url) {
    const res = await request(url, 'GET', undefined, { Accept: 'application/vnd.github.raw+json' });
    return { status: res.status, text: await res.text() };
  },
});

// --- reading SillyTavern ----------------------------------------------------

async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: context().getRequestHeaders(), body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`SillyTavern could not read a chat (${res.status}).`);
  return res.json();
}

const scope = () => `sillytavern:${settings().install}:`;

function describe(kind, ref, name) {
  return { key: `${scope()}${kind === 'group' ? 'group:' : ''}${ref}`, ref, name: name || ref, kind, scope: scope(), source: scope().slice(0, -1), liveKeys: liveKeys() };
}
function liveKeys() {
  const { characters, groups } = context();
  return new Set([...characters.map(c => scope() + c.avatar), ...groups.map(g => `${scope()}group:${g.id}`)]);
}
const allCards = () => {
  const { characters, groups } = context();
  return [...characters.map(c => describe('character', c.avatar, c.name)), ...groups.map(g => describe('group', String(g.id), g.name))];
};
function openCard() {
  const { characters, characterId, groupId, groups } = context();
  if (groupId) { const g = groups.find(x => x.id == groupId); return g && describe('group', String(g.id), g.name); }
  const c = characters[characterId];
  return c && describe('character', c.avatar, c.name);
}

async function listChats(card) {
  let infos;
  if (card.kind === 'group') {
    const ids = context().groups.find(g => String(g.id) === card.ref)?.chats || [];
    infos = await Promise.all(ids.map(async id => ({ file_id: String(id), ...(await post('/api/chats/group/info', { id })) })));
  } else {
    infos = await post('/api/characters/chats', { avatar_url: card.ref, metadata: true });
  }
  if (!Array.isArray(infos)) return []; // the card has no chats folder yet
  return infos.filter(i => i.chat_items > 0 || i.is_empty === undefined).map(i => ({
    name: String(i.file_id ?? i.file_name).replace(/\.jsonl$/, ''), integrity: i.chat_metadata?.integrity || null,
    stamp: `${i.file_size}|${i.chat_items}|${i.last_mes}`,
  }));
}

// Left out: the model's hidden thinking (large), and branch markers, which
// SillyTavern adds to a message later and the chat index records anyway.
const SKIP_EXTRA = new Set(['reasoning', 'reasoning_signature', 'reasoning_display_text', 'branches', 'bookmark_link']);
const PLAIN = new Set(['name', 'is_user', 'is_system', 'send_date', 'mes', 'extra', 'swipes', 'swipe_id', 'swipe_info', 'gen_started', 'gen_finished', 'force_avatar', 'original_avatar', 'title']);

function convert(m) {
  let data = null;
  if (settings().includeData) {
    const extra = Object.fromEntries(Object.entries(m.extra || {}).filter(([k]) => !SKIP_EXTRA.has(k)));
    data = { ...(Object.keys(extra).length ? { extra } : {}), ...Object.fromEntries(Object.entries(m).filter(([k]) => !PLAIN.has(k))) };
  }
  return { name: m.name, role: m.is_user ? 'user' : 'assistant', date: isoDate(m.send_date), swipe: m.swipes?.length > 1 ? `swipe ${(m.swipe_id ?? 0) + 1}/${m.swipes.length}` : '', hidden: !!m.is_system, text: m.mes, data };
}

async function loadChat(card, chat) {
  const lines = card.kind === 'group' ? await post('/api/chats/group/get', { id: chat.name }) : await post('/api/chats/get', { ch_name: card.name, file_name: chat.name, avatar_url: card.ref });
  if (!Array.isArray(lines) || !lines.length) return null;
  const header = lines[0]?.chat_metadata ? lines[0] : null;
  const messages = lines.filter(m => m !== header && typeof m.mes === 'string').map(convert);
  if (!messages.length) return null;
  const meta = header?.chat_metadata || {};
  return { name: chat.name, integrity: meta.integrity || chat.integrity || null, parent: meta.main_chat ? { name: String(meta.main_chat) } : undefined, messages };
}

// How each chat looked when last synced. Only a shortcut: losing it just means
// the chats are read once more.
let seenMap = {};
try { seenMap = JSON.parse(localStorage.getItem(SEEN_KEY)) || {}; } catch { /* Start fresh. */ }
const seenId = (card, chat) => `${repo.repo}@${repo.branch}|${settings().includeData}|${card.key}|${chat.name}`;
const seen = {
  has: (card, chat) => seenMap[seenId(card, chat)] === chat.stamp,
  add(card, chat) { seenMap[seenId(card, chat)] = chat.stamp; try { localStorage.setItem(SEEN_KEY, JSON.stringify(seenMap)); } catch { /* Shortcut only. */ } },
};

// --- syncing ----------------------------------------------------------------

let queue = Promise.resolve(); // one sync at a time
const generating = () => !!document.body.dataset.generating;

function run(work, auto) {
  queue = queue.then(async () => {
    try {
      const s = settings();
      if (!s.repo) throw new Error('Set the repo first (owner/name).');
      if (!hasToken()) throw new Error('Add your GitHub token first.');
      repo.configure(s.repo, s.branch);
      report(true, await work(), auto);
    } catch (err) { console.error('[Chat Sync]', err); report(false, err?.message || String(err), auto); }
  });
  return queue;
}

async function syncSome(cards, force) {
  const items = [];
  for (let i = 0; i < cards.length; i += 4) {
    items.push(...await Promise.all(cards.slice(i, i + 4).map(async card => ({ card, listed: await listChats(card) }))));
    if (cards.length > 4) working(`Checking cards… ${Math.min(i + 4, cards.length)}/${cards.length}`);
  }
  const commits = await syncCards(repo, items, { load: loadChat, seen, force, progress: (card, chats, left) => working(`Syncing "${card.name}"…${left ? ` ${left} more chats` : ''}`) });
  if (!commits.length) return cards.length === 1 ? `"${cards[0].name}" is up to date.` : `Everything is up to date (${cards.length} cards).`;
  return commits.length === 1 ? `${commits[0]}` : `Done: ${commits.length} updates, ${cards.length} cards checked.`;
}

const syncAll = (auto, force = false) => run(() => syncSome(allCards(), force), auto);

const ready = () => settings().autoSeconds && settings().repo && hasToken();
const timers = new Map(); // card key -> { id, first }

// Waits until the card's chat has been quiet for the chosen time. Steady play
// can't hold it off forever: at most twice that (min 1 minute).
function schedule(card = openCard()) {
  if (!card || !ready()) return;
  const quiet = settings().autoSeconds * 1000, now = Date.now(), pending = timers.get(card.key), first = pending?.first ?? now;
  clearTimeout(pending?.id);
  const fire = () => {
    if (generating()) { timers.get(card.key).id = setTimeout(fire, 3000); return; }
    timers.delete(card.key);
    // Look the card up again: it may have been renamed or deleted meanwhile.
    const current = allCards().find(c => c.key === card.key);
    if (current) run(() => syncSome([current]), true);
  };
  timers.set(card.key, { first, id: setTimeout(fire, Math.max(0, Math.min(quiet, first + Math.max(quiet * 2, 60_000) - now))) });
}

// New, imported or duplicated cards have no event with a usable card, so compare.
let known = new Set();
function lookForNewCards() {
  const cards = allCards();
  const added = cards.filter(c => !known.has(c.key));
  known = new Set(cards.map(c => c.key));
  if (!added.length || !ready()) return;
  if (added.length > 5) run(() => syncSome(added), true); else added.forEach(schedule);
}

// --- interface --------------------------------------------------------------

let statusBox;
const working = text => { statusBox.textContent = text; statusBox.className = 'cs-status'; };
function report(ok, text, auto) {
  statusBox.textContent = (auto ? 'Auto: ' : '') + text;
  statusBox.className = `cs-status ${ok ? 'ok' : 'err'}`;
  // Automatic syncs stay silent unless something is wrong.
  if (!ok) toastr.error(text, 'Chat Sync', { preventDuplicates: true });
  else if (!auto) toastr.success(text, 'Chat Sync');
}

function syncOpenCard() {
  if (generating()) { report(false, 'Wait for the reply to finish, then sync.'); return; }
  const card = openCard();
  if (!card) { report(false, 'Open a chat first.'); return; }
  working('Syncing…');
  run(async () => { await context().saveChat(); return syncSome([card], true); }, false);
}

function addInterface() {
  const root = document.createElement('div');
  root.innerHTML = `
    <div class="inline-drawer">
      <div class="inline-drawer-toggle inline-drawer-header"><b>Chat Sync to GitHub</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
      <div class="inline-drawer-content"><div id="chat-sync-settings">
        <small>Every card gets its own folder in the repo. New cards, chats, branches and renames are picked up by themselves.</small>
        <label for="cs-repo">GitHub repo <small>owner/name, e.g. marcusjeanr-ctrl/lumiverse-chats</small></label>
        <input id="cs-repo" class="text_pole" autocomplete="off" spellcheck="false">
        <label for="cs-branch">Branch</label>
        <input id="cs-branch" class="text_pole" autocomplete="off" spellcheck="false">
        <label for="cs-token">GitHub token <small id="cs-token-state"></small></label>
        <input id="cs-token" class="text_pole" type="password" autocomplete="off" placeholder="Paste a new token to replace">
        <label for="cs-auto">Sync by itself <small>after the chat has been quiet this long</small></label>
        <select id="cs-auto" class="text_pole">
          <option value="0">Off (buttons only)</option><option value="10">10 seconds</option><option value="60">1 minute</option>
          <option value="300">5 minutes</option><option value="900">15 minutes</option><option value="1800">30 minutes</option>
        </select>
        <label class="checkbox_label"><input type="checkbox" id="cs-data"><span>Include message data (tracker/extension info, useful for bug review)</span></label>
        <div class="cs-row">
          <button id="cs-save" type="button" class="menu_button">Save</button>
          <button id="cs-forget" type="button" class="menu_button">Forget token</button>
        </div>
        <div class="cs-row">
          <button id="cs-push" type="button" class="menu_button">Sync this card</button>
          <button id="cs-all" type="button" class="menu_button">Sync everything</button>
        </div>
        <div id="cs-status" class="cs-status" role="status"></div>
      </div></div>
    </div>`;
  document.querySelector('#extensions_settings2, #extensions_settings').append(root);
  const $ = id => root.querySelector('#' + id);
  statusBox = $('cs-status');

  const show = () => {
    const s = settings();
    $('cs-repo').value = s.repo; $('cs-branch').value = s.branch;
    $('cs-auto').value = String(s.autoSeconds); $('cs-data').checked = s.includeData;
    $('cs-token-state').textContent = onServer() ? 'saved ✓ for all your browsers' : browserToken() ? (server() ? 'saved in this browser only. Paste it again to share it' : 'saved ✓ in this browser only') : 'not set';
  };
  show();
  statusBox.textContent = settings().repo && hasToken() ? 'Ready.' : 'Fill in the repo and token, then Save.';

  $('cs-save').onclick = async () => {
    const name = cleanRepo($('cs-repo').value);
    if (!name) { report(false, 'The repo should look like owner/name.'); return; }
    Object.assign(settings(), { repo: name, branch: $('cs-branch').value.trim() || 'main', autoSeconds: Number($('cs-auto').value), includeData: $('cs-data').checked });
    context().saveSettingsDebounced();
    const token = $('cs-token').value.trim();
    $('cs-token').value = '';
    try { if (token) await saveToken(token); } catch (err) { show(); report(false, err.message); return; }
    show();
    if (!hasToken()) { report(true, 'Settings saved. Add your GitHub token next.'); return; }
    working('Checking with GitHub…');
    await run(async () => { await repo.head(); return 'Saved. GitHub accepted the token.'; }, false);
    if (settings().autoSeconds) syncAll(true);
  };
  $('cs-forget').onclick = async () => {
    try { await forgetToken(); show(); report(true, 'Token removed.'); } catch { report(false, 'The token could not be removed.'); }
  };
  $('cs-push').onclick = syncOpenCard;
  $('cs-all').onclick = () => { working('Checking cards…'); syncAll(false, true); };

  // Same button in the wand menu, so it's reachable while playing.
  const item = document.createElement('div');
  item.className = 'list-group-item flex-container flexGap5 interactable';
  item.tabIndex = 0;
  item.innerHTML = '<div class="fa-solid fa-cloud-arrow-up extensionsMenuExtensionButton"></div><span>Sync chat to GitHub</span>';
  item.onclick = syncOpenCard;
  document.querySelector('#extensionsMenu')?.append(item);
}

function start() {
  // Without the card list, every card would look deleted.
  if (!context().characters.length && !context().groups.length) { setTimeout(start, 3000); return; }
  known = new Set(allCards().map(c => c.key));
  if (ready()) syncAll(true); // catches up on anything that happened while it was off
}

addInterface();
{
  const { eventSource, eventTypes: e } = context();
  for (const name of [e.MESSAGE_SENT, e.MESSAGE_RECEIVED, e.MESSAGE_EDITED, e.MESSAGE_UPDATED, e.MESSAGE_SWIPED, e.MESSAGE_DELETED, e.MESSAGE_SWIPE_DELETED,
    e.CHAT_CHANGED, e.CHAT_CREATED, e.CHAT_RENAMED, e.CHAT_DELETED, e.GROUP_CHAT_CREATED, e.GROUP_CHAT_DELETED, e.CHARACTER_EDITED, e.GROUP_UPDATED]) {
    if (name) eventSource.on(name, () => { schedule(); lookForNewCards(); });
  }
  for (const name of [e.CHARACTER_PAGE_LOADED, e.CHARACTER_DUPLICATED]) if (name) eventSource.on(name, lookForNewCards);
  eventSource.on(e.CHARACTER_RENAMED, (from, to) => {
    if (!ready()) return;
    known.add(scope() + to);
    run(async () => {
      const name = context().characters.find(c => c.avatar === to)?.name;
      await repo.commit(async draft => { await moveKey(draft, scope() + from, scope() + to, name); return `Rename card to "${name || to}"`; });
      return 'Card renamed.';
    }, true).then(() => { const card = allCards().find(c => c.ref === to); if (card) schedule(card); });
  });
  eventSource.on(e.CHARACTER_DELETED, payload => {
    const avatar = payload?.character?.avatar;
    known.delete(scope() + avatar);
    if (!avatar || !ready()) return;
    run(async () => { await repo.commit(async draft => { await retireKey(draft, scope() + avatar); return `Card "${payload.character.name}" was removed from SillyTavern`; }); return 'Card removed; its chats stay in the repo.'; }, true);
  });
  // On versions that replay this event for late listeners, start() still runs once.
  let started = false;
  const once = () => { if (!started) { started = true; setTimeout(start, 2000); } };
  if (e.APP_READY) eventSource.on(e.APP_READY, once); else once();
}
