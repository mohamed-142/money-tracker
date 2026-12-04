// Cloud sync loader: Google sign-in + Firestore. The app (app.js) keeps working from localStorage;
// the engine in sync-core.js mirrors every change to the signed-in account and brings it back on a fresh device.
import { createEngine } from './sync-core.js?v=11';

const app = window.MoneyApp;
const V = '12.4.0';
const CDN = `https://www.gstatic.com/firebasejs/${V}`;

const ls = {
  get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} },
  del: (k) => { try { localStorage.removeItem(k); } catch (e) {} },
};

async function start() {
  let cfg;
  try { cfg = (await import('./firebase-config.js?v=11')).firebaseConfig; } catch (e) { cfg = null; }
  if (!cfg || !cfg.apiKey || !cfg.projectId) { app.setSync({ state: 'unset' }); return; }

  let fbApp, fbAuth, fs;
  try {
    [fbApp, fbAuth, fs] = await Promise.all([import(`${CDN}/firebase-app.js`), import(`${CDN}/firebase-auth.js`), import(`${CDN}/firebase-firestore.js`)]);
  } catch (e) { app.setSync({ state: 'error' }); return; }

  const fb = fbApp.initializeApp(cfg);
  const a = fbAuth.getAuth(fb);
  let db;
  try { db = fs.initializeFirestore(fb, { localCache: fs.persistentLocalCache({ tabManager: fs.persistentMultipleTabManager() }) }); }
  catch (e) { db = fs.getFirestore(fb); } // no IndexedDB (private mode): still syncs, just without the offline queue

  createEngine({
    app, ls, fs, db,
    auth: {
      onChange: (cb) => fbAuth.onAuthStateChanged(a, cb),
      signIn: () => fbAuth.signInWithPopup(a, new fbAuth.GoogleAuthProvider()).catch((e) => {
        if (e && (e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request')) return;
        app.toast('تسجيل الدخول ما كملش. جرّب تاني.');
      }),
      signOut: () => fbAuth.signOut(a),
    },
    onOnline: (cb) => window.addEventListener('online', cb, { once: true }),
  });
}

start();
