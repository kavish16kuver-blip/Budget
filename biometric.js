// ==========================================
// biometric.js — Face/Fingerprint vault unlock (WebAuthn PRF)
// ==========================================
// Loaded as a plain classic script (NOT type="module"), same pattern as
// crypto.js — exposes window.VitiBiometric. Load order: after crypto.js,
// before app.js (app.js is the only caller).
//
// WHAT THIS ACTUALLY PROTECTS
// ----------------------------
// VitiLedger's AES-256 key is derived straight from your passcode via
// PBKDF2 (crypto.js) — there's no separate "vault key" sitting around to
// wrap. So biometric unlock works by wrapping your PASSCODE itself:
//   1. On enrollment, a platform passkey (Face ID / Windows Hello /
//      Android fingerprint, etc.) is created with the WebAuthn "prf"
//      extension, which lets the authenticator hand back a stable,
//      device- and biometric-gated secret on demand.
//   2. That secret is run through HKDF to make an AES-256-GCM key, which
//      encrypts your passcode. The encrypted blob + credential id are
//      stored in IndexedDB — never the passcode in the clear, and nothing
//      that ever leaves this device.
//   3. Unlocking re-runs the same WebAuthn ceremony (thumb/face scan),
//      re-derives the same AES key, decrypts the passcode, and hands it
//      to crypto.js's normal unlockWithPasscode() — nothing else about
//      the encryption pipeline changes.
//
// This is "OS biometric unlocks the app" convenience, the same trust model
// as any password manager's biometric unlock: whoever can pass your
// device's biometric/screen-lock check can unlock the vault. Your passcode
// keeps working everywhere — this is purely additive — and turning
// biometrics off (disable(), below) removes that access immediately.
// Requires a secure context (https://, or http://localhost for testing).

(function () {
  const DB_NAME = 'vl_biometric_db';
  const DB_VERSION = 1;
  const STORE = 'credential';
  const RECORD_ID = 'default';
  const RP_NAME = 'VitiLedger';
  // Fixed 16-byte user handle so re-enrolling replaces the old resident
  // credential on the platform side instead of piling up duplicates.
  const FIXED_USER_ID = new TextEncoder().encode('vitiledger-vault');
  // Fixed, app-specific PRF salt. Not a secret — it's a domain separator so
  // VitiLedger's derived secret differs from any other site using PRF on
  // the same passkey. Changing this string invalidates existing enrollments.
  const PRF_SALT = new TextEncoder().encode('VitiLedger-vault-passcode-wrap-v1');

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

  function openDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) { reject(new Error('IndexedDB is not available in this browser.')); return; }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    });
  }

  async function idbGet() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(RECORD_ID);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbSet(record) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(record, RECORD_ID);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function idbClear() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(RECORD_ID);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  // Best-effort pre-check only — a definite "no" here means hide the button,
  // but a "yes" doesn't guarantee PRF itself is supported (that's only
  // knowable by actually trying, which enroll() does).
  async function isPlatformAuthenticatorAvailable() {
    if (!window.isSecureContext || !window.PublicKeyCredential) return false;
    try {
      return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    } catch (e) {
      return false;
    }
  }

  async function hasBiometricUnlock() {
    try {
      return Boolean(await idbGet());
    } catch (e) {
      return false;
    }
  }

  function randomChallenge() {
    return crypto.getRandomValues(new Uint8Array(32));
  }

  async function deriveWrapKey(prfBytes) {
    const ikm = await crypto.subtle.importKey('raw', prfBytes, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('vitiledger-biometric-wrap') },
      ikm,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  function extractPrfBytes(cred) {
    const results = cred.getClientExtensionResults && cred.getClientExtensionResults();
    return (results && results.prf && results.prf.results && results.prf.results.first) || null;
  }

  // Registers a platform passkey, then immediately runs a get() in the same
  // flow to pull the actual PRF bytes — some browsers only confirm
  // prf.enabled at create() time and only hand back the value on a get().
  async function enroll(passcode) {
    const pass = (passcode || '').trim();
    if (!pass) throw new Error('Enter your vault passcode first.');
    if (!(await isPlatformAuthenticatorAvailable())) {
      throw new Error('No device biometric/screen-lock authenticator found.');
    }

    const created = await navigator.credentials.create({
      publicKey: {
        rp: { name: RP_NAME },
        user: { id: FIXED_USER_ID, name: 'vitiledger-vault', displayName: 'VitiLedger Vault' },
        challenge: randomChallenge(),
        pubKeyCredParams: [{ alg: -7, type: 'public-key' }, { alg: -257, type: 'public-key' }],
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
        attestation: 'none',
        extensions: { prf: {} }
      }
    });
    if (!created) throw new Error('Biometric setup was cancelled.');

    const createResults = created.getClientExtensionResults && created.getClientExtensionResults();
    if (!createResults || !createResults.prf || createResults.prf.enabled === false) {
      throw new Error('This device/browser does not support biometric vault unlock yet.');
    }

    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge: randomChallenge(),
        allowCredentials: [{ id: created.rawId, type: 'public-key' }],
        userVerification: 'required',
        extensions: { prf: { eval: { first: PRF_SALT } } }
      }
    });
    const prfBytes = extractPrfBytes(assertion);
    if (!prfBytes) throw new Error('Biometric setup failed — no key material returned. Try again, or stick with your passcode.');

    const wrapKey = await deriveWrapKey(new Uint8Array(prfBytes));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapKey, new TextEncoder().encode(pass));

    await idbSet({
      credentialIdB64: bytesToBase64(new Uint8Array(created.rawId)),
      iv: bytesToBase64(iv),
      ct: bytesToBase64(ct),
      createdAt: new Date().toISOString()
    });
    return true;
  }

  // Runs the biometric prompt and returns the decrypted passcode (a plain
  // string) for the caller to feed into VitiCrypto.unlockWithPasscode().
  async function unlock() {
    const record = await idbGet();
    if (!record) throw new Error('Biometric unlock is not set up on this device.');

    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge: randomChallenge(),
        allowCredentials: [{ id: base64ToBytes(record.credentialIdB64), type: 'public-key' }],
        userVerification: 'required',
        extensions: { prf: { eval: { first: PRF_SALT } } }
      }
    });
    const prfBytes = extractPrfBytes(assertion);
    if (!prfBytes) throw new Error('Biometric unlock failed — use your passcode instead.');

    const wrapKey = await deriveWrapKey(new Uint8Array(prfBytes));
    try {
      const plainBuffer = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: base64ToBytes(record.iv) }, wrapKey, base64ToBytes(record.ct)
      );
      return new TextDecoder().decode(plainBuffer);
    } catch (err) {
      throw new Error('Biometric unlock failed — use your passcode instead.');
    }
  }

  async function disable() {
    await idbClear();
  }

  window.VitiBiometric = {
    isPlatformAuthenticatorAvailable,
    hasBiometricUnlock,
    enroll,
    unlock,
    disable
  };
})();
