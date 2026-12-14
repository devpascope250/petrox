/**
 * Subsidy vehicles and subsidy transactions: which cars may earn a subsidy,
 * which POS sales they made, and putting a subsidy on a sale that should have
 * had one but has none.
 *
 * The rules are the ones the POS applies when a sale is confirmed
 * (`subsidy-rules.ts`), worked out here for many sales at once:
 *   - the **client** is flagged `subsidyAllowed`;
 *   - the **car** is the client's own, active, flagged `subsidyAllowed`, and
 *     takes **the product sold**;
 *   - the car is found by the card used at the pump (an assignment still in
 *     force), otherwise by the plate the attendant recorded;
 *   - a subsidy is **in force** for the product on the day of the sale, at that
 *     site or at every site — the site's own one first.
 *
 * Applying only ever fills a sale that has **no** subsidy yet: one already
 * recorded is a snapshot and is never rewritten.
 */
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { fromDate } from "../shifts/shift-scope.js";

type Db = PrismaClient | Prisma.TransactionClient;

const money = (value: number | string | Prisma.Decimal) => new Prisma.Decimal(value).toDecimalPlaces(2);
/** Plates compared by letters and digits only, as the POS does. */
export const plateKey = (plate: string | null | undefined) => (plate ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

export type EligibleCar = { id: string; plateNo: string; clientId: string; itemId: string };

/** Every car that may earn a subsidy today, ready to be found by card or by client + product + plate. */
export async function eligibleCars(db: Db, clientIds?: string[]) {
  const cars = await db.clientCar.findMany({
    where: {
      subsidyAllowed: true, status: "active", client: { subsidyAllowed: true },
      ...(clientIds ? { clientId: { in: clientIds } } : {}),
    },
    select: {
      id: true, plateNo: true, clientId: true, itemId: true,
      clientCarCardAssignments: { where: { status: "active", unassignedAt: null }, select: { cardCopyId: true, assignedAt: true } },
    },
  });
  const byCard = new Map<string, { car: EligibleCar; at: Date }>();
  const byPlate = new Map<string, EligibleCar>();
  for (const { clientCarCardAssignments, ...car } of cars) {
    byPlate.set(`${car.clientId}|${car.itemId}|${plateKey(car.plateNo)}`, car);
    for (const a of clientCarCardAssignments) {
      const key = String(a.cardCopyId);
      // The latest assignment of a card wins, as `subsidisedCar` orders it.
      if (!byCard.has(key) || byCard.get(key)!.at < a.assignedAt) byCard.set(key, { car, at: a.assignedAt });
    }
  }
  /** The car a sale was for, if it may earn a subsidy on that product. */
  return (sale: { clientId: string | null; itemId: string; cardCopyId: bigint | null; platNumber: string | null }): EligibleCar | null => {
    if (!sale.clientId) return null;
    if (sale.cardCopyId !== null) {
      const hit = byCard.get(String(sale.cardCopyId))?.car;
      if (hit && hit.clientId === sale.clientId && hit.itemId === sale.itemId) return hit;
    }
    if (sale.platNumber) return byPlate.get(`${sale.clientId}|${sale.itemId}|${plateKey(sale.platNumber)}`) ?? null;
    return null;
  };
}

/** The subsidy in force for a product, site and moment — `subsidyInForce`, for many sales at once. */
export async function subsidyRates(db: Db, itemIds: string[]) {
  const all = await db.subsidy.findMany({
    where: { itemId: { in: itemIds }, status: "active" },
    select: { id: true, itemId: true, siteId: true, rate: true, from: true, to: true, createdAt: true },
    orderBy: { createdAt: "desc" },
  });
  return (itemId: string, siteId: string, at: Date) => {
    const day = fromDate(at);
    const live = all.filter((s) => s.itemId === itemId && fromDate(s.from) <= day && fromDate(s.to) >= day && (s.siteId === siteId || s.siteId === null));
    const chosen = live.find((s) => s.siteId === siteId) ?? live.find((s) => s.siteId === null) ?? null;
    return chosen && chosen.rate.greaterThan(0) ? chosen : null;
  };
}

export type SubsidyState = "applied" | "pending" | "noRate";

export type TrackingFilter = {
  startDate?: Date; endDate?: Date; siteId?: string; clientId?: string; itemId?: string; search?: string;
};

const candidateSelect = {
  id: true, clientId: true, itemId: true, siteId: true, cardCopyId: true, platNumber: true,
  quantity: true, amount: true, subsidyId: true, subsidyRate: true, subsidyAmount: true, createdAt: true, confirmedAt: true, ebmSlipNo: true,
} satisfies Prisma.GeneralTransactionSelect;
type Candidate = Prisma.GeneralTransactionGetPayload<{ select: typeof candidateSelect }>;

export type Classified = Candidate & {
  state: SubsidyState;
  car: EligibleCar | null;
  /** For a pending sale: what applying would record. */
  proposed: { subsidyId: string; rate: Prisma.Decimal; amount: Prisma.Decimal } | null;
};

/**
 * Every confirmed POS sale in the filter that has a subsidy, or was made by a
 * car allowed one: `applied` (it has one), `pending` (it should, and a rate
 * was in force that day) or `noRate` (an allowed car, but no subsidy was in
 * force for that product then). Sales by cars that are not allowed are left out.
 */
export async function classifySales(db: Db, filter: TrackingFilter): Promise<Classified[]> {
  const allowedClients = (await db.client.findMany({ where: { subsidyAllowed: true }, select: { id: true } })).map((c) => c.id);
  const search = filter.search?.trim();
  const sales = await db.generalTransaction.findMany({
    where: {
      status: "confirmed",
      ...(filter.startDate || filter.endDate ? { createdAt: { gte: filter.startDate, lte: filter.endDate } } : {}),
      ...(filter.siteId ? { siteId: filter.siteId } : {}),
      ...(filter.clientId ? { clientId: filter.clientId } : {}),
      ...(filter.itemId ? { itemId: filter.itemId } : {}),
      ...(search ? { OR: [{ platNumber: { contains: search } }, { transactionCode: { contains: search } }, { ebmSlipNo: { contains: search } }] } : {}),
      AND: [{ OR: [{ subsidyId: { not: null } }, { subsidyAmount: { gt: 0 } }, { clientId: { in: allowedClients } }] }],
    },
    select: candidateSelect,
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
  const carOf = await eligibleCars(db, allowedClients);
  const rateOf = await subsidyRates(db, [...new Set(sales.map((s) => s.itemId))]);

  const out: Classified[] = [];
  for (const sale of sales) {
    const car = carOf(sale);
    if (sale.subsidyId || sale.subsidyAmount.greaterThan(0)) { out.push({ ...sale, state: "applied", car, proposed: null }); continue; }
    if (!car) continue;
    const rate = rateOf(sale.itemId, sale.siteId, sale.confirmedAt ?? sale.createdAt);
    out.push(rate
      ? { ...sale, state: "pending", car, proposed: { subsidyId: rate.id, rate: rate.rate, amount: money(sale.quantity.times(rate.rate)) } }
      : { ...sale, state: "noRate", car, proposed: null });
  }
  return out;
}

/** Totals for the top of the table: everything the filter matches, not one page. */
export function summarise(rows: Classified[]) {
  const sum = (list: Classified[], pick: (r: Classified) => Prisma.Decimal) => Number(list.reduce((s, r) => s.plus(pick(r)), new Prisma.Decimal(0)));
  const of = (state?: SubsidyState) => {
    const list = state ? rows.filter((r) => r.state === state) : rows;
    return { count: list.length, quantity: sum(list, (r) => r.quantity), amount: sum(list, (r) => r.amount) };
  };
  const applied = rows.filter((r) => r.state === "applied");
  const pending = rows.filter((r) => r.state === "pending");
  return {
    all: { ...of(), vehicles: new Set(rows.map((r) => r.car?.id ?? `plate:${plateKey(r.platNumber)}`)).size },
    applied: { ...of("applied"), subsidy: sum(applied, (r) => r.subsidyAmount) },
    pending: { ...of("pending"), subsidy: sum(pending, (r) => r.proposed!.amount) },
    noRate: of("noRate"),
  };
}

/**
 * Puts the subsidy on pending sales. Each sale is written only while it still
 * has none, so two people applying at once cannot record it twice.
 */
export async function applySubsidies(db: PrismaClient, rows: Classified[]) {
  const pending = rows.filter((r) => r.state === "pending" && r.proposed);
  let applied = 0;
  let total = new Prisma.Decimal(0);
  for (let i = 0; i < pending.length; i += 200) {
    const chunk = pending.slice(i, i + 200);
    const results = await db.$transaction(chunk.map((r) => db.generalTransaction.updateMany({
      where: { id: r.id, status: "confirmed", subsidyId: null, subsidyAmount: 0 },
      data: { subsidyId: r.proposed!.subsidyId, subsidyRate: money(r.proposed!.rate), subsidyAmount: r.proposed!.amount },
    })));
    results.forEach((res, k) => {
      if (res.count) { applied++; total = total.plus(chunk[k].proposed!.amount); }
    });
  }
  return { applied, skipped: pending.length - applied, subsidy: Number(total) };
}
