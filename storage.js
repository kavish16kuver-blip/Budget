// ==========================================
// storage.js — Data persistence and backup
// ==========================================

// Configure PDF.js worker
if (window.pdfjsLib) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
}

// --- INITIAL DATA & STATE ---
const DEFAULT_CATEGORIES = [
  'Groceries & Market',
  'Dining & Takeaway',
  'Transport & Fuel',
  'Utilities & Telecom',
  'Housing & Rent',
  'Health & Pharmacy',
  'Shopping & Apparel',
  'Investments & UTOF',
  'Transfers & P2P',
  'Salary & Income'
];

let CATEGORIES = JSON.parse(localStorage.getItem('vl_categories')) || [...DEFAULT_CATEGORIES];

const DEFAULT_BUDGETS = {
  'Groceries & Market': 550,
  'Dining & Takeaway': 220,
  'Transport & Fuel': 260,
  'Utilities & Telecom': 240,
  'Housing & Rent': 850,
  'Health & Pharmacy': 120,
  'Shopping & Apparel': 200
};

// --- REAL-CLOCK DATE HELPERS (LOCAL TIMEZONE SAFE) ---
function getTodayISO(offsetDays = 0) {
  const d = new Date();
  if (offsetDays !== 0) d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getCurrentMonthISO(offsetMonths = 0) {
  const d = new Date();
  d.setDate(1);
  if (offsetMonths !== 0) d.setMonth(d.getMonth() + offsetMonths);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function getMonthDayISO(offsetMonths = 0, dayOfMonth = 1) {
  const d = new Date();
  d.setDate(1);
  if (offsetMonths !== 0) d.setMonth(d.getMonth() + offsetMonths);
  const maxDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  const clampedDay = Math.min(dayOfMonth, maxDay);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}-${String(clampedDay).padStart(2, '0')}`;
}

function formatMonthLabel(ym, style = 'short') {
  if (!ym || ym === 'ALL') return 'All Time';
  const [y, m] = ym.split('-').map(Number);
  if (!y || !m) return ym;
  const d = new Date(y, m - 1, 1);
  return d.toLocaleDateString('en-US', { month: style, year: 'numeric' });
}

function buildDefaultSampleTransactions() {
  const curYm = getCurrentMonthISO(0);
  const prevYm = getCurrentMonthISO(-1);
  return [
    { id: 1, date: `${curYm}-01`, desc: 'Monthly Clinical Salary', category: 'Salary & Income', channel: 'BSP Card', amount: 3200.00, type: 'income' },
    { id: 2, date: `${curYm}-02`, desc: 'Apartment Rent — Nadi', category: 'Housing & Rent', channel: 'BSP Card', amount: 850.00, type: 'expense' },
    { id: 3, date: `${curYm}-04`, desc: 'NewWorld IGA Supermarket', category: 'Groceries & Market', channel: 'M-PAiSA', amount: 142.80, type: 'expense' },
    { id: 4, date: `${curYm}-06`, desc: 'TotalEnergies Fuel Nadi-Lautoka', category: 'Transport & Fuel', channel: 'BSP Card', amount: 68.00, type: 'expense' },
    { id: 5, date: `${curYm}-08`, desc: 'EFL Electricity Prepaid', category: 'Utilities & Telecom', channel: 'M-PAiSA', amount: 90.00, type: 'expense' },
    { id: 6, date: `${curYm}-10`, desc: 'Nadi Municipal Market Produce', category: 'Groceries & Market', channel: 'Cash', amount: 46.50, type: 'expense' },
    { id: 7, date: `${curYm}-12`, desc: 'Chicken & Chips + Drinks', category: 'Dining & Takeaway', channel: 'M-PAiSA', amount: 24.50, type: 'expense' },
    { id: 8, date: `${curYm}-15`, desc: 'Digicel Fiji Monthly Data Plan', category: 'Utilities & Telecom', channel: 'M-PAiSA', amount: 55.00, type: 'expense' },
    { id: 9, date: `${curYm}-18`, desc: 'Unit Trust of Fiji (UTOF) Top-Up', category: 'Investments & UTOF', channel: 'BSP Card', amount: 250.00, type: 'expense' },
    { id: 10, date: `${curYm}-21`, desc: 'Extra Supermarket Groceries', category: 'Groceries & Market', channel: 'BSP Card', amount: 118.40, type: 'expense' },
    { id: 11, date: `${prevYm}-01`, desc: 'Monthly Clinical Salary', category: 'Salary & Income', channel: 'BSP Card', amount: 3200.00, type: 'income' },
    { id: 12, date: `${prevYm}-05`, desc: 'Rent & Utilities Bundle', category: 'Housing & Rent', channel: 'BSP Card', amount: 980.00, type: 'expense' },
    { id: 13, date: `${prevYm}-14`, desc: 'MH Superfresh Groceries', category: 'Groceries & Market', channel: 'M-PAiSA', amount: 310.00, type: 'expense' },
    { id: 14, date: `${prevYm}-20`, desc: 'Fuel & Inter-branch Commute', category: 'Transport & Fuel', channel: 'BSP Card', amount: 195.00, type: 'expense' }
  ];
}

const SAMPLE_TRANSACTIONS = buildDefaultSampleTransactions();
const DEFAULT_ACCOUNTS = [
  { id: 1, name: 'BSP Main & Savings Account', type: 'asset', balance: 4850.00, linkedChannel: 'BSP Card' },
  { id: 2, name: 'M-PAiSA Wallet', type: 'asset', balance: 340.50, linkedChannel: 'M-PAiSA' },
  { id: 3, name: 'Unit Trust of Fiji (UTOF)', type: 'asset', balance: 6200.00 },
  { id: 4, name: 'IBKR / SPX Equities', type: 'asset', balance: 2150.00 },
  { id: 5, name: 'Personal / Vehicle Loan', type: 'liability', balance: 3200.00 }
];

const DEFAULT_RULES = [
  { keyword: 'totalenergies', category: 'Transport & Fuel' },
  { keyword: 'efl', category: 'Utilities & Telecom' },
  { keyword: 'madhu rima', category: 'Transfers & P2P' },
  { keyword: 'utof', category: 'Investments & UTOF' }
];

let transactions = JSON.parse(localStorage.getItem('vl_transactions')) || SAMPLE_TRANSACTIONS;
let budgets = JSON.parse(localStorage.getItem('vl_budgets')) || DEFAULT_BUDGETS;
let accounts = JSON.parse(localStorage.getItem('vl_accounts')) || DEFAULT_ACCOUNTS;
let categoryRules = JSON.parse(localStorage.getItem('vl_rules')) || DEFAULT_RULES;
let payCycleMode = localStorage.getItem('vl_paycycle') || 'monthly';
let splittingTxId = null;
let editingTxId = null;
let draftSplitLines = [];
let scannedItems = [];
let uploadedFilesQueue = []; // [{ name, kind: 'pdf'|'image', base64?, pdfText?, pageCount?, channelHint?, merchantHint? }]
let uploadedFileType = null; // 'batch' | 'sample_receipt' | 'sample_pdf'
let uploadedImageBase64 = null;
let extractedPdfText = '';
let categoryChartInstance = null;
let cashflowChartInstance = null;

let deletedTransactions = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem('vl_deleted_transactions') || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch (e) {
    return [];
  }
})();
let dataVersion = Number(localStorage.getItem('vl_data_version') || '1') || 1;

let activeTab = 'dashboard';
let privacyMasked = localStorage.getItem('vl_privacy_masked') === 'true';
let lastSaveFailed = false;

// --- ZERO-KNOWLEDGE VAULT SNAPSHOT & PLAINTEXT PURGE HELPERS ---
const VAULT_STORAGE_KEY = 'vl_encrypted_vault_v1';
const PLAINTEXT_STATE_KEYS = [
  'vl_categories',
  'vl_transactions',
  'vl_budgets',
  'vl_accounts',
  'vl_rules',
  'vl_deleted_transactions',
  'vl_last_synced_tx_baseline'
];

function getPlaintextStateSnapshot() {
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

function applyPlaintextStateSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return false;
  if (Array.isArray(snap.categories) && snap.categories.length > 0) {
    CATEGORIES = snap.categories.filter(c => typeof c === 'string' && c.trim());
  }
  if (Array.isArray(snap.transactions)) {
    transactions = snap.transactions;
  }
  if (snap.budgets && typeof snap.budgets === 'object' && !Array.isArray(snap.budgets)) {
    budgets = snap.budgets;
  }
  if (Array.isArray(snap.accounts)) {
    accounts = snap.accounts;
  }
  if (Array.isArray(snap.categoryRules)) {
    categoryRules = snap.categoryRules;
  }
  if (Array.isArray(snap.deletedTransactions)) {
    deletedTransactions = snap.deletedTransactions;
  }
  if (typeof snap.dataVersion === 'number' && snap.dataVersion > 0) {
    dataVersion = snap.dataVersion;
  }
  if (snap.payCycleMode === 'fortnightly' || snap.payCycleMode === 'monthly') {
    payCycleMode = snap.payCycleMode;
    localStorage.setItem('vl_paycycle', payCycleMode);
    const cycleEl = document.getElementById('payCycleMode');
    if (cycleEl) cycleEl.value = payCycleMode;
  }
  return true;
}

function purgePlaintextStorageKeys() {
  PLAINTEXT_STATE_KEYS.forEach(k => localStorage.removeItem(k));
  if (typeof lastSyncedBaselineTxMap !== 'undefined' && lastSyncedBaselineTxMap instanceof Map) {
    lastSyncedBaselineTxMap = new Map();
  }
}

function hasEncryptedLocalVault() {
  try {
    const raw = localStorage.getItem(VAULT_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    return Boolean(window.VitiCrypto && window.VitiCrypto.isEncryptedEnvelope(parsed));
  } catch (e) {
    return false;
  }
}

let pendingVaultPersistPromise = Promise.resolve();

function persistEncryptedVaultSnapshot() {
  if (!window.VitiCrypto || !window.VitiCrypto.isUnlocked()) return Promise.resolve(false);
  pendingVaultPersistPromise = pendingVaultPersistPromise
    .catch(() => {})
    .then(async () => {
      if (!window.VitiCrypto || !window.VitiCrypto.isUnlocked()) return false;
      const envelope = await window.VitiCrypto.encryptPayload(getPlaintextStateSnapshot());
      localStorage.setItem(VAULT_STORAGE_KEY, JSON.stringify(envelope));
      purgePlaintextStorageKeys();
      localStorage.setItem('vl_data_version', String(dataVersion));
      return true;
    });
  return pendingVaultPersistPromise;
}

function updateSaveStatusBanner(failed) {
  lastSaveFailed = Boolean(failed);
  const banner = document.getElementById('storageWarningBanner');
  if (!banner) return;
  if (lastSaveFailed) {
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

function saveState() {
  try {
    if (!isApplyingRemoteSync) {
      dataVersion = (Number(dataVersion) || 0) + 1;
    }
    const cutoffMs = Date.now() - (90 * 24 * 60 * 60 * 1000);
    if (Array.isArray(deletedTransactions)) {
      deletedTransactions = deletedTransactions.filter(d => {
        if (!d || (d.id === undefined && !d.compositeKey)) return false;
        const ms = Date.parse(d.deletedAt || '');
        return !Number.isFinite(ms) || ms >= cutoffMs;
      });
    }

    // Zero-Knowledge Vault Mode: encrypt locally with AES-256-GCM & purge plaintext keys
    if (window.VitiCrypto && window.VitiCrypto.isUnlocked()) {
      persistEncryptedVaultSnapshot()
        .then(() => {
          updateSaveStatusBanner(false);
          if (!isApplyingRemoteSync) {
            markLocalStateDirty();
            scheduleCloudPush();
          }
        })
        .catch(err => {
          console.error('Encrypted vault save failed:', err);
          updateSaveStatusBanner(true);
          showToast("Vault encryption save failed — export a backup immediately.");
        });
      return true;
    }

    // Standard Plaintext Local Mode (only when vault is not enabled)
    if (hasEncryptedLocalVault()) {
      // Guard against overwriting an existing locked vault with blank default arrays
      updateSaveStatusBanner(false);
      return false;
    }

    localStorage.setItem('vl_categories', JSON.stringify(CATEGORIES));
    localStorage.setItem('vl_transactions', JSON.stringify(transactions));
    localStorage.setItem('vl_budgets', JSON.stringify(budgets));
    localStorage.setItem('vl_accounts', JSON.stringify(accounts));
    localStorage.setItem('vl_rules', JSON.stringify(categoryRules));
    localStorage.setItem('vl_deleted_transactions', JSON.stringify(deletedTransactions));
    localStorage.setItem('vl_data_version', String(dataVersion));
    updateSaveStatusBanner(false);
    if (!isApplyingRemoteSync) {
      markLocalStateDirty();
      scheduleCloudPush();
    }
    return true;
  } catch (err) {
    console.error('Failed to save state to localStorage:', err);
    updateSaveStatusBanner(true);
    showToast("Couldn't save — storage may be full. Changes were not persisted.");
    return false;
  }
}


// --- DATA EXPORT ---
function exportCSV() {
  const headers = ['Date', 'Description', 'Category', 'Channel', 'Type', 'Amount_FJD'];
  const rows = transactions.map(t => [t.date, `"${t.desc.replace(/"/g, '""')}"`, `"${t.category}"`, t.channel, t.type, t.amount]);
  const csv = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
  downloadFile(csv, `VitiLedger_Expenses_${new Date().getFullYear()}.csv`, 'text/csv');
}

function exportData() {
  const payload = {
    app: 'VitiLedger',
    version: 34,
    dataVersion,
    exportedAt: new Date().toISOString(),
    payCycleMode,
    categories: CATEGORIES,
    transactions,
    budgets,
    accounts,
    categoryRules,
    deletedTransactions
  };
  const dateTag = getTodayISO();
  downloadFile(JSON.stringify(payload, null, 2), `VitiLedger_Backup_${dateTag}.json`, 'application/json');
  showToast('Full JSON backup downloaded');
}

function triggerRestoreBackup() {
  const input = document.getElementById('restoreBackupInput');
  if (input) {
    input.value = '';
    input.click();
  }
}

function handleRestoreBackupFile(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = function(e) {
    try {
      const parsed = JSON.parse(e.target.result);
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Invalid JSON structure');
      }

      const hasTx = Array.isArray(parsed.transactions);
      const hasBudgets = parsed.budgets && typeof parsed.budgets === 'object' && !Array.isArray(parsed.budgets);
      const hasAccounts = Array.isArray(parsed.accounts);
      const hasCategories = Array.isArray(parsed.categories);
      const hasRules = Array.isArray(parsed.categoryRules);

      if (!hasTx && !hasBudgets && !hasAccounts && !hasCategories && !hasRules) {
        showToast('Unrecognized backup file — no VitiLedger data found');
        return;
      }

      const txCount = hasTx ? parsed.transactions.length : transactions.length;
      const accCount = hasAccounts ? parsed.accounts.length : accounts.length;
      const exportedLabel = parsed.exportedAt ? ` (exported ${parsed.exportedAt.slice(0, 10)})` : '';
      const confirmed = confirm(
        `Restore backup from "${file.name}"${exportedLabel}?\n\n` +
        `This will replace current browser data with:\n` +
        `• ${txCount} transactions\n` +
        `• ${accCount} accounts\n` +
        `• ${hasCategories ? parsed.categories.length : CATEGORIES.length} categories & budgets`
      );
      if (!confirmed) return;

      if (hasCategories && parsed.categories.length > 0) {
        CATEGORIES = parsed.categories.filter(c => typeof c === 'string' && c.trim());
      }

      if (hasTx) {
        transactions = parsed.transactions.map((t, idx) => {
          const type = (t.type === 'income' || t.type === 'transfer') ? t.type : 'expense';
          const rec = {
            id: t.id || generateUniqueId('tx'),
            date: String(t.date || getTodayISO()),
            desc: String(t.desc || 'Restored Transaction'),
            category: String(t.category || CATEGORIES[0] || 'Shopping & Apparel'),
            channel: String(t.channel || 'BSP Card'),
            amount: Number(t.amount) || 0,
            type: type,
            updatedAt: typeof t.updatedAt === 'string' ? t.updatedAt : new Date().toISOString()
          };
          if (type === 'transfer' && typeof t.toChannel === 'string' && t.toChannel) {
            rec.toChannel = t.toChannel;
          }
          return rec;
        });
        transactions.forEach(t => {
          if (t.category && !CATEGORIES.includes(t.category)) {
            CATEGORIES.push(t.category);
          }
        });
      }

      if (hasBudgets) {
        budgets = {};
        Object.entries(parsed.budgets).forEach(([k, v]) => {
          const num = Number(v);
          if (k && !isNaN(num) && num >= 0) {
            budgets[k] = num;
            if (!CATEGORIES.includes(k)) CATEGORIES.push(k);
          }
        });
      }

      if (hasAccounts) {
        accounts = parsed.accounts.map((a, idx) => ({
          id: a.id || generateUniqueId('acc'),
          name: String(a.name || 'Account'),
          type: a.type === 'liability' ? 'liability' : 'asset',
          balance: Number(a.balance) || 0,
          linkedChannel: typeof a.linkedChannel === 'string' ? a.linkedChannel : ''
        }));
      }

      if (hasRules) {
        categoryRules = parsed.categoryRules
          .filter(r => r && r.keyword && r.category)
          .map(r => ({
            keyword: String(r.keyword).trim().toLowerCase(),
            category: String(r.category)
          }));
      }

      if (Array.isArray(parsed.deletedTransactions)) {
        deletedTransactions = parsed.deletedTransactions
          .filter(d => d && d.id !== undefined && d.id !== null)
          .map(d => ({
            id: d.id,
            deletedAt: d.deletedAt || new Date().toISOString(),
            compositeKey: d.compositeKey || null
          }));
      }
      if (typeof parsed.dataVersion === 'number' && parsed.dataVersion > 0) {
        dataVersion = parsed.dataVersion;
      }

      if (parsed.payCycleMode === 'fortnightly' || parsed.payCycleMode === 'monthly') {
        payCycleMode = parsed.payCycleMode;
        localStorage.setItem('vl_paycycle', payCycleMode);
        const cycleEl = document.getElementById('payCycleMode');
        if (cycleEl) cycleEl.value = payCycleMode;
      }

      const prevSnapshot = {
        CATEGORIES: [...CATEGORIES],
        transactions: [...transactions],
        budgets: { ...budgets },
        accounts: [...accounts],
        categoryRules: [...categoryRules],
        payCycleMode
      };
      if (!saveState()) {
        CATEGORIES = prevSnapshot.CATEGORIES;
        transactions = prevSnapshot.transactions;
        budgets = prevSnapshot.budgets;
        accounts = prevSnapshot.accounts;
        categoryRules = prevSnapshot.categoryRules;
        payCycleMode = prevSnapshot.payCycleMode;
        populateCategoryDropdowns();
        renderAll();
        return;
      }
      editingTxId = null;
      populateCategoryDropdowns();
      renderAll();
      showToast(`Restored ${transactions.length} transactions & all settings`);
    } catch (err) {
      console.error('Backup restore failed:', err);
      showToast('Failed to restore: invalid or corrupted JSON file');
    }
  };
  reader.readAsText(file);
}

function downloadFile(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
