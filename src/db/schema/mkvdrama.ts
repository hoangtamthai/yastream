import { bigint, pgTable, text } from "drizzle-orm/pg-core";
import { timestamps } from "./common.js";
import { ouo } from "./ouo.js";
import { providerContent } from "./provider_content.js";

export const mkvdrama = pgTable("mkvdrama", {
  id: text("id").primaryKey(),
  providerContentId: text("provider_content_id")
    .notNull()
    .references(() => providerContent.id),
  ouoId: text("ouo_id")
    .unique()
    .references(() => ouo.id),
  quality: text("quality").notNull(),
  ...timestamps(),
  ttl: bigint("ttl", { mode: "number" }),
});

export type EMkvdramaInsert = typeof mkvdrama.$inferInsert;
