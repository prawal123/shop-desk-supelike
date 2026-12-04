import './style.css';
import { localDB, getLocalDB } from './localStore.js';
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera';
import { Share } from '@capacitor/share';
import { Capacitor } from '@capacitor/core';

const app = document.querySelector('#app');

/* ------------------------------------------------------------------ state */
let session = null, profile = null, employee = null;
let activeAttendance = null, breakRows = [];
let currentTab = 'home';
// admin data (for the date being viewed)
let employees = [], dayAttendance = [], dayBreaks = [], daySales = [], dayTargets = [], allTargets = [];
// employee data
let mySales = null, myTargets = [], myHistory = { attendance: [], sales: [] };
let editingSales = false;
let busy = false;     // blocks double taps on important buttons
let dirty = false;    // user is typing in a form: do not wipe it with a background refresh

/* ---------------------------------------------------------------- helpers */
// The shop runs on Indian time (IST = UTC+5:30, no daylight saving). Using the device/UTC date
// caused wrong dates between midnight and 5:30 AM, so everything uses IST explicitly.
const IST_MS = 5.5 * 3600e3;
const today = () => new Date(Date.now() + IST_MS).toISOString().slice(0, 10);
let viewDate = today();

const money = n => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(Number(n || 0));
const asDate = d => (typeof d === 'string' && d.length === 10) ? new Date(d + 'T00:00:00+05:30') : new Date(d);
const dateLabel = d => asDate(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
const timeLabel = d => new Date(d).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isAdmin = () => profile?.role === 'admin';
const sum = (rows, f) => rows.reduce((s, x) => s + Number(f(x) || 0), 0);
const initials = (name = 'Shop') => name.split(/\s+/).filter(Boolean).slice(0, 2).map(x => x[0]).join('').toUpperCase() || 'S';
const activeEmployees = () => employees.filter(e => e.active);
const empName = id => employees.find(e => e.id === id)?.full_name || 'Employee';

function duration(ms) {
  const total = Math.max(0, Math.floor(ms / 60000));
  return `${Math.floor(total / 60)}h ${String(total % 60).padStart(2, '0')}m`;
}

class Cancelled extends Error {}

function friendly(e) {
  const m = String(e?.message || e || 'Something went wrong');
  if (/duplicate key/i.test(m)) return 'This record already exists.';
  if (/invalid login credentials/i.test(m)) return 'Wrong email or password.';
  return m;
}

function toast(message, type = 'info') {
  let box = document.querySelector('#toasts');
  if (!box) { box = document.createElement('div'); box.id = 'toasts'; box.setAttribute('aria-live', 'polite'); document.body.append(box); }
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  box.append(el);
  setTimeout(() => el.remove(), 4500);
}

// Runs an action with a loading spinner on the button, blocks double taps and shows errors nicely.
async function run(btn, fn) {
  if (busy) return;
  busy = true;
  if (btn) { btn.disabled = true; btn.classList.add('loading'); }
  try { await fn(); }
  catch (e) {
    if (e instanceof Cancelled) toast(e.message);
    else { console.error(e); toast(friendly(e), 'error'); }
  } finally {
    busy = false;
    if (btn?.isConnected) { btn.disabled = false; btn.classList.remove('loading'); }
  }
}

function modal(html, extraClass = '') {
  const m = document.createElement('div');
  m.className = 'modal';
  m.innerHTML = `<div class="modal-box ${extraClass}" role="dialog" aria-modal="true">${html}</div>`;
  document.body.append(m);
  return m;
}
function askConfirm(title, text, okLabel = 'Confirm', danger = false) {
  return new Promise(resolve => {
    const m = modal(`<h3>${esc(title)}</h3><p>${esc(text)}</p><div class="modal-actions"><button class="btn secondary" data-no>Cancel</button><button class="btn ${danger ? 'danger-solid' : 'primary'}" data-yes>${esc(okLabel)}</button></div>`);
    const done = v => { m.remove(); resolve(v); };
    m.querySelector('[data-no]').onclick = () => done(false);
    m.querySelector('[data-yes]').onclick = () => done(true);
    m.addEventListener('click', e => { if (e.target === m) done(false); });
  });
}
function askText(title, label, okLabel) {
  return new Promise(resolve => {
    const m = modal(`<h3>${esc(title)}</h3><label for="ask-text">${esc(label)}</label><textarea id="ask-text" rows="3" maxlength="300" placeholder="Type here…"></textarea><div class="modal-actions"><button class="btn secondary" data-no>Cancel</button><button class="btn danger-solid" data-yes>${esc(okLabel)}</button></div>`);
    const done = v => { m.remove(); resolve(v); };
    m.querySelector('[data-no]').onclick = () => done(null);
    m.querySelector('[data-yes]').onclick = () => done(m.querySelector('#ask-text').value.trim());
    m.addEventListener('click', e => { if (e.target === m) done(null); });
    m.querySelector('#ask-text').focus();
  });
}

/* ------------------------------------------------------------ duty maths */
function creditedMs(row = activeAttendance) {
  if (!row?.check_in_at) return 0;
  if (row.check_out_at && row.credited_minutes != null) return row.credited_minutes * 60000;
  const end = row.check_out_at ? new Date(row.check_out_at).getTime() : Date.now();
  const elapsed = Math.max(0, end - new Date(row.check_in_at).getTime());
  const breaks = (breakRows || []).reduce((s, b) => s + ((b.ended_at ? new Date(b.ended_at).getTime() : end) - new Date(b.started_at).getTime()), 0);
  return Math.max(0, elapsed - breaks);
}
const scheduledMs = () => Number(activeAttendance?.scheduled_minutes || 0) * 60000;
const remainingMs = () => Math.max(0, scheduledMs() - creditedMs());
const breakMsToday = () => (breakRows || []).reduce((s, b) => s + ((b.ended_at ? new Date(b.ended_at).getTime() : Date.now()) - new Date(b.started_at).getTime()), 0);
const progressPct = () => scheduledMs() ? Math.min(100, creditedMs() / scheduledMs() * 100) : 0;
function statusLabel() {
  if (!activeAttendance) return 'Not started';
  if (activeAttendance.check_out_at) return 'Duty completed';
  if (breakRows.some(b => !b.ended_at)) return 'On break';
  return 'On duty';
}
// duty minutes for any attendance row (admin tables, history)
function dutyMsFor(rec, rows = []) {
  if (rec.check_out_at && rec.credited_minutes != null) return rec.credited_minutes * 60000;
  if (rec.work_date !== today()) return null; // never closed on an earlier day
  const end = Date.now();
  const br = rows.filter(b => b.attendance_id === rec.id).reduce((s, b) => s + ((b.ended_at ? new Date(b.ended_at).getTime() : end) - new Date(b.started_at).getTime()), 0);
  return Math.max(0, end - new Date(rec.check_in_at).getTime() - br);
}
function attBadge(rec) {
  if (!rec) return '<span class="status neutral">Not started</span>';
  if (!rec.check_out_at && rec.work_date < today()) return '<span class="status danger">Not closed</span>';
  const map = { on_duty: ['On duty', 'success'], on_break: ['On break', 'warning'], completed: ['Completed', 'success'], incomplete: ['Incomplete', 'danger'] };
  const [label, tone] = map[rec.status] || [rec.status, 'neutral'];
  return `<span class="status ${tone}">${label}</span>`;
}
const saleBadge = s => `<span class="status ${s === 'approved' ? 'success' : s === 'rejected' ? 'danger' : 'warning'}">${esc(s || 'pending')}</span>`;
const shareText = s => ({ share_opened: 'Share sheet opened', cancelled: 'Share cancelled', failed: 'Share failed', pending: 'Not shared' }[s] || '—');

/* ------------------------------------------------------------------ icons */
function icon(name) {
  const paths = {
    'grid-2x2': '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    'calendar-check': '<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M16 2v4M8 2v4M3 10h18M8 15l2 2 5-5"/>',
    'chart-no-axes-combined': '<path d="M3 3v18h18M7 14l4-4 4 4 6-7"/>',
    'target': '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
    'users': '<path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM20 8v6M23 11h-6"/>',
    'receipt': '<path d="M4 2h16v20l-4-2-4 2-4-2-4 2zM8 7h8M8 11h8M8 15h5"/>',
    'clock': '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    'log-out': '<path d="M10 17l5-5-5-5M15 12H3M12 3h7a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-7"/>',
    'camera': '<path d="M14 4h-4L8 7H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-4z"/><circle cx="12" cy="13" r="3"/>',
    'coffee': '<path d="M10 2v2M14 2v2M4 8h15v8a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4zM19 10h1a2 2 0 1 1 0 4h-1"/>',
    'arrow-up-right': '<path d="M7 17 17 7M7 7h10v10"/>',
    'check': '<path d="M20 6 9 17l-5-5"/>',
    'x': '<path d="M18 6 6 18M6 6l12 12"/>',
    'image': '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>',
    'refresh': '<path d="M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5"/>',
    'trash': '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>'
  };
  return `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths[name] || ''}</svg>`;
}
function navItems() {
  return isAdmin()
    ? [['home', 'grid-2x2', 'Dashboard'], ['attendance', 'calendar-check', 'Attendance'], ['sales', 'chart-no-axes-combined', 'Sales'], ['targets', 'target', 'Targets'], ['team', 'users', 'Employees']]
    : [['home', 'grid-2x2', 'My day'], ['sales', 'receipt', 'Sales'], ['targets', 'target', 'Target'], ['history', 'clock', 'Records']];
}
function pageTitle() {
  return ({ home: isAdmin() ? 'Overview' : 'My workday', attendance: 'Attendance', sales: 'Sales management', targets: isAdmin() ? 'Sales targets' : 'My target', team: 'Employees', history: 'My records' })[currentTab] || 'Dashboard';
}
// the employee "Sales" tab keeps its own title
const titleFor = () => (!isAdmin() && currentTab === 'sales') ? 'Daily sales' : pageTitle();

/* ------------------------------------------------------------------ render */
function render() {
  if (!session) return renderLogin();
  dirty = false;
  const y = window.scrollY;
  const name = employee?.full_name || profile?.full_name || 'Team member';
  app.innerHTML = `
    <div class="shell">
      <aside class="sidebar">
        <div class="brand"><div class="brand-mark">S</div><div><b>ShopDesk</b><small>Retail operations</small></div></div>
        <div class="side-label">WORKSPACE</div>
        <nav>${navItems().map(([id, ic, label]) => `<button class="nav-item ${currentTab === id ? 'active' : ''}" data-tab="${id}" ${currentTab === id ? 'aria-current="page"' : ''}>${icon(ic)}<span>${label}</span></button>`).join('')}</nav>
        <div class="side-bottom"><div class="user-mini"><div class="avatar">${esc(initials(name))}</div><div><b>${esc(name)}</b><small>${isAdmin() ? 'Administrator' : 'Employee'}</small></div></div><button class="logout" id="logout">${icon('log-out')} Sign out</button></div>
      </aside>
      <main class="main">
        <header class="topbar"><div><div class="eyebrow">${isAdmin() ? 'SHOP OWNER' : 'EMPLOYEE WORKSPACE'}</div><h1>${titleFor()}</h1></div><div class="top-actions"><span class="today-pill">${dateLabel(today())}</span><button class="icon-btn mobile-only" id="logout-top" aria-label="Sign out">${icon('log-out')}</button><div class="avatar">${esc(initials(name))}</div></div></header>
        <section id="page" class="page">${pageContent()}</section>
      </main>
      <nav class="mobile-nav" aria-label="Main">${navItems().map(([id, ic, label]) => `<button class="${currentTab === id ? 'active' : ''}" data-tab="${id}">${icon(ic)}<span>${label}</span></button>`).join('')}</nav>
    </div>`;
  document.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => goTo(b.dataset.tab)));
  document.querySelector('#logout')?.addEventListener('click', () => logout());
  document.querySelector('#logout-top')?.addEventListener('click', () => logout());
  bindPage();
  window.scrollTo(0, y);
}

function renderLogin() {
  app.innerHTML = `<div class="login-wrap"><div class="login-card"><div class="brand centered"><div class="brand-mark">S</div><div><b>ShopDesk</b><small>Employee & sales management</small></div></div><div class="login-intro"><h1>Welcome back</h1><p>Sign in to manage your shop operations.</p></div>
  <form id="login-form"><label for="email">Email address</label><input id="email" name="email" type="email" placeholder="you@shop.com" required autocomplete="username" autocapitalize="none"/>
  <label for="password">Password</label><div class="pw"><input id="password" name="password" type="password" placeholder="Your password" required autocomplete="current-password"/><button type="button" class="pw-toggle" id="pw-toggle">Show</button></div>
  <button class="btn primary full" type="submit">Sign in</button></form>
  <div class="login-foot">First login: <b>admin@shopdesk.local</b> · Password: <b>ShopDesk@123</b></div></div></div>`;
  const pw = document.querySelector('#password');
  document.querySelector('#pw-toggle').addEventListener('click', e => { const show = pw.type === 'password'; pw.type = show ? 'text' : 'password'; e.currentTarget.textContent = show ? 'Hide' : 'Show'; });
  document.querySelector('#login-form').addEventListener('submit', e => {
    e.preventDefault();
    const form = e.currentTarget;
    run(form.querySelector('button[type=submit]'), async () => {
      const sb = getLocalDB(); const fd = new FormData(form);
      const { data, error } = await sb.auth.signInWithPassword({ email: String(fd.get('email')).trim(), password: fd.get('password') });
      if (error) throw error;
      session = data.session;
      try { await loadWorkspace(); } catch (err) { await logout(false); throw err; }
    });
  });
}

/* ------------------------------------------------------------------- data */
function resetState() {
  profile = null; employee = null; activeAttendance = null; breakRows = [];
  employees = []; dayAttendance = []; dayBreaks = []; daySales = []; dayTargets = []; allTargets = [];
  mySales = null; myTargets = []; myHistory = { attendance: [], sales: [] };
  editingSales = false; currentTab = 'home'; viewDate = today();
}
async function loadWorkspace() {
  const sb = getLocalDB();
  const { data: p, error } = await sb.from('profiles').select('*').eq('id', session.user.id).maybeSingle();
  if (error) throw error;
  if (!p) throw new Error('Your account is not set up yet. Ask the shop owner to finish creating your profile.');
  profile = p;
  const { data: e, error: ee } = await sb.from('employees').select('*').eq('profile_id', profile.id).maybeSingle();
  if (ee) throw ee;
  employee = e;
  activeAttendance = null; breakRows = []; mySales = null; myTargets = [];
  if (employee) await loadMyDay();
  if (isAdmin()) { viewDate = today(); await loadAdminData(); }
  render();
}
async function loadMyDay() {
  const sb = getLocalDB(); const d = today();
  const [a, s, t] = await Promise.all([
    sb.from('attendance_records').select('*').eq('employee_id', employee.id).eq('work_date', d).maybeSingle(),
    sb.from('sales_records').select('*').eq('employee_id', employee.id).eq('work_date', d).maybeSingle(),
    sb.from('sales_targets').select('*').eq('employee_id', employee.id).order('period_start', { ascending: false }).limit(20)
  ]);
  for (const r of [a, s, t]) if (r.error) throw r.error;
  activeAttendance = a.data || null; mySales = s.data || null; myTargets = t.data || [];
  breakRows = [];
  if (activeAttendance) {
    const { data: b, error } = await sb.from('break_records').select('*').eq('attendance_id', activeAttendance.id).order('started_at');
    if (error) throw error;
    breakRows = b || [];
  }
}
async function loadAdminData() {
  if (!isAdmin()) return;
  const sb = getLocalDB(); const d = viewDate;
  const [e, a, s, t, at] = await Promise.all([
    sb.from('employees').select('*').order('full_name'),
    sb.from('attendance_records').select('*').eq('work_date', d),
    sb.from('sales_records').select('*').eq('work_date', d).order('created_at', { ascending: false }),
    sb.from('sales_targets').select('*').eq('period_type', 'daily').eq('period_start', d),
    sb.from('sales_targets').select('*').order('period_start', { ascending: false }).order('created_at', { ascending: false }).limit(30)
  ]);
  for (const r of [e, a, s, t, at]) if (r.error) throw r.error;
  employees = e.data || []; dayAttendance = a.data || []; daySales = s.data || []; dayTargets = t.data || []; allTargets = at.data || [];
  dayBreaks = [];
  const ids = dayAttendance.map(x => x.id);
  if (ids.length) {
    const { data: b, error } = await sb.from('break_records').select('*').in('attendance_id', ids);
    if (error) throw error;
    dayBreaks = b || [];
  }
}
async function loadHistory() {
  if (!employee) return;
  const sb = getLocalDB();
  const [a, s] = await Promise.all([
    sb.from('attendance_records').select('*').eq('employee_id', employee.id).order('work_date', { ascending: false }).limit(30),
    sb.from('sales_records').select('*').eq('employee_id', employee.id).order('work_date', { ascending: false }).limit(30)
  ]);
  if (a.error) throw a.error; if (s.error) throw s.error;
  myHistory = { attendance: a.data || [], sales: s.data || [] };
}
async function goTo(tab) {
  currentTab = tab; editingSales = false;
  if (tab === 'home' && isAdmin()) viewDate = today();
  render(); window.scrollTo(0, 0);
  await refreshTab(true);
}
// Reloads the data for the current tab. Background refreshes never wipe a form the user is typing in.
async function refreshTab(silent = true) {
  try {
    if (!session) return;
    if (isAdmin()) await loadAdminData();
    else if (employee) { await loadMyDay(); if (currentTab === 'history') await loadHistory(); }
    if (dirty && silent) return;
    render();
  } catch (e) { if (!silent) throw e; }
}

/* ------------------------------------------------------------------ pages */
function pageContent() {
  if (!isAdmin() && !employee) return '<section class="panel"><div class="empty large">Your employee profile is not linked yet. Please contact the shop owner.</div></section>';
  if (currentTab === 'home') return isAdmin() ? adminHome() : employeeHome();
  if (currentTab === 'attendance') return attendancePage();
  if (currentTab === 'sales') return salesPage();
  if (currentTab === 'targets') return targetsPage();
  if (currentTab === 'team') return teamPage();
  if (currentTab === 'history') return historyPage();
  return employeeHome();
}
function stat(label, value, sub = '', tone = '', live = '') {
  return `<article class="stat-card"><div class="stat-top"><span>${label}</span><span class="stat-dot ${tone}"></span></div><strong ${live ? `data-live="${live}"` : ''}>${value}</strong><small>${sub}</small></article>`;
}
const dayPicker = () => `<label class="date-pick"><span>Date</span><input type="date" id="view-date" value="${viewDate}" max="${today()}"/></label>`;

function adminHome() {
  const act = activeEmployees();
  const reported = sum(daySales.filter(s => s.status !== 'rejected'), s => s.total_amount);
  const approved = sum(daySales.filter(s => s.status === 'approved'), s => s.total_amount);
  const target = sum(dayTargets, t => t.target_amount);
  const pct = target ? Math.min(100, reported / target * 100) : 0;
  const pending = daySales.filter(s => s.status === 'pending').length;
  const hour = Number(new Date().toLocaleString('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' }));
  const greeting = hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening';
  return `<div class="welcome-row"><div><h2>Good ${greeting}, ${esc(profile.full_name || 'Admin')}.</h2><p>Here is what is happening at your shop today.</p></div><button class="btn small secondary" id="refresh">${icon('refresh')} Refresh</button></div>
  <div class="stats-grid">${stat('Active employees', act.length, `${dayAttendance.length} started duty today`)}${stat('Reported sales', money(reported), `${money(approved)} approved`, 'green')}${stat('Sales target', target ? money(target) : '—', target ? 'Daily shop target' : 'No target set for today')}${stat('Target achieved', target ? `${pct.toFixed(0)}%` : '—', target ? `${money(Math.max(0, target - reported))} remaining` : 'Set one in Targets', 'blue')}</div>
  ${pending ? `<div class="notice attention"><b>${pending} sales report${pending > 1 ? 's' : ''} waiting</b><span>Review and approve them so your numbers are verified.</span><button class="text-btn" data-go="sales">Review ${icon('arrow-up-right')}</button></div>` : ''}
  <div class="content-grid"><section class="panel"><div class="panel-head"><div><h3>Today’s sales performance</h3><p>Employee-reported figures (rejected reports are excluded)</p></div><button class="text-btn" data-go="sales">View sales ${icon('arrow-up-right')}</button></div><div class="progress-wrap"><div class="progress-label"><b>${money(reported)}</b><span>${target ? `${money(target)} target` : 'No target set'}</span></div><div class="progress"><i style="width:${pct}%"></i></div><small>${target ? `${pct.toFixed(1)}% of daily target` : 'Set a daily target to track progress'}</small></div><div class="notice"><b>Important</b><span>Reported sales are not verified shop revenue until you approve them.</span></div></section>
  <section class="panel"><div class="panel-head"><div><h3>Team today</h3><p>Who is on duty right now</p></div><button class="text-btn" data-go="attendance">Details ${icon('arrow-up-right')}</button></div>${act.length ? act.slice(0, 6).map(e => `<div class="person-row"><div class="avatar">${esc(initials(e.full_name))}</div><div class="person-info"><b>${esc(e.full_name)}</b><small>${esc(e.employee_code)}</small></div>${attBadge(dayAttendance.find(a => a.employee_id === e.id))}</div>`).join('') : '<div class="empty">No employees added yet.</div>'}</section></div>
  <section class="panel"><div class="panel-head"><div><h3>Quick actions</h3><p>Manage your shop operations</p></div></div><div class="quick-grid"><button class="quick-action" data-go="team"><span class="quick-icon purple">${icon('users')}</span><b>Manage employees</b><small>Add and manage staff accounts</small></button><button class="quick-action" data-go="attendance"><span class="quick-icon blue">${icon('calendar-check')}</span><b>Attendance records</b><small>Review shifts and photos</small></button><button class="quick-action" data-go="targets"><span class="quick-icon orange">${icon('target')}</span><b>Set sales targets</b><small>Daily, monthly and yearly</small></button></div></section>`;
}

function employeeHome() {
  const status = statusLabel();
  const activeBreak = breakRows.find(b => !b.ended_at);
  const dailyTarget = myTargets.find(t => t.period_type === 'daily' && t.period_start === today());
  const done = activeAttendance?.check_out_at;
  const shiftMsg = done ? `<div class="notice ${activeAttendance.status === 'completed' ? '' : 'attention'}"><b>${activeAttendance.status === 'completed' ? 'Duty complete' : 'Short duty'}</b><span>You worked ${duration(creditedMs())} of ${duration(scheduledMs())} today. Opening: ${shareText(activeAttendance.opening_share_status)} · Closing: ${shareText(activeAttendance.closing_share_status)}.</span></div>` : '';
  return `<div class="welcome-row"><div><h2>Hello, ${esc(employee?.full_name || profile.full_name || 'there')} 👋</h2><p>Stay focused. Your workday at a glance.</p></div><span class="status ${status === 'On duty' || status === 'Duty completed' ? 'success' : status === 'On break' ? 'warning' : 'neutral'}">${status}</span></div>
  <div class="stats-grid employee-stats">${stat('Credited duty', duration(creditedMs()), 'Breaks excluded', 'blue', 'credited')}${stat('Duty remaining', activeAttendance ? duration(remainingMs()) : '—', 'Based on your assigned schedule', 'orange', 'remaining')}${stat('Today’s target', dailyTarget ? money(dailyTarget.target_amount) : '—', dailyTarget ? `${money(sum(mySales && mySales.status !== 'rejected' ? [mySales] : [], s => s.total_amount))} reported` : 'No target set today', 'green')}</div>
  <section class="panel duty-panel"><div class="panel-head"><div><h3>Duty control</h3><p>Take an opening and closing photo and share it to WhatsApp.</p></div><span class="live-chip"><i></i> Shift status</span></div>
  ${activeAttendance ? `<div class="shift-summary"><div><small>Check-in</small><b>${timeLabel(activeAttendance.check_in_at)}</b></div><div><small>Scheduled</small><b>${duration(scheduledMs())}</b></div><div><small>Break time</small><b data-live="breaktime">${duration(breakMsToday())}</b></div></div><div class="progress thick"><i data-live="progress" style="width:${progressPct()}%"></i></div>` : '<div class="empty large">Your shift has not started. Open the shop to begin your duty.</div>'}
  ${shiftMsg}
  <div class="action-grid">
    <button id="open-shop" class="btn primary" ${activeAttendance ? 'disabled' : ''}>${icon('camera')} OPEN SHOP</button>
    <button id="break-action" class="btn ${activeBreak ? 'warning-btn' : 'secondary'}" ${!activeAttendance || done ? 'disabled' : ''}>${icon('coffee')} ${activeBreak ? 'END BREAK / RESUME' : 'START BREAK'}</button>
    <button id="close-shop" class="btn danger" ${!activeAttendance || done || activeBreak ? 'disabled' : ''}>${icon('camera')} CLOSE SHOP</button>
  </div>${activeBreak ? '<p class="microcopy">End your break before you can close the shop.</p>' : ''}<p class="microcopy">Event times are recorded on this device. Keep this app installed and back up your data regularly.</p></section>
  <section class="panel"><div class="panel-head"><div><h3>Daily sales report</h3><p>${mySales ? `Today’s report: ${money(mySales.total_amount)}` : 'Submit your sales separately from attendance.'}</p></div><button class="text-btn" data-go="sales">${mySales ? 'View report' : 'Submit sales'} ${icon('arrow-up-right')}</button></div>${mySales ? `<div>${saleBadge(mySales.status)}</div>` : '<div class="notice"><b>Manual reporting</b><span>Enter total sales and payment breakdown at the end of your shift. Your report may require admin approval.</span></div>'}</section>`;
}

function attendancePage() {
  if (!isAdmin()) return '<section class="panel"><h3>Attendance</h3><p>Your own attendance history is available in My records.</p></section>';
  const rows = employees.filter(e => e.active || dayAttendance.some(a => a.employee_id === e.id));
  const onDuty = dayAttendance.filter(a => !a.check_out_at).length, finished = dayAttendance.filter(a => a.check_out_at).length;
  return `<section class="panel"><div class="panel-head wrap"><div><h3>Attendance for ${dateLabel(viewDate)}</h3><p>${onDuty} on duty · ${finished} finished · ${Math.max(0, activeEmployees().length - dayAttendance.length)} not started</p></div><div class="head-tools">${dayPicker()}<button class="btn small secondary" id="refresh">${icon('refresh')} Refresh</button></div></div>
  <div class="table-wrap"><table class="rtable"><thead><tr><th>Employee</th><th>Employee ID</th><th>Check-in</th><th>Check-out</th><th>Duty time</th><th>Status</th><th>WhatsApp</th></tr></thead><tbody>${rows.map(e => {
    const a = dayAttendance.find(x => x.employee_id === e.id); const ms = a ? dutyMsFor(a, dayBreaks) : null;
    return `<tr><td data-label="Employee"><b>${esc(e.full_name)}</b></td><td data-label="Employee ID">${esc(e.employee_code)}</td><td data-label="Check-in">${a ? timeLabel(a.check_in_at) : '—'}</td><td data-label="Check-out">${a?.check_out_at ? timeLabel(a.check_out_at) : '—'}</td><td data-label="Duty time">${ms == null ? '—' : duration(ms)}${a ? ` <small class="muted">/ ${duration(a.scheduled_minutes * 60000)}</small>` : ''}</td><td data-label="Status">${attBadge(a)}</td><td data-label="WhatsApp">${a ? `<button class="btn small secondary" data-photos="${a.id}">Share status</button>` : '—'}</td></tr>`;
  }).join('') || '<tr><td colspan="7">No employees found.</td></tr>'}</tbody></table></div></section>`;
}

function salesPage() {
  if (isAdmin()) {
    const reported = sum(daySales.filter(s => s.status !== 'rejected'), s => s.total_amount);
    const approved = sum(daySales.filter(s => s.status === 'approved'), s => s.total_amount);
    const missing = activeEmployees().filter(e => !daySales.some(s => s.employee_id === e.id));
    return `<section class="panel"><div class="panel-head wrap"><div><h3>Reported sales · ${dateLabel(viewDate)}</h3><p>${money(reported)} reported · ${money(approved)} approved</p></div><div class="head-tools">${dayPicker()}<button class="btn small secondary" id="refresh">${icon('refresh')} Refresh</button></div></div>
    <div class="table-wrap"><table class="rtable"><thead><tr><th>Employee</th><th>Amount</th><th>Bills</th><th>Cash</th><th>UPI</th><th>Card</th><th>Other</th><th>Status</th><th>Action</th></tr></thead><tbody>${daySales.map(s => `<tr><td data-label="Employee">${esc(empName(s.employee_id))}${s.remarks ? `<br><small class="muted">“${esc(s.remarks)}”</small>` : ''}${s.review_note ? `<br><small class="muted">Note: ${esc(s.review_note)}</small>` : ''}</td><td data-label="Amount"><b>${money(s.total_amount)}</b></td><td data-label="Bills">${s.bill_count || 0}</td><td data-label="Cash">${money(s.cash_amount)}</td><td data-label="UPI">${money(s.upi_amount)}</td><td data-label="Card">${money(s.card_amount)}</td><td data-label="Other">${money(s.other_amount)}</td><td data-label="Status">${saleBadge(s.status)}</td><td data-label="Action"><div class="row-actions">${s.status !== 'approved' ? `<button class="btn small success" data-review="${s.id}" data-status="approved">${icon('check')} Approve</button>` : ''}${s.status !== 'rejected' ? `<button class="btn small danger" data-review="${s.id}" data-status="rejected">${icon('x')} Reject</button>` : ''}</div></td></tr>`).join('') || '<tr><td colspan="9">No sales reports submitted for this date.</td></tr>'}</tbody></table></div>
    ${missing.length && daySales.length ? `<div class="notice"><b>Not submitted</b><span>${missing.map(e => esc(e.full_name)).join(', ')}</span></div>` : ''}
    <div class="notice"><b>Verification</b><span>Approving a report marks it as verified. Rejecting lets you leave a reason and the employee can correct and resubmit.</span></div></section>`;
  }
  if (mySales && !editingSales) {
    const s = mySales;
    return `<section class="panel form-panel"><div class="panel-head"><div><h3>Today’s sales report</h3><p>${dateLabel(s.work_date)}</p></div>${saleBadge(s.status)}</div>
    <div class="stats-grid employee-stats">${stat('Total sales', money(s.total_amount), `${s.bill_count} bills`, 'green')}${stat('Cash', money(s.cash_amount))}${stat('UPI', money(s.upi_amount))}${stat('Card / Other', money(Number(s.card_amount) + Number(s.other_amount)))}</div>
    ${s.status === 'rejected' ? `<div class="notice attention"><b>Rejected</b><span>${esc(s.review_note || 'Please check the figures and submit again.')}</span></div>` : ''}
    ${s.status === 'approved' ? '<div class="notice"><b>Approved</b><span>This report is verified and can no longer be changed.</span></div>' : `<div class="form-actions"><button class="btn primary" id="edit-sales">Edit and resubmit</button></div>`}</section>`;
  }
  const v = mySales || {};
  const val = k => v[k] != null && editingSales ? `value="${esc(v[k])}"` : '';
  const zero = k => `value="${v[k] != null && editingSales ? esc(v[k]) : 0}"`;
  return `<section class="panel form-panel"><div class="panel-head"><div><h3>Submit daily sales</h3><p>Enter your sales figures accurately. Submission is linked to your employee ID and date.</p></div></div><form id="sales-form" class="form-grid"><div><label>Employee</label><input value="${esc(employee?.full_name || '')}" disabled/></div><div><label>Date</label><input value="${dateLabel(today())}" disabled/></div>
  <div><label for="f-total">Total sales (₹)</label><input id="f-total" name="total" type="number" inputmode="decimal" min="0" step="0.01" required placeholder="0.00" ${val('total_amount')}/></div><div><label for="f-bills">Number of bills</label><input id="f-bills" name="bills" type="number" inputmode="numeric" min="0" step="1" required placeholder="0" ${val('bill_count')}/></div>
  <div><label for="f-cash">Cash sales (₹)</label><input id="f-cash" name="cash" type="number" inputmode="decimal" min="0" step="0.01" ${zero('cash_amount')}/></div><div><label for="f-upi">UPI sales (₹)</label><input id="f-upi" name="upi" type="number" inputmode="decimal" min="0" step="0.01" ${zero('upi_amount')}/></div>
  <div><label for="f-card">Card sales (₹)</label><input id="f-card" name="card" type="number" inputmode="decimal" min="0" step="0.01" ${zero('card_amount')}/></div><div><label for="f-other">Other payments (₹)</label><input id="f-other" name="other" type="number" inputmode="decimal" min="0" step="0.01" ${zero('other_amount')}/></div>
  <div class="span-2"><div class="hint" id="split-hint" role="status">Payment split must add up to the total.</div></div>
  <div class="span-2"><label for="f-remarks">Remarks (optional)</label><textarea id="f-remarks" name="remarks" rows="3" maxlength="300" placeholder="Any notes for the admin…">${esc(editingSales ? v.remarks : '')}</textarea></div>
  <div class="span-2"><button class="btn primary" type="submit">${editingSales ? 'Resubmit sales report' : 'Submit sales report'}</button></div></form></section>`;
}

function targetsPage() {
  if (!isAdmin()) {
    const d = today();
    const find = (type, start) => myTargets.find(t => t.period_type === type && t.period_start === start);
    const daily = find('daily', d), monthly = find('monthly', d.slice(0, 7) + '-01'), yearly = find('yearly', d.slice(0, 4) + '-01-01');
    const reported = mySales && mySales.status !== 'rejected' ? Number(mySales.total_amount) : 0;
    const pct = daily ? Math.min(100, reported / Number(daily.target_amount) * 100) : 0;
    return `<section class="panel"><div class="panel-head"><div><h3>Today’s target</h3><p>${dateLabel(d)}</p></div></div>${daily ? `<div class="progress-wrap"><div class="progress-label"><b>${money(reported)}</b><span>${money(daily.target_amount)} target</span></div><div class="progress"><i style="width:${pct}%"></i></div><small>${pct.toFixed(0)}% reached${reported ? '' : ' · submit your daily sales to update this'}</small></div>` : '<div class="empty large">No daily target has been set for you today.</div>'}</section>
    <div class="stats-grid employee-stats">${stat('Monthly target', monthly ? money(monthly.target_amount) : '—', 'This month', 'blue')}${stat('Yearly target', yearly ? money(yearly.target_amount) : '—', 'This year', 'orange')}</div>`;
  }
  return `<section class="panel"><div class="panel-head"><div><h3>Target management</h3><p>Create or update employee sales targets. Saving again for the same period replaces the old amount.</p></div></div><form id="target-form" class="form-grid"><div><label for="t-emp">Employee</label><select id="t-emp" name="employee" required>${activeEmployees().map(e => `<option value="${e.id}">${esc(e.full_name)} (${esc(e.employee_code)})</option>`).join('') || '<option value="">No active employees</option>'}</select></div><div><label for="t-period">Target period</label><select id="t-period" name="period"><option value="daily">Daily</option><option value="monthly">Monthly</option><option value="yearly">Yearly</option></select></div><div><label for="t-amount">Target amount (₹)</label><input id="t-amount" name="amount" type="number" inputmode="decimal" min="1" required placeholder="5000"/></div><div><label for="t-start">Start date</label><input id="t-start" name="start" type="date" value="${today()}" required/></div><div class="span-2"><button class="btn primary" type="submit">Save target</button></div></form></section>
  <section class="panel"><div class="panel-head"><div><h3>Recent targets</h3><p>Latest 30 targets you have set</p></div></div><div class="table-wrap"><table class="rtable"><thead><tr><th>Employee</th><th>Period</th><th>Starts</th><th>Amount</th><th></th></tr></thead><tbody>${allTargets.map(t => `<tr><td data-label="Employee">${esc(empName(t.employee_id))}</td><td data-label="Period">${esc(t.period_type)}</td><td data-label="Starts">${dateLabel(t.period_start)}</td><td data-label="Amount"><b>${money(t.target_amount)}</b></td><td><button class="btn small danger" data-del-target="${t.id}" aria-label="Delete target">${icon('trash')}</button></td></tr>`).join('') || '<tr><td colspan="5">No targets yet.</td></tr>'}</tbody></table></div></section>`;
}

function teamPage() {
  if (!isAdmin()) return '';
  return `<section class="panel"><div class="panel-head"><div><h3>Employee directory</h3><p>${activeEmployees().length} active · ${employees.length - activeEmployees().length} inactive</p></div></div><div class="person-list">${employees.map(e => `<div class="person-row"><div class="avatar">${esc(initials(e.full_name))}</div><div class="person-info"><b>${esc(e.full_name)}</b><small>${esc(e.employee_code)} · ${esc(e.phone || 'No phone')}</small></div><span class="status ${e.active ? 'success' : 'neutral'}">${e.active ? 'Active' : 'Inactive'}</span><button class="btn small secondary" data-toggle-emp="${e.id}">${e.active ? 'Deactivate' : 'Activate'}</button></div>`).join('') || '<div class="empty">No employees yet. Add your first employee below.</div>'}</div></section>
  <section class="panel"><div class="panel-head"><div><h3>Add employee account</h3><p>Create login credentials and assign a default duty duration.</p></div></div><form id="employee-form" class="form-grid"><div><label for="e-name">Full name</label><input id="e-name" name="name" required placeholder="Employee name" autocomplete="off"/></div><div><label for="e-code">Employee ID</label><input id="e-code" name="code" required placeholder="EMP001" autocapitalize="characters" autocomplete="off"/></div><div><label for="e-email">Email / login</label><input id="e-email" name="email" type="email" required placeholder="employee@example.com" autocapitalize="none" autocomplete="off"/></div><div><label for="e-pass">Temporary password</label><input id="e-pass" name="password" type="password" minlength="8" required placeholder="At least 8 characters" autocomplete="new-password"/></div><div><label for="e-phone">Phone (optional)</label><input id="e-phone" name="phone" type="tel" placeholder="Mobile number"/></div><div><label for="e-hours">Duty duration</label><select id="e-hours" name="hours"><option value="480">8 hours</option><option value="600">10 hours</option><option value="660">11 hours</option><option value="720" selected>12 hours</option></select></div><div class="span-2"><button class="btn primary" type="submit">Create employee account</button></div></form><div class="notice"><b>Secure account creation</b><span>Employee login is stored on this device. Deactivating an employee blocks them from starting duty.</span></div></section>`;
}

function historyPage() {
  const { attendance, sales } = myHistory;
  return `<section class="panel"><div class="panel-head"><div><h3>Attendance</h3><p>Your last 30 shifts</p></div></div><div class="table-wrap"><table class="rtable"><thead><tr><th>Date</th><th>Check-in</th><th>Check-out</th><th>Duty time</th><th>Status</th></tr></thead><tbody>${attendance.map(a => { const ms = dutyMsFor(a, []); return `<tr><td data-label="Date">${dateLabel(a.work_date)}</td><td data-label="Check-in">${timeLabel(a.check_in_at)}</td><td data-label="Check-out">${a.check_out_at ? timeLabel(a.check_out_at) : '—'}</td><td data-label="Duty time">${a.credited_minutes != null ? duration(a.credited_minutes * 60000) : (ms == null ? '—' : 'In progress')}</td><td data-label="Status">${attBadge(a)}</td></tr>`; }).join('') || '<tr><td colspan="5">No shifts recorded yet.</td></tr>'}</tbody></table></div></section>
  <section class="panel"><div class="panel-head"><div><h3>Sales reports</h3><p>Your last 30 reports</p></div></div><div class="table-wrap"><table class="rtable"><thead><tr><th>Date</th><th>Total</th><th>Bills</th><th>Status</th><th>Admin note</th></tr></thead><tbody>${sales.map(s => `<tr><td data-label="Date">${dateLabel(s.work_date)}</td><td data-label="Total"><b>${money(s.total_amount)}</b></td><td data-label="Bills">${s.bill_count}</td><td data-label="Status">${saleBadge(s.status)}</td><td data-label="Admin note">${esc(s.review_note || '—')}</td></tr>`).join('') || '<tr><td colspan="5">No sales reports yet.</td></tr>'}</tbody></table></div></section>`;
}

/* ------------------------------------------------------------ photo + share */
async function capturePhoto(purpose) {
  if (!Capacitor.isNativePlatform()) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera is unavailable here. Use the Android app, or open this page over https.');
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }); }
    catch { throw new Error('Camera permission was denied. Allow camera access and try again.'); }
    const m = modal(`<h3>${purpose === 'opening' ? 'Opening' : 'Closing'} photo</h3><video autoplay playsinline muted></video><div class="modal-actions"><button class="btn secondary" data-no>Cancel</button><button class="btn primary" data-yes>Capture photo</button></div>`, 'camera-box');
    const video = m.querySelector('video'); video.srcObject = stream;
    const stop = () => { stream.getTracks().forEach(t => t.stop()); m.remove(); };
    return new Promise((resolve, reject) => {
      m.querySelector('[data-no]').onclick = () => { stop(); reject(new Cancelled('Photo capture cancelled.')); };
      m.querySelector('[data-yes]').onclick = () => {
        if (!video.videoWidth) { toast('Camera is still starting…'); return; }
        const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
        const c = document.createElement('canvas'); c.width = Math.round(video.videoWidth * scale); c.height = Math.round(video.videoHeight * scale);
        c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
        c.toBlob(blob => { stop(); blob ? resolve(new File([blob], `${purpose}.jpg`, { type: 'image/jpeg' })) : reject(new Error('Could not capture the photo.')); }, 'image/jpeg', .75);
      };
    });
  }
  try {
    // Capture a temporary camera photo for sharing; do not save it to the gallery or app storage.
    const photo = await Camera.getPhoto({ quality: 70, width: 1280, height: 1280, correctOrientation: true, allowEditing: false, resultType: CameraResultType.Uri, source: CameraSource.Camera, saveToGallery: false });
    return { webPath: photo.webPath, path: photo.path, format: photo.format };
  } catch (e) {
    if (/cancel/i.test(e?.message || '')) throw new Cancelled('Photo capture cancelled.');
    throw e;
  }
}
async function shareToWhatsApp(photo, purpose, timestamp) {
  const stamp = new Date(timestamp);
  const title = purpose === 'opening' ? 'Shop opening' : 'Shop closing';
  const msg = `${purpose === 'opening' ? 'SHOP OPENED' : 'SHOP CLOSED'}\nEmployee: ${employee.full_name}\nEmployee ID: ${employee.employee_code}\nDate: ${dateLabel(stamp)}\nTime: ${timeLabel(stamp)}\n${purpose === 'opening' ? 'Opening attendance confirmed.' : 'Closing attendance submitted.'}`;
  try {
    if (Capacitor.isNativePlatform()) {
      // Android needs the real file path (file://…), not the webview URL
      await Share.share({ title, text: msg, ...(photo.path ? { files: [photo.path] } : {}), dialogTitle: 'Send shop report to WhatsApp group' });
    } else if (photo instanceof File && navigator.canShare?.({ files: [photo] })) {
      await navigator.share({ title, text: msg, files: [photo] });
    } else return 'failed';
    return 'share_opened';
  } catch (e) {
    if (/cancel|abort/i.test(`${e?.message} ${e?.name}`)) return 'cancelled';
    console.warn('WhatsApp share failed', e);
    return 'failed';
  }
}
// Record the WhatsApp share-sheet result locally.
async function saveShareStatus(attendanceId, kind, status) {
  const { error } = await getLocalDB().rpc('set_share_status', { p_attendance_id: attendanceId, p_kind: kind, p_status: status });
  if (error) console.warn('Share status not saved:', error.message);
}
async function recordAction(action, attendanceId, metadata = {}) {
  const { error } = await getLocalDB().from('activity_logs').insert({ employee_id: employee.id, attendance_id: attendanceId, action, metadata });
  if (error) console.warn('Activity log:', error.message);
}

/* ----------------------------------------------------------------- actions */
async function openShop() {
  if (!employee) throw new Error('Your employee profile is not linked. Contact the admin.');
  if (activeAttendance) throw new Error('Your shift for today has already started.');
  const photo = await capturePhoto('opening');
  const sb = getLocalDB();
  // Keep the photo only in memory for WhatsApp sharing; do not save it locally.
  const { data: attendanceId, error } = await sb.rpc('start_shift', { p_opening_photo_path: null });
  if (error) throw error;
  const { data: att } = await sb.from('attendance_records').select('check_in_at').eq('id', attendanceId).maybeSingle();
  await recordAction('shop_opened', attendanceId);
  await loadMyDay(); render(); // show the started shift right away, even if sharing fails
  const shareStatus = await shareToWhatsApp(photo, 'opening', att?.check_in_at || new Date());
  await saveShareStatus(attendanceId, 'opening', shareStatus);
  toast(shareStatus === 'share_opened' ? 'Opening saved. Choose your shop WhatsApp group and tap Send.' : 'Opening saved. WhatsApp sharing was not completed.', 'success');
  await loadMyDay(); render();
}
async function closeShop() {
  if (!activeAttendance || activeAttendance.check_out_at) throw new Error('There is no active shift to close.');
  const left = remainingMs();
  const ok = await askConfirm('Close the shop?', left > 60000 ? `You still have ${duration(left)} of duty remaining. Closing now will mark today as incomplete.` : 'This ends your duty for today. Next you will take the closing photo.', 'Take photo & close', true);
  if (!ok) return;
  const photo = await capturePhoto('closing');
  const sb = getLocalDB();
  // Keep the photo only in memory for WhatsApp sharing; do not save it locally.
  const { data: closed, error } = await sb.rpc('close_shift', { p_closing_photo_path: null });
  if (error) throw error;
  const { data: att } = await sb.from('attendance_records').select('check_out_at').eq('id', closed.attendance_id).maybeSingle();
  await recordAction('shop_closed', closed.attendance_id, { credited_minutes: closed.credited_minutes });
  await loadMyDay(); render();
  const shareStatus = await shareToWhatsApp(photo, 'closing', att?.check_out_at || new Date());
  await saveShareStatus(closed.attendance_id, 'closing', shareStatus);
  toast(shareStatus === 'share_opened' ? 'Closing saved. Choose your shop WhatsApp group and tap Send.' : 'Closing saved. WhatsApp sharing was not completed.', 'success');
  await loadMyDay(); render();
}
async function breakAction() {
  const active = breakRows.find(b => !b.ended_at);
  const { error } = await getLocalDB().rpc(active ? 'end_break' : 'start_break');
  if (error) throw error;
  await loadMyDay(); render();
  toast(active ? 'Break ended. Duty timer resumed.' : 'Break started. Duty timer paused.', 'success');
}
async function submitSales(form) {
  const fd = new FormData(form);
  const n = k => Number(fd.get(k) || 0);
  const total = n('total'), cash = n('cash'), upi = n('upi'), card = n('card'), other = n('other'), bills = Math.round(n('bills'));
  if (Math.abs(total - (cash + upi + card + other)) > 0.01) throw new Error(`Payment breakdown must equal total sales (difference: ${money(Math.abs(total - (cash + upi + card + other)))}).`);
  const { error } = await getLocalDB().rpc('submit_sales', { p_total: total, p_bills: bills, p_cash: cash, p_upi: upi, p_card: card, p_other: other, p_remarks: fd.get('remarks') || '' });
  if (error) throw error;
  try { await recordAction('sales_submitted', activeAttendance?.id, { total_amount: total }); } catch { /* optional log */ }
  editingSales = false;
  await loadMyDay(); render();
  toast('Sales report submitted for admin review.', 'success');
}
async function createEmployee(form) {
  const fd = new FormData(form), sb = getLocalDB();
  const { data, error } = await sb.functions.invoke('create-employee', { body: {
    full_name: fd.get('name'), employee_code: fd.get('code'), email: fd.get('email'),
    password: fd.get('password'), phone: fd.get('phone'), scheduled_minutes: Number(fd.get('hours'))
  } });
  if (error) { // the real reason is inside the response body
    let msg = error.message;
    try { const body = await error.context.json(); if (body?.error) msg = body.error; } catch { /* keep generic message */ }
    throw new Error(msg);
  }
  if (data?.error) throw new Error(data.error);
  toast('Employee account created. Share the login details securely.', 'success');
  await loadAdminData(); render();
}
async function saveTarget(form) {
  const fd = new FormData(form), sb = getLocalDB();
  const start = fd.get('start'), period = fd.get('period'), amount = Number(fd.get('amount'));
  if (!fd.get('employee')) throw new Error('Add an employee first.');
  if (!(amount > 0)) throw new Error('Target amount must be more than zero.');
  const periodStart = period === 'daily' ? start : period === 'monthly' ? `${start.slice(0, 7)}-01` : `${start.slice(0, 4)}-01-01`;
  const { error } = await sb.from('sales_targets').upsert({ employee_id: fd.get('employee'), period_type: period, period_start: periodStart, target_amount: amount }, { onConflict: 'employee_id,period_type,period_start' });
  if (error) throw error;
  toast('Sales target saved.', 'success'); await loadAdminData(); render();
}
async function reviewSale(id, status) {
  let note = null;
  if (status === 'rejected') {
    note = await askText('Reject this report', 'Reason (the employee will see this)', 'Reject report');
    if (note === null) return;
  } else if (!(await askConfirm('Approve this report?', 'It will be counted as verified sales.', 'Approve'))) return;
  const { error } = await getLocalDB().from('sales_records').update({ status, review_note: note || null, reviewed_at: new Date().toISOString() }).eq('id', id);
  if (error) throw error;
  toast(status === 'approved' ? 'Sales approved.' : 'Sales rejected.', 'success');
  await loadAdminData(); render();
}
async function viewPhotos(id) {
  const rec = dayAttendance.find(x => x.id === id); if (!rec) return;
  const m = modal(`<h3>${esc(empName(rec.employee_id))} · ${dateLabel(rec.work_date)}</h3><div class="notice"><b>Photos are not stored in the app.</b><span>Opening and closing photos are shared through WhatsApp. Check the shop WhatsApp group to view them.</span></div><div class="modal-actions"><button class="btn secondary" data-no>Close</button></div>`, 'wide');
  m.querySelector('[data-no]').onclick = () => m.remove();
  m.addEventListener('click', e => { if (e.target === m) m.remove(); });
}

/* ----------------------------------------------------------------- binding */
function bindPage() {
  const on = (sel, ev, fn) => document.querySelector(sel)?.addEventListener(ev, fn);
  on('#open-shop', 'click', e => run(e.currentTarget, openShop));
  on('#close-shop', 'click', e => run(e.currentTarget, closeShop));
  on('#break-action', 'click', e => run(e.currentTarget, breakAction));
  on('#edit-sales', 'click', () => { editingSales = true; render(); });
  on('#sales-form', 'submit', e => { e.preventDefault(); const f = e.currentTarget; run(f.querySelector('[type=submit]'), () => submitSales(f)); });
  on('#target-form', 'submit', e => { e.preventDefault(); const f = e.currentTarget; run(f.querySelector('[type=submit]'), () => saveTarget(f)); });
  on('#employee-form', 'submit', e => { e.preventDefault(); const f = e.currentTarget; run(f.querySelector('[type=submit]'), () => createEmployee(f)); });
  on('#refresh', 'click', e => run(e.currentTarget, async () => { await refreshTab(false); toast('Updated', 'success'); }));
  on('#view-date', 'change', e => { viewDate = e.target.value || today(); run(null, async () => { await loadAdminData(); render(); }); });
  document.querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => goTo(b.dataset.go)));
  document.querySelectorAll('[data-photos]').forEach(b => b.addEventListener('click', () => run(b, () => viewPhotos(b.dataset.photos))));
  document.querySelectorAll('[data-review]').forEach(b => b.addEventListener('click', () => run(b, () => reviewSale(b.dataset.review, b.dataset.status))));
  document.querySelectorAll('[data-del-target]').forEach(b => b.addEventListener('click', () => run(b, async () => {
    if (!(await askConfirm('Delete this target?', 'This cannot be undone.', 'Delete', true))) return;
    const { error } = await getLocalDB().from('sales_targets').delete().eq('id', b.dataset.delTarget);
    if (error) throw error;
    await loadAdminData(); render();
  })));
  document.querySelectorAll('[data-toggle-emp]').forEach(b => b.addEventListener('click', () => run(b, async () => {
    const e = employees.find(x => x.id === b.dataset.toggleEmp); if (!e) return;
    const ok = await askConfirm(e.active ? 'Deactivate employee?' : 'Activate employee?', e.active ? `${e.full_name} will no longer be able to start duty.` : `${e.full_name} will be able to start duty again.`, e.active ? 'Deactivate' : 'Activate', e.active);
    if (!ok) return;
    const { error } = await getLocalDB().from('employees').update({ active: !e.active }).eq('id', e.id);
    if (error) throw error;
    await loadAdminData(); render();
  })));
  // live "does the payment split match the total?" hint
  const sf = document.querySelector('#sales-form');
  if (sf) {
    const hint = sf.querySelector('#split-hint');
    const update = () => {
      const n = k => Number(sf.elements[k].value || 0);
      const diff = n('total') - (n('cash') + n('upi') + n('card') + n('other'));
      if (Math.abs(diff) <= 0.01) { hint.textContent = n('total') ? '✓ Payment split matches the total.' : 'Payment split must add up to the total.'; hint.className = n('total') ? 'hint ok' : 'hint'; }
      else { hint.textContent = diff > 0 ? `${money(diff)} of the total is not yet assigned to a payment type.` : `Payment types are ${money(-diff)} more than the total.`; hint.className = 'hint bad'; }
    };
    sf.addEventListener('input', update); update();
  }
}
// remember that the user is typing, so background refreshes do not erase their form
document.addEventListener('input', e => { if (e.target.closest?.('#page form')) dirty = true; });

async function logout(redirect = true) {
  try { await localDB?.auth.signOut(); } catch { /* ignore */ }
  session = null; resetState();
  if (redirect) renderLogin();
}

/* -------------------------------------------------------------------- boot */
function updateLive() {
  if (!session || isAdmin() || !activeAttendance || activeAttendance.check_out_at) return;
  const set = (k, v) => document.querySelectorAll(`[data-live="${k}"]`).forEach(el => { el.textContent = v; });
  set('credited', duration(creditedMs())); set('remaining', duration(remainingMs())); set('breaktime', duration(breakMsToday()));
  document.querySelectorAll('[data-live="progress"]').forEach(el => { el.style.width = `${progressPct()}%`; });
}
function setupOfflineBanner() {
  // ShopDesk is fully local. No network status is required.
}
async function boot() {
  setupOfflineBanner();
  try {
    const { data } = await localDB.auth.getSession(); session = data.session;
    if (session) await loadWorkspace(); else renderLogin();
  } catch (e) {
    console.error(e);
    toast(friendly(e), 'error');
    await logout();
  }
  localDB.auth.onAuthStateChange((_event, newSession) => {
    if (!newSession && session) { session = null; resetState(); renderLogin(); }
  });
}
boot();
setInterval(updateLive, 20000);

