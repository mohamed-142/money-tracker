// A small in-memory stand-in for Firestore, enough for sync-core.js:
// one Server (the cloud) and any number of Clients (devices), each with its own
// offline cache, queue of unsent writes, and online/offline switch.

const tick = (fn, ms = 0) => setTimeout(fn, ms);

export class Server {
  docs = new Map();      // 'users/uid/chunks/id' -> data
  clients = new Set();
  writeOps = 0;          // how many document writes/deletes reached the cloud
  writeLog = [];         // ids of documents written, in order
  rejectWrites = false;
}

export class Client {
  constructor(server, { persist = true } = {}) {
    this.server = server; this.persist = persist;
    this.online = true;
    this.cache = new Map();   // last copy of the cloud this device saw
    this.queue = [];          // batches not yet confirmed by the cloud
    this.listeners = new Set();
    this.flushing = false;
    server.clients.add(this);
    const self = this;
    this.fs = {
      collection: (db, ...segs) => ({ path: segs.join('/') }),
      doc: (col, id) => ({ path: col.path + '/' + id, id }),
      writeBatch: () => {
        const ops = [];
        return {
          set: (ref, data) => ops.push({ path: ref.path, data }),
          delete: (ref) => ops.push({ path: ref.path, data: null }),
          commit: () => new Promise((resolve, reject) => {
            self.queue.push({ ops, resolve, reject });
            tick(() => self.fire());
            tick(() => self.flush(), 1);
          }),
        };
      },
      onSnapshot: (col, opts, cb) => {
        const l = { col, cb };
        self.listeners.add(l);
        tick(() => {
          if (!self.listeners.has(l)) return;
          const hasLocal = [...self.cache.keys()].some((p) => p.startsWith(col.path + '/')) || self.queue.length;
          if (!self.online || hasLocal) self.fireOne(l, true);
          if (self.online) tick(() => { if (self.listeners.has(l)) { self.pull(); self.fireOne(l, false); } }, 1);
        });
        return () => self.listeners.delete(l);
      },
      getDocsFromServer: (col) => new Promise((resolve, reject) => tick(() => {
        if (!self.online) { reject(new Error('unavailable')); return; }
        self.pull();
        resolve(self.snap(col, false, true));
      }, 1)),
    };
  }

  pull() { this.cache = new Map(this.server.docs); }
  view() {
    const v = new Map(this.cache);
    for (const b of this.queue) for (const op of b.ops) { if (op.data === null) v.delete(op.path); else v.set(op.path, op.data); }
    return v;
  }
  snap(col, fromCache, serverOnly = false) {
    const v = serverOnly ? this.server.docs : this.view();
    const docs = [...v].filter(([p]) => p.startsWith(col.path + '/')).map(([p, data]) => ({ id: p.slice(col.path.length + 1), data: () => data }));
    return { empty: !docs.length, forEach: (f) => docs.forEach(f), metadata: { fromCache, hasPendingWrites: !serverOnly && this.queue.length > 0 } };
  }
  fireOne(l, fromCache) { l.cb(this.snap(l.col, fromCache)); }
  fire() { for (const l of [...this.listeners]) this.fireOne(l, !this.online); }

  flush() {
    if (!this.online || this.flushing || !this.queue.length) return;
    this.flushing = true;
    const b = this.queue[0];
    tick(() => {
      this.flushing = false;
      if (!this.online || this.queue[0] !== b) return;
      this.queue.shift();
      if (this.server.rejectWrites) { b.reject(new Error('permission-denied')); this.pull(); tick(() => this.fire()); this.flush(); return; }
      for (const op of b.ops) {
        if (op.data === null) this.server.docs.delete(op.path); else this.server.docs.set(op.path, op.data);
        this.server.writeOps++; this.server.writeLog.push(op.path.split('/').pop());
      }
      b.resolve();
      for (const c of this.server.clients) if (c.online) { c.pull(); tick(() => c.fire()); }
      this.flush();
    }, 1);
  }

  setOnline(on) {
    this.online = on;
    if (on) { this.pull(); tick(() => this.fire()); this.flush(); }
  }
  // Page closed and opened again.
  restart() {
    this.listeners.clear();
    if (!this.persist) { this.queue = []; this.cache = new Map(); }
    this.flush();
  }
  // Browser history / site data cleared.
  wipe() { this.listeners.clear(); this.queue = []; this.cache = new Map(); }
}
