import * as crypto from 'crypto';
import * as jwt from 'jsonwebtoken';
import axios from 'axios';

interface CachedJwks {
  keys: Map<string, crypto.KeyObject>;
  fetchedAt: number;
}

const JWKS_TTL_MS = 15 * 60 * 1000;
let jwksCache: CachedJwks | null = null;

function resolveCertsUrl(): string | null {
  if (process.env.CLOUDFLARE_ACCESS_JWKS_URI) {
    return process.env.CLOUDFLARE_ACCESS_JWKS_URI.trim();
  }
  const teamDomain = (process.env.CLOUDFLARE_TEAM_DOMAIN || process.env.CF_TEAM_DOMAIN || '').trim();
  if (!teamDomain) return null;
  const host = teamDomain.includes('.') ? teamDomain : `${teamDomain}.cloudflareaccess.com`;
  return `https://${host.replace(/^https?:\/\//, '').replace(/\/+$/, '')}/cdn-cgi/access/certs`;
}

async function fetchJwks(forceRefresh = false): Promise<Map<string, crypto.KeyObject>> {
  const now = Date.now();
  if (!forceRefresh && jwksCache && now - jwksCache.fetchedAt < JWKS_TTL_MS) {
    return jwksCache.keys;
  }

  const url = resolveCertsUrl();
  if (!url) {
    throw new Error('CLOUDFLARE_TEAM_DOMAIN or CLOUDFLARE_ACCESS_JWKS_URI is not configured');
  }

  const resp = await axios.get(url, { timeout: 4000 });
  const rawKeys = resp.data?.keys;
  if (!Array.isArray(rawKeys) || rawKeys.length === 0) {
    throw new Error('Cloudflare Access certs endpoint returned no JWKS keys');
  }

  const keyMap = new Map<string, crypto.KeyObject>();
  for (const jwk of rawKeys) {
    if (jwk.kid && jwk.kty === 'RSA') {
      const keyObj = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      keyMap.set(jwk.kid, keyObj);
    }
  }

  jwksCache = { keys: keyMap, fetchedAt: now };
  return keyMap;
}

/**
 * Cryptographically verifies Cloudflare Zero Trust `cf-access-jwt-assertion` (P0-SEC-007 / F-07).
 * Rejects spoofed headers, unsigned/HS256 tokens, wrong audience, or expired assertions.
 */
export async function verifyCloudflareAccessAssertion(
  assertion: string | undefined,
): Promise<{ valid: boolean; email?: string; sub?: string; error?: string }> {
  const isProd = process.env.NODE_ENV === 'production';
  const authMode = (process.env.AUTH_MODE || 'hybrid').toLowerCase();
  const expectedAud = (process.env.CLOUDFLARE_ACCESS_AUD || '').trim();

  // Air-gapped self-hosted on-premise banks (AUTH_MODE=local) do not route through Cloudflare SaaS edge
  if (authMode === 'local' && !expectedAud) {
    return { valid: true };
  }

  if (!expectedAud) {
    if (isProd) {
      return { valid: false, error: 'Forbidden: CLOUDFLARE_ACCESS_AUD is not configured in production' };
    }
    return { valid: true };
  }

  if (!assertion || typeof assertion !== 'string') {
    return { valid: false, error: 'Forbidden: Cloudflare Access Zero Trust assertion missing' };
  }

  try {
    const decodedHeader = jwt.decode(assertion, { complete: true }) as any;
    const alg = decodedHeader?.header?.alg;
    const kid = decodedHeader?.header?.kid;
    if (alg !== 'RS256' || !kid) {
      return { valid: false, error: 'Forbidden: Invalid Cloudflare Access JWT header' };
    }

    let keys = await fetchJwks(false);
    let pubKey = keys.get(kid);
    if (!pubKey) {
      keys = await fetchJwks(true);
      pubKey = keys.get(kid);
    }
    if (!pubKey) {
      return { valid: false, error: 'Forbidden: Unknown Cloudflare Access signing key (kid)' };
    }

    const pem = pubKey.export({ type: 'spki', format: 'pem' }).toString();
    const verified = jwt.verify(assertion, pem, {
      algorithms: ['RS256'],
      audience: expectedAud,
    }) as any;

    return { valid: true, email: verified.email, sub: verified.sub };
  } catch (err: any) {
    return { valid: false, error: `Forbidden: Invalid Cloudflare Access JWT (${err?.message || 'verify failed'})` };
  }
}

export function resetCloudflareJwksCache(): void {
  jwksCache = null;
}
