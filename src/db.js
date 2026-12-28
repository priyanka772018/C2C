import { readFile } from 'node:fs/promises';

/**
 * Both drivers expose the same small interface:
 *   query(sql, params) -> { rows }
 *   transaction(async (tx) => ...)  commits on return, rolls back on throw
 *   close()
 *
 * With a DATABASE_URL we use a real PostgreSQL server. Without one (local dev
 * and tests) we use PGlite, which is PostgreSQL compiled to WASM, so the same
 * SQL runs in both places.
 */
export async function createDb(databaseUrl) {
  const db = databaseUrl ? await connectPostgres(databaseUrl) : await startEmbedded();
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  await db.exec(schema);
  return db;
}

async function connectPostgres(connectionString) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 5000 });
  // Without a listener, an idle connection dropping would crash the process.
  pool.on('error', (err) => console.error(JSON.stringify({ level: 'error', msg: 'idle db client error', error: err.message })));

  return {
    query: (sql, params) => pool.query(sql, params),
    exec: (sql) => pool.query(sql),
    close: () => pool.end(),
    async transaction(fn) {
      const client = await pool.connect();
      let broken;
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch((rollbackErr) => { broken = rollbackErr; });
        throw err;
      } finally {
        client.release(broken);
      }
    },
  };
}

async function startEmbedded() {
  const { PGlite } = await import('@electric-sql/pglite');
  const pglite = await PGlite.create();
  return {
    query: (sql, params) => pglite.query(sql, params),
    exec: (sql) => pglite.exec(sql),
    transaction: (fn) => pglite.transaction(fn),
    close: () => pglite.close(),
  };
}
