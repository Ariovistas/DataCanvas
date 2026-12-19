/** DuckDB-Wasm in a Web Worker. All WASM and worker files are bundled locally by Vite (no CDN). */
import * as duckdb from '@duckdb/duckdb-wasm';
import mvpWasm from '@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm?url';
import mvpWorker from '@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js?url';
import ehWasm from '@duckdb/duckdb-wasm/dist/duckdb-eh.wasm?url';
import ehWorker from '@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url';
import type { SqlRunner } from './engine';

type ArrowRow = { toJSON(): Record<string, unknown> };

export async function createBrowserRunner(): Promise<SqlRunner> {
  const bundle = await duckdb.selectBundle({
    mvp: { mainModule: mvpWasm, mainWorker: mvpWorker },
    eh: { mainModule: ehWasm, mainWorker: ehWorker },
  });
  const worker = new Worker(bundle.mainWorker!);
  const db = new duckdb.AsyncDuckDB(new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING), worker);
  await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
  const conn = await db.connect();
  return {
    async registerText(name, text) {
      await db.registerFileText(name, text);
    },
    async exec(sql) {
      await conn.query(sql);
    },
    async query(sql, params) {
      if (!params.length) return (await conn.query(sql)).toArray().map((r: ArrowRow) => r.toJSON());
      const st = await conn.prepare(sql);
      try {
        return (await st.query(...params)).toArray().map((r: ArrowRow) => r.toJSON());
      } finally {
        await st.close();
      }
    },
    async close() {
      await conn.close();
      await db.terminate();
      worker.terminate();
    },
  };
}
