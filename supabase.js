// ==========================================
// supabase.js — Authentication and synchronisation
// ==========================================

// --- SUPABASE REALTIME CROSS-DEVICE SYNC ENGINE (WITH RECENCY, CONFLICT GUARD & E2EE VAULT) ---
let supabaseClient = null;
let supabaseUser = null;
let supabaseRealtimeChannel = null;
let isApplyingRemoteSync = false;
let isSyncPushInFlight = false;
let cloudPushTimer = null;
let pendingConflictState = null; // { remotePayload, remoteUpdatedAt, reason }
let pendingLockedRemoteEnvelope = null; // raw encrypted envelope seen while this device has no local vault yet

let lastSyncedTimestamp = localStorage.getItem('vl_last_cloud_sync') || null;
let lastSyncedUserId = localStorage.getItem('vl_last_cloud_user_id') || null;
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

function clearLocalDirtyFlag(syncedIso, userId = null, syncedVersion = null) {
  localDirtySince = null;
  localStorage.removeItem('vl_local_dirty_since');
  if (syncedIso) {
    lastSyncedTimestamp = syncedIso;
    localStorage.setItem('vl_last_cloud_sync', syncedIso);
  }
  if (userId) {
    lastSyncedUserId = userId;
    localStorage.setItem('vl_last_cloud_user_id', userId);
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
  const net = txs.reduce((sum, t) => sum + (t.type === 'income' ? Number(t.amount || 0) : -Number(t.amount || 0)), 0);
  return `${txs.length} txns • ${accs.length} accounts • Net ${formatFJD(net)}`;
}

function getSupabaseConfig() {
  return {
    url: (localStorage.getItem('vl_sb_url') || '').trim(),
    anonKey: (localStorage.getItem('vl_sb_anon_key') || '').trim()
  };
}

function openCloudSyncModal() {
  const cfg = getSupabaseConfig();
  const urlEl = document.getElementById('sbUrlInput');
  const keyEl = document.getElementById('sbAnonKeyInput');
  if (urlEl) urlEl.value = cfg.url;
  if (keyEl) keyEl.value = cfg.anonKey;
  updateCloudSyncUI();
  document.getElementById('cloudSyncModal').classList.remove('hidden');
  lucide.createIcons();
  activateModalFocusTrap('cloudSyncModal');
}

function closeCloudSyncModal() {
  document.getElementById('cloudSyncModal').classList.add('hidden');
  restoreModalFocusIfNoneOpen();
}

function toggleSqlSetupBox() {
  document.getElementById('sqlSetupBox')?.classList.toggle('hidden');
}

async function copySupabaseSql() {
  const sql = document.getElementById('supabaseSetupSqlCode')?.textContent || '';
  try {
    await navigator.clipboard.writeText(sql);
    showToast('SQL setup script copied to clipboard');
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
    auth_needed: 'Sign In Needed',
    syncing: 'Syncing...',
    synced: 'Synced Live',
    conflict: 'Conflict!',
    vault_locked: 'Unlock Vault',
    error: 'Sync Error'
  };
  const sidebarLabelMap = {
    local: 'Cloud Sync: Local',
    auth_needed: 'Cloud: Sign In',
    syncing: 'Cloud: Syncing...',
    synced: 'Cloud: Live Sync',
    conflict: 'Cloud: Conflict!',
    vault_locked: 'Cloud: Vault Locked',
    error: 'Cloud: Sync Error'
  };

  const dotCls = dotColorMap[state] || 'bg-slate-400';
  ['headerSyncDot', 'sidebarSyncDot', 'mobileSyncDot', 'modalSyncDot'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.className = `w-2 h-2 rounded-full ${dotCls} shrink-0`;
  });

  const hLabel = document.getElementById('headerSyncLabel');
  if (hLabel) hLabel.textContent = shortLabelMap[state] || 'Local Only';

  const sLabel = document.getElementById('sidebarSyncLabel');
  if (sLabel) sLabel.textContent = sidebarLabelMap[state] || 'Cloud Sync: Local';

  const mLabel = document.getElementById('mobileSyncLabel');
  if (mLabel) mLabel.textContent = sidebarLabelMap[state] || 'Cloud Sync (Setup / Login)';

  const modalHeadline = document.getElementById('modalSyncHeadline');
  const modalSubtext = document.getElementById('modalSyncSubtext');
  const syncNowBtn = document.getElementById('manualSyncNowBtn');

  if (modalHeadline && modalSubtext) {
    if (state === 'vault_locked') {
      modalHeadline.textContent = 'Encrypted Cloud Snapshot — Unlock Vault';
      modalSubtext.textContent = detailText || 'Enter your AES-256 vault passcode to decrypt and sync cloud data.';
      if (syncNowBtn) syncNowBtn.classList.remove('hidden');
    } else if (state === 'conflict') {
      modalHeadline.textContent = 'Sync Paused — Unresolved Conflict';
      modalSubtext.textContent = detailText || 'Local and cloud ledgers differ. Click Sync Now to resolve.';
      if (syncNowBtn) syncNowBtn.classList.remove('hidden');
    } else if (state === 'synced') {
      modalHeadline.textContent = 'Connected & Syncing Live Across Devices';
      modalSubtext.textContent = detailText || (lastSyncedTimestamp ? `Last synced: ${new Date(lastSyncedTimestamp).toLocaleString()}` : 'Realtime active');
      if (syncNowBtn) syncNowBtn.classList.remove('hidden');
    } else if (state === 'syncing') {
      modalHeadline.textContent = 'Syncing with Supabase...';
      modalSubtext.textContent = detailText || 'Checking timestamps & exchanging ledger data...';
    } else if (state === 'auth_needed') {
      modalHeadline.textContent = 'Supabase Configured — Sign In Below';
      modalSubtext.textContent = detailText || 'Sign in with the same email & password on both computer and phone.';
      if (syncNowBtn) syncNowBtn.classList.add('hidden');
    } else if (state === 'error') {
      modalHeadline.textContent = 'Cloud Sync Issue';
      modalSubtext.textContent = detailText || 'Check your Supabase URL, anon key, or SQL table setup.';
      if (syncNowBtn && supabaseUser) syncNowBtn.classList.remove('hidden');
    } else {
      modalHeadline.textContent = 'Not Connected (Browser Local Mode)';
      modalSubtext.textContent = 'Enter your Supabase URL & anon key below to enable automatic sync.';
      if (syncNowBtn) syncNowBtn.classList.add('hidden');
    }
  }
}

function updateCloudSyncUI() {
  const signedOutForm = document.getElementById('sbSignedOutForm');
  const signedInPanel = document.getElementById('sbSignedInPanel');
  const emailDisplay = document.getElementById('sbSignedInEmail');

  if (supabaseUser) {
    signedOutForm?.classList.add('hidden');
    signedInPanel?.classList.remove('hidden');
    if (emailDisplay) emailDisplay.textContent = supabaseUser.email || supabaseUser.id;
    setSyncIndicatorState(pendingConflictState ? 'conflict' : 'synced');
  } else {
    signedOutForm?.classList.remove('hidden');
    signedInPanel?.classList.add('hidden');
    const cfg = getSupabaseConfig();
    setSyncIndicatorState(cfg.url && cfg.anonKey ? 'auth_needed' : 'local');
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
    : (lastSyncedTimestamp ? `Last synced: ${new Date(lastSyncedTimestamp).toLocaleString()}` : 'Never synced to this account');
  const cloudTimeText = remoteUpdatedAt
    ? `Cloud updated: ${new Date(remoteUpdatedAt).toLocaleString()}`
    : 'Unknown cloud timestamp';

  document.getElementById('conflictLocalTime').textContent = localTimeText;
  document.getElementById('conflictCloudTime').textContent = cloudTimeText;

  const localMs = parseIsoMs(localLastModifiedAt);
  const cloudMs = parseIsoMs(remoteUpdatedAt);
  document.getElementById('conflictLocalBadge').textContent = localDirtySince ? 'Unsynced Edits' : (localMs > cloudMs ? 'Newer' : 'Local Copy');
  document.getElementById('conflictCloudBadge').textContent = cloudMs > localMs ? 'Newer in Cloud' : 'Older / Differs';

  document.getElementById('syncConflictModal').classList.remove('hidden');
  lucide.createIcons();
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
  clearLocalDirtyFlag(remoteUpdatedAt, supabaseUser?.id, Number(remotePayload?.dataVersion || 0) || null);
  setSyncIndicatorState('synced');
  showToast(`Loaded cloud snapshot (${transactions.length} transactions)`);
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
  await pushLocalStateToCloud(false);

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
  const fields = ['date', 'desc', 'category', 'channel', 'amount', 'type'];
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
      version: 33,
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
async function evaluateAndApplyRemoteState(rawRemotePayload, remoteUpdatedAt, triggerSource = 'pull') {
  const unwrapped = await unwrapIncomingCloudPayload(rawRemotePayload);
  if (unwrapped.status === 'locked') {
    pendingLockedRemoteEnvelope = rawRemotePayload;
    setSyncIndicatorState('vault_locked', 'Cloud ledger is AES-256 encrypted. Unlock your vault to sync.');
    if (typeof openVaultModal === 'function') openVaultModal(true);
    return;
  }
  if (unwrapped.status === 'wrong_key') {
    setSyncIndicatorState('error', 'Cloud snapshot encrypted with a different vault key/salt. Open Cloud Sync to push local vault.');
    showToast('Cloud snapshot uses a different vault key — local vault stays unlocked');
    return;
  }
  if (unwrapped.status !== 'ok' || !unwrapped.payload) return;

  const remotePayload = unwrapped.payload;
  const localPayload = buildSyncPayload();
  const localFp = computePayloadFingerprint(localPayload);
  const remoteFp = computePayloadFingerprint(remotePayload);

  if (localFp === remoteFp) {
    clearLocalDirtyFlag(remoteUpdatedAt, supabaseUser?.id, Number(remotePayload?.dataVersion || 0) || null);
    setSyncIndicatorState('synced');
    if (triggerSource === 'manual') {
      showToast('Already up to date with Supabase');
    }
    return;
  }

  const remoteMs = parseIsoMs(remoteUpdatedAt);
  const lastSyncMs = parseIsoMs(lastSyncedTimestamp);
  const localModMs = parseIsoMs(localLastModifiedAt);
  const isSameUserPreviouslySynced = Boolean(lastSyncedUserId && supabaseUser && lastSyncedUserId === supabaseUser.id && lastSyncMs > 0);
  const hasUnsyncedLocalEdits = Boolean(localDirtySince);

  if (!isSameUserPreviouslySynced && hasSubstantialLocalData()) {
    openSyncConflictModal(
      remotePayload,
      remoteUpdatedAt,
      'This device already has local ledger data, and your Supabase account also has an existing cloud snapshot. Choose whether to merge both, keep this device, or load the cloud copy.'
    );
    return;
  }

  if (hasUnsyncedLocalEdits && remoteMs > lastSyncMs) {
    openSyncConflictModal(
      remotePayload,
      remoteUpdatedAt,
      'Both this device (unsynced local changes) and another device in Supabase were updated since your last sync.'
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
        'The cloud snapshot appears older than this device’s last recorded state. Confirm before overwriting local data.'
      );
    } else {
      setSyncIndicatorState('synced');
    }
    return;
  }

  applyCloudPayloadLocally(remotePayload);
  clearLocalDirtyFlag(remoteUpdatedAt, supabaseUser?.id, Number(remotePayload?.dataVersion || 0) || null);
  setSyncIndicatorState('synced');
  if (triggerSource === 'realtime') {
    showToast('Live update received from other device');
  } else if (triggerSource === 'manual' || triggerSource === 'signin') {
    showToast(`Synced newer cloud ledger (${transactions.length} transactions)`);
  }
}

async function saveSupabaseConfig() {
  const url = (document.getElementById('sbUrlInput')?.value || '').trim().replace(/\/+$/, '');
  const anonKey = (document.getElementById('sbAnonKeyInput')?.value || '').trim();
  if (!url || !anonKey) {
    showToast('Enter both Supabase Project URL and Anon Key');
    return;
  }
  localStorage.setItem('vl_sb_url', url);
  localStorage.setItem('vl_sb_anon_key', anonKey);
  showToast('Supabase credentials saved — connecting...');
  await initSupabaseSync();
}

async function clearSupabaseConfig() {
  if (supabaseRealtimeChannel && supabaseClient) {
    await supabaseClient.removeChannel(supabaseRealtimeChannel);
    supabaseRealtimeChannel = null;
  }
  localStorage.removeItem('vl_sb_url');
  localStorage.removeItem('vl_sb_anon_key');
  localStorage.removeItem('vl_last_cloud_sync');
  localStorage.removeItem('vl_last_cloud_user_id');
  localStorage.removeItem('vl_last_cloud_version');
  localStorage.removeItem('vl_last_synced_tx_baseline');
  lastSyncedBaselineTxMap = new Map();
  supabaseClient = null;
  supabaseUser = null;
  lastSyncedTimestamp = null;
  lastSyncedUserId = null;
  lastSyncedVersion = 0;
  pendingConflictState = null;
  const urlEl = document.getElementById('sbUrlInput');
  const keyEl = document.getElementById('sbAnonKeyInput');
  if (urlEl) urlEl.value = '';
  if (keyEl) keyEl.value = '';
  updateCloudSyncUI();
  showToast('Disconnected from Supabase (local storage preserved)');
}

async function initSupabaseSync() {
  const { url, anonKey } = getSupabaseConfig();
  if (!url || !anonKey || !window.supabase || !window.supabase.createClient) {
    updateCloudSyncUI();
    return;
  }

  try {
    supabaseClient = window.supabase.createClient(url, anonKey);
    const { data: sessionData, error } = await supabaseClient.auth.getSession();
    if (error) throw error;

    supabaseUser = sessionData?.session?.user || null;
    updateCloudSyncUI();

    if (supabaseUser) {
      await pullCloudStateToLocal('startup');
      subscribeToCloudRealtime();
    }
  } catch (err) {
    console.error('Supabase init error:', err);
    setSyncIndicatorState('error', err.message || 'Could not connect to Supabase');
  }
}

async function signUpSupabase() {
  if (!supabaseClient) {
    await saveSupabaseConfig();
    if (!supabaseClient) return;
  }
  const email = (document.getElementById('sbEmailInput')?.value || '').trim();
  const password = document.getElementById('sbPasswordInput')?.value || '';
  if (!email || password.length < 6) {
    showToast('Enter a valid email and password (min 6 chars)');
    return;
  }
  setSyncIndicatorState('syncing', 'Creating account...');
  const { data, error } = await supabaseClient.auth.signUp({ email, password });
  if (error) {
    setSyncIndicatorState('error', error.message);
    showToast(`Sign up failed: ${error.message}`);
    return;
  }
  if (data?.session?.user) {
    supabaseUser = data.session.user;
    updateCloudSyncUI();
    await pushLocalStateToCloud(false);
    subscribeToCloudRealtime();
    showToast('Account created & initial ledger synced to cloud!');
  } else {
    setSyncIndicatorState('auth_needed', 'Check your email to confirm sign-up, then click Sign In.');
    showToast('Confirmation email sent — verify then Sign In');
  }
}

async function signInSupabase() {
  if (!supabaseClient) {
    await saveSupabaseConfig();
    if (!supabaseClient) return;
  }
  const email = (document.getElementById('sbEmailInput')?.value || '').trim();
  const password = document.getElementById('sbPasswordInput')?.value || '';
  if (!email || !password) {
    showToast('Enter your email and password');
    return;
  }
  setSyncIndicatorState('syncing', 'Signing in...');
  const { data, error } = await supabaseClient.auth.signInWithPassword({ email, password });
  if (error) {
    setSyncIndicatorState('error', error.message);
    showToast(`Sign in failed: ${error.message}`);
    return;
  }
  supabaseUser = data.user;
  updateCloudSyncUI();
  await pullCloudStateToLocal('signin');
  subscribeToCloudRealtime();
}

async function signOutSupabase() {
  if (supabaseRealtimeChannel && supabaseClient) {
    await supabaseClient.removeChannel(supabaseRealtimeChannel);
    supabaseRealtimeChannel = null;
  }
  if (supabaseClient) {
    await supabaseClient.auth.signOut();
  }
  supabaseUser = null;
  pendingConflictState = null;
  updateCloudSyncUI();
  showToast('Signed out of cloud sync');
}

function buildSyncPayload() {
  return {
    app: 'VitiLedger',
    version: 33,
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
  if (!supabaseClient || !supabaseUser) return;
  if (typeof hasEncryptedLocalVault === 'function' && hasEncryptedLocalVault() && !(window.VitiCrypto && window.VitiCrypto.isUnlocked())) {
    setSyncIndicatorState('vault_locked', 'Unlock vault before syncing changes to cloud.');
    return;
  }
  if (pendingConflictState) {
    setSyncIndicatorState('conflict', 'Resolve conflict before pushing local edits.');
    return;
  }
  clearTimeout(cloudPushTimer);
  setSyncIndicatorState('syncing', 'Saving changes to cloud...');
  cloudPushTimer = setTimeout(() => {
    pushLocalStateToCloud(false);
  }, 450);
}

async function pushLocalStateToCloud(notify = false, forceOverwrite = false) {
  if (!supabaseClient || !supabaseUser) return;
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
    setSyncIndicatorState('syncing', 'Checking version & uploading ledger...');
    try {
      const { data: currentRemote, error: readErr } = await supabaseClient
        .from('vitiledger_state')
        .select('payload, updated_at')
        .eq('user_id', supabaseUser.id)
        .maybeSingle();

      if (readErr) {
        console.error('Cloud version check error:', readErr);
        setSyncIndicatorState('error', readErr.message);
        if (notify) showToast(`Cloud sync failed: ${readErr.message}`);
        return;
      }

      let remoteUnwrappedPayload = null;
      if (currentRemote && currentRemote.payload) {
        const unwrapped = await unwrapIncomingCloudPayload(currentRemote.payload);
        if (unwrapped.status === 'locked') {
          pendingLockedRemoteEnvelope = currentRemote.payload;
          setSyncIndicatorState('vault_locked', 'Cloud row is encrypted; unlock vault before syncing.');
          if (typeof openVaultModal === 'function') openVaultModal(true);
          return;
        }
        if (unwrapped.status === 'wrong_key') {
          if (!forceOverwrite) {
            setSyncIndicatorState('error', 'Cloud row encrypted with an older/different vault key. Click "Push Now" in Cloud Sync to overwrite.');
            if (notify) showToast('Cloud snapshot uses a different vault key — use Push Now to overwrite');
            return;
          }
          // When forceOverwrite is true (e.g., after re-keying or explicit push), allow overwriting the stale cloud envelope
          remoteUnwrappedPayload = null;
        }
        remoteUnwrappedPayload = unwrapped.payload;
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
            `Concurrent update detected (cloud version v${remoteVer || '?'} differs from last synced v${lastSyncedVersion}). Merge or choose which version to keep.`
          );
          return;
        }
      }

      const remoteBaseVer = Number(remoteUnwrappedPayload?.dataVersion || 0);
      const plainPayloadToPush = buildSyncPayload();
      const nextVersion = Math.max(Number(plainPayloadToPush.dataVersion) || 1, lastSyncedVersion + 1, remoteBaseVer + 1);
      plainPayloadToPush.dataVersion = nextVersion;
      dataVersion = nextVersion;

      // Encrypt outgoing payload if Zero-Knowledge Vault is active
      const wirePayload = await prepareOutgoingCloudPayload(plainPayloadToPush);

      const nowIso = new Date().toISOString();
      let writeError = null;

      if (currentRemote && currentRemote.updated_at && !forceOverwrite) {
        const { data: updatedRows, error: updErr } = await supabaseClient
          .from('vitiledger_state')
          .update({
            payload: wirePayload,
            updated_at: nowIso
          })
          .eq('user_id', supabaseUser.id)
          .eq('updated_at', currentRemote.updated_at)
          .select('updated_at');

        if (updErr) {
          writeError = updErr;
        } else if (!updatedRows || updatedRows.length === 0) {
          const { data: latestRow } = await supabaseClient
            .from('vitiledger_state')
            .select('payload, updated_at')
            .eq('user_id', supabaseUser.id)
            .maybeSingle();
          if (latestRow && latestRow.payload) {
            const latestUnwrapped = await unwrapIncomingCloudPayload(latestRow.payload);
            if (latestUnwrapped.status === 'ok' && latestUnwrapped.payload) {
              openSyncConflictModal(
                latestUnwrapped.payload,
                latestRow.updated_at,
                'Another device saved changes at the exact same moment. Merge both ledgers or choose which copy to keep.'
              );
            }
          }
          return;
        }
      } else {
        const { error: upsertErr } = await supabaseClient
          .from('vitiledger_state')
          .upsert({
            user_id: supabaseUser.id,
            payload: wirePayload,
            updated_at: nowIso
          }, { onConflict: 'user_id' });
        writeError = upsertErr;
      }

      if (writeError) {
        console.error('Cloud push error:', writeError);
        setSyncIndicatorState('error', writeError.message);
        if (notify) showToast(`Cloud push failed: ${writeError.message}`);
        return;
      }

      clearLocalDirtyFlag(nowIso, supabaseUser.id, nextVersion);
      setSyncIndicatorState('synced');
      if (notify) {
        const e2eTag = (window.VitiCrypto && window.VitiCrypto.isUnlocked()) ? ' [AES-256 Encrypted]' : '';
        showToast(`Device data pushed to cloud (v${nextVersion})${e2eTag}!`);
      }
    } finally {
      isSyncPushInFlight = false;
    }
  });

  return syncPushQueuePromise;
}

async function pullCloudStateToLocal(triggerSource = 'manual') {
  if (!supabaseClient || !supabaseUser) return;
  const notify = triggerSource === true || triggerSource === 'manual';
  const sourceLabel = typeof triggerSource === 'string' ? triggerSource : (triggerSource ? 'manual' : 'startup');

  setSyncIndicatorState('syncing', 'Checking cloud ledger...');
  const { data, error } = await supabaseClient
    .from('vitiledger_state')
    .select('payload, updated_at')
    .eq('user_id', supabaseUser.id)
    .maybeSingle();

  if (error) {
    console.error('Cloud pull error:', error);
    setSyncIndicatorState('error', error.message);
    if (notify) showToast(`Cloud fetch failed: ${error.message}`);
    return;
  }

  if (!data || !data.payload || Object.keys(data.payload).length === 0) {
    await pushLocalStateToCloud(false);
    if (notify || sourceLabel === 'signin') showToast('Initialized cloud ledger with current device data');
    return;
  }

  const remoteUpdated = data.updated_at || new Date().toISOString();
  await evaluateAndApplyRemoteState(data.payload, remoteUpdated, sourceLabel);
}

async function forceCloudSyncNow() {
  if (pendingConflictState) {
    openSyncConflictModal(pendingConflictState.remotePayload, pendingConflictState.remoteUpdatedAt, pendingConflictState.reason);
    return;
  }
  await pullCloudStateToLocal('manual');
}

function subscribeToCloudRealtime() {
  if (!supabaseClient || !supabaseUser) return;
  if (supabaseRealtimeChannel) {
    supabaseClient.removeChannel(supabaseRealtimeChannel);
  }

  supabaseRealtimeChannel = supabaseClient
    .channel(`vitiledger-sync-${supabaseUser.id}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'vitiledger_state',
        filter: `user_id=eq.${supabaseUser.id}`
      },
      async (change) => {
        const newRow = change.new;
        if (!newRow || !newRow.payload) return;
        if (isSyncPushInFlight) return;
        if (newRow.updated_at && newRow.updated_at === lastSyncedTimestamp) return;

        const remoteUpdated = newRow.updated_at || new Date().toISOString();
        await evaluateAndApplyRemoteState(newRow.payload, remoteUpdated, 'realtime');
      }
    )
    .subscribe((status) => {
      if (status === 'SUBSCRIBED' && !pendingConflictState) {
        setSyncIndicatorState('synced');
      }
    });
}
