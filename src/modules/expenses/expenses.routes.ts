import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { created, success } from "../../shared/http/index.js";
import { idParamsSchema, parseInput, uuidSchema } from "../../shared/validation/index.js";
import { registerApprovalHandler } from "../approvals/approvals.js";
import { readMobileForm } from "../mobile/transactions/transaction-form.js";
import {
  Expenses, budgetSchema, cancelSchema, categorySchema, expenseBodySchema, expenseListSchema, itemSchema, limitSchema, paymentSchema,
  rejectSchema, signSchema,
} from "./expenses.js";

/**
 * `/api/v1/expenses` — Expenses (module EXPENSES, prefix `expenses`).
 * Reading `read`; recording `create`; categories, items, limits and budgets
 * `edit`; paying `pay`; `manage` does all. Verify and Approve are being that
 * step's approver (Approvals page, "Station expenses"). A station's staff see
 * only their station.
 */
export const expenseRoutes: FastifyPluginAsync = async (app) => {
  const expenses = new Expenses(app.prisma);
  registerApprovalHandler("EXPENSE", expenses.handler());
  // Its approvers (Approvals page) may read what they sign, as may anyone with a read permission.
  const read = app.authorizeOrApprover("EXPENSE", "expenses.read", "expenses.create", "expenses.edit", "expenses.pay", "expenses.manage");
  const make = app.authorize("expenses.create", "expenses.manage");
  const settings = app.authorize("expenses.edit", "expenses.manage");
  const pay = app.authorize("expenses.pay", "expenses.manage");
  const id = (request: { params: unknown }) => parseInput(idParamsSchema, request.params).id;
  const actor = (request: FastifyRequest) => request.contextUser!;

  /** JSON, or multipart with files: the named fields become links. */
  async function body(request: FastifyRequest, files: Record<string, string>) {
    if (!request.isMultipart()) return { raw: request.body as Record<string, unknown>, extra: [] as string[], discard: async () => {} };
    const form = await readMobileForm(request, [{ field: /^(document|receipt|additional\d*)$/, kind: "document" }], 8);
    const raw: Record<string, unknown> = { ...form.fields };
    for (const [field, target] of Object.entries(files)) if (form.files[field]) raw[target] = form.files[field];
    const extra = Object.entries(form.files).filter(([k]) => k.startsWith("additional")).map(([, v]) => v);
    return { raw, extra, discard: form.discard };
  }

  app.get("/settings", { preHandler: [app.authenticate, read] }, async (request) => success(await expenses.settings(actor(request))));
  app.post("/categories", { preHandler: [app.authenticate, settings] }, async (request, reply) => created(reply, await expenses.saveCategory(parseInput(categorySchema, request.body))));
  app.put("/categories/:id", { preHandler: [app.authenticate, settings] }, async (request) => success(await expenses.saveCategory(parseInput(categorySchema, request.body), id(request))));
  app.post("/items", { preHandler: [app.authenticate, settings] }, async (request, reply) => created(reply, await expenses.saveItem(parseInput(itemSchema, request.body))));
  app.put("/items/:id", { preHandler: [app.authenticate, settings] }, async (request) => success(await expenses.saveItem(parseInput(itemSchema, request.body), id(request))));
  app.put("/limits", { preHandler: [app.authenticate, settings] }, async (request) => success(await expenses.saveLimit(parseInput(limitSchema, request.body), actor(request).userId)));
  app.post("/budgets", { preHandler: [app.authenticate, settings] }, async (request, reply) => created(reply, await expenses.saveBudget(parseInput(budgetSchema, request.body))));
  app.put("/budgets/:id", { preHandler: [app.authenticate, settings] }, async (request) => success(await expenses.saveBudget(parseInput(budgetSchema, request.body), id(request))));

  // What the form shows while typing: the item's limit this month and the station's budget, with this amount.
  app.get("/usage", { preHandler: [app.authenticate, read] }, async (request) => {
    const q = parseInput(z.object({ siteId: uuidSchema, itemId: uuidSchema, on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), amount: z.coerce.number().min(0).default(0) }), request.query);
    return success(await expenses.usage(app.prisma, { siteId: q.siteId, itemId: q.itemId, on: new Date(`${q.on}T00:00:00Z`), adding: q.amount }));
  });

  app.get("/", { preHandler: [app.authenticate, read] }, async (request) => success(await expenses.list(parseInput(expenseListSchema, request.query), actor(request))));
  app.get("/:id", { preHandler: [app.authenticate, read] }, async (request) => success(await expenses.find(id(request), actor(request))));
  app.post("/", { preHandler: [app.authenticate, make] }, async (request, reply) => {
    const { raw, discard } = await body(request, { document: "documentUrl" });
    try { return created(reply, await expenses.create(parseInput(expenseBodySchema, raw), actor(request))); }
    catch (error) { await discard(); throw error; }
  });
  app.post("/:id/sign", { preHandler: [app.authenticate] }, async (request) => {
    const b = parseInput(signSchema, request.body);
    return success(await expenses.sign(id(request), b.step, actor(request).userId, b.comment, b.confirmOver));
  });
  app.post("/:id/reject", { preHandler: [app.authenticate] }, async (request) => {
    const b = parseInput(rejectSchema, request.body);
    return success(await expenses.reject(id(request), b.step, actor(request).userId, b.comment));
  });
  app.post("/:id/cancel", { preHandler: [app.authenticate, make] }, async (request) =>
    success(await expenses.cancel(id(request), parseInput(cancelSchema, request.body).reason, actor(request))));
  app.post("/:id/payments", { preHandler: [app.authenticate, pay] }, async (request) => {
    const { raw, extra, discard } = await body(request, { receipt: "receiptUrl" });
    try { return success(await expenses.pay(id(request), parseInput(paymentSchema, raw), extra, actor(request).userId)); }
    catch (error) { await discard(); throw error; }
  });
};
