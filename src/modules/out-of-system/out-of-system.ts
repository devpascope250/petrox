/**
 * Out of System (old menu "Out of System": dash?tab=newgentout, touerpt).
 *
 * Card sales that happened while the system could not take them — the card
 * short of money, not linked, fuel in a jerrycan — recorded afterwards from a
 * CSV: the day, site, shift, client, card, attendant and nozzle are chosen on
 * the page, and each CSV row gives the plate, quantity or amount, and the
 * reason. Each becomes a confirmed sale like a POS one (tank, fuel sale, CARD
 * payment, card charged) with its `reason` set: that is what makes it an
 * out-of-system sale, as in the old tbl_transaction. The card is charged even
 * below zero: the fuel was served and the client owes it.
 */
import { randomInt } from "node:crypto";
import { z } from "zod";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { assertEbmFree } from "../../shared/ebm/ebm-slip.js";
import { uuidSchema } from "../../shared/validation/index.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { discountColumns, priceWithDiscount } from "../discounts/discount-rules.js";
import { subsidyColumns, subsidyForSale } from "../subsidies/subsidy-rules.js";
import { accountOfType, money } from "../mobile/transactions/sale-rules.js";

type Tx = Prisma.TransactionClient;
const KIGALI = 2 * 3600_000;
const ABSENT = 2;
const day = z.coerce.date("Choose the day").transform((d) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00Z`));
const iso = (d: Date) => d.toISOString().slice(0, 10);

export const optionsQuerySchema = z.object({ siteId: uuidSchema.optional(), day: day.optional(), siteShiftId: uuidSchema.optional() });
export const cardsQuerySchema = z.object({ clientId: uuidSchema });

export const rowSchema = z.object({
  plate: z.string().trim().min(1, "Give the vehicle (plate, or BIDON)").max(20),
  quantity: z.coerce.number().positive().max(100_000).optional(),
  amount: z.coerce.number().positive().max(1e11).optional(),
  reason: z.string().trim().min(1, "Say why it was out of system").max(500),
  ebmSlipNo: z.string().trim().max(50).optional().transform((v) => v || undefined),
}).refine((r) => r.quantity !== undefined || r.amount !== undefined, { message: "Give the quantity or the amount", path: ["quantity"] });

export const recordSchema = z.object({
  day,
  siteId: uuidSchema,
  siteShiftId: uuidSchema,
  clientId: uuidSchema,
  cardCopyId: z.coerce.bigint("Choose the client's card"),
  attendantId: z.string().trim().min(1, "Choose the pumpist"),
  nozzleId: uuidSchema,
  rows: z.array(rowSchema).min(1, "The file has no rows").max(500),
});

export const reportQuerySchema = z.object({
  startDate: day, endDate: day,
  siteId: uuidSchema.optional(), classId: uuidSchema.optional(), accountId: z.string().trim().min(1).optional(), clientId: uuidSchema.optional(),
}).refine((q) => q.endDate >= q.startDate, { path: ["endDate"], message: "The last day comes after the first" });

export const editSchema = z.object({
  plate: z.string().trim().min(1).max(20),
  reason: z.string().trim().min(1, "Say why it was out of system").max(500),
  ebmSlipNo: z.string().trim().max(50).optional().nullable().transform((v) => v || null),
});

/** Out-of-system sales: confirmed, with a reason. */
export const outOfSystemWhere = { status: "confirmed", AND: [{ reason: { not: null } }, { reason: { not: "" } }] } satisfies Prisma.GeneralTransactionWhereInput;

/** The price that stood on a day for the product, in the unit its tank is measured in. */
async function priceOn(db: Tx | PrismaClient, item: { id: string; name: string; baseUnitId: string | null }, on: Date) {
  const price = await db.itemPrice.findFirst({
    where: { createdAt: { lt: new Date(on.getTime() + 86_400_000 - KIGALI) }, itemUnit: { itemId: item.id, ...(item.baseUnitId ? { unitId: item.baseUnitId } : {}) } },
    orderBy: { createdAt: "desc" },
    select: { price: true },
  });
  if (!price) throw new BusinessError("PRICE_NOT_SET", `${item.name} had no price on ${iso(on)}`);
  return money(price.price);
}

function code(at: Date, n: number) {
  const p = (v: number, s = 2) => String(v).padStart(s, "0");
  return `OOS${at.getUTCFullYear()}${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}-${p(at.getUTCHours())}${p(at.getUTCMinutes())}-${p(n, 3)}${randomInt(100, 999)}`;
}

export class OutOfSystem {
  constructor(private db: PrismaClient) {}

  private siteOf(actor: AuthUser, siteId?: string) {
    if (!isSiteBound(actor)) return siteId;
    if (siteId && siteId !== actor.siteId) throw new NotFoundError("Site");
    return actor.siteId ?? "none";
  }

  /**
   * What the page offers once a site and day are chosen: the site's shifts;
   * with a shift, who the time table has on it and the nozzles the rota gives
   * each; the active clients.
   */
  async options(query: z.infer<typeof optionsQuerySchema>, actor: AuthUser) {
    const siteId = this.siteOf(actor, query.siteId);
    const sites = await this.db.tblSite.findMany({ where: { status: "active", ...(isSiteBound(actor) ? { id: siteId } : {}) }, orderBy: { name: "asc" }, select: { id: true, name: true } });
    const shifts = !siteId ? [] : await this.db.tblShiftSite.findMany({
      where: { siteId, status: 1 },
      select: { id: true, shift: { select: { name: true, startAt: true, endAt: true } } },
    });
    const time = (d: Date) => d.toISOString().slice(11, 19);
    let pumpists: Array<{ id: string; name: string; nozzles: Array<{ id: string; name: string; pump: string; product: string }> }> = [];
    if (siteId && query.siteShiftId && query.day) {
      const roster = await this.db.tblTimeTable.findMany({
        where: { siteId, siteShiftId: query.siteShiftId, dateOn: query.day, status: { not: ABSENT } },
        select: {
          user: { select: { id: true, firstName: true, lastName: true } },
          tblPumpAttendants: { select: { pumpAttendantNozzles: { select: { nozzle: { select: { id: true, name: true, pump: { select: { name: true } }, cuve: { select: { item: { select: { name: true } } } } } } } } } },
        },
      });
      const byUser = new Map<string, (typeof pumpists)[number]>();
      for (const r of roster) {
        const row = byUser.get(r.user.id) ?? { id: r.user.id, name: `${r.user.firstName} ${r.user.lastName}`.trim(), nozzles: [] };
        for (const a of r.tblPumpAttendants) for (const { nozzle } of a.pumpAttendantNozzles) {
          if (!row.nozzles.some((n) => n.id === nozzle.id)) row.nozzles.push({ id: nozzle.id, name: nozzle.name, pump: nozzle.pump.name, product: nozzle.cuve.item.name });
        }
        byUser.set(r.user.id, row);
      }
      pumpists = [...byUser.values()].sort((a, b) => a.name.localeCompare(b.name));
    }
    const clients = await this.db.client.findMany({ where: { status: true }, orderBy: { name: "asc" }, select: { id: true, name: true, clientCode: true } });
    return {
      shifts: shifts.map((s) => ({ id: s.id, name: `${s.shift.name} (${time(s.shift.startAt)} - ${time(s.shift.endAt)})` }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      pumpists, clients, sites,
    };
  }

  /** The client's cards that may pay. */
  async cards(clientId: string) {
    const rows = await this.db.cardCopy.findMany({
      where: { clientId, status: true, card: { state: { not: 2 } } },
      select: { id: true, card: { select: { cardNumber: true, serialNumber: true } }, copyCard: { select: { cardNumber: true, serialNumber: true } } },
      orderBy: { id: "asc" },
    });
    return rows.map((r) => { const c = r.copyCard ?? r.card; return { id: r.id.toString(), label: c.cardNumber ?? c.serialNumber ?? `#${r.id}` }; });
  }

  /** Records every row of the file as one sale, all or none. */
  async record(input: z.infer<typeof recordSchema>, actor: AuthUser) {
    const siteId = this.siteOf(actor, input.siteId)!;
    if (input.day.getTime() > Date.now()) throw new BusinessError("OOS_FUTURE", "That day has not come yet");
    return this.db.$transaction(async (tx) => {
      const shift = await tx.tblShiftSite.findFirst({ where: { id: input.siteShiftId, siteId }, select: { id: true, shift: { select: { startAt: true } } } });
      if (!shift) throw new NotFoundError("Shift at this site");
      const nozzle = await tx.tblNozzle.findFirst({
        where: { id: input.nozzleId, pump: { siteId } },
        select: { id: true, name: true, pump: { select: { id: true } }, cuve: { select: { id: true, name: true, item: { select: { id: true, name: true, baseUnitId: true } } } } },
      });
      if (!nozzle) throw new NotFoundError("Nozzle at this site");
      const onRota = await tx.tblTimeTable.findFirst({
        where: { siteId, siteShiftId: shift.id, dateOn: input.day, userId: input.attendantId, status: { not: ABSENT } }, select: { id: true },
      });
      if (!onRota) throw new BusinessError("OOS_NOT_ON_SHIFT", "That pumpist is not on the time table for this shift and day");
      const card = await tx.cardCopy.findFirst({
        where: { id: input.cardCopyId, clientId: input.clientId, status: true },
        select: { id: true, cardId: true, card: { select: { cardNumber: true, serialNumber: true, state: true } }, copyCard: { select: { cardNumber: true, serialNumber: true } } },
      });
      if (!card) throw new NotFoundError("Card of this client");
      if (card.card.state === 2) throw new BusinessError("CARD_NOT_USABLE", "This card is marked not usable");
      const label = (card.copyCard ?? card.card).cardNumber ?? (card.copyCard ?? card.card).serialNumber ?? "—";

      const unitPrice = await priceOn(tx, nozzle.cuve.item, input.day);
      const recorder = await this.nameOf(actor.userId);
      const at = new Date(input.day.getTime() + shift.shift.startAt.getTime() % 86_400_000 - KIGALI);
      const cardAccount = await accountOfType(tx, siteId, "card");
      const codes: string[] = [];
      let total = new Prisma.Decimal(0);
      for (const [i, row] of input.rows.entries()) {
        const where = `Row ${i + 1}`;
        const quantity = row.quantity !== undefined ? money(row.quantity) : money(new Prisma.Decimal(row.amount!).div(unitPrice));
        const amount = row.amount !== undefined ? money(row.amount) : money(quantity.mul(unitPrice));
        // The old rows rounded the amount: within 1 of quantity × price, or 0.5%.
        const expected = quantity.mul(unitPrice);
        if (amount.sub(expected).abs().gt(Prisma.Decimal.max(1, expected.mul(0.005)))) {
          throw new BusinessError("OOS_AMOUNT", `${where}: ${amount.toString()} is not ${quantity.toString()} × ${unitPrice.toString()}`);
        }
        await assertEbmFree(tx, row.ebmSlipNo ?? null, {});
        const priced = await priceWithDiscount(tx, { siteId, clientId: input.clientId, quantity, unitPrice });
        const subsidised = await subsidyForSale(tx, { itemId: nozzle.cuve.item.id, siteId, quantity, clientId: input.clientId, cardCopyId: card.id, platNumber: row.plate });
        const due = amount;
        const moved = await tx.tblCuve.updateMany({ where: { id: nozzle.cuve.id }, data: { balance: { decrement: quantity } } });
        if (!moved.count) throw new NotFoundError("Tank");
        const transactionCode = code(at, i + 1);
        const payment = { accountId: cardAccount.id, amount: due, reference: `Card ${label}`, referenceDocUrl: null };
        const sale = await tx.generalTransaction.create({
          data: {
            transactionCode, itemId: nozzle.cuve.item.id, cuveId: nozzle.cuve.id, pumpId: nozzle.pump.id, nozzleId: nozzle.id,
            clientId: input.clientId, cardCopyId: card.id, platNumber: row.plate, quantity, unitPrice, amount: due,
            ...discountColumns(priced), ...subsidyColumns(subsidised),
            siteId, shiftId: shift.id, doneBy: input.attendantId, reason: row.reason, ebmSlipNo: row.ebmSlipNo ?? null,
            comments: `Out of system, recorded by ${recorder}`,
            status: "confirmed", createdAt: at, confirmedAt: at,
            generalTransactionPayments: { create: [payment] },
          },
          select: { id: true },
        });
        const fuelSale = await tx.fuelSale.create({
          data: {
            siteId, pumpId: nozzle.pump.id, nozzleId: nozzle.id, shiftId: shift.id, quantity, unitPrice, amount: due,
            ...discountColumns(priced), ...subsidyColumns(subsidised),
            note: `Out of system ${transactionCode}`, createdBy: input.attendantId, dateOn: input.day,
            payments: { create: [payment] },
          },
          select: { id: true },
        });
        await tx.cuveTransaction.create({ data: { cuveId: nozzle.cuve.id, quantity, type: "sold", direction: "OUT", createdBy: input.attendantId, generalTransactionId: sale.id, saleId: fuelSale.id } });
        // The fuel was served: the card is charged even below zero.
        await tx.card.update({ where: { id: card.cardId }, data: { balance: { decrement: due } } });
        await tx.cardCopyTransaction.create({ data: { carfdCopyId: card.id, type: "PAYMENT", direction: "OUT", amount: due, createdById: actor.userId } });
        codes.push(transactionCode);
        total = total.add(due);
      }
      return { recorded: codes.length, codes, total: Number(total), unitPrice: Number(unitPrice), product: nozzle.cuve.item.name };
    }, { timeout: 60_000 });
  }

  /** Out Of System Report: every out-of-system sale of the period (at most 5000). */
  async report(query: z.infer<typeof reportQuerySchema>, actor: AuthUser) {
    const siteId = this.siteOf(actor, query.siteId);
    const rows = await this.db.generalTransaction.findMany({
      where: {
        ...outOfSystemWhere,
        createdAt: { gte: new Date(query.startDate.getTime() - KIGALI), lt: new Date(query.endDate.getTime() + 86_400_000 - KIGALI) },
        ...(siteId ? { siteId } : {}), ...(query.clientId ? { clientId: query.clientId } : {}),
        ...(query.classId ? { item: { OR: [{ parentId: query.classId }, { itemClass: { parentId: query.classId } }, { id: query.classId }] } } : {}),
        ...(query.accountId ? { generalTransactionPayments: { some: { accountId: query.accountId } } } : {}),
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 5000,
      select: {
        id: true, transactionCode: true, createdAt: true, confirmedAt: true, platNumber: true, quantity: true, unitPrice: true, amount: true, reason: true, ebmSlipNo: true,
        invoiceId: true, site: { select: { id: true, name: true } }, client: { select: { id: true, name: true } }, nozzle: { select: { name: true } },
        item: { select: { name: true } }, user: { select: { firstName: true, lastName: true } },
        generalTransactionPayments: { select: { account: { select: { name: true } } } },
      },
    });
    const [sites, classes, accounts] = await Promise.all([
      this.db.tblSite.findMany({ where: siteId ? { id: siteId } : { status: "active" }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
      this.db.item.findMany({ where: { parentId: null }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
      this.db.companyAccount.findMany({ where: { status: "active" }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    ]);
    const presented = rows.map((r) => ({
      id: r.id, code: r.transactionCode, site: r.site.name, client: r.client?.name ?? null,
      initiatedAt: r.createdAt.toISOString(), closedAt: (r.confirmedAt ?? r.createdAt).toISOString(),
      mode: [...new Set(r.generalTransactionPayments.map((p) => p.account.name))].join(", "),
      nozzle: r.nozzle.name, plate: r.platNumber, product: r.item.name, quantity: Number(r.quantity), unitPrice: Number(r.unitPrice), amount: Number(r.amount),
      reason: r.reason, ebmSlipNo: r.ebmSlipNo, servedBy: r.user ? `${r.user.firstName} ${r.user.lastName}`.trim() : null, invoiced: Boolean(r.invoiceId),
    }));
    return {
      rows: presented, sites, classes, accounts,
      totals: { count: presented.length, quantity: Number(presented.reduce((s, r) => s.add(r.quantity), new Prisma.Decimal(0))), amount: Number(presented.reduce((s, r) => s.add(r.amount), new Prisma.Decimal(0))) },
      capped: rows.length === 5000,
    };
  }

  private async nameOf(userId: string) {
    const u = await this.db.user.findUnique({ where: { id: userId }, select: { firstName: true, lastName: true } });
    return u ? `${u.firstName} ${u.lastName}`.trim() : userId;
  }

  private async own(id: string, actor: AuthUser) {
    const siteId = this.siteOf(actor);
    const sale = await this.db.generalTransaction.findFirst({
      where: { id, ...outOfSystemWhere, ...(siteId ? { siteId } : {}) },
      select: { id: true, invoiceId: true, transactionCode: true, cuveId: true, quantity: true, amount: true, cardCopyId: true, cardCopy: { select: { cardId: true } }, cuveTransaction: { select: { id: true, saleId: true } } },
    });
    if (!sale) throw new NotFoundError("Out-of-system sale");
    return sale;
  }

  /** Edit: what was written about it — the vehicle, the reason, the EBM slip. */
  async edit(id: string, body: z.infer<typeof editSchema>, actor: AuthUser) {
    await this.own(id, actor);
    await assertEbmFree(this.db, body.ebmSlipNo, { pos: id });
    await this.db.generalTransaction.update({ where: { id }, data: { platNumber: body.plate, reason: body.reason, ebmSlipNo: body.ebmSlipNo } });
    return { id };
  }

  /**
   * Delete: undoes the sale — the litres back in the tank, the money back on
   * the card, the fuel sale removed — and keeps the row, cancelled, for the record.
   * Not once it is on an invoice.
   */
  async remove(id: string, actor: AuthUser) {
    const sale = await this.own(id, actor);
    if (sale.invoiceId) throw new BusinessError("OOS_INVOICED", `${sale.transactionCode} is on an invoice: take it off the invoice first`);
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.generalTransaction.updateMany({ where: { id, status: "confirmed" }, data: { status: "cancelled", comments: `Deleted from Out Of System Report by ${await this.nameOf(actor.userId)}` } });
      if (!claimed.count) throw new BusinessError("OOS_CHANGED", "This sale changed a moment ago: reload");
      await tx.tblCuve.update({ where: { id: sale.cuveId }, data: { balance: { increment: sale.quantity } } });
      if (sale.cuveTransaction) {
        await tx.cuveTransaction.delete({ where: { id: sale.cuveTransaction.id } });
        if (sale.cuveTransaction.saleId) {
          await tx.fuelSalePayment.deleteMany({ where: { saleId: sale.cuveTransaction.saleId } });
          await tx.fuelSale.delete({ where: { id: sale.cuveTransaction.saleId } });
        }
      }
      if (sale.cardCopyId && sale.cardCopy) {
        await tx.card.update({ where: { id: sale.cardCopy.cardId }, data: { balance: { increment: sale.amount } } });
        await tx.cardCopyTransaction.create({ data: { carfdCopyId: sale.cardCopyId, type: "REFUND", direction: "IN", amount: sale.amount, createdById: actor.userId } });
      }
    });
    return { id };
  }
}
