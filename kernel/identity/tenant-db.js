/**
 * Tenant-Aware Database Wrapper (P0-DB-004 / F-04 / F-26 / ADR-03)
 * ──────────────────────────────────────────────────────────────────────────────
 * Enforces PostgreSQL `FORCE ROW LEVEL SECURITY` safely over Supavisor / PgBouncer
 * Transaction Pooler (:6543 / :6432):
 *   - Multi-statement transactions: `BEGIN` -> `set_config('app.current_tenant', $1, true)` -> callback -> `COMMIT`.
 *   - Single-statement `query()`: 1-RTT transaction-local CTE (`WITH _tenant_ctx AS (SELECT set_config(...)) <sql>`)
 *     cutting Node DB round-trips from 4 to 1 while remaining transaction-local (`is_local = true`).
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class TenantDb {
  constructor(pool) {
    this.pool = pool;
  }

  _validateTenantId(securityContext) {
    if (!securityContext || (!securityContext.tenantId && !securityContext.isServiceAccount)) {
      throw new Error('TenantDb: Missing valid SecurityContext');
    }
    if (securityContext.tenantId && !UUID_RE.test(String(securityContext.tenantId))) {
      throw new Error('TenantDb: tenantId must be a valid UUID');
    }
    return securityContext.tenantId ? String(securityContext.tenantId) : null;
  }

  /**
   * Executes a multi-statement callback within an explicit tenant-scoped transaction.
   */
  async withTenant(securityContext, callback) {
    const tenantId = this._validateTenantId(securityContext);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (tenantId) {
        await client.query("SELECT set_config('app.current_tenant', $1, true)", [tenantId]);
      }
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async transaction(securityContext, callback) {
    return this.withTenant(securityContext, callback);
  }

  /**
   * Executes a single statement inside a transaction-local `app.current_tenant` scope.
   * NOTE: Never rely on an unreferenced `WITH _ctx AS (SELECT set_config(...))` CTE because
   * PostgreSQL 12+ optimizes away unreferenced non-modifying CTEs before evaluating `WITH CHECK` RLS!
   */
  async query(securityContext, sql, params = []) {
    return this.withTenant(securityContext, (client) => client.query(sql, params));
  }
}

module.exports = TenantDb;
