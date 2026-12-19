/** DuckDB-Wasm in Node (blocking bundle). Used by tests and the CLI demo. */
import { createRequire } from 'node:module';
import path from 'node:path';
import type { SqlRunner } from './engine';

export async function createNodeRunner(): Promise<SqlRunner> {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');
  const dist = path.dirname(entry);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const duckdb = require(entry);
  const bundles = {
    mvp: { mainModule: path.join(dist, 'duckdb-mvp.wasm'), mainWorker: path.join(dist, 'duckdb-node-mvp.worker.cjs') },
    eh: { mainModule: path.join(dist, 'duckdb-eh.wasm'), mainWorker: path.join(dist, 'duckdb-node-eh.worker.cjs') },
  };
  const db = await duckdb.createDuckDB(bundles, new duckdb.VoidLogger(), duckdb.NODE_RUNTIME);
  await db.instantiate();
  const conn = db.connect();
  return {
    async registerText(name, text) {
      db.registerFileText(name, text);
    },
    async exec(sql) {
      conn.query(sql);
    },
    async query(sql, params) {
      if (!params.length) return conn.query(sql).toArray().map((r: { toJSON(): Record<string, unknown> }) => r.toJSON());
      const st = conn.prepare(sql);
      try {
        return st.query(...params).toArray().map((r: { toJSON(): Record<string, unknown> }) => r.toJSON());
      } finally {
        st.close();
      }
    },
    async close() {
      conn.close();
    },
  };
}
