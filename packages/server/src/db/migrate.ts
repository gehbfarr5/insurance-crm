import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';

export const crmMigrations = [
  '0001_google_dual_track_links',
  '0002_google_write_attempts',
  '0003_call_intake_receipts',
  '0004_campaign_workflow',
  '0005_crm_workflow',
  '0006_intake_receipts',
  '0007_apple_deliveries',
  '0008_saved_screenings',
  '0009_interaction_receipts',
  '0010_call_workflows',
  '0011_screening_phones',
  '0012_agent_proposals',
  '0013_wechat_opportunities',
  '0014_wechat_workflow_v251',
  '0015_wechat_allowed_senders',
];

export async function migrateCrmDatabase(pool: Pool): Promise<void> {
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query('SELECT pg_advisory_xact_lock(1046833534, 0)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS crm_schema_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const { rows } = await client.query<{ name: string }>('SELECT name FROM crm_schema_migrations');
    const applied = new Set(rows.map(({ name }) => name));
    for (const name of crmMigrations) {
      if (applied.has(name)) continue;
      const sql = await readFile(new URL(`../../drizzle/${name}.sql`, import.meta.url), 'utf8');
      await client.query(sql);
      await client.query('INSERT INTO crm_schema_migrations (name) VALUES ($1)', [name]);
    }
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      releaseError = new Error('Failed to roll back CRM database migration', { cause: rollbackError });
      throw new AggregateError([error, releaseError], 'CRM database migration failed');
    }
    throw new Error('CRM database migration failed', { cause: error });
  } finally {
    client.release(releaseError);
  }
}
