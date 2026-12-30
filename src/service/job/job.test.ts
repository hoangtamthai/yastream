import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/query/job.js", () => ({
  claimNextJob: vi.fn().mockResolvedValue(undefined),
  countJob: vi.fn().mockResolvedValue([{ count: 3 }]),
  getFirstJob: vi.fn().mockResolvedValue(undefined),
  getJobById: vi.fn().mockResolvedValue(undefined),
  insertJobs: vi.fn().mockResolvedValue(undefined),
  recoverStaleRunningJobs: vi.fn().mockResolvedValue(undefined),
  upsertJobs: vi.fn().mockResolvedValue(undefined),
}));

const {
  drainJobs,
  getJobQueue,
  initJobs,
  registerMkvdramaJobRunner,
  startCronJob,
  stopCronJob,
} = await import("./job.js");

describe("Job Service", () => {
  afterEach(() => {
    stopCronJob();
  });

  it("starts and stops the cron job cleanly", () => {
    expect(() => startCronJob()).not.toThrow();
    expect(() => stopCronJob()).not.toThrow();
  });

  it("calculates job queue total and estimated wait time", async () => {
    const queue = await getJobQueue();
    expect(queue).toEqual({ total: 3, wait: 2 });
  });

  it("accepts a runner registration, initJobs, and drainJobs", async () => {
    const runner = {
      runMkvdramaStream: vi.fn(),
      runMkvdramaScrape: vi.fn(),
    };
    expect(() => registerMkvdramaJobRunner(runner)).not.toThrow();
    await expect(initJobs(runner)).resolves.toBeUndefined();
    await expect(drainJobs(100)).resolves.toBeUndefined();
  });
});
