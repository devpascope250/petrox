import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { created, success } from "../../shared/http/index.js";
import { idParamsSchema, parseInput, uuidSchema } from "../../shared/validation/index.js";
import { registerApprovalHandler } from "../approvals/approvals.js";
import { readMobileForm } from "../mobile/transactions/transaction-form.js";
import { CashReports, bankSchema, cashBodySchema, cashListSchema, decideManySchema, decideSchema, missingSchema, skipSchema } from "./cash-reports.js";

/**
 * `/api/v1/cash-reports` — Cash Reports (module CASH_REPORTS, prefix `cash.reports`).
 * Reading `read`; reporting `create`; skip dates and banks `edit`; `manage`
 * does all those. Approving or rejecting is for the people named for it on the
 * Approvals page ("Cash reports"), who may also read what they decide. A
 * station's staff see only theirs.
 */
export const cashReportRoutes: FastifyPluginAsync = async (app) => {
  const reports = new CashReports(app.prisma);
  registerApprovalHandler("CASH_REPORT", reports.handler());
  const read = app.authorizeOrApprover("CASH_REPORT", "cash.reports.read", "cash.reports.create", "cash.reports.edit", "cash.reports.manage");
  const make = app.authorize("cash.reports.create", "cash.reports.manage");
  const edit = app.authorize("cash.reports.edit", "cash.reports.manage");
  const id = (request: { params: unknown }) => parseInput(idParamsSchema, request.params).id;
  const actor = (request: FastifyRequest) => request.contextUser!;

  app.get("/", { preHandler: [app.authenticate, read] }, async (request) => success(await reports.list(parseInput(cashListSchema, request.query), actor(request))));
  app.get("/missing", { preHandler: [app.authenticate, read] }, async (request) => success(await reports.missing(parseInput(missingSchema, request.query), actor(request))));
  app.get("/pickers", { preHandler: [app.authenticate, read] }, async (request) => success(await reports.pickers(actor(request))));
  app.get("/banks", { preHandler: [app.authenticate, read] }, async () => success(await reports.banks()));
  app.post("/banks", { preHandler: [app.authenticate, edit] }, async (request, reply) => created(reply, await reports.saveBank(parseInput(bankSchema, request.body))));
  app.put("/banks/:id", { preHandler: [app.authenticate, edit] }, async (request) => success(await reports.saveBank(parseInput(bankSchema, request.body), id(request))));
  app.get("/skip-dates", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await reports.skipDates(actor(request), parseInput(z.object({ siteId: uuidSchema.optional() }), request.query).siteId)));
  app.post("/skip-dates", { preHandler: [app.authenticate, edit] }, async (request, reply) => created(reply, await reports.addSkipDates(parseInput(skipSchema, request.body), actor(request))));
  app.delete("/skip-dates/:id", { preHandler: [app.authenticate, edit] }, async (request) => success(await reports.removeSkipDate(id(request), actor(request))));
  app.get("/:id", { preHandler: [app.authenticate, read] }, async (request) => success(await reports.find(id(request), actor(request))));
  // JSON, or multipart with the deposit slip in `slip`.
  app.post("/", { preHandler: [app.authenticate, make] }, async (request, reply) => {
    let raw = request.body as Record<string, unknown>;
    let discard = async () => {};
    if (request.isMultipart()) {
      const form = await readMobileForm(request, [{ field: /^slip$/, kind: "document" }], 1);
      raw = { ...form.fields, ...(form.files.slip ? { documentUrl: form.files.slip } : {}) };
      discard = form.discard;
    }
    try { return created(reply, await reports.create(parseInput(cashBodySchema, raw), actor(request))); }
    catch (error) { await discard(); throw error; }
  });
  // Approvers checked inside: named on the Approvals page, not a role permission.
  app.post("/decide", { preHandler: [app.authenticate] }, async (request) => {
    const b = parseInput(decideManySchema, request.body);
    return success(await reports.decideMany(b.ids, b.decision, b.note, actor(request)));
  });
  app.post("/:id/decide", { preHandler: [app.authenticate] }, async (request) => {
    const b = parseInput(decideSchema, request.body);
    return success(await reports.decide(id(request), b.decision, b.note, actor(request)));
  });
};
