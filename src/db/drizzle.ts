import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { withReplicas } from "drizzle-orm/pg-core";
import path from "node:path";
import { ENV } from "../utils/env.js";
import { formatError, Logger } from "../utils/logger.js";
import { pg } from "./pg.js";
import { relations } from "./schema/relations.js";
import { relations as supporterRelations } from "./supporter/schema/relations.js";

const logger = new Logger("DB");

const pool = pg?.getDb();
const replicaPool = pg?.getDbReplica();
const primaryDb = pool ? drizzle({ client: pool, relations }) : null;
const db = primaryDb
  ? replicaPool
    ? withReplicas(primaryDb, [drizzle({ client: replicaPool, relations })])
    : primaryDb
  : null;

const supporterDbClient = pg?.getSupporterDb();
const supporterDb = supporterDbClient
  ? drizzle({ client: supporterDbClient, relations: supporterRelations })
  : null;

export { db, primaryDb, supporterDb };

export async function initMigrations() {
  if (!pg || !ENV.DATABASE_URL) {
    logger.log("Migration skipped: Database not initialized");
    return;
  }
  const migrationPool = pg.createMigrationPool();
  if (!migrationPool) {
    logger.log("Migration skipped: Database not initialized");
    return;
  }

  const migrationsFolder = path.resolve(
    import.meta.dirname,
    "../../drizzle/yastream",
  );
  const client = await migrationPool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('yastream_migrations'))");
    const migrationDb = drizzle({ client, relations });
    await migrate(migrationDb, { migrationsFolder });
    logger.log("Migration yastream completed");
  } catch (err) {
    logger.error(`Migration failed: ${formatError(err)}`);
    throw err;
  } finally {
    await client
      .query("SELECT pg_advisory_unlock(hashtext('yastream_migrations'))")
      .catch(() => {});
    client.release();
    await migrationPool.end().catch(() => {});
  }
}
