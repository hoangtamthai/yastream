import * as dotenv from "dotenv";
import { defineConfig } from "vitest/config";

dotenv.config({ quiet: true });

export default defineConfig({
  test: {
    name: "e2e-live",
    include: ["./tests/*.live.test.ts"],
    environment: "node",
    globals: true,
    testTimeout: 45_000,
    env: process.env,
  },
});
