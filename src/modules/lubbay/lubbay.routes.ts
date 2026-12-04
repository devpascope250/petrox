import type { FastifyPluginAsync } from "fastify";
import { created, success } from "../../shared/http/index.js";
import { idParamsSchema, parseInput } from "../../shared/validation/index.js";
import { LubBayReceipts } from "./lubbay-receipts.js";
import { LubBayTransfers } from "./lubbay-transfers.js";
import { LubBayStock } from "./lubbay-stock.js";
import { LubBayStockStatus } from "./lubbay-stock-status.js";
import { ModuleApprovers } from "./lubbay-shared.js";
import { LubBayOrderPrices } from "./lubbay-order-prices.js";
import { LubBaySitePrices } from "./lubbay-site-prices.js";
import {
  approverBodySchema, approvalTypes, cancelBodySchema, deliverBodySchema, listQuerySchema, orderPriceBodySchema,
  orderPriceListQuerySchema, receiptBodySchema, sitePriceBodySchema, sitePriceListQuerySchema, sitePriceRefSchema, receiveBodySchema,
  stockStatusQuerySchema, transferBodySchema,
} from "./lubbay.schema.js";
import { z } from "zod";

/**
 * `/api/v1/lubbay` — the LubBay main stock: Order Pricing, Orders (P.Os and
 * opening stock) into central, and Transfer Items out to the LubBay sites.
 * Routes keep the word "receipts" for Orders.
 */
export const lubBayRoutes: FastifyPluginAsync = async (app) => {
  const stock = new LubBayStock(app.prisma);
  const status = new LubBayStockStatus(app.prisma);
  const receipts = new LubBayReceipts(app.prisma);
  const transfers = new LubBayTransfers(app.prisma);
  const approvers = new ModuleApprovers(app.prisma);
  const orderPrices = new LubBayOrderPrices(app.prisma);
  const sitePrices = new LubBaySitePrices(app.prisma);
  const user = (request: { contextUser?: { userId: string } | null }) => request.contextUser!.userId;
  const id = (request: { params: unknown }) => parseInput(idParamsSchema, request.params).id;

  // Opening / In / Out / Sold / Closing / Valuation for a period, off the ledger.
  app.get("/stock/status", { preHandler: [app.authenticate, app.authorize("lubbay.stock.read", "lubbay.stock.manage")] }, async (request) =>
    success(await status.report(parseInput(stockStatusQuerySchema, request.query), request.contextUser!)));
  app.get("/options", {
    preHandler: [app.authenticate, app.authorize("lubbay.receipts.create", "lubbay.receipts.edit", "lubbay.receipts.manage", "lubbay.transfers.create", "lubbay.transfers.edit", "lubbay.transfers.manage")],
  }, async () => success(await stock.options()));
  // Which approvals the caller holds, so the pages show Approve only to them.
  app.get("/my-approvals", { preHandler: [app.authenticate] }, async (request) => success(await approvers.mine(user(request))));

  const pricingRead = app.authorize("lubbay.order.pricing.read", "lubbay.order.pricing.manage");
  const pricingWrite = app.authorize("lubbay.order.pricing.create", "lubbay.order.pricing.edit", "lubbay.order.pricing.manage");
  app.get("/order-prices", { preHandler: [app.authenticate, pricingRead] }, async (request) =>
    success(await orderPrices.list(parseInput(orderPriceListQuerySchema, request.query))));
  app.get("/order-prices/:id/history", { preHandler: [app.authenticate, pricingRead] }, async (request) =>
    success(await orderPrices.history(id(request))));
  app.post("/order-prices", { preHandler: [app.authenticate, pricingWrite] }, async (request, reply) => {
    const body = parseInput(orderPriceBodySchema, request.body);
    return created(reply, await orderPrices.set(body.itemUnitId, body.price, user(request)));
  });

  // Site Pricing: a site's own selling price for a bay product, over the company Item Price.
  const sitePricingRead = app.authorize("lubbay.site.pricing.read", "lubbay.site.pricing.manage");
  const sitePricingWrite = app.authorize("lubbay.site.pricing.create", "lubbay.site.pricing.edit", "lubbay.site.pricing.manage");
  app.get("/site-prices/sites", { preHandler: [app.authenticate, sitePricingRead] }, async () => success(await sitePrices.sites()));
  app.get("/site-prices", { preHandler: [app.authenticate, sitePricingRead] }, async (request) =>
    success(await sitePrices.list(parseInput(sitePriceListQuerySchema, request.query))));
  app.get("/site-prices/history", { preHandler: [app.authenticate, sitePricingRead] }, async (request) => {
    const ref = parseInput(sitePriceRefSchema, request.query);
    return success(await sitePrices.history(ref.siteId, ref.itemUnitId));
  });
  app.post("/site-prices", { preHandler: [app.authenticate, sitePricingWrite] }, async (request, reply) => {
    const body = parseInput(sitePriceBodySchema, request.body);
    return created(reply, await sitePrices.set(body.siteId, body.itemUnitId, body.price, user(request)));
  });
  app.post("/site-prices/clear", { preHandler: [app.authenticate, sitePricingWrite] }, async (request) => {
    const ref = parseInput(sitePriceRefSchema, request.body);
    return success(await sitePrices.clear(ref.siteId, ref.itemUnitId));
  });

  const receiptRead = app.authorize("lubbay.receipts.read", "lubbay.receipts.receive", "lubbay.receipts.manage");
  const receiptWrite = app.authorize("lubbay.receipts.create", "lubbay.receipts.manage");
  const receiptEdit = app.authorize("lubbay.receipts.edit", "lubbay.receipts.manage");
  app.get("/receipts", { preHandler: [app.authenticate, receiptRead] }, async (request) =>
    success(await receipts.list(parseInput(listQuerySchema, request.query))));
  app.get("/receipts/:id", { preHandler: [app.authenticate, receiptRead] }, async (request) => success(await receipts.find(id(request))));
  app.post("/receipts", { preHandler: [app.authenticate, receiptWrite] }, async (request, reply) =>
    created(reply, await receipts.create(parseInput(receiptBodySchema, request.body), user(request))));
  app.put("/receipts/:id", { preHandler: [app.authenticate, receiptEdit] }, async (request) =>
    success(await receipts.update(id(request), parseInput(receiptBodySchema, request.body))));
  // Approving is checked against ModuleApprover inside, not against a permission.
  app.post("/receipts/:id/approve", { preHandler: [app.authenticate, receiptRead] }, async (request) =>
    success(await receipts.approve(id(request), user(request))));
  // An awaiting P.O arriving at central.
  app.post("/receipts/:id/deliver", { preHandler: [app.authenticate, app.authorize("lubbay.receipts.receive", "lubbay.receipts.manage")] }, async (request) =>
    success(await receipts.deliver(id(request), parseInput(deliverBodySchema, request.body), user(request))));
  app.post("/receipts/:id/cancel", { preHandler: [app.authenticate, receiptEdit] }, async (request) =>
    success(await receipts.cancel(id(request), user(request))));

  const transferRead = app.authorize("lubbay.transfers.read", "lubbay.transfers.receive", "lubbay.transfers.manage");
  const transferWrite = app.authorize("lubbay.transfers.create", "lubbay.transfers.manage");
  const transferEdit = app.authorize("lubbay.transfers.edit", "lubbay.transfers.manage");
  app.get("/transfers", { preHandler: [app.authenticate, transferRead] }, async (request) =>
    success(await transfers.list(parseInput(listQuerySchema, request.query), request.contextUser!)));
  app.get("/transfers/:id", { preHandler: [app.authenticate, transferRead] }, async (request) =>
    success(await transfers.find(id(request), request.contextUser!)));
  app.post("/transfers", { preHandler: [app.authenticate, transferWrite] }, async (request, reply) =>
    created(reply, await transfers.create(parseInput(transferBodySchema, request.body), user(request))));
  app.put("/transfers/:id", { preHandler: [app.authenticate, transferEdit] }, async (request) =>
    success(await transfers.update(id(request), parseInput(transferBodySchema, request.body))));
  app.post("/transfers/:id/approve", { preHandler: [app.authenticate, transferRead] }, async (request) =>
    success(await transfers.approve(id(request), user(request))));
  app.post("/transfers/:id/receive", { preHandler: [app.authenticate, app.authorize("lubbay.transfers.receive", "lubbay.transfers.manage")] }, async (request) =>
    success(await transfers.receive(id(request), parseInput(receiveBodySchema, request.body), request.contextUser!)));
  app.post("/transfers/:id/cancel", { preHandler: [app.authenticate, transferEdit] }, async (request) =>
    success(await transfers.cancel(id(request), parseInput(cancelBodySchema, request.body).reason, request.contextUser!)));
};

/** `/api/v1/module-approvers` — who approves what, per user. */
export const moduleApproverRoutes: FastifyPluginAsync = async (app) => {
  const approvers = new ModuleApprovers(app.prisma);
  const typeQuery = z.object({ type: z.enum(approvalTypes).optional() });
  app.get("/", { preHandler: [app.authenticate, app.authorize("module.approvers.read", "module.approvers.manage")] }, async (request) =>
    success(await approvers.list(parseInput(typeQuery, request.query).type)));
  app.post("/", { preHandler: [app.authenticate, app.authorize("module.approvers.create", "module.approvers.manage")] }, async (request, reply) => {
    const body = parseInput(approverBodySchema, request.body);
    return created(reply, await approvers.add(body.userId, body.type, request.contextUser!.userId));
  });
  app.put("/status/:id", { preHandler: [app.authenticate, app.authorize("module.approvers.edit", "module.approvers.manage")] }, async (request) =>
    success(await approvers.toggle(parseInput(idParamsSchema, request.params).id)));
};
