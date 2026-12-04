import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import postgres from "postgres";
import { PostgresStore, type PostgresStoreOptions } from "../../src/store/postgres.js";

/** A real Postgres wire connection to an in-process PGlite, so PostgresStore runs its real SQL. */
export async function makePglite(options?: PostgresStoreOptions) {
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, port: 0, host: "127.0.0.1" });
  await server.start();
  const addr = (server as unknown as { server?: { address(): { port: number } } }).server?.address?.();
  const port = addr?.port ?? Number(/:(\d+)$/.exec(server.getServerConn())![1]);
  const sql = postgres({ host: "127.0.0.1", port, user: "postgres", database: "postgres", max: 1, onnotice: () => undefined, connection: {} });
  const store = new PostgresStore(sql, options);
  await store.migrate();
  return { store, sql, close: async () => { await sql.end({ timeout: 1 }); await server.stop(); await db.close(); } };
}
