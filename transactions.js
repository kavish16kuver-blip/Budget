// ==========================================
// transactions.js — Ledger management
// ==========================================

// --- FULL LEDGER TABLE ---
const CHANNELS = ['M-PAiSA', 'BSP Card', 'ANZ', 'Westpac', 'MyCash', 'Cash'];

function startInlineEdit(id) {
  editingTxId = String(id);
  renderTransactionsTable();
}

function cancelInlineEdit() {
  editingTxId = null;
  renderTransactionsTable();
}

function saveInlineEdit(id) {
  const txIndex = transactions.findIndex(t => String(t.id) === String(id));
  if (txIndex === -1) return;

  const dateVal = document.getElementById(`edit-date-${encodeURIComponent(String(id))}`)?.value;
  const descVal = document.getElementById(`edit-desc-${encodeURIComponent(String(id))}`)?.value.trim();
  const catVal = document.getElementById(`edit-cat-${encodeURIComponent(String(id))}`)?.value;
  const chanVal = document.getElementById(`edit-chan-${encodeURIComponent(String(id))}`)?.value;
  const amtVal = parseFloat(document.getElementById(`edit-amt-${encodeURIComponent(String(id))}`)?.value);
  const isTransfer = transactions[txIndex].type === 'transfer';
  const toChanVal = isTransfer
    ? (document.getElementById(`edit-tochan-${encodeURIComponent(String(id))}`)?.value || transactions[txIndex].toChannel)
    : undefined;

  if (!dateVal) {
    showToast('Please enter a valid date');
    return;
  }
  if (!descVal) {
    showToast('Description cannot be empty');
    return;
  }
  if (isNaN(amtVal) || amtVal <= 0) {
    showToast('Amount must be greater than 0');
    return;
  }
  if (isTransfer && toChanVal === (chanVal || transactions[txIndex].channel)) {
    showToast('A transfer needs two different accounts');
    return;
  }

  const prevTx = { ...transactions[txIndex] };
  const prevAccounts = accounts.map(a => ({ ...a }));
  deletedTransactions = deletedTransactions.filter(d => d && String(d.id) !== String(id));
  const updatedTx = {
    ...transactions[txIndex],
    date: dateVal,
    desc: descVal,
    category: catVal || transactions[txIndex].category,
    channel: chanVal || transactions[txIndex].channel,
    amount: Number(amtVal.toFixed(2)),
    updatedAt: new Date().toISOString()
  };
  if (isTransfer) updatedTx.toChannel = toChanVal;
  // Back out the old amount/channel's effect, then apply the new one —
  // handles a changed amount AND a changed channel (e.g. M-PAiSA -> BSP
  // Card) in one pass without double-counting either account. For a
  // transfer this reverses/reapplies BOTH linked accounts at once.
  applyAccountBalanceForTransaction(prevTx, true);
  applyAccountBalanceForTransaction(updatedTx);
  transactions[txIndex] = updatedTx;

  if (!saveState()) {
    transactions[txIndex] = prevTx;
    accounts = prevAccounts;
    renderTransactionsTable();
    return;
  }
  editingTxId = null;
  renderAll();
  showToast('Transaction updated');
}

function handleInlineEditKeydown(event, id) {
  if (event.key === 'Enter') {
    event.preventDefault();
    saveInlineEdit(id);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    cancelInlineEdit();
  }
}

function renderTransactionsTable() {
  const search = document.getElementById('searchInput').value.toLowerCase();
  const cat = document.getElementById('filterCategory').value;
  const chan = document.getElementById('filterChannel').value;

  let list = [...getFilteredTransactions()].sort((a, b) => b.date.localeCompare(a.date));
  if (search) list = list.filter(t => t.desc.toLowerCase().includes(search) || t.category.toLowerCase().includes(search));
  if (cat !== 'ALL') list = list.filter(t => t.category === cat);
  if (chan !== 'ALL') list = list.filter(t => t.channel === chan);

  const tbody = document.getElementById('full-tx-body');
  tbody.innerHTML = list.map(t => {
    if (String(editingTxId) === String(t.id)) {
      const safeDesc = escapeHtmlText(t.desc);
      const channelOptions = CHANNELS.includes(t.channel) ? CHANNELS : [t.channel, ...CHANNELS];
      return `
        <tr class="bg-emerald-50/60 transition" onkeydown="handleInlineEditKeydown(event, ${escapeHtmlText(JSON.stringify(String(t.id)))})">
          <td class="px-3 py-2.5 whitespace-nowrap">
            <input id="edit-date-${encodeURIComponent(String(t.id))}" type="date" value="${t.date}" class="px-2 py-1 text-xs border border-emerald-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500">
          </td>
          <td class="px-3 py-2.5">
            <input id="edit-desc-${encodeURIComponent(String(t.id))}" type="text" value="${safeDesc}" class="w-full min-w-[160px] px-2.5 py-1 text-xs border border-emerald-300 rounded-lg bg-white font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500">
          </td>
          <td class="px-3 py-2.5">
            <select id="edit-cat-${encodeURIComponent(String(t.id))}" class="px-2 py-1 text-xs border border-emerald-300 rounded-lg bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-emerald-500">
              ${CATEGORIES.map(c => `<option value="${escapeHtmlText(c)}" ${c === t.category ? 'selected' : ''}>${escapeHtmlText(c)}</option>`).join('')}
            </select>
          </td>
          <td class="px-3 py-2.5 space-y-1">
            <select id="edit-chan-${encodeURIComponent(String(t.id))}" class="w-full px-2 py-1 text-xs border border-emerald-300 rounded-lg bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-emerald-500">
              ${channelOptions.map(ch => `<option value="${escapeHtmlText(ch)}" ${ch === t.channel ? 'selected' : ''}>${escapeHtmlText(ch)}</option>`).join('')}
            </select>
            ${t.type === 'transfer' ? `
            <select id="edit-tochan-${encodeURIComponent(String(t.id))}" class="w-full px-2 py-1 text-xs border border-emerald-300 rounded-lg bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-emerald-500">
              ${(CHANNELS.includes(t.toChannel) ? CHANNELS : [t.toChannel, ...CHANNELS].filter(Boolean)).map(ch => `<option value="${escapeHtmlText(ch)}" ${ch === t.toChannel ? 'selected' : ''}>→ ${escapeHtmlText(ch)}</option>`).join('')}
            </select>` : ''}
          </td>
          <td class="px-3 py-2.5 text-right whitespace-nowrap">
            <input id="edit-amt-${encodeURIComponent(String(t.id))}" type="number" step="0.01" min="0.01" value="${Number(t.amount).toFixed(2)}" class="w-24 px-2 py-1 text-xs border border-emerald-300 rounded-lg bg-white text-right font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500">
          </td>
          <td class="px-3 py-2.5 text-center whitespace-nowrap space-x-1.5">
            <button onclick="saveInlineEdit(${escapeHtmlText(JSON.stringify(String(t.id)))})" class="px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold transition inline-flex items-center gap-1" title="Save (Enter)">
              <i data-lucide="check" class="w-3.5 h-3.5"></i> Save
            </button>
            <button type="button" onclick="cancelInlineEdit()" aria-label="Cancel editing ${safeDesc}" class="px-2 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 text-slate-600 text-[11px] font-medium transition inline-flex items-center gap-1" title="Cancel (Esc)">
              <i data-lucide="x" class="w-3.5 h-3.5"></i>
            </button>
          </td>
        </tr>
      `;
    }

    return `
      <tr class="hover:bg-slate-50 transition">
        <td class="px-4 py-3 text-slate-500 whitespace-nowrap">${escapeHtmlText(t.date)}</td>
        <td class="px-4 py-3 font-medium text-slate-900">${escapeHtmlText(t.desc)}</td>
        <td class="px-4 py-3"><span class="px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-700 text-[11px]">${escapeHtmlText(t.category)}</span></td>
        <td class="px-4 py-3 text-slate-600">${t.type === 'transfer' ? `${escapeHtmlText(t.channel)} → ${escapeHtmlText(t.toChannel || '?')}` : escapeHtmlText(t.channel)}</td>
        <td class="px-4 py-3 text-right font-bold sensitive-val ${t.type === 'income' ? 'text-emerald-600' : t.type === 'transfer' ? 'text-sky-600' : 'text-slate-900'}">
          ${t.type === 'income' ? '+' : t.type === 'transfer' ? '⇄' : '-'}${formatFJD(t.amount)}
        </td>
        <td class="px-4 py-3 text-center whitespace-nowrap space-x-2">
          <button type="button" onclick="startInlineEdit(${escapeHtmlText(JSON.stringify(String(t.id)))})" aria-label="Edit transaction ${escapeHtmlText(t.desc)}" class="text-slate-400 hover:text-sky-600 transition" title="Edit Inline">
            <i data-lucide="pencil" class="w-4 h-4 inline"></i>
          </button>
          <button type="button" onclick="openSplitModal(${escapeHtmlText(JSON.stringify(String(t.id)))})" aria-label="Split transaction ${escapeHtmlText(t.desc)}" class="text-slate-400 hover:text-emerald-600 transition" title="Split Transaction">
            <i data-lucide="git-branch" class="w-4 h-4 inline"></i>
          </button>
          <button type="button" onclick="deleteTransaction(${escapeHtmlText(JSON.stringify(String(t.id)))})" aria-label="Delete transaction ${escapeHtmlText(t.desc)}" class="text-slate-400 hover:text-rose-600 transition" title="Delete">
            <i data-lucide="trash-2" class="w-4 h-4 inline"></i>
          </button>
        </td>
      </tr>
    `;
  }).join('');
  safeLucideRefresh();
}

function recordTransactionTombstone(tx, deletedAtIso = new Date().toISOString()) {
  if (!tx || tx.id === undefined || tx.id === null) return;
  const compKey = `${tx.date}|${Number(tx.amount || 0).toFixed(2)}|${tx.type || 'expense'}|${String(tx.desc || '').trim().toLowerCase()}`;
  const existingIdx = deletedTransactions.findIndex(d => d && String(d.id) === String(tx.id));
  const entry = {
    id: tx.id,
    deletedAt: deletedAtIso,
    compositeKey: compKey
  };
  if (existingIdx >= 0) {
    const prevMs = Date.parse(deletedTransactions[existingIdx].deletedAt || '') || 0;
    const nextMs = Date.parse(deletedAtIso) || 0;
    if (nextMs >= prevMs) {
      deletedTransactions[existingIdx] = entry;
    }
  } else {
    deletedTransactions.push(entry);
  }
}

function deleteTransaction(id) {
  const prevTransactions = [...transactions];
  const prevDeleted = deletedTransactions.map(d => ({ ...d }));
  const prevAccounts = accounts.map(a => ({ ...a }));
  const targetTx = transactions.find(t => String(t.id) === String(id));
  const nextTransactions = transactions.filter(t => String(t.id) !== String(id));
  if (targetTx) {
    recordTransactionTombstone(targetTx, new Date().toISOString());
    applyAccountBalanceForTransaction(targetTx, true);
  }
  transactions = nextTransactions;
  if (!saveState()) {
    transactions = prevTransactions;
    deletedTransactions = prevDeleted;
    accounts = prevAccounts;
    renderTransactionsTable();
    return;
  }
  if (String(editingTxId) === String(id)) editingTxId = null;
  renderAll();
  showToast('Transaction deleted');
}


function openAddTxModal() {
  populateCategoryDropdowns();
  toggleCustomCategoryBox(false);
  const txDateEl = document.getElementById('txDate');
  if (txDateEl && !txDateEl.value) txDateEl.value = getTodayISO();
  document.getElementById('addTxModal').classList.remove('hidden');
  activateModalFocusTrap('addTxModal');
}
function closeAddTxModal() {
  toggleCustomCategoryBox(false);
  document.getElementById('addTxModal').classList.add('hidden');
  restoreModalFocusIfNoneOpen();
}
function setTxType(type) {
  document.getElementById('txType').value = type;
  const expBtn = document.getElementById('typeExpenseBtn');
  const incBtn = document.getElementById('typeIncomeBtn');
  const xferBtn = document.getElementById('typeTransferBtn');
  const inactive = 'py-1.5 rounded-md font-semibold text-slate-600';
  expBtn.className = type === 'expense' ? 'py-1.5 rounded-md font-semibold bg-white text-rose-600 shadow-sm' : inactive;
  incBtn.className = type === 'income' ? 'py-1.5 rounded-md font-semibold bg-white text-emerald-600 shadow-sm' : inactive;
  if (xferBtn) xferBtn.className = type === 'transfer' ? 'py-1.5 rounded-md font-semibold bg-white text-sky-600 shadow-sm' : inactive;

  // A transfer moves money between two of your own accounts, so it gets a
  // "to account" picker instead of a spending category.
  const isTransfer = type === 'transfer';
  const categoryField = document.getElementById('txCategoryField');
  const toChannelField = document.getElementById('txToChannelField');
  const channelLabel = document.getElementById('txChannelLabel');
  if (categoryField) categoryField.classList.toggle('hidden', isTransfer);
  if (toChannelField) toChannelField.classList.toggle('hidden', !isTransfer);
  if (channelLabel) channelLabel.textContent = isTransfer ? 'From Account' : 'Payment Channel';
}
async function suggestManualTxCategory() {
  const desc = (document.getElementById('txDesc')?.value || '').trim();
  const amount = parseFloat(document.getElementById('txAmount')?.value) || 0;
  const type = document.getElementById('txType')?.value || 'expense';
  const channel = document.getElementById('txChannel')?.value || '';
  const catSelect = document.getElementById('txCategory');
  const btn = document.getElementById('aiSuggestCatBtn');

  if (!desc) {
    showToast('Enter a merchant or description first');
    document.getElementById('txDesc')?.focus();
    return;
  }

  const localResult = type === 'income'
    ? { category: 'Salary & Income', source: 'builtin' }
    : classifyDescriptionWithMeta(desc);

  if (localResult.source !== 'fallback') {
    if (catSelect && CATEGORIES.includes(localResult.category)) {
      catSelect.value = localResult.category;
    }
    showToast(`Matched ${localResult.source === 'rule' ? 'keyword rule' : 'built-in rule'}: ${localResult.category}`);
    return;
  }

  const apiKey = getStoredGeminiKey();
  if (!apiKey) {
    if (catSelect && CATEGORIES.includes(localResult.category)) {
      catSelect.value = localResult.category;
    }
    showToast(`No keyword rule matched — defaulted to ${localResult.category} (add Gemini key for AI classification)`);
    return;
  }

  const origHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Thinking...';
  }
  try {
    const aiMap = await suggestCategoriesWithGemini([{ desc, type, amount, channel }]);
    const suggested = aiMap && aiMap.get(0);
    if (suggested && catSelect) {
      catSelect.value = suggested;
      showToast(`Gemini suggested: ${suggested}`);
    } else {
      if (catSelect) catSelect.value = localResult.category;
      showToast(`Defaulted to ${localResult.category}`);
    }
  } catch (err) {
    console.error('Gemini category suggestion failed:', err);
    if (catSelect) catSelect.value = localResult.category;
    showToast(`Gemini unavailable — defaulted to ${localResult.category}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origHtml;
      safeLucideRefresh();
    }
  }
}

function handleManualTxSubmit(e) {
  e.preventDefault();
  const type = document.getElementById('txType').value;
  const channel = document.getElementById('txChannel').value;
  const toChannel = document.getElementById('txToChannel')?.value;
  if (type === 'transfer' && toChannel === channel) {
    showToast('Pick two different accounts to transfer between');
    return;
  }
  const prevTransactions = [...transactions];
  const prevAccounts = accounts.map(a => ({ ...a }));
  const newTx = {
    id: generateUniqueId('tx'),
    date: document.getElementById('txDate').value,
    desc: document.getElementById('txDesc').value,
    category: type === 'transfer' ? 'Transfers & P2P' : document.getElementById('txCategory').value,
    channel: channel,
    amount: parseFloat(document.getElementById('txAmount').value),
    type: type,
    updatedAt: new Date().toISOString()
  };
  if (type === 'transfer') newTx.toChannel = toChannel;
  transactions.unshift(newTx);
  applyAccountBalanceForTransaction(newTx);
  if (!saveState()) {
    transactions = prevTransactions;
    accounts = prevAccounts;
    renderAll();
    return;
  }
  renderAll();
  closeAddTxModal();
  e.target.reset();
  document.getElementById('txDate').value = getTodayISO();
  setTxType('expense');
  showToast(type === 'transfer' ? 'Transfer recorded — both accounts updated' : 'Transaction added to ledger');
}


// --- SPLIT TRANSACTION ITEMIZER ---
function openSplitModal(id) {
  const tx = transactions.find(t => String(t.id) === String(id));
  if (!tx) return;
  splittingTxId = id;
  document.getElementById('splitOriginalInfo').textContent = `${tx.desc} — Total: ${formatFJD(tx.amount)}`;
  draftSplitLines = [
    { desc: `${tx.desc} (Part 1)`, category: tx.category, amount: Number((tx.amount * 0.6).toFixed(2)) },
    { desc: `${tx.desc} (Part 2)`, category: 'Dining & Takeaway', amount: Number((tx.amount * 0.4).toFixed(2)) }
  ];
  renderSplitRows(tx.amount);
  document.getElementById('splitTxModal').classList.remove('hidden');
  safeLucideRefresh();
  activateModalFocusTrap('splitTxModal');
}

function closeSplitModal() {
  document.getElementById('splitTxModal').classList.add('hidden');
  splittingTxId = null;
  restoreModalFocusIfNoneOpen();
}

function addSplitLine() {
  const tx = transactions.find(t => t.id === splittingTxId);
  draftSplitLines.push({ desc: 'Split item', category: 'Shopping & Apparel', amount: 0 });
  renderSplitRows(tx ? tx.amount : 0);
}

function renderSplitRows(targetAmount) {
  const container = document.getElementById('splitRowsContainer');
  container.innerHTML = draftSplitLines.map((line, idx) => `
    <div class="grid grid-cols-12 gap-2 items-center">
      <input type="text" value="${escapeHtmlText(line.desc)}" onchange="draftSplitLines[${idx}].desc = this.value" class="col-span-5 px-2 py-1.5 border border-slate-200 rounded-lg">
      <select onchange="draftSplitLines[${idx}].category = this.value" class="col-span-4 px-2 py-1.5 border border-slate-200 rounded-lg bg-white">
        ${CATEGORIES.map(c => `<option value="${escapeHtmlText(c)}" ${c === line.category ? 'selected' : ''}>${escapeHtmlText(c)}</option>`).join('')}
      </select>
      <input type="number" step="0.01" value="${line.amount}" onchange="draftSplitLines[${idx}].amount = parseFloat(this.value) || 0; renderSplitRows(${targetAmount})" class="col-span-3 px-2 py-1.5 border border-slate-200 rounded-lg text-right font-semibold">
    </div>
  `).join('');
  const sum = draftSplitLines.reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const diff = Number((sum - targetAmount).toFixed(2));
  const statusEl = document.getElementById('splitSumStatus');
  statusEl.textContent = diff === 0 ? `Matched: ${formatFJD(sum)}` : `Sum: ${formatFJD(sum)} (Diff: ${formatFJD(diff)})`;
  statusEl.className = `font-bold ${diff === 0 ? 'text-emerald-600' : 'text-rose-600'}`;
}

function confirmSplitTransaction() {
  const orig = transactions.find(t => String(t.id) === String(splittingTxId));
  if (!orig) return;
  const sum = draftSplitLines.reduce((s, l) => s + (Number(l.amount) || 0), 0);
  if (Math.abs(sum - orig.amount) > 0.02) {
    showToast('Split amounts must equal the original transaction total');
    return;
  }
  const prevTransactions = [...transactions];
  const prevDeleted = deletedTransactions.map(d => ({ ...d }));
  const prevAccounts = accounts.map(a => ({ ...a }));
  recordTransactionTombstone(orig, new Date().toISOString());
  applyAccountBalanceForTransaction(orig, true);
  transactions = transactions.filter(t => String(t.id) !== String(splittingTxId));
  draftSplitLines.forEach((l, i) => {
    if (l.amount > 0) {
      const splitTx = {
        id: generateUniqueId('tx'),
        date: orig.date,
        desc: l.desc,
        category: l.category,
        channel: orig.channel,
        amount: Number(l.amount),
        type: orig.type,
        updatedAt: new Date().toISOString()
      };
      if (orig.type === 'transfer') splitTx.toChannel = orig.toChannel;
      transactions.unshift(splitTx);
      applyAccountBalanceForTransaction(splitTx);
    }
  });
  if (!saveState()) {
    transactions = prevTransactions;
    deletedTransactions = prevDeleted;
    accounts = prevAccounts;
    renderAll();
    return;
  }
  renderAll();
  closeSplitModal();
  showToast('Transaction split saved');
}


// --- MERCHANT CATEGORY RULES ---
function renderRulesTab() {
  const container = document.getElementById('rules-list-container');
  if (!container) return;

  if (!categoryRules.length) {
    container.innerHTML = `<div class="px-4 py-6 text-center text-xs text-slate-400 bg-white">No auto-categorization rules yet. Add a keyword above to get started.</div>`;
    return;
  }

  const indexedRules = categoryRules
    .map((r, origIdx) => ({
      keyword: String(r.keyword || '').trim(),
      category: r.category,
      origIdx
    }))
    .sort((a, b) => b.keyword.length - a.keyword.length || a.origIdx - b.origIdx);

  container.innerHTML = indexedRules.map((r, rankIdx) => {
    const kwLower = r.keyword.toLowerCase();
    // Broader rules whose keyword is a strict substring of this rule's keyword
    const broaderParents = indexedRules.filter(other =>
      other.origIdx !== r.origIdx &&
      other.keyword.length < r.keyword.length &&
      kwLower.includes(other.keyword.toLowerCase())
    );
    // Narrower rules that contain this rule's keyword
    const narrowerChildren = indexedRules.filter(other =>
      other.origIdx !== r.origIdx &&
      other.keyword.length > r.keyword.length &&
      other.keyword.toLowerCase().includes(kwLower)
    );

    let overlapBadge = '';
    if (broaderParents.length > 0) {
      const parentNames = broaderParents.map(p => `"${p.keyword}"`).join(', ');
      overlapBadge = `<span title="Evaluated before broader rule(s) ${escapeHtmlText(parentNames)}" class="ml-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-50 text-sky-700 border border-sky-200 text-[10px] font-medium">Overrides ${escapeHtmlText(parentNames)}</span>`;
    } else if (narrowerChildren.length > 0) {
      const childNames = narrowerChildren.map(c => `"${c.keyword}"`).join(', ');
      overlapBadge = `<span title="More specific rule(s) ${escapeHtmlText(childNames)} match first when present" class="ml-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200 text-[10px] font-medium">Broad fallback (yields to ${escapeHtmlText(childNames)})</span>`;
    }

    return `
    <div class="px-4 py-3 flex items-center justify-between gap-3 text-xs bg-white">
      <div class="flex flex-wrap items-center gap-y-1">
        <span class="mr-2 text-[10px] font-mono text-slate-400">#${rankIdx + 1}</span>
        <span class="text-slate-500">When description contains</span>
        <strong class="mx-1.5 px-2 py-0.5 rounded bg-slate-100 text-slate-900">"${escapeHtmlText(r.keyword)}"</strong>
        <span class="text-slate-500">&rarr;</span>
        <span class="ml-1.5 font-semibold text-emerald-700">${escapeHtmlText(r.category)}</span>
        ${overlapBadge}
      </div>
      <button onclick="deleteCategoryRule(${r.origIdx})" class="text-slate-400 hover:text-rose-600 text-xs shrink-0">Remove</button>
    </div>
  `;
  }).join('');
}

function addCategoryRule() {
  const kwInput = document.getElementById('newRuleKeyword');
  const catSelect = document.getElementById('newRuleCategory');
  const kw = (kwInput?.value || '').trim().toLowerCase();
  const cat = catSelect?.value || CATEGORIES[0] || 'Shopping & Apparel';
  if (!kw) {
    showToast('Enter a keyword before adding a rule');
    kwInput?.focus();
    return;
  }
  const prevRules = categoryRules.map(r => ({ ...r }));
  const existingIdx = categoryRules.findIndex(r => String(r.keyword || '').toLowerCase() === kw);
  const isUpdate = existingIdx >= 0;
  if (isUpdate) {
    categoryRules[existingIdx].category = cat;
  } else {
    categoryRules.push({ keyword: kw, category: cat });
  }
  if (!saveState()) {
    categoryRules = prevRules;
    renderRulesTab();
    return;
  }
  if (kwInput) kwInput.value = '';
  renderRulesTab();
  const broaderOverlap = categoryRules.find(r => r.keyword !== kw && kw.includes(String(r.keyword || '').toLowerCase()));
  const narrowerOverlap = categoryRules.find(r => r.keyword !== kw && String(r.keyword || '').toLowerCase().includes(kw));
  let overlapNote = '';
  if (broaderOverlap) {
    overlapNote = ` (takes priority over broader "${broaderOverlap.keyword}")`;
  } else if (narrowerOverlap) {
    overlapNote = ` (narrower "${narrowerOverlap.keyword}" still takes priority)`;
  }
  showToast((isUpdate ? `Updated rule "${kw}" → ${cat}` : `Added rule "${kw}" → ${cat}`) + overlapNote);
}

function deleteCategoryRule(idx) {
  const prevRules = [...categoryRules];
  categoryRules.splice(idx, 1);
  if (!saveState()) {
    categoryRules = prevRules;
    renderRulesTab();
    return;
  }
  renderRulesTab();
  showToast('Rule removed');
}
