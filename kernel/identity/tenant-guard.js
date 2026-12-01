const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const SecurityContext = require('./security-context');
const serviceAuth = require('./service-auth');
const { runWithTenantContext } = require('./rls-pool');

const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://auth-service:5001';
const JWKS_TTL_MS = 5 * 60 * 1000;

let jwksByKid = new Map();
let fallbackPublicKey = null;
let jwksFetchedAt = 0;

async function refreshJwks(force = false) {
  const now = Date.now();
  if (!force && jwksFetchedAt > 0 && now - jwksFetchedAt < JWKS_TTL_MS) {
    return;
  }
  if (process.env.AUTH_PUBLIC_KEY) {
    fallbackPublicKey = process.env.AUTH_PUBLIC_KEY.replace(/\\n/g, '\n');
  }
  try {
    const resp = await axios.get(`${AUTH_SERVICE_URL}/v1/auth/.well-known/jwks.json`, { timeout: 3500 });
    const keys = resp.data?.keys;
    if (Array.isArray(keys) && keys.length > 0) {
      const next = new Map();
      for (const jwk of keys) {
        if (jwk.kid && jwk.kty === 'RSA') {
          const pem = crypto.createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' }).toString();
          next.set(jwk.kid, pem);
          if (!fallbackPublicKey) fallbackPublicKey = pem;
        }
      }
      if (next.size > 0) {
        jwksByKid = next;
        jwksFetchedAt = now;
        return;
      }
    }
  } catch {}

  try {
    const resp = await axios.get(`${AUTH_SERVICE_URL}/v1/auth/public-key`, { timeout: 3500 });
    if (resp.data?.publicKey) {
      fallbackPublicKey = resp.data.publicKey;
      if (resp.data.kid) jwksByKid.set(resp.data.kid, resp.data.publicKey);
      jwksFetchedAt = now;
    }
  } catch (err) {
    if (!fallbackPublicKey && jwksByKid.size === 0) {
      throw new Error('Authentication JWKS unavailable');
    }
  }
}

async function verifyBearerRs256(token) {
  const decodedHeader = jwt.decode(token, { complete: true });
  const alg = decodedHeader?.header?.alg;
  const kid = decodedHeader?.header?.kid;
  if (alg !== 'RS256') {
    throw new Error('Only RS256 Markova JWTs are accepted');
  }
  await refreshJwks(false);
  let pubKey = (kid && jwksByKid.get(kid)) || fallbackPublicKey;
  if (kid && !jwksByKid.has(kid)) {
    await refreshJwks(true);
    pubKey = jwksByKid.get(kid) || fallbackPublicKey;
  }
  if (!pubKey) throw new Error('No RSA public key available');
  try {
    return jwt.verify(token, pubKey, { algorithms: ['RS256'] });
  } catch (err) {
    await refreshJwks(true);
    const refreshed = (kid && jwksByKid.get(kid)) || fallbackPublicKey;
    if (!refreshed || refreshed === pubKey) throw err;
    return jwt.verify(token, refreshed, { algorithms: ['RS256'] });
  }
}

function timingSafeHexEqual(aHex, bHex) {
  if (!aHex || !bHex || aHex.length !== bHex.length) return false;
  if (!/^[0-9a-fA-F]+$/.test(aHex) || !/^[0-9a-fA-F]+$/.test(bHex)) return false;
  return crypto.timingSafeEqual(Buffer.from(aHex, 'hex'), Buffer.from(bHex, 'hex'));
}

/**
 * Fail-closed Internal Tenant Context Guard (P0-SEC-009 / F-09 / F-23).
 * Accepts ONLY:
 *   1. Cryptographically signed API Gateway / internal service headers (`x-gateway-sig` + 60s window), OR
 *   2. Valid RS256 Markova JWT verified via JWKS (`kid` rotation-aware).
 * Zero hardcoded fallback secrets, zero demo-token bypasses, zero unsigned dev header trust.
 */
async function TenantGuard(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    let context = null;

    const headerTenantId = req.headers['x-tenant-id'] || req.headers['x-company-id'];
    const sig = req.headers['x-gateway-sig'];

    if (headerTenantId && sig) {
      const secrets = serviceAuth._resolveSecrets();
      const tenantId = headerTenantId;
      const userId = req.headers['x-user-id'] || 'api-key-auth';
      const ts = req.headers['x-gateway-timestamp'];

      if (!ts || !Number.isFinite(Number(ts))) {
        return res.status(401).json({ error: 'Missing or invalid gateway timestamp' });
      }
      if (Math.abs(Date.now() - Number(ts)) > 60_000) {
        return res.status(401).json({ error: 'Gateway signature expired' });
      }

      const expectedPayload = `${tenantId}:${userId}:${ts}`;
      const matched = secrets.some((sec) => {
        const expectedSig = crypto.createHmac('sha256', sec).update(expectedPayload).digest('hex');
        return timingSafeHexEqual(sig, expectedSig);
      });

      if (!matched) {
        console.error(`⚠️ TenantGuard: gateway signature mismatch for tenant ${tenantId}`);
        return res.status(401).json({ error: 'Invalid gateway signature' });
      }

      context = new SecurityContext({
        tenantId,
        userId,
        sessionId: req.headers['x-session-id'],
        role: req.headers['x-role'] || 'api',
        permissions: req.headers['x-permissions'] ? req.headers['x-permissions'].split(',') : ['*'],
        traceId: req.headers['x-request-id'] || req.headers['x-trace-id'],
      });
    } else if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      try {
        const decoded = await verifyBearerRs256(token);
        context = SecurityContext.fromJWT(decoded, req);
      } catch (jwtErr) {
        console.warn('TenantGuard RS256 token verification failed:', jwtErr.message);
        return res.status(401).json({ error: 'Unauthorized: Invalid token' });
      }
    }

    if (!context) {
      return res.status(401).json({ error: 'Unauthorized: Missing signed Security Context' });
    }

    context.validate();
    req.securityContext = context;

    req.withTenantDb = async (pool, callback) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.current_tenant', $1, true)", [context.tenantId]);
        const result = await callback(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    };

    return runWithTenantContext(context.tenantId, () => next());
  } catch (err) {
    console.error('TenantGuard Error:', err.message);
    return res.status(403).json({ error: 'Forbidden: Invalid Security Context' });
  }
}

module.exports = TenantGuard;
