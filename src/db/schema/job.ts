import { sql } from "drizzle-orm";
import { index, pgTable, text } from "drizzle-orm/pg-core";
import { timestamps } from "./common.js";

export enum JOB_TYPE {
  MKVDRAMA_STREAM = "MKVDRAMA_STREAM",
  MKVDRAMA_SCRAPE = "MKVDRAMA_SCRAPE",
}
export enum JOB_STATUS {
  PENDING = "pending",
  RUNNING = "running",
  FAILED = "failed",
  DONE = "done",
}

export const job = pgTable(
  "job",
  {
    id: text("id").primaryKey(),
    status: text("status", {
      enum: [
        JOB_STATUS.PENDING,
        JOB_STATUS.RUNNING,
        JOB_STATUS.FAILED,
        JOB_STATUS.DONE,
      ],
    }).notNull(),
    type: text("type", {
      enum: [JOB_TYPE.MKVDRAMA_STREAM, JOB_TYPE.MKVDRAMA_SCRAPE],
    }).notNull(),
    data: text("data").notNull(),
    ...timestamps(),
  },
  (table) => [
    index("idx_job_pending_created_at")
      .on(table.createdAt)
      .where(sql`${table.status} = 'pending'`),
  ],
);

export type EJob = typeof job.$inferSelect;
export type EJobInsert = typeof job.$inferInsert;
