import { sortedBy } from "../../shared/pagination/sorting.js";
import { z } from "zod";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { pagedDatesQuerySchema, uuidSchema } from "../../shared/validation/index.js";
import { currentPeriod, nextDocumentNumber } from "../../shared/numbering/document-number.js";
import { notify } from "../notices/notices.js";
import {
  announceStep, assertSignsStep, decisionsOf, emailStepApprovers, recordDecision, stepCount, stepName, stepsSignedBy,
  type ApprovalHandler, type StepCall,
} from "../approvals/approvals.js";

const TYPE = "WALLET_DEPOSIT" as const;
const LAST = stepCount(TYPE);
const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const text = (max: number) => z.string().trim().max(max).optional().nullable().transform((v) => v || null);

export const depositListSchema = pagedDatesQuerySchema.extend({
  status: z.enum(["pending", "approved", "rejected", "cancelled"]).optional(),
  clientId: uuidSchema.optional(),
  /** Only what waits for a step the caller signs. */
  waiting: z.enum(["mine"]).optional(),
  search: z.string().trim().max(100).optional().transform((v) => v || undefined),
});
export const depositBodySchema = z.object({
  clientId: uuidSchema,
  amount: z.coerce.number("Enter the amount").positive("Must be more than zero").max(1e14),
  accountId: z.cuid2("Choose the account it was paid into"),
  reference: z.string("Enter the payment reference").trim().min(1, "Enter the payment reference").max(191),
  documentRef: text(191),
  paidOn: z.coerce.date("Choose the day it was paid").transform((d) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00Z`)),
  note: text(2000),
  slipUrl: text(500),
});
export const depositSignSchema = z.object({ step: z.coerce.number().int().min(1), comment: text(2000) });
export const depositRejectSchema = z.object({ step: z.coerce.number().int().min(1), comment: z.string().trim().min(1, "Say why it is rejected").max(2000) });
export const depositCancelSchema = z.object({ reason: z.string().trim().min(1, "Say why it is cancelled").max(2000) });

const userName = { select: { id: true, firstName: true, lastName: true } } as const;
const depositSelect = {
  id: true, depositNo: true, amount: true, paidAmount: true, reference: true, documentRef: true, slipUrl: true, paidOn: true, note: true,
  status: true, approvalStep: true, decidedAt: true, closeReason: true, createdAt: true, walletTransactionId: true, cardTransactionId: true,
  client: { select: { id: true, name: true, clientCode: true } },
  card: { select: { id: true, cardNumber: true, balance: true } },
  account: { select: { id: true, name: true, code: true } },
  creator: userName,
} satisfies Prisma.WalletDepositSelect;
type Row = Prisma.WalletDepositGetPayload<{ select: typeof depositSelect }>;

const present = (row: Row) => ({
  ...row,
  amount: Number(row.amount), paidAmount: row.paidAmount === null ? null : Number(row.paidAmount),
  paidOn: row.paidOn.toISOString().slice(0, 10),
  card: row.card ? { ...row.card, id: row.card.id.toString(), balance: Number(row.card.balance) } : null,
  cardTransactionId: row.cardTransactionId?.toString() ?? null,
  /** The step it waits for, while pending. */
  waitingStep: row.status === "pending" ? row.approvalStep + 1 : null,
  waitingStepName: row.status === "pending" ? stepName(TYPE, row.approvalStep + 1) : null,
});

const money = (n: Prisma.Decimal | number | string) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });

/**
 * Wallet deposits: money a client paid in (the old system's "card top-ups").
 * Primary → Secondary → Final approval, as in the old system; the wallet is
 * credited only at Final. Moving it on to a card is then the wallet's own
 * transfer, as before. Rejected at any step ends it. Never deleted: one still
 * pending may be cancelled, with a reason. The card on a deposit is history:
 * the card an old top-up went on.
 */
export class WalletDeposits {
  constructor(private db: PrismaClient) {}

  private async where(query: z.infer<typeof depositListSchema>, userId: string): Promise<Prisma.WalletDepositWhereInput> {
    const term = query.search;
    let waiting: Prisma.WalletDepositWhereInput = {};
    if (query.waiting === "mine") {
      const steps = (await stepsSignedBy(this.db, userId)).filter((s) => s.type === TYPE).map((s) => s.step - 1);
      waiting = { status: "pending", approvalStep: { in: steps.length ? steps : [-1] } };
    }
    return {
      ...waiting,
      ...(query.status ? { status: query.status } : {}),
      ...(query.clientId ? { clientId: query.clientId } : {}),
      ...(query.startDate || query.endDate ? { paidOn: { ...(query.startDate && { gte: query.startDate }), ...(query.endDate && { lte: query.endDate }) } } : {}),
      ...(term ? { OR: [
        { depositNo: { contains: term } }, { reference: { contains: term } }, { documentRef: { contains: term } },
        { client: { is: { name: { contains: term } } } }, { card: { is: { cardNumber: { contains: term } } } },
      ] } : {}),
    };
  }

  async list(query: z.infer<typeof depositListSchema>, userId: string) {
    const where = await this.where(query, userId);
    const [rows, total, sums, mine] = await Promise.all([
      this.db.walletDeposit.findMany({ ...paginationArgs(query), where, select: depositSelect, orderBy: sortedBy("WalletDeposit", query, [{ createdAt: "desc" }, { id: "asc" }])}),
      this.db.walletDeposit.count({ where }),
      this.db.walletDeposit.groupBy({ by: ["status"], where: { ...where, status: undefined }, _count: true, _sum: { amount: true } }),
      this.waitingForMe(userId),
    ]);
    return {
      ...paginatedData(rows.map(present), total, query),
      totals: sums.map((s) => ({ status: s.status, count: s._count, amount: Number(s._sum.amount ?? 0) })),
      waitingForMe: mine,
    };
  }

  private async waitingForMe(userId: string) {
    const steps = (await stepsSignedBy(this.db, userId)).filter((s) => s.type === TYPE).map((s) => s.step - 1);
    return steps.length ? this.db.walletDeposit.count({ where: { status: "pending", approvalStep: { in: steps } } }) : 0;
  }

  async find(id: string) {
    const row = await this.db.walletDeposit.findUnique({ where: { id }, select: depositSelect });
    if (!row) throw new NotFoundError("Deposit");
    return { ...present(row), decisions: await decisionsOf(this.db, TYPE, id) };
  }

  /** Clients to pick from (all of them, or the 30 matching a search), and the accounts money is paid into. */
  async clients(search?: string) {
    const term = search?.trim();
    const rows = await this.db.client.findMany({
      where: term ? { OR: [{ name: { contains: term } }, { clientCode: { contains: term } }, { phone: { contains: term } }] } : {},
      orderBy: { name: "asc" }, take: term ? 30 : 5000, select: { id: true, name: true, clientCode: true, phone: true },
    });
    const accounts = await this.db.companyAccount.findMany({ where: { status: "active" }, orderBy: { name: "asc" }, select: { id: true, name: true, code: true } });
    return { clients: rows, accounts };
  }

  async create(input: z.infer<typeof depositBodySchema>, userId: string) {
    if (input.paidOn > new Date()) throw new BusinessError("DEPOSIT_FUTURE", "It cannot have been paid in the future");
    let call: StepCall | null = null;
    const created = await this.db.$transaction(async (tx) => {
      const client = await tx.client.findUnique({ where: { id: input.clientId }, select: { id: true, name: true } });
      if (!client) throw new NotFoundError("Client");
      const account = await tx.companyAccount.findFirst({ where: { id: input.accountId, status: "active" }, select: { id: true } });
      if (!account) throw new NotFoundError("Active company account");
      if (!(await tx.clientWallet.findFirst({ where: { clientId: input.clientId, status: "active" }, select: { id: true } }))) {
        throw new BusinessError("DEPOSIT_NO_WALLET", "This client has no active wallet: open one first");
      }
      const depositNo = await nextDocumentNumber(tx, { name: "wallet-deposit", period: currentPeriod(), prefix: "DEP" });
      const row = await tx.walletDeposit.create({
        data: { ...input, depositNo, createdBy: userId, amount: D(input.amount) },
        select: { id: true, depositNo: true },
      });
      call = await announceStep(tx, {
        type: TYPE, documentId: row.id, step: 1, createdBy: userId, link: `/wallet-deposits?open=${row.id}`,
        title: `Deposit ${row.depositNo} waits for you`,
        description: `${money(input.amount)} for ${client.name ?? "a client"}, ref ${input.reference}`,
      });
      return row;
    });
    void emailStepApprovers(this.db, call);
    return this.find(created.id);
  }

  /** Signs the step it waits for. The last step credits the wallet. */
  async sign(id: string, step: number, userId: string, comment: string | null, viaEmail = false) {
    await assertSignsStep(this.db, userId, TYPE, step);
    let call: StepCall | null = null;
    await this.db.$transaction(async (tx) => {
      const current = await tx.walletDeposit.findUnique({ where: { id }, select: { ...depositSelect, clientId: true, accountId: true } });
      if (!current) throw new NotFoundError("Deposit");
      this.waitsFor(current, step);
      const claimed = await tx.walletDeposit.updateMany({ where: { id, status: "pending", approvalStep: step - 1 }, data: { approvalStep: step } });
      if (claimed.count !== 1) throw new BusinessError("DEPOSIT_MOVED", "Someone signed it a moment ago: open it again");
      await recordDecision(tx, { type: TYPE, documentId: id, step, userId, decision: "approved", comment, viaEmail });
      const what = `${money(current.amount)} for ${current.client.name ?? "a client"}`;
      if (step < LAST) {
        call = await announceStep(tx, {
          type: TYPE, documentId: id, step: step + 1, createdBy: userId, link: `/wallet-deposits?open=${id}`,
          title: `Deposit ${current.depositNo} waits for you`, description: `${what}, ref ${current.reference ?? "-"}`,
        });
        return;
      }
      const credit = await this.credit(tx, current);
      await tx.walletDeposit.update({ where: { id }, data: { status: "approved", decidedAt: new Date(), ...credit } });
      await notify(tx, {
        type: TYPE, title: `Deposit ${current.depositNo} approved`, link: `/wallet-deposits?open=${id}`, createdBy: userId, userIds: [current.creator.id],
        description: `${what} is on the wallet.`,
      });
    });
    void emailStepApprovers(this.db, call);
    return this.find(id);
  }

  async reject(id: string, step: number, userId: string, comment: string, viaEmail = false) {
    await assertSignsStep(this.db, userId, TYPE, step);
    await this.db.$transaction(async (tx) => {
      const current = await tx.walletDeposit.findUnique({ where: { id }, select: depositSelect });
      if (!current) throw new NotFoundError("Deposit");
      this.waitsFor(current, step);
      const claimed = await tx.walletDeposit.updateMany({
        where: { id, status: "pending", approvalStep: step - 1 }, data: { status: "rejected", decidedAt: new Date(), closeReason: comment },
      });
      if (claimed.count !== 1) throw new BusinessError("DEPOSIT_MOVED", "Someone acted on it a moment ago: open it again");
      await recordDecision(tx, { type: TYPE, documentId: id, step, userId, decision: "rejected", comment, viaEmail });
      await notify(tx, {
        type: TYPE, title: `Deposit ${current.depositNo} rejected`, link: `/wallet-deposits?open=${id}`, createdBy: userId, userIds: [current.creator.id],
        description: `${stepName(TYPE, step)}: ${comment}`,
      });
    });
    return this.find(id);
  }

  /** Withdrawn while still pending, by whoever recorded it or a manager. */
  async cancel(id: string, reason: string, actor: { userId: string; manages: boolean }) {
    const current = await this.db.walletDeposit.findUnique({ where: { id }, select: { status: true, createdBy: true } });
    if (!current) throw new NotFoundError("Deposit");
    if (current.status !== "pending") throw new BusinessError("DEPOSIT_CLOSED", `A ${current.status} deposit cannot be cancelled`);
    if (current.createdBy !== actor.userId && !actor.manages) throw forbidden("Only whoever recorded it can cancel it");
    const done = await this.db.walletDeposit.updateMany({ where: { id, status: "pending" }, data: { status: "cancelled", decidedAt: new Date(), closeReason: reason } });
    if (done.count !== 1) throw new BusinessError("DEPOSIT_MOVED", "It was decided a moment ago: open it again");
    return this.find(id);
  }

  private waitsFor(current: { status: string; approvalStep: number }, step: number) {
    if (current.status !== "pending") throw new BusinessError("DEPOSIT_CLOSED", `This deposit is ${current.status}`);
    if (current.approvalStep + 1 !== step) {
      throw new BusinessError("DEPOSIT_STEP", `It waits for "${stepName(TYPE, current.approvalStep + 1)}", not "${stepName(TYPE, step)}"`);
    }
  }

  /** Puts the money on the client's wallet. */
  private async credit(tx: Prisma.TransactionClient, t: Row & { clientId: string; accountId: string | null }) {
    const amount = D(t.amount);
    const wallet = await tx.clientWallet.findFirst({ where: { clientId: t.clientId, status: "active" }, orderBy: { createdAt: "asc" }, select: { id: true } });
    if (!wallet) throw new BusinessError("DEPOSIT_NO_WALLET", "The client has no active wallet any more");
    await tx.clientWallet.update({ where: { id: wallet.id }, data: { amount: { increment: amount } } });
    const row = await tx.walletTransaction.create({
      data: { clientWalletId: wallet.id, type: "DEPOSIT", direction: "IN", amount, accountId: t.accountId, referenceId: t.reference?.slice(0, 100) ?? t.depositNo, supportingDocUrl: t.slipUrl },
      select: { id: true },
    });
    return { walletTransactionId: row.id };
  }

  /** For the emailed links. */
  handler(): ApprovalHandler {
    return {
      describe: async (documentId) => {
        const row = await this.db.walletDeposit.findUnique({ where: { id: documentId }, select: depositSelect });
        if (!row) return null;
        const t = present(row);
        return {
          title: `Deposit ${t.depositNo}`, link: `/wallet-deposits?open=${t.id}`, waitingStep: t.waitingStep,
          facts: [
            ["Client", t.client.name ?? t.client.clientCode],
            ["Amount", money(t.amount)], ["Paid into", t.account?.name ?? "-"], ["Reference", t.reference ?? "-"],
            ["Paid on", t.paidOn], ["Recorded by", `${t.creator.firstName} ${t.creator.lastName}`],
            ...(t.note ? [["Note", t.note] as [string, string]] : []),
          ],
        };
      },
      decide: (documentId, step, userId, decision, comment, viaEmail) =>
        decision === "approved" ? this.sign(documentId, step, userId, comment, viaEmail) : this.reject(documentId, step, userId, comment ?? "", viaEmail),
    };
  }
}
