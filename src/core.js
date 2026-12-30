// Chat Sync core, shared by SillyTavern and Lumiverse. Knows nothing about
// either app, or about any particular character card.
//
// Repo layout:
//   characters.json                   every card: ID, name, app keys
//   README.md                         the same as a readable table
//   characters/<id>/manifest.json     the card and its current chat
//   characters/<id>/chats.json        index: names, branches, continuations
//   characters/<id>/continuity.json   where the current story stands
//   characters/<id>/chats/<id>.md     one transcript per chat

const SCHEMA = 1;
const ROOT = 'characters.json';
const dirOf = id => `characters/${id}`;
const toJson = value => JSON.stringify(value, null, 2) + '\n';

// --- small helpers ----------------------------------------------------------

export function uuid() {
  // randomUUID needs https; people open SillyTavern over plain http on a LAN.
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function hash(text) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

export function cleanRepo(value) {
  const repo = String(value || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '').replace(/\.git$/, '');
  return /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : '';
}

export function isoDate(value) {
  if (!value) return '';
  const date = new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value);
  return isNaN(date) ? String(value) : date.toISOString();
}

// --- transcripts ------------------------------------------------------------
// A message is { name, role, date, swipe, hidden, text, data }. `text` is the
// accepted version; swipes that were not chosen are never exported.

const MARK = '<!-- chat-sync:message ';
const MARKER = /^<!-- chat-sync:message (\d+) -->$/m;
const inlineFile = (_key, value) => typeof value === 'string' && /^data:[\w/+.-]+;base64,/.test(value) ? '[embedded file]' : value;

export function renderMessage(m, index) {
  const parts = [`${m.name || 'Unknown'} (${m.role})`, m.date, m.swipe, m.hidden && 'hidden from AI'].filter(Boolean);
  let out = `### #${index} · ${parts.join(' · ')}\n\n${String(m.text ?? '')}\n`;
  if (m.data && Object.keys(m.data).length) {
    out += `\n<details><summary>message data</summary>\n\n\`\`\`json\n${JSON.stringify(m.data, inlineFile)}\n\`\`\`\n\n</details>\n`;
  }
  return out.replaceAll(MARK, '<!-- chat-sync :message ');
}

const joinBlocks = (blocks, from) => blocks.map((b, i) => `${MARK}${from + i} -->\n${b}`).join('\n');

export function readBlocks(file) {
  const parts = String(file || '').split(MARKER);
  const blocks = [];
  // Each block is followed by one separating newline, except the last.
  for (let i = 2; i < parts.length; i += 2) blocks.push(parts[i].slice(1, i + 1 < parts.length ? -1 : undefined));
  return blocks;
}

const blockText = block => block.replace(/^### .*\n\n/, '').replace(/\n<details><summary>message data<\/summary>\n[\s\S]*$/, '').trim();
const blockHead = block => /^### #(\d+) · (.*?) \((user|assistant|system)\)(?: · (\S+))?/.exec(block) || [];

// --- the repo, read at one commit and written in one commit -----------------

export class Draft {
  constructor(remote, head, cache) { this.remote = remote; this.head = head; this.cache = cache; this.writes = new Map(); }
  async read(path) {
    if (this.writes.has(path)) return this.writes.get(path);
    if (!this.cache.has(path)) await this.load([path]);
    return this.cache.get(path);
  }
  async load(paths) {
    const missing = [...new Set(paths)].filter(p => !this.cache.has(p) && !this.writes.has(p));
    if (missing.length) for (const [path, text] of await this.remote.read(this.head, missing)) this.cache.set(path, text);
  }
  async readJson(path, fallback) {
    const text = await this.read(path);
    if (text == null) return fallback;
    try { return JSON.parse(text); } catch { throw new Error(`${path} in the repo is damaged. Nothing was changed.`); }
  }
  async write(path, text) {
    const before = this.cache.has(path) || this.writes.has(path) ? await this.read(path) : (await this.load([path]), this.cache.get(path));
    if (before === text) return;
    if (this.cache.get(path) === text) this.writes.delete(path); else this.writes.set(path, text);
  }
  get changed() { return this.writes.size > 0; }
}

export class Repo {
  // graphql(query, variables) -> { status, json };  raw(url) -> { status, text }
  constructor({ graphql, raw }) { this.send = graphql; this.raw = raw; this.blobs = new Map(); }

  configure(repo, branch) {
    if (repo !== this.repo || branch !== this.branch) this.blobs = new Map();
    this.repo = repo; this.branch = branch;
  }

  async graphql(query, variables) {
    const { status, json } = await this.send(query, variables);
    if (status === 401) throw new Error('GitHub rejected the token (401). It may have expired. Paste a new one and Save.');
    const problem = json?.errors?.[0];
    if (problem) {
      if (problem.type === 'FORBIDDEN' || /not accessible/i.test(problem.message)) throw new Error('Token lacks permission. It needs Contents: Read and write on this repo.');
      if (problem.type === 'NOT_FOUND') throw new Error(`Repo "${this.repo}" not found, or the token can't see it.`);
      throw Object.assign(new Error(`GitHub: ${problem.message}`), { outdated: problem.type === 'STALE_DATA' || /expected branch to point/i.test(problem.message) });
    }
    if (status !== 200 || !json?.data) throw new Error(`GitHub error ${status}: ${json?.message || 'unknown'}`);
    return json.data;
  }

  async head() {
    const [owner, name] = this.repo.split('/');
    const { repository } = await this.graphql(`query($owner: String!, $name: String!, $ref: String!, $old: String!) {
      repository(owner: $owner, name: $name) {
        ref(qualifiedName: $ref) { target { oid } }
        object(expression: $old) { ... on Tree { entries { name type } } }
      }
    }`, { owner, name, ref: `refs/heads/${this.branch}`, old: `${this.branch}:chats` });
    if (!repository) throw new Error(`Repo "${this.repo}" not found, or the token can't see it.`);
    if (!repository.ref) throw new Error(`Branch "${this.branch}" not found in ${this.repo}. If the repo is empty, add a README to it first.`);
    // Files written by Chat Sync 1.x, if an old copy is still running somewhere.
    this.oldFiles = (repository.object?.entries || []).filter(f => f.type === 'blob').map(f => f.name);
    return repository.ref.target.oid;
  }

  async read(head, paths) {
    const found = new Map();
    const [owner, name] = this.repo.split('/');
    for (let i = 0; i < paths.length; i += 25) {
      const part = paths.slice(i, i + 25);
      const fields = part.map((p, n) => `f${n}: object(expression: ${JSON.stringify(`${head}:${p}`)}) { ... on Blob { oid text isTruncated } }`).join('\n');
      const { repository } = await this.graphql(`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`, { owner, name });
      for (const [n, path] of part.entries()) {
        const blob = repository[`f${n}`];
        let text = blob ? blob.text : null;
        if (blob && (blob.isTruncated || text == null)) {
          if (!this.blobs.has(blob.oid)) {
            const res = await this.raw(`https://api.github.com/repos/${this.repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${head}`);
            if (res.status !== 200) throw new Error(`Could not read ${path} (GitHub ${res.status}). Nothing was changed.`);
            this.blobs.set(blob.oid, res.text);
          }
          text = this.blobs.get(blob.oid);
        }
        found.set(path, text);
      }
    }
    return found;
  }

  // Runs `build` on the newest state and commits what it wrote. If something
  // else committed in between, starts again from the new state.
  async commit(build) {
    for (let attempt = 1; ; attempt++) {
      const head = await this.head();
      if (head !== this.cachedHead) { this.cache = new Map(); this.cachedHead = head; }
      const draft = new Draft(this, head, this.cache);
      const message = await build(draft);
      if (!draft.changed) return null;
      const additions = [], deletions = [];
      for (const [path, text] of draft.writes) if (text == null) deletions.push({ path }); else additions.push({ path, contents: toBase64(text) });
      try {
        const { createCommitOnBranch } = await this.graphql('mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }', { input: {
          branch: { repositoryNameWithOwner: this.repo, branchName: this.branch },
          message: { headline: message.slice(0, 200) }, expectedHeadOid: head, fileChanges: { additions, deletions },
        } });
        for (const [path, text] of draft.writes) this.cache.set(path, text);
        this.cachedHead = createCommitOnBranch.commit.oid;
        return message;
      } catch (err) {
        if (!err.outdated || attempt >= 5) throw err;
        await new Promise(done => setTimeout(done, attempt * 1000));
      }
    }
  }
}

// --- cards ------------------------------------------------------------------

export const readRegistry = draft => draft.readJson(ROOT, { schema: SCHEMA, characters: [] });
export const readIndex = async (draft, id) => (await draft.readJson(`${dirOf(id)}/chats.json`, { schema: SCHEMA, character: id, chats: [] })).chats;

function rename(record, name) {
  if (!name || record.name === name) return;
  record.previousNames = [...(record.previousNames || []).filter(n => n !== name), record.name];
  record.name = name;
}

// Finds the directory for a card, or makes one. A card is recognised by its key
// (the app's own identifier for it), never by name. If the key is new, the card
// may have been renamed while Chat Sync wasn't looking: its chats give it away.
async function findCharacter(draft, registry, card, chats) {
  const all = registry.characters;
  let entry = all.find(c => c.keys.includes(card.key));
  if (!entry && chats.length) {
    const ours = key => card.scope && key.startsWith(card.scope);
    const free = all.filter(c => !c.keys.some(k => ours(k) && card.liveKeys?.has(k)) && (c.kind || 'character') === card.kind);
    await draft.load(free.map(c => `${dirOf(c.id)}/chats.json`));
    const ids = new Set(chats.map(c => c.integrity).filter(Boolean));
    let best = 0;
    for (const c of free) {
      const score = (await readIndex(draft, c.id)).filter(r => ids.has(r.integrity || r.id)).length;
      if (score > best) { best = score; entry = c; }
    }
    if (entry) entry.keys = [...entry.keys.filter(k => !ours(k) && !k.endsWith(':imported')), card.key];
  }
  if (!entry) {
    entry = { id: card.id || uuid(), name: card.name, kind: card.kind, keys: [card.key] };
    all.push(entry);
  }
  rename(entry, card.name);
  delete entry.removed;
  return entry;
}

const cell = text => String(text).replace(/\|/g, '\\|').replace(/\s+/g, ' ');

async function writeRegistry(draft, registry) {
  await draft.write(ROOT, toJson(registry));
  const rows = [...registry.characters].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .map(c => `| ${cell(c.name)}${c.removed ? ' (card removed)' : ''} | ${[...new Set(c.keys.map(k => k.startsWith('lumiverse:') ? 'Lumiverse' : 'SillyTavern'))].join(', ')} | [\`${c.id}\`](characters/${c.id}) |`);
  await draft.write('README.md', `# Roleplay chats

Written automatically by [Chat Sync](https://github.com/marcusjeanr-ctrl/Lumiverse-Chat-Sync). Edits made here get overwritten.

Every character card has its own directory, named after a permanent ID. Two cards with the same name are still two different cards.

**To catch up on a story:** open the card's \`continuity.json\`. It names the current chat, lists the files to read in order with the message numbers that count, and holds the latest messages. \`chats.json\` lists every chat with its branches and continuations.

**About branches:** a branch file holds only the messages that differ from its parent. The top of the file says which messages to read in the parent first. Later messages in the parent are not part of the branch.

| Card | App | Directory |
| --- | --- | --- |
${rows.join('\n')}
`);
}

// --- chats inside one card --------------------------------------------------

class Shelf {
  constructor(draft, character, records) { this.draft = draft; this.character = character; this.records = records; this.memory = new Map(); }
  path(record) { return `${dirOf(this.character.id)}/chats/${record.id}.md`; }
  get(id) { return id ? this.records.find(r => r.id === id) : undefined; }

  // All accepted messages of a chat, with the part it shares with its parent.
  async full(record) {
    if (!this.memory.has(record.id)) {
      const own = readBlocks(await this.draft.read(this.path(record)));
      const parent = this.get(record.parent?.id);
      const shared = parent && record.shared ? (await this.full(parent)).slice(0, record.shared) : [];
      if (shared.length !== (record.shared || 0)) throw new Error(`The parent of "${record.name}" is incomplete in the repo. Nothing was changed.`);
      this.memory.set(record.id, [...shared, ...own]);
    }
    return this.memory.get(record.id);
  }

  resolveParent(record) {
    const wanted = record.parent;
    if (!wanted) return undefined;
    let parent = this.get(wanted.id);
    if (!parent && wanted.appId) parent = this.records.find(r => r.integrity === wanted.appId || r.id === wanted.appId);
    if (!parent && wanted.name) parent = this.records.find(r => r !== record && r.name === wanted.name) || this.records.find(r => r !== record && r.previousNames?.includes(wanted.name));
    for (let up = parent; up; up = this.get(up.parent?.id)) if (up === record) return undefined; // never in a circle
    return parent;
  }

  // Writes a chat, sharing the unchanged start with its parent. Its branches are
  // read first and rewritten after, so a change here can't alter their history.
  async place(record, blocks) {
    const children = this.records.filter(r => r !== record && r.parent && (r.parent.id === record.id || (!r.parent.id && this.resolveParent(r) === record)));
    const kept = [];
    for (const child of children) kept.push([child, await this.full(child)]);
    this.memory.set(record.id, blocks);

    const parent = this.resolveParent(record);
    let shared = 0;
    if (parent) {
      record.parent = { ...record.parent, id: parent.id };
      const above = await this.full(parent);
      while (shared < above.length && shared < blocks.length && above[shared] === blocks[shared]) shared++;
    }
    record.shared = shared;
    record.messages = blocks.length;
    record.hash = hash(blocks.join('\0'));
    record.started = blockHead(blocks[0])[4] || record.started;
    record.updated = blockHead(blocks.at(-1))[4] || record.updated;
    const head = [`# ${record.name}`, '', `- Card: ${this.character.name}`, `- Chat ID: ${record.id}`, `- Messages: ${blocks.length}`];
    if (shared) head.push(`- Branch: messages #0 to #${shared - 1} are in \`${parent.id}.md\`. Read those first; ignore anything after them there.`);
    else if (record.parent) head.push(`- Branch of: ${parent ? `\`${parent.id}.md\`` : `"${record.parent.name || record.parent.appId}" (not in this repo; this file is complete)`}`);
    await this.draft.write(this.path(record), `${head.join('\n')}\n\n---\n\n${joinBlocks(blocks.slice(shared), shared)}`);
    for (const [child, full] of kept) await this.place(child, full);
  }

  // A story carried into a new chat by pasting its state (any card, any format):
  // the opening player message repeats lines found near one point of another chat.
  async findContinuation(record) {
    const blocks = await this.full(record);
    const opening = blocks.slice(0, 4).filter(b => blockHead(b)[3] === 'user').map(blockText).join('\n');
    const lines = new Set(opening.split('\n').map(l => l.trim()).filter(l => l.length >= 30));
    if (lines.size < 4) return null;
    const family = new Set([record.id]);
    for (let up = this.get(record.parent?.id); up; up = this.get(up.parent?.id)) family.add(up.id);
    const others = this.records.filter(r => !family.has(r.id) && r.messages > 1 && (!r.started || !record.started || r.started < record.started))
      .sort((a, b) => String(b.updated).localeCompare(String(a.updated))).slice(0, 12);
    let best = null;
    for (const other of others) {
      const theirs = await this.full(other);
      // Leave out the other chat's own opening: two chats started from one save are siblings.
      const start = theirs.findIndex(b => blockHead(b)[3] === 'user') + 1;
      for (let i = start; i < theirs.length; i++) {
        const there = new Set(blockText(theirs[i]).split('\n').map(l => l.trim()));
        let matched = 0;
        for (const line of lines) if (there.has(line)) matched++;
        if (matched >= 4 && matched / lines.size >= 0.3 && (!best || matched > best.matched || (matched === best.matched && other.id === best.id))) best = { id: other.id, atMessage: i, matched, of: lines.size };
      }
    }
    return best;
  }
}

async function writeCard(draft, character, shelf) {
  const records = shelf.records;
  const active = records.filter(r => !r.deleted);
  const current = [...(active.length ? active : records)].filter(r => r.messages).sort((a, b) => (b.messages > 1) - (a.messages > 1) || String(b.updated).localeCompare(String(a.updated)))[0];
  const at = dirOf(character.id);
  await draft.write(`${at}/manifest.json`, toJson({
    schema: SCHEMA, id: character.id, name: character.name, previousNames: character.previousNames || [], kind: character.kind,
    keys: character.keys, chats: records.length, currentChat: current?.id || null,
  }));
  await draft.write(`${at}/chats.json`, toJson({ schema: SCHEMA, character: character.id, chats: records }));

  // The story so far, oldest first: up through parents and earlier chats.
  const read = [];
  const seen = new Set();
  let record = current, until = current ? current.messages - 1 : 0;
  while (record && !seen.has(record.id)) {
    seen.add(record.id);
    const from = record.shared || 0;
    const parent = shelf.get(record.parent?.id);
    if (until >= from) read.unshift({ chat: record.id, name: record.name, file: `chats/${record.id}.md`, from, to: until });
    if (from && parent) { until = Math.min(until, from - 1); record = parent; continue; }
    const before = record.continues || null;
    if (!before) break;
    read[0].continuedFromPrevious = true;
    until = before.atMessage; record = shelf.get(before.id);
  }
  const recent = current ? (await shelf.full(current)).slice(-4).map((block, i, list) => {
    const [, , name, role, date] = blockHead(block);
    return { message: current.messages - list.length + i, name, role, date: date || null, text: blockText(block) };
  }) : [];
  await draft.write(`${at}/continuity.json`, toJson({
    schema: SCHEMA, character: { id: character.id, name: character.name },
    currentChat: current ? { id: current.id, name: current.name, messages: current.messages, updated: current.updated || null } : null,
    readInOrder: read, latestMessages: recent,
  }));
}

/**
 * Brings one card's directory up to date.
 * card:  { key, id?, name, kind, scope?, liveKeys? }
 * chats: [{ name, integrity, parent?: { appId?, name? }, messages: [...] }] to write
 * listed: every chat the app has for this card ([{ name, integrity }]), or null if unknown
 */
export async function syncCard(draft, card, chats, listed, source) {
  const registry = await readRegistry(draft);
  const character = await findCharacter(draft, registry, card, [...chats, ...(listed || [])]);
  await draft.load(['manifest', 'chats', 'continuity'].map(n => `${dirOf(character.id)}/${n}.json`));
  const shelf = new Shelf(draft, character, await readIndex(draft, character.id));
  const names = new Set((listed || chats).map(c => c.name));
  const taken = new Set();

  const find = chat => {
    const open = shelf.records.filter(r => !taken.has(r));
    const same = open.filter(r => chat.integrity && (r.integrity || r.id) === chat.integrity);
    return same.find(r => r.name === chat.name) || same.find(r => !names.has(r.name) || r.imported)
      || open.find(r => r.name === chat.name && r.source === source && (!r.integrity || !chat.integrity));
  };
  const touch = (record, chat) => {
    taken.add(record);
    rename(record, chat.name);
    if (chat.integrity) record.integrity = chat.integrity;
    record.source = source;
    delete record.deleted; delete record.imported;
    if (chat.imported) record.imported = true; // from an old export; replaced once the app has it
  };

  const fresh = [];
  for (const chat of chats) {
    if (!chat.messages.length) continue;
    const blocks = chat.messages.map(renderMessage);
    const print = hash(blocks.join('\0'));
    // Without an ID, a chat that vanished under one name and appeared unchanged under another was renamed.
    let record = find(chat) || (!chat.integrity && shelf.records.find(r => !taken.has(r) && r.source === source && r.hash === print && !names.has(r.name)));
    if (!record) {
      record = { id: chat.integrity && !shelf.get(chat.integrity) ? chat.integrity : uuid(), name: chat.name };
      shelf.records.push(record); fresh.push(record);
    }
    const oldName = record.name;
    touch(record, chat);
    if (chat.parent && !record.parent?.id) record.parent = { ...chat.parent };
    if (record.hash !== print || oldName !== chat.name || (record.parent && !record.parent.id && shelf.resolveParent(record))) await shelf.place(record, blocks);
  }
  // Chats that only changed name, or disappeared from the app. Their history stays.
  for (const chat of listed || []) {
    if (chats.some(c => c.name === chat.name)) continue;
    const record = find(chat);
    if (!record) continue;
    const renamed = record.name !== chat.name;
    touch(record, chat);
    if (renamed) await shelf.place(record, await shelf.full(record));
  }
  if (listed) for (const r of shelf.records) if (!taken.has(r) && r.source === source && !names.has(r.name)) r.deleted = true;
  for (const record of shelf.records) if (record.continues === undefined && record.messages > 1) record.continues = await shelf.findContinuation(record);

  shelf.records.sort((a, b) => String(a.started).localeCompare(String(b.started)) || a.id.localeCompare(b.id));
  await writeRegistry(draft, registry);
  await writeCard(draft, character, shelf);

  // Tidy up after Chat Sync 1.x: its loose copy of a chat that is stored properly now.
  for (const chat of chats) {
    const old = draft.remote.oldFiles?.filter(f => chat.integrity && f.endsWith(`-${chat.integrity.slice(0, 8)}.md`)) || [];
    for (const f of old) draft.writes.set(`chats/${f}`, null);
    if (old.length && draft.remote.oldFiles.includes('latest.md')) draft.writes.set('chats/latest.md', null);
  }
  return { character, added: fresh.length };
}

// A card was renamed in the app and its key changed with it.
export async function moveKey(draft, from, to, name) {
  const registry = await readRegistry(draft);
  const entry = registry.characters.find(c => c.keys.includes(from));
  if (!entry || registry.characters.some(c => c.keys.includes(to))) return;
  entry.keys = entry.keys.map(k => k === from ? to : k);
  rename(entry, name);
  await writeRegistry(draft, registry);
  await writeCard(draft, entry, new Shelf(draft, entry, await readIndex(draft, entry.id)));
}

// A card was deleted. Its directory stays; its key is released so that another
// card saved under the same file name later gets a directory of its own.
export async function retireKey(draft, key) {
  const registry = await readRegistry(draft);
  const entry = registry.characters.find(c => c.keys.includes(key));
  if (!entry) return;
  entry.keys = entry.keys.filter(k => k !== key);
  entry.retiredKeys = [...(entry.retiredKeys || []), key];
  if (!entry.keys.length) entry.removed = true;
  await writeRegistry(draft, registry);
}

/**
 * Which of a card's chats need syncing. `seen` remembers how each chat looked
 * in the app when it was last synced, so unchanged chats aren't read again.
 */
async function check(draft, card, listed, isSeen) {
  const entry = (await readRegistry(draft)).characters.find(c => c.keys.includes(card.key));
  if (!entry) return { pending: listed, done: false };
  const records = await readIndex(draft, entry.id);
  const pending = [], names = new Set(listed.map(c => c.name));
  let same = entry.name === card.name && !entry.removed;
  for (const chat of listed) {
    const record = records.find(r => r.name === chat.name && (!chat.integrity || !r.integrity || r.integrity === chat.integrity));
    if (!record || record.deleted || !record.messages || record.imported || !isSeen(chat)) {
      // A pure rename needs no reading; syncCard matches it by ID.
      const moved = !record && chat.integrity && records.some(r => r.integrity === chat.integrity && !names.has(r.name));
      if (!moved || !isSeen(chat)) pending.push(chat);
      same = false;
    }
  }
  if (records.some(r => r.source === card.source && !r.deleted && !names.has(r.name))) same = false;
  return { pending, done: same };
}

const MAX_BYTES = 5_000_000; // of chat text per commit, to keep uploads short

/**
 * Syncs cards: [{ card, listed }]. `load(card, chat)` returns a chat with its
 * messages, or null. `seen` is { has(card, chat), add(card, chat) }.
 */
export async function syncCards(repo, cards, { load, seen, force = false, progress = () => {} }) {
  const commits = [];
  const busy = [];
  // Cards that need no transcripts: new ones, renames, removed chats.
  for (let i = 0; i < cards.length; i += 40) {
    const part = cards.slice(i, i + 40);
    let quiet;
    const message = await repo.commit(async draft => {
      quiet = []; const waiting = [];
      const known = (await readRegistry(draft)).characters.filter(c => part.some(p => c.keys.includes(p.card.key)));
      await draft.load(known.map(c => `${dirOf(c.id)}/chats.json`));
      const names = [];
      for (const item of part) {
        const { pending, done } = await check(draft, item.card, item.listed, chat => !force && seen.has(item.card, chat));
        if (pending.length) { waiting.push({ ...item, pending }); continue; }
        if (!done) { await syncCard(draft, item.card, [], item.listed, item.card.source); names.push(item.card.name); }
      }
      quiet = waiting;
      return names.length === 1 ? `Update "${names[0]}"` : `Update ${names.length} cards`;
    });
    if (message) commits.push(message);
    busy.push(...quiet);
  }
  for (const { card, listed, pending } of busy) {
    let left = [...pending];
    while (left.length) {
      const chats = [], used = [];
      let bytes = 0;
      while (left.length && bytes < MAX_BYTES && chats.length < 20) {
        const next = left.shift();
        const chat = await load(card, next);
        used.push(next);
        if (!chat) continue;
        chats.push(chat);
        for (const m of chat.messages) bytes += String(m.text ?? '').length + JSON.stringify(m.data || '').length;
      }
      progress(card, chats, left.length);
      const message = await repo.commit(async draft => {
        await syncCard(draft, card, chats, listed, card.source);
        return chats.length === 1 ? `Sync "${chats[0].name}" (${chats[0].messages.length} messages)` : `Sync ${chats.length} chats of "${card.name}"`;
      });
      if (message) commits.push(message);
      for (const chat of used) seen.add(card, chat);
    }
  }
  return commits;
}
