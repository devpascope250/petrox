import { RIG_SNAPSHOT_SELECT, copiedTransporterWhere, overlayRig } from "../../shared/trips/rig-snapshot.js";
import { sortedBy, sortRowsBy } from "../../shared/pagination/sorting.js";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { receivedAsRecorded, sumReceivedMovements, toleranceFor } from "../../modules/central-stock/tolerance-rules.js";
import { receiptWindow } from "../../modules/central-stock/receipt-window.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { emailService } from "../../utils/emailService.js";
import type { ShareToleranceSchema, TransporterToleranceReportSchema } from "./transporter-tolerance.schema.js";

/** `3 Nov 2026`, as the statement dates a trip. */
const when = (value: Date) =>
  value.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/**
 * The calendar day of a moment, at midnight UTC.
 *
 * The period a statement covers is a pair of days, and the filter's end is the
 * last millisecond of the second one. Stored straight into a DATE column that
 * rounds `.999` up to the next second, "to 31 October" would be recorded as
 * "to 1 November" — so the day is taken before it is written.
 */
const asDay = (value: Date) => new Date(`${value.toISOString().slice(0, 10)}T00:00:00.000Z`);

/** A quantity as the statement prints one. */
const quantity = (value: number) =>
  value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const money = (value: Prisma.Decimal) => Number(value.toDecimalPlaces(2));

/** A trip, as the report reads one: the receipt, and everything behind it. */
const tripSelect = {
  id: true, receiptNumber: true, quantityAt20C: true, ambQuantity: true,
  lossQty: true, gainQty: true, toleranceRate: true, status: true, createdAt: true,
  /*
   * Only the `received` rows. A receipt with no tolerance snapshot is graded
   * on what arrived, never on `quantityAt20C`: that column is the running
   * balance, so a reconciliation would charge the whole load to the driver.
   */
  transactions: { where: { type: "received" as const }, select: { quantity: true, type: true } },
  item: { select: { id: true, name: true } },
  deport: { select: { id: true, name: true } },
  t1Validation: {
    select: {
      id: true, quantityAt20C: true, exportingCountry: true,
      nomination: {
        select: {
          id: true, destination: true, expectedLoadingDate: true,
          ...RIG_SNAPSHOT_SELECT, driverVehicle: {
            select: {
              driver: { select: { id: true, names: true } },
              vechile: {
                select: {
                  id: true, platNumber: true, truckNumber: true, trailerNumber: true,
                  transport: { select: { id: true, name: true } },
                },
              },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.CentralStockSelect;

type Trip = Prisma.CentralStockGetPayload<{ select: typeof tripSelect }>;

/**
 * A trip this report can actually speak about: one with its T1 attached.
 *
 * `CentralStock.t1ValidationId` is nullable, because a receipt bought from a
 * local supplier has no border paperwork — and no nominated truck, no driver
 * and no transporter behind it either. There is nobody for such a receipt's
 * litres to be attributed to, so this report excludes them in `where()` and
 * works in this narrowed type thereafter rather than reaching through a
 * relation that can be null.
 */
type ImportedTrip = Trip & { t1Validation: NonNullable<Trip["t1Validation"]> };

/** Keeps a local purchase out of a statement that is about transporters. */
const isImported = (trip: Trip): trip is ImportedTrip => trip.t1Validation !== null;

/**
 * What each transporter's trips lost or gained between the border and the
 * depot.
 *
 * A trip is one T1 validation received into central stock: the quantity the
 * T1 cleared against the quantity taken in, **both at 20 °C**, so temperature
 * is out of the comparison. The difference belongs to whoever carried it —
 * the receipt leads back through the T1 to the nomination, its truck and that
 * truck's transporter — which is what lets a loss be discussed with the firm
 * responsible rather than written off.
 *
 * Every figure is worked out by the same rule the receipt itself used, so the
 * report and the record can never disagree. `toleranceRate` on the receipt is
 * the allowance **as it stood that day**; a product's rate changed since does
 * not re-judge a trip already made.
 */
export class TransporterToleranceService {
  constructor(private db: PrismaClient) {}

  private where(query: TransporterToleranceReportSchema): Prisma.CentralStockWhereInput {
    // The transporter the trip ran for as copied when it was raised, not the
    // truck's transporter today; the truck itself is the pairing's, which an
    // edit never moves.
    const trip: Prisma.NominationWhereInput[] = [
      ...(query.transporterId ? [copiedTransporterWhere(query.transporterId)] : []),
      ...(query.vehicleId ? [{ driverVehicle: { vehicleId: query.vehicleId } }] : []),
    ];
    return {
      ...(query.itemId ? { itemId: query.itemId } : {}),
      ...(query.deportId ? { deportId: query.deportId } : {}),
      /*
       * Imported trips only.
       *
       * This report charges a transporter for what a load lost between the
       * border and the depot. A local purchase crossed no border, was carried
       * by nobody's nominated truck, and has no T1 quantity to be short
       * against — so it is not an unjudged trip, it is not a trip at all.
       * Without this it would be read through `t1Validation.nomination` and
       * crash the statement.
       */
      t1ValidationId: { not: null },
      // The day the load was discharged, not the day the receipt was typed —
      // see `receiptWindow`. A statement sent to a transporter has to cover
      // the trips they actually ran in those weeks.
      ...receiptWindow(query.startDate, query.endDate),
      ...(trip.length ? { t1Validation: { nomination: { AND: trip } } } : {}),
    };
  }

  /** One trip's figures, judged by the allowance it carried that day. */
  private present(trip: ImportedTrip) {
    // The trip's own copy of rig, driver and transporter — see rig-snapshot.ts.
    overlayRig(trip);
    const vehicle = trip.t1Validation.nomination.driverVehicle.vechile;
    const driver = trip.t1Validation.nomination.driverVehicle.driver;
    /*
     * What came off the truck, from the receipt's own snapshot rather than its
     * live `quantityAt20C` — that column is also the running balance, and a
     * reconciliation months later moves it. Without this, a depot discrepancy
     * found in March turns into a shortfall charged to whoever drove in
     * November. See `receivedAsRecorded`.
     */
    const received = receivedAsRecorded({
      t1Quantity: trip.t1Validation.quantityAt20C,
      lossQty: trip.lossQty,
      gainQty: trip.gainQty,
      receivedMovements: sumReceivedMovements(trip.transactions),
      quantityAt20C: trip.quantityAt20C,
    });
    const tolerance = toleranceFor({
      t1Quantity: trip.t1Validation.quantityAt20C,
      receivedQuantity: received,
      // The snapshot on the receipt, not the product's rate today.
      allowedRate: trip.toleranceRate,
    });
    return {
      id: trip.id,
      receiptNumber: trip.receiptNumber,
      receivedAt: trip.createdAt,
      status: trip.status,
      item: trip.item,
      deport: trip.deport,
      t1: {
        id: trip.t1Validation.id,
        exportingCountry: trip.t1Validation.exportingCountry,
        /** What the T1 cleared, at 20 °C. */
        quantityAt20C: money(trip.t1Validation.quantityAt20C),
      },
      nomination: {
        id: trip.t1Validation.nomination.id,
        destination: trip.t1Validation.nomination.destination,
        expectedLoadingDate: trip.t1Validation.nomination.expectedLoadingDate,
      },
      transporter: vehicle.transport,
      vehicle: { id: vehicle.id, platNumber: vehicle.platNumber,
        truckNumber: vehicle.truckNumber, trailerNumber: vehicle.trailerNumber },
      driver,
      /**
       * What was taken in, at 20 °C — and at ambient, for the paperwork.
       *
       * The as-recorded figure, so the quantity on the statement and the loss
       * beside it follow from each other. The depot's balance today is the
       * stock report's business, not this one's.
       */
      receivedAt20C: money(received),
      receivedAmbient: money(trip.ambQuantity),
      difference: money(tolerance.difference),
      lossQty: money(tolerance.lossQty),
      gainQty: money(tolerance.gainQty),
      rate: money(tolerance.rate),
      allowedRate: tolerance.allowedRate === null ? null : money(tolerance.allowedRate),
      allowedQuantity: tolerance.allowedQuantity === null ? null : money(tolerance.allowedQuantity),
      /** The short beyond the allowance: what the transporter is answerable for. */
      chargeableQty: tolerance.chargeableQty === null ? null : money(tolerance.chargeableQty),
      /** `null` when the product carried no allowance: unjudged, not passed. */
      withinTolerance: tolerance.withinTolerance,
    };
  }

  /**
   * The report: a line per transporter over everything the filters match, and
   * a page of the trips behind them.
   *
   * The totals are counted over every trip, not the page, so narrowing the
   * page never moves them. They are summed from each trip's own figures rather
   * than from the stored columns, which is why a receipt whose allowance was
   * never set still counts its litres while standing outside the judgement.
   */
  async report(query: TransporterToleranceReportSchema) {
    const where = this.where(query);
    // Every matching trip, for the totals; then the page, for the table. The
    // first is a thin read of figures, the second the full picture.
    const [all, page, total] = await Promise.all([
      this.db.centralStock.findMany({ where, select: tripSelect, orderBy: { createdAt: "desc" } }),
      this.db.centralStock.findMany({
        where, ...paginationArgs(query), orderBy: sortedBy("CentralStock", query, [{ createdAt: "desc" }]), select: tripSelect,
      }),
      this.db.centralStock.count({ where }),
    ]);

    // Narrowed as well as filtered: see `isImported`.
    const trips = all.filter(isImported).map((trip) => this.present(trip));
    const judged = query.overTolerance === undefined
      ? trips
      : trips.filter((trip) => (query.overTolerance ? trip.withinTolerance === false : trip.withinTolerance === true));

    type Line = {
      transporter: { id: string; name: string };
      trips: number; carried: number; received: number;
      lossQty: number; gainQty: number; difference: number;
      /** What is theirs: the shorts beyond the allowance, added up. */
      chargeableQty: number;
      overTolerance: number; unjudged: number;
      /** The net difference as a share of everything they carried. */
      rate: number;
    };
    const byTransporter = new Map<string, Line>();
    for (const trip of judged) {
      const line = byTransporter.get(trip.transporter.id) ?? {
        transporter: trip.transporter,
        trips: 0, carried: 0, received: 0, lossQty: 0, gainQty: 0, difference: 0,
        chargeableQty: 0, overTolerance: 0, unjudged: 0, rate: 0,
      };
      line.trips += 1;
      line.carried += trip.t1.quantityAt20C;
      line.received += trip.receivedAt20C;
      line.lossQty += trip.lossQty;
      line.gainQty += trip.gainQty;
      line.difference += trip.difference;
      line.chargeableQty += trip.chargeableQty ?? 0;
      if (trip.withinTolerance === false) line.overTolerance += 1;
      if (trip.withinTolerance === null) line.unjudged += 1;
      byTransporter.set(trip.transporter.id, line);
    }
    for (const line of byTransporter.values()) {
      line.carried = Number(line.carried.toFixed(2));
      line.received = Number(line.received.toFixed(2));
      line.lossQty = Number(line.lossQty.toFixed(2));
      line.gainQty = Number(line.gainQty.toFixed(2));
      line.difference = Number(line.difference.toFixed(2));
      line.chargeableQty = Number(line.chargeableQty.toFixed(2));
      line.rate = line.carried === 0 ? 0 : Number(((line.difference / line.carried) * 100).toFixed(2));
    }

    const totals = judged.reduce((sum, trip) => ({
      trips: sum.trips + 1,
      carried: sum.carried + trip.t1.quantityAt20C,
      received: sum.received + trip.receivedAt20C,
      lossQty: sum.lossQty + trip.lossQty,
      gainQty: sum.gainQty + trip.gainQty,
      difference: sum.difference + trip.difference,
      chargeableQty: sum.chargeableQty + (trip.chargeableQty ?? 0),
      overTolerance: sum.overTolerance + (trip.withinTolerance === false ? 1 : 0),
      unjudged: sum.unjudged + (trip.withinTolerance === null ? 1 : 0),
    }), { trips: 0, carried: 0, received: 0, lossQty: 0, gainQty: 0, difference: 0,
      chargeableQty: 0, overTolerance: 0, unjudged: 0 });

    // Judged in memory, so sorted here too when a column sort is asked.
    if (query.overTolerance !== undefined) sortRowsBy(judged, query);
    const shown = query.overTolerance === undefined
      ? page.filter(isImported).map((trip) => this.present(trip))
      : judged.slice((query.page - 1) * query.pageSize, query.page * query.pageSize);

    return {
      totals: {
        ...totals,
        carried: Number(totals.carried.toFixed(2)),
        received: Number(totals.received.toFixed(2)),
        lossQty: Number(totals.lossQty.toFixed(2)),
        gainQty: Number(totals.gainQty.toFixed(2)),
        difference: Number(totals.difference.toFixed(2)),
        chargeableQty: Number(totals.chargeableQty.toFixed(2)),
        rate: totals.carried === 0 ? 0 : Number(((totals.difference / totals.carried) * 100).toFixed(2)),
      },
      // Worst first: the transporter owing the most litres leads the report.
      byTransporter: [...byTransporter.values()].sort((a, b) => b.chargeableQty - a.chargeableQty || b.lossQty - a.lossQty),
      ...paginatedData(shown, query.overTolerance === undefined ? total : judged.length, query),
    };
  }

  /**
   * Sends a transporter what their loads came to over a period, and keeps a
   * record of having done so.
   *
   * The statement goes to the address **on the transporter**, never to one
   * named in the request: an address typed into a send box is how a statement
   * reaches the wrong firm. The totals are copied onto the record as they
   * stood when it went, so a receipt corrected afterwards cannot quietly
   * change what the transporter was told.
   */
  async share(input: ShareToleranceSchema, sentBy: string) {
    const transporter = await this.db.transporter.findUnique({
      where: { id: input.transporterId },
      select: { id: true, name: true, email: true, status: true },
    });
    if (!transporter) throw new NotFoundError("Transporter");
    if (!transporter.email) {
      throw new BusinessError("TRANSPORTER_HAS_NO_EMAIL",
        `${transporter.name} has no email address on record, so there is nowhere to send it.`
        + " Add one under Transporters first.");
    }

    // The same report, narrowed to this transporter and period: one reading of
    // the figures, so the statement cannot differ from the page it was sent from.
    const report = await this.report({
      transporterId: input.transporterId,
      startDate: input.startDate,
      endDate: input.endDate,
      page: 1,
      pageSize: 500,
    } as TransporterToleranceReportSchema);

    if (report.totals.trips === 0) {
      throw new BusinessError("NOTHING_TO_SHARE",
        `${transporter.name} has no trips received between those days, so there is nothing to send.`);
    }

    const period = `${when(input.startDate)} – ${when(input.endDate)}`;
    await emailService.sendToleranceStatementEmail(transporter.email, {
      transporterName: transporter.name,
      period,
      totals: {
        trips: report.totals.trips,
        carried: quantity(report.totals.carried),
        received: quantity(report.totals.received),
        lossQty: quantity(report.totals.lossQty),
        gainQty: quantity(report.totals.gainQty),
        chargeableQty: quantity(report.totals.chargeableQty),
      },
      trips: report.items.map((trip) => ({
        receivedAt: when(trip.receivedAt),
        vehicle: trip.vehicle.platNumber,
        item: trip.item.name,
        t1: quantity(trip.t1.quantityAt20C),
        received: quantity(trip.receivedAt20C),
        difference: trip.gainQty > 0 ? `+${quantity(trip.gainQty)}` : quantity(trip.lossQty),
        allowed: trip.allowedQuantity === null ? "—" : quantity(trip.allowedQuantity),
        chargeable: trip.chargeableQty === null ? "—" : quantity(trip.chargeableQty),
        short: trip.lossQty > 0,
      })),
      message: input.message ?? null,
    });

    // Written only once the mail has gone: a record of a statement nobody
    // received would be worse than no record at all.
    const record = await this.db.toleranceReportShare.create({
      data: {
        transporterId: transporter.id,
        sentTo: transporter.email,
        startDate: asDay(input.startDate),
        endDate: asDay(input.endDate),
        trips: report.totals.trips,
        carriedQty: report.totals.carried,
        lossQty: report.totals.lossQty,
        gainQty: report.totals.gainQty,
        chargeableQty: report.totals.chargeableQty,
        sentBy,
      },
      select: shareSelect,
    });
    return presentShare(record);
  }

  /** What has been sent to a transporter, newest first. */
  async shares(transporterId?: string) {
    const rows = await this.db.toleranceReportShare.findMany({
      where: transporterId ? { transporterId } : undefined,
      orderBy: { createdAt: "desc" },
      take: 100,
      select: shareSelect,
    });
    return rows.map(presentShare);
  }
}

const shareSelect = {
  id: true, sentTo: true, startDate: true, endDate: true, trips: true,
  carriedQty: true, lossQty: true, gainQty: true, chargeableQty: true, createdAt: true,
  transporter: { select: { id: true, name: true } },
  user: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.ToleranceReportShareSelect;

/** A share as the screens read one: the days as days, the figures as numbers. */
function presentShare(row: Prisma.ToleranceReportShareGetPayload<{ select: typeof shareSelect }>) {
  return {
    ...row,
    startDate: row.startDate.toISOString().slice(0, 10),
    endDate: row.endDate.toISOString().slice(0, 10),
    carriedQty: Number(row.carriedQty),
    lossQty: Number(row.lossQty),
    gainQty: Number(row.gainQty),
    chargeableQty: Number(row.chargeableQty),
  };
}
