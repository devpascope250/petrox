/**
 * Moves carried-over sale pictures from the old address to the picture store:
 *   https://mis.ikwim.com/api/images/<file>  →  https://upload.ikwim.com/images/<file>
 * Both serve the same folder on the cPanel host, so only the link changes,
 * never a file. Only GeneralTransaction's display and plate pictures hold
 * these links (the legacy migration writes nowhere else).
 *
 *   pnpm legacy:picture-links           counts what would change
 *   pnpm legacy:picture-links --apply   rewrites it (safe to run again)
 */
import "dotenv/config";
import { PrismaClient } from "../prisma/generated/prisma/client.js";

const OLD = "https://mis.ikwim.com/api/images/";
const NEW = "https://upload.ikwim.com/images/";
const COLUMNS = ["displayPictureUrl", "platePictureUrl"] as const;
const apply = process.argv.includes("--apply");

const db = new PrismaClient();
try {
  for (const column of COLUMNS) {
    const [row] = await db.$queryRawUnsafe<Array<{ n: bigint }>>(
      `SELECT COUNT(*) AS n FROM \`GeneralTransaction\` WHERE \`${column}\` LIKE ?`, `${OLD}%`);
    const count = Number(row?.n ?? 0);
    if (!apply) {
      console.log(`${column}: ${count} link(s) would move to ${NEW}`);
      continue;
    }
    const changed = await db.$executeRawUnsafe(
      `UPDATE \`GeneralTransaction\` SET \`${column}\` = CONCAT(?, SUBSTRING(\`${column}\`, ?)) WHERE \`${column}\` LIKE ?`,
      NEW, OLD.length + 1, `${OLD}%`);
    console.log(`${column}: ${changed} link(s) moved to ${NEW}`);
  }
  if (!apply) console.log("Nothing changed. Run again with --apply to rewrite.");
} finally {
  await db.$disconnect();
}
