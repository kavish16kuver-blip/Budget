// ==========================================
// app.js — Application initialisation
// ==========================================

function applyPrivacyMaskUI() {
  document.body.classList.toggle('privacy-masked', privacyMasked);
  const icon = document.getElementById('privacyToggleIcon');
  const label = document.getElementById('privacyToggleLabel');
  const btn = document.getElementById('privacyToggleBtn');
  if (icon) icon.setAttribute('data-lucide', privacyMasked ? 'eye-off' : 'eye');
  if (label) label.textContent = privacyMasked ? 'Show Balances' : 'Hide Balances';
  if (btn) {
    btn.setAttribute('aria-pressed', String(privacyMasked));
    btn.className = privacyMasked
      ? 'flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 text-emerald-300 text-xs font-semibold px-2.5 py-2 rounded-lg transition'
      : 'flex items-center gap-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-medium px-2.5 py-2 rounded-lg transition';
  }
  lucide.createIcons();
}

function togglePrivacyMask() {
  privacyMasked = !privacyMasked;
  localStorage.setItem('vl_privacy_masked', String(privacyMasked));
  applyPrivacyMaskUI();
  showToast(privacyMasked ? 'Balances masked' : 'Balances visible');
}


// --- ZERO-KNOWLEDGE VAULT LIFECYCLE ---
function updateVaultBadgeUI() {
  const btn = document.getElementById('vaultLockBtn');
  const icon = document.getElementById('vaultLockIcon');
  const label = document.getElementById('vaultLockLabel');
  if (!btn || !icon || !label) return;

  const isUnlocked = Boolean(window.VitiCrypto && window.VitiCrypto.isUnlocked());
  const hasVault = typeof hasEncryptedLocalVault === 'function' && hasEncryptedLocalVault();

  if (isUnlocked) {
    btn.className = 'flex items-center gap-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 text-xs font-semibold px-2.5 py-2 rounded-lg transition';
    icon.setAttribute('data-lucide', 'shield-check');
    icon.className = 'w-3.5 h-3.5 text-emerald-600';
    label.textContent = 'Vault: Unlocked';
  } else if (hasVault) {
    btn.className = 'flex items-center gap-1.5 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 text-xs font-semibold px-2.5 py-2 rounded-lg transition';
    icon.setAttribute('data-lucide', 'lock');
    icon.className = 'w-3.5 h-3.5 text-amber-600';
    label.textContent = 'Vault: Locked';
  } else {
    btn.className = 'flex items-center gap-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-medium px-2.5 py-2 rounded-lg transition';
    icon.setAttribute('data-lucide', 'lock-open');
    icon.className = 'w-3.5 h-3.5 text-slate-500';
    label.textContent = 'Vault: Off';
  }
  if (window.lucide) lucide.createIcons();
}

let isUnlockingVault = false;

function openVaultModal(forceLockScreen = false) {
  const modal = document.getElementById('vaultModal');
  const statusBox = document.getElementById('vaultStatusBox');
  const lockNowBtn = document.getElementById('lockVaultNowBtn');
  const closeBtn = document.getElementById('closeVaultModalBtn');
  const submitBtn = document.getElementById('vaultSubmitBtn');
  const input = document.getElementById('vaultPasscodeInput');
  const resetLink = document.getElementById('resetVaultLink');
  const resetConfirmBox = document.getElementById('resetVaultConfirmBox');
  if (!modal) return;

  const isUnlocked = Boolean(window.VitiCrypto && window.VitiCrypto.isUnlocked());
  if (isUnlockingVault && isUnlocked) return;
  const hasVault = typeof hasEncryptedLocalVault === 'function' && hasEncryptedLocalVault();

  if (input) input.value = '';
  // Always collapse any in-progress reset confirmation when the modal (re)opens.
  resetConfirmBox?.classList.add('hidden');

  if (isUnlocked && !forceLockScreen) {
    statusBox.innerHTML = '<strong class="text-emerald-700">Vault Active &amp; Unlocked:</strong> Local storage and Supabase cloud payloads are end-to-end encrypted with AES-256-GCM. Plaintext keys are purged.';
    lockNowBtn?.classList.remove('hidden');
    closeBtn?.classList.remove('hidden');
    resetLink?.classList.add('hidden');
    if (submitBtn) submitBtn.textContent = 'Change / Re-Key Passcode';
  } else if (hasVault || forceLockScreen) {
    statusBox.innerHTML = '<strong class="text-amber-700">Encrypted Vault Locked:</strong> Enter your vault passcode to decrypt your FJD ledger in memory.';
    lockNowBtn?.classList.add('hidden');
    closeBtn?.classList.add('hidden');
    // Only a genuine LOCAL vault can be reset from here — a device that's merely
    // showing the lock screen because of a pending remote envelope (hasVault
    // false) has nothing local to erase.
    if (hasVault) { resetLink?.classList.remove('hidden'); } else { resetLink?.classList.add('hidden'); }
    if (submitBtn) submitBtn.textContent = 'Unlock Vault';
  } else {
    statusBox.innerHTML = '<strong>Zero-Knowledge Encryption Off:</strong> Set a passcode to encrypt your ledger locally (<code>vl_encrypted_vault_v1</code>) and end-to-end in Supabase before upload.';
    lockNowBtn?.classList.add('hidden');
    closeBtn?.classList.remove('hidden');
    resetLink?.classList.add('hidden');
    if (submitBtn) submitBtn.textContent = 'Enable Encrypted Vault';
  }

  refreshBiometricUI();
  modal.classList.remove('hidden');
  if (window.lucide) lucide.createIcons();
  if (typeof activateModalFocusTrap === 'function') activateModalFocusTrap('vaultModal');
  setTimeout(() => input?.focus(), 40);
}

function showResetVaultConfirm() {
  document.getElementById('resetVaultLink')?.classList.add('hidden');
  document.getElementById('resetVaultConfirmBox')?.classList.remove('hidden');
}

function cancelResetVaultConfirm() {
  document.getElementById('resetVaultConfirmBox')?.classList.add('hidden');
  document.getElementById('resetVaultLink')?.classList.remove('hidden');
}

function confirmResetVault() {
  // Irrecoverable by design: there is no key escrow, so this is the only way
  // back in once a passcode is lost. Wipes the LOCAL encrypted vault only —
  // see the confirmation copy for the Supabase caveat.
  localStorage.removeItem(VAULT_STORAGE_KEY);
  if (window.VitiCrypto) window.VitiCrypto.lock();
  if (typeof pendingLockedRemoteEnvelope !== 'undefined') pendingLockedRemoteEnvelope = null;
  transactions = [];
  accounts = [];
  budgets = {};
  categoryRules = [];
  deletedTransactions = [];
  if (typeof renderAll === 'function') renderAll();
  updateVaultBadgeUI();
  showToast('Local encrypted vault erased — set a new passcode whenever you like');
  openVaultModal(false);
}

function closeVaultModal() {
  const hasVault = typeof hasEncryptedLocalVault === 'function' && hasEncryptedLocalVault();
  const hasRemoteLocked = typeof pendingLockedRemoteEnvelope !== 'undefined' && Boolean(pendingLockedRemoteEnvelope);
  const isUnlocked = Boolean(window.VitiCrypto && window.VitiCrypto.isUnlocked());
  if ((hasVault || hasRemoteLocked) && !isUnlocked) {
    showToast('Unlock your vault first to access encrypted data');
    return;
  }
  document.getElementById('vaultModal')?.classList.add('hidden');
  if (typeof restoreModalFocusIfNoneOpen === 'function') restoreModalFocusIfNoneOpen();
}

// Shared by the passcode form AND biometric unlock: given a passcode that's
// already known (typed, or decrypted via WebAuthn), finish unlocking an
// EXISTING local encrypted vault and refresh the UI.
async function completeLocalVaultUnlock(pass) {
  const raw = JSON.parse(localStorage.getItem(VAULT_STORAGE_KEY));
  await window.VitiCrypto.unlockWithPasscode(pass, raw.saltB64, raw.iterations);
  const decrypted = await window.VitiCrypto.decryptPayload(raw);
  applyPlaintextStateSnapshot(decrypted);
  purgePlaintextStorageKeys();
  if (typeof pendingLockedRemoteEnvelope !== 'undefined') pendingLockedRemoteEnvelope = null;
  document.getElementById('vaultModal')?.classList.add('hidden');
  if (typeof restoreModalFocusIfNoneOpen === 'function') restoreModalFocusIfNoneOpen();
  updateVaultBadgeUI();
  if (typeof populateCategoryDropdowns === 'function') populateCategoryDropdowns();
  if (typeof populateMonthFilterDropdown === 'function') populateMonthFilterDropdown();
  if (typeof renderAll === 'function') renderAll();
  showToast('Vault unlocked & ledger decrypted');
  if (typeof supabaseUser !== 'undefined' && supabaseUser && typeof pullCloudStateToLocal === 'function') {
    await pullCloudStateToLocal('startup');
  }
}

async function handleVaultPasscodeSubmit(event) {
  event.preventDefault();
  const pass = document.getElementById('vaultPasscodeInput')?.value || '';
  if (!pass || pass.length < 6) {
    showToast('Passcode must be at least 6 characters');
    return;
  }
  if (!window.VitiCrypto) {
    showToast('Crypto module still loading — try again in a second');
    return;
  }

  const hasVault = typeof hasEncryptedLocalVault === 'function' && hasEncryptedLocalVault();
  const wasAlreadyUnlocked = window.VitiCrypto.isUnlocked();
  const remoteEnvelope = (typeof pendingLockedRemoteEnvelope !== 'undefined') ? pendingLockedRemoteEnvelope : null;

  isUnlockingVault = true;
  try {
    if (hasVault && !wasAlreadyUnlocked) {
      // Unlock existing encrypted local vault
      await completeLocalVaultUnlock(pass);
    } else if (!hasVault && !wasAlreadyUnlocked && remoteEnvelope) {
      // First unlock on THIS device, adopting the remote envelope's salt/iterations
      await window.VitiCrypto.unlockWithPasscode(pass, remoteEnvelope.saltB64, remoteEnvelope.iterations);
      const decrypted = await window.VitiCrypto.decryptPayload(remoteEnvelope);
      applyPlaintextStateSnapshot(decrypted);
      await persistEncryptedVaultSnapshot();
      purgePlaintextStorageKeys();
      if (typeof pendingLockedRemoteEnvelope !== 'undefined') pendingLockedRemoteEnvelope = null;
      document.getElementById('vaultModal')?.classList.add('hidden');
      if (typeof restoreModalFocusIfNoneOpen === 'function') restoreModalFocusIfNoneOpen();
      updateVaultBadgeUI();
      if (typeof populateCategoryDropdowns === 'function') populateCategoryDropdowns();
      if (typeof populateMonthFilterDropdown === 'function') populateMonthFilterDropdown();
      if (typeof renderAll === 'function') renderAll();
      showToast('Vault unlocked with this device & synced from the cloud');
      if (typeof supabaseUser !== 'undefined' && supabaseUser && typeof pullCloudStateToLocal === 'function') {
        await pullCloudStateToLocal('startup');
      }
    } else if (wasAlreadyUnlocked || (!hasVault && !remoteEnvelope)) {
      // Enable vault for the first time OR re-key an already unlocked vault
      await window.VitiCrypto.unlockWithPasscode(pass);
      await persistEncryptedVaultSnapshot();
      if (typeof pendingLockedRemoteEnvelope !== 'undefined') pendingLockedRemoteEnvelope = null;
      document.getElementById('vaultModal')?.classList.add('hidden');
      if (typeof restoreModalFocusIfNoneOpen === 'function') restoreModalFocusIfNoneOpen();
      updateVaultBadgeUI();
      showToast(wasAlreadyUnlocked ? 'Vault passcode updated & re-encrypted' : 'Zero-knowledge vault enabled — plaintext purged');
      if (typeof supabaseUser !== 'undefined' && supabaseUser && typeof pushLocalStateToCloud === 'function') {
        await pushLocalStateToCloud(true, true);
      }
    } else {
      throw new Error('Vault state could not be verified — try unlocking again.');
    }
  } catch (err) {
    if (!wasAlreadyUnlocked && window.VitiCrypto) {
      window.VitiCrypto.lock();
    }
    console.error('Vault unlock/enable error:', err);
    const isKeyMismatch = Boolean(
      err && (
        err.isKeyMismatch ||
        err.name === 'VaultKeyMismatchError' ||
        err.name === 'OperationError' ||
        /tag|cipher|decrypt/i.test(String(err.name || ''))
      )
    );
    if (isKeyMismatch) {
      showToast('Incorrect vault passcode');
    } else {
      showToast('Vault error (not a passcode mismatch): ' + (err && err.message ? err.message : String(err)));
    }
  } finally {
    isUnlockingVault = false;
  }
}

// --- FACE/FINGERPRINT (WEBAUTHN) UNLOCK — see biometric.js for the crypto ---
async function refreshBiometricUI() {
  const unlockBtn = document.getElementById('biometricUnlockBtn');
  const toggleRow = document.getElementById('biometricToggleRow');
  if (!unlockBtn && !toggleRow) return; // modal markup not present

  if (!window.VitiBiometric) {
    unlockBtn?.classList.add('hidden');
    toggleRow?.classList.add('hidden');
    return;
  }

  const toggleBtn = document.getElementById('biometricToggleBtn');
  const statusLabel = document.getElementById('biometricStatusLabel');
  const enrollBox = document.getElementById('biometricEnrollBox');
  const isUnlocked = Boolean(window.VitiCrypto && window.VitiCrypto.isUnlocked());
  const hasVault = typeof hasEncryptedLocalVault === 'function' && hasEncryptedLocalVault();
  const [platformOk, enrolled] = await Promise.all([
    window.VitiBiometric.isPlatformAuthenticatorAvailable(),
    window.VitiBiometric.hasBiometricUnlock()
  ]);

  // Lock screen: one-tap unlock button, only once biometrics are enrolled.
  if (unlockBtn) {
    unlockBtn.classList.toggle('hidden', !(hasVault && !isUnlocked && enrolled && platformOk));
  }

  // Unlocked view: offer to turn biometrics on/off, only where it could work.
  if (toggleRow) {
    const showToggle = isUnlocked && platformOk;
    toggleRow.classList.toggle('hidden', !showToggle);
    if (showToggle && toggleBtn && statusLabel) {
      toggleBtn.textContent = enrolled ? 'Turn Off' : 'Enable';
      statusLabel.textContent = enrolled ? 'Face/Fingerprint unlock is on for this device' : 'Face/Fingerprint unlock';
    }
    if (!showToggle || enrolled) enrollBox?.classList.add('hidden');
  }
  if (window.lucide) lucide.createIcons();
}

async function handleBiometricUnlockClick() {
  if (!window.VitiBiometric || isUnlockingVault) return;
  isUnlockingVault = true;
  try {
    const pass = await window.VitiBiometric.unlock();
    await completeLocalVaultUnlock(pass);
  } catch (err) {
    console.error('Biometric unlock error:', err);
    showToast(err && err.name === 'NotAllowedError' ? 'Biometric prompt cancelled' : (err && err.message) || 'Biometric unlock failed — use your passcode');
  } finally {
    isUnlockingVault = false;
  }
}

async function handleBiometricToggleClick() {
  if (!window.VitiBiometric) return;
  const enrolled = await window.VitiBiometric.hasBiometricUnlock();
  if (enrolled) {
    if (!confirm('Turn off Face/Fingerprint unlock on this device? You can re-enable it anytime with your passcode.')) return;
    await window.VitiBiometric.disable();
    await refreshBiometricUI();
    showToast('Biometric unlock turned off for this device');
  } else {
    document.getElementById('biometricEnrollBox')?.classList.remove('hidden');
    setTimeout(() => document.getElementById('biometricEnrollPasscodeInput')?.focus(), 30);
  }
}

async function handleEnableBiometricSubmit() {
  const input = document.getElementById('biometricEnrollPasscodeInput');
  const pass = (input?.value || '').trim();
  if (!pass) { showToast('Enter your vault passcode'); return; }
  if (!window.VitiBiometric || !window.VitiCrypto) { showToast('Still loading — try again in a second'); return; }

  let raw;
  try { raw = JSON.parse(localStorage.getItem(VAULT_STORAGE_KEY)); } catch (e) { raw = null; }
  if (!raw) { showToast('No local encrypted vault found on this device yet'); return; }

  try {
    // Confirm the re-typed passcode is actually correct BEFORE wrapping it —
    // verifyPasscode is read-only and never touches the live unlocked key,
    // so a typo here can't disturb the current session.
    const ok = await window.VitiCrypto.verifyPasscode(pass, raw);
    if (!ok) { showToast('Incorrect vault passcode'); return; }

    await window.VitiBiometric.enroll(pass);
    if (input) input.value = '';
    document.getElementById('biometricEnrollBox')?.classList.add('hidden');
    await refreshBiometricUI();
    showToast('Face/Fingerprint unlock enabled on this device');
  } catch (err) {
    console.error('Enable biometric unlock failed:', err);
    showToast((err && err.message) || 'Could not enable biometric unlock');
  }
}

function lockVaultNow() {
  if (window.VitiCrypto) {
    window.VitiCrypto.lock();
  }
  // Scrub in-memory ledger arrays while locked
  transactions = [];
  accounts = [];
  budgets = {};
  categoryRules = [];
  deletedTransactions = [];
  if (typeof renderAll === 'function') renderAll();
  updateVaultBadgeUI();
  openVaultModal(true);
  showToast('Vault locked & in-memory ledger scrubbed');
}

async function initVaultOnBoot() {
  updateVaultBadgeUI();
  if (typeof hasEncryptedLocalVault === 'function' && hasEncryptedLocalVault()) {
    // Scrub default sample data from memory until passcode is entered
    transactions = [];
    accounts = [];
    budgets = {};
    categoryRules = [];
    deletedTransactions = [];
    if (typeof renderAll === 'function') renderAll();
    openVaultModal(true);
    return false; // Locked — defer cloud pull until unlocked
  }
  return true; // Unlocked / not enabled — safe to proceed normally
}


// --- INITIALIZATION ---
window.addEventListener('DOMContentLoaded', async () => {
  lucide.createIcons();
  populateCategoryDropdowns();
  populateMonthFilterDropdown();
  document.getElementById('txDate').value = getTodayISO();
  const persistedKey = localStorage.getItem('vl_gemini_key');
  const savedKey = getStoredGeminiKey();
  const persistChk = document.getElementById('persistApiKeyCheckbox');
  if (persistChk) persistChk.checked = Boolean(persistedKey);
  if (savedKey) {
    document.getElementById('geminiApiKeyInput').value = savedKey;
    const advKeyEl = document.getElementById('advisorApiKeyInput');
    if (advKeyEl) advKeyEl.value = savedKey;
  }
  updateAdvisorEngineBadge();
  applyPrivacyMaskUI();
  const payCycleEl = document.getElementById('payCycleMode'); if (payCycleEl) payCycleEl.value = payCycleMode;
  renderAll();
  await initVaultOnBoot();
  initSupabaseSync();
});

function populateMonthFilterDropdown(preferredMonth = null) {
  const select = document.getElementById('monthFilter');
  if (!select) return;

  const currentSelected = preferredMonth || select.value;
  const monthSet = new Set();

  // Always include rolling last 12 months anchored to the real current clock
  for (let i = 0; i < 12; i++) {
    monthSet.add(getCurrentMonthISO(-i));
  }

  // Also include any historical or future YYYY-MM present in actual transactions
  transactions.forEach(t => {
    const ym = (t.date || '').slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(ym)) {
      monthSet.add(ym);
    }
  });

  const sortedMonths = Array.from(monthSet).sort((a, b) => b.localeCompare(a));
  const realCurrentMonth = getCurrentMonthISO(0);

  select.innerHTML = sortedMonths.map(ym => {
    const label = formatMonthLabel(ym, 'short');
    return `<option value="${ym}">${ym === realCurrentMonth ? `${label} (Current)` : label}</option>`;
  }).join('') + '<option value="ALL">All Time</option>';

  if (currentSelected && (currentSelected === 'ALL' || monthSet.has(currentSelected))) {
    select.value = currentSelected;
  } else {
    select.value = realCurrentMonth;
  }
  updateHeaderMonthSubtitle();
}

const TAB_META = {
  dashboard: { title: 'Executive Dashboard', subtitle: 'Cash Flow & Budget Health', periodAware: true },
  transactions: { title: 'Transactions Ledger', subtitle: 'Search, Edit & Split Entries', periodAware: true },
  budgets: { title: 'Category Budgets', subtitle: 'Monthly FJD Spending Limits', periodAware: true },
  networth: { title: 'Net Worth & UTOF Portfolio', subtitle: 'Assets, Investments & Debt Payoff', periodAware: false },
  rules: { title: 'Auto-Categorization Rules', subtitle: 'Merchant Keyword Memory', periodAware: false },
  advisor: { title: 'VitiAI Financial Advisor', subtitle: 'AI & Local Cash Flow Diagnostics', periodAware: true }
};

function updateHeaderMonthSubtitle() {
  const titleEl = document.getElementById('page-title');
  const labelEl = document.getElementById('current-month-label');
  const select = document.getElementById('monthFilter');
  const meta = TAB_META[activeTab] || TAB_META.dashboard;
  if (titleEl) titleEl.textContent = meta.title;
  if (!labelEl) return;
  if (!meta.periodAware || !select) {
    labelEl.textContent = meta.subtitle;
    return;
  }
  const val = select.value;
  const periodText = val === 'ALL' ? 'All Time Ledger' : formatMonthLabel(val, 'long');
  labelEl.textContent = `${periodText} • ${meta.subtitle}`;
}

function handleMonthFilterChange() {
  updateHeaderMonthSubtitle();
  renderAll();
}


function showToast(msg) {
  const toast = document.getElementById('toast');
  document.getElementById('toastMsg').textContent = msg;
  toast.classList.remove('hidden');
  setTimeout(() => toast.classList.add('hidden'), 3200);
}

function populateCategoryDropdowns(selectedTxCategory = null) {
  const filterCat = document.getElementById('filterCategory');
  const txCat = document.getElementById('txCategory');
  const ruleCat = document.getElementById('newRuleCategory');

  const prevFilter = filterCat ? filterCat.value : 'ALL';
  const prevTx = selectedTxCategory || (txCat && txCat.value !== '__ADD_CUSTOM__' ? txCat.value : '');
  const prevRule = ruleCat ? ruleCat.value : '';

  if (filterCat) {
    filterCat.innerHTML = '<option value="ALL">All Categories</option>' +
      CATEGORIES.map(c => `<option value="${escapeHtmlText(c)}">${escapeHtmlText(c)}</option>`).join('');
    filterCat.value = CATEGORIES.includes(prevFilter) ? prevFilter : 'ALL';
  }

  if (txCat) {
    txCat.innerHTML = CATEGORIES.map(c => `<option value="${escapeHtmlText(c)}">${escapeHtmlText(c)}</option>`).join('') +
      '<option value="__ADD_CUSTOM__">+ Add Custom Category...</option>';
    if (prevTx && CATEGORIES.includes(prevTx)) {
      txCat.value = prevTx;
    }
  }

  if (ruleCat) {
    ruleCat.innerHTML = CATEGORIES.map(c => `<option value="${escapeHtmlText(c)}">${escapeHtmlText(c)}</option>`).join('');
    if (prevRule && CATEGORIES.includes(prevRule)) {
      ruleCat.value = prevRule;
    }
  }
}

function toggleCustomCategoryBox(show) {
  const box = document.getElementById('customCategoryBox');
  const txCat = document.getElementById('txCategory');
  if (!box) return;
  if (show) {
    box.classList.remove('hidden');
    const input = document.getElementById('newCustomCatName');
    if (input) {
      input.value = '';
      setTimeout(() => input.focus(), 30);
    }
  } else {
    box.classList.add('hidden');
    if (txCat && txCat.value === '__ADD_CUSTOM__') {
      txCat.value = CATEGORIES[0] || '';
    }
  }
}

function handleTxCategorySelectChange(selectEl) {
  if (selectEl.value === '__ADD_CUSTOM__') {
    toggleCustomCategoryBox(true);
  }
}

function saveCustomCategoryFromModal() {
  const nameInput = document.getElementById('newCustomCatName');
  const budgetInput = document.getElementById('newCustomCatBudget');
  const rawName = (nameInput?.value || '').trim();
  const budgetVal = parseFloat(budgetInput?.value);

  if (!rawName) {
    showToast('Enter a category name first');
    nameInput?.focus();
    return;
  }

  const existing = CATEGORIES.find(c => c.toLowerCase() === rawName.toLowerCase());
  const finalName = existing || rawName;
  const prevCategories = [...CATEGORIES];
  const prevBudgets = { ...budgets };

  if (!existing) {
    CATEGORIES.push(finalName);
  }

  if (!isNaN(budgetVal) && budgetVal > 0) {
    budgets[finalName] = Number(budgetVal.toFixed(2));
  } else if (document.getElementById('txType')?.value === 'expense' && budgets[finalName] === undefined) {
    budgets[finalName] = 150;
  }

  if (!saveState()) {
    CATEGORIES = prevCategories;
    budgets = prevBudgets;
    renderAll();
    return;
  }
  populateCategoryDropdowns(finalName);
  toggleCustomCategoryBox(false);
  if (scannedItems && scannedItems.length > 0) {
    renderScannedItems();
  }
  renderAll();
  showToast(existing ? `Selected "${finalName}"` : `Added category "${finalName}" everywhere`);
}

function switchTab(tabName) {
  activeTab = tabName;
  document.querySelectorAll('main > section').forEach(sec => sec.classList.add('hidden'));
  document.getElementById(`tab-${tabName}`).classList.remove('hidden');
  document.querySelectorAll('.nav-btn').forEach(btn => {
    btn.classList.remove('bg-emerald-600', 'text-white');
    btn.classList.add('text-slate-300');
  });
  const activeNav = document.getElementById(`nav-${tabName}`);
  if (activeNav) {
    activeNav.classList.add('bg-emerald-600', 'text-white');
    activeNav.classList.remove('text-slate-300');
  }
  updateHeaderMonthSubtitle();
  if (tabName === 'advisor') runFinancialAudit();
}

function toggleMobileMenu() {
  const menu = document.getElementById('mobileMenu');
  menu.classList.toggle('hidden');
  const btn = document.getElementById('mobileMenuBtn');
  if (btn) btn.setAttribute('aria-expanded', String(!menu.classList.contains('hidden')));
}


// --- MANUAL TRANSACTION MODAL ---

let lastFocusedBeforeModal = null;
const MODAL_IDS = ['vaultModal', 'syncConflictModal', 'splitTxModal', 'scannerModal', 'addTxModal', 'cloudSyncModal'];

function getFocusableInModal(modalEl) {
  if (!modalEl) return [];
  return Array.from(modalEl.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  )).filter(el => el.offsetParent !== null || el.tagName === 'INPUT' && el.type === 'file');
}

function activateModalFocusTrap(modalId) {
  if (!lastFocusedBeforeModal && document.activeElement) {
    lastFocusedBeforeModal = document.activeElement;
  }
  const modalEl = document.getElementById(modalId);
  const focusables = getFocusableInModal(modalEl).filter(el => el.type !== 'file');
  if (focusables.length > 0) {
    setTimeout(() => focusables[0].focus(), 20);
  }
}

function restoreModalFocusIfNoneOpen() {
  const anyOpen = MODAL_IDS.some(id => {
    const el = document.getElementById(id);
    return el && !el.classList.contains('hidden');
  });
  if (!anyOpen && lastFocusedBeforeModal) {
    const target = lastFocusedBeforeModal;
    lastFocusedBeforeModal = null;
    if (typeof target.focus === 'function') {
      setTimeout(() => target.focus(), 20);
    }
  }
}

document.addEventListener('keydown', (e) => {
  const openModalId = MODAL_IDS.find(id => {
    const el = document.getElementById(id);
    return el && !el.classList.contains('hidden');
  });
  if (!openModalId) return;

  if (e.key === 'Escape') {
    e.preventDefault();
    if (openModalId === 'vaultModal') closeVaultModal();
    else if (openModalId === 'splitTxModal') closeSplitModal();
    else if (openModalId === 'scannerModal') closeScannerModal();
    else if (openModalId === 'addTxModal') closeAddTxModal();
    else if (openModalId === 'cloudSyncModal') closeCloudSyncModal();
    else if (openModalId === 'syncConflictModal') deferSyncConflict();
    return;
  }

  if (e.key === 'Tab') {
    const modalEl = document.getElementById(openModalId);
    const focusables = getFocusableInModal(modalEl).filter(el => el.type !== 'file');
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
});


// --- PAY CYCLE ---
function handlePayCycleChange() {
  const el = document.getElementById('payCycleMode'); if (el) payCycleMode = el.value;
  localStorage.setItem('vl_paycycle', payCycleMode);
  if (!isApplyingRemoteSync) {
    markLocalStateDirty();
    scheduleCloudPush();
  }
  renderAll();
}
