// ==========================================
// supabase.js — Authentication and synchronisation
// ==========================================

// --- SUPABASE REALTIME CROSS-DEVICE SYNC ENGINE (WITH RECENCY & CONFLICT GUARD) ---
let supabaseClient = null;
let supabaseUser = null;
let supabaseRealtimeChannel = null;
let isApplyingRemoteSync = false;
let isSyncPushInFlight = false;
let cloudPushTimer = null;
let pendingConflictState = null; // { remotePayload, remoteUpdatedAt, reason }

let lastSyncedTimestamp = localStorage.getItem('vl_last_cloud_sync') || null;
let lastSyncedUserId = localStorage.getItem('vl_last_cloud_user_id') || null;
let localDirtySince = localStorage.getItem('vl_local_dirty_since') || null;
let localLastModifiedAt = localStorage.getItem('vl_local_modified_at') || null;
let lastSyncedBaselineTxMap = (() => {
  try {
    const raw = localStorage.getItem('vl_last_synced_tx_baseline');
    const arr = raw ? JSON.parse(raw) : [];
    return new Map(Array.isArray(arr) ? arr.map(t => [t.id, t]) : []);
  } catch (e) {
    return new Map();
  }
})();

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
    localStorage.setItem('vl_last_synced_tx_baseline', JSON.stringify(slim));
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

function clearLocalDirtyFlag(syncedIso, userId = null) {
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
  saveSyncedBaselineSnapshot(transactions);
}

function parseIsoMs(isoStr) {
  if (!isoStr) return 0;
  const ms = Date.parse(isoStr);
  return Number.isFinite(ms) ? ms : 0;
}

function hasSubstantialLocalData() {
  // Check actual non-empty content rather than mere key existence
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
    categoryRules: p.categoryRules || []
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
    error: 'bg-rose-500'
  };
  const shortLabelMap = {
    local: 'Local Only',
    auth_needed: 'Sign In Needed',
    syncing: 'Syncing...',
    synced: 'Synced Live',
    conflict: 'Conflict!',
    error: 'Sync Error'
  };
  const sidebarLabelMap = {
    local: 'Cloud Sync: Local',
    auth_needed: 'Cloud: Sign In',
    syncing: 'Cloud: Syncing...',
    synced: 'Cloud: Live Sync',
    conflict: 'Cloud: Conflict!',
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
    if (state === 'conflict') {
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
  await pushLocalStateToCloud(true);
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
  clearLocalDirtyFlag(remoteUpdatedAt, supabaseUser?.id);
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

  // Exact match on all fields — no conflict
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

  // Field-by-field merge:
  // - If we have a clean last-synced baseline snapshot, take any field changed on ONLY one side,
  //   and pick the newer side if both sides changed the exact same field.
  // - Without a baseline snapshot, if both sides differ on multiple fields (e.g., phone edited category
  //   while PC edited amount), preserve the newer side's edits while retaining non-conflicting secondary edits
  //   when timestamps indicate distinct edits, and record an explicit reconciliation notice.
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

  // Fallback when no prior baseline exists for this ID:
  // Pick newer version per timestamp, and if only 1 field differs, that newer edit wins cleanly.
  const mergedFallback = { ...newerTx };
  if (winnerTs > 0) mergedFallback.updatedAt = new Date(winnerTs).toISOString();
  return {
    tx: mergedFallback,
    kind: diffFields.length > 1 ? 'same_field_timestamp' : 'three_way_field_merge',
    diffFields,
    overwrittenFrom: olderTx
  };
}

function mergeLedgerPayloads(localP, remoteP, meta = {}) {
  const localFallbackMs = parseIsoMs(meta.localModifiedAt);
  const remoteFallbackMs = parseIsoMs(meta.remoteUpdatedAt);

  // 1. Categories: union preserving order
  const catSet = new Set([
    ...(Array.isArray(localP.categories) ? localP.categories : []),
    ...(Array.isArray(remoteP.categories) ? remoteP.categories : [])
  ]);

  // 2. Transactions: index remote transactions by ID for true field-level reconciliation
  const localTxs = Array.isArray(localP.transactions) ? localP.transactions : [];
  const remoteTxs = Array.isArray(remoteP.transactions) ? remoteP.transactions : [];

  const remoteById = new Map();
  remoteTxs.forEach(tx => {
    if (tx && typeof tx === 'object' && tx.id !== undefined && tx.id !== null) {
      remoteById.set(tx.id, tx);
    }
  });

  const mergedTxs = [];
  const consumedRemoteIds = new Set();
  const seenComposite = new Set();
  const stats = {
    fieldMergedCount: 0,
    sameFieldResolvedCount: 0
  };

  const makeCompositeKey = (tx) =>
    `${tx.date}|${Number(tx.amount || 0).toFixed(2)}|${tx.type || 'expense'}|${String(tx.desc || '').trim().toLowerCase()}`;

  // Process local transactions first, reconciling against any matching remote ID
  localTxs.forEach(lTx => {
    if (!lTx || typeof lTx !== 'object') return;
    const hasId = lTx.id !== undefined && lTx.id !== null;
    if (hasId && remoteById.has(lTx.id)) {
      const rTx = remoteById.get(lTx.id);
      consumedRemoteIds.add(lTx.id);
      const res = reconcileSameIdTransactions(lTx, rTx, localFallbackMs, remoteFallbackMs);
      if (res.kind === 'three_way_field_merge') stats.fieldMergedCount++;
      else if (res.kind === 'same_field_timestamp') stats.sameFieldResolvedCount++;

      seenComposite.add(makeCompositeKey(res.tx));
      mergedTxs.push(res.tx);
      if (res.tx.category) catSet.add(res.tx.category);
    } else {
      const compKey = makeCompositeKey(lTx);
      if (seenComposite.has(compKey)) return;
      seenComposite.add(compKey);
      mergedTxs.push({ ...lTx });
      if (lTx.category) catSet.add(lTx.category);
    }
  });

  // Add remaining remote-only transactions
  remoteTxs.forEach(rTx => {
    if (!rTx || typeof rTx !== 'object') return;
    const hasId = rTx.id !== undefined && rTx.id !== null;
    if (hasId && consumedRemoteIds.has(rTx.id)) return;
    const compKey = makeCompositeKey(rTx);
    if (seenComposite.has(compKey)) return;
    seenComposite.add(compKey);
    mergedTxs.push({ ...rTx });
    if (rTx.category) catSet.add(rTx.category);
  });

  mergedTxs.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));

  // 3. Budgets: start with remote, overlay local
  const mergedBudgets = {
    ...(remoteP.budgets && typeof remoteP.budgets === 'object' ? remoteP.budgets : {}),
    ...(localP.budgets && typeof localP.budgets === 'object' ? localP.budgets : {})
  };

  // 4. Accounts: match by lowercase name; keep local balance if present, add any cloud-only accounts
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

  // 5. Category rules: union by keyword (local rule wins on same keyword)
  const ruleMap = new Map();
  (Array.isArray(remoteP.categoryRules) ? remoteP.categoryRules : []).forEach(r => {
    if (r && r.keyword && r.category) ruleMap.set(String(r.keyword).trim().toLowerCase(), { keyword: String(r.keyword).trim().toLowerCase(), category: r.category });
  });
  (Array.isArray(localP.categoryRules) ? localP.categoryRules : []).forEach(r => {
    if (r && r.keyword && r.category) ruleMap.set(String(r.keyword).trim().toLowerCase(), { keyword: String(r.keyword).trim().toLowerCase(), category: r.category });
  });

  return {
    payload: {
      app: 'VitiLedger',
      version: 32,
      payCycleMode: localP.payCycleMode || remoteP.payCycleMode || 'monthly',
      categories: Array.from(catSet),
      transactions: mergedTxs,
      budgets: mergedBudgets,
      accounts: mergedAccounts,
      categoryRules: Array.from(ruleMap.values())
    },
    stats
  };
}

// --- CORE RECENCY & CONFLICT EVALUATION ---
async function evaluateAndApplyRemoteState(remotePayload, remoteUpdatedAt, triggerSource = 'pull') {
  const localPayload = buildSyncPayload();
  const localFp = computePayloadFingerprint(localPayload);
  const remoteFp = computePayloadFingerprint(remotePayload);

  // Identical content — simply align sync metadata and clear dirty state
  if (localFp === remoteFp) {
    clearLocalDirtyFlag(remoteUpdatedAt, supabaseUser?.id);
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

  // Case A: First time linking this device/user to Supabase, and local storage already has user data
  if (!isSameUserPreviouslySynced && hasSubstantialLocalData()) {
    openSyncConflictModal(
      remotePayload,
      remoteUpdatedAt,
      'This device already has local ledger data, and your Supabase account also has an existing cloud snapshot. Choose whether to merge both, keep this device, or load the cloud copy.'
    );
    return;
  }

  // Case B: Both local has unsynced edits AND cloud has a newer copy than our last sync
  if (hasUnsyncedLocalEdits && remoteMs > lastSyncMs) {
    openSyncConflictModal(
      remotePayload,
      remoteUpdatedAt,
      'Both this device (unsynced local changes) and another device in Supabase were updated since your last sync.'
    );
    return;
  }

  // Case C: Local has unsynced edits, and the cloud copy is OLDER or equal to our last sync -> keep local & push it up
  if (hasUnsyncedLocalEdits && remoteMs <= lastSyncMs) {
    await pushLocalStateToCloud(triggerSource === 'manual');
    return;
  }

  // Case D: No unsynced local edits, check if cloud is actually newer than last sync / local modification
  const referenceLocalMs = Math.max(lastSyncMs, localModMs);
  if (referenceLocalMs > 0 && remoteMs > 0 && remoteMs < referenceLocalMs) {
    // Cloud row is older than what this device already synced/saved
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

  // Safe to auto-apply: no unsynced local edits and cloud is newer (or fresh blank device)
  applyCloudPayloadLocally(remotePayload);
  clearLocalDirtyFlag(remoteUpdatedAt, supabaseUser?.id);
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
  localStorage.removeItem('vl_last_synced_tx_baseline');
  lastSyncedBaselineTxMap = new Map();
  supabaseClient = null;
  supabaseUser = null;
  lastSyncedTimestamp = null;
  lastSyncedUserId = null;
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
    version: 31,
    payCycleMode,
    categories: CATEGORIES,
    transactions,
    budgets,
    accounts,
    categoryRules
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
  // Do not overwrite cloud automatically while a conflict is awaiting user choice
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

async function pushLocalStateToCloud(notify = false) {
  if (!supabaseClient || !supabaseUser) return;
  if (pendingConflictState) {
    openSyncConflictModal(pendingConflictState.remotePayload, pendingConflictState.remoteUpdatedAt, pendingConflictState.reason);
    return;
  }
  isSyncPushInFlight = true;
  setSyncIndicatorState('syncing', 'Uploading ledger to Supabase...');
  const nowIso = new Date().toISOString();
  try {
    const { error } = await supabaseClient
      .from('vitiledger_state')
      .upsert({
        user_id: supabaseUser.id,
        payload: buildSyncPayload(),
        updated_at: nowIso
      }, { onConflict: 'user_id' });

    if (error) {
      console.error('Cloud push error:', error);
      setSyncIndicatorState('error', error.message);
      if (notify) showToast(`Cloud push failed: ${error.message}`);
      return;
    }

    clearLocalDirtyFlag(nowIso, supabaseUser.id);
    setSyncIndicatorState('synced');
    if (notify) showToast('Device data pushed to cloud!');
  } finally {
    isSyncPushInFlight = false;
  }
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
        // Ignore echo of our own in-flight or just-completed push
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
