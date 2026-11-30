const crypto = require('crypto');

const BANNED_SECRETS = new Set([
  'markova-service-auth-secret-change-in-prod',
  'changeme',
  'dev-secret',
  'secret',
  'mk_stream_sec',
  'mk_whsec_default',
]);

/**
 * Fail-closed Service-to-Service HMAC Authentication (P0-SEC-009 / F-09 / ADR-04).
 * - Zero hardcoded fallback secrets.
 * - 60-second replay window.
 * - Supports zero-downtime key rotation via SERVICE_AUTH_SECRET_PREVIOUS.
 */
class ServiceAuth {
  _resolveSecrets() {
    const primary = (process.env.SERVICE_AUTH_SECRET || '').trim();
    if (!primary || primary.length < 32 || BANNED_SECRETS.has(primary)) {
      throw new Error(
        'FATAL [P0-SEC-009]: SERVICE_AUTH_SECRET must be set (>= 32 chars, non-default). Refusing fail-open startup.'
      );
    }
    const previous = (process.env.SERVICE_AUTH_SECRET_PREVIOUS || '').trim();
    return previous && previous.length >= 32 && !BANNED_SECRETS.has(previous)
      ? [primary, previous]
      : [primary];
  }

  validateConfig() {
    this._resolveSecrets();
    return true;
  }

  /**
   * Format: `Service {serviceName}:{timestampMs}:{hmacHex}`
   */
  generateHeader(serviceName) {
    const [secret] = this._resolveSecrets();
    const timestamp = Date.now().toString();
    const payload = `${serviceName}:${timestamp}`;
    const signature = crypto
      .createHmac('sha256', secret)
      .update(payload)
      .digest('hex');
    return `Service ${serviceName}:${timestamp}:${signature}`;
  }

  _timingSafeHexEqual(aHex, bHex) {
    if (!aHex || !bHex || aHex.length !== bHex.length) return false;
    if (!/^[0-9a-fA-F]+$/.test(aHex) || !/^[0-9a-fA-F]+$/.test(bHex)) return false;
    const a = Buffer.from(aHex, 'hex');
    const b = Buffer.from(bHex, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /**
   * Express middleware protecting internal endpoints.
   * Rejects missing, malformed, expired (>60s), or invalid HMAC signatures.
   */
  guard(req, res, next) {
    let secrets;
    try {
      secrets = this._resolveSecrets();
    } catch (err) {
      console.error(err.message);
      return res.status(503).json({ error: 'Service authentication misconfigured' });
    }

    const authHeader = req.headers['x-service-auth'];
    if (!authHeader || !authHeader.startsWith('Service ')) {
      return res.status(401).json({ error: 'Service Authentication required for internal endpoint' });
    }

    try {
      const parts = authHeader.slice('Service '.length).split(':');
      if (parts.length !== 3) {
        return res.status(401).json({ error: 'Malformed service auth header' });
      }

      const [serviceName, timestamp, providedSignature] = parts;
      const tsNum = Number(timestamp);
      if (!serviceName || !Number.isFinite(tsNum)) {
        return res.status(401).json({ error: 'Malformed service auth timestamp' });
      }

      // Strict 60-second replay window (ADR-04)
      const timeDiff = Math.abs(Date.now() - tsNum);
      if (timeDiff > 60 * 1000) {
        return res.status(401).json({ error: 'Service authentication token expired' });
      }

      const payload = `${serviceName}:${timestamp}`;
      const matched = secrets.some((sec) => {
        const expected = crypto.createHmac('sha256', sec).update(payload).digest('hex');
        return this._timingSafeHexEqual(providedSignature, expected);
      });

      if (!matched) {
        return res.status(401).json({ error: 'Invalid service authentication signature' });
      }

      req.serviceIdentity = { name: serviceName };
      return next();
    } catch (err) {
      console.error('ServiceAuth Error:', err.message);
      return res.status(401).json({ error: 'Service authentication failed' });
    }
  }

  inject(axiosConfig, sourceServiceName) {
    const headers = axiosConfig.headers || {};
    headers['x-service-auth'] = this.generateHeader(sourceServiceName);
    return { ...axiosConfig, headers };
  }
}

const instance = new ServiceAuth();
// Bind guard so Express `app.use(serviceAuth.guard)` preserves `this`
instance.guard = instance.guard.bind(instance);
module.exports = instance;
