import type { FastifyPluginAsync } from "fastify";
import { success } from "../../shared/http/index.js";
import { parseInput } from "../../shared/validation/parse.js";
import { CentralStockSales, centralStockSalesQuerySchema } from "./central-stock-sales.js";

/** Central Stock Sales (Supply Chain › Central Stock Sales): everything that left central stock. */
const routes: FastifyPluginAsync = async (app) => {
  const sales = new CentralStockSales(app.prisma);
  const read = app.authorize("central.stock.sales.read", "central.stock.sales.manage");
  app.get("/", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await sales.list(parseInput(centralStockSalesQuerySchema, request.query))));
  app.get("/filters", { preHandler: [app.authenticate, read] }, async () => success(await sales.filters()));
};

export default routes;
