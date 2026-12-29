// Chat Sync to GitHub — SillyTavern version.
// Turns the open chat into one Markdown file and writes it to a GitHub repo.
// Each chat keeps one file for life (matched by the ID SillyTavern gives every
// chat, so renaming it doesn't make a new one), plus latest.md.

const KEY = 'chat_sync_github';
const TOKEN_KEY = 'chat_sync_github_token'; // browser storage, only for older SillyTavern versions
const API = 'https://api.github.com/graphql';
const DEFAULTS = { repo: '', branch: 'main', folder: 'chats', autoSeconds: 10, includeData: true };
const context = () => SillyTavern.getContext();

const timers = new Map(); // chat ID -> { id, first, snapshot }
const lastPushed = new Map(); // chat ID -> content last pushed, minus the export time
let queue = Promise.resolve(); // pushes run one at a time so they can't collide

function settings() {
  const all = context().extensionSettings;
  all[KEY] = { ...DEFAULTS, ...all[KEY] };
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

// Removes the tokens Chat Sync saved on the server, except the one to keep.
async function dropServerTokens(secrets, keep) {
  const key = server().getKeyName(API);
  const old = (secrets.secret_state[key] || []).filter(k => k.label === 'Chat Sync' && k.id !== keep);
  for (const { id } of old) {
    await fetch('/api/secrets/delete', { method: 'POST', headers: context().getRequestHeaders(), body: JSON.stringify({ key, id }) });
  }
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

function cleanRepo(value) {
  const repo = String(value || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '').replace(/\.git$/, '');
  return /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : '';
}

// --- chat -> Markdown -------------------------------------------------------

function slug(text) {
  return String(text || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 50) || 'chat';
}

function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

// The open chat as it is now. The message list is copied because SillyTavern
// empties it when you switch chats, which may happen before the push runs.
function takeSnapshot() {
  const { chat, chatMetadata, characters, characterId, groupId, groups, getCurrentChatId } = context();
  const chatName = getCurrentChatId();
  if (!chatName || !chat?.length) return null;
  const owner = groupId ? groups.find(g => g.id == groupId)?.name : characters[characterId]?.name;
  const name = String(chatName);
  return {
    id: String(chatMetadata?.integrity || slug(name)),
    title: owner && !name.startsWith(owner) ? `${owner} - ${name}` : name,
    messages: [...chat],
  };
}

// Hidden thinking is left out to keep files small. Everything else that
// SillyTavern or an extension stored on a message goes under "message data".
const SKIP_EXTRA = new Set(['reasoning', 'reasoning_signature', 'reasoning_display_text']);
const PLAIN_FIELDS = new Set(['name', 'is_user', 'is_system', 'send_date', 'mes', 'extra', 'swipes', 'swipe_id', 'swipe_info', 'gen_started', 'gen_finished', 'force_avatar', 'original_avatar', 'title']);
const hasKeys = value => Object.keys(value).length > 0;
const noInlineFiles = (_key, value) => typeof value === 'string' && /^data:[\w/+.-]+;base64,/.test(value) ? '[embedded file]' : value;

function toMarkdown({ id, title, messages }, includeData) {
  const lines = [`# ${title}`, '', `- Chat ID: ${id}`, `- Exported: ${new Date().toISOString()}`, `- Messages: ${messages.length}`, '', '---'];
  messages.forEach((m, index) => {
    const when = new Date(m.send_date);
    const date = !m.send_date ? '' : ` · ${isNaN(when) ? m.send_date : when.toISOString()}`;
    const swipe = m.swipes?.length > 1 ? ` · swipe ${(m.swipe_id ?? 0) + 1}/${m.swipes.length}` : '';
    const hidden = m.is_system ? ' · hidden from AI' : '';
    lines.push('', `### #${index} · ${m.name || 'Unknown'} (${m.is_user ? 'user' : 'assistant'})${date}${swipe}${hidden}`, '', String(m.mes ?? ''));
    if (!includeData) return;
    const extra = Object.fromEntries(Object.entries(m.extra || {}).filter(([k]) => !SKIP_EXTRA.has(k)));
    const other = Object.fromEntries(Object.entries(m).filter(([k]) => !PLAIN_FIELDS.has(k)));
    const data = { ...(hasKeys(extra) ? { extra } : {}), ...other };
    if (hasKeys(data)) lines.push('', '<details><summary>message data</summary>', '', '```json', JSON.stringify(data, noInlineFiles), '```', '', '</details>');
  });
  return lines.join('\n') + '\n';
}

// --- GitHub -----------------------------------------------------------------

async function github(query, variables) {
  const request = { method: 'POST', body: { query, variables } };
  let res;
  if (onServer()) {
    res = await server().send({ url: API, ...request });
  } else {
    try {
      res = await fetch(API, { method: 'POST', headers: { Authorization: `Bearer ${browserToken()}`, 'Content-Type': 'application/json' }, body: JSON.stringify(request.body) });
    } catch { throw new Error('Could not reach GitHub. Check your internet connection.'); }
  }
  const json = await res.json().catch(() => null);
  if (res.status === 401) throw new Error('GitHub rejected the token (401). It may have expired. Paste a new one and Save.');
  const problem = json?.errors?.[0];
  if (problem) {
    if (problem.type === 'FORBIDDEN' || /not accessible/i.test(problem.message)) throw new Error('Token lacks permission. It needs Contents: Read and write on this repo.');
    if (problem.type === 'NOT_FOUND') throw new Error(`Repo "${settings().repo}" not found, or the token can't see it.`);
    throw Object.assign(new Error(`GitHub: ${problem.message}`), { outdated: problem.type === 'STALE_DATA' || /expected branch to point/i.test(problem.message) });
  }
  if (!res.ok || !json?.data) throw new Error(`GitHub error ${res.status}: ${json?.message || 'unknown'}`);
  return json.data;
}

// The newest commit on the branch, and the files already in the chats folder.
async function readRepo(s) {
  const [owner, name] = s.repo.split('/');
  const { repository } = await github(`query($owner: String!, $name: String!, $ref: String!, $folder: String!) {
    repository(owner: $owner, name: $name) {
      ref(qualifiedName: $ref) { target { oid } }
      object(expression: $folder) { ... on Tree { entries { name type } } }
    }
  }`, { owner, name, ref: `refs/heads/${s.branch}`, folder: `${s.branch}:${s.folder}` });
  if (!repository) throw new Error(`Repo "${s.repo}" not found, or the token can't see it.`);
  if (!repository.ref) throw new Error(`Branch "${s.branch}" not found in ${s.repo}. If the repo is empty, add a README to it first.`);
  return { head: repository.ref.target.oid, files: (repository.object?.entries || []).filter(f => f.type === 'blob').map(f => f.name) };
}

// Writes the chat's file and latest.md in one commit. Returns the chat's file path.
async function commitChat(s, suffix, newName, markdown, message) {
  const folder = s.folder ? `${s.folder}/` : '';
  const contents = toBase64(markdown);
  for (let attempt = 1; ; attempt++) {
    const { head, files } = await readRepo(s);
    const path = folder + (files.find(name => name.endsWith(suffix)) || newName);
    try {
      await github('mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }', { input: {
        branch: { repositoryNameWithOwner: s.repo, branchName: s.branch },
        message: { headline: message }, expectedHeadOid: head,
        fileChanges: { additions: [{ path, contents }, { path: `${folder}latest.md`, contents }] },
      } });
      return path;
    } catch (err) {
      // Something else committed at the same moment: look again and retry.
      if (!err.outdated || attempt >= 4) throw err;
      await new Promise(done => setTimeout(done, attempt * 1500));
    }
  }
}

// --- pushing ----------------------------------------------------------------

function push(snapshot, auto) {
  queue = queue.then(() => pushNow(snapshot, auto));
  return queue;
}

async function pushNow(snapshot, auto) {
  try {
    const s = { ...settings() };
    if (!s.repo) throw new Error('Set the repo first (owner/name).');
    if (!hasToken()) throw new Error('Add your GitHub token first.');
    if (!snapshot) throw new Error('Open a chat first.');
    const { id, title, messages } = snapshot;
    const markdown = toMarkdown(snapshot, s.includeData);
    const content = markdown.replace(/^- Exported: .*$/m, '');
    if (auto && lastPushed.get(id) === content) return; // nothing new
    const suffix = `-${id.slice(0, 8)}.md`;
    const file = await commitChat(s, suffix, slug(title) + suffix, markdown, `Sync "${title}" (${messages.length} messages)`);
    lastPushed.set(id, content);
    report(true, `Pushed "${title}" (${messages.length} messages) to ${s.repo}/${file}`, auto);
  } catch (err) {
    report(false, err?.message || String(err), auto);
  }
}

// Auto-push: wait until the chat has been quiet for the chosen time, then push.
// Steady play can't hold it off forever: it waits at most twice that (min 1 minute).
function scheduleAuto() {
  const s = settings();
  if (!s.autoSeconds || !s.repo || !hasToken()) return;
  const snapshot = takeSnapshot();
  if (!snapshot) return;
  const quiet = s.autoSeconds * 1000;
  const now = Date.now();
  const pending = timers.get(snapshot.id);
  const first = pending?.first ?? now;
  clearTimeout(pending?.id);
  const wait = Math.max(0, Math.min(quiet, first + Math.max(quiet * 2, 60_000) - now));
  timers.set(snapshot.id, { first, snapshot, id: setTimeout(() => runAuto(snapshot.id), wait) });
}

function runAuto(chatId) {
  const pending = timers.get(chatId);
  if (!pending) return;
  const current = takeSnapshot();
  const stillOpen = current?.id === chatId;
  // A reply is being written: wait for it instead of pushing half of it.
  if (stillOpen && document.body.dataset.generating) {
    pending.id = setTimeout(() => runAuto(chatId), 3000);
    return;
  }
  timers.delete(chatId);
  push(stillOpen ? current : pending.snapshot, true);
}

// --- interface --------------------------------------------------------------

let statusBox;
function report(ok, text, auto) {
  statusBox.textContent = (auto ? 'Auto: ' : '') + text;
  statusBox.className = `cs-status ${ok ? 'ok' : 'err'}`;
  // Auto-push stays silent unless something is wrong.
  if (!ok) toastr.error(text, 'Chat Sync', { preventDuplicates: true });
  else if (!auto) toastr.success(text, 'Chat Sync');
}

function pushOpenChat() {
  if (document.body.dataset.generating) { report(false, 'Wait for the reply to finish, then push.'); return; }
  statusBox.textContent = 'Pushing…'; statusBox.className = 'cs-status';
  push(takeSnapshot(), false);
}

function addInterface() {
  const root = document.createElement('div');
  root.innerHTML = `
    <div class="inline-drawer">
      <div class="inline-drawer-toggle inline-drawer-header"><b>Chat Sync to GitHub</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
      <div class="inline-drawer-content"><div id="chat-sync-settings">
        <label for="cs-repo">GitHub repo <small>owner/name, e.g. marcusjeanr-ctrl/lumiverse-chats</small></label>
        <input id="cs-repo" class="text_pole" autocomplete="off" spellcheck="false">
        <div class="cs-row">
          <label>Branch<input id="cs-branch" class="text_pole" autocomplete="off" spellcheck="false"></label>
          <label>Folder<input id="cs-folder" class="text_pole" autocomplete="off" spellcheck="false"></label>
        </div>
        <label for="cs-token">GitHub token <small id="cs-token-state"></small></label>
        <input id="cs-token" class="text_pole" type="password" autocomplete="off" placeholder="Paste a new token to replace">
        <label for="cs-auto">Auto-push <small>after the chat has been quiet this long</small></label>
        <select id="cs-auto" class="text_pole">
          <option value="0">Off (button only)</option><option value="10">10 seconds</option><option value="60">1 minute</option>
          <option value="300">5 minutes</option><option value="900">15 minutes</option><option value="1800">30 minutes</option>
        </select>
        <label class="checkbox_label"><input type="checkbox" id="cs-data"><span>Include message data (tracker/extension info, useful for bug review)</span></label>
        <div class="cs-row">
          <button id="cs-save" type="button" class="menu_button">Save</button>
          <button id="cs-forget" type="button" class="menu_button">Forget token</button>
          <button id="cs-push" type="button" class="menu_button">Push this chat now</button>
        </div>
        <div id="cs-status" class="cs-status" role="status"></div>
      </div></div>
    </div>`;
  document.querySelector('#extensions_settings2, #extensions_settings').append(root);
  const $ = id => root.querySelector('#' + id);
  statusBox = $('cs-status');

  const show = () => {
    const s = settings();
    $('cs-repo').value = s.repo; $('cs-branch').value = s.branch; $('cs-folder').value = s.folder;
    $('cs-auto').value = String(s.autoSeconds); $('cs-data').checked = s.includeData;
    $('cs-token-state').textContent = onServer() ? 'saved ✓ for all your browsers' : browserToken() ? (server() ? 'saved in this browser only. Paste it again to share it' : 'saved ✓ in this browser only') : 'not set';
  };
  show();
  statusBox.textContent = settings().repo && hasToken() ? 'Ready.' : 'Fill in the repo and token, then Save.';

  $('cs-save').onclick = async () => {
    const repo = cleanRepo($('cs-repo').value);
    if (!repo) { report(false, 'The repo should look like owner/name.'); return; }
    Object.assign(settings(), {
      repo, branch: $('cs-branch').value.trim() || 'main', folder: $('cs-folder').value.trim().replace(/^\/+|\/+$/g, ''),
      autoSeconds: Number($('cs-auto').value), includeData: $('cs-data').checked,
    });
    context().saveSettingsDebounced();
    const token = $('cs-token').value.trim();
    $('cs-token').value = '';
    try {
      if (token) await saveToken(token);
      show();
      if (!hasToken()) { report(true, 'Settings saved. Add your GitHub token next.'); return; }
      statusBox.textContent = 'Checking with GitHub…'; statusBox.className = 'cs-status';
      await readRepo(settings());
      report(true, 'Saved. GitHub accepted the token.');
    } catch (err) { show(); report(false, err.message); }
  };
  $('cs-forget').onclick = async () => {
    try { await forgetToken(); show(); report(true, 'Token removed.'); } catch { report(false, 'The token could not be removed.'); }
  };
  $('cs-push').onclick = pushOpenChat;

  // Same button in the wand menu, so it's reachable while playing.
  const item = document.createElement('div');
  item.className = 'list-group-item flex-container flexGap5 interactable';
  item.tabIndex = 0;
  item.innerHTML = '<div class="fa-solid fa-cloud-arrow-up extensionsMenuExtensionButton"></div><span>Push chat to GitHub</span>';
  item.onclick = pushOpenChat;
  document.querySelector('#extensionsMenu')?.append(item);
}

addInterface();
{
  const { eventSource, eventTypes: e } = context();
  eventSource.on(e.MESSAGE_RECEIVED, (_id, type) => { if (type !== 'first_message') scheduleAuto(); });
  for (const name of [e.MESSAGE_EDITED, e.MESSAGE_SWIPED, e.MESSAGE_DELETED]) eventSource.on(name, scheduleAuto);
}
