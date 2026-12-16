import type { FastifyPluginAsync } from "fastify";
import { success } from "../../shared/http/index.js";
import { idParamsSchema, parseInput } from "../../shared/validation/index.js";
import { ebmBodySchema } from "../../shared/ebm/ebm-slip.js";
import { PosTransactionRepository } from "./pos-transaction.repository.js";
import { posTransactionListQuerySchema, posTransactionReportQuerySchema } from "./pos-transaction.schema.js";
import { PosTransactionService } from "./pos-transaction.service.js";

/**
 * The web's read of sales recorded by the POS devices: `/pos-transactions`
 * (a page of sales, with totals), `/pos-transactions/report` (the financial
 * report the PDF is printed from, over everything the filters match) and
 * `/pos-transactions/:id` (one sale in full, pictures included). Guarded by
 * the "POS Transactions" module.
 */
const routes: FastifyPluginAsync = async (app) => {
  const service = new PosTransactionService(
    new PosTransactionRepository(app.prisma, app.config.STATIC_URL ?? app.config.APP_URL),
  );
  const read = app.authorize("pos.transactions.read", "pos.transactions.manage");

  app.get("/", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await service.list(parseInput(posTransactionListQuerySchema, request.query), request.contextUser!)));
  // Before `/:id`, which would otherwise take "report" for an id.
  app.get("/report", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await service.report(parseInput(posTransactionReportQuerySchema, request.query), request.contextUser!)));
  app.get("/clients", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await service.clients(request.contextUser!)));
  app.get("/:id", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await service.find(parseInput(idParamsSchema, request.params).id, request.contextUser!)));
  // The EBM (tax) receipt number, written once the receipt is printed. The only thing of a sale the web may change.
  const ebm = app.authorize("pos.transactions.edit", "pos.transactions.manage", "subsidy.transactions.edit", "subsidy.transactions.manage");
  app.patch("/:id/ebm", { preHandler: [app.authenticate, ebm] }, async (request) => {
    const { id } = parseInput(idParamsSchema, request.params), { ebmSlipNo } = parseInput(ebmBodySchema, request.body);
    const sale = await service.setEbm(id, ebmSlipNo, request.contextUser!);
    request.log.info({ userId: request.contextUser!.userId, transactionId: id, ebmSlipNo }, "EBM number written on a POS sale");
    return success(sale);
  });
};

export default routes;
