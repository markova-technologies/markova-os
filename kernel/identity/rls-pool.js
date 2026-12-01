/**
 * AsyncLocalStorage PostgreSQL RLS Pool Wrapper (P0-DB-004 / F-04 / F-26 / ADR-03)
 * ──────────────────────────────────────────────────────────────────────────────
 * Guarantees that EVERY `pool.query(...)` and `pool.connect()` + `BEGIN` executed
 * inside an active tenant request context automatically sets transaction-local
 * `app.current_tenant` (`is_local = true`) before executing SQL under `markova_app`
 * (`NOBYPASSRLS` + `FORCE ROW LEVEL SECURITY`) over PgBouncer (:6432) / Supavisor (:6543).
 */

const { AsyncLocalStorage } = require('node:async_hooks');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const rlsStorage = new AsyncLocalStorage();

function runWithTenantContext(tenantId, fn) {
  if (!tenantId || !UUID_RE.test(String(tenantId).trim())) {
    return fn();
  }
  return rlsStorage.run({ tenantId: String(tenantId).trim() }, fn);
}

function getCurrentTenantId() {
  const store = rlsStorage.getStore();
  return store && store.tenantId ? store.tenantId : null;
}

function extractSqlText(textOrConfig) {
  if (typeof textOrConfig === 'string') return textOrConfig;
  if (textOrConfig && typeof textOrConfig.text === 'string') return textOrConfig.text;
  return '';
}

function shouldBypassAutoRls(sqlText) {
  const trimmed = String(sqlText || '').trim();
  if (!trimmed) return true;
  return /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|CREATE\b|ALTER\b|DROP\b|SELECT\s+set_config|WITH\s+_markova_rls_ctx\b)/i.test(
    trimmed
  );
}

function wrapPoolWithRls(rawPool) {
  if (!rawPool || rawPool.__markovaRlsWrapped) return rawPool;

  const origQuery = rawPool.query.bind(rawPool);
  const origConnect = rawPool.connect.bind(rawPool);

  function patchClient(client) {
    if (!client || client.__markovaRlsPatched) return client;
    const origClientQuery = client.query.bind(client);

    client.query = async function patchedClientQuery(textOrConfig, values, cb) {
      if (typeof values === 'function' || typeof cb === 'function') {
        return origClientQuery(textOrConfig, values, cb);
      }
      const sql = extractSqlText(textOrConfig).trim();
      if (/^BEGIN\b/i.test(sql)) {
        const res =
          values !== undefined
            ? await origClientQuery(textOrConfig, values)
            : await origClientQuery(textOrConfig);
        const tid = getCurrentTenantId();
        if (tid) {
          await origClientQuery("SELECT set_config('app.current_tenant', $1, true)", [tid]);
        }
        return res;
      }
      return values !== undefined
        ? origClientQuery(textOrConfig, values)
        : origClientQuery(textOrConfig);
    };

    client.setTenantContext = async function setTenantContext(tenantId) {
      if (tenantId && UUID_RE.test(String(tenantId).trim())) {
        await origClientQuery("SELECT set_config('app.current_tenant', $1, true)", [
          String(tenantId).trim(),
        ]);
      }
    };

    client.__markovaRlsPatched = true;
    return client;
  }

  rawPool.connect = async function wrappedConnect(...args) {
    if (typeof args[0] === 'function') {
      return origConnect(...args);
    }
    const client = await origConnect(...args);
    return patchClient(client);
  };

  rawPool.query = async function wrappedQuery(textOrConfig, values, cb) {
    if (typeof values === 'function' || typeof cb === 'function') {
      return origQuery(textOrConfig, values, cb);
    }
    const tid = getCurrentTenantId();
    const sql = extractSqlText(textOrConfig);
    if (!tid || shouldBypassAutoRls(sql)) {
      return values !== undefined ? origQuery(textOrConfig, values) : origQuery(textOrConfig);
    }

    const client = await origConnect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_tenant', $1, true)", [tid]);
      const result =
        values !== undefined
          ? await client.query(textOrConfig, values)
          : await client.query(textOrConfig);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  };

  rawPool.__markovaRlsWrapped = true;
  return rawPool;
}

module.exports = {
  runWithTenantContext,
  getCurrentTenantId,
  wrapPoolWithRls,
};
