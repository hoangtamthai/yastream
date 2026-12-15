import { asc, count, eq } from "drizzle-orm";
import { handleError } from "../../utils/error.js";
import { db } from "../drizzle.js";
import { EJobInsert, job, JOB_STATUS } from "../schema/job.js";
import { buildExcludedSet, dbLogger, dedupeByKey } from "./helpers.js";

export async function insertJobs(jobs: EJobInsert[]) {
  if (!db || jobs.length === 0) return;
  const deduped = dedupeByKey(jobs, (j) => j.id);
  try {
    await db.insert(job).values(deduped).onConflictDoNothing({ target: job.id });
  } catch (e) {
    handleError(e, dbLogger, `Failed to insert job ${deduped[0]?.id}`);
  }
}

export async function upsertJobs(jobs: EJobInsert[]) {
  if (!db || jobs.length === 0) return;
  const deduped = dedupeByKey(jobs, (j) => j.id);
  try {
    await db
      .insert(job)
      .values(deduped)
      .onConflictDoUpdate({
        target: job.id,
        set: buildExcludedSet({
          status: job.status,
          data: job.data,
        }),
      });
  } catch (e) {
    handleError(e, dbLogger, `Failed to upsert job`);
  }
}

export async function getFirstJob() {
  if (!db) return;
  const rows = await db
    .select()
    .from(job)
    .where(eq(job.status, JOB_STATUS.PENDING))
    .orderBy(asc(job.createdAt))
    .limit(1);
  return rows[0];
}

export async function countJob() {
  if (!db) return;
  return db
    .select({ count: count(job.id) })
    .from(job)
    .where(eq(job.status, JOB_STATUS.PENDING));
}

export async function getJobById(id: string) {
  if (!db || !id) return;
  const [row] = await db.select().from(job).where(eq(job.id, id)).limit(1);
  return row;
}
