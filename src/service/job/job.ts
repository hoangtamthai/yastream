import { CronJob } from "cron";
import {
  claimNextJob,
  countJob,
  getJobById,
  insertJobs,
  recoverStaleRunningJobs,
  upsertJobs,
} from "../../db/query/job.js";
import { extractCount } from "../../db/query/helpers.js";
import { EJob, EJobInsert, JOB_STATUS, JOB_TYPE } from "../../db/schema/job.js";
import { ContentDetail } from "../../source/meta.js";
import { ENV } from "../../utils/env.js";
import { handleError } from "../../utils/error.js";
import { Logger } from "../../utils/logger.js";
import { ntfy } from "../../utils/notify/ntfy.js";

export interface JobMkvdramaStream {
  mkvdramaId: string;
  content: ContentDetail;
}
export interface JobMkvdramaScrape {
  pageUrl: string;
}

export interface MkvdramaJobRunner {
  runMkvdramaStream(job: EJob): Promise<void>;
  runMkvdramaScrape(job: EJob): Promise<void>;
}

let mkvdramaRunner: MkvdramaJobRunner | undefined;
let activeCronJob: CronJob | null = null;
let activeJobPromise: Promise<void> | null = null;
let isStopping = false;

export function registerMkvdramaJobRunner(runner: MkvdramaJobRunner) {
  mkvdramaRunner = runner;
}

export async function initJobs(runner: MkvdramaJobRunner) {
  registerMkvdramaJobRunner(runner);
  if (!ENV.JOB_ENABLED) return;
  await recoverStaleRunningJobs();
  startCronJob();
}

const logger = new Logger("JOB");

export async function addJob(job: EJobInsert) {
  logger.log(`Add ${job.id}`);
  await insertJobs([job]);
}

export async function addJobs(jobs: EJobInsert[]) {
  if (jobs.length === 0) return;
  logger.log(`Add ${jobs.length} jobs`);
  await insertJobs(jobs);
}

export function startCronJob() {
  if (!ENV.JOB_ENABLED || activeCronJob) return;
  isStopping = false;
  const CRON = ENV.JOB_CRON;
  logger.log(`Starting cron job ${CRON}`);
  activeCronJob = new CronJob(
    CRON,
    () => {
      if (isStopping || activeJobPromise) return;
      const runPromise = runCronJob()
        .catch((err) => {
          handleError(err, logger, "Cron job tick failed");
        })
        .finally(() => {
          if (activeJobPromise === runPromise) {
            activeJobPromise = null;
          }
        });
      activeJobPromise = runPromise;
    },
    null,
    false,
    "Europe/Berlin",
  );
  activeCronJob.start();
}

export function stopCronJob() {
  isStopping = true;
  if (!activeCronJob) return;
  activeCronJob.stop();
  activeCronJob = null;
}

export async function drainJobs(timeoutMs = 10000): Promise<void> {
  stopCronJob();
  if (!activeJobPromise) return;
  await Promise.race([
    activeJobPromise,
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

function appendJobError(rawData: string, message: string): string {
  try {
    const parsed = JSON.parse(rawData);
    if (parsed && typeof parsed === "object") {
      return JSON.stringify({ ...parsed, error: message });
    }
  } catch {
    // Fall through if stored data is malformed JSON
  }
  return JSON.stringify({ rawData, error: message });
}

async function executeJob(job: EJob): Promise<void> {
  if (!mkvdramaRunner) {
    throw new Error("MKVDrama job runner is not registered");
  }
  switch (job.type) {
    case JOB_TYPE.MKVDRAMA_STREAM:
      await mkvdramaRunner.runMkvdramaStream(job);
      return;
    case JOB_TYPE.MKVDRAMA_SCRAPE:
      await mkvdramaRunner.runMkvdramaScrape(job);
      return;
    default:
      throw new Error(`Unsupported job type: ${String(job.type)}`);
  }
}

async function runCronJob() {
  const job = await claimNextJob();
  if (!job) return;

  const start = Date.now();
  try {
    logger.log(`Running ${job.id}`);
    await executeJob(job);
    await upsertJobs([{ ...job, status: JOB_STATUS.DONE }]);
  } catch (error: unknown) {
    const err = handleError(error, logger, `Failed to run ${job.id}`);
    const updatedData = appendJobError(job.data, err.message);
    try {
      await upsertJobs([
        { ...job, data: updatedData, status: JOB_STATUS.FAILED },
      ]);
    } catch (persistErr) {
      handleError(persistErr, logger, `Failed to persist failure for ${job.id}`);
    }
    await ntfy("yastream job failed", `${job.id}`, "low");
  } finally {
    logger.log(`${job.id} took ${Date.now() - start}ms`);
  }
}

export async function getJobQueue() {
  const total = extractCount(await countJob());
  return { total, wait: Math.ceil(total * 0.5) };
}

export async function getJob(id: string) {
  return (await getJobById(id)) ?? null;
}
