import { handleError } from "../../utils/error.js";
import { db } from "../drizzle.js";
import { EMkvdramaInsert, mkvdrama } from "../schema/mkvdrama.js";
import { buildExcludedSet, dbLogger, dedupeByKey } from "./helpers.js";

export async function upsertMkvdrama(mkvdramas: EMkvdramaInsert[]) {
  if (!db || mkvdramas.length === 0) return;
  const deduped = dedupeByKey(mkvdramas, (m) => m.ouoId ?? m.id);
  try {
    await db
      .insert(mkvdrama)
      .values(deduped)
      .onConflictDoUpdate({
        target: mkvdrama.ouoId,
        set: buildExcludedSet({
          providerContentId: mkvdrama.providerContentId,
          quality: mkvdrama.quality,
          ttl: mkvdrama.ttl,
        }),
      });
    dbLogger.debug(`Upserted mkvdrama ${deduped[0]?.providerContentId}`);
  } catch (e) {
    handleError(e, dbLogger, `Failed to upsert mkvdrama`);
  }
}

export async function getMkvdrama(providerContentId: string) {
  if (!db || !providerContentId) return [];
  return db.query.mkvdrama.findMany({
    where: {
      providerContentId,
    },
    with: {
      ouo: true,
    },
  });
}
