import { and, asc, count, eq, lt, sql } from "drizzle-orm";
import { handleError } from "../../utils/error.js";
import { db, primaryDb } from "../drizzle.js";
import { EJob, EJobInsert, job, JOB_STATUS } from "../schema/job.js";
import {
  buildExcludedSet,
  chunkArray,
  dbLogger,
  dedupeByKey,
} from "./helpers.js";

const BATCH_SIZE = 500;

export async function insertJobs(jobs: EJobInsert[]) {
  if (!primaryDb || jobs.length === 0) return;
  const deduped = dedupeByKey(jobs, (j) => j.id);
  try {
    for (const batch of chunkArray(deduped, BATCH_SIZE)) {
      await primaryDb
        .insert(job)
        .values(batch)
        .onConflictDoNothing({ target: job.id });
    }
  } catch (e) {
    handleError(e, dbLogger, `Failed to insert job ${deduped[0]?.id}`);
    throw e;
  }
}

export async function upsertJobs(jobs: EJobInsert[]) {
  if (!primaryDb || jobs.length === 0) return;
  const deduped = dedupeByKey(jobs, (j) => j.id);
  try {
    for (const batch of chunkArray(deduped, BATCH_SIZE)) {
      await primaryDb
        .insert(job)
        .values(batch)
        .onConflictDoUpdate({
          target: job.id,
          set: buildExcludedSet({
            status: job.status,
            data: job.data,
          }),
        });
    }
  } catch (e) {
    handleError(e, dbLogger, `Failed to upsert job`);
    throw e;
  }
}

export async function getFirstJob() {
  if (!primaryDb) return;
  const rows = await primaryDb
    .select()
    .from(job)
    .where(eq(job.status, JOB_STATUS.PENDING))
    .orderBy(asc(job.createdAt))
    .limit(1);
  return rows[0];
}

export async function claimNextJob(): Promise<EJob | undefined> {
  if (!primaryDb) return;
  const result = await primaryDb.execute(sql`
    UPDATE "job"
    SET "status" = ${JOB_STATUS.RUNNING}, "updated_at" = NOW()
    WHERE "id" = (
      SELECT "id"
      FROM "job"
      WHERE "status" = ${JOB_STATUS.PENDING}
      ORDER BY "created_at" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING
      "id",
      "status",
      "type",
      "data",
      "created_at" AS "createdAt",
      "updated_at" AS "updatedAt"
  `);
  return result.rows?.[0] as EJob | undefined;
}

export async function recoverStaleRunningJobs(
  staleMs: number = 15 * 60 * 1000,
): Promise<number> {
  if (!primaryDb) return 0;
  try {
    const cutoff = new Date(Date.now() - staleMs);
    const updated = await primaryDb
      .update(job)
      .set({ status: JOB_STATUS.PENDING })
      .where(
        and(eq(job.status, JOB_STATUS.RUNNING), lt(job.updatedAt, cutoff)),
      )
      .returning({ id: job.id });
    if (updated.length > 0) {
      dbLogger.warn(`Recovered ${updated.length} stale running job(s)`);
    }
    return updated.length;
  } catch (e) {
    handleError(e, dbLogger, `Failed to recover stale running jobs`);
    return 0;
  }
}

export async function countJob() {
  if (!db) return;
  return db
    .select({ count: count() })
    .from(job)
    .where(eq(job.status, JOB_STATUS.PENDING));
}

export async function getJobById(id: string) {
  if (!primaryDb || !id) return;
  const [row] = await primaryDb
    .select()
    .from(job)
    .where(eq(job.id, id))
    .limit(1);
  return row;
}
