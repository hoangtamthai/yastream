import { Pool } from "pg";
import { ENV } from "../utils/env.js";
import { formatError, Logger } from "../utils/logger.js";

const logger = new Logger("DB");

function createPool(
  connectionString: string,
  max: number,
  label: string,
  timeoutMs = 15000,
): Pool {
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    statement_timeout: timeoutMs,
    query_timeout: timeoutMs,
    lock_timeout: timeoutMs > 0 ? 5000 : 0,
    idle_in_transaction_session_timeout: timeoutMs,
    maxLifetimeSeconds: 1800,
    application_name: `yastream-${label}`,
  });
  pool.on("error", (err) => {
    logger.error(`${label} pool error | ${formatError(err)}`);
  });
  return pool;
}

class DatabaseManager {
  private pool: Pool | null = null;
  private replicaPool: Pool | null = null;
  private supporter: Pool | null = null;
  private closingPromise: Promise<void> | null = null;

  constructor() {
    if (ENV.DATABASE_URL) {
      this.pool = createPool(ENV.DATABASE_URL, ENV.DB_POOL_MAX, "primary");
      if (ENV.DATABASE_REPLICA_URL) {
        this.replicaPool = createPool(
          ENV.DATABASE_REPLICA_URL,
          ENV.DB_POOL_MAX,
          "replica",
        );
      }
    }
    if (ENV.DATABASE_SUPPORTER_URL) {
      this.supporter = createPool(
        ENV.DATABASE_SUPPORTER_URL,
        Math.min(5, ENV.DB_POOL_MAX),
        "supporter",
      );
    }
  }

  public getDb(): Pool | null {
    return this.pool;
  }

  public getDbReplica(): Pool | null {
    return this.replicaPool;
  }

  public getSupporterDb(): Pool | null {
    return this.supporter;
  }

  public createMigrationPool(): Pool | null {
    if (!ENV.DATABASE_URL) return null;
    return createPool(ENV.DATABASE_URL, 1, "migrate", 0);
  }

  public async close() {
    if (this.closingPromise) return this.closingPromise;
    const pools = [this.pool, this.replicaPool, this.supporter];
    this.pool = null;
    this.replicaPool = null;
    this.supporter = null;
    this.closingPromise = Promise.allSettled(
      pools.map((p) => p?.end()),
    ).then(() => {});
    return this.closingPromise;
  }
}

const pg = ENV.DATABASE_ENABLED ? new DatabaseManager() : null;

export { pg };
