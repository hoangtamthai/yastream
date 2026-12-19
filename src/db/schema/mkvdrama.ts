import { bigint, index, pgTable, text } from "drizzle-orm/pg-core";
import { timestamps } from "./common.js";
import { ouo } from "./ouo.js";
import { providerContent } from "./provider_content.js";

export const mkvdrama = pgTable(
  "mkvdrama",
  {
    id: text("id").primaryKey(),
    providerContentId: text("provider_content_id")
      .notNull()
      .references(() => providerContent.id, { onDelete: "cascade" }),
    ouoId: text("ouo_id")
      .notNull()
      .unique()
      .references(() => ouo.id, { onDelete: "cascade" }),
    quality: text("quality").notNull(),
    ...timestamps(),
    ttl: bigint("ttl", { mode: "number" }),
  },
  (table) => [
    index("idx_mkvdrama_provider_content_id").on(table.providerContentId),
  ],
);

export type EMkvdramaInsert = typeof mkvdrama.$inferInsert;
