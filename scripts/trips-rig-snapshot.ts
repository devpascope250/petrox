/**
 * Fills the copied rig and driver (`rig*` columns, see
 * src/shared/trips/rig-snapshot.ts) on nominations and loading orders raised
 * before the copy existed. Takes each pairing's vehicle, driver and
 * transporter **as they are now** — what a row said before any earlier edit
 * cannot be recovered. Only rows with no copy are touched, so it is safe to
 * run again and never overwrites a trip copied when it was raised.
 *
 *   pnpm trips:rig-snapshot           counts what would be filled
 *   pnpm trips:rig-snapshot --apply   fills them
 */
import "dotenv/config";
import { PrismaClient } from "../prisma/generated/prisma/client.js";

const apply = process.argv.includes("--apply");
const db = new PrismaClient();
const fill = (table: string) => `
  UPDATE \`${table}\` t
  JOIN \`DriverVehicles\` dv ON dv.id = t.driverVehicleId
  JOIN \`Vehicle\` v ON v.id = dv.vehicleId
  JOIN \`Driver\` d ON d.id = dv.driverId
  JOIN \`Transporter\` tr ON tr.id = v.transporterId
  SET t.rigPlate = v.platNumber, t.rigTrailer = v.trailerNumber, t.rigTruckNumber = v.truckNumber,
      t.rigModel = v.model, t.rigCapacity = v.tankCapacity,
      t.rigDriverName = d.names, t.rigDriverLicence = d.lisence, t.rigDriverPassport = d.passport,
      t.rigTransporterId = tr.id, t.rigTransporterName = tr.name
  WHERE t.rigPlate IS NULL`;
try {
  for (const table of ["Nomination", "LoadingOrder"]) {
    const [row] = await db.$queryRawUnsafe<Array<{ total: bigint; missing: bigint; orphan: bigint; split: bigint }>>(`
      SELECT COUNT(*) AS total,
             SUM(t.rigPlate IS NULL) AS missing,
             SUM(t.rigPlate IS NULL AND v.id IS NULL) AS orphan,
             SUM(t.rigPlate IS NULL AND d.transporterId <> v.transporterId) AS split
      FROM \`${table}\` t
      LEFT JOIN \`DriverVehicles\` dv ON dv.id = t.driverVehicleId
      LEFT JOIN \`Vehicle\` v ON v.id = dv.vehicleId
      LEFT JOIN \`Driver\` d ON d.id = dv.driverId`);
    const total = Number(row?.total ?? 0), missing = Number(row?.missing ?? 0);
    console.log(`${table}: ${total} row(s), ${missing} without a copy`
      + (Number(row?.orphan ?? 0) ? `, ${row?.orphan} whose truck is missing (left as is)` : "")
      + (Number(row?.split ?? 0) ? `, ${row?.split} whose driver now works for another transporter than the truck (the truck's is copied)` : ""));
    if (apply && missing > 0) console.log(`  filled ${await db.$executeRawUnsafe(fill(table))}`);
  }
  if (!apply) console.log("Nothing changed; --apply fills them.");
} finally {
  await db.$disconnect();
}
