// src/core.js
var SCHEMA = 1;
var ROOT = "characters.json";
var dirOf = (id) => `characters/${id}`;
var toJson = (value) => JSON.stringify(value, null, 2) + "\n";
function uuid() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = b[6] & 15 | 64;
  b[8] = b[8] & 63 | 128;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
function hash(text) {
  let a = 3735928559, b = 1103547991;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ a >>> 16, 2246822507) ^ Math.imul(b ^ b >>> 13, 3266489909);
  b = Math.imul(b ^ b >>> 16, 2246822507) ^ Math.imul(a ^ a >>> 13, 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}
function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let out = "";
  for (let i = 0; i < bytes.length; i += 32768) out += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(out);
}
function cleanRepo(value) {
  const repo = String(value || "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\/+$/, "").replace(/\.git$/, "");
  return /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : "";
}
function isoDate(value) {
  if (!value) return "";
  const date = new Date(typeof value === "number" && value < 1e12 ? value * 1e3 : value);
  return isNaN(date) ? String(value) : date.toISOString();
}
var MARK = "<!-- chat-sync:message ";
var MARKER = /^<!-- chat-sync:message (\d+) -->$/m;
var inlineFile = (_key, value) => typeof value === "string" && /^data:[\w/+.-]+;base64,/.test(value) ? "[embedded file]" : value;
function renderMessage(m, index) {
  const parts = [`${m.name || "Unknown"} (${m.role})`, m.date, m.swipe, m.hidden && "hidden from AI"].filter(Boolean);
  let out = `### #${index} \xB7 ${parts.join(" \xB7 ")}

${String(m.text ?? "")}
`;
  if (m.data && Object.keys(m.data).length) {
    out += `
<details><summary>message data</summary>

\`\`\`json
${JSON.stringify(m.data, inlineFile)}
\`\`\`

</details>
`;
  }
  return out.replaceAll(MARK, "<!-- chat-sync :message ");
}
var joinBlocks = (blocks, from) => blocks.map((b, i) => `${MARK}${from + i} -->
${b}`).join("\n");
function readBlocks(file) {
  const parts = String(file || "").split(MARKER);
  const blocks = [];
  for (let i = 2; i < parts.length; i += 2) blocks.push(parts[i].slice(1, i + 1 < parts.length ? -1 : void 0));
  return blocks;
}
var blockText = (block) => block.replace(/^### .*\n\n/, "").replace(/\n<details><summary>message data<\/summary>\n[\s\S]*$/, "").trim();
var blockHead = (block) => /^### #(\d+) · (.*?) \((user|assistant|system)\)(?: · (\S+))?/.exec(block) || [];
var Draft = class {
  constructor(remote, head, cache) {
    this.remote = remote;
    this.head = head;
    this.cache = cache;
    this.writes = /* @__PURE__ */ new Map();
  }
  async read(path) {
    if (this.writes.has(path)) return this.writes.get(path);
    if (!this.cache.has(path)) await this.load([path]);
    return this.cache.get(path);
  }
  async load(paths) {
    const missing = [...new Set(paths)].filter((p) => !this.cache.has(p) && !this.writes.has(p));
    if (missing.length) for (const [path, text] of await this.remote.read(this.head, missing)) this.cache.set(path, text);
  }
  async readJson(path, fallback) {
    const text = await this.read(path);
    if (text == null) return fallback;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${path} in the repo is damaged. Nothing was changed.`);
    }
  }
  async write(path, text) {
    const before = this.cache.has(path) || this.writes.has(path) ? await this.read(path) : (await this.load([path]), this.cache.get(path));
    if (before === text) return;
    if (this.cache.get(path) === text) this.writes.delete(path);
    else this.writes.set(path, text);
  }
  get changed() {
    return this.writes.size > 0;
  }
};
var Repo = class {
  // graphql(query, variables) -> { status, json };  raw(url) -> { status, text }
  constructor({ graphql, raw }) {
    this.send = graphql;
    this.raw = raw;
    this.blobs = /* @__PURE__ */ new Map();
  }
  configure(repo, branch) {
    if (repo !== this.repo || branch !== this.branch) this.blobs = /* @__PURE__ */ new Map();
    this.repo = repo;
    this.branch = branch;
  }
  async graphql(query, variables) {
    const { status: status2, json } = await this.send(query, variables);
    if (status2 === 401) throw new Error("GitHub rejected the token (401). It may have expired. Paste a new one and Save.");
    const problem = json?.errors?.[0];
    if (problem) {
      if (problem.type === "FORBIDDEN" || /not accessible/i.test(problem.message)) throw new Error("Token lacks permission. It needs Contents: Read and write on this repo.");
      if (problem.type === "NOT_FOUND") throw new Error(`Repo "${this.repo}" not found, or the token can't see it.`);
      throw Object.assign(new Error(`GitHub: ${problem.message}`), { outdated: problem.type === "STALE_DATA" || /expected branch to point/i.test(problem.message) });
    }
    if (status2 !== 200 || !json?.data) throw new Error(`GitHub error ${status2}: ${json?.message || "unknown"}`);
    return json.data;
  }
  async head() {
    const [owner, name] = this.repo.split("/");
    const { repository } = await this.graphql(`query($owner: String!, $name: String!, $ref: String!, $old: String!) {
      repository(owner: $owner, name: $name) {
        ref(qualifiedName: $ref) { target { oid } }
        object(expression: $old) { ... on Tree { entries { name type } } }
      }
    }`, { owner, name, ref: `refs/heads/${this.branch}`, old: `${this.branch}:chats` });
    if (!repository) throw new Error(`Repo "${this.repo}" not found, or the token can't see it.`);
    if (!repository.ref) throw new Error(`Branch "${this.branch}" not found in ${this.repo}. If the repo is empty, add a README to it first.`);
    this.oldFiles = (repository.object?.entries || []).filter((f) => f.type === "blob").map((f) => f.name);
    return repository.ref.target.oid;
  }
  async read(head, paths) {
    const found = /* @__PURE__ */ new Map();
    const [owner, name] = this.repo.split("/");
    for (let i = 0; i < paths.length; i += 25) {
      const part = paths.slice(i, i + 25);
      const fields = part.map((p, n) => `f${n}: object(expression: ${JSON.stringify(`${head}:${p}`)}) { ... on Blob { oid text isTruncated } }`).join("\n");
      const { repository } = await this.graphql(`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`, { owner, name });
      for (const [n, path] of part.entries()) {
        const blob = repository[`f${n}`];
        let text = blob ? blob.text : null;
        if (blob && (blob.isTruncated || text == null)) {
          if (!this.blobs.has(blob.oid)) {
            const res = await this.raw(`https://api.github.com/repos/${this.repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${head}`);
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
      if (head !== this.cachedHead) {
        this.cache = /* @__PURE__ */ new Map();
        this.cachedHead = head;
      }
      const draft = new Draft(this, head, this.cache);
      const message = await build(draft);
      if (!draft.changed) return null;
      const additions = [], deletions = [];
      for (const [path, text] of draft.writes) if (text == null) deletions.push({ path });
      else additions.push({ path, contents: toBase64(text) });
      try {
        const { createCommitOnBranch } = await this.graphql("mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }", { input: {
          branch: { repositoryNameWithOwner: this.repo, branchName: this.branch },
          message: { headline: message.slice(0, 200) },
          expectedHeadOid: head,
          fileChanges: { additions, deletions }
        } });
        for (const [path, text] of draft.writes) this.cache.set(path, text);
        this.cachedHead = createCommitOnBranch.commit.oid;
        return message;
      } catch (err) {
        if (!err.outdated || attempt >= 5) throw err;
        await new Promise((done) => setTimeout(done, attempt * 1e3));
      }
    }
  }
};
var readRegistry = (draft) => draft.readJson(ROOT, { schema: SCHEMA, characters: [] });
var readIndex = async (draft, id) => (await draft.readJson(`${dirOf(id)}/chats.json`, { schema: SCHEMA, character: id, chats: [] })).chats;
function rename(record, name) {
  if (!name || record.name === name) return;
  record.previousNames = [...(record.previousNames || []).filter((n) => n !== name), record.name];
  record.name = name;
}
async function findCharacter(draft, registry, card, chats) {
  const all = registry.characters;
  let entry = all.find((c) => c.keys.includes(card.key));
  if (!entry && chats.length) {
    const ours = (key) => card.scope && key.startsWith(card.scope);
    const free = all.filter((c) => !c.keys.some((k) => ours(k) && card.liveKeys?.has(k)) && (c.kind || "character") === card.kind);
    await draft.load(free.map((c) => `${dirOf(c.id)}/chats.json`));
    const ids = new Set(chats.map((c) => c.integrity).filter(Boolean));
    let best = 0;
    for (const c of free) {
      const score = (await readIndex(draft, c.id)).filter((r) => ids.has(r.integrity || r.id)).length;
      if (score > best) {
        best = score;
        entry = c;
      }
    }
    if (entry) entry.keys = [...entry.keys.filter((k) => !ours(k)), card.key];
  }
  if (!entry) {
    entry = { id: card.id || uuid(), name: card.name, kind: card.kind, keys: [card.key] };
    all.push(entry);
  }
  rename(entry, card.name);
  delete entry.removed;
  return entry;
}
var cell = (text) => String(text).replace(/\|/g, "\\|").replace(/\s+/g, " ");
async function writeRegistry(draft, registry) {
  await draft.write(ROOT, toJson(registry));
  const rows = [...registry.characters].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)).map((c) => `| ${cell(c.name)}${c.removed ? " (card removed)" : ""} | ${[...new Set(c.keys.map((k) => k.startsWith("lumiverse:") ? "Lumiverse" : "SillyTavern"))].join(", ")} | [\`${c.id}\`](characters/${c.id}) |`);
  await draft.write("README.md", `# Roleplay chats

Written automatically by [Chat Sync](https://github.com/marcusjeanr-ctrl/Lumiverse-Chat-Sync). Edits made here get overwritten.

Every character card has its own directory, named after a permanent ID. Two cards with the same name are still two different cards.

**To catch up on a story:** open the card's \`continuity.json\`. It names the current chat, lists the files to read in order with the message numbers that count, and holds the latest messages. \`chats.json\` lists every chat with its branches and continuations.

**About branches:** a branch file holds only the messages that differ from its parent. The top of the file says which messages to read in the parent first. Later messages in the parent are not part of the branch.

| Card | App | Directory |
| --- | --- | --- |
${rows.join("\n")}
`);
}
var Shelf = class {
  constructor(draft, character, records) {
    this.draft = draft;
    this.character = character;
    this.records = records;
    this.memory = /* @__PURE__ */ new Map();
  }
  path(record) {
    return `${dirOf(this.character.id)}/chats/${record.id}.md`;
  }
  get(id) {
    return id ? this.records.find((r) => r.id === id) : void 0;
  }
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
    if (!wanted) return void 0;
    let parent = this.get(wanted.id);
    if (!parent && wanted.appId) parent = this.records.find((r) => r.integrity === wanted.appId || r.id === wanted.appId);
    if (!parent && wanted.name) parent = this.records.find((r) => r !== record && r.name === wanted.name) || this.records.find((r) => r !== record && r.previousNames?.includes(wanted.name));
    for (let up = parent; up; up = this.get(up.parent?.id)) if (up === record) return void 0;
    return parent;
  }
  // Writes a chat, sharing the unchanged start with its parent. Its branches are
  // read first and rewritten after, so a change here can't alter their history.
  async place(record, blocks) {
    const children = this.records.filter((r) => r !== record && r.parent && (r.parent.id === record.id || !r.parent.id && this.resolveParent(r) === record));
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
    record.hash = hash(blocks.join("\0"));
    record.started = blockHead(blocks[0])[4] || record.started;
    record.updated = blockHead(blocks.at(-1))[4] || record.updated;
    const head = [`# ${record.name}`, "", `- Card: ${this.character.name}`, `- Chat ID: ${record.id}`, `- Messages: ${blocks.length}`];
    if (shared) head.push(`- Branch: messages #0 to #${shared - 1} are in \`${parent.id}.md\`. Read those first; ignore anything after them there.`);
    else if (record.parent) head.push(`- Branch of: ${parent ? `\`${parent.id}.md\`` : `"${record.parent.name || record.parent.appId}" (not in this repo; this file is complete)`}`);
    await this.draft.write(this.path(record), `${head.join("\n")}

---

${joinBlocks(blocks.slice(shared), shared)}`);
    for (const [child, full] of kept) await this.place(child, full);
  }
  // A story carried into a new chat by pasting its state (any card, any format):
  // the opening player message repeats lines found near one point of another chat.
  async findContinuation(record) {
    const blocks = await this.full(record);
    const opening = blocks.slice(0, 4).filter((b) => blockHead(b)[3] === "user").map(blockText).join("\n");
    const lines = new Set(opening.split("\n").map((l) => l.trim()).filter((l) => l.length >= 30));
    if (lines.size < 4) return null;
    const family = /* @__PURE__ */ new Set([record.id]);
    for (let up = this.get(record.parent?.id); up; up = this.get(up.parent?.id)) family.add(up.id);
    const others = this.records.filter((r) => !family.has(r.id) && r.messages > 1 && (!r.started || !record.started || r.started < record.started)).sort((a, b) => String(b.updated).localeCompare(String(a.updated))).slice(0, 12);
    let best = null;
    for (const other of others) {
      const theirs = await this.full(other);
      const start = theirs.findIndex((b) => blockHead(b)[3] === "user") + 1;
      for (let i = start; i < theirs.length; i++) {
        const there = new Set(blockText(theirs[i]).split("\n").map((l) => l.trim()));
        let matched = 0;
        for (const line of lines) if (there.has(line)) matched++;
        if (matched >= 4 && matched / lines.size >= 0.3 && (!best || matched > best.matched || matched === best.matched && other.id === best.id)) best = { id: other.id, atMessage: i, matched, of: lines.size };
      }
    }
    return best;
  }
};
async function writeCard(draft, character, shelf) {
  const records = shelf.records;
  const active = records.filter((r) => !r.deleted);
  const current = [...active.length ? active : records].filter((r) => r.messages).sort((a, b) => (b.messages > 1) - (a.messages > 1) || String(b.updated).localeCompare(String(a.updated)))[0];
  const at = dirOf(character.id);
  await draft.write(`${at}/manifest.json`, toJson({
    schema: SCHEMA,
    id: character.id,
    name: character.name,
    previousNames: character.previousNames || [],
    kind: character.kind,
    keys: character.keys,
    chats: records.length,
    currentChat: current?.id || null
  }));
  await draft.write(`${at}/chats.json`, toJson({ schema: SCHEMA, character: character.id, chats: records }));
  const read = [];
  const seen = /* @__PURE__ */ new Set();
  let record = current, until = current ? current.messages - 1 : 0;
  while (record && !seen.has(record.id)) {
    seen.add(record.id);
    const from = record.shared || 0;
    const parent = shelf.get(record.parent?.id);
    if (until >= from) read.unshift({ chat: record.id, name: record.name, file: `chats/${record.id}.md`, from, to: until });
    if (from && parent) {
      until = Math.min(until, from - 1);
      record = parent;
      continue;
    }
    const before = record.continues || null;
    if (!before) break;
    read[0].continuedFromPrevious = true;
    until = before.atMessage;
    record = shelf.get(before.id);
  }
  const recent = current ? (await shelf.full(current)).slice(-4).map((block, i, list) => {
    const [, , name, role, date] = blockHead(block);
    return { message: current.messages - list.length + i, name, role, date: date || null, text: blockText(block) };
  }) : [];
  await draft.write(`${at}/continuity.json`, toJson({
    schema: SCHEMA,
    character: { id: character.id, name: character.name },
    currentChat: current ? { id: current.id, name: current.name, messages: current.messages, updated: current.updated || null } : null,
    readInOrder: read,
    latestMessages: recent
  }));
}
async function syncCard(draft, card, chats, listed, source) {
  const registry = await readRegistry(draft);
  const character = await findCharacter(draft, registry, card, [...chats, ...listed || []]);
  await draft.load(["manifest", "chats", "continuity"].map((n) => `${dirOf(character.id)}/${n}.json`));
  const shelf = new Shelf(draft, character, await readIndex(draft, character.id));
  const names = new Set((listed || chats).map((c) => c.name));
  const taken = /* @__PURE__ */ new Set();
  const find = (chat) => {
    const open = shelf.records.filter((r) => !taken.has(r));
    const same = open.filter((r) => chat.integrity && (r.integrity || r.id) === chat.integrity);
    return same.find((r) => r.name === chat.name) || same.find((r) => !names.has(r.name) || r.imported) || open.find((r) => r.name === chat.name && r.source === source && (!r.integrity || !chat.integrity));
  };
  const touch = (record, chat) => {
    taken.add(record);
    rename(record, chat.name);
    if (chat.integrity) record.integrity = chat.integrity;
    record.source = source;
    delete record.deleted;
    delete record.imported;
  };
  const fresh = [];
  for (const chat of chats) {
    if (!chat.messages.length) continue;
    const blocks = chat.messages.map(renderMessage);
    const print = hash(blocks.join("\0"));
    let record = find(chat) || !chat.integrity && shelf.records.find((r) => !taken.has(r) && r.source === source && r.hash === print && !names.has(r.name));
    if (!record) {
      record = { id: chat.integrity && !shelf.get(chat.integrity) ? chat.integrity : uuid(), name: chat.name };
      shelf.records.push(record);
      fresh.push(record);
    }
    const oldName = record.name;
    touch(record, chat);
    if (chat.parent && !record.parent?.id) record.parent = { ...chat.parent };
    if (record.hash !== print || oldName !== chat.name || record.parent && !record.parent.id && shelf.resolveParent(record)) await shelf.place(record, blocks);
  }
  for (const chat of listed || []) {
    if (chats.some((c) => c.name === chat.name)) continue;
    const record = find(chat);
    if (!record) continue;
    const renamed = record.name !== chat.name;
    touch(record, chat);
    if (renamed) await shelf.place(record, await shelf.full(record));
  }
  if (listed) {
    for (const r of shelf.records) if (!taken.has(r) && r.source === source && !names.has(r.name)) r.deleted = true;
  }
  for (const record of shelf.records) if (record.continues === void 0 && record.messages > 1) record.continues = await shelf.findContinuation(record);
  shelf.records.sort((a, b) => String(a.started).localeCompare(String(b.started)) || a.id.localeCompare(b.id));
  await writeRegistry(draft, registry);
  await writeCard(draft, character, shelf);
  for (const chat of chats) {
    const old = draft.remote.oldFiles?.filter((f) => chat.integrity && f.endsWith(`-${chat.integrity.slice(0, 8)}.md`)) || [];
    for (const f of old) draft.writes.set(`chats/${f}`, null);
    if (old.length && draft.remote.oldFiles.includes("latest.md")) draft.writes.set("chats/latest.md", null);
  }
  return { character, added: fresh.length };
}
async function check(draft, card, listed, isSeen) {
  const entry = (await readRegistry(draft)).characters.find((c) => c.keys.includes(card.key));
  if (!entry) return { pending: listed, done: false };
  const records = await readIndex(draft, entry.id);
  const pending = [], names = new Set(listed.map((c) => c.name));
  let same = entry.name === card.name && !entry.removed;
  for (const chat of listed) {
    const record = records.find((r) => r.name === chat.name && (!chat.integrity || !r.integrity || r.integrity === chat.integrity));
    if (!record || record.deleted || !record.messages || record.imported || !isSeen(chat)) {
      const moved = !record && chat.integrity && records.some((r) => r.integrity === chat.integrity && !names.has(r.name));
      if (!moved || !isSeen(chat)) pending.push(chat);
      same = false;
    }
  }
  if (records.some((r) => r.source === card.source && !r.deleted && !names.has(r.name))) same = false;
  return { pending, done: same };
}
var MAX_BYTES = 5e6;
async function syncCards(repo, cards, { load, seen, force = false, progress = () => {
} }) {
  const commits = [];
  const busy = [];
  for (let i = 0; i < cards.length; i += 40) {
    const part = cards.slice(i, i + 40);
    let quiet;
    const message = await repo.commit(async (draft) => {
      quiet = [];
      const waiting = [];
      const known = (await readRegistry(draft)).characters.filter((c) => part.some((p) => c.keys.includes(p.card.key)));
      await draft.load(known.map((c) => `${dirOf(c.id)}/chats.json`));
      const names = [];
      for (const item of part) {
        const { pending, done } = await check(draft, item.card, item.listed, (chat) => !force && seen.has(item.card, chat));
        if (pending.length) {
          waiting.push({ ...item, pending });
          continue;
        }
        if (!done) {
          await syncCard(draft, item.card, [], item.listed, item.card.source);
          names.push(item.card.name);
        }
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
        for (const m of chat.messages) bytes += String(m.text ?? "").length + JSON.stringify(m.data || "").length;
      }
      progress(card, chats, left.length);
      const message = await repo.commit(async (draft) => {
        await syncCard(draft, card, chats, listed, card.source);
        return chats.length === 1 ? `Sync "${chats[0].name}" (${chats[0].messages.length} messages)` : `Sync ${chats.length} chats of "${card.name}"`;
      });
      if (message) commits.push(message);
      for (const chat of used) seen.add(card, chat);
    }
  }
  return commits;
}

// src/lumiverse.js
var TOKEN_KEY = "github_token";
var SETTINGS_PATH = "settings.json";
var SEEN_PATH = "seen.json";
var DEFAULTS = { repo: "", branch: "main", autoMinutes: 0.1667, includeData: true };
var users = /* @__PURE__ */ new Map();
var queue = Promise.resolve();
function cleanSettings(s = {}) {
  return {
    repo: cleanRepo(s.repo),
    branch: String(s.branch || "main").trim() || "main",
    autoMinutes: [0, 0.1667, 1, 5, 15, 30].includes(Number(s.autoMinutes)) ? Number(s.autoMinutes) : DEFAULTS.autoMinutes,
    includeData: s.includeData !== false
  };
}
async function loadSettings(userId) {
  try {
    return cleanSettings({ ...DEFAULTS, ...JSON.parse(await spindle.userStorage.read(SETTINGS_PATH, userId)) });
  } catch {
    return { ...DEFAULTS };
  }
}
async function hasToken(userId) {
  try {
    return await spindle.enclave.has(TOKEN_KEY, userId);
  } catch {
    return false;
  }
}
async function request(userId, url, method, body, accept = "application/vnd.github+json") {
  const token = await spindle.enclave.get(TOKEN_KEY, userId);
  if (!token) throw new Error("Add your GitHub token first.");
  return spindle.cors(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: accept, "User-Agent": "lumiverse-chat-sync", ...body ? { "Content-Type": "application/json" } : {} },
    body: body ? JSON.stringify(body) : void 0
  });
}
async function user(userId) {
  if (!users.has(userId)) {
    let seen = {};
    try {
      seen = JSON.parse(await spindle.userStorage.read(SEEN_PATH, userId));
    } catch {
    }
    if (!users.has(userId)) users.set(userId, {
      seen,
      timers: /* @__PURE__ */ new Map(),
      repo: new Repo({
        async graphql(query, variables) {
          const res = await request(userId, "https://api.github.com/graphql", "POST", { query, variables });
          let json = null;
          try {
            json = JSON.parse(res.body);
          } catch {
          }
          return { status: res.status, json };
        },
        async raw(url) {
          const res = await request(userId, url, "GET", void 0, "application/vnd.github.raw+json");
          return { status: res.status, text: res.body };
        }
      })
    });
  }
  return users.get(userId);
}
async function pages(list) {
  const all = [];
  for (; ; ) {
    const { data, total } = await list({ limit: 100, offset: all.length });
    all.push(...data);
    if (!data.length || all.length >= total) return all;
  }
}
var SKIP_EXTRA = /* @__PURE__ */ new Set(["reasoning", "reasoningBySwipe", "reasoningCarrier", "reasoningCarrierBySwipe"]);
function convert(m, includeData) {
  const data = {};
  if (includeData) {
    const extra = Object.fromEntries(Object.entries(m.extra || {}).filter(([k]) => !SKIP_EXTRA.has(k)));
    if (Object.keys(extra).length) data.extra = extra;
    if (m.metadata && Object.keys(m.metadata).length) data.metadata = m.metadata;
  }
  return {
    name: m.name || (m.is_user ? "User" : "Assistant"),
    role: m.role || (m.is_user ? "user" : "assistant"),
    date: isoDate(m.send_date || m.created_at),
    swipe: m.swipes?.length > 1 ? `swipe ${m.swipe_id + 1}/${m.swipes.length}` : "",
    text: m.content,
    data
  };
}
async function readCards(userId, characterId) {
  const chats = await pages((page) => spindle.chats.list({ ...page, ...characterId ? { characterId } : {}, userId }));
  const names = /* @__PURE__ */ new Map();
  try {
    const cards = characterId ? [await spindle.characters.get(characterId, userId)] : await pages((page) => spindle.characters.list({ ...page, userId }));
    for (const c of cards) if (c) names.set(c.id, c.name);
  } catch {
  }
  const ids = new Set([...names.keys(), ...chats.map((c) => c.character_id)].filter(Boolean));
  const items = [];
  for (const id of ids) {
    const own = chats.filter((c) => c.character_id === id);
    let name = names.get(id);
    if (!name) name = (await spindle.chat.getMessages(own[0].id)).find((m) => !m.is_user)?.name || "Unnamed card";
    items.push({
      card: { key: `lumiverse:${id}`, id, name, kind: "character", source: "lumiverse" },
      listed: own.map((c) => ({ name: c.name || c.id, integrity: c.id, chat: c, stamp: `${c.updated_at}|${c.name}` }))
    });
  }
  return items;
}
async function sync(userId, characterId, force) {
  const s = await loadSettings(userId);
  if (!s.repo) throw new Error("Set the repo first (owner/name).");
  const u = await user(userId);
  u.repo.configure(s.repo, s.branch);
  const items = await readCards(userId, characterId);
  const id = (chat) => `${s.repo}@${s.branch}|${s.includeData}|${chat.integrity}`;
  const commits = await syncCards(u.repo, items, {
    force,
    seen: { has: (_card, chat) => u.seen[id(chat)] === chat.stamp, add: (_card, chat) => {
      u.seen[id(chat)] = chat.stamp;
    } },
    async load(_card, { name, integrity, chat }) {
      const messages = (await spindle.chat.getMessages(chat.id)).sort((a, b) => (a.index_in_chat ?? 0) - (b.index_in_chat ?? 0));
      const parent = chat.metadata?.branched_from;
      return messages.length ? { name, integrity, parent: parent ? { appId: String(parent) } : void 0, messages: messages.map((m) => convert(m, s.includeData)) } : null;
    },
    progress: (card, _chats, left) => status(userId, true, `Syncing "${card.name}"\u2026${left ? ` ${left} more chats` : ""}`)
  });
  await spindle.userStorage.write(SEEN_PATH, JSON.stringify(u.seen), userId);
  if (!commits.length) return "Everything is up to date.";
  return commits.length === 1 ? commits[0] : `Done: ${commits.length} updates.`;
}
function status(userId, ok, text, reason) {
  spindle.sendToFrontend({ type: "chatsync:status", status: { ok, text, at: Date.now(), reason } }, userId);
}
function run(userId, characterId, reason, force = false) {
  queue = queue.then(async () => {
    try {
      const text = await sync(userId, characterId, force);
      status(userId, true, text, reason);
      spindle.log.info(`[chat-sync] ${text}`);
    } catch (err) {
      const text = err?.message || String(err);
      status(userId, false, text, reason);
      spindle.log.warn(`[chat-sync] ${text}`);
    }
  });
  return queue;
}
async function schedule(userId, characterId) {
  if (!userId) return;
  const s = await loadSettings(userId);
  if (!s.autoMinutes || !s.repo || !await hasToken(userId)) return;
  const { timers } = await user(userId);
  const key = characterId || "*", quiet = s.autoMinutes * 6e4, now = Date.now(), pending = timers.get(key), first = pending?.first ?? now;
  clearTimeout(pending?.id);
  timers.set(key, { first, id: setTimeout(() => {
    timers.delete(key);
    run(userId, characterId, "auto");
  }, Math.max(0, Math.min(quiet, first + Math.max(quiet * 2, 6e4) - now))) });
}
async function scheduleChat(userId, chatId) {
  if (!userId || !chatId) return;
  const chat = await spindle.chats.get(chatId, userId).catch(() => null);
  if (chat?.character_id) return schedule(userId, chat.character_id);
}
async function sendState(userId) {
  const ready = await hasToken(userId), s = await loadSettings(userId);
  spindle.sendToFrontend({ type: "chatsync:state", settings: s, hasToken: ready }, userId);
  const u = await user(userId);
  if (ready && s.repo && s.autoMinutes && !u.started) {
    u.started = true;
    run(userId, null, "auto");
  }
}
spindle.onFrontendMessage(async (payload, userId) => {
  if (!payload || typeof payload !== "object") return;
  try {
    if (payload.type === "chatsync:get_state") return await sendState(userId);
    if (payload.type === "chatsync:save") {
      await spindle.userStorage.write(SETTINGS_PATH, JSON.stringify(cleanSettings(payload.settings)), userId);
      if (typeof payload.token === "string" && payload.token.trim()) await spindle.enclave.put(TOKEN_KEY, payload.token.trim(), userId);
      status(userId, true, "Settings saved.");
      return await sendState(userId);
    }
    if (payload.type === "chatsync:push_now") {
      const chat = await spindle.chats.getActive(userId);
      if (!chat) throw new Error("Open a chat first.");
      return run(userId, chat.character_id, "manual", true);
    }
    if (payload.type === "chatsync:push_all") return run(userId, null, "manual", true);
  } catch (err) {
    status(userId, false, err?.message || String(err));
  }
});
for (const event of ["MESSAGE_SENT", "MESSAGE_EDITED", "MESSAGE_SWIPED", "SWIPE_EDITED", "MESSAGE_DELETED", "CHAT_CHANGED", "CHAT_SWITCHED", "GENERATION_ENDED"]) {
  spindle.on(event, (payload, userId) => scheduleChat(userId, payload?.chatId || payload?.chat?.id));
}
spindle.on("CHAT_FORKED", (payload, userId) => scheduleChat(userId, payload?.forkedChatId));
spindle.on("CHAT_CREATED", (payload, userId) => scheduleChat(userId, payload?.id));
for (const event of ["CHAT_DELETED", "CHARACTER_CREATED", "CHARACTER_EDITED", "CHARACTER_DELETED", "CHARACTER_DUPLICATED", "CHARACTER_LIBRARY_CHANGED"]) {
  try {
    spindle.on(event, (_payload, userId) => schedule(userId, null));
  } catch {
  }
}
spindle.log.info("Chat Sync to GitHub ready.");
