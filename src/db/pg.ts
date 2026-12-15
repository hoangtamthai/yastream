import { Pool } from "pg";
import { ENV } from "../utils/env.js";
import { Logger } from "../utils/logger.js";

const logger = new Logger("DB");

function createPool(connectionString: string, max: number, label: string): Pool {
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
    statement_timeout: 15000,
  });
  pool.on("error", (err) => {
    logger.error(`${label} pool error | ${err.message}`);
  });
  return pool;
}

class DatabaseManager {
  private pool: Pool | null = null;
  private replicaPool: Pool | null = null;
  private supporter: Pool | null = null;

  constructor() {
    if (ENV.DATABASE_URL) {
      this.pool = createPool(ENV.DATABASE_URL, 20, "primary");
    }
    if (ENV.DATABASE_REPLICA_URL) {
      this.replicaPool = createPool(ENV.DATABASE_REPLICA_URL, 20, "replica");
    }
    if (ENV.DATABASE_SUPPORTER_URL) {
      this.supporter = createPool(ENV.DATABASE_SUPPORTER_URL, 5, "supporter");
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

  public async close() {
    await Promise.allSettled([
      this.pool?.end(),
      this.replicaPool?.end(),
      this.supporter?.end(),
    ]);
  }
}

const pg = ENV.DATABASE_ENABLED ? new DatabaseManager() : null;

export { pg };
