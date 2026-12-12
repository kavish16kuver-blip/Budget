// ==========================================
// analytics.js — Financial calculations
// ==========================================

// --- FILTERING & KPI CALCULATIONS ---
function getFilteredTransactions() {
  const selectedMonth = document.getElementById('monthFilter').value;
  if (selectedMonth === 'ALL') return transactions;
  return transactions.filter(t => t.date.startsWith(selectedMonth));
}

function formatFJD(num) {
  return '$' + Number(num).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function renderAll() {
  populateMonthFilterDropdown();
  renderDashboardKPIs();
  renderCharts();
  renderRecentTransactions();
  renderDashboardBudgets();
  renderTransactionsTable();
  renderBudgetsTab();
renderNetWorthTab();
  renderRulesTab();
  calcDebtPayoff();
  safeLucideRefresh();
}

function renderDashboardKPIs() {
  const list = getFilteredTransactions();
  const income = list.filter(t => t.type === 'income').reduce((s, t) => s + t.amount, 0);
  const expense = list.filter(t => t.type === 'expense').reduce((s, t) => s + t.amount, 0);
  const net = income - expense;
  const savingsRate = income > 0 ? ((net / income) * 100).toFixed(1) : 0;

  const totalBudget = Object.values(budgets).reduce((s, b) => s + b, 0);
  const budgetPct = totalBudget > 0 ? Math.min(100, Math.round((expense / totalBudget) * 100)) : 0;
  const cycleFactor = payCycleMode === 'fortnightly' ? 0.5 : 1;
  const scaledBudget = totalBudget * cycleFactor;
  const remainingBudget = Math.max(0, scaledBudget - expense);
  const selectedMonth = document.getElementById('monthFilter')?.value || getCurrentMonthISO(0);
  const now = new Date();
  const daysInCurrentMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const remainingCalendarDays = Math.max(1, daysInCurrentMonth - now.getDate() + 1);
  const daysLeft = payCycleMode === 'fortnightly'
    ? Math.min(14, remainingCalendarDays)
    : (selectedMonth === getCurrentMonthISO(0) ? remainingCalendarDays : daysInCurrentMonth);
  const safeDaily = remainingBudget / Math.max(1, daysLeft);

  document.getElementById('kpi-income').textContent = formatFJD(income);
  document.getElementById('kpi-expense').textContent = formatFJD(expense);
  document.getElementById('kpi-tx-count').textContent = `${list.length} transactions logged`;
  document.getElementById('kpi-net').textContent = formatFJD(net);
  document.getElementById('kpi-net').className = `text-xl font-bold ${net >= 0 ? 'text-emerald-600' : 'text-rose-600'}`;
  document.getElementById('kpi-savings-rate').textContent = `${savingsRate}% net retention`;
  document.getElementById('kpi-budget-pct').textContent = `${budgetPct}%`;

  const bar = document.getElementById('kpi-budget-bar');
  bar.style.width = `${budgetPct}%`;
  bar.className = `h-full rounded-full transition-all ${budgetPct > 90 ? 'bg-rose-500' : budgetPct > 75 ? 'bg-amber-500' : 'bg-emerald-500'}`;

  document.getElementById('kpi-safe-daily').innerHTML = `${formatFJD(safeDaily)}<span class="text-xs font-normal text-slate-300">/day</span>`;
}

function getTrailingSixMonthKeys(anchorMonth) {
  const now = new Date();
  let year = now.getFullYear();
  let monthIndex0 = now.getMonth();

  if (anchorMonth && /^\d{4}-\d{2}$/.test(anchorMonth)) {
    const [y, m] = anchorMonth.split('-').map(Number);
    year = y;
    monthIndex0 = m - 1;
  } else {
    const dated = transactions
      .map(t => (t.date || '').slice(0, 7))
      .filter(ym => /^\d{4}-\d{2}$/.test(ym))
      .sort();
    const latestYm = dated.length ? dated[dated.length - 1] : getCurrentMonthISO(0);
    const [y, m] = latestYm.split('-').map(Number);
    year = y;
    monthIndex0 = m - 1;
  }

  const months = [];
  for (let offset = -5; offset <= 0; offset++) {
    const d = new Date(year, monthIndex0 + offset, 1);
    const yStr = String(d.getFullYear());
    const mStr = String(d.getMonth() + 1).padStart(2, '0');
    const key = `${yStr}-${mStr}`;
    const label = d.toLocaleDateString('en-US', { month: 'short' });
    const fullLabel = d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
    months.push({ key, label, fullLabel });
  }
  return months;
}

function renderCharts() {
  const list = getFilteredTransactions().filter(t => t.type === 'expense');
  const catTotals = {};
  list.forEach(t => {
    catTotals[t.category] = (catTotals[t.category] || 0) + t.amount;
  });

  const ctx1 = document.getElementById('categoryChart').getContext('2d');
  if (categoryChartInstance) categoryChartInstance.destroy();
  categoryChartInstance = new Chart(ctx1, {
    type: 'doughnut',
    data: {
      labels: Object.keys(catTotals),
      datasets: [{
        data: Object.values(catTotals),
        backgroundColor: ['#10b981', '#3b82f6', '#f59e0b', '#8b5cf6', '#ec4899', '#14b8a6', '#f43f5e', '#64748b', '#06b6d4', '#84cc16', '#f97316', '#6366f1', '#d946ef', '#0ea5e9'],
        borderWidth: 2,
        borderColor: '#ffffff'
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '68%',
      plugins: {
        legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 10 } } }
      }
    }
  });

  const selectedMonth = document.getElementById('monthFilter')?.value || getCurrentMonthISO(0);
  const sixMonths = getTrailingSixMonthKeys(selectedMonth);
  const labels = sixMonths.map(m => m.label);

  const liveIncomeSeries = sixMonths.map(m =>
    transactions
      .filter(t => t.type === 'income' && (t.date || '').startsWith(m.key))
      .reduce((sum, t) => sum + Number(t.amount || 0), 0)
  );

  const liveExpenseSeries = sixMonths.map(m =>
    transactions
      .filter(t => t.type === 'expense' && (t.date || '').startsWith(m.key))
      .reduce((sum, t) => sum + Number(t.amount || 0), 0)
  );

  const windowLabelEl = document.getElementById('cashflowWindowLabel');
  if (windowLabelEl && sixMonths.length > 0) {
    windowLabelEl.textContent = `Live ledger (${sixMonths[0].fullLabel} – ${sixMonths[sixMonths.length - 1].fullLabel}) • FJD ($)`;
  }

  const ctx2 = document.getElementById('cashflowChart').getContext('2d');
  if (cashflowChartInstance) cashflowChartInstance.destroy();
  cashflowChartInstance = new Chart(ctx2, {
    type: 'bar',
    data: {
      labels,
      datasets: [
        {
          label: 'Income (FJD)',
          data: liveIncomeSeries,
          backgroundColor: '#10b981',
          borderRadius: 6
        },
        {
          label: 'Expenses (FJD)',
          data: liveExpenseSeries,
          backgroundColor: '#0f172a',
          borderRadius: 6
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        y: { beginAtZero: true, grid: { color: '#f1f5f9' }, ticks: { font: { size: 10 } } },
        x: { grid: { display: false }, ticks: { font: { size: 11 } } }
      },
      plugins: {
        legend: { position: 'top', labels: { boxWidth: 10, font: { size: 11 } } }
      }
    }
  });
}

function renderRecentTransactions() {
  const list = [...getFilteredTransactions()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 6);
  const tbody = document.getElementById('recent-tx-body');
  tbody.innerHTML = list.map(t => `
    <tr class="hover:bg-slate-50">
      <td class="py-2.5 text-slate-500">${escapeHtmlText(t.date)}</td>
      <td class="py-2.5 font-medium text-slate-800">${escapeHtmlText(t.desc)}</td>
      <td class="py-2.5"><span class="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[10px] font-medium">${escapeHtmlText(t.category)}</span></td>
      <td class="py-2.5 text-slate-500">${t.type === 'transfer' ? `${escapeHtmlText(t.channel)} → ${escapeHtmlText(t.toChannel || '?')}` : escapeHtmlText(t.channel)}</td>
      <td class="py-2.5 text-right font-semibold sensitive-val ${t.type === 'income' ? 'text-emerald-600' : t.type === 'transfer' ? 'text-sky-600' : 'text-slate-900'}">
        ${t.type === 'income' ? '+' : t.type === 'transfer' ? '⇄' : '-'}${formatFJD(t.amount)}
      </td>
    </tr>
  `).join('');
}

function renderDashboardBudgets() {
  const list = getFilteredTransactions().filter(t => t.type === 'expense');
  const container = document.getElementById('dashboard-budget-list');
  const entries = Object.entries(budgets)
    .map(([cat, limit]) => {
      const spent = list.filter(t => t.category === cat).reduce((s, t) => s + t.amount, 0);
      return [cat, limit, spent];
    })
    .sort((a, b) => (b[2] - a[2]) || (b[1] - a[1]))
    .slice(0, 5);
  container.innerHTML = entries.map(([cat, limit, spent]) => {
    const pct = limit > 0 ? Math.min(100, Math.round((spent / limit) * 100)) : 0;
    const color = pct >= 95 ? 'bg-rose-500' : pct >= 75 ? 'bg-amber-500' : 'bg-emerald-500';
    return `
      <div>
        <div class="flex justify-between text-xs mb-1">
          <span class="font-medium text-slate-700">${escapeHtmlText(cat)}</span>
          <span class="text-slate-500">${formatFJD(spent)} / <strong>${formatFJD(limit)}</strong></span>
        </div>
        <div class="w-full bg-slate-100 h-2 rounded-full overflow-hidden">
          <div class="${color} h-full rounded-full" style="width: ${pct}%"></div>
        </div>
      </div>
    `;
  }).join('');
}


// --- BUDGETS & RECURRING BILLS ---
function escapeJsSingleQuoted(str) {
  return String(str ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function escapeHtmlText(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderBudgetsTab() {
  const list = getFilteredTransactions().filter(t => t.type === 'expense');
  const grid = document.getElementById('budget-cards-grid');
  grid.innerHTML = Object.entries(budgets).map(([cat, limit]) => {
    const spent = list.filter(t => t.category === cat).reduce((s, t) => s + t.amount, 0);
    const pct = limit > 0 ? Math.min(100, Math.round((spent / limit) * 100)) : 0;
    const badge = pct >= 100 ? 'bg-rose-100 text-rose-700' : pct >= 75 ? 'bg-amber-100 text-amber-700' : 'bg-emerald-100 text-emerald-700';
    const bar = pct >= 100 ? 'bg-rose-500' : pct >= 75 ? 'bg-amber-500' : 'bg-emerald-500';
    const safeCatHtml = escapeHtmlText(cat);
    return `
      <div class="p-4 rounded-xl border border-slate-200 space-y-2.5">
        <div class="flex items-center justify-between">
          <span class="text-xs font-bold text-slate-800">${safeCatHtml}</span>
          <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${badge}">${pct}% Used</span>
        </div>
        <div class="flex items-baseline justify-between text-xs">
          <span class="text-slate-600">Spent: <strong>${formatFJD(spent)}</strong></span>
          <button type="button" data-budget-cat="${safeCatHtml}" class="edit-budget-btn text-emerald-600 hover:underline font-semibold">Limit: ${formatFJD(limit)} ✎</button>
        </div>
        <div class="w-full bg-slate-200 h-2 rounded-full overflow-hidden">
          <div class="${bar} h-full rounded-full" style="width: ${pct}%"></div>
        </div>
      </div>
    `;
  }).join('');

  if (!grid.dataset.boundClick) {
    grid.addEventListener('click', (e) => {
      const btn = e.target.closest('.edit-budget-btn');
      if (btn && btn.dataset.budgetCat !== undefined) {
        editBudgetLimit(btn.dataset.budgetCat);
      }
    });
    grid.dataset.boundClick = 'true';
  }
}

function editBudgetLimit(cat) {
  const currentLimit = budgets[cat] ?? 0;
  const val = prompt(`Set monthly FJD budget limit for ${cat}:`, currentLimit);
  if (val && !isNaN(val) && Number(val) > 0) {
    const prevLimit = budgets[cat];
    budgets[cat] = Number(val);
    if (!saveState()) {
      if (prevLimit === undefined) delete budgets[cat];
      else budgets[cat] = prevLimit;
      renderBudgetsTab();
      return;
    }
    renderAll();
    showToast(`Updated ${cat} budget to ${formatFJD(val)}`);
  }
}


// --- NET WORTH, UTOF & DEBT CALCULATOR ---

// Keeps an account's balance in sync with the ledger: called whenever a
// transaction is added, edited, deleted or split. For an income/expense
// transaction this moves whichever ONE account (if any) has linkedChannel
// === tx.channel. For a transfer (tx.type === 'transfer') it moves BOTH
// the tx.channel account (money leaves it) and the tx.toChannel account
// (money arrives) from this one transaction — each side only if that
// channel is actually linked to an account, so a transfer where only one
// side has a linked account still updates that one side rather than
// doing nothing. reverse=true undoes a transaction's effect (used on
// edit/delete to back out the old values before re-applying the new
// ones). No-op (returns false) if neither side resolves to a linked
// account, so unlinked channels are left alone rather than erroring.
function applyAccountBalanceForTransaction(tx, reverse = false) {
  if (!tx) return false;
  const amt = Number(tx.amount);
  if (!Number.isFinite(amt) || amt <= 0) return false;

  // Moves one account by amt in the given direction (+1 raises an asset /
  // pays down a liability, -1 does the opposite), flipped for reverse.
  function moveOne(channel, direction) {
    if (!channel) return false;
    const acc = accounts.find(a => a.linkedChannel === channel);
    if (!acc) return false;
    let sign = direction;
    if (acc.type === 'liability') sign = -sign;
    if (reverse) sign = -sign;
    acc.balance = Number((Number(acc.balance || 0) + sign * amt).toFixed(2));
    return true;
  }

  if (tx.type === 'transfer') {
    // Same transaction, two sides: the "from" channel behaves like an
    // expense (money leaves), the "to" channel like income (money
    // arrives) — applied independently, so either side alone still works.
    const fromMoved = moveOne(tx.channel, -1);
    const toMoved = moveOne(tx.toChannel, 1);
    return fromMoved || toMoved;
  }

  return moveOne(tx.channel, tx.type === 'income' ? 1 : -1);
}

function setAccountLinkedChannel(idx, channel) {
  const acc = accounts[idx];
  if (!acc) return;
  const prevLink = acc.linkedChannel || '';
  const clean = channel || '';
  if (clean && accounts.some((a, i) => i !== idx && a.linkedChannel === clean)) {
    showToast(`"${clean}" is already linked to another account — unlink it there first`);
    renderNetWorthTab();
    return;
  }
  acc.linkedChannel = clean;
  if (!saveState()) {
    acc.linkedChannel = prevLink;
    renderNetWorthTab();
    return;
  }
  renderNetWorthTab();
  showToast(clean ? `${acc.name} will now auto-update from ${clean} transactions` : `${acc.name} unlinked from auto-updates`);
}

function renderNetWorthTab() {
  const totalAssets = accounts.filter(a => a.type === 'asset').reduce((s, a) => s + a.balance, 0);
  const totalLiabilities = accounts.filter(a => a.type === 'liability').reduce((s, a) => s + a.balance, 0);
  const netWorth = totalAssets - totalLiabilities;

  document.getElementById('nw-total-assets').textContent = formatFJD(totalAssets);
  document.getElementById('nw-total-liabilities').textContent = formatFJD(totalLiabilities);
  document.getElementById('nw-net-worth').textContent = formatFJD(netWorth);

  const container = document.getElementById('assets-list-container');
  container.innerHTML = accounts.map((acc, idx) => {
    const linked = acc.linkedChannel || '';
    const channelOptions = ['', ...CHANNELS].map(ch =>
      `<option value="${escapeHtmlText(ch)}" ${linked === ch ? 'selected' : ''}>${ch ? escapeHtmlText(ch) : 'Not linked'}</option>`
    ).join('');
    return `
    <div class="p-3.5 rounded-xl border border-slate-200 space-y-2.5">
      <div class="flex items-center justify-between gap-3">
        <div>
          <div class="text-xs font-bold text-slate-800">${escapeHtmlText(acc.name)}</div>
          <div class="text-[11px] ${acc.type === 'asset' ? 'text-emerald-600' : 'text-rose-600'} font-medium uppercase">${acc.type}</div>
        </div>
        <div class="flex items-center gap-2">
          <span class="text-sm font-bold text-slate-900 sensitive-val mr-1">${formatFJD(acc.balance)}</span>
          <button onclick="updateAccountBalance(${idx})" class="text-xs px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 font-semibold">Update</button>
          <button type="button" onclick="deleteAccount(${idx})" aria-label="Delete account ${escapeHtmlText(acc.name)}" class="text-xs px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-600 font-semibold transition" title="Delete Account">Delete</button>
        </div>
      </div>
      <div class="flex items-center gap-2 pt-2 border-t border-slate-100 text-[11px]">
        <span class="text-slate-500 shrink-0">Auto-update from:</span>
        <select onchange="setAccountLinkedChannel(${idx}, this.value)" class="text-[11px] px-2 py-1 border border-slate-200 rounded-lg bg-white text-slate-700">
          ${channelOptions}
        </select>
      </div>
    </div>
  `;
  }).join('');
}

function updateAccountBalance(idx) {
  const val = prompt(`New FJD balance for ${accounts[idx].name}:`, accounts[idx].balance);
  if (val !== null && !isNaN(val) && Number(val) >= 0) {
    const prevBalance = accounts[idx].balance;
    accounts[idx].balance = Number(val);
    if (!saveState()) {
      accounts[idx].balance = prevBalance;
      renderNetWorthTab();
      return;
    }
    renderNetWorthTab();
    showToast('Account balance updated');
  }
}

function deleteAccount(idx) {
  const acc = accounts[idx];
  if (!acc) return;
  if (!confirm(`Delete "${acc.name}" (${formatFJD(acc.balance)})?`)) return;
  const prevAccounts = [...accounts];
  accounts.splice(idx, 1);
  if (!saveState()) {
    accounts = prevAccounts;
    renderNetWorthTab();
    return;
  }
  renderNetWorthTab();
  showToast('Account deleted');
}

function addAssetAccountPrompt() {
  const name = prompt('Account or investment name (e.g., ANZ Savings, Car Loan):');
  if (!name) return;
  const typeInput = prompt('Type "asset" or "liability":', 'asset');
  const type = (typeInput || 'asset').toLowerCase().includes('liab') ? 'liability' : 'asset';
  const bal = Number(prompt('Current balance in FJD:', '500'));
  if (isNaN(bal)) return;
  const prevAccounts = [...accounts];
  accounts.push({ id: generateUniqueId('acc'), name, type, balance: bal });
  if (!saveState()) {
    accounts = prevAccounts;
    renderNetWorthTab();
    return;
  }
  renderNetWorthTab();
  showToast('Account added');
}

function calcDebtPayoff() {
  const bal = parseFloat(document.getElementById('debtBalanceInput').value) || 0;
  const apr = (parseFloat(document.getElementById('debtAprInput').value) || 0) / 100 / 12;
  const pmt = parseFloat(document.getElementById('debtPmtInput').value) || 0;
  const out = document.getElementById('debtPayoffResult');
  if (bal <= 0 || pmt <= 0) {
    out.textContent = 'Enter a balance and monthly payment.';
    return;
  }
  if (apr > 0 && pmt <= bal * apr) {
    out.textContent = 'Monthly payment is too low to cover monthly interest.';
    return;
  }
  const months = apr === 0 ? Math.ceil(bal / pmt) : Math.ceil(-Math.log(1 - (bal * apr) / pmt) / Math.log(1 + apr));
  const years = (months / 12).toFixed(1);
  out.textContent = `Estimated payoff: ${months} months (~${years} years)`;
}
