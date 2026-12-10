'use strict';
/* Browser UI (tab strip, toolbar, parent area). */
const $ = (id) => document.getElementById(id);
const api = window.ed22;
let state = { tabs: [], activeTabId: null };
let editingAddress = false;

const LABELS = {
  education: 'Learning', reference: 'Reference', search: 'Search', productivity: 'Schoolwork tools',
  communication: 'Communication', ai_tools: 'AI tools', video: 'Video', social: 'Social',
  games: 'Games', news: 'News', shopping: 'Shopping', other: 'Other',
};

function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  Object.assign(n, props);
  for (const k of kids) n.append(k);
  return n;
}

function fmt(sec) {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m`;
  return `${sec}s`;
}

function render() {
  const tabsEl = $('tabs');
  tabsEl.replaceChildren(
    ...state.tabs.map((t) => {
      const icon = t.favicon && !t.loading ? el('img', { src: t.favicon, alt: '' }) : el('span', { className: 'dot' + (t.loading ? ' loading' : '') });
      icon.onerror = () => icon.replaceWith(el('span', { className: 'dot' }));
      const close = el('button', { className: 'x', title: 'Close tab', textContent: '×' });
      close.onclick = (e) => {
        e.stopPropagation();
        api.closeTab(t.id);
      };
      const tab = el('div', { className: 'tab' + (t.id === state.activeTabId ? ' active' : ''), title: t.title, role: 'tab' },
        icon, el('span', { className: 'title', textContent: t.title }), t.audible ? el('span', { className: 'audio', textContent: '🔊' }) : '', close);
      tab.onclick = () => api.switchTab(t.id);
      tab.onauxclick = (e) => e.button === 1 && api.closeTab(t.id);
      return tab;
    })
  );
  const active = state.tabs.find((t) => t.id === state.activeTabId);
  $('back').disabled = !active || !active.canGoBack;
  $('forward').disabled = !active || !active.canGoForward;
  $('reload').innerHTML = active && active.loading ? '&#10005;' : '&#8635;';
  $('reload').title = active && active.loading ? 'Stop' : 'Reload';
  if (!editingAddress) $('address').value = active ? active.url : '';
  $('cover').hidden = !state.covered;
  renderTimeUp(state.timeUp);
  const tl = $('timeleft');
  tl.hidden = !state.time;
  if (state.time) {
    tl.textContent = state.time.left < 1 ? 'Time is almost up' : `${state.time.left} min left`;
    tl.classList.toggle('warn', !!state.time.warn);
  }
}
// Time's Up (any limit): the whole window; text by reason, the next opening time when there is one.
const TIMEUP_TEXT = {
  limit: "You've used all your screen time for today.",
  window: "22 Web is closed right now. It's outside your allowed hours.",
  app_off: '22 Web is turned off for you right now.',
  app_rules: "22 Web isn't allowed right now. Its time for today is used up.",
};
function renderTimeUp(tu) {
  document.body.classList.toggle('timesup', !!tu);
  $('timesup').hidden = !tu;
  if (!tu) return;
  $('tu-msg').textContent = TIMEUP_TEXT[tu.why] || 'There is no time left right now.';
  $('tu-next').textContent = tu.next ? `Opens again: ${whenText(tu.next)}` : '';
}
$('tu-parent').onclick = () => openParent();
$('coverback').onclick = () => api.coverBack();

api.onState((s) => {
  state = s;
  render();
});
api.onFocusAddress(() => {
  $('address').focus();
  $('address').select();
});

$('newtab').onclick = () => api.newTab();
$('back').onclick = () => api.back();
$('forward').onclick = () => api.forward();
$('home').onclick = () => api.home();
$('menu').onclick = () => api.openMenu();
$('reload').onclick = () => {
  const active = state.tabs.find((t) => t.id === state.activeTabId);
  active && active.loading ? api.stop() : api.reload();
};
$('address').onfocus = () => {
  editingAddress = true;
  setTimeout(() => $('address').select(), 0);
};
$('address').onblur = () => {
  editingAddress = false;
  render();
};
$('addressform').onsubmit = (e) => {
  e.preventDefault();
  const v = $('address').value;
  $('address').blur();
  api.go(v);
};
$('address').onkeydown = (e) => {
  if (e.key === 'Escape') $('address').blur();
};

// ---------- sign-in gate ----------
const gateEl = $('gate');
let gstate = { step: 'loading' };

function showGate(g) {
  gstate = g;
  const gated = g.step !== 'ready';
  document.body.classList.toggle('gated', gated);
  gateEl.hidden = !gated;
  if (!gated) {
    $('codeinput').value = '';
    return;
  }
  for (const id of ['g-loading', 'g-code', 'g-children']) $(id).hidden = true;
  if (g.step === 'code') {
    $('g-code').hidden = false;
    $('codeerr').textContent = g.error || '';
    $('codego').disabled = !!g.busy;
    $('codego').textContent = g.busy ? 'Connecting…' : 'Connect';
    $('codeinput').disabled = !!g.busy;
    if (!g.busy) setTimeout(() => $('codeinput').focus(), 0);
  } else if (g.step === 'children') {
    $('g-children').hidden = false;
    $('kidserr').textContent = g.busy ? 'Loading…' : g.error || '';
    $('kidsretry').hidden = !!g.busy || !g.error || g.children.length > 0;
    $('kids').replaceChildren(
      ...g.children.map((c) => {
        const b = el('button', { className: 'kid', type: 'button', disabled: !!g.busy });
        b.style.setProperty('--kc', c.color);
        const av = c.img
          ? el('img', { className: 'av', src: c.img, alt: '' })
          : el('div', { className: 'av', textContent: (c.name || '?').slice(0, 1).toUpperCase() });
        if (c.img) av.onerror = () => av.replaceWith(el('div', { className: 'av', textContent: (c.name || '?').slice(0, 1).toUpperCase() }));
        b.append(av, el('span', { className: 'nm', textContent: c.name }));
        b.onclick = () => api.gate.pick(c.id).then(showGate);
        return b;
      })
    );
  } else {
    $('g-loading').hidden = false;
  }
}
api.gate.onState(showGate);
api.gate.get().then(showGate);

$('codeform').onsubmit = async (e) => {
  e.preventDefault();
  const code = $('codeinput').value.replace(/\D/g, '');
  $('codeinput').value = '';
  showGate({ ...gstate, busy: true, error: '' });
  showGate(await api.gate.redeem(code));
};
$('codeinput').oninput = () => {
  $('codeinput').value = $('codeinput').value.replace(/\D/g, '').slice(0, 6);
};
$('kidsretry').onclick = async () => showGate(await api.gate.retry());
$('gsignout').onclick = async () => showGate(await api.gate.signOut());

// ---------- parent area ----------
const parentEl = $('parent');
let pLevel = 'none'; // 'none' | 'nopin' | 'full'

function showParentSection(which) {
  $('p-pin').hidden = which !== 'pin';
  $('p-main').hidden = which !== 'main';
}

function showAccount(email) {
  $('p-account').textContent = email ? `Signed in as ${email}` : '';
}

async function openParent() {
  pLevel = 'none';
  api.setPanel(true);
  parentEl.hidden = false;
  showParentSection('pin');
  $('parenttitle').textContent = parentTitle(''); // no stale name; the current child's name is filled in below
  $('pinerr').textContent = '';
  $('nopinactions').hidden = true;
  $('pininput').value = '';
  $('pininput').disabled = false;
  showAccount('');
  try {
    const info = await api.parent.info();
    showAccount(info && info.email);
    $('parenttitle').textContent = parentTitle(info && info.student && info.student.name); // "Parent area: <child>"
  } catch { /* leave blank */ }
  setTimeout(() => $('pininput').focus(), 0);
}

async function closeParent() {
  parentEl.hidden = true;
  pLevel = 'none';
  $('h-rows').replaceChildren();
  $('s-body').replaceChildren();
  $('pininput').value = '';
  await api.parent.lock();
  api.setPanel(false);
}

$('pinform').onsubmit = async (e) => {
  e.preventDefault();
  const pin = $('pininput').value;
  $('pininput').value = '';
  const r = await api.parent.verify(pin);
  if (r.ok) {
    pLevel = 'full';
    if (r.email) showAccount(r.email);
    $('p-who').textContent = `Showing ${r.student.name || 'this student'}'s browsing on this computer.`;
    showParentSection('main');
    pickTab('history');
    return;
  }
  $('pinerr').textContent = r.error || 'That PIN is not right.';
  $('nopinactions').hidden = !r.noPin;
  if (r.noPin) pLevel = 'nopin';
};

function pickTab(name) {
  for (const b of document.querySelectorAll('.subtab')) b.classList.toggle('active', b.dataset.tab === name);
  $('t-history').hidden = name !== 'history';
  $('t-stats').hidden = name !== 'stats';
  $('t-child').hidden = name !== 'child';
  $('t-settings').hidden = name !== 'settings';
  if (name === 'settings') loadSettings();
  if (name === 'history') loadHistory();
  if (name === 'stats') loadStats();
}
for (const b of document.querySelectorAll('.subtab')) b.onclick = () => pickTab(b.dataset.tab);

const pad2 = (n) => String(n).padStart(2, '0');
const hhmm = (ts) => {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};

let historyTimer = null;
async function loadHistory() {
  const r = await api.parent.history({ day: $('h-range').value || null, text: $('h-text').value, limit: 500 });
  if (r.error) return showParentSection('pin');
  const days = new Set(r.rows.map((x) => x.date));
  if ($('h-range').options.length === 1) {
    // first load: offer the last 30 days
    const now = Date.now();
    for (let i = 0; i < 30; i++) {
      const d = new Date(now - i * 86400000);
      const v = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      $('h-range').append(el('option', { value: v, textContent: i === 0 ? `Today (${v})` : v }));
    }
  }
  let last = '';
  const nodes = [];
  for (const row of r.rows) {
    if (row.date !== last) {
      last = row.date;
      nodes.push(el('div', { className: 'row t', textContent: row.date }));
    }
    nodes.push(
      el('div', { className: 'row' },
        el('div', { className: 't' }, hhmm(row.ts), el('span', { className: 'k' + (row.kind === 'blocked' ? ' blocked' : ''), textContent: row.kind })),
        el('div', { className: 'ti', textContent: row.title || row.host }),
        el('div', { className: 'u', textContent: row.url }))
    );
  }
  $('h-rows').replaceChildren(...(nodes.length ? nodes : [el('div', { className: 'row t', textContent: 'No history for this selection.' })]));
  $('h-note').textContent = r.rows.length >= 500 ? 'Showing the newest 500. Pick a day or search to narrow it down.' : `${days.size ? r.rows.length : 0} entries.`;
}
$('h-range').onchange = loadHistory;
$('h-text').oninput = () => {
  clearTimeout(historyTimer);
  historyTimer = setTimeout(loadHistory, 250);
};

async function loadStats() {
  const r = await api.parent.stats({ days: Number($('s-days').value) });
  if (r.error) return showParentSection('pin');
  const dayTable = el('table', { className: 'stats' },
    el('thead', {}, el('tr', {}, el('th', { textContent: 'Day' }), el('th', { className: 'n', textContent: 'Active time' }), el('th', { className: 'n', textContent: 'Pages' }), el('th', { className: 'n', textContent: 'Blocked' }))),
    el('tbody', {}, ...r.perDay.map((d) => el('tr', {}, el('td', { textContent: d.date }), el('td', { className: 'n', textContent: fmt(d.seconds) }), el('td', { className: 'n', textContent: String(d.pageViews) }), el('td', { className: 'n', textContent: String(d.blocked) })))));
  const siteTable = (sites) =>
    el('table', { className: 'stats' },
      el('thead', {}, el('tr', {}, el('th', { textContent: 'Site' }), el('th', { textContent: 'Category' }), el('th', { className: 'n', textContent: 'Time' }), el('th', { className: 'n', textContent: 'Visits' }))),
      el('tbody', {}, ...sites.map((x) => el('tr', {}, el('td', { textContent: x.host }), el('td', { textContent: LABELS[x.category] || x.category }), el('td', { className: 'n', textContent: fmt(x.seconds) }), el('td', { className: 'n', textContent: String(x.visits) })))));
  const parts = [
    el('p', { className: 'big', textContent: `${fmt(r.totals.seconds)} active · ${r.totals.pageViews} pages` }),
    el('h3', { textContent: 'Per day' }),
    r.perDay.length ? dayTable : el('p', { className: 'fine', textContent: 'No activity recorded in this period.' }),
    el('h3', { textContent: 'Top sites (whole period)' }),
    r.totals.sites.length ? siteTable(r.totals.sites) : el('p', { className: 'fine', textContent: '—' }),
  ];
  for (const d of r.perDay.slice(0, 14)) if (d.sites.length) parts.push(el('h3', { textContent: `Sites on ${d.date}` }), siteTable(d.sites));
  $('s-body').replaceChildren(...parts);
}
$('s-days').onchange = loadStats;

const whenText = (ms) => {
  const d = new Date(ms);
  const same = d.toDateString() === new Date().toDateString();
  return (same ? '' : d.toLocaleDateString([], { weekday: 'long' }) + ' ') + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
};
async function loadSettings() {
  const r = await api.parent.settings();
  if (r.error) return showParentSection('pin');
  for (const sel of document.querySelectorAll('[data-access]')) sel.value = r.access[sel.dataset.access] || 'allow';
  const t = r.time;
  const used = `Used today: ${t.usedHere} min on this computer` + (t.tablets ? ` + ${t.tablets} min on other devices` : '') + '.';
  const why = { window: 'Outside the allowed hours.', limit: 'The daily limit is used up.', app_off: '22 Web is turned off for this child in Ed22.', app_rules: "22 Web's rules in Ed22 don't allow it right now." };
  let now;
  if (!t.allowed) now = `${why[t.why] || 'Out of time.'}${t.next ? ' Next: ' + whenText(t.next) + '.' : ''}`;
  else if (t.why === 'extra') now = `Extra time until ${whenText(t.extraUntil)}.`;
  else now = t.left === null ? 'No limit right now.' : `${t.left} min left today.`;
  $('st-now').textContent = `${now} ${used}${t.loadedAt ? '' : ' (Settings not loaded from Ed22 yet.)'}`;
  loadUpdate();
}
for (const sel of document.querySelectorAll('[data-access]')) {
  sel.onchange = async () => {
    const r = await api.parent.setAccess(sel.dataset.access, sel.value);
    if (r.error === 'locked') return showParentSection('pin');
    $('st-msg').textContent = r.ok ? 'Saved. Pages that already have access keep it until they are reloaded.' : 'Could not save.';
  };
}
$('st-more').onclick = async () => {
  const r = await api.parent.moreTime();
  if (r.error === 'locked') return showParentSection('pin');
  $('st-msg').textContent = r.ok ? `30 more minutes, until ${whenText(r.until)}.` : 'Could not add time.';
  loadSettings();
};

// 22 Web version and updates (Settings tab). Polls while a check, download or install is running.
let upTimer = null, upUrl = '';
function showUpdate(r) {
  clearTimeout(upTimer);
  if (!r || r.error === 'locked') return r && showParentSection('pin');
  $('up-version').textContent = `22 Web ${r.version}`;
  $('up-status').textContent = r.restarting ? 'Restarting to install the update…' : r.text;
  $('up-check').hidden = !r.canCheck;
  $('up-restart').hidden = !r.canRestart || !!r.restarting;
  upUrl = r.releaseUrl || '';
  $('up-release').hidden = !upUrl;
  if (/^(Checking|Downloading|Installing)/.test(r.text) && !parentEl.hidden) upTimer = setTimeout(async () => showUpdate(await api.parent.update()), 1000);
}
async function loadUpdate() { showUpdate(await api.parent.update()); }
$('up-check').onclick = async () => { $('up-check').hidden = true; showUpdate(await api.parent.checkUpdate()); };
$('up-restart').onclick = async () => { $('up-restart').hidden = true; showUpdate(await api.parent.restartUpdate()); };
$('up-release').onclick = () => { if (upUrl) api.parent.openRelease(upUrl); };

const leaveWith = async (fn) => {
  const r = await fn();
  if (r && r.error === 'locked') return showParentSection('pin');
  parentEl.hidden = true;
  if (r && r.step) showGate(r);
};
$('p-switch').onclick = () => leaveWith(api.parent.switchChild);
$('p-signout').onclick = () => leaveWith(api.parent.signOut);
$('np-switch').onclick = () => leaveWith(api.parent.switchChild);
$('np-signout').onclick = () => leaveWith(api.parent.signOut);

$('parentbtn').onclick = openParent;
$('closeparent').onclick = closeParent;
parentEl.addEventListener('click', (e) => {
  if (e.target === parentEl) closeParent();
});
document.addEventListener('keydown', (e) => e.key === 'Escape' && !parentEl.hidden && closeParent());
