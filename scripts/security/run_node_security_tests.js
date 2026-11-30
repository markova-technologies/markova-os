#!/usr/bin/env node
/**
 * MARKOVA OS V1 — Automated Node.js P0 Security Regression Suite
 * Validates:
 *   - SEC-TC-13: safe-http.js SSRF IPv4/IPv6/CGNAT/metadata/hex/302 redirect blocking
 *   - SEC-TC-12: service-auth.js fail-closed startup, HMAC signing, 60s replay window, rotation
 *   - SEC-TC-15: secret-vault.js AES-256-GCM + HKDF tenant isolation & secret masking
 *   - SEC-TC-02: totp.util.js RFC 6238 generation & verification
 */

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const {
  isPrivateOrRestrictedIp,
  validateAndResolveWebhookUrl,
  safeHttpRequest,
} = require(path.join(ROOT, 'kernel/security/safe-http.js'));
const serviceAuth = require(path.join(ROOT, 'kernel/identity/service-auth.js'));
const { LocalVault, maskSecret, isMaskedPlaceholder } = require(path.join(ROOT, 'kernel/identity/secret-vault.js'));
const totp = require(path.join(ROOT, 'services/auth-service/totp.util.js'));

const TEST_SECRET = 'TEST_ONLY_SERVICE_AUTH_SECRET_0123456789abcdef0123456789abcdef';
const PREV_SECRET = 'TEST_ONLY_PREVIOUS_AUTH_SECRET_fedcba9876543210fedcba9876543210';
const TEST_VAULT_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

function invokeGuard(headers) {
  let statusCode = 200;
  let body = null;
  let nextCalled = false;
  const req = { headers };
  const res = {
    status(code) {
      statusCode = code;
      return {
        json(payload) {
          body = payload;
          return res;
        },
      };
    },
  };
  serviceAuth.guard(req, res, () => {
    nextCalled = true;
  });
  return { statusCode, body, nextCalled, identity: req.serviceIdentity };
}

async function testSsrfGuard() {
  const blockedIps = [
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '100.127.255.254',
    '0.0.0.0',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '::ffff:6440:0001',
  ];
  for (const ip of blockedIps) {
    assert.strictEqual(isPrivateOrRestrictedIp(ip), true, `Expected IP ${ip} to be blocked as private/restricted`);
  }

  const allowedIps = ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111'];
  for (const ip of allowedIps) {
    assert.strictEqual(isPrivateOrRestrictedIp(ip), false, `Expected public IP ${ip} to be allowed`);
  }

  const blockedUrls = [
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'http://100.64.0.1/internal',
    'http://127.0.0.1:5001/health',
    'http://0x7f000001/',
    'http://2130706433/',
    'http://localhost:8000/health',
    'file:///etc/passwd',
    'gopher://127.0.0.1:6379/_INFO',
  ];
  for (const badUrl of blockedUrls) {
    const check = await validateAndResolveWebhookUrl(badUrl, { requireHttps: false });
    assert.strictEqual(check.valid, false, `Expected adversarial URL ${badUrl} to be blocked, got ${JSON.stringify(check)}`);
  }

  // Enforce HTTPS-only when requireHttps=true
  const httpCheck = await validateAndResolveWebhookUrl('http://example.com/webhook', { requireHttps: true });
  assert.strictEqual(httpCheck.valid, false, 'Expected plain HTTP to be rejected when requireHttps=true');

  // Verify safeHttpRequest blocks loopback 302 redirect server
  const server = http.createServer((_req, res) => {
    res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    let blocked = false;
    try {
      await safeHttpRequest({ url: `http://127.0.0.1:${port}/trap`, method: 'POST', data: {}, requireHttps: false });
    } catch (err) {
      blocked = err.code === 'SSRF_BLOCKED';
    }
    assert.strictEqual(blocked, true, 'Expected loopback 302 redirect trap to throw SSRF_BLOCKED');
  } finally {
    server.close();
  }

  console.log('[PASS] SEC-TC-13: safe-http.js SSRF guard (IPv4, hex-IPv6, CGNAT, metadata, redirects)');
}

function testServiceAuth() {
  // 1. Fail-closed on missing, short, or banned default secret
  delete process.env.SERVICE_AUTH_SECRET;
  assert.throws(() => serviceAuth.validateConfig(), /SERVICE_AUTH_SECRET/);

  process.env.SERVICE_AUTH_SECRET = 'markova-service-auth-secret-change-in-prod';
  assert.throws(() => serviceAuth.validateConfig(), /SERVICE_AUTH_SECRET/);

  process.env.SERVICE_AUTH_SECRET = 'short-secret';
  assert.throws(() => serviceAuth.validateConfig(), /SERVICE_AUTH_SECRET/);

  // 2. Valid generateHeader & Express guard
  process.env.SERVICE_AUTH_SECRET = TEST_SECRET;
  delete process.env.SERVICE_AUTH_SECRET_PREVIOUS;
  serviceAuth.validateConfig();

  const headerVal = serviceAuth.generateHeader('api-gateway');
  assert.ok(headerVal.startsWith('Service api-gateway:'), 'Header must match Service format');

  const ok = invokeGuard({ 'x-service-auth': headerVal });
  assert.strictEqual(ok.nextCalled, true, `Expected guard to allow valid header, got ${JSON.stringify(ok)}`);
  assert.strictEqual(ok.identity.name, 'api-gateway');

  // 3. Tampered signature MUST fail with 401
  const tampered = invokeGuard({ 'x-service-auth': `${headerVal.slice(0, -4)}0000` });
  assert.strictEqual(tampered.nextCalled, false);
  assert.strictEqual(tampered.statusCode, 401);

  // 4. Replay > 60s old MUST fail with 401
  const oldTs = String(Date.now() - 75000);
  const oldSig = crypto.createHmac('sha256', TEST_SECRET).update(`api-gateway:${oldTs}`).digest('hex');
  const stale = invokeGuard({ 'x-service-auth': `Service api-gateway:${oldTs}:${oldSig}` });
  assert.strictEqual(stale.nextCalled, false);
  assert.strictEqual(stale.statusCode, 401);

  // 5. Dual-key rotation support via SERVICE_AUTH_SECRET_PREVIOUS
  process.env.SERVICE_AUTH_SECRET = PREV_SECRET;
  const oldKeyHeader = serviceAuth.generateHeader('orchestrator');
  process.env.SERVICE_AUTH_SECRET = TEST_SECRET;
  process.env.SERVICE_AUTH_SECRET_PREVIOUS = PREV_SECRET;
  const rotOk = invokeGuard({ 'x-service-auth': oldKeyHeader });
  assert.strictEqual(rotOk.nextCalled, true, 'Previous rotation key must verify during rotation window');

  console.log('[PASS] SEC-TC-12: service-auth.js fail-closed config, HMAC, 60s replay window & rotation');
}

async function testVaultAndMasking() {
  process.env.VAULT_MASTER_KEY = TEST_VAULT_KEY;
  const vault = new LocalVault(null);

  const secret = 'Bearer FLAG{TENANT_A_VAULT_KEY_8820}';
  const ct = await vault.encryptEnvelope(TENANT_A, secret);
  assert.ok(ct.startsWith('v1:gcm:'), `Ciphertext must start with v1:gcm:, got ${ct}`);
  assert.strictEqual(await vault.decryptEnvelope(TENANT_A, ct), secret, 'Same-tenant decrypt must succeed');

  // Cross-tenant decrypt MUST throw (GCM auth tag failure)
  let crossTenantFailed = false;
  try {
    await vault.decryptEnvelope(TENANT_B, ct);
  } catch (_err) {
    crossTenantFailed = true;
  }
  assert.strictEqual(crossTenantFailed, true, 'Cross-tenant decrypt MUST fail GCM authentication tag check');

  // Secret masking & overwrite guard
  const masked = maskSecret('sk-test-secret9999');
  assert.strictEqual(masked, '••••9999');
  assert.strictEqual(isMaskedPlaceholder(masked), true);
  assert.strictEqual(isMaskedPlaceholder('sk-real-new-key'), false);

  console.log('[PASS] SEC-TC-15 (Node): LocalVault AES-256-GCM+HKDF tenant isolation & secret masking');
}

function testTotp() {
  const secret = totp.generateTotpSecret();
  assert.ok(secret.length >= 16, 'Generated TOTP base32 secret must be >= 16 chars');
  const code = totp.generateTotp(secret);
  assert.match(code, /^\d{6}$/, 'TOTP code must be 6 digits');
  assert.strictEqual(totp.verifyTotp(secret, code), true, 'Valid TOTP code must verify');
  const wrong = code === '000000' ? '111111' : '000000';
  assert.strictEqual(totp.verifyTotp(secret, wrong), false, 'Wrong TOTP code must fail');
  const uri = totp.buildOtpAuthUri('secops@markova-ops.test', secret);
  assert.ok(uri.startsWith('otpauth://totp/'), 'Must build standard otpauth URI');

  console.log('[PASS] SEC-TC-02 (TOTP): RFC 6238 generation, verification, and otpauth URI');
}

async function main() {
  await testSsrfGuard();
  testServiceAuth();
  await testVaultAndMasking();
  testTotp();
  console.log('\nALL NODE P0 SECURITY TESTS PASSED!');
}

main().catch((err) => {
  console.error('NODE SECURITY TEST FAILED:', err);
  process.exit(1);
});
