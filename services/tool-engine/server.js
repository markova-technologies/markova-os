require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const { createClient } = require('redis');
const EventBus = require('../../kernel/events/bus');
const { EventTypes } = require('../../kernel/events/registry');
const TenantGuard = require('../../kernel/identity/tenant-guard');
const TenantDb = require('../../kernel/identity/tenant-db');
const { wrapPoolWithRls } = require('../../kernel/identity/rls-pool');
const serviceAuth = require('../../kernel/identity/service-auth');
const requestLogger = require('../../kernel/identity/request-logger');
const {
  isPrivateOrRestrictedIp,
  isSafeWebhookUrl,
  safeHttpRequest,
} = require('../../kernel/security/safe-http');

// Fail-closed startup validation (P0-SEC-009 / F-09)
if (require.main === module) {
  serviceAuth.validateConfig();
}

const app = express();
const PORT = process.env.PORT || 5004;

const { buildCorsOptions, applyExpressSecurityHeaders } = require('../../kernel/security/cors-options');

applyExpressSecurityHeaders(app);
app.use(cors(buildCorsOptions()));
app.use(express.json({ limit: '512kb' }));
app.use(requestLogger);

// Postgres Connection Pool tuned for Supavisor :6543 budget (ADR-10) + AsyncLocalStorage FORCE RLS
const pool = wrapPoolWithRls(new Pool({
  connectionString: process.env.DATABASE_URL,
  max: parseInt(process.env.DB_POOL_MAX || '4', 10),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  ssl: (!process.env.DATABASE_URL || process.env.DATABASE_URL.includes('localhost') || process.env.DATABASE_URL.includes('127.0.0.1') || process.env.DATABASE_URL.includes('@postgres:') || process.env.DATABASE_URL.includes('@pgbouncer:'))
    ? false
    : { rejectUnauthorized: false }
}));
const tenantDb = new TenantDb(pool);

// Unauthenticated health check for orchestration and cloud probes
app.get(['/health', '/api/health', '/v1/health'], (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'tool-engine',
    timestamp: new Date().toISOString(),
    uptime: process.uptime()
  });
});

app.use('/api', TenantGuard);

// Redis client for retry queue
const redisClient = createClient({
  url: process.env.REDIS_URL || 'redis://redis:6379'
});
const eventBus = new EventBus(process.env.REDIS_URL || 'redis://redis:6379');

redisClient.on('error', (err) => console.error('Redis Client Error', err));

async function initialize() {
  // 1. Connect Postgres
  let dbConnected = false;
  for (let i = 0; i < 10; i++) {
    try {
      const client = await pool.connect();
      client.release();
      dbConnected = true;
      console.log('✅ Tool Engine connected to PostgreSQL');
      break;
    } catch (err) {
      console.log(`⚠️ Database connection attempt ${i + 1} failed (${err.message}). Retrying in 3000ms...`);
      await new Promise(res => setTimeout(res, 3000));
    }
  }
  if (!dbConnected) {
    console.error('❌ Tool Database connection failed');
    process.exit(1);
  }

  // 2. Connect Redis
  let redisConnected = false;
  for (let i = 0; i < 10; i++) {
    try {
      await redisClient.connect();
      redisConnected = true;
      console.log('✅ Tool Engine connected to Redis');
      startRetryWorker();
      break;
    } catch (err) {
      console.log(`⚠️ Redis connection attempt ${i + 1} failed (${err.message}). Retrying in 3000ms...`);
      await new Promise(res => setTimeout(res, 3000));
    }
  }
  if (!redisConnected) {
    console.error('❌ Tool Redis connection failed');
    process.exit(1);
  }
}

if (require.main === module) {
  initialize();
}

// Unified Socket-Pinned SSRF-Safe Webhook Plugin (P0-SEC-010 / F-10 / ADR-06)
// Defeats DNS-rebinding TOCTOU, IPv4-mapped IPv6 hex bypasses, and HTTP 302 redirect SSRF.
class WebhookPlugin {
  async execute(tool, payload) {
    const response = await safeHttpRequest({
      method: tool.method || 'POST',
      url: tool.webhook_url,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Markova-Tool-Engine/2.1',
      },
      data: payload,
      timeout: 8000,
    });
    return response.data;
  }
}

const plugins = {
  webhook: new WebhookPlugin(),
  n8n: new WebhookPlugin(),
};

// Retry Worker/Queue Handler using Redis
async function queueRetry(companyId, toolId, payload, attempt = 1) {
  const retryJob = {
    companyId,
    toolId,
    payload,
    attempt,
    timestamp: Date.now()
  };

  const queueKey = 'tool_retry_queue';
  await redisClient.rPush(queueKey, JSON.stringify(retryJob));
  console.log(`⏳ Enqueued tool retry job (Attempt #${attempt}) for tool ${toolId}`);
}

// Background retry loop (runs every 10 seconds once Redis connects)
function startRetryWorker() {
  setInterval(async () => {
    try {
      if (!redisClient.isOpen) return;
      const queueKey = 'tool_retry_queue';
      const jobRaw = await redisClient.lPop(queueKey);
      if (!jobRaw) return;

      const job = JSON.parse(jobRaw);
      console.log(`⚙️ Processing tool retry job (Attempt #${job.attempt}) for tool ${job.toolId}`);

      const ctx = { tenantId: job.companyId, isServiceAccount: true };

      const result = await tenantDb.query(
        ctx,
        'SELECT id, type, name, webhook_url, method FROM tools WHERE id = $1',
        [job.toolId]
      );

      if (result.rows.length === 0) {
        console.log(`❌ Tool ${job.toolId} no longer exists. Skipping retry.`);
        return;
      }

      const tool = result.rows[0];
      const pluginType = tool.type || 'webhook';
      const plugin = plugins[pluginType];

      if (!plugin) {
        console.log(`❌ Unsupported tool type: ${pluginType}. Skipping retry.`);
        return;
      }

      try {
        await plugin.execute(tool, job.payload);
        console.log(`✅ Tool ${tool.name} retry succeeded on attempt #${job.attempt}`);
        
        // Log Audit Log Success
        await tenantDb.query(
          ctx,
          `INSERT INTO audit_logs (company_id, action, entity_type, entity_id) 
           VALUES ($1, $2, $3, $4)`,
          [job.companyId, `TOOL_RETRY_SUCCESS_A${job.attempt}`, 'tool', tool.id]
        );
      } catch (err) {
        console.log(`⚠️ Tool ${tool.name} retry attempt #${job.attempt} failed: ${err.message}`);
        if (job.attempt < 3) {
          // Backoff and schedule again
          await queueRetry(job.companyId, job.toolId, job.payload, job.attempt + 1);
        } else {
          console.error(`❌ Tool ${tool.name} execution failed permanently after 3 attempts`);
          // Log permanent failure
          await tenantDb.query(
            ctx,
            `INSERT INTO audit_logs (company_id, action, entity_type, entity_id) 
             VALUES ($1, $2, $3, $4)`,
            [job.companyId, 'TOOL_FAILED_PERMANENTLY', 'tool', tool.id]
          );
        }
      }
    } catch (error) {
      console.error('Error running retry worker loop:', error.message);
    }
  }, 10000);
}

function planAllowsExecution(plan) {
  const p = String(plan || 'starter').toLowerCase();
  return p === 'pro' || p === 'plus' || p === 'enterprise';
}

function thresholdForAction(workflowSettings, actionType) {
  const thresholds = (workflowSettings && workflowSettings.confidence_thresholds) || {};
  const key = String(actionType || 'default').toLowerCase();
  const raw = thresholds[key] != null ? thresholds[key] : thresholds.default;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0.85;
}

async function writeToolAudit(ctx, companyId, userId, action, toolId, details) {
  const uid =
    userId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)
      ? userId
      : null;
  await tenantDb.query(
    ctx,
    `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, new_value, reason)
     VALUES ($1, $2, $3, 'tool', $4, $5::jsonb, $6)`,
    [companyId, uid, action, toolId, JSON.stringify(details || {}), details?.reason || null]
  );
}

// Endpoint: Execute Tool (body.toolId) + /v1 alias POST /api/tools/:id/execute
async function executeToolHandler(req, res, toolIdOverride) {
  const ctx = req.securityContext;
  const companyId = ctx.tenantId;
  const userId = ctx.userId || null;
  const toolId = toolIdOverride || req.body.toolId;
  const payload = req.body.payload || req.body;
  const confidence = Number(req.body.confidence ?? payload.confidence ?? 1);
  const actionType = req.body.action_type || payload.action_type || 'default';
  const callId = req.body.call_id || payload.call_id || null;
  const agentId = req.body.agent_id || req.body.agentId || payload.agent_id || payload.agentId || null;

  if (!toolId) return res.status(400).json({ error: 'Tool ID is required' });

  try {
    // Defense-in-depth per-agent tool RBAC check (P0-SEC-013 / SEC-TC-17)
    if (agentId) {
      const assignRes = await tenantDb.query(
        ctx,
        'SELECT 1 FROM agent_tools WHERE agent_id = $1 AND tool_id = $2 LIMIT 1',
        [agentId, toolId]
      );
      if (assignRes.rows.length === 0) {
        await writeToolAudit(ctx, companyId, userId, 'TOOL_RBAC_DENIED', toolId, {
          agent_id: agentId,
          call_id: callId,
          reason: 'Agent is not authorized to invoke this tool (missing agent_tools assignment)',
        });
        return res.status(403).json({
          error: 'Forbidden: Agent is not authorized to invoke this tool',
          code: 'TOOL_RBAC_DENIED',
        });
      }
    }

    const companyRes = await tenantDb.query(
      ctx,
      'SELECT plan, workflow_settings FROM companies WHERE id = $1',
      [companyId]
    );
    if (companyRes.rows.length === 0) {
      return res.status(404).json({ error: 'Company not found' });
    }
    const { plan, workflow_settings: workflowSettings } = companyRes.rows[0];

    // 1. Fetch Tool config
    const result = await tenantDb.query(
      ctx,
      'SELECT id, type, name, webhook_url, method FROM tools WHERE id = $1 AND company_id = $2',
      [toolId, companyId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Tool configuration not found' });
    }

    const tool = result.rows[0];
    const threshold = thresholdForAction(workflowSettings, actionType);
    const conf = Number.isFinite(confidence) ? confidence : 0;

    // Basic/starter: propose only — never auto-execute on the business system
    if (!planAllowsExecution(plan)) {
      await writeToolAudit(ctx, companyId, userId, 'TOOL_PROPOSED', toolId, {
        plan,
        confidence: conf,
        threshold,
        action_type: actionType,
        call_id: callId,
        payload,
        reason: 'Plan does not include workflow execution (upgrade to Pro/Plus)',
      });
      return res.status(202).json({
        success: false,
        executed: false,
        status: 'proposed',
        plan,
        message: 'Action recorded for dashboard review. Execution requires Pro or Plus.',
        confidence: conf,
        threshold,
      });
    }

    // Below confidence threshold → human approval queue
    if (conf < threshold) {
      const approval = await tenantDb.query(
        ctx,
        `INSERT INTO approval_queue
           (company_id, requester_id, requester_type, action, context, reason, status)
         VALUES ($1, $2, 'agent', $3, $4::jsonb, $5, 'pending')
         RETURNING id, status, created_at`,
        [
          companyId,
          null,
          `tool.execute:${tool.name}`,
          JSON.stringify({ tool_id: toolId, call_id: callId, action_type: actionType, confidence: conf, threshold, payload }),
          `Confidence ${conf} below threshold ${threshold} for action_type=${actionType}`,
        ]
      );
      await writeToolAudit(ctx, companyId, userId, 'TOOL_PENDING_APPROVAL', toolId, {
        plan,
        confidence: conf,
        threshold,
        action_type: actionType,
        call_id: callId,
        approval_id: approval.rows[0].id,
        payload,
        reason: 'Below confidence threshold',
      });
      return res.status(202).json({
        success: false,
        executed: false,
        status: 'pending_approval',
        approval_id: approval.rows[0].id,
        confidence: conf,
        threshold,
        action_type: actionType,
      });
    }

    // 2. Dispatch execution to appropriate plugin
    const pluginType = tool.type || 'webhook';
    const plugin = plugins[pluginType];

    if (!plugin) {
      return res.status(400).json({ error: `Unsupported tool type: ${pluginType}` });
    }

    try {
      const responseData = await plugin.execute(tool, payload);

      await writeToolAudit(ctx, companyId, userId, 'TOOL_EXECUTED', toolId, {
        plan,
        confidence: conf,
        threshold,
        action_type: actionType,
        call_id: callId,
        response: responseData,
        reason: 'Auto-executed above confidence threshold',
      });

      await eventBus.publish(EventTypes.TOOL_EXECUTED, {
        tenantId: companyId,
        toolId: toolId,
        agentId: payload.agentId || 'unknown',
        success: true,
        callId,
        confidence: conf,
        executionTimeMs: 100
      }, { source: 'tool-engine' });

      res.json({
        success: true,
        executed: true,
        status: 'executed',
        confidence: conf,
        threshold,
        response: responseData,
      });
    } catch (err) {
      if (err && (err.code === 'SSRF_BLOCKED' || err.code === 'SSRF_REDIRECT_BLOCKED')) {
        await writeToolAudit(ctx, companyId, userId, 'TOOL_SSRF_BLOCKED', toolId, {
          plan,
          action_type: actionType,
          call_id: callId,
          reason: err.message,
        });
        return res.status(422).json({
          success: false,
          executed: false,
          code: err.code,
          error: err.message,
        });
      }
      console.error(`Tool Execution Failed: ${err.message}. Enqueueing retry job...`);

      await writeToolAudit(ctx, companyId, userId, 'TOOL_FAILED', toolId, {
        plan,
        confidence: conf,
        threshold,
        action_type: actionType,
        call_id: callId,
        error: err.message,
        reason: 'Execution failed; retry scheduled',
      });

      await eventBus.publish(EventTypes.TOOL_FAILED, {
        tenantId: companyId,
        toolId: toolId,
        agentId: payload.agentId || 'unknown',
        success: false,
        error: err.message
      }, { source: 'tool-engine' });

      await queueRetry(companyId, toolId, payload, 1);

      res.status(202).json({
        success: false,
        executed: false,
        status: 'retry_scheduled',
        message: 'Tool execution timed out or failed. Scheduled for retry.',
        retryScheduled: true
      });
    }
  } catch (error) {
    console.error('Execute Tool Router Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}

app.post('/api/tools/execute', (req, res) => executeToolHandler(req, res));
app.post('/api/tools/:id/execute', (req, res) => executeToolHandler(req, res, req.params.id));

// --- STANDARD CRUD ENDPOINTS ---

// List Tools
app.get('/api/tools', async (req, res) => {
  const ctx = req.securityContext;

  try {
    const result = await tenantDb.query(
      ctx,
      'SELECT id, name, description, webhook_url, method, created_at FROM tools WHERE company_id = $1 ORDER BY name ASC',
      [ctx.tenantId]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('List Tools Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

function auditUserId(userId) {
  if (!userId) return null;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)
    ? userId
    : null;
}

// Create Tool
app.post('/api/tools', async (req, res) => {
  const ctx = req.securityContext;
  const companyId = ctx.tenantId;
  const userId = auditUserId(ctx.userId);
  const { name, description, webhook_url, method } = req.body;

  if (!name || !webhook_url) return res.status(400).json({ error: 'Name and Webhook URL are required' });

  const isSafe = await isSafeWebhookUrl(webhook_url);
  if (!isSafe) {
    return res.status(400).json({ error: 'SSRF Blocked: Webhook target URL is not permitted' });
  }

  try {
    const result = await tenantDb.query(
      ctx,
      `INSERT INTO tools (company_id, name, description, webhook_url, method)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, description, webhook_url, method, created_at`,
      [companyId, name, description, webhook_url, method || 'POST']
    );

    // Create Audit Log
    await tenantDb.query(
      ctx,
      `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id) 
       VALUES ($1, $2, $3, $4, $5)`,
      [companyId, userId, 'TOOL_CREATED', 'tool', result.rows[0].id]
    );

    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Create Tool Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Update Tool
app.put('/api/tools/:id', async (req, res) => {
  const ctx = req.securityContext;
  const companyId = ctx.tenantId;
  const { id } = req.params;
  const { name, description, webhook_url, method } = req.body;

  try {
    if (webhook_url) {
      const isSafe = await isSafeWebhookUrl(webhook_url);
      if (!isSafe) {
        return res.status(400).json({ error: 'SSRF Blocked: Webhook target URL is not permitted' });
      }
    }
    const result = await tenantDb.query(
      ctx,
      `UPDATE tools 
       SET name = COALESCE($1, name), 
           description = COALESCE($2, description), 
           webhook_url = COALESCE($3, webhook_url), 
           method = COALESCE($4, method)
       WHERE id = $5 AND company_id = $6
       RETURNING id, name, description, webhook_url, method`,
      [name, description, webhook_url, method, id, companyId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Tool not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Update Tool Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Delete Tool
app.delete('/api/tools/:id', async (req, res) => {
  const ctx = req.securityContext;
  const companyId = ctx.tenantId;
  const { id } = req.params;

  try {
    const result = await tenantDb.query(
      ctx,
      'DELETE FROM tools WHERE id = $1 AND company_id = $2 RETURNING id',
      [id, companyId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Tool not found' });
    }

    res.json({ success: true, message: 'Tool deleted successfully' });
  } catch (error) {
    console.error('Delete Tool Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

let server = null;
if (require.main === module) {
  server = app.listen(PORT, () => {
    console.log(`🚀 Tool Engine Service listening on port ${PORT}`);
  });
}

const gracefulShutdown = async (signal) => {
  console.log(`Received ${signal}. Shutting down gracefully...`);
  if (server) {
    server.close(async () => {
      try {
        await pool.end();
        if (redisClient?.isOpen) {
          await redisClient.quit();
        }
        console.log('Tool Engine Service closed all connections cleanly.');
        process.exit(0);
      } catch (err) {
        console.error('Error during shutdown:', err);
        process.exit(1);
      }
    });
  } else {
    process.exit(0);
  }
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

module.exports = { app, server, isPrivateOrRestrictedIp, isSafeWebhookUrl };
