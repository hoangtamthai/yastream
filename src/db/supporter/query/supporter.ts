import { eq } from "drizzle-orm";
import { supporterDb } from "../../drizzle.js";
import { supporter } from "../schema/supporter.js";

export async function getSupporter(email: string) {
  const normalizedEmail = email.trim().toLowerCase();
  if (!supporterDb || !normalizedEmail) return;
  const [row] = await supporterDb
    .select({
      email: supporter.email,
      provider: supporter.provider,
      tierName: supporter.tierName,
      status: supporter.status,
      currentPeriodStart: supporter.currentPeriodStart,
      currentPeriodEnd: supporter.currentPeriodEnd,
      cancelAtPeriodEnd: supporter.cancelAtPeriodEnd,
      createdAt: supporter.createdAt,
      updatedAt: supporter.updatedAt,
    })
    .from(supporter)
    .where(eq(supporter.email, normalizedEmail))
    .limit(1);
  return row;
}
