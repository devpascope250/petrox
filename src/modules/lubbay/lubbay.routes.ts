import type { FastifyPluginAsync } from "fastify";
import { created, success } from "../../shared/http/index.js";
import { idParamsSchema, parseInput } from "../../shared/validation/index.js";
import { LubBayReceipts } from "./lubbay-receipts.js";
import { LubBayTransfers } from "./lubbay-transfers.js";
import { LubBayStock } from "./lubbay-stock.js";
import { LubBayStockStatus } from "./lubbay-stock-status.js";
import { ModuleApprovers } from "../approvals/approvals.routes.js";
import { LubBayOrderPrices } from "./lubbay-order-prices.js";
import { LubBaySitePrices } from "./lubbay-site-prices.js";
import { LubBayPoPayments } from "./lubbay-po-payments.js";
import { LubBayCounts } from "./lubbay-counts.js";
import { ebmBodySchema } from "../../shared/ebm/ebm-slip.js";
import { LubBaySales } from "./lubbay-sales.js";
import { LubBayReports } from "./lubbay-reports.js";
import { baySheetData, renderBaySheet } from "./sheets/bay-sheet.js";
import { pisteSheetData, renderPisteSheet } from "./sheets/piste-sheet.js";
import { clientLoans, salesByDay } from "./sheets/monthly-days.js";
import { LubBayTransferReturns } from "./lubbay-transfer-returns.js";
import { LubBayRequisitions } from "./lubbay-requisitions.js";
import { LubBayB2BClients, LubBayB2BOrders, LubBayB2BQuotations } from "./lubbay-b2b.js";
import { readPaymentForm } from "../b2b/quotation-payments.js";
import { documentUrl } from "../../utils/static-url.js";
import {
  cancelBodySchema, deliverBodySchema, listQuerySchema, orderPriceBodySchema,
  orderPriceListQuerySchema, receiptBodySchema, sitePriceBodySchema, sitePriceListQuerySchema, sitePriceRefSchema, receiveBodySchema,
  stockStatusQuerySchema, transferBodySchema,
  paymentBodySchema, paymentListQuerySchema, payableQuerySchema,
  countBodySchema, countListQuerySchema, countSheetQuerySchema,
  saleBodySchema, saleListQuerySchema,
  transferReportQuerySchema, periodReportQuerySchema, yearReportQuerySchema, dayReportQuerySchema, itemSalesReportQuerySchema, dailySalesReportQuerySchema, loansReportQuerySchema,
  returnBodySchema, returnReceiveBodySchema, requisitionBodySchema, requisitionApproveSchema,
  b2bClientBodySchema, b2bClientListQuerySchema, b2bListQuerySchema, b2bQuotationBodySchema, b2bQuotationStatusSchema,
  b2bPaymentBodySchema, b2bOrderBodySchema, b2bReportQuerySchema,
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
    return created(reply, await orderPrices.set(body.itemUnitId, body.price, user(request), body.sellingPrice));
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
    return created(reply, await sitePrices.set(body.siteId, body.itemUnitId, body.price, user(request), body.purchasePrice ?? null));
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
  app.patch("/sales/:id/ebm", { preHandler: [app.authenticate, app.authorize("lubbay.sales.create", "lubbay.sales.edit", "lubbay.sales.manage")] }, async (request) => {
    const { ebmSlipNo } = parseInput(ebmBodySchema, request.body);
    const sale = await sales.setEbm(id(request), ebmSlipNo, request.contextUser!);
    request.log.info({ userId: user(request), saleId: sale.id, ebmSlipNo }, "EBM number written on a bay sale");
    return success(sale);
  });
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
  // The day sheets as the old system printed them, and its two spreadsheets.
  app.get("/reports/day-sheet/pdf", { preHandler: [app.authenticate, reportRead] }, async (request, reply) => {
    const pdf = await renderBaySheet(await baySheetData(app.prisma, parseInput(dayReportQuerySchema, request.query), request.contextUser!));
    return reply.header("Content-Type", "application/pdf").header("Content-Disposition", 'attachment; filename="Feuille de Tour - Bay.pdf"').send(pdf);
  });
  app.get("/reports/day-sheet-piste/pdf", { preHandler: [app.authenticate, reportRead] }, async (request, reply) => {
    const pdf = await renderPisteSheet(await pisteSheetData(app.prisma, parseInput(dayReportQuerySchema, request.query), request.contextUser!));
    return reply.header("Content-Type", "application/pdf").header("Content-Disposition", 'attachment; filename="feuille_de_tour_piste.pdf"').send(pdf);
  });
  app.get("/reports/sales-by-day", { preHandler: [app.authenticate, reportRead] }, async (request) =>
    success(await salesByDay(app.prisma, parseInput(dailySalesReportQuerySchema, request.query), request.contextUser!)));
  app.get("/reports/client-loans", { preHandler: [app.authenticate, reportRead] }, async (request) =>
    success(await clientLoans(app.prisma, parseInput(loansReportQuerySchema, request.query), request.contextUser!)));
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

  // Requisitions: a site asks central for stock it holds; a LUBBAY_REQUISITION approver approves
  // (quantities may change, with a reason) or rejects; its one transfer sends what was approved.
  const requisitions = new LubBayRequisitions(app.prisma);
  const reqRead = app.authorize("lubbay.requisitions.read", "lubbay.requisitions.create", "lubbay.requisitions.manage", "lubbay.transfers.create", "lubbay.transfers.manage");
  const reqWrite = app.authorize("lubbay.requisitions.create", "lubbay.requisitions.manage");
  app.get("/requisitions", { preHandler: [app.authenticate, reqRead] }, async (request) =>
    success(await requisitions.list(parseInput(listQuerySchema, request.query), request.contextUser!)));
  // Approved, not yet transferred: the transfer form's "From requisition".
  app.get("/requisitions/sites", { preHandler: [app.authenticate, reqRead] }, async () => success(await sitePrices.sites()));
  app.get("/requisitions/to-transfer", { preHandler: [app.authenticate, app.authorize("lubbay.transfers.create", "lubbay.transfers.manage")] }, async (request) =>
    success(await requisitions.toTransfer(parseInput(siteQuery, request.query).siteId)));
  app.get("/requisitions/options", { preHandler: [app.authenticate, reqWrite] }, async (request) => {
    const siteId = parseInput(siteQuery, request.query).siteId ?? request.contextUser!.siteId;
    if (!siteId) return success({ items: [] });
    return success(await requisitions.options(siteId, request.contextUser!));
  });
  app.get("/requisitions/:id", { preHandler: [app.authenticate, reqRead] }, async (request) =>
    success(await requisitions.find(id(request), request.contextUser!)));
  app.post("/requisitions", { preHandler: [app.authenticate, reqWrite] }, async (request, reply) =>
    created(reply, await requisitions.create(parseInput(requisitionBodySchema, request.body), request.contextUser!)));
  app.put("/requisitions/:id", { preHandler: [app.authenticate, reqWrite] }, async (request) =>
    success(await requisitions.update(id(request), parseInput(requisitionBodySchema, request.body), request.contextUser!)));
  app.post("/requisitions/:id/cancel", { preHandler: [app.authenticate, reqWrite] }, async (request) =>
    success(await requisitions.cancel(id(request), parseInput(cancelBodySchema, request.body).reason, request.contextUser!)));
  // Deciding is checked against ModuleApprover LUBBAY_REQUISITION inside, not against a permission.
  app.post("/requisitions/:id/approve", { preHandler: [app.authenticate, reqRead] }, async (request) =>
    success(await requisitions.approve(id(request), parseInput(requisitionApproveSchema, request.body), user(request))));
  app.post("/requisitions/:id/reject", { preHandler: [app.authenticate, reqRead] }, async (request) =>
    success(await requisitions.reject(id(request), parseInput(cancelBodySchema, request.body).reason, user(request))));

  // Transfer Returns: a site sends back a received transfer (whole or by item, with reasons);
  // central must receive it — nothing goes back into stock by itself.
  const returns = new LubBayTransferReturns(app.prisma);
  const returnRead = app.authorize("lubbay.transfer.returns.read", "lubbay.transfer.returns.create", "lubbay.transfer.returns.receive", "lubbay.transfer.returns.manage");
  const returnWrite = app.authorize("lubbay.transfer.returns.create", "lubbay.transfer.returns.manage");
  const returnEdit = app.authorize("lubbay.transfer.returns.edit", "lubbay.transfer.returns.manage");
  app.get("/transfer-returns", { preHandler: [app.authenticate, returnRead] }, async (request) =>
    success(await returns.list(parseInput(listQuerySchema, request.query), request.contextUser!)));
  app.get("/transfer-returns/:id", { preHandler: [app.authenticate, returnRead] }, async (request) =>
    success(await returns.find(id(request), request.contextUser!)));
  // What each line of a received transfer can still go back.
  app.get("/transfers/:id/returnable", { preHandler: [app.authenticate, returnWrite] }, async (request) =>
    success(await returns.options(id(request), request.contextUser!)));
  app.post("/transfer-returns", { preHandler: [app.authenticate, returnWrite] }, async (request, reply) =>
    created(reply, await returns.create(parseInput(returnBodySchema, request.body), request.contextUser!)));
  app.put("/transfer-returns/:id", { preHandler: [app.authenticate, returnWrite] }, async (request) =>
    success(await returns.update(id(request), parseInput(returnBodySchema, request.body), request.contextUser!)));
  app.post("/transfer-returns/:id/send", { preHandler: [app.authenticate, returnWrite] }, async (request) =>
    success(await returns.send(id(request), request.contextUser!)));
  app.post("/transfer-returns/:id/receive", { preHandler: [app.authenticate, app.authorize("lubbay.transfer.returns.receive", "lubbay.transfer.returns.manage")] }, async (request) =>
    success(await returns.receive(id(request), parseInput(returnReceiveBodySchema, request.body), request.contextUser!)));
  app.post("/transfer-returns/:id/cancel", { preHandler: [app.authenticate, app.authorize("lubbay.transfer.returns.create", "lubbay.transfer.returns.edit", "lubbay.transfer.returns.manage")] }, async (request) =>
    success(await returns.cancel(id(request), parseInput(cancelBodySchema, request.body).reason, request.contextUser!)));

  // LubBay B2B: its own clients; quotation → paid in full with proof → confirmed → order → approver takes it off central.
  const b2bClients = new LubBayB2BClients(app.prisma);
  const b2bQuotations = new LubBayB2BQuotations(app.prisma);
  const b2bOrders = new LubBayB2BOrders(app.prisma);
  const withProof = <T extends { payments: Array<{ proofUrl: string | null }> }>(row: T) =>
    ({ ...row, payments: row.payments.map((p) => ({ ...p, proofUrl: documentUrl(app.config, p.proofUrl) })) });

  const clientRead = app.authorize("lubbay.b2b.clients.read", "lubbay.b2b.clients.manage");
  app.get("/b2b/clients", { preHandler: [app.authenticate, clientRead] }, async (request) =>
    success(await b2bClients.list(parseInput(b2bClientListQuerySchema, request.query))));
  app.post("/b2b/clients", { preHandler: [app.authenticate, app.authorize("lubbay.b2b.clients.create", "lubbay.b2b.clients.manage")] }, async (request, reply) =>
    created(reply, await b2bClients.create(parseInput(b2bClientBodySchema, request.body))));
  app.put("/b2b/clients/:id", { preHandler: [app.authenticate, app.authorize("lubbay.b2b.clients.edit", "lubbay.b2b.clients.manage")] }, async (request) =>
    success(await b2bClients.update(id(request), parseInput(b2bClientBodySchema, request.body))));
  app.put("/b2b/clients/:id/status", { preHandler: [app.authenticate, app.authorize("lubbay.b2b.clients.edit", "lubbay.b2b.clients.manage")] }, async (request) =>
    success(await b2bClients.toggle(id(request))));

  const quotationRead = app.authorize("lubbay.b2b.quotations.read", "lubbay.b2b.quotations.payment", "lubbay.b2b.quotations.manage",
    "lubbay.b2b.orders.create", "lubbay.b2b.orders.manage");
  const quotationWrite = app.authorize("lubbay.b2b.quotations.create", "lubbay.b2b.quotations.manage");
  const quotationEdit = app.authorize("lubbay.b2b.quotations.edit", "lubbay.b2b.quotations.manage");
  const quotationPay = app.authorize("lubbay.b2b.quotations.payment", "lubbay.b2b.quotations.manage");
  app.get("/b2b/options", { preHandler: [app.authenticate, quotationRead] }, async () => success(await b2bQuotations.options()));
  app.get("/b2b/quotations", { preHandler: [app.authenticate, quotationRead] }, async (request) => {
    const page = await b2bQuotations.list(parseInput(b2bListQuerySchema, request.query));
    return success({ ...page, items: page.items.map(withProof) });
  });
  app.get("/b2b/quotations/:id", { preHandler: [app.authenticate, quotationRead] }, async (request) =>
    success(withProof(await b2bQuotations.find(id(request)))));
  app.post("/b2b/quotations", { preHandler: [app.authenticate, quotationWrite] }, async (request, reply) =>
    created(reply, withProof(await b2bQuotations.create(parseInput(b2bQuotationBodySchema, request.body), user(request)))));
  app.put("/b2b/quotations/:id", { preHandler: [app.authenticate, quotationEdit] }, async (request) =>
    success(withProof(await b2bQuotations.update(id(request), parseInput(b2bQuotationBodySchema, request.body)))));
  app.post("/b2b/quotations/:id/status", { preHandler: [app.authenticate, quotationEdit] }, async (request) =>
    success(withProof(await b2bQuotations.changeStatus(id(request), parseInput(b2bQuotationStatusSchema, request.body)))));
  // Multipart, with the proof as `proof`.
  app.post("/b2b/quotations/:id/payments", { preHandler: [app.authenticate, quotationPay] }, async (request, reply) => {
    const { fields, proofUrl } = await readPaymentForm(request);
    return created(reply, withProof(await b2bQuotations.pay(id(request), parseInput(b2bPaymentBodySchema, fields), proofUrl, user(request))));
  });
  app.post("/b2b/payments/:id/cancel", { preHandler: [app.authenticate, quotationPay] }, async (request) =>
    success(withProof(await b2bQuotations.cancelPayment(id(request), parseInput(cancelBodySchema, request.body).reason, user(request)))));
  app.post("/b2b/quotations/:id/confirm-payment", { preHandler: [app.authenticate, quotationPay] }, async (request) =>
    success(withProof(await b2bQuotations.confirmPayment(id(request), user(request)))));

  const orderRead = app.authorize("lubbay.b2b.orders.read", "lubbay.b2b.orders.create", "lubbay.b2b.orders.manage");
  const orderEdit = app.authorize("lubbay.b2b.orders.edit", "lubbay.b2b.orders.manage");
  app.get("/b2b/orders", { preHandler: [app.authenticate, orderRead] }, async (request) =>
    success(await b2bOrders.list(parseInput(b2bListQuerySchema, request.query))));
  app.get("/b2b/orders/:id", { preHandler: [app.authenticate, orderRead] }, async (request) => success(await b2bOrders.find(id(request))));
  app.post("/b2b/orders", { preHandler: [app.authenticate, app.authorize("lubbay.b2b.orders.create", "lubbay.b2b.orders.manage")] }, async (request, reply) =>
    created(reply, await b2bOrders.create(parseInput(b2bOrderBodySchema, request.body), user(request))));
  // Approving and refusing are checked against ModuleApprover LUBBAY_B2B inside, not against a permission.
  app.post("/b2b/orders/:id/approve", { preHandler: [app.authenticate, orderRead] }, async (request) =>
    success(await b2bOrders.approve(id(request), user(request))));
  app.post("/b2b/orders/:id/reject", { preHandler: [app.authenticate, orderRead] }, async (request) =>
    success(await b2bOrders.close(id(request), "rejected", parseInput(cancelBodySchema, request.body).reason, user(request))));
  app.post("/b2b/orders/:id/cancel", { preHandler: [app.authenticate, orderEdit] }, async (request) =>
    success(await b2bOrders.close(id(request), "cancelled", parseInput(cancelBodySchema, request.body).reason, user(request))));
  app.get("/b2b/report", { preHandler: [app.authenticate, app.authorize("lubbay.b2b.reports.read", "lubbay.b2b.reports.manage")] }, async (request) =>
    success(await b2bOrders.report(parseInput(b2bReportQuerySchema, request.query))));
};
