// ==========================================
// crypto.js — Zero-Knowledge Vault (Web Crypto: PBKDF2 + AES-256-GCM)
// ==========================================
// Loaded as a plain classic script (NOT type="module") so its globals are
// visible to storage.js / app.js / supabase.js, which call it as
// window.VitiCrypto.<method>(...). Must load before those files.

// Shared, crash-proof wrapper around lucide.createIcons(). Every render
// function across the app calls this instead of lucide.createIcons()
// directly, so that if the Lucide script ever fails to load (CDN outage,
// a blocked host, a bad integrity hash, an offline first-load, etc.) icons
// just don't render — nothing throws, and nothing downstream (like the
// vault boot check) gets skipped because of it. Defined here, first, so
// every later script can rely on it existing.
window.safeLucideRefresh = function () {
  try {
    if (typeof lucide !== 'undefined' && lucide.createIcons) {
      lucide.createIcons();
    }
  } catch (e) {
    console.warn('Lucide icon refresh failed:', e);
  }
};

(function () {
  const PBKDF2_ITERATIONS = 600000; // OWASP-recommended minimum for PBKDF2-HMAC-SHA256
  const SALT_BYTES = 16;
  const IV_BYTES = 12;

  // In-memory only — never written to storage. Cleared on lock().
  let _cryptoKey = null;
  let _saltB64 = null;
  let _iterations = null;

  function bytesToBase64(bytes) {
    let binary = '';
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
    return btoa(binary);
  }

  function base64ToBytes(b64) {
    const binary = atob(b64);
    const arr = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) arr[i] = binary.charCodeAt(i);
    return arr;
  }

  async function deriveAesKey(passcode, saltBytes, iterations) {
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

  function isUnlocked() {
    return Boolean(_cryptoKey);
  }

  // Called two ways by app.js:
  //   unlockWithPasscode(pass)                       -> first-time setup or re-key: mints a NEW salt
  //   unlockWithPasscode(pass, saltB64, iterations)   -> unlocking an existing vault: reuses its salt
  async function unlockWithPasscode(passcode, saltB64, iterations) {
    const pass = (passcode || '').trim();
    if (pass.length < 6) throw new Error('Passcode must be at least 6 characters.');

    let saltBytes;
    let iterCount;
    if (saltB64) {
      saltBytes = base64ToBytes(saltB64);
      iterCount = iterations || PBKDF2_ITERATIONS;
    } else {
      saltBytes = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
      iterCount = PBKDF2_ITERATIONS;
    }

    const key = await deriveAesKey(pass, saltBytes, iterCount);
    // Only commit state after derivation succeeds.
    _cryptoKey = key;
    _saltB64 = bytesToBase64(saltBytes);
    _iterations = iterCount;
    return true;
  }

  function lock() {
    _cryptoKey = null;
    _saltB64 = null;
    _iterations = null;
  }

  // Returns a self-contained envelope: salt + iterations travel WITH the
  // ciphertext so the same object can be dropped straight into localStorage
  // or a Supabase row and still be decryptable later (or on another device)
  // once the matching passcode re-derives the key.
  async function encryptPayload(payloadObj) {
    if (!_cryptoKey) throw new Error('Vault is locked; cannot encrypt data.');
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES)); // fresh IV every call — never reuse with AES-GCM
    const enc = new TextEncoder();
    const cipherBuffer = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv }, _cryptoKey, enc.encode(JSON.stringify(payloadObj))
    );
    return {
      zkEncrypted: true,
      v: 1,
      kdf: 'PBKDF2-SHA256',
      saltB64: _saltB64,
      iterations: _iterations,
      iv: bytesToBase64(iv),
      ct: bytesToBase64(cipherBuffer)
    };
  }

  // Decrypts using whichever key is CURRENTLY unlocked in memory. AES-GCM's
  // built-in auth tag means a wrong passcode simply makes this throw — no
  // separate "verifier" needed, and callers already catch this to show
  // "Incorrect vault passcode".
  async function decryptPayload(envelope) {
    if (!_cryptoKey) throw new Error('Vault is locked; cannot decrypt data.');
    if (!envelope || !envelope.iv || !envelope.ct) throw new Error('Invalid encrypted envelope.');
    const iv = base64ToBytes(envelope.iv);
    const ct = base64ToBytes(envelope.ct);
    let plainBuffer;
    try {
      plainBuffer = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, _cryptoKey, ct);
    } catch (err) {
      const wrapped = new Error('Incorrect vault passcode (AES-GCM authentication failed).');
      wrapped.name = 'VaultKeyMismatchError';
      wrapped.isKeyMismatch = true;
      wrapped.cause = err;
      throw wrapped;
    }
    return JSON.parse(new TextDecoder().decode(plainBuffer));
  }

  // Read-only check: does this passcode decrypt the given LOCAL envelope?
  // Derives a throwaway key and never touches the live _cryptoKey, so it's
  // safe to call even while the vault is already unlocked — e.g. to confirm
  // a re-typed passcode before wrapping it for biometric unlock.
  async function verifyPasscode(passcode, envelope) {
    if (!envelope || !envelope.saltB64 || !envelope.iv || !envelope.ct) return false;
    try {
      const saltBytes = base64ToBytes(envelope.saltB64);
      const key = await deriveAesKey((passcode || '').trim(), saltBytes, envelope.iterations || PBKDF2_ITERATIONS);
      const iv = base64ToBytes(envelope.iv);
      const ct = base64ToBytes(envelope.ct);
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
      return true;
    } catch (e) {
      return false;
    }
  }

  function isEncryptedEnvelope(obj) {
    return Boolean(
      obj && typeof obj === 'object' &&
      obj.zkEncrypted === true &&
      typeof obj.iv === 'string' &&
      typeof obj.ct === 'string'
    );
  }

  // Best-effort client-side PII redaction applied to ledger text before it
  // is sent to the Gemini API (see ai.js). Not cryptographic — just keeps
  // obvious emails/phone numbers/long ID numbers/named transfer parties out
  // of third-party AI requests.
  function scrubSensitiveTextForAI(text) {
    if (!text) return '';
    return String(text)
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
      .replace(/(?:\+?\d{1,3}[\s-]?)?\(?\d{3}\)?[\s-]?\d{3,4}[\s-]?\d{3,4}/g, '[REDACTED_PHONE]')
      .replace(/\b\d{7,20}\b/g, '[REDACTED_ID]')
      .replace(
        /\b(to|from|transfer(?:\s+to|\s+from)?|payee|beneficiary|remitter|acct|account)\s*[:#-]?\s*[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2}/g,
        '$1 [REDACTED_PARTY]'
      );
  }

  window.VitiCrypto = {
    isUnlocked,
    unlockWithPasscode,
    lock,
    encryptPayload,
    decryptPayload,
    verifyPasscode,
    isEncryptedEnvelope,
    scrubSensitiveTextForAI
  };
})();
