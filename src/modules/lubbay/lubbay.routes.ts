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
import { LubBayPoPayments } from "./lubbay-po-payments.js";
import { LubBayCounts } from "./lubbay-counts.js";
import { LubBaySales } from "./lubbay-sales.js";
import { LubBayReports } from "./lubbay-reports.js";
import {
  approverBodySchema, approvalTypes, cancelBodySchema, deliverBodySchema, listQuerySchema, orderPriceBodySchema,
  orderPriceListQuerySchema, receiptBodySchema, sitePriceBodySchema, sitePriceListQuerySchema, sitePriceRefSchema, receiveBodySchema,
  stockStatusQuerySchema, transferBodySchema,
  paymentBodySchema, paymentListQuerySchema, payableQuerySchema,
  countBodySchema, countListQuerySchema, countSheetQuerySchema,
  saleBodySchema, saleListQuerySchema,
  transferReportQuerySchema, periodReportQuerySchema, yearReportQuerySchema, dayReportQuerySchema, itemSalesReportQuerySchema,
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
  const payments = new LubBayPoPayments(app.prisma);
  const counts = new LubBayCounts(app.prisma);
  const sales = new LubBaySales(app.prisma);
  const reports = new LubBayReports(app.prisma);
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

  // Pay PO: paying suppliers for P.Os, in one or more goes.
  const payRead = app.authorize("lubbay.payments.read", "lubbay.payments.manage");
  const payWrite = app.authorize("lubbay.payments.create", "lubbay.payments.manage");
  app.get("/payments", { preHandler: [app.authenticate, payRead] }, async (request) =>
    success(await payments.list(parseInput(paymentListQuerySchema, request.query))));
  app.get("/payments/payable", { preHandler: [app.authenticate, payRead] }, async (request) =>
    success(await payments.payable(parseInput(payableQuerySchema, request.query))));
  app.get("/payments/accounts", { preHandler: [app.authenticate, payRead] }, async () => success(await payments.accounts()));
  app.post("/payments", { preHandler: [app.authenticate, payWrite] }, async (request, reply) =>
    created(reply, await payments.create(parseInput(paymentBodySchema, request.body), user(request))));
  app.post("/payments/:id/cancel", { preHandler: [app.authenticate, app.authorize("lubbay.payments.edit", "lubbay.payments.manage")] }, async (request) =>
    success(await payments.cancel(id(request), parseInput(cancelBodySchema, request.body).reason, user(request))));

  // Stock Evaluation: counts at central or a site; approving adjusts stock (ModuleApprover LUBBAY_COUNT).
  const countRead = app.authorize("lubbay.counts.read", "lubbay.counts.manage");
  const countWrite = app.authorize("lubbay.counts.create", "lubbay.counts.manage");
  const countEdit = app.authorize("lubbay.counts.edit", "lubbay.counts.manage");
  app.get("/counts", { preHandler: [app.authenticate, countRead] }, async (request) =>
    success(await counts.list(parseInput(countListQuerySchema, request.query), request.contextUser!)));
  app.get("/counts/sites", { preHandler: [app.authenticate, countRead] }, async () => success(await sitePrices.sites()));
  app.get("/counts/sheet", { preHandler: [app.authenticate, app.authorize("lubbay.counts.create", "lubbay.counts.edit", "lubbay.counts.manage")] }, async (request) =>
    success(await counts.sheet(parseInput(countSheetQuerySchema, request.query), request.contextUser!)));
  app.get("/counts/:id", { preHandler: [app.authenticate, countRead] }, async (request) => success(await counts.find(id(request), request.contextUser!)));
  app.post("/counts", { preHandler: [app.authenticate, countWrite] }, async (request, reply) =>
    created(reply, await counts.create(parseInput(countBodySchema, request.body), request.contextUser!)));
  app.put("/counts/:id", { preHandler: [app.authenticate, countEdit] }, async (request) =>
    success(await counts.update(id(request), parseInput(countBodySchema, request.body), request.contextUser!)));
  app.post("/counts/:id/approve", { preHandler: [app.authenticate, countRead] }, async (request) =>
    success(await counts.approve(id(request), user(request))));
  app.post("/counts/:id/cancel", { preHandler: [app.authenticate, countEdit] }, async (request) =>
    success(await counts.cancel(id(request), parseInput(cancelBodySchema, request.body).reason, request.contextUser!)));

  // Selling Items: bay sales at a site; approving takes stock (ModuleApprover LUBBAY_SALE).
  const saleRead = app.authorize("lubbay.sales.read", "lubbay.sales.manage");
  const saleWrite = app.authorize("lubbay.sales.create", "lubbay.sales.manage");
  const saleEdit = app.authorize("lubbay.sales.edit", "lubbay.sales.manage");
  // A site-bound seller's own site is used whatever is asked.
  const siteQuery = z.object({ siteId: z.uuid().optional() });
  app.get("/sales", { preHandler: [app.authenticate, saleRead] }, async (request) =>
    success(await sales.list(parseInput(saleListQuerySchema, request.query), request.contextUser!)));
  app.get("/sales/sites", { preHandler: [app.authenticate, saleRead] }, async () => success(await sitePrices.sites()));
  app.get("/sales/options", { preHandler: [app.authenticate, app.authorize("lubbay.sales.create", "lubbay.sales.edit", "lubbay.sales.manage")] }, async (request) =>
    success(await sales.options(parseInput(siteQuery, request.query).siteId, request.contextUser!)));
  app.get("/sales/clients", { preHandler: [app.authenticate, app.authorize("lubbay.sales.create", "lubbay.sales.edit", "lubbay.sales.manage")] }, async (request) =>
    success(await sales.clients(parseInput(z.object({ search: z.string().trim().max(100).optional() }), request.query).search)));
  app.get("/sales/:id", { preHandler: [app.authenticate, saleRead] }, async (request) => success(await sales.find(id(request), request.contextUser!)));
  app.post("/sales", { preHandler: [app.authenticate, saleWrite] }, async (request, reply) =>
    created(reply, await sales.create(parseInput(saleBodySchema, request.body), request.contextUser!)));
  app.put("/sales/:id", { preHandler: [app.authenticate, saleEdit] }, async (request) =>
    success(await sales.update(id(request), parseInput(saleBodySchema, request.body), request.contextUser!)));
  app.post("/sales/:id/approve", { preHandler: [app.authenticate, saleRead] }, async (request) =>
    success(await sales.approve(id(request), user(request))));
  app.post("/sales/:id/cancel", { preHandler: [app.authenticate, saleEdit] }, async (request) =>
    success(await sales.cancel(id(request), parseInput(cancelBodySchema, request.body).reason, request.contextUser!)));

  // Main stock report.
  const reportRead = app.authorize("lubbay.reports.read", "lubbay.reports.manage");
  app.get("/reports/transfers", { preHandler: [app.authenticate, reportRead] }, async (request) =>
    success(await reports.transfers(parseInput(transferReportQuerySchema, request.query), request.contextUser!)));
  app.get("/reports/purchase-orders", { preHandler: [app.authenticate, reportRead] }, async (request) =>
    success(await reports.purchaseOrders(parseInput(periodReportQuerySchema, request.query))));
  app.get("/reports/monthly-receipts", { preHandler: [app.authenticate, reportRead] }, async (request) =>
    success(await reports.monthlyReceipts(parseInput(yearReportQuerySchema, request.query))));
  app.get("/reports/monthly-sales", { preHandler: [app.authenticate, reportRead] }, async (request) =>
    success(await reports.monthlySales(parseInput(yearReportQuerySchema, request.query), request.contextUser!)));
  app.get("/reports/day-sheet", { preHandler: [app.authenticate, reportRead] }, async (request) =>
    success(await reports.daySheet(parseInput(dayReportQuerySchema, request.query), request.contextUser!)));
  app.get("/reports/credits", { preHandler: [app.authenticate, reportRead] }, async (request) =>
    success(await reports.credits(parseInput(periodReportQuerySchema, request.query), request.contextUser!)));
  app.get("/reports/day-sheet-piste", { preHandler: [app.authenticate, reportRead] }, async (request) =>
    success(await reports.daySheetPiste(parseInput(dayReportQuerySchema, request.query), request.contextUser!)));
  app.get("/reports/item-sales", { preHandler: [app.authenticate, reportRead] }, async (request) =>
    success(await reports.itemSales(parseInput(itemSalesReportQuerySchema, request.query), request.contextUser!)));
  app.get("/reports/sites", { preHandler: [app.authenticate, reportRead] }, async () => success(await sitePrices.sites()));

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
