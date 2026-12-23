import { z } from "zod";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { isSiteBound, seesEverySite, type AuthUser } from "../../shared/auth/context-user.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { pagedDatesQuerySchema, uuidSchema } from "../../shared/validation/index.js";
import { currentPeriod, nextDocumentNumber } from "../../shared/numbering/document-number.js";
import { D, assignedTo, day, itemRef, presentItem, unitRef, userName } from "./lubbay-shared.js";
import { levelOf, putOn, takeUnit, type Place } from "./lubbay-place-stock.js";

/**
 * Adjustment IN/OUT (LubBayAdjustment) and the movements of one stock line.
 *
 * An adjustment adds stock by hand (IN) or takes it off (OUT) at central or a
 * LubBay site, for a reason — found, damaged, expired, a correction. Only
 * `lubbay.stock.adjust` may, and a site-bound user only at their own site.
 * It moves stock at once and is never edited: a mistake is put right by an
 * adjustment the other way. IN goes onto a batch of its own, at the cost per
 * pack given (else the pack's last cost), so the valuation stays right; OUT
 * comes off the batches soonest expiry first, and never more than is there.
 */

const KIGALI = 2 * 3600_000;
const round = (n: number) => Math.round(n * 100) / 100;
const dayOnly = z.iso.date("Use a date like 2027-06-30").transform((d) => new Date(`${d}T00:00:00.000Z`));

export const adjustmentBodySchema = z.object({
  /** Empty: central stock. */
  siteId: uuidSchema.nullable().optional().transform((v) => v ?? null),
  itemUnitId: uuidSchema,
  direction: z.enum(["in", "out"]),
  quantity: z.coerce.number("Enter the quantity").positive("Must be more than zero").max(1e9),
  /** IN: cost per pack. */
  unitCost: z.coerce.number().min(0).max(1e12).nullable().optional().transform((v) => v ?? null),
  expirationDate: dayOnly.nullable().optional().transform((v) => v ?? null),
  lotNumber: z.string().trim().max(191).nullable().optional().transform((v) => v || null),
  reason: z.string().trim().min(3, "Say why the stock is adjusted").max(2000),
});
export const adjustmentListSchema = pagedDatesQuerySchema.extend({
  siteId: z.string().trim().max(64).optional().transform((v) => v || undefined),
  direction: z.enum(["in", "out"]).optional(),
  search: z.string().trim().max(100).optional().transform((v) => v || undefined),
});
export const movementsQuerySchema = z.object({
  itemUnitId: uuidSchema,
  siteId: uuidSchema.optional(),
  startDate: z.coerce.date(),
  endDate: z.coerce.date(),
}).refine((v) => v.startDate <= v.endDate, { message: "The first day must come before the last", path: ["endDate"] });

/** What each ledger kind is called in a movement list. */
const KIND_LABEL: Record<string, string> = {
  receipt: "Received (P.O)", transferOut: "Transferred out", transferIn: "Transfer received", transferShort: "Transfer short (not arrived)",
  transferReturn: "Transfer cancelled, back", sale: "Sold", saleReturn: "Sale cancelled, back", countAdjust: "Stock count adjustment",
  packOpenOut: "Pack opened", packOpenIn: "From an opened pack", returnOut: "Returned to central", returnIn: "Return received",
  returnShort: "Return short (not arrived)", adjustIn: "Adjustment IN", adjustOut: "Adjustment OUT",
};
/** Recorded, but moving no balance. */
const NOTES = new Set(["transferShort", "returnShort"]);

const adjustmentSelect = {
  id: true, adjustmentNo: true, direction: true, quantity: true, factor: true, baseQuantity: true, unitCost: true, expirationDate: true, lotNumber: true,
  reason: true, createdAt: true, site: { select: { id: true, name: true } }, item: itemRef, itemUnit: unitRef, creator: userName,
} satisfies Prisma.LubBayAdjustmentSelect;
const present = ({ quantity, baseQuantity, unitCost, expirationDate, item, ...row }: Prisma.LubBayAdjustmentGetPayload<{ select: typeof adjustmentSelect }>) => ({
  ...row, item: presentItem(item), quantity: Number(quantity), baseQuantity: Number(baseQuantity), unitCost: unitCost === null ? null : Number(unitCost),
  value: unitCost === null ? null : round(Number(unitCost) * Number(quantity)), expirationDate: day(expirationDate),
});

export class LubBayAdjustments {
  constructor(private db: PrismaClient) {}

  /** The place an actor may see or adjust: their own site when site-bound. */
  private async placeFor(actor: AuthUser, siteId: string | null | undefined, write: boolean): Promise<Place & { name: string }> {
    if (isSiteBound(actor)) {
      if (!actor.siteId) throw new NotFoundError("Your site");
      if (siteId && siteId !== actor.siteId) throw forbidden("You can only work with your own site's stock");
      siteId = actor.siteId;
    }
    if (!siteId) return { siteId: null, name: "Central stock" };
    const site = await this.db.tblSite.findUnique({ where: { id: siteId }, select: { id: true, name: true } });
    if (!site) throw new NotFoundError("Site");
    if (write && !isSiteBound(actor) && !seesEverySite(actor) && !(await assignedTo(this.db, actor, siteId))) {
      throw forbidden(`Only head office or someone assigned to ${site.name} can adjust its stock`);
    }
    return { siteId: site.id, name: site.name };
  }

  async create(body: z.infer<typeof adjustmentBodySchema>, actor: AuthUser) {
    const place = await this.placeFor(actor, body.siteId, true);
    const unit = await this.db.itemUnit.findUnique({
      where: { id: body.itemUnitId },
      select: { id: true, itemId: true, factorialValue: true, unit: { select: { code: true } }, item: { select: { name: true, isService: true, baseUnit: { select: { code: true } } } } },
    });
    if (!unit) throw new NotFoundError("Item unit");
    if (unit.item.isService) throw new BusinessError("LUBBAY_ADJUST_SERVICE", "A service holds no stock");
    // Since 2026-12-23 quantities and prices are recorded as typed (litres, pieces, kg); the pack (12X1L) is only a label: no factor.
    const factor = 1;
    const base = D(body.quantity).mul(factor).toDecimalPlaces(2);
    if (base.lte(0)) throw new BusinessError("LUBBAY_ADJUST_ZERO", "The quantity is too small");
    if (body.direction === "out" && (body.unitCost !== null || body.expirationDate || body.lotNumber)) {
      throw new BusinessError("LUBBAY_ADJUST_OUT_COST", "Cost, expiry and lot are for an adjustment IN: an OUT comes off the batches as they are");
    }

    const id = await this.db.$transaction(async (tx) => {
      const adjustmentNo = await nextDocumentNumber(tx, { name: "lubbay-adjustment", period: currentPeriod(), prefix: "ADJ" });
      const move = { ...levelOf(place), itemId: unit.itemId, createdBy: actor.userId };
      if (body.direction === "in") {
        // The cost per pack given, else the pack's last known cost (per base unit on the batch).
        let perBase = body.unitCost === null ? null : D(body.unitCost).div(factor);
        if (perBase === null) {
          const last = await tx.lubBayBatch.findFirst({ where: { itemUnitId: unit.id, unitCost: { not: null } }, orderBy: { createdAt: "desc" }, select: { unitCost: true } });
          perBase = last?.unitCost ?? null;
        }
        const made = await tx.lubBayAdjustment.create({
          data: {
            adjustmentNo, siteId: place.siteId, itemId: unit.itemId, itemUnitId: unit.id, direction: "in", quantity: D(body.quantity).toDecimalPlaces(6), factor, baseQuantity: base,
            unitCost: perBase === null ? null : perBase.mul(factor).toDecimalPlaces(2), expirationDate: body.expirationDate, lotNumber: body.lotNumber,
            reason: body.reason, createdBy: actor.userId,
          },
          select: { id: true },
        });
        // A batch of its own. Not bought, so nothing was received (as a count's surplus); the stock is put on it below.
        const batch = await tx.lubBayBatch.create({
          data: {
            origin: "adjustment", itemId: unit.itemId, itemUnitId: unit.id, reference: adjustmentNo, lotNumber: body.lotNumber,
            expirationDate: body.expirationDate, unitCost: perBase, received: 0, onHand: 0,
          },
          select: { id: true, itemId: true },
        });
        await putOn(tx, place, batch, base);
        await tx.lubBayStockMove.create({ data: { ...move, batchId: batch.id, kind: "adjustIn", quantity: base, adjustmentId: made.id } });
        return made.id;
      }
      const { picks, left } = await takeUnit(tx, place, unit.id, base);
      if (left.gt(0)) {
        const held = base.sub(left);
        throw new BusinessError("LUBBAY_ADJUST_SHORT", `${place.name} holds only ${round(Number(held))} ${unit.item.baseUnit?.code ?? "L"} of ${unit.item.name} (${unit.unit.code}): take off no more than that`);
      }
      const costs = await tx.lubBayBatch.findMany({ where: { id: { in: picks.map((p) => p.batchId) } }, select: { id: true, unitCost: true } });
      const costOf = new Map(costs.map((c) => [c.id, c.unitCost]));
      const known = picks.every((p) => costOf.get(p.batchId) != null);
      const worth = picks.reduce((t, p) => t.add(p.quantity.mul(costOf.get(p.batchId) ?? 0)), D(0));
      const made = await tx.lubBayAdjustment.create({
        data: {
          adjustmentNo, siteId: place.siteId, itemId: unit.itemId, itemUnitId: unit.id, direction: "out", quantity: D(body.quantity).toDecimalPlaces(6), factor, baseQuantity: base,
          unitCost: known ? worth.div(body.quantity).toDecimalPlaces(2) : null, reason: body.reason, createdBy: actor.userId,
        },
        select: { id: true },
      });
      for (const pick of picks) {
        await tx.lubBayStockMove.create({ data: { ...move, batchId: pick.batchId, kind: "adjustOut", quantity: pick.quantity.negated(), adjustmentId: made.id } });
      }
      return made.id;
    });
    return this.find(id, actor);
  }

  async find(id: string, actor: AuthUser) {
    const row = await this.db.lubBayAdjustment.findUnique({ where: { id }, select: adjustmentSelect });
    if (!row || (isSiteBound(actor) && row.site?.id !== actor.siteId)) throw new NotFoundError("Adjustment");
    return present(row);
  }

  async list(query: z.infer<typeof adjustmentListSchema>, actor: AuthUser) {
    const siteFilter = isSiteBound(actor) ? { siteId: actor.siteId ?? "none" }
      : query.siteId === "central" ? { siteId: null } : query.siteId ? { siteId: query.siteId } : {};
    const where: Prisma.LubBayAdjustmentWhereInput = {
      ...siteFilter,
      ...(query.direction ? { direction: query.direction } : {}),
      ...(query.startDate || query.endDate ? { createdAt: { ...(query.startDate && { gte: query.startDate }), ...(query.endDate && { lte: query.endDate }) } } : {}),
      ...(query.search ? { OR: [{ adjustmentNo: { contains: query.search } }, { item: { is: { name: { contains: query.search } } } }, { reason: { contains: query.search } }] } : {}),
    };
    const [rows, total] = await Promise.all([
      this.db.lubBayAdjustment.findMany({ ...paginationArgs(query), where, select: adjustmentSelect, orderBy: [{ createdAt: "desc" }, { id: "asc" }] }),
      this.db.lubBayAdjustment.count({ where }),
    ]);
    return paginatedData(rows.map(present), total, query);
  }

  /**
   * One stock line (a pack at a place) over a period: the opening, every
   * movement with its document and the balance after it, the closing — in
   * packs, as the Stock status page shows. Dated when entered, as Stock status is.
   */
  async movements(query: z.infer<typeof movementsQuerySchema>, actor: AuthUser) {
    const place = await this.placeFor(actor, query.siteId, false);
    const unit = await this.db.itemUnit.findUnique({ where: { id: query.itemUnitId }, select: { id: true, factorialValue: true, unit: { select: { code: true } }, item: { select: { name: true, baseUnit: { select: { code: true } } } } } });
    if (!unit) throw new NotFoundError("Item unit");
    // Since 2026-12-23 quantities and prices are recorded as typed (litres, pieces, kg); the pack (12X1L) is only a label: no factor.
    const size = 1;
    const where: Prisma.LubBayStockMoveWhereInput = {
      ...(place.siteId ? { level: "site", siteId: place.siteId } : { level: "central" }),
      batch: { itemUnitId: unit.id },
    };
    const [before, moves] = await Promise.all([
      this.db.lubBayStockMove.aggregate({ where: { ...where, kind: { notIn: ["transferShort", "returnShort"] }, createdAt: { lt: query.startDate } }, _sum: { quantity: true } }),
      this.db.lubBayStockMove.findMany({
        where: { ...where, createdAt: { gte: query.startDate, lte: query.endDate } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 5001,
        select: {
          id: true, kind: true, quantity: true, createdAt: true, user: userName,
          batch: { select: { reference: true, lotNumber: true, expirationDate: true } },
          receipt: { select: { id: true, receiptNo: true } }, transfer: { select: { id: true, transferNo: true } },
          count: { select: { id: true, countNo: true } }, sale: { select: { id: true, saleNo: true } },
          transferReturn: { select: { id: true, returnNo: true } }, adjustment: { select: { id: true, adjustmentNo: true, reason: true } },
        },
      }),
    ]);
    if (moves.length > 5000) throw new BusinessError("LUBBAY_MOVES_TOO_MANY", "More than 5,000 movements in these days: choose a shorter period");
    // In litres (pieces), as the ledger holds it.
    const packs = (n: number) => round(n);
    const opening = packs(Number(before._sum.quantity ?? 0));
    let balance = Number(before._sum.quantity ?? 0);
    const rows = moves.map((m) => {
      const q = Number(m.quantity);
      const counts = !NOTES.has(m.kind);
      if (counts) balance += q;
      const doc = m.receipt ? { type: "receipt", id: m.receipt.id, no: m.receipt.receiptNo }
        : m.transfer ? { type: "transfer", id: m.transfer.id, no: m.transfer.transferNo }
        : m.count ? { type: "count", id: m.count.id, no: m.count.countNo }
        : m.sale ? { type: "sale", id: m.sale.id, no: m.sale.saleNo }
        : m.transferReturn ? { type: "return", id: m.transferReturn.id, no: m.transferReturn.returnNo }
        : m.adjustment ? { type: "adjustment", id: m.adjustment.id, no: m.adjustment.adjustmentNo }
        : null;
      return {
        id: m.id, at: m.createdAt.toISOString(), day: new Date(m.createdAt.getTime() + KIGALI).toISOString().slice(0, 10),
        kind: m.kind, label: KIND_LABEL[m.kind] ?? m.kind, counts,
        in: counts && q > 0 ? packs(q) : 0, out: counts && q < 0 ? packs(-q) : 0, noted: counts ? 0 : packs(Math.abs(q)),
        balance: packs(balance), document: doc, note: m.adjustment?.reason ?? null,
        batch: { reference: m.batch.reference, lotNumber: m.batch.lotNumber, expirationDate: day(m.batch.expirationDate) }, user: m.user,
      };
    });
    return {
      place: { siteId: place.siteId, name: place.name }, unit: { code: unit.unit.code, size, item: unit.item.name, baseCode: unit.item.baseUnit?.code ?? "L" },
      opening, in: round(rows.reduce((t, r) => t + r.in, 0)), out: round(rows.reduce((t, r) => t + r.out, 0)), closing: packs(balance), moves: rows,
    };
  }
}
