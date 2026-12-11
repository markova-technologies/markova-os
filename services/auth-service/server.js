require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const https = require('https');
const { Pool } = require('pg');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const { createClient } = require('redis');
const requestLogger = require('../../kernel/identity/request-logger');
const serviceAuth = require('../../kernel/identity/service-auth');
const { runWithTenantContext, wrapPoolWithRls } = require('../../kernel/identity/rls-pool');
const { validate, schemas } = require('../../packages/shared-validation');
const totpUtil = require('./totp.util');

// Fail-closed startup validation (P0-SEC-009 / F-09)
serviceAuth.validateConfig();

const app = express();
app.use(requestLogger);
const PORT = process.env.PORT || 5001;
const jwtKeyManager = require('./jwt-keys');

// Strict tenant role allowlist — platform operators live in `platform_admins` (P0-AUTH-001 / F-01)
const ALLOWED_TENANT_ROLES = new Set([
  'owner', 'admin', 'manager', 'supervisor', 'agent', 'analyst', 'developer', 'viewer'
]);
const ACCESS_TOKEN_TTL = process.env.ACCESS_TOKEN_TTL || '15m';
const REFRESH_TOKEN_DAYS = parseInt(process.env.REFRESH_TOKEN_DAYS || '7', 10);

function sha256Hex(val) {
  return crypto.createHash('sha256').update(String(val)).digest('hex');
}

function signTenantJwt(payload, expiresIn = ACCESS_TOKEN_TTL) {
  return jwt.sign(
    {
      ...payload,
      sub: payload.sub || payload.userId,
      sid: payload.sid || payload.sessionId,
      aud: 'markova-tenant',
    },
    jwtKeyManager.getPrivateKey(),
    { algorithm: 'RS256', keyid: jwtKeyManager.getKeyId(), expiresIn }
  );
}

function signPlatformAdminJwt(admin) {
  return jwt.sign(
    {
      sub: admin.id,
      userId: admin.id,
      email: admin.email,
      name: admin.name,
      role: String(admin.role || 'PLATFORM_ADMIN').toUpperCase(),
      aud: 'markova-platform-admin',
      token_use: 'platform_admin',
    },
    jwtKeyManager.getPrivateKey(),
    { algorithm: 'RS256', keyid: jwtKeyManager.getKeyId(), expiresIn: ACCESS_TOKEN_TTL }
  );
}

function verifyMarkovaJwt(token, opts = {}) {
  let lastErr = null;
  for (const key of jwtKeyManager.getVerificationKeys()) {
    try {
      return jwt.verify(token, key, { algorithms: ['RS256'], ...opts });
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Invalid token');
}

// We use asymmetric RS256 instead of HS256 to allow services to verify
// tokens without needing the private key that signs them.
const PRIVATE_KEY = jwtKeyManager.getPrivateKey();
const PUBLIC_KEY = jwtKeyManager.getPublicKey();

// Export RFC 7517 JWKS and legacy public-key endpoints (ADR-02 / F-23)
app.get(['/api/auth/.well-known/jwks.json', '/v1/auth/.well-known/jwks.json', '/.well-known/jwks.json'], (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json(jwtKeyManager.getJwks());
});

app.get(['/api/auth/public-key', '/v1/auth/public-key'], (req, res) => {
  res.json({ publicKey: PUBLIC_KEY, kid: jwtKeyManager.getKeyId() });
});

// Legacy client-dashboard signup sends `company` instead of `companyName`
function normalizeClientRegisterBody(req, _res, next) {
  if (req.body && req.body.company && !req.body.companyName) {
    req.body.companyName = req.body.company;
  }
  next();
}


const { buildCorsOptions, applyExpressSecurityHeaders, getAllowedOrigins } = require('../../kernel/security/cors-options');
const { LocalVault } = require('../../kernel/identity/secret-vault');

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function shouldAllowBodyRefresh() {
  if (process.env.ALLOW_BODY_REFRESH === 'true') return true;
  if (process.env.ALLOW_BODY_REFRESH === 'false') return false;
  if (process.env.NODE_ENV === 'production') return false;
  if ((process.env.AUTH_MODE || 'hybrid').toLowerCase() === 'hybrid') return false;
  return true;
}

function getRefreshCookieName() {
  return process.env.NODE_ENV === 'production' ? '__Secure-markova_rt' : 'markova_rt';
}

function setRefreshCookie(res, refreshToken) {
  if (!res || typeof res.cookie !== 'function' || !refreshToken) return;
  const isProd = process.env.NODE_ENV === 'production';
  const opts = {
    httpOnly: true,
    secure: isProd,
    sameSite: 'strict',
    path: '/v1/auth',
    maxAge: REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000,
  };
  if (process.env.COOKIE_DOMAIN) {
    opts.domain = process.env.COOKIE_DOMAIN;
  }
  res.cookie(getRefreshCookieName(), refreshToken, opts);
}

function clearRefreshCookie(res) {
  if (!res || typeof res.clearCookie !== 'function') return;
  const isProd = process.env.NODE_ENV === 'production';
  const opts = {
    httpOnly: true,
    secure: isProd,
    sameSite: 'strict',
    path: '/v1/auth',
  };
  if (process.env.COOKIE_DOMAIN) {
    opts.domain = process.env.COOKIE_DOMAIN;
  }
  res.clearCookie('__Secure-markova_rt', opts);
  res.clearCookie('markova_rt', { ...opts, secure: false });
}

function isAllowedOriginHeader(origin) {
  if (!origin) return false;
  const allowed = getAllowedOrigins();
  if (allowed.includes(origin)) return true;
  if (process.env.NODE_ENV !== 'production' && (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:'))) {
    return true;
  }
  return false;
}

// Fail-closed auth throttling: Valkey primary + per-process in-memory TTL fallback (A5 / INSA-GAP-05 / GAP-11)
const _authFallbackMap = new Map();
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_WINDOW_SEC = 15 * 60;

function _fallbackIncr(key) {
  const now = Date.now();
  const entry = _authFallbackMap.get(key);
  if (!entry || now >= entry.expiresAt) {
    if (_authFallbackMap.size > 20000) _authFallbackMap.clear();
    _authFallbackMap.set(key, { count: 1, expiresAt: now + AUTH_WINDOW_MS });
    return 1;
  }
  entry.count += 1;
  return entry.count;
}

function _fallbackGet(key) {
  const entry = _authFallbackMap.get(key);
  if (!entry) return 0;
  if (Date.now() >= entry.expiresAt) {
    _authFallbackMap.delete(key);
    return 0;
  }
  return entry.count;
}

async function _safeIncr(key) {
  if (redisClient && redisClient.isReady) {
    try {
      const count = await redisClient.incr(key);
      await redisClient.expire(key, AUTH_WINDOW_SEC);
      return count;
    } catch {}
  }
  return _fallbackIncr(key);
}

async function _safeGet(key) {
  if (redisClient && redisClient.isReady) {
    try {
      const val = await redisClient.get(key);
      return val ? parseInt(val, 10) : 0;
    } catch {}
  }
  return _fallbackGet(key);
}

async function _safeDel(key) {
  _authFallbackMap.delete(key);
  if (redisClient && redisClient.isReady) {
    try {
      await redisClient.del(key);
    } catch {}
  }
}

async function checkAuthThrottle(scope, normalizedEmail, clientIp) {
  const pairKey = `${scope}_attempts:${normalizedEmail}:${clientIp}`;
  const emailKey = `${scope}_email_attempts:${normalizedEmail}`;
  const [pairAttempts, emailAttempts] = await Promise.all([_safeGet(pairKey), _safeGet(emailKey)]);
  if (pairAttempts >= 5) {
    return { locked: true, pairKey, emailKey };
  }
  if (emailAttempts >= 20) {
    const delaySec = Math.min(2 ** Math.min(emailAttempts - 20, 4), 8);
    await new Promise((r) => setTimeout(r, delaySec * 1000));
  }
  return { locked: false, pairKey, emailKey };
}

async function recordAuthFailure(scope, normalizedEmail, clientIp) {
  const pairKey = `${scope}_attempts:${normalizedEmail}:${clientIp}`;
  const emailKey = `${scope}_email_attempts:${normalizedEmail}`;
  const [pairCount, emailCount] = await Promise.all([_safeIncr(pairKey), _safeIncr(emailKey)]);
  return { pairCount, emailCount };
}

async function clearAuthThrottle(scope, normalizedEmail, clientIp) {
  await Promise.all([
    _safeDel(`${scope}_attempts:${normalizedEmail}:${clientIp}`),
    _safeDel(`${scope}_email_attempts:${normalizedEmail}`),
  ]);
}

// Banking/INSA Password Complexity Policy (12+ chars, upper, lower, digit, symbol, no common words)
const STRONG_PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{12,128}$/;
const BANNED_COMMON_PASSWORDS = new Set([
  'password123!', 'admin123456!', 'markova1234!', 'qwerty12345!', 'welcome1234!',
]);

function validateStrongPassword(password) {
  const pw = String(password || '');
  if (!STRONG_PASSWORD_REGEX.test(pw) || BANNED_COMMON_PASSWORDS.has(pw.toLowerCase())) {
    return 'Password must be 12–128 characters and include uppercase, lowercase, a number, and a special character (no common passwords).';
  }
  return null;
}

const trustProxyHops =
  process.env.TRUST_PROXY_HOPS !== undefined && process.env.TRUST_PROXY_HOPS !== ''
    ? Number(process.env.TRUST_PROXY_HOPS)
    : 1;
app.set('trust proxy', Number.isFinite(trustProxyHops) ? trustProxyHops : 1);

applyExpressSecurityHeaders(app);
app.use(cors(buildCorsOptions()));
app.use(express.json({ limit: '256kb' }));

// Health check endpoints for Render and container monitors
app.get(['/', '/health', '/api/health', '/v1/health'], (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'markova-auth-service',
    timestamp: new Date().toISOString()
  });
});

// Safe email configuration diagnostic
app.get(['/api/auth/health/email', '/v1/auth/health/email', '/v1/health/email'], (req, res) => {
  const rawKey = (process.env.RESEND_API_KEY || '').trim().replace(/^['"]|['"]$/g, '');
  const isConfigured = Boolean(rawKey && rawKey.length > 5);
  const fromEmail = (process.env.RESEND_FROM_EMAIL || '').trim().replace(/^['"]|['"]$/g, '') || 'Markova AI <onboarding@resend.dev>';

  res.json({
    status: 'ok',
    configured: isConfigured,
    masked_key: isConfigured ? '••••••••••••••••' : null,
    from_email: fromEmail,
    client_dashboard_url: process.env.CLIENT_DASHBOARD_URL || 'not set (using request origin)'
  });
});

// Postgres Connection Pool tuned for Supavisor :6543 budget (ADR-10) + AsyncLocalStorage FORCE RLS
const pool = wrapPoolWithRls(new Pool({
  connectionString: process.env.DATABASE_URL,
  max: parseInt(process.env.DB_POOL_MAX || '6', 10),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  ssl: (!process.env.DATABASE_URL || process.env.DATABASE_URL.includes('localhost') || process.env.DATABASE_URL.includes('127.0.0.1') || process.env.DATABASE_URL.includes('@postgres:') || process.env.DATABASE_URL.includes('@pgbouncer:'))
    ? false
    : { rejectUnauthorized: false }
}));

// Redis client setup for rate limiting
const redisClient = createClient({
  url: process.env.REDIS_URL || 'redis://redis:6379'
});
redisClient.on('error', (err) => console.error('Redis Client Error in Auth', err));

async function ensureRbacTables(client) {
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS departments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID REFERENCES companies(id) ON DELETE CASCADE,
        parent_department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      ALTER TABLE users ADD COLUMN IF NOT EXISTS department_id UUID REFERENCES departments(id);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(50);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS notification_prefs JSONB DEFAULT '{}'::jsonb;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_email VARCHAR(255);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verification_token VARCHAR(255);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verification_expires_at TIMESTAMP;

      CREATE TABLE IF NOT EXISTS roles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID REFERENCES companies(id) ON DELETE CASCADE,
        name VARCHAR(100) NOT NULL,
        display_name VARCHAR(100),
        description TEXT,
        is_system BOOLEAN DEFAULT false,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS permissions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(100) NOT NULL,
        action VARCHAR(100) UNIQUE NOT NULL,
        resource VARCHAR(50) NOT NULL,
        description TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS role_permissions (
        role_id UUID REFERENCES roles(id) ON DELETE CASCADE,
        permission_id UUID REFERENCES permissions(id) ON DELETE CASCADE,
        PRIMARY KEY (role_id, permission_id)
      );

      CREATE TABLE IF NOT EXISTS user_roles (
        user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        role_id UUID REFERENCES roles(id) ON DELETE CASCADE,
        assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        assigned_by UUID REFERENCES users(id) ON DELETE SET NULL,
        PRIMARY KEY (user_id, role_id)
      );

      CREATE TABLE IF NOT EXISTS invitations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID REFERENCES companies(id) ON DELETE CASCADE,
        email VARCHAR(255),
        role_id UUID REFERENCES roles(id) ON DELETE SET NULL,
        role_name VARCHAR(50) NOT NULL,
        department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
        token VARCHAR(255) UNIQUE NOT NULL,
        status VARCHAR(50) DEFAULT 'pending',
        invited_by UUID REFERENCES users(id) ON DELETE SET NULL,
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      ALTER TABLE invitations ALTER COLUMN email DROP NOT NULL;

      CREATE TABLE IF NOT EXISTS sessions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        company_id UUID REFERENCES companies(id) ON DELETE CASCADE,
        token TEXT,
        refresh_token TEXT,
        device_info JSONB,
        ip_address VARCHAR(100),
        is_revoked BOOLEAN DEFAULT false,
        revoked_at TIMESTAMP,
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        last_active TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Seed permissions
    await client.query(`
      INSERT INTO permissions (name, action, resource, description)
      SELECT p.name, p.action, p.resource, p.description
      FROM (VALUES
        ('View Agents', 'agents:read', 'agents', 'View agent profiles and configurations'),
        ('Create Agents', 'agents:create', 'agents', 'Create new voice and chat agents'),
        ('Update Agents', 'agents:update', 'agents', 'Modify existing agent instructions and prompts'),
        ('Delete Agents', 'agents:delete', 'agents', 'Delete agents'),
        ('View Knowledge', 'knowledge:read', 'knowledge', 'View documents and RAG sources'),
        ('Create Knowledge', 'knowledge:create', 'knowledge', 'Upload documents and web crawlers'),
        ('Update Knowledge', 'knowledge:update', 'knowledge', 'Sync or modify knowledge bases'),
        ('Delete Knowledge', 'knowledge:delete', 'knowledge', 'Remove knowledge documents and sources'),
        ('View Calls', 'calls:read', 'calls', 'View call logs, metrics, and transcripts'),
        ('Listen Live', 'calls:listen', 'calls', 'Listen to live calls in real time'),
        ('Barge Call', 'calls:barge', 'calls', 'Take over or inject supervisor audio into calls'),
        ('Download Recordings', 'calls:download', 'calls', 'Download audio recordings of calls'),
        ('View Analytics', 'analytics:read', 'analytics', 'Access analytics dashboards and reports'),
        ('View CRM', 'crm:read', 'crm', 'Access CRM contacts and customer records'),
        ('Edit CRM', 'crm:write', 'crm', 'Create or update contacts, notes, and tasks'),
        ('Delete CRM', 'crm:delete', 'crm', 'Delete customer records'),
        ('View Integrations', 'integrations:read', 'integrations', 'View connected tools and webhooks'),
        ('Create Integrations', 'integrations:create', 'integrations', 'Connect new integrations and APIs'),
        ('Delete Integrations', 'integrations:delete', 'integrations', 'Disconnect integrations'),
        ('View API Keys', 'keys:read', 'keys', 'View tenant API keys and tokens'),
        ('Create API Keys', 'keys:create', 'keys', 'Generate new API keys'),
        ('Delete API Keys', 'keys:delete', 'keys', 'Revoke API keys'),
        ('View Settings', 'settings:read', 'settings', 'View organization profile and preferences'),
        ('Edit Settings', 'settings:write', 'settings', 'Modify organization settings and provider credentials'),
        ('View Billing', 'billing:read', 'billing', 'View subscription, invoices, and token usage'),
        ('Manage Billing', 'billing:write', 'billing', 'Change plans, update payment methods, buy credits'),
        ('View Team', 'users:read', 'users', 'View team members, roles, and pending invites'),
        ('Invite Members', 'users:invite', 'users', 'Invite new team members to organization'),
        ('Manage Roles', 'users:manage_roles', 'users', 'Assign, change, or create custom team roles'),
        ('Deactivate Users', 'users:deactivate', 'users', 'Deactivate or remove team members'),
        ('View Governance', 'governance:read', 'governance', 'View AI guardrails, audit trails, and approvals'),
        ('Manage Governance', 'governance:write', 'governance', 'Configure guardrails and compliance rules'),
        ('View Audit Logs', 'audit:read', 'audit', 'Access immutable audit log records'),
        ('View Phone Numbers', 'phone:read', 'phone', 'View provisioned telephony lines and SIP trunks'),
        ('Manage Phone Numbers', 'phone:create', 'phone', 'Purchase or configure phone numbers'),
        ('Delete Phone Numbers', 'phone:delete', 'phone', 'Release phone numbers')
      ) AS p(name, action, resource, description)
      WHERE NOT EXISTS (SELECT 1 FROM permissions WHERE permissions.action = p.action);
    `);

    // Seed roles
    await client.query(`
      INSERT INTO roles (name, display_name, description, is_system)
      SELECT r.name, r.display_name, r.description, true
      FROM (VALUES
        ('owner', 'Owner', 'Full control over company account, billing, ownership, and all features', true),
        ('admin', 'Administrator', 'Full system management and configuration, restricted from billing ownership changes', true),
        ('supervisor', 'Supervisor', 'Call center oversight, live listening, barge-in, quality monitoring, and CRM access', true),
        ('agent', 'Call Agent', 'Handles customer calls, call history, and CRM notes', true),
        ('analyst', 'Data Analyst', 'Performance analytics, call metrics, BI dashboards, and reporting data', true),
        ('viewer', 'Viewer', 'Read-only visibility into call center summaries and public reports', true),
        ('superadmin', 'Super Admin', 'Platform operator access across all tenants', true),
        ('developer', 'Developer', 'API key, webhook, and technical configuration management', true)
      ) AS r(name, display_name, description, is_system)
      WHERE NOT EXISTS (SELECT 1 FROM roles WHERE roles.name = r.name AND roles.company_id IS NULL);
    `);

    // Seed role_permissions
    await client.query(`
      INSERT INTO role_permissions (role_id, permission_id)
      SELECT r.id, p.id FROM roles r, permissions p
      WHERE r.name = 'owner' AND r.company_id IS NULL
      ON CONFLICT DO NOTHING;

      INSERT INTO role_permissions (role_id, permission_id)
      SELECT r.id, p.id FROM roles r, permissions p
      WHERE r.name = 'admin' AND r.company_id IS NULL
        AND p.action NOT IN ('billing:write')
      ON CONFLICT DO NOTHING;

      INSERT INTO role_permissions (role_id, permission_id)
      SELECT r.id, p.id FROM roles r, permissions p
      WHERE r.name = 'supervisor' AND r.company_id IS NULL
        AND p.action IN ('calls:read', 'calls:listen', 'calls:barge', 'calls:download', 'analytics:read', 'crm:read', 'crm:write', 'governance:read', 'audit:read', 'users:read')
      ON CONFLICT DO NOTHING;

      INSERT INTO role_permissions (role_id, permission_id)
      SELECT r.id, p.id FROM roles r, permissions p
      WHERE r.name = 'agent' AND r.company_id IS NULL
        AND p.action IN ('calls:read', 'calls:listen', 'crm:read', 'crm:write')
      ON CONFLICT DO NOTHING;

      INSERT INTO role_permissions (role_id, permission_id)
      SELECT r.id, p.id FROM roles r, permissions p
      WHERE r.name = 'analyst' AND r.company_id IS NULL
        AND p.action IN ('analytics:read', 'calls:read', 'crm:read', 'audit:read')
      ON CONFLICT DO NOTHING;

      INSERT INTO role_permissions (role_id, permission_id)
      SELECT r.id, p.id FROM roles r, permissions p
      WHERE r.name = 'viewer' AND r.company_id IS NULL
        AND p.action IN ('agents:read', 'knowledge:read', 'calls:read', 'analytics:read', 'crm:read')
      ON CONFLICT DO NOTHING;
    `);

    console.log('✅ RBAC tables, roles, and permissions initialized');
  } catch (err) {
    console.warn('⚠️ RBAC table initialization notice:', err.message);
  }
}

function slugify(text) {
  if (!text) return 'workspace';
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 60) || 'workspace';
}

async function ensureWorkspaceSchema(client) {
  try {
    await client.query(`
      ALTER TABLE companies 
        ADD COLUMN IF NOT EXISTS slug VARCHAR(63),
        ADD COLUMN IF NOT EXISTS logo_url TEXT;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_companies_slug ON companies(slug);
    `);

    // Backfill null or empty slugs for existing companies
    const unslugged = await client.query("SELECT id, name FROM companies WHERE slug IS NULL OR slug = ''");
    for (const row of unslugged.rows) {
      const baseSlug = slugify(row.name);
      let candidateSlug = baseSlug;
      let counter = 2;
      while (true) {
        const check = await client.query(
          "SELECT id FROM companies WHERE slug = $1 AND id <> $2",
          [candidateSlug, row.id]
        );
        if (check.rows.length === 0) break;
        candidateSlug = `${baseSlug}-${counter}`;
        counter++;
      }
      await client.query("UPDATE companies SET slug = $1 WHERE id = $2", [candidateSlug, row.id]);
    }
    console.log('✅ Company workspace slug schema verified and backfilled');
  } catch (err) {
    console.warn('⚠️ Workspace schema initialization notice:', err.message);
  }
}

async function initializeServices(retries = 10, delay = 3000) {
  let dbConnected = false;
  for (let i = 0; i < retries; i++) {
    try {
      const client = await pool.connect();
      try {
        await ensureRbacTables(client);
        await ensureWorkspaceSchema(client);
      } finally {
        client.release();
      }
      console.log('✅ Auth Service connected to PostgreSQL database');
      dbConnected = true;
      break;
    } catch (err) {
      console.log(`⚠️ Database connection attempt ${i + 1} failed: ${err.message}. Retrying in ${delay}ms...`);
      await new Promise(res => setTimeout(res, delay));
    }
  }
  if (!dbConnected) {
    console.error('❌ Database connection failed after maximum retries. Verify DATABASE_URL has correct pooler port 6543 and password.');
    process.exit(1);
  }

  try {
    if (process.env.REDIS_URL) {
      await redisClient.connect();
      console.log('✅ Auth Service connected to Redis');
    } else {
      console.log('ℹ️ REDIS_URL not set; running auth-service without Redis cache');
    }
  } catch (err) {
    console.warn('⚠️ Redis connection notice (running without Redis cache):', err.message);
  }
}

initializeServices();

// Register Company & Admin User (Atomic Transaction)
// Paths: /api/auth/* (legacy), /v1/auth/* (canonical), /api/clients/* (client-dashboard)
app.post(
  ['/api/auth/register', '/v1/auth/register', '/api/clients/register'],
  normalizeClientRegisterBody,
  validate(schemas.register),
  async (req, res) => {

  const { name, companyName, email, password } = req.body;

  if (!name || !companyName || !email || !password) {
    return res.status(400).json({ error: 'All fields (name, companyName, email, password) are required' });
  }

  // Strong password policy (INSA/Banking-grade compliance: 12+ chars, uppercase, lowercase, number, symbol)
  const pwError = validateStrongPassword(password);
  if (pwError) {
    return res.status(400).json({ error: pwError });
  }

  // Pre-tenant global checks via narrow SECURITY DEFINER bootstrap RPCs (ADR-03 / F-04)
  try {
    const emailCheck = await pool.query('SELECT id FROM public.auth_lookup_user_by_email($1)', [email]);
    if (emailCheck.rows.length > 0) {
      return res.status(409).json({ error: 'Email is already registered' });
    }
  } catch (preErr) {
    console.error('Registration pre-check error:', preErr);
    return res.status(500).json({ error: 'Internal Server Error during registration' });
  }

  let baseSlug = slugify(companyName);
  let finalSlug = baseSlug;
  let counter = 2;
  while (true) {
    const slugCheck = await pool.query('SELECT public.auth_check_slug_exists($1) AS exists', [finalSlug]);
    if (!slugCheck.rows[0]?.exists) break;
    finalSlug = `${baseSlug}-${counter}`;
    counter++;
  }

  const companyId = uuidv4();

  return runWithTenantContext(companyId, async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const companyRes = await client.query(
        'INSERT INTO companies (id, name, slug) VALUES ($1, $2, $3) RETURNING id, name, slug, logo_url',
        [companyId, companyName, finalSlug]
      );

    // Emit event (best-effort — must not fail registration)
    try {
      const EventBus = require('../../kernel/events/bus');
      const { EventTypes } = require('../../kernel/events/registry');
      const eventBus = new EventBus(process.env.REDIS_URL || 'redis://redis:6379');
      await eventBus.publish(EventTypes.TENANT_CREATED, {
        tenantId: companyId,
        companyId,
        companyName
      });
    } catch (eventErr) {
      console.warn('tenant.created event publish skipped:', eventErr.message);
    }

    // 2. Hash Password (bcrypt cost 12 — INSA/OWASP standard)
    const passwordHash = await bcrypt.hash(password, 12);

    // 3. Create Owner User
    const userRes = await client.query(
      `INSERT INTO users (company_id, name, email, password_hash, role, status) 
       VALUES ($1, $2, $3, $4, $5, $6) 
       RETURNING id, name, email, role, status`,
      [companyId, name, email, passwordHash, 'owner', 'active']
    );
    const user = userRes.rows[0];

    // Link Owner to user_roles
    const ownerRoleRes = await client.query("SELECT id FROM roles WHERE name = 'owner' AND company_id IS NULL LIMIT 1");
    if (ownerRoleRes.rows[0]) {
      await client.query(
        "INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [user.id, ownerRoleRes.rows[0].id]
      );
    }

    // 4. Initialize Usage metrics record
    await client.query(
      'INSERT INTO usage_metrics (company_id) VALUES ($1)',
      [companyId]
    );

    // 5. Seed default templates if not exists
    await client.query(`
      INSERT INTO connector_templates (name, type, schema)
      VALUES 
        ('Google Sheets Sync', 'google_sheet', '{"spreadsheetId": "string", "range": "string"}'::jsonb),
        ('Excel Sync', 'excel', '{"filePath": "string"}'::jsonb),
        ('n8n Webhook Target', 'n8n', '{"webhookUrl": "string"}'::jsonb)
      ON CONFLICT DO NOTHING
    `);

    // Create Audit Log
    await client.query(
      `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id) 
       VALUES ($1, $2, $3, $4, $5)`,
      [companyId, user.id, 'COMPANY_REGISTERED', 'company', companyId]
    );

    await client.query('COMMIT');
    res.status(201).json({ 
      success: true, 
      user: { 
        ...user, 
        company_id: companyId,
        company_name: companyName,
        company_slug: finalSlug,
        company_logo: null
      } 
    });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('Registration Error:', error);
      res.status(500).json({ error: 'Internal Server Error during registration' });
    } finally {
      client.release();
    }
  });
});

// Login User
app.post(
  ['/api/auth/login', '/v1/auth/login', '/api/clients/login'],
  validate(schemas.login),
  async (req, res) => {

  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  const normalizedEmail = String(email || '').trim().toLowerCase();
  const clientIp = req.ip || 'unknown';

  try {
    const throttle = await checkAuthThrottle('login', normalizedEmail, clientIp);
    if (throttle.locked) {
      res.setHeader('Retry-After', '900');
      return res.status(429).json({ error: 'Too many failed login attempts. Account locked for 15 minutes.' });
    }

    const userRes = await pool.query(
      'SELECT id, company_id, name, email, password_hash, role, status, permissions_version FROM public.auth_lookup_user_by_email($1)',
      [normalizedEmail]
    );

    if (userRes.rows.length === 0) {
      const { pairCount } = await recordAuthFailure('login', normalizedEmail, clientIp);
      if (pairCount >= 5) {
        res.setHeader('Retry-After', '900');
        return res.status(429).json({ error: 'Too many failed login attempts. Account locked for 15 minutes.' });
      }
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const user = userRes.rows[0];

    if (user.status !== 'active') {
      return res.status(403).json({ error: 'Account is deactivated' });
    }

    return await runWithTenantContext(user.company_id, async () => {
      const isValidPassword = await bcrypt.compare(password, user.password_hash);
      if (!isValidPassword) {
        const { pairCount: count } = await recordAuthFailure('login', normalizedEmail, clientIp);
        if (count >= 5) {
          await pool.query(
            `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, new_value)
             VALUES ($1, $2, 'AUTH_LOCKOUT', 'user', $2, $3)`,
            [user.company_id, user.id, JSON.stringify({ email: normalizedEmail, ip: clientIp, failed_attempts: count })]
          ).catch(() => {});
          res.setHeader('Retry-After', '900');
          return res.status(429).json({ error: 'Too many failed login attempts. Account locked for 15 minutes.' });
        }
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      // Successful login - clear failed attempts
      await clearAuthThrottle('login', normalizedEmail, clientIp);

      const companyRes = await pool.query('SELECT id, name, slug, logo_url, plan FROM companies WHERE id = $1', [user.company_id]);
      const company = companyRes.rows[0] || {};
      const plan = company.plan || 'starter';

      // Fetch permissions
      const permRes = await pool.query(`
        SELECT p.action 
        FROM permissions p
        JOIN role_permissions rp ON p.id = rp.permission_id
        JOIN user_roles ur ON rp.role_id = ur.role_id
        WHERE ur.user_id = $1
      `, [user.id]);
      let permissions = permRes.rows.map(r => r.action);

      // Fallback: if user_roles not assigned yet, fetch from default role name
      if (permissions.length === 0 && user.role) {
        const fallbackPermRes = await pool.query(`
          SELECT p.action
          FROM permissions p
          JOIN role_permissions rp ON p.id = rp.permission_id
          JOIN roles r ON rp.role_id = r.id
          WHERE LOWER(r.name) = LOWER($1) AND r.company_id IS NULL
        `, [user.role]);
        permissions = fallbackPermRes.rows.map(r => r.action);
      }

      // Owner always has wildcard access inside their tenant
      if ((user.role || '').toLowerCase() === 'owner') {
        if (!permissions.includes('*')) permissions.unshift('*');
      }

      // Create Session with SHA-256 hashed rotating refresh token (P0-SEC-012 / F-12)
      const sessionId = uuidv4();
      const familyId = sessionId;
      const deviceInfo = { userAgent: req.headers['user-agent'] };
      const ipAddress = req.ip || req.headers['x-forwarded-for'] || '127.0.0.1';

      const refreshToken = crypto.randomBytes(40).toString('hex');
      const refreshTokenHash = sha256Hex(refreshToken);
      const refreshExpiresAt = new Date(Date.now() + REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000);

      await pool.query(
        `INSERT INTO sessions (id, user_id, company_id, device_info, ip_address, expires_at, refresh_token_hash, family_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [sessionId, user.id, user.company_id, deviceInfo, ipAddress, refreshExpiresAt.toISOString(), refreshTokenHash, familyId]
      );

      const pver = user.permissions_version || 1;

      // Sign canonical 15m RS256 Markova Access JWT (ADR-02 / F-14 / F-23)
      const token = signTenantJwt({
        userId: user.id,
        email: user.email,
        companyId: user.company_id,
        name: user.name,
        role: user.role,
        sessionId,
        pver,
        permissions,
        subscriptionPlan: plan
      });

      // Create Login Audit Log
      await pool.query(
        `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [user.company_id, user.id, 'USER_LOGIN', 'user', user.id]
      );

      const userPayload = {
        id: user.id,
        company_id: user.company_id,
        company_name: company.name || 'Markova OS',
        company_slug: company.slug,
        company_logo: company.logo_url,
        name: user.name,
        email: user.email,
        role: user.role
      };
      setRefreshCookie(res, refreshToken);
      const body = {
        success: true,
        token,
        user: userPayload
      };
      if (shouldAllowBodyRefresh()) {
        body.refreshToken = refreshToken;
      }
      if (req.path.startsWith('/api/clients/')) {
        body.client = userPayload;
      }
      return res.json(body);
    });
  } catch (error) {
    console.error('Login Error:', error);
    res.status(500).json({ error: 'Internal Server Error during login' });
  }
});

// ----------------------------------------------------------------------------
// Unified Hybrid Auth: Supabase ES256/RS256/HS256 -> Canonical Markova RS256 Exchange (ADR-02 / F-22)
// ----------------------------------------------------------------------------
let _supabaseJwksCache = { keys: new Map(), fetchedAt: 0 };

async function fetchSupabaseJwks(force = false) {
  const now = Date.now();
  if (!force && _supabaseJwksCache.keys.size > 0 && now - _supabaseJwksCache.fetchedAt < 15 * 60 * 1000) {
    return _supabaseJwksCache.keys;
  }
  const jwksUrl =
    (process.env.SUPABASE_JWKS_URI || '').trim() ||
    (process.env.SUPABASE_URL ? `${process.env.SUPABASE_URL.replace(/\/+$/, '')}/auth/v1/.well-known/jwks.json` : '');
  if (!jwksUrl) return new Map();

  const data = await new Promise((resolve, reject) => {
    const client = jwksUrl.startsWith('https://') ? https : require('http');
    const req = client.get(jwksUrl, { timeout: 4000 }, (resp) => {
      let raw = '';
      resp.on('data', (chunk) => (raw += chunk));
      resp.on('end', () => {
        try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('Supabase JWKS timeout')); });
  });

  const keyMap = new Map();
  for (const jwk of data?.keys || []) {
    if (jwk.kid) {
      const keyObj = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      keyMap.set(jwk.kid, keyObj.export({ type: 'spki', format: 'pem' }).toString());
    }
  }
  _supabaseJwksCache = { keys: keyMap, fetchedAt: now };
  return keyMap;
}

async function verifyUpstreamSupabaseToken(token) {
  const unverified = jwt.decode(token, { complete: true });
  const alg = unverified?.header?.alg;
  const kid = unverified?.header?.kid;

  if (alg === 'ES256' || alg === 'RS256') {
    let keys = await fetchSupabaseJwks(false);
    let pem = kid ? keys.get(kid) : keys.values().next().value;
    if (!pem && kid) {
      keys = await fetchSupabaseJwks(true);
      pem = keys.get(kid);
    }
    if (!pem) throw new Error('Unable to resolve Supabase JWKS verification key');
    return jwt.verify(token, pem, { algorithms: [alg] });
  }

  if (alg === 'HS256' && process.env.SUPABASE_JWT_SECRET) {
    return jwt.verify(token, process.env.SUPABASE_JWT_SECRET, { algorithms: ['HS256'] });
  }

  throw new Error(`Unsupported upstream Supabase JWT algorithm: ${alg}`);
}

async function provisionOrResolveSupabaseUser(supaClaims, req = {}) {
  const email = String(supaClaims.email || '').trim().toLowerCase();
  const subId = supaClaims.sub;
  if (!email) {
    const err = new Error('Verified email claim missing from Supabase token');
    err.statusCode = 401;
    throw err;
  }

  const lookupRes = await pool.query('SELECT * FROM public.auth_lookup_user_by_email($1)', [email]);
  let user = lookupRes.rows[0];

  // Auto-provision first-time OAuth user cleanly in their own isolated company under FORCE RLS (BUG-01)
  if (!user) {
    const newCompanyId = uuidv4();
    const displayName = supaClaims.user_metadata?.full_name || supaClaims.user_metadata?.name || email.split('@')[0];
    const compName = supaClaims.user_metadata?.companyName || `${displayName}'s Workspace`;
    const baseSlug = `${compName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'workspace'}-${crypto.randomBytes(3).toString('hex')}`;

    user = await runWithTenantContext(newCompanyId, async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.current_tenant', $1, true)", [newCompanyId]);
        await client.query(
          "INSERT INTO companies (id, name, slug, plan, status) VALUES ($1, $2, $3, 'starter', 'active')",
          [newCompanyId, compName, baseSlug]
        );
        const randomHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
        const uIns = await client.query(
          `INSERT INTO users (id, company_id, name, email, password_hash, role, status)
           VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, 'owner', 'active')
           RETURNING id, company_id, name, email, role, status, COALESCE(permissions_version, 1) AS permissions_version`,
          [subId || null, newCompanyId, displayName, email, randomHash]
        );
        const createdUser = uIns.rows[0];
        await client.query(
          "INSERT INTO user_companies (user_id, company_id, role, status) VALUES ($1, $2, 'owner', 'active') ON CONFLICT DO NOTHING",
          [createdUser.id, newCompanyId]
        );
        await client.query('INSERT INTO usage_metrics (company_id) VALUES ($1) ON CONFLICT DO NOTHING', [newCompanyId]).catch(() => {});
        await client.query('COMMIT');
        return createdUser;
      } catch (provErr) {
        await client.query('ROLLBACK').catch(() => {});
        throw provErr;
      } finally {
        client.release();
      }
    });
  }

  if (user.status && user.status !== 'active') {
    const err = new Error('Account is suspended or deactivated');
    err.statusCode = 403;
    throw err;
  }

  return runWithTenantContext(user.company_id, async () => {
    const compRes = await pool.query('SELECT id, name, slug, logo_url, plan FROM companies WHERE id = $1', [user.company_id]);
    const company = compRes.rows[0] || { name: 'Markova OS', plan: 'starter' };

    const permRes = await pool.query(
      `SELECT p.action FROM permissions p
       JOIN role_permissions rp ON p.id = rp.permission_id
       JOIN user_roles ur ON rp.role_id = ur.role_id
       WHERE ur.user_id = $1`,
      [user.id]
    ).catch(() => ({ rows: [] }));
    const permissions = permRes.rows.map((r) => r.action);
    if ((user.role || '').toLowerCase() === 'owner' && !permissions.includes('*')) {
      permissions.unshift('*');
    }

    const sessionId = uuidv4();
    const refreshToken = crypto.randomBytes(40).toString('hex');
    const refreshTokenHash = sha256Hex(refreshToken);
    const refreshExpiresAt = new Date(Date.now() + REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000);
    const pver = user.permissions_version || user.pver || 1;

    await pool.query(
      `INSERT INTO sessions (id, user_id, company_id, device_info, ip_address, expires_at, refresh_token_hash, family_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        sessionId,
        user.id,
        user.company_id,
        { userAgent: req.headers?.['user-agent'], authSource: 'supabase_exchange' },
        req.ip || '127.0.0.1',
        refreshExpiresAt.toISOString(),
        refreshTokenHash,
        sessionId,
      ]
    );

    const token = signTenantJwt({
      userId: user.id,
      email: user.email,
      companyId: user.company_id,
      name: user.name,
      role: user.role,
      sessionId,
      pver,
      permissions,
      subscriptionPlan: company.plan || 'starter',
    });

    return {
      success: true,
      token,
      refreshToken,
      user: {
        id: user.id,
        company_id: user.company_id,
        company_name: company.name,
        company_slug: company.slug,
        company_logo: company.logo_url,
        name: user.name,
        email: user.email,
        role: user.role,
        permissions,
      },
    };
  });
}

app.post(['/api/auth/exchange-supabase', '/v1/auth/exchange-supabase'], async (req, res) => {
  if ((process.env.AUTH_MODE || 'hybrid').toLowerCase() === 'local') {
    return res.status(404).json({ error: 'Supabase token exchange is disabled in local/on-premise auth mode' });
  }

  const upstreamToken =
    req.body?.supabaseAccessToken ||
    (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : null);
  if (!upstreamToken) {
    return res.status(400).json({ error: 'supabaseAccessToken is required' });
  }

  try {
    const supaClaims = await verifyUpstreamSupabaseToken(upstreamToken);
    const result = await provisionOrResolveSupabaseUser(supaClaims, req);
    setRefreshCookie(res, result.refreshToken);
    if (!shouldAllowBodyRefresh()) {
      const { refreshToken: _rt, ...safeResult } = result;
      return res.json(safeResult);
    }
    return res.json(result);
  } catch (err) {
    console.error('Supabase Token Exchange Error:', err.message);
    return res.status(err.statusCode || 401).json({ error: err.statusCode ? err.message : 'Invalid or expired Supabase session token' });
  }
});

// ----------------------------------------------------------------------------
// Platform Operator Dedicated Login (P0-AUTH-001 / F-01 / F-30)
// Queries EXCLUSIVELY `platform_admins` (NEVER tenant `users`), enforces TOTP MFA,
// and mints a short-lived RS256 `aud: 'markova-platform-admin'` JWT.
// ----------------------------------------------------------------------------
app.post(
  ['/api/auth/admin/login', '/v1/auth/admin/login'],
  async (req, res) => {
    const { email, password, totpCode } = req.body || {};
    const normalizedEmail = String(email || '').trim().toLowerCase();

    if (!normalizedEmail || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const adminIp = req.ip || 'unknown';

    try {
      const throttle = await checkAuthThrottle('admin_login', normalizedEmail, adminIp);
      if (throttle.locked) {
        res.setHeader('Retry-After', '900');
        return res.status(429).json({ error: 'Too many failed operator login attempts. Try again in 15 minutes.' });
      }

      const adminRes = await pool.query(
        'SELECT id, email, name, password_hash, role, totp_secret_enc, totp_enabled, is_active FROM platform_admins WHERE LOWER(email) = $1 LIMIT 1',
        [normalizedEmail]
      );

      if (adminRes.rows.length === 0) {
        const { pairCount } = await recordAuthFailure('admin_login', normalizedEmail, adminIp);
        if (pairCount >= 5) {
          res.setHeader('Retry-After', '900');
          return res.status(429).json({ error: 'Too many failed operator login attempts. Try again in 15 minutes.' });
        }
        return res.status(401).json({ error: 'Invalid operator credentials' });
      }

      const admin = adminRes.rows[0];
      if (!admin.is_active) {
        return res.status(403).json({ error: 'Platform operator account is disabled' });
      }

      const isValidPassword = await bcrypt.compare(password, admin.password_hash);
      if (!isValidPassword) {
        const { pairCount } = await recordAuthFailure('admin_login', normalizedEmail, adminIp);
        if (pairCount >= 5) {
          res.setHeader('Retry-After', '900');
          return res.status(429).json({ error: 'Too many failed operator login attempts. Try again in 15 minutes.' });
        }
        return res.status(401).json({ error: 'Invalid operator credentials' });
      }

      // Mandatory TOTP MFA verification (always required when enabled or in production)
      const requireTotp = admin.totp_enabled || process.env.NODE_ENV === 'production';
      if (requireTotp) {
        if (!admin.totp_secret_enc) {
          return res.status(403).json({ error: 'TOTP MFA is not enrolled for this platform operator' });
        }
        let totpSecretPlain = admin.totp_secret_enc;
        if (typeof totpSecretPlain === 'string' && totpSecretPlain.startsWith('v1:gcm:')) {
          const vault = new LocalVault(pool);
          totpSecretPlain = await vault.decryptEnvelope('platform-admins', totpSecretPlain);
        }
        if (!totpUtil.verifyTotp(totpSecretPlain, totpCode)) {
          const { pairCount: count } = await recordAuthFailure('admin_login', normalizedEmail, adminIp);
          if (count >= 5) {
            await pool.query(
              `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, new_value)
               VALUES (NULL, $1, 'PLATFORM_ADMIN_LOCKOUT', 'platform_admin', $1, $2)`,
              [admin.id, JSON.stringify({ email: normalizedEmail, ip: adminIp, reason: 'totp_failed' })]
            ).catch(() => {});
            res.setHeader('Retry-After', '900');
            return res.status(429).json({ error: 'Too many failed operator login attempts. Try again in 15 minutes.' });
          }
          return res.status(401).json({ error: 'Valid 6-digit TOTP MFA code is required' });
        }
      }

      await clearAuthThrottle('admin_login', normalizedEmail, adminIp);
      await pool.query('UPDATE platform_admins SET last_login_at = NOW() WHERE id = $1', [admin.id]);

      const token = signPlatformAdminJwt(admin);

      await pool.query(
        `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, new_value)
         VALUES (NULL, $1, 'PLATFORM_ADMIN_LOGIN', 'platform_admin', $1, $2)`,
        [admin.id, JSON.stringify({ email: admin.email, role: admin.role, ip: req.ip })]
      ).catch(() => {});

      res.json({
        success: true,
        token,
        user: {
          id: admin.id,
          name: admin.name,
          email: admin.email,
          role: admin.role,
          aud: 'markova-platform-admin',
        },
      });
    } catch (error) {
      console.error('Platform Admin Login Error:', error);
      res.status(500).json({ error: 'Internal Server Error during operator login' });
    }
  }
);

// ----------------------------------------------------------------------------
// Platform Operator Audited Impersonation (P0-AUTH-001 / P0-DEF-022 / F-01 / F-22)
// Step 1: Issue 60-second single-use opaque code stored in Valkey (never passes JWT in URL/localStorage cross-origin)
// ----------------------------------------------------------------------------
app.post(
  ['/api/auth/admin/impersonate', '/v1/auth/admin/impersonate'],
  async (req, res) => {
    const authHeader = req.headers['authorization'];
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing platform operator token' });
    }
    const token = authHeader.slice(7).trim();

    try {
      const decoded = verifyMarkovaJwt(token, { audience: 'markova-platform-admin' });
      const adminRole = String(decoded.role || '').toUpperCase();
      if (!['SUPER_ADMIN', 'PLATFORM_ADMIN', 'SUPPORT_ADMIN', 'BILLING_ADMIN'].includes(adminRole)) {
        return res.status(403).json({ error: 'Forbidden: Platform operator role required' });
      }

      const targetCompanyId = req.body?.targetCompanyId || req.body?.companyId;
      const reason = req.body?.reason;
      if (!targetCompanyId) return res.status(400).json({ error: 'targetCompanyId is required' });
      if (!reason || String(reason).trim().length < 10) {
        return res.status(400).json({ error: 'Audit reason (>= 10 characters) is required for tenant impersonation' });
      }

      return await runWithTenantContext(targetCompanyId, async () => {
        const targetRes = await pool.query(
          `SELECT u.id, u.company_id, u.name, u.email, u.role, c.name AS company_name, c.slug AS company_slug, c.plan
           FROM users u
           JOIN companies c ON c.id = u.company_id
           WHERE u.company_id = $1 AND COALESCE(u.status, 'active') = 'active'
           ORDER BY CASE WHEN LOWER(u.role) = 'owner' THEN 0 ELSE 1 END, u.created_at ASC
           LIMIT 1`,
          [targetCompanyId]
        );
        if (targetRes.rows.length === 0) {
          return res.status(404).json({ error: 'Target company not found or has no active users' });
        }

        const targetUser = targetRes.rows[0];
        const oneTimeCode = crypto.randomBytes(32).toString('base64url');
        const codeHash = sha256Hex(oneTimeCode);
        const record = JSON.stringify({
          targetUserId: targetUser.id,
          targetCompanyId: targetUser.company_id,
          targetEmail: targetUser.email,
          targetName: targetUser.name,
          targetRole: targetUser.role,
          companyName: targetUser.company_name,
          companySlug: targetUser.company_slug,
          plan: targetUser.plan || 'starter',
          adminId: decoded.sub,
          adminEmail: decoded.email,
          reason: String(reason).trim(),
        });

        if (!redisClient.isReady) {
          return res.status(503).json({ error: 'Session broker (Valkey) unavailable for impersonation code issuance' });
        }
        await redisClient.set(`imp_code:${codeHash}`, record, { EX: 60 });

        await pool.query(
          `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, new_value)
           VALUES ($1, NULL, 'IMPERSONATE_CODE_ISSUED', 'company', $1, $2)`,
          [targetUser.company_id, JSON.stringify({ adminId: decoded.sub, adminEmail: decoded.email, reason: String(reason).trim(), targetUserId: targetUser.id })]
        ).catch(() => {});

        return res.json({
          success: true,
          code: oneTimeCode,
          expiresInSeconds: 60,
        });
      });
    } catch (err) {
      console.error('Impersonation error:', err.message);
      res.status(403).json({ error: 'Forbidden: Invalid platform operator token' });
    }
  }
);

// Step 2: Cross-Origin Redemption on client-dashboard origin (Single-Use Atomic GETDEL)
app.post(['/api/auth/impersonation/redeem', '/v1/auth/impersonation/redeem'], async (req, res) => {
  const { code } = req.body || {};
  if (!code || typeof code !== 'string') {
    return res.status(400).json({ error: 'Impersonation code is required' });
  }

  try {
    if (!redisClient.isReady) {
      return res.status(503).json({ error: 'Session broker unavailable' });
    }
    const key = `imp_code:${sha256Hex(code)}`;
    const raw = typeof redisClient.getDel === 'function'
      ? await redisClient.getDel(key)
      : await (async () => { const v = await redisClient.get(key); if (v) await redisClient.del(key); return v; })();

    if (!raw) {
      return res.status(401).json({ error: 'Impersonation code is invalid, expired, or already used' });
    }

    const data = JSON.parse(raw);
    const sessionId = uuidv4();
    const token = signTenantJwt(
      {
        userId: data.targetUserId,
        email: data.targetEmail,
        companyId: data.targetCompanyId,
        name: data.targetName,
        role: data.targetRole,
        sessionId,
        permissions: ['*'],
        subscriptionPlan: data.plan,
        act: { sub: data.adminId, email: data.adminEmail, reason: data.reason },
        impersonator_id: data.adminId,
      },
      '15m'
    );

    await runWithTenantContext(data.targetCompanyId, () =>
      pool.query(
        `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, new_value)
         VALUES ($1, NULL, 'IMPERSONATE_SESSION_REDEEMED', 'company', $1, $2)`,
        [data.targetCompanyId, JSON.stringify({ adminId: data.adminId, targetUserId: data.targetUserId, reason: data.reason, sessionId })]
      )
    ).catch(() => {});

    res.json({
      success: true,
      token,
      user: {
        id: data.targetUserId,
        name: data.targetName,
        email: data.targetEmail,
        role: data.targetRole,
        company_id: data.targetCompanyId,
        company_name: data.companyName,
        company_slug: data.companySlug,
        impersonatorId: data.adminId,
        impersonationReason: data.reason,
      },
    });
  } catch (err) {
    console.error('Impersonation redeem error:', err.message);
    res.status(500).json({ error: 'Failed to redeem impersonation code' });
  }
});

// Token Verification Endpoint
app.post(['/api/auth/verify-token', '/v1/auth/verify-token'], async (req, res) => {
  const { token } = req.body;

  if (!token) {
    return res.status(400).json({ error: 'Token is required' });
  }

  try {
    const decoded = verifyMarkovaJwt(token);
    const sid = decoded.sid || decoded.sessionId;
    if (sid) {
      const sessionRes = await pool.query('SELECT revoked_at FROM sessions WHERE id = $1', [sid]);
      if (sessionRes.rows.length === 0 || sessionRes.rows[0].revoked_at) {
        return res.json({ valid: false, error: 'Session has been revoked' });
      }
    }
    res.json({ valid: true, decoded });
  } catch (err) {
    res.json({ valid: false, error: 'Token invalid or expired' });
  }
});

// Refresh Token Endpoint — HttpOnly Cookie + SHA-256 Hashed Single-Use Rotation with Family Theft Detection (P0-SEC-012 / F-12 / A8)
app.post(['/api/auth/refresh-token', '/v1/auth/refresh', '/v1/auth/refresh-token'], async (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies['__Secure-markova_rt'] || cookies['markova_rt'] || null;
  const allowBody = shouldAllowBodyRefresh();
  const bodyToken = allowBody ? req.body?.refreshToken || null : null;

  const usingCookie = Boolean(cookieToken);
  const refreshToken = cookieToken || bodyToken;
  if (!refreshToken) return res.status(400).json({ error: 'Refresh token is required' });

  if (usingCookie) {
    if (req.headers['x-markova-csrf'] !== '1') {
      return res.status(403).json({ error: 'Forbidden: Missing CSRF confirmation header' });
    }
    const originHeader = req.headers.origin;
    if (!isAllowedOriginHeader(originHeader)) {
      return res.status(403).json({ error: 'Forbidden: Invalid request origin' });
    }
  }

  const tokenHash = sha256Hex(refreshToken);
  let sessionCompanyId = null;
  try {
    const metaRes = await pool.query(
      'SELECT session_id, company_id FROM public.auth_lookup_session_tenant($1)',
      [tokenHash]
    );
    if (metaRes.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid refresh token' });
    }
    sessionCompanyId = metaRes.rows[0].company_id;
  } catch (lookupErr) {
    console.error('Refresh Token Lookup Error:', lookupErr);
    return res.status(500).json({ error: 'Internal Server Error' });
  }

  return runWithTenantContext(sessionCompanyId, async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
    const sessionRes = await client.query(
      `SELECT s.id AS session_id, s.user_id, s.company_id, s.expires_at, s.revoked_at,
              s.family_id, s.replaced_by,
              u.name, u.email, u.role, u.status, COALESCE(u.permissions_version, 1) AS pver, c.plan
       FROM sessions s
       JOIN users u ON s.user_id = u.id
       JOIN companies c ON s.company_id = c.id
       WHERE s.refresh_token_hash = $1
       FOR UPDATE`,
      [tokenHash]
    );

    if (sessionRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'Invalid refresh token' });
    }

    const session = sessionRes.rows[0];

    // Reuse detection: a previously rotated refresh token was replayed -> revoke ENTIRE session family!
    if (session.replaced_by) {
      const famId = session.family_id || session.session_id;
      const revokedFamily = await client.query(
        'UPDATE sessions SET revoked_at = NOW() WHERE family_id = $1 OR id = $1 RETURNING id',
        [famId]
      );
      await client.query('COMMIT');
      if (redisClient.isReady) {
        for (const r of revokedFamily.rows) {
          await redisClient.set(`revoked_sid:${r.id}`, '1', { EX: 900 });
          await redisClient.set(`session_revoked:${r.id}`, 'true', { EX: 900 });
        }
      }
      return res.status(401).json({ error: 'Refresh token reuse detected. Entire session family revoked.', code: 'REFRESH_TOKEN_REUSE_DETECTED' });
    }

    if (session.revoked_at || session.status !== 'active' || new Date(session.expires_at) < new Date()) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'Session expired or revoked' });
    }

    // Rotate refresh token atomically
    const newSessionId = uuidv4();
    const newRefreshToken = crypto.randomBytes(40).toString('hex');
    const newRefreshHash = sha256Hex(newRefreshToken);
    const newExpiresAt = new Date(Date.now() + REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000);
    const familyId = session.family_id || session.session_id;

    await client.query(
      `INSERT INTO sessions (id, user_id, company_id, device_info, ip_address, expires_at, refresh_token_hash, family_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [newSessionId, session.user_id, session.company_id, { userAgent: req.headers['user-agent'] }, req.ip || '127.0.0.1', newExpiresAt.toISOString(), newRefreshHash, familyId]
    );
    await client.query(
      'UPDATE sessions SET replaced_by = $1, revoked_at = NOW() WHERE id = $2',
      [newSessionId, session.session_id]
    );

    const permRes = await client.query(
      `SELECT p.action FROM permissions p
       JOIN role_permissions rp ON p.id = rp.permission_id
       JOIN user_roles ur ON rp.role_id = ur.role_id
       WHERE ur.user_id = $1`,
      [session.user_id]
    );
    const permissions = permRes.rows.map((r) => r.action);
    if ((session.role || '').toLowerCase() === 'owner' && !permissions.includes('*')) {
      permissions.unshift('*');
    }

    await client.query('COMMIT');

    const token = signTenantJwt({
      userId: session.user_id,
      email: session.email,
      companyId: session.company_id,
      name: session.name,
      role: session.role,
      sessionId: newSessionId,
      pver: session.pver || 1,
      permissions,
      subscriptionPlan: session.plan,
    });

      setRefreshCookie(res, newRefreshToken);
      const refreshBody = { success: true, token };
      if (allowBody) {
        refreshBody.refreshToken = newRefreshToken;
      }
      res.json(refreshBody);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('Refresh Token Error:', err);
      res.status(500).json({ error: 'Internal Server Error' });
    } finally {
      client.release();
    }
  });
});

// Logout User — Instant <50ms Valkey Revocation + Cookie Clear (P0-SEC-014 / F-14 / A8)
app.post(['/api/auth/logout', '/v1/auth/logout'], async (req, res) => {
  const authHeader = req.headers.authorization;
  const cookies = parseCookies(req.headers.cookie);
  const cookieRt = cookies['__Secure-markova_rt'] || cookies['markova_rt'] || null;

  clearRefreshCookie(res);

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    if (cookieRt) {
      try {
        const tokenHash = sha256Hex(cookieRt);
        const metaRes = await pool.query(
          'SELECT session_id, company_id FROM public.auth_lookup_session_tenant($1)',
          [tokenHash]
        );
        if (metaRes.rows.length > 0) {
          const { session_id: sid, company_id: cid } = metaRes.rows[0];
          await runWithTenantContext(cid, () =>
            pool.query('UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE id = $1', [sid])
          );
          if (redisClient.isReady) {
            await redisClient.set(`revoked_sid:${sid}`, '1', { EX: 900 });
            await redisClient.set(`session_revoked:${sid}`, 'true', { EX: 900 });
          }
        }
      } catch {}
      return res.json({ success: true });
    }
    return res.status(400).json({ error: 'Token is required' });
  }

  const token = authHeader.slice(7).trim();
  try {
    const decoded = verifyMarkovaJwt(token);
    const sid = decoded.sid || decoded.sessionId;
    const cid = decoded.companyId || decoded.company_id;
    if (sid) {
      await runWithTenantContext(cid, () =>
        pool.query('UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE id = $1', [sid])
      );
      if (redisClient.isReady) {
        await redisClient.set(`revoked_sid:${sid}`, '1', { EX: 900 });
        await redisClient.set(`session_revoked:${sid}`, 'true', { EX: 900 });
      }
    }
    res.json({ success: true });
  } catch (err) {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
});

// Workspace Switcher for Multi-Org Users (`user_companies` — P0-AUTH-002 / F-02 / BUG-02)
app.post(['/api/auth/switch-workspace', '/v1/auth/switch-workspace'], async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const { targetCompanyId } = req.body || {};
  if (!targetCompanyId) return res.status(400).json({ error: 'targetCompanyId is required' });

  try {
    const decoded = verifyMarkovaJwt(authHeader.slice(7).trim(), { audience: 'markova-tenant' });
    const userId = decoded.sub || decoded.userId;
    const oldSid = decoded.sid || decoded.sessionId;
    const tokenPver = typeof decoded.pver === 'number' ? decoded.pver : null;

    if (redisClient.isReady) {
      const [revNew, revLegacy, suspended, pverStr] = await redisClient.mGet([
        oldSid ? `revoked_sid:${oldSid}` : '__noop_1__',
        oldSid ? `session_revoked:${oldSid}` : '__noop_2__',
        `user_suspended:${userId}`,
        `user_pver:${userId}`,
      ]);
      if (revNew || revLegacy) return res.status(401).json({ error: 'Session has been revoked', code: 'SESSION_REVOKED' });
      if (suspended) return res.status(401).json({ error: 'User account has been suspended', code: 'USER_SUSPENDED' });
      if (tokenPver !== null && pverStr !== null && Number(pverStr) > tokenPver) {
        return res.status(401).json({ error: 'Permissions updated. Please refresh your session.', code: 'PERMISSIONS_STALE' });
      }
    }

    const memRes = await pool.query(
      'SELECT * FROM public.auth_verify_workspace_membership($1::uuid, $2::uuid)',
      [userId, targetCompanyId]
    );
    if (memRes.rows.length === 0) {
      return res.status(403).json({ error: 'Forbidden: Not an active member of target workspace' });
    }

    const m = memRes.rows[0];
    return runWithTenantContext(m.company_id, async () => {
      let permissions = [];
      if ((m.role || '').toLowerCase() === 'owner') {
        permissions = ['*'];
      } else {
        const fallbackPermRes = await pool.query(
          `SELECT p.action
           FROM permissions p
           JOIN role_permissions rp ON p.id = rp.permission_id
           JOIN roles r ON rp.role_id = r.id
           WHERE LOWER(r.name) = LOWER($1) AND (r.company_id = $2 OR r.company_id IS NULL)`,
          [m.role, m.company_id]
        );
        permissions = fallbackPermRes.rows.map((r) => r.action);
      }

      const sessionId = uuidv4();
      const refreshToken = crypto.randomBytes(40).toString('hex');
      const refreshTokenHash = sha256Hex(refreshToken);
      const refreshExpiresAt = new Date(Date.now() + REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000);

      await pool.query(
        `INSERT INTO sessions (id, user_id, company_id, device_info, ip_address, expires_at, refresh_token_hash, family_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          sessionId,
          userId,
          m.company_id,
          { userAgent: req.headers['user-agent'], authSource: 'switch_workspace' },
          req.ip || '127.0.0.1',
          refreshExpiresAt.toISOString(),
          refreshTokenHash,
          sessionId,
        ]
      );

      const token = signTenantJwt({
        userId,
        email: m.user_email,
        companyId: m.company_id,
        name: m.user_name,
        role: m.role,
        sessionId,
        pver: m.pver || 1,
        permissions,
        subscriptionPlan: m.plan || 'starter',
      });

      setRefreshCookie(res, refreshToken);
      const swBody = {
        success: true,
        token,
        user: {
          id: userId,
          company_id: m.company_id,
          company_name: m.company_name,
          company_slug: m.company_slug,
          name: m.user_name,
          email: m.user_email,
          role: m.role,
          permissions,
        },
      };
      if (shouldAllowBodyRefresh()) {
        swBody.refreshToken = refreshToken;
      }
      return res.json(swBody);
    });
  } catch (err) {
    return res.status(401).json({ error: 'Invalid authentication token' });
  }
});

// Current authenticated user (Self-service profile endpoint)
app.get(['/api/auth/me', '/v1/auth/me', '/v1/users/me'], authenticateUser, async (req, res) => {
  try {
    const userRes = await pool.query(
      `SELECT u.id, u.company_id, u.name, u.email, u.role, u.status,
              u.avatar_url, u.phone, u.bio, u.notification_prefs, u.department_id, u.created_at,
              c.name AS company_name, c.slug AS company_slug, c.logo_url AS company_logo, c.plan,
              d.name AS department_name
       FROM users u
       LEFT JOIN companies c ON c.id = u.company_id
       LEFT JOIN departments d ON d.id = u.department_id
       WHERE u.id = $1`,
      [req.user.userId]
    );

    if (userRes.rows.length === 0) {
      // Multi-org switched workspace member: verify active membership in req.user.companyId via SECURITY DEFINER RPC
      const memRes = await pool.query(
        'SELECT * FROM public.auth_verify_workspace_membership($1::uuid, $2::uuid)',
        [req.user.userId, req.user.companyId]
      );
      if (memRes.rows.length === 0) {
        return res.status(404).json({ error: 'User not found' });
      }
      const m = memRes.rows[0];
      const permissions = Array.isArray(req.user.permissions) ? [...req.user.permissions] : [];
      if ((m.role || '').toLowerCase() === 'owner' && !permissions.includes('*')) {
        permissions.unshift('*');
      }
      return res.json({
        id: req.user.userId,
        company_id: m.company_id,
        company_name: m.company_name,
        company_slug: m.company_slug,
        company_logo: null,
        name: m.user_name,
        email: m.user_email,
        role: m.role,
        status: m.status,
        avatar_url: null,
        phone: null,
        bio: null,
        notification_prefs: {},
        department_id: null,
        department_name: null,
        created_at: null,
        permissions
      });
    }

    const row = userRes.rows[0];

    // Compute effective permissions
    let permissions = req.user.permissions || [];
    if (!permissions || permissions.length === 0) {
      const permsRes = await pool.query(`
        SELECT DISTINCT p.action
        FROM permissions p
        JOIN role_permissions rp ON p.id = rp.permission_id
        JOIN roles r ON rp.role_id = r.id
        WHERE (LOWER(r.name) = LOWER($1)) AND (r.company_id = $2 OR r.company_id IS NULL)
      `, [row.role, row.company_id]);
      permissions = permsRes.rows.map(r => r.action);
    }
    if ((row.role || '').toLowerCase() === 'owner') {
      if (!permissions.includes('*')) permissions.unshift('*');
    }

    res.json({
      id: row.id,
      company_id: row.company_id,
      company_name: row.company_name,
      company_slug: row.company_slug,
      company_logo: row.company_logo,
      name: row.name,
      email: row.email,
      role: row.role,
      status: row.status,
      avatar_url: row.avatar_url || null,
      phone: row.phone || null,
      bio: row.bio || null,
      notification_prefs: row.notification_prefs || {},
      department_id: row.department_id || null,
      department_name: row.department_name || null,
      created_at: row.created_at,
      permissions
    });
  } catch (err) {
    console.error('Error in /v1/auth/me:', err);
    return res.status(500).json({ error: 'Failed to retrieve profile' });
  }
});

// Update current user profile
app.patch(['/api/auth/me', '/v1/auth/me', '/v1/users/me'], authenticateUser, async (req, res) => {
  const { name, avatar_url, phone, bio, notification_prefs } = req.body;
  try {
    const updates = [];
    const values = [];
    let idx = 1;

    if (name !== undefined) {
      updates.push(`name = $${idx++}`);
      values.push(name.trim());
    }
    if (avatar_url !== undefined) {
      updates.push(`avatar_url = $${idx++}`);
      values.push(avatar_url);
    }
    if (phone !== undefined) {
      updates.push(`phone = $${idx++}`);
      values.push(phone ? phone.trim() : null);
    }
    if (bio !== undefined) {
      updates.push(`bio = $${idx++}`);
      values.push(bio ? bio.trim() : null);
    }
    if (notification_prefs !== undefined) {
      updates.push(`notification_prefs = $${idx++}`);
      values.push(typeof notification_prefs === 'object' ? JSON.stringify(notification_prefs) : notification_prefs);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields provided to update' });
    }

    updates.push(`updated_at = CURRENT_TIMESTAMP`);
    values.push(req.user.userId);

    const query = `
      UPDATE users
      SET ${updates.join(', ')}
      WHERE id = $${idx}
      RETURNING id, name, email, role, avatar_url, phone, bio, notification_prefs, updated_at
    `;

    const result = await pool.query(query, values);
    res.json({
      success: true,
      user: result.rows[0]
    });
  } catch (err) {
    console.error('Error updating user profile:', err);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

// Change Password
app.post(['/api/auth/me/change-password', '/v1/auth/me/change-password', '/v1/users/me/change-password'], authenticateUser, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Current password and new password are required' });
  }
  const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{12,}$/;
  if (!passwordRegex.test(newPassword)) {
    return res.status(400).json({ error: 'New password must be at least 12 characters long and contain uppercase, lowercase, number, and special character' });
  }

  try {
    const userRes = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.userId]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const isValid = await bcrypt.compare(currentPassword, userRes.rows[0].password_hash);
    if (!isValid) {
      return res.status(401).json({ error: 'Incorrect current password' });
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    await pool.query('UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [newHash, req.user.userId]);

    res.json({ success: true, message: 'Password updated successfully' });
  } catch (err) {
    console.error('Error changing password:', err);
    res.status(500).json({ error: 'Failed to update password' });
  }
});

// Request Email Change with Re-verification
app.post(['/api/auth/me/request-email-change', '/v1/auth/me/request-email-change'], authenticateUser, async (req, res) => {
  const { newEmail, password } = req.body;
  if (!newEmail || !password) {
    return res.status(400).json({ error: 'New email address and current password are required' });
  }

  const normalizedEmail = newEmail.trim().toLowerCase();
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(normalizedEmail)) {
    return res.status(400).json({ error: 'Invalid email address format' });
  }

  try {
    const userRes = await pool.query('SELECT password_hash, email FROM users WHERE id = $1', [req.user.userId]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const isValid = await bcrypt.compare(password, userRes.rows[0].password_hash);
    if (!isValid) {
      return res.status(401).json({ error: 'Incorrect password' });
    }

    if (userRes.rows[0].email === normalizedEmail) {
      return res.status(400).json({ error: 'New email is identical to current email' });
    }

    const existing = await pool.query('SELECT id FROM users WHERE email = $1 AND id != $2', [normalizedEmail, req.user.userId]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'This email is already registered to another account' });
    }

    const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    await pool.query(`
      UPDATE users 
      SET pending_email = $1, email_verification_token = $2, email_verification_expires_at = $3
      WHERE id = $4
    `, [normalizedEmail, verificationCode, expiresAt.toISOString(), req.user.userId]);

    let emailSent = false;
    const apiKey = (process.env.RESEND_API_KEY || '').trim().replace(/^['"]|['"]$/g, '');
    if (apiKey) {
      const fromEmail = (process.env.RESEND_FROM_EMAIL || '').trim().replace(/^['"]|['"]$/g, '') || 'Markova AI <onboarding@resend.dev>';
      const payload = JSON.stringify({
        from: fromEmail,
        to: [normalizedEmail],
        subject: 'Verify Your New Email Address - Markova OS',
        html: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 32px 24px; background: #0f172a; color: #f8fafc; border-radius: 14px; border: 1px solid #1e293b;">
            <h2 style="color: #ffffff; margin-top: 0;">Verify Your New Email</h2>
            <p style="color: #94a3b8; font-size: 15px;">You requested to change your Markova OS account email to <strong>${normalizedEmail}</strong>.</p>
            <div style="background: rgba(30, 41, 59, 0.8); border: 1px solid #334155; padding: 20px; border-radius: 10px; text-align: center; margin: 24px 0;">
              <span style="font-family: monospace; font-size: 32px; letter-spacing: 6px; font-weight: 700; color: #38bdf8;">${verificationCode}</span>
            </div>
            <p style="color: #64748b; font-size: 12px; margin-bottom: 0;">This code will expire in 15 minutes. If you did not request this change, please ignore this email.</p>
          </div>
        `
      });

      try {
        await new Promise((resolve) => {
          const r = https.request({
            hostname: 'api.resend.com',
            port: 443,
            path: '/emails',
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload)
            }
          }, (resp) => {
            emailSent = resp.statusCode >= 200 && resp.statusCode < 300;
            resolve();
          });
          r.on('error', () => resolve());
          r.write(payload);
          r.end();
        });
      } catch (e) {
        console.warn('Failed to send verification email:', e);
      }
    }

    res.json({
      success: true,
      message: 'Verification code sent to ' + normalizedEmail,
      emailSent
    });
  } catch (err) {
    console.error('Error requesting email change:', err);
    res.status(500).json({ error: 'Failed to process email change request' });
  }
});

// Confirm Email Change with Code
app.post(['/api/auth/me/verify-email-change', '/v1/auth/me/verify-email-change'], authenticateUser, async (req, res) => {
  const { code } = req.body;
  if (!code) {
    return res.status(400).json({ error: 'Verification code is required' });
  }

  try {
    const userRes = await pool.query(`
      SELECT pending_email, email_verification_token, email_verification_expires_at
      FROM users WHERE id = $1
    `, [req.user.userId]);

    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const { pending_email, email_verification_token, email_verification_expires_at } = userRes.rows[0];

    if (!pending_email || !email_verification_token) {
      return res.status(400).json({ error: 'No email change is currently pending' });
    }

    if (email_verification_token !== code.trim()) {
      return res.status(400).json({ error: 'Invalid verification code' });
    }

    if (new Date(email_verification_expires_at) < new Date()) {
      return res.status(410).json({ error: 'Verification code has expired. Please request a new one.' });
    }

    await pool.query(`
      UPDATE users
      SET email = pending_email, pending_email = NULL, email_verification_token = NULL, email_verification_expires_at = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
    `, [req.user.userId]);

    res.json({
      success: true,
      message: 'Email address updated successfully to ' + pending_email,
      newEmail: pending_email
    });
  } catch (err) {
    console.error('Error verifying email change:', err);
    res.status(500).json({ error: 'Failed to verify email change' });
  }
});

// Test Email Dispatch Endpoint (Admin/Owner only)
app.post(['/api/auth/email/test', '/v1/auth/email/test'], authenticateUser, async (req, res) => {
  const userRole = (req.user.role || '').toLowerCase();
  if (userRole !== 'owner' && userRole !== 'admin' && userRole !== 'superadmin') {
    return res.status(403).json({ error: 'Only administrators or owners can test email dispatch.' });
  }

  const targetEmail = (req.body.email || req.user.email || '').trim().toLowerCase();
  if (!targetEmail) {
    return res.status(400).json({ error: 'Recipient email address is required.' });
  }

  const result = await sendInviteEmail({
    to: targetEmail,
    inviteUrl: (process.env.CLIENT_DASHBOARD_URL || req.headers.origin || 'https://app.markova.tech') + '/app/settings',
    inviterName: req.user.name || 'System Administrator',
    companyName: 'Markova OS Verification Test',
    roleName: 'System Test'
  });

  if (result.sent) {
    return res.json({
      success: true,
      message: `Test email dispatched successfully to ${targetEmail} via Resend.`,
      delivery: result
    });
  } else {
    return res.status(400).json({
      success: false,
      error: result.message || result.error || 'Failed to dispatch test email',
      delivery: result
    });
  }
});

// ============================================================================
// ENTERPRISE MULTI-USER RBAC & ORG MANAGEMENT SYSTEM
// ============================================================================

// Helper: Send Invite Email via Resend API (Option A) with graceful fallback
async function sendInviteEmail({ to, inviteUrl, inviterName, companyName, roleName }) {
  const rawKey = (process.env.RESEND_API_KEY || '').trim().replace(/^['"]|['"]$/g, '');
  if (!rawKey) {
    console.log(`[Invite Email] RESEND_API_KEY not configured. Generated magic invite link for ${to}: ${inviteUrl}`);
    return {
      sent: false,
      reason: 'RESEND_API_KEY_NOT_CONFIGURED',
      message: 'RESEND_API_KEY is not configured in the Auth Service environment variables.',
      inviteUrl
    };
  }

  const rawFrom = (process.env.RESEND_FROM_EMAIL || '').trim().replace(/^['"]|['"]$/g, '');
  const fromEmail = rawFrom || 'Markova AI <onboarding@resend.dev>';

  return new Promise((resolve) => {
    const payload = JSON.stringify({
      from: fromEmail,
      to: [to],
      subject: `You've been invited to join ${companyName || 'Markova OS'}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 580px; margin: 0 auto; padding: 36px 28px; background: #0f172a; color: #f8fafc; border-radius: 16px; border: 1px solid #1e293b;">
          <div style="text-align: center; margin-bottom: 28px;">
            <div style="display: inline-block; padding: 8px 16px; background: rgba(59, 130, 246, 0.12); border: 1px solid rgba(59, 130, 246, 0.3); border-radius: 20px; color: #60a5fa; font-size: 12px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase;">Markova OS Enterprise</div>
            <h1 style="font-size: 26px; font-weight: 700; color: #ffffff; margin: 16px 0 6px;">Team Invitation</h1>
            <p style="color: #94a3b8; font-size: 14px; margin: 0;">AI Call Center & Telephony Platform</p>
          </div>
          <div style="background: rgba(30, 41, 59, 0.6); padding: 24px; border-radius: 12px; border: 1px solid #334155; margin-bottom: 24px;">
            <p style="font-size: 15px; line-height: 1.6; margin: 0 0 16px;">Hello,</p>
            <p style="font-size: 15px; line-height: 1.6; margin: 0 0 16px;">
              <strong>${inviterName || 'An administrator'}</strong> has invited you to join <strong>${companyName || 'the team'}</strong> on Markova OS with the role of <span style="display: inline-block; padding: 2px 10px; background: #2563eb; color: #ffffff; border-radius: 6px; font-size: 13px; font-weight: 600;">${roleName}</span>.
            </p>
            <p style="font-size: 14px; color: #94a3b8; margin: 0 0 24px;">
              Accept your invitation to activate your access and get started:
            </p>
            <div style="text-align: center; margin: 28px 0;">
              <a href="${inviteUrl}" style="display: inline-block; background: linear-gradient(135deg, #2563eb 0%, #1d4ed8 100%); color: #ffffff; padding: 14px 34px; font-size: 15px; font-weight: 600; text-decoration: none; border-radius: 10px; box-shadow: 0 4px 18px rgba(37, 99, 235, 0.35);">
                Accept Invitation & Set Password
              </a>
            </div>
          </div>
          <div style="border-top: 1px solid #1e293b; padding-top: 20px; text-align: center;">
            <p style="font-size: 12px; color: #64748b; margin: 0 0 8px;">Or copy and paste this link into your browser:</p>
            <p style="font-size: 12px; color: #38bdf8; word-break: break-all; margin: 0 0 16px;">${inviteUrl}</p>
            <p style="font-size: 11px; color: #475569; margin: 0;">This invitation link will expire in 7 days.</p>
          </div>
        </div>
      `
    });

    const req = https.request({
      hostname: 'api.resend.com',
      port: 443,
      path: '/emails',
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${rawKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            const parsed = JSON.parse(data);
            console.log(`[Invite Email] Successfully sent email to ${to} via Resend (ID: ${parsed.id})`);
            resolve({ sent: true, data: parsed, id: parsed.id, inviteUrl });
          } catch (e) {
            resolve({ sent: true, raw: data, inviteUrl });
          }
        } else {
          let errMessage = 'Resend API returned status ' + res.statusCode;
          try {
            const errObj = JSON.parse(data);
            if (errObj.message) errMessage = errObj.message;
          } catch (e) {}
          console.warn(`[Invite Email] Resend API error (${res.statusCode}):`, errMessage);
          resolve({
            sent: false,
            reason: 'RESEND_API_ERROR',
            statusCode: res.statusCode,
            message: errMessage,
            error: data,
            inviteUrl
          });
        }
      });
    });

    req.on('error', (err) => {
      console.warn('[Invite Email] Network error to Resend:', err.message);
      resolve({
        sent: false,
        reason: 'NETWORK_ERROR',
        error: err.message,
        message: 'Network connection to Resend API failed: ' + err.message,
        inviteUrl
      });
    });

    req.write(payload);
    req.end();
  });
}

// Authentication Middleware (RT-05: RS256 multi-kid + aud='markova-tenant' + Valkey MGET revocation/suspension/pver)
async function authenticateUser(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Bearer token required' });
  }

  const token = authHeader.slice(7).trim();

  try {
    const decoded = verifyMarkovaJwt(token, { audience: 'markova-tenant' });
    const uid = decoded.sub || decoded.userId;
    const sid = decoded.sid || decoded.sessionId;
    const cid = decoded.companyId || decoded.company_id;
    const tokenPver = typeof decoded.pver === 'number' ? decoded.pver : null;

    if (!uid || !cid) {
      return res.status(401).json({ error: 'Unauthorized: Incomplete tenant token claims' });
    }

    if (redisClient.isReady) {
      const [revNew, revLegacy, suspended, pverStr] = await redisClient.mGet([
        sid ? `revoked_sid:${sid}` : '__noop_1__',
        sid ? `session_revoked:${sid}` : '__noop_2__',
        `user_suspended:${uid}`,
        `user_pver:${uid}`,
      ]);
      if (revNew || revLegacy) {
        return res.status(401).json({ error: 'Session has been revoked', code: 'SESSION_REVOKED' });
      }
      if (suspended) {
        return res.status(401).json({ error: 'User account has been suspended', code: 'USER_SUSPENDED' });
      }
      if (tokenPver !== null && pverStr !== null && Number(pverStr) > tokenPver) {
        return res.status(401).json({ error: 'Permissions updated. Please refresh your session.', code: 'PERMISSIONS_STALE' });
      }
    }

    req.user = {
      userId: uid,
      companyId: cid,
      sessionId: sid,
      name: decoded.name,
      role: decoded.role || 'viewer',
      permissions: Array.isArray(decoded.permissions) ? decoded.permissions : [],
    };
    return runWithTenantContext(req.user.companyId, () => next());
  } catch (_err) {
    return res.status(401).json({ error: 'Invalid or expired authentication token' });
  }
}

// Permission Guard Middleware Generator
function requirePermission(requiredPermission) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Unauthorized: Authentication required' });
    }

    const role = (req.user.role || '').toLowerCase();
    // Only tenant Owner (or explicit wildcard) bypasses granular permission checks (F-01)
    if (role === 'owner' || req.user.permissions?.includes('*')) {
      return next();
    }

    if (req.user.permissions?.includes(requiredPermission)) {
      return next();
    }

    return res.status(403).json({
      error: 'Forbidden: Insufficient permissions',
      requiredPermission,
      userRole: req.user.role
    });
  };
}

// ----------------------------------------------------------------------------
// 1. Members Management & Invitations List
// ----------------------------------------------------------------------------
app.get(['/api/auth/users', '/v1/users'], authenticateUser, requirePermission('users:read'), async (req, res) => {
  const companyId = req.user.companyId;

  try {
    // Active users in company
    const usersRes = await pool.query(`
      SELECT 
        u.id, u.name, u.email, u.role, u.status, u.created_at, u.department_id,
        d.name AS department_name,
        r.display_name AS role_display_name,
        (
          SELECT s.last_active 
          FROM sessions s 
          WHERE s.user_id = u.id AND s.revoked_at IS NULL 
          ORDER BY s.last_active DESC 
          LIMIT 1
        ) AS last_active
      FROM users u
      LEFT JOIN departments d ON u.department_id = d.id
      LEFT JOIN user_roles ur ON u.id = ur.user_id
      LEFT JOIN roles r ON (ur.role_id = r.id OR (LOWER(u.role) = LOWER(r.name) AND r.company_id IS NULL))
      WHERE u.company_id = $1
      GROUP BY u.id, d.name, r.display_name
      ORDER BY 
        CASE WHEN LOWER(u.role) = 'owner' THEN 1 WHEN LOWER(u.role) = 'admin' THEN 2 ELSE 3 END,
        u.created_at ASC
    `, [companyId]);

    // Pending invitations in company
    const invitesRes = await pool.query(`
      SELECT 
        i.id, i.email, i.role_name, i.status, i.token, i.expires_at, i.created_at, i.department_id,
        d.name AS department_name,
        u.name AS invited_by_name
      FROM invitations i
      LEFT JOIN departments d ON i.department_id = d.id
      LEFT JOIN users u ON i.invited_by = u.id
      WHERE i.company_id = $1 AND i.status = 'pending' AND i.expires_at > CURRENT_TIMESTAMP
      ORDER BY i.created_at DESC
    `, [companyId]);

    // Fetch company slug
    const compSlugRes = await pool.query('SELECT slug FROM companies WHERE id = $1', [companyId]);
    const companySlug = compSlugRes.rows[0]?.slug;

    // Construct client URL for invites (workspace-scoped)
    const baseUrl = process.env.CLIENT_DASHBOARD_URL || req.headers.origin || 'http://localhost:5173';
    const invitations = invitesRes.rows.map(inv => ({
      ...inv,
      invite_url: companySlug 
        ? `${baseUrl}/workspace/${companySlug}/accept-invite?token=${inv.token}`
        : `${baseUrl}/accept-invite?token=${inv.token}`
    }));

    res.json({
      success: true,
      users: usersRes.rows,
      invitations
    });
  } catch (err) {
    console.error('Error fetching company users:', err);
    res.status(500).json({ error: 'Failed to fetch team members' });
  }
});

// ----------------------------------------------------------------------------
// 2. Invite Member Endpoint (Resend.com Email + Copyable Magic Link)
// ----------------------------------------------------------------------------
app.post(['/api/auth/users/invite', '/v1/users/invite'], authenticateUser, requirePermission('users:invite'), async (req, res) => {
  const { email, role, departmentId, inviteType = 'email' } = req.body;
  const companyId = req.user.companyId;

  if (!role) {
    return res.status(400).json({ error: 'Role is required' });
  }

  const normalizedRole = String(role).trim().toLowerCase();
  if (!ALLOWED_TENANT_ROLES.has(normalizedRole)) {
    return res.status(400).json({
      error: `Invalid tenant role "${role}". Platform-operator roles cannot be assigned via tenant invitations.`,
    });
  }

  const isLinkInvite = inviteType === 'link' || !email || !email.trim();
  let normalizedEmail = null;

  if (!isLinkInvite) {
    normalizedEmail = email.trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(normalizedEmail)) {
      return res.status(400).json({ error: 'Invalid email address format' });
    }

    // Check if user already exists in this company
    const existingUser = await pool.query(
      'SELECT id, status FROM users WHERE email = $1 AND company_id = $2',
      [normalizedEmail, companyId]
    );
    if (existingUser.rows.length > 0) {
      return res.status(409).json({ error: 'A user with this email is already a member of this organization' });
    }
  }

  try {
    // Role Hierarchy & Permission Check (User Rule Option A: Admin can only grant permissions they possess)
    const userRole = (req.user.role || '').toLowerCase();
    if (userRole !== 'owner' && userRole !== 'superadmin') {
      if (role.toLowerCase() === 'owner') {
        return res.status(403).json({ error: 'Only the Owner can assign the Owner role' });
      }

      // Check role permissions vs inviter's permissions
      const targetRolePerms = await pool.query(`
        SELECT p.action
        FROM permissions p
        JOIN role_permissions rp ON p.id = rp.permission_id
        JOIN roles r ON rp.role_id = r.id
        WHERE (LOWER(r.name) = LOWER($1)) AND (r.company_id = $2 OR r.company_id IS NULL)
      `, [role, companyId]);

      const targetActions = targetRolePerms.rows.map(r => r.action);
      const inviterPerms = req.user.permissions || [];
      const hasExcessPerms = targetActions.some(action => !inviterPerms.includes(action) && !inviterPerms.includes('*'));

      if (hasExcessPerms) {
        return res.status(403).json({
          error: 'Forbidden: You cannot invite a member with permissions exceeding your own role'
        });
      }
    }

    // Lookup role ID
    const roleRes = await pool.query(
      'SELECT id, name, display_name FROM roles WHERE (LOWER(name) = LOWER($1)) AND (company_id = $2 OR company_id IS NULL) LIMIT 1',
      [role, companyId]
    );
    const roleId = roleRes.rows[0] ? roleRes.rows[0].id : null;
    const roleDisplayName = roleRes.rows[0] ? (roleRes.rows[0].display_name || roleRes.rows[0].name) : role;

    // Fetch company name & workspace slug
    const compRes = await pool.query('SELECT name, slug FROM companies WHERE id = $1', [companyId]);
    const companyName = compRes.rows[0] ? compRes.rows[0].name : 'Markova OS';
    const companySlug = compRes.rows[0] ? compRes.rows[0].slug : null;

    // Invalidate any existing pending invites for this email
    if (normalizedEmail) {
      await pool.query(
        "UPDATE invitations SET status = 'revoked' WHERE email = $1 AND company_id = $2 AND status = 'pending'",
        [normalizedEmail, companyId]
      );
    }

    // Generate 256-bit token & store ONLY SHA-256 token_hash (48h TTL — P0-AUTH-002 / F-02)
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(token);
    const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000);

    // Insert invitation (masked placeholder in legacy `token` column if NOT NULL)
    const invRes = await pool.query(`
      INSERT INTO invitations (company_id, email, role_id, role_name, department_id, token, token_hash, invited_by, expires_at, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending')
      RETURNING id, email, role_name, department_id, expires_at, created_at, status
    `, [companyId, normalizedEmail, roleId, normalizedRole, departmentId || null, `sha256:${tokenHash.slice(0, 16)}`, tokenHash, req.user.userId, expiresAt.toISOString()]);

    const invitation = invRes.rows[0];

    // Build invite magic link (scoped to workspace if slug exists)
    const baseUrl = process.env.CLIENT_DASHBOARD_URL || req.headers.origin || 'http://localhost:5173';
    const inviteUrl = companySlug
      ? `${baseUrl}/workspace/${companySlug}/accept-invite?token=${token}`
      : `${baseUrl}/accept-invite?token=${token}`;

    let emailResult = { skipped: true, reason: isLinkInvite ? 'Shareable link invitation' : 'No email provided' };
    if (!isLinkInvite && normalizedEmail) {
      emailResult = await sendInviteEmail({
        to: normalizedEmail,
        inviteUrl,
        inviterName: req.user.name,
        companyName,
        roleName: roleDisplayName
      });
    }

    // Create Audit Log (never log raw invite token or inviteUrl containing secret token)
    await pool.query(
      `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, new_value)
       VALUES ($1, $2, 'USER_INVITED', 'invitation', $3, $4)`,
      [companyId, req.user.userId, invitation.id, JSON.stringify({ email: normalizedEmail, role: normalizedRole, inviteType: isLinkInvite ? 'link' : 'email' })]
    );

    res.status(201).json({
      success: true,
      invitation: {
        ...invitation,
        inviteUrl,
        inviteType: isLinkInvite ? 'link' : 'email',
        emailDelivery: emailResult
      }
    });
  } catch (err) {
    console.error('Error creating invitation:', err);
    res.status(500).json({ error: 'Failed to create and dispatch invitation' });
  }
});

// ----------------------------------------------------------------------------
// 3. Verify Invitation Token (PUBLIC Endpoint for Accept-Invite page)
// ----------------------------------------------------------------------------
app.get(['/api/auth/invitations/verify/:token', '/v1/invitations/verify/:token'], async (req, res) => {
  const { token } = req.params;
  if (!token) {
    return res.status(400).json({ error: 'Invitation token is required' });
  }

  try {
    const tokenHash = sha256Hex(token);
    const invRes = await pool.query(`
      SELECT
        i.id, i.email, i.role_name, i.company_id, i.expires_at, i.status,
        c.name AS company_name,
        c.slug AS company_slug,
        c.logo_url AS company_logo,
        d.name AS department_name,
        r.display_name AS role_display_name
      FROM invitations i
      JOIN companies c ON i.company_id = c.id
      LEFT JOIN departments d ON i.department_id = d.id
      LEFT JOIN roles r ON (LOWER(i.role_name) = LOWER(r.name) AND (r.company_id = i.company_id OR r.company_id IS NULL))
      WHERE i.token_hash = $1 OR i.token = $2
    `, [tokenHash, token]);

    if (invRes.rows.length === 0) {
      return res.status(404).json({ error: 'Invitation not found or invalid link' });
    }

    const invitation = invRes.rows[0];

    if (invitation.status !== 'pending') {
      return res.status(410).json({ error: `This invitation has already been ${invitation.status}` });
    }

    if (new Date(invitation.expires_at) < new Date()) {
      return res.status(410).json({ error: 'This invitation has expired. Please ask your administrator to send a new invite.' });
    }

    // Tell frontend whether existing-account login is required prior to acceptance (F-02)
    let requiresExistingLogin = false;
    if (invitation.email) {
      const ex = await pool.query('SELECT 1 FROM users WHERE LOWER(email) = $1 LIMIT 1', [invitation.email.toLowerCase()]);
      requiresExistingLogin = ex.rows.length > 0;
    }

    res.json({
      success: true,
      invitation: {
        email: invitation.email,
        companyName: invitation.company_name,
        companySlug: invitation.company_slug,
        companyLogo: invitation.company_logo,
        role: invitation.role_name,
        roleDisplayName: invitation.role_display_name || invitation.role_name,
        departmentName: invitation.department_name,
        expiresAt: invitation.expires_at,
        requiresExistingLogin,
      }
    });
  } catch (err) {
    console.error('Error verifying invitation token:', err);
    res.status(500).json({ error: 'Internal error validating invitation' });
  }
});

// ----------------------------------------------------------------------------
// 4. Accept Invitation — Hardened Against Cross-Tenant Account Takeover (P0-AUTH-002 / F-02)
// SECURITY:
//   - Existing accounts MUST present a valid RS256 Bearer JWT whose verified email matches invitation.email.
//   - NEVER overwrites existing users.password_hash or primary users.company_id!
//   - Attaches multi-org membership via `user_companies`.
//   - `ssoProvider` passwordless bypass is PERMANENTLY REMOVED.
// ----------------------------------------------------------------------------
app.post(['/api/auth/users/accept-invite', '/v1/users/accept-invite'], async (req, res) => {
  const { token, name, password, email: providedEmail } = req.body || {};

  if (!token) {
    return res.status(400).json({ error: 'Invitation token is required' });
  }

  // Optional verified authenticated caller (REQUIRED if invited email already belongs to an existing account)
  let callerUser = null;
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    try {
      const dec = verifyMarkovaJwt(authHeader.slice(7).trim(), { audience: 'markova-tenant' });
      const callerRes = await runWithTenantContext(dec.companyId || dec.company_id, () =>
        pool.query(
          'SELECT id, email, name, company_id, role, status, COALESCE(permissions_version, 1) AS pver FROM users WHERE id = $1 LIMIT 1',
          [dec.sub || dec.userId]
        )
      );
      callerUser = callerRes.rows[0] || null;
    } catch {
      return res.status(401).json({ error: 'Invalid authentication token supplied for invitation acceptance' });
    }
  }

  const tokenHash = sha256Hex(token);
  let invCompanyId = null;
  try {
    const preInv = await pool.query(
      'SELECT company_id FROM public.auth_lookup_invitation_by_hash($1)',
      [tokenHash]
    );
    if (preInv.rows.length === 0) {
      return res.status(404).json({ error: 'Invitation not found' });
    }
    invCompanyId = preInv.rows[0].company_id;
  } catch (preInvErr) {
    console.error('Invitation pre-lookup error:', preInvErr);
    return res.status(500).json({ error: 'Failed to verify invitation' });
  }

  return runWithTenantContext(invCompanyId, async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const invRes = await client.query(`
        SELECT i.*, c.plan, c.name AS company_name, c.slug AS company_slug, c.logo_url AS company_logo
        FROM invitations i
        JOIN companies c ON i.company_id = c.id
        WHERE i.token_hash = $1 OR i.token = $2
        FOR UPDATE
      `, [tokenHash, token]);

    if (invRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Invitation not found' });
    }

    const invitation = invRes.rows[0];
    const inviteRole = String(invitation.role_name || 'viewer').toLowerCase();
    if (!ALLOWED_TENANT_ROLES.has(inviteRole)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Invitation references a disallowed role' });
    }

    if (invitation.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(410).json({ error: `Invitation is already ${invitation.status}` });
    }

    if (new Date(invitation.expires_at) < new Date()) {
      await client.query('ROLLBACK');
      return res.status(410).json({ error: 'Invitation has expired' });
    }

    const userEmail = (invitation.email || providedEmail || '').trim().toLowerCase();
    if (!userEmail) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Email address is required to activate account' });
    }

    const existingUserRes = await client.query(
      'SELECT id, company_id, name, email, role, status, permissions_version AS pver FROM public.auth_lookup_user_by_email($1)',
      [userEmail]
    );
    let user;

    if (existingUserRes.rows.length > 0) {
      // CRITICAL SECURITY GATE (F-02): Existing account MUST be authenticated as the exact invited email!
      const existing = existingUserRes.rows[0];
      if (!callerUser || callerUser.email.toLowerCase() !== userEmail) {
        await client.query('ROLLBACK');
        return res.status(401).json({
          error: 'An account with this email already exists. Sign in as that account first to join this workspace.',
          code: 'AUTHENTICATED_ACCEPT_REQUIRED',
        });
      }

      // Attach membership strictly via user_companies — NEVER overwrite existing users.password_hash or primary company_id!
      await client.query(
        `INSERT INTO user_companies (user_id, company_id, role, department_id, status)
         VALUES ($1, $2, $3, $4, 'active')
         ON CONFLICT (user_id, company_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'`,
        [existing.id, invitation.company_id, inviteRole, invitation.department_id || null]
      );
      user = { ...existing, company_id: invitation.company_id, role: inviteRole };
    } else {
      // Brand-new account: password MUST satisfy complexity policy (ssoProvider bypass removed!)
      const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{12,}$/;
      if (!password || !passwordRegex.test(password)) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'Password must be at least 12 characters with uppercase, lowercase, number, and special character'
        });
      }
      const passwordHash = await bcrypt.hash(password, 12);
      const userCreateRes = await client.query(`
        INSERT INTO users (company_id, name, email, password_hash, role, department_id, status)
        VALUES ($1, $2, $3, $4, $5, $6, 'active')
        RETURNING id, company_id, name, email, role, status, COALESCE(permissions_version, 1) AS pver
      `, [invitation.company_id, name || userEmail.split('@')[0], userEmail, passwordHash, inviteRole, invitation.department_id || null]);
      user = userCreateRes.rows[0];

      await client.query(
        `INSERT INTO user_companies (user_id, company_id, role, department_id, status)
         VALUES ($1, $2, $3, $4, 'active')
         ON CONFLICT DO NOTHING`,
        [user.id, invitation.company_id, inviteRole, invitation.department_id || null]
      );
    }

    if (!invitation.email) {
      await client.query('UPDATE invitations SET email = $1 WHERE id = $2', [userEmail, invitation.id]);
    }

    // 4. Assign role in user_roles
    let targetRoleId = invitation.role_id;
    if (!targetRoleId) {
      const roleLookup = await client.query(
        'SELECT id FROM roles WHERE LOWER(name) = LOWER($1) AND (company_id = $2 OR company_id IS NULL) LIMIT 1',
        [invitation.role_name, invitation.company_id]
      );
      if (roleLookup.rows[0]) {
        targetRoleId = roleLookup.rows[0].id;
      }
    }

    if (targetRoleId) {
      await client.query(
        'INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT (user_id, role_id) DO NOTHING',
        [user.id, targetRoleId]
      );
    }

    // 5. Mark invitation accepted
    await client.query("UPDATE invitations SET status = 'accepted', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [invitation.id]);

    // 6. Fetch permissions for the assigned role
    const permRes = await client.query(`
      SELECT p.action
      FROM permissions p
      JOIN role_permissions rp ON p.id = rp.permission_id
      WHERE rp.role_id = $1
    `, [targetRoleId]);
    let permissions = permRes.rows.map(r => r.action);

    if (permissions.length === 0) {
      const fallbackPerms = await client.query(`
        SELECT p.action
        FROM permissions p
        JOIN role_permissions rp ON p.id = rp.permission_id
        JOIN roles r ON rp.role_id = r.id
        WHERE LOWER(r.name) = LOWER($1) AND r.company_id IS NULL
      `, [invitation.role_name]);
      permissions = fallbackPerms.rows.map(r => r.action);
    }

    // 7. Create Session with hashed rotating refresh token
    const sessionId = uuidv4();
    const deviceInfo = { userAgent: req.headers['user-agent'] };
    const ipAddress = req.ip || req.headers['x-forwarded-for'] || '127.0.0.1';
    const refreshToken = crypto.randomBytes(40).toString('hex');
    const refreshTokenHash = sha256Hex(refreshToken);
    const refreshExpiresAt = new Date(Date.now() + REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000);

    await client.query(`
      INSERT INTO sessions (id, user_id, company_id, device_info, ip_address, expires_at, refresh_token_hash, family_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [sessionId, user.id, user.company_id, deviceInfo, ipAddress, refreshExpiresAt.toISOString(), refreshTokenHash, sessionId]);

    // 8. Sign canonical 15m RS256 JWT
    const accessToken = signTenantJwt({
      userId: user.id,
      email: user.email,
      companyId: user.company_id,
      name: user.name,
      role: user.role,
      sessionId,
      pver: user.pver || 1,
      permissions,
      subscriptionPlan: invitation.plan || 'starter'
    });

    // 9. Audit Log
    await client.query(`
      INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id)
      VALUES ($1, $2, 'INVITATION_ACCEPTED', 'user', $3)
    `, [user.company_id, user.id, user.id]);

    await client.query('COMMIT');

    res.json({
      success: true,
      token: accessToken,
      refreshToken,
      user: {
        id: user.id,
        company_id: user.company_id,
        company_name: invitation.company_name,
        company_slug: invitation.company_slug,
        company_logo: invitation.company_logo,
        name: user.name,
        email: user.email,
        role: user.role
      },
      permissions
    });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('Error accepting invitation:', err);
      res.status(500).json({ error: 'Failed to complete registration for invitation' });
    } finally {
      client.release();
    }
  });
});

// ----------------------------------------------------------------------------
// 5. Change Member Role
// ----------------------------------------------------------------------------
app.patch(['/api/auth/users/:id/role', '/v1/users/:id/role'], authenticateUser, requirePermission('users:manage_roles'), async (req, res) => {
  const targetUserId = req.params.id;
  const { role } = req.body;
  const companyId = req.user.companyId;

  if (!role) {
    return res.status(400).json({ error: 'Target role is required' });
  }

  const normalizedRole = String(role).trim().toLowerCase();
  if (!ALLOWED_TENANT_ROLES.has(normalizedRole)) {
    return res.status(400).json({ error: `Disallowed role "${role}". Platform roles cannot be assigned to tenant members.` });
  }

  try {
    // Lookup target user
    const targetUserRes = await pool.query('SELECT id, role, email FROM users WHERE id = $1 AND company_id = $2', [targetUserId, companyId]);
    if (targetUserRes.rows.length === 0) {
      return res.status(404).json({ error: 'Team member not found' });
    }

    const targetUser = targetUserRes.rows[0];
    const userRole = (req.user.role || '').toLowerCase();

    // Prevent modifying Owner role unless invoker is Owner
    if ((targetUser.role || '').toLowerCase() === 'owner' && userRole !== 'owner') {
      return res.status(403).json({ error: 'Only the Organization Owner can modify the Owner role' });
    }

    if (normalizedRole === 'owner' && userRole !== 'owner') {
      return res.status(403).json({ error: 'Only the Owner can transfer or assign the Owner role' });
    }

    // Role Hierarchy check for Admin (Option A)
    if (userRole !== 'owner') {
      const targetRolePerms = await pool.query(`
        SELECT p.action
        FROM permissions p
        JOIN role_permissions rp ON p.id = rp.permission_id
        JOIN roles r ON rp.role_id = r.id
        WHERE LOWER(r.name) = LOWER($1) AND (r.company_id = $2 OR r.company_id IS NULL)
      `, [normalizedRole, companyId]);

      const targetActions = targetRolePerms.rows.map(r => r.action);
      const inviterPerms = req.user.permissions || [];
      const hasExcessPerms = targetActions.some(action => !inviterPerms.includes(action) && !inviterPerms.includes('*'));

      if (hasExcessPerms) {
        return res.status(403).json({
          error: 'Forbidden: You cannot assign a role with permissions exceeding your own'
        });
      }
    }

    // Update user role & bump permissions_version for instant <50ms invalidation (P0-SEC-014 / F-14)
    const pverRes = await pool.query(
      'UPDATE users SET role = $1, permissions_version = COALESCE(permissions_version, 1) + 1 WHERE id = $2 AND company_id = $3 RETURNING permissions_version',
      [normalizedRole, targetUserId, companyId]
    );
    await pool.query(
      'UPDATE user_companies SET role = $1 WHERE user_id = $2 AND company_id = $3',
      [normalizedRole, targetUserId, companyId]
    ).catch(() => {});

    if (redisClient.isReady) {
      const newPver = pverRes.rows[0]?.permissions_version || 2;
      await redisClient.set(`user_pver:${targetUserId}`, String(newPver), { EX: 86400 });
      await redisClient.del(`user_cache:${targetUserId}`);
    }

    // Update user_roles join table
    const roleLookup = await pool.query(
      'SELECT id FROM roles WHERE LOWER(name) = LOWER($1) AND (company_id = $2 OR company_id IS NULL) LIMIT 1',
      [role, companyId]
    );
    if (roleLookup.rows[0]) {
      await pool.query('DELETE FROM user_roles WHERE user_id = $1', [targetUserId]);
      await pool.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [targetUserId, roleLookup.rows[0].id]);
    }

    // Audit log
    await pool.query(`
      INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, new_value)
      VALUES ($1, $2, 'MEMBER_ROLE_CHANGED', 'user', $3, $4)
    `, [companyId, req.user.userId, targetUserId, JSON.stringify({ oldRole: targetUser.role, newRole: role })]);

    res.json({ success: true, message: 'Member role updated successfully' });
  } catch (err) {
    console.error('Error changing member role:', err);
    res.status(500).json({ error: 'Failed to update member role' });
  }
});

// ----------------------------------------------------------------------------
// 6. Assign Member Department
// ----------------------------------------------------------------------------
app.patch(['/api/auth/users/:id/department', '/v1/users/:id/department'], authenticateUser, requirePermission('users:manage_roles'), async (req, res) => {
  const targetUserId = req.params.id;
  const { departmentId } = req.body;
  const companyId = req.user.companyId;

  try {
    if (departmentId) {
      const deptCheck = await pool.query('SELECT id FROM departments WHERE id = $1 AND company_id = $2', [departmentId, companyId]);
      if (deptCheck.rows.length === 0) {
        return res.status(404).json({ error: 'Department not found' });
      }
    }

    await pool.query(
      'UPDATE users SET department_id = $1 WHERE id = $2 AND company_id = $3',
      [departmentId || null, targetUserId, companyId]
    );

    res.json({ success: true, message: 'Department assigned successfully' });
  } catch (err) {
    console.error('Error updating member department:', err);
    res.status(500).json({ error: 'Failed to update department' });
  }
});

// ----------------------------------------------------------------------------
// 7. Deactivate / Remove Member
// ----------------------------------------------------------------------------
app.delete(['/api/auth/users/:id', '/v1/users/:id'], authenticateUser, requirePermission('users:deactivate'), async (req, res) => {
  const targetUserId = req.params.id;
  const companyId = req.user.companyId;

  if (targetUserId === req.user.userId) {
    return res.status(400).json({ error: 'You cannot deactivate your own account' });
  }

  try {
    const userRes = await pool.query('SELECT id, role, email FROM users WHERE id = $1 AND company_id = $2', [targetUserId, companyId]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'Member not found' });
    }

    const targetUser = userRes.rows[0];
    if ((targetUser.role || '').toLowerCase() === 'owner') {
      return res.status(403).json({ error: 'The Organization Owner cannot be deactivated' });
    }

    // Set status to deactivated
    await pool.query("UPDATE users SET status = 'deactivated' WHERE id = $1 AND company_id = $2", [targetUserId, companyId]);

    // Force revoke all active sessions & mark user suspended in Valkey immediately (<50ms — F-14)
    const sessionsRes = await pool.query(
      'UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = $1 RETURNING id',
      [targetUserId]
    );
    await pool.query("UPDATE user_companies SET status = 'suspended' WHERE user_id = $1 AND company_id = $2", [targetUserId, companyId]).catch(() => {});
    if (redisClient.isReady) {
      await redisClient.set(`user_suspended:${targetUserId}`, '1', { EX: 86400 });
      await redisClient.del(`user_cache:${targetUserId}`);
      for (const row of sessionsRes.rows) {
        await redisClient.set(`revoked_sid:${row.id}`, '1', { EX: 900 });
        await redisClient.set(`session_revoked:${row.id}`, 'true', { EX: 900 });
      }
    }

    // Audit Log
    await pool.query(`
      INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id)
      VALUES ($1, $2, 'MEMBER_DEACTIVATED', 'user', $3)
    `, [companyId, req.user.userId, targetUserId]);

    res.json({ success: true, message: 'Member deactivated and active sessions revoked' });
  } catch (err) {
    console.error('Error deactivating user:', err);
    res.status(500).json({ error: 'Failed to deactivate member' });
  }
});

// ----------------------------------------------------------------------------
// 8. Revoke Invitation
// ----------------------------------------------------------------------------
app.delete(['/api/auth/invitations/:id', '/v1/invitations/:id'], authenticateUser, requirePermission('users:invite'), async (req, res) => {
  const inviteId = req.params.id;
  const companyId = req.user.companyId;

  try {
    const result = await pool.query(
      "UPDATE invitations SET status = 'revoked' WHERE id = $1 AND company_id = $2 AND status = 'pending' RETURNING id",
      [inviteId, companyId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Invitation not found or already accepted' });
    }

    res.json({ success: true, message: 'Invitation revoked successfully' });
  } catch (err) {
    console.error('Error revoking invitation:', err);
    res.status(500).json({ error: 'Failed to revoke invitation' });
  }
});

// ----------------------------------------------------------------------------
// 9. Roles & Permissions Catalog (System + Custom Roles)
// ----------------------------------------------------------------------------
app.get(['/api/auth/roles', '/v1/roles'], authenticateUser, async (req, res) => {
  const companyId = req.user.companyId;

  try {
    // List roles for this company + system roles
    const rolesRes = await pool.query(`
      SELECT 
        r.id, r.company_id, r.name, r.display_name, r.description, r.is_system, r.created_at,
        COALESCE(json_agg(p.action) FILTER (WHERE p.action IS NOT NULL), '[]'::json) AS permissions
      FROM roles r
      LEFT JOIN role_permissions rp ON r.id = rp.role_id
      LEFT JOIN permissions p ON rp.permission_id = p.id
      WHERE r.company_id = $1 OR r.company_id IS NULL
      GROUP BY r.id
      ORDER BY 
        CASE WHEN r.name = 'owner' THEN 1 WHEN r.name = 'admin' THEN 2 WHEN r.name = 'supervisor' THEN 3 WHEN r.name = 'agent' THEN 4 WHEN r.name = 'analyst' THEN 5 WHEN r.name = 'viewer' THEN 6 ELSE 7 END,
        r.is_system DESC,
        r.name ASC
    `, [companyId]);

    // List all available permissions in system for the matrix UI
    const permsRes = await pool.query(`
      SELECT id, name, action, resource, description
      FROM permissions
      ORDER BY resource ASC, action ASC
    `);

    res.json({
      success: true,
      roles: rolesRes.rows,
      allPermissions: permsRes.rows
    });
  } catch (err) {
    console.error('Error fetching roles:', err);
    res.status(500).json({ error: 'Failed to fetch roles' });
  }
});

// ----------------------------------------------------------------------------
// 10. Create Custom Role (Option A: Permissions restricted to creator's scope)
// ----------------------------------------------------------------------------
app.post(['/api/auth/roles', '/v1/roles'], authenticateUser, requirePermission('users:manage_roles'), async (req, res) => {
  const { displayName, description, permissions } = req.body;
  const companyId = req.user.companyId;

  if (!displayName || !permissions || !Array.isArray(permissions)) {
    return res.status(400).json({ error: 'Role displayName and permissions array are required' });
  }

  // Option A enforcement: Admin can only grant permissions they possess
  const userRole = (req.user.role || '').toLowerCase();
  if (userRole !== 'owner' && userRole !== 'superadmin') {
    const inviterPerms = req.user.permissions || [];
    const hasExcess = permissions.some(action => !inviterPerms.includes(action) && !inviterPerms.includes('*'));
    if (hasExcess) {
      return res.status(403).json({
        error: 'Forbidden: You can only assign permissions that your own role currently possesses'
      });
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const roleSlug = 'custom_' + displayName.toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 30) + '_' + uuidv4().slice(0, 6);

    const roleRes = await client.query(`
      INSERT INTO roles (company_id, name, display_name, description, is_system)
      VALUES ($1, $2, $3, $4, false)
      RETURNING id, company_id, name, display_name, description, is_system, created_at
    `, [companyId, roleSlug, displayName, description || null]);
    const newRole = roleRes.rows[0];

    // Assign permissions
    if (permissions.length > 0) {
      await client.query(`
        INSERT INTO role_permissions (role_id, permission_id)
        SELECT $1, p.id
        FROM permissions p
        WHERE p.action = ANY($2::text[])
        ON CONFLICT DO NOTHING
      `, [newRole.id, permissions]);
    }

    await client.query('COMMIT');
    res.status(201).json({ success: true, role: { ...newRole, permissions } });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error creating custom role:', err);
    res.status(500).json({ error: 'Failed to create role' });
  } finally {
    client.release();
  }
});

// ----------------------------------------------------------------------------
// 11. Update Role Permissions (Owner sets Admin permissions - User Decision 3)
// ----------------------------------------------------------------------------
app.patch(['/api/auth/roles/:id', '/v1/roles/:id'], authenticateUser, requirePermission('users:manage_roles'), async (req, res) => {
  const roleId = req.params.id;
  const { displayName, description, permissions } = req.body;
  const companyId = req.user.companyId;

  if (!permissions || !Array.isArray(permissions)) {
    return res.status(400).json({ error: 'Permissions array is required' });
  }

  try {
    const roleCheck = await pool.query('SELECT * FROM roles WHERE id = $1', [roleId]);
    if (roleCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Role not found' });
    }

    const targetRole = roleCheck.rows[0];
    const userRole = (req.user.role || '').toLowerCase();

    // Decision 3: "the permission that admin has must be set by the owner"
    if (targetRole.name === 'admin' || targetRole.name === 'owner') {
      if (userRole !== 'owner') {
        return res.status(403).json({ error: 'Only the Organization Owner can modify Administrator role permissions' });
      }
    }

    // Admins can only edit custom roles of their own company
    if (targetRole.is_system && userRole !== 'owner') {
      return res.status(403).json({ error: 'System roles cannot be modified by non-owners' });
    }

    if (targetRole.company_id && targetRole.company_id !== companyId) {
      return res.status(403).json({ error: 'Access denied to this role' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      if (displayName || description !== undefined) {
        await client.query(
          'UPDATE roles SET display_name = COALESCE($1, display_name), description = COALESCE($2, description) WHERE id = $3',
          [displayName || null, description !== undefined ? description : null, roleId]
        );
      }

      // Re-sync permissions
      await client.query('DELETE FROM role_permissions WHERE role_id = $1', [roleId]);
      if (permissions.length > 0) {
        await client.query(`
          INSERT INTO role_permissions (role_id, permission_id)
          SELECT $1, p.id
          FROM permissions p
          WHERE p.action = ANY($2::text[])
          ON CONFLICT DO NOTHING
        `, [roleId, permissions]);
      }

      await client.query('COMMIT');
      res.json({ success: true, message: 'Role permissions updated successfully' });
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('Error updating role:', err);
    res.status(500).json({ error: 'Failed to update role permissions' });
  }
});

// ----------------------------------------------------------------------------
// 12. Delete Custom Role
// ----------------------------------------------------------------------------
app.delete(['/api/auth/roles/:id', '/v1/roles/:id'], authenticateUser, requirePermission('users:manage_roles'), async (req, res) => {
  const roleId = req.params.id;
  const companyId = req.user.companyId;

  try {
    const roleRes = await pool.query('SELECT * FROM roles WHERE id = $1', [roleId]);
    if (roleRes.rows.length === 0) {
      return res.status(404).json({ error: 'Role not found' });
    }

    const role = roleRes.rows[0];
    if (role.is_system) {
      return res.status(403).json({ error: 'Built-in system roles cannot be deleted' });
    }

    if (role.company_id !== companyId) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Reassign any users who had this custom role back to 'agent'
    await pool.query(`
      UPDATE users SET role = 'agent' 
      WHERE id IN (SELECT user_id FROM user_roles WHERE role_id = $1)
    `, [roleId]);

    await pool.query('DELETE FROM roles WHERE id = $1', [roleId]);
    res.json({ success: true, message: 'Role deleted successfully' });
  } catch (err) {
    console.error('Error deleting role:', err);
    res.status(500).json({ error: 'Failed to delete role' });
  }
});

// ----------------------------------------------------------------------------
// 13. Departments Management (User Decision 4)
// ----------------------------------------------------------------------------
app.get(['/api/auth/departments', '/v1/departments'], authenticateUser, async (req, res) => {
  const companyId = req.user.companyId;

  try {
    const deptRes = await pool.query(`
      SELECT 
        d.id, d.name, d.description, d.created_at,
        COUNT(u.id)::int AS member_count
      FROM departments d
      LEFT JOIN users u ON d.id = u.department_id AND u.status = 'active'
      WHERE d.company_id = $1
      GROUP BY d.id
      ORDER BY d.name ASC
    `, [companyId]);

    res.json({ success: true, departments: deptRes.rows });
  } catch (err) {
    console.error('Error fetching departments:', err);
    res.status(500).json({ error: 'Failed to fetch departments' });
  }
});

app.post(['/api/auth/departments', '/v1/departments'], authenticateUser, requirePermission('users:manage_roles'), async (req, res) => {
  const { name, description } = req.body;
  const companyId = req.user.companyId;

  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Department name is required' });
  }

  try {
    const result = await pool.query(`
      INSERT INTO departments (company_id, name, description)
      VALUES ($1, $2, $3)
      RETURNING id, company_id, name, description, created_at
    `, [companyId, name.trim(), description || null]);

    res.status(201).json({ success: true, department: { ...result.rows[0], member_count: 0 } });
  } catch (err) {
    console.error('Error creating department:', err);
    res.status(500).json({ error: 'Failed to create department' });
  }
});

app.delete(['/api/auth/departments/:id', '/v1/departments/:id'], authenticateUser, requirePermission('users:manage_roles'), async (req, res) => {
  const deptId = req.params.id;
  const companyId = req.user.companyId;

  try {
    // Unlink users first
    await pool.query('UPDATE users SET department_id = NULL WHERE department_id = $1 AND company_id = $2', [deptId, companyId]);
    await pool.query('DELETE FROM departments WHERE id = $1 AND company_id = $2', [deptId, companyId]);

    res.json({ success: true, message: 'Department removed' });
  } catch (err) {
    console.error('Error deleting department:', err);
    res.status(500).json({ error: 'Failed to delete department' });
  }
});

// ----------------------------------------------------------------------------
// 14. Active Sessions Tracking & Revocation
// ----------------------------------------------------------------------------
app.get(['/api/auth/sessions', '/v1/sessions'], authenticateUser, async (req, res) => {
  const companyId = req.user.companyId;
  const userRole = (req.user.role || '').toLowerCase();

  try {
    let sessionsQuery;
    let queryParams;

    if (userRole === 'owner' || userRole === 'admin' || userRole === 'superadmin') {
      // Admins & Owners see all company sessions
      sessionsQuery = `
        SELECT 
          s.id, s.user_id, s.device_info, s.ip_address, s.created_at, s.last_active, s.expires_at, s.revoked_at,
          u.name AS user_name, u.email AS user_email, u.role AS user_role
        FROM sessions s
        JOIN users u ON s.user_id = u.id
        WHERE s.company_id = $1 AND s.revoked_at IS NULL AND s.expires_at > CURRENT_TIMESTAMP
        ORDER BY s.last_active DESC
        LIMIT 50
      `;
      queryParams = [companyId];
    } else {
      // Individual users only see their own sessions
      sessionsQuery = `
        SELECT 
          s.id, s.user_id, s.device_info, s.ip_address, s.created_at, s.last_active, s.expires_at, s.revoked_at,
          u.name AS user_name, u.email AS user_email, u.role AS user_role
        FROM sessions s
        JOIN users u ON s.user_id = u.id
        WHERE s.user_id = $1 AND s.revoked_at IS NULL AND s.expires_at > CURRENT_TIMESTAMP
        ORDER BY s.last_active DESC
        LIMIT 20
      `;
      queryParams = [req.user.userId];
    }

    const result = await pool.query(sessionsQuery, queryParams);
    res.json({ success: true, sessions: result.rows });
  } catch (err) {
    console.error('Error fetching sessions:', err);
    res.status(500).json({ error: 'Failed to fetch active sessions' });
  }
});

app.delete(['/api/auth/sessions/:id', '/v1/sessions/:id'], authenticateUser, async (req, res) => {
  const sessionId = req.params.id;
  const companyId = req.user.companyId;
  const userRole = (req.user.role || '').toLowerCase();

  try {
    let result;
    if (userRole === 'owner' || userRole === 'admin' || userRole === 'superadmin') {
      result = await pool.query(
        'UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE id = $1 AND company_id = $2 RETURNING id',
        [sessionId, companyId]
      );
    } else {
      result = await pool.query(
        'UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2 RETURNING id',
        [sessionId, req.user.userId]
      );
    }

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Session not found or already revoked' });
    }

    // Immediate Redis revocation cache so API gateway drops it immediately
    await redisClient.set(`session_revoked:${sessionId}`, 'true', { EX: 24 * 60 * 60 });

    res.json({ success: true, message: 'Session revoked successfully' });
  } catch (err) {
    console.error('Error revoking session:', err);
    res.status(500).json({ error: 'Failed to revoke session' });
  }
});

// ============================================================================
// WORKSPACE SCOPED DOMAIN & LOGIN SYSTEM
// ============================================================================

// 1. Resolve Workspace Metadata by Slug (Public — SECURITY DEFINER RPC under FORCE RLS, BUG-02)
app.get(['/api/workspace/:slug', '/v1/workspace/:slug'], async (req, res) => {
  const { slug } = req.params;
  if (!slug) {
    return res.status(400).json({ error: 'Workspace slug is required' });
  }

  try {
    const cleanSlug = slug.trim().toLowerCase();
    const result = await pool.query('SELECT * FROM public.auth_lookup_company_by_slug($1)', [cleanSlug]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Workspace not found' });
    }

    const company = result.rows[0];
    if (company.status && company.status !== 'active') {
      return res.status(403).json({ error: 'This organization workspace is suspended or inactive' });
    }

    res.json({
      success: true,
      workspace: {
        id: company.id,
        name: company.name,
        slug: company.slug,
        logo_url: company.logo_url
      }
    });
  } catch (err) {
    console.error('Error resolving workspace by slug:', err);
    res.status(500).json({ error: 'Failed to resolve workspace' });
  }
});

// 2. Company-Scoped Workspace Login (Public — SECURITY DEFINER bootstrap + FORCE RLS + hashed refresh + signTenantJwt, BUG-02)
app.post(['/api/auth/workspace-login', '/v1/auth/workspace-login'], async (req, res) => {
  const { slug, email, password } = req.body;

  if (!slug || !email || !password) {
    return res.status(400).json({ error: 'Workspace slug, email, and password are required' });
  }

  const cleanSlug = slug.trim().toLowerCase();
  const cleanEmail = email.trim().toLowerCase();

  try {
    // 1. Resolve company by slug via SECURITY DEFINER RPC
    const companyRes = await pool.query('SELECT * FROM public.auth_lookup_company_by_slug($1)', [cleanSlug]);

    if (companyRes.rows.length === 0) {
      return res.status(404).json({ error: 'Workspace not found. Please verify your workspace link.' });
    }

    const company = companyRes.rows[0];
    if (company.status && company.status !== 'active') {
      return res.status(403).json({ error: 'This workspace is currently suspended.' });
    }

    // Rate limiting (A5: fail-closed Valkey + in-memory fallback, keyed by (email, ip) + soft per-email delay)
    const wsClientIp = req.ip || 'unknown';
    const wsThrottle = await checkAuthThrottle('workspace_login', cleanEmail, wsClientIp);
    if (wsThrottle.locked) {
      res.setHeader('Retry-After', '900');
      return res.status(429).json({ error: 'Too many failed login attempts. Please try again in 15 minutes.' });
    }

    // 2. Find user by email via SECURITY DEFINER RPC
    const userRes = await pool.query('SELECT * FROM public.auth_lookup_user_by_email($1)', [cleanEmail]);

    if (userRes.rows.length === 0) {
      const { pairCount } = await recordAuthFailure('workspace_login', cleanEmail, wsClientIp);
      if (pairCount >= 5) {
        res.setHeader('Retry-After', '900');
        return res.status(429).json({ error: 'Too many failed login attempts. Please try again in 15 minutes.' });
      }
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const user = userRes.rows[0];

    // 3. CROSS-ORG ISOLATION CHECK: Verify user belongs to this specific company (primary or user_companies)!
    let effectiveRole = user.role;
    if (user.company_id !== company.id) {
      const memCheck = await pool.query(
        'SELECT * FROM public.auth_verify_workspace_membership($1::uuid, $2::uuid)',
        [user.id, company.id]
      );
      if (memCheck.rows.length === 0) {
        return res.status(403).json({
          error: `Your account is not linked to the ${company.name} workspace. Check your workspace link or contact your administrator.`,
          code: 'CROSS_ORG_ACCESS_DENIED'
        });
      }
      effectiveRole = memCheck.rows[0].role;
    }

    if (user.status !== 'active') {
      return res.status(403).json({ error: 'Your account is deactivated. Please contact your organization administrator.' });
    }

    // 4. Verify password
    const isValidPassword = await bcrypt.compare(password, user.password_hash);
    if (!isValidPassword) {
      const { pairCount } = await recordAuthFailure('workspace_login', cleanEmail, wsClientIp);
      if (pairCount >= 5) {
        res.setHeader('Retry-After', '900');
        return res.status(429).json({ error: 'Too many failed login attempts. Please try again in 15 minutes.' });
      }
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    // Clear failed attempts
    await clearAuthThrottle('workspace_login', cleanEmail, wsClientIp);

    return runWithTenantContext(company.id, async () => {
      // 5. Fetch permissions
      const permRes = await pool.query(`
        SELECT p.action 
        FROM permissions p
        JOIN role_permissions rp ON p.id = rp.permission_id
        JOIN user_roles ur ON rp.role_id = ur.role_id
        WHERE ur.user_id = $1
      `, [user.id]);
      let permissions = permRes.rows.map(r => r.action);

      if (permissions.length === 0 && effectiveRole) {
        const fallbackPermRes = await pool.query(`
          SELECT p.action
          FROM permissions p
          JOIN role_permissions rp ON p.id = rp.permission_id
          JOIN roles r ON rp.role_id = r.id
          WHERE LOWER(r.name) = LOWER($1) AND (r.company_id = $2 OR r.company_id IS NULL)
        `, [effectiveRole, company.id]);
        permissions = fallbackPermRes.rows.map(r => r.action);
      }

      if ((effectiveRole || '').toLowerCase() === 'owner') {
        if (!permissions.includes('*')) permissions.unshift('*');
      }

      // 6. Create Session with SHA-256 refresh_token_hash + family_id
      const sessionId = uuidv4();
      const deviceInfo = { userAgent: req.headers['user-agent'], authSource: 'workspace_login' };
      const ipAddress = req.ip || req.headers['x-forwarded-for'] || '127.0.0.1';
      const refreshToken = crypto.randomBytes(40).toString('hex');
      const refreshTokenHash = sha256Hex(refreshToken);
      const refreshExpiresAt = new Date(Date.now() + REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000);

      await pool.query(
        `INSERT INTO sessions (id, user_id, company_id, device_info, ip_address, expires_at, refresh_token_hash, family_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [sessionId, user.id, company.id, deviceInfo, ipAddress, refreshExpiresAt.toISOString(), refreshTokenHash, sessionId]
      );

      // 7. Sign canonical RS256 JWT (kid + aud='markova-tenant' + 15m TTL + pver)
      const token = signTenantJwt({
        userId: user.id,
        email: user.email,
        companyId: company.id,
        name: user.name,
        role: effectiveRole,
        sessionId,
        pver: user.permissions_version || 1,
        permissions,
        subscriptionPlan: company.plan || 'starter',
      });

      // 8. Audit Log
      await pool.query(
        `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id) 
         VALUES ($1, $2, $3, $4, $5)`,
        [company.id, user.id, 'WORKSPACE_LOGIN', 'user', user.id]
      );

      setRefreshCookie(res, refreshToken);
      const wlBody = {
        success: true,
        token,
        user: {
          id: user.id,
          company_id: company.id,
          company_name: company.name,
          company_slug: company.slug,
          company_logo: company.logo_url,
          name: user.name,
          email: user.email,
          role: effectiveRole
        },
        permissions
      };
      if (shouldAllowBodyRefresh()) {
        wlBody.refreshToken = refreshToken;
      }
      return res.json(wlBody);
    });
  } catch (error) {
    console.error('Workspace Login Error:', error);
    res.status(500).json({ error: 'Internal Server Error during workspace login' });
  }
});

// 3. Update Workspace Slug (Authenticated, Owner/Admin only)
app.patch(['/api/auth/workspace/slug', '/v1/workspace/slug'], authenticateUser, async (req, res) => {
  const currentRole = (req.user.role || '').toLowerCase();
  if (currentRole !== 'owner' && currentRole !== 'admin' && currentRole !== 'superadmin') {
    return res.status(403).json({ error: 'Only organization owners or administrators can change the workspace URL' });
  }

  const { slug } = req.body;
  if (!slug || typeof slug !== 'string') {
    return res.status(400).json({ error: 'Valid workspace slug is required' });
  }

  const cleanSlug = slugify(slug);
  const slugRegex = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
  if (!slugRegex.test(cleanSlug)) {
    return res.status(400).json({
      error: 'Workspace slug must be between 3 and 63 characters and contain only lowercase letters, numbers, and hyphens (cannot start or end with a hyphen)'
    });
  }

  try {
    // Check if another company uses this slug
    const conflictRes = await pool.query(
      'SELECT id FROM companies WHERE LOWER(slug) = LOWER($1) AND id <> $2',
      [cleanSlug, req.user.companyId]
    );
    if (conflictRes.rows.length > 0) {
      return res.status(409).json({ error: 'This workspace URL slug is already taken. Please choose another.' });
    }

    const updateRes = await pool.query(
      'UPDATE companies SET slug = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING id, name, slug, logo_url',
      [cleanSlug, req.user.companyId]
    );

    // Audit log
    await pool.query(
      `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, new_value)
       VALUES ($1, $2, 'WORKSPACE_SLUG_UPDATED', 'company', $3, $4)`,
      [req.user.companyId, req.user.userId, req.user.companyId, JSON.stringify({ slug: cleanSlug })]
    );

    res.json({
      success: true,
      message: 'Workspace URL updated successfully',
      workspace: updateRes.rows[0]
    });
  } catch (err) {
    console.error('Error updating workspace slug:', err);
    res.status(500).json({ error: 'Failed to update workspace slug' });
  }
});

// 4. Update Workspace Logo (Authenticated, Owner/Admin only)
app.patch(['/api/auth/workspace/logo', '/v1/workspace/logo'], authenticateUser, async (req, res) => {
  const currentRole = (req.user.role || '').toLowerCase();
  if (currentRole !== 'owner' && currentRole !== 'admin' && currentRole !== 'superadmin') {
    return res.status(403).json({ error: 'Only organization owners or administrators can change the company logo' });
  }

  const { logoUrl } = req.body;
  if (logoUrl !== null && typeof logoUrl !== 'string') {
    return res.status(400).json({ error: 'logoUrl must be a valid URL string or null' });
  }

  try {
    const updateRes = await pool.query(
      'UPDATE companies SET logo_url = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING id, name, slug, logo_url',
      [logoUrl ? logoUrl.trim() : null, req.user.companyId]
    );

    await pool.query(
      `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, new_value)
       VALUES ($1, $2, 'WORKSPACE_LOGO_UPDATED', 'company', $3, $4)`,
      [req.user.companyId, req.user.userId, req.user.companyId, JSON.stringify({ logoUrl })]
    );

    res.json({
      success: true,
      message: 'Workspace logo updated successfully',
      workspace: updateRes.rows[0]
    });
  } catch (err) {
    console.error('Error updating workspace logo:', err);
    res.status(500).json({ error: 'Failed to update workspace logo' });
  }
});

// Check Server Health
app.get('/health', (req, res) => {
  res.json({ status: 'OK', service: 'auth-service' });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`🚀 Auth Service listening on port ${PORT}`);
  });
}

module.exports = { app, provisionOrResolveSupabaseUser };

