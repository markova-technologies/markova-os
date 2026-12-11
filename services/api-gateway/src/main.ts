import './tracing'; // Must be the absolute first import for OpenTelemetry
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { getRequiredServiceAuthSecret } from './service-auth.util';
const { createProxyMiddleware } = require('http-proxy-middleware');
import rateLimit from 'express-rate-limit';

async function bootstrap() {
  // Fail-closed startup validation (P0-SEC-009 / F-09)
  getRequiredServiceAuthSecret();

  // Proxy gateway: do not parse bodies here — multipart uploads and raw streams
  // must reach upstream services intact (express-http-proxy streams them).
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  // Hardened INSA/OWASP HTTP Security Headers (HSTS, CSP, Frameguard, Referrer-Policy, Permissions-Policy)
  const helmet = require('helmet');
  app.use(
    helmet({
      hsts: {
        maxAge: 31536000,
        includeSubDomains: true,
        preload: true,
      },
      frameguard: { action: 'deny' },
      noSniff: true,
      hidePoweredBy: true,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
        },
      },
    }),
  );
  app.use((_req: any, res: any, next: any) => {
    res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=(self), payment=()');
    res.removeHeader('X-Powered-By');
    next();
  });

  // Trust reverse proxy hops (gateway=0 direct / 1 behind Render / 2 behind Cloudflare+Render)
  const trustProxyHops =
    process.env.TRUST_PROXY_HOPS !== undefined && process.env.TRUST_PROXY_HOPS !== ''
      ? Number(process.env.TRUST_PROXY_HOPS)
      : 1;
  const expressApp = app.getHttpAdapter().getInstance();
  if (expressApp && typeof expressApp.set === 'function') {
    expressApp.set('trust proxy', Number.isFinite(trustProxyHops) ? trustProxyHops : 1);
    expressApp.disable('x-powered-by');
  }

  // CORS configuration: whitelist dashboard and production domains with ALLOWED_ORIGINS env
  const defaultOrigins = [
    'https://app.markova.tech',
    'https://markova.tech',
    'https://admin.markova.tech',
    'http://localhost:5173',
    'http://localhost:3000',
    'http://localhost:8000',
  ];
  const envOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map((s) => s.trim())
    : defaultOrigins;

  app.enableCors({
    origin: (origin, callback) => {
      if (
        !origin ||
        envOrigins.includes(origin) ||
        (process.env.NODE_ENV !== 'production' && (origin.includes('localhost') || origin.includes('127.0.0.1')))
      ) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization', 'x-company-id', 'x-tenant-id', 'x-markova-env', 'Accept', 'Origin', 'Idempotency-Key', 'x-api-key', 'x-markova-csrf'],
    exposedHeaders: ['x-request-id', 'Idempotency-Key'],
  });

  // Strict per-IP rate limiting on authentication & contact endpoints (A5 / A6)
  const authLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
  });
  app.use(
    /^\/(v1|api)\/(auth\/(login|register|refresh|refresh-token|exchange-supabase|workspace-login|admin\/login)|clients\/(login|register))\/?$/i,
    authLimiter,
  );

  const contactLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
  });
  app.use(/^\/api\/contact\/?$/i, contactLimiter);

  // Global rate limiting middleware
  app.use(
    rateLimit({
      windowMs: 15 * 60 * 1000, // 15 minutes
      max: 1000, // limit each IP to 1000 requests per windowMs
      validate: { xForwardedForHeader: false },
    })
  );

  const port = process.env.PORT || 8000;
  await app.listen(port);

  // Hardened WebSocket Upgrade Allowlist & Origin Check (A1.2 / INSA-GAP-01)
  // Non-upgrade HTTP requests to /ws/* fall through to AuthMiddleware default-deny (403/404).
  const WS_ALLOWED: RegExp[] = [
    /^\/ws\/flow-monitor\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    /^\/ws\/agent-test\/[A-Za-z0-9_-]{16,128}$/,
  ];
  const wsProxy = createProxyMiddleware({
    target: process.env.ORCHESTRATOR_URL || 'http://orchestrator:6000',
    changeOrigin: true,
    ws: true,
  });
  const httpServer = app.getHttpServer();
  httpServer.on('upgrade', (req: any, socket: any, head: any) => {
    const rawPath = String(req.url || '').split('?')[0];
    const canonical = rawPath.replace(/\/{2,}/g, '/');
    const origin = req.headers.origin as string | undefined;
    const originOk =
      !origin ||
      envOrigins.includes(origin) ||
      (process.env.NODE_ENV !== 'production' && /localhost|127\.0\.0\.1/.test(origin));
    if (!originOk || rawPath !== canonical || !WS_ALLOWED.some((r) => r.test(canonical))) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    for (const h of [
      'x-service-auth',
      'x-gateway-sig',
      'x-gateway-timestamp',
      'x-tenant-id',
      'x-company-id',
      'x-user-id',
      'x-role',
      'x-admin-role',
      'x-permissions',
      'x-subscription-plan',
      'x-markova-env',
      'x-impersonator-id',
    ]) {
      delete req.headers[h];
    }
    (wsProxy as any).upgrade(req, socket, head);
  });

  console.log(`📡 API Gateway listening on port ${port}`);
}
bootstrap();
