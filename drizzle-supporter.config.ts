import { defineConfig } from "drizzle-kit";

const databaseUrl = process.env.DATABASE_SUPPORTER_URL || "";
export default defineConfig({
  schema: "./src/db/supporter/schema",
  out: "./drizzle/supporter",
  dialect: "postgresql",
  dbCredentials: {
    url: databaseUrl,
  },
});
