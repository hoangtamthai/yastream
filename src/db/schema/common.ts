import { text, timestamp } from "drizzle-orm/pg-core";

export const CONTENT_TYPES = ["movie", "series", "channel", "tv"] as const;

export const contentTypeColumn = () =>
  text("type", { enum: CONTENT_TYPES }).notNull();

export const timestamps = () => ({
  createdAt: timestamp("created_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});
