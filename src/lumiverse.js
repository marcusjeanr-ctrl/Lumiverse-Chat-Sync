// Chat Sync to GitHub — Lumiverse half (runs in the extension worker). Reads
// cards and chats and hands them to the shared core, which files them.
// It only reads: cards, chats and prompts are never changed.
import { Repo, syncCards, cleanRepo, isoDate } from './core.js';

const TOKEN_KEY = 'github_token';
const SETTINGS_PATH = 'settings.json';
const SEEN_PATH = 'seen.json';
const DEFAULTS = { repo: '', branch: 'main', autoMinutes: 0.1667, includeData: true };
const users = new Map(); // userId -> { repo, seen, timers, started }
let queue = Promise.resolve(); // one sync at a time

function cleanSettings(s = {}) {
  return {
    repo: cleanRepo(s.repo),
    branch: String(s.branch || 'main').trim() || 'main',
    autoMinutes: [0, 0.1667, 1, 5, 15, 30].includes(Number(s.autoMinutes)) ? Number(s.autoMinutes) : DEFAULTS.autoMinutes,
    includeData: s.includeData !== false,
  };
}

async function loadSettings(userId) {
  try { return cleanSettings({ ...DEFAULTS, ...JSON.parse(await spindle.userStorage.read(SETTINGS_PATH, userId)) }); }
  catch { return { ...DEFAULTS }; }
}

async function hasToken(userId) {
  try { return await spindle.enclave.has(TOKEN_KEY, userId); } catch { return false; }
}

async function request(userId, url, method, body, accept = 'application/vnd.github+json') {
  const token = await spindle.enclave.get(TOKEN_KEY, userId);
  if (!token) throw new Error('Add your GitHub token first.');
  return spindle.cors(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: accept, 'User-Agent': 'lumiverse-chat-sync', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function user(userId) {
  if (!users.has(userId)) {
    let seen = {};
    try { seen = JSON.parse(await spindle.userStorage.read(SEEN_PATH, userId)); } catch { /* Start fresh. */ }
    if (!users.has(userId)) users.set(userId, {
      seen, timers: new Map(),
      repo: new Repo({
        async graphql(query, variables) {
          const res = await request(userId, 'https://api.github.com/graphql', 'POST', { query, variables });
          let json = null; try { json = JSON.parse(res.body); } catch { /* Not JSON. */ }
          return { status: res.status, json };
        },
        async raw(url) {
          const res = await request(userId, url, 'GET', undefined, 'application/vnd.github.raw+json');
          return { status: res.status, text: res.body };
        },
      }),
    });
  }
  return users.get(userId);
}

// --- reading Lumiverse ------------------------------------------------------

async function pages(list) {
  const all = [];
  for (;;) {
    const { data, total } = await list({ limit: 100, offset: all.length });
    all.push(...data);
    if (!data.length || all.length >= total) return all;
  }
}

// The model's hidden thinking: large, and not part of the story.
const SKIP_EXTRA = new Set(['reasoning', 'reasoningBySwipe', 'reasoningCarrier', 'reasoningCarrierBySwipe']);

function convert(m, includeData) {
  const data = {};
  if (includeData) {
    const extra = Object.fromEntries(Object.entries(m.extra || {}).filter(([k]) => !SKIP_EXTRA.has(k)));
    if (Object.keys(extra).length) data.extra = extra;
    if (m.metadata && Object.keys(m.metadata).length) data.metadata = m.metadata;
  }
  return {
    name: m.name || (m.is_user ? 'User' : 'Assistant'), role: m.role || (m.is_user ? 'user' : 'assistant'), date: isoDate(m.send_date || m.created_at),
    swipe: m.swipes?.length > 1 ? `swipe ${m.swipe_id + 1}/${m.swipes.length}` : '', text: m.content, data,
  };
}

// Cards with their chats. With `characterId`, only that card.
async function readCards(userId, characterId) {
  const chats = await pages(page => spindle.chats.list({ ...page, ...(characterId ? { characterId } : {}), userId }));
  const names = new Map();
  try {
    // Needs the optional `characters` permission; it also finds cards without chats.
    const cards = characterId ? [await spindle.characters.get(characterId, userId)] : await pages(page => spindle.characters.list({ ...page, userId }));
    for (const c of cards) if (c) names.set(c.id, c.name);
  } catch { /* Not granted: names come from the chats. */ }
  const ids = new Set([...names.keys(), ...chats.map(c => c.character_id)].filter(Boolean));
  const items = [];
  for (const id of ids) {
    const own = chats.filter(c => c.character_id === id);
    let name = names.get(id);
    if (!name) name = (await spindle.chat.getMessages(own[0].id)).find(m => !m.is_user)?.name || 'Unnamed card';
    items.push({
      card: { key: `lumiverse:${id}`, id, name, kind: 'character', source: 'lumiverse' },
      listed: own.map(c => ({ name: c.name || c.id, integrity: c.id, chat: c, stamp: `${c.updated_at}|${c.name}` })),
    });
  }
  return items;
}

async function sync(userId, characterId, force) {
  const s = await loadSettings(userId);
  if (!s.repo) throw new Error('Set the repo first (owner/name).');
  const u = await user(userId);
  u.repo.configure(s.repo, s.branch);
  const items = await readCards(userId, characterId);
  const id = chat => `${s.repo}@${s.branch}|${s.includeData}|${chat.integrity}`;
  const commits = await syncCards(u.repo, items, {
    force,
    seen: { has: (_card, chat) => u.seen[id(chat)] === chat.stamp, add: (_card, chat) => { u.seen[id(chat)] = chat.stamp; } },
    async load(_card, { name, integrity, chat }) {
      const messages = (await spindle.chat.getMessages(chat.id)).sort((a, b) => (a.index_in_chat ?? 0) - (b.index_in_chat ?? 0));
      const parent = chat.metadata?.branched_from;
      return messages.length ? { name, integrity, parent: parent ? { appId: String(parent) } : undefined, messages: messages.map(m => convert(m, s.includeData)) } : null;
    },
    progress: (card, _chats, left) => status(userId, true, `Syncing "${card.name}"…${left ? ` ${left} more chats` : ''}`),
  });
  await spindle.userStorage.write(SEEN_PATH, JSON.stringify(u.seen), userId);
  if (!commits.length) return 'Everything is up to date.';
  return commits.length === 1 ? commits[0] : `Done: ${commits.length} updates.`;
}

function status(userId, ok, text, reason) {
  spindle.sendToFrontend({ type: 'chatsync:status', status: { ok, text, at: Date.now(), reason } }, userId);
}

function run(userId, characterId, reason, force = false) {
  queue = queue.then(async () => {
    try {
      const text = await sync(userId, characterId, force);
      status(userId, true, text, reason); spindle.log.info(`[chat-sync] ${text}`);
    } catch (err) {
      const text = err?.message || String(err);
      status(userId, false, text, reason); spindle.log.warn(`[chat-sync] ${text}`);
    }
  });
  return queue;
}

// Waits until the chat has been quiet for the chosen time. Steady play can't
// hold it off forever: at most twice that (min 1 minute).
async function schedule(userId, characterId) {
  if (!userId) return;
  const s = await loadSettings(userId);
  if (!s.autoMinutes || !s.repo || !await hasToken(userId)) return;
  const { timers } = await user(userId);
  const key = characterId || '*', quiet = s.autoMinutes * 60_000, now = Date.now(), pending = timers.get(key), first = pending?.first ?? now;
  clearTimeout(pending?.id);
  timers.set(key, { first, id: setTimeout(() => { timers.delete(key); run(userId, characterId, 'auto'); }, Math.max(0, Math.min(quiet, first + Math.max(quiet * 2, 60_000) - now))) });
}

async function scheduleChat(userId, chatId) {
  if (!userId || !chatId) return;
  const chat = await spindle.chats.get(chatId, userId).catch(() => null);
  if (chat?.character_id) return schedule(userId, chat.character_id);
}

// --- messages from the settings tab -----------------------------------------

async function sendState(userId) {
  const ready = await hasToken(userId), s = await loadSettings(userId);
  spindle.sendToFrontend({ type: 'chatsync:state', settings: s, hasToken: ready }, userId);
  const u = await user(userId);
  if (ready && s.repo && s.autoMinutes && !u.started) { u.started = true; run(userId, null, 'auto'); } // catch up once per start
}

spindle.onFrontendMessage(async (payload, userId) => {
  if (!payload || typeof payload !== 'object') return;
  try {
    if (payload.type === 'chatsync:get_state') return await sendState(userId);
    if (payload.type === 'chatsync:save') {
      await spindle.userStorage.write(SETTINGS_PATH, JSON.stringify(cleanSettings(payload.settings)), userId);
      if (typeof payload.token === 'string' && payload.token.trim()) await spindle.enclave.put(TOKEN_KEY, payload.token.trim(), userId);
      status(userId, true, 'Settings saved.');
      return await sendState(userId);
    }
    if (payload.type === 'chatsync:push_now') {
      const chat = await spindle.chats.getActive(userId);
      if (!chat) throw new Error('Open a chat first.');
      return run(userId, chat.character_id, 'manual', true);
    }
    if (payload.type === 'chatsync:push_all') return run(userId, null, 'manual', true);
  } catch (err) { status(userId, false, err?.message || String(err)); }
});

for (const event of ['MESSAGE_SENT', 'MESSAGE_EDITED', 'MESSAGE_SWIPED', 'SWIPE_EDITED', 'MESSAGE_DELETED', 'CHAT_CHANGED', 'CHAT_SWITCHED', 'GENERATION_ENDED']) {
  spindle.on(event, (payload, userId) => scheduleChat(userId, payload?.chatId || payload?.chat?.id));
}
spindle.on('CHAT_FORKED', (payload, userId) => scheduleChat(userId, payload?.forkedChatId));
spindle.on('CHAT_CREATED', (payload, userId) => scheduleChat(userId, payload?.id));
for (const event of ['CHAT_DELETED', 'CHARACTER_CREATED', 'CHARACTER_EDITED', 'CHARACTER_DELETED', 'CHARACTER_DUPLICATED', 'CHARACTER_LIBRARY_CHANGED']) {
  try { spindle.on(event, (_payload, userId) => schedule(userId, null)); } catch { /* Needs the optional `characters` permission. */ }
}

spindle.log.info('Chat Sync to GitHub ready.');
