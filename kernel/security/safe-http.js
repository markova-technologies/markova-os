/**
 * Markova OS — Socket-Pinned SSRF-Safe HTTP Client (P0-SEC-010 / F-10 / ADR-06)
 * ──────────────────────────────────────────────────────────────────────────────
 * Controls enforced on EVERY outbound webhook / customer HTTP request:
 *   1. HTTPS-only in production (`NODE_ENV === 'production'`).
 *   2. Dual-format IPv4 (dotted-decimal + hex-word) & full IPv6 CIDR blocklist:
 *      0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10 (CGNAT/Render mesh), 127.0.0.0/8,
 *      169.254.0.0/16 (AWS/GCP/Render metadata), 172.16.0.0/12, 192.168.0.0/16,
 *      224.0.0.0/4, ::1, ::, ::ffff:0:0/96, deprecated ::ipv4, fe80::/10, fc00::/7, ff00::/8.
 *   3. Socket-level IP pinning via custom http.Agent / https.Agent `lookup` callback
 *      (eliminates TTL=0 DNS-rebinding TOCTOU while keeping TLS SNI hostname validation).
 *   4. maxRedirects: 0 (defeats HTTP 301/302/307/308 redirect SSRF).
 *   5. Bounded timeout (8000ms) and response payload cap (256 KB).
 */

const dns = require('dns').promises;
const http = require('http');
const https = require('https');
const axios = require('axios');

const MAX_RESPONSE_BYTES = 262_144; // 256 KB
const DEFAULT_TIMEOUT_MS = 8_000;

function decodeIpv4Octets(str) {
  if (!str || typeof str !== 'string') return null;
  const s = str.trim().toLowerCase();

  // 1. Standard dotted-decimal IPv4
  const dotMatch = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotMatch) {
    const octets = dotMatch.slice(1).map(Number);
    return octets.every((o) => o <= 255) ? octets : null;
  }

  // 2. Colon-hex IPv4 words from WHATWG URL / IPv6 canonicalization (e.g. 7f00:1, a9fe:a9fe)
  const hexMatch = s.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMatch) {
    const high = parseInt(hexMatch[1], 16);
    const low = parseInt(hexMatch[2], 16);
    if (isNaN(high) || isNaN(low) || high > 0xffff || low > 0xffff) return null;
    return [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff];
  }

  return null;
}

function isRestrictedIpv4(a, b, c, d) {
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0) return true;                          // 0.0.0.0/8
  if (a === 10) return true;                         // 10.0.0.0/8 (RFC 1918)
  if (a === 127) return true;                        // 127.0.0.0/8 (Loopback)
  if (a === 169 && b === 254) return true;           // 169.254.0.0/16 (Link-Local / Cloud Metadata)
  if (a === 172 && b >= 16 && b <= 31) return true;  // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 168) return true;           // 192.168.0.0/16 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Render internal mesh)
  if (a === 192 && b === 0 && c === 0) return true;  // 192.0.0.0/24 (IETF Protocol)
  if (a === 192 && b === 0 && c === 2) return true;  // 192.0.2.0/24 (TEST-NET-1)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (Benchmarking)
  if (a >= 224) return true;                         // 224.0.0.0/4+ (Multicast & Reserved)
  return false;
}

function isPrivateOrRestrictedIp(ip) {
  if (!ip || typeof ip !== 'string') return true;
  const normalized = ip.toLowerCase().trim().replace(/^\[|\]$/g, '').split('%')[0];

  // Reject pure integer / hex / octal IPv4 obfuscations (e.g. 2130706433, 0x7f000001)
  if (/^(0x[0-9a-f]+|0[0-7]+|\d+)$/.test(normalized)) {
    return true;
  }

  // 1. Direct IPv4
  const directIpv4 = decodeIpv4Octets(normalized);
  if (directIpv4 && normalized.includes('.')) {
    return isRestrictedIpv4(...directIpv4);
  }

  // 2. IPv4-mapped IPv6 (::ffff:127.0.0.1, ::ffff:7f00:1, 0:0:0:0:0:ffff:...)
  if (
    normalized.startsWith('::ffff:') ||
    normalized.startsWith('0:0:0:0:0:ffff:') ||
    normalized.startsWith('0000:0000:0000:0000:0000:ffff:')
  ) {
    const rest = normalized.slice(normalized.indexOf('ffff:') + 5);
    const octets = decodeIpv4Octets(rest);
    if (!octets) return true; // Fail closed
    return isRestrictedIpv4(...octets);
  }

  // 3. Deprecated IPv4-compatible IPv6 (::127.0.0.1 or ::7f00:1)
  if (
    (normalized.startsWith('::') && !normalized.startsWith('::ffff:')) ||
    normalized.startsWith('0:0:0:0:0:0:') ||
    normalized.startsWith('0000:0000:0000:0000:0000:0000:')
  ) {
    if (normalized === '::1' || normalized === '::' || /^(0|:)*1$/.test(normalized) || /^[0:]+$/.test(normalized)) {
      return true;
    }
    const rest = normalized.startsWith('::')
      ? normalized.slice(2)
      : normalized.replace(/^(?:0000|0):(?:0000|0):(?:0000|0):(?:0000|0):(?:0000|0):(?:0000|0):/, '');
    if (decodeIpv4Octets(rest)) {
      return true; // Deprecated IPv4-compatible format always blocked
    }
  }

  // 4. Standard IPv6 reserved ranges
  if (normalized === '::1' || normalized === '::') return true;
  if (/^(0|:)*1$/.test(normalized) || /^[0:]+$/.test(normalized)) return true;
  if (/^fe[89ab]/i.test(normalized)) return true;     // fe80::/10 link-local
  if (/^f[cd]/i.test(normalized)) return true;        // fc00::/7 ULA private
  if (/^ff/i.test(normalized)) return true;           // ff00::/8 multicast
  if (normalized.startsWith('2001:db8:') || normalized.startsWith('2001:0db8:')) return true;
  if (normalized.startsWith('64:ff9b:')) return true; // NAT64 well-known prefix

  return false;
}

function isAllowedTestMockHost(hostname) {
  if (process.env.NODE_ENV === 'production') return false;
  const allowRaw = (process.env.ALLOW_TEST_WEBHOOK_HOSTS || '').trim();
  if (!allowRaw) return false;
  const allowed = allowRaw.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  return allowed.includes(hostname.toLowerCase());
}

/**
 * Validates URL syntax, scheme, hostname, and resolves ALL A/AAAA DNS records.
 * Returns { valid, parsed, pinnedAddress, family, reason }.
 */
async function validateAndResolveWebhookUrl(urlString, options = {}) {
  const requireHttps =
    options.requireHttps !== undefined
      ? options.requireHttps
      : process.env.NODE_ENV === 'production';

  try {
    if (!urlString || typeof urlString !== 'string' || urlString.length > 2048) {
      return { valid: false, reason: 'Invalid or oversized URL' };
    }

    const parsed = new URL(urlString);
    const allowedProtocols = requireHttps ? ['https:'] : ['https:', 'http:'];
    if (!allowedProtocols.includes(parsed.protocol)) {
      return {
        valid: false,
        reason: requireHttps
          ? 'Only HTTPS webhook URLs are permitted in production'
          : 'Unsupported URL protocol',
      };
    }

    if (parsed.username || parsed.password) {
      return { valid: false, reason: 'Embedded credentials in URL are not permitted' };
    }

    const cleanHostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (isAllowedTestMockHost(cleanHostname)) {
      const addrs = await dns.lookup(cleanHostname, { all: true, verbatim: true });
      if (!addrs || addrs.length === 0) return { valid: false, reason: 'DNS resolution failed' };
      return { valid: true, parsed, pinnedAddress: addrs[0].address, family: addrs[0].family };
    }

    if (
      cleanHostname === 'localhost' ||
      cleanHostname.endsWith('.localhost') ||
      cleanHostname.endsWith('.local') ||
      cleanHostname.endsWith('.internal') ||
      cleanHostname === 'metadata.google.internal' ||
      cleanHostname === 'metadata'
    ) {
      return { valid: false, reason: 'Internal or loopback hostnames are blocked' };
    }

    if (isPrivateOrRestrictedIp(cleanHostname)) {
      return { valid: false, reason: 'Private, loopback, or metadata IP addresses are blocked' };
    }

    const addresses = await dns.lookup(cleanHostname, { all: true, verbatim: true });
    if (!addresses || addresses.length === 0) {
      return { valid: false, reason: 'Hostname could not be resolved' };
    }

    // Fail closed if ANY A/AAAA record resolves to a restricted subnet
    for (const addr of addresses) {
      if (isPrivateOrRestrictedIp(addr.address)) {
        return { valid: false, reason: `Resolved IP ${addr.address} is in a restricted range` };
      }
    }

    return {
      valid: true,
      parsed,
      pinnedAddress: addresses[0].address,
      family: addresses[0].family,
    };
  } catch (err) {
    return { valid: false, reason: err?.message || 'URL validation failed' };
  }
}

async function isSafeWebhookUrl(urlString, options = {}) {
  const res = await validateAndResolveWebhookUrl(urlString, options);
  return res.valid;
}

/**
 * Executes an outbound HTTP/HTTPS request with socket-level IP pinning and maxRedirects: 0.
 */
async function safeHttpRequest({
  url,
  method = 'POST',
  headers = {},
  data,
  timeout = DEFAULT_TIMEOUT_MS,
  maxContentLength = MAX_RESPONSE_BYTES,
  requireHttps,
}) {
  const check = await validateAndResolveWebhookUrl(url, { requireHttps });
  if (!check.valid) {
    const err = new Error(`SSRF Blocked: ${check.reason}`);
    err.code = 'SSRF_BLOCKED';
    throw err;
  }

  const { pinnedAddress, family, parsed } = check;
  const pinnedLookup = (_hostname, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    if (opts && opts.all) {
      return callback(null, [{ address: pinnedAddress, family }]);
    }
    return callback(null, pinnedAddress, family);
  };

  const httpAgent = new http.Agent({ lookup: pinnedLookup, keepAlive: false });
  const httpsAgent = new https.Agent({
    lookup: pinnedLookup,
    servername: parsed.hostname, // Preserve TLS SNI validation on pinned IP
    keepAlive: false,
  });

  try {
    const response = await axios({
      method,
      url,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Markova-Webhook-Client/2.1',
        ...headers,
      },
      data,
      timeout,
      maxRedirects: 0, // Block HTTP 301/302/307/308 redirect SSRF
      maxContentLength,
      maxBodyLength: maxContentLength,
      httpAgent,
      httpsAgent,
      validateStatus: (status) => status >= 200 && status < 300,
    });
    return response;
  } catch (err) {
    const status = err?.response?.status;
    if (status && status >= 300 && status < 400) {
      const redirErr = new Error(
        `SSRF Blocked: Webhook redirects (HTTP ${status}) are not permitted; specify the final destination URL.`
      );
      redirErr.code = 'SSRF_REDIRECT_BLOCKED';
      throw redirErr;
    }
    throw err;
  } finally {
    httpAgent.destroy();
    httpsAgent.destroy();
  }
}

module.exports = {
  decodeIpv4Octets,
  isRestrictedIpv4,
  isPrivateOrRestrictedIp,
  validateAndResolveWebhookUrl,
  isSafeWebhookUrl,
  safeHttpRequest,
  MAX_RESPONSE_BYTES,
};
