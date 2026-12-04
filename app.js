'use strict';

// Money tracker. Everything lives in one localStorage entry (see blank()).
// Pounds (EGP) are the main account: income, expense and the pound balance always move together.
// Dollars are a side wallet: adding or withdrawing there never touches income or expense.
// The only link is a conversion: it takes dollars out of the wallet and records the pounds
// as income under a fixed category.

(() => {
  const KEY = 'money-tracker:data:v1';
  const MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
  const COLORS = ['#0F6E56', '#EF9F27', '#378ADD', '#D4537E', '#7F77DD', '#D85A30', '#639922', '#1D9E75', '#BA7517', '#993556'];
  const GRAY = '#888780';
  const CONVERT_CAT = 'usd-convert';
  const CONVERT_NAME = 'تحويل من الدولار';
  const NO_CAT = 'بدون فئة';
  const TYPE_LABEL = { income: 'دخل', expense: 'مصروف' };
  const MODE_LABEL = { day: 'يوم', month: 'شهر', year: 'سنة' };

  // In RTL "previous" sits on the right, so its arrow points right.
  const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICON = {
    prev: svg('<path d="M9 5l7 7-7 7"/>'),
    next: svg('<path d="M15 5l-7 7 7 7"/>'),
    back: svg('<path d="M9 5l7 7-7 7"/>'),
    close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
    cats: svg('<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>'),
    settings: svg('<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>'),
    edit: svg('<path d="M4 20h4L19 9l-4-4L4 16v4z"/>'),
    trash: svg('<path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/>'),
  };

  const $ = (sel) => document.querySelector(sel);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

  // ---------- dates: always local time, never UTC ----------
  const pad = (n) => String(n).padStart(2, '0');
  const dstr = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`; // m is 0-based
  const ymd = (d) => dstr(d.getFullYear(), d.getMonth(), d.getDate());
  const parseYmd = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const todayStr = () => ymd(new Date());
  const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && ymd(parseYmd(s)) === s;

  // ---------- storage ----------
  const blank = () => ({
    version: 1,
    openingEgp: 0,
    openingUsd: 0,
    digits: 'latin', // 'latin' = 123, 'arabic' = ١٢٣
    categories: { expense: [], income: [] }, // { id, name, color }
    tx: [],  // pounds: { id, type: 'income'|'expense', amount, catId, date, note, usdId? }
    usd: [], // dollars: { id, kind: 'add'|'withdraw'|'convert', amount, date, note, rate?, txId? }
  });

  function normalize(raw) {
    const d = blank();
    if (!raw || typeof raw !== 'object') return d;
    d.openingEgp = Number(raw.openingEgp) || 0;
    d.openingUsd = Number(raw.openingUsd) || 0;
    d.digits = raw.digits === 'arabic' ? 'arabic' : 'latin';
    for (const type of ['expense', 'income']) {
      const list = raw.categories && Array.isArray(raw.categories[type]) ? raw.categories[type] : [];
      d.categories[type] = list.filter((c) => c && c.id && c.name).map((c, i) => ({ id: String(c.id), name: String(c.name), color: Number.isInteger(c.color) ? c.color : i }));
    }
    const okAmount = (x) => x && Number.isFinite(Number(x.amount)) && Number(x.amount) > 0 && isYmd(String(x.date));
    d.tx = (Array.isArray(raw.tx) ? raw.tx : []).filter((t) => okAmount(t) && (t.type === 'income' || t.type === 'expense'))
      .map((t) => ({ id: String(t.id || uid()), type: t.type, amount: Number(t.amount), catId: String(t.catId || ''), date: t.date, note: String(t.note || ''), ...(t.usdId ? { usdId: String(t.usdId) } : {}) }));
    d.usd = (Array.isArray(raw.usd) ? raw.usd : []).filter((u) => okAmount(u) && ['add', 'withdraw', 'convert'].includes(u.kind))
      .map((u) => ({ id: String(u.id || uid()), kind: u.kind, amount: Number(u.amount), date: u.date, note: String(u.note || ''), ...(u.kind === 'convert' ? { rate: Number(u.rate) || 0, txId: String(u.txId || '') } : {}) }));
    return d;
  }

  let storageOk = true;
  function load() {
    let raw = null;
    try { raw = localStorage.getItem(KEY); } catch (e) { storageOk = false; return blank(); }
    if (!raw) return blank();
    try { return normalize(JSON.parse(raw)); } catch (e) {
      // Keep the unreadable copy instead of silently overwriting it.
      try { localStorage.setItem(KEY + ':corrupt', raw); } catch (e2) {}
      return blank();
    }
  }
  function save() {
    if (!storageOk) return;
    try {
      localStorage.setItem(KEY, JSON.stringify(data));
      // Stays set until the cloud confirms it has this change (sync.js clears it).
      localStorage.setItem(KEY + ':dirty', '1');
    } catch (e) { toast('الحفظ فشل. خد نسخة احتياطية من الإعدادات.'); }
    if (bridge.onSave) bridge.onSave();
  }

  // ---------- cloud sync bridge ----------
  // sync.js (a separate module) signs the user in and mirrors the data to their account.
  // This file only shows the status and hands data in and out; it works the same if sync.js never loads.
  let sync = { state: 'loading' }; // loading | unset | error | out | in (+ email, pending)
  const bridge = window.MoneyApp = {
    KEY,
    get: () => data,
    normalize,
    toast: (m) => toast(m),
    onSave: null, signIn: null, signOut: null,
    // New data arrived from the account: keep it and redraw without disturbing an open form.
    replace(raw) {
      data = normalize(raw);
      try { localStorage.setItem(KEY, JSON.stringify(data)); } catch (e) {}
      const typing = document.activeElement && document.activeElement.closest('#app input');
      if (typing) document.activeElement.addEventListener('blur', () => renderMain(), { once: true });
      else renderMain();
    },
    setSync(next) {
      sync = next;
      const box = $('#syncBox'); if (box) box.innerHTML = syncBox();
      const hint = $('#syncHint'); if (hint) hint.innerHTML = syncHint();
    },
  };
  setTimeout(() => { if (sync.state === 'loading') bridge.setSync({ state: 'error' }); }, 15000);

  function syncBox() {
    const s = sync;
    if (s.state === 'in') return `<div class="label">الحفظ على حسابك</div>
      <div class="syncline"><b dir="ltr">${esc(s.email || '')}</b><span class="${s.pending ? 'wait' : 'ok'}">${s.pending ? 'في تغييرات مستنية النت' : 'كل حاجة محفوظة على حسابك'}</span></div>
      <button type="button" class="btn block" data-action="sync-out">تسجيل الخروج</button>`;
    if (s.state === 'out') return `<div class="label">الحفظ على حسابك</div>
      <p class="syncnote">البيانات دلوقتي على الموبايل ده بس. سجّل الدخول مرة واحدة وكل حركة هتتحفظ لوحدها على حسابك، وترجع لو اتمسحت من الموبايل.</p>
      <button type="button" class="btn primary block" data-action="sync-in">تسجيل الدخول بجوجل</button>`;
    const msg = { loading: 'جاري التحميل…', unset: 'الحفظ على الحساب لسه مش متظبط.', error: 'الحفظ على الحساب مش متاح دلوقتي. افتح التطبيق تاني والنت شغال.' }[s.state];
    return `<div class="label">الحفظ على حسابك</div><p class="syncnote">${msg}</p>`;
  }
  const syncHint = () => (sync.state === 'out'
    ? '<button type="button" class="syncwarn" data-action="go" data-screen="settings">البيانات على الموبايل ده بس. دوس هنا عشان تتحفظ على حسابك ‹</button>' : '');

  let data = load();

  // ---------- numbers ----------
  const D = (s) => (data.digits === 'arabic' ? String(s).replace(/[0-9]/g, (d) => '٠١٢٣٤٥٦٧٨٩'[d]) : String(s));
  const fmt = (n) => D(round2(n).toLocaleString('en-US', { maximumFractionDigits: 2 }));
  const num = (n) => `<span dir="ltr">${fmt(n)}</span>`;
  const usdNum = (n) => `<span dir="ltr">$${fmt(n)}</span>`;
  // Accepts 1,250.5 and ١٢٥٠٫٥. Returns NaN when it is not a number.
  function parseNum(str) {
    const s = String(str).trim()
      .replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
      .replace(/٫/g, '.').replace(/[,٬\s]/g, '');
    if (!/^-?\d*\.?\d+$/.test(s) && !/^-?\d+\.$/.test(s)) return NaN;
    return round2(Number(s));
  }

  // ---------- view state ----------
  const state = { screen: 'home', mode: 'day', date: todayStr(), catTab: 'expense', editCat: null, sheet: null, filter: null };

  function range(mode = state.mode, date = state.date) {
    const d = parseYmd(date); const y = d.getFullYear(); const m = d.getMonth();
    if (mode === 'day') return { from: date, to: date };
    if (mode === 'month') return { from: dstr(y, m, 1), to: dstr(y, m, new Date(y, m + 1, 0).getDate()) };
    return { from: dstr(y, 0, 1), to: dstr(y, 11, 31) };
  }
  const hasToday = () => { const r = range(); const t = todayStr(); return t >= r.from && t <= r.to; };
  // After moving, land on today when the new period contains it, else on its first day.
  function snap() { if (state.mode !== 'day') state.date = hasToday() ? todayStr() : range().from; }
  function shift(dir) {
    const d = parseYmd(state.date);
    if (state.mode === 'day') d.setDate(d.getDate() + dir);
    else if (state.mode === 'month') d.setMonth(d.getMonth() + dir, 1);
    else d.setFullYear(d.getFullYear() + dir, 0, 1);
    state.date = ymd(d);
    snap();
  }
  const dayLabel = (s) => { const d = parseYmd(s); return D(`${d.getDate()} ${MONTHS[d.getMonth()]}`); };
  const longLabel = (s) => `${dayLabel(s)} ${D(parseYmd(s).getFullYear())}`;
  function periodLabel() {
    const d = parseYmd(state.date);
    if (state.mode === 'day') return longLabel(state.date);
    if (state.mode === 'month') return `${MONTHS[d.getMonth()]} ${D(d.getFullYear())}`;
    return D(d.getFullYear());
  }
  const defaultDate = () => (state.mode === 'day' ? state.date : hasToday() ? todayStr() : range().from);

  // ---------- sums ----------
  const txIn = (from, to) => data.tx.filter((t) => t.date >= from && t.date <= to);
  const total = (list, type) => round2(list.reduce((s, t) => s + (t.type === type ? t.amount : 0), 0));
  const egpBalance = (to) => round2(data.openingEgp + data.tx.reduce((s, t) => s + (to && t.date > to ? 0 : t.type === 'income' ? t.amount : -t.amount), 0));
  const usdDelta = (u) => (u.kind === 'add' ? u.amount : -u.amount);
  const usdBalance = (to) => round2(data.openingUsd + data.usd.reduce((s, u) => s + (to && u.date > to ? 0 : usdDelta(u)), 0));
  const newestFirst = (list) => list.map((x, i) => [x, i]).sort((a, b) => (a[0].date < b[0].date ? 1 : a[0].date > b[0].date ? -1 : b[1] - a[1])).map((p) => p[0]);

  function cat(type, id) {
    if (id === CONVERT_CAT) return { name: CONVERT_NAME, color: COLORS[0] };
    const c = data.categories[type].find((x) => x.id === id);
    return c ? { name: c.name, color: COLORS[c.color % COLORS.length] } : { name: NO_CAT, color: GRAY };
  }
  // One key per category, e.g. "expense:abc". Entries whose category was deleted share "expense:~none".
  function catKey(t) {
    if (t.catId === CONVERT_CAT) return `${t.type}:${CONVERT_CAT}`;
    return data.categories[t.type].some((c) => c.id === t.catId) ? `${t.type}:${t.catId}` : `${t.type}:~none`;
  }
  function keyInfo(key) {
    const i = key.indexOf(':'); const type = key.slice(0, i); const id = key.slice(i + 1);
    return id === '~none' ? { name: NO_CAT, color: GRAY } : cat(type, id);
  }
  const ALL_OF = { 'income:*': 'كل الدخل', 'expense:*': 'كل المصروف' };
  const matches = (t, key) => (ALL_OF[key] ? `${t.type}:*` === key : catKey(t) === key);
  const filterName = (key) => ALL_OF[key] || keyInfo(key).name;
  const nextColor = (type) => { const used = data.categories[type].map((c) => c.color); let i = 0; while (used.includes(i)) i++; return i; };

  // ---------- home ----------
  function txRow(t, showDate) {
    const c = cat(t.type, t.catId);
    const sub = [];
    if (showDate) sub.push(dayLabel(t.date));
    const u = t.usdId && data.usd.find((x) => x.id === t.usdId);
    if (u) sub.push(`<span dir="ltr">$${fmt(u.amount)} × ${fmt(u.rate)}</span>`);
    if (t.note) sub.push(esc(t.note));
    const inc = t.type === 'income';
    return `<button type="button" class="item" data-action="edit-tx" data-id="${esc(t.id)}">
      <span class="main"><span class="t"><span class="dot" style="background:${c.color}"></span>${esc(c.name)}</span>
      ${sub.length ? `<br><span class="sub">${sub.join(' · ')}</span>` : ''}</span>
      <span class="amt ${inc ? 'inc' : 'exp'}" dir="ltr">${inc ? '+' : '-'}${fmt(t.amount)}</span></button>`;
  }

  function donut(list) {
    const sums = new Map();
    for (const t of list) if (t.type === 'expense') sums.set(catKey(t), (sums.get(catKey(t)) || 0) + t.amount);
    const all = [...sums.values()].reduce((x, y) => x + y, 0);
    if (!all) return '';
    const parts = [...sums.entries()].map(([key, v]) => ({ key, ...keyInfo(key), v })).sort((x, y) => y.v - x.v);
    let acc = 0;
    const arcs = parts.map((p) => {
      const share = (p.v / all) * 100;
      const arc = `<circle cx="21" cy="21" r="15.9" fill="none" stroke="${p.color}" stroke-width="7" pathLength="100" stroke-dasharray="${share.toFixed(3)} ${(100 - share).toFixed(3)}" stroke-dashoffset="${(-acc).toFixed(3)}"/>`;
      acc += share;
      return arc;
    }).join('');
    const legend = parts.map((p) => `<button type="button" class="legrow${state.filter === p.key ? ' on' : ''}" data-action="filter" data-key="${esc(p.key)}" data-scroll="1" aria-pressed="${state.filter === p.key}">
      <span class="n"><span class="dot" style="background:${p.color}"></span>${esc(p.name)}</span><span class="a">${num(p.v)}</span><span class="p">${D(Math.round((p.v / all) * 100))}%</span></button>`).join('');
    return `<h2 class="section-title">المصروف حسب الفئة</h2>
      <div class="card donut"><svg viewBox="0 0 42 42" role="img" aria-label="رسم دائري للمصروف حسب الفئة">${arcs}</svg><div class="legend">${legend}</div></div>
      <p class="hint">دوس على فئة عشان تشوف حركاتها.</p>`;
  }

  // Transaction list with category filter chips. The filter only narrows this list;
  // the totals and the chart above always cover the whole period.
  function txSection(list, showDate) {
    const totals = new Map();
    for (const t of list) totals.set(catKey(t), (totals.get(catKey(t)) || 0) + t.amount);
    if (state.filter && !ALL_OF[state.filter] && !totals.has(state.filter)) totals.set(state.filter, 0);
    const isExp = (k) => k.startsWith('expense:');
    const keys = [...totals.keys()].sort((x, y) => (isExp(x) === isExp(y) ? totals.get(y) - totals.get(x) : isExp(x) ? -1 : 1));
    const chip = (key, label, color) => {
      const on = (state.filter || '') === key;
      return `<button type="button" class="pill${on ? ' on' : ''}" data-action="filter" data-key="${esc(key)}" aria-pressed="${on}">${color ? `<span class="dot" style="background:${color}"></span>` : ''}${esc(label)}</button>`;
    };
    // Expense categories and income categories get their own labelled row.
    const group = (label, cls, type, list) => (list.length ? `<div class="fgroup"><button type="button" class="flabel ${cls}${state.filter === `${type}:*` ? ' on' : ''}" data-action="filter" data-key="${type}:*" aria-pressed="${state.filter === `${type}:*`}">${label}</button><div class="filters" data-group="${cls}">${list.map((k) => { const i = keyInfo(k); return chip(k, i.name, i.color); }).join('')}</div></div>` : '');
    const chips = group('مصروف', 'exp', 'expense', keys.filter(isExp)) + group('دخل', 'inc', 'income', keys.filter((k) => !isExp(k)));
    const shown = state.filter ? list.filter((t) => matches(t, state.filter)) : list;
    let summary = '';
    if (state.filter) {
      const sum = round2(shown.reduce((x, t) => x + t.amount, 0));
      summary = `<p class="hint" id="filterSummary">${esc(filterName(state.filter))}: ${D(shown.length)} حركة · المجموع ${num(sum)}</p>`;
    }
    const rows = shown.length ? `<div class="card list">${newestFirst(shown).map((t) => txRow(t, showDate)).join('')}</div>`
      : `<div class="card empty"><span>مفيش حركات هنا في الفترة دي.</span></div>`;
    return `<div class="row" id="txList"><h2 class="section-title">الحركات</h2>${chip('', 'الكل')}</div>${chips}${summary}${rows}`;
  }

  // Year view: one row per month that has entries, with an income bar and an expense bar
  // on the same scale and the amounts written next to them. Tapping a row opens that month.
  function yearBlock(yearList) {
    const y = parseYmd(state.date).getFullYear();
    const rows = MONTHS.map((name, m) => {
      const list = txIn(dstr(y, m, 1), dstr(y, m, 31));
      return { name, m, inc: total(list, 'income'), exp: total(list, 'expense') };
    }).filter((r) => r.inc || r.exp);
    if (!rows.length) return `<div class="card empty"><b>مفيش حركات في السنة دي</b><span>دوس على دخل أو مصروف تحت.</span></div>`;
    const max = Math.max(...rows.map((r) => Math.max(r.inc, r.exp)));
    const line = (label, cls, v) => `<span class="mline"><span>${label}</span><span class="track"><span class="fill ${cls}" style="width:${((v / max) * 100).toFixed(1)}%"></span></span><span class="mv">${num(v)}</span></span>`;
    const months = rows.map((r) => {
      const left = round2(r.inc - r.exp);
      return `<button type="button" class="mrow" data-action="open-month" data-month="${r.m}">
        <span class="mhead"><span>${r.name}</span><span class="mleft ${left < 0 ? 'neg' : 'pos'}">الباقي ${num(left)}</span></span>
        ${line('دخل', 'bi', r.inc)}${line('مصروف', 'be', r.exp)}</button>`;
    }).join('');
    return `<h2 class="section-title">الدخل والمصروف لكل شهر</h2>
      <div class="card list">${months}</div>
      <p class="hint">دوس على شهر عشان تفتحه.</p>
      ${donut(yearList)}`;
  }

  function home() {
    const r = range();
    const list = txIn(r.from, r.to);
    const inc = total(list, 'income'); const exp = total(list, 'expense');
    const mode = state.mode;
    const past = r.to < todayStr();

    // Both balances show in every view, counted up to the end of the selected period.
    const balances = `<div class="grid2">
        <div class="bal main"><div class="k">رصيد الجنيه</div><div class="v">${num(egpBalance(r.to))}</div></div>
        <button type="button" class="bal" data-action="go" data-screen="usd"><div class="k">رصيد الدولار ‹</div><div class="v">${usdNum(usdBalance(r.to))}</div></button>
      </div>${past ? `<p class="hint">${mode === 'day' ? `الرصيد لحد يوم ${periodLabel()}` : `الرصيد لحد آخر ${periodLabel()}`}</p>` : ''}`;

    const typeTile = (cls, type, label, v) => {
      const on = state.filter === `${type}:*`;
      return `<button type="button" class="tile ${cls}${on ? ' on' : ''}" data-action="filter" data-key="${type}:*" data-scroll="1" aria-pressed="${on}"><span class="k">${label}</span><span class="v">${num(v)}</span></button>`;
    };
    let tiles;
    if (mode === 'day') {
      const m = range('month');
      const sofar = txIn(m.from, state.date);
      // No income tile here: income belongs to the month, a day only needs what was spent.
      tiles = `<div class="grid2">
          ${typeTile('exp', 'expense', 'مصروف اليوم', exp)}
          <div class="tile"><div class="k">فاضل من دخل الشهر</div><div class="v">${num(total(sofar, 'income') - total(sofar, 'expense'))}</div><div class="s">لحد يوم ${dayLabel(state.date)}</div></div>
        </div>`;
    } else {
      tiles = `<div class="grid3">
          ${typeTile('inc', 'income', 'الدخل', inc)}
          ${typeTile('exp', 'expense', 'المصروف', exp)}
          <div class="tile"><div class="k">${mode === 'month' ? 'باقي الشهر' : 'باقي السنة'}</div><div class="v">${num(inc - exp)}</div></div>
        </div>`;
    }

    let body;
    if (mode === 'year') body = yearBlock(list) + (state.filter ? txSection(list, true) : '');
    else if (!list.length && !state.filter) body = `<div class="card empty"><b>سجّل أول حركة</b><span>دوس على دخل أو مصروف تحت.</span></div>`;
    else body = (mode === 'month' ? donut(list) : '') + txSection(list, mode === 'month');

    const modes = Object.keys(MODE_LABEL).map((m) => `<button type="button" class="pill${m === mode ? ' on' : ''}" data-action="mode" data-mode="${m}" aria-pressed="${m === mode}">${MODE_LABEL[m]}</button>`).join('');

    return `<header class="row topbar"><h1>فلوسي</h1><div class="icons">
        <button type="button" class="iconbtn" data-action="go" data-screen="usd" aria-label="محفظة الدولار">$</button>
        <button type="button" class="iconbtn" data-action="go" data-screen="cats" aria-label="الفئات">${ICON.cats}</button>
        <button type="button" class="iconbtn" data-action="go" data-screen="settings" aria-label="الإعدادات">${ICON.settings}</button>
      </div></header>
      <div id="syncHint">${syncHint()}</div>
      <div class="row">
        <button type="button" class="iconbtn" data-action="shift" data-dir="-1" aria-label="السابق">${ICON.prev}</button>
        <span class="period">${periodLabel()}</span>
        <button type="button" class="iconbtn" data-action="shift" data-dir="1" aria-label="التالي">${ICON.next}</button>
      </div>
      <div class="seg">${modes}${hasToday() && (mode !== 'day' || state.date === todayStr()) ? '' : '<button type="button" class="pill ghost" data-action="today">النهارده</button>'}</div>
      ${balances}${tiles}${body}
      <div class="actions"><div class="in">
        <button type="button" class="btn exp" data-action="add-tx" data-type="expense">- مصروف</button>
        <button type="button" class="btn inc" data-action="add-tx" data-type="income">+ دخل</button>
      </div></div>`;
  }

  // ---------- other screens ----------
  const subHeader = (title) => `<header class="row topbar"><h1>${title}</h1><button type="button" class="iconbtn" data-action="go" data-screen="home" aria-label="رجوع">${ICON.close}</button></header>`;

  function catsScreen() {
    const type = state.catTab;
    const tabs = ['expense', 'income'].map((t) => `<button type="button" class="pill${t === type ? ' on' : ''}" data-action="cat-tab" data-type="${t}" aria-pressed="${t === type}">${t === 'expense' ? 'مصروفات' : 'دخل'}</button>`).join('');
    const rows = data.categories[type].map((c) => {
      const color = COLORS[c.color % COLORS.length];
      if (state.editCat === c.id) {
        return `<div class="catrow"><form data-form="cat-rename" data-id="${esc(c.id)}"><input class="input" name="name" value="${esc(c.name)}" maxlength="30" aria-label="اسم الفئة">
          <button class="btn primary" type="submit">حفظ</button></form></div>`;
      }
      return `<div class="catrow"><span class="dot" style="background:${color}"></span><span class="name">${esc(c.name)}</span>
        <button type="button" class="iconbtn" data-action="cat-edit" data-id="${esc(c.id)}" aria-label="تعديل ${esc(c.name)}">${ICON.edit}</button>
        <button type="button" class="iconbtn" data-action="cat-del" data-id="${esc(c.id)}" aria-label="حذف ${esc(c.name)}">${ICON.trash}</button></div>`;
    }).join('');
    const fixed = type === 'income' ? `<p class="hint">فئة "${CONVERT_NAME}" جاهزة وبتتسجل لوحدها مع كل تحويل.</p>` : '';
    return `${subHeader('الفئات')}<div class="seg">${tabs}</div>
      ${rows ? `<div class="card list">${rows}</div>` : `<div class="card empty"><b>أضف أول فئة</b><span>اكتب اسم الفئة تحت ودوس إضافة.</span></div>`}
      <form class="addrow" data-form="cat-add"><input class="input" name="name" placeholder="${type === 'expense' ? 'أكل' : 'مرتب'}" maxlength="30" aria-label="اسم فئة جديدة">
      <button class="btn primary" type="submit">إضافة</button></form><div class="err" id="catErr"></div>${fixed}`;
  }

  const USD_KIND = { add: 'إضافة', withdraw: 'سحب', convert: 'تحويل لجنيه' };
  function usdScreen() {
    const rows = newestFirst(data.usd).map((u) => {
      const sub = [longLabel(u.date)];
      if (u.kind === 'convert') sub.push(`السعر ${num(u.rate)}`);
      if (u.note) sub.push(esc(u.note));
      return `<button type="button" class="item" data-action="edit-usd" data-id="${esc(u.id)}">
        <span class="main"><span class="t">${USD_KIND[u.kind]}</span><br><span class="sub">${sub.join(' · ')}</span></span>
        <span class="amt" dir="ltr">${u.kind === 'add' ? '+' : '-'}$${fmt(u.amount)}</span></button>`;
    }).join('');
    return `${subHeader('محفظة الدولار')}
      <div class="bal main big"><div class="k">رصيد الدولار</div><div class="v">${usdNum(usdBalance())}</div></div>
      <div class="btns"><button type="button" class="btn" data-action="add-usd" data-kind="add">+ إضافة</button><button type="button" class="btn" data-action="add-usd" data-kind="withdraw">- سحب</button></div>
      <button type="button" class="btn primary block" data-action="add-convert">تحويل لجنيه</button>
      <p class="hint">الإضافة والسحب مش بيأثروا على الدخل والمصروف. التحويل بس بيتسجل دخل بالجنيه.</p>
      ${rows ? `<h2 class="section-title">حركات الدولار</h2><div class="card list">${rows}</div>` : ''}`;
  }

  function settingsScreen() {
    const dg = [['latin', '123'], ['arabic', '١٢٣']].map(([k, label]) => `<button type="button" class="pill${data.digits === k ? ' on' : ''}" data-action="digits" data-digits="${k}" aria-pressed="${data.digits === k}">${label}</button>`).join('');
    return `${subHeader('الإعدادات')}
      <div class="card" style="display:flex;flex-direction:column;gap:12px">
        <label class="field"><span>رصيد الجنيه الافتتاحي</span><input class="input" inputmode="decimal" data-setting="openingEgp" value="${data.openingEgp}"></label>
        <label class="field"><span>رصيد الدولار الافتتاحي</span><input class="input" inputmode="decimal" data-setting="openingUsd" value="${data.openingUsd}"></label>
        <p class="hint">الفلوس اللي كانت معاك قبل ما تبدأ تسجّل.</p>
      </div>
      <div class="card"><div class="label">شكل الأرقام</div><div class="seg" style="justify-content:flex-start;margin-top:6px">${dg}</div></div>
      <div class="card"><div class="label">النسخة الاحتياطية</div>
        <div class="btns" style="margin-top:6px"><button type="button" class="btn" data-action="export">حفظ نسخة</button><button type="button" class="btn" data-action="import">استرجاع نسخة</button></div></div>
      <div class="card" id="syncBox" style="display:flex;flex-direction:column;gap:8px">${syncBox()}</div>`;
  }

  // ---------- sheets (forms) ----------
  const dateField = (v) => `<label class="field"><span>التاريخ</span><input class="input" type="date" name="date" value="${v}" required></label>`;
  const noteField = (v, ph) => `<label class="field"><span>ملاحظة (اختياري)</span><textarea class="input" name="note" maxlength="200" placeholder="${ph}">${esc(v || '')}</textarea></label>`;
  const sheetHead = (title) => `<div class="row"><h2 id="sheetTitle">${title}</h2><button type="button" class="iconbtn" data-action="close-sheet" aria-label="إغلاق">${ICON.close}</button></div>`;
  const sheetFoot = (label, editing) => `<div class="btns">${editing ? '<button type="button" class="btn danger" data-action="delete-entry">حذف</button>' : ''}<button type="submit" class="btn primary">${label}</button></div>`;

  function txSheet(s) {
    const t = s.id ? data.tx.find((x) => x.id === s.id) : null;
    const type = t ? t.type : s.type;
    const cats = data.categories[type];
    const chips = cats.map((c) => `<label class="chip"><input type="radio" name="cat" value="${esc(c.id)}"${t && t.catId === c.id ? ' checked' : ''}><span>${esc(c.name)}</span></label>`).join('');
    return `<form class="sheet" data-form="tx" role="dialog" aria-modal="true" aria-labelledby="sheetTitle" novalidate>
      ${sheetHead(`${t ? 'تعديل' : 'إضافة'} ${TYPE_LABEL[type]}`)}
      <label class="field"><span>المبلغ بالجنيه</span><input class="input amount" name="amount" inputmode="decimal" autocomplete="off" value="${t ? t.amount : ''}" placeholder="0"></label>
      <div class="err" data-err="amount"></div>
      <div class="field"><span>الفئة</span>${cats.length ? `<div class="chips">${chips}</div>` : `<button type="button" class="btn" data-action="cats-from-sheet" data-type="${type}">أضف فئة أولاً</button>`}</div>
      <div class="err" data-err="cat"></div>
      ${dateField(t ? t.date : defaultDate())}
      <div class="err" data-err="date"></div>
      ${noteField(t && t.note, type === 'expense' ? 'غدا مع الفريق' : 'مرتب الشهر')}
      ${sheetFoot(`حفظ ال${TYPE_LABEL[type]}`, !!t)}</form>`;
  }

  function usdSheet(s) {
    const u = s.id ? data.usd.find((x) => x.id === s.id) : null;
    const kind = u ? u.kind : s.usdKind;
    return `<form class="sheet" data-form="usd" role="dialog" aria-modal="true" aria-labelledby="sheetTitle" novalidate>
      ${sheetHead(`${u ? 'تعديل' : ''} ${kind === 'add' ? 'إضافة دولار' : 'سحب دولار'}`)}
      <label class="field"><span>المبلغ بالدولار</span><input class="input amount" name="amount" inputmode="decimal" autocomplete="off" value="${u ? u.amount : ''}" placeholder="0"></label>
      <div class="err" data-err="amount"></div>
      ${dateField(u ? u.date : todayStr())}
      <div class="err" data-err="date"></div>
      ${noteField(u && u.note, kind === 'add' ? 'دفعة عميل' : 'مصاريف سفر')}
      ${sheetFoot('حفظ', !!u)}</form>`;
  }

  function convertSheet(s) {
    const u = s.id ? data.usd.find((x) => x.id === s.id) : null;
    const last = newestFirst(data.usd).find((x) => x.kind === 'convert');
    const rate = u ? u.rate : last ? last.rate : '';
    return `<form class="sheet" data-form="convert" role="dialog" aria-modal="true" aria-labelledby="sheetTitle" novalidate>
      ${sheetHead(u ? 'تعديل تحويل' : 'تحويل لجنيه')}
      <div class="btns">
        <label class="field"><span>المبلغ بالدولار</span><input class="input amount" name="amount" inputmode="decimal" autocomplete="off" value="${u ? u.amount : ''}" placeholder="0"></label>
        <label class="field"><span>سعر التحويل</span><input class="input amount" name="rate" inputmode="decimal" autocomplete="off" value="${rate}" placeholder="0"></label>
      </div>
      <div class="err" data-err="amount"></div>
      <div class="preview" id="convertPreview"></div>
      ${dateField(u ? u.date : todayStr())}
      <div class="err" data-err="date"></div>
      ${noteField(u && u.note, 'سحب من الحساب الدولاري')}
      ${sheetFoot('حفظ التحويل', !!u)}</form>`;
  }

  function updateConvertPreview() {
    const box = $('#convertPreview'); const form = $('form[data-form="convert"]');
    if (!box || !form) return;
    const amount = parseNum(form.amount.value); const rate = parseNum(form.rate.value);
    const s = state.sheet; const old = s.id ? data.usd.find((x) => x.id === s.id) : null;
    const usdNow = usdBalance(); const egpNow = egpBalance();
    if (!(amount > 0) || !(rate > 0)) { box.innerHTML = `<div class="row"><span>رصيد الدولار دلوقتي</span>${usdNum(usdNow)}</div>`; return; }
    const egp = round2(amount * rate);
    const usdAfter = round2(usdNow + (old ? old.amount : 0) - amount);
    const egpAfter = round2(egpNow - (old ? round2(old.amount * old.rate) : 0) + egp);
    box.innerHTML = `<div class="row"><span>رصيد الدولار</span><span dir="ltr">$${fmt(usdNow)} → $${fmt(usdAfter)}</span></div>
      <div class="row"><span>رصيد الجنيه</span><span dir="ltr">${fmt(egpNow)} → ${fmt(egpAfter)}</span></div>
      <div class="row"><span>هيتسجل دخل</span><span dir="ltr">+${fmt(egp)}</span></div>`;
  }

  // ---------- render ----------
  function render() { renderMain(); renderSheet(); }
  function renderMain() {
    const screens = { home, cats: catsScreen, usd: usdScreen, settings: settingsScreen };
    // Redrawing would send each chip row back to its start, so keep where it was scrolled to.
    const scrolled = {};
    document.querySelectorAll('.filters[data-group]').forEach((el) => { scrolled[el.dataset.group] = el.scrollLeft; });
    $('#app').innerHTML = screens[state.screen]();
    document.querySelectorAll('.filters[data-group]').forEach((el) => {
      if (scrolled[el.dataset.group]) el.scrollLeft = scrolled[el.dataset.group];
      // Make sure the selected chip is inside the visible part of its row.
      const on = el.querySelector('.pill.on');
      if (!on) return;
      const box = el.getBoundingClientRect(); const r = on.getBoundingClientRect();
      if (r.left < box.left) el.scrollLeft -= box.left - r.left + 8;
      else if (r.right > box.right) el.scrollLeft += r.right - box.right + 8;
    });
  }
  function renderSheet() {
    const s = state.sheet;
    const root = $('#sheetRoot');
    if (!s) { root.innerHTML = ''; return; }
    const html = s.kind === 'tx' ? txSheet(s) : s.kind === 'usd' ? usdSheet(s) : convertSheet(s);
    root.innerHTML = `<div class="backdrop" data-backdrop>${html}</div>`;
    if (s.kind === 'convert') updateConvertPreview();
    const first = root.querySelector('input[name="amount"]');
    if (first && !s.id) first.focus();
  }
  function openSheet(s) { state.sheet = s; renderSheet(); }
  function closeSheet() { state.sheet = null; renderSheet(); }

  // In-app confirmation, used instead of the browser's confirm() popup.
  let confirmResolve = null;
  function ask(message, okLabel = 'حذف', danger = true) {
    return new Promise((resolve) => {
      confirmResolve = resolve;
      $('#toast').hidden = true; // a leftover toast would sit on top of the question
      $('#confirmRoot').innerHTML = `<div class="backdrop" data-confirm-backdrop>
        <div class="sheet" role="alertdialog" aria-modal="true" aria-labelledby="confirmMsg">
          <p class="confirm-msg" id="confirmMsg">${esc(message)}</p>
          <div class="btns"><button type="button" class="btn" data-action="confirm-no">إلغاء</button>
          <button type="button" class="btn ${danger ? 'danger-fill' : 'primary'}" data-action="confirm-yes">${esc(okLabel)}</button></div>
        </div></div>`;
      $('#confirmRoot [data-action="confirm-no"]').focus();
    });
  }
  function answer(value) {
    $('#confirmRoot').innerHTML = '';
    const resolve = confirmResolve; confirmResolve = null;
    if (resolve) resolve(value);
  }

  let toastTimer;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg; el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
  }

  // ---------- saving forms ----------
  function setErrors(form, errors) {
    form.querySelectorAll('[data-err]').forEach((el) => { el.textContent = errors[el.dataset.err] || ''; });
    return Object.keys(errors).length === 0;
  }
  function readCommon(form, errors) {
    const amount = parseNum(form.amount.value);
    if (!(amount > 0)) errors.amount = 'اكتب مبلغ أكبر من صفر.';
    const date = form.date.value;
    if (!isYmd(date)) errors.date = 'اختار تاريخ صحيح.';
    return { amount, date, note: form.note.value.trim() };
  }
  // Would the dollar balance stay at zero or above after replacing `old` with `next`?
  const usdStaysOk = (old, next) => round2(usdBalance() - (old ? usdDelta(old) : 0) + (next ? usdDelta(next) : 0)) >= 0;
  const USD_SHORT = 'رصيد الدولار مش كفاية.';

  function saveTx(form) {
    const s = state.sheet; const errors = {};
    const t = s.id ? data.tx.find((x) => x.id === s.id) : null;
    const v = readCommon(form, errors);
    const catId = new FormData(form).get('cat');
    if (!catId) errors.cat = 'اختار فئة.';
    if (!setErrors(form, errors)) return;
    if (t) Object.assign(t, v, { catId });
    else data.tx.push({ id: uid(), type: s.type, ...v, catId });
    save(); closeSheet(); render(); toast('اتحفظ');
  }

  function saveUsd(form) {
    const s = state.sheet; const errors = {};
    const u = s.id ? data.usd.find((x) => x.id === s.id) : null;
    const v = readCommon(form, errors);
    const kind = u ? u.kind : s.usdKind;
    if (!errors.amount && !usdStaysOk(u, { kind, amount: v.amount })) errors.amount = USD_SHORT;
    if (!setErrors(form, errors)) return;
    if (u) Object.assign(u, v);
    else data.usd.push({ id: uid(), kind, ...v });
    save(); closeSheet(); render(); toast('اتحفظ');
  }

  function saveConvert(form) {
    const s = state.sheet; const errors = {};
    const u = s.id ? data.usd.find((x) => x.id === s.id) : null;
    const v = readCommon(form, errors);
    const rate = parseNum(form.rate.value);
    if (!errors.amount && !(rate > 0)) errors.amount = 'اكتب سعر التحويل.';
    if (!errors.amount && !usdStaysOk(u, { kind: 'convert', amount: v.amount })) errors.amount = USD_SHORT;
    if (!setErrors(form, errors)) return;
    const egp = round2(v.amount * rate);
    if (u) {
      Object.assign(u, v, { rate });
      const t = data.tx.find((x) => x.id === u.txId);
      if (t) Object.assign(t, { amount: egp, date: v.date, note: v.note });
    } else {
      const usdId = uid(); const txId = uid();
      data.usd.push({ id: usdId, kind: 'convert', ...v, rate, txId });
      data.tx.push({ id: txId, type: 'income', amount: egp, catId: CONVERT_CAT, date: v.date, note: v.note, usdId });
    }
    save(); closeSheet(); render(); toast('اتحفظ');
  }

  async function deleteEntry() {
    const s = state.sheet;
    if (!s || !s.id) return;
    if (s.kind === 'tx') {
      if (!(await ask('تحذف الحركة دي؟'))) return;
      data.tx = data.tx.filter((x) => x.id !== s.id);
    } else {
      const u = data.usd.find((x) => x.id === s.id);
      if (!u) return;
      if (!usdStaysOk(u, null)) { toast('ما ينفعش: رصيد الدولار هيبقى بالسالب.'); return; }
      if (!(await ask(u.kind === 'convert' ? 'تحذف التحويل؟ الدخل المرتبط بيه هيتحذف كمان.' : 'تحذف الحركة دي؟'))) return;
      data.usd = data.usd.filter((x) => x.id !== u.id);
      if (u.kind === 'convert') data.tx = data.tx.filter((x) => x.id !== u.txId);
    }
    save(); closeSheet(); render(); toast('اتحذفت');
  }

  // ---------- categories ----------
  function catNameError(type, name, exceptId) {
    if (!name) return 'اكتب اسم الفئة.';
    if (name === CONVERT_NAME || data.categories[type].some((c) => c.id !== exceptId && c.name === name)) return 'الاسم ده موجود قبل كده.';
    return '';
  }
  function addCat(form) {
    const type = state.catTab; const name = form.name.value.trim();
    const err = catNameError(type, name);
    if (err) { $('#catErr').textContent = err; return; }
    data.categories[type].push({ id: uid(), name, color: nextColor(type) });
    save(); render();
    const input = $('form[data-form="cat-add"] input'); if (input) input.focus();
  }
  function renameCat(form) {
    const type = state.catTab; const name = form.name.value.trim();
    const err = catNameError(type, name, form.dataset.id);
    if (err) { toast(err); return; }
    const c = data.categories[type].find((x) => x.id === form.dataset.id);
    if (c) c.name = name;
    state.editCat = null; save(); render();
  }
  async function deleteCat(id) {
    const type = state.catTab;
    const c = data.categories[type].find((x) => x.id === id);
    if (!c) return;
    const used = data.tx.filter((t) => t.type === type && t.catId === id).length;
    const msg = used ? `تحذف "${c.name}"؟ فيه ${D(used)} حركة هتبقى "${NO_CAT}".` : `تحذف "${c.name}"؟`;
    if (!(await ask(msg))) return;
    data.categories[type] = data.categories[type].filter((x) => x.id !== id);
    save(); render();
  }

  // ---------- backup ----------
  function exportData() {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `money-tracker-${todayStr()}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function importData(file) {
    const reader = new FileReader();
    reader.onload = async () => {
      let parsed;
      try { parsed = JSON.parse(reader.result); } catch (e) { toast('الملف ده مش نسخة صحيحة.'); return; }
      if (!parsed || !Array.isArray(parsed.tx) || !parsed.categories) { toast('الملف ده مش نسخة صحيحة.'); return; }
      if (!(await ask('الاسترجاع هيستبدل كل البيانات الحالية. تكمل؟', 'استرجاع', false))) return;
      data = normalize(parsed);
      save(); render(); toast('النسخة اتسترجعت');
    };
    reader.readAsText(file);
  }

  // ---------- events ----------
  document.addEventListener('click', (e) => {
    if (e.target.matches('[data-confirm-backdrop]')) { answer(false); return; }
    if (e.target.matches('[data-backdrop]')) { closeSheet(); return; }
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const a = el.dataset;
    switch (a.action) {
      case 'go': state.screen = a.screen; state.editCat = null; render(); window.scrollTo(0, 0); break;
      case 'mode': state.mode = a.mode; snap(); render(); break;
      case 'shift': shift(Number(a.dir)); render(); break;
      case 'today': state.date = todayStr(); render(); break;
      case 'filter': {
        state.filter = a.key && a.key !== state.filter ? a.key : null;
        render();
        if (a.scroll && state.filter) { const h = $('#txList'); if (h) h.scrollIntoView({ block: 'start', behavior: 'smooth' }); }
        break;
      }
      case 'open-month': { const y = parseYmd(state.date).getFullYear(); state.mode = 'month'; state.date = dstr(y, Number(a.month), 1); snap(); render(); window.scrollTo(0, 0); break; }
      case 'add-tx': openSheet({ kind: 'tx', type: a.type }); break;
      case 'edit-tx': { const t = data.tx.find((x) => x.id === a.id); if (t) openSheet(t.usdId ? { kind: 'convert', id: t.usdId } : { kind: 'tx', id: t.id }); break; }
      case 'add-usd': openSheet({ kind: 'usd', usdKind: a.kind }); break;
      case 'add-convert': openSheet({ kind: 'convert' }); break;
      case 'edit-usd': { const u = data.usd.find((x) => x.id === a.id); if (u) openSheet({ kind: u.kind === 'convert' ? 'convert' : 'usd', id: u.id }); break; }
      case 'close-sheet': closeSheet(); break;
      case 'confirm-yes': answer(true); break;
      case 'confirm-no': answer(false); break;
      case 'delete-entry': deleteEntry(); break;
      case 'cats-from-sheet': state.sheet = null; state.screen = 'cats'; state.catTab = a.type; render(); break;
      case 'cat-tab': state.catTab = a.type; state.editCat = null; render(); break;
      case 'cat-edit': state.editCat = a.id; render(); { const i = $('form[data-form="cat-rename"] input'); if (i) { i.focus(); i.select(); } } break;
      case 'cat-del': deleteCat(a.id); break;
      case 'digits': data.digits = a.digits; save(); render(); break;
      case 'export': exportData(); break;
      case 'import': $('#importFile').click(); break;
      case 'sync-in': if (bridge.signIn) bridge.signIn(); break;
      case 'sync-out': if (bridge.signOut) bridge.signOut(); break;
    }
  });

  document.addEventListener('submit', (e) => {
    const form = e.target.closest('form[data-form]');
    if (!form) return;
    e.preventDefault();
    ({ tx: saveTx, usd: saveUsd, convert: saveConvert, 'cat-add': addCat, 'cat-rename': renameCat })[form.dataset.form](form);
  });

  document.addEventListener('input', (e) => {
    if (e.target.closest('form[data-form="convert"]')) updateConvertPreview();
    const form = e.target.closest('form.sheet');
    if (form && e.target.name) { const err = form.querySelector(`[data-err="${e.target.name === 'rate' ? 'amount' : e.target.name}"]`); if (err) err.textContent = ''; }
    if (e.target.closest('form[data-form="cat-add"]')) $('#catErr').textContent = '';
  });

  document.addEventListener('change', (e) => {
    const key = e.target.dataset && e.target.dataset.setting;
    if (!key) return;
    const n = e.target.value.trim() === '' ? 0 : parseNum(e.target.value);
    if (!Number.isFinite(n) || (key === 'openingUsd' && round2(usdBalance() - data.openingUsd + n) < 0)) {
      toast(Number.isFinite(n) ? 'ما ينفعش: رصيد الدولار هيبقى بالسالب.' : 'اكتب رقم صحيح.');
      e.target.value = data[key];
      return;
    }
    data[key] = n; save(); toast('اتحفظ');
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (confirmResolve) answer(false);
    else if (state.sheet) closeSheet();
  });

  $('#importFile').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) importData(file);
    e.target.value = '';
  });

  if (!storageOk) $('#storageWarning').hidden = false;
  render();
})();
