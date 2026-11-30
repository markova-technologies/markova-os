#!/usr/bin/env node
/**
 * Markova OS — Secure Platform Operator Bootstrap CLI (P0-AUTH-001 / F-01 / F-30)
 * Seeds or resets a platform_admins account with bcrypt(12) + RFC 6238 TOTP MFA.
 *
 * Usage:
 *   DIRECT_DATABASE_URL="postgresql://..." node scripts/bootstrap-platform-admin.js <email> <password> [name]
 */
const { Pool } = require('pg');
const bcrypt = require('../services/auth-service/node_modules/bcrypt');
const { generateTotpSecret, buildOtpAuthUri } = require('../services/auth-service/totp.util');

async function main() {
  const [email, password, name = 'Markova CTO'] = process.argv.slice(2);
  const dbUrl = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;
  if (!dbUrl || !email || !password || password.length < 14) {
    console.error('Usage: DIRECT_DATABASE_URL=... node scripts/bootstrap-platform-admin.js <email> <password>=14chars [name]');
    process.exit(1);
  }

  const pool = new Pool({
    connectionString: dbUrl,
    ssl: dbUrl.includes('localhost') || dbUrl.includes('127.0.0.1') ? false : { rejectUnauthorized: false },
  });

  try {
    const hash = await bcrypt.hash(password, 12);
    const totpSecret = generateTotpSecret();
    let storedTotp = totpSecret;
    if (process.env.VAULT_MASTER_KEY) {
      const { LocalVault } = require('../kernel/identity/secret-vault');
      const vault = new LocalVault(pool);
      storedTotp = await vault.encryptEnvelope('platform-admins', totpSecret);
    }
    const res = await pool.query(
      `INSERT INTO public.platform_admins (email, name, password_hash, role, totp_secret_enc, totp_enabled, is_active)
       VALUES ($1, $2, $3, 'SUPER_ADMIN', $4, TRUE, TRUE)
       ON CONFLICT (email) DO UPDATE
       SET password_hash = EXCLUDED.password_hash, totp_secret_enc = EXCLUDED.totp_secret_enc, totp_enabled = TRUE, is_active = TRUE, updated_at = NOW()
       RETURNING id, email, role`,
      [email.trim().toLowerCase(), name, hash, storedTotp]
    );
    const admin = res.rows[0];
    console.log('✅ Platform operator provisioned:', admin);
    console.log('🔐 Enroll this TOTP URI in your authenticator app (shown once):');
    console.log(buildOtpAuthUri(admin.email, totpSecret));
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Bootstrap failed:', err.message);
  process.exit(1);
});
