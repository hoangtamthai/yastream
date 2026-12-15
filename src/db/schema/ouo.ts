import { pgTable, text } from "drizzle-orm/pg-core";
import { timestamps } from "./common.js";

export const ouo = pgTable("ouo", {
  id: text("id").primaryKey(),
  originalUrl: text("original_url").notNull(),
  redirectedUrl: text("redirected_url"),
  password: text("password"),
  ...timestamps(),
});

export type EOuoInsert = typeof ouo.$inferInsert;
