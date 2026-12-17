import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/query/job.js", () => ({
  countJob: vi.fn().mockResolvedValue([{ count: 3 }]),
  getFirstJob: vi.fn().mockResolvedValue(undefined),
  getJobById: vi.fn().mockResolvedValue(undefined),
  insertJobs: vi.fn().mockResolvedValue(undefined),
  upsertJobs: vi.fn().mockResolvedValue(undefined),
}));

const {
  getJob,
  getJobQueue,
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

  it("returns null for missing job ids", async () => {
    expect(await getJob("missing-job")).toBeNull();
  });

  it("accepts a runner registration", () => {
    expect(() =>
      registerMkvdramaJobRunner({
        runMkvdramaStream: vi.fn(),
        runMkvdramaScrape: vi.fn(),
      }),
    ).not.toThrow();
  });
});
