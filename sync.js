// Cloud sync: Google sign-in + Firestore. The app (app.js) keeps working from localStorage;
// this module mirrors every change to the signed-in account and brings it back on a fresh device.
//
// Layout in Firestore, one small document per month so a save rewrites little:
//   users/{uid}/chunks/meta        -> { json }  opening balances, digits, categories
//   users/{uid}/chunks/m-YYYY-MM   -> { json }  that month's pound and dollar entries
// Each document holds its content as one JSON string, so comparing local and cloud is a string compare.

const app = window.MoneyApp;
const V = '12.4.0';
const CDN = `https://www.gstatic.com/firebasejs/${V}`;
const LINK_KEY = app.KEY + ':sync-uid'; // which account this device's data already belongs to
const DIRTY_KEY = app.KEY + ':dirty';   // set by app.js on every save, cleared once the cloud has it

// ---------- pure helpers ----------
function toChunks(d) {
  const out = { meta: { openingEgp: d.openingEgp, openingUsd: d.openingUsd, digits: d.digits, categories: d.categories } };
  const month = (date) => (out['m-' + date.slice(0, 7)] ??= { tx: [], usd: [] });
  for (const t of d.tx) month(t.date).tx.push(t);
  for (const u of d.usd) month(u.date).usd.push(u);
  const strings = {};
  for (const k of Object.keys(out)) strings[k] = JSON.stringify(out[k]);
  return strings;
}
function fromChunks(strings) {
  const d = { tx: [], usd: [] };
  for (const k of Object.keys(strings).sort()) {
    let c; try { c = JSON.parse(strings[k]); } catch (e) { continue; }
    if (k === 'meta') Object.assign(d, c);
    else { d.tx.push(...(c.tx || [])); d.usd.push(...(c.usd || [])); }
  }
  return app.normalize(d);
}
const hasData = (d) => !!(d.tx.length || d.usd.length || d.categories.expense.length || d.categories.income.length || d.openingEgp || d.openingUsd);
// First sign-in on a device that already has entries: keep everything from both sides.
function merge(cloud, local) {
  const union = (a, b) => { const ids = new Set(a.map((x) => x.id)); return a.concat(b.filter((x) => !ids.has(x.id))); };
  return {
    ...cloud,
    openingEgp: cloud.openingEgp || local.openingEgp,
    openingUsd: cloud.openingUsd || local.openingUsd,
    categories: { expense: union(cloud.categories.expense, local.categories.expense), income: union(cloud.categories.income, local.categories.income) },
    tx: union(cloud.tx, local.tx),
    usd: union(cloud.usd, local.usd),
  };
}
const same = (a, b) => { const ka = Object.keys(a); return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]); };
window.MoneySync = { toChunks, fromChunks, merge, hasData, same }; // exposed for testing

const ls = { get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} }, del: (k) => { try { localStorage.removeItem(k); } catch (e) {} } };

async function start() {
  let cfg;
  try { cfg = (await import('./firebase-config.js?v=10')).firebaseConfig; } catch (e) { cfg = null; }
  if (!cfg || !cfg.apiKey || !cfg.projectId) { app.setSync({ state: 'unset' }); return; }

  let fbApp, fbAuth, fs;
  try {
    [fbApp, fbAuth, fs] = await Promise.all([import(`${CDN}/firebase-app.js`), import(`${CDN}/firebase-auth.js`), import(`${CDN}/firebase-firestore.js`)]);
  } catch (e) { app.setSync({ state: 'error' }); return; }

  const fb = fbApp.initializeApp(cfg);
  const auth = fbAuth.getAuth(fb);
  let db;
  try { db = fs.initializeFirestore(fb, { localCache: fs.persistentLocalCache({ tabManager: fs.persistentMultipleTabManager() }) }); }
  catch (e) { db = fs.getFirestore(fb); } // no IndexedDB (private mode): still syncs, just without the offline queue

  let user = null;
  let col = null;       // this account's chunks collection
  let remote = {};      // what we believe the cloud holds: { chunkId: jsonString }
  let unsub = null;
  let inFlight = 0;     // writes sent and not yet confirmed by the server
  let pushSeq = 0;
  let first = true;     // first snapshot after the listener starts

  const status = () => app.setSync(user ? { state: 'in', email: user.email, pending: inFlight > 0 || ls.get(DIRTY_KEY) === '1' } : { state: 'out' });
  const read = (snap) => { const out = {}; snap.forEach((d) => { const j = d.data().json; if (typeof j === 'string') out[d.id] = j; }); return out; };

  // Send whatever differs between this device and the cloud.
  function push() {
    if (!col) return;
    const local = toChunks(app.get());
    const batch = fs.writeBatch(db);
    let n = 0;
    for (const k of Object.keys(local)) if (local[k] !== remote[k]) { batch.set(fs.doc(col, k), { json: local[k] }); n++; }
    for (const k of Object.keys(remote)) if (!(k in local)) { batch.delete(fs.doc(col, k)); n++; }
    if (!n) { ls.del(DIRTY_KEY); status(); return; }
    remote = { ...local };
    const seq = ++pushSeq;
    inFlight++; status();
    batch.commit()
      .then(() => { if (seq === pushSeq) ls.del(DIRTY_KEY); })
      .catch(() => app.toast('الحفظ على الحساب فشل. هيتجرب تاني لما تفتح التطبيق.'))
      .finally(() => { inFlight--; status(); });
  }

  function listen() {
    first = true;
    unsub = fs.onSnapshot(col, { includeMetadataChanges: true }, (snap) => {
      const cloud = read(snap);
      const wasFirst = first; first = false;
      // An empty answer never wipes this device: either the cache is cold or the cloud is empty, so upload.
      if (!Object.keys(cloud).length) { if (!snap.metadata.fromCache) { remote = {}; push(); } return; }
      remote = cloud;
      const local = toChunks(app.get());
      if (same(local, cloud)) { if (!snap.metadata.fromCache && !snap.metadata.hasPendingWrites && inFlight === 0) ls.del(DIRTY_KEY); status(); return; }
      // Changes made here that never reached the cloud (app was closed offline) win over the cloud copy.
      if (wasFirst && ls.get(DIRTY_KEY) === '1' && inFlight === 0) { push(); return; }
      if (snap.metadata.hasPendingWrites || inFlight > 0) return; // our own writes still on their way
      app.replace(fromChunks(cloud));
      status();
    }, () => app.toast('الاتصال بالحساب اتقطع. افتح التطبيق تاني.'));
  }

  // First time this device meets this account: download, merge, then start mirroring.
  async function link() {
    let snap;
    try { snap = await fs.getDocsFromServer(col); }
    catch (e) {
      app.toast('محتاج نت عشان أجيب بياناتك من الحساب.');
      window.addEventListener('online', () => { if (user && ls.get(LINK_KEY) !== user.uid) link(); }, { once: true });
      return;
    }
    remote = read(snap);
    const cloud = fromChunks(remote);
    const local = app.get();
    const hadCloud = hasData(cloud);
    if (hadCloud) app.replace(hasData(local) ? merge(cloud, local) : cloud);
    ls.set(LINK_KEY, user.uid);
    push();
    listen();
    app.toast(hadCloud ? 'بياناتك رجعت من الحساب' : 'بياناتك بقت محفوظة على حسابك');
  }

  fbAuth.onAuthStateChanged(auth, (u) => {
    if (unsub) { unsub(); unsub = null; }
    user = u; remote = {}; inFlight = 0;
    col = u ? fs.collection(db, 'users', u.uid, 'chunks') : null;
    status();
    if (!u) return;
    if (ls.get(LINK_KEY) === u.uid) listen(); else link();
  });

  app.onSave = () => { if (col && ls.get(LINK_KEY) === user.uid) push(); else status(); };
  app.signIn = () => fbAuth.signInWithPopup(auth, new fbAuth.GoogleAuthProvider()).catch((e) => {
    if (e && (e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request')) return;
    app.toast('تسجيل الدخول ما كملش. جرّب تاني.');
  });
  // Signing out leaves the data on this device; it just stops mirroring.
  app.signOut = () => { ls.del(LINK_KEY); fbAuth.signOut(auth); };
}

start();
