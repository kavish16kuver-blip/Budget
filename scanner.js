// ==========================================
// scanner.js — Receipt and PDF processing
// ==========================================

// --- AI RECEIPT & PDF STATEMENT SCANNER ENGINE ---

// --- CONCURRENCY & CANCELLATION GUARD ---
// OCR over multi-page scanned PDFs can take minutes. Every new upload or
// extract bumps scannerJobToken; in-flight loops check the token between
// pages/files and bail out instead of piling up stale results.
let scannerJobToken = 0;

function openScannerModal() {
  document.getElementById('scannerModal').classList.remove('hidden');
  safeLucideRefresh();
  activateModalFocusTrap('scannerModal');
}
function closeScannerModal() {
  document.getElementById('scannerModal').classList.add('hidden');
  restoreModalFocusIfNoneOpen();
}
function updateAdvisorEngineBadge() {
  const badge = document.getElementById('advisorEngineBadge');
  if (!badge) return;
  const key = getStoredGeminiKey();
  if (key) {
    badge.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span> Gemini 3.5 Flash-Lite Connected';
    badge.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/20 text-emerald-200 text-[11px] font-semibold';
  } else {
    badge.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-amber-400"></span> Local Diagnostics (No API Key)';
    badge.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/10 text-slate-300 text-[11px] font-medium';
  }
}

function saveApiKey() {
  const val = document.getElementById('geminiApiKeyInput').value.trim();
  setStoredGeminiKey(val);
  const advEl = document.getElementById('advisorApiKeyInput');
  if (advEl) advEl.value = val;
  updateAdvisorEngineBadge();
  showToast(val ? 'Gemini API Key saved for this session' : 'Gemini API Key cleared');
}

function syncApiKeyFromAdvisor(notify = false) {
  const advEl = document.getElementById('advisorApiKeyInput');
  if (!advEl) return;
  const val = advEl.value.trim();
  setStoredGeminiKey(val);
  const scanEl = document.getElementById('geminiApiKeyInput');
  if (scanEl) scanEl.value = val;
  updateAdvisorEngineBadge();
  if (notify) showToast(val ? 'Gemini API Key saved & synced' : 'Gemini API Key cleared');
}

function resetPreviewWrappers() {
  document.getElementById('uploadPlaceholder').classList.add('hidden');
  document.getElementById('receiptPreviewWrapper').classList.add('hidden');
  document.getElementById('pdfPreviewWrapper').classList.add('hidden');
}

function detectStatementChannelHint(fileName, textSample = '') {
  const combined = `${fileName || ''} ${textSample || ''}`.toUpperCase();
  if (combined.includes('M-PAISA') || combined.includes('MPAISA') || combined.includes('VODAFONE FIJI') || combined.includes('DIGITAL FINANCIAL SERVICES')) {
    return { channel: 'M-PAiSA', merchant: 'M-PAiSA Statement' };
  }
  if (combined.includes('BANK OF SOUTH PACIFIC') || combined.includes('BSP')) {
    return { channel: 'BSP Card', merchant: 'BSP Statement' };
  }
  if (combined.includes('ANZ')) {
    return { channel: 'ANZ', merchant: 'ANZ Statement' };
  }
  if (combined.includes('WESTPAC')) {
    return { channel: 'Westpac', merchant: 'Westpac Statement' };
  }
  return { channel: '', merchant: (fileName || '').replace(/\.(pdf|png|jpe?g|webp|gif|heic)$/i, '') };
}

function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => resolve(e.target.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function extractSinglePdfFile(file, fileIndex, totalFiles, jobToken = scannerJobToken) {
  const statusEl = document.getElementById('scanStatusText');
  const pageCountEl = document.getElementById('pdfPageCount');
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  let cancelledEarly = false;
  let fullText = '';

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    if (jobToken !== scannerJobToken) { cancelledEarly = true; break; }
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();
    const rowBuckets = [];
    textContent.items.forEach(item => {
      if (!item.str || !item.str.trim()) return;
      const y = item.transform[5];
      const x = item.transform[4];
      let bucket = rowBuckets.find(b => Math.abs(b.y - y) <= 4.5);
      if (!bucket) {
        bucket = { y, items: [] };
        rowBuckets.push(bucket);
      }
      bucket.items.push({ x, str: item.str.trim() });
    });
    rowBuckets.sort((a, b) => b.y - a.y);
    rowBuckets.forEach(b => {
      const rowText = b.items.sort((a, b) => a.x - b.x).map(i => i.str).join(' ');
      fullText += rowText + '\n';
    });
  }

  // Scanned/image-only PDF: no selectable text layer. Render every page to
  // an image now (cheap — no OCR yet) and let processUploadedFile() decide
  // at extraction time whether to send them straight to Gemini's vision or,
  // only if no key is available there, run Tesseract on them as a last
  // resort. Deciding later (not here) means a key added after upload still
  // gets used, and scanned pages that Gemini will read anyway never pay the
  // OCR cost at all.
  let pageImages = [];
  if (!fullText.trim()) {
    const prefix = totalFiles > 1 ? `[File ${fileIndex + 1}/${totalFiles}] ` : '';
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      if (jobToken !== scannerJobToken) { cancelledEarly = true; break; }
      pageCountEl.textContent = `${prefix}Scanned PDF — rendering page ${pageNum} of ${pdf.numPages}...`;
      statusEl.textContent = `${prefix}Rendering page ${pageNum} of ${pdf.numPages}...`;
      const page = await pdf.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1.6 });
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, viewport }).promise;
      pageImages.push(canvas.toDataURL('image/png'));
      // Release canvas memory promptly between pages
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  const hint = detectStatementChannelHint(file.name, fullText);
  return {
    name: file.name,
    kind: 'pdf',
    cancelled: cancelledEarly,
    pdfText: fullText,
    pageImages,
    pageCount: pdf.numPages,
    channelHint: hint.channel,
    merchantHint: hint.merchant
  };
}

async function handleFileUpload(event) {
  const files = Array.from(event.target.files || []);
  if (files.length === 0) return;

  scannedItems = [];
  uploadedFilesQueue = [];
  uploadedImageBase64 = null;
  extractedPdfText = '';
  renderScannedItems();
  resetPreviewWrappers();

  const jobToken = ++scannerJobToken;

  const MAX_FILE_MB = 20;
  const oversize = files.filter(f => f.size > MAX_FILE_MB * 1024 * 1024);
  if (oversize.length > 0) {
    showToast(`"${oversize[0].name}" exceeds ${MAX_FILE_MB}MB — OCR may be slow; consider a smaller photo.`);
  }

  const statusEl = document.getElementById('scanStatusText');
  const pageCountEl = document.getElementById('pdfPageCount');
  const fileNameEl = document.getElementById('pdfFileName');
  const batchListEl = document.getElementById('batchFileList');

  uploadedFileType = 'batch';
  document.getElementById('extractBtn').disabled = true;

  if (files.length === 1 && !(files[0].type === 'application/pdf' || files[0].name.toLowerCase().endsWith('.pdf'))) {
    // Single image preview
    const singleImg = files[0];
    statusEl.textContent = 'Loading receipt photo...';
    try {
      const dataUrl = await readFileAsDataURL(singleImg);
      uploadedImageBase64 = dataUrl;
      uploadedFilesQueue = [{
        name: singleImg.name,
        kind: 'image',
        base64: dataUrl,
        channelHint: '',
        merchantHint: ''
      }];
      document.getElementById('receiptPreviewImg').src = dataUrl;
      document.getElementById('receiptPreviewWrapper').classList.remove('hidden');
      document.getElementById('extractBtn').disabled = false;
      statusEl.textContent = 'Photo loaded. Click "Extract Transactions Now".';
    } catch (err) {
      console.error(err);
      showToast('Could not read image file.');
    }
    event.target.value = '';
    return;
  }

  // Single PDF or Multi-File Batch (any mix of PDFs and receipt images)
  document.getElementById('pdfPreviewWrapper').classList.remove('hidden');
  fileNameEl.textContent = files.length === 1 ? files[0].name : `${files.length} files queued for extraction`;
  pageCountEl.textContent = `Preparing ${files.length} file(s)...`;
  statusEl.textContent = `Reading ${files.length} file(s)...`;

  let combinedRawLog = [];
  let totalPdfPages = 0;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const isPdf = f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf');
    if (isPdf) {
      pageCountEl.textContent = `Reading PDF ${i + 1} of ${files.length}: ${f.name}...`;
      try {
        const pdfEntry = await extractSinglePdfFile(f, i, files.length, jobToken);
        if (pdfEntry.cancelled || jobToken !== scannerJobToken) return;
        uploadedFilesQueue.push(pdfEntry);
        totalPdfPages += pdfEntry.pageCount || 1;
        combinedRawLog.push(`=== ${f.name} (${pdfEntry.pageCount} pages) ===\n${(pdfEntry.pdfText || '').trim() || (pdfEntry.pageImages?.length ? `[No selectable text layer — ${pdfEntry.pageImages.length} page image(s) queued for Gemini vision / OCR on Extract]` : '[No selectable text found]')}`);
      } catch (err) {
        console.error('Error reading PDF:', f.name, err);
        combinedRawLog.push(`=== ${f.name} ===\n[Error reading PDF: may be password-protected]`);
        showToast(`Could not read ${f.name} (check if password-protected).`);
      }
    } else {
      pageCountEl.textContent = `Loading image ${i + 1} of ${files.length}: ${f.name}...`;
      try {
        const dataUrl = await readFileAsDataURL(f);
        if (jobToken !== scannerJobToken) return;
        if (!uploadedImageBase64) uploadedImageBase64 = dataUrl;
        uploadedFilesQueue.push({
          name: f.name,
          kind: 'image',
          base64: dataUrl,
          channelHint: '',
          merchantHint: ''
        });
      } catch (err) {
        console.error('Error reading image:', f.name, err);
      }
    }
  }

  // Apply first detected channel/merchant hint if present
  const firstHinted = uploadedFilesQueue.find(item => item.channelHint || item.merchantHint);
  if (firstHinted) {
    if (firstHinted.channelHint) document.getElementById('scannedChannel').value = firstHinted.channelHint;
    if (firstHinted.merchantHint && uploadedFilesQueue.length === 1) {
      document.getElementById('scannedMerchant').value = firstHinted.merchantHint;
    }
  }

  extractedPdfText = combinedRawLog.join('\n\n');
  if (combinedRawLog.length > 0) {
    document.getElementById('rawPdfTextDrawer').textContent = extractedPdfText;
    document.getElementById('toggleRawTextBtn').classList.remove('hidden');
  }

  if (files.length > 1 && batchListEl) {
    batchListEl.innerHTML = uploadedFilesQueue.map((q, idx) =>
      `<div>${idx + 1}. <strong>${escapeHtmlText(q.name)}</strong> (${q.kind === 'pdf' ? `${q.pageCount}p PDF` : 'Image'})</div>`
    ).join('');
    batchListEl.classList.remove('hidden');
  } else if (batchListEl) {
    batchListEl.classList.add('hidden');
  }

  const pdfCount = uploadedFilesQueue.filter(q => q.kind === 'pdf').length;
  const imgCount = uploadedFilesQueue.filter(q => q.kind === 'image').length;
  const summaryParts = [];
  if (pdfCount > 0) summaryParts.push(`${pdfCount} PDF (${totalPdfPages}p)`);
  if (imgCount > 0) summaryParts.push(`${imgCount} photo(s)`);

  pageCountEl.textContent = `${summaryParts.join(' + ')} loaded • Ready to extract`;
  document.getElementById('extractBtn').disabled = uploadedFilesQueue.length === 0;
  statusEl.textContent = uploadedFilesQueue.length > 0
    ? `Loaded ${summaryParts.join(' and ')}. Click "Extract Transactions Now".`
    : 'No readable files were loaded.';
  safeLucideRefresh();
  event.target.value = '';
}

function getSortedRulesBySpecificity(rules = categoryRules) {
  return [...rules].sort((a, b) => {
    const lenA = String(a?.keyword || '').trim().length;
    const lenB = String(b?.keyword || '').trim().length;
    return lenB - lenA;
  });
}

function findMatchingCategoryRule(desc) {
  const d = (desc || '').toLowerCase();
  if (!d) return null;
  const ordered = getSortedRulesBySpecificity();
  for (const r of ordered) {
    const kw = String(r.keyword || '').trim().toLowerCase();
    if (kw && d.includes(kw)) {
      return r;
    }
  }
  return null;
}

function classifyDescriptionWithMeta(desc) {
  const matchedRule = findMatchingCategoryRule(desc);
  if (matchedRule) {
    return { category: matchedRule.category, source: 'rule', keyword: matchedRule.keyword };
  }
  const d = (desc || '').toLowerCase();
  if (d.includes('newworld') || d.includes('mh ') || d.includes('extra') || d.includes('rb patel') || d.includes('shop n save') || d.includes('supermarket') || d.includes('market') || d.includes('rice') || d.includes('milk') || d.includes('chicken')) return { category: 'Groceries & Market', source: 'builtin' };
  if (d.includes('efl') || d.includes('water authority') || d.includes('waf') || d.includes('digicel') || d.includes('vodafone') || d.includes('topup') || d.includes('recharge') || d.includes('electricity')) return { category: 'Utilities & Telecom', source: 'builtin' };
  if (d.includes('fuel') || d.includes('totalenergies') || d.includes('mobil') || d.includes('pacific energy') || d.includes('bus') || d.includes('taxi') || d.includes('ltsa')) return { category: 'Transport & Fuel', source: 'builtin' };
  if (d.includes('kfc') || d.includes('mcdonald') || d.includes('burger') || d.includes('chicken & chips') || d.includes('cafe') || d.includes('restaurant') || d.includes('bakery') || d.includes('coke') || d.includes('twisties')) return { category: 'Dining & Takeaway', source: 'builtin' };
  if (d.includes('pharmacy') || d.includes('panadol') || d.includes('medical') || d.includes('clinic') || d.includes('hospital')) return { category: 'Health & Pharmacy', source: 'builtin' };
  if (d.includes('utof') || d.includes('unit trust') || d.includes('ibkr') || d.includes('kontiki')) return { category: 'Investments & UTOF', source: 'builtin' };
  if (d.includes('rent') || d.includes('landlord')) return { category: 'Housing & Rent', source: 'builtin' };
  if (d.includes('salary') || d.includes('payroll') || d.includes('zens medical') || d.includes('wages')) return { category: 'Salary & Income', source: 'builtin' };
  if (d.includes('transfer') || d.includes('p2p') || d.includes('sent to') || d.includes('received from')) return { category: 'Transfers & P2P', source: 'builtin' };
  return { category: 'Shopping & Apparel', source: 'fallback' };
}

function autoCategorizeDescription(desc) {
  return classifyDescriptionWithMeta(desc).category;
}


function toggleRawPdfText() {
  document.getElementById('rawPdfTextDrawer').classList.toggle('hidden');
}

function validateIsoDateParts(yearStr, monthStr, dayStr) {
  const y = Number(yearStr);
  const m = Number(monthStr);
  const d = Number(dayStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) {
    return { valid: false, reason: 'Non-numeric date parts' };
  }
  const currentYear = new Date().getFullYear();
  if (y < 2000 || y > currentYear + 1) {
    return { valid: false, reason: `Year ${y} outside plausible range` };
  }
  if (m < 1 || m > 12) {
    return { valid: false, reason: `Invalid month ${m}` };
  }
  const maxDays = new Date(y, m, 0).getDate();
  if (d < 1 || d > maxDays) {
    return { valid: false, reason: `Day ${d} invalid for ${y}-${String(m).padStart(2, '0')}` };
  }
  const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const parsedTime = Date.parse(`${iso}T00:00:00Z`);
  const todayTime = Date.parse(`${getTodayISO()}T00:00:00Z`);
  if (!isNaN(parsedTime) && !isNaN(todayTime)) {
    const diffDays = Math.round((parsedTime - todayTime) / 86400000);
    if (diffDays > 2) {
      return { valid: false, iso, reason: `Future date (${iso}) — verify DD/MM vs MM/DD` };
    }
    if (diffDays < -3650) {
      return { valid: false, iso, reason: `Date older than 10 years (${iso})` };
    }
  }
  return { valid: true, iso, reason: '' };
}

function normalizeStatementDateWithMeta(rawDate) {
  const months = {
    jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
    jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12'
  };
  const clean = String(rawDate || '').trim().replace(/,/g, '');
  if (!clean) {
    return { iso: getTodayISO(), valid: false, defaulted: true, warning: 'Missing date — defaulted to today' };
  }

  // YYYY-MM-DD or YYYY/MM/DD
  let m = clean.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
  if (m) {
    const check = validateIsoDateParts(m[1], m[2], m[3]);
    if (check.valid) return { iso: check.iso, valid: true, defaulted: false, warning: '' };
    return { iso: getTodayISO(), valid: false, defaulted: true, warning: `Invalid date "${clean}" (${check.reason}) — verify` };
  }

  // DD/MM/YYYY or DD-MM-YYYY or DD/MM/YY (Fiji standard DMY, with fallback check if swapped MDY)
  m = clean.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (m) {
    const yr = m[3].length === 2 ? '20' + m[3] : m[3];
    const dmyCheck = validateIsoDateParts(yr, m[2], m[1]);
    if (dmyCheck.valid) {
      const ambiguous = Number(m[1]) <= 12 && Number(m[2]) <= 12 && Number(m[1]) !== Number(m[2]);
      return {
        iso: dmyCheck.iso,
        valid: true,
        defaulted: false,
        warning: ambiguous ? `Ambiguous DMY/MDY (${clean}) — parsed as DD/MM` : ''
      };
    }
    const mdyCheck = validateIsoDateParts(yr, m[1], m[2]);
    if (mdyCheck.valid) {
      return { iso: mdyCheck.iso, valid: true, defaulted: false, warning: `Parsed "${clean}" as MM/DD — verify date` };
    }
    return { iso: getTodayISO(), valid: false, defaulted: true, warning: `Invalid date "${clean}" (${dmyCheck.reason}) — verify` };
  }

  // DD MMM YYYY or DD MMM YY or DD-MMM-YYYY
  m = clean.match(/^(\d{1,2})[\s\-]([A-Za-z]{3,9})[\s\-](\d{2,4})$/);
  if (m) {
    const monKey = m[2].slice(0, 3).toLowerCase();
    const yr = m[3].length === 2 ? '20' + m[3] : m[3];
    if (months[monKey]) {
      const check = validateIsoDateParts(yr, months[monKey], m[1]);
      if (check.valid) return { iso: check.iso, valid: true, defaulted: false, warning: '' };
      return { iso: getTodayISO(), valid: false, defaulted: true, warning: `Invalid date "${clean}" (${check.reason})` };
    }
  }

  // MMM DD YYYY
  m = clean.match(/^([A-Za-z]{3,9})\s+(\d{1,2})\s+(\d{2,4})$/);
  if (m) {
    const monKey = m[1].slice(0, 3).toLowerCase();
    const yr = m[3].length === 2 ? '20' + m[3] : m[3];
    if (months[monKey]) {
      const check = validateIsoDateParts(yr, months[monKey], m[2]);
      if (check.valid) return { iso: check.iso, valid: true, defaulted: false, warning: '' };
      return { iso: getTodayISO(), valid: false, defaulted: true, warning: `Invalid date "${clean}" (${check.reason})` };
    }
  }

  return { iso: getTodayISO(), valid: false, defaulted: true, warning: `Unrecognized date "${clean}" — defaulted to today` };
}

function normalizeStatementDate(rawDate) {
  return normalizeStatementDateWithMeta(rawDate).iso;
}


function analyzeExtractedAmount(amount, rawToken = '', context = {}) {
  const num = Number(amount);
  const token = String(rawToken || '').trim();
  const warnings = [];
  let score = 0.92;

  if (context.source === 'gemini') {
    score = 0.93;
  } else if (context.source === 'sample') {
    score = 0.99;
  } else if (context.wrappedLine) {
    score = 0.72;
    warnings.push('Price wrapped across OCR lines');
  } else {
    score = 0.80;
  }

  if (!Number.isFinite(num) || num <= 0) {
    return { confidence: 'low', score: 0.2, decimalWarning: 'Zero or invalid amount — enter value' };
  }

  // Check raw OCR token for decimal point anomalies
  if (token) {
    if (!/[\.,]/.test(token) && /^\d{3,}$/.test(token.replace(/[^\d]/g, ''))) {
      score -= 0.45;
      warnings.push(`Missing decimal point in "${token}" (e.g. ${(num / 100).toFixed(2)} vs ${num.toFixed(2)})`);
    } else if (/\d+[\.,]\d{3}$/.test(token) && !/^\d{1,3},\d{3}$/.test(token)) {
      score -= 0.40;
      warnings.push(`3 decimal places in "${token}" — verify decimal position`);
    } else if (/,\d{2}$/.test(token)) {
      score -= 0.12;
      warnings.push(`Comma decimal "${token}" normalized — verify cents`);
    }
  }

  // Heuristic check on parsed numeric value for retail receipt items
  if (context.isReceiptItem) {
    const descLower = String(context.desc || '').toLowerCase();
    const isBulkOrElectronics = /\b(tv|phone|laptop|fridge|washing|rent|flight|ticket|tyre|battery|furniture|sofa|bed|gold|jewel)\b/.test(descLower);
    if (!isBulkOrElectronics && num >= 250 && Number.isInteger(num) && num % 100 !== 0) {
      score -= 0.38;
      warnings.push(`High whole-dollar retail amount ($${num.toFixed(2)}) — check if decimal missed ($${(num / 100).toFixed(2)})`);
    } else if (!isBulkOrElectronics && num >= 400) {
      score -= 0.35;
      warnings.push(`Unusually large receipt line ($${num.toFixed(2)}) — verify decimal point`);
    }
  }

  // Floating-point precision beyond 2 decimals
  if (Math.abs(num - Math.round(num * 100) / 100) > 1e-9) {
    score -= 0.25;
    warnings.push('Sub-cent precision detected — verify decimal');
  }

  const confidence = score >= 0.85 ? 'high' : score >= 0.65 ? 'medium' : 'low';
  return {
    confidence,
    score: Math.max(0.1, Math.min(0.99, score)),
    decimalWarning: warnings.join('; ')
  };
}

function extractReceiptReportedTotal(rawText) {
  const lines = String(rawText || '').split('\n').map(l => l.trim()).filter(Boolean);
  const totalLineRegex = /^\s*(?:grand\s*total|total(?:\s+(?:fjd|aud|usd|due|payable|sales|amount|incl|vat|with\s*vat))?|amount\s*due|balance\s*due|net\s*payable)\b[^0-9\-]*?(?:FJD\s*|\$\s*)?(-?\d{1,3}(?:,\d{3})*[\.,]\d{2})\s*(?:FJD|[A-Z*#]{1,3})?\s*$/i;
  let foundTotal = null;
  for (const line of lines) {
    const m = line.match(totalLineRegex);
    if (m) {
      let numStr = m[1];
      if (/^\d{1,3},\d{2}$/.test(numStr)) numStr = numStr.replace(',', '.');
      else numStr = numStr.replace(/,/g, '');
      const val = parseFloat(numStr);
      if (Number.isFinite(val) && val > 0) {
        foundTotal = val;
      }
    }
  }
  return foundTotal;
}

const IMPORTED_FINGERPRINTS_STORAGE_KEY = 'vl_imported_scan_fingerprints';

function buildScanItemFingerprint(item) {
  const date = String(item.date || '').trim();
  const type = String(item.type || 'expense').trim().toLowerCase();
  const amt = (Number(item.amount) || 0).toFixed(2);
  const desc = normalizeDescForCompare(getCandidateImportDesc(item));
  return `${date}|${type}|${amt}|${desc}`;
}

function getImportedScanFingerprints() {
  try {
    const raw = localStorage.getItem(IMPORTED_FINGERPRINTS_STORAGE_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

function saveImportedScanFingerprints(fpSet) {
  try {
    const trimmed = Array.from(fpSet).slice(-500);
    localStorage.setItem(IMPORTED_FINGERPRINTS_STORAGE_KEY, JSON.stringify(trimmed));
  } catch (e) {
    console.warn('Could not persist import fingerprints:', e);
  }
}

function parseReceiptTextLocally(rawText, defaultChannel) {
  const rawLines = rawText.split('\n').map(l => l.trim()).filter(Boolean);
  if (rawLines.length === 0) return { merchant: '', channel: defaultChannel, items: [] };

  const upperText = rawText.toUpperCase();
  let detectedChannel = defaultChannel;
  if (upperText.includes('M-PAISA') || upperText.includes('MPAISA') || upperText.includes('QR PAY')) {
    detectedChannel = 'M-PAiSA';
  } else if (upperText.includes('EFTPOS') || upperText.includes('VISA') || upperText.includes('MASTERCARD') || upperText.includes('BSP')) {
    detectedChannel = 'BSP Card';
  } else if (upperText.includes('MYCASH')) {
    detectedChannel = 'MyCash';
  } else if (upperText.includes('CASH TENDERED') || upperText.includes('CHANGE DUE') || /\bCASH\b/.test(upperText)) {
    detectedChannel = 'Cash';
  }

  // 1. Extract single receipt header date (applied to every line item) with validation metadata
  const dateRegex = /(\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}|\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|\d{1,2}[\s\-](?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s\-]\d{2,4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{2,4})/i;
  let receiptDateMeta = { iso: getTodayISO(), valid: false, defaulted: true, warning: 'No date found on receipt — defaulted to today' };
  for (const line of rawLines) {
    const dm = line.match(dateRegex);
    if (dm) {
      receiptDateMeta = normalizeStatementDateWithMeta(dm[1]);
      break;
    }
  }
  const receiptDate = receiptDateMeta.iso;
  const reportedTotal = extractReceiptReportedTotal(rawText);

  // 2. Extract merchant name from top non-numeric header lines
  let detectedMerchant = '';
  for (let i = 0; i < Math.min(5, rawLines.length); i++) {
    const candidate = rawLines[i].replace(/[^a-zA-Z0-9\s&'\-\.]/g, ' ').replace(/\s+/g, ' ').trim();
    if (
      candidate.length >= 3 &&
      !/^\d+$/.test(candidate) &&
      !dateRegex.test(candidate) &&
      !/\b(tax invoice|receipt|abn|tin|tel|phone|ph:|date|time|cashier|pos|till|terminal|welcome)\b/i.test(candidate) &&
      !/\d+\.\d{2}\s*$/.test(candidate)
    ) {
      detectedMerchant = candidate.slice(0, 48);
      break;
    }
  }

  // 3. Identify summary/footer lines so totals, VAT, cash tendered, and change are never imported as items
  const isReceiptSummaryLine = (line) => {
    return /^\s*(sub[\s\-]?total|net\s*total|gross\s*total|grand\s*total|total(?:\s+(?:fjd|aud|usd|due|payable|sales|amount|incl|vat))?|vat(?:\s*\d+%?)?|gst(?:\s*\d+%?)?|tax|discount|rounding|round\s*off|cash(?:\s*tendered)?|tendered|change(?:\s*due)?|balance\s*due|amount\s*paid|paid\s*via|card\s*payment|eftpos|visa|mastercard|m[\-\s]?paisa|auth\s*code|approval|ref\s*no|rrn|stan|aid|tc|items?\s*count|total\s*items|qty\s*total)\b/i.test(line);
  };

  const isReceiptMetadataLine = (line) => {
    return /^\s*(tax\s*invoice|receipt\s*#|inv\s*#|order\s*#|tin\s*:|vat\s*reg|tel\s*:|ph\s*:|fax\s*:|date\s*:|time\s*:|cashier|operator|server|register|terminal|store\s*#|thank\s*you|please\s*come\s*again|goods\s*sold)/i.test(line);
  };

  // Matches price-at-end-of-line (with optional currency symbol, OCR comma-decimal tolerance, and trailing tax/code flags like T, *, V, E, A, FJD)
  const trailingPriceRegex = /^(.*?)\s+(?:FJD\s*|\$\s*)?(-?\d{1,3}(?:,\d{3})*[\.,]\d{2})\s*(?:FJD|[A-Z*#]{1,3})?\s*$/i;
  // Standalone price line (when Tesseract splits item description onto line N and price onto line N+1)
  const standalonePriceRegex = /^(?:FJD\s*|\$\s*)?(-?\d{1,3}(?:,\d{3})*[\.,]\d{2})\s*(?:FJD|[A-Z*#]{1,3})?\s*$/i;

  const items = [];
  let pendingDescParts = [];

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];

    if (isReceiptSummaryLine(line)) {
      pendingDescParts = [];
      // Stop parsing once we hit the main total/payment footer block
      if (/^\s*(grand\s*total|total(?:\s+(?:fjd|due|payable|incl|vat))?|cash\s*tendered|change\s*due|amount\s*paid)\b/i.test(line)) {
        break;
      }
      continue;
    }

    if (isReceiptMetadataLine(line) || dateRegex.test(line)) {
      pendingDescParts = [];
      continue;
    }

    // Skip unit-price breakdown helper lines like "2 x $3.90" or "0.850 kg @ $12.50/kg" when followed by line total
    if (/^\s*\d+(?:\.\d+)?\s*(?:kg|g|l|ml|pcs?|x|@)\s*(?:@|x)?\s*(?:FJD|\$)?\d+[\.,]\d{2}/i.test(line) && !trailingPriceRegex.test(line)) {
      continue;
    }

    // Case A: Line is ONLY a price -> attach to buffered description line(s) above it
    const standaloneMatch = line.match(standalonePriceRegex);
    if (standaloneMatch) {
      const val = parseFloat(standaloneMatch[1].replace(/,/g, '.').replace(/\.(?=.*\.)/g, ''));
      const combinedDesc = pendingDescParts.join(' ').trim();
      pendingDescParts = [];
      if (combinedDesc && !isReceiptSummaryLine(combinedDesc) && val > 0) {
        const cleanDesc = cleanReceiptItemDesc(combinedDesc);
        if (cleanDesc) {
          const classified = classifyDescriptionWithMeta(cleanDesc);
          const amtMeta = analyzeExtractedAmount(val, standaloneMatch[1], { source: 'ocr', wrappedLine: true, isReceiptItem: true, desc: cleanDesc });
          items.push({
            date: receiptDate,
            dateWarning: receiptDateMeta.warning || '',
            desc: cleanDesc,
            category: classified.category,
            type: 'expense',
            amount: val,
            channel: detectedChannel,
            categorySource: classified.source,
            amountConfidence: amtMeta.confidence,
            decimalWarning: amtMeta.decimalWarning
          });
        }
      }
      continue;
    }

    // Case B: Line ends with a price -> emit an item row immediately
    const endMatch = line.match(trailingPriceRegex);
    if (endMatch) {
      let rawDescPart = endMatch[1].trim();
      // Normalize OCR decimal comma (e.g. "18,95" -> "18.95") while preserving thousands commas
      let rawNumStr = endMatch[2];
      if (/^\d{1,3},\d{2}$/.test(rawNumStr)) {
        rawNumStr = rawNumStr.replace(',', '.');
      } else {
        rawNumStr = rawNumStr.replace(/,/g, '');
      }
      const val = parseFloat(rawNumStr);

      // If rawDescPart is just a qty/unit multiplier (e.g. "2 x 3.90" or "@ 12.50"), prepend buffered item name
      if (pendingDescParts.length > 0 && (!rawDescPart || /^(?:\d+(?:\.\d+)?\s*(?:kg|g|x|@)|@|\*)/i.test(rawDescPart))) {
        rawDescPart = `${pendingDescParts.join(' ')} ${rawDescPart}`.trim();
      } else if (pendingDescParts.length > 0 && rawDescPart.length < 4) {
        rawDescPart = `${pendingDescParts.join(' ')} ${rawDescPart}`.trim();
      }
      pendingDescParts = [];

      if (rawDescPart && !isReceiptSummaryLine(rawDescPart) && !isReceiptMetadataLine(rawDescPart) && val > 0) {
        const cleanDesc = cleanReceiptItemDesc(rawDescPart);
        if (cleanDesc) {
          const classified = classifyDescriptionWithMeta(cleanDesc);
          const amtMeta = analyzeExtractedAmount(val, endMatch[2], { source: 'ocr', wrappedLine: false, isReceiptItem: true, desc: cleanDesc });
          items.push({
            date: receiptDate,
            dateWarning: receiptDateMeta.warning || '',
            desc: cleanDesc,
            category: classified.category,
            type: 'expense',
            amount: val,
            channel: detectedChannel,
            categorySource: classified.source,
            amountConfidence: amtMeta.confidence,
            decimalWarning: amtMeta.decimalWarning
          });
        }
      }
      continue;
    }

    // Case C: Non-price text line -> buffer in case the price wrapped onto the next line
    // Keep only the most recent 1-2 lines so merchant headers don't bleed into items
    if (line.length >= 2 && !/^[\-=*_\.]{3,}$/.test(line)) {
      pendingDescParts.push(line);
      if (pendingDescParts.length > 2) pendingDescParts.shift();
    }
  }

  return { merchant: detectedMerchant, channel: detectedChannel, items, reportedTotal };
}

function cleanReceiptItemDesc(raw) {
  let s = String(raw || '')
    // Strip leading line numbers ("1.", "01)", "#2") or long SKU/barcode prefixes ("9415007012345 ")
    .replace(/^\s*(?:#?\d{1,2}[\.\)]\s+|\d{6,14}\s+)/, '')
    // Strip trailing unit price annotations like "@ $3.90" or "2 x 3.90"
    .replace(/\s+(?:\d+(?:\.\d+)?\s*(?:kg|g|l|ml|pcs?)?\s*[@x]\s*(?:FJD|\$)?\d+[\.,]\d{2}(?:\/(?:kg|ea|unit))?)$/i, '')
    .replace(/[|•]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length < 2) return '';
  return s.slice(0, 70);
}

function parseStatementTextLocally(rawText, defaultChannel) {
  const rawLines = rawText.split('\n').map(l => l.trim()).filter(Boolean);
  const results = [];

  const upperText = rawText.toUpperCase();
  let detectedChannel = defaultChannel;
  if (upperText.includes('M-PAISA') || upperText.includes('MPAISA') || upperText.includes('VODAFONE FIJI') || upperText.includes('DIGITAL FINANCIAL SERVICES')) {
    detectedChannel = 'M-PAiSA';
    document.getElementById('scannedChannel').value = 'M-PAiSA';
  } else if (upperText.includes('BANK OF SOUTH PACIFIC') || upperText.includes('BSP')) {
    detectedChannel = 'BSP Card';
    document.getElementById('scannedChannel').value = 'BSP Card';
  } else if (upperText.includes('ANZ')) {
    detectedChannel = 'ANZ';
    document.getElementById('scannedChannel').value = 'ANZ';
  } else if (upperText.includes('WESTPAC')) {
    detectedChannel = 'Westpac';
    document.getElementById('scannedChannel').value = 'Westpac';
  }

  const dateRegex = /(\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}|\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|\d{1,2}[\s\-](?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s\-]\d{2,4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{2,4})/i;
  const amountRegex = /(?:FJD\s*|\$\s*)?(-?\d{1,3}(?:,\d{3})*\.\d{2}|-?\d+\.\d{2})\s*(DR|CR|Dr|Cr)?/g;

  const isStatementHeaderOrSummary = (line) => {
    return /^(opening balance|closing balance|available balance|ledger balance|statement period|account number|account name|wallet number|mobile number|tin\s*:|from\s*:|to\s*:|total credit|total debit|page \d+ of|date\s+description|tran date|digital financial services pte ltd m-?paisa account statement|168 princes road)/i.test(line);
  };

  const mergedBlocks = [];
  let currentBlock = null;

  rawLines.forEach(line => {
    if (isStatementHeaderOrSummary(line)) {
      return;
    }
    const hasDate = dateRegex.test(line);
    if (hasDate) {
      if (currentBlock) mergedBlocks.push(currentBlock);
      currentBlock = line;
    } else if (currentBlock) {
      if (currentBlock.length < 240) {
        currentBlock += ' ' + line;
      }
    }
  });
  if (currentBlock) mergedBlocks.push(currentBlock);

  mergedBlocks.forEach(block => {
    if (isStatementHeaderOrSummary(block)) return;
    const dateMatch = block.match(dateRegex);
    if (!dateMatch) return;

    const cleanedBlock = block.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?\b/gi, ' ');
    const amounts = [...cleanedBlock.matchAll(amountRegex)];
    if (amounts.length === 0) return;

    const dateMeta = normalizeStatementDateWithMeta(dateMatch[1]);
    const isoDate = dateMeta.iso;

    let chosenMatch = amounts[0];
    if (amounts.length >= 2) {
      const firstVal = Math.abs(parseFloat(amounts[0][1].replace(/,/g, '')));
      const secondVal = Math.abs(parseFloat(amounts[1][1].replace(/,/g, '')));
      if (firstVal === 0 && secondVal > 0) {
        chosenMatch = amounts[1];
      }
    }

    let numVal = parseFloat(chosenMatch[1].replace(/,/g, ''));
    const drCrFlag = (chosenMatch[2] || '').toUpperCase();

    let type = 'expense';
    if (drCrFlag === 'CR' || /\b(received|deposit|salary|credit|inward|refund|cash in|topup received|payroll|cr)\b/i.test(cleanedBlock)) {
      type = 'income';
    } else if (numVal < 0 || drCrFlag === 'DR') {
      type = 'expense';
    }
    numVal = Math.abs(numVal);

    let desc = cleanedBlock.replace(dateMatch[0], ' ');
    amounts.forEach(m => {
      desc = desc.replace(m[0], ' ');
    });
    desc = desc
      .replace(/\b(FJD|DR|CR|SUCCESS|COMPLETED|APPROVED|REF|TXN ID[:\s]*[A-Z0-9]+)\b/gi, ' ')
      .replace(/[|•]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!desc || desc.length < 2) desc = 'M-PAiSA Transaction';

    if (numVal > 0) {
      const cleanDesc = desc.slice(0, 70);
      const classified = type === 'income'
        ? { category: 'Salary & Income', source: 'builtin' }
        : classifyDescriptionWithMeta(cleanDesc);
      const amtMeta = analyzeExtractedAmount(numVal, chosenMatch[1], { source: 'pdf', isReceiptItem: false, desc: cleanDesc });
      results.push({
        date: isoDate,
        dateWarning: dateMeta.warning || '',
        desc: cleanDesc,
        category: classified.category,
        type: type,
        amount: numVal,
        channel: detectedChannel,
        categorySource: classified.source,
        amountConfidence: amtMeta.confidence,
        decimalWarning: amtMeta.decimalWarning
      });
    }
  });

  return results;
}

function splitStatementTextIntoChunks(fullText, maxChunkChars = 24000) {
  const clean = String(fullText || '').trim();
  if (!clean) return [];
  if (clean.length <= maxChunkChars) return [clean];

  const lines = clean.split('\n');
  const chunks = [];
  let currentLines = [];
  let currentLen = 0;

  for (const line of lines) {
    if (currentLen + line.length + 1 > maxChunkChars && currentLines.length > 0) {
      chunks.push(currentLines.join('\n'));
      currentLines = [line];
      currentLen = line.length + 1;
    } else {
      currentLines.push(line);
      currentLen += line.length + 1;
    }
  }
  if (currentLines.length > 0) {
    chunks.push(currentLines.join('\n'));
  }
  return chunks;
}

async function extractItemsWithGemini(apiKey, mode, payloadPart, statusCallback) {
  const specificRules = getSortedRulesBySpecificity();
  const rulesHint = specificRules.length > 0
    ? `Apply these user keyword rules first when matched (most specific/longest keyword wins): ${specificRules.map(r => `"${r.keyword}" -> ${r.category}`).join('; ')}. For anything else, infer the best category from the allowed list.`
    : '';

  // The shape below is enforced server-side via generationConfig.responseSchema
  // on every call (not just described in the prompt text), so Gemini cannot
  // return a category outside CATEGORIES or a differently-shaped object —
  // the prompts only need to say what to extract, not spell out the JSON.
  const statementSchema = {
    type: 'OBJECT',
    properties: {
      source: { type: 'STRING' },
      channel: { type: 'STRING', enum: ['M-PAiSA', 'BSP Card', 'ANZ', 'Westpac', 'Cash'] },
      items: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            date: { type: 'STRING' },
            desc: { type: 'STRING' },
            category: { type: 'STRING', enum: CATEGORIES },
            type: { type: 'STRING', enum: ['expense', 'income'] },
            amount: { type: 'NUMBER' }
          },
          required: ['date', 'desc', 'category', 'type', 'amount']
        }
      }
    },
    required: ['items']
  };
  const receiptSchema = {
    type: 'OBJECT',
    properties: {
      source: { type: 'STRING' },
      channel: { type: 'STRING', enum: ['M-PAiSA', 'BSP Card', 'Cash'] },
      receiptTotal: { type: 'NUMBER', nullable: true },
      items: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            date: { type: 'STRING' },
            desc: { type: 'STRING' },
            category: { type: 'STRING', enum: CATEGORIES },
            type: { type: 'STRING', enum: ['expense', 'income'] },
            amount: { type: 'NUMBER' },
            confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] }
          },
          required: ['date', 'desc', 'category', 'type', 'amount']
        }
      }
    },
    required: ['items']
  };

  if (mode === 'pdf') {
    const chunks = splitStatementTextIntoChunks(payloadPart, 14000);
    let mergedSource = '';
    let mergedChannel = '';
    let allItems = [];

    for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
      if (chunks.length > 1 && statusCallback) {
        statusCallback(`Gemini AI parsing statement chunk ${cIdx + 1} of ${chunks.length} (${payloadPart.length.toLocaleString()} chars total)...`);
      }
      const prompt = `Extract ALL financial transactions from this Fiji M-PAiSA, BSP, ANZ, or Westpac bank statement text${chunks.length > 1 ? ` (part ${cIdx + 1} of ${chunks.length})` : ''}. Do not skip any rows. ${rulesHint}`;

      const { data } = await callGeminiWithFallback({
        apiKey,
        timeoutMs: 45000,
        onStatus: statusCallback
          ? (msg) => statusCallback(chunks.length > 1 ? `[Chunk ${cIdx + 1}/${chunks.length}] ${msg}` : msg)
          : null,
        body: {
          contents: [{ parts: [{ text: prompt }, { text: 'STATEMENT TEXT:\n' + chunks[cIdx] }] }],
          generationConfig: { responseMimeType: 'application/json', responseSchema: statementSchema }
        }
      });

      const parsed = JSON.parse(data.candidates[0].content.parts[0].text);
      if (!mergedSource && parsed.source) mergedSource = parsed.source;
      if (!mergedChannel && parsed.channel) mergedChannel = parsed.channel;
      if (Array.isArray(parsed.items)) {
        allItems.push(...parsed.items);
      }
    }
    return { source: mergedSource, channel: mergedChannel, items: allItems };
  } else if (mode === 'pdf-scan') {
    // Scanned/photographed PDF with no selectable text layer: hand the
    // rendered page images straight to Gemini's vision in one request,
    // instead of OCR'ing them to flat text first and making Gemini re-read
    // a transcript of its own prior guesswork — one lossy step instead of
    // two, with table/column layout preserved the way a native PDF would be.
    const pageImages = payloadPart;
    const prompt = `Extract ALL financial transactions from this scanned Fiji M-PAiSA, BSP, ANZ, or Westpac bank statement (${pageImages.length} page image${pageImages.length > 1 ? 's' : ''} attached, in page order). Do not skip any rows. ${rulesHint}`;
    const imageParts = pageImages.map(dataUrl => ({
      inline_data: {
        mime_type: dataUrl.split(';')[0].split(':')[1],
        data: dataUrl.split(',')[1]
      }
    }));

    const { data } = await callGeminiWithFallback({
      apiKey,
      timeoutMs: 60000,
      onStatus: statusCallback,
      body: {
        contents: [{ parts: [{ text: prompt }, ...imageParts] }],
        generationConfig: { responseMimeType: 'application/json', responseSchema: statementSchema }
      }
    });

    return JSON.parse(data.candidates[0].content.parts[0].text);
  } else {
    const prompt = `Extract all receipt line items or transactions from this receipt/statement image. Also extract the printed receipt grand total as "receiptTotal" (null if not a receipt or not shown) and per-item amount legibility as "confidence". ${rulesHint}`;
    const base64Data = payloadPart.split(',')[1];
    const mimeType = payloadPart.split(';')[0].split(':')[1];

    const { data } = await callGeminiWithFallback({
      apiKey,
      timeoutMs: 35000,
      onStatus: statusCallback,
      body: {
        contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: base64Data } }] }],
        generationConfig: { responseMimeType: 'application/json', responseSchema: receiptSchema }
      }
    });

    return JSON.parse(data.candidates[0].content.parts[0].text);
  }
}

async function processUploadedFile() {
  const jobToken = ++scannerJobToken;
  const status = document.getElementById('scanStatusText');
  scannedItems = [];
  renderScannedItems();
  const beamImg = document.getElementById('scannerBeam');
  const beamPdf = document.getElementById('pdfScannerBeam');
  beamImg.classList.remove('hidden');
  beamPdf.classList.remove('hidden');
  status.textContent = 'Analyzing document(s) & extracting transactions...';

  const apiKey = getStoredGeminiKey();

  if (uploadedFileType === 'batch' && uploadedFilesQueue.length > 0) {
    const defaultChan = document.getElementById('scannedChannel').value;
    const aggregatedRows = [];
    const ocrLogParts = [];
    let geminiUsedCount = 0;
    let firstDetectedSource = '';
    let firstDetectedChannel = '';
    let detectedReceiptTotal = null;
    scannedReceiptReportedTotal = null;
    scannerReviewConfirmed = false;

    for (let fIdx = 0; fIdx < uploadedFilesQueue.length; fIdx++) {
      const entry = uploadedFilesQueue[fIdx];
      const fileTag = uploadedFilesQueue.length > 1 ? `[${fIdx + 1}/${uploadedFilesQueue.length} ${entry.name}] ` : '';
      let fileRows = [];
      const isScannedPdf = entry.kind === 'pdf' && !(entry.pdfText && entry.pdfText.trim()) && entry.pageImages && entry.pageImages.length > 0;

      // 1. Try Gemini AI first when key is configured
      if (apiKey) {
        try {
          const geminiMode = isScannedPdf ? 'pdf-scan' : entry.kind;
          const payload = geminiMode === 'pdf' ? entry.pdfText : (geminiMode === 'pdf-scan' ? entry.pageImages : entry.base64);
          const hasPayload = geminiMode === 'pdf-scan' ? payload.length > 0 : !!(payload && payload.trim());
          status.textContent = isScannedPdf
            ? `${fileTag}Extracting scanned pages with Gemini vision...`
            : `${fileTag}Extracting with Gemini 3.5 Flash-Lite...`;
          if (hasPayload) {
            const parsed = await extractItemsWithGemini(apiKey, geminiMode, payload, msg => {
              status.textContent = `${fileTag}${msg}`;
            });
            if (!firstDetectedSource && parsed.source) firstDetectedSource = parsed.source;
            if (!firstDetectedChannel && parsed.channel) firstDetectedChannel = parsed.channel;
            if (uploadedFilesQueue.length === 1 && Number(parsed.receiptTotal) > 0) {
              detectedReceiptTotal = Number(parsed.receiptTotal);
            }

            fileRows = (parsed.items || []).map(it => {
              const descStr = it.desc || 'Item';
              const ruleHit = findMatchingCategoryRule(descStr);
              const geminiCat = CATEGORIES.find(c => c.toLowerCase() === String(it.category || '').trim().toLowerCase());
              const finalCat = ruleHit ? ruleHit.category : (geminiCat || autoCategorizeDescription(descStr));
              const dateMeta = normalizeStatementDateWithMeta(it.date || '');
              const numAmt = Number(it.amount) || 0;
              const amtMeta = analyzeExtractedAmount(numAmt, String(it.amount ?? ''), {
                source: 'gemini',
                isReceiptItem: entry.kind === 'image',
                desc: descStr
              });
              const aiConf = ['high', 'medium', 'low'].includes(String(it.confidence || '').toLowerCase())
                ? String(it.confidence).toLowerCase()
                : amtMeta.confidence;
              const finalConf = (amtMeta.decimalWarning || aiConf === 'low') ? 'low' : (aiConf === 'medium' || amtMeta.confidence === 'medium' ? 'medium' : 'high');
              return {
                date: dateMeta.iso,
                dateWarning: dateMeta.warning || '',
                desc: parsed.source && uploadedFilesQueue.length > 1 ? `${parsed.source} — ${descStr}` : descStr,
                category: finalCat,
                type: it.type || 'expense',
                amount: numAmt,
                channel: parsed.channel || entry.channelHint || defaultChan,
                categorySource: ruleHit ? 'rule' : (geminiCat ? 'gemini' : 'fallback'),
                amountConfidence: finalConf,
                decimalWarning: amtMeta.decimalWarning
              };
            });
            if (fileRows.length > 0) geminiUsedCount++;
          }
        } catch (aiErr) {
          console.warn(`Gemini fallback for ${entry.name}:`, aiErr);
          status.textContent = `${fileTag}Gemini unavailable — falling back to offline parser...`;
        }
      }

      // 2. Offline parser path (if no API key, Gemini returned 0 rows, or Gemini failed)
      if (fileRows.length === 0) {
        if (entry.kind === 'pdf' && entry.pdfText && entry.pdfText.trim()) {
          fileRows = parseStatementTextLocally(entry.pdfText, entry.channelHint || defaultChan);
        } else if (entry.kind === 'pdf' && entry.pageImages && entry.pageImages.length > 0 && window.Tesseract) {
          // Scanned PDF, and Gemini either wasn't available or didn't come
          // through for it — OCR the pages already rendered at upload time
          // (this is now the only place Tesseract still runs for PDFs).
          const chanForFile = entry.channelHint || defaultChan;
          status.textContent = `${fileTag}Gemini unavailable — running offline OCR on scanned pages...`;
          let ocrPagesText = [];
          for (let p = 0; p < entry.pageImages.length; p++) {
            if (jobToken !== scannerJobToken) return;
            status.textContent = `${fileTag}Offline OCR — page ${p + 1} of ${entry.pageImages.length}...`;
            try {
              const ocrRes = await Tesseract.recognize(entry.pageImages[p], 'eng', {
                logger: m => {
                  if (jobToken !== scannerJobToken) return;
                  if (m.status === 'recognizing text' && typeof m.progress === 'number') {
                    status.textContent = `${fileTag}OCR page ${p + 1}/${entry.pageImages.length} — ${Math.round(m.progress * 100)}%`;
                  }
                }
              });
              const pageText = (ocrRes?.data?.text || '').trim();
              if (pageText) ocrPagesText.push(`--- Page ${p + 1} ---\n${pageText}`);
            } catch (ocrErr) {
              console.error('Fallback page OCR error:', entry.name, ocrErr);
            }
          }
          const ocrText = ocrPagesText.join('\n\n');
          if (ocrText) {
            ocrLogParts.push(`=== ${entry.name} (OCR fallback) ===\n${ocrText}`);
            fileRows = parseStatementTextLocally(ocrText, chanForFile);
          }
        } else if (entry.kind === 'image' && entry.base64 && window.Tesseract) {
          status.textContent = `${fileTag}Running offline Tesseract receipt OCR...`;
          try {
            const ocrRes = await Tesseract.recognize(entry.base64, 'eng', {
              logger: m => {
                if (jobToken !== scannerJobToken) return;
                if (m.status === 'recognizing text' && typeof m.progress === 'number') {
                  status.textContent = `${fileTag}Offline OCR — ${Math.round(m.progress * 100)}%`;
                }
              }
            });
            const ocrText = (ocrRes?.data?.text || '').trim();
            ocrLogParts.push(`=== ${entry.name} (OCR) ===\n${ocrText || '[No OCR text found]'}`);
            const receiptResult = parseReceiptTextLocally(ocrText, entry.channelHint || defaultChan);
            fileRows = receiptResult.items;
            if (fileRows.length === 0) {
              fileRows = parseStatementTextLocally(ocrText, entry.channelHint || defaultChan);
            } else {
              if (!firstDetectedSource && receiptResult.merchant) firstDetectedSource = receiptResult.merchant;
              if (!firstDetectedChannel && receiptResult.channel) firstDetectedChannel = receiptResult.channel;
              if (uploadedFilesQueue.length === 1 && Number(receiptResult.reportedTotal) > 0) {
                detectedReceiptTotal = Number(receiptResult.reportedTotal);
              }
              if (receiptResult.merchant && uploadedFilesQueue.length > 1) {
                fileRows = fileRows.map(r => ({ ...r, desc: `${receiptResult.merchant} — ${r.desc}` }));
              }
            }
          } catch (ocrErr) {
            console.error('Offline image OCR error:', entry.name, ocrErr);
          }
        }
      }

      if (jobToken !== scannerJobToken) return;
      aggregatedRows.push(...fileRows);
    }

    if (ocrLogParts.length > 0) {
      const existingDrawer = document.getElementById('rawPdfTextDrawer').textContent;
      const combined = [existingDrawer && !existingDrawer.startsWith('[') ? existingDrawer : '', ...ocrLogParts].filter(Boolean).join('\n\n');
      document.getElementById('rawPdfTextDrawer').textContent = combined;
      document.getElementById('toggleRawTextBtn').classList.remove('hidden');
    }

    // If offline PDF parser left unclassified items and API key is set, batch-classify them
    if (apiKey && aggregatedRows.length > 0) {
      const unmatchedIndices = aggregatedRows
        .map((row, idx) => (row.categorySource === 'fallback' ? idx : -1))
        .filter(idx => idx !== -1);
      if (unmatchedIndices.length > 0) {
        status.textContent = `Asking Gemini to categorize ${unmatchedIndices.length} unmatched item(s)...`;
        try {
          const aiMap = await suggestCategoriesWithGemini(unmatchedIndices.map(idx => aggregatedRows[idx]));
          if (aiMap && aiMap.size > 0) {
            aiMap.forEach((cat, subsetIdx) => {
              const realIdx = unmatchedIndices[subsetIdx];
              if (aggregatedRows[realIdx]) {
                aggregatedRows[realIdx].category = cat;
                aggregatedRows[realIdx].categorySource = 'gemini';
              }
            });
          }
        } catch (catErr) {
          console.warn('Gemini batch category hint skipped:', catErr);
        }
      }
    }

    beamImg.classList.add('hidden');
    beamPdf.classList.add('hidden');

    if (firstDetectedSource && !document.getElementById('scannedMerchant').value.trim()) {
      document.getElementById('scannedMerchant').value = firstDetectedSource;
    }
    if (firstDetectedChannel) {
      document.getElementById('scannedChannel').value = firstDetectedChannel;
    }

    if (aggregatedRows.length > 0) {
      scannedReceiptReportedTotal = detectedReceiptTotal;
      scannerReviewConfirmed = false;
      scannedItems = aggregatedRows;
      renderScannedItems();
      const modeLabel = geminiUsedCount > 0 ? 'Gemini AI' : 'offline OCR / parser';
      status.textContent = `Extracted ${scannedItems.length} item(s) across ${uploadedFilesQueue.length} file(s) via ${modeLabel}! Review & import below.`;
      return;
    }

    scannedItems = [{ date: getTodayISO(), desc: 'Manual Entry (No rows matched automatically)', category: 'Shopping & Apparel', type: 'expense', amount: 0, channel: defaultChan }];
    renderScannedItems();
    status.textContent = 'No standard line items matched across the uploaded file(s). Edit rows manually below or add a Gemini API key.';
    return;
  }

  // Sample loaders path
  setTimeout(() => {
    beamImg.classList.add('hidden');
    beamPdf.classList.add('hidden');
    if (uploadedFileType === 'sample_pdf') {
      scannedReceiptReportedTotal = null;
      scannerReviewConfirmed = false;
      document.getElementById('scannedMerchant').value = 'M-PAiSA & BSP Combined';
      document.getElementById('scannedChannel').value = 'M-PAiSA';
      scannedItems = [
        { date: getTodayISO(-1), desc: 'QR Pay — NewWorld IGA Namaka', category: 'Groceries & Market', type: 'expense', amount: 84.60, channel: 'M-PAiSA' },
        { date: getTodayISO(-2), desc: 'EFL Prepaid Electricity Token', category: 'Utilities & Telecom', type: 'expense', amount: 50.00, channel: 'M-PAiSA' },
        { date: getTodayISO(-4), desc: 'BSP EFTPOS — TotalEnergies Nadi', category: 'Transport & Fuel', type: 'expense', amount: 65.00, channel: 'BSP Card' },
        { date: getTodayISO(-5), desc: 'P2P Transfer — Madhu Rima Groceries', category: 'Transfers & P2P', type: 'expense', amount: 60.00, channel: 'M-PAiSA' },
        { date: getTodayISO(-7), desc: 'BSP Direct Credit — Clinical Allowance', category: 'Salary & Income', type: 'income', amount: 420.00, channel: 'BSP Card' },
        { date: getTodayISO(-9), desc: 'Digicel Fiji 4G Data Bundle', category: 'Utilities & Telecom', type: 'expense', amount: 35.00, channel: 'M-PAiSA' }
      ];
      renderScannedItems();
      status.textContent = `Extracted ${scannedItems.length} transactions from sample statement!`;
    } else if (uploadedFileType === 'sample_receipt') {
      document.getElementById('scannedMerchant').value = 'NewWorld IGA Nadi';
      document.getElementById('scannedChannel').value = 'M-PAiSA';
      const receiptToday = getTodayISO();
      scannedReceiptReportedTotal = 65.80;
      scannerReviewConfirmed = false;
      scannedItems = [
        { date: receiptToday, desc: 'Crest Chicken Whole 1.8kg', category: 'Groceries & Market', type: 'expense', amount: 18.95, channel: 'M-PAiSA', amountConfidence: 'high' },
        { date: receiptToday, desc: 'Rewa Full Cream Milk 1L x2', category: 'Groceries & Market', type: 'expense', amount: 7.80, channel: 'M-PAiSA', amountConfidence: 'high' },
        { date: receiptToday, desc: 'Sunwhite Jasmine Rice 5kg', category: 'Groceries & Market', type: 'expense', amount: 16.50, channel: 'M-PAiSA', amountConfidence: 'high' },
        { date: receiptToday, desc: 'Fiji Gold Tea Bags 100s', category: 'Groceries & Market', type: 'expense', amount: 6.45, channel: 'M-PAiSA', amountConfidence: 'high' },
        { date: receiptToday, desc: 'Panadol Extra 20 Tabs', category: 'Health & Pharmacy', type: 'expense', amount: 8.90, channel: 'M-PAiSA', amountConfidence: 'high' },
        { date: receiptToday, desc: 'Twisties Cheese & Coke 1.5L', category: 'Dining & Takeaway', type: 'expense', amount: 7.20, channel: 'M-PAiSA', amountConfidence: 'high' }
      ];
      renderScannedItems();
      status.textContent = `Extracted ${scannedItems.length} itemized receipt expenses. Edit or import below.`;
    }
  }, 450);
}

function loadSampleReceipt() {
  const svgReceipt = `
    <svg xmlns="http://www.w3.org/2000/svg" width="320" height="400" viewBox="0 0 320 400">
      <rect width="320" height="400" fill="#fffdf7" stroke="#e2e8f0" stroke-width="2"/>
      <text x="160" y="34" font-family="monospace" font-size="16" font-weight="bold" text-anchor="middle" fill="#1e293b">NEWWORLD IGA NADI</text>
      <text x="160" y="52" font-family="monospace" font-size="10" text-anchor="middle" fill="#64748b">Queens Rd, Namaka, Nadi, Fiji</text>
      <text x="160" y="68" font-family="monospace" font-size="10" text-anchor="middle" fill="#64748b">DATE: ${getTodayISO()}  TIME: 10:42</text>
      <line x1="20" y1="82" x2="300" y2="82" stroke="#94a3b8" stroke-dasharray="4"/>
      <text x="24" y="105" font-family="monospace" font-size="11" fill="#1e293b">1. Crest Chicken Whole 1.8kg</text>
      <text x="296" y="105" font-family="monospace" font-size="11" text-anchor="end" fill="#1e293b">$18.95</text>
      <text x="24" y="128" font-family="monospace" font-size="11" fill="#1e293b">2. Rewa Full Cream Milk 1L x2</text>
      <text x="296" y="128" font-family="monospace" font-size="11" text-anchor="end" fill="#1e293b">$7.80</text>
      <text x="24" y="151" font-family="monospace" font-size="11" fill="#1e293b">3. Sunwhite Jasmine Rice 5kg</text>
      <text x="296" y="151" font-family="monospace" font-size="11" text-anchor="end" fill="#1e293b">$16.50</text>
      <text x="24" y="174" font-family="monospace" font-size="11" fill="#1e293b">4. Fiji Gold Tea Bags 100s</text>
      <text x="296" y="174" font-family="monospace" font-size="11" text-anchor="end" fill="#1e293b">$6.45</text>
      <text x="24" y="197" font-family="monospace" font-size="11" fill="#1e293b">5. Panadol Extra 20 Tabs</text>
      <text x="296" y="197" font-family="monospace" font-size="11" text-anchor="end" fill="#1e293b">$8.90</text>
      <text x="24" y="220" font-family="monospace" font-size="11" fill="#1e293b">6. Twisties Cheese &amp; Coke 1.5L</text>
      <text x="296" y="220" font-family="monospace" font-size="11" text-anchor="end" fill="#1e293b">$7.20</text>
      <line x1="20" y1="242" x2="300" y2="242" stroke="#94a3b8" stroke-dasharray="4"/>
      <text x="24" y="268" font-family="monospace" font-size="13" font-weight="bold" fill="#0f172a">TOTAL (FJD VAT INCL)</text>
      <text x="296" y="268" font-family="monospace" font-size="13" font-weight="bold" text-anchor="end" fill="#0f172a">$65.80</text>
      <text x="160" y="305" font-family="monospace" font-size="10" text-anchor="middle" fill="#059669">PAID VIA M-PAiSA QR</text>
    </svg>
  `;
  uploadedFileType = 'sample_receipt';
  uploadedFilesQueue = [];
  document.getElementById('batchFileList')?.classList.add('hidden');
  resetPreviewWrappers();
  document.getElementById('receiptPreviewImg').src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgReceipt);
  document.getElementById('receiptPreviewWrapper').classList.remove('hidden');
  document.getElementById('extractBtn').disabled = false;
  processUploadedFile();
}

function loadSampleStatementPDF() {
  uploadedFileType = 'sample_pdf';
  uploadedFilesQueue = [];
  document.getElementById('batchFileList')?.classList.add('hidden');
  resetPreviewWrappers();
  document.getElementById('pdfPreviewWrapper').classList.remove('hidden');
  document.getElementById('pdfFileName').textContent = `M-PAiSA_BSP_Statement_${formatMonthLabel(getCurrentMonthISO(0), 'short').replace(' ', '')}.pdf`;
  document.getElementById('pdfPageCount').textContent = 'Sample Statement Loaded';
  document.getElementById('extractBtn').disabled = false;
  processUploadedFile();
}

function daysBetweenIsoDates(d1, d2) {
  const t1 = Date.parse(d1 + 'T00:00:00Z');
  const t2 = Date.parse(d2 + 'T00:00:00Z');
  if (isNaN(t1) || isNaN(t2)) return 999;
  return Math.round(Math.abs(t1 - t2) / 86400000);
}

function normalizeDescForCompare(str) {
  return (str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/ (qr\s*pay|eftpos|pos|purchase|payment|paid|to|from|fjd|ref|txn|id) /g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function areDescriptionsSimilar(descA, descB) {
  const a = normalizeDescForCompare(descA);
  const b = normalizeDescForCompare(descB);
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;

  const tokensA = a.split(' ').filter(w => w.length >= 3);
  const tokensB = b.split(' ').filter(w => w.length >= 3);
  if (tokensA.length === 0 || tokensB.length === 0) return false;

  const setB = new Set(tokensB);
  const shared = tokensA.filter(t => setB.has(t)).length;
  const minLen = Math.min(tokensA.length, tokensB.length);
  return shared >= 1 && (shared / minLen) >= 0.5;
}

function getCandidateImportDesc(item) {
  const sourcePrefix = (document.getElementById('scannedMerchant')?.value || '').trim();
  return (uploadedFileType === 'image' || uploadedFileType === 'sample_receipt') && sourcePrefix
    ? `${sourcePrefix} — ${item.desc}`
    : item.desc;
}

function findMatchingLedgerTx(item) {
  const amt = Number(item.amount) || 0;
  if (amt <= 0) return null;
  const itemDate = item.date || getTodayISO();
  const itemType = item.type || 'expense';
  const candidateDesc = getCandidateImportDesc(item);

  // 1. Exact date + exact amount + matching/similar merchant description
  let match = transactions.find(tx =>
    (tx.type || 'expense') === itemType &&
    tx.date === itemDate &&
    Math.abs(Number(tx.amount) - amt) < 0.001 &&
    areDescriptionsSimilar(tx.desc, candidateDesc)
  );
  if (match) return { tx: match, confidence: 'high', reason: 'Same date, amount & merchant in ledger' };

  // 2. Within +/- 2 days + exact amount + similar merchant description (covers statement posting lag)
  match = transactions.find(tx =>
    (tx.type || 'expense') === itemType &&
    daysBetweenIsoDates(tx.date, itemDate) <= 2 &&
    Math.abs(Number(tx.amount) - amt) < 0.001 &&
    areDescriptionsSimilar(tx.desc, candidateDesc)
  );
  if (match) return { tx: match, confidence: 'high', reason: `Same amount & merchant within 2 days (${match.date})` };

  // 3. Same date + exact amount, DIFFERENT description -> soft warning only (kept checked by default so distinct same-price purchases are never silently lost)
  match = transactions.find(tx =>
    (tx.type || 'expense') === itemType &&
    tx.date === itemDate &&
    Math.abs(Number(tx.amount) - amt) < 0.001
  );
  if (match) return { tx: match, confidence: 'low', reason: 'Same date & amount (different merchant — kept checked)' };

  // 4. Receipt total match against an existing statement transaction on same or adjacent day
  const receiptTotal = scannedItems
    .filter(s => (s.type || 'expense') === itemType && (s.date || getTodayISO()) === itemDate)
    .reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
  if (receiptTotal > 0 && Math.abs(receiptTotal - amt) < 0.02) {
    const totalMatch = transactions.find(tx =>
      (tx.type || 'expense') === itemType &&
      daysBetweenIsoDates(tx.date, itemDate) <= 2 &&
      Math.abs(Number(tx.amount) - receiptTotal) < 0.02
    );
    if (totalMatch) {
      return { tx: totalMatch, confidence: 'high', reason: `Matches existing ${formatFJD(totalMatch.amount)} statement charge` };
    }
  }

  // 5. Cross-import batch fingerprint check (catches previously imported items even if edited/split)
  const importedFps = getImportedScanFingerprints();
  const fp = buildScanItemFingerprint(item);
  if (importedFps.has(fp)) {
    return {
      tx: { desc: candidateDesc, date: itemDate, amount: amt },
      confidence: 'high',
      reason: 'Already imported in a previous scan batch'
    };
  }

  return null;
}

function evaluateScannedOverlaps() {
  scannedItems.forEach(item => {
    if (item.includeInImport === undefined) item.includeInImport = true;
    const matchInfo = findMatchingLedgerTx(item);
    if (matchInfo) {
      item.overlapMatch = matchInfo;
      // Only auto-uncheck on initial evaluation if confidence is high and user hasn't explicitly overridden
      if (!item.userToggledInclude && item.skipOverlapDecided === undefined) {
        item.skipOverlapDecided = true;
        item.includeInImport = matchInfo.confidence === 'high' ? false : true;
      }
    } else {
      item.overlapMatch = null;
      if (!item.userToggledInclude) {
        item.skipOverlapDecided = false;
      }
    }
  });
}

let scannedReceiptReportedTotal = null;
let scannerReviewConfirmed = false;

function handleReviewConfirmToggle(checked) {
  scannerReviewConfirmed = Boolean(checked);
  updateImportButtonGate();
}

function updateImportButtonGate() {
  const importBtn = document.getElementById('importAllBtn');
  if (!importBtn) return;
  const activeItems = scannedItems.filter(i => i.includeInImport !== false);
  const hasValidRows = activeItems.length > 0;
  // Enforce the review confirmation only when the checkbox exists in the DOM
  // (older HTML without it keeps the previous behavior).
  const reviewChk = document.getElementById('scannerReviewConfirmChk');
  const reviewPending = reviewChk ? !reviewChk.checked : false;
  importBtn.disabled = !hasValidRows || reviewPending;
}

function renderScannedItems() {
  evaluateScannedOverlaps();
  const tbody = document.getElementById('extractedItemsBody');
  const overlapBadge = document.getElementById('overlapBadge');
  const overlapBanner = document.getElementById('overlapBanner');
  const overlapBannerText = document.getElementById('overlapBannerText');
  const totalMismatchBanner = document.getElementById('receiptTotalMismatchBanner');
  const totalMismatchText = document.getElementById('receiptTotalMismatchText');
  const reviewCheckbox = document.getElementById('scannerReviewConfirmChk');
  const reviewLabel = document.getElementById('scannerReviewConfirmText');

  const highOverlaps = scannedItems.filter(i => i.overlapMatch && i.overlapMatch.confidence === 'high');
  const lowOverlaps = scannedItems.filter(i => i.overlapMatch && i.overlapMatch.confidence === 'low');
  const totalFlagged = highOverlaps.length + lowOverlaps.length;

  if (overlapBadge) {
    if (totalFlagged > 0) {
      overlapBadge.textContent = `${totalFlagged} duplicate${totalFlagged > 1 ? 's' : ''} flagged`;
      overlapBadge.classList.remove('hidden');
    } else {
      overlapBadge.classList.add('hidden');
    }
  }

  if (overlapBanner && overlapBannerText) {
    if (totalFlagged > 0) {
      const parts = [];
      if (highOverlaps.length > 0) parts.push(`${highOverlaps.length} duplicate(s) across ledger/prior imports unchecked`);
      if (lowOverlaps.length > 0) parts.push(`${lowOverlaps.length} same-price item(s) kept checked`);
      overlapBannerText.textContent = `${parts.join(' • ')}. Tick any row to force-import it.`;
      overlapBanner.classList.remove('hidden');
    } else {
      overlapBanner.classList.add('hidden');
    }
  }

  if (scannedItems.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="py-8 text-center text-slate-400">No items in list.</td></tr>';
    if (totalMismatchBanner) totalMismatchBanner.classList.add('hidden');
    if (reviewCheckbox) {
      reviewCheckbox.checked = false;
      reviewCheckbox.disabled = true;
    }
    scannerReviewConfirmed = false;
    document.getElementById('importAllBtn').disabled = true;
    document.getElementById('extractedExpenseTotal').textContent = '$0.00';
    document.getElementById('extractedIncomeTotal').textContent = '$0.00';
    return;
  }

  let warningCount = 0;

  tbody.innerHTML = scannedItems.map((item, index) => {
    const checkedAttr = item.includeInImport !== false ? 'checked' : '';
    const dateCheck = validateIsoDateParts(...String(item.date || '').split('-'));
    const effectiveDateWarning = !dateCheck.valid
      ? `Invalid date (${dateCheck.reason})`
      : (item.dateWarning || '');

    const amtAnalysis = analyzeExtractedAmount(item.amount, '', {
      source: item.amountConfidence === 'high' ? 'gemini' : 'ocr',
      isReceiptItem: uploadedFileType === 'image' || uploadedFileType === 'sample_receipt',
      desc: item.desc
    });
    const conf = item.amountConfidence || amtAnalysis.confidence;
    const decWarn = item.decimalWarning || amtAnalysis.decimalWarning || '';

    if (effectiveDateWarning || decWarn || conf === 'low') {
      warningCount++;
    }

    const confBadge = conf === 'high'
      ? '<span title="High extraction confidence" class="inline-block px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 text-[9px] font-bold">HIGH</span>'
      : conf === 'medium'
        ? '<span title="Medium confidence — verify amount" class="inline-block px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[9px] font-bold">MED</span>'
        : '<span title="Low confidence — verify amount & decimal point" class="inline-block px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 text-[9px] font-bold">LOW</span>';

    const isForcedOverride = Boolean(item.overlapMatch && item.includeInImport !== false && (item.userToggledInclude || item.overlapMatch.confidence === 'low'));
    const rowClass = item.overlapMatch
      ? (item.includeInImport === false ? 'bg-amber-50/80 opacity-80' : 'bg-sky-50/50')
      : (conf === 'low' || effectiveDateWarning || decWarn ? 'bg-rose-50/40' : '');

    const sublines = [];
    if (item.overlapMatch) {
      sublines.push(`<div class="text-[10px] ${isForcedOverride ? 'text-sky-800' : 'text-amber-800'} font-medium mt-0.5 flex items-center gap-1">
        <i data-lucide="${isForcedOverride ? 'check-circle-2' : 'alert-triangle'}" class="w-3 h-3 ${isForcedOverride ? 'text-sky-600' : 'text-amber-600'} shrink-0"></i>
        <span>${isForcedOverride && item.userToggledInclude ? 'Force-import enabled — ' : ''}${escapeHtmlText(item.overlapMatch.reason)}: "${escapeHtmlText(item.overlapMatch.tx.desc)}"</span>
      </div>`);
    }
    if (effectiveDateWarning) {
      sublines.push(`<div class="text-[10px] text-rose-700 font-medium mt-0.5 flex items-center gap-1">
        <i data-lucide="calendar-x" class="w-3 h-3 text-rose-600 shrink-0"></i>
        <span>${escapeHtmlText(effectiveDateWarning)}</span>
      </div>`);
    }
    if (decWarn) {
      sublines.push(`<div class="text-[10px] text-rose-700 font-medium mt-0.5 flex items-center gap-1">
        <i data-lucide="alert-octagon" class="w-3 h-3 text-rose-600 shrink-0"></i>
        <span>${escapeHtmlText(decWarn)}</span>
      </div>`);
    }

    return `
    <tr class="${rowClass}">
      <td class="py-1.5 pr-1.5 whitespace-nowrap align-top">
        <div class="flex items-center gap-1.5">
          <input type="checkbox" ${checkedAttr} onchange="updateScannedItem(${index}, 'includeInImport', this.checked)" title="Include in import" class="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500">
          <input type="date" value="${item.date || getTodayISO()}" onchange="updateScannedItem(${index}, 'date', this.value)" class="px-1.5 py-1 border ${effectiveDateWarning ? 'border-rose-400 bg-rose-50' : 'border-slate-200 bg-white'} rounded text-[11px]">
        </div>
      </td>
      <td class="py-1.5 pr-1.5 align-top">
        <input type="text" value="${escapeHtmlText(item.desc)}" onchange="updateScannedItem(${index}, 'desc', this.value)" class="w-full min-w-[130px] px-2 py-1 border border-slate-200 rounded bg-white text-xs">
        ${sublines.join('')}
      </td>
      <td class="py-1.5 pr-1.5 align-top">
        <div class="flex items-center gap-1">
          <select onchange="updateScannedItem(${index}, 'category', this.value)" class="px-1.5 py-1 border border-slate-200 rounded bg-white text-[11px]">
            ${CATEGORIES.map(c => `<option value="${escapeHtmlText(c)}" ${c === item.category ? 'selected' : ''}>${escapeHtmlText(c)}</option>`).join('')}
          </select>
          ${item.categorySource === 'gemini' ? '<span title="Suggested by Gemini AI" class="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[9px] font-bold">AI</span>' : ''}
        </div>
      </td>
      <td class="py-1.5 pr-1.5 align-top">
        <select onchange="updateScannedItem(${index}, 'type', this.value)" class="px-1.5 py-1 border border-slate-200 rounded bg-white text-[11px] font-medium ${item.type === 'income' ? 'text-emerald-600' : 'text-rose-600'}">
          <option value="expense" ${item.type === 'expense' ? 'selected' : ''}>Expense</option>
          <option value="income" ${item.type === 'income' ? 'selected' : ''}>Income</option>
        </select>
      </td>
      <td class="py-1.5 pr-1 text-right align-top whitespace-nowrap">
        <div class="inline-flex items-center gap-1 justify-end">
          ${confBadge}
          <input type="number" step="0.01" value="${item.amount}" onchange="updateScannedItem(${index}, 'amount', parseFloat(this.value))" class="w-20 px-1.5 py-1 border ${decWarn || conf === 'low' ? 'border-rose-400 bg-rose-50' : 'border-slate-200 bg-white'} rounded text-xs text-right font-semibold">
        </div>
      </td>
      <td class="py-1.5 text-center align-top">
        <button type="button" onclick="removeScannedItem(${index})" aria-label="Remove scanned item ${escapeHtmlText(item.desc)}" class="text-slate-400 hover:text-rose-600 p-1" title="Remove">
          <i data-lucide="x-circle" class="w-4 h-4 inline"></i>
        </button>
      </td>
    </tr>
  `;
  }).join('');

  const activeItems = scannedItems.filter(i => i.includeInImport !== false);
  const expTotal = activeItems.filter(i => i.type === 'expense').reduce((s, i) => s + (Number(i.amount) || 0), 0);
  const incTotal = activeItems.filter(i => i.type === 'income').reduce((s, i) => s + (Number(i.amount) || 0), 0);
  document.getElementById('extractedExpenseTotal').textContent = formatFJD(expTotal);
  document.getElementById('extractedIncomeTotal').textContent = formatFJD(incTotal);

  // Receipt total vs itemised total reconciliation banner
  if (totalMismatchBanner && totalMismatchText) {
    const allExpTotal = scannedItems.filter(i => i.type === 'expense').reduce((s, i) => s + (Number(i.amount) || 0), 0);
    if (scannedReceiptReportedTotal !== null && Math.abs(allExpTotal - scannedReceiptReportedTotal) > 0.05) {
      const diff = allExpTotal - scannedReceiptReportedTotal;
      const dir = diff > 0 ? 'exceeds' : 'is less than';
      totalMismatchText.textContent = `Receipt total mismatch: Itemised sum (${formatFJD(allExpTotal)}) ${dir} printed receipt total (${formatFJD(scannedReceiptReportedTotal)}) by ${formatFJD(Math.abs(diff))}. Check for missed items, tax/rounding, or decimal errors.`;
      totalMismatchBanner.classList.remove('hidden');
    } else {
      totalMismatchBanner.classList.add('hidden');
    }
  }

  if (reviewCheckbox) {
    reviewCheckbox.disabled = activeItems.length === 0;
    reviewCheckbox.checked = scannerReviewConfirmed && activeItems.length > 0;
  }
  if (reviewLabel) {
    reviewLabel.textContent = warningCount > 0
      ? `I have reviewed all ${activeItems.length} selected row(s) and verified the ${warningCount} flagged date/amount warning(s).`
      : `I have reviewed the dates, amounts, and categories for all ${activeItems.length} selected row(s).`;
  }

  updateImportButtonGate();
  safeLucideRefresh();
}

function skipAllOverlappingItems() {
  scannedItems.forEach(item => {
    if (item.overlapMatch) {
      item.includeInImport = false;
      item.userToggledInclude = true;
    }
  });
  renderScannedItems();
  showToast('Overlapping entries unchecked');
}

function keepAllOverlappingItems() {
  scannedItems.forEach(item => {
    if (item.overlapMatch) {
      item.includeInImport = true;
      item.userToggledInclude = true;
    }
  });
  renderScannedItems();
  showToast('All overlapping entries checked for import');
}

function updateScannedItem(idx, field, val) {
  scannedItems[idx][field] = val;
  scannerReviewConfirmed = false;
  if (field === 'date') {
    const parts = String(val || '').split('-');
    const check = parts.length === 3 ? validateIsoDateParts(parts[0], parts[1], parts[2]) : { valid: false, reason: 'Invalid format' };
    scannedItems[idx].dateWarning = check.valid ? '' : check.reason;
  }
  if (field === 'amount') {
    const amtMeta = analyzeExtractedAmount(val, String(val ?? ''), {
      source: 'manual',
      isReceiptItem: uploadedFileType === 'image' || uploadedFileType === 'sample_receipt',
      desc: scannedItems[idx].desc
    });
    scannedItems[idx].amountConfidence = Number(val) > 0 && !amtMeta.decimalWarning ? 'high' : amtMeta.confidence;
    scannedItems[idx].decimalWarning = amtMeta.decimalWarning;
  }
  if (field === 'includeInImport') {
    scannedItems[idx].userToggledInclude = true;
  } else {
    scannedItems[idx].skipOverlapDecided = undefined;
    scannedItems[idx].userToggledInclude = false;
  }
  renderScannedItems();
}

function updateDefaultChannelForRows(val) {
  scannedItems.forEach(item => item.channel = val);
}

function removeScannedItem(idx) {
  scannedItems.splice(idx, 1);
  scannerReviewConfirmed = false;
  renderScannedItems();
}

function addBlankExtractedRow() {
  const chan = document.getElementById('scannedChannel').value || 'M-PAiSA';
  scannedItems.push({
    date: getTodayISO(),
    dateWarning: '',
    desc: 'New Item',
    category: 'Groceries & Market',
    type: 'expense',
    amount: 0.00,
    channel: chan,
    amountConfidence: 'low',
    decimalWarning: 'Zero or invalid amount — enter value',
    includeInImport: true,
    userToggledInclude: false
  });
  scannerReviewConfirmed = false;
  renderScannedItems();
}

function importAllScannedItems() {
  // Ensure overlap evaluation reflects latest edits before importing
  evaluateScannedOverlaps();

  const defaultChannel = document.getElementById('scannedChannel').value || 'M-PAiSA';
  const prevTransactions = [...transactions];
  const prevRules = [...categoryRules];
  const prevAccounts = accounts.map(a => ({ ...a }));
  const importedFingerprints = getImportedScanFingerprints();
  let importedCount = 0;
  let forcedCount = 0;
  let transferCount = 0;
  const skippedRows = [];

  scannedItems.forEach((item) => {
    const amtNum = Number(item.amount) || 0;
    const dateStr = item.date || getTodayISO();
    const finalDesc = getCandidateImportDesc(item);

    if (item.includeInImport === false) {
      const reason = item.overlapMatch
        ? `Unchecked overlap (${item.overlapMatch.reason})`
        : 'Unchecked in review table';
      skippedRows.push({ desc: finalDesc, amount: amtNum, date: dateStr, reason });
      return;
    }

    if (amtNum <= 0) {
      skippedRows.push({ desc: finalDesc, amount: amtNum, date: dateStr, reason: 'Zero or negative amount' });
      return;
    }

    const dateParts = dateStr.split('-');
    const dateCheck = dateParts.length === 3 ? validateIsoDateParts(dateParts[0], dateParts[1], dateParts[2]) : { valid: false, reason: 'Invalid date format' };
    if (!dateCheck.valid) {
      skippedRows.push({ desc: finalDesc, amount: amtNum, date: dateStr, reason: `Invalid date (${dateCheck.reason})` });
      return;
    }

    if (item.overlapMatch) {
      forcedCount++;
    }

    const isInternalTransfer = /\b(m-?paisa\s*(top\s*up|wallet)|bsp\s*to\s*m-?paisa|m-?paisa\s*to\s*bsp|wallet\s*topup)\b/i.test(finalDesc);
    const finalCat = isInternalTransfer ? 'Transfers & P2P' : item.category;

    // Beyond just categorizing, try to recognize these as real two-account
    // transfers (so both BSP and M-PAiSA update, same as a manually-entered
    // transfer) — but only where the direction is clear enough not to be a
    // guess. Anything less certain stays a normal single-channel entry,
    // still correctly categorized, exactly as before this was added.
    let transferFromChannel = null;
    let transferToChannel = null;
    if (isInternalTransfer) {
      const resolvedChannel = item.channel || defaultChannel;
      if (/\bbsp\s*to\s*m-?paisa\b/i.test(finalDesc)) {
        // Text names both sides explicitly — direction is certain either way.
        transferFromChannel = 'BSP Card';
        transferToChannel = 'M-PAiSA';
      } else if (/\bm-?paisa\s*to\s*bsp\b/i.test(finalDesc)) {
        transferFromChannel = 'M-PAiSA';
        transferToChannel = 'BSP Card';
      } else if (item.type === 'expense' && resolvedChannel !== 'M-PAiSA') {
        // e.g. a BSP statement debit line reading "M-PAiSA Top Up": money
        // left this channel to fund the wallet. Both sides known for sure.
        transferFromChannel = resolvedChannel;
        transferToChannel = 'M-PAiSA';
      } else if (item.type === 'income' && resolvedChannel === 'M-PAiSA') {
        // e.g. an M-PAiSA statement credit line reading "Wallet Topup": the
        // wallet is the receiving side for certain, but the statement
        // rarely names the funding account — defaults to BSP Card since
        // that's what M-PAiSA top-ups are funded from for this app. Worth
        // a quick check in the ledger if that's not actually where it came
        // from this time.
        transferFromChannel = 'BSP Card';
        transferToChannel = 'M-PAiSA';
      }
      if (transferFromChannel && transferFromChannel === transferToChannel) {
        transferFromChannel = null;
        transferToChannel = null;
      }
    }
    if (transferToChannel) transferCount++;

    const words = finalDesc.replace(/[^a-zA-Z\s]/g, '').trim().split(/\s+/).filter(w => w.length > 3);
    if (words.length > 0 && !categoryRules.some(r => finalDesc.toLowerCase().includes(r.keyword.toLowerCase()))) {
      const keyCandidate = words[0].toLowerCase();
      if (!['paid', 'sent', 'received', 'transfer', 'statement', 'item'].includes(keyCandidate)) {
        categoryRules.push({ keyword: keyCandidate, category: finalCat });
      }
    }

    const newTx = {
      id: generateUniqueId('tx'),
      date: dateStr,
      desc: finalDesc,
      category: finalCat,
      channel: transferFromChannel || item.channel || defaultChannel,
      amount: amtNum,
      type: transferToChannel ? 'transfer' : (item.type || 'expense'),
      updatedAt: new Date().toISOString()
    };
    if (transferToChannel) newTx.toChannel = transferToChannel;
    transactions.unshift(newTx);
    applyAccountBalanceForTransaction(newTx);
    importedFingerprints.add(buildScanItemFingerprint(item));
    importedCount++;
  });

  if (!saveState()) {
    transactions = prevTransactions;
    categoryRules = prevRules;
    accounts = prevAccounts;
    renderAll();
    return;
  }
  saveImportedScanFingerprints(importedFingerprints);
  renderAll();
  closeScannerModal();

  if (skippedRows.length > 0) {
    const preview = skippedRows
      .slice(0, 2)
      .map(r => `"${r.desc}" (${formatFJD(r.amount)} — ${r.reason})`)
      .join('; ');
    const extra = skippedRows.length > 2 ? ` +${skippedRows.length - 2} more` : '';
    const forcedNote = forcedCount > 0 ? ` (${forcedCount} flagged row${forcedCount > 1 ? 's' : ''} force-imported)` : '';
    const transferNote = transferCount > 0 ? ` — ${transferCount} as account transfer${transferCount > 1 ? 's' : ''}, check those` : '';
    showToast(`Imported ${importedCount}${forcedNote}${transferNote}. Skipped ${skippedRows.length}: ${preview}${extra}`);
  } else {
    const forcedNote = forcedCount > 0 ? ` (including ${forcedCount} flagged row${forcedCount > 1 ? 's' : ''})` : '';
    const transferNote = transferCount > 0 ? ` — ${transferCount} recognized as account transfer${transferCount > 1 ? 's' : ''}, worth a quick check` : '';
    showToast(`Imported all ${importedCount} item(s)${forcedNote}${transferNote}`);
  }
  scannedItems = [];
  scannedReceiptReportedTotal = null;
  scannerReviewConfirmed = false;
}


// --- DRAG & DROP UPLOAD SUPPORT ---
// Bound programmatically so index.html needs no changes. Adds a visual
// .drag-over hook (styled in styles.css) and funnels dropped files through
// the same handleFileUpload pipeline as the file input.
function handleDropZoneDragOver(e) {
  e.preventDefault();
  e.currentTarget.classList.add('drag-over');
}

function handleDropZoneDragLeave(e) {
  e.currentTarget.classList.remove('drag-over');
}

function handleDropZoneDrop(e) {
  e.preventDefault();
  e.currentTarget.classList.remove('drag-over');
  const files = Array.from(e.dataTransfer?.files || []);
  if (files.length === 0) return;
  try {
    const dt = new DataTransfer();
    files.forEach(f => dt.items.add(f));
    const input = document.getElementById('receiptFileInput');
    input.files = dt.files;
    handleFileUpload({ target: input });
  } catch (err) {
    console.error('Drop upload failed:', err);
    showToast('Could not read dropped files — use the file picker instead.');
  }
}

function bindScannerDropZone() {
  const dz = document.getElementById('dropZone');
  if (!dz || dz.dataset.dropBound) return;
  dz.dataset.dropBound = 'true';
  dz.addEventListener('dragover', handleDropZoneDragOver);
  dz.addEventListener('dragleave', handleDropZoneDragLeave);
  dz.addEventListener('drop', handleDropZoneDrop);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bindScannerDropZone);
} else {
  bindScannerDropZone();
}
