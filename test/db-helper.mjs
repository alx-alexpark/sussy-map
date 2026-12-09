// Tests that need Postgres use TEST_DATABASE_URL, and wipe that database first.
// Point it at a throwaway database, never a real one.
import pg from 'pg';

export const TEST_DB = process.env.TEST_DATABASE_URL || '';

export async function resetTestDatabase() {
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  try { await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public'); }
  finally { await c.end(); }
}
