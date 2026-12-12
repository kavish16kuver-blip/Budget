// ==========================================
// ai.js — Gemini integration
// ==========================================

function getStoredGeminiKey() {
  return (sessionStorage.getItem('vl_gemini_key') || localStorage.getItem('vl_gemini_key') || '').trim();
}

function setStoredGeminiKey(val) {
  const clean = (val || '').trim();
  const persist = document.getElementById('persistApiKeyCheckbox')?.checked || Boolean(localStorage.getItem('vl_gemini_key'));
  if (!clean) {
    sessionStorage.removeItem('vl_gemini_key');
    localStorage.removeItem('vl_gemini_key');
    return;
  }
  sessionStorage.setItem('vl_gemini_key', clean);
  if (persist) {
    localStorage.setItem('vl_gemini_key', clean);
  } else {
    localStorage.removeItem('vl_gemini_key');
  }
}

function handlePersistKeyToggle(checked) {
  const key = getStoredGeminiKey();
  if (checked && key) {
    localStorage.setItem('vl_gemini_key', key);
    showToast('API key saved to localStorage across sessions');
  } else {
    localStorage.removeItem('vl_gemini_key');
    if (key) sessionStorage.setItem('vl_gemini_key', key);
    showToast('API key restricted to current browser session only');
  }
}

function clearStoredApiKey() {
  sessionStorage.removeItem('vl_gemini_key');
  localStorage.removeItem('vl_gemini_key');
  const scanEl = document.getElementById('geminiApiKeyInput');
  const advEl = document.getElementById('advisorApiKeyInput');
  const chk = document.getElementById('persistApiKeyCheckbox');
  if (scanEl) scanEl.value = '';
  if (advEl) advEl.value = '';
  if (chk) chk.checked = false;
  updateAdvisorEngineBadge();
  showToast('Gemini API key cleared from browser storage');
}


// Best-effort PII redaction before any ledger text leaves the browser for
// Gemini. Falls back to the raw text if the crypto module isn't available
// for any reason, so the AI advisor still works either way.
function scrubForAI(text) {
  if (window.VitiCrypto && typeof window.VitiCrypto.scrubSensitiveTextForAI === 'function') {
    return window.VitiCrypto.scrubSensitiveTextForAI(text);
  }
  return text;
}

// --- VITIAI FINANCIAL ADVISOR ---
function buildFinancialDigestForAI() {
  const selectedPeriod = document.getElementById('monthFilter')?.value || getCurrentMonthISO(0);
  const periodLabel = selectedPeriod === 'ALL' ? 'All Time' : formatMonthLabel(selectedPeriod, 'long');
  const list = getFilteredTransactions();
  const expenses = list.filter(t => t.type === 'expense');
  const incomes = list.filter(t => t.type === 'income');

  const totalIncome = Number(incomes.reduce((s, t) => s + t.amount, 0).toFixed(2));
  const totalExpense = Number(expenses.reduce((s, t) => s + t.amount, 0).toFixed(2));
  const netCashFlow = Number((totalIncome - totalExpense).toFixed(2));
  const savingsRatePct = totalIncome > 0 ? Number(((netCashFlow / totalIncome) * 100).toFixed(1)) : 0;

  // Category spend vs budget
  const categoryBreakdown = {};
  const allCats = new Set([...Object.keys(budgets), ...expenses.map(t => t.category)]);
  allCats.forEach(cat => {
    const spent = Number(expenses.filter(t => t.category === cat).reduce((s, t) => s + t.amount, 0).toFixed(2));
    const limit = budgets[cat] !== undefined ? Number(budgets[cat]) : null;
    if (spent > 0 || limit !== null) {
      categoryBreakdown[cat] = {
        spent_fjd: spent,
        budget_limit_fjd: limit,
        variance_fjd: limit !== null ? Number((limit - spent).toFixed(2)) : null,
        utilization_pct: limit && limit > 0 ? Math.round((spent / limit) * 100) : null
      };
    }
  });

  // Channel totals
  const channelBreakdown = {};
  expenses.forEach(t => {
    channelBreakdown[t.channel] = Number(((channelBreakdown[t.channel] || 0) + t.amount).toFixed(2));
  });

  // Top merchants / descriptions
  const merchantMap = {};
  expenses.forEach(t => {
    const key = scrubForAI(t.desc.trim());
    if (!merchantMap[key]) merchantMap[key] = { count: 0, total_fjd: 0, category: t.category };
    merchantMap[key].count += 1;
    merchantMap[key].total_fjd = Number((merchantMap[key].total_fjd + t.amount).toFixed(2));
  });
  const topMerchants = Object.entries(merchantMap)
    .sort((a, b) => b[1].total_fjd - a[1].total_fjd)
    .slice(0, 8)
    .map(([merchant, info]) => ({ merchant, ...info }));

  // Prior month comparison when a specific YYYY-MM is selected
  let priorMonthComparison = null;
  if (/^\d{4}-\d{2}$/.test(selectedPeriod)) {
    const [y, m] = selectedPeriod.split('-').map(Number);
    const prevDate = new Date(y, m - 2, 1);
    const prevYm = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;
    const prevTxs = transactions.filter(t => (t.date || '').startsWith(prevYm));
    if (prevTxs.length > 0) {
      const prevExp = Number(prevTxs.filter(t => t.type === 'expense').reduce((s, t) => s + t.amount, 0).toFixed(2));
      const prevInc = Number(prevTxs.filter(t => t.type === 'income').reduce((s, t) => s + t.amount, 0).toFixed(2));
      priorMonthComparison = {
        prior_month: prevYm,
        prior_income_fjd: prevInc,
        prior_expense_fjd: prevExp,
        expense_change_fjd: Number((totalExpense - prevExp).toFixed(2))
      };
    }
  }

  return {
    currency: 'FJD',
    period: periodLabel,
    pay_cycle: payCycleMode,
    transaction_count: list.length,
    totals: {
      income_fjd: totalIncome,
      expense_fjd: totalExpense,
      net_cash_flow_fjd: netCashFlow,
      savings_rate_pct: savingsRatePct
    },
    categories: categoryBreakdown,
    payment_channels: channelBreakdown,
    top_merchants: topMerchants,
    prior_month_comparison: priorMonthComparison
  };
}

function buildDynamicLocalInsights(digest) {
  const insights = [];
  const { totals, categories, payment_channels, top_merchants, prior_month_comparison } = digest;

  // 1. Real Cash Flow & Savings Rate
  if (totals.income_fjd > 0) {
    const deltaText = prior_month_comparison
      ? ` Compared to ${prior_month_comparison.prior_month}, spending is ${prior_month_comparison.expense_change_fjd >= 0 ? 'up' : 'down'} by ${formatFJD(Math.abs(prior_month_comparison.expense_change_fjd))}.`
      : '';
    insights.push({
      title: totals.net_cash_flow_fjd >= 0
        ? `Net Surplus: ${formatFJD(totals.net_cash_flow_fjd)} (${totals.savings_rate_pct}% Retained)`
        : `Cash Flow Deficit: -${formatFJD(Math.abs(totals.net_cash_flow_fjd))}`,
      icon: totals.net_cash_flow_fjd >= 0 ? 'trending-up' : 'alert-triangle',
      tone: totals.net_cash_flow_fjd >= 0 ? 'emerald' : 'rose',
      body: totals.net_cash_flow_fjd >= 0
        ? `You earned ${formatFJD(totals.income_fjd)} and spent ${formatFJD(totals.expense_fjd)} in ${digest.period}.${deltaText} Sweeping at least half of that surplus (${formatFJD(totals.net_cash_flow_fjd * 0.5)}) into UTOF or investments locks in your savings rate.`
        : `Expenses (${formatFJD(totals.expense_fjd)}) exceeded income (${formatFJD(totals.income_fjd)}) in ${digest.period}.${deltaText} Pause discretionary transfers until net cash flow turns positive.`
    });
  } else {
    insights.push({
      title: 'No Income Logged for Period',
      icon: 'wallet',
      tone: 'amber',
      body: `You have ${formatFJD(totals.expense_fjd)} in recorded expenses for ${digest.period} with $0.00 income. Log your salary or upload a BSP statement PDF so savings rate and runway metrics calculate accurately.`
    });
  }

  // 2. Highest Budget Overrun or Top Category Burn
  const catEntries = Object.entries(categories);
  const overruns = catEntries
    .filter(([, c]) => c.budget_limit_fjd !== null && c.spent_fjd > c.budget_limit_fjd)
    .sort((a, b) => (b[1].spent_fjd - b[1].budget_limit_fjd) - (a[1].spent_fjd - a[1].budget_limit_fjd));
  const topSpentCat = [...catEntries].sort((a, b) => b[1].spent_fjd - a[1].spent_fjd)[0];

  if (overruns.length > 0) {
    const [catName, info] = overruns[0];
    const overBy = info.spent_fjd - info.budget_limit_fjd;
    insights.push({
      title: `Budget Alert: ${catName} (+${formatFJD(overBy)} Over)`,
      icon: 'alert-circle',
      tone: 'rose',
      body: `${catName} reached ${formatFJD(info.spent_fjd)} against a ${formatFJD(info.budget_limit_fjd)} limit (${info.utilization_pct}%). ${overruns.length > 1 ? `${overruns.length} categories are currently over limit.` : 'Trimming non-essential purchases here will restore your monthly target.'}`
    });
  } else if (topSpentCat && topSpentCat[1].spent_fjd > 0) {
    const [catName, info] = topSpentCat;
    const share = totals.expense_fjd > 0 ? Math.round((info.spent_fjd / totals.expense_fjd) * 100) : 0;
    insights.push({
      title: `Top Spend Driver: ${catName} (${share}% of Outflow)`,
      icon: 'pie-chart',
      tone: 'amber',
      body: `${catName} accounts for ${formatFJD(info.spent_fjd)} (${share}% of total expenses)${info.budget_limit_fjd ? `, sitting at ${info.utilization_pct}% of your ${formatFJD(info.budget_limit_fjd)} budget` : ''}. All budgeted categories are currently within limits.`
    });
  }

  // 3. Top Merchant Concentration
  if (top_merchants.length > 0) {
    const topM = top_merchants[0];
    const secondM = top_merchants[1];
    insights.push({
      title: `Largest Outflow: ${topM.merchant}`,
      icon: 'store',
      tone: 'blue',
      body: `${topM.merchant} totaled ${formatFJD(topM.total_fjd)} across ${topM.count} transaction(s) under ${topM.category}${secondM ? `, followed by ${secondM.merchant} (${formatFJD(secondM.total_fjd)})` : ''}.`
    });
  }

  // 4. Payment Channel Mix
  const chanEntries = Object.entries(payment_channels).sort((a, b) => b[1] - a[1]);
  if (chanEntries.length > 0) {
    const summaryStr = chanEntries.map(([ch, amt]) => `${ch}: ${formatFJD(amt)}`).join(' • ');
    const [leadCh, leadAmt] = chanEntries[0];
    const leadPct = totals.expense_fjd > 0 ? Math.round((leadAmt / totals.expense_fjd) * 100) : 0;
    insights.push({
      title: `Channel Split: ${leadCh} Leads (${leadPct}%)`,
      icon: 'smartphone',
      tone: 'purple',
      body: `${summaryStr}. Reconcile your ${leadCh} statement at month-end to ensure small fees or QR transfers are captured.`
    });
  }

  return insights;
}

function renderAdvisorCards(insights) {
  const toneStyles = {
    emerald: 'text-emerald-600 bg-emerald-50 border-emerald-100',
    rose: 'text-rose-600 bg-rose-50 border-rose-100',
    amber: 'text-amber-600 bg-amber-50 border-amber-100',
    blue: 'text-blue-600 bg-blue-50 border-blue-100',
    purple: 'text-purple-600 bg-purple-50 border-purple-100'
  };
  const allowedIcons = new Set(['trending-up', 'alert-triangle', 'alert-circle', 'pie-chart', 'store', 'smartphone', 'wallet', 'sparkles', 'shield-check', 'target', 'scissors']);

  const output = document.getElementById('advisor-output');
  output.innerHTML = insights.map(i => {
    const iconName = allowedIcons.has(i.icon) ? i.icon : 'sparkles';
    const styleClass = toneStyles[i.tone] || toneStyles.emerald;
    return `
      <div class="bg-white p-5 rounded-xl border border-slate-200 shadow-sm flex gap-4">
        <div class="w-10 h-10 rounded-xl ${styleClass} flex items-center justify-center shrink-0">
          <i data-lucide="${iconName}" class="w-5 h-5"></i>
        </div>
        <div class="space-y-1">
          <h4 class="font-bold text-slate-900 text-sm">${escapeHtmlText(i.title)}</h4>
          <p class="text-xs text-slate-600 leading-relaxed">${escapeHtmlText(i.body)}</p>
        </div>
      </div>
    `;
  }).join('');
  lucide.createIcons();
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const GEMINI_FALLBACK_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.1-flash-lite'
];

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

let _fallbackIdCounter = 0;
function generateUniqueId(prefix = 'tx') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  _fallbackIdCounter = (_fallbackIdCounter + 1) % 1000000;
  const randPart = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now()}_${_fallbackIdCounter}_${randPart}`;
}

async function callGeminiWithFallback({
  apiKey,
  body,
  timeoutMs = 25000,
  models = GEMINI_FALLBACK_MODELS,
  retriesPerModel = 2,
  onStatus = null
}) {
  let lastError = null;

  for (let mIdx = 0; mIdx < models.length; mIdx++) {
    const model = models[mIdx];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

    for (let attempt = 0; attempt <= retriesPerModel; attempt++) {
      try {
        if (onStatus && (mIdx > 0 || attempt > 0)) {
          onStatus(
            attempt > 0
              ? `High demand on ${model} — retrying (${attempt}/${retriesPerModel})...`
              : `Switching to fallback model ${model}...`
          );
        }

        const response = await fetchWithTimeout(
          url,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey
            },
            body: JSON.stringify(body)
          },
          timeoutMs
        );

        if (response.ok) {
          const data = await response.json();
          return { data, modelUsed: model };
        }

        const errPayload = await response.json().catch(() => ({}));
        const msg = errPayload?.error?.message || `HTTP ${response.status}`;

        // Do not retry bad API keys, malformed requests, or permission errors on the same model
        const isTransientOverload = [429, 500, 502, 503, 504].includes(response.status);
        lastError = new Error(`${model}: ${msg}`);

        if (!isTransientOverload) {
          throw lastError;
        }

        // Exponential backoff + random jitter before retrying this model
        if (attempt < retriesPerModel) {
          const baseDelay = 800 * Math.pow(2, attempt);
          const jitter = Math.floor(Math.random() * 400);
          await sleepMs(baseDelay + jitter);
        }
      } catch (err) {
        lastError = err;
        if (attempt < retriesPerModel && /timed out|Failed to fetch|NetworkError/i.test(err.message)) {
          await sleepMs(700 * (attempt + 1));
          continue;
        }
        break;
      }
    }
  }

  throw lastError || new Error('All Gemini models are temporarily unavailable');
}

async function runFinancialAudit() {
  const btn = document.getElementById('runAuditBtn');
  const btnLabel = document.getElementById('runAuditBtnLabel');
  const banner = document.getElementById('auditStatusBanner');
  const dot = document.getElementById('auditStatusDot');
  const statusText = document.getElementById('auditStatusText');
  const statusMeta = document.getElementById('auditStatusMeta');
  const output = document.getElementById('advisor-output');

  const apiKey = getStoredGeminiKey();
  const focusPrompt = (document.getElementById('advisorFocusPrompt')?.value || '').trim();
  const digest = buildFinancialDigestForAI();
  const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  if (btn) btn.disabled = true;
  if (btnLabel) btnLabel.textContent = apiKey ? 'Asking Gemini...' : 'Analyzing...';
  if (banner) banner.classList.remove('hidden');
  if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-amber-400 animate-ping';
  if (statusText) {
    statusText.textContent = apiKey
      ? 'Sending aggregated FJD ledger totals to Gemini 3.5 Flash-Lite...'
      : 'Running local data-driven audit (add a Gemini API key above for AI coaching)...';
  }
  if (statusMeta) statusMeta.textContent = `Started at ${timeStr}`;

  output.innerHTML = `
    <div class="bg-white p-5 rounded-xl border border-emerald-200 shadow-sm md:col-span-2 flex items-center gap-3 text-xs text-slate-700">
      <span class="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse shrink-0"></span>
      <span><strong>${apiKey ? 'Gemini AI analyzing your numbers:' : 'Analyzing your ledger:'}</strong> Evaluating ${digest.transaction_count} transactions (${formatFJD(digest.totals.income_fjd)} income vs ${formatFJD(digest.totals.expense_fjd)} expense) across ${Object.keys(digest.categories).length} categories...</span>
    </div>
  `;

  if (apiKey) {
    try {
      const systemInstruction = `You are VitiAI, a sharp, practical personal finance advisor for someone living in Fiji (currency: FJD, local platforms: M-PAiSA, BSP, ANZ, EFL, Digicel, UTOF). Analyze the provided monthly ledger summary JSON and return ONLY valid JSON matching this schema: {"insights": [{"title": "Short specific headline with FJD figure", "icon": "one of: trending-up, alert-triangle, alert-circle, pie-chart, store, smartphone, wallet, sparkles, shield-check, target, scissors", "tone": "one of: emerald, rose, amber, blue, purple", "body": "2-3 concise, concrete sentences referencing the exact FJD amounts, categories, merchants, or budget variances in the data."}]}. Provide 4 to 6 distinct, high-value insights—no generic filler.`;

      const userMessage = `${focusPrompt ? `USER FOCUS QUESTION: ${focusPrompt}\n\n` : ''}AGGREGATED LEDGER SUMMARY (FJD):\n${JSON.stringify(digest, null, 2)}`;

      const { data, modelUsed } = await callGeminiWithFallback({
        apiKey,
        timeoutMs: 25000,
        onStatus: (msg) => {
          if (statusText) statusText.textContent = msg;
        },
        body: {
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: 'user', parts: [{ text: userMessage }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.4
          }
        }
      });

      const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      const parsed = JSON.parse(rawJson);

      if (!parsed || !Array.isArray(parsed.insights) || parsed.insights.length === 0) {
        throw new Error('Empty insight list returned by Gemini');
      }

      renderAdvisorCards(parsed.insights);
      const endStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-emerald-400';
      if (statusText) statusText.textContent = `${modelUsed} generated ${parsed.insights.length} tailored insights for ${digest.period}.`;
      if (statusMeta) statusMeta.textContent = `Live AI • ${endStr}`;
      if (btn) btn.disabled = false;
      if (btnLabel) btnLabel.textContent = 'Run Live Audit';
      showToast('Gemini AI audit complete');
      return;
    } catch (err) {
      console.error('Gemini advisor error:', err);
      const fallbackInsights = buildDynamicLocalInsights(digest);
      renderAdvisorCards(fallbackInsights);
      const endStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-amber-400';
      if (statusText) statusText.textContent = `Gemini API error (${err.message}) — showing local data-driven diagnostics instead.`;
      if (statusMeta) statusMeta.textContent = `Fallback • ${endStr}`;
      if (btn) btn.disabled = false;
      if (btnLabel) btnLabel.textContent = 'Run Live Audit';
      showToast('Gemini API failed; showed local diagnostics');
      return;
    }
  }

  // No API key set: run dynamic data-driven local diagnostics (not canned static cards)
  setTimeout(() => {
    const localInsights = buildDynamicLocalInsights(digest);
    renderAdvisorCards(localInsights);
    const endStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-sky-400';
    if (statusText) statusText.textContent = `Local data audit finished (${localInsights.length} findings from ${digest.transaction_count} transactions). Add a Gemini API key for conversational AI advice.`;
    if (statusMeta) statusMeta.textContent = `Local Engine • ${endStr}`;
    if (btn) btn.disabled = false;
    if (btnLabel) btnLabel.textContent = 'Run Live Audit';
  }, 300);
}


async function suggestCategoriesWithGemini(items) {
  const apiKey = getStoredGeminiKey();
  if (!apiKey || !Array.isArray(items) || items.length === 0) return null;

  const allowedList = CATEGORIES.join(', ');
  const payloadItems = items.map((it, i) => ({
    idx: i,
    desc: scrubForAI(it.desc),
    type: it.type || 'expense',
    amount: Number(it.amount) || 0,
    channel: it.channel || ''
  }));

  const prompt = `Classify each Fiji personal finance transaction into the SINGLE best matching category from this exact allowed list: [${allowedList}].
Use Fiji local context (e.g. M-PAiSA, BSP, ANZ, EFL, Digicel, Vodafone, UTOF, supermarkets, pharmacies, hardware, restaurants, P2P transfers).
Return ONLY valid JSON with schema: {"suggestions": [{"idx": 0, "category": "Exact category from allowed list"}]}.

Transactions:
${JSON.stringify(payloadItems)}`;

  const { data } = await callGeminiWithFallback({
    apiKey,
    timeoutMs: 20000,
    models: ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.1-flash-lite'],
    body: {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.1
      }
    }
  });
  const parsed = JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}');
  if (!Array.isArray(parsed.suggestions)) return null;

  const map = new Map();
  parsed.suggestions.forEach(s => {
    if (typeof s.idx === 'number' && typeof s.category === 'string') {
      const matchedCat = CATEGORIES.find(c => c.toLowerCase() === s.category.trim().toLowerCase());
      if (matchedCat) map.set(s.idx, matchedCat);
    }
  });
  return map;
}

async function categorizeLedgerNarrationsWithGemini(onlyUncategorized = true) {
  const apiKey = getStoredGeminiKey();
  if (!apiKey) {
    showToast('Enter your Gemini API key in the Receipt Scanner or VitiAI Advisor first');
    return;
  }

  const targetTxs = transactions.filter(tx => {
    if (!tx.desc || !tx.desc.trim()) return false;
    if (!onlyUncategorized) return true;
    const meta = classifyDescriptionWithMeta(tx.desc);
    return meta.source === 'fallback' || tx.category === 'Shopping & Apparel' || tx.category === 'Uncategorized';
  });

  if (targetTxs.length === 0) {
    showToast('No unmatched narrations found in your ledger');
    return;
  }

  const batch = targetTxs.slice(0, 40);
  const btn = document.getElementById('aiCategorizeLedgerBtn');
  const origHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = `Categorizing ${batch.length}...`;
  }

  try {
    const aiMap = await suggestCategoriesWithGemini(
      batch.map(tx => ({
        desc: tx.desc,
        type: tx.type,
        amount: tx.amount,
        channel: tx.channel
      }))
    );

    if (!aiMap || aiMap.size === 0) {
      showToast('Gemini returned no category updates');
      return;
    }

    let updatedCount = 0;
    aiMap.forEach((newCategory, idx) => {
      const tx = batch[idx];
      if (tx && CATEGORIES.includes(newCategory) && tx.category !== newCategory) {
        tx.category = newCategory;
        tx.updatedAt = new Date().toISOString();
        updatedCount++;
      }
    });

    if (updatedCount > 0) {
      saveState();
      renderAll();
      showToast(`Gemini categorized ${updatedCount} ledger narration(s)`);
    } else {
      showToast('All checked narrations already matched Gemini categories');
    }
  } catch (err) {
    console.error('Ledger narration categorizer error:', err);
    showToast(`Gemini narration categorizer failed: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origHtml;
      lucide.createIcons();
    }
  }
}

async function categorizeScannedItemsWithGemini() {
  const apiKey = getStoredGeminiKey();
  if (!apiKey) {
    showToast('Enter your Gemini API key above first');
    return;
  }
  if (!Array.isArray(scannedItems) || scannedItems.length === 0) {
    showToast('Extract or add items first before running AI categorization');
    return;
  }

  const btn = document.getElementById('aiCategorizeScannedBtn');
  const origHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Categorizing...';
  }

  try {
    const aiMap = await suggestCategoriesWithGemini(
      scannedItems.map(it => ({
        desc: it.desc,
        type: it.type,
        amount: it.amount,
        channel: it.channel
      }))
    );

    if (!aiMap || aiMap.size === 0) {
      showToast('Gemini returned no category changes');
      return;
    }

    let updated = 0;
    aiMap.forEach((cat, idx) => {
      if (scannedItems[idx] && CATEGORIES.includes(cat)) {
        scannedItems[idx].category = cat;
        scannedItems[idx].categorySource = 'gemini';
        updated++;
      }
    });

    renderScannedItems();
    showToast(`Gemini categorized ${updated} extracted item(s)`);
  } catch (err) {
    console.error('Scanned items narration categorizer error:', err);
    showToast(`Gemini categorization failed: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origHtml;
      lucide.createIcons();
    }
  }
}
