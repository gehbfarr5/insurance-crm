import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { crmMigrations } from '../db/migrate.js';

const queryTimeoutMs = 1_000;
const readinessTimeoutMs = 1_500;
const readinessQuery = {
  // The subqueries check the same schema and column privileges as the runtime, without reading customer data.
  text: `SELECT
      (SELECT count(*) FROM crm_schema_migrations WHERE name = ANY($1::text[])) = cardinality($1::text[]) AS migrated,
      (SELECT mode FROM crm_assistant_connections LIMIT 0),
      (SELECT expires_at FROM crm_agent_claims LIMIT 0),
      (SELECT owner FROM crm_agent_selections LIMIT 0),
      (SELECT generation FROM crm_agent_proposals LIMIT 0),
      (SELECT version FROM customers LIMIT 0),
      (SELECT id FROM interactions LIMIT 0),
      (SELECT version FROM followups LIMIT 0),
      (SELECT due_date_only FROM followups LIMIT 0),
      (SELECT invite_reply FROM campaign_members LIMIT 0),
      (SELECT next_action FROM crm_member_reviews LIMIT 0),
      (SELECT reply FROM crm_call_members LIMIT 0),
      (SELECT followup_id FROM crm_followup_links LIMIT 0),
      (SELECT request_id FROM crm_workflow_receipts LIMIT 0),
      (SELECT remote_etag FROM external_links LIMIT 0),
      (SELECT action FROM audit_logs LIMIT 0),
      (SELECT execution_status FROM kjgx_writeback_jobs LIMIT 0),
      (SELECT revision FROM crm_intake_drafts LIMIT 0),
      (SELECT result FROM crm_intake_receipts LIMIT 0),
      (SELECT status FROM crm_apple_deliveries LIMIT 0),
      (SELECT customer_ids FROM crm_saved_screenings LIMIT 0),
      (SELECT phone_marks FROM crm_saved_screenings LIMIT 0),
      (SELECT request_id FROM crm_interaction_receipts LIMIT 0),
      (SELECT bool_and(has_table_privilege(current_user, relation, 'INSERT'))
         FROM unnest($2::text[]) AS relation)
      AND (SELECT bool_and(has_table_privilege(current_user, relation, 'UPDATE'))
         FROM unnest($3::text[]) AS relation)
      AND has_table_privilege(current_user, 'crm_agent_selections', 'DELETE')
      AND has_table_privilege(current_user, 'crm_agent_claims', 'DELETE') AS writable`,
  values: [crmMigrations, ['crm_agent_claims', 'crm_assistant_connections', 'crm_agent_selections', 'crm_agent_proposals', 'customers', 'interactions', 'followups', 'external_links', 'kjgx_writeback_jobs',
    'audit_logs', 'crm_intake_drafts', 'crm_intake_receipts', 'crm_apple_deliveries',
    'crm_saved_screenings', 'crm_interaction_receipts', 'crm_call_members', 'crm_followup_links',
    'crm_workflow_receipts', 'campaign_members'], ['crm_agent_claims', 'crm_assistant_connections', 'crm_agent_proposals', 'customers', 'campaign_members', 'crm_call_members', 'followups', 'external_links',
    'kjgx_writeback_jobs', 'crm_intake_drafts', 'crm_intake_receipts', 'crm_apple_deliveries']],
  query_timeout: queryTimeoutMs,
};

export function registerHealthRoutes(app: FastifyInstance, pool?: Pool) {
  const storage = pool ? 'postgres' : 'memory';
  const status = (ok: boolean) => ({
    ok, service: 'insurance-crm', storage, timestamp: new Date().toISOString(),
  });
  app.get('/health', async (_request, reply) => reply.header('cache-control', 'no-store').send(status(true)));

  // Share a single in-flight probe even if the pool is exhausted or still connecting.
  let probing: Promise<boolean> | undefined;
  app.get('/ready', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!pool) return reply.send(status(true));
    probing ??= pool.query<{migrated: boolean; writable: boolean}>(readinessQuery)
      .then(({ rows }) => rows[0]?.migrated === true && rows[0].writable === true, () => false)
      .finally(() => { probing = undefined; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), readinessTimeoutMs); });
    const ready = await Promise.race([probing, deadline]);
    clearTimeout(timer);
    return reply.code(ready ? 200 : 503).send(status(ready));
  });
}
