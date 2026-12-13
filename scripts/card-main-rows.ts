/**
 * The old system wrote a main card's own assignment as a copy of itself
 * (copy card = main card). Here a main card's own row names no copy card, so
 * those rows are cleared, and the Cards screen shows them as the main card
 * with its PIN and status, not as "Copy 1" of itself. Sales, top-ups and cars
 * point at the row's id, which does not change.
 *
 *   pnpm cards:main-rows           counts what would change
 *   pnpm cards:main-rows --apply   clears them (safe to run again)
 */
import "dotenv/config";
import { PrismaClient } from "../prisma/generated/prisma/client.js";

const apply = process.argv.includes("--apply");
const db = new PrismaClient();
try {
  const [row] = await db.$queryRawUnsafe<Array<{ n: bigint }>>(
    "SELECT COUNT(*) AS n FROM `CardCopy` WHERE `cardCopyId` = `cardId`");
  const count = Number(row?.n ?? 0);
  if (!apply) {
    console.log(`${count} main-card row(s) name themselves as their copy; --apply clears them`);
  } else {
    const changed = await db.$executeRawUnsafe("UPDATE `CardCopy` SET `cardCopyId` = NULL WHERE `cardCopyId` = `cardId`");
    console.log(`${changed} main-card row(s) cleared`);
  }
} finally {
  await db.$disconnect();
}
