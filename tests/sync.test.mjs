// Scenario tests for cloud sync. Run: node --test tests/
// The real sync-core.js and the real normalize() from app.js run against a fake cloud (fake-cloud.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createEngine, toChunks, fromChunks, merge, hasData } from '../sync-core.js';
import { Server, Client } from './fake-cloud.mjs';

// Pull blank() and normalize() out of app.js so the tests use the app's own rules.
const src = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const slice = src.slice(src.indexOf('  const uid = '), src.indexOf('  let storageOk'));
const { blank, normalize } = new Function(`${slice}; return { blank, normalize };`)();

const KEY = 'money-tracker:data:v1';
const DIRTY = KEY + ':dirty';
const UID = 'user-1';
const settle = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 2)); };

let seq = 0;
const tx = (date, amount = 10, type = 'expense', extra = {}) => ({ id: 't' + (++seq), type, amount, catId: 'c1', date, note: '', ...extra });
const usd = (date, amount = 5, kind = 'add') => ({ id: 'u' + (++seq), kind, amount, date, note: '' });

function device(server, opts) {
  const store = new Map();
  const client = new Client(server, opts);
  const dev = { store, client, toasts: [], status: null, user: null, data: blank(), onlineCbs: [] };
  const ls = { get: (k) => (store.has(k) ? store.get(k) : null), set: (k, v) => store.set(k, v), del: (k) => store.delete(k) };
  dev.boot = () => {
    dev.data = store.has(KEY) ? normalize(JSON.parse(store.get(KEY))) : blank();
    dev.onlineCbs = [];
    dev.app = {
      KEY, normalize, get: () => dev.data, onSave: null,
      toast: (m) => dev.toasts.push(m),
      setSync: (s) => { dev.status = s; },
      replace: (raw) => { dev.data = normalize(raw); store.set(KEY, JSON.stringify(dev.data)); },
    };
    createEngine({
      app: dev.app, ls, fs: client.fs, db: client,
      auth: {
        onChange: (cb) => { dev.authCb = cb; setTimeout(() => cb(dev.user), 0); },
        signIn: () => {}, signOut: () => { dev.user = null; dev.authCb(null); },
      },
      onOnline: (cb) => dev.onlineCbs.push(cb),
    });
  };
  // What app.js save() does.
  dev.save = (change) => { change(dev.data); store.set(KEY, JSON.stringify(dev.data)); store.set(DIRTY, '1'); if (dev.app.onSave) dev.app.onSave(); };
  dev.signIn = (uid = UID) => { dev.user = { uid, email: uid + '@example.com' }; dev.authCb(dev.user); };
  dev.signOut = () => dev.app.signOut();
  dev.reload = () => { client.restart(); dev.boot(); };
  dev.wipe = () => { store.clear(); client.wipe(); dev.user = null; dev.boot(); };
  dev.online = (on) => { client.setOnline(on); if (on) dev.onlineCbs.splice(0).forEach((cb) => cb()); };
  dev.boot();
  return dev;
}

function cloud(server, uid = UID) {
  const prefix = `users/${uid}/chunks/`;
  const strings = {};
  for (const [p, d] of server.docs) if (p.startsWith(prefix)) strings[p.slice(prefix.length)] = d.json;
  return strings;
}
const cloudData = (server, uid) => fromChunks(cloud(server, uid), normalize);
const ids = (d) => [...d.tx.map((t) => t.id), ...d.usd.map((u) => u.id)].sort();
const equal = (a, b, msg) => assert.deepEqual(toChunks(a), toChunks(b), msg);

function seedLocal(dev) {
  dev.save((d) => {
    d.openingEgp = 5000; d.openingUsd = 100;
    d.categories.expense.push({ id: 'c1', name: 'أكل', color: 0 });
    d.categories.income.push({ id: 'i1', name: 'مرتب', color: 1 });
    d.tx.push(tx('2026-10-03', 120), tx('2026-11-01', 9000, 'income', { catId: 'i1' }), tx('2026-11-15', 300), tx('2026-12-02', 45.5));
    d.usd.push(usd('2026-11-20', 50), usd('2026-12-01', 20, 'withdraw'));
  });
}
async function linkedDevice(server, opts) {
  const dev = device(server, opts);
  await settle();
  seedLocal(dev);
  dev.signIn();
  await settle();
  return dev;
}

// ---------- pure helpers ----------
test('chunks: split by month and rebuild without losing anything', () => {
  const d = blank();
  d.openingEgp = 1; d.digits = 'arabic';
  d.categories.expense.push({ id: 'c1', name: 'أكل', color: 2 });
  d.tx.push(tx('2025-01-31'), tx('2025-02-01'), tx('2026-12-31', 99.99, 'income'));
  d.usd.push(usd('2025-02-10'), { id: 'ux', kind: 'convert', amount: 10, date: '2026-12-31', note: 'n', rate: 50.5, txId: 'tz' });
  const c = toChunks(d);
  assert.deepEqual(Object.keys(c).sort(), ['m-2025-01', 'm-2025-02', 'm-2026-12', 'meta']);
  equal(fromChunks(c, normalize), d);
  assert.equal(fromChunks(c, normalize).digits, 'arabic');
});

test('chunks: a broken document is skipped, the rest still loads', () => {
  const d = blank(); d.tx.push(tx('2026-01-01'), tx('2026-02-01'));
  const c = toChunks(d); c['m-2026-01'] = '{broken';
  assert.equal(fromChunks(c, normalize).tx.length, 1);
});

test('merge: keeps both sides, no duplicates', () => {
  const a = blank(); const b = blank();
  const shared = tx('2026-01-01');
  a.tx.push(shared, tx('2026-01-02')); b.tx.push({ ...shared }, tx('2026-01-03'));
  a.categories.expense.push({ id: 'c1', name: 'x', color: 0 }); b.categories.expense.push({ id: 'c1', name: 'x', color: 0 }, { id: 'c2', name: 'y', color: 1 });
  b.openingEgp = 700;
  const m = merge(a, b);
  assert.equal(m.tx.length, 3); assert.equal(m.categories.expense.length, 2); assert.equal(m.openingEgp, 700);
  assert.equal(hasData(blank()), false); assert.equal(hasData(m), true);
});

// ---------- the reason this exists ----------
test('first sign-in uploads what is on the device', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  equal(cloudData(server), dev.data);
  assert.equal(dev.status.state, 'in'); assert.equal(dev.status.pending, false);
  assert.equal(dev.store.has(DIRTY), false);
});

test('history wiped: signing in again brings everything back, cloud untouched', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  const before = structuredClone(dev.data); const cloudBefore = cloud(server);
  dev.wipe(); await settle();
  assert.equal(hasData(dev.data), false, 'device is empty after the wipe');
  assert.deepEqual(cloud(server), cloudBefore, 'an empty device must not erase the cloud');
  dev.signIn(); await settle();
  equal(dev.data, before);
  assert.deepEqual(cloud(server), cloudBefore);
  assert.ok(dev.toasts.includes('بياناتك رجعت من الحساب'));
  equal(normalize(JSON.parse(dev.store.get(KEY))), before, 'restored data is written to the device');
});

test('wiped, then entries added before signing in: old and new are both kept', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  const oldIds = ids(dev.data);
  dev.wipe(); await settle();
  dev.save((d) => { d.tx.push(tx('2026-12-04', 77)); });
  const newId = dev.data.tx[0].id;
  dev.signIn(); await settle();
  assert.deepEqual(ids(dev.data), [...oldIds, newId].sort());
  equal(cloudData(server), dev.data);
});

test('a brand-new phone gets the data', async () => {
  const server = new Server();
  const a = await linkedDevice(server);
  const b = device(server); await settle();
  b.signIn(); await settle();
  equal(b.data, a.data);
});

// ---------- everyday saving ----------
test('add, edit and delete all reach the cloud', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  dev.save((d) => { d.tx.push(tx('2026-12-04', 60)); }); await settle();
  equal(cloudData(server), dev.data);
  dev.save((d) => { d.tx[0].amount = 999; d.tx[0].note = 'اتعدل'; }); await settle();
  equal(cloudData(server), dev.data);
  dev.save((d) => { d.tx.splice(1, 1); d.usd.pop(); }); await settle();
  equal(cloudData(server), dev.data);
  dev.save((d) => { d.categories.expense.push({ id: 'c9', name: 'مواصلات', color: 3 }); d.openingEgp = 1; d.digits = 'arabic'; }); await settle();
  equal(cloudData(server), dev.data);
  assert.equal(dev.status.pending, false);
});

test('a save rewrites only the month that changed', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  server.writeLog.length = 0;
  dev.save((d) => { d.tx.push(tx('2026-12-04', 60)); }); await settle();
  assert.deepEqual(server.writeLog, ['m-2026-12']);
});

test('deleting the last entry of a month removes that month from the cloud', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  dev.save((d) => { d.tx = d.tx.filter((t) => !t.date.startsWith('2026-10')); }); await settle();
  assert.equal('m-2026-10' in cloud(server), false);
  equal(cloudData(server), dev.data);
});

test('moving an entry to another month updates both months', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  dev.save((d) => { d.tx.find((t) => t.date === '2026-11-15').date = '2027-01-02'; }); await settle();
  equal(cloudData(server), dev.data);
  assert.ok('m-2027-01' in cloud(server));
});

test('a dollar conversion (two linked entries) syncs as a pair', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  dev.save((d) => {
    d.usd.push({ id: 'cv1', kind: 'convert', amount: 10, date: '2026-12-04', note: '', rate: 50, txId: 'cvt1' });
    d.tx.push({ id: 'cvt1', type: 'income', amount: 500, catId: 'usd-convert', date: '2026-12-04', note: '', usdId: 'cv1' });
  }); await settle();
  const c = cloudData(server);
  assert.equal(c.tx.find((t) => t.id === 'cvt1').usdId, 'cv1');
  assert.equal(c.usd.find((u) => u.id === 'cv1').rate, 50);
});

test('many quick saves end with cloud equal to device', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  for (let i = 0; i < 25; i++) dev.save((d) => { d.tx.push(tx('2026-12-0' + (1 + (i % 9)), i + 1)); });
  assert.equal(dev.status.pending, true);
  await settle(120);
  equal(cloudData(server), dev.data);
  assert.equal(dev.status.pending, false); assert.equal(dev.store.has(DIRTY), false);
});

test('reopening the app changes nothing and writes nothing', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  const before = structuredClone(dev.data); const ops = server.writeOps;
  dev.reload(); await settle();
  equal(dev.data, before); assert.equal(server.writeOps, ops);
  assert.equal(dev.status.state, 'in'); assert.equal(dev.status.pending, false);
});

// ---------- no network ----------
test('offline saves wait, then upload when the network returns', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  dev.online(false);
  dev.save((d) => { d.tx.push(tx('2026-12-04', 60)); });
  dev.save((d) => { d.tx.push(tx('2026-12-05', 61)); });
  await settle();
  assert.equal(dev.status.pending, true);
  assert.notDeepEqual(toChunks(cloudData(server)), toChunks(dev.data));
  const local = structuredClone(dev.data);
  dev.online(true); await settle();
  equal(dev.data, local, 'coming online must not undo offline work');
  equal(cloudData(server), dev.data);
  assert.equal(dev.status.pending, false);
});

test('offline save, app closed, reopened online: nothing lost', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  dev.online(false);
  dev.save((d) => { d.tx.push(tx('2026-12-04', 60)); });
  await settle();
  const local = structuredClone(dev.data);
  dev.client.online = true; // network is back while the app is closed
  dev.reload(); await settle();
  equal(dev.data, local); equal(cloudData(server), local);
  assert.equal(dev.store.has(DIRTY), false);
});

test('same, when the browser kept no offline queue (private mode)', async () => {
  const server = new Server();
  const dev = await linkedDevice(server, { persist: false });
  dev.online(false);
  dev.save((d) => { d.tx.push(tx('2026-12-04', 60)); d.tx.shift(); });
  await settle();
  const local = structuredClone(dev.data);
  dev.client.online = true;
  dev.reload(); await settle();
  equal(dev.data, local, 'the unsent change wins over the older cloud copy');
  equal(cloudData(server), local);
});

test('app opened offline with data: stays intact and usable', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  const before = structuredClone(dev.data);
  dev.client.online = false;
  dev.reload(); await settle();
  equal(dev.data, before);
  dev.save((d) => { d.tx.push(tx('2026-12-04', 60)); }); await settle();
  const local = structuredClone(dev.data);
  dev.online(true); await settle();
  equal(dev.data, local); equal(cloudData(server), local);
});

test('offline with a cold cache never empties the device', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  const before = structuredClone(dev.data);
  dev.client.online = false; dev.client.cache = new Map(); dev.client.queue = [];
  dev.reload(); await settle();
  equal(dev.data, before);
  dev.online(true); await settle();
  equal(dev.data, before); equal(cloudData(server), before);
});

test('first sign-in while offline waits, then links when online', async () => {
  const server = new Server();
  const a = await linkedDevice(server);
  const b = device(server); await settle();
  b.save((d) => { d.tx.push(tx('2026-12-04', 5)); });
  b.client.online = false;
  b.signIn(); await settle();
  assert.equal(b.data.tx.length, 1);
  assert.ok(b.toasts.includes('محتاج نت عشان أجيب بياناتك من الحساب.'));
  equal(cloudData(server), a.data, 'nothing uploaded before the download');
  b.online(true); await settle();
  assert.equal(b.data.tx.length, a.data.tx.length);
  equal(cloudData(server), b.data);
  assert.equal(ids(b.data).length, ids(a.data).length);
});

// ---------- two devices ----------
test('two devices see each other', async () => {
  const server = new Server();
  const a = await linkedDevice(server);
  const b = device(server); await settle(); b.signIn(); await settle();
  a.save((d) => { d.tx.push(tx('2026-12-04', 60)); }); await settle();
  equal(b.data, a.data);
  b.save((d) => { d.tx[0].amount = 1; d.usd.push(usd('2027-03-01')); }); await settle();
  equal(a.data, b.data); equal(cloudData(server), a.data);
  a.save((d) => { d.tx = d.tx.filter((t) => !t.date.startsWith('2026-10')); }); await settle();
  equal(b.data, a.data);
  assert.equal(b.store.has(DIRTY), false, 'receiving data does not mark the device as unsynced');
});

test('two devices saving different months at the same moment keep both', async () => {
  const server = new Server();
  const a = await linkedDevice(server);
  const b = device(server); await settle(); b.signIn(); await settle();
  a.save((d) => { d.tx.push(tx('2026-10-10', 1)); });
  b.save((d) => { d.tx.push(tx('2026-12-10', 2)); });
  await settle(80);
  equal(a.data, b.data); equal(cloudData(server), a.data);
  assert.equal(a.data.tx.filter((t) => t.amount === 1 || t.amount === 2).length, 2);
});

test('one device offline in another month: both sets of changes survive', async () => {
  const server = new Server();
  const a = await linkedDevice(server);
  const b = device(server); await settle(); b.signIn(); await settle();
  b.online(false);
  b.save((d) => { d.tx.push(tx('2026-10-20', 11)); });
  a.save((d) => { d.tx.push(tx('2026-12-20', 22)); });
  await settle();
  b.online(true); await settle(80);
  equal(a.data, b.data);
  assert.ok(a.data.tx.some((t) => t.amount === 11) && a.data.tx.some((t) => t.amount === 22));
});

test('saving while another device\'s change is still arriving does not undo that change', async () => {
  const server = new Server();
  const a = await linkedDevice(server);
  const b = device(server); await settle(); b.signIn(); await settle();
  a.online(false);
  a.save((d) => { d.tx.push(tx('2026-12-20', 22)); });
  b.save((d) => { d.tx.push(tx('2026-10-20', 11)); });
  await settle();
  a.client.flushing = true;        // hold A's upload so its write is still on the way
  a.online(true); await settle(5); // A now knows about B's October change but has not applied it yet
  a.save((d) => { d.tx.push(tx('2026-12-21', 33)); });
  a.client.flushing = false; a.client.flush();
  await settle(80);
  equal(a.data, b.data); equal(cloudData(server), a.data);
  for (const amount of [11, 22, 33]) assert.ok(a.data.tx.some((t) => t.amount === amount), `entry ${amount} survived`);
});

// ---------- accounts ----------
test('sign out keeps the data on the device; signing back in makes no duplicates', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  const before = structuredClone(dev.data);
  dev.signOut(); await settle();
  assert.equal(dev.status.state, 'out'); equal(dev.data, before);
  dev.save((d) => { d.tx.push(tx('2026-12-04', 60)); }); await settle();
  assert.equal(cloudData(server).tx.length, before.tx.length, 'signed out: nothing is uploaded');
  dev.signIn(); await settle();
  assert.equal(dev.data.tx.length, before.tx.length + 1);
  equal(cloudData(server), dev.data);
});

test('each account has its own data', async () => {
  const server = new Server();
  const a = await linkedDevice(server);
  const other = device(server); await settle();
  other.signIn('user-2'); await settle();
  assert.equal(hasData(other.data), false);
  other.save((d) => { d.tx.push(tx('2026-12-04', 3)); }); await settle();
  assert.equal(cloudData(server, 'user-2').tx.length, 1);
  equal(cloudData(server, UID), a.data);
});

test('not signed in: the app works and nothing leaves the device', async () => {
  const server = new Server();
  const dev = device(server); await settle();
  assert.equal(dev.status.state, 'out');
  seedLocal(dev); await settle();
  assert.equal(server.docs.size, 0);
});

// ---------- things going wrong ----------
test('cloud copy deleted by hand: the device uploads it again', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  const before = structuredClone(dev.data);
  server.docs.clear();
  dev.reload(); await settle();
  equal(dev.data, before); equal(cloudData(server), before);
});

test('cloud refuses a write: device keeps its data and says so', async () => {
  const server = new Server();
  const dev = await linkedDevice(server);
  server.rejectWrites = true;
  dev.save((d) => { d.tx.push(tx('2026-12-04', 60)); });
  const local = structuredClone(dev.data);
  await settle();
  assert.ok(dev.toasts.some((t) => t.startsWith('الحفظ على الحساب فشل')));
  assert.equal(dev.status.pending, true);
  assert.equal(dev.data.tx.length, local.tx.length);
  server.rejectWrites = false;
  dev.reload(); await settle();
  equal(dev.data, local, 'the change is still on the device after reopening');
  equal(cloudData(server), local, 'and it is uploaded on the next start');
});

test('five years of data round-trips and stays under the document size limit', async () => {
  const server = new Server();
  const dev = device(server); await settle();
  dev.save((d) => {
    d.categories.expense.push({ id: 'c1', name: 'أكل', color: 0 });
    for (let y = 2026; y < 2031; y++) for (let m = 1; m <= 12; m++) for (let day = 1; day <= 28; day++) for (let k = 0; k < 10; k++) {
      d.tx.push(tx(`${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`, k + 1, 'expense', { note: 'ملاحظة طويلة شوية عن المصروف ده' }));
    }
  });
  dev.signIn(); await settle(200);
  assert.equal(dev.data.tx.length, 16800);
  equal(cloudData(server), dev.data);
  const biggest = Math.max(...Object.values(cloud(server)).map((s) => Buffer.byteLength(s)));
  assert.ok(biggest < 1048576 / 4, `largest month is ${biggest} bytes`);
  assert.ok(Object.keys(cloud(server)).length <= 500, 'fits in one batch');
});
