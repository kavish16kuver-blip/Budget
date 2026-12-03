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


// --- INITIALIZATION ---
window.addEventListener('DOMContentLoaded', () => {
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
const MODAL_IDS = ['syncConflictModal', 'splitTxModal', 'scannerModal', 'addTxModal', 'cloudSyncModal'];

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
    if (openModalId === 'splitTxModal') closeSplitModal();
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
