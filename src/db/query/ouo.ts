import { eq } from "drizzle-orm";
import { handleError } from "../../utils/error.js";
import { primaryDb } from "../drizzle.js";
import { EOuoInsert, ouo } from "../schema/ouo.js";
import {
  buildExcludedSet,
  chunkArray,
  dbLogger,
  dedupeByKey,
} from "./helpers.js";

const BATCH_SIZE = 500;

export async function upsertOuos(ouos: EOuoInsert[]) {
  if (!primaryDb || ouos.length === 0) return;
  const deduped = dedupeByKey(ouos, (o) => o.id);
  try {
    for (const batch of chunkArray(deduped, BATCH_SIZE)) {
      await primaryDb
        .insert(ouo)
        .values(batch)
        .onConflictDoUpdate({
          target: ouo.id,
          set: buildExcludedSet({
            originalUrl: ouo.originalUrl,
            redirectedUrl: ouo.redirectedUrl,
            password: ouo.password,
          }),
        });
    }
  } catch (e) {
    handleError(e, dbLogger, `Failed to upsert ouo`);
    throw e;
  }
}

export async function getOuo(id: string) {
  if (!primaryDb || !id) return;
  const [row] = await primaryDb
    .select()
    .from(ouo)
    .where(eq(ouo.id, id))
    .limit(1);
  return row;
}
