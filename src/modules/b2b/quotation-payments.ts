import { sortedBy } from "../../shared/pagination/sorting.js";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { paginationArgs } from "../../shared/pagination/index.js";
import { nonEmptyNameSchema, paginationQuerySchema, uuidSchema } from "../../shared/validation/index.js";
import { BusinessError, ConflictError, NotFoundError, forbidden } from "../../utils/errors.js";
import { storeUpload } from "../../utils/upload-store.js";
import { signsStep, stepApprovers } from "../approvals/approvals.js";
import { notify } from "../notices/notices.js";

/**
 * Paying a quotation, between sending it and making the order.
 *
 *   covered   = payments recorded + credit approved
 *   remaining = total − covered               (the order waits until this is 0)
 *   owed      = credit approved − repayments  (what the client still owes us)
 *
 * A payment needs a payment mode and its proof. Credit needs a due date and
 * the approval of someone named for it on the Approvals page ("B2B quotation
 * credit") — never the
 * person who asked for it — and counts towards the total only once approved.
 * A repayment settles credit, so it is held to what is owed and never counts
 * towards the total twice. Rows are never edited: a mistake is cancelled with
 * a reason, and the trail stays whole.
 */

type Db = PrismaClient | Prisma.TransactionClient;
const round2 = (value: number) => Math.round(value * 100) / 100;

/* ------------------------------------------------------------------------ */
/* Validation                                                                */
/* ------------------------------------------------------------------------ */

export const paymentModeSchema = z.object({
  name: nonEmptyNameSchema,
  description: z.string().trim().max(255).optional(),
  requiresReference: z.union([z.boolean(), z.enum(["true", "false"])]).optional()
    .transform((value) => value === undefined ? true : value === true || value === "true"),
});
export const paymentModeListQuerySchema = paginationQuerySchema.extend({
  search: z.string().trim().max(80).optional(),
  status: z.enum(["active", "inactive"]).optional(),
});

const money = z.coerce.number().positive("Amount must be more than nothing").max(1e13);
const day = z.coerce.date();
const blank = (value: unknown) => (value === "" ? undefined : value);

/** One row, from a form that may carry the proof as a file. */
export const quotationPaymentSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("payment"),
    modeId: uuidSchema,
    amount: money,
    paidOn: day,
    reference: z.preprocess(blank, z.string().trim().max(120).optional()),
    note: z.preprocess(blank, z.string().trim().max(1000).optional()),
  }),
  z.object({
    kind: z.literal("credit"),
    amount: money,
    paidOn: day,
    dueDate: day,
    note: z.preprocess(blank, z.string().trim().max(1000).optional()),
  }).refine((row) => row.dueDate >= row.paidOn, { message: "The due date cannot be before the credit is granted", path: ["dueDate"] }),
  z.object({
    kind: z.literal("creditRepayment"),
    modeId: uuidSchema,
    amount: money,
    paidOn: day,
    reference: z.preprocess(blank, z.string().trim().max(120).optional()),
    note: z.preprocess(blank, z.string().trim().max(1000).optional()),
  }),
]);
export const paymentReasonSchema = z.object({
  comment: z.string().trim().min(1, "Say why").max(1000),
});
export const paymentDecisionSchema = z.object({
  comment: z.string().trim().max(1000).optional(),
});

export type QuotationPaymentInput = z.infer<typeof quotationPaymentSchema>;

/* ------------------------------------------------------------------------ */
/* Proof upload                                                              */
/* ------------------------------------------------------------------------ */

/**
 * Reads a payment form: plain fields, and the proof as `proof` (a file).
 * JSON is accepted too, for credit, which carries no proof.
 */
export async function readPaymentForm(request: FastifyRequest) {
  if (!request.isMultipart()) return { fields: (request.body ?? {}) as Record<string, unknown>, proofUrl: null };
  const fields: Record<string, unknown> = {};
  let proofUrl: string | null = null;
  const directory = path.join(process.cwd(), "uploads");
  await mkdir(directory, { recursive: true });
  for await (const part of request.parts()) {
    if (part.type === "field") { fields[part.fieldname] = part.value; continue; }
    if (part.fieldname !== "proof") { part.file.resume(); continue; }
    const original = path.basename(part.filename);
    const extension = path.extname(original);
    const base = (path.basename(original, extension) || "proof").replace(/[^\w.-]+/g, "-").slice(0, 60);
    const name = `payment-${base}-${Date.now()}-${randomUUID()}${extension}`;
    proofUrl = await storeUpload(part.file, name, path.join(directory, name), `/uploads/${name}`);
  }
  return { fields, proofUrl };
}

/* ------------------------------------------------------------------------ */
/* Where a quotation stands                                                  */
/* ------------------------------------------------------------------------ */

const paymentSelect = {
  id: true, kind: true, status: true, modeName: true, amount: true, currencyCode: true, paidOn: true,
  reference: true, proofUrl: true, dueDate: true, note: true, createdAt: true, decidedAt: true, decisionComment: true,
  mode: { select: { id: true, name: true } },
  recorder: { select: { id: true, firstName: true, lastName: true } },
  decider: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.QuotationPaymentSelect;

/** The figures, from the rows. `total` is null while any line has no price. */
export function paymentSummary(
  lines: Array<{ totalPrice: Prisma.Decimal | null }>,
  payments: Array<{ kind: string; status: string; amount: Prisma.Decimal | number }>,
) {
  const sum = (kind: string, status: string) => round2(payments
    .filter((row) => row.kind === kind && row.status === status)
    .reduce((total, row) => total + Number(row.amount), 0));
  const priced = lines.length > 0 && lines.every((line) => line.totalPrice !== null);
  const total = priced ? round2(lines.reduce((sum, line) => sum + Number(line.totalPrice), 0)) : null;
  const paid = sum("payment", "recorded");
  const creditApproved = sum("credit", "approved");
  const creditPending = sum("credit", "pendingApproval");
  const repaid = sum("creditRepayment", "recorded");
  return {
    total, paid, creditApproved, creditPending, repaid,
    covered: round2(paid + creditApproved),
    remaining: total === null ? null : round2(total - paid - creditApproved),
    /** What a new payment or credit may still take: pending credit is already spoken for. */
    open: total === null ? null : round2(total - paid - creditApproved - creditPending),
    owed: round2(creditApproved - repaid),
  };
}

async function loadQuotation(db: Db, quotationId: string) {
  const quotation = await db.quotation.findUnique({
    where: { id: quotationId },
    select: {
      id: true, quotationNo: true, status: true, currencyCode: true,
      lines: { select: { totalPrice: true } },
      payments: { select: { kind: true, status: true, amount: true } },
    },
  });
  if (!quotation) throw new NotFoundError("Quotation");
  return { ...quotation, summary: paymentSummary(quotation.lines, quotation.payments) };
}

/** Every row on a quotation, with the figures, for the payments panel. */
export async function quotationPayments(db: PrismaClient, quotationId: string) {
  const quotation = await loadQuotation(db, quotationId);
  const payments = await db.quotationPayment.findMany({
    where: { quotationId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: paymentSelect,
  });
  return { quotationId, status: quotation.status, currencyCode: quotation.currencyCode, summary: quotation.summary, payments };
}

const OPEN = ["draft", "sent"];

/* ------------------------------------------------------------------------ */
/* Moves                                                                     */
/* ------------------------------------------------------------------------ */

/**
 * Records a payment, a credit (waiting for approval) or a repayment. Held, in
 * the transaction that writes it, to what is still open or still owed — so
 * two clerks at once cannot both take the last of it.
 */
export function recordPayment(
  db: PrismaClient, quotationId: string, input: QuotationPaymentInput, proofUrl: string | null, actedBy: string,
) {
  return db.$transaction(async (tx) => {
    const quotation = await loadQuotation(tx, quotationId);
    const { summary } = quotation;
    const name = quotation.quotationNo;

    if (input.kind === "creditRepayment") {
      if (summary.owed <= 0) throw new BusinessError("NO_CREDIT_OWED", `Nothing is owed on ${name}`);
      if (input.amount > summary.owed) {
        throw new BusinessError("REPAY_TOO_MUCH", `${summary.owed.toLocaleString()} is owed on ${name}; ${input.amount.toLocaleString()} was entered`);
      }
    } else {
      if (!OPEN.includes(quotation.status)) {
        throw new BusinessError("QUOTATION_CLOSED", `A ${quotation.status} quotation takes no more payments`);
      }
      if (summary.total === null) {
        throw new BusinessError("QUOTATION_UNPRICED", `Price every line of ${name} before taking payment — without a total there is nothing to cover`);
      }
      if (input.amount > summary.open!) {
        throw new BusinessError("PAYMENT_TOO_MUCH",
          `${summary.open!.toLocaleString()} ${quotation.currencyCode ?? ""} is still open on ${name}; ${input.amount.toLocaleString()} was entered`.replace("  ", " "));
      }
    }

    let mode: { id: string; name: string } | null = null;
    if (input.kind !== "credit") {
      const found = await tx.paymentMode.findUnique({
        where: { id: input.modeId }, select: { id: true, name: true, status: true, requiresReference: true },
      });
      if (!found) throw new NotFoundError("Payment mode");
      if (found.status !== "active") throw new BusinessError("MODE_INACTIVE", `${found.name} is no longer offered`);
      if (found.requiresReference && !input.reference) {
        throw new BusinessError("REFERENCE_REQUIRED", `A ${found.name} payment needs its reference`);
      }
      if (!proofUrl) throw new BusinessError("PROOF_REQUIRED", "Attach the proof of payment");
      mode = found;
    }

    if (input.kind === "credit") {
      await notify(tx, {
        type: "B2B_CREDIT", title: `Credit on ${name} waits for you`, link: `/quotations?open=${quotationId}`, createdBy: actedBy,
        description: `${input.amount.toLocaleString("en-US")} ${quotation.currencyCode ?? ""} on credit, due ${input.dueDate.toISOString().slice(0, 10)}.`.replace("  ", " "),
        userIds: (await stepApprovers(tx, "B2B_CREDIT", 1)).map((a) => a.id),
      });
    }
    return tx.quotationPayment.create({
      data: {
        quotationId, kind: input.kind,
        status: input.kind === "credit" ? "pendingApproval" : "recorded",
        modeId: mode?.id ?? null, modeName: mode?.name ?? null,
        amount: input.amount, currencyCode: quotation.currencyCode, paidOn: input.paidOn,
        reference: "reference" in input ? input.reference ?? null : null,
        proofUrl: input.kind === "credit" ? null : proofUrl,
        dueDate: input.kind === "credit" ? input.dueDate : null,
        note: input.note ?? null, createdBy: actedBy,
      },
      select: paymentSelect,
    });
  }, { isolationLevel: "Serializable" });
}

/** Whether the actor is named on the Approvals page to decide credit ("B2B quotation credit"). */
async function assertCreditApprover(db: Db, userId: string) {
  if (!(await signsStep(db, userId, "B2B_CREDIT", 1))) {
    throw forbidden("Credit is approved by the people named for \"B2B quotation credit\" on the Approvals page, and you are not one");
  }
}

/** Approves or refuses a credit. Not by whoever asked for it. */
export function decideCredit(
  db: PrismaClient, paymentId: string, approve: boolean, comment: string | undefined, actor: { userId: string; roleId: string },
) {
  return db.$transaction(async (tx) => {
    await assertCreditApprover(tx, actor.userId);
    const row = await tx.quotationPayment.findUnique({
      where: { id: paymentId }, select: { kind: true, status: true, createdBy: true, quotation: { select: { id: true, quotationNo: true, status: true } } },
    });
    if (!row || row.kind !== "credit") throw new NotFoundError("Credit");
    if (row.status !== "pendingApproval") throw new BusinessError("CREDIT_DECIDED", `This credit is already ${row.status}`);
    if (row.createdBy === actor.userId) throw forbidden("Someone else must approve a credit you asked for");
    if (!OPEN.includes(row.quotation.status)) throw new BusinessError("QUOTATION_CLOSED", `The quotation is already ${row.quotation.status}`);
    if (!approve && !comment) throw new BusinessError("REASON_REQUIRED", "Say why the credit is refused");
    await notify(tx, {
      type: "B2B_CREDIT", title: `Credit on ${row.quotation.quotationNo} ${approve ? "approved" : "refused"}`,
      description: comment ?? (approve ? "The credit counts towards the total." : "Refused."),
      link: `/quotations?open=${row.quotation.id}`, createdBy: actor.userId, userIds: [row.createdBy],
    });
    return tx.quotationPayment.update({
      where: { id: paymentId },
      data: { status: approve ? "approved" : "rejected", decidedBy: actor.userId, decidedAt: new Date(), decisionComment: comment ?? null },
      select: paymentSelect,
    });
  }, { isolationLevel: "Serializable" });
}

/**
 * Withdraws a row recorded by mistake. A payment or credit only while the
 * quotation is still open — once the total is confirmed covered, it is what
 * the order was made on. A repayment may be withdrawn any time.
 */
export function cancelPayment(db: PrismaClient, paymentId: string, comment: string, actedBy: string) {
  return db.$transaction(async (tx) => {
    const row = await tx.quotationPayment.findUnique({
      where: { id: paymentId }, select: { kind: true, status: true, quotation: { select: { status: true } } },
    });
    if (!row) throw new NotFoundError("Payment");
    if (row.status === "cancelled" || row.status === "rejected") throw new BusinessError("PAYMENT_CLOSED", `This row is already ${row.status}`);
    if (row.kind !== "creditRepayment" && !OPEN.includes(row.quotation.status)) {
      throw new BusinessError("PAYMENT_LOCKED", "The payment was confirmed; it can no longer be withdrawn");
    }
    return tx.quotationPayment.update({
      where: { id: paymentId },
      data: { status: "cancelled", decidedBy: actedBy, decidedAt: new Date(), decisionComment: comment },
      select: paymentSelect,
    });
  });
}

/** Confirms the total is covered — paid and approved credit, exactly — so the order may be made. */
export function confirmPayment(db: PrismaClient, quotationId: string, actedBy: string) {
  return db.$transaction(async (tx) => {
    const { quotationNo, status, summary } = await loadQuotation(tx, quotationId);
    if (!OPEN.includes(status)) throw new BusinessError("QUOTATION_CLOSED", `A ${status} quotation cannot be confirmed`);
    if (summary.total === null) throw new BusinessError("QUOTATION_UNPRICED", `Price every line of ${quotationNo} first`);
    if (summary.creditPending > 0) {
      throw new BusinessError("CREDIT_PENDING", "A credit is still waiting for its approver");
    }
    if (summary.remaining !== 0) {
      throw new BusinessError("NOT_COVERED", `${summary.remaining!.toLocaleString()} is still to be paid or credited on ${quotationNo}`);
    }
    await tx.quotation.update({
      where: { id: quotationId },
      data: { status: "paymentConfirmed", paymentConfirmedBy: actedBy, paymentConfirmedAt: new Date() },
    });
    return summary;
  }, { isolationLevel: "Serializable" });
}

/** Credits waiting for an approver, for the approver's queue. Not their own. */
export async function pendingCredits(db: PrismaClient, actor: { userId: string; roleId: string }) {
  if (!(await signsStep(db, actor.userId, "B2B_CREDIT", 1))) return [];
  return db.quotationPayment.findMany({
    where: { kind: "credit", status: "pendingApproval", createdBy: { not: actor.userId }, quotation: { status: { in: ["draft", "sent"] } } },
    orderBy: { createdAt: "asc" },
    select: { ...paymentSelect, quotation: { select: { id: true, quotationNo: true, client: { select: { name: true } } } } },
  });
}

/** Whether anything live is recorded against a quotation — which freezes its lines and its status. */
export async function hasLivePayments(db: Db, quotationId: string) {
  return (await db.quotationPayment.count({
    where: { quotationId, status: { in: ["recorded", "pendingApproval", "approved"] } },
  })) > 0;
}

/* ------------------------------------------------------------------------ */
/* Payment modes                                                             */
/* ------------------------------------------------------------------------ */

const modeSelect = {
  id: true, name: true, description: true, requiresReference: true, status: true, createdAt: true, updatedAt: true,
} satisfies Prisma.PaymentModeSelect;

export class PaymentModeRepository {
  constructor(private db: PrismaClient) {}

  list(query: z.infer<typeof paymentModeListQuerySchema>) {
    const where: Prisma.PaymentModeWhereInput = {
      ...(query.status && { status: query.status }),
      ...(query.search && { OR: [{ name: { contains: query.search } }, { description: { contains: query.search } }] }),
    };
    return this.db.$transaction([
      this.db.paymentMode.findMany({ ...paginationArgs(query), where, select: modeSelect, orderBy: sortedBy("PaymentMode", query, [{ name: "asc" }, { id: "asc" }])}),
      this.db.paymentMode.count({ where }),
    ]);
  }

  create(input: z.infer<typeof paymentModeSchema>, createdBy: string) {
    return this.unique(input.name, () => this.db.paymentMode.create({
      data: { name: input.name, description: input.description ?? null, requiresReference: input.requiresReference, createdBy },
      select: modeSelect,
    }));
  }

  async update(id: string, input: z.infer<typeof paymentModeSchema>) {
    if (!(await this.db.paymentMode.findUnique({ where: { id }, select: { id: true } }))) throw new NotFoundError("Payment mode");
    return this.unique(input.name, () => this.db.paymentMode.update({
      where: { id },
      data: { name: input.name, description: input.description ?? null, requiresReference: input.requiresReference },
      select: modeSelect,
    }));
  }

  /** Retired, not deleted: payments already made in it still name it. */
  async toggle(id: string) {
    const mode = await this.db.paymentMode.findUnique({ where: { id }, select: { status: true } });
    if (!mode) throw new NotFoundError("Payment mode");
    return this.db.paymentMode.update({
      where: { id }, data: { status: mode.status === "active" ? "inactive" : "active" }, select: modeSelect,
    });
  }

  private async unique<T>(name: string, write: () => Promise<T>) {
    try {
      return await write();
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ConflictError("MODE_TAKEN", `A payment mode called "${name}" already exists`);
      }
      throw error;
    }
  }
}
