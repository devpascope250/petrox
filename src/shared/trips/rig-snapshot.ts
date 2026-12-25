import type { Prisma } from "../../../prisma/generated/prisma/client.js";
import { NotFoundError } from "../../utils/errors.js";

/**
 * The rig and driver a trip or loading order was raised with, **copied** onto
 * the record rather than read through its driver–vehicle pairing.
 *
 * A pairing points at the live `Vehicle` and `Driver`, so correcting a plate,
 * a capacity, a driver's name or a transporter used to rewrite every trip
 * already on record — and the signed loading order printed afterwards said
 * something other than what was signed. The copy is taken when the record is
 * raised (and again only if it is moved to another pairing), so a later edit
 * changes new trips only.
 *
 * Readers keep receiving the usual nested `driverVehicle` / `dVehicle` shape:
 * `overlayRig` lays the copy over it, so no page has to learn a new field.
 * Rows from before the copy existed have `rigPlate` null and read live until
 * `pnpm trips:rig-snapshot --apply` fills them.
 *
 * The driver's **phone** is left live on purpose: it is how the driver is
 * reached now, not a fact about the trip.
 */
export const RIG_SNAPSHOT_SELECT = {
  rigPlate: true,
  rigTrailer: true,
  rigTruckNumber: true,
  rigModel: true,
  rigCapacity: true,
  rigDriverName: true,
  rigDriverLicence: true,
  rigDriverPassport: true,
  rigTransporterId: true,
  rigTransporterName: true,
} as const;

export type RigSnapshot = {
  rigPlate: string | null;
  rigTrailer: string | null;
  rigTruckNumber: string | null;
  rigModel: string | null;
  rigCapacity: Prisma.Decimal | null;
  rigDriverName: string | null;
  rigDriverLicence: string | null;
  rigDriverPassport: string | null;
  rigTransporterId: string | null;
  rigTransporterName: string | null;
};

type Db = Pick<Prisma.TransactionClient, "driverVehicles">;

/** The pairing's rig and driver as they are now — what a new record copies. */
export async function rigSnapshotOf(db: Db, driverVehicleId: string) {
  const pairing = await db.driverVehicles.findUnique({
    where: { id: driverVehicleId },
    select: {
      driver: { select: { names: true, lisence: true, passport: true } },
      vechile: {
        select: {
          platNumber: true, trailerNumber: true, truckNumber: true, model: true, tankCapacity: true,
          transport: { select: { id: true, name: true } },
        },
      },
    },
  });
  if (!pairing) throw new NotFoundError("Driver and vehicle");
  return rigSnapshotFrom(pairing);
}

export function rigSnapshotFrom(pairing: {
  driver: { names: string; lisence: string; passport: string };
  vechile: {
    platNumber: string; trailerNumber: string; truckNumber: string; model: string;
    tankCapacity: Prisma.Decimal;
    transport: { id: string; name: string };
  };
}) {
  return {
    rigPlate: pairing.vechile.platNumber,
    rigTrailer: pairing.vechile.trailerNumber,
    rigTruckNumber: pairing.vechile.truckNumber,
    rigModel: pairing.vechile.model,
    rigCapacity: pairing.vechile.tankCapacity,
    rigDriverName: pairing.driver.names,
    rigDriverLicence: pairing.driver.lisence,
    rigDriverPassport: pairing.driver.passport,
    rigTransporterId: pairing.vechile.transport.id,
    rigTransporterName: pairing.vechile.transport.name,
  };
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;

/** Writes `value` over `target[key]` only where the select already has the key, in its type. */
function put(target: Record<string, unknown>, key: string, value: unknown) {
  if (!(key in target) || value === null || value === undefined) return;
  target[key] = typeof target[key] === "number" ? Number(value) : value;
}

function layOver(pairing: Record<string, unknown>, rig: Partial<RigSnapshot>) {
  const vehicle = pairing.vechile;
  if (isPlainObject(vehicle)) {
    put(vehicle, "platNumber", rig.rigPlate);
    put(vehicle, "trailerNumber", rig.rigTrailer);
    put(vehicle, "truckNumber", rig.rigTruckNumber);
    put(vehicle, "model", rig.rigModel);
    put(vehicle, "tankCapacity", rig.rigCapacity);
    put(vehicle, "transporterId", rig.rigTransporterId);
    const transport = vehicle.transport;
    if (isPlainObject(transport)) {
      put(transport, "id", rig.rigTransporterId);
      put(transport, "name", rig.rigTransporterName);
    }
  }
  const driver = pairing.driver;
  if (isPlainObject(driver)) {
    put(driver, "names", rig.rigDriverName);
    put(driver, "lisence", rig.rigDriverLicence);
    put(driver, "passport", rig.rigDriverPassport);
    put(driver, "transporterId", rig.rigTransporterId);
  }
}

/**
 * Lays each record's copied rig over the live pairing nested in it, anywhere
 * in `value`, in place. A record is any object carrying a copied `rigPlate`
 * beside a `driverVehicle` / `dVehicle`; a parking row borrows its trip's
 * copy (`nomination.rigPlate`). Returns `value`.
 *
 * Run on every API response (see `app.ts`), and directly by the server-side
 * papers and emails that never pass through one.
 */
export function overlayRig<T>(value: T): T {
  const seen = new Set<object>();
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!isPlainObject(node) || seen.has(node)) return;
    seen.add(node);
    for (const child of Object.values(node)) walk(child);
    const source = typeof node.rigPlate === "string"
      ? node
      : isPlainObject(node.nomination) && typeof node.nomination.rigPlate === "string"
        ? node.nomination
        : null;
    if (!source) return;
    for (const key of ["driverVehicle", "dVehicle"]) {
      if (isPlainObject(node[key])) layOver(node[key] as Record<string, unknown>, source as Partial<RigSnapshot>);
    }
  };
  walk(value);
  return value;
}

/**
 * A trip or load carried by this transporter, **as copied** — falling back to
 * the truck's transporter today only for a row not yet copied. Spliced into a
 * `Nomination` or `LoadingOrder` where (the pairing is `pairingKey`).
 */
export function copiedTransporterWhere(transporterId: string, pairingKey: "driverVehicle" | "dVehicle" = "driverVehicle") {
  return {
    OR: [
      { rigTransporterId: transporterId },
      { rigTransporterId: null, [pairingKey]: { vechile: { transporterId } } },
    ],
  };
}

/**
 * Search conditions on the copied rig and driver, for a `Nomination` or
 * `LoadingOrder` (an array to splice into an `OR`, beside the live search, so
 * a trip is found by the plate it ran under as well as by the truck's plate today).
 * A written pair `RAB123F/TR-884` matches both halves at once, as `rigSearch` does.
 */
export function copiedRigSearch(term: string) {
  const trimmed = term.trim();
  const [plate, trailer] = trimmed.includes("/") ? trimmed.split("/", 2).map((part) => part.trim()) : [];
  if (plate && trailer) return [{ rigPlate: { contains: plate }, rigTrailer: { contains: trailer } }];
  return [
    { rigPlate: { contains: trimmed } },
    { rigTrailer: { contains: trimmed } },
    { rigTruckNumber: { contains: trimmed } },
    { rigDriverName: { contains: trimmed } },
  ];
}
