const crypto = require('crypto');
const { promisify } = require('util');
const hkdf = promisify(crypto.hkdf);

const V1_PREFIX = 'v1:gcm:';
const V1_SALT = Buffer.from('markova-vault-v1', 'utf8');

class VaultInterface {
  async getSecret(companyId, keyName) { throw new Error('Not implemented'); }
  async setSecret(companyId, keyName, value) { throw new Error('Not implemented'); }
  async rotateSecret(companyId, keyName, newValue) { throw new Error('Not implemented'); }
  async deleteSecret(companyId, keyName) { throw new Error('Not implemented'); }
}

function maskSecret(plaintext) {
  if (!plaintext || typeof plaintext !== 'string') return '';
  if (plaintext.startsWith('••••')) return plaintext;
  const trimmed = plaintext.trim();
  if (trimmed.length <= 4) return '••••••••';
  return `••••${trimmed.slice(-4)}`;
}

function isMaskedPlaceholder(value) {
  return typeof value === 'string' && value.trim().startsWith('••••');
}

/**
 * Unified In-Database & Envelope LocalVault (AES-256-GCM + per-tenant HKDF-SHA256)
 * Byte-compatible with Python `services/orchestrator/crypto.py` (`v1:gcm:<iv>:<tag>:<ct>`) (P0-SEC-012 / F-12 / ADR-05).
 */
class LocalVault extends VaultInterface {
  constructor(pool = null) {
    super();
    this.pool = pool;

    const rawKey = (process.env.VAULT_MASTER_KEY || '').trim();
    if (!rawKey) {
      throw new Error(
        'FATAL [P0-SEC-012]: VAULT_MASTER_KEY environment variable is not set. ' +
        'Generate a 32-byte hex key (64 hex chars) before starting the service.'
      );
    }
    const keyBuf = Buffer.from(rawKey, 'hex');
    if (keyBuf.length < 32) {
      throw new Error('FATAL [P0-SEC-012]: VAULT_MASTER_KEY must be at least 32 bytes (64 hex characters).');
    }
    this.masterKey = keyBuf.subarray(0, 32);
  }

  /**
   * Canonical v1 per-tenant key derivation (byte-identical to Python orchestrator/crypto.py).
   * HKDF-SHA256(masterKey, salt="markova-vault-v1", info="tenant:<companyId>", length=32)
   */
  async _deriveTenantKeyV1(companyId) {
    if (!companyId) throw new Error('LocalVault: companyId is required for per-tenant key derivation');
    const derived = await hkdf(
      'sha256',
      this.masterKey,
      V1_SALT,
      Buffer.from(`tenant:${String(companyId)}`, 'utf8'),
      32
    );
    return Buffer.from(derived);
  }

  // Legacy derivation for pre-existing secret_vault rows
  async _deriveKeyLegacy(companyId) {
    const derived = await hkdf(
      'sha256',
      this.masterKey,
      Buffer.alloc(0),
      `markova-vault:${companyId}`,
      32
    );
    return Buffer.from(derived);
  }

  /**
   * Encrypts any string into portable `v1:gcm:<iv_b64>:<tag_b64>:<ct_b64>` envelope.
   */
  async encryptEnvelope(companyId, plaintext) {
    if (plaintext === null || plaintext === undefined) return plaintext;
    const key = await this._deriveTenantKeyV1(companyId);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${V1_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
  }

  /**
   * Decrypts a `v1:gcm:` envelope strictly under `companyId` (cross-tenant decrypt throws GCM auth error!).
   */
  async decryptEnvelope(companyId, envelope) {
    if (!envelope || typeof envelope !== 'string') return envelope;
    if (!envelope.startsWith(V1_PREFIX)) {
      throw new Error('LocalVault: unsupported ciphertext envelope format');
    }
    const body = envelope.slice(V1_PREFIX.length);
    const [ivB64, tagB64, ctB64] = body.split(':');
    if (!ivB64 || !tagB64 || ctB64 === undefined) {
      throw new Error('LocalVault: malformed v1:gcm envelope');
    }
    const key = await this._deriveTenantKeyV1(companyId);
    const iv = Buffer.from(ivB64, 'base64');
    const tag = Buffer.from(tagB64, 'base64');
    const ct = Buffer.from(ctB64, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ct), decipher.final()]);
    return decrypted.toString('utf8');
  }

  async _encrypt(companyId, text) {
    const key = await this._deriveTenantKeyV1(companyId);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return {
      encryptedValue: `v1:${encrypted}:${authTag}`,
      iv: iv.toString('hex'),
    };
  }

  async _decrypt(companyId, encryptedValue, ivHex) {
    if (encryptedValue.startsWith(V1_PREFIX)) {
      return this.decryptEnvelope(companyId, encryptedValue);
    }
    const isV1 = encryptedValue.startsWith('v1:');
    const raw = isV1 ? encryptedValue.slice(3) : encryptedValue;
    const [encryptedText, authTagHex] = raw.split(':');
    const key = isV1 ? await this._deriveTenantKeyV1(companyId) : await this._deriveKeyLegacy(companyId);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
    let decrypted = decipher.update(encryptedText, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  }

  async getSecret(companyId, keyName) {
    const result = await this.pool.query(
      'SELECT encrypted_value, iv FROM secret_vault WHERE company_id = $1 AND key_name = $2',
      [companyId, keyName]
    );
    if (result.rows.length === 0) return null;
    const row = result.rows[0];
    return this._decrypt(companyId, row.encrypted_value, row.iv);
  }

  async setSecret(companyId, keyName, value) {
    const { encryptedValue, iv } = await this._encrypt(companyId, value);
    await this.pool.query(
      `INSERT INTO secret_vault (company_id, key_name, encrypted_value, iv)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (company_id, key_name)
       DO UPDATE SET encrypted_value = $3, iv = $4, updated_at = CURRENT_TIMESTAMP`,
      [companyId, keyName, encryptedValue, iv]
    );
  }

  async rotateSecret(companyId, keyName, newValue, auditLogger = null, ctx = null) {
    if (auditLogger && ctx) {
      await auditLogger.logSecurityEvent(
        ctx,
        'SECRET_ROTATED',
        'secret_vault',
        keyName,
        `Key '${keyName}' rotated for tenant ${companyId}`
      );
    }
    return this.setSecret(companyId, keyName, newValue);
  }

  async deleteSecret(companyId, keyName) {
    await this.pool.query(
      'DELETE FROM secret_vault WHERE company_id = $1 AND key_name = $2',
      [companyId, keyName]
    );
  }
}

class AWSVault extends VaultInterface {}
class AzureVault extends VaultInterface {}

module.exports = {
  VaultInterface,
  LocalVault,
  AWSVault,
  AzureVault,
  maskSecret,
  isMaskedPlaceholder,
  V1_PREFIX,
};
