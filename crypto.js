<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>VitiLedger — Crypto Vault &amp; PII Scrubber (v2)</title>
  <style>
    body { font-family: ui-sans-serif, system-ui, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 1.5rem; line-height: 1.5; }
    .wrap { max-width: 960px; margin: 0 auto; display: grid; gap: 1rem; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; overflow: hidden; }
    .hdr { padding: 0.8rem 1rem; background: #0b1120; display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; }
    .hdr h1, .hdr h2 { margin: 0; font-size: 1rem; }
    pre { margin: 0; padding: 1rem; background: #0b1120; overflow-x: auto; font-size: 0.82rem; color: #e2e8f0; }
    button { background: #38bdf8; color: #062233; border: none; border-radius: 6px; padding: 0.4rem 0.75rem; font-weight: 600; cursor: pointer; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="hdr">
        <h1>1. Crypto Vault &amp; PII Redaction Module (crypto.js)</h1>
        <button type="button" id="copyBtn">Copy Module</button>
      </div>
      <pre id="modCode">// crypto.js — Web Crypto PBKDF2 + AES-GCM Vault &amp; PII Redaction Helpers
const VL_VAULT_META_KEY = 'vl_vault_meta';
const VL_ENCRYPTED_VAULT_KEY = 'vl_encrypted_vault';
const PBKDF2_ITERATIONS = 250000;

let _vaultCryptoKey = null;
let _vaultSaltB64 = null;

function bytesToBase64(bytes) {
  let binary = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i &lt; arr.length; i++) binary += String.fromCharCode(arr[i]);
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const arr = new Uint8Array(binary.length);
  for (let i = 0; i &lt; binary.length; i++) arr[i] = binary.charCodeAt(i);
  return arr;
}

async function deriveAesKey(passcode, saltBytes, iterations = PBKDF2_ITERATIONS) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw', enc.encode(passcode), { name: 'PBKDF2' }, false, ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptWithKey(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const enc = new TextEncoder();
  const cipherBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))
  );
  return { v: 1, iv: bytesToBase64(iv), ct: bytesToBase64(cipherBuffer) };
}

async function decryptWithKey(key, envelope) {
  if (!envelope || !envelope.iv || !envelope.ct) throw new Error('Invalid encrypted envelope');
  const iv = base64ToBytes(envelope.iv);
  const ct = base64ToBytes(envelope.ct);
  const plainBuffer = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return JSON.parse(new TextDecoder().decode(plainBuffer));
}

export function hasVaultConfigured() { return Boolean(localStorage.getItem(VL_VAULT_META_KEY)); }
export function isVaultUnlocked() { return Boolean(_vaultCryptoKey); }
export function lockVaultKey() { _vaultCryptoKey = null; _vaultSaltB64 = null; }

export async function initializeVaultPasscode(passcode) {
  if (!passcode || passcode.trim().length &lt; 6) throw new Error('Passcode must be at least 6 characters.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveAesKey(passcode.trim(), salt, PBKDF2_ITERATIONS);
  const verifier = await encryptWithKey(key, { check: 'VITILEDDGER_VAULT_VERIFIED', createdAt: Date.now() });
  const meta = { v: 1, salt: bytesToBase64(salt), iterations: PBKDF2_ITERATIONS, verifier };
  localStorage.setItem(VL_VAULT_META_KEY, JSON.stringify(meta));
  _vaultCryptoKey = key;
  _vaultSaltB64 = meta.salt;
  return true;
}

export async function unlockVaultWithPasscode(passcode) {
  const rawMeta = localStorage.getItem(VL_VAULT_META_KEY);
  if (!rawMeta) throw new Error('No vault passcode is configured.');
  const meta = JSON.parse(rawMeta);
  const salt = base64ToBytes(meta.salt);
  const key = await deriveAesKey(passcode.trim(), salt, meta.iterations || PBKDF2_ITERATIONS);
  const verified = await decryptWithKey(key, meta.verifier);
  if (!verified || verified.check !== 'VITILEDDGER_VAULT_VERIFIED') throw new Error('Invalid passcode.');
  _vaultCryptoKey = key;
  _vaultSaltB64 = meta.salt;
  return true;
}

export async function saveEncryptedVaultData(payloadObj) {
  if (!_vaultCryptoKey) throw new Error('Vault is locked; cannot encrypt data.');
  const envelope = await encryptWithKey(_vaultCryptoKey, payloadObj);
  localStorage.setItem(VL_ENCRYPTED_VAULT_KEY, JSON.stringify(envelope));
}

export async function loadEncryptedVaultData() {
  const rawEnvelope = localStorage.getItem(VL_ENCRYPTED_VAULT_KEY);
  if (!rawEnvelope) return null;
  if (!_vaultCryptoKey) throw new Error('Vault is locked; cannot decrypt data.');
  return decryptWithKey(_vaultCryptoKey, JSON.parse(rawEnvelope));
}

export async function encryptCloudPayload(payloadObj) {
  if (!_vaultCryptoKey || !_vaultSaltB64) throw new Error('Unlock vault before encrypting cloud sync payload.');
  const encrypted = await encryptWithKey(_vaultCryptoKey, payloadObj);
  return { zkEncrypted: true, kdf: 'PBKDF2-SHA256', iterations: PBKDF2_ITERATIONS, salt: _vaultSaltB64, iv: encrypted.iv, ct: encrypted.ct };
}

export async function decryptCloudPayload(cloudPayload) {
  if (!cloudPayload || !cloudPayload.zkEncrypted) return cloudPayload;
  if (!_vaultCryptoKey) throw new Error('Unlock vault to decrypt cloud-synced data.');
  return decryptWithKey(_vaultCryptoKey, { iv: cloudPayload.iv, ct: cloudPayload.ct });
}

export function scrubSensitiveTextForAI(text = '') {
  if (!text) return '';
  return String(text)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/(?:\+?\d{1,3}[\s-]?)?\(?\d{3}\)?[\s-]?\d{3,4}[\s-]?\d{3,4}/g, '[REDACTED_PHONE]')
    .replace(/\b\d{7,20}\b/g, '[REDACTED_ID]')
    .replace(
      /\b(to|from|transfer(?:\s+to|\s+from)?|payee|beneficiary|remitter|acct|account)\s*[:#\-]?\s*[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2}/g,
      '$1 [REDACTED_PARTY]'
    );
}</pre>
    </div>
  </div>
  <script>
    document.getElementById('copyBtn').addEventListener('click', () => {
      navigator.clipboard?.writeText(document.getElementById('modCode').textContent);
    });
  </script>
</body>
</html>