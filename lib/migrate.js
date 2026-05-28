/**
 * Schema migration runner. Idempotent — applies each .sql in migrations/
 * exactly once, tracked in schema_migrations table.
 *
 * Used at boot when RUN_MIGRATIONS=1 is set in env.
 */

import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');

export async function runMigrations(pool, { log = console } = {}) {
  // schema_migrations table must exist before we can track which files ran.
  // 001_init.sql creates it; we bootstrap by always running 001 first.
  const client = await pool.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   TEXT        PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);

    const applied = new Set(
      (await client.query('SELECT filename FROM schema_migrations')).rows.map(r => r.filename)
    );

    // Auto-applies UP migrations only. Down migrations live in migrations/down/
    // and must be invoked by hand via psql. Defense-in-depth: also reject any
    // .sql file with `_down` in its name even if it's at the top level.
    const files = readdirSync(MIGRATIONS_DIR)
      .filter(f => f.endsWith('.sql') && !f.includes('_down'))
      .sort();

    let appliedCount = 0;
    for (const f of files) {
      if (applied.has(f)) continue;
      const sql = readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8');
      log.info?.(`[migrate] applying ${f}`);
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [f]);
        await client.query('COMMIT');
        appliedCount++;
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${f} failed: ${err.message}`);
      }
    }
    log.info?.(`[migrate] done (${appliedCount} new of ${files.length} total)`);
  } finally {
    client.release();
  }
}
