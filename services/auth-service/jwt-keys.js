const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const KEYS_DIR = path.join(__dirname, 'keys');
const PRIVATE_KEY_PATH = path.join(KEYS_DIR, 'private.pem');
const PUBLIC_KEY_PATH = path.join(KEYS_DIR, 'public.pem');

function decodeKeyEnv(b64Name, rawName) {
  const b64 = (process.env[b64Name] || '').trim();
  if (b64) {
    return Buffer.from(b64, 'base64').toString('utf8');
  }
  const raw = (process.env[rawName] || '').trim();
  if (raw) {
    return raw.replace(/\\n/g, '\n');
  }
  return null;
}

/**
 * Persistent RS256 Key & RFC 7517 JWKS Manager (P0-DEF-022 / F-23 / ADR-02).
 * - Production: Requires env-injected JWT_PRIVATE_KEY_B64 (or JWT_PRIVATE_KEY); fails closed if missing.
 * - Supports zero-downtime key rotation via JWT_KEY_ID and optional JWT_PUBLIC_KEY_PREVIOUS_B64.
 */
class JwtKeyManager {
  constructor() {
    this.privateKey = null;
    this.publicKey = null;
    this.previousPublicKey = null;
    this.kid = (process.env.JWT_KEY_ID || 'mk-key-2026-11').trim();
    this.previousKid = (process.env.JWT_KEY_ID_PREVIOUS || 'mk-key-prev').trim();
    this.ensureKeysExist();
  }

  ensureKeysExist() {
    const envPrivate = decodeKeyEnv('JWT_PRIVATE_KEY_B64', 'JWT_PRIVATE_KEY');
    const envPublic = decodeKeyEnv('JWT_PUBLIC_KEY_B64', 'JWT_PUBLIC_KEY');
    this.previousPublicKey = decodeKeyEnv('JWT_PUBLIC_KEY_PREVIOUS_B64', 'JWT_PUBLIC_KEY_PREVIOUS');

    if (envPrivate) {
      this.privateKey = envPrivate;
      this.publicKey =
        envPublic ||
        crypto.createPublicKey(envPrivate).export({ type: 'spki', format: 'pem' }).toString();
      console.log(`✅ Loaded persistent RS256 JWT keys from environment (kid=${this.kid})`);
      return;
    }

    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'FATAL [F-23]: JWT_PRIVATE_KEY_B64 (or JWT_PRIVATE_KEY) must be configured in production. Refusing ephemeral disk key generation.'
      );
    }

    if (fs.existsSync(PRIVATE_KEY_PATH) && fs.existsSync(PUBLIC_KEY_PATH)) {
      this.privateKey = fs.readFileSync(PRIVATE_KEY_PATH, 'utf8');
      this.publicKey = fs.readFileSync(PUBLIC_KEY_PATH, 'utf8');
      console.log(`✅ Loaded local dev RSA keys from disk (kid=${this.kid})`);
      return;
    }

    this.generateDevKeys();
  }

  generateDevKeys() {
    console.log('Generating ephemeral RSA-2048 dev keys for non-production environment...');
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    this.privateKey = privateKey;
    this.publicKey = publicKey;

    try {
      if (!fs.existsSync(KEYS_DIR)) {
        fs.mkdirSync(KEYS_DIR, { recursive: true });
      }
      fs.writeFileSync(PRIVATE_KEY_PATH, privateKey, { mode: 0o600 });
      fs.writeFileSync(PUBLIC_KEY_PATH, publicKey, { mode: 0o644 });
    } catch (err) {
      // Non-root read-only container filesystem in CI/test: keep keys in memory
      console.warn('Notice: Could not persist dev keys to disk, keeping in memory:', err.message);
    }
  }

  getPrivateKey() {
    return this.privateKey;
  }

  getPublicKey() {
    return this.publicKey;
  }

  getKeyId() {
    return this.kid;
  }

  getVerificationKeys() {
    const keys = [this.publicKey];
    if (this.previousPublicKey) keys.push(this.previousPublicKey);
    return keys;
  }

  getJwks() {
    const jwks = [];
    const primaryJwk = crypto.createPublicKey(this.publicKey).export({ format: 'jwk' });
    jwks.push({ ...primaryJwk, kid: this.kid, use: 'sig', alg: 'RS256' });

    if (this.previousPublicKey) {
      const prevJwk = crypto.createPublicKey(this.previousPublicKey).export({ format: 'jwk' });
      jwks.push({ ...prevJwk, kid: this.previousKid, use: 'sig', alg: 'RS256' });
    }

    return { keys: jwks };
  }
}

module.exports = new JwtKeyManager();
