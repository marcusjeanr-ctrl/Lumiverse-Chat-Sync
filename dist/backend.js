// Chat Sync to GitHub — backend (runs in the Lumiverse extension worker).
// Turns a chat into one Markdown file and writes it to a GitHub repo through
// the Contents API. Each chat keeps one file for life (matched by chat ID, so
// renaming the chat doesn't make a new one), plus latest.md.

const TOKEN_KEY = 'github_token';
const SETTINGS_PATH = 'settings.json';
const DEFAULTS = { repo: '', branch: 'main', folder: 'chats', autoMinutes: 0.1667, includeData: true };
const timers = new Map(); // `${userId}:${chatId}` -> { id, first }
const lastPushed = new Map(); // `${userId}:${chatId}` -> content last pushed, minus the export time
let queue = Promise.resolve(); // pushes run one at a time so they can't collide

function cleanSettings(s = {}) {
  const repo = String(s.repo || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/+$/, '');
  return {
    repo: /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : '',
    branch: String(s.branch || 'main').trim() || 'main',
    folder: String(s.folder ?? 'chats').trim().replace(/^\/+|\/+$/g, ''),
    autoMinutes: [0, 0.1667, 1, 5, 15, 30].includes(Number(s.autoMinutes)) ? Number(s.autoMinutes) : DEFAULTS.autoMinutes,
    includeData: s.includeData !== false,
  };
}

async function loadSettings(userId) {
  try {
    const saved = JSON.parse(await spindle.userStorage.read(SETTINGS_PATH, userId));
    // Before 1.0.2 the default was 5 minutes; move those installs to 10 seconds.
    if (!saved.v && saved.autoMinutes === 5) saved.autoMinutes = DEFAULTS.autoMinutes;
    return cleanSettings({ ...DEFAULTS, ...saved });
  }
  catch { return { ...DEFAULTS }; }
}

async function hasToken(userId) {
  try { return await spindle.enclave.has(TOKEN_KEY, userId); } catch { return false; }
}

function slug(text) {
  return String(text || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 50) || 'chat';
}

function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

// The model's hidden thinking. Lumiverse keeps four copies per reply, which made
// files so big that uploads hit its 30-second request limit.
const SKIP_EXTRA = new Set(['reasoning', 'reasoningBySwipe', 'reasoningCarrier', 'reasoningCarrierBySwipe']);

function chatToMarkdown(chat, messages, includeData) {
  const firstBot = messages.find(m => !m.is_user)?.name;
  const title = chat?.name || firstBot || 'Chat';
  const lines = [
    `# ${title}`,
    '',
    `- Chat ID: ${chat?.id || messages[0]?.chat_id || 'unknown'}`,
    `- Exported: ${new Date().toISOString()}`,
    `- Messages: ${messages.length}`,
    '',
    '---',
  ];
  const sorted = [...messages].sort((a, b) => (a.index_in_chat ?? 0) - (b.index_in_chat ?? 0));
  for (const m of sorted) {
    const who = m.name || (m.is_user ? 'User' : 'Assistant');
    const when = m.send_date || m.created_at;
    const date = when ? ` · ${new Date(typeof when === 'number' && when < 1e12 ? when * 1000 : when).toISOString()}` : '';
    const swipe = m.swipes?.length > 1 ? ` · swipe ${m.swipe_id + 1}/${m.swipes.length}` : '';
    lines.push('', `### #${m.index_in_chat ?? '?'} · ${who} (${m.role || (m.is_user ? 'user' : 'assistant')})${date}${swipe}`, '', String(m.content ?? ''));
    if (includeData) {
      const data = {};
      const extra = Object.fromEntries(Object.entries(m.extra || {}).filter(([k]) => !SKIP_EXTRA.has(k)));
      if (Object.keys(extra).length) data.extra = extra;
      if (m.metadata && Object.keys(m.metadata).length) data.metadata = m.metadata;
      if (Object.keys(data).length) {
        lines.push('', '<details><summary>message data</summary>', '', '```json', JSON.stringify(data), '```', '', '</details>');
      }
    }
  }
  return { title, markdown: lines.join('\n') + '\n' };
}

async function github(token, method, url, body) {
  const res = await spindle.cors(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'lumiverse-chat-sync',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = res.body ? JSON.parse(res.body) : null; } catch { /* non-JSON */ }
  return { status: res.status, json };
}

const contentsUrl = (s, path) => `https://api.github.com/repos/${s.repo}/contents/${path.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`;

// The file this chat already has in the repo, whatever the chat was called then.
async function findChatFile(token, s, chatId) {
  const res = await github(token, 'GET', `${contentsUrl(s, s.folder)}?ref=${encodeURIComponent(s.branch)}`);
  if (res.status === 401) throw new Error('GitHub rejected the token (401). Check it or make a new one.');
  if (res.status === 404) return null; // folder not created yet
  if (res.status !== 200 || !Array.isArray(res.json)) throw new Error(`Could not list the chats folder (GitHub ${res.status}). Nothing was pushed.`);
  const suffix = `-${String(chatId).slice(0, 8)}.md`;
  const matches = res.json.filter(f => f.type === 'file' && f.name.endsWith(suffix));
  // Older versions could leave several; carry on with the fullest one.
  return matches.sort((a, b) => b.size - a.size)[0]?.path || null;
}

async function putFile(token, s, path, content, message) {
  const base = contentsUrl(s, path);
  for (let attempt = 1; ; attempt++) {
    const existing = await github(token, 'GET', `${base}?ref=${encodeURIComponent(s.branch)}`);
    if (existing.status === 401) throw new Error('GitHub rejected the token (401). Check it or make a new one.');
    const sha = existing.status === 200 ? existing.json?.sha : undefined;
    const res = await github(token, 'PUT', base, { message, content: toBase64(content), branch: s.branch, ...(sha ? { sha } : {}) });
    if (res.status === 200 || res.status === 201) return;
    // Something else committed at the same moment (e.g. a GitHub Action): retry.
    if (res.status === 409 && attempt < 4) { await new Promise(r => setTimeout(r, attempt * 1500)); continue; }
    if (res.status === 404) throw new Error(`Repo "${s.repo}" or branch "${s.branch}" not found, or the token can't write to it.`);
    if (res.status === 403) throw new Error('Token lacks permission. It needs Contents: Read and write on this repo.');
    if (res.status === 409) throw new Error('GitHub reported a conflict. Try again.');
    throw new Error(`GitHub error ${res.status}: ${res.json?.message || 'unknown'}`);
  }
}

function syncChat(userId, chatId, reason) {
  queue = queue.then(() => pushChat(userId, chatId, reason));
  return queue;
}

async function pushChat(userId, chatId, reason) {
  const key = `${userId}:${chatId}`;
  try {
    const s = await loadSettings(userId);
    if (!s.repo) throw new Error('Set the repo first (owner/name).');
    const token = await spindle.enclave.get(TOKEN_KEY, userId);
    if (!token) throw new Error('Add your GitHub token first.');
    const chat = await spindle.chats.get(chatId, userId).catch(() => null);
    const messages = await spindle.chat.getMessages(chatId);
    if (!messages?.length) throw new Error('This chat has no messages yet.');
    const { title, markdown } = chatToMarkdown(chat, messages, s.includeData);
    const content = markdown.replace(/^- Exported: .*$/m, '');
    if (reason === 'auto' && lastPushed.get(key) === content) return; // nothing new
    const folder = s.folder ? `${s.folder}/` : '';
    const file = await findChatFile(token, s, chatId) || `${folder}${slug(title)}-${String(chatId).slice(0, 8)}.md`;
    const msg = `Sync "${title}" (${messages.length} messages)`;
    await putFile(token, s, file, markdown, msg);
    await putFile(token, s, `${folder}latest.md`, markdown, `latest: ${title}`);
    lastPushed.set(key, content);
    const status = { ok: true, text: `Pushed "${title}" (${messages.length} messages) to ${s.repo}/${file}`, at: Date.now(), reason };
    spindle.sendToFrontend({ type: 'chatsync:status', status }, userId);
    spindle.log.info(`[chat-sync] ${status.text}`);
  } catch (err) {
    const status = { ok: false, text: err?.message || String(err), at: Date.now(), reason };
    spindle.sendToFrontend({ type: 'chatsync:status', status }, userId);
    spindle.log.warn(`[chat-sync] ${status.text}`);
  }
}

async function sendState(userId) {
  spindle.sendToFrontend({ type: 'chatsync:state', settings: await loadSettings(userId), hasToken: await hasToken(userId) }, userId);
}

spindle.onFrontendMessage(async (payload, userId) => {
  if (!payload || typeof payload !== 'object') return;
  try {
    if (payload.type === 'chatsync:get_state') return sendState(userId);
    if (payload.type === 'chatsync:save') {
      const s = cleanSettings(payload.settings);
      await spindle.userStorage.write(SETTINGS_PATH, JSON.stringify({ ...s, v: 2 }), userId);
      if (typeof payload.token === 'string' && payload.token.trim()) await spindle.enclave.put(TOKEN_KEY, payload.token.trim(), userId);
      if (payload.clearToken) await spindle.enclave.delete(TOKEN_KEY, userId);
      spindle.sendToFrontend({ type: 'chatsync:status', status: { ok: true, text: 'Settings saved.', at: Date.now() } }, userId);
      return sendState(userId);
    }
    if (payload.type === 'chatsync:push_now') {
      const chat = await spindle.chats.getActive(userId);
      if (!chat) throw new Error('Open a chat first.');
      return syncChat(userId, chat.id, 'manual');
    }
  } catch (err) {
    spindle.sendToFrontend({ type: 'chatsync:status', status: { ok: false, text: err?.message || String(err), at: Date.now() } }, userId);
  }
});

// Auto-push: wait until the chat has been quiet for the chosen time, then push.
// Steady play can't hold it off forever: it waits at most twice that (min 1 minute).
async function scheduleAuto(userId, chatId) {
  if (!userId || !chatId) return;
  const s = await loadSettings(userId);
  if (!s.autoMinutes || !s.repo) return;
  const key = `${userId}:${chatId}`;
  const quiet = s.autoMinutes * 60_000;
  const now = Date.now();
  const pending = timers.get(key);
  const first = pending?.first ?? now;
  clearTimeout(pending?.id);
  const wait = Math.max(0, Math.min(quiet, first + Math.max(quiet * 2, 60_000) - now));
  timers.set(key, { first, id: setTimeout(() => { timers.delete(key); syncChat(userId, chatId, 'auto'); }, wait) });
}

// Saved AI replies, edits and swipes. These need only `chats`, so they work
// whenever the Push button does. User messages and the empty placeholder made
// at the start of a reply are skipped.
for (const event of ['MESSAGE_SENT', 'MESSAGE_EDITED', 'MESSAGE_SWIPED']) {
  spindle.on(event, (payload, userId) => {
    const m = payload?.message;
    if (m && !m.is_user && String(m.content ?? '').trim()) return scheduleAuto(userId, payload.chatId);
  });
}
spindle.on('MESSAGE_DELETED', (payload, userId) => scheduleAuto(userId, payload?.chatId));
spindle.on('GENERATION_ENDED', (payload, userId) => { if (!payload?.error) return scheduleAuto(userId, payload?.chatId); });

spindle.log.info('Chat Sync to GitHub ready.');
