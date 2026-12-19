import { handleError } from "../../utils/error.js";
import { primaryDb } from "../drizzle.js";
import { EMkvdramaInsert, mkvdrama } from "../schema/mkvdrama.js";
import {
  buildExcludedSet,
  chunkArray,
  dbLogger,
  dedupeByKey,
} from "./helpers.js";

const BATCH_SIZE = 500;

export async function upsertMkvdrama(mkvdramas: EMkvdramaInsert[]) {
  if (!primaryDb || mkvdramas.length === 0) return;
  const valid = mkvdramas.filter((m) => Boolean(m.ouoId));
  if (valid.length === 0) return;
  const deduped = dedupeByKey(valid, (m) => m.ouoId);

  try {
    for (const batch of chunkArray(deduped, BATCH_SIZE)) {
      await primaryDb
        .insert(mkvdrama)
        .values(batch)
        .onConflictDoUpdate({
          target: mkvdrama.ouoId,
          set: buildExcludedSet({
            providerContentId: mkvdrama.providerContentId,
            quality: mkvdrama.quality,
            ttl: mkvdrama.ttl,
          }),
        });
    }
    dbLogger.debug(`Upserted mkvdrama ${deduped[0]?.providerContentId}`);
  } catch (e) {
    handleError(e, dbLogger, `Failed to upsert mkvdrama`);
    throw e;
  }
}

export async function getMkvdrama(providerContentId: string) {
  if (!primaryDb || !providerContentId) return [];
  return primaryDb.query.mkvdrama.findMany({
    where: {
      providerContentId,
    },
    with: {
      ouo: true,
    },
  });
}
