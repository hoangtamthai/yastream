import * as dotenv from "dotenv";
import { defineConfig } from "vitest/config";

dotenv.config({ quiet: true });

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "util",
          include: ["./src/utils/*.test.ts"],
        },
      },
      {
        test: {
          name: "db",
          include: ["./src/db/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "service",
          include: ["./src/service/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "lib",
          include: ["./src/lib/*.test.ts"],
        },
      },
      {
        test: {
          name: "source",
          include: ["./src/source/*.test.ts", "./src/source/poster/*.test.ts"],
        },
      },
      {
        test: {
          name: "hoster",
          include: ["./src/source/hoster/*.test.ts"],
        },
      },
      {
        test: {
          name: "web",
          include: ["./src/source/web/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "debrid",
          include: ["./src/source/debrid/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "browser",
          include: ["./src/utils/browser/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "e2e",
          include: ["./tests/*.e2e.test.ts"],
        },
      },
    ],
    environment: "node",
    globals: true,
    env: {
      ...process.env,
      TMDB_API_KEY: process.env.TMDB_API_KEY || "test-tmdb-key",
      TVDB_API_KEY: process.env.TVDB_API_KEY || "test-tvdb-key",
      DATABASE_ENABLED: "false",
      WARM_CACHE: "false",
      UMAMI_ENABLED: "false",
      PROMETHEUS_ENABLED: "false",
    },
  },
});
