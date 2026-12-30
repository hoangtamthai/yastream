import { bigint, index, integer, pgTable, text } from "drizzle-orm/pg-core";
import { contentTypeColumn, timestamps } from "./common.js";
import { content } from "./content.js";

export const providerContent = pgTable(
  "provider_content",
  {
    id: text("id").primaryKey(),
    contentId: text("content_id").references(() => content.id, {
      onDelete: "set null",
    }),
    provider: text("provider").notNull(),
    externalId: text("external_id").notNull(),
    title: text("title").notNull(),
    year: integer("year").notNull(),
    type: contentTypeColumn(),
    image: text("image"),
    ...timestamps(),
    ttl: bigint("ttl", { mode: "number" }),
  },
  (table) => [
    index("idx_provider_content_external_id").on(
      table.provider,
      table.externalId,
    ),
    index("idx_provider_content_content_id").on(table.contentId),
  ],
);

export type EProviderContent = typeof providerContent.$inferSelect;
export type EProviderContentInsert = typeof providerContent.$inferInsert;
export type ProviderContentInsert = Omit<
  EProviderContentInsert,
  "createdAt" | "updatedAt"
>;
