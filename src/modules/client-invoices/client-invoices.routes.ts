import { invoicePdf } from "./invoice-pdf.js";
import { unblockCredit } from "./credit-standing.js";
import { ClientLoans, loansQuerySchema, statementQuerySchema } from "./client-loans.js";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { registerApprovalHandler } from "../approvals/approvals.js";
import { parseWalletMovementMultipart } from "../client-wallets/client-wallet-upload.js";
import { created, success } from "../../shared/http/index.js";
import { idParamsSchema, parseInput, uuidSchema } from "../../shared/validation/index.js";
import {
  ClientInvoices, cancelSchema, invoiceBodySchema, invoiceListSchema, lineRejectSchema, paymentBodySchema, paymentListSchema,
  periodSchema, rejectSchema, signSchema, termsSchema, useAdvanceSchema,
} from "./client-invoices.js";

/**
 * `/api/v1/client-invoices` — Client Invoices (module CLIENT_INVOICES, prefix `client.invoices`).
 * Reading is `client.invoices.read`; making an invoice `create`; recording a
 * payment `pay`; setting a client's terms `edit`; cancelling another's `manage`.
 * Verify and Approve are not permissions: they are being that step's approver
 * (General Settings › Approvals, Client invoices).
 */
export const clientInvoiceRoutes: FastifyPluginAsync = async (app) => {
  const invoices = new ClientInvoices(app.prisma);
  const loans = new ClientLoans(app.prisma);
  registerApprovalHandler("CLIENT_INVOICE", invoices.handler());
  // Its approvers (Approvals page) may read what they sign, as may anyone with a read permission.
  const read = app.authorizeOrApprover("CLIENT_INVOICE", "client.invoices.read", "client.invoices.create", "client.invoices.pay", "client.invoices.manage", "invoice.payment.read", "invoice.payment.create");
  const make = app.authorize("client.invoices.create", "client.invoices.manage");
  const pay = app.authorize("client.invoices.pay", "client.invoices.manage", "invoice.payment.create");
  const terms = app.authorize("client.invoices.edit", "client.invoices.manage", "clients.edit");
  const id = (request: { params: unknown }) => parseInput(idParamsSchema, request.params).id;
  const user = (request: { contextUser?: { userId: string } | null }) => request.contextUser!.userId;

  app.get("/", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await invoices.list(parseInput(invoiceListSchema, request.query), user(request))));
  app.get("/clients", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await invoices.clients(parseInput(z.object({ search: z.string().max(80).optional() }), request.query).search)));
  app.get("/accounts/:clientId", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await invoices.account(parseInput(z.object({ clientId: uuidSchema }), request.params).clientId)));
  app.put("/accounts/:clientId/terms", { preHandler: [app.authenticate, terms] }, async (request) =>
    success(await invoices.setTerms(parseInput(z.object({ clientId: uuidSchema }), request.params).clientId, parseInput(termsSchema, request.body))));
  // Lifts an overdue block by hand; the note says why (paid, promised, agreed).
  app.post("/accounts/:clientId/unblock", { preHandler: [app.authenticate, terms] }, async (request) => {
    const { clientId } = parseInput(z.object({ clientId: uuidSchema }), request.params);
    const { note } = parseInput(z.object({ note: z.string().trim().min(3).max(500) }), request.body);
    await unblockCredit(app.prisma, clientId, user(request), note);
    return success(await invoices.account(clientId));
  });
  app.get("/preview", { preHandler: [app.authenticate, make] }, async (request) =>
    success(await invoices.preview(parseInput(periodSchema, request.query))));

  // Loan Report (old All Credit Report(s)) and one client's credit statement (old Client uninvoiced statement).
  app.get("/loans", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await loans.report(parseInput(loansQuerySchema, request.query))));
  app.get("/loans/statement", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await loans.statement(parseInput(statementQuerySchema, request.query))));

  app.get("/payments", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await invoices.payments(parseInput(paymentListSchema, request.query))));
  app.get("/payments/:id", { preHandler: [app.authenticate, read] }, async (request) => success(await invoices.payment(id(request))));
  // The proof may come as a file (multipart, field `slip`) or as a path already uploaded.
  app.post("/payments", { preHandler: [app.authenticate, pay] }, async (request, reply) => {
    const raw = request.isMultipart() ? await parseWalletMovementMultipart(request) : (request.body as Record<string, unknown>);
    const { supportingDocUrl, invoiceIds, ...rest } = raw as Record<string, unknown>;
    const ids = typeof invoiceIds === "string" ? (invoiceIds ? JSON.parse(invoiceIds) : []) : invoiceIds;
    const body = parseInput(paymentBodySchema, { ...rest, invoiceIds: ids ?? [], ...(supportingDocUrl ? { documentUrl: supportingDocUrl } : {}) });
    return created(reply, await invoices.pay(body, user(request)));
  });

  // The Invoice Payment page (old dash?tab=newpytinvo).
  app.get("/desk/:clientId", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await invoices.desk(parseInput(z.object({ clientId: uuidSchema }), request.params).clientId)));
  app.post("/desk/pay", { preHandler: [app.authenticate, pay] }, async (request, reply) => {
    const raw = request.isMultipart() ? await parseWalletMovementMultipart(request) : (request.body as Record<string, unknown>);
    const { supportingDocUrl, invoiceId, ...rest } = raw as Record<string, unknown>;
    const body = parseInput(paymentBodySchema, { ...rest, source: "account", invoiceIds: invoiceId ? [invoiceId] : [], ...(supportingDocUrl ? { documentUrl: supportingDocUrl } : {}) });
    return created(reply, await invoices.payInvoice(body, user(request)));
  });
  app.post("/desk/use-advance", { preHandler: [app.authenticate, pay] }, async (request, reply) =>
    created(reply, await invoices.useAdvance(parseInput(useAdvanceSchema, request.body), user(request))));

  app.get("/:id", { preHandler: [app.authenticate, read] }, async (request) => success(await invoices.find(id(request))));
  // The payment request the client is sent, as the old system printed it.
  app.get("/:id/pdf", { preHandler: [app.authenticate, read] }, async (request, reply) => {
    const invoice = await invoices.find(id(request));
    return reply.header("Content-Type", "application/pdf").header("Content-Disposition", `attachment; filename="${invoice.invoiceNo.replace(/[^\w.-]+/g, "_")}.pdf"`)
      .send(await invoicePdf(app.prisma as unknown as PrismaClient, invoice));
  });
  app.post("/", { preHandler: [app.authenticate, make] }, async (request, reply) =>
    created(reply, await invoices.create(parseInput(invoiceBodySchema, request.body), user(request))));
  app.post("/:id/sign", { preHandler: [app.authenticate] }, async (request) => {
    const body = parseInput(signSchema, request.body);
    return success(await invoices.sign(id(request), body.step, user(request), body.comment));
  });
  app.post("/:id/reject", { preHandler: [app.authenticate] }, async (request) => {
    const body = parseInput(rejectSchema, request.body);
    return success(await invoices.reject(id(request), body.step, user(request), body.comment));
  });
  app.post("/:id/lines/:lineId/reject", { preHandler: [app.authenticate] }, async (request) => {
    const params = parseInput(z.object({ id: uuidSchema, lineId: uuidSchema }), request.params);
    return success(await invoices.rejectLine(params.id, params.lineId, user(request), parseInput(lineRejectSchema, request.body).comment));
  });
  app.post("/:id/cancel", { preHandler: [app.authenticate, make] }, async (request) =>
    success(await invoices.cancel(id(request), parseInput(cancelSchema, request.body).reason, {
      userId: user(request), manages: request.contextUser!.permissions.includes("client.invoices.manage"),
    })));
};
