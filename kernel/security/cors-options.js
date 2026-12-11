/**
 * Markova OS — Shared Strict CORS & Express Security Header Helper (INSA VAPT Compliance)
 * Replaces permissive `app.use(cors())` across internal Express services.
 */

const DEFAULT_ALLOWED_ORIGINS = [
  'https://app.markova.tech',
  'https://markova.tech',
  'https://admin.markova.tech',
  'http://localhost:5173',
  'http://localhost:3000',
  'http://localhost:8000',
];

function getAllowedOrigins() {
  if (process.env.ALLOWED_ORIGINS) {
    return process.env.ALLOWED_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return DEFAULT_ALLOWED_ORIGINS;
}

function buildCorsOptions() {
  const allowedOrigins = getAllowedOrigins();
  const isProd = process.env.NODE_ENV === 'production';

  return {
    origin(origin, callback) {
      // Allow server-to-server requests with no Origin header (e.g. api-gateway -> internal service)
      if (!origin) return callback(null, true);
      if (allowedOrigins.includes(origin)) return callback(null, true);
      if (!isProd && (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:'))) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'x-company-id',
      'x-tenant-id',
      'x-markova-env',
      'Accept',
      'Origin',
      'Idempotency-Key',
      'x-api-key',
      'x-service-auth',
      'x-gateway-sig',
      'x-gateway-timestamp',
      'x-markova-csrf',
    ],
  };
}

function applyExpressSecurityHeaders(app) {
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
}

module.exports = {
  buildCorsOptions,
  applyExpressSecurityHeaders,
  getAllowedOrigins,
};
