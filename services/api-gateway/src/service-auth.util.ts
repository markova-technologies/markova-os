import * as crypto from 'crypto';

const BANNED_SECRETS = new Set([
  'markova-service-auth-secret-change-in-prod',
  'changeme',
  'dev-secret',
  'secret',
  'mk_stream_sec',
  'mk_whsec_default',
]);

/**
 * Fail-closed SERVICE_AUTH_SECRET loader (P0-SEC-009 / F-09 / ADR-04).
 */
export function getRequiredServiceAuthSecret(): string {
  const secret = (process.env.SERVICE_AUTH_SECRET || '').trim();
  if (!secret || secret.length < 32 || BANNED_SECRETS.has(secret)) {
    throw new Error(
      'FATAL [P0-SEC-009]: SERVICE_AUTH_SECRET must be set (>= 32 chars, non-default). Refusing fail-open startup.',
    );
  }
  return secret;
}

/**
 * HMAC service-to-service auth header (matches kernel/identity/service-auth.js).
 * Format: `Service {serviceName}:{timestamp}:{signature}`
 */
export function generateServiceAuthHeader(serviceName: string): string {
  const secret = getRequiredServiceAuthSecret();
  const timestamp = Date.now().toString();
  const payload = `${serviceName}:${timestamp}`;
  const signature = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');
  return `Service ${serviceName}:${timestamp}:${signature}`;
}
