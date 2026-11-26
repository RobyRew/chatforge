import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import type { DB } from './index';
import * as schema from './schema';

/**
 * A migrated PGlite database (Postgres compiled to WASM, in-process) for the local dev server and the repository
 * tests. `dataDir` keeps the database on disk between runs; without it the database lives in memory. Development
 * and test only: `@electric-sql/pglite` is a dev dependency, and the production bundle never imports this module.
 */
export async function openPglite(dataDir?: string): Promise<{ db: DB; close: () => Promise<void> }> {
  const client = new PGlite(dataDir);
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)) });
  return { db: db as unknown as DB, close: () => client.close() };
}
