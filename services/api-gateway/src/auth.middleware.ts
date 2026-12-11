import { Injectable, NestMiddleware, HttpStatus } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import * as crypto from 'crypto';
import * as jwt from 'jsonwebtoken';
import { createClient } from 'redis';
import axios from 'axios';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { RateLimiterService } from './rate-limiter.service';
import { generateServiceAuthHeader, getRequiredServiceAuthSecret } from './service-auth.util';
import { verifyCloudflareAccessAssertion } from './cloudflare-access.util';

/**
 * Complete V1 Route Permission Map (P0-SEC-009 / F-28).
 * Any authenticated /v1/* route not listed below is DENIED by default for non-owner roles.
 */
const ROUTE_PERMISSION_MAP: Array<{ pattern: RegExp; method?: string; permission: string }> = [
  // Self-service auth & workspace session routes (any authenticated tenant member)
  { pattern: /^\/v1\/auth\/(me|logout|switch-workspace|sessions)(\/.*)?$/, permission: '__authenticated__' },
  { pattern: /^\/v1\/users\/me(\/.*)?$/, permission: '__authenticated__' },
  { pattern: /^\/v1\/users\/accept-invite$/, method: 'POST', permission: '__authenticated__' },
  { pattern: /^\/v1\/sessions(\/.*)?$/, permission: '__authenticated__' },
  { pattern: /^\/v1\/notifications(\/.*)?$/, permission: '__authenticated__' },
  { pattern: /^\/v1\/onboarding(\/.*)?$/, permission: '__authenticated__' },

  // Agents & Agent Studio
  { pattern: /^\/v1\/studio-data(\/.*)?$/, method: 'GET', permission: 'agents:read' },
  { pattern: /^\/v1\/agents(\/.*)?$/, method: 'POST', permission: 'agents:create' },
  { pattern: /^\/v1\/agents(\/.*)?$/, method: 'PUT', permission: 'agents:update' },
  { pattern: /^\/v1\/agents(\/.*)?$/, method: 'PATCH', permission: 'agents:update' },
  { pattern: /^\/v1\/agents(\/.*)?$/, method: 'DELETE', permission: 'agents:delete' },
  { pattern: /^\/v1\/agents(\/.*)?$/, method: 'GET', permission: 'agents:read' },
  { pattern: /^\/v1\/teams(\/.*)?$/, method: 'GET', permission: 'agents:read' },
  { pattern: /^\/v1\/teams(\/.*)?$/, permission: 'agents:update' },

  // Knowledge & RAG
  { pattern: /^\/v1\/knowledge\/search$/, method: 'POST', permission: 'knowledge:read' },
  { pattern: /^\/v1\/knowledge(\/.*)?$/, method: 'POST', permission: 'knowledge:create' },
  { pattern: /^\/v1\/knowledge(\/.*)?$/, method: 'PUT', permission: 'knowledge:update' },
  { pattern: /^\/v1\/knowledge(\/.*)?$/, method: 'DELETE', permission: 'knowledge:delete' },
  { pattern: /^\/v1\/knowledge(\/.*)?$/, method: 'GET', permission: 'knowledge:read' },

  // Webhook Tools & Outbound Webhooks
  { pattern: /^\/v1\/tools(\/.*)?$/, method: 'GET', permission: 'agents:read' },
  { pattern: /^\/v1\/tools(\/.*)?$/, method: 'POST', permission: 'agents:update' },
  { pattern: /^\/v1\/tools(\/.*)?$/, method: 'PUT', permission: 'agents:update' },
  { pattern: /^\/v1\/tools(\/.*)?$/, method: 'PATCH', permission: 'agents:update' },
  { pattern: /^\/v1\/tools(\/.*)?$/, method: 'DELETE', permission: 'agents:delete' },
  { pattern: /^\/v1\/webhooks(\/.*)?$/, method: 'GET', permission: 'integrations:read' },
  { pattern: /^\/v1\/webhooks(\/.*)?$/, permission: 'integrations:create' },

  // Telephony, Calls, Campaigns & Providers
  { pattern: /^\/v1\/calls\/[^/]+\/(barge-in|release-barge-in|transfer)$/, method: 'POST', permission: 'calls:barge' },
  { pattern: /^\/v1\/calls\/[^/]+\/barge-status$/, method: 'GET', permission: 'calls:read' },
  { pattern: /^\/v1\/calls\/[^/]+\/recordings?$/, method: 'GET', permission: 'calls:download' },
  { pattern: /^\/v1\/calls(\/.*)?$/, method: 'GET', permission: 'calls:read' },
  { pattern: /^\/v1\/calls(\/.*)?$/, permission: 'calls:barge' },
  { pattern: /^\/v1\/campaigns(\/.*)?$/, method: 'GET', permission: 'calls:read' },
  { pattern: /^\/v1\/campaigns(\/.*)?$/, permission: 'agents:update' },
  { pattern: /^\/v1\/providers(\/.*)?$/, method: 'GET', permission: 'settings:read' },
  { pattern: /^\/v1\/providers(\/.*)?$/, permission: 'settings:write' },

  // Phone Numbers
  { pattern: /^\/v1\/(phone-)?numbers(\/.*)?$/, method: 'POST', permission: 'phone:create' },
  { pattern: /^\/v1\/(phone-)?numbers(\/.*)?$/, method: 'DELETE', permission: 'phone:delete' },
  { pattern: /^\/v1\/(phone-)?numbers(\/.*)?$/, method: 'GET', permission: 'phone:read' },

  // API Keys
  { pattern: /^\/v1\/(tenant\/)?keys(\/.*)?$/, method: 'POST', permission: 'keys:create' },
  { pattern: /^\/v1\/(tenant\/)?keys(\/.*)?$/, method: 'PATCH', permission: 'keys:delete' },
  { pattern: /^\/v1\/(tenant\/)?keys(\/.*)?$/, method: 'DELETE', permission: 'keys:delete' },
  { pattern: /^\/v1\/(tenant\/)?keys(\/.*)?$/, method: 'GET', permission: 'keys:read' },

  // Team, Users, Invitations, Roles & Departments
  { pattern: /^\/v1\/users\/invite$/, method: 'POST', permission: 'users:invite' },
  { pattern: /^\/v1\/users\/[^/]+\/role$/, method: 'PATCH', permission: 'users:manage_roles' },
  { pattern: /^\/v1\/users\/[^/]+$/, method: 'DELETE', permission: 'users:deactivate' },
  { pattern: /^\/v1\/users(\/.*)?$/, method: 'GET', permission: 'users:read' },
  { pattern: /^\/v1\/invitations(\/.*)?$/, method: 'GET', permission: 'users:read' },
  { pattern: /^\/v1\/invitations(\/.*)?$/, permission: 'users:invite' },
  { pattern: /^\/v1\/roles(\/.*)?$/, method: 'GET', permission: 'users:read' },
  { pattern: /^\/v1\/roles(\/.*)?$/, permission: 'users:manage_roles' },
  { pattern: /^\/v1\/departments(\/.*)?$/, method: 'GET', permission: 'users:read' },
  { pattern: /^\/v1\/departments(\/.*)?$/, permission: 'users:manage_roles' },

  // Analytics, Usage, Billing, CRM, White-Label & Governance
  { pattern: /^\/v1\/(stats|usage|analytics)(\/.*)?$/, method: 'GET', permission: 'analytics:read' },
  { pattern: /^\/v1\/billing(\/.*)?$/, method: 'GET', permission: 'billing:read' },
  { pattern: /^\/v1\/billing(\/.*)?$/, permission: 'billing:write' },
  { pattern: /^\/v1\/crm(\/.*)?$/, method: 'GET', permission: 'crm:read' },
  { pattern: /^\/v1\/crm(\/.*)?$/, permission: 'crm:write' },
  { pattern: /^\/v1\/(white-label|workflow-settings|workspace)(\/.*)?$/, method: 'GET', permission: 'settings:read' },
  { pattern: /^\/v1\/(white-label|workflow-settings|workspace)(\/.*)?$/, permission: 'settings:write' },
  { pattern: /^\/v1\/governance(\/.*)?$/, method: 'GET', permission: 'governance:read' },
  { pattern: /^\/v1\/governance(\/.*)?$/, permission: 'governance:write' },
  { pattern: /^\/(v1|api)\/privacy\/delete$/, method: 'POST', permission: 'settings:write' },
];

/**
 * Normalizes legacy `/api/*` paths to their canonical `/v1/*` equivalents so
 * `ROUTE_PERMISSION_MAP` enforces identical default-deny RBAC on both prefixes (RT-01).
 */
function normalizePathForRbac(cleanLowerPath: string): string | null {
  // Internal-only endpoint: NEVER callable externally under any prefix (/v1 or /api) (RT-01 / SH-02)
  if (/^\/(v1|api)(\/tenant)?\/keys\/verify(\/.*)?$/i.test(cleanLowerPath)) {
    return null;
  }

  if (cleanLowerPath.startsWith('/v1/')) return cleanLowerPath;
  if (!cleanLowerPath.startsWith('/api/')) return cleanLowerPath;

  return cleanLowerPath
    .replace(/^\/api\/builder(\/|$)/, '/v1$1')
    .replace(/^\/api\/tenant(\/|$)/, '/v1$1')
    .replace(/^\/api\/auth\/users(\/|$)/, '/v1/users$1')
    .replace(/^\/api\/auth\/invitations(\/|$)/, '/v1/invitations$1')
    .replace(/^\/api\/auth\/roles(\/|$)/, '/v1/roles$1')
    .replace(/^\/api\/auth\/departments(\/|$)/, '/v1/departments$1')
    .replace(/^\/api\/auth\/sessions(\/|$)/, '/v1/sessions$1')
    .replace(/^\/api(\/|$)/, '/v1$1');
}

const PLATFORM_ADMIN_ROLES = new Set(['SUPER_ADMIN', 'PLATFORM_ADMIN', 'SUPPORT_ADMIN', 'BILLING_ADMIN']);

@Injectable()
export class AuthMiddleware implements NestMiddleware {
  private redisClient: ReturnType<typeof createClient>;
  private TENANT_SERVICE_URL = process.env.TENANT_SERVICE_URL || 'http://tenant-service:5002';
  private authServiceUrl = process.env.AUTH_SERVICE_URL || 'http://auth-service:5001';
  private jwksByKid = new Map<string, string>();
  private fallbackPublicKey: string | null = null;
  private jwksFetchedAt = 0;
  private pool: Pool;

  constructor(private readonly rateLimiter: RateLimiterService) {
    const redisUrl =
      process.env.REDIS_URL ||
      `redis://${process.env.REDIS_HOST || 'redis'}:${process.env.REDIS_PORT || 6379}`;
    this.redisClient = createClient({ url: redisUrl });
    this.redisClient.on('error', (err) => console.error('Redis Gateway Error', err));
    this.redisClient.connect().catch((err) => console.error('Failed to connect to Redis from Gateway:', err));

    const dbUrl = process.env.DATABASE_URL || '';
    const isLocalDb =
      !dbUrl ||
      dbUrl.includes('localhost') ||
      dbUrl.includes('127.0.0.1') ||
      dbUrl.includes('@postgres:') ||
      dbUrl.includes('@pgbouncer:');
    this.pool = new Pool({
      connectionString: dbUrl,
      max: parseInt(process.env.DB_POOL_MAX || '4', 10),
      ssl: isLocalDb ? false : { rejectUnauthorized: false },
    });
  }

  private async refreshJwks(force = false): Promise<void> {
    const now = Date.now();
    if (!force && this.jwksFetchedAt > 0 && now - this.jwksFetchedAt < 5 * 60 * 1000) {
      return;
    }

    if (process.env.AUTH_PUBLIC_KEY) {
      this.fallbackPublicKey = process.env.AUTH_PUBLIC_KEY.replace(/\\n/g, '\n');
    }

    try {
      const resp = await axios.get(`${this.authServiceUrl}/v1/auth/.well-known/jwks.json`, { timeout: 3500 });
      const keys = resp.data?.keys;
      if (Array.isArray(keys) && keys.length > 0) {
        const nextMap = new Map<string, string>();
        for (const jwk of keys) {
          if (jwk.kid && jwk.kty === 'RSA') {
            const pem = crypto.createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' }).toString();
            nextMap.set(jwk.kid, pem);
            if (!this.fallbackPublicKey) this.fallbackPublicKey = pem;
          }
        }
        if (nextMap.size > 0) {
          this.jwksByKid = nextMap;
          this.jwksFetchedAt = now;
          return;
        }
      }
    } catch {
      // Fall back to /v1/auth/public-key if auth-service is mid-rollout
    }

    try {
      const resp = await axios.get(`${this.authServiceUrl}/v1/auth/public-key`, { timeout: 3500 });
      if (resp.data?.publicKey) {
        this.fallbackPublicKey = resp.data.publicKey;
        if (resp.data.kid) this.jwksByKid.set(resp.data.kid, resp.data.publicKey);
        this.jwksFetchedAt = now;
        return;
      }
    } catch {}

    if (!this.fallbackPublicKey && this.jwksByKid.size === 0) {
      throw new Error('Unable to retrieve auth JWKS public keys');
    }
  }

  private async verifyMarkovaRs256Jwt(token: string, kid?: string): Promise<any> {
    await this.refreshJwks(false);
    let pubKey = (kid && this.jwksByKid.get(kid)) || this.fallbackPublicKey;

    if (kid && !this.jwksByKid.has(kid)) {
      // Unknown kid — refresh JWKS once immediately to survive key rotation or auth-service restart (F-23)
      await this.refreshJwks(true);
      pubKey = this.jwksByKid.get(kid) || this.fallbackPublicKey;
    }

    if (!pubKey) {
      throw new Error('No RSA public key available for verification');
    }

    try {
      return jwt.verify(token, pubKey, { algorithms: ['RS256'] });
    } catch (err) {
      // Retry once after forced JWKS refresh in case auth-service rotated keys
      await this.refreshJwks(true);
      const refreshedKey = (kid && this.jwksByKid.get(kid)) || this.fallbackPublicKey;
      if (!refreshedKey || refreshedKey === pubKey) throw err;
      return jwt.verify(token, refreshedKey, { algorithms: ['RS256'] });
    }
  }

  async use(req: Request, res: Response, next: NextFunction) {
    // Canonicalize multi-slashes and case so case-insensitive NestJS/Express routes cannot bypass gates (SH-01)
    const path = (req.path || '/').replace(/\/{2,}/g, '/');
    const lowerPath = path.toLowerCase();

    const requestId = (req.headers['x-request-id'] as string) || uuidv4();
    req.headers['x-request-id'] = requestId;
    res.setHeader('x-request-id', requestId);

    // Security: Always strip client-supplied internal & privilege headers on EVERY request
    delete req.headers['x-gateway-sig'];
    delete req.headers['x-gateway-timestamp'];
    delete req.headers['x-role'];
    delete req.headers['x-admin-role'];
    delete req.headers['x-permissions'];
    delete req.headers['x-subscription-plan'];
    delete req.headers['x-service-auth'];
    delete req.headers['x-tenant-id'];
    delete req.headers['x-company-id'];
    delete req.headers['x-user-id'];
    delete req.headers['x-session-id'];
    delete req.headers['x-impersonator-id'];

    // Platform Admin Perimeter Check (F-01 + F-07 + SH-01): case-insensitive on BOTH /v1/admin/* AND /api/admin/*
    const isAdminLoginPath = /^\/(v1|api)\/auth\/admin\/login\/?$/.test(lowerPath);
    const isAdminProtectedPath =
      lowerPath.startsWith('/v1/admin') ||
      lowerPath.startsWith('/api/admin') ||
      lowerPath.startsWith('/v1/auth/admin') ||
      lowerPath.startsWith('/api/auth/admin');

    if (isAdminProtectedPath) {
      const cfResult = await verifyCloudflareAccessAssertion(
        req.headers['cf-access-jwt-assertion'] as string | undefined,
      );
      if (!cfResult.valid) {
        return res.status(HttpStatus.FORBIDDEN).json({
          error: cfResult.error || 'Forbidden: Zero Trust Network Access required.',
          requestId,
        });
      }
      // /v1/auth/admin/login authenticates platform_admins + TOTP inside auth-service after passing CF Access
      if (isAdminLoginPath) {
        return next();
      }
    }

    // 1. Public Paths (unauthenticated endpoints — telephony webhooks verify HMAC in orchestrator)
    const publicPaths = [
      /^\/api\/auth\/register$/,
      /^\/api\/auth\/login$/,
      /^\/api\/auth\/public-key$/,
      /^\/api\/auth\/\.well-known\/jwks\.json$/,
      /^\/api\/auth\/refresh-token$/,
      /^\/v1\/auth\/register$/,
      /^\/v1\/auth\/login$/,
      /^\/v1\/auth\/refresh$/,
      /^\/v1\/auth\/refresh-token$/,
      /^\/v1\/auth\/public-key$/,
      /^\/v1\/auth\/\.well-known\/jwks\.json$/,
      /^\/v1\/auth\/exchange-supabase$/,
      /^\/v1\/auth\/impersonation\/redeem$/,
      /^\/api\/clients\/register$/,
      /^\/api\/clients\/login$/,
      /^\/v1\/invitations\/verify\/[^/]+$/,
      /^\/api\/auth\/invitations\/verify\/[^/]+$/,
      /^\/v1\/workspace\/[^/]+$/,
      /^\/api\/workspace\/[^/]+$/,
      /^\/v1\/auth\/workspace-login$/,
      /^\/api\/auth\/workspace-login$/,
      /^\/incoming-call$/,
      /^\/handle-input$/,
      /^\/stream-response$/,
      /^\/sip-response$/,
      /^\/twilio\//,
      /^\/health$/,
      /^\/api\/contact$/,
      /^\/openapi\.yaml$/,
      /^\/v1\/openapi\.yaml$/,
      /^\/docs\/?$/,
      /^\/v1\/docs\/?$/,
      /^\/pricing\/?$/,
      /^\/v1\/pricing\/?$/,
      /^\/v1\/billing\/webhooks\/[^/]+$/,
    ];

    // Note: /v1/users/accept-invite supports optional authenticated acceptance (F-02):
    // If an Authorization header is present, we verify it below; if absent (brand-new user),
    // auth-service strictly blocks acceptance if the email already exists in public.users!
    const isAcceptInvitePath = /^\/(v1|api\/auth)\/users\/accept-invite\/?$/.test(lowerPath);
    if (publicPaths.some((regex) => regex.test(lowerPath))) {
      return next();
    }
    if (isAcceptInvitePath && !req.headers['authorization']) {
      return next();
    }

    let tenantContext: any = {};

    const authHeader = req.headers['authorization'];
    let bearerToken: string | null = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      bearerToken = authHeader.slice('Bearer '.length).trim();
    }

    const apiKey =
      (req.headers['x-api-key'] as string) ||
      (bearerToken && bearerToken.startsWith('mk_') ? bearerToken : null);

    // P0-SEC-006 (F-06): Demo authentication is NEVER enabled in production or staging.
    const isLocalDevDemoAllowed =
      process.env.NODE_ENV === 'development' &&
      process.env.ENABLE_DEMO_AUTH === 'true';

    // 2. Authenticate via Tenant API Key
    if (apiKey) {
      if (apiKey === 'mk_live_c3d4' || apiKey.startsWith('mk_test_demo') || apiKey === 'mk_test_a1b2') {
        return res.status(HttpStatus.UNAUTHORIZED).json({
          error: 'Unauthorized: Hardcoded demo API keys are permanently disabled.',
          requestId,
        });
      }

      try {
        const response = await axios.post(
          `${this.TENANT_SERVICE_URL}/api/tenant/keys/verify`,
          { apiKey },
          {
            headers: {
              'x-service-auth': generateServiceAuthHeader('api-gateway'),
              'content-type': 'application/json',
            },
            timeout: 4000,
          },
        );
        if (response.data && response.data.valid) {
          tenantContext = {
            tenantId: response.data.companyId,
            userId: 'api-key-auth',
            role: 'api',
            permissions: Array.isArray(response.data.permissions) ? response.data.permissions : [],
            subscriptionPlan: response.data.plan || 'starter',
            environment: response.data.environment || (apiKey.startsWith('mk_live_') ? 'live' : 'test'),
            aud: 'markova-api',
          };
        } else {
          return res.status(HttpStatus.UNAUTHORIZED).json({ error: 'Invalid or revoked API Key', requestId });
        }
      } catch (err: any) {
        console.error('Failed to verify API key with tenant-service:', err?.message || err);
        return res.status(HttpStatus.SERVICE_UNAVAILABLE).json({ error: 'Authentication service unavailable', requestId });
      }
    } else if (bearerToken) {
      if (bearerToken === 'demo-token' || bearerToken.startsWith('demo-token')) {
        if (!isLocalDevDemoAllowed) {
          return res.status(HttpStatus.UNAUTHORIZED).json({
            error: 'Unauthorized: Demo authentication is disabled in this environment.',
            requestId,
          });
        }
        tenantContext = {
          tenantId: '00000000-0000-0000-0000-000000000000',
          userId: 'demo-user',
          role: 'viewer',
          permissions: ['agents:read', 'calls:read', 'knowledge:read'],
          subscriptionPlan: 'starter',
          environment: 'test',
          aud: 'markova-tenant',
        };
      } else {
        try {
          const unverified = jwt.decode(bearerToken, { complete: true }) as any;
          const alg = unverified?.header?.alg;
          const kid = unverified?.header?.kid;

          // Unified RS256 JWKS Verification (ADR-02 / F-22 / F-23)
          // Blocks alg:none, HS256 public-key confusion, and unexchanged Supabase tokens
          if (alg !== 'RS256') {
            return res.status(HttpStatus.UNAUTHORIZED).json({
              error: 'Unauthorized: RS256 Markova token required (exchange Supabase token via /v1/auth/exchange-supabase)',
              code: 'TOKEN_EXCHANGE_REQUIRED',
              requestId,
            });
          }

          const decoded = await this.verifyMarkovaRs256Jwt(bearerToken, kid);
          const aud = decoded.aud || 'markova-tenant';
          const userId = decoded.sub || decoded.userId;
          const sessionId = decoded.sid || decoded.sessionId;
          const tokenPver = typeof decoded.pver === 'number' ? decoded.pver : null;

          // Separate Platform Operator Plane vs Tenant Plane strictly (F-01)
          if (isAdminProtectedPath && aud !== 'markova-platform-admin') {
            return res.status(HttpStatus.FORBIDDEN).json({
              error: 'Forbidden: Platform operator token required',
              requestId,
            });
          }
          if (!isAdminProtectedPath && aud === 'markova-platform-admin') {
            return res.status(HttpStatus.FORBIDDEN).json({
              error: 'Forbidden: Platform admin tokens cannot access tenant endpoints directly; use audited impersonation',
              requestId,
            });
          }

          // Instant <50ms Valkey Revocation, Suspension & Permission Version Check (P0-SEC-014 / F-14)
          if (this.redisClient.isReady && (sessionId || userId)) {
            const keysToCheck = [
              sessionId ? `revoked_sid:${sessionId}` : '__noop_1__',
              sessionId ? `session_revoked:${sessionId}` : '__noop_2__',
              userId ? `user_suspended:${userId}` : '__noop_3__',
              userId ? `user_pver:${userId}` : '__noop_4__',
            ];
            const [revokedNew, revokedLegacy, suspended, currentPverStr] = await this.redisClient.mGet(keysToCheck);
            if (revokedNew || revokedLegacy) {
              return res.status(HttpStatus.UNAUTHORIZED).json({
                error: 'Session has been revoked. Please sign in again.',
                code: 'SESSION_REVOKED',
                requestId,
              });
            }
            if (suspended) {
              return res.status(HttpStatus.UNAUTHORIZED).json({
                error: 'User account has been suspended.',
                code: 'USER_SUSPENDED',
                requestId,
              });
            }
            if (tokenPver !== null && currentPverStr !== null && Number(currentPverStr) > tokenPver) {
              return res.status(HttpStatus.UNAUTHORIZED).json({
                error: 'Permissions updated. Please refresh your session.',
                code: 'PERMISSIONS_STALE',
                requestId,
              });
            }
          }

          const resolvedCompanyId = decoded.companyId || decoded.company_id;
          if (!resolvedCompanyId && aud !== 'markova-platform-admin') {
            return res.status(HttpStatus.UNAUTHORIZED).json({
              error: 'Unauthorized: Missing tenant scope in token',
              requestId,
            });
          }

          tenantContext = {
            tenantId: resolvedCompanyId || '00000000-0000-0000-0000-000000000001',
            userId,
            email: decoded.email,
            sessionId,
            role: decoded.role || 'viewer',
            permissions: Array.isArray(decoded.permissions) ? decoded.permissions : [],
            subscriptionPlan: decoded.subscriptionPlan || 'starter',
            environment: (req.headers['x-markova-env'] as string) === 'live' ? 'live' : 'test',
            aud,
            impersonatorId: decoded.act?.sub || decoded.impersonator_id || null,
          };
        } catch (err) {
          return res.status(HttpStatus.UNAUTHORIZED).json({ error: 'Token invalid or expired', requestId });
        }
      }
    }

    if (!tenantContext.tenantId && tenantContext.aud !== 'markova-platform-admin') {
      return res.status(HttpStatus.UNAUTHORIZED).json({ error: 'Unauthorized: Missing credentials', requestId });
    }

    // 3. Plan-Aware Rate Limiting
    if (tenantContext.aud !== 'markova-platform-admin') {
      const isLimited = await this.rateLimiter.isRateLimited(
        tenantContext.tenantId,
        tenantContext.subscriptionPlan || 'starter',
      );
      if (isLimited) {
        return res.status(HttpStatus.TOO_MANY_REQUESTS).json({
          error: 'Rate limit exceeded. Upgrade your plan for higher limits.',
          requestId,
        });
      }
    }

    // 4. Platform Admin Role Enforcement (F-01 — strictly platform_admins roles only)
    if (isAdminProtectedPath) {
      const adminRole = (tenantContext.role || '').toUpperCase();
      if (tenantContext.aud !== 'markova-platform-admin' || !PLATFORM_ADMIN_ROLES.has(adminRole)) {
        return res.status(HttpStatus.FORBIDDEN).json({
          error: 'Forbidden: Platform operator privileges required',
          requestId,
        });
      }
      req.headers['x-admin-role'] = adminRole;
    }

    // 5. Inject verified context headers downstream
    req.headers['x-tenant-id'] = tenantContext.tenantId;
    req.headers['x-company-id'] = tenantContext.tenantId;
    req.headers['x-user-id'] = tenantContext.userId;
    if (tenantContext.email) req.headers['x-user-email'] = tenantContext.email;
    if (tenantContext.sessionId) req.headers['x-session-id'] = tenantContext.sessionId;
    if (tenantContext.role) req.headers['x-role'] = tenantContext.role;
    if (tenantContext.permissions && tenantContext.permissions.length > 0) {
      req.headers['x-permissions'] = tenantContext.permissions.join(',');
    }
    if (tenantContext.subscriptionPlan) req.headers['x-subscription-plan'] = tenantContext.subscriptionPlan;
    if (tenantContext.impersonatorId) req.headers['x-impersonator-id'] = tenantContext.impersonatorId;
    req.headers['x-markova-env'] = tenantContext.environment || 'test';

    // 6. Default-Deny Route Allowlist & RBAC Enforcement on BOTH /v1/* and legacy /api/* (P0-SEC-009 / RT-01 / SH-01 / SH-02 / INSA-GAP-07)
    // Quarantined, internal-only, or unmapped routes are denied with 403 for ALL tenant callers (including owner & API keys).
    const userRole = (tenantContext.role || '').toLowerCase();
    const isApiKey = userRole === 'api';
    const isOwner = !isApiKey && (userRole === 'owner' || tenantContext.permissions?.includes('*'));
    const normalizedRbacPath = normalizePathForRbac(lowerPath);

    if (!isAdminProtectedPath && !normalizedRbacPath) {
      return res.status(HttpStatus.FORBIDDEN).json({
        error: 'Access Denied: Internal endpoint is not externally accessible',
        requestId,
      });
    }

    // Sandbox guard: test-call is sandbox-only across BOTH /v1/* and /api/* (SH-01)
    const env = tenantContext.environment || 'test';
    if (normalizedRbacPath && /^\/v1\/agents\/[^/]+\/test-call\/?$/.test(normalizedRbacPath) && env === 'live') {
      return res.status(HttpStatus.FORBIDDEN).json({
        error: 'test-call is sandbox-only. Use a mk_test_ API key.',
        requestId,
      });
    }

    if (!isAdminProtectedPath && normalizedRbacPath && (lowerPath.startsWith('/v1/') || lowerPath.startsWith('/api/'))) {

      const match = ROUTE_PERMISSION_MAP.find((m) => {
        const matchesPath = m.pattern.test(normalizedRbacPath);
        const matchesMethod = !m.method || m.method === req.method.toUpperCase();
        return matchesPath && matchesMethod;
      });

      if (!match) {
        return res.status(HttpStatus.FORBIDDEN).json({
          error: 'Access Denied: Unmapped route denied by default-deny RBAC policy',
          requestId,
        });
      }

      if (isApiKey && match.permission === '__authenticated__') {
        return res.status(HttpStatus.FORBIDDEN).json({
          error: 'Access Denied: API keys cannot access interactive user session endpoints',
          requiredPermission: match.permission,
          userRole: tenantContext.role,
          requestId,
        });
      }

      if (!isOwner && match.permission !== '__authenticated__') {
        const hasPerm = tenantContext.permissions && tenantContext.permissions.includes(match.permission);
        if (!hasPerm) {
          return res.status(HttpStatus.FORBIDDEN).json({
            error: `Access Denied: Missing required permission (${match.permission})`,
            requiredPermission: match.permission,
            userRole: tenantContext.role,
            requestId,
          });
        }
      }
    }

    // 7. Fail-Closed Internal HMAC Context Signing (P0-SEC-009 / ADR-04)
    const gwSecret = getRequiredServiceAuthSecret();
    const gwTimestamp = Date.now().toString();
    const gwPayload = `${tenantContext.tenantId}:${tenantContext.userId}:${gwTimestamp}`;
    const gwSig = crypto.createHmac('sha256', gwSecret).update(gwPayload).digest('hex');

    req.headers['x-gateway-timestamp'] = gwTimestamp;
    req.headers['x-gateway-sig'] = gwSig;
    req.headers['x-service-auth'] = generateServiceAuthHeader('api-gateway');

    return next();
  }
}
