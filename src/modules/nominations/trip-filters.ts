import { copiedTransporterWhere } from "../../shared/trips/rig-snapshot.js";
import { z } from "zod";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { uuidSchema } from "../../shared/validation/primitives.js";

/**
 * The filters Nominations and T1 Validation share: what a trip loads (product,
 * vessel, depot), who carries it (transporter, truck, driver) and where it goes.
 * One definition, so both pages narrow the same way.
 */
export const tripFilterSchema = z.object({
  itemId: uuidSchema.optional(),
  /** The vessel (cargo) the trip loads from. */
  cargoId: z.string().trim().min(1).max(64).optional(),
  depotId: uuidSchema.optional(),
  transporterId: uuidSchema.optional(),
  vehicleId: uuidSchema.optional(),
  driverId: uuidSchema.optional(),
  /** Exact destination, as the list of destinations in use offers it. */
  destination: z.string().trim().max(120).transform((v) => v || undefined).optional(),
  /** Which date the window is on: when it was entered, or the loading day. */
  dateBy: z.enum(["created", "loading"]).optional(),
});
export type TripFilter = z.infer<typeof tripFilterSchema>;

/** The trip-level conditions, as a list to AND together. */
export function tripWhere(f: TripFilter): Prisma.NominationWhereInput[] {
  const and: Prisma.NominationWhereInput[] = [];
  const batch: Prisma.StockWhereInput = {
    ...(f.itemId && { itemId: f.itemId }),
    ...(f.cargoId && { cargoId: f.cargoId }),
    ...(f.depotId && { deportId: f.depotId }),
  };
  // One `some`, so product, vessel and depot must hold on the same batch.
  if (Object.keys(batch).length) and.push({ nominationVessels: { some: { stock: batch } } });
  // The transporter the trip ran for, as copied when it was raised.
  if (f.transporterId) and.push(copiedTransporterWhere(f.transporterId));
  if (f.vehicleId) and.push({ driverVehicle: { vehicleId: f.vehicleId } });
  if (f.driverId) and.push({ driverVehicle: { driverId: f.driverId } });
  if (f.destination) and.push({ destination: f.destination });
  return and;
}

/** The choices for those filters, taken from trips on record (not every row in the catalogues). */
export async function tripFilterOptions(db: PrismaClient) {
  const [items, cargos, depots, transporters, vehicles, drivers, destinations] = await Promise.all([
    db.item.findMany({ where: { stock: { some: { nominationVessels: { some: {} } } } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    db.cargo.findMany({ where: { stocks: { some: { nominationVessels: { some: {} } } } }, select: { id: true, vesselName: true, blRef: true }, orderBy: { createdAt: "desc" } }),
    db.deport.findMany({ where: { stocks: { some: { nominationVessels: { some: {} } } } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    // Transporters trips ran for as copied, plus those behind trips not yet copied.
    db.transporter.findMany({ where: { OR: [
      { id: { in: (await db.nomination.findMany({ where: { rigTransporterId: { not: null } }, distinct: ["rigTransporterId"], select: { rigTransporterId: true } })).map((n) => n.rigTransporterId!) } },
      { vehicles: { some: { drivers: { some: { nominations: { some: { rigTransporterId: null } } } } } } },
    ] }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    db.vehicle.findMany({ where: { drivers: { some: { nominations: { some: {} } } } }, select: { id: true, platNumber: true, trailerNumber: true }, orderBy: { platNumber: "asc" } }),
    db.driver.findMany({ where: { vehicles: { some: { nominations: { some: {} } } } }, select: { id: true, names: true }, orderBy: { names: "asc" } }),
    db.nomination.findMany({ distinct: ["destination"], select: { destination: true }, orderBy: { destination: "asc" } }),
  ]);
  return {
    items,
    vessels: cargos.map((c) => ({ id: c.id, name: [c.vesselName, c.blRef].filter(Boolean).join(" · ") })),
    depots,
    transporters,
    vehicles: vehicles.map((v) => ({ id: v.id, name: [v.platNumber, v.trailerNumber].filter(Boolean).join("/") })),
    drivers: drivers.map((d) => ({ id: d.id, name: d.names })),
    destinations: destinations.map((d) => d.destination).filter(Boolean),
  };
}
