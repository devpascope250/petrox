import { tripWhere } from "./trip-filters.js";
import { backdatedAt, stamped } from "../../shared/dates/backdate.js";
import { sortedBy } from "../../shared/pagination/sorting.js";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { RIG_SNAPSHOT_SELECT, copiedRigSearch, rigSnapshotOf } from "../../shared/trips/rig-snapshot.js";
import { paginationArgs } from "../../shared/pagination/index.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { furthestStage, recordStage } from "./nomination-stage.js";
import { t1HeadroomOf, type BatchCeiling } from "../stock/stock-taken.js";
import { CreateNominationsSchema, NominationListQuerySchema, NominationVesselSchema } from "./nominations.schema.js";
import { rigSearch } from "../../shared/search/index.js";

type Tx = Prisma.TransactionClient;

/** Driver and vehicle, shaped the same way on every nomination response. */
const driverVehicleSelect = {
  select: {
    driver: {
      select: { names: true, phone: true, passport: true, lisence: true },
    },
    vechile: {
      select: {
        id: true,
        model: true,
        platNumber: true,
        tankCapacity: true,
        trailerNumber: true,
        truckNumber: true,
        createdAt: true,
      },
    },
  },
} as const;

/**
 * The vessels a nomination loads from. Each one names its stock receipt, so a
 * caller can see the cargo and item behind every part of the nomination.
 */
const vesselsSelect = {
  orderBy: { createdAt: "asc" },
  select: {
    id: true,
    stockId: true,
    ambQuantity: true,
    stock: {
      select: {
        id: true,
        quantity: true,
        receivedDate: true,
        status: true,
        cargo: true,
        // The unit comes with the item, so a caller can label quantities
        // without a second lookup against the units list.
        item: {
          select: {
            id: true,
            name: true,
            descriptions: true,
            parentId: true,
            baseUnitId: true,
            status: true,
            baseUnit: { select: { id: true, name: true, code: true } },
          },
        },
        deport: { select: { id: true, name: true, location: true, type: true } },
      },
    },
  },
} as const;

const nominationSelect = {
  id: true,
  ambQuantity: true,
  destination: true,
  expectedLoadingDate: true,
  driverVehicleId: true,
  createdAt: true,
  updatedAt: true,
  nominationVessels: vesselsSelect,
  // Laid over `driverVehicle` on the way out — see rig-snapshot.ts.
  ...RIG_SNAPSHOT_SELECT,
  driverVehicle: driverVehicleSelect,
  // Whether customs validation has been raised. A PFI invoices the cargo, not
  // the trip, so there is no PFI count here any more.
  _count: { select: { t1Validations: true } },
  /*
   * The figure the trip actually took, once customs measured it. This is what
   * draws its batch down — a nomination's own quantity is only a plan — so a
   * client showing what a batch has left, or working out how much an edit may
   * still draw, needs the numbers rather than just the count. **Several are
   * possible** — a load cleared on more than one declaration — so what the
   * trip took is their sum.
   */
  t1Validations: {
    orderBy: { createdAt: "asc" as const },
    select: { id: true, quantityAt20C: true, sdReference: true },
  },
  /**
   * Where its vehicle is standing, if anywhere. One row at most, since only
   * one parking per vehicle is active — enough for a list to say where a truck
   * is without a second request, and for a picker to name what it is moving.
   */
  vehicleLocations: {
    where: { status: "active" as const },
    orderBy: { createdAt: "desc" as const },
    take: 1,
    select: {
      id: true,
      arrivedAt: true,
      createdAt: true,
      parking: { select: { id: true, name: true, location: true } },
    },
  },
  // The furthest stage reached, so a list can show progress without fetching
  // every nomination's timeline.
  timeLine: {
    orderBy: { timeLineStatus: { level: "desc" } },
    take: 1,
    select: {
      createdAt: true,
      timeLineStatus: { select: { status: true, level: true } },
    },
  },
} satisfies Prisma.NominationSelect;

/**
 * The detail view adds what the drawer shows beyond a list row: the customs
 * validation raised against the nomination. The list stays lean, since it
 * renders a table.
 */
const nominationDetailSelect = {
  ...nominationSelect,
  t1Validations: {
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      exportingCountry: true,
      quantityAt20C: true,
      supportingDocUrl: true,
      createdAt: true,
      extraValidations: {
        orderBy: { createdAt: "asc" },
        select: { id: true, customOffice: true, status: true, createdAt: true },
      },
    },
  },
} satisfies Prisma.NominationSelect;

export class NominationRepository {
  constructor(private db: PrismaClient) {}

  /** The nomination's quantity is always the total of its vessels. */
  private totalQuantity(vessels: NominationVesselSchema[]) {
    return vessels.reduce((total, vessel) => total + Number(vessel.ambQuantity), 0);
  }

  /** One page of the nominations in the window, with the total behind it. */
  async list(query: NominationListQuerySchema & { startDate: Date; endDate: Date }) {
    const { startDate, endDate, stage } = query;
    const term = query.search?.trim();
    const window = { gte: startDate, lte: endDate };
    const where: Prisma.NominationWhereInput = {
      // Product, vessel, depot, transporter, truck, driver, destination; T1 raised or not.
      ...(query.hasT1 === "yes" ? { t1Validations: { some: {} } } : query.hasT1 === "no" ? { t1Validations: { none: {} } } : {}),
      /*
       * `AND`, not loose keys: the item filter and the search both narrow
       * `nominationVessels`, and two of those in one object would leave only
       * the last standing.
       */
      ...(term
        ? {
            AND: [...tripWhere(query), {
              OR: [
                { destination: { contains: term } },
                { driverVehicle: { driver: { names: { contains: term } } } },
                // Plate, trailer, body number — and `RAB123F/TR-884` as the
                // one rig it names, which is how a loading list writes it.
                ...rigSearch(term, (vechile) => ({ driverVehicle: { vechile } })),
                // …and as the trip ran, under the copy taken when it was raised.
                ...copiedRigSearch(term),
                // The ship it came in on, through the batch it loads from.
                { nominationVessels: { some: { stock: { cargo: { vesselName: { contains: term } } } } } },
                { nominationVessels: { some: { stock: { cargo: { blRef: { contains: term } } } } } },
              ],
            }],
          }
        : { AND: tripWhere(query) }),
      // The trips whose furthest stage is this one: they have reached it and
      // nothing above it has been recorded.
      ...(stage
        ? {
            timeLine: { some: { timeLineStatus: { status: stage } } },
            NOT: {
              timeLine: {
                some: {
                  timeLineStatus: {
                    level: {
                      gt: (await this.db.nominationTimeLineStatus.findFirstOrThrow({
                        where: { status: stage },
                        select: { level: true },
                      })).level,
                    },
                  },
                },
              },
            },
          }
        : {}),
      // The window is on the day entered, or on the expected loading day.
      ...(query.dateBy === "loading" ? { expectedLoadingDate: window } : { createdAt: window }),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.nomination.findMany({
        where,
        ...paginationArgs(query),
        orderBy: sortedBy("Nomination", query, [{ createdAt: "desc" }]),
        select: nominationSelect,
      }),
      this.db.nomination.count({ where }),
    ]);
    return [await this.withT1Headroom(rows), total] as const;
  }

  /**
   * Hangs `t1Headroom` on each row: the most a **new** T1 on that trip may say,
   * in litres at 20 °C.
   *
   * `0` means its shipments are fully cleared and no further T1 can be raised,
   * so a list can stop offering one rather than let somebody fill a form in and
   * be refused at the end of it. The figure comes from the same arithmetic as
   * the refusal (`t1Ceilings`), so the page and the API cannot disagree.
   *
   * `null` where there is nothing to state — a trip with no vessel lines.
   *
   * One extra query for the whole page, not one per row.
   */
  private async withT1Headroom<T extends { id: string }>(rows: T[]) {
    const headroom = rows.length === 0
      ? new Map()
      : await t1HeadroomOf(this.db, rows.map((row) => row.id));
    return rows.map((row) => {
      const found = headroom.get(row.id);
      return {
        ...row,
        t1Headroom: (found?.headroom ?? null) as number | null,
        /*
         * Per shipment: what it holds, what has been cleared off it, and what
         * is **left in the vessel**. A T1 naming a shipment is drawn off that
         * one alone, so `remaining` is what such a T1 is measured against —
         * together with the truck's own total below, and the lower of the two
         * wins.
         */
        t1Batches: (found?.batches ?? []).map((batch: BatchCeiling) => ({
          stockId: batch.stockId,
          cargoId: batch.cargoId,
          vessel: batch.vessel,
          itemName: batch.itemName,
          quantity: batch.quantity,
          cleared: batch.taken,
          /** Litres left in the vessel. Shrinks as T1s are cleared off it. */
          remaining: batch.headroom,
          /** Ambient this trip planned off it; `0` for an unplanned top-up. */
          planned: batch.planned,
        })),
      };
    });
  }

  /**
   * Marks the trip as having left — the stage between a released T1 and the
   * stock arriving. Set by hand, because only the yard knows when the truck
   * actually rolled; the T1 being confirmed says the paperwork cleared, not
   * that anything moved.
   *
   * Refused unless the trip is at `t1Confirmed`: before that nothing has been
   * released, and afterwards it is either already in transit or already
   * received. The vehicle's parkings are recorded against this stage and do
   * not end it — a vehicle still carrying its load is in transit whether it is
   * standing in a parking or driving between two.
   */
  async markInTransit(id: string, userId: string) {
    return this.db.$transaction(async (tx) => {
      if (!(await tx.nomination.findUnique({ where: { id }, select: { id: true } }))) {
        throw new NotFoundError("Nomination");
      }
      const stage = await furthestStage(tx, id);
      if (stage?.status !== "t1Confirmed") {
        throw new BusinessError(
          "NOT_READY_FOR_TRANSIT",
          stage
            ? stage.status === "inTransit"
              ? "This nomination is already in transit"
              : stage.status === "stockReceived"
                ? "This nomination's stock has already been received"
                : `This nomination is at "${stage.status}". Its T1 must be confirmed before it can leave.`
            : "This nomination has no progress recorded yet",
        );
      }
      await recordStage(tx, id, "inTransit", userId);
      return tx.nomination.findUniqueOrThrow({ where: { id }, select: nominationDetailSelect });
    });
  }

  /**
   * Every vessel's batch must be one that can still be loaded.
   *
   * It is **not** held to what the batch has left. A truck loads what its tank
   * holds, and a cargo routinely has fewer litres on it than that — the rest of
   * the load comes off another cargo, or the figure is simply the prediction it
   * always was. A nomination is a plan: the litres move when the **T1** is
   * recorded, and the T1 is what the batch is held to
   * (`assertT1WithinCargo`). Refusing a plan for exceeding a batch would stop
   * work that the yard does every day, and would protect nothing, because the
   * plan takes nothing. So two nominations may both be raised against the same
   * litres, and the batch is only truly drawn down as their T1s come in.
   *
   * What is still checked is the batch's **status**: a cargo that was sent
   * back, cancelled or closed is not there to load at all, whatever its figure
   * says.
   */
  private async assertStockLoadable(tx: Tx, vessels: NominationVesselSchema[]) {
    const stocks = await tx.stock.findMany({
      where: { id: { in: vessels.map((vessel) => vessel.stockId) } },
      select: {
        id: true,
        status: true,
        item: { select: { name: true } },
      },
    });
    const byId = new Map(stocks.map((stock) => [stock.id, stock]));

    for (const vessel of vessels) {
      const stock = byId.get(vessel.stockId);
      if (!stock) throw new NotFoundError("Stock not found");
      /*
       * A batch whose cargo was sent back to the supplier, or cancelled, is not
       * there to load — its litres are on record but they are not coming.
       */
      if (stock.status === "returned" || stock.status === "cancelled") {
        throw new BusinessError(
          "STOCK_WITHDRAWN",
          `This ${stock.item.name} batch ${stock.status === "returned" ? "has been sent back to the supplier" : "was cancelled"}, so it cannot be nominated.`,
        );
      }
      // Retired by hand once its trips were done — what is left on it is the
      // 20 °C residue, not loadable fuel. See `StockStatus.closed`.
      if (stock.status === "closed") {
        throw new BusinessError(
          "STOCK_CLOSED",
          `This ${stock.item.name} batch has been closed, so it cannot be nominated. `
          + "Reopen it if it really still has fuel on it.",
        );
      }
    }
  }

  /**
   * A truck cannot carry more than its tank holds. What is already nominated on
   * it and not yet delivered — no `stockReceived` on its timeline — plus what is
   * being added must fit inside `tankCapacity`.
   *
   * `exclude` names a nomination whose current quantity is being replaced, so
   * re-saving it does not count its own load twice.
   */
  private async assertTruckCapacity(
    tx: Tx,
    driverVehicleId: string,
    adding: number,
    exclude?: string,
  ) {
    const assignment = await tx.driverVehicles.findUnique({
      where: { id: driverVehicleId },
      select: {
        vechile: { select: { platNumber: true, tankCapacity: true } },
        nominations: {
          where: {
            ...(exclude && { id: { not: exclude } }),
            timeLine: { none: { timeLineStatus: { status: "stockReceived" } } },
          },
          select: { ambQuantity: true },
        },
      },
    });
    if (!assignment) throw new NotFoundError("Driver and vehicle assignment not found");

    const capacity = new Prisma.Decimal(assignment.vechile.tankCapacity);
    const onTruck = assignment.nominations.reduce(
      (total, row) => total.plus(row.ambQuantity),
      new Prisma.Decimal(0),
    );
    if (onTruck.plus(adding).greaterThan(capacity)) {
      const free = Prisma.Decimal.max(0, capacity.minus(onTruck));
      throw new BusinessError(
        "TANK_CAPACITY_EXCEEDED",
        `Truck ${assignment.vechile.platNumber} holds ${capacity.toString()}. ` +
          `${onTruck.toString()} is already nominated on it, so only ${free.toString()} more fits — ` +
          `${new Prisma.Decimal(adding).toString()} was requested.`,
        422,
        { tankCapacity: capacity.toNumber(), alreadyNominated: onTruck.toNumber(), available: free.toNumber() },
      );
    }
  }

  /**
   * A nomination carries one product. Its vessels may come from different
   * cargos, but they must all hold the same item — a truck is loaded with one
   * thing, and everything downstream (T1, receipt, tolerance) is per item.
   *
   * `existing` names a nomination whose current vessels count too, for when
   * stock is being added to one that already exists.
   */
  private async assertSingleItem(
    tx: Tx,
    vessels: NominationVesselSchema[],
    existing?: string,
  ) {
    const stocks = await tx.stock.findMany({
      where: { id: { in: vessels.map((vessel) => vessel.stockId) } },
      select: { id: true, itemId: true, item: { select: { name: true } } },
    });
    const items = new Map(stocks.map((stock) => [stock.itemId, stock.item.name]));

    if (existing) {
      const onNomination = await tx.nominationVessel.findMany({
        where: { nominationId: existing },
        select: { stock: { select: { itemId: true, item: { select: { name: true } } } } },
      });
      for (const vessel of onNomination) {
        items.set(vessel.stock.itemId, vessel.stock.item.name);
      }
    }

    if (items.size > 1) {
      throw new BusinessError(
        "400",
        `A nomination can only carry one product, but this one mixes ${Array.from(items.values()).join(" and ")}`,
      );
    }
  }

  async create(data: CreateNominationsSchema) {
    return await this.db.$transaction(async (tx) => {
      await this.assertSingleItem(tx, data.vessels);
      await this.assertStockLoadable(tx, data.vessels);
      await this.assertTruckCapacity(tx, data.driverVehicleId, this.totalQuantity(data.vessels));
      const at = backdatedAt(data.createdAt);
      const nomination = await tx.nomination.create({
        data: {
          ...stamped(at),
          destination: data.destination,
          // Held on the nomination as the total of its vessels.
          ambQuantity: this.totalQuantity(data.vessels),
          expectedLoadingDate: data.expectedLoadingedDate,
          driverVehicleId: data.driverVehicleId,
          // The rig and driver as they are now, kept with the trip.
          ...(await rigSnapshotOf(tx, data.driverVehicleId)),
          nominationVessels: {
            create: data.vessels.map((vessel) => ({
              stockId: vessel.stockId,
              ambQuantity: vessel.ambQuantity,
              ...stamped(at),
            })),
          },
        },
        select: nominationSelect,
      });

      // Raised, then loading: a trip with stock on it is being loaded, which
      // is what level 2 says. Both are recorded, so the history shows it was
      // raised before it was loaded rather than starting half way up.
      await recordStage(tx, nomination.id, "awaiting", data.createdBy, at);
      if (data.vessels.length > 0) {
        await recordStage(tx, nomination.id, "underLoading", data.createdBy, at);
      }
      return nomination;
    }, { isolationLevel: "Serializable" });
  }

  async update(id: string, data: CreateNominationsSchema) {
    const existing = await this.find(id);
    if (!existing) throw new NotFoundError();
    return await this.db.$transaction(async (tx) => {
      // Copied again only when the trip moves to another truck or driver; the
      // same pairing keeps the rig it was raised with.
      const rig = existing.driverVehicleId === data.driverVehicleId && existing.rigPlate !== null
        ? {}
        : await rigSnapshotOf(tx, data.driverVehicleId);
      await this.assertSingleItem(tx, data.vessels);
      await this.assertStockLoadable(tx, data.vessels);
      // Its own current load is being replaced, so it is left out of the total.
      await this.assertTruckCapacity(tx, data.driverVehicleId, this.totalQuantity(data.vessels), id);
      // The vessel list is replaced wholesale: what the client sends is what
      // the nomination ends up loading from.
      await tx.nominationVessel.deleteMany({ where: { nominationId: id } });
      return await tx.nomination.update({
        where: { id: id },
        data: {
          destination: data.destination,
          ambQuantity: this.totalQuantity(data.vessels),
          expectedLoadingDate: data.expectedLoadingedDate,
          driverVehicleId: data.driverVehicleId,
          ...rig,
          nominationVessels: {
            create: data.vessels.map((vessel) => ({
              stockId: vessel.stockId,
              ambQuantity: vessel.ambQuantity,
            })),
          },
        },
        select: nominationSelect,
      });
    }, { isolationLevel: "Serializable" });
  }

  /**
   * Loads more stock onto a nomination that already exists: each vessel is a
   * new row, and the nomination's own quantity grows by their total. Nothing
   * already on the nomination is touched.
   *
   * This used to be refused once the nomination carried a PFI. A PFI now
   * invoices the cargo rather than the trip, so a nomination carries none and
   * there is nothing here to fix its load.
   */
  async addVessels(id: string, vessels: NominationVesselSchema[]) {
    return await this.db.$transaction(
      async (tx) => await this.addVesselsWithin(tx, id, vessels),
      { isolationLevel: "Serializable" },
    );
  }

  /**
   * The body of `addVessels`, inside a transaction somebody else opened.
   *
   * Raising a T1 against a shipment the trip has not nominated adds the line
   * for it, and that has to be one movement with the T1 itself: a line added
   * and then a T1 that failed would leave fuel nominated off a batch for a trip
   * that was never cleared for it. See `T1ValidationRepository.create`.
   *
   * The caller owns the isolation level. `addVessels` uses `Serializable`,
   * since the capacity checks here are read-then-write.
   */
  async addVesselsWithin(tx: Tx, id: string, vessels: NominationVesselSchema[]) {
    const nomination = await tx.nomination.findUnique({
      where: { id },
      select: { id: true, driverVehicleId: true },
    });
    if (!nomination) throw new NotFoundError("Nomination not found");
    // What the nomination already carries counts here: added stock must be
    // the same product.
    await this.assertSingleItem(tx, vessels, id);
    // A pure addition, so everything already nominated — including this
    // nomination's own vessels — counts against what the stock has left.
    await this.assertStockLoadable(tx, vessels);
    // An addition: what the nomination already carries stays on the truck.
    await this.assertTruckCapacity(tx, nomination.driverVehicleId, this.totalQuantity(vessels));
    await tx.nominationVessel.createMany({
      data: vessels.map((vessel) => ({
        nominationId: id,
        stockId: vessel.stockId,
        ambQuantity: vessel.ambQuantity,
      })),
    });
    // Stock going onto the truck is loading. Skipped once the trip is past
    // that stage, so adding stock to one already released cannot drag its
    // history back down the ladder.
    await recordStage(tx, id, "underLoading");
    return await tx.nomination.update({
      where: { id },
      data: { ambQuantity: { increment: this.totalQuantity(vessels) } },
      select: nominationSelect,
    });
  }

  async find(id: string) {
    const row = await this.db.nomination.findUnique({
      where: { id }, select: nominationDetailSelect });
    if (!row) return row;
    // The drawer raises T1s too, so it needs the same headroom the list has.
    return (await this.withT1Headroom([row]))[0]!;
  }

  async findByTimeLine(nominationId: string) {
    const timeLine = await this.db.nominationTimeLine.findMany(
      {
        where: {nominationId},
      select: {
        user: {
          select: {
            firstName: true,
            lastName: true,
          }
        },
        timeLineStatus: {
          select:{
            id: true,
            level: true,
            status: true,
            descriptions: true
          },

        },
        createdAt: true,
      },
      orderBy: {
        timeLineStatus: {
          level: "asc"
        }
      }
      }
    );

    return timeLine.map((entry) => {
      const descriptions = entry.timeLineStatus.descriptions
        .split(",")
        .map((description) => description.trim())
        .filter(Boolean);

      return {
        id: entry.timeLineStatus.id,
        status: entry.timeLineStatus.status,
        level: entry.timeLineStatus.level,
        descriptions,
        createdAt: entry.createdAt,
        createdBy: entry.user
          ? `${entry.user.firstName} ${entry.user.lastName}`.trim()
          : null
      }
    });
  }

}
