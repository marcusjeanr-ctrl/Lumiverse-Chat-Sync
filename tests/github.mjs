// A stand-in for GitHub: answers the exact queries Chat Sync sends.
export class FakeGitHub {
  constructor(files = {}) { this.files = new Map(Object.entries(files)); this.commits = []; this.n = 1; this.limit = 512_000; this.interrupt = null; }
  get oid() { return `c${this.n}`; }
  graphql = async (query, v) => {
    if (query.startsWith('mutation')) {
      const { expectedHeadOid, fileChanges, message } = v.input;
      if (this.interrupt) { const f = this.interrupt; this.interrupt = null; f(this); }
      if (expectedHeadOid !== this.oid) return { status: 200, json: { data: null, errors: [{ type: 'STALE_DATA', message: 'Expected branch to point to "x" but it did not.' }] } };
      for (const f of fileChanges.additions) this.files.set(f.path, Buffer.from(f.contents, 'base64').toString());
      for (const f of fileChanges.deletions) { if (!this.files.delete(f.path)) throw new Error('deleted a missing file ' + f.path); }
      this.n++; this.commits.push({ message: message.headline, paths: [...fileChanges.additions, ...fileChanges.deletions].map(f => f.path) });
      return { status: 200, json: { data: { createCommitOnBranch: { commit: { oid: this.oid } } } } };
    }
    const repository = { ref: { target: { oid: this.oid } } };
    if (v.ref) { const old = [...this.files.keys()].filter(p => /^chats\/[^/]+$/.test(p)); repository.object = old.length ? { entries: old.map(p => ({ name: p.slice(6), type: 'blob' })) } : null; }
    for (const [, f, expr] of query.matchAll(/(f\d+): object\(expression: ("[^"]*")\)/g)) {
      const [oid, path] = JSON.parse(expr).split(/:(.*)/s);
      if (oid !== this.oid) throw new Error('read at an old commit');
      const text = this.files.get(path);
      repository[f] = text == null ? null : { oid: path + this.n, text: text.slice(0, this.limit), isTruncated: text.length > this.limit };
    }
    return { status: 200, json: { data: { repository } } };
  };
  raw = async url => { const text = this.files.get(decodeURIComponent(new URL(url).pathname.split('/contents/')[1])); return { status: text == null ? 404 : 200, text }; };
}
