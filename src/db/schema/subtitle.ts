import { bigint, pgTable, text, unique } from "drizzle-orm/pg-core";
import { timestamps } from "./common.js";
import { providerContent } from "./provider_content.js";

export const subtitle = pgTable(
  "subtitle",
  {
    id: text("id").primaryKey(),
    providerContentId: text("provider_content_id")
      .notNull()
      .references(() => providerContent.id, { onDelete: "cascade" }),
    season: text("season").notNull().default("1"),
    episode: text("episode").notNull().default("1"),
    url: text("url").notNull(),
    lang: text("lang").notNull(),
    subtitle: text("subtitle"),
    ...timestamps(),
    ttl: bigint("ttl", { mode: "number" }),
  },
  (table) => [
    unique("uq_subtitles_url").on(table.url),
    unique("uq_subtitles_provider_season_episode_lang").on(
      table.providerContentId,
      table.season,
      table.episode,
      table.lang,
    ),
  ],
);

export type ESubtitleInsert = typeof subtitle.$inferInsert;
export type SubtitleInsert = Omit<ESubtitleInsert, "createdAt">;
