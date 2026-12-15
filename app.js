'use strict';
const $ = id => document.getElementById(id);
const japi = (path, method, body) => api(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// ---- loading bar: only shows when a call is slow enough to notice ----
let loadCount = 0, loadTimer = null;
function beginLoad() {
  loadCount++;
  if (loadCount === 1) {
    loadTimer = setTimeout(() => {
      const bar = $('loading-bar');
      if (bar) { bar.classList.remove('done'); bar.classList.add('on'); }
    }, 250);
  }
}
function endLoad() {
  loadCount = Math.max(0, loadCount - 1);
  if (loadCount === 0) {
    clearTimeout(loadTimer);
    const bar = $('loading-bar');
    if (bar) { bar.classList.remove('on'); bar.classList.add('done'); }
  }
}
const api = (path, opts) => {
  beginLoad();
  return Backend.api(path, opts).finally(endLoad);
};

// ---- theme: stored choice, otherwise follow the device ----
function applyTheme(dark) {
  document.documentElement.setAttribute('data-bs-theme', dark ? 'dark' : 'light');
  const box = $('theme-dark');
  if (box) box.checked = !!dark;
}
function storedTheme() {
  try { return localStorage.getItem('roux.theme'); } catch (e) { return null; }
}
function initTheme() {
  const stored = storedTheme();
  const dark = stored ? stored === 'dark' : !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  applyTheme(dark);
}

// ---- offline note ----
function updateOnline() {
  const el = $('offline-bar');
  if (el) el.classList.toggle('d-none', navigator.onLine !== false);
}
window.addEventListener('online', updateOnline);
window.addEventListener('offline', updateOnline);
const fmt = n => { if (n === null || n === undefined) return '—'; const v = Number(n); return (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Rows the app writes itself that must not be reshaped by the generic editor:
// a transfer pair, a card payment, a savings deposit/withdrawal. Editing one
// leg or split total would unbalance the pair/ledger, so they render read-only
// (delete the head to undo the whole movement).
const SYS_SOURCES = ['transfer', 'cc_payment', 'savings', 'savings_withdrawal'];
const sysRow = source => SYS_SOURCES.indexOf(source) >= 0;

// Google Drive reports modifiedTime as an RFC3339 string, and Number() of that is
// NaN. Every comparison here used to be "0 > 0", which meant a browser with an
// old cache could decide it was newer than Drive and overwrite it, and polling
// never noticed another device's changes. All Drive timestamps go through this.
const msOf = t => {
  if (typeof t === 'number') return Number.isFinite(t) && t > 0 ? t : 0;
  if (!t) return 0;
  const n = Number(t);
  if (Number.isFinite(n) && n > 0) return n;
  const p = Date.parse(t);
  return Number.isFinite(p) ? p : 0;
};

let categories = [];
let hints = {};
let pkDirty = false;
let REVIEW_CAT = 'Needs Review';
let txOffset = 0, txDone = false;
let allocEnvelopes = [], closeGridLoaded = false;
let envDraft = [];
let dataName = 'budget.db';
let appReady = false;
let saveTimer = null;
let driveSyncTimer = null;
let syncPollTimer = null;
let driveSyncBusy = false;
let driveSyncQueued = false;
let suppressDriveSync = false;
let localDirty = false;
let lastKnownRemoteMod = 0;
let conflictPending = null;   // remote copy moved under unsynced local edits
let undoState = null;         // DB snapshot offered as "Undo" after a delete
let undoTimer = null;
let dailyBackupTried = '';
let idbPromise = null;
let splitModal, editModal, savingsModal, ccPayModal, ccChargeModal, ccSplitModal, ccPaymentModal, interestModal;
let splitTargetId = null;
let editTarget = null;
let savingsData = null;
let savingsMode = 'deposit';
let bucketModal = null;
let bucketEdit = null; // bucket being edited, or null for a new one
let ccData = [];
let ccActive = '';          // a card id as a string, or 'all' for the readout
let ccSummary = null;       // envelope balances, for "if paid today"
let ccPayCard = null;
let ccEditTarget = null;
let ccSplitTarget = null;
let ccPaymentTarget = null; // { cardId, paymentId, amount } while editing a payment

function openIDB() {
  if (!idbPromise) {
    idbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('budget-local', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return idbPromise;
}

async function idbGet(key) {
  const db = await openIDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readonly').objectStore('kv').get(key);
    tx.onsuccess = () => resolve(tx.result);
    tx.onerror = () => reject(tx.error);
  });
}

async function idbSet(key, value) {
  const db = await openIDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite').objectStore('kv').put(value, key);
    tx.onsuccess = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDel(key) {
  const db = await openIDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite').objectStore('kv').delete(key);
    tx.onsuccess = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function scheduleSave() {
  if (!appReady || !Backend.loaded) return;
  localDirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await saveNow();
      scheduleDriveSync();
    } catch (e) {
      console.error('autosave failed', e);
    }
  }, 300);
}

Backend.onChange = scheduleSave;

async function saveNow() {
  if (!Backend.loaded) return;
  const bytes = Backend.exportBinary();
  await idbSet('budget.db', bytes);
  await idbSet('meta', { name: dataName, savedAt: Date.now(), bytes: bytes.byteLength });
  await idbSet('name', dataName);
  await updateDataBar();
}

async function updateDataBar() {
  let meta = null;
  try { meta = await idbGet('meta'); } catch {}
  if (!meta) dataName = (await idbGet('name')) || dataName || 'budget.db';
  $('data-name').textContent = dataName;
  $('data-saved').textContent = meta ? 'Saved ' + new Date(meta.savedAt).toLocaleString() : 'Not saved yet';
}

function showLanding() {
  appReady = false;
  $('landing').classList.remove('d-none');
  $('app').classList.add('d-none');
}

function showApp() {
  $('landing').classList.add('d-none');
  $('app').classList.remove('d-none');
}

function landStatus(msg, cls) {
  const el = $('land-status');
  el.textContent = msg || '';
  el.className = 'small mt-3 text-center ' + (cls || 'text-muted');
}

// Sign-in guard: shown until the user has a valid Google sign-in.
function showSignInScreen(msg, cls) {
  showLanding();
  $('land-desc').textContent = 'Sign in with Google to open your budget. It lives in Google Drive and syncs automatically on every device you sign in on.';
  $('land-signin').classList.remove('d-none');
  $('land-choices').classList.add('d-none');
  $('land-retry').classList.add('d-none');
  const lf = $('land-files');
  if (lf) { lf.innerHTML = ''; lf.classList.add('d-none'); }
  landStatus(msg, cls);
}

// Signed in, but this account has no budget in Drive yet: pick a start.
function showChoiceScreen(msg, cls) {
  showLanding();
  $('land-desc').textContent = 'No budget found in Google Drive for this account yet.';
  $('land-signin').classList.add('d-none');
  $('land-choices').classList.remove('d-none');
  $('land-retry').classList.add('d-none');
  const lf = $('land-files');
  if (lf) { lf.innerHTML = ''; lf.classList.add('d-none'); }
  landStatus(msg, cls);
}

// Drive could not be read at all. Offering "start a new budget" here is what
// produced duplicate files, so this screen offers only a retry.
function showRetryScreen(msg) {
  showLanding();
  $('land-desc').textContent = 'Your budget lives in Google Drive, and Drive could not be read just now.';
  $('land-signin').classList.add('d-none');
  $('land-choices').classList.add('d-none');
  const lf = $('land-files');
  if (lf) { lf.innerHTML = ''; lf.classList.add('d-none'); }
  $('land-retry').classList.remove('d-none');
  landStatus(msg || 'Nothing was changed. Try again in a moment.', 'text-warning');
}

function setSettingsStatus(msg, cls) {
  const el = $('settings-status');
  el.textContent = msg || '';
  el.className = 'small ' + (cls || 'text-muted');
}

// Status line inside the Drive card, next to "Find my budget in Drive".
function setDriveStatus(msg, cls) {
  const el = $('drive-status');
  el.textContent = msg || '';
  el.className = 'small ' + (cls || 'text-muted');
}

// Top-bar sync pill. preset: success | info | warning | danger, or omitted for auto.
function updateSyncStatus(msg, preset) {
  const el = $('sync-pill');
  if (!el) return;
  const cls = { success: 'bg-success', info: 'bg-info text-dark', warning: 'bg-warning text-dark', danger: 'bg-danger' }[preset] || 'bg-secondary';
  if (msg) {
    el.textContent = msg;
    el.className = 'badge ms-2 ' + cls;
    return;
  }
  if (conflictPending) {
    el.textContent = 'Conflict — choose which copy to keep';
    el.className = 'badge ms-2 bg-warning text-dark';
    return;
  }
  if (!Drive.hasRefresh()) {
    el.textContent = 'Not signed in';
    el.className = 'badge ms-2 bg-danger';
    return;
  }
  if (driveSyncBusy) {
    el.textContent = 'Syncing…';
    el.className = 'badge ms-2 ' + (localDirty ? 'bg-info text-dark' : 'bg-secondary');
    return;
  }
  if (localDirty) {
    el.textContent = 'Changes pending — syncing…';
    el.className = 'badge ms-2 bg-warning text-dark';
    return;
  }
  const s = Drive.status();
  if (s.lastPush) {
    el.textContent = 'Synced ' + new Date(s.lastPush).toLocaleTimeString();
    el.className = 'badge ms-2 bg-success';
  } else {
    el.textContent = 'Connected';
    el.className = 'badge ms-2 bg-secondary';
  }
}

// Detailed status line in the Settings tab.
function updateSyncDetail() {
  const s = Drive.status();
  const a = s.account;
  $('sync-account').textContent = a && a.email ? (a.name ? a.name + ' · ' : '') + a.email : (Drive.hasRefresh() ? 'Signed in' : 'Not signed in');
  const signInBtn = $('sync-signin');
  if (signInBtn) signInBtn.classList.toggle('d-none', Drive.tokenValid());
  const t = ts => ts ? new Date(ts).toLocaleString() : '—';
  $('drive-status').textContent = 'Last upload: ' + t(s.lastPush) + '  ·  Last download: ' + t(s.lastPull) + '  ·  Google Drive copy modified: ' + t(s.remoteModified);
}

function cancelDriveSync() {
  if (driveSyncTimer) {
    clearTimeout(driveSyncTimer);
    driveSyncTimer = null;
  }
}

// A failed upload is retried a few times with a growing delay (and immediately
// when the browser comes back online), so an offline edit still reaches Drive.
let driveRetryTimer = null;
let driveRetryCount = 0;
function scheduleDriveRetry() {
  if (driveRetryCount >= 5) return;
  driveRetryCount += 1;
  clearTimeout(driveRetryTimer);
  driveRetryTimer = setTimeout(() => {
    driveRetryTimer = null;
    if (!appReady || !Drive.hasRefresh()) return;
    scheduleDriveSync();
  }, 30000 * driveRetryCount);
}
function clearDriveRetry() {
  driveRetryCount = 0;
  if (driveRetryTimer) { clearTimeout(driveRetryTimer); driveRetryTimer = null; }
}

// Debounced push: after any local change, upload the current budget to Drive.
function scheduleDriveSync() {
  if (suppressDriveSync || !appReady || !Backend.loaded) return;
  if (!Drive.hasRefresh()) return;
  cancelDriveSync();
  driveSyncTimer = setTimeout(runDriveSync, 2000);
}

async function runDriveSync() {
  driveSyncTimer = null;
  if (suppressDriveSync || !appReady || !Backend.loaded) return;
  if (!Drive.hasRefresh()) return;
  if (conflictPending) return; // paused until the user picks a copy
  if (driveSyncBusy) {
    driveSyncQueued = true;
    return;
  }
  driveSyncBusy = true;
  try {
    await saveNow();
    // Another device may have written while this one was editing: never
    // overwrite it silently, ask which copy to keep. Any lookup failure also
    // stops here — pushing without knowing whether a file exists creates a
    // second budget.db, so it must surface as a sync error instead.
    const meta = await Drive.fileMeta(false);
    if (meta && remoteIsNewer(meta.modifiedTime)) {
      conflictPending = { remoteModified: msOf(meta.modifiedTime) };
      $('conflict-banner').classList.remove('d-none');
      updateSyncStatus('Conflict — choose which copy to keep', 'warning');
      return;
    }
    await pushNow();
  } catch (e) {
    if (e.code === 'NOT_SIGNED_IN') {
      updateSyncStatus('Sign-in expired — tap Sign in (Settings)', 'danger');
      return;
    }
    if (e.code === 'PICK_FILE') {
      // Not a transient problem: retrying would just keep failing (and could
      // create a duplicate). The fix is choosing the file in Settings.
      updateSyncStatus(e.message, 'danger');
      return;
    }
    updateSyncStatus('Sync error — ' + e.message + ' (retrying)', 'danger');
    scheduleDriveRetry();
  } finally {
    driveSyncBusy = false;
    if (driveSyncQueued) {
      driveSyncQueued = false;
      scheduleDriveSync();
    }
  }
}

async function pushNow() {
  const m = await Drive.push(Backend.exportBinary());
  lastKnownRemoteMod = msOf(m.modifiedTime) || lastKnownRemoteMod;
  localDirty = false;
  clearDriveRetry();
  updateSyncStatus();
  maybeDailyBackup();
}

function remoteIsNewer(modifiedTime) {
  const m = msOf(modifiedTime);
  return Boolean(m) && lastKnownRemoteMod > 0 && m > lastKnownRemoteMod + 1500;
}

async function resolveConflictKeepMine() {
  conflictPending = null;
  $('conflict-banner').classList.add('d-none');
  driveSyncBusy = true;
  try {
    await saveNow();
    await pushNow();
  }
  catch (e) {
    updateSyncStatus('Sync error — ' + e.message + ' (retrying)', 'danger');
    scheduleDriveRetry();
  } finally { driveSyncBusy = false; }
}

async function resolveConflictTakeTheirs() {
  conflictPending = null;
  $('conflict-banner').classList.add('d-none');
  await pullRemote('Loading the other device\'s copy…');
}

// Daily rolling backup in Drive: one per day, last 7 kept. Best effort only —
// a failed backup never blocks or nags.
async function maybeDailyBackup() {
  try {
    if (!Drive.hasRefresh() || !Backend.loaded) return;
    const today = localDate();
    if (dailyBackupTried === today) return;
    let saved = '';
    try { saved = localStorage.getItem('budget.backup.day') || ''; } catch (e) {}
    if (saved === today) return;
    dailyBackupTried = today;
    const recent = await api('/api/transactions?type=all&limit=1');
    if (!recent.length) return; // nothing worth backing up yet
    const files = await Drive.listBackups();
    const name = 'budget-backup-' + today + '.db';
    if (!files.some(f => f.name === name)) await Drive.uploadBackup(name, Backend.exportBinary());
    const daily = files
      .filter(f => /^budget-backup-\d{4}-\d{2}-\d{2}\.db$/.test(f.name || ''))
      .concat(files.some(f => f.name === name) ? [] : [{ name: name, id: '' }])
      .sort((a, b) => String(b.name).localeCompare(String(a.name)));
    for (const f of daily.slice(7)) {
      if (!f.id) continue;
      try { await Drive.deleteFile(f.id); } catch (e) {}
    }
    try { localStorage.setItem('budget.backup.day', today); } catch (e) {}
  } catch (e) {
    // ignored on purpose
  }
}

function offerUndo(message, bytes) {
  undoState = bytes;
  $('undo-msg').textContent = message;
  $('undo-toast').classList.remove('d-none');
  if (undoTimer) clearTimeout(undoTimer);
  undoTimer = setTimeout(hideUndo, 12000);
}

function hideUndo() {
  undoState = null;
  if (undoTimer) { clearTimeout(undoTimer); undoTimer = null; }
  $('undo-toast').classList.add('d-none');
}

async function undoLastDelete() {
  if (!undoState) return;
  const bytes = undoState;
  hideUndo();
  try {
    await Backend.loadFromBinary(new Uint8Array(bytes));
    await saveNow();
    await enterApp();
    scheduleDriveSync();
  } catch (e) { alert(e.message); }
}

// Pull the latest copy from Drive into the running app.
async function pullRemote(msg) {
  if (driveSyncBusy) return;
  driveSyncBusy = true;
  const prevSuppress = suppressDriveSync;
  suppressDriveSync = true;
  updateSyncStatus(msg || 'Pulling from Google Drive…', 'info');
  try {
    const r = await Drive.pull();
    await Backend.loadFromBinary(new Uint8Array(r.bytes));
    lastKnownRemoteMod = msOf(r.modifiedTime);
    localDirty = false;
    await enterApp();
    updateSyncStatus();
  } catch (e) {
    if (e.code === 'NOT_SIGNED_IN') {
      updateSyncStatus('Sign-in expired — tap Sign in (Settings)', 'danger');
    } else {
      updateSyncStatus('Pull failed — ' + e.message, 'danger');
    }
  } finally {
    suppressDriveSync = prevSuppress;
    driveSyncBusy = false;
  }
}

// Poll Drive while the app is open so other devices' changes arrive in seconds.
function startSyncPolling() {
  stopSyncPolling();
  if (!Drive.hasRefresh()) return;
  syncPollTimer = setInterval(pollRemote, 10000);
}

function stopSyncPolling() {
  if (syncPollTimer) {
    clearInterval(syncPollTimer);
    syncPollTimer = null;
  }
}

async function pollRemote() {
  if (!appReady || !Backend.loaded || !Drive.hasRefresh()) return;
  if (suppressDriveSync || driveSyncBusy || localDirty) return;
  if (document.hidden) return;
  try {
    const meta = await Drive.fileMeta(false);
    if (meta && meta.modifiedTime) {
      const mod = msOf(meta.modifiedTime);
      if (mod > lastKnownRemoteMod) {
        await pullRemote('New changes on another device…');
      } else if (!lastKnownRemoteMod) {
        lastKnownRemoteMod = mod;
      }
    }
    updateSyncStatus(); // clears "sign-in expired" once a silent renewal lands
    clearDriveRetry();
  } catch (e) {
    if (e.code === 'NOT_SIGNED_IN') updateSyncStatus('Sign-in expired — tap Sign in (Settings)', 'danger');
    else if (e.status) updateSyncStatus('Drive error — ' + e.message, 'danger');
    else updateSyncStatus('Offline — retrying…', 'warning');
  }
}

// Manual "Sync" from the top bar: take the newest remote copy, or push ours.
async function manualSync() {
  if (!appReady || !Backend.loaded) return;
  if (!Drive.hasRefresh()) {
    updateSyncStatus('Sign in first', 'danger');
    return;
  }
  if (driveSyncBusy) return;
  try {
    await saveNow();
    localDirty = false;
    const meta = await Drive.fileMeta(true);
    if (meta && meta.modifiedTime && msOf(meta.modifiedTime) > lastKnownRemoteMod) {
      await pullRemote('Syncing…');
    } else {
      driveSyncBusy = true;
      updateSyncStatus('Syncing…', 'info');
      const m = await Drive.push(Backend.exportBinary());
      lastKnownRemoteMod = msOf(m.modifiedTime) || lastKnownRemoteMod;
      updateSyncStatus();
    }
  } catch (e) {
    updateSyncStatus('Sync error — ' + e.message, 'danger');
  } finally {
    driveSyncBusy = false;
  }
}

function downloadBlob(bytes, filename) {
  const blob = new Blob([bytes], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function loadCategories(force) {
  if (!Backend.loaded) return;
  if (categories.length && !force) return;
  categories = await api('/api/categories');
  hints = await api('/api/hints');
  fillCategorySelects();
  updateHintList();
}

function fillCategorySelects() {
  const opts = categories.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  $('add-category').innerHTML = opts;
  $('tx-filter-category').innerHTML = '<option value="">All categories</option>' + opts;
  $('pk-envelopes').innerHTML = categories.map(c => `<option value="${esc(c)}">`).join('');
  fillMergeSelects();
  fillTransferSelects();
}

// From/To pickers on the Categories tab. The review bucket is left out for the
// same reason the backend refuses to merge it: it has no balance to move.
function fillTransferSelects() {
  const from = $('transfer-from'), to = $('transfer-to');
  if (!from || !to) return;
  const list = categories.filter(c => c !== REVIEW_CAT);
  const keep = [from.value, to.value];
  const opts = list.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  from.innerHTML = opts;
  to.innerHTML = opts;
  if (list.includes(keep[0])) from.value = keep[0];
  if (list.includes(keep[1])) to.value = keep[1];
  if (from.value && from.value === to.value) {
    const alt = list.find(c => c !== from.value);
    if (alt) to.value = alt;
  }
  $('transfer-submit').disabled = list.length < 2;
  updateTransferPreview();
}

// "Food $450.00 → $500.00 · Savings $120.00 → $70.00 · Total unchanged"
function updateTransferPreview() {
  const el = $('transfer-preview');
  if (!el) return;
  const from = $('transfer-from').value, to = $('transfer-to').value;
  const amtC = Math.round((parseFloat($('transfer-amount').value) || 0) * 100);
  const bal = name => {
    const e = allocEnvelopes.find(x => x.name === name);
    return e ? e.available : null;
  };
  if (!from || !to) {
    el.textContent = 'Add at least two categories in Settings first.';
    el.className = 'small text-muted';
    return;
  }
  if (amtC <= 0) {
    el.textContent = 'Enter an amount to see what moves.';
    el.className = 'small text-muted';
    return;
  }
  const amt = amtC / 100;
  const a = bal(from), b = bal(to);
  const parts = [];
  if (a !== null) parts.push(`${from} ${fmt(a)} → ${fmt(a - amt)}`);
  if (b !== null) parts.push(`${to} ${fmt(b)} → ${fmt(b + amt)}`);
  const red = (a !== null && a - amt < 0) || (b !== null && b + amt < 0);
  el.innerHTML = esc(parts.join(' · ')) + ' · Total unchanged' +
    (red ? ' — <strong>one of them goes into the red</strong>' : '');
  el.className = 'small ' + (red ? 'text-danger' : 'text-success');
}

// Settings → Categories → merge pickers. The review bucket is left out: it is
// not an envelope, and the backend refuses to merge it.
function fillMergeSelects() {
  const from = $('merge-from'), to = $('merge-to');
  if (!from || !to) return;
  const list = categories.filter(c => c !== REVIEW_CAT);
  const opts = '<option value="">— pick one —</option>' + list.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  const keep = [from.value, to.value];
  from.innerHTML = opts;
  to.innerHTML = opts;
  if (list.includes(keep[0])) from.value = keep[0];
  if (list.includes(keep[1])) to.value = keep[1];
  $('merge-btn').disabled = list.length < 2;
}

function updateHintList() {
  $('hint-list').innerHTML = Object.keys(hints).map(k => `<option value="${esc(k)}">`).join('');
}

function updateReviewName() {
  $('review-name').textContent = REVIEW_CAT;
}

async function loadSummary() {
  await loadCategories();
  const [s, cards] = await Promise.all([api('/api/summary'), api('/api/credit-cards')]);
  ccData = cards;
  $('balance').textContent = fmt(s.balance);
  $('review-count').textContent = s.needs_review.length;
  const unpaid = ccUnpaidMap();
  const names = new Set(s.envelopes.map(e => e.name));
  let unmatched = 0;
  unpaid.forEach((amt, name) => { if (!names.has(name)) unmatched = r2(unmatched + amt); });
  $('envelope-body').innerHTML = s.envelopes.map(e => {
    const over = e.available !== null && e.available < 0;
    const cls = over ? 'over' : '';
    const bal = e.available === null ? '—' : `<span class="${over ? 'neg' : ''}">${fmt(e.available)}</span>`;
    const tag = over ? ' <span class="badge text-bg-danger">over</span>' : '';
    const onCards = e.available === null ? 0 : (unpaid.get(e.name) || 0);
    const row = `<tr class="cat-row ${catClass(e.name)} ${cls}${onCards > 0 ? ' has-cc' : ''}"><td><span class="cat-name ${catClass(e.name)}"><span class="bk-dot"></span>${esc(e.name)}</span>${tag}</td><td class="text-end">${bal}</td></tr>`;
    if (!(onCards > 0)) return row;
    const after = r2(e.available - onCards);
    return row + `<tr class="cat-after ${catClass(e.name)}"><td colspan="2">
      After cards <span class="fw-semibold ${after < 0 ? 'neg' : 'pos'}">${fmt(after)}</span>
      <span>· ${fmt(onCards)} on cards</span>
    </td></tr>`;
  }).join('');
  const totalOnCards = r2([...unpaid.values()].reduce((a, b) => a + b, 0));
  const extra = $('cat-cc-extra');
  if (extra) {
    extra.innerHTML = totalOnCards > 0
      ? (unmatched > 0 ? `<div class="alert alert-info small mb-2">${fmt(unmatched)} of card charges are not tagged to a category in this list. They will come out of <strong>Credit Card</strong> when you pay.</div>` : '') +
        `<div class="small text-muted border-top pt-2">Checking ${fmt(s.balance)} − ${fmt(totalOnCards)} on cards = <strong class="${r2(s.balance - totalOnCards) < 0 ? 'neg' : ''}">${fmt(r2(s.balance - totalOnCards))}</strong> after cards</div>`
      : '';
  }
  allocEnvelopes = s.envelopes.filter(e => e.available !== null);
  updateTransferPreview();
  const catHint = $('cat-hint');
  if (catHint) catHint.classList.toggle('d-none', allocEnvelopes.length > 0);
  if (!closeGridLoaded) {
    const avail = {};
    allocEnvelopes.forEach(e => avail[e.name] = e.available);
    buildCloseGrid(avail);
    loadIncomeChecks();
  }
  await loadReview();
}

async function loadIncomeChecks() {
  const pks = await api('/api/paychecks');
  const byName = {};
  pks.forEach(p => { if (!p.is_budget) byName[p.name] = p; });
  const names = Object.keys(byName).sort((a, b) => a.localeCompare(b));
  const sel = $('add-check');
  sel.innerHTML = '<option value="">— choose a saved check —</option>' + names.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
  sel._templates = byName;
}

function buildIncomeGrid(values) {
  if (!allocEnvelopes.length) {
    $('inc-grid').innerHTML = '<div class="col-12 small text-muted">Add categories in Settings first.</div>';
    return;
  }
  const env = allocEnvelopes.map(e => e.name);
  const extra = values ? Object.keys(values).filter(c => !env.includes(c) && Number(values[c]) !== 0) : [];
  const cats = [...env, ...extra.filter((c, i, a) => a.indexOf(c) === i)];
  $('inc-grid').innerHTML = cats.map(name => {
    const v = values && values[name] != null ? Number(values[name]).toFixed(2) : '';
    const note = env.includes(name) ? '' : ' <span class="text-info">(new category)</span>';
    return `<div class="col-6 col-md-4 col-lg-3"><label class="form-label small mb-0">${esc(name)}${note}</label><input type="number" step="0.01" min="0" class="form-control form-control-sm inc-amt" data-cat="${esc(name)}" value="${v}" placeholder="0.00"></div>`;
  }).join('');
  document.querySelectorAll('#inc-grid .inc-amt').forEach(i => i.addEventListener('input', updateIncTotal));
  updateIncTotal();
}

function incValues() {
  return [...document.querySelectorAll('#inc-grid .inc-amt')]
    .map(i => ({ category: i.dataset.cat, amount: Math.round((parseFloat(i.value) || 0) * 100) / 100 }));
}

function updateIncTotal() {
  const amtC = Math.round((parseFloat($('add-amount').value) || 0) * 100);
  const totalC = incValues().reduce((s, a) => s + Math.round(a.amount * 100), 0);
  const el = $('inc-total');
  if (amtC > 0) {
    const remC = amtC - totalC;
    el.textContent = `Split ${fmt(totalC / 100)} of ${fmt(amtC / 100)} — ${fmt(remC / 100)} left`;
    el.className = 'small ' + (remC === 0 ? 'text-success fw-bold' : (remC < 0 ? 'text-danger fw-bold' : 'text-warning'));
  } else {
    el.textContent = '';
    el.className = 'small';
  }
}

function setIncomeMode(on) {
  $('add-check-wrap').classList.toggle('d-none', !on);
  $('add-cat-wrap').classList.toggle('d-none', on);
  $('add-split-panel').classList.toggle('d-none', !on);
  if (on) {
    const sel = $('add-check');
    if (sel.value && sel._templates && sel._templates[sel.value]) {
      const alloc = {};
      sel._templates[sel.value].allocations.forEach(a => alloc[a.category] = a.amount);
      buildIncomeGrid(alloc);
    } else {
      buildIncomeGrid(null);
    }
  }
  updateIncTotal();
}

function buildCloseGrid(avail) {
  $('close-grid').innerHTML = allocEnvelopes.map(e => `
    <div class="col-6 col-md-4 col-lg-3">
      <label class="form-label small mb-0">${esc(e.name)}</label>
      <input type="number" step="0.01" class="form-control form-control-sm close-amt" data-cat="${esc(e.name)}" value="${Number(avail[e.name] || 0).toFixed(2)}">
    </div>`).join('');
  document.querySelectorAll('#close-grid .close-amt').forEach(i => i.addEventListener('input', updateCloseTotal));
  closeGridLoaded = true;
  updateCloseTotal();
}

async function refreshCloseGrid() {
  const s = await api('/api/summary');
  const avail = {};
  s.envelopes.forEach(e => { if (e.available !== null) avail[e.name] = e.available; });
  buildCloseGrid(avail);
  // An unpaid card is not part of any envelope: it simply waits for the next
  // period. Say so in the close form instead of letting it surprise anyone.
  const owedEl = $('close-owed');
  if (owedEl) {
    const cards = (await api('/api/credit-cards')).filter(c => c.owed > 0);
    owedEl.innerHTML = cards.length
      ? 'Note: ' + cards.map(c => fmt(c.owed) + ' still owed on ' + esc(c.name)).join(', ') +
        ' — it carries into the new period and waits until you pay it.'
      : '';
  }
}

function updateCloseTotal() {
  const totalC = [...document.querySelectorAll('#close-grid .close-amt')].reduce((s, i) => s + Math.round((parseFloat(i.value) || 0) * 100), 0);
  $('close-total').textContent = 'Total to carry forward: ' + fmt(totalC / 100);
}

async function loadReview() {
  if (!categories.length) await loadCategories();
  const txs = await api('/api/transactions?category=' + encodeURIComponent(REVIEW_CAT) + '&type=expense&limit=500');
  if (!txs.length) {
    $('review-body').innerHTML = '<p class="text-success mb-0">Nothing waiting. Everything is categorized.</p>';
    return;
  }
  $('review-body').innerHTML = `<table class="table table-sm mb-0"><thead><tr><th>Date</th><th>Description</th><th class="text-end">Amount</th><th>Assign to</th></tr></thead><tbody>` +
    txs.map(t => {
      const hint = hints[t.description];
      return `<tr class="review-row"><td>${t.date}</td><td>${esc(t.description)}</td><td class="text-end neg">${fmt(Math.abs(t.amount))}</td>
      <td><div class="d-flex flex-wrap align-items-center gap-1">
        <select class="form-select form-select-sm review-assign" data-id="${t.id}" style="max-width:170px">${categories.map(c => `<option value="${esc(c)}" ${c === t.category ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
        <button class="btn btn-outline-secondary btn-sm tx-edit" data-id="${t.id}" data-d="${t.date}" data-n="${esc(t.description)}" data-a="${Math.abs(t.amount)}" data-c="${esc(t.category)}" data-t="expense" data-head="0" title="Edit">✎</button>
        <button class="btn btn-outline-secondary btn-sm tx-split" data-id="${t.id}" data-desc="${esc(t.description)}" data-amt="${Math.abs(t.amount)}">Split</button>
        ${hint ? `<button class="btn btn-outline-info btn-sm tx-hint" data-id="${t.id}" data-cat="${esc(hint)}" title="Suggested from past purchases">→ ${esc(hint)}</button>` : ''}
      </div></td></tr>`;
    }).join('') + '</tbody></table>';
}
async function loadTransactions(reset) {
  if (reset) { txOffset = 0; txDone = false; $('tx-body').innerHTML = ''; }
  if (!Backend.loaded) return;
  await loadCategories();
  const p = new URLSearchParams({ type: $('tx-filter-type').value, limit: 100, offset: txOffset });
  if ($('tx-filter-category').value) p.set('category', $('tx-filter-category').value);
  if ($('tx-search').value) p.set('q', $('tx-search').value);
  if ($('tx-from').value) p.set('date_from', $('tx-from').value);
  if ($('tx-to').value) p.set('date_to', $('tx-to').value);
  const rows = await api('/api/transactions?' + p.toString());
  txOffset += rows.length;
  if (rows.length < 100) txDone = true;
  if (!rows.length) {
    if (reset) $('tx-body').innerHTML = '<tr><td colspan="5" class="text-center text-muted small py-3 tx-empty">Nothing here yet. Add one with the form above, or change the filter.</td></tr>';
    return;
  }

  const inPage = new Set(rows.map(r => r.id));
  const childIds = new Set(rows.filter(r => r.parent_id && inPage.has(r.parent_id)).map(r => r.id));
  const byParent = new Map();
  rows.forEach(r => {
    if (r.parent_id && inPage.has(r.parent_id)) {
      if (!byParent.has(r.parent_id)) byParent.set(r.parent_id, []);
      byParent.get(r.parent_id).push(r);
    }
  });

  const catOpts = c => categories.map(x => `<option value="${esc(x)}" ${x === c ? 'selected' : ''}>${esc(x)}</option>`).join('');
  const headLabel = t => {
    if (t.source === 'transfer') return 'Transfer';
    if (t.source === 'cc_payment') return 'Card payment';
    if (t.source === 'savings' || t.source === 'savings_withdrawal') return 'Savings';
    return t.type === 'income' ? 'Income' : 'Split';
  };
  const rowHtml = t => {
    const sign = t.amount < 0 ? 'neg' : 'pos';
    const parent = t.category === PARENT_MARKER || byParent.has(t.id);
    const readOnly = sysRow(t.source);
    const hint = hints[t.description];
    const catCell = parent
      ? `<td><span class="badge text-bg-light border">${esc(headLabel(t))}</span></td>`
      : readOnly
        ? `<td>${catNameHtml(t.category)}</td>`
        : `<td><select class="form-select form-select-sm tx-cat ${catClass(t.category)}" data-id="${t.id}">${catOpts(t.category)}</select>${t.category === REVIEW_CAT && hint ? `<div class="mt-1"><button class="btn btn-outline-info btn-sm tx-hint" data-id="${t.id}" data-cat="${esc(hint)}" title="Suggested from past purchases">→ ${esc(hint)}</button></div>` : ''}</td>`;
    const editAmt = t.type === 'expense' ? Math.abs(t.amount) : t.amount;
    const canSplit = !readOnly && t.type !== 'allocation' && (parent ? t.type === 'expense' : true);
    const split = canSplit ? `<button class="btn btn-outline-secondary btn-sm tx-split" data-id="${t.id}" data-desc="${esc(t.description)}" data-amt="${Math.abs(t.amount)}">Split</button>` : '';
    const edit = readOnly ? '' : `<button class="btn btn-outline-secondary btn-sm tx-edit" data-id="${t.id}" data-d="${t.date}" data-n="${esc(t.description)}" data-a="${editAmt}" data-c="${parent ? '' : esc(t.category)}" data-t="${t.type}" data-head="${parent ? 1 : 0}" title="Edit">✎</button>`;
    return `<tr><td>${t.date}</td><td>${esc(t.description)}</td>${catCell}<td class="text-end ${sign}">${parent ? '<strong>' + fmt(t.amount) + '</strong>' : fmt(t.amount)}</td><td class="text-end tx-actions">${edit}${split}<button class="btn btn-outline-danger btn-sm tx-del" data-id="${t.id}" data-src="${esc(t.source)}" title="Delete" aria-label="Delete">×</button></td></tr>`;
  };
  const childHtml = k => {
    const sign = k.amount < 0 ? 'neg' : 'pos';
    const editAmt = k.type === 'expense' ? Math.abs(k.amount) : k.amount;
    const edit = sysRow(k.source) ? '' : `<button class="btn btn-outline-secondary btn-sm tx-edit" data-id="${k.id}" data-d="${k.date}" data-n="${esc(k.description)}" data-a="${editAmt}" data-c="${esc(k.category)}" data-t="${k.type}" data-head="0" title="Edit">✎</button>`;
    return `<tr class="tx-child"><td></td><td class="ps-4">↳ ${catNameHtml(k.category)}<span class="d-md-none text-muted small"> · part of ${esc(k.description)}</span></td><td></td><td class="text-end ${sign}">${fmt(k.amount)}</td><td class="text-end tx-actions">${edit}</td></tr>`;
  };
  const orphanHtml = t => {
    const sign = t.amount < 0 ? 'neg' : 'pos';
    const editAmt = t.type === 'expense' ? Math.abs(t.amount) : t.amount;
    const readOnly = sysRow(t.source);
    const catCell = readOnly
      ? `<td>${catNameHtml(t.category)}</td>`
      : `<td><select class="form-select form-select-sm tx-cat ${catClass(t.category)}" data-id="${t.id}">${catOpts(t.category)}</select></td>`;
    const edit = readOnly ? '' : `<button class="btn btn-outline-secondary btn-sm tx-edit" data-id="${t.id}" data-d="${t.date}" data-n="${esc(t.description)}" data-a="${editAmt}" data-c="${esc(t.category)}" data-t="${t.type}" data-head="0" title="Edit">✎</button>`;
    const del = readOnly ? '' : `<button class="btn btn-outline-danger btn-sm tx-del" data-id="${t.id}" title="Delete" aria-label="Delete">×</button>`;
    return `<tr class="tx-child"><td>${t.date}</td><td class="ps-4">↳ <span class="text-muted">part of a split not on this page</span></td>${catCell}<td class="text-end ${sign}">${fmt(t.amount)}</td><td class="text-end tx-actions">${edit}${del}</td></tr>`;
  };

  let html = '';
  rows.forEach(t => {
    if (childIds.has(t.id)) return;
    if (t.parent_id && !inPage.has(t.parent_id)) { html += orphanHtml(t); return; }
    html += rowHtml(t);
    (byParent.get(t.id) || []).slice().sort((a, b) => a.id - b.id).forEach(k => html += childHtml(k));
  });
  $('tx-body').insertAdjacentHTML('beforeend', html);
}

function wireTxBody() {
  $('tx-body').addEventListener('change', async e => {
    const cat = e.target.closest('.tx-cat');
    if (!cat) return;
    try { await japi('/api/transactions/' + cat.dataset.id, 'PATCH', { category: cat.value }); await refreshApp(); } catch (err) { alert(err.message); }
  });
  $('tx-body').addEventListener('click', async e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    try {
      if (btn.classList.contains('tx-del')) {
        const src = btn.dataset.src;
        const label = src === 'savings' ? 'Move to savings deleted — the account moved back.'
          : src === 'savings_withdrawal' ? 'Move from savings deleted — the account moved back.'
            : 'Transaction deleted.';
        const snapshot = Backend.exportBinary();
        await japi('/api/transactions/' + btn.dataset.id, 'DELETE');
        offerUndo(label, snapshot);
        await refreshApp();
      }
      if (btn.classList.contains('tx-hint')) {
        await japi('/api/transactions/' + btn.dataset.id, 'PATCH', { category: btn.dataset.cat });
        await refreshApp();
      }
      if (btn.classList.contains('tx-split')) openSplit(btn.dataset.id, btn.dataset.desc, parseFloat(btn.dataset.amt));
      if (btn.classList.contains('tx-edit')) openEdit(btn.dataset.id, btn.dataset);
    } catch (err) { alert(err.message); }
  });
}

function wireReviewBody() {
  $('review-body').addEventListener('change', async e => {
    const sel = e.target.closest('.review-assign');
    if (!sel) return;
    try { await japi('/api/transactions/' + sel.dataset.id, 'PATCH', { category: sel.value }); await refreshApp(); } catch (err) { alert(err.message); }
  });
  $('review-body').addEventListener('click', async e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    try {
      if (btn.classList.contains('tx-hint')) {
        await japi('/api/transactions/' + btn.dataset.id, 'PATCH', { category: btn.dataset.cat });
        await refreshApp();
      }
      if (btn.classList.contains('tx-split')) openSplit(btn.dataset.id, btn.dataset.desc, parseFloat(btn.dataset.amt));
      if (btn.classList.contains('tx-edit')) openEdit(btn.dataset.id, btn.dataset);
    } catch (err) { alert(err.message); }
  });
}

let splitTargetAmt = 0;

function splitPartRow(cat, amount) {
  const opts = categories.map(c => `<option value="${esc(c)}" ${c === cat ? 'selected' : ''}>${esc(c)}</option>`).join('');
  return `<div class="row g-2 mb-2 align-items-end split-row"><div class="col-7"><select class="form-select form-select-sm split-cat">${opts}</select></div><div class="col-4"><input type="number" step="0.01" min="0" class="form-control form-control-sm split-amt" value="${amount ? Number(amount).toFixed(2) : ''}"></div><div class="col-1"><button class="btn btn-outline-danger btn-sm split-rm" type="button">×</button></div></div>`;
}

function splitValues() {
  return [...document.querySelectorAll('#split-parts .split-row')].map(r => ({
    category: r.querySelector('.split-cat').value,
    amount: Math.round((parseFloat(r.querySelector('.split-amt').value) || 0) * 100) / 100
  }));
}

function updateSplitTotal() {
  const totalC = splitValues().reduce((s, p) => s + Math.round(p.amount * 100), 0);
  const targetC = Math.round(splitTargetAmt * 100);
  const leftC = targetC - totalC;
  const el = $('split-total');
  el.textContent = fmt(totalC / 100);
  el.className = leftC === 0 ? 'text-success fw-bold' : 'text-danger fw-bold';
  const left = $('split-left');
  left.textContent = leftC === 0
    ? '— all split'
    : (leftC > 0 ? fmt(leftC / 100) + ' left' : fmt(-leftC / 100) + ' over');
  left.className = leftC === 0 ? 'text-success' : 'text-danger';
}

async function openSplit(id, desc, amt) {
  await loadCategories();
  splitTargetId = id;
  splitTargetAmt = amt;
  $('split-desc').textContent = desc + ' — ' + fmt(amt);
  $('split-target').textContent = fmt(amt);
  const parts = await api('/api/transactions/' + id + '/parts');
  const normalized = (parts.length ? parts : [{ category: REVIEW_CAT, amount: amt }]).map(p => ({
    category: p.category || REVIEW_CAT,
    amount: Math.abs(parseFloat(p.amount) || 0)
  }));
  $('split-parts').innerHTML = normalized.map(p => splitPartRow(p.category, p.amount)).join('');
  updateSplitTotal();
  splitModal.show();
}

async function saveSplit() {
  const parts = splitValues().filter(p => p.amount > 0 && p.category);
  if (!parts.length) { alert('Add at least one part.'); return; }
  try {
    await japi('/api/transactions/' + splitTargetId + '/split', 'POST', { parts });
    splitModal.hide();
    await refreshApp();
  } catch (e) { alert(e.message); }
}

function editPartRow(cat, amount) {
  const opts = categories.map(c => `<option value="${esc(c)}" ${c === cat ? 'selected' : ''}>${esc(c)}</option>`).join('');
  return `<div class="row g-2 mb-2 align-items-end edit-row"><div class="col-7"><select class="form-select form-select-sm edit-part-cat">${opts}</select></div><div class="col-4"><input type="number" step="0.01" min="0" class="form-control form-control-sm edit-part-amt" value="${amount ? Number(amount).toFixed(2) : ''}"></div><div class="col-1"><button class="btn btn-outline-danger btn-sm edit-part-rm" type="button">×</button></div></div>`;
}

function editValues() {
  return [...document.querySelectorAll('#edit-parts-rows .edit-row')].map(r => ({
    category: r.querySelector('.edit-part-cat').value,
    amount: Math.round((parseFloat(r.querySelector('.edit-part-amt').value) || 0) * 100) / 100
  }));
}

function updateEditPartsTotal() {
  const totalC = editValues().reduce((s, p) => s + Math.round(p.amount * 100), 0);
  const targetC = Math.round((parseFloat($('edit-amount').value) || 0) * 100);
  const leftC = targetC - totalC;
  const el = $('edit-parts-total');
  el.textContent = fmt(totalC / 100);
  el.className = leftC === 0 ? 'text-success fw-bold' : 'text-danger fw-bold';
  $('edit-parts-target').textContent = fmt(targetC / 100);
  const left = $('edit-parts-left');
  left.textContent = leftC === 0
    ? '— all split'
    : (leftC > 0 ? fmt(leftC / 100) + ' left' : fmt(-leftC / 100) + ' over');
  left.className = leftC === 0 ? 'text-success' : 'text-danger';
}

async function openEdit(id, d) {
  await loadCategories();
  editTarget = { id: parseInt(id, 10), type: d.t, head: d.head === '1' };
  $('edit-date').value = d.d;
  $('edit-amount').value = d.a;
  $('edit-desc').value = d.n;
  const isParent = editTarget.head;
  $('edit-amount').readOnly = false;
  $('edit-cat-wrap').classList.toggle('d-none', isParent);
  if (!isParent) {
    $('edit-cat').innerHTML = categories.map(c => `<option value="${esc(c)}" ${c === d.c ? 'selected' : ''}>${esc(c)}</option>`).join('');
  }
  $('edit-note').textContent = isParent
    ? 'This is a split/income total. If the amount is wrong, fix it above, then make the parts add up to it.'
    : (editTarget.type === 'allocation' ? 'Allocation — amount may be negative for carryovers.' : 'Expense amounts are stored as negative values.');
  if (isParent) {
    const parts = await api('/api/transactions/' + id + '/parts');
    const normalized = (parts.length ? parts : [{ category: REVIEW_CAT, amount: Math.abs(parseFloat(d.a) || 0) }]).map(p => ({
      category: p.category || REVIEW_CAT,
      amount: Math.abs(parseFloat(p.amount) || 0)
    }));
    $('edit-parts').classList.remove('d-none');
    $('edit-parts-rows').innerHTML = normalized.map(p => editPartRow(p.category, p.amount)).join('');
    updateEditPartsTotal();
  } else {
    $('edit-parts').classList.add('d-none');
    $('edit-parts-rows').innerHTML = '';
  }
  editModal.show();
}

async function saveEdit() {
  if (!editTarget) return;
  const payload = {
    date: $('edit-date').value,
    description: $('edit-desc').value,
    amount: parseFloat($('edit-amount').value)
  };
  if (editTarget.head) {
    const parts = editValues().filter(p => p.amount > 0 && p.category);
    if (!parts.length) { alert('Add at least one part.'); return; }
    const totalC = parts.reduce((s, p) => s + Math.round(p.amount * 100), 0);
    if (totalC !== Math.round(payload.amount * 100)) {
      alert('The parts must add up to ' + fmt(payload.amount) + '.');
      return;
    }
    payload.parts = parts;
    delete payload.category;
  } else {
    payload.category = $('edit-cat').value;
  }
  try {
    await japi('/api/transactions/' + editTarget.id, 'PATCH', payload);
    editModal.hide();
    await refreshApp();
  } catch (e) { alert(e.message); }
}
const pkBalanceOf = card => parseFloat(card.querySelector('.pk-balance').value) || 0;
const pkAllocInputs = card => [...card.querySelectorAll('.pk-cat-amt')];
const pkAllocCents = i => Math.round((parseFloat(i.value) || 0) * 100);
const pkBalanceCents = card => Math.round(pkBalanceOf(card) * 100);
const pkRowName = i => (i.closest('.pk-row').querySelector('.pk-cat-name').value || '').trim();

const pkRowHTML = (cat, amt) => `<div class="pk-row d-flex align-items-center gap-2 mb-1">
  <span class="cat-name pk-cat-dot ${catClass(cat)}" aria-hidden="true"><span class="bk-dot"></span></span>
  <input class="form-control form-control-sm flex-grow-1 pk-cat-name" list="pk-envelopes" value="${esc(cat)}">
  <input type="number" step="0.01" min="0" class="form-control form-control-sm pk-cat-amt" style="max-width:110px" value="${Number(amt).toFixed(2)}">
  <button class="btn btn-outline-secondary btn-sm pk-rm-line" title="Remove">×</button>
</div>`;

const pkCollect = card => {
  const allocations = [];
  for (const i of pkAllocInputs(card)) {
    const cat = pkRowName(i);
    const amt = Math.round((parseFloat(i.value) || 0) * 100) / 100;
    if (cat && amt > 0) allocations.push({ category: cat, amount: amt });
  }
  return {
    name: (card.querySelector('.pk-name').value || '').trim(),
    balance: Math.round(pkBalanceOf(card) * 100) / 100,
    allocations
  };
};

function pkCardHTML(pk, isNew, colorIndex) {
  const allocRows = (pk.allocations || []).filter(a => a.amount > 0).map(a => pkRowHTML(a.category, a.amount)).join('');
  return `<div class="col-12 col-md-6">
    <div class="card h-100 pk-card ${bkClass(colorIndex || 0)}" data-id="${pk.id}">
      <div class="card-body p-3">
        <div class="d-flex justify-content-between align-items-center gap-2 mb-2">
          <input class="form-control form-control-sm fw-bold pk-name" value="${esc(pk.name)}" placeholder="Check name">
          ${isNew ? '' : `<button class="btn btn-outline-danger btn-sm pk-del" data-id="${pk.id}" title="Delete this check">×</button>`}
        </div>
        <div class="mb-2" style="max-width:220px">
          <label class="form-label small mb-0">Amount</label>
          <input type="number" step="0.01" min="0.01" class="form-control form-control-sm pk-balance" value="${pk.balance ? Number(pk.balance).toFixed(2) : ''}" placeholder="0.00">
        </div>
        <label class="form-label small mb-1">Category split</label>
        <div class="pk-allocs mb-1">${allocRows}</div>
        <div class="d-flex justify-content-between align-items-center flex-wrap gap-1 mb-2">
          <span class="small pk-sum"></span>
          <button class="btn btn-outline-warning btn-sm pk-scale d-none" title="Scale every envelope proportionally to the new amount">Scale to new amount</button>
        </div>
        <div class="d-flex align-items-center gap-2 flex-wrap">
          <span class="small text-muted">New category:</span>
          <input class="form-control form-control-sm pk-add-name" list="pk-envelopes" style="max-width:170px" placeholder="type name…">
          <button class="btn btn-outline-secondary btn-sm pk-add-btn" type="button">+ Add row</button>
          <div class="ms-auto d-flex align-items-center gap-2">
            <span class="small pk-status"></span>
            <button class="btn btn-success btn-sm ${isNew ? 'pk-create' : 'pk-save'}" type="button">${isNew ? 'Create' : 'Save'}</button>
          </div>
        </div>
      </div>
    </div>
  </div>`;
}

function pkSyncAllocHint(card) {
  const wrap = card.querySelector('.pk-allocs');
  let hint = wrap.querySelector('.pk-no-allocs');
  if (pkAllocInputs(card).length === 0) {
    if (!hint) {
      hint = document.createElement('p');
      hint.className = 'pk-no-allocs text-muted small mb-1';
      hint.textContent = 'No envelopes yet — add some below.';
      wrap.appendChild(hint);
    }
  } else if (hint) hint.remove();
}

function pkAddRow(card, cat) {
  cat = (cat || '').trim();
  if (!cat) return;
  const row = document.createElement('div');
  row.innerHTML = pkRowHTML(cat, 0);
  card.querySelector('.pk-allocs').appendChild(row.firstElementChild);
  pkSyncAllocHint(card);
  pkUpdateSum(card);
}

function pkUpdateSum(card) {
  const balC = pkBalanceCents(card);
  let totC = 0;
  for (const i of pkAllocInputs(card)) {
    const row = i.closest('.pk-row');
    const name = pkRowName(i);
    const amtC = pkAllocCents(i);
    row.classList.toggle('pk-unnamed', amtC > 0 && !name);
    if (name) totC += amtC;
  }
  const remC = balC - totC;
  const el = card.querySelector('.pk-sum');
  const sc = card.querySelector('.pk-scale');
  if (balC > 0) {
    el.textContent = `Assigned ${fmt(totC / 100)} of ${fmt(balC / 100)} — ${fmt(remC / 100)} left`;
    el.className = 'small pk-sum ' + (remC === 0 ? 'text-success fw-bold' : (remC < 0 ? 'text-danger fw-bold' : 'text-warning'));
    sc.classList.toggle('d-none', !(pkAllocInputs(card).length && remC !== 0));
  } else {
    el.textContent = '';
    el.className = 'small pk-sum';
    sc.classList.add('d-none');
  }
  pkBudgetLive();
}

function pkBudgetLive() {
  const wrap = $('pk-budget');
  if (!wrap) return;
  const totals = {};
  for (const card of document.querySelectorAll('#paycheck-cards .pk-card')) {
    if (!card.dataset.id) continue;
    const balC = pkBalanceCents(card);
    if (!balC) continue;
    for (const i of pkAllocInputs(card)) {
      const name = pkRowName(i);
      const amtC = pkAllocCents(i);
      if (name && amtC > 0) totals[name] = (totals[name] || 0) + amtC / 100;
    }
  }
  wrap.innerHTML = pkBudgetCardHTML(totals);
}

function pkBudgetCardHTML(totals) {
  const grand = Object.values(totals).reduce((s, v) => s + v, 0) || 0;
  const rows = Object.entries(totals).sort((a, b) => b[1] - a[1]);
  return `<div class="card pk-budget-card bk-c4">
    <div class="card-body p-3">
      <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-2">
        <h6 class="mb-0">Monthly Budget <span class="text-muted small fw-normal">— total of all checks, by category</span></h6>
        <span class="badge rounded-pill pk-budget-total">${fmt(grand)}</span>
      </div>
      ${rows.length ? rows.map(([cat, amt]) => `<div class="d-flex justify-content-between align-items-center small border-bottom border-opacity-25 py-1"><span>${esc(cat)}</span><span class="fw-semibold">${fmt(amt)}</span></div>`).join('') : '<p class="text-muted small mb-0">No category amounts yet.</p>'}
      <p class="text-muted small mb-0 mt-2">Updates live as you edit the checks below.</p>
    </div>
  </div>`;
}

function pkScale(card) {
  const inputs = [...pkAllocInputs(card)].filter(i => pkRowName(i) && pkAllocCents(i) > 0);
  const cents = inputs.map(i => pkAllocCents(i));
  const totalCents = cents.reduce((s, c) => s + c, 0);
  const targetCents = pkBalanceCents(card);
  if (totalCents <= 0 || targetCents <= 0) return;
  const scaled = cents.map(c => Math.floor(c * targetCents / totalCents));
  let rem = targetCents - scaled.reduce((s, v) => s + v, 0);
  const order = cents.map((c, i) => i).sort((a, b) => cents[b] - cents[a]);
  let k = 0;
  while (rem > 0) { scaled[order[k % order.length]] += 1; rem -= 1; k += 1; }
  inputs.forEach((inp, idx) => inp.value = (scaled[idx] / 100).toFixed(2));
  pkUpdateSum(card);
}

function pkStatus(st, type, msg) {
  st.textContent = msg || '';
  st.classList.remove('text-success', 'text-danger');
  if (type) st.classList.add(type);
}

async function pkDelete(card) {
  const id = card.dataset.id;
  const st = card.querySelector('.pk-status');
  const btn = card.querySelector('.pk-del');
  btn.disabled = true;
  try {
    const snapshot = Backend.exportBinary();
    await api('/api/paychecks/' + id, { method: 'DELETE' });
    pkDirty = false;
    offerUndo('Check template deleted.', snapshot);
    await loadCategories(true);
    await refreshApp();
  } catch (e) {
    pkStatus(st, 'text-danger', e.message);
    btn.disabled = false;
  }
}

async function pkSave(card) {
  const st = card.querySelector('.pk-status');
  const btn = card.querySelector('.pk-save');
  pkStatus(st, null, '');
  const data = pkCollect(card);
  const balC = Math.round(data.balance * 100);
  const totC = data.allocations.reduce((s, a) => s + Math.round(a.amount * 100), 0);
  if (!data.name) { pkStatus(st, 'text-danger', 'Name required.'); pkUpdateSum(card); return; }
  if (balC <= 0) { pkStatus(st, 'text-danger', 'Enter an amount.'); pkUpdateSum(card); return; }
  if (balC !== totC) {
    const unnamedCents = [...pkAllocInputs(card)].reduce((s, i) => (pkRowName(i) ? s : s + Math.max(0, pkAllocCents(i))), 0);
    if (unnamedCents > 0) {
      pkStatus(st, 'text-danger', `Enter a category for ${fmt(unnamedCents / 100)} of unassigned amounts.`);
      pkUpdateSum(card);
      return;
    }
    const diff = Math.abs(totC - balC) / 100;
    const over = totC > balC;
    pkStatus(st, 'text-danger', `The split is ${fmt(diff)} ${over ? 'over' : 'short'} — ${fmt(totC / 100)} assigned of ${fmt(data.balance)}. The split must equal the amount.`);
    pkUpdateSum(card);
    return;
  }
  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    await japi('/api/paychecks/' + card.dataset.id, 'PATCH', data);
    pkDirty = false;
    pkStatus(st, 'text-success', 'Saved.');
    await loadCategories(true);
    await refreshApp();
  } catch (e) {
    pkStatus(st, 'text-danger', e.message);
    pkUpdateSum(card);
  } finally {
    const fresh = document.querySelector(`.pk-card[data-id="${card.dataset.id}"] .pk-save`);
    if (fresh) { fresh.disabled = false; fresh.textContent = 'Save'; }
    const freshCreate = document.querySelector(`.pk-card[data-id="${card.dataset.id}"] .pk-create`);
    if (freshCreate) { freshCreate.disabled = false; freshCreate.textContent = 'Create'; }
  }
}

async function pkCreate(card) {
  const st = card.querySelector('.pk-status');
  const btn = card.querySelector('.pk-create');
  pkStatus(st, null, '');
  const data = pkCollect(card);
  const balC = Math.round(data.balance * 100);
  const totC = data.allocations.reduce((s, a) => s + Math.round(a.amount * 100), 0);
  if (!data.name) { pkStatus(st, 'text-danger', 'Name required.'); pkUpdateSum(card); return; }
  if (balC <= 0) { pkStatus(st, 'text-danger', 'Enter an amount.'); pkUpdateSum(card); return; }
  if (balC !== totC) {
    const unnamedCents = [...pkAllocInputs(card)].reduce((s, i) => (pkRowName(i) ? s : s + Math.max(0, pkAllocCents(i))), 0);
    if (unnamedCents > 0) {
      pkStatus(st, 'text-danger', `Enter a category for ${fmt(unnamedCents / 100)} of unassigned amounts.`);
      pkUpdateSum(card);
      return;
    }
    const diff = Math.abs(totC - balC) / 100;
    const over = totC > balC;
    pkStatus(st, 'text-danger', `The split is ${fmt(diff)} ${over ? 'over' : 'short'} — ${fmt(totC / 100)} assigned of ${fmt(data.balance)}. The split must equal the amount.`);
    pkUpdateSum(card);
    return;
  }
  btn.disabled = true; btn.textContent = 'Creating…';
  try {
    await japi('/api/paychecks', 'POST', data);
    pkDirty = false;
    pkStatus(st, 'text-success', 'Created.');
    await loadCategories(true);
    await refreshApp();
  } catch (e) {
    pkStatus(st, 'text-danger', e.message);
    pkUpdateSum(card);
  } finally {
    const fresh = document.querySelector(`.pk-card[data-id="${card.dataset.id}"] .pk-create`);
    if (fresh) { fresh.disabled = false; fresh.textContent = 'Create'; }
  }
}

async function loadPaychecks(force) {
  // Keep half-typed cards alive: a tab switch or an unrelated sync used to
  // re-render the list and silently throw unsaved edits away.
  if (pkDirty && !force) return;
  pkDirty = false;
  const pks = await api('/api/paychecks');
  const income = pks.filter(p => !p.is_budget);
  const totals = {};
  for (const p of income) for (const a of (p.allocations || [])) {
    if (a.amount > 0) totals[a.category] = (totals[a.category] || 0) + a.amount;
  }
  let html = `<div class="col-12" id="pk-budget">${pkBudgetCardHTML(totals)}</div>`;
  if (!income.length) {
    html += `<div class="col-12"><div class="card"><div class="card-body text-center small text-muted py-4">No checks saved yet. Click "+ New check" to make a reusable template, or open the Help tab for the setup steps.</div></div></div>`;
  } else {
    html += income.map((pk, i) => pkCardHTML(pk, false, i)).join('');
  }
  $('paycheck-cards').innerHTML = html;
  document.querySelectorAll('#paycheck-cards .pk-card').forEach(card => { pkSyncAllocHint(card); pkUpdateSum(card); });
}

async function loadReport() {
  const m = $('report-month').value;
  if (!m) return;
  const ytd = $('report-mode').value === 'ytd';
  const s = await api('/api/report?month=' + encodeURIComponent(m) + (ytd ? '&ytd=1' : ''));
  const hasMoney = s.received || s.spent || (s.savings && (s.savings.to || s.savings.from)) || (s.income_detail || []).length || (s.expenses || []).length;
  const startLabel = new Date(s.start + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const endDate = new Date(s.end + 'T00:00:00');
  endDate.setDate(endDate.getDate() - 1);
  const endLabel = endDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const rangeText = s.ytd
    ? 'Year to date · ' + startLabel + ' – ' + endLabel
    : new Date(m + '-01T00:00:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const rangeLine = `<div class="small text-muted mb-2">${esc(rangeText)}</div>`;
  if (!hasMoney) {
    $('report-body').innerHTML = rangeLine + '<div class="card"><div class="card-body text-center py-4">' +
      '<p class="mb-1 fw-semibold">Nothing recorded for this range yet.</p>' +
      '<p class="text-muted small mb-0">Income and expenses you add on the Transactions tab show up here.</p></div></div>';
    return;
  }
  const rows = amts => amts.length
    ? amts.map((x, i) => `<tr><td>${x.category ? catNameHtml(x.category) : `<span class="cat-name ${bkClass(i)}"><span class="bk-dot"></span>${esc(x.name || '')}</span>`}</td><td class="text-end">${fmt(x.amount)}</td></tr>`).join('')
    : '<tr><td class="text-muted" colspan="2">None.</td></tr>';
  const sav = s.savings || { to: 0, from: 0 };
  const savLine = (sav.to || sav.from)
    ? `<div class="col-12"><div class="card"><div class="card-body py-2 small">
        Savings: moved <strong>${fmt(sav.to)}</strong> to the account, <strong>${fmt(sav.from)}</strong> back to checking.
        <span class="text-muted">Saving is not counted as spending, and money coming back is not income.</span>
      </div></div></div>`
    : '';
  $('report-body').innerHTML = `${rangeLine}<div class="row g-2 mb-3">
    <div class="col-12 col-sm-4"><div class="stat-tile stat-good h-100"><div class="stat-num">${fmt(s.received)}</div><div class="stat-label">received</div></div></div>
    <div class="col-12 col-sm-4"><div class="stat-tile stat-bad h-100"><div class="stat-num">${fmt(s.spent)}</div><div class="stat-label">spent</div></div></div>
    <div class="col-12 col-sm-4"><div class="stat-tile stat-plain h-100"><div class="stat-num">${fmt(s.net)}</div><div class="stat-label">net</div></div></div>
  </div>
  <div class="row g-3">
    <div class="col-md-6"><div class="card h-100"><div class="card-body">
      <h6 class="mb-1">Income received</h6>
      <p class="text-muted small mb-2">Planned from check templates: ${fmt(s.planned)}</p>
      <table class="table table-sm mb-0"><tbody>${rows(s.income_detail.map(d => ({ name: d.name + (d.count > 1 ? ` (x${d.count})` : ''), amount: d.amount })))}</tbody></table>
    </div></div></div>
    <div class="col-md-6"><div class="card h-100"><div class="card-body">
      <h6 class="mb-1">Spent</h6>
      <p class="text-muted small mb-2">Expenses recorded this month.</p>
      <table class="table table-sm mb-0"><tbody>${rows(s.expenses)}</tbody></table>
    </div></div></div>
    ${savLine}
  </div>`;
}

// ---- savings (bank account ledger; the Savings category is the staging box) ----
const fmtSigned = n => (n > 0 ? '+' : n < 0 ? '−' : '') + fmt(Math.abs(Number(n) || 0));

function setSavingsStatus(msg, cls) {
  const el = $('savings-status');
  if (!el) return;
  el.textContent = msg || '';
  // The status sits on the colored account hero, so map the usual Bootstrap
  // tones onto the light-on-gradient palette.
  const tone = /success/.test(cls || '') ? ' is-ok'
    : /warning/.test(cls || '') ? ' is-warn'
      : /danger/.test(cls || '') ? ' is-bad' : '';
  el.className = 'small hero-status d-block mt-2' + tone;
}

function setBucketStatus(msg, cls) {
  const el = $('bucket-status');
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'small d-block mt-2 ' + (cls || 'text-muted');
}

// ---------- bucket colors ----------
// One palette, assigned by position. Renaming does not move a bucket, so the
// color stays with its money; adding or deleting shifts the ones after it.
const BUCKET_COLORS = 8;
const bkClass = i => 'bk-c' + (Math.max(0, Number(i) || 0) % BUCKET_COLORS);
// Categories follow the same palette, so a category's colour is the same on
// the Categories tab, a transaction, a check split and the report.
const catClass = name => {
  const i = categories.indexOf(name);
  return i < 0 ? '' : bkClass(i);
};
const catNameHtml = name => `<span class="cat-name ${catClass(name)}"><span class="bk-dot"></span>${esc(name)}</span>`;
function bucketColorMap() {
  const map = new Map();
  ((savingsData && savingsData.buckets) || []).forEach((b, i) => map.set(String(b.id), bkClass(i)));
  return map;
}

// Options for every bucket picker. The balance is in the label so a transfer
// cannot silently pull from the wrong earmark.
function bucketOptions(selected, excludeId) {
  const list = (savingsData && savingsData.buckets) || [];
  return list.filter(b => String(b.id) !== String(excludeId)).map(b =>
    `<option value="${b.id}" ${String(b.id) === String(selected) ? 'selected' : ''}>${esc(b.name)} — ${fmt(b.balance)}</option>`
  ).join('');
}

// History chips only need the name: the row already shows the amount, and a
// current balance beside a past move reads like it belongs to that move.
function bucketChipOptions(selected) {
  const list = (savingsData && savingsData.buckets) || [];
  return list.map(b =>
    `<option value="${b.id}" ${String(b.id) === String(selected) ? 'selected' : ''}>${esc(b.name)}</option>`
  ).join('');
}

function savingsMixSegments(buckets) {
  const positive = buckets.reduce((t, b) => t + Math.max(0, b.balance), 0);
  if (!(positive > 0)) return '<div class="mix-seg empty"></div>';
  return buckets.map((b, i) => b.balance > 0
    ? `<div class="mix-seg ${bkClass(i)}" style="flex:${b.balance}" title="${esc(b.name)}: ${fmt(b.balance)}"></div>`
    : '').join('');
}

function savingsLegendHtml(buckets) {
  const positive = buckets.reduce((t, b) => t + Math.max(0, b.balance), 0);
  if (!buckets.length) return '<span>No buckets yet — the whole account is unassigned.</span>';
  return buckets.map((b, i) => {
    const pct = positive > 0 && b.balance > 0 ? Math.round((b.balance / positive) * 100) : 0;
    return `<span class="mix-key ${b.balance < 0 ? 'is-neg' : ''}"><span class="bk-dot ${bkClass(i)}"></span>${esc(b.name)} <b>${fmt(b.balance)}</b><span class="mix-pct">${b.balance > 0 ? pct + '%' : ''}</span></span>`;
  }).join('');
}

function savingsBucketHtml(b, i) {
  const cls = bkClass(i);
  const hasGoal = b.goal > 0;
  const pct = hasGoal ? Math.max(0, Math.min(100, Math.round((b.balance / b.goal) * 100))) : 0;
  const met = hasGoal && b.balance + 0.005 >= b.goal;
  const left = hasGoal ? Math.max(0, r2(b.goal - b.balance)) : 0;
  const initial = (String(b.name).match(/[a-z0-9]/i) || ['?'])[0].toUpperCase();
  return `<div class="col-12 col-md-6 col-xl-4" data-bucket="${b.id}">
    <div class="bucket-card ${cls} h-100 d-flex flex-column">
      <div class="d-flex align-items-center gap-2">
        <span class="bucket-avatar" aria-hidden="true">${esc(initial)}</span>
        <div class="flex-grow-1 min-w-0">
          <div class="fw-semibold text-break lh-sm">${esc(b.name)}</div>
          <div class="small text-muted">${hasGoal ? pct + '% of goal' : 'No goal set'}</div>
        </div>
        <button class="btn btn-sm bucket-edit" type="button" data-bucket="${b.id}" aria-label="Edit ${esc(b.name)}" title="Edit bucket">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M12.146.146a.5.5 0 0 1 .708 0l3 3a.5.5 0 0 1 0 .708l-10 10a.5.5 0 0 1-.168.11l-5 2a.5.5 0 0 1-.65-.65l2-5a.5.5 0 0 1 .11-.168l10-10zM11.207 2.5 13.5 4.793 14.793 3.5 12.5 1.207 11.207 2.5zm1.586 3L10.5 3.207 4 9.707V10h.5a.5.5 0 0 1 .5.5v.5h.5a.5.5 0 0 1 .5.5v.5h.293l6.5-6.5zm-9.761 5.175-.106.106-1.528 3.821 3.821-1.528.106-.106A.5.5 0 0 1 5 12.5V12h-.5a.5.5 0 0 1-.5-.5V11h-.5a.5.5 0 0 1-.468-.325z"/></svg>
        </button>
      </div>
      <div class="bucket-amount ${b.balance < 0 ? 'neg' : ''}">${fmt(b.balance)}</div>
      ${hasGoal ? `<div class="bucket-progress ${met ? 'met' : ''}" role="progressbar" aria-label="${esc(b.name)} goal" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100">
          <div style="width:${pct}%"></div>
        </div>
        <div class="bucket-goal-line">
          <span class="${met ? 'met' : ''}">${met ? 'Goal met ✓' : fmt(left) + ' to go'}</span><span>goal ${fmt(b.goal)}</span>
        </div>`
      : `<div class="bucket-progress no-goal"><div style="width:0%"></div></div>
        <div class="bucket-goal-line"><span>No goal yet — add one from Edit.</span></div>`}
      <div class="bucket-actions">
        <button class="btn btn-sm btn-bk bucket-add" type="button" data-bucket="${b.id}">+ Add</button>
        <button class="btn btn-sm btn-bk-outline bucket-take" type="button" data-bucket="${b.id}">Take out</button>
        <button class="btn btn-sm btn-bk-ghost bucket-adjust" type="button" data-bucket="${b.id}">Adjust</button>
      </div>
    </div>
  </div>`;
}

async function loadSavings() {
  if (!categories.length) await loadCategories();
  const s = await api('/api/savings');
  savingsData = s;
  const buckets = s.buckets || [];
  $('savings-title').textContent = s.name;
  $('savings-balance').textContent = fmt(s.balance);
  $('savings-balance').className = 'hero-balance' + (s.balance < 0 ? ' neg' : '');
  $('savings-name').value = s.name;
  $('savings-split').textContent = 'across ' + buckets.length + (buckets.length === 1 ? ' bucket' : ' buckets');
  $('savings-mix').innerHTML = savingsMixSegments(buckets);
  $('savings-legend').innerHTML = savingsLegendHtml(buckets);
  $('bucket-count').textContent = buckets.length;
  $('savings-ready').textContent = s.category ? fmt(s.available) : '—';
  $('savings-ready').className = 'setaside-ready' + (s.available !== null && s.available < 0 ? ' is-neg' : '');

  $('bucket-list').innerHTML = buckets.length
    ? buckets.map((b, i) => savingsBucketHtml(b, i)).join('')
    : '<div class="col-12"><span class="text-muted small">No buckets yet — create one above.</span></div>';

  const missing = !s.category || !s.category_known;
  $('savings-cat-missing').classList.toggle('d-none', !missing);
  // First visit: the setup prompt lives inside the folded block, so open it.
  if (missing) $('savings-setaside-block').open = true;
  $('savings-setaside-form').classList.toggle('d-none', missing);
  $('savings-move-all').classList.add('d-none');
  $('savings-move-hint').textContent = '';
  if (missing) {
    $('savings-cat-missing-msg').textContent = s.category
      ? 'The category "' + s.category + '" is no longer in your list. Pick the category that holds money while it waits to move.'
      : 'Pick the category that holds money while it is still in checking. "Savings" is the usual name.';
    const list = categories.filter(c => c !== REVIEW_CAT);
    $('savings-pick-cat').innerHTML = '<option value="">— pick a category —</option>' +
      list.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
    $('savings-create-cat').classList.toggle('d-none', list.some(c => c.toLowerCase() === 'savings'));
  } else {
    const fromList = categories.filter(c => c !== REVIEW_CAT && c !== s.category);
    const keep = $('savings-from').value;
    $('savings-from').innerHTML = fromList.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
    if (fromList.includes(keep)) $('savings-from').value = keep;
    $('savings-setaside-btn').disabled = fromList.length === 0;
    if (s.available > 0) {
      $('savings-move-hint').textContent = 'Ready in "' + s.category + '": ' + fmt(s.available);
      $('savings-move-all').classList.remove('d-none');
    } else if (s.available < 0) {
      $('savings-move-hint').textContent = 'The category is in the red — nothing is ready to move.';
    }
  }
  if (!$('savings-date').value) $('savings-date').value = localDate();

  // One newest-first list: account events plus set-asides (which never touch
  // the account, so their account cell stays a dash). Month dividers make the
  // list readable without adding another column.
  const rows = [];
  (s.events || []).forEach(e => {
    if (e.kind === 'transfer') {
      rows.push({
        date: e.date, id: e.id, what: 'Moved ' + fmt(e.amount) + ' between buckets',
        note: e.note || '', account: null, transfer: true,
        from_id: e.from_id, from_name: e.from_name, to_id: e.to_id, to_name: e.to_name,
        category_id: null,
      });
      return;
    }
    const interest = e.kind === 'adjust' && /^interest\b/i.test(e.note || '');
    const what = e.kind === 'deposit' ? 'Moved to the account'
      : e.kind === 'withdrawal' ? 'Moved back to checking'
      : interest ? 'Interest paid to the account' : 'Account adjustment';
    rows.push({ date: e.date, id: e.id, what: what, note: e.note || '', account: e.amount, transfer: false, category_id: e.category_id });
  });
  (s.set_asides || []).forEach(t => {
    rows.push({ date: t.date, id: null, what: 'Set aside ' + fmt(t.amount) + ' from ' + t.other, note: '', account: null, transfer: false, category_id: null });
  });
  rows.sort((a, b) => b.date.localeCompare(a.date));

  const colorOf = bucketColorMap();
  const monthName = d => new Date(d + 'T00:00:00').toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  let lastMonth = '';
  const historyHtml = rows.map(r => {
    let html = '';
    const month = r.date.slice(0, 7);
    if (month !== lastMonth) {
      lastMonth = month;
      html += `<tr class="history-month"><td colspan="5">${esc(monthName(r.date))}</td></tr>`;
    }
    let bucketCell;
    if (r.transfer) {
      const fromCls = colorOf.get(String(r.from_id)) || 'bk-c0';
      const toCls = colorOf.get(String(r.to_id)) || 'bk-c1';
      bucketCell = `<span class="bk-chip ${fromCls}"><span class="bk-dot"></span>${esc(r.from_name)}</span>` +
        '<span class="mix-arrow mx-1"> → </span>' +
        `<span class="bk-chip ${toCls}"><span class="bk-dot"></span>${esc(r.to_name)}</span>`;
    } else if (r.id !== null) {
      const cls = colorOf.get(String(r.category_id)) || 'bk-c0';
      bucketCell = `<select class="form-select form-select-sm bucket-retag ${cls}" data-event="${r.id}" aria-label="Bucket for this move">${bucketChipOptions(r.category_id)}</select>`;
    } else {
      bucketCell = '<span class="small text-muted">still in checking</span>';
    }
    const rowCls = !r.transfer ? (colorOf.get(String(r.category_id)) || '') : '';
    html += `<tr class="${rowCls ? 'bk-row ' + rowCls : ''}"><td class="text-nowrap">${r.date}</td><td>${esc(r.what)}</td><td style="min-width:140px">${bucketCell}</td>` +
      `<td class="text-muted">${esc(r.note)}</td><td class="text-end fw-semibold ${r.account === null ? 'text-muted' : (r.account < 0 ? 'neg' : 'pos')}">${r.account === null ? '—' : fmt(r.account)}</td></tr>`;
    return html;
  }).join('');
  $('savings-history-body').innerHTML = rows.length
    ? historyHtml
    : '<tr><td colspan="5" class="text-muted small">Nothing yet. Set money aside, or move some to the account.</td></tr>';

  $('savings-months').innerHTML = (s.months || []).length
    ? s.months.map(m => `<tr><td>${m.month}</td><td class="text-end" data-label="Set aside">${fmt(m.set_aside)}</td><td class="text-end" data-label="To account">${fmt(m.to_account)}</td><td class="text-end" data-label="From account">${fmt(m.from_account)}</td><td class="text-end fw-semibold ${m.change < 0 ? 'neg' : (m.change > 0 ? 'pos' : 'text-muted')}" data-label="Account change">${fmtSigned(m.change)}</td></tr>`).join('')
    : '<tr><td colspan="5" class="text-muted small">No savings activity yet.</td></tr>';
}

function openSavingsModal(mode, bucketId) {
  if (!savingsData) return;
  const buckets = savingsData.buckets || [];
  if (mode !== 'transfer' && (!savingsData.category || !savingsData.category_known)) {
    setSavingsStatus('Pick which category holds your savings first.', 'text-warning');
    return;
  }
  if (mode === 'transfer' && buckets.length < 2) {
    setSavingsStatus('Create a second bucket before moving money between buckets.', 'text-warning');
    return;
  }
  savingsMode = mode;
  const sheet = $('savings-modal').querySelector('.modal-content');
  if (sheet) sheet.dataset.mode = mode;
  const byId = id => buckets.find(b => String(b.id) === String(id));
  const pick = byId(bucketId) || buckets[0];
  $('savings-modal-title').textContent = {
    deposit: 'Add money to a bucket', withdraw: 'Withdraw to checking',
    adjust: 'Adjust a bucket', transfer: 'Move between buckets',
    interest: 'Add interest to a bucket',
  }[mode];
  $('savings-modal-note').value = '';
  $('savings-modal-date').value = localDate();
  const amt = $('savings-modal-amount');
  amt.value = '';
  amt.removeAttribute('max');
  amt.min = mode === 'adjust' ? '0' : '0.01';

  const transfer = mode === 'transfer';
  $('savings-modal-bucket-wrap').classList.toggle('d-none', transfer);
  $('savings-modal-from-wrap').classList.toggle('d-none', !transfer);
  $('savings-modal-to-wrap').classList.toggle('d-none', !transfer);
  $('savings-modal-cat-wrap').classList.toggle('d-none', mode !== 'withdraw');

  if (transfer) {
    // Start from the bucket that can actually fund the move, not whichever one
    // happens to be first.
    const rich = buckets.slice().sort((a, b) => b.balance - a.balance)[0] || buckets[0];
    const from = pick && String(pick.id) !== String(rich.id) ? pick : rich;
    const to = buckets.find(b => String(b.id) !== String(from.id)) || buckets[1];
    $('savings-modal-from').innerHTML = bucketOptions(from.id);
    $('savings-modal-to').innerHTML = bucketOptions(to.id, from.id);
    $('savings-modal-from').value = String(from.id);
    $('savings-modal-to').value = String(to.id);
    $('savings-modal-help').textContent = 'Moves money from one bucket to another. The account total does not change.';
    $('savings-modal-amount-label').textContent = 'Amount to move';
  } else {
    $('savings-modal-bucket').innerHTML = bucketOptions(pick.id);
    $('savings-modal-bucket').value = String(pick.id);
    $('savings-modal-bucket-label').textContent = 'Bucket';
    if (mode === 'deposit') {
      $('savings-modal-help').textContent = 'Takes money out of the "' + savingsData.category + '" category — still in checking — and adds it to "' + pick.name + '". The Balance badge drops because that money has left checking.';
      $('savings-modal-amount-label').textContent = 'Amount to move';
      if (savingsData.available > 0) amt.value = Number(savingsData.available).toFixed(2);
    } else if (mode === 'withdraw') {
      $('savings-modal-help').textContent = 'Takes money out of "' + pick.name + '" and puts it back into a category in checking. That bucket holds ' + fmt(pick.balance) + '.';
      $('savings-modal-amount-label').textContent = 'Amount to move back';
      amt.max = String(Math.max(0, pick.balance));
      $('savings-modal-cat').innerHTML = categories.filter(c => c !== REVIEW_CAT)
        .map(c => `<option value="${esc(c)}" ${c === savingsData.category ? 'selected' : ''}>${esc(c)}</option>`).join('');
    } else if (mode === 'interest') {
      $('savings-modal-help').textContent = 'Money the bank paid into this account. It is added to the bucket but does not come out of checking, so your budget total does not change.';
      $('savings-modal-amount-label').textContent = 'Interest amount';
    } else {
      $('savings-modal-help').textContent = 'Type what "' + pick.name + '" really holds. The difference is recorded as an adjustment; your budget totals do not change.';
      $('savings-modal-amount-label').textContent = 'Bucket balance';
      amt.value = Number(pick.balance).toFixed(2);
    }
  }
  $('savings-modal-save').textContent = { deposit: 'Add', withdraw: 'Move back', adjust: 'Adjust', transfer: 'Move', interest: 'Add interest' }[mode];
  updateSavingsPreview();
  savingsModal.show();
}

// Follow a changed bucket picker without wiping the amount/date the user typed.
function syncSavingsBucketFields() {
  if (!savingsData || savingsMode === 'transfer') return;
  const b = (savingsData.buckets || []).find(x => String(x.id) === $('savings-modal-bucket').value);
  if (!b) return;
  const amt = $('savings-modal-amount');
  if (savingsMode === 'withdraw') {
    amt.max = String(Math.max(0, b.balance));
    if ((parseFloat(amt.value) || 0) > b.balance) amt.value = Number(Math.max(0, b.balance)).toFixed(2);
    $('savings-modal-help').textContent = 'Takes money out of "' + b.name + '" and puts it back into a category in checking. That bucket holds ' + fmt(b.balance) + '.';
  } else if (savingsMode === 'adjust') {
    amt.value = Number(b.balance).toFixed(2);
    $('savings-modal-help').textContent = 'Type what "' + b.name + '" really holds. The difference is recorded as an adjustment; your budget totals do not change.';
  } else if (savingsMode === 'interest') {
    $('savings-modal-help').textContent = 'Money the bank paid into this account. It is added to "' + b.name + '" but does not come out of checking, so your budget total does not change.';
  } else if (savingsMode === 'deposit') {
    $('savings-modal-help').textContent = 'Takes money out of the "' + savingsData.category + '" category — still in checking — and adds it to "' + b.name + '". The Balance badge drops because that money has left checking.';
  }
  updateSavingsPreview();
}

function updateSavingsPreview() {
  const el = $('savings-modal-preview');
  if (!el || !savingsData) return;
  const amt = Math.round((parseFloat($('savings-modal-amount').value) || 0) * 100) / 100;
  const buckets = savingsData.buckets || [];
  const bySel = sel => buckets.find(b => String(b.id) === $(sel).value);

  if (savingsMode === 'transfer') {
    const from = bySel('savings-modal-from');
    const to = bySel('savings-modal-to');
    if (!from || !to) { el.textContent = 'Pick two different buckets.'; el.className = 'small text-danger'; return; }
    if (!(amt > 0)) { el.textContent = 'Enter an amount.'; el.className = 'small text-muted'; return; }
    const fromAfter = Math.round((from.balance - amt) * 100) / 100;
    const toAfter = Math.round((to.balance + amt) * 100) / 100;
    const red = fromAfter < 0;
    el.innerHTML = 'Account stays ' + fmt(savingsData.balance) + ' · ' + esc(from.name) + ' ' + fmt(from.balance) + ' → ' + fmt(fromAfter) +
      ' · ' + esc(to.name) + ' ' + fmt(to.balance) + ' → ' + fmt(toAfter) +
      (red ? '<br><strong>That is more than "' + esc(from.name) + '" holds.</strong>' : '');
    el.className = 'small ' + (red ? 'text-danger' : 'text-success');
    return;
  }

  const b = bySel('savings-modal-bucket');
  if (!b) return;
  if (savingsMode === 'adjust') {
    const diff = Math.round((amt - b.balance) * 100) / 100;
    if (Math.abs(diff) < 0.005) {
      el.textContent = 'That is already the balance in "' + b.name + '" — nothing to adjust.';
      el.className = 'small text-muted';
    } else {
      const newTotal = Math.round((savingsData.balance + diff) * 100) / 100;
      el.textContent = '"' + b.name + '": ' + fmt(b.balance) + ' → ' + fmt(amt) + ' (' + fmtSigned(diff) + '). Account: ' + fmt(savingsData.balance) + ' → ' + fmt(newTotal) + '.';
      el.className = 'small text-info';
    }
    return;
  }
  if (savingsMode === 'interest') {
    if (!(amt > 0)) { el.textContent = 'Enter an amount.'; el.className = 'small text-muted'; return; }
    const afterBucket = Math.round((b.balance + amt) * 100) / 100;
    el.innerHTML = 'Account ' + fmt(savingsData.balance) + ' → ' + fmt(savingsData.balance + amt) +
      ' · ' + esc(b.name) + ' ' + fmt(b.balance) + ' → ' + fmt(afterBucket) +
      ' · checking unchanged.';
    el.className = 'small text-success';
    return;
  }
  if (!(amt > 0)) { el.textContent = 'Enter an amount.'; el.className = 'small text-muted'; return; }
  if (savingsMode === 'deposit') {
    const ready = savingsData.available === null ? 0 : savingsData.available;
    const afterCat = Math.round((ready - amt) * 100) / 100;
    const afterBucket = Math.round((b.balance + amt) * 100) / 100;
    const red = afterCat < 0;
    el.innerHTML = 'Account ' + fmt(savingsData.balance) + ' → ' + fmt(savingsData.balance + amt) +
      ' · ' + esc(b.name) + ' ' + fmt(b.balance) + ' → ' + fmt(afterBucket) +
      ' · "' + esc(savingsData.category) + '" ' + fmt(ready) + ' → ' + fmt(afterCat) +
      (red ? '<br><strong>That is more than is set aside — the category goes into the red.</strong>' : '');
    el.className = 'small ' + (red ? 'text-danger' : 'text-success');
  } else {
    const after = Math.round((savingsData.balance - amt) * 100) / 100;
    const afterBucket = Math.round((b.balance - amt) * 100) / 100;
    const red = after < 0;
    el.innerHTML = 'Account ' + fmt(savingsData.balance) + ' → ' + fmt(after) +
      ' · ' + esc(b.name) + ' ' + fmt(b.balance) + ' → ' + fmt(afterBucket) +
      (red ? '<br><strong>That is more than the account holds.</strong>' : '');
    el.className = 'small ' + (red ? 'text-danger' : 'text-success');
  }
}

async function saveSavingsModal() {
  const amt = Math.round((parseFloat($('savings-modal-amount').value) || 0) * 100) / 100;
  const date = $('savings-modal-date').value;
  const note = $('savings-modal-note').value.trim();
  const preview = $('savings-modal-preview');
  const fail = msg => { preview.textContent = msg; preview.className = 'small text-danger'; };
  if (!date) return fail('Pick a date.');
  const snapshot = Backend.exportBinary();
  $('savings-modal-save').disabled = true;
  try {
    let msg;
    if (savingsMode === 'transfer') {
      if (!(amt > 0)) throw new Error('Enter an amount greater than zero.');
      const from = parseInt($('savings-modal-from').value, 10);
      const to = parseInt($('savings-modal-to').value, 10);
      if (from === to) throw new Error('Pick two different buckets.');
      const r = await japi('/api/savings/transfer', 'POST', { from_id: from, to_id: to, amount: amt, date, note });
      msg = 'Moved ' + fmt(amt) + ' from ' + r.from + ' to ' + r.to + '.';
    } else {
      const bucket = parseInt($('savings-modal-bucket').value, 10);
      if (!Number.isFinite(bucket)) throw new Error('Pick a bucket.');
      const bucketName = (savingsData.buckets.find(b => b.id === bucket) || {}).name || 'the bucket';
      if (savingsMode === 'deposit') {
        if (!(amt > 0)) throw new Error('Enter an amount greater than zero.');
        await japi('/api/savings/deposit', 'POST', { amount: amt, date, note, category_id: bucket });
        msg = 'Moved ' + fmt(amt) + ' into ' + bucketName + '.';
      } else if (savingsMode === 'withdraw') {
        if (!(amt > 0)) throw new Error('Enter an amount greater than zero.');
        const cat = $('savings-modal-cat').value;
        await japi('/api/savings/withdraw', 'POST', { amount: amt, date, note, category: cat, category_id: bucket });
        msg = 'Moved ' + fmt(amt) + ' out of ' + bucketName + ' back to ' + cat + '.';
      } else if (savingsMode === 'interest') {
        if (!(amt > 0)) throw new Error('Enter an amount greater than zero.');
        await japi('/api/savings/interest', 'POST', { amount: amt, date, note, category_id: bucket });
        msg = 'Added ' + fmt(amt) + ' of interest to ' + bucketName + ' — checking is unchanged.';
      } else {
        const r = await japi('/api/savings/adjust', 'POST', { balance: amt, date, note, category_id: bucket });
        if (!r.changed) {
          savingsModal.hide();
          setSavingsStatus('That is already the balance in ' + bucketName + ' — nothing to adjust.', 'text-muted');
          return;
        }
        msg = 'Adjusted ' + bucketName + ' to ' + fmt(amt) + '.';
      }
    }
    savingsModal.hide();
    offerUndo(msg, snapshot);
    setSavingsStatus(msg, 'text-success');
    await refreshApp();
  } catch (e) {
    fail(e.message);
  } finally {
    $('savings-modal-save').disabled = false;
  }
}

function openInterestModal() {
  const list = categories.filter(c => c !== REVIEW_CAT);
  const status = $('interest-status');
  status.textContent = '';
  status.className = 'small mt-2';
  $('interest-date').value = localDate();
  $('interest-amount').value = '';
  $('interest-note').value = '';
  $('interest-cat').innerHTML = list.length
    ? list.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('')
    : '<option value="">No categories yet — add one in Settings</option>';
  const match = list.find(c => /interest/i.test(c));
  if (match) $('interest-cat').value = match;
  $('interest-save').disabled = !list.length;
  interestModal.show();
  $('interest-amount').focus();
}

async function saveInterest() {
  const amount = Math.round((parseFloat($('interest-amount').value) || 0) * 100) / 100;
  const date = $('interest-date').value;
  const category = $('interest-cat').value;
  const note = $('interest-note').value.trim();
  const status = $('interest-status');
  const fail = msg => { status.textContent = msg; status.className = 'small mt-2 text-danger'; };
  if (!date) return fail('Pick a date.');
  if (!(amount > 0)) return fail('Enter an amount greater than zero.');
  if (!category) return fail('Add a category first (Settings → Categories).');
  status.textContent = 'Saving…';
  status.className = 'small mt-2';
  $('interest-save').disabled = true;
  try {
    await japi('/api/income', 'POST', {
      name: 'Interest' + (note ? ' — ' + note : ''),
      date: date,
      amount: amount,
      allocations: [{ category: category, amount: amount }],
    });
    status.textContent = 'Added ' + fmt(amount) + ' to ' + category + '.';
    status.className = 'small mt-2 text-success';
    await refreshApp();
    setTimeout(() => interestModal.hide(), 700);
  } catch (e) {
    fail(e.message);
  } finally {
    $('interest-save').disabled = false;
  }
}

function bucketGoalPreview() {
  const el = $('bucket-modal-preview');
  if (!el) return;
  const raw = $('bucket-modal-goal').value;
  const goal = raw === '' ? 0 : Math.round((parseFloat(raw) || 0) * 100) / 100;
  const bal = bucketEdit ? bucketEdit.balance : 0;
  if (!(goal > 0)) {
    el.textContent = bucketEdit ? 'Balance ' + fmt(bal) + ' · no goal' : 'No goal — just a place to keep the money.';
    el.className = 'small mt-2 text-muted';
    return;
  }
  const pct = Math.min(100, Math.round((bal / goal) * 100));
  el.textContent = (bucketEdit ? 'Balance ' + fmt(bal) + ' · ' : '') + fmt(goal) + ' goal' + (bucketEdit ? ' · ' + pct + '% there' : '');
  el.className = 'small mt-2 ' + (bal + 0.005 >= goal ? 'text-success' : 'text-muted');
}

function openBucketModal(id) {
  bucketEdit = id ? (savingsData.buckets || []).find(b => b.id === id) || null : null;
  const sheet = $('bucket-modal').querySelector('.modal-content');
  if (sheet) {
    const list = (savingsData && savingsData.buckets) || [];
    const idx = bucketEdit ? list.findIndex(b => b.id === bucketEdit.id) : list.length;
    sheet.className = 'modal-content ' + bkClass(idx < 0 ? 0 : idx);
  }
  $('bucket-modal-title').textContent = bucketEdit ? 'Edit bucket' : 'New bucket';
  $('bucket-modal-name').value = bucketEdit ? bucketEdit.name : '';
  $('bucket-modal-goal').value = bucketEdit && bucketEdit.goal > 0 ? Number(bucketEdit.goal).toFixed(2) : '';
  $('bucket-modal-delete').classList.toggle('d-none', !bucketEdit);
  bucketGoalPreview();
  bucketModal.show();
  setTimeout(() => $('bucket-modal-name').focus(), 300);
}

async function saveBucketModal() {
  const name = $('bucket-modal-name').value.trim();
  const raw = $('bucket-modal-goal').value;
  const preview = $('bucket-modal-preview');
  const fail = msg => { preview.textContent = msg; preview.className = 'small mt-2 text-danger'; };
  if (!name) return fail('Give the bucket a name.');
  const goalNum = parseFloat(raw);
  if (raw !== '' && (!Number.isFinite(goalNum) || goalNum < 0)) return fail('The goal must be zero or more.');
  const goal = raw === '' ? 0 : Math.round(goalNum * 100) / 100;
  $('bucket-modal-save').disabled = true;
  try {
    if (bucketEdit) await japi('/api/savings/buckets/' + bucketEdit.id, 'PATCH', { name, goal });
    else await japi('/api/savings/buckets', 'POST', { name, goal });
    bucketModal.hide();
    setBucketStatus(bucketEdit ? 'Bucket saved.' : 'Bucket added.', 'text-success');
    await refreshApp();
  } catch (e) {
    fail(e.message);
  } finally {
    $('bucket-modal-save').disabled = false;
  }
}

async function deleteBucket() {
  if (!bucketEdit) return;
  if (!confirm('Delete the bucket "' + bucketEdit.name + '"? Only an empty bucket with no history can be deleted.')) return;
  try {
    await japi('/api/savings/buckets/' + bucketEdit.id, 'DELETE');
    bucketModal.hide();
    setBucketStatus('Bucket deleted.', 'text-success');
    await refreshApp();
  } catch (e) {
    $('bucket-modal-preview').textContent = e.message;
    $('bucket-modal-preview').className = 'small mt-2 text-danger';
  }
}

// ---- credit cards (charges wait here until the card is paid) ----
function setCcStatus(cardId, msg, cls) {
  const el = document.querySelector('[data-card="' + cardId + '"] .cc-status');
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'small ' + (cls || 'text-muted');
}

// Category pickers on the card page use the same list as the checking tabs.
function ccCatOptions(selected) {
  const list = categories.filter(c => c !== REVIEW_CAT);
  return '<option value="">— none —</option>' +
    list.map(c => `<option value="${esc(c)}" ${c === selected ? 'selected' : ''}>${esc(c)}</option>`).join('');
}

function ccChargeRow(cardId, ch) {
  const split = (ch.parts || []).length > 0;
  const tag = split
    ? ch.parts.map(p => `<span class="badge bg-light text-dark border me-1 mb-1">${esc(p.category)} ${fmt(p.amount)}</span>`).join('')
    : (ch.category
        ? `<span class="badge bg-light text-dark border">${esc(ch.category)}</span>`
        : '<span class="text-muted">—</span>');
  const status = ch.status === 'paid'
    ? 'Paid' + (ch.paid_date ? ' ' + ch.paid_date : '')
    : ch.status === 'partial'
      ? 'Part paid ' + fmt(ch.paid) + ' of ' + fmt(ch.amount)
      : 'Unpaid';
  const actions = ch.status === 'unpaid'
    ? `<button class="btn btn-outline-secondary btn-sm cc-edit" data-card="${cardId}" data-charge="${ch.id}" title="Edit">✎</button>
       <button class="btn btn-outline-secondary btn-sm cc-split" data-card="${cardId}" data-charge="${ch.id}" title="${split ? 'Edit the split' : 'Split across categories'}">Split</button>
       <button class="btn btn-outline-danger btn-sm cc-del-charge" data-card="${cardId}" data-charge="${ch.id}" title="Delete" aria-label="Delete">×</button>`
    : '<span class="small text-muted">history</span>';
  return `<tr><td class="text-nowrap">${ch.date}</td><td>${esc(ch.description)}</td><td>${tag}</td>` +
    `<td class="text-end">${fmt(ch.amount)}</td><td class="small ${ch.status === 'paid' ? 'text-success' : (ch.status === 'partial' ? 'text-warning' : 'text-muted')}">${esc(status)}</td>` +
    `<td class="text-end text-nowrap">${actions}</td></tr>`;
}

// What each checking category would hold if this card's unpaid charges were
// paid off right now: the envelope balance minus the unpaid charges tagged to
// it. Money already paid is already out of the envelope, so only the unpaid
// part counts. The backend does the per-charge slice walk, so this always
// matches what "Pay card" would actually debit.
function ccEnvelopeMap() {
  const map = new Map();
  ((ccSummary && ccSummary.envelopes) || []).forEach(e => {
    if (e.available !== null && e.available !== undefined) map.set(e.name, e.available);
  });
  return map;
}

// Every category that still has money on a card, summed across cards. The
// Categories tab uses this to show what each envelope would hold if the cards
// were paid today.
function ccUnpaidMap() {
  const map = new Map();
  (ccData || []).forEach(card => {
    (card.by_category || []).forEach(r => {
      if (!(r.unpaid > 0)) return;
      map.set(r.category, r2((map.get(r.category) || 0) + r.unpaid));
    });
  });
  return map;
}

function ccImpactRows(card) {
  const env = ccEnvelopeMap();
  return (card.by_category || [])
    .filter(r => r.unpaid > 0)
    .map(r => {
      const now = env.has(r.category) ? env.get(r.category) : null;
      return {
        category: r.category,
        unpaid: r.unpaid,
        now: now,
        after: now === null ? null : r2(now - r.unpaid),
      };
    })
    .sort((a, b) => b.unpaid - a.unpaid);
}

function ccCardImpactHtml(card) {
  const rows = ccImpactRows(card);
  if (!rows.length) return '';
  return `<div class="border rounded p-2 mb-3">
    <div class="small text-muted mb-1">If this card were paid today, these categories would end up at:</div>
    <div class="d-flex flex-column gap-1">
      ${rows.map(r => {
        const max = Math.max(r.now || 0, r.unpaid, 1);
        const afterPct = r.after === null ? 0 : Math.max(0, Math.min(100, (r.after / max) * 100));
        const owedPct = Math.max(0, Math.min(100, (r.unpaid / max) * 100));
        return `<div class="impact-row">
        <div class="impact-label">
          <span><span class="fw-semibold">${esc(r.category)}</span> <span class="cc-math" title="Envelope balance − still unpaid on this card">${r.now === null ? '(no envelope)' : '(' + fmt(r.now) + ' − ' + fmt(r.unpaid) + ')'}</span></span>
          <strong class="${r.after !== null && r.after < 0 ? 'neg' : ''}">${r.after === null ? '—' : fmt(r.after)}</strong>
        </div>
        <div class="impact-bar" title="green = left after paying, red = this card"><div class="impact-after" style="width:${afterPct}%"></div><div class="impact-owed" style="width:${owedPct}%"></div></div>
      </div>`;
      }).join('')}
    </div>
  </div>`;
}

function ccPaymentsHtml(card) {
  const rows = card.payments || [];
  const body = rows.length
    ? rows.map(p => {
      const parts = p.parts || [];
      const from = parts.length
        ? parts.map(x => `${esc(x.category)} ${fmt(x.amount)}`).join(' · ')
        : '<span class="text-muted">categories unavailable (from an earlier period)</span>';
      return `<div class="cc-pay-row d-flex flex-wrap align-items-center gap-2 border-top py-2">
        <span class="small text-muted text-nowrap">${esc(p.date)}</span>
        <span class="fw-semibold text-nowrap">${fmt(p.amount)}</span>
        <span class="small flex-grow-1 cc-pay-from">${from}</span>
        <span class="d-flex gap-1">
          ${p.editable ? `<button class="btn btn-outline-secondary btn-sm cc-pay-edit" type="button" data-card="${card.id}" data-pay="${p.id}" title="Change which categories this payment came from">Edit</button>` : ''}
          <button class="btn btn-outline-danger btn-sm cc-pay-del" type="button" data-card="${card.id}" data-pay="${p.id}" title="Delete this payment" aria-label="Delete this payment">×</button>
        </span>
      </div>`;
    }).join('')
    : '<p class="text-muted small mb-0">No payments yet.</p>';
  return `<details class="mt-3">
    <summary class="small text-muted">Payments (${rows.length})</summary>
    <div class="mt-1">${body}</div>
    <p class="small text-muted mt-2 mb-0">A payment is the money leaving checking — it came out of the categories its charges were tagged with. Use <strong>Edit</strong> to move that money to different categories, or <strong>×</strong> to delete the payment and put those charges back to unpaid.</p>
  </details>`;
}

function ccCardHtml(c, colorIndex) {
  const toPay = c.charges.filter(ch => ch.status !== 'paid');
  const paid = c.charges.filter(ch => ch.status === 'paid');
  const openTotal = r2(toPay.reduce((s, ch) => s + ch.amount, 0));
  const openPaid = r2(toPay.reduce((s, ch) => s + (ch.paid || 0), 0));
  const openPct = openTotal > 0 ? Math.max(0, Math.min(100, Math.round((openPaid / openTotal) * 100))) : 0;
  const initial = (String(c.name).match(/[a-z0-9]/i) || ['?'])[0].toUpperCase();
  const limit = (c.credit_limit === null || c.credit_limit === undefined || Number(c.credit_limit) <= 0) ? null : Number(c.credit_limit);
  const available = limit === null ? null : r2(limit - c.owed);
  const utilPct = limit ? Math.max(0, Math.min(100, Math.round((c.owed / limit) * 100))) : 0;
  const utilCls = utilPct >= 90 ? 'is-danger' : utilPct >= 70 ? 'is-warn' : '';
  const owed = (c.owed > 0
    ? `<div class="fs-4 fw-bold neg">${fmt(c.owed)}</div><div class="small text-muted">still owed</div>`
    : `<div class="fs-4 fw-bold pos">${fmt(0)}</div><div class="small text-success">All caught up ✓</div>`) +
    (limit === null
      ? '<div class="small text-muted">no limit set</div>'
      : `<div class="small ${available < 0 ? 'neg' : 'text-success'}">${available < 0 ? 'over limit by ' + fmt(-available) : fmt(available) + ' available'}</div>` +
        `<div class="small text-muted">of ${fmt(limit)} limit</div>`);
  const payRows = toPay.length
    ? toPay.map(ch => ccChargeRow(c.id, ch)).join('')
    : '<tr><td colspan="6" class="text-muted small">Nothing to pay — new charges show up here.</td></tr>';
  const paidRows = paid.length
    ? paid.map(ch => ccChargeRow(c.id, ch)).join('')
    : '<tr><td colspan="6" class="text-muted small">No paid charges yet.</td></tr>';
  return `<div class="card cc-card ${bkClass(colorIndex)} mb-3" data-card="${c.id}">
    <div class="card-body">
      <div class="cc-head mb-2">
        <span class="bucket-avatar" aria-hidden="true">${esc(initial)}</span>
        <div class="cc-name-group">
          <div class="input-group input-group-sm">
            <span class="input-group-text d-none d-md-flex">Card</span>
            <input class="form-control cc-name" value="${esc(c.name)}" aria-label="Card name">
          </div>
          <div class="input-group input-group-sm mt-1">
            <span class="input-group-text">Limit</span>
            <input type="number" step="0.01" min="0" class="form-control cc-limit" value="${limit === null ? '' : limit}" placeholder="none" aria-label="Credit limit">
            <button class="btn btn-outline-primary cc-rename" type="button" data-card="${c.id}">Save card</button>
          </div>
        </div>
        <div class="cc-owed">${owed}</div>
        <div class="cc-head-actions">
          <button class="btn btn-success btn-sm cc-pay" type="button" data-card="${c.id}" ${c.owed > 0 ? '' : 'disabled'}>Pay card</button>
          <button class="btn btn-outline-danger btn-sm cc-del-card" type="button" data-card="${c.id}">Delete card</button>
        </div>
      </div>
      ${limit !== null ? `<div class="cc-limit mb-2">
        <div class="d-flex justify-content-between small text-muted">
          <span>${fmt(c.owed)} used of ${fmt(limit)}</span>
          <span>${utilPct}% used</span>
        </div>
        <div class="progress cc-limit-bar ${utilCls}" style="height:6px" role="progressbar" aria-label="Credit limit used" aria-valuenow="${utilPct}" aria-valuemin="0" aria-valuemax="100">
          <div class="progress-bar" style="width:${utilPct}%"></div>
        </div>
      </div>` : ''}
      ${openTotal > 0 ? `<div class="mb-2">
        <div class="progress" style="height:8px" role="progressbar" aria-label="Paid on the charges still on this card" aria-valuenow="${openPct}" aria-valuemin="0" aria-valuemax="100">
          <div class="progress-bar" style="width:${openPct}%;background:var(--bk)"></div>
        </div>
        <div class="d-flex justify-content-between small text-muted mt-1 flex-wrap gap-2">
          <span>${fmt(openPaid)} paid of ${fmt(openTotal)} on this card</span>
          <span>${c.last_payment_date ? 'Last payment ' + c.last_payment_date : ''}</span>
        </div>
      </div>` : ''}
      ${ccCardImpactHtml(c)}
      <form class="row g-2 align-items-end cc-charge-form cc-charge-sticky" data-card="${c.id}">
        <div class="col-4 col-md-2 order-1 order-md-1">
          <label class="form-label small mb-0">Date</label>
          <input type="date" class="form-control form-control-sm cc-date" value="${localDate()}" required>
        </div>
        <div class="col-4 col-md-2 order-2 order-md-3">
          <label class="form-label small mb-0">Amount</label>
          <input type="number" step="0.01" min="0.01" class="form-control form-control-sm cc-amount" placeholder="0.00" required>
        </div>
        <div class="col-4 col-md-2 order-3 order-md-5 d-grid">
          <button class="btn btn-outline-primary btn-sm" type="submit"><span class="d-md-none">Add</span><span class="d-none d-md-inline">Add charge</span></button>
        </div>
        <div class="col-7 col-md-3 order-4 order-md-2">
          <label class="form-label small mb-0">What</label>
          <input type="text" class="form-control form-control-sm cc-desc" placeholder="Groceries" required>
        </div>
        <div class="col-5 col-md-3 order-5 order-md-4">
          <label class="form-label small mb-0">Category</label>
          <select class="form-select form-select-sm cc-cat">${ccCatOptions('')}</select>
        </div>
        <div class="col-12 order-6 cc-status-row d-flex flex-wrap align-items-center gap-2">
          <span class="small cc-status"></span>
          <button class="btn btn-link btn-sm p-0 ms-auto cc-interest" type="button" title="Pre-fill an interest charge">Charged interest? Fill it in →</button>
        </div>
      </form>
      <h6 class="mt-3 mb-1">To pay <span class="badge bg-danger">${toPay.length}</span></h6>
      <div class="table-responsive">
        <table class="table table-sm mb-0 cc-table">
          <thead><tr><th>Date</th><th>What</th><th>Category</th><th class="text-end">Amount</th><th>Status</th><th></th></tr></thead>
          <tbody>${payRows}</tbody>
        </table>
      </div>
      <details class="mt-3">
        <summary class="small text-muted">Paid — history (${paid.length})</summary>
        <div class="table-responsive mt-2">
          <table class="table table-sm mb-0 cc-table text-muted">
            <thead><tr><th>Date</th><th>What</th><th>Category</th><th class="text-end">Amount</th><th>Status</th><th></th></tr></thead>
            <tbody>${paidRows}</tbody>
          </table>
        </div>
      </details>
      ${ccPaymentsHtml(c)}
    </div>
  </div>`;
}

// The combined readout: every category that still has money on a card, and
// what it would hold if all of them were paid right now.
function ccReadoutRows() {
  const env = ccEnvelopeMap();
  const map = new Map();
  (ccData || []).forEach(card => {
    (card.by_category || []).forEach(r => {
      if (!(r.unpaid > 0)) return;
      let m = map.get(r.category);
      if (!m) { m = { category: r.category, unpaid: 0, paid: 0, byCard: [] }; map.set(r.category, m); }
      m.unpaid = r2(m.unpaid + r.unpaid);
      m.paid = r2(m.paid + r.paid);
      m.byCard.push(card.name + ' ' + fmt(r.unpaid));
    });
  });
  return [...map.values()].map(m => {
    const now = env.has(m.category) ? env.get(m.category) : null;
    return {
      category: m.category,
      unpaid: m.unpaid,
      paid: m.paid,
      byCard: m.byCard,
      now: now,
      after: now === null ? null : r2(now - m.unpaid),
    };
  }).sort((a, b) => b.unpaid - a.unpaid);
}

function ccAllHtml() {
  const cards = ccData || [];
  const rows = ccReadoutRows();
  if (!rows.length) {
    const limited = cards.filter(c => c.credit_limit !== null && c.credit_limit !== undefined && c.credit_limit > 0);
    const totalLimit = r2(limited.reduce((s, c) => s + c.credit_limit, 0));
    const available = r2(limited.reduce((s, c) => s + Math.max(0, c.credit_limit - c.owed), 0));
    return `<div class="card"><div class="card-body">
      <h5>By category</h5>
      <p class="small text-muted mb-0">${cards.length ? 'Every card is paid off, so each category is exactly what the Categories tab says. Add a charge and it will show up here.' : 'No cards yet. Add one above, then add its charges.'}</p>
      ${limited.length ? `<div class="d-flex justify-content-between small border-top pt-2 mt-2">
        <span class="text-muted">Credit available across your cards</span>
        <span class="fw-bold pos">${fmt(available)} <span class="text-muted fw-normal">of ${fmt(totalLimit)}</span></span>
      </div>` : ''}
    </div></div>`;
  }
  const totalUnpaid = r2(rows.reduce((s, r) => s + r.unpaid, 0));
  const year = String(new Date().getFullYear());
  const totalPaid = r2(cards.reduce((s, c) => s + (c.payments || [])
    .filter(p => String(p.date).slice(0, 4) === year)
    .reduce((a, p) => a + p.amount, 0), 0));
  // The whole checking balance minus every unpaid charge, not just the
  // categories these cards happen to touch: money in untouched envelopes is
  // still money available to pay the card.
  const checking = r2((ccSummary && ccSummary.balance) || 0);
  const wouldLeft = r2(checking - totalUnpaid);
  const limited = cards.filter(c => c.credit_limit !== null && c.credit_limit !== undefined && c.credit_limit > 0);
  const totalLimit = r2(limited.reduce((s, c) => s + c.credit_limit, 0));
  const limitedOwed = r2(limited.reduce((s, c) => s + c.owed, 0));
  const availableCredit = r2(Math.max(0, totalLimit - limitedOwed));
  const overLimit = r2(Math.max(0, limitedOwed - totalLimit));
  const red = rows.filter(r => r.after !== null && r.after < 0);
  const missing = rows.filter(r => r.now === null);
  return `<div class="card mb-3">
    <div class="card-body">
      <h5 class="mb-1">If every card were paid today</h5>
      <p class="text-muted small mb-3">Your whole checking balance minus what is still on the cards — then what each category would really have left. Green is yours to keep, red is still on a card.</p>
      <div class="row g-2 mb-3">
        <div class="col-6 col-md-3"><div class="stat-tile stat-good"><div class="stat-num">${fmt(wouldLeft)}</div><div class="stat-label">left in checking</div><div class="stat-note">${fmt(checking)} − ${fmt(totalUnpaid)} on cards</div></div></div>
        <div class="col-6 col-md-3"><div class="stat-tile stat-bad"><div class="stat-num">${fmt(totalUnpaid)}</div><div class="stat-label">still on cards</div></div></div>
        <div class="col-6 col-md-3"><div class="stat-tile ${overLimit > 0 ? 'stat-bad' : (limited.length ? 'stat-good' : 'stat-plain')}"><div class="stat-num">${limited.length ? fmt(availableCredit) : '—'}</div><div class="stat-label">credit available</div><div class="stat-note">${limited.length ? (overLimit > 0 ? 'over limit by ' + fmt(overLimit) : 'of ' + fmt(totalLimit) + ' limit') : 'no limits set'}</div></div></div>
        <div class="col-6 col-md-3"><div class="stat-tile stat-plain"><div class="stat-num">${fmt(totalPaid)}</div><div class="stat-label">paid this year</div></div></div>
      </div>
      ${red.length ? `<div class="alert alert-warning small"><strong>Paying all cards today would put ${red.length === 1 ? 'a category' : red.length + ' categories'} in the red:</strong> ${red.slice(0, 4).map(r => esc(r.category) + ' by ' + fmt(-r.after)).join(', ')}${red.length > 4 ? '…' : ''}. Pay part of a card, or move money first.</div>` : ''}
      ${missing.length ? `<div class="alert alert-info small"><strong>No matching category:</strong> ${missing.map(r => esc(r.category)).join(', ')}. Those charges are untagged (or tagged with a name that no longer exists), so a payment would land in a "Credit Card" category you have not created. Tag them, or add that category.</div>` : ''}
      <div>
        ${rows.map(r => {
          const max = Math.max(r.now || 0, r.unpaid, 1);
          const afterPct = r.after === null ? 0 : Math.max(0, Math.min(100, (r.after / max) * 100));
          const owedPct = Math.max(0, Math.min(100, (r.unpaid / max) * 100));
          return `<div class="cc-cat-row py-2 border-top">
          <div class="d-flex justify-content-between align-items-baseline gap-2">
            <div class="fw-semibold">${esc(r.category)}</div>
            <div class="fs-5 fw-bold ${r.after !== null && r.after < 0 ? 'neg' : (r.after !== null ? 'pos' : 'text-muted')}">${r.after === null ? '—' : fmt(r.after)}</div>
          </div>
          <div class="cc-cat-math text-muted d-flex">
            <span title="Envelope balance">env ${r.now === null ? '—' : fmt(r.now)}</span>
            <span class="neg" title="Still unpaid on all cards">cards ${fmt(-r.unpaid)}</span>
            ${cards.length > 1 ? `<span>${r.byCard.map(esc).join(' · ')}</span>` : ''}
          </div>
          <div class="impact-bar" title="green = left after paying, red = on cards"><div class="impact-after" style="width:${afterPct}%"></div><div class="impact-owed" style="width:${owedPct}%"></div></div>
        </div>`;
        }).join('')}
      </div>
      <div class="d-flex justify-content-between border-top pt-2 mt-1">
        <span class="small text-muted">Total still on the cards</span>
        <span class="fw-bold ${totalUnpaid > 0 ? 'neg' : ''}">${fmt(totalUnpaid)}</span>
      </div>
      <p class="small text-muted mt-2 mb-0">Paid this year on these cards: ${fmt(totalPaid)}.</p>
    </div>
  </div>`;
}

async function loadCreditCards() {
  if (!categories.length) await loadCategories();
  const [cards, sum] = await Promise.all([api('/api/credit-cards'), api('/api/summary')]);
  ccData = cards;
  ccSummary = sum;
  const ids = cards.map(c => String(c.id));
  if (!ccActive || (ccActive !== 'all' && !ids.includes(ccActive))) ccActive = ids[0] || 'all';
  $('cc-empty').classList.toggle('d-none', cards.length > 0);
  $('cc-tabs').innerHTML = cards.map((c, i) =>
    `<button type="button" class="nav-link ${bkClass(i)}${ccActive === String(c.id) ? ' active' : ''}" data-cc-tab="${c.id}">${esc(c.name)}</button>`
  ).join('') + (cards.length ? `<button type="button" class="nav-link bk-c5${ccActive === 'all' ? ' active' : ''}" data-cc-tab="all">By category</button>` : '');
  $('cc-tabs').classList.toggle('d-none', cards.length === 0);
  const card = cards.find(c => String(c.id) === ccActive);
  $('cc-cards').innerHTML = (ccActive === 'all' || !card) ? ccAllHtml() : ccCardHtml(card, cards.indexOf(card));
}

function openCcPay(cardId) {
  const card = (ccData || []).find(c => c.id === cardId);
  if (!card) return;
  if (!(card.owed > 0)) return;
  ccPayCard = card;
  $('cc-pay-title').textContent = 'Pay ' + card.name;
  $('cc-pay-amount').value = Number(card.owed).toFixed(2);
  $('cc-pay-amount').max = String(card.owed);
  $('cc-pay-date').value = localDate();
  $('cc-pay-help').textContent = 'Still owed ' + fmt(card.owed) +
    '. A part payment is fine — the oldest charges are paid first, and the rest stays on the card.';
  ccPayModal.show();
  updateCcPayPreview();
}

let ccPreviewSeq = 0;
async function updateCcPayPreview() {
  const el = $('cc-pay-preview');
  if (!ccPayCard) return;
  const amt = Math.round((parseFloat($('cc-pay-amount').value) || 0) * 100) / 100;
  if (!(amt > 0)) {
    el.textContent = 'Enter an amount to see where it goes.';
    el.className = 'small mt-3 text-muted';
    return;
  }
  const seq = ++ccPreviewSeq;
  try {
    const pv = await api('/api/credit-cards/' + ccPayCard.id + '/preview?amount=' + encodeURIComponent(amt));
    if (seq !== ccPreviewSeq) return;
    const parts = pv.groups.map(g => `<strong>${esc(g.category)}</strong> −${fmt(g.amount)}`);
    el.innerHTML = 'This payment will go to transactions as: ' + parts.join(', ') +
      (pv.remaining > 0 ? `<br><span class="text-muted">${fmt(pv.remaining)} stays on the card.</span>` : '');
    el.className = 'small mt-3 text-success';
  } catch (e) {
    if (seq !== ccPreviewSeq) return;
    el.textContent = e.message;
    el.className = 'small mt-3 text-danger';
  }
}

async function saveCcPay() {
  if (!ccPayCard) return;
  const amt = Math.round((parseFloat($('cc-pay-amount').value) || 0) * 100) / 100;
  const date = $('cc-pay-date').value;
  const preview = $('cc-pay-preview');
  const failMsg = msg => { preview.textContent = msg; preview.className = 'small mt-3 text-danger'; };
  if (!(amt > 0)) return failMsg('Enter an amount greater than zero.');
  if (!date) return failMsg('Pick a date.');
  const card = ccPayCard;
  const snapshot = Backend.exportBinary();
  $('cc-pay-save').disabled = true;
  try {
    const r = await japi('/api/credit-cards/' + card.id + '/pay', 'POST', { amount: amt, date });
    ccPayModal.hide();
    offerUndo('Paid ' + fmt(r.amount) + ' on ' + card.name + '.', snapshot);
    await refreshApp();
    setCcStatus(card.id, r.remaining > 0
      ? 'Paid ' + fmt(r.amount) + ' — ' + fmt(r.remaining) + ' still owed.'
      : 'Paid off. All caught up ✓', 'text-success');
  } catch (e) {
    failMsg(e.message);
  } finally {
    $('cc-pay-save').disabled = false;
  }
}

function openCcCharge(cardId, chargeId) {
  const card = (ccData || []).find(c => c.id === cardId);
  const ch = card && card.charges.find(x => x.id === chargeId);
  if (!ch) return;
  if (ch.status !== 'unpaid') {
    alert('That charge is already (partly) paid, so it is history now. Delete the payment if it was wrong.');
    return;
  }
  ccEditTarget = { cardId: cardId, chargeId: chargeId };
  const split = (ch.parts || []).length > 0;
  $('cc-charge-date').value = ch.date;
  $('cc-charge-amount').value = Number(ch.amount).toFixed(2);
  $('cc-charge-amount').readOnly = split;
  $('cc-charge-desc').value = ch.description;
  $('cc-charge-cat').innerHTML = ccCatOptions(ch.category || '');
  $('cc-charge-cat-wrap').classList.toggle('d-none', split);
  $('cc-charge-status').textContent = split
    ? 'This charge is split across categories — use the Split button on its row to change the parts.'
    : '';
  ccChargeModal.show();
}

async function saveCcCharge() {
  if (!ccEditTarget) return;
  const status = $('cc-charge-status');
  const failMsg = msg => { status.textContent = msg; status.className = 'small text-danger mt-2'; };
  const body = {
    date: $('cc-charge-date').value,
    description: $('cc-charge-desc').value.trim(),
  };
  if (!$('cc-charge-amount').readOnly) body.amount = $('cc-charge-amount').value;
  if (!$('cc-charge-cat-wrap').classList.contains('d-none')) body.category = $('cc-charge-cat').value;
  if (!body.date) return failMsg('Pick a date.');
  if (!body.description) return failMsg('What was bought? A short description is required.');
  if (body.amount !== undefined && !(parseFloat(body.amount) > 0)) return failMsg('Enter an amount greater than zero.');
  const target = ccEditTarget;
  $('cc-charge-save').disabled = true;
  try {
    await japi('/api/credit-cards/' + target.cardId + '/charges/' + target.chargeId, 'PATCH', body);
    ccChargeModal.hide();
    await refreshApp();
    setCcStatus(target.cardId, 'Charge updated.', 'text-success');
  } catch (e) {
    failMsg(e.message);
  } finally {
    $('cc-charge-save').disabled = false;
  }
}

// ---- split a charge across categories (same idea as splitting an expense) ----
function openCcSplit(cardId, chargeId) {
  const card = (ccData || []).find(c => c.id === cardId);
  const ch = card && card.charges.find(x => x.id === chargeId);
  if (!ch) return;
  if (ch.status !== 'unpaid') {
    alert('That charge is already (partly) paid, so it is history now. Delete the payment if it was wrong.');
    return;
  }
  ccSplitTarget = { cardId: cardId, chargeId: chargeId, amount: ch.amount };
  $('cc-split-desc').textContent = ch.description + ' — ' + fmt(ch.amount) + ' on ' + ch.date + '.';
  $('cc-split-target').textContent = fmt(ch.amount);
  $('cc-split-rows').innerHTML = '';
  const rows = (ch.parts && ch.parts.length)
    ? ch.parts
    : [{ category: ch.category || '', amount: ch.amount }];
  rows.forEach(p => addCcSplitRow(p.amount, p.category));
  ccSplitTotal();
  ccSplitModal.show();
}

function addCcSplitRow(amount, category) {
  const one = document.querySelectorAll('#cc-split-rows .ccs-row').length === 0;
  const div = document.createElement('div');
  div.className = 'row g-2 mb-1 align-items-center ccs-row';
  div.innerHTML = `<div class="col-4"><input type="number" step="0.01" min="0.01" class="form-control form-control-sm ccs-amt" value="${amount != null ? Number(amount).toFixed(2) : ''}" placeholder="0.00"></div>
    <div class="col-7"><select class="form-select form-select-sm ccs-cat">${ccCatOptions(category || '')}</select></div>
    <div class="col-1"><button type="button" class="btn btn-outline-danger btn-sm ccs-rm"${one ? ' disabled' : ''} title="Remove part">×</button></div>`;
  div.querySelector('.ccs-rm').addEventListener('click', () => {
    if (document.querySelectorAll('#cc-split-rows .ccs-row').length <= 1) return;
    div.remove();
    ccSplitTotal();
  });
  div.querySelectorAll('input,select').forEach(el => el.addEventListener('input', ccSplitTotal));
  $('cc-split-rows').appendChild(div);
  ccSplitTotal();
}

function ccSplitTotal() {
  const totalC = [...document.querySelectorAll('#cc-split-rows .ccs-amt')]
    .reduce((s, i) => s + Math.round((parseFloat(i.value) || 0) * 100), 0);
  const targetC = ccSplitTarget ? Math.round(ccSplitTarget.amount * 100) : 0;
  const leftC = targetC - totalC;
  const el = $('cc-split-total');
  el.textContent = fmt(totalC / 100);
  el.className = leftC === 0 ? 'text-success fw-bold' : 'text-danger fw-bold';
  const left = $('cc-split-left');
  left.textContent = leftC === 0
    ? '— all split'
    : (leftC > 0 ? fmt(leftC / 100) + ' left' : fmt(-leftC / 100) + ' over');
  left.className = leftC === 0 ? 'text-success' : 'text-danger';
}

async function saveCcSplit() {
  if (!ccSplitTarget) return;
  const rows = [...document.querySelectorAll('#cc-split-rows .ccs-row')].map(r => ({
    amount: Math.round((parseFloat(r.querySelector('.ccs-amt').value) || 0) * 100) / 100,
    category: r.querySelector('.ccs-cat').value,
  }));
  if (rows.some(r => !r.category)) {
    alert('Pick a category for every part.');
    return;
  }
  const target = ccSplitTarget;
  $('cc-split-save').disabled = true;
  try {
    await japi('/api/credit-cards/' + target.cardId + '/charges/' + target.chargeId, 'PATCH', { parts: rows });
    ccSplitModal.hide();
    await refreshApp();
    setCcStatus(target.cardId, 'Split saved.', 'text-success');
  } catch (e) {
    alert(e.message);
  } finally {
    $('cc-split-save').disabled = false;
  }
}

// ---- edit or delete a payment after the fact ----
// A payment is one expense, so re-tagging it only moves money between
// envelopes: the card, its charges and the paid amount stay exactly as they
// were. Deleting it removes the expense and puts the charges back to unpaid.
function ccPaymentCatOptions(selected) {
  const list = categories.filter(c => c !== REVIEW_CAT);
  if (selected && !list.includes(selected)) list.push(selected);
  return '<option value="">— none —</option>' +
    list.map(c => `<option value="${esc(c)}" ${c === selected ? 'selected' : ''}>${esc(c)}</option>`).join('');
}

function openCcPayment(cardId, paymentId) {
  const card = (ccData || []).find(c => c.id === cardId);
  const p = card && (card.payments || []).find(x => x.id === paymentId);
  if (!p) return;
  ccPaymentTarget = { cardId: cardId, paymentId: paymentId, amount: p.amount };
  $('cc-payment-title').textContent = 'Edit payment — ' + card.name;
  $('cc-payment-sub').textContent = fmt(p.amount) + ' paid on ' + p.date + '. Choose the categories the money should come out of.';
  $('cc-payment-target').textContent = fmt(p.amount);
  $('cc-payment-rows').innerHTML = '';
  const rows = (p.parts && p.parts.length)
    ? p.parts
    : [{ category: categories.find(c => c !== REVIEW_CAT) || '', amount: p.amount }];
  rows.forEach(r => addCcPaymentRow(r.amount, r.category));
  ccPaymentTotal();
  ccPaymentModal.show();
}

function addCcPaymentRow(amount, category) {
  const one = document.querySelectorAll('#cc-payment-rows .ccp-row').length === 0;
  const div = document.createElement('div');
  div.className = 'row g-2 mb-1 align-items-center ccp-row';
  div.innerHTML = `<div class="col-7"><select class="form-select form-select-sm ccp-cat" aria-label="Category">${ccPaymentCatOptions(category || '')}</select></div>
    <div class="col-4"><input type="number" step="0.01" min="0" class="form-control form-control-sm ccp-amt" value="${amount != null ? Number(amount).toFixed(2) : ''}" placeholder="0.00" aria-label="Amount"></div>
    <div class="col-1"><button type="button" class="btn btn-outline-danger btn-sm ccp-rm" title="Remove" aria-label="Remove this category"${one ? ' disabled' : ''}>×</button></div>`;
  div.querySelector('.ccp-rm').addEventListener('click', () => {
    if (document.querySelectorAll('#cc-payment-rows .ccp-row').length <= 1) return;
    div.remove();
    ccPaymentTotal();
  });
  div.querySelectorAll('input,select').forEach(el => el.addEventListener('input', ccPaymentTotal));
  $('cc-payment-rows').appendChild(div);
  ccPaymentTotal();
}

function ccPaymentValues() {
  return [...document.querySelectorAll('#cc-payment-rows .ccp-row')].map(r => ({
    amount: Math.round((parseFloat(r.querySelector('.ccp-amt').value) || 0) * 100) / 100,
    category: r.querySelector('.ccp-cat').value,
  }));
}

function ccPaymentTotal() {
  const totalC = ccPaymentValues().reduce((s, p) => s + Math.round(p.amount * 100), 0);
  const targetC = ccPaymentTarget ? Math.round(ccPaymentTarget.amount * 100) : 0;
  const diffC = targetC - totalC;
  const el = $('cc-payment-total');
  el.textContent = fmt(totalC / 100);
  el.className = totalC === targetC ? 'text-success fw-bold' : 'text-danger fw-bold';
  const left = $('cc-payment-left');
  left.textContent = totalC === targetC ? '— all assigned' : '— ' + fmt(Math.abs(diffC) / 100) + (diffC > 0 ? ' left' : ' over');
  left.className = 'text-muted';
  $('cc-payment-save').disabled = totalC !== targetC;
}

async function saveCcPayment() {
  if (!ccPaymentTarget) return;
  const parts = ccPaymentValues().filter(p => p.amount > 0 && p.category);
  if (parts.some(p => !p.category)) { alert('Pick a category for every amount.'); return; }
  const totalC = parts.reduce((s, p) => s + Math.round(p.amount * 100), 0);
  if (totalC !== Math.round(ccPaymentTarget.amount * 100)) {
    alert('The categories must add up to ' + fmt(ccPaymentTarget.amount) + '.');
    return;
  }
  const target = ccPaymentTarget;
  $('cc-payment-save').disabled = true;
  try {
    await japi('/api/credit-cards/' + target.cardId + '/payments/' + target.paymentId, 'PATCH', { parts: parts });
    ccPaymentModal.hide();
    await refreshApp();
    setCcStatus(target.cardId, 'Payment categories saved.', 'text-success');
  } catch (e) {
    alert(e.message);
  } finally {
    $('cc-payment-save').disabled = false;
  }
}

async function deleteCcPayment(cardId, paymentId) {
  const snapshot = Backend.exportBinary();
  await japi('/api/credit-cards/' + cardId + '/payments/' + paymentId, 'DELETE');
  ccPaymentModal.hide();
  offerUndo('Card payment deleted — its charges are unpaid again.', snapshot);
  await refreshApp();
}

function renderEnvChips() {
  $('env-chips').innerHTML = envDraft.length
    ? envDraft.map((c, i) => `<span class="env-chip ${catClass(c) || bkClass(i)}"><span class="bk-dot"></span>${esc(c)} <button type="button" class="btn btn-sm env-rm" data-i="${i}" title="Remove ${esc(c)}" aria-label="Remove ${esc(c)}">×</button></span>`).join('')
    : '<span class="text-muted small">No categories yet.</span>';
}

async function loadSettings() {
  const cfg = await api('/api/config');
  envDraft = [...(cfg.envelopes || [])];
  $('review-cat').value = cfg.review_category || 'Needs Review';
  renderEnvChips();
  updateSyncDetail();
}

async function saveConfigPatch(patch) {
  await japi('/api/config', 'POST', patch);
  const cfg = await api('/api/config');
  REVIEW_CAT = cfg.review_category || 'Needs Review';
  updateReviewName();
  await loadCategories(true);
  await refreshApp();
}

function setCloseStatus(msg, cls) {
  $('close-status').textContent = msg || '';
  $('close-status').className = 'small ' + (cls || 'text-muted');
}

// ---- overview: cash on hand vs card debt, one screen ----
const r2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

function goTab(name) {
  showTab(name);
}

function sparkline(points) {
  const vals = points.map(p => p.net);
  const w = 600, h = 90, pad = 8;
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = (max - min) || 1;
  const x = i => pad + (i * (w - 2 * pad)) / Math.max(1, vals.length - 1);
  const y = v => h - pad - ((v - min) / span) * (h - 2 * pad);
  const d = vals.map((v, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ',' + y(v).toFixed(1)).join(' ');
  const zero = (min < 0 && max > 0)
    ? '<line x1="' + pad + '" x2="' + (w - pad) + '" y1="' + y(0).toFixed(1) + '" y2="' + y(0).toFixed(1) + '" stroke="var(--bs-border-color)" stroke-dasharray="4 4"/>'
    : '';
  return '<svg viewBox="0 0 ' + w + ' ' + h + '" width="100%" height="90" preserveAspectRatio="none" role="img" aria-label="Net worth by month">' +
    zero + '<path d="' + d + '" fill="none" stroke="var(--bs-primary)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg>';
}

async function loadOverview() {
  const [s, savings, cards, history] = await Promise.all([
    api('/api/summary'), api('/api/savings'), api('/api/credit-cards'), api('/api/net-worth'),
  ]);
  let rep = null;
  try { rep = await api('/api/report?month=' + encodeURIComponent(localMonth())); } catch (e) { rep = null; }

  const cash = r2(s.balance + savings.balance);
  const debt = r2(cards.reduce((t, c) => t + c.owed, 0));
  const net = r2(cash - debt);
  const limited = cards.filter(c => c.credit_limit !== null && c.credit_limit !== undefined && c.credit_limit > 0);
  const totalLimit = r2(limited.reduce((t, c) => t + c.credit_limit, 0));
  const creditLeft = r2(Math.max(0, totalLimit - limited.reduce((t, c) => t + c.owed, 0)));
  const envelopes = s.envelopes.filter(e => e.available !== null)
    .slice().sort((a, b) => b.available - a.available);
  const negatives = s.envelopes.filter(e => e.available !== null && e.available < 0);
  const review = s.needs_review.length;
  const emptyBudget = envelopes.length === 0;

  const stat = (label, value, sub, cls, accent) => `<div class="col-12 col-sm-4">
    <div class="stat-card ${accent} h-100">
      <div class="stat-eyebrow">${esc(label)}</div>
      <div class="stat-big ${cls || ''}">${fmt(value)}</div>
      <div class="stat-sub">${sub}</div>
    </div></div>`;

  const top = envelopes.slice(0, 6);
  const more = envelopes.length - top.length;
  const envRows = top.length
    ? top.map(e => `<tr><td><span class="cat-name ${catClass(e.name)}"><span class="bk-dot"></span>${esc(e.name)}</span></td><td class="text-end ${e.available < 0 ? 'neg' : ''}">${fmt(e.available)}</td></tr>`).join('')
    : '<tr><td class="text-muted" colspan="2">No categories yet.</td></tr>';
  const envMore = more > 0
    ? `<tr><td colspan="2" class="text-muted small">…and ${more} more — open Categories for the full list.</td></tr>`
    : '';

  const cardRows = cards.length
    ? cards.map((c, i) => `<tr><td><span class="cat-name ${bkClass(i)}"><span class="bk-dot"></span>${esc(c.name)}</span></td><td class="text-end ${c.owed > 0 ? 'neg' : 'text-muted'}">${c.owed > 0 ? fmt(c.owed) : 'paid'}</td></tr>`).join('')
    : '<tr><td class="text-muted" colspan="2">No cards tracked.</td></tr>';

  const monthName = (() => {
    const d = new Date();
    return d.toLocaleString('en-US', { month: 'long', year: 'numeric' });
  })();
  const monthRows = rep ? `
    <div class="d-flex justify-content-between small"><span class="text-muted">Received</span><span class="pos">${fmt(rep.received)}</span></div>
    <div class="d-flex justify-content-between small"><span class="text-muted">Spent</span><span class="neg">${fmt(rep.spent)}</span></div>
    <div class="d-flex justify-content-between small border-top mt-1 pt-1"><span class="text-muted">Net</span><span class="${rep.net < 0 ? 'neg' : 'pos'} fw-bold">${fmt(rep.net)}</span></div>
    ${(rep.savings && (rep.savings.to || rep.savings.from)) ? `<div class="small text-muted mt-1">Savings moved: ${fmt(rep.savings.to)} to the account, ${fmt(rep.savings.from)} back.</div>` : ''}
  ` : '<div class="small text-muted">No activity yet.</div>';

  const warn = negatives.length
    ? `<div class="alert alert-warning small mb-3">
        <strong>${negatives.length} categor${negatives.length === 1 ? 'y is' : 'ies are'} in the red</strong> (${negatives.slice(0, 3).map(e => esc(e.name)).join(', ')}${negatives.length > 3 ? '…' : ''}) — that money is already promised to something.
        <button class="btn btn-sm btn-outline-primary ms-1" data-goto="categories">Open Categories</button>
      </div>`
    : '';
  const setupCallout = emptyBudget
    ? `<div class="alert alert-info small mb-3">
        <strong>Nothing budgeted yet.</strong> Add your categories first, then enter today's balance as income.
        <button class="btn btn-sm btn-outline-primary ms-1" data-goto="categories">Open Categories</button>
      </div>`
    : '';
  const reviewCallout = review > 0
    ? `<div class="alert alert-info small mb-3">
        <strong>${review} expense${review === 1 ? '' : 's'} need${review === 1 ? 's' : ''} a category.</strong>
        <button class="btn btn-sm btn-outline-primary ms-1" data-goto="review">Review them</button>
      </div>`
    : '';

  $('overview-body').innerHTML = `
    <div class="row g-3 mb-3">
      ${stat('Cash on hand', cash, 'Checking ' + fmt(s.balance) + ' · Savings ' + fmt(savings.balance),
             cash < 0 ? 'neg' : '', 'bk-c2')}
      ${stat('Card debt', debt, cards.length
               ? cards.length + ' card' + (cards.length === 1 ? '' : 's') + ' tracked'
               : 'No cards tracked',
             debt > 0 ? 'neg' : '', 'bk-c0')}
      ${stat('Net of debt', net, debt > 0 ? 'Cash minus what you owe' : 'No card debt — this is all yours',
             net < 0 ? 'neg' : '', 'bk-c4')}
    </div>

    <p class="stat-help small text-muted mb-3">Cash is checking plus savings at the bank. Card debt is still unpaid on your cards, so <strong>net</strong> is what you would have if every card were paid today.</p>

    ${setupCallout}
    ${warn}
    ${reviewCallout}

    <div class="row g-3 mb-3">
      <div class="col-12 col-lg-6">
        <div class="card cash-card h-100">
          <div class="card-body">
            <div class="d-flex justify-content-between align-items-center mb-1 gap-2">
              <h6 class="mb-0">Where the cash is</h6>
              <div class="d-flex gap-2">
                <button class="btn btn-link btn-sm p-0 interest-open" type="button">Add interest</button>
                <button class="btn btn-link btn-sm p-0" data-goto="categories">Categories</button>
              </div>
            </div>
            <p class="text-muted small mb-2">What is left in each envelope of the checking budget.</p>
            <table class="table table-sm mb-2"><tbody>${envRows}${envMore}</tbody></table>
            <div class="d-flex justify-content-between small border-top pt-2">
              <span class="text-muted">Checking total</span>
              <span class="fw-bold ${s.balance < 0 ? 'neg' : ''}">${fmt(s.balance)}</span>
            </div>
            <div class="d-flex justify-content-between small">
              <span class="text-muted">${esc(savings.name)} <span class="text-muted">(at the bank)</span></span>
              <span class="fw-bold ${savings.balance < 0 ? 'neg' : ''}">${fmt(savings.balance)}</span>
            </div>
            <button class="btn btn-link btn-sm p-0 mt-1" data-goto="savings">Savings page →</button>
          </div>
        </div>
      </div>
      <div class="col-12 col-lg-6">
        <div class="card owe-card h-100">
          <div class="card-body">
            <div class="d-flex justify-content-between align-items-center mb-1">
              <h6 class="mb-0">What you owe</h6>
              <button class="btn btn-link btn-sm p-0" data-goto="credit-cards">Credit cards</button>
            </div>
            <p class="text-muted small mb-2">Card charges only count against the budget once you pay the card.</p>
            <table class="table table-sm mb-2"><tbody>${cardRows}</tbody></table>
            <div class="d-flex justify-content-between small border-top pt-2">
              <span class="text-muted">Total owed</span>
              <span class="fw-bold ${debt > 0 ? 'neg' : ''}">${fmt(debt)}</span>
            </div>
            ${limited.length ? `<div class="d-flex justify-content-between small">
              <span class="text-muted">Credit available</span>
              <span class="fw-bold ${creditLeft <= 0 ? 'neg' : 'pos'}">${fmt(creditLeft)} <span class="text-muted fw-normal">of ${fmt(totalLimit)}</span></span>
            </div>` : ''}
            <button class="btn btn-link btn-sm p-0 mt-1" data-goto="credit-cards">Pay a card →</button>
          </div>
        </div>
      </div>
    </div>

    <div class="card month-card">
      <div class="card-body">
        <div class="d-flex justify-content-between align-items-center mb-1 flex-wrap gap-2">
          <h6 class="mb-0">${monthName}</h6>
          <button class="btn btn-link btn-sm p-0" data-goto="report">Full report →</button>
        </div>
        <div class="row g-2">
          <div class="col-12">${monthRows}</div>
        </div>
      </div>
    </div>

    <div class="card trend-card mt-3">
      <div class="card-body">
        <div class="d-flex justify-content-between align-items-center mb-1 flex-wrap gap-2">
          <h6 class="mb-0">Net worth trend</h6>
          <span class="small text-muted">${history.length} month${history.length === 1 ? '' : 's'} on record</span>
        </div>
        ${history.length > 1
          ? sparkline(history.slice(-12)) + '<div class="d-flex justify-content-between small text-muted mt-1">'
            + '<span>' + esc(history[0].month) + ' · ' + fmt(history[0].net) + '</span>'
            + '<span>' + esc(history[history.length - 1].month) + ' · ' + fmt(history[history.length - 1].net) + '</span>'
            + '</div>'
          : '<p class="small text-muted mb-0">A point is saved each month, and again when you close a period. Once there are two, the trend appears here.</p>'}
      </div>
    </div>`;
}

$('overview-body').addEventListener('click', e => {
  if (e.target.closest('.interest-open')) { openInterestModal(); return; }
  const b = e.target.closest('[data-goto]');
  if (b) goTab(b.dataset.goto);
});

async function refreshApp() {
  if (!appReady || !Backend.loaded) return;
  await loadSummary();
  await loadIncomeChecks();
  if (!$('tab-overview').classList.contains('d-none')) await loadOverview();
  if (!$('tab-transactions').classList.contains('d-none')) await loadTransactions(true);
  if (!$('tab-savings').classList.contains('d-none')) await loadSavings();
  if (!$('tab-credit-cards').classList.contains('d-none')) await loadCreditCards();
  if (!$('tab-paychecks').classList.contains('d-none')) await loadPaychecks();
  if (!$('tab-report').classList.contains('d-none') && $('report-month').value) await loadReport();
  if (!$('tab-settings').classList.contains('d-none')) await loadSettings();
  updateSyncStatus();
  await updateDataBar();
}

// A file written before savings buckets is copied to Drive untouched before
// this version's first save can replace it. The bytes are parked in IndexedDB
// first, so closing the tab (or being offline) cannot lose the only copy: the
// next entry uploads it. Best effort — never blocks opening the budget.
let upgradeBackupBusy = false;
let preUpgradePersistedFor = null;
async function persistPreUpgradeBytes() {
  const bytes = Backend.preUpgradeBytes;
  if (!bytes || preUpgradePersistedFor === bytes) return;
  try {
    await idbSet('preupgrade.db', bytes);
    preUpgradePersistedFor = bytes;
  } catch (e) { /* the in-memory copy is still tried below */ }
}
async function maybeUploadUpgradeBackup() {
  if (upgradeBackupBusy || !Drive.hasRefresh()) return;
  let bytes = Backend.preUpgradeBytes;
  if (!bytes) {
    try { bytes = await idbGet('preupgrade.db'); } catch (e) {}
  }
  if (!bytes) return;
  upgradeBackupBusy = true;
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    await Drive.uploadBackup('budget-before-upgrade-' + stamp + '.db', bytes);
    Backend.preUpgradeBytes = null;
    preUpgradePersistedFor = null;
    try { await idbDel('preupgrade.db'); } catch (e) {}
  } catch (e) {
    console.warn('pre-upgrade Drive backup failed; will retry', e);
  } finally {
    upgradeBackupBusy = false;
  }
}

async function enterApp() {
  appReady = true;
  await loadCategories(true);
  const cfg = await api('/api/config');
  REVIEW_CAT = cfg.review_category || 'Needs Review';
  updateReviewName();
  await persistPreUpgradeBytes();
  await saveNow();
  await updateDataBar();
  showApp();
  // One point per month for the trend line: only when this month has none yet,
  // so opening the app does not push a new copy to Drive every time.
  try {
    const hist = await api('/api/net-worth');
    if (!hist.some(h => h.month === localMonth())) await japi('/api/net-worth/capture', 'POST', {});
  } catch (e) { /* the overview simply shows fewer points */ }
  await refreshApp();
  startSyncPolling();
  maybeUploadUpgradeBackup().catch(() => {});
  maybeDailyBackup();
}

async function createBudget() {
  try {
    landStatus('Creating…');
    await Backend.createFresh();
    dataName = 'budget.db';
    await saveNow();
    await enterApp();
    await runDriveSync();
    showTab('help'); // brand-new budget: start them on the setup steps
  } catch (e) { landStatus(e.message, 'text-danger'); }
}

async function openFile(file) {
  cancelDriveSync();
  try {
    landStatus('Importing…');
    await Backend.loadFromBinary(new Uint8Array(await file.arrayBuffer()));
    dataName = 'budget.db';
    await saveNow();
    await enterApp();
    landStatus('Imported — uploading to Google Drive…');
    await runDriveSync();
  } catch (e) { landStatus(e.message, 'text-danger'); }
}

// Settings → Data → Import .db. Brings in a budget file from another copy of the
// app — including one this app cannot see in Drive, because a different version
// (or a different Google project) created it. The file is opened and checked
// read-only first, the budget in use is copied to Drive, and only then is it
// replaced, so a wrong file cannot cost anyone their data.
async function importBudgetFile(file) {
  let bytes;
  try { bytes = new Uint8Array(await file.arrayBuffer()); }
  catch (e) { alert('Could not read that file: ' + e.message); return; }

  let info;
  try { info = Backend.inspectBinary(bytes); }
  catch (e) { info = { ok: false, reason: e.message }; }
  if (!info || !info.ok) {
    alert("That file can't be imported.\n\n" + (info && info.reason ? info.reason : 'Unknown problem.'));
    return;
  }

  const parts = [
    info.transactions + (info.transactions === 1 ? ' transaction' : ' transactions')
  ];
  if (info.paychecks) parts.push(info.paychecks + (info.paychecks === 1 ? ' saved check' : ' saved checks'));
  parts.push(info.categories ? info.categories + (info.categories === 1 ? ' category' : ' categories') : 'no category list');

  const msg = 'This file has ' + parts.join(', ') + '.\n\n' +
    (info.categories ? '' :
      'It has no saved category list of its own — the older server version kept categories in config.json — so the list will be rebuilt from the category names already on the transactions.\n\n') +
    'Replace the budget on ALL your devices with this file? A copy of the budget you have now is saved to Google Drive first.';
  if (!confirm(msg)) return;

  cancelDriveSync();
  let before = null;
  try { before = Backend.exportBinary(); } catch (e) {}
  try { await saveNow(); } catch (e) {}
  setSettingsStatus('Importing…');

  // Safety copy of what is open now, before anything is replaced.
  if (before && Drive.hasRefresh()) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    try {
      await Drive.uploadBackup('budget-backup-' + stamp + '.db', before);
    } catch (e) {
      if (!confirm('The Google Drive safety copy failed: ' + e.message + '\n\nImport anyway?')) {
        setSettingsStatus('Import cancelled — nothing was changed.');
        return;
      }
    }
  }

  try {
    await Backend.loadFromBinary(bytes);
  } catch (e) {
    if (before) { try { await Backend.loadFromBinary(before); } catch (e2) {} }
    setSettingsStatus('Import failed — nothing was changed: ' + e.message, 'text-danger');
    return;
  }

  dataName = 'budget.db';
  // An imported server-era file has transactions but no saved category list:
  // rebuild the list from the names in the file so Settings and the pickers
  // are not empty. Only adds names that are actually used.
  let added = [];
  try { added = (await japi('/api/categories/from-data', 'POST', {})).added || []; } catch (e) {}
  await saveNow();
  await enterApp();

  // An explicit replace: record Drive's current timestamp so the sync below
  // uploads this file instead of raising the "another device wrote" banner.
  if (Drive.hasRefresh()) {
    setSettingsStatus('Imported — uploading to Google Drive…');
    try {
      let meta = null;
      try { meta = await Drive.fileMeta(false); } catch (e) { if (e.code === 'NOT_SIGNED_IN') throw e; }
      if (meta) lastKnownRemoteMod = msOf(meta.modifiedTime);
      await runDriveSync();
    } catch (e) { scheduleDriveSync(); }
  }

  setSettingsStatus('Imported ' + parts.join(', ') + '.' +
    (added.length ? ' Added ' + added.length + ' categories found in the file to your list.' : ''), 'text-success');
  if (!info.categories) showTab('categories');
}

async function newBudget() {
  if (!confirm('Replace your budget on ALL devices with a fresh empty one? A point-in-time copy is kept in Google Drive first.')) return;
  cancelDriveSync();
  try {
    await saveNow();
    if (Drive.hasRefresh()) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      await Drive.uploadBackup('budget-backup-' + stamp + '.db', Backend.exportBinary());
    }
    await Backend.createFresh();
    dataName = 'budget.db';
    await saveNow();
    await enterApp();
    await runDriveSync();
  } catch (e) { alert(e.message); }
}

async function downloadBackend() {
  if (!Backend.loaded) return;
  await saveNow();
  downloadBlob(Backend.exportBinary(), dataName);
}

async function reloadSaved() {
  cancelDriveSync();
  suppressDriveSync = true;
  try {
    const bytes = await idbGet('budget.db');
    if (!bytes) { alert('Nothing saved in this browser yet.'); return; }
    await Backend.loadFromBinary(new Uint8Array(bytes));
    await saveNow();
    await enterApp();
  } catch (e) { alert(e.message); }
  finally { suppressDriveSync = false; }
}
let txSearchTimer = null;

function localDate() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function localMonth() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1);
}

function addSplitPart() {
  $('split-parts').insertAdjacentHTML('beforeend', splitPartRow(categories[0] || '', ''));
  updateSplitTotal();
}

function addEditPart() {
  $('edit-parts-rows').insertAdjacentHTML('beforeend', editPartRow(categories[0] || '', ''));
  updateEditPartsTotal();
}

function addPaycheck() {
  const counts = document.querySelectorAll('#paycheck-cards .pk-card').length;
  const html = pkCardHTML({ id: '', name: '', balance: 0, allocations: [] }, true, counts - 1);
  const budget = $('pk-budget');
  if (budget) budget.insertAdjacentHTML('afterend', html);
  else $('paycheck-cards').insertAdjacentHTML('beforeend', html);
  pkDirty = true;
  const card = document.querySelector('#paycheck-cards .pk-card[data-id=""]');
  if (card) {
    pkSyncAllocHint(card);
    pkUpdateSum(card);
    card.querySelector('.pk-name').focus();
  }
}

function envAdd() {
  const v = $('env-new').value.trim();
  if (!v) return;
  if (envDraft.some(c => c.toLowerCase() === v.toLowerCase())) {
    setSettingsStatus('That category is already there.', 'text-warning');
    return;
  }
  envDraft.push(v);
  $('env-new').value = '';
  renderEnvChips();
  saveEnvelopes();
}

// Categories save as soon as they are added or removed: the first-run guide
// says "type it and click Add", and a forgotten Save button used to drop them.
async function saveEnvelopes() {
  const reviewDraft = $('review-cat').value;
  try {
    setSettingsStatus('Saving…');
    await japi('/api/config', 'POST', { envelopes: envDraft });
    await loadCategories(true);
    await refreshApp();
    $('review-cat').value = reviewDraft; // loadSettings repopulates from storage
    setSettingsStatus('Categories saved.', 'text-success');
  } catch (e) {
    setSettingsStatus(e.message, 'text-danger');
  }
}

splitModal = new bootstrap.Modal($('split-modal'));
editModal = new bootstrap.Modal($('edit-modal'));
savingsModal = new bootstrap.Modal($('savings-modal'));
bucketModal = new bootstrap.Modal($('bucket-modal'));
ccPayModal = new bootstrap.Modal($('cc-pay-modal'));
ccChargeModal = new bootstrap.Modal($('cc-charge-modal'));
ccSplitModal = new bootstrap.Modal($('cc-split-modal'));
ccPaymentModal = new bootstrap.Modal($('cc-payment-modal'));
interestModal = new bootstrap.Modal($('interest-modal'));

$('add-date').value = localDate();
$('close-date').value = localDate();
$('report-month').value = localMonth();
$('transfer-date').value = localDate();

// ---- display preferences ----
initTheme();
updateOnline();
$('theme-dark').addEventListener('change', () => {
  const dark = $('theme-dark').checked;
  applyTheme(dark);
  try { localStorage.setItem('roux.theme', dark ? 'dark' : 'light'); } catch (e) {}
});

const TAB_NAMES = ['overview', 'categories', 'transactions', 'savings', 'credit-cards', 'review', 'paychecks', 'report', 'settings', 'help'];

async function showTab(name) {
  if (!TAB_NAMES.includes(name)) return;
  document.querySelectorAll('.nav-tabs .nav-link').forEach(x => x.classList.toggle('active', x.dataset.tab === name));
  TAB_NAMES.forEach(t => {
    const el = $('tab-' + t);
    if (el) el.classList.toggle('d-none', t !== name);
  });
  const activeTab = document.querySelector('.nav-tabs .nav-link.active');
  if (activeTab && activeTab.parentElement && activeTab.parentElement.parentElement) {
    const strip = activeTab.parentElement.parentElement;
    strip.scrollLeft = Math.max(0, activeTab.offsetLeft - (strip.clientWidth - activeTab.offsetWidth) / 2);
  }
  $('add-panel').classList.toggle('d-none', name !== 'transactions');
  try {
    if (name === 'overview') await loadOverview();
    if (name === 'transactions') { await loadTransactions(true); await loadIncomeChecks(); }
    if (name === 'savings') await loadSavings();
    if (name === 'credit-cards') await loadCreditCards();
    if (name === 'paychecks') { await loadPaychecks(); await loadIncomeChecks(); }
    if (name === 'review') await loadReview();
    if (name === 'report') { if ($('report-month').value) await loadReport(); }
    if (name === 'settings') await loadSettings();
  } catch (err) { alert(err.message); }
}

document.querySelectorAll('.nav-tabs .nav-link').forEach(a => {
  a.addEventListener('click', e => { e.preventDefault(); showTab(a.dataset.tab); });
});

$('land-signin').addEventListener('click', async () => {
  const btn = $('land-signin');
  btn.disabled = true;
  landStatus('Waiting for Google…');
  try {
    await Drive.signIn();
    location.reload();
  } catch (e) {
    landStatus(e.message, 'text-danger');
  } finally {
    btn.disabled = false;
  }
});
$('land-create').addEventListener('click', createBudget);
$('land-open-file').addEventListener('click', () => $('file-input').click());
$('land-retry').addEventListener('click', () => location.reload());
$('file-input').addEventListener('change', e => {
  if (e.target.files[0]) openFile(e.target.files[0]);
  e.target.value = '';
});

// The header Save is the one button most people need: it writes the local copy
// and uploads it to Google Drive. Reload/Download/Import live in Settings.
async function saveEverywhere() {
  if (!appReady || !Backend.loaded) return;
  const btn = $('data-save');
  if (btn) btn.disabled = true;
  try {
    await saveNow();
    if (!Drive.hasRefresh()) {
      updateSyncStatus('Saved on this device — sign in to sync', 'warning');
      return;
    }
    // The guarded push: it refuses to overwrite a newer copy from another
    // device, so pressing Save can never quietly undo work done elsewhere.
    await runDriveSync();
  } finally {
    if (btn) setTimeout(() => { btn.disabled = false; }, 400);
  }
}
$('data-save').addEventListener('click', () => saveEverywhere().catch(e => alert(e.message)));
$('period-btn').addEventListener('click', () => {
  const panel = $('tab-allocate');
  panel.classList.toggle('d-none');
  // Always rebuild from the live balances: a preview built at startup goes
  // stale as soon as anything is entered, and the carry-forward would be wrong.
  if (!panel.classList.contains('d-none')) refreshCloseGrid().catch(e => alert(e.message));
});

$('close-load').addEventListener('click', async () => {
  try {
    setCloseStatus('Loading current balances…', 'text-muted');
    await refreshCloseGrid();
    setCloseStatus('', 'text-muted');
  } catch (e) { setCloseStatus(e.message, 'text-danger'); }
});

$('close-form').addEventListener('submit', async e => {
  e.preventDefault();
  const amounts = {};
  document.querySelectorAll('#close-grid .close-amt').forEach(i => {
    amounts[i.dataset.cat] = Math.round((parseFloat(i.value) || 0) * 100) / 100;
  });
  if (!Object.keys(amounts).length) { setCloseStatus('Add categories in Settings first.', 'text-warning'); return; }
  if (!confirm('Close the period? This clears previous transaction detail and keeps only the carryover balances above.')) return;
  cancelDriveSync();
  suppressDriveSync = true;
  // Keep a copy on this device before the old detail is wiped; doing it now
  // keeps the click's user gesture so the browser allows the download.
  try { downloadBlob(Backend.exportBinary(), 'budget-before-new-period-' + localDate() + '.db'); } catch (e) {}
  try {
    setCloseStatus('Saving local backup…', 'text-muted');
    await saveNow();
    if (Drive.hasRefresh()) {
      setCloseStatus('Uploading period backup to Google Drive…', 'text-muted');
      try {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        await Drive.uploadBackup('budget-backup-' + stamp + '.db', Backend.exportBinary());
      } catch (err) {
        if (!confirm('Google Drive backup failed: ' + err.message + '\n\nClose the period anyway without a Drive backup?')) { suppressDriveSync = false; return; }
      }
    }
    setCloseStatus('Closing…', 'text-muted');
    await japi('/api/period/close', 'POST', { date: $('close-date').value, amounts });
    closeGridLoaded = false;
    $('close-grid').innerHTML = '';
    await loadCategories(true);
    await refreshApp();
    $('tab-allocate').classList.add('d-none');
    setCloseStatus('Closed. A fresh period started.', 'text-success');
    suppressDriveSync = false;
    scheduleDriveSync();
  } catch (err) {
    suppressDriveSync = false;
    setCloseStatus(err.message, 'text-danger');
  }
});

$('add-type').addEventListener('change', () => {
  const on = $('add-type').value === 'income';
  setIncomeMode(on);
  $('add-status').textContent = '';
  $('add-status').className = 'small';
  if (on) {
    if (!$('add-check').value) buildIncomeGrid(null);
  } else {
    $('add-check').value = '';
    buildIncomeGrid(null);
  }
});

$('add-check').addEventListener('change', () => {
  $('add-status').textContent = '';
  $('add-status').className = 'small';
  const sel = $('add-check').value;
  if (sel === '') { buildIncomeGrid(null); return; }
  const tpl = ($('add-check')._templates || {})[sel];
  if (!tpl) { buildIncomeGrid(null); return; }
  $('add-desc').value = tpl.name;
  $('add-amount').value = Number(tpl.balance).toFixed(2);
  const byCat = {};
  tpl.allocations.forEach(a => { byCat[a.category] = a.amount || 0; });
  buildIncomeGrid(byCat);
  updateIncTotal();
});

$('add-amount').addEventListener('input', updateIncTotal);

$('add-form').addEventListener('submit', async e => {
  e.preventDefault();
  const status = $('add-status');
  const date = $('add-date').value;
  const desc = $('add-desc').value.trim();
  const amount = Math.round((parseFloat($('add-amount').value) || 0) * 100) / 100;
  if (!date || !desc || amount <= 0) {
    status.textContent = 'Enter a date, description, and amount.';
    status.className = 'small text-danger';
    return;
  }
  status.textContent = 'Saving…';
  status.className = 'small';
  try {
    if ($('add-type').value === 'income') {
      const allocations = incValues().filter(a => a.amount > 0 && a.category);
      const total = allocations.reduce((s, a) => s + Math.round(a.amount * 100), 0) / 100;
      if (total !== amount) {
        status.textContent = 'The income split must equal the amount (' + fmt(total) + ' of ' + fmt(amount) + ').';
        status.className = 'small text-danger';
        return;
      }
      await japi('/api/income', 'POST', { name: desc, date, amount, allocations });
    } else {
      await japi('/api/transactions', 'POST', { date, description: desc, amount, category: $('add-category').value, type: 'expense' });
    }
    const wasIncome = $('add-type').value === 'income';
    $('add-desc').value = '';
    $('add-amount').value = '';
    $('add-check').value = '';
    if (wasIncome) { buildIncomeGrid(null); updateIncTotal(); }
    status.textContent = 'Added.';
    status.className = 'small text-success';
    $('add-desc').focus();
    await loadCategories(true);
    await refreshApp();
  } catch (err) {
    status.textContent = err.message;
    status.className = 'small text-danger';
  }
});

['transfer-from', 'transfer-to'].forEach(id => {
  $(id).addEventListener('change', updateTransferPreview);
});
$('transfer-amount').addEventListener('input', updateTransferPreview);

$('transfer-form').addEventListener('submit', async e => {
  e.preventDefault();
  const status = $('transfer-status');
  const from = $('transfer-from').value;
  const to = $('transfer-to').value;
  const amount = Math.round((parseFloat($('transfer-amount').value) || 0) * 100) / 100;
  const date = $('transfer-date').value;
  const note = $('transfer-note').value.trim();
  const fail = msg => { status.textContent = msg; status.className = 'small text-danger'; };
  if (!from || !to) return fail('Add at least two categories in Settings first.');
  if (from === to) return fail('Pick two different categories.');
  if (!(amount > 0)) return fail('Enter an amount greater than zero.');
  if (!date) return fail('Pick a date.');

  const snapshot = Backend.exportBinary();
  status.textContent = 'Moving…';
  status.className = 'small text-muted';
  try {
    await japi('/api/transfers', 'POST', { from, to, amount, date, note });
    offerUndo('Moved ' + fmt(amount) + ' from ' + from + ' to ' + to + '.', snapshot);
    $('transfer-amount').value = '';
    $('transfer-note').value = '';
    status.textContent = 'Moved.';
    status.className = 'small text-success';
    await refreshApp();
    updateTransferPreview();
  } catch (err) {
    fail(err.message);
  }
});

// ---- savings tab wiring ----
$('savings-deposit-btn').addEventListener('click', () => openSavingsModal('deposit'));
$('savings-withdraw-btn').addEventListener('click', () => openSavingsModal('withdraw'));
$('savings-adjust-btn').addEventListener('click', () => openSavingsModal('adjust'));
$('savings-interest-btn').addEventListener('click', () => openSavingsModal('interest'));
$('tx-interest-btn').addEventListener('click', openInterestModal);
$('interest-save').addEventListener('click', saveInterest);
$('savings-move-all').addEventListener('click', () => openSavingsModal('deposit'));
$('savings-modal-amount').addEventListener('input', updateSavingsPreview);
$('savings-modal-save').addEventListener('click', saveSavingsModal);
$('savings-modal-bucket').addEventListener('change', syncSavingsBucketFields);
$('savings-modal-from').addEventListener('change', () => {
  const fromId = $('savings-modal-from').value;
  const keep = $('savings-modal-to').value;
  $('savings-modal-to').innerHTML = bucketOptions(keep, fromId);
  const values = [...$('savings-modal-to').options].map(o => o.value);
  if (!values.includes(keep)) $('savings-modal-to').value = values[0] || '';
  updateSavingsPreview();
});

// ---- savings buckets wiring ----
$('bucket-new').addEventListener('click', () => openBucketModal(null));
$('bucket-transfer').addEventListener('click', () => openSavingsModal('transfer'));
$('bucket-list').addEventListener('click', e => {
  const b = e.target.closest('button[data-bucket]');
  if (!b) return;
  const id = parseInt(b.dataset.bucket, 10);
  if (b.classList.contains('bucket-add')) openSavingsModal('deposit', id);
  else if (b.classList.contains('bucket-take')) openSavingsModal('withdraw', id);
  else if (b.classList.contains('bucket-adjust')) openSavingsModal('adjust', id);
  else if (b.classList.contains('bucket-edit')) openBucketModal(id);
});
$('bucket-modal-save').addEventListener('click', saveBucketModal);
$('bucket-modal-delete').addEventListener('click', deleteBucket);
$('bucket-modal-goal').addEventListener('input', bucketGoalPreview);
$('bucket-modal-name').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); saveBucketModal(); }
});

// Re-tagging an old row is a full mutation, so it gets the same 12-second undo
// as every other savings change.
$('savings-history-body').addEventListener('change', async e => {
  const sel = e.target.closest('.bucket-retag');
  if (!sel) return;
  const snapshot = Backend.exportBinary();
  try {
    const r = await japi('/api/savings/events/' + parseInt(sel.dataset.event, 10), 'PATCH', { category_id: parseInt(sel.value, 10) });
    if (r.changed) offerUndo('Savings row moved from ' + r.from + ' to ' + r.to + '.', snapshot);
    await refreshApp();
  } catch (err) {
    setSavingsStatus(err.message, 'text-danger');
    await loadSavings();
  }
});

$('savings-name-save').addEventListener('click', async () => {
  try {
    await japi('/api/savings', 'PATCH', { name: $('savings-name').value });
    setSavingsStatus('Account name saved.', 'text-success');
    await refreshApp();
  } catch (e) { setSavingsStatus(e.message, 'text-danger'); }
});

$('savings-pick-cat').addEventListener('change', async () => {
  const v = $('savings-pick-cat').value;
  if (!v) return;
  try {
    await japi('/api/savings', 'PATCH', { category: v });
    setSavingsStatus('"' + v + '" now holds money until it moves to the account.', 'text-success');
    await refreshApp();
  } catch (e) { setSavingsStatus(e.message, 'text-danger'); }
});

$('savings-create-cat').addEventListener('click', async () => {
  try {
    const cfg = await api('/api/config');
    const envs = (cfg.envelopes || []).slice();
    if (!envs.some(x => x.toLowerCase() === 'savings')) envs.push('Savings');
    await japi('/api/config', 'POST', { envelopes: envs });
    await japi('/api/savings', 'PATCH', { category: 'Savings' });
    await loadCategories(true);
    setSavingsStatus('Created the "Savings" category.', 'text-success');
    await refreshApp();
  } catch (e) { setSavingsStatus(e.message, 'text-danger'); }
});

$('savings-setaside-form').addEventListener('submit', async e => {
  e.preventDefault();
  const status = $('savings-setaside-status');
  const fail = msg => { status.textContent = msg; status.className = 'small text-danger'; };
  const from = $('savings-from').value;
  const amount = Math.round((parseFloat($('savings-amount').value) || 0) * 100) / 100;
  const date = $('savings-date').value;
  const note = $('savings-note').value.trim();
  if (!savingsData || !savingsData.category) return fail('Pick which category holds your savings first.');
  if (!from) return fail('Pick the category the money comes from.');
  if (!(amount > 0)) return fail('Enter an amount greater than zero.');
  if (!date) return fail('Pick a date.');
  const snapshot = Backend.exportBinary();
  status.textContent = 'Moving…';
  status.className = 'small text-muted';
  try {
    await japi('/api/transfers', 'POST', { from: from, to: savingsData.category, amount: amount, date: date, note: note });
    offerUndo('Set aside ' + fmt(amount) + ' for savings.', snapshot);
    $('savings-amount').value = '';
    $('savings-note').value = '';
    status.textContent = 'Set aside — still in checking, ready to move.';
    status.className = 'small text-success';
    await refreshApp();
  } catch (err) {
    fail(err.message);
  }
});

// ---- credit cards tab wiring ----
$('cc-add').addEventListener('click', async () => {
  const name = $('cc-new-name').value.trim();
  try {
    const r = await japi('/api/credit-cards', 'POST', { name: name || 'Credit card' });
    $('cc-new-name').value = '';
    ccActive = String(r.id); // open the new card's own tab
    await refreshApp();
  } catch (e) { alert(e.message); }
});

// Sub-tabs: one per card plus the combined "By category" readout.
$('cc-tabs').addEventListener('click', e => {
  const b = e.target.closest('[data-cc-tab]');
  if (!b) return;
  ccActive = b.dataset.ccTab;
  loadCreditCards().catch(err => alert(err.message));
});

// Every card is rendered from one template, so the buttons and the add-charge
// form are handled here by delegation instead of a listener per card.
$('cc-cards').addEventListener('click', async e => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const cardId = Number(btn.dataset.card);
  try {
    if (btn.classList.contains('cc-pay')) {
      openCcPay(cardId);
    } else if (btn.classList.contains('cc-rename')) {
      const group = btn.closest('.cc-name-group');
      const input = group.querySelector('.cc-name');
      const limitInput = group.querySelector('.cc-limit');
      await japi('/api/credit-cards/' + cardId, 'PATCH', { name: input.value, credit_limit: limitInput.value });
      await refreshApp();
      setCcStatus(cardId, 'Card saved.', 'text-success');
    } else if (btn.classList.contains('cc-del-card')) {
      const card = (ccData || []).find(c => c.id === cardId);
      const cardName = card ? card.name : 'Card';
      const owed = card ? card.owed : 0;
      if (owed > 0 && !confirm('Delete "' + cardName + '"?\n\n' + fmt(owed) + ' is still unpaid on it. Its charges and payment history will be deleted too. Your checking budget will not change.')) return;
      const snapshot = Backend.exportBinary();
      await japi('/api/credit-cards/' + cardId, 'DELETE');
      offerUndo(owed > 0 ? 'Card deleted — ' + fmt(owed) + ' of unpaid charges removed.' : 'Card "' + cardName + '" deleted.', snapshot);
      await refreshApp();
    } else if (btn.classList.contains('cc-edit')) {
      openCcCharge(cardId, Number(btn.dataset.charge));
    } else if (btn.classList.contains('cc-split')) {
      openCcSplit(cardId, Number(btn.dataset.charge));
    } else if (btn.classList.contains('cc-interest')) {
      // Interest is just another charge on the card. Pre-fill it so carrying a
      // balance costs two taps: the link, then the amount.
      const form = btn.closest('.cc-charge-form');
      if (!form) return;
      form.querySelector('.cc-desc').value = 'Interest';
      const sel = form.querySelector('.cc-cat');
      const match = categories.find(c => /interest|fee/i.test(c));
      if (match) sel.value = match;
      const status = form.querySelector('.cc-status');
      status.textContent = match
        ? 'Interest charge — type the amount, then Add charge.'
        : 'Interest charge — type the amount, pick a category, then Add charge.';
      status.className = 'small text-info cc-status';
      form.querySelector('.cc-amount').focus();
    } else if (btn.classList.contains('cc-del-charge')) {
      const snapshot = Backend.exportBinary();
      await japi('/api/credit-cards/' + cardId + '/charges/' + btn.dataset.charge, 'DELETE');
      offerUndo('Charge deleted.', snapshot);
      await refreshApp();
    } else if (btn.classList.contains('cc-pay-edit')) {
      openCcPayment(cardId, Number(btn.dataset.pay));
    } else if (btn.classList.contains('cc-pay-del')) {
      await deleteCcPayment(cardId, Number(btn.dataset.pay));
    }
  } catch (err) {
    setCcStatus(cardId, err.message, 'text-danger');
  }
});

$('cc-cards').addEventListener('submit', async e => {
  const form = e.target.closest('.cc-charge-form');
  if (!form) return;
  e.preventDefault();
  const cardId = Number(form.dataset.card);
  const status = form.querySelector('.cc-status');
  const failMsg = msg => { status.textContent = msg; status.className = 'small text-danger'; };
  const body = {
    date: form.querySelector('.cc-date').value,
    description: form.querySelector('.cc-desc').value.trim(),
    amount: form.querySelector('.cc-amount').value,
    category: form.querySelector('.cc-cat').value.trim(),
  };
  if (!body.date) return failMsg('Pick a date.');
  if (!body.description) return failMsg('What was bought? A short description is required.');
  if (!(parseFloat(body.amount) > 0)) return failMsg('Enter an amount greater than zero.');
  try {
    await japi('/api/credit-cards/' + cardId + '/charges', 'POST', body);
    await refreshApp();
    setCcStatus(cardId, 'Charge added — it waits here until you pay the card.', 'text-success');
  } catch (err) {
    failMsg(err.message);
  }
});

$('cc-pay-amount').addEventListener('input', updateCcPayPreview);
$('cc-pay-save').addEventListener('click', saveCcPay);
$('cc-charge-save').addEventListener('click', saveCcCharge);
$('cc-split-add').addEventListener('click', () => addCcSplitRow(null, ''));
$('cc-split-save').addEventListener('click', saveCcSplit);
$('cc-payment-add').addEventListener('click', () => addCcPaymentRow(null, ''));
$('cc-payment-save').addEventListener('click', saveCcPayment);
$('cc-payment-delete').addEventListener('click', () => {
  if (ccPaymentTarget) deleteCcPayment(ccPaymentTarget.cardId, ccPaymentTarget.paymentId).catch(e => alert(e.message));
});

['tx-filter-type', 'tx-filter-category', 'tx-from', 'tx-to'].forEach(id => {
  $(id).addEventListener('change', () => loadTransactions(true).catch(err => alert(err.message)));
});
$('tx-search').addEventListener('input', () => {
  clearTimeout(txSearchTimer);
  txSearchTimer = setTimeout(() => loadTransactions(true).catch(err => alert(err.message)), 300);
});
$('tx-more').addEventListener('click', async () => {
  if (!txDone) await loadTransactions(false).catch(err => alert(err.message));
});

// Filters can be folded away; remember the choice per device.
(function initTxFilters() {
  const box = $('tx-filters'), btn = $('tx-filters-toggle');
  if (!box || !btn) return;
  const apply = hidden => {
    box.classList.toggle('d-none', hidden);
    btn.textContent = hidden ? 'Filters' : 'Hide filters';
    btn.setAttribute('aria-expanded', String(!hidden));
    try { localStorage.setItem('roux.txFilters', hidden ? '0' : '1'); } catch (e) {}
  };
  btn.addEventListener('click', () => apply(!box.classList.contains('d-none')));
  try { if (localStorage.getItem('roux.txFilters') === '0') apply(true); } catch (e) {}
})();

wireTxBody();
wireReviewBody();

$('split-add-part').addEventListener('click', addSplitPart);
$('split-save').addEventListener('click', saveSplit);
$('split-parts').addEventListener('input', updateSplitTotal);
$('split-parts').addEventListener('click', e => {
  const rm = e.target.closest('.split-rm');
  if (rm) { rm.closest('.split-row').remove(); updateSplitTotal(); }
});

$('edit-add-part').addEventListener('click', addEditPart);
$('edit-save').addEventListener('click', saveEdit);
$('edit-parts-rows').addEventListener('input', updateEditPartsTotal);
$('edit-amount').addEventListener('input', updateEditPartsTotal);
$('edit-parts-rows').addEventListener('click', e => {
  const rm = e.target.closest('.edit-part-rm');
  if (rm) { rm.closest('.edit-row').remove(); updateEditPartsTotal(); }
});

$('pk-new').addEventListener('click', addPaycheck);
$('paycheck-cards').addEventListener('input', e => {
  const inp = e.target.closest('.pk-balance, .pk-cat-amt, .pk-cat-name');
  if (!inp) return;
  if (inp.classList.contains('pk-cat-name')) {
    const row = inp.closest('.pk-row');
    const dot = row && row.querySelector('.pk-cat-dot');
    if (dot) dot.className = 'cat-name pk-cat-dot ' + catClass(inp.value.trim());
  }
  const card = inp.closest('.pk-card');
  if (card) { pkDirty = true; pkUpdateSum(card); }
});
$('paycheck-cards').addEventListener('click', async e => {
  const card = e.target.closest('.pk-card');
  if (!card) return;
  if (e.target.closest('.pk-add-btn')) {
    pkDirty = true;
    pkAddRow(card, card.querySelector('.pk-add-name').value);
    card.querySelector('.pk-add-name').value = '';
    return;
  }
  if (e.target.closest('.pk-rm-line')) {
    pkDirty = true;
    e.target.closest('.pk-row').remove();
    pkSyncAllocHint(card);
    pkUpdateSum(card);
    return;
  }
  if (e.target.closest('.pk-scale')) { pkDirty = true; pkScale(card); return; }
  if (e.target.closest('.pk-del')) { pkDelete(card); return; }
  if (e.target.closest('.pk-save')) { pkSave(card); return; }
  if (e.target.closest('.pk-create')) { pkCreate(card); return; }
});
$('paycheck-cards').addEventListener('keydown', e => {
  if (e.key !== 'Enter' || e.target.type !== 'text') return;
  const card = e.target.closest('.pk-card');
  if (!card) return;
  if (e.target.classList.contains('pk-add-name')) {
    e.preventDefault();
    pkDirty = true;
    pkAddRow(card, e.target.value);
    e.target.value = '';
  }
});

$('report-month').addEventListener('change', () => { if ($('report-month').value) loadReport().catch(err => alert(err.message)); });
$('report-mode').addEventListener('change', () => { if ($('report-month').value) loadReport().catch(err => alert(err.message)); });

$('env-add').addEventListener('click', envAdd);
$('cat-hint-settings').addEventListener('click', () => showTab('settings'));
$('env-new').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); envAdd(); }
});
$('env-chips').addEventListener('click', e => {
  const rm = e.target.closest('.env-rm');
  if (rm) { envDraft.splice(parseInt(rm.dataset.i, 10), 1); renderEnvChips(); saveEnvelopes(); }
});

// Merge one category into another: the clean way to retire an old name that
// still has transactions, split parts or check lines on it. A merge rewrites
// history in place, so a copy goes to Drive first — that copy is what makes a
// wrong pick recoverable after the 12-second Undo has gone.
async function mergeCategories() {
  const from = $('merge-from').value;
  const to = $('merge-to').value;
  if (!from || !to) { setSettingsStatus('Pick the category to remove and the one to keep.', 'text-warning'); return; }
  if (from === to) { setSettingsStatus('Pick two different categories.', 'text-warning'); return; }
  if (!confirm('Move everything filed under "' + from + '" onto "' + to + '", then remove "' + from + '"?\n\nThis changes every transaction, split and saved check that uses it, on every device.')) return;

  const snapshot = Backend.exportBinary(); // for the 12-second Undo

  let driveCopy = false;
  if (Drive.hasRefresh()) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    try {
      setSettingsStatus('Saving a copy of your budget to Google Drive first…');
      await Drive.uploadBackup('budget-before-merge-' + stamp + '.db', snapshot);
      driveCopy = true;
    } catch (err) {
      if (!confirm('The Google Drive copy failed: ' + err.message + '\n\nMerge anyway? Undo will still be offered for 12 seconds.')) {
        setSettingsStatus('Merge cancelled — nothing was changed.');
        return;
      }
    }
  }

  try {
    setSettingsStatus('Merging…');
    const r = await japi('/api/categories/merge', 'POST', { from: from, to: to });
    offerUndo('"' + r.from + '" merged into "' + r.to + '".', snapshot);
    await loadSettings();
    await loadCategories(true);
    await refreshApp();
    const bits = [r.transactions + (r.transactions === 1 ? ' transaction' : ' transactions')];
    if (r.allocations) bits.push(r.allocations + (r.allocations === 1 ? ' check line' : ' check lines'));
    setSettingsStatus('Merged ' + bits.join(' and ') + ' into "' + r.to + '".' +
      (driveCopy ? ' A copy from before the merge is in Google Drive.' : ''), 'text-success');
  } catch (e) {
    setSettingsStatus(e.message, 'text-danger');
  }
}
$('merge-btn').addEventListener('click', mergeCategories);
$('merge-from').addEventListener('change', () => {
  if ($('merge-from').value && $('merge-from').value === $('merge-to').value) $('merge-to').value = '';
});

// Files from the server-era app carry the category names in their transactions
// but no saved list; this puts them back into Settings without retyping.
$('env-from-data').addEventListener('click', async () => {
  try {
    setSettingsStatus('Looking through your transactions…');
    const r = await japi('/api/categories/from-data', 'POST', {});
    await loadSettings();
    await loadCategories(true);
    await refreshApp();
    if (r.added.length) {
      setSettingsStatus('Added ' + r.added.length + (r.added.length === 1 ? ' category' : ' categories') + ': ' + r.added.join(', ') + '.', 'text-success');
    } else {
      setSettingsStatus('Nothing to add — every category used in your transactions is already in the list.', 'text-muted');
    }
  } catch (e) {
    setSettingsStatus(e.message, 'text-danger');
  }
});
$('settings-save').addEventListener('click', async () => {
  try {
    setSettingsStatus('Saving…');
    await saveConfigPatch({ envelopes: envDraft, review_category: $('review-cat').value.trim() || 'Needs Review' });
    setSettingsStatus('Saved.', 'text-success');
  } catch (e) { setSettingsStatus(e.message, 'text-danger'); }
});

$('sync-now').addEventListener('click', manualSync);
$('drive-find').addEventListener('click', async () => {
  try {
    setDriveStatus('Looking in Google Drive…');
    const files = await Drive.listBudgetFiles();
    if (!files.length) {
      setDriveStatus('No budget files found in this Google account.', 'text-warning');
      $('drive-files').classList.add('d-none');
      return;
    }
    renderFoundFiles(files, 'drive-files', setDriveStatus, false, Drive.status().fileId);
    setDriveStatus(files.length + (files.length === 1 ? ' file found — pick the one to use.' : ' files found — pick the one to use.'));
  } catch (e) {
    setDriveStatus(e.message, 'text-danger');
  }
});
$('sync-switch').addEventListener('click', () => {
  if (!confirm('Sign out and sign in with a different Google account?')) return;
  Drive.signOut();
  location.reload();
});
$('sync-signout').addEventListener('click', () => {
  if (!confirm('Sign out of Google on this device? Your budget stays safe in Google Drive.')) return;
  Drive.signOut();
  location.reload();
});
$('sync-signin').addEventListener('click', async () => {
  try {
    setSettingsStatus('Waiting for Google…');
    await Drive.signIn();
    location.reload();
  } catch (e) {
    setSettingsStatus(e.message, 'text-danger');
  }
});

$('data-save2').addEventListener('click', () => saveEverywhere().catch(e => alert(e.message)));
$('data-reload2').addEventListener('click', reloadSaved);
$('data-download2').addEventListener('click', downloadBackend);
$('data-import2').addEventListener('click', () => $('import-input').click());
$('import-input').addEventListener('change', e => {
  const file = e.target.files[0];
  e.target.value = ''; // picking the same file twice must still fire
  if (file) importBudgetFile(file).catch(err => setSettingsStatus(err.message, 'text-danger'));
});
$('data-new').addEventListener('click', newBudget);

$('conflict-keep-mine').addEventListener('click', resolveConflictKeepMine);
$('conflict-take-theirs').addEventListener('click', resolveConflictTakeTheirs);
$('undo-btn').addEventListener('click', undoLastDelete);
$('undo-close').addEventListener('click', hideUndo);
$('update-reload').addEventListener('click', () => location.reload());

window.addEventListener('pagehide', () => {
  if (appReady) saveNow().catch(e => console.error(e));
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && appReady) saveNow().catch(e => console.error(e));
  if (document.visibilityState === 'visible' && appReady) pollRemote();
});
window.addEventListener('online', () => {
  if (!appReady || !Drive.hasRefresh()) return;
  clearDriveRetry();
  dailyBackupTried = ''; // a backup that failed offline may work now
  scheduleDriveSync();
  maybeDailyBackup();
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.register('sw.js?v=35', { updateViaCache: 'none' });
      const promptUpdate = () => {
        if (navigator.serviceWorker.controller) $('update-banner').classList.remove('d-none');
      };
      if (reg.waiting) promptUpdate();
      reg.addEventListener('updatefound', () => {
        const sw = reg.installing;
        if (!sw) return;
        sw.addEventListener('statechange', () => { if (sw.state === 'installed') promptUpdate(); });
      });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update().catch(() => {});
      });
    } catch (e) { /* offline: try again next load */ }
  });
}

// Pull a fresh copy from Drive and start the app with it.
async function pullAndEnter() {
  const r = await Drive.pull();
  await Backend.loadFromBinary(new Uint8Array(r.bytes));
  dataName = 'budget.db';
  lastKnownRemoteMod = msOf(r.modifiedTime);
  localDirty = false;
  await saveNow();
  await enterApp();
  updateSyncStatus();
}

// "Which one is yours?" list, used on the sign-in card and in Settings. Rows
// come from Drive.listBudgetFiles(), which only sees files this app created.
function renderFoundFiles(files, containerId, statusFn, hasLocal, currentId) {
  const el = $(containerId);
  if (!el) return;
  const when = t => t ? new Date(t).toLocaleString() : 'date unknown';
  const size = n => Number(n) > 0 ? ' · ' + (Number(n) / 1048576).toFixed(1) + ' MB' : '';
  el.innerHTML = files.map(f => `
    <div class="d-flex align-items-center justify-content-between gap-2 border-top py-2">
      <div class="small">
        <div><strong>${esc(f.name)}</strong>${currentId && f.id === currentId ? ' <span class="badge bg-secondary">in use</span>' : ''}</div>
        <div class="text-muted">${when(f.modifiedTime)}${size(f.size)}</div>
      </div>
      <button class="btn btn-primary btn-sm" data-adopt-file="${esc(f.id)}" data-adopt-name="${esc(f.name)}">Use this</button>
    </div>`).join('') +
    `<div class="border-top pt-2 d-flex flex-wrap gap-2">
      ${hasLocal ? `<button class="btn btn-outline-secondary btn-sm" id="keep-local">No — upload this browser's copy</button>` : ''}
      <button class="btn btn-outline-secondary btn-sm" id="pick-import">None of these — import a .db file</button>
    </div>`;
  el.classList.remove('d-none');
  el.querySelectorAll('[data-adopt-file]').forEach(b => {
    b.addEventListener('click', () => adoptDriveFile(b.dataset.adoptFile, b.dataset.adoptName));
  });
  const keep = el.querySelector('#keep-local');
  if (keep) keep.addEventListener('click', uploadLocalCopy);
  const imp = el.querySelector('#pick-import');
  if (imp) imp.addEventListener('click', () => $('file-input').click());
}

// Open a specific file and remember it, so later saves update that file instead
// of creating another one.
async function adoptDriveFile(id, name) {
  const statusFn = appReady ? setSettingsStatus : landStatus;
  cancelDriveSync();
  try {
    statusFn('Opening ' + name + '…');
    const r = await Drive.pullFile(id);
    await Backend.loadFromBinary(new Uint8Array(r.bytes));
    Drive.setFile(id, r.fileName || name);
    dataName = 'budget.db';
    lastKnownRemoteMod = msOf(r.modifiedTime);
    localDirty = false;
    await saveNow();
    await enterApp();
    updateSyncStatus();
    setSettingsStatus('Now using ' + (r.fileName || name) + ' from Google Drive.', 'text-success');
  } catch (e) {
    statusFn(e.message, 'text-danger');
  }
}

async function uploadLocalCopy() {
  try {
    landStatus('Uploading this browser\'s copy…');
    const saved = await idbGet('budget.db');
    if (!saved) throw new Error('Nothing saved in this browser.');
    await Backend.loadFromBinary(new Uint8Array(saved));
    dataName = 'budget.db';
    await saveNow();
    await enterApp();
    await runDriveSync();
  } catch (e) {
    landStatus(e.message, 'text-danger');
  }
}

(async () => {
  try {
    await Backend.init();

    // 1) OAuth redirect: exchange the code for tokens.
    const cb = Drive.handleCallback();
    if (cb) {
      showSignInScreen('Signing in…');
      try {
        await cb;
      } catch (e) {
        landStatus(e.message, 'text-danger');
        return;
      }
    }

    // 2) Sign-in guard: no valid Google sign-in → stop here.
    if (!Drive.hasRefresh()) {
      showSignInScreen();
      return;
    }

    // 3) Reconcile this browser's cache with the copy in Google Drive.
    const saved = await idbGet('budget.db');
    const meta = await idbGet('meta');
    const localSavedAt = meta ? Number(meta.savedAt) || 0 : 0;
    const hasLocal = Boolean(saved && saved.byteLength > 0);

    let remote = null;
    // One listing call decides both questions: does a budget exist, and is there
    // more than one candidate? A failure here must never be read as "no budget".
    let files = [];
    let listOk = true;
    try {
      remote = await Drive.fileMeta(true);
    } catch (e) {
      // A sign-in problem is the only reason to send someone back to the
      // sign-in card. Anything else (network, Drive 5xx, a rate limit) means
      // "we cannot see the budget right now" — retry, and never start over.
      if (e.code === 'NOT_SIGNED_IN') {
        showSignInScreen(e.message, 'text-danger');
        return;
      }
      if (hasLocal) {
        // Drive unreachable: open the local cache, sync when it comes back.
        dataName = 'budget.db';
        await Backend.loadFromBinary(saved);
        await enterApp();
        updateSyncStatus('Offline — using this browser\'s copy', 'warning');
        return;
      }
      showRetryScreen('Google Drive could not be read just now (' + e.message + '), so nothing was opened or created.');
      return;
    }
    try { files = await Drive.listBudgetFiles(); } catch (e) { listOk = false; }

    // Nothing readable: do not offer to create anything.
    if (!remote && !listOk) {
      showRetryScreen('Google Drive could not be read just now, so nothing was opened or created.');
      return;
    }

    if (remote) {
      // Two files with the same name are the usual aftermath of the old bug:
      // the app used to POST a new budget.db whenever a lookup went unanswered.
      // Let the user say which one is theirs instead of quietly taking the
      // newest (which can be the empty one).
      const sameName = files.filter(f => (f.name || '') === 'budget.db');
      if (sameName.length > 1) {
        showChoiceScreen('There are ' + sameName.length + ' files called budget.db in your Google Drive. Pick the one that has your budget' + (hasLocal ? " — or upload this browser's copy." : '.'));
        $('land-desc').textContent = 'Your budget is in Google Drive, but there is more than one file to choose from.';
        $('land-choices').classList.add('d-none'); // never add a third file here
        renderFoundFiles(sameName, 'land-files', landStatus, hasLocal, Drive.status().fileId);
        return;
      }
      if (hasLocal) {
        const remoteMod = msOf(remote.modifiedTime);
        lastKnownRemoteMod = remoteMod;
        if (localSavedAt > remoteMod + 15000) {
          // This browser's copy is clearly newer than Drive's: push it.
          dataName = 'budget.db';
          await Backend.loadFromBinary(saved);
          await enterApp();
          updateSyncStatus('Pushing this browser\'s newer copy…', 'info');
          await runDriveSync();
        } else {
          // Drive is newer (or in doubt): Drive wins.
          await pullAndEnter();
        }
        return;
      }
      await pullAndEnter();
      return;
    }

    // No budget.db in Drive. Before offering to start fresh (or to upload this
    // browser's cache, which would create another file), look for anything
    // budget-shaped — a renamed file, a "budget (1).db" copy, an older version.
    if (files.length) {
      showChoiceScreen(files.length === 1
        ? 'Found a budget file in your Google Drive.'
        : 'Found ' + files.length + ' budget files in your Google Drive. Pick the one that has your budget.');
      $('land-desc').textContent = 'Your budget is in Google Drive. Pick the file to open below.';
      $('land-choices').classList.add('d-none'); // a picker, not an invitation to create another
      renderFoundFiles(files, 'land-files', landStatus, hasLocal, '');
      return;
    }

    if (hasLocal) {
      // Local only: one-time migration — upload it to create the Drive copy.
      dataName = 'budget.db';
      await Backend.loadFromBinary(saved);
      await enterApp();
      updateSyncStatus('Uploading your budget to Google Drive…', 'info');
      await runDriveSync();
      return;
    }

    // 4) Nothing anywhere: let the user start or import.
    showChoiceScreen();
  } catch (err) {
    console.error(err);
    showSignInScreen(err.message, 'text-danger');
  }
})();
