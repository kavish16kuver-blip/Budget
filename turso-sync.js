// ==========================================
// turso-sync.js — Turso Cloud SQLite synchronisation engine
// (renamed from supabase.js — this file never used Supabase; it only
// ever talked to Turso, the name was just a leftover from an earlier build)
// ==========================================

// --- TURSO HTTP SYNC ENGINE (WITH RECENCY, CONFLICT GUARD, SMART MERGE & E2EE VAULT) ---
let isApplyingRemoteSync = false;
let isSyncPushInFlight = false;
let cloudPushTimer = null;
let tursoPollTimer = null;
let pendingConflictState = null; // { remotePayload, remoteUpdatedAt, reason }
let pendingLockedRemoteEnvelope = null; // raw encrypted envelope seen while this device has no local vault yet

let lastSyncedTimestamp = localStorage.getItem('vl_last_cloud_sync') || null;
let lastSyncedProfileHash = localStorage.getItem('vl_last_cloud_profile') || null;
let lastSyncedVersion = Number(localStorage.getItem('vl_last_cloud_version') || '0') || 0;
let localDirtySince = localStorage.getItem('vl_local_dirty_since') || null;
let localLastModifiedAt = localStorage.getItem('vl_local_modified_at') || null;
let syncPushQueuePromise = Promise.resolve();
let lastSyncedBaselineTxMap = (() => {
  try {
    const raw = localStorage.getItem('vl_last_synced_tx_baseline');
    const arr = raw ? JSON.parse(raw) : [];
    return new Map(Array.isArray(arr) ? arr.map(t => [t.id, t]) : []);
  } catch (e) {
    return new Map();
  }
})();

// --- ZERO-KNOWLEDGE CLOUD ENVELOPE WRAPPERS ---
async function prepareOutgoingCloudPayload(plainPayload) {
  if (window.VitiCrypto && window.VitiCrypto.isUnlocked()) {
    return await window.VitiCrypto.encryptPayload(plainPayload);
  }
  return plainPayload;
}

async function unwrapIncomingCloudPayload(rawRemotePayload) {
  if (!rawRemotePayload || typeof rawRemotePayload !== 'object') {
    return { status: 'empty', payload: null };
  }
  if (window.VitiCrypto && window.VitiCrypto.isEncryptedEnvelope(rawRemotePayload)) {
    if (!window.VitiCrypto.isUnlocked()) {
      return { status: 'locked', envelope: rawRemotePayload };
    }
    try {
      const decrypted = await window.VitiCrypto.decryptPayload(rawRemotePayload);
      return { status: 'ok', payload: decrypted };
    } catch (err) {
      return { status: 'wrong_key', error: err, envelope: rawRemotePayload };
    }
  }
  return { status: 'ok', payload: rawRemotePayload };
}

function saveSyncedBaselineSnapshot(txList = transactions) {
  try {
    const slim = (Array.isArray(txList) ? txList : []).map(t => ({
      id: t.id,
      date: t.date,
      desc: t.desc,
      category: t.category,
      channel: t.channel,
      amount: t.amount,
      type: t.type,
      updatedAt: t.updatedAt || null
    }));
    lastSyncedBaselineTxMap = new Map(slim.map(t => [t.id, t]));
    if (!(window.VitiCrypto && window.VitiCrypto.isUnlocked())) {
      localStorage.setItem('vl_last_synced_tx_baseline', JSON.stringify(slim));
    }
  } catch (e) {
    // Ignore quota edge cases for optional baseline cache
  }
}

function markLocalStateDirty() {
  const nowIso = new Date().toISOString();
  localLastModifiedAt = nowIso;
  localStorage.setItem('vl_local_modified_at', nowIso);
  if (!localDirtySince) {
    localDirtySince = nowIso;
    localStorage.setItem('vl_local_dirty_since', nowIso);
  }
}

function clearLocalDirtyFlag(syncedIso, profileHash = null, syncedVersion = null) {
  localDirtySince = null;
  localStorage.removeItem('vl_local_dirty_since');
  if (syncedIso) {
    lastSyncedTimestamp = syncedIso;
    localStorage.setItem('vl_last_cloud_sync', syncedIso);
  }
  if (profileHash) {
    lastSyncedProfileHash = profileHash;
    localStorage.setItem('vl_last_cloud_profile', profileHash);
  }
  if (typeof syncedVersion === 'number' && syncedVersion > 0) {
    lastSyncedVersion = Math.max(lastSyncedVersion, syncedVersion);
    localStorage.setItem('vl_last_cloud_version', String(lastSyncedVersion));
  } else if (typeof dataVersion === 'number' && dataVersion > 0) {
    lastSyncedVersion = Math.max(lastSyncedVersion, dataVersion);
    localStorage.setItem('vl_last_cloud_version', String(lastSyncedVersion));
  }
  saveSyncedBaselineSnapshot(transactions);
}

function parseIsoMs(isoStr) {
  if (!isoStr) return 0;
  const ms = Date.parse(isoStr);
  return Number.isFinite(ms) ? ms : 0;
}

function hasSubstantialLocalData() {
  if (typeof hasEncryptedLocalVault === 'function' && hasEncryptedLocalVault()) {
    return true;
  }

  const rawTx = localStorage.getItem('vl_transactions');
  if (rawTx !== null) {
    try {
      const parsedTx = JSON.parse(rawTx);
      if (Array.isArray(parsedTx) && parsedTx.length > 0) return true;
    } catch (e) {}
  }

  const rawAcc = localStorage.getItem('vl_accounts');
  if (rawAcc !== null) {
    try {
      const parsedAcc = JSON.parse(rawAcc);
      if (Array.isArray(parsedAcc) && parsedAcc.some(a => a && Number(a.balance) !== 0)) return true;
    } catch (e) {}
  }

  const rawRules = localStorage.getItem('vl_rules');
  if (rawRules !== null) {
    try {
      const parsedRules = JSON.parse(rawRules);
      if (Array.isArray(parsedRules) && parsedRules.length > 0) return true;
    } catch (e) {}
  }

  const rawCats = localStorage.getItem('vl_categories');
  if (rawCats !== null) {
    try {
      const parsedCats = JSON.parse(rawCats);
      if (Array.isArray(parsedCats) && parsedCats.length > 0) {
        const isDefaultOnly = parsedCats.length === DEFAULT_CATEGORIES.length &&
          parsedCats.every((c, idx) => c === DEFAULT_CATEGORIES[idx]);
        if (!isDefaultOnly) return true;
      }
    } catch (e) {}
  }

  const rawBudgets = localStorage.getItem('vl_budgets');
  if (rawBudgets !== null) {
    try {
      const parsedBudgets = JSON.parse(rawBudgets);
      if (parsedBudgets && typeof parsedBudgets === 'object' && Object.keys(parsedBudgets).length > 0) {
        const isDefaultOnly = Object.keys(parsedBudgets).length === Object.keys(DEFAULT_BUDGETS).length &&
          Object.entries(DEFAULT_BUDGETS).every(([k, v]) => Number(parsedBudgets[k]) === Number(v));
        if (!isDefaultOnly) return true;
      }
    } catch (e) {}
  }

  return false;
}

function computePayloadFingerprint(p) {
  if (!p || typeof p !== 'object') return '';
  return JSON.stringify({
    payCycleMode: p.payCycleMode || 'monthly',
    categories: p.categories || [],
    transactions: p.transactions || [],
    budgets: p.budgets || {},
    accounts: p.accounts || [],
    categoryRules: p.categoryRules || [],
    deletedTransactions: p.deletedTransactions || []
  });
}

function summarizeStateStats(p) {
  const txs = Array.isArray(p?.transactions) ? p.transactions : [];
  const accs = Array.isArray(p?.accounts) ? p.accounts : [];
  // Transfers move money between your own accounts rather than earning or
  // spending it, so (like everywhere else in the app) they don't count
  // toward this net figure — only income/expense do.
  const net = txs.reduce((sum, t) => {
    if (t.type === 'income') return sum + Number(t.amount || 0);
    if (t.type === 'expense') return sum - Number(t.amount || 0);
    return sum;
  }, 0);
  return `${txs.length} txns • ${accs.length} accounts • Net ${formatFJD(net)}`;
}

// --- TURSO CONFIG & HTTP PIPELINE HELPERS ---
function getTursoConfig() {
  return {
    url: (localStorage.getItem('vl_tr_url') || '').trim(),
    authToken: (localStorage.getItem('vl_tr_token') || '').trim(),
    profileKey: (localStorage.getItem('vl_tr_profile') || '').trim()
  };
}

function isTursoSyncActive() {
  const cfg = getTursoConfig();
  return Boolean(cfg.url && cfg.authToken && cfg.profileKey);
}

function normalizeTursoHttpPipelineUrl(rawUrl) {
  let clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (clean.startsWith('libsql://')) {
    clean = 'https://' + clean.slice('libsql://'.length);
  }
  if (!clean.endsWith('/v2/pipeline')) {
    clean = `${clean}/v2/pipeline`;
  }
  return clean;
}

async function computeProfileKeyId(profileKey) {
  const normalized = String(profileKey || '').trim();
  if (window.crypto && window.crypto.subtle && typeof TextEncoder !== 'undefined') {
    const buf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(`vitiledger_turso_v1:${normalized}`));
    const hex = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    return `vl_${hex.slice(0, 32)}`;
  }
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `vl_${(hash >>> 0).toString(16)}`;
}

function toTursoArg(val) {
  if (val === null || val === undefined) return { type: 'null', value: null };
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return { type: 'integer', value: String(val) };
    return { type: 'float', value: Number.isFinite(val) ? val : 0 };
  }
  return { type: 'text', value: String(val) };
}

async function executeTursoSql(sql, args = [], cfgOverride = null) {
  const cfg = cfgOverride || getTursoConfig();
  if (!cfg.url || !cfg.authToken) {
    throw new Error('Turso URL or Auth Token is missing');
  }
  const endpoint = normalizeTursoHttpPipelineUrl(cfg.url);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${cfg.authToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      requests: [
        {
          type: 'execute',
          stmt: {
            sql,
            args: args.map(toTursoArg)
          }
        },
        { type: 'close' }
      ]
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Turso HTTP ${res.status}: ${errText || res.statusText}`);
  }

  const json = await res.json();
  const execResult = Array.isArray(json?.results) ? json.results[0] : null;
  if (!execResult) {
    throw new Error('Unexpected response from Turso pipeline');
  }
  if (execResult.type === 'error') {
    throw new Error(execResult.error?.message || 'Turso SQL error');
  }
  return execResult.response?.result || null;
}

async function ensureTursoSchema(cfgOverride = null) {
  await executeTursoSql(
    `CREATE TABLE IF NOT EXISTS vitiledger_state (
      profile_key TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    [],
    cfgOverride
  );
}

async function fetchTursoRemoteRow(profileId, cfgOverride = null) {
  const result = await executeTursoSql(
    `SELECT payload_json, updated_at FROM vitiledger_state WHERE profile_key = ? LIMIT 1`,
    [profileId],
    cfgOverride
  );
  const row = result?.rows?.[0];
  if (!row || row.length < 2) return null;

  const rawJsonCell = row[0];
  const rawUpdatedCell = row[1];
  const jsonStr = rawJsonCell?.type === 'null' ? null : String(rawJsonCell?.value ?? '');
  const updatedAt = rawUpdatedCell?.type === 'null' ? null : String(rawUpdatedCell?.value ?? '');
  if (!jsonStr) return null;

  let parsedPayload = null;
  try {
    parsedPayload = JSON.parse(jsonStr);
  } catch (e) {
    throw new Error('Stored Turso payload_json is invalid JSON');
  }
  return { payload: parsedPayload, updated_at: updatedAt };
}

function openCloudSyncModal() {
  const cfg = getTursoConfig();
  const urlEl = document.getElementById('trUrlInput');
  const tokenEl = document.getElementById('trTokenInput');
  const profEl = document.getElementById('trProfileKeyInput');
  if (urlEl) urlEl.value = cfg.url;
  if (tokenEl) tokenEl.value = cfg.authToken;
  if (profEl) profEl.value = cfg.profileKey;
  updateCloudSyncUI();
  document.getElementById('cloudSyncModal').classList.remove('hidden');
  safeLucideRefresh();
  activateModalFocusTrap('cloudSyncModal');
}

function closeCloudSyncModal() {
  document.getElementById('cloudSyncModal').classList.add('hidden');
  restoreModalFocusIfNoneOpen();
}

function toggleSqlSetupBox() {
  document.getElementById('sqlSetupBox')?.classList.toggle('hidden');
}

async function copyTursoSql() {
  const sql = document.getElementById('tursoSetupSqlCode')?.textContent || '';
  try {
    await navigator.clipboard.writeText(sql);
    showToast('Turso SQLite schema copied to clipboard');
  } catch (err) {
    showToast('Select and copy the SQL text manually');
  }
}

function setSyncIndicatorState(state, detailText = '') {
  const dotColorMap = {
    local: 'bg-slate-400',
    auth_needed: 'bg-amber-400',
    syncing: 'bg-sky-400 animate-pulse',
    synced: 'bg-emerald-400',
    conflict: 'bg-amber-500 animate-ping',
    vault_locked: 'bg-amber-500',
    error: 'bg-rose-500'
  };
  const shortLabelMap = {
    local: 'Local Only',
    auth_needed: 'Config Needed',
    syncing: 'Syncing...',
    synced: 'Turso Synced',
    conflict: 'Conflict!',
    vault_locked: 'Unlock Vault',
    error: 'Sync Error'
  };
  const sidebarLabelMap = {
    local: 'Turso Sync: Local',
    auth_needed: 'Turso: Setup Needed',
    syncing: 'Turso: Syncing...',
    synced: 'Turso: Connected',
    conflict: 'Turso: Conflict!',
    vault_locked: 'Turso: Vault Locked',
    error: 'Turso: Sync Error'
  };

  const dotCls = dotColorMap[state] || 'bg-slate-400';
  ['headerSyncDot', 'sidebarSyncDot', 'mobileSyncDot', 'modalSyncDot'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.className = `w-2 h-2 rounded-full ${dotCls} shrink-0`;
  });

  const hLabel = document.getElementById('headerSyncLabel');
  if (hLabel) hLabel.textContent = shortLabelMap[state] || 'Local Only';

  const sLabel = document.getElementById('sidebarSyncLabel');
  if (sLabel) sLabel.textContent = sidebarLabelMap[state] || 'Turso Sync: Local';

  const mLabel = document.getElementById('mobileSyncLabel');
  if (mLabel) mLabel.textContent = sidebarLabelMap[state] || 'Turso Sync (Setup)';

  const modalHeadline = document.getElementById('modalSyncHeadline');
  const modalSubtext = document.getElementById('modalSyncSubtext');
  const syncNowBtn = document.getElementById('manualSyncNowBtn');

  if (modalHeadline && modalSubtext) {
    if (state === 'vault_locked') {
      modalHeadline.textContent = 'Encrypted Turso Snapshot — Unlock Vault';
      modalSubtext.textContent = detailText || 'Enter your AES-256 vault passcode to decrypt and sync cloud data.';
      if (syncNowBtn) syncNowBtn.classList.remove('hidden');
    } else if (state === 'conflict') {
      modalHeadline.textContent = 'Sync Paused — Unresolved Conflict';
      modalSubtext.textContent = detailText || 'Local and Turso ledgers differ. Click Sync Now to resolve.';
      if (syncNowBtn) syncNowBtn.classList.remove('hidden');
    } else if (state === 'synced') {
      modalHeadline.textContent = 'Connected to Turso SQLite Across Devices';
      modalSubtext.textContent = detailText || (lastSyncedTimestamp ? `Last synced: ${new Date(lastSyncedTimestamp).toLocaleString()}` : 'Ready');
      if (syncNowBtn) syncNowBtn.classList.remove('hidden');
    } else if (state === 'syncing') {
      modalHeadline.textContent = 'Syncing with Turso...';
      modalSubtext.textContent = detailText || 'Checking timestamps & exchanging ledger data...';
    } else if (state === 'auth_needed') {
      modalHeadline.textContent = 'Incomplete Turso Configuration';
      modalSubtext.textContent = detailText || 'Provide Database URL, Auth Token, and Sync Profile Key above.';
      if (syncNowBtn) syncNowBtn.classList.add('hidden');
    } else if (state === 'error') {
      modalHeadline.textContent = 'Turso Sync Issue';
      modalSubtext.textContent = detailText || 'Check your Turso URL, auth token, or SQLite table setup.';
      if (syncNowBtn && isTursoSyncActive()) syncNowBtn.classList.remove('hidden');
    } else {
      modalHeadline.textContent = 'Not Connected (Browser Local Mode)';
      modalSubtext.textContent = 'Enter your Turso free-tier database URL & token below to enable sync.';
      if (syncNowBtn) syncNowBtn.classList.add('hidden');
    }
  }
}

function updateCloudSyncUI() {
  const disconnectedNotice = document.getElementById('trDisconnectedNotice');
  const connectedPanel = document.getElementById('trConnectedPanel');
  const profileLabel = document.getElementById('trConnectedProfileLabel');
  const cfg = getTursoConfig();

  if (isTursoSyncActive()) {
    disconnectedNotice?.classList.add('hidden');
    connectedPanel?.classList.remove('hidden');
    if (profileLabel) profileLabel.textContent = `Profile: ${cfg.profileKey}`;
    setSyncIndicatorState(pendingConflictState ? 'conflict' : 'synced');
  } else {
    disconnectedNotice?.classList.remove('hidden');
    connectedPanel?.classList.add('hidden');
    const hasPartial = Boolean(cfg.url || cfg.authToken || cfg.profileKey);
    setSyncIndicatorState(hasPartial ? 'auth_needed' : 'local');
  }
}

// --- CONFLICT PROMPT & SMART MERGE ---
function openSyncConflictModal(remotePayload, remoteUpdatedAt, reason) {
  pendingConflictState = { remotePayload, remoteUpdatedAt, reason };
  setSyncIndicatorState('conflict', reason);

  const localPayload = buildSyncPayload();
  document.getElementById('syncConflictReason').textContent = reason;
  document.getElementById('conflictLocalStats').textContent = summarizeStateStats(localPayload);
  document.getElementById('conflictCloudStats').textContent = summarizeStateStats(remotePayload);

  const localTimeText = localLastModifiedAt
    ? `Last edited: ${new Date(localLastModifiedAt).toLocaleString()}`
    : (lastSyncedTimestamp ? `Last synced: ${new Date(lastSyncedTimestamp).toLocaleString()}` : 'Never synced to this profile');
  const cloudTimeText = remoteUpdatedAt
    ? `Turso updated: ${new Date(remoteUpdatedAt).toLocaleString()}`
    : 'Unknown cloud timestamp';

  document.getElementById('conflictLocalTime').textContent = localTimeText;
  document.getElementById('conflictCloudTime').textContent = cloudTimeText;

  const localMs = parseIsoMs(localLastModifiedAt);
  const cloudMs = parseIsoMs(remoteUpdatedAt);
  document.getElementById('conflictLocalBadge').textContent = localDirtySince ? 'Unsynced Edits' : (localMs > cloudMs ? 'Newer' : 'Local Copy');
  document.getElementById('conflictCloudBadge').textContent = cloudMs > localMs ? 'Newer in Turso' : 'Older / Differs';

  document.getElementById('syncConflictModal').classList.remove('hidden');
  safeLucideRefresh();
  activateModalFocusTrap('syncConflictModal');
}

function closeSyncConflictModal() {
  document.getElementById('syncConflictModal').classList.add('hidden');
  restoreModalFocusIfNoneOpen();
}

function deferSyncConflict() {
  closeSyncConflictModal();
  setSyncIndicatorState('conflict', 'Auto-sync paused until conflict is resolved.');
  showToast('Auto-sync paused to protect local edits — click "Conflict!" in top bar to resolve');
}

async function resolveConflictKeepLocal() {
  pendingConflictState = null;
  closeSyncConflictModal();
  await pushLocalStateToCloud(true, true);
}

function resolveConflictUseCloud() {
  if (!pendingConflictState) {
    closeSyncConflictModal();
    return;
  }
  const { remotePayload, remoteUpdatedAt } = pendingConflictState;
  pendingConflictState = null;
  closeSyncConflictModal();
  applyCloudPayloadLocally(remotePayload);
  clearLocalDirtyFlag(remoteUpdatedAt, lastSyncedProfileHash, Number(remotePayload?.dataVersion || 0) || null);
  setSyncIndicatorState('synced');
  showToast(`Loaded Turso snapshot (${transactions.length} transactions)`);
}

async function resolveConflictMerge() {
  if (!pendingConflictState) {
    closeSyncConflictModal();
    return;
  }
  const { remotePayload, remoteUpdatedAt } = pendingConflictState;
  const localPayload = buildSyncPayload();
  const { payload: merged, stats } = mergeLedgerPayloads(localPayload, remotePayload, {
    localModifiedAt: localLastModifiedAt,
    remoteUpdatedAt
  });

  pendingConflictState = null;
  closeSyncConflictModal();
  applyCloudPayloadLocally(merged);
  await pushLocalStateToCloud(false, true);

  const details = [];
  if (stats.fieldMergedCount > 0) {
    details.push(`${stats.fieldMergedCount} edited txn${stats.fieldMergedCount > 1 ? 's' : ''} field-merged`);
  }
  if (stats.sameFieldResolvedCount > 0) {
    details.push(`${stats.sameFieldResolvedCount} overlapping field edit${stats.sameFieldResolvedCount > 1 ? 's' : ''} resolved by timestamp`);
  }
  const suffix = details.length > 0 ? ` (${details.join('; ')})` : '';
  showToast(`Merged ledgers: ${transactions.length} total txns${suffix}`);
}

function reconcileSameIdTransactions(localTx, remoteTx, localFallbackMs, remoteFallbackMs) {
  // toChannel only exists on transfers; ?? '' below makes it compare as
  // equal-and-unchanged on every other transaction, so adding it here is
  // safe for income/expense rows too.
  const fields = ['date', 'desc', 'category', 'channel', 'toChannel', 'amount', 'type'];
  const diffFields = fields.filter(f => {
    if (f === 'amount') return Math.abs(Number(localTx.amount || 0) - Number(remoteTx.amount || 0)) >= 0.001;
    return String(localTx[f] ?? '') !== String(remoteTx[f] ?? '');
  });

  if (diffFields.length === 0) {
    const bestTs = Math.max(parseIsoMs(localTx.updatedAt), parseIsoMs(remoteTx.updatedAt));
    return {
      tx: bestTs > 0 ? { ...localTx, updatedAt: new Date(bestTs).toISOString() } : { ...localTx },
      kind: 'identical'
    };
  }

  const localTxMs = parseIsoMs(localTx.updatedAt) || localFallbackMs;
  const remoteTxMs = parseIsoMs(remoteTx.updatedAt) || remoteFallbackMs;
  const localIsNewer = localTxMs >= remoteTxMs;
  const newerTx = localIsNewer ? localTx : remoteTx;
  const olderTx = localIsNewer ? remoteTx : localTx;
  const winnerTs = Math.max(localTxMs, remoteTxMs);

  const baseTx = lastSyncedBaselineTxMap && lastSyncedBaselineTxMap.get(localTx.id);
  if (baseTx) {
    const reconciled = { ...baseTx };
    let bothEditedSameField = false;
    fields.forEach(f => {
      const lVal = f === 'amount' ? Number(localTx.amount || 0) : (localTx[f] ?? '');
      const rVal = f === 'amount' ? Number(remoteTx.amount || 0) : (remoteTx[f] ?? '');
      const bVal = f === 'amount' ? Number(baseTx.amount || 0) : (baseTx[f] ?? '');

      const localChanged = f === 'amount' ? Math.abs(lVal - bVal) >= 0.001 : String(lVal) !== String(bVal);
      const remoteChanged = f === 'amount' ? Math.abs(rVal - bVal) >= 0.001 : String(rVal) !== String(bVal);

      if (localChanged && !remoteChanged) {
        reconciled[f] = localTx[f];
      } else if (remoteChanged && !localChanged) {
        reconciled[f] = remoteTx[f];
      } else if (localChanged && remoteChanged) {
        reconciled[f] = localIsNewer ? localTx[f] : remoteTx[f];
        if (String(lVal) !== String(rVal)) bothEditedSameField = true;
      }
    });
    if (winnerTs > 0) reconciled.updatedAt = new Date(winnerTs).toISOString();
    return {
      tx: reconciled,
      kind: bothEditedSameField ? 'same_field_timestamp' : 'three_way_field_merge',
      diffFields
    };
  }

  const mergedFallback = { ...newerTx };
  if (winnerTs > 0) mergedFallback.updatedAt = new Date(winnerTs).toISOString();
  return {
    tx: mergedFallback,
    kind: diffFields.length > 1 ? 'same_field_timestamp' : 'three_way_field_merge',
    diffFields,
    overwrittenFrom: olderTx
  };
}

const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

function mergeTombstones(localTombs = [], remoteTombs = [], nowMs = Date.now()) {
  const byId = new Map();
  const byComp = new Map();

  const ingest = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    const hasId = entry.id !== undefined && entry.id !== null;
    const dMs = parseIsoMs(entry.deletedAt);
    if (!hasId && !entry.compositeKey) return;
    if (dMs > 0 && (nowMs - dMs) > TOMBSTONE_RETENTION_MS) return;

    const normalized = {
      id: hasId ? entry.id : null,
      deletedAt: entry.deletedAt || new Date(dMs || nowMs).toISOString(),
      compositeKey: entry.compositeKey || null
    };

    if (hasId) {
      const idKey = String(entry.id);
      const prev = byId.get(idKey);
      const prevMs = prev ? parseIsoMs(prev.deletedAt) : 0;
      if (!prev || dMs >= prevMs) {
        byId.set(idKey, normalized);
      }
    }
    if (normalized.compositeKey) {
      const prevC = byComp.get(normalized.compositeKey);
      const prevCMs = prevC ? parseIsoMs(prevC.deletedAt) : 0;
      if (!prevC || dMs >= prevCMs) {
        byComp.set(normalized.compositeKey, normalized);
      }
    }
  };

  (Array.isArray(remoteTombs) ? remoteTombs : []).forEach(ingest);
  (Array.isArray(localTombs) ? localTombs : []).forEach(ingest);

  const mergedList = Array.from(byId.values());
  const knownIds = new Set(mergedList.filter(t => t.id !== null).map(t => String(t.id)));
  byComp.forEach((val, key) => {
    if (!val.id || !knownIds.has(String(val.id))) {
      mergedList.push({ id: val.id || `comp_${key}`, deletedAt: val.deletedAt, compositeKey: key });
    }
  });

  return { mergedList, byId, byComp };
}

function isTxSuppressedByTombstone(tx, tombById, tombByComp, fallbackMs) {
  if (!tx || typeof tx !== 'object') return false;
  const txMs = parseIsoMs(tx.updatedAt) || fallbackMs;
  const compKey = `${tx.date}|${Number(tx.amount || 0).toFixed(2)}|${tx.type || 'expense'}|${String(tx.desc || '').trim().toLowerCase()}`;

  const byIdTomb = (tx.id !== undefined && tx.id !== null) ? tombById.get(String(tx.id)) : null;
  const byCompTomb = tombByComp.get(compKey);
  const candidate = byIdTomb || byCompTomb;
  if (!candidate) return false;

  const tombMs = parseIsoMs(candidate.deletedAt);
  if (tombMs > 0 && txMs > tombMs) {
    return false;
  }
  return true;
}

function mergeLedgerPayloads(localP, remoteP, meta = {}) {
  const localFallbackMs = parseIsoMs(meta.localModifiedAt);
  const remoteFallbackMs = parseIsoMs(meta.remoteUpdatedAt);

  const { mergedList: mergedTombstones, byId: tombById, byComp: tombByComp } = mergeTombstones(
    localP.deletedTransactions,
    remoteP.deletedTransactions
  );

  const catSet = new Set([
    ...(Array.isArray(localP.categories) ? localP.categories : []),
    ...(Array.isArray(remoteP.categories) ? remoteP.categories : [])
  ]);

  const localTxs = Array.isArray(localP.transactions) ? localP.transactions : [];
  const remoteTxs = Array.isArray(remoteP.transactions) ? remoteP.transactions : [];

  const remoteById = new Map();
  remoteTxs.forEach(tx => {
    if (tx && typeof tx === 'object' && tx.id !== undefined && tx.id !== null) {
      remoteById.set(String(tx.id), tx);
    }
  });

  const mergedTxs = [];
  const consumedRemoteIds = new Set();
  const seenComposite = new Set();
  const stats = {
    fieldMergedCount: 0,
    sameFieldResolvedCount: 0,
    tombstoneDeletedCount: 0
  };

  const makeCompositeKey = (tx) =>
    `${tx.date}|${Number(tx.amount || 0).toFixed(2)}|${tx.type || 'expense'}|${String(tx.desc || '').trim().toLowerCase()}`;

  localTxs.forEach(lTx => {
    if (!lTx || typeof lTx !== 'object') return;
    const hasId = lTx.id !== undefined && lTx.id !== null;
    const lIdKey = hasId ? String(lTx.id) : null;
    if (hasId && remoteById.has(lIdKey)) {
      const rTx = remoteById.get(lIdKey);
      consumedRemoteIds.add(lIdKey);
      if (
        isTxSuppressedByTombstone(lTx, tombById, tombByComp, localFallbackMs) ||
        isTxSuppressedByTombstone(rTx, tombById, tombByComp, remoteFallbackMs)
      ) {
        stats.tombstoneDeletedCount++;
        return;
      }
      const res = reconcileSameIdTransactions(lTx, rTx, localFallbackMs, remoteFallbackMs);
      if (res.kind === 'three_way_field_merge') stats.fieldMergedCount++;
      else if (res.kind === 'same_field_timestamp') stats.sameFieldResolvedCount++;

      seenComposite.add(makeCompositeKey(res.tx));
      mergedTxs.push(res.tx);
      if (res.tx.category) catSet.add(res.tx.category);
    } else {
      if (isTxSuppressedByTombstone(lTx, tombById, tombByComp, localFallbackMs)) {
        stats.tombstoneDeletedCount++;
        return;
      }
      const compKey = makeCompositeKey(lTx);
      if (seenComposite.has(compKey)) return;
      seenComposite.add(compKey);
      mergedTxs.push({ ...lTx });
      if (lTx.category) catSet.add(lTx.category);
    }
  });

  remoteTxs.forEach(rTx => {
    if (!rTx || typeof rTx !== 'object') return;
    const hasId = rTx.id !== undefined && rTx.id !== null;
    if (hasId && consumedRemoteIds.has(String(rTx.id))) return;
    if (isTxSuppressedByTombstone(rTx, tombById, tombByComp, remoteFallbackMs)) {
      stats.tombstoneDeletedCount++;
      return;
    }
    const compKey = makeCompositeKey(rTx);
    if (seenComposite.has(compKey)) return;
    seenComposite.add(compKey);
    mergedTxs.push({ ...rTx });
    if (rTx.category) catSet.add(rTx.category);
  });

  mergedTxs.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));

  const mergedBudgets = {
    ...(remoteP.budgets && typeof remoteP.budgets === 'object' ? remoteP.budgets : {}),
    ...(localP.budgets && typeof localP.budgets === 'object' ? localP.budgets : {})
  };

  const mergedAccounts = [];
  const seenAccNames = new Set();
  (Array.isArray(localP.accounts) ? localP.accounts : []).forEach(a => {
    if (!a || !a.name) return;
    seenAccNames.add(a.name.trim().toLowerCase());
    mergedAccounts.push({ ...a });
  });
  (Array.isArray(remoteP.accounts) ? remoteP.accounts : []).forEach(a => {
    if (!a || !a.name) return;
    const key = a.name.trim().toLowerCase();
    if (!seenAccNames.has(key)) {
      seenAccNames.add(key);
      mergedAccounts.push({ ...a });
    }
  });

  const ruleMap = new Map();
  (Array.isArray(remoteP.categoryRules) ? remoteP.categoryRules : []).forEach(r => {
    if (r && r.keyword && r.category) ruleMap.set(String(r.keyword).trim().toLowerCase(), { keyword: String(r.keyword).trim().toLowerCase(), category: r.category });
  });
  (Array.isArray(localP.categoryRules) ? localP.categoryRules : []).forEach(r => {
    if (r && r.keyword && r.category) ruleMap.set(String(r.keyword).trim().toLowerCase(), { keyword: String(r.keyword).trim().toLowerCase(), category: r.category });
  });

  const nextVer = Math.max(Number(localP.dataVersion || 0), Number(remoteP.dataVersion || 0)) + 1;
  return {
    payload: {
      app: 'VitiLedger',
      version: 34,
      dataVersion: nextVer,
      payCycleMode: localP.payCycleMode || remoteP.payCycleMode || 'monthly',
      categories: Array.from(catSet),
      transactions: mergedTxs,
      budgets: mergedBudgets,
      accounts: mergedAccounts,
      categoryRules: Array.from(ruleMap.values()),
      deletedTransactions: mergedTombstones
    },
    stats
  };
}

// --- CORE RECENCY & CONFLICT EVALUATION ---
async function evaluateAndApplyRemoteState(rawRemotePayload, remoteUpdatedAt, triggerSource = 'pull', activeProfileId = null) {
  const unwrapped = await unwrapIncomingCloudPayload(rawRemotePayload);
  if (unwrapped.status === 'locked') {
    pendingLockedRemoteEnvelope = rawRemotePayload;
    setSyncIndicatorState('vault_locked', 'Turso ledger is AES-256 encrypted. Unlock your vault to sync.');
    if (typeof openVaultModal === 'function') openVaultModal(true);
    return;
  }
  if (unwrapped.status === 'wrong_key') {
    setSyncIndicatorState('error', 'Turso snapshot encrypted with a different vault key/salt. Click Push This Device -> Turso to overwrite.');
    if (triggerSource !== 'poll') {
      showToast('Turso snapshot uses a different vault key — local vault stays unlocked');
    }
    return;
  }
  if (unwrapped.status !== 'ok' || !unwrapped.payload) return;

  const remotePayload = unwrapped.payload;
  const localPayload = buildSyncPayload();
  const localFp = computePayloadFingerprint(localPayload);
  const remoteFp = computePayloadFingerprint(remotePayload);

  if (localFp === remoteFp) {
    clearLocalDirtyFlag(remoteUpdatedAt, activeProfileId || lastSyncedProfileHash, Number(remotePayload?.dataVersion || 0) || null);
    setSyncIndicatorState('synced');
    if (triggerSource === 'manual') {
      showToast('Already up to date with Turso');
    }
    return;
  }

  const remoteMs = parseIsoMs(remoteUpdatedAt);
  const lastSyncMs = parseIsoMs(lastSyncedTimestamp);
  const localModMs = parseIsoMs(localLastModifiedAt);
  const isSameProfilePreviouslySynced = Boolean(
    activeProfileId && lastSyncedProfileHash && lastSyncedProfileHash === activeProfileId && lastSyncMs > 0
  );
  const hasUnsyncedLocalEdits = Boolean(localDirtySince);

  if (!isSameProfilePreviouslySynced && hasSubstantialLocalData()) {
    openSyncConflictModal(
      remotePayload,
      remoteUpdatedAt,
      'This device already has local ledger data, and this Turso sync profile also has an existing snapshot. Choose whether to merge both, keep this device, or load the Turso copy.'
    );
    return;
  }

  if (hasUnsyncedLocalEdits && remoteMs > lastSyncMs) {
    openSyncConflictModal(
      remotePayload,
      remoteUpdatedAt,
      'Both this device (unsynced local changes) and another device in Turso were updated since your last sync.'
    );
    return;
  }

  if (hasUnsyncedLocalEdits && remoteMs <= lastSyncMs) {
    await pushLocalStateToCloud(triggerSource === 'manual');
    return;
  }

  const referenceLocalMs = Math.max(lastSyncMs, localModMs);
  if (referenceLocalMs > 0 && remoteMs > 0 && remoteMs < referenceLocalMs) {
    if (triggerSource === 'manual') {
      openSyncConflictModal(
        remotePayload,
        remoteUpdatedAt,
        'The Turso snapshot appears older than this device’s last recorded state. Confirm before overwriting local data.'
      );
    } else {
      setSyncIndicatorState('synced');
    }
    return;
  }

  applyCloudPayloadLocally(remotePayload);
  clearLocalDirtyFlag(remoteUpdatedAt, activeProfileId || lastSyncedProfileHash, Number(remotePayload?.dataVersion || 0) || null);
  setSyncIndicatorState('synced');
  if (triggerSource === 'poll') {
    showToast('Updated from Turso cloud');
  } else if (triggerSource === 'manual' || triggerSource === 'startup') {
    showToast(`Synced Turso ledger (${transactions.length} transactions)`);
  }
}

async function saveTursoConfig() {
  const url = (document.getElementById('trUrlInput')?.value || '').trim().replace(/\/+$/, '');
  const authToken = (document.getElementById('trTokenInput')?.value || '').trim();
  const profileKey = (document.getElementById('trProfileKeyInput')?.value || '').trim();

  if (!url || !authToken || !profileKey) {
    showToast('Enter Turso Database URL, Auth Token, and Sync Profile Key');
    return;
  }

  localStorage.setItem('vl_tr_url', url);
  localStorage.setItem('vl_tr_token', authToken);
  localStorage.setItem('vl_tr_profile', profileKey);
  updateCloudSyncUI();
  showToast('Turso settings saved — connecting...');
  await initTursoSync(true);
}

async function clearTursoConfig() {
  if (tursoPollTimer) {
    clearInterval(tursoPollTimer);
    tursoPollTimer = null;
  }
  localStorage.removeItem('vl_tr_url');
  localStorage.removeItem('vl_tr_token');
  localStorage.removeItem('vl_tr_profile');
  localStorage.removeItem('vl_last_cloud_sync');
  localStorage.removeItem('vl_last_cloud_profile');
  localStorage.removeItem('vl_last_cloud_version');
  localStorage.removeItem('vl_last_synced_tx_baseline');
  lastSyncedBaselineTxMap = new Map();
  lastSyncedTimestamp = null;
  lastSyncedProfileHash = null;
  lastSyncedVersion = 0;
  pendingConflictState = null;

  const urlEl = document.getElementById('trUrlInput');
  const tokenEl = document.getElementById('trTokenInput');
  const profEl = document.getElementById('trProfileKeyInput');
  if (urlEl) urlEl.value = '';
  if (tokenEl) tokenEl.value = '';
  if (profEl) profEl.value = '';
  updateCloudSyncUI();
  showToast('Disconnected from Turso (local storage preserved)');
}

function startTursoBackgroundSync() {
  if (tursoPollTimer) {
    clearInterval(tursoPollTimer);
    tursoPollTimer = null;
  }
  tursoPollTimer = setInterval(() => {
    if (!isTursoSyncActive() || isSyncPushInFlight || pendingConflictState) return;
    if (document.hidden) return;
    pullCloudStateToLocal('poll').catch(() => {});
  }, 30000);

  if (!window.__vitiledgerTursoVisibilityBound) {
    window.__vitiledgerTursoVisibilityBound = true;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && isTursoSyncActive() && !isSyncPushInFlight && !pendingConflictState) {
        pullCloudStateToLocal('poll').catch(() => {});
      }
    });
  }
}

async function initTursoSync(notifyOnConnect = false) {
  const cfg = getTursoConfig();
  if (!cfg.url || !cfg.authToken || !cfg.profileKey) {
    updateCloudSyncUI();
    return;
  }

  updateCloudSyncUI();
  setSyncIndicatorState('syncing', 'Verifying Turso SQLite table...');
  try {
    await ensureTursoSchema(cfg);
    await pullCloudStateToLocal(notifyOnConnect ? 'startup' : 'startup');
    startTursoBackgroundSync();
  } catch (err) {
    console.error('Turso init error:', err);
    setSyncIndicatorState('error', err.message || 'Could not connect to Turso');
    if (notifyOnConnect) {
      showToast(`Turso connection failed: ${err.message || 'check URL & token'}`);
    }
  }
}

function buildSyncPayload() {
  return {
    app: 'VitiLedger',
    version: 34,
    dataVersion: Number(dataVersion) || 1,
    payCycleMode,
    categories: CATEGORIES,
    transactions,
    budgets,
    accounts,
    categoryRules,
    deletedTransactions
  };
}

function applyCloudPayloadLocally(payload) {
  if (!payload || typeof payload !== 'object') return false;
  isApplyingRemoteSync = true;
  try {
    if (Array.isArray(payload.categories) && payload.categories.length > 0) {
      CATEGORIES = payload.categories.filter(c => typeof c === 'string' && c.trim());
    }
    if (Array.isArray(payload.transactions)) {
      transactions = payload.transactions;
    }
    if (payload.budgets && typeof payload.budgets === 'object' && !Array.isArray(payload.budgets)) {
      budgets = payload.budgets;
    }
    if (Array.isArray(payload.accounts)) {
      accounts = payload.accounts;
    }
    if (Array.isArray(payload.categoryRules)) {
      categoryRules = payload.categoryRules;
    }
    if (Array.isArray(payload.deletedTransactions)) {
      deletedTransactions = payload.deletedTransactions;
    }
    if (typeof payload.dataVersion === 'number' && payload.dataVersion > 0) {
      dataVersion = Math.max(Number(dataVersion) || 0, payload.dataVersion);
    }
    if (payload.payCycleMode === 'fortnightly' || payload.payCycleMode === 'monthly') {
      payCycleMode = payload.payCycleMode;
      localStorage.setItem('vl_paycycle', payCycleMode);
      const cycleEl = document.getElementById('payCycleMode');
      if (cycleEl) cycleEl.value = payCycleMode;
    }
    saveState();
    populateCategoryDropdowns();
    renderAll();
    return true;
  } finally {
    isApplyingRemoteSync = false;
  }
}

function scheduleCloudPush() {
  if (!isTursoSyncActive()) return;
  if (typeof hasEncryptedLocalVault === 'function' && hasEncryptedLocalVault() && !(window.VitiCrypto && window.VitiCrypto.isUnlocked())) {
    setSyncIndicatorState('vault_locked', 'Unlock vault before syncing changes to Turso.');
    return;
  }
  if (pendingConflictState) {
    setSyncIndicatorState('conflict', 'Resolve conflict before pushing local edits.');
    return;
  }
  clearTimeout(cloudPushTimer);
  setSyncIndicatorState('syncing', 'Saving changes to Turso...');
  cloudPushTimer = setTimeout(() => {
    pushLocalStateToCloud(false);
  }, 450);
}

async function pushLocalStateToCloud(notify = false, forceOverwrite = false) {
  const cfg = getTursoConfig();
  if (!cfg.url || !cfg.authToken || !cfg.profileKey) return;
  if (typeof hasEncryptedLocalVault === 'function' && hasEncryptedLocalVault() && !(window.VitiCrypto && window.VitiCrypto.isUnlocked())) {
    setSyncIndicatorState('vault_locked', 'Unlock vault before pushing encrypted data.');
    if (typeof openVaultModal === 'function') openVaultModal(true);
    return;
  }
  if (pendingConflictState && !forceOverwrite) {
    openSyncConflictModal(pendingConflictState.remotePayload, pendingConflictState.remoteUpdatedAt, pendingConflictState.reason);
    return;
  }

  syncPushQueuePromise = syncPushQueuePromise.then(async () => {
    if (typeof pendingVaultPersistPromise !== 'undefined') {
      await pendingVaultPersistPromise.catch(() => {});
    }
    isSyncPushInFlight = true;
    setSyncIndicatorState('syncing', 'Checking version & uploading to Turso...');
    try {
      await ensureTursoSchema(cfg);
      const profileId = await computeProfileKeyId(cfg.profileKey);
      const currentRemote = await fetchTursoRemoteRow(profileId, cfg);

      let remoteUnwrappedPayload = null;
      if (currentRemote && currentRemote.payload) {
        const unwrapped = await unwrapIncomingCloudPayload(currentRemote.payload);
        if (unwrapped.status === 'locked') {
          pendingLockedRemoteEnvelope = currentRemote.payload;
          setSyncIndicatorState('vault_locked', 'Turso row is encrypted; unlock vault before syncing.');
          if (typeof openVaultModal === 'function') openVaultModal(true);
          return;
        }
        if (unwrapped.status === 'wrong_key') {
          if (!forceOverwrite) {
            setSyncIndicatorState('error', 'Turso row encrypted with a different vault key. Click "Keep This Device -> Turso" or "Push This Device -> Turso" to overwrite.');
            if (notify) showToast('Turso snapshot uses a different vault key — force push to overwrite');
            return;
          }
          remoteUnwrappedPayload = null;
        } else {
          remoteUnwrappedPayload = unwrapped.payload;
        }
      }

      const localFp = computePayloadFingerprint(buildSyncPayload());
      if (!forceOverwrite && remoteUnwrappedPayload) {
        const remoteVer = Number(remoteUnwrappedPayload.dataVersion || 0);
        const remoteMs = parseIsoMs(currentRemote.updated_at);
        const lastSyncMs = parseIsoMs(lastSyncedTimestamp);
        const remoteFp = computePayloadFingerprint(remoteUnwrappedPayload);

        const isRemoteAheadByVersion = lastSyncedVersion > 0 && remoteVer > lastSyncedVersion;
        const isRemoteAheadByTimestamp = remoteVer === 0 && lastSyncMs > 0 && remoteMs > lastSyncMs;
        const isUnlinkedCloudAhead = lastSyncedVersion === 0 && lastSyncMs === 0 && remoteFp !== localFp;

        if (remoteFp !== localFp && (isRemoteAheadByVersion || isRemoteAheadByTimestamp || isUnlinkedCloudAhead)) {
          openSyncConflictModal(
            remoteUnwrappedPayload,
            currentRemote.updated_at,
            `Concurrent update detected (Turso version v${remoteVer || '?'} differs from last synced v${lastSyncedVersion}). Merge or choose which version to keep.`
          );
          return;
        }
      }

      const remoteBaseVer = Number(remoteUnwrappedPayload?.dataVersion || 0);
      const plainPayloadToPush = buildSyncPayload();
      const nextVersion = Math.max(Number(plainPayloadToPush.dataVersion) || 1, lastSyncedVersion + 1, remoteBaseVer + 1);
      plainPayloadToPush.dataVersion = nextVersion;
      dataVersion = nextVersion;

      const wirePayload = await prepareOutgoingCloudPayload(plainPayloadToPush);
      const nowIso = new Date().toISOString();

      await executeTursoSql(
        `INSERT INTO vitiledger_state (profile_key, payload_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(profile_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
        [profileId, JSON.stringify(wirePayload), nowIso],
        cfg
      );

      clearLocalDirtyFlag(nowIso, profileId, nextVersion);
      setSyncIndicatorState('synced');
      if (notify) {
        const e2eTag = (window.VitiCrypto && window.VitiCrypto.isUnlocked()) ? ' [AES-256 Encrypted]' : '';
        showToast(`Pushed to Turso (v${nextVersion})${e2eTag}!`);
      }
    } catch (err) {
      console.error('Turso push error:', err);
      setSyncIndicatorState('error', err.message || 'Turso push failed');
      if (notify) showToast(`Turso push failed: ${err.message || 'check network/token'}`);
    } finally {
      isSyncPushInFlight = false;
    }
  });

  return syncPushQueuePromise;
}

async function pullCloudStateToLocal(triggerSource = 'manual') {
  const cfg = getTursoConfig();
  if (!cfg.url || !cfg.authToken || !cfg.profileKey) return;
  const notify = triggerSource === true || triggerSource === 'manual';
  const sourceLabel = typeof triggerSource === 'string' ? triggerSource : (triggerSource ? 'manual' : 'startup');

  if (sourceLabel !== 'poll') {
    setSyncIndicatorState('syncing', 'Checking Turso ledger...');
  }

  try {
    await ensureTursoSchema(cfg);
    const profileId = await computeProfileKeyId(cfg.profileKey);
    const row = await fetchTursoRemoteRow(profileId, cfg);

    if (!row || !row.payload || Object.keys(row.payload).length === 0) {
      await pushLocalStateToCloud(false);
      if (notify) showToast('Initialized Turso ledger with current device data');
      return;
    }

    const remoteUpdated = row.updated_at || new Date().toISOString();
    await evaluateAndApplyRemoteState(row.payload, remoteUpdated, sourceLabel, profileId);
  } catch (err) {
    console.error('Turso pull error:', err);
    setSyncIndicatorState('error', err.message || 'Turso fetch failed');
    if (notify) showToast(`Turso fetch failed: ${err.message || 'check network/token'}`);
  }
}

async function forceCloudSyncNow() {
  if (pendingConflictState) {
    openSyncConflictModal(pendingConflictState.remotePayload, pendingConflictState.remoteUpdatedAt, pendingConflictState.reason);
    return;
  }
  await pullCloudStateToLocal('manual');
}
