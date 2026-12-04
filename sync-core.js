// Cloud sync logic, kept free of Firebase imports and of the page so tests can run it against a fake cloud
// (see tests/sync.test.mjs). sync.js loads the real Firebase SDK and hands it in.
//
// Layout in Firestore, one small document per month so a save rewrites little:
//   users/{uid}/chunks/meta        -> { json }  opening balances, digits, categories
//   users/{uid}/chunks/m-YYYY-MM   -> { json }  that month's pound and dollar entries
// Each document holds its content as one JSON string, so comparing local and cloud is a string compare.

export function toChunks(d) {
  const out = { meta: { openingEgp: d.openingEgp, openingUsd: d.openingUsd, digits: d.digits, categories: d.categories } };
  const month = (date) => (out['m-' + date.slice(0, 7)] ??= { tx: [], usd: [] });
  for (const t of d.tx) month(t.date).tx.push(t);
  for (const u of d.usd) month(u.date).usd.push(u);
  const strings = {};
  for (const k of Object.keys(out)) strings[k] = JSON.stringify(out[k]);
  return strings;
}
export function fromChunks(strings, normalize) {
  const d = { tx: [], usd: [] };
  for (const k of Object.keys(strings).sort()) {
    let c; try { c = JSON.parse(strings[k]); } catch (e) { continue; }
    if (k === 'meta') Object.assign(d, c);
    else { d.tx.push(...(c.tx || [])); d.usd.push(...(c.usd || [])); }
  }
  return normalize(d);
}
export const hasData = (d) => !!(d.tx.length || d.usd.length || d.categories.expense.length || d.categories.income.length || d.openingEgp || d.openingUsd);
// First sign-in on a device that already has entries: keep everything from both sides.
export function merge(cloud, local) {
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
export const same = (a, b) => { const ka = Object.keys(a); return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]); };

// app:  the bridge from app.js ({ KEY, get, normalize, replace, setSync, toast, onSave, signIn, signOut })
// ls:   { get, set, del } over localStorage
// fs:   Firestore functions (collection, doc, writeBatch, onSnapshot, getDocsFromServer)
// auth: { onChange(cb), signIn(), signOut() }
// onOnline(cb): call cb once when the network comes back
export function createEngine({ app, ls, fs, db, auth, onOnline }) {
  const LINK_KEY = app.KEY + ':sync-uid'; // which account this device's data already belongs to
  const DIRTY_KEY = app.KEY + ':dirty';   // set by app.js on every save, cleared once the cloud has it

  let user = null;
  let col = null;       // this account's chunks collection
  let remote = {};      // what the cloud holds as far as we know: { chunkId: jsonString }
  let synced = {};      // this device's chunks as of the last push or download
  let unsub = null;
  let inFlight = 0;     // writes sent and not yet confirmed by the server
  let pushSeq = 0;
  let first = true;     // first snapshot after the listener starts
  let broken = false;   // the cloud refused a write: stop touching either side until the next start
  let session = 0;      // bumps on every sign-in/out so late answers from an old session are ignored

  const linked = () => !!user && ls.get(LINK_KEY) === user.uid;
  const status = () => app.setSync(user ? { state: 'in', email: user.email, pending: inFlight > 0 || ls.get(DIRTY_KEY) === '1' } : { state: 'out' });
  const read = (snap) => { const out = {}; snap.forEach((d) => { const j = d.data().json; if (typeof j === 'string') out[d.id] = j; }); return out; };
  const adopt = (data) => { app.replace(data); synced = toChunks(app.get()); };

  // Normal save: send only the chunks this device just changed, so another device's months are left alone.
  // full = true (first link, recovery): make the cloud equal to this device.
  function push(full) {
    if (!col || broken) return;
    const local = toChunks(app.get());
    const base = full ? remote : synced;
    const batch = fs.writeBatch(db);
    let n = 0;
    for (const k of Object.keys(local)) if (local[k] !== base[k]) { batch.set(fs.doc(col, k), { json: local[k] }); n++; }
    for (const k of Object.keys(base)) if (!(k in local)) { batch.delete(fs.doc(col, k)); n++; }
    synced = local;
    if (!n) { if (inFlight === 0) ls.del(DIRTY_KEY); status(); return; }
    const seq = ++pushSeq; const mine = session;
    inFlight++; status();
    batch.commit()
      .then(() => { if (mine === session && seq === pushSeq) ls.del(DIRTY_KEY); })
      .catch(() => { if (mine === session) { broken = true; app.toast('الحفظ على الحساب فشل. هيتجرب تاني لما تفتح التطبيق.'); } })
      .finally(() => { if (mine === session) { inFlight--; status(); } });
  }

  function listen() {
    first = true;
    const mine = session;
    unsub = fs.onSnapshot(col, { includeMetadataChanges: true }, (snap) => {
      if (mine !== session || broken) return;
      const cloud = read(snap);
      // An empty answer never wipes this device: either the cache is cold or the cloud is empty, so upload.
      if (!Object.keys(cloud).length) {
        if (!snap.metadata.fromCache && !snap.metadata.hasPendingWrites && inFlight === 0) { first = false; remote = {}; push(true); }
        return;
      }
      const wasFirst = first; first = false;
      remote = cloud;
      const local = toChunks(app.get());
      if (same(local, cloud)) {
        if (!snap.metadata.fromCache && !snap.metadata.hasPendingWrites && inFlight === 0) ls.del(DIRTY_KEY);
        status(); return;
      }
      // Changes made here that never reached the cloud (app was closed offline) win over the cloud copy.
      if (wasFirst && ls.get(DIRTY_KEY) === '1' && inFlight === 0) { push(true); return; }
      if (snap.metadata.hasPendingWrites || inFlight > 0) return; // our own writes still on their way
      adopt(fromChunks(cloud, app.normalize));
      status();
    }, () => { if (mine === session) app.toast('الاتصال بالحساب اتقطع. افتح التطبيق تاني.'); });
  }

  // First time this device meets this account: download, merge, then start mirroring.
  async function link() {
    const mine = session;
    let snap;
    try { snap = await fs.getDocsFromServer(col); }
    catch (e) {
      if (mine !== session) return;
      app.toast('محتاج نت عشان أجيب بياناتك من الحساب.');
      onOnline(() => { if (mine === session && !linked()) link(); });
      return;
    }
    if (mine !== session) return;
    remote = read(snap);
    const cloud = fromChunks(remote, app.normalize);
    const local = app.get();
    const hadCloud = hasData(cloud);
    if (hadCloud) app.replace(hasData(local) ? merge(cloud, local) : cloud);
    ls.set(LINK_KEY, user.uid);
    push(true);
    listen();
    app.toast(hadCloud ? 'بياناتك رجعت من الحساب' : 'بياناتك بقت محفوظة على حسابك');
  }

  auth.onChange((u) => {
    if (unsub) { unsub(); unsub = null; }
    session++;
    user = u; remote = {}; inFlight = 0; broken = false;
    synced = toChunks(app.get());
    col = u ? fs.collection(db, 'users', u.uid, 'chunks') : null;
    status();
    if (!u) return;
    if (linked()) listen(); else link();
  });

  app.onSave = () => { if (linked()) push(false); else status(); };
  app.signIn = () => auth.signIn();
  // Signing out leaves the data on this device; it just stops mirroring.
  app.signOut = () => { ls.del(LINK_KEY); auth.signOut(); };
}
