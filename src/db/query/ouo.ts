import { eq } from "drizzle-orm";
import { handleError } from "../../utils/error.js";
import { db } from "../drizzle.js";
import { EOuoInsert, ouo } from "../schema/ouo.js";
import { buildExcludedSet, dbLogger, dedupeByKey } from "./helpers.js";

export async function upsertOuos(ouos: EOuoInsert[]) {
  if (!db || ouos.length === 0) return;
  const deduped = dedupeByKey(ouos, (o) => o.id);
  try {
    await db
      .insert(ouo)
      .values(deduped)
      .onConflictDoUpdate({
        target: ouo.id,
        set: buildExcludedSet({
          originalUrl: ouo.originalUrl,
          redirectedUrl: ouo.redirectedUrl,
          password: ouo.password,
        }),
      });
  } catch (e) {
    handleError(e, dbLogger, `Failed to upsert ouo`);
  }
}

export async function getOuo(id: string) {
  if (!db || !id) return;
  const [row] = await db.select().from(ouo).where(eq(ouo.id, id)).limit(1);
  return row;
}
