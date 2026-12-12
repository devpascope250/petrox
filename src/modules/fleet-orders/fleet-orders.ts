import { sortedBy } from "../../shared/pagination/sorting.js";
import { z } from "zod";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { pagedDatesQuerySchema, uuidSchema } from "../../shared/validation/index.js";
import { plateKey } from "../subsidies/subsidy-tracking.js";

/**
 * Fleet orders, as the old system's "client orders" (tbl_orders):
 *
 * - The client, in its own login, orders litres per truck on one of its cards
 *   (optionally one station, optionally a last day) and approves it.
 * - At the pump, a sale on that card for a plate with litres left is served
 *   against the plate's line; the station app is told what is left. Any number
 *   of fills, at any allowed station, until the line is served.
 * - A card is never refused for having no order: a plate with no open line is an
 *   ordinary card sale. Fills are card sales, invoiced like any other.
 * - Every line served → the order is fulfilled. Head office or the client may
 *   cancel; what was served stays served.
 */

type Tx = Prisma.TransactionClient;
type Db = PrismaClient | Tx;
const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const KIGALI = 2 * 3600_000;
const iso = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const kigaliToday = () => new Date(`${new Date(Date.now() + KIGALI).toISOString().slice(0, 10)}T00:00:00Z`);

/** Who is acting: a client's own users see and make only their client's orders. */
export interface FleetActor { userId: string; position?: string | null; clientId?: string | null; permissions: readonly string[] }
const ownClient = (actor: FleetActor) =>
  actor.position === "clientAdmin" || actor.position === "clientUser" ? actor.clientId ?? "none" : null;
const manages = (actor: FleetActor) => actor.permissions.includes("fleet.orders.manage");

export const FLEET_STATES = ["pending", "approved", "in_progress", "fulfilled", "cancelled", "expired"] as const;
export type FleetState = (typeof FLEET_STATES)[number];

/** What an order is now: approved with litres served is "in progress"; past its last day, "expired". */
export function fleetState(order: { status: string; validUntil: Date | null; lines: Array<{ served: Prisma.Decimal | number }> }, today = kigaliToday()): FleetState {
  if (order.status !== "approved") return order.status as FleetState;
  if (order.validUntil && order.validUntil < today) return "expired";
  return order.lines.some((l) => Number(l.served) > 0) ? "in_progress" : "approved";
}

export const fleetListSchema = pagedDatesQuerySchema.extend({
  clientId: uuidSchema.optional(),
  siteId: uuidSchema.optional(),
  state: z.enum(FLEET_STATES).optional(),
  search: z.string().trim().max(100).optional(),
});

const litres = z.coerce.number().positive("Litres must be more than 0").max(1_000_000);
export const fleetBodySchema = z.object({
  clientId: uuidSchema,
  cardId: z.coerce.bigint({ message: "Choose a card" }).positive(),
  siteId: uuidSchema.nullish(),
  validUntil: z.coerce.date().nullish(),
  note: z.string().trim().max(2000).nullish(),
  documentUrl: z.string().trim().max(512).nullish(),
  /** Approve it now (the old "make and approve" in one step). */
  approve: z.coerce.boolean().default(false),
  lines: z.array(z.object({
    plateNo: z.string().trim().min(2).max(50),
    quantity: litres.nullish(),
    isFullTank: z.coerce.boolean().default(false),
  })).min(1, "Add at least one truck").max(200),
}).superRefine((body, ctx) => {
  const seen = new Set<string>();
  body.lines.forEach((line, i) => {
    const key = plateKey(line.plateNo);
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["lines", i, "plateNo"], message: `${line.plateNo} is on this order twice` });
    seen.add(key);
    if (!line.isFullTank && !line.quantity) ctx.addIssue({ code: "custom", path: ["lines", i, "quantity"], message: "Litres, or full tank" });
  });
});
export const fleetCancelSchema = z.object({ reason: z.string().trim().min(3).max(500) });

const orderSelect = {
  id: true, orderNo: true, status: true, validUntil: true, note: true, documentUrl: true,
  approvedAt: true, cancelledAt: true, cancelReason: true, fulfilledAt: true, createdAt: true,
  client: { select: { id: true, name: true, clientCode: true } },
  card: { select: { id: true, cardNumber: true, serialNumber: true } },
  site: { select: { id: true, name: true } },
  creator: { select: { id: true, firstName: true, lastName: true } },
  approver: { select: { id: true, firstName: true, lastName: true } },
  canceller: { select: { id: true, firstName: true, lastName: true } },
  lines: { select: { id: true, plateNo: true, quantity: true, served: true, isFullTank: true, tankCapacity: true, status: true,
    firstServedAt: true, lastServedAt: true, _count: { select: { fills: true } } }, orderBy: { createdAt: "asc" } },
} satisfies Prisma.FleetOrderSelect;
type OrderRow = Prisma.FleetOrderGetPayload<{ select: typeof orderSelect }>;

const present = (o: OrderRow) => {
  const ordered = o.lines.reduce((t, l) => t.add(l.quantity), D(0));
  const served = o.lines.reduce((t, l) => t.add(l.served), D(0));
  return {
    ...o,
    card: { ...o.card, id: o.card.id.toString() },
    validUntil: iso(o.validUntil),
    state: fleetState(o),
    lines: o.lines.map(({ _count, ...l }) => ({
      ...l, quantity: Number(l.quantity), served: Number(l.served), tankCapacity: l.tankCapacity === null ? null : Number(l.tankCapacity),
      remaining: Math.max(Number(D(l.quantity).sub(l.served)), 0), fills: _count.fills,
    })),
    vehicles: { total: o.lines.length, done: o.lines.filter((l) => l.status === "served").length,
      partial: o.lines.filter((l) => l.status !== "served" && Number(l.served) > 0).length },
    ordered: Number(ordered), served: Number(served),
  };
};

/** The order number the old system used: ORD + the moment, ORD20261202-122256-718. */
function orderNumber(at = new Date()) {
  const k = new Date(at.getTime() + KIGALI);
  const p = (n: number, s = 2) => String(n).padStart(s, "0");
  return `ORD${k.getUTCFullYear()}${p(k.getUTCMonth() + 1)}${p(k.getUTCDate())}-${p(k.getUTCHours())}${p(k.getUTCMinutes())}${p(k.getUTCSeconds())}-${p(k.getUTCMilliseconds(), 3)}`;
}

export class FleetOrders {
  constructor(private db: PrismaClient) {}

  private scope(actor: FleetActor, clientId?: string | null): Prisma.FleetOrderWhereInput {
    const own = ownClient(actor);
    if (own && clientId && clientId !== own) throw forbidden("You can only see your own company's orders");
    return own ? { clientId: own } : clientId ? { clientId } : {};
  }

  async list(query: z.infer<typeof fleetListSchema>, actor: FleetActor) {
    const today = kigaliToday();
    const state: Prisma.FleetOrderWhereInput = !query.state ? {}
      : query.state === "approved" ? { status: "approved", lines: { none: { served: { gt: 0 } } }, OR: [{ validUntil: null }, { validUntil: { gte: today } }] }
      : query.state === "in_progress" ? { status: "approved", lines: { some: { served: { gt: 0 } } }, OR: [{ validUntil: null }, { validUntil: { gte: today } }] }
      : query.state === "expired" ? { status: "approved", validUntil: { lt: today } }
      : { status: query.state };
    const where: Prisma.FleetOrderWhereInput = {
      ...this.scope(actor, query.clientId), ...state,
      ...(query.siteId ? { siteId: query.siteId } : {}),
      // Kigali days: the day starts at 22:00 UTC the evening before.
      ...(query.startDate || query.endDate ? { createdAt: {
        ...(query.startDate ? { gte: new Date(Date.parse(`${iso(query.startDate)}T00:00:00Z`) - KIGALI) } : {}),
        ...(query.endDate ? { lt: new Date(Date.parse(`${iso(query.endDate)}T00:00:00Z`) + 86_400_000 - KIGALI) } : {}) } } : {}),
      ...(query.search ? { OR: [{ orderNo: { contains: query.search } }, { note: { contains: query.search } }, { lines: { some: { plateNo: { contains: plateKey(query.search) } } } }] } : {}),
    };
    const [rows, total] = await Promise.all([
      this.db.fleetOrder.findMany({ where, select: orderSelect, orderBy: sortedBy("FleetOrder", query, [{ createdAt: "desc" }]), ...paginationArgs(query) }),
      this.db.fleetOrder.count({ where }),
    ]);
    return paginatedData(rows.map(present), total, query);
  }

  async find(id: string, actor: FleetActor) {
    const row = await this.db.fleetOrder.findFirst({ where: { id, ...this.scope(actor) }, select: orderSelect });
    if (!row) throw new NotFoundError("Fleet order");
    const fills = await this.db.fleetOrderFill.findMany({
      where: { orderId: id },
      select: { id: true, lineId: true, quantity: true, balanceBefore: true, balanceAfter: true, servedAt: true, note: true,
        line: { select: { plateNo: true } },
        transaction: { select: { id: true, transactionCode: true, quantity: true, amount: true } },
        site: { select: { id: true, name: true } }, server: { select: { id: true, firstName: true, lastName: true } } },
      orderBy: { servedAt: "asc" },
    });
    return {
      ...present(row),
      fills: fills.map((f) => ({ ...f, plateNo: f.line.plateNo, line: undefined, quantity: Number(f.quantity), balanceBefore: Number(f.balanceBefore), balanceAfter: Number(f.balanceAfter),
        transaction: { ...f.transaction, quantity: Number(f.transaction.quantity), amount: Number(f.transaction.amount) } })),
    };
  }

  /** What the order form offers: the clients (a client's user: its own), their cards and cars, the stations. */
  async pickers(actor: FleetActor, clientId?: string) {
    const own = ownClient(actor);
    const wanted = own ?? clientId ?? null;
    const [clients, sites] = await Promise.all([
      this.db.client.findMany({ where: { status: true, ...(own ? { id: own } : {}) }, select: { id: true, name: true, clientCode: true }, orderBy: { name: "asc" } }),
      this.db.tblSite.findMany({ where: { status: "active" } as never, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    ]);
    if (!wanted) return { clients, sites, cards: [], cars: [] };
    const [copies, cars] = await Promise.all([
      this.db.cardCopy.findMany({ where: { clientId: wanted, status: true },
        select: { card: { select: { id: true, cardNumber: true, serialNumber: true, cardType: { select: { name: true } } } },
          copyCard: { select: { id: true, cardNumber: true, serialNumber: true } } } }),
      this.db.clientCar.findMany({ where: { clientId: wanted, status: "active" }, select: { id: true, plateNo: true, tancapacity: true, item: { select: { name: true } } }, orderBy: { plateNo: "asc" } }),
    ]);
    const cards = new Map<string, { id: string; cardNumber: string | null; serialNumber: string | null; type: string | null; copy: boolean }>();
    for (const c of copies) {
      const physical = c.copyCard ?? c.card;
      cards.set(physical.id.toString(), { id: physical.id.toString(), cardNumber: physical.cardNumber, serialNumber: physical.serialNumber, type: c.card.cardType?.name ?? null, copy: Boolean(c.copyCard) });
    }
    return { clients, sites, cards: [...cards.values()], cars: cars.map((c) => ({ ...c, tancapacity: Number(c.tancapacity) })) };
  }

  async create(body: z.infer<typeof fleetBodySchema>, actor: FleetActor) {
    const own = ownClient(actor);
    if (own && body.clientId !== own) throw forbidden("You can only order for your own company");
    if (body.validUntil && body.validUntil < kigaliToday()) throw new BusinessError("VALID_UNTIL_PAST", "The last day to serve it has already passed");
    const card = await this.db.cardCopy.findFirst({
      where: { clientId: body.clientId, status: true, OR: [{ cardCopyId: body.cardId }, { cardId: body.cardId, cardCopyId: null }] },
      select: { id: true },
    });
    if (!card) throw new BusinessError("CARD_NOT_CLIENTS", "That card is not one of this client's cards");
    if (body.siteId && !(await this.db.tblSite.findUnique({ where: { id: body.siteId }, select: { id: true } }))) throw new NotFoundError("Station");
    const cars = await this.db.clientCar.findMany({ where: { clientId: body.clientId, status: "active" }, select: { plateNo: true, tancapacity: true } });
    const carOf = new Map(cars.map((c) => [plateKey(c.plateNo), c]));
    const lines = body.lines.map((line) => {
      const car = carOf.get(plateKey(line.plateNo));
      if (!car) throw new BusinessError("PLATE_NOT_CLIENTS", `${line.plateNo} is not one of this client's vehicles`);
      const capacity = Number(car.tancapacity);
      if (line.isFullTank && !(capacity > 0)) throw new BusinessError("NO_TANK_CAPACITY", `${car.plateNo} has no tank capacity recorded: give its litres`);
      const quantity = line.isFullTank ? capacity : line.quantity!;
      return { plateNo: car.plateNo, quantity: D(quantity), isFullTank: line.isFullTank, tankCapacity: capacity > 0 ? D(capacity) : null };
    });
    const now = new Date();
    for (let attempt = 0; ; attempt++) {
      try {
        const row = await this.db.fleetOrder.create({
          data: {
            orderNo: orderNumber(new Date(now.getTime() + attempt)), clientId: body.clientId, cardId: body.cardId,
            siteId: body.siteId ?? null, validUntil: body.validUntil ?? null, note: body.note ?? null, documentUrl: body.documentUrl ?? null,
            createdBy: actor.userId, ...(body.approve ? { status: "approved", approvedBy: actor.userId, approvedAt: now } : {}),
            lines: { create: lines },
          },
          select: { id: true },
        });
        return this.find(row.id, actor);
      } catch (error) {
        // Only a clash on the order number (same millisecond) is retried.
        if (attempt < 5 && error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" && String(error.meta?.target ?? "").includes("orderNo")) continue;
        throw error;
      }
    }
  }

  async approve(id: string, actor: FleetActor) {
    const done = await this.db.fleetOrder.updateMany({ where: { id, status: "pending", ...this.scope(actor) }, data: { status: "approved", approvedBy: actor.userId, approvedAt: new Date() } });
    if (done.count !== 1) throw new BusinessError("NOT_PENDING", "Only an order waiting approval can be approved");
    return this.find(id, actor);
  }

  /** Closes it: lines not served are closed (part-served or cancelled); fills stay. */
  async cancel(id: string, reason: string, actor: FleetActor) {
    await this.db.$transaction(async (tx) => {
      const order = await tx.fleetOrder.findFirst({ where: { id, ...this.scope(actor) }, select: { status: true, createdBy: true } });
      if (!order) throw new NotFoundError("Fleet order");
      if (order.status === "fulfilled" || order.status === "cancelled") throw new BusinessError("ORDER_CLOSED", `This order is already ${order.status}`);
      if (!ownClient(actor) && !manages(actor) && order.createdBy !== actor.userId) throw forbidden("Only head office or the client may cancel this order");
      await tx.fleetOrder.update({ where: { id }, data: { status: "cancelled", cancelledBy: actor.userId, cancelledAt: new Date(), cancelReason: reason } });
      await tx.fleetOrderLine.updateMany({ where: { orderId: id, status: "waiting", served: { gt: 0 } }, data: { status: "partial" } });
      await tx.fleetOrderLine.updateMany({ where: { orderId: id, status: "waiting" }, data: { status: "cancelled" } });
    });
    return this.find(id, actor);
  }
}

/* ------------------------------------------------------------------------ */
/* At the pump                                                               */
/* ------------------------------------------------------------------------ */

/**
 * The open line a card sale for this plate is served against, if any: an
 * approved order on this physical card, for this station or any, still in
 * date, whose line for the plate has litres left. The oldest order first.
 */
export async function openFleetLine(db: Db, args: { cardId: bigint; plate: string | null | undefined; siteId: string }) {
  const plate = plateKey(args.plate);
  if (!plate) return null;
  const today = kigaliToday();
  const lines = await db.fleetOrderLine.findMany({
    where: {
      status: "waiting",
      order: { cardId: args.cardId, status: "approved", OR: [{ siteId: null }, { siteId: args.siteId }],
        AND: [{ OR: [{ validUntil: null }, { validUntil: { gte: today } }] }] },
    },
    select: { id: true, plateNo: true, quantity: true, served: true, order: { select: { orderNo: true, createdAt: true } } },
    orderBy: { order: { createdAt: "asc" } },
  });
  const line = lines.find((l) => plateKey(l.plateNo) === plate && D(l.quantity).gt(l.served));
  return line ? { id: line.id, orderNo: line.order.orderNo, plateNo: line.plateNo, remaining: Number(D(line.quantity).sub(line.served)) } : null;
}

/** How a sale's order line is shown to the station app. */
export const fleetLineSelect = { select: { id: true, plateNo: true, quantity: true, served: true, status: true, order: { select: { orderNo: true } } } } as const;
export function presentFleetLine(line: { id: string; plateNo: string; quantity: Prisma.Decimal; served: Prisma.Decimal; status: string; order: { orderNo: string } } | null) {
  return line ? { lineId: line.id, orderNo: line.order.orderNo, plateNo: line.plateNo, ordered: Number(line.quantity), served: Number(line.served),
    remaining: Math.max(Number(D(line.quantity).sub(line.served)), 0), status: line.status } : null;
}

/**
 * Records a confirmed sale as a fill on its line. The line takes what it has
 * left: litres beyond it stay an ordinary card sale (noted on the fill), and a
 * line closed meanwhile takes nothing — the sale itself is never refused here,
 * the fuel is already in the truck. The last line served fulfils the order.
 */
export async function fillFleetLine(tx: Tx, args: { lineId: string; transactionId: string; quantity: Prisma.Decimal; siteId: string; servedBy: string; at: Date }) {
  const line = await tx.fleetOrderLine.findUnique({
    where: { id: args.lineId },
    select: { id: true, orderId: true, quantity: true, status: true, order: { select: { status: true, validUntil: true } } },
  });
  if (!line || line.status !== "waiting" || line.order.status !== "approved") return null;
  if (line.order.validUntil && line.order.validUntil < kigaliToday()) return null;
  // Lock the line row: two pumps serving the same truck's line take turns.
  const [locked] = await tx.$queryRaw<Array<{ served: Prisma.Decimal }>>`SELECT served FROM FleetOrderLine WHERE id = ${line.id} FOR UPDATE`;
  const before = D(line.quantity).sub(locked!.served);
  if (before.lte(0)) return null;
  const taken = Prisma.Decimal.min(args.quantity, before);
  const after = before.sub(taken);
  await tx.fleetOrderLine.update({
    where: { id: line.id },
    data: { served: { increment: taken }, lastServedAt: args.at, ...(after.lte(0) ? { status: "served" } : {}),
      ...(locked!.served.lte(0) ? { firstServedAt: args.at } : {}) },
  });
  const fill = await tx.fleetOrderFill.create({
    data: { orderId: line.orderId, lineId: line.id, transactionId: args.transactionId, quantity: taken, balanceBefore: before, balanceAfter: after,
      siteId: args.siteId, servedBy: args.servedBy, servedAt: args.at,
      note: args.quantity.gt(taken) ? `${args.quantity.sub(taken).toFixed(2)} L beyond the order, sold on the card` : null },
    select: { id: true },
  });
  if (after.lte(0) && (await tx.fleetOrderLine.count({ where: { orderId: line.orderId, status: "waiting" } })) === 0) {
    await tx.fleetOrder.updateMany({ where: { id: line.orderId, status: "approved" }, data: { status: "fulfilled", fulfilledAt: args.at } });
  }
  return { fillId: fill.id, taken: Number(taken), remaining: Number(after) };
}
