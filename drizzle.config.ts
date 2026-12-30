import { defineConfig } from "drizzle-kit";

const databaseUrl = process.env.DATABASE_URL || "";
export default defineConfig({
  schema: "./src/db/schema",
  out: "./drizzle/yastream",
  dialect: "postgresql",
  dbCredentials: {
    url: databaseUrl,
  },
});
