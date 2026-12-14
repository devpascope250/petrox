import { sortRowsBy } from "../../shared/pagination/sorting.js";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { success } from "../../shared/http/index.js";
import { paginationQuerySchema, parseInput } from "../../shared/validation/index.js";
import { BusinessError } from "../../utils/errors.js";
import { subsidyCsv, subsidyPdf, subsidyReport } from "./subsidy-report.js";
import { applySubsidies, classifySales, summarise, type TrackingFilter } from "./subsidy-tracking.js";

/**
 * Subsidy transactions — every confirmed POS sale made by a car allowed a
 * subsidy, with a summary at the top, and applying the subsidy to the ones
 * that have none yet (subsidy-tracking.ts).
 *
 *   GET  /subsidy-transactions          ?startDate&endDate&siteId&clientId&itemId&search&state&page&pageSize
 *   GET  /subsidy-transactions/options  sites, allowed clients, products with a subsidy
 *   GET  /subsidy-transactions/pdf, /csv  the same filter: the old "Subsidy Transactions Report" of the sales carrying a subsidy
 *   POST /subsidy-transactions/apply    { ...the same filter, ids? } — ids narrows it to those sales
 */
const filterSchema = z.object({
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
  siteId: z.string().optional(),
  clientId: z.string().optional(),
  itemId: z.string().optional(),
  search: z.string().trim().optional(),
});
const listQuery = paginationQuerySchema.extend({ state: z.enum(["all", "applied", "pending", "noRate"]).default("all") }).merge(filterSchema);
const reportFilter = (query: unknown) => {
  const filter = parseInput(filterSchema, query);
  if (!filter.startDate || !filter.endDate) throw new BusinessError("DATES_REQUIRED", "Choose the days to report");
  return filter;
};
const applyBody = filterSchema.extend({ ids: z.array(z.string()).max(5000).optional() });

const routes: FastifyPluginAsync = async (app) => {
  // The client generated from prisma/schema.prisma, as the repositories take it.
  const db = app.prisma as unknown as PrismaClient;
  const read = app.authorize("subsidy.transactions.read", "subsidy.transactions.manage");

  app.get("/", { preHandler: [app.authenticate, read] }, async (request) => {
    const q = parseInput(listQuery, request.query);
    const rows = await classifySales(db, q as TrackingFilter);
    const listed = q.state === "all" ? rows : rows.filter((r) => r.state === q.state);
    // Worked out in memory, so a column sort is applied here (on a copy: `rows` feeds the summary).
    const sorted = [...listed];
    sortRowsBy(sorted, q);
    const page = sorted.slice((q.page - 1) * q.pageSize, q.page * q.pageSize);
    const details = await db.generalTransaction.findMany({
      where: { id: { in: page.map((r) => r.id) } },
      select: {
        id: true, transactionCode: true, platNumber: true, unitPrice: true, ebmSlipNo: true,
        item: { select: { id: true, name: true } },
        site: { select: { id: true, name: true } },
        client: { select: { id: true, clientCode: true, name: true } },
        user: { select: { id: true, firstName: true, lastName: true } },
        subsidy: { select: { id: true, rate: true } },
      },
    });
    const byId = new Map(details.map((d) => [d.id, d]));
    const totalPages = Math.ceil(listed.length / q.pageSize);
    return success({
      summary: summarise(rows),
      items: page.map((r) => {
        const d = byId.get(r.id)!;
        return {
          id: r.id, transactionCode: d.transactionCode, state: r.state,
          at: r.confirmedAt ?? r.createdAt, plateNo: r.car?.plateNo ?? d.platNumber, carId: r.car?.id ?? null,
          quantity: Number(r.quantity), unitPrice: Number(d.unitPrice), amount: Number(r.amount),
          subsidyRate: Number(r.state === "pending" ? r.proposed!.rate : r.subsidyRate),
          subsidyAmount: Number(r.state === "pending" ? r.proposed!.amount : r.subsidyAmount),
          ebmSlipNo: d.ebmSlipNo,
          item: d.item, site: d.site, client: d.client, user: d.user,
        };
      }),
      pagination: { page: q.page, pageSize: q.pageSize, total: listed.length, totalPages, hasNextPage: q.page < totalPages, hasPreviousPage: q.page > 1 },
    });
  });

  app.get("/options", { preHandler: [app.authenticate, read] }, async () => {
    const [sites, clients, subsidies] = await Promise.all([
      db.tblSite.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
      db.client.findMany({ where: { subsidyAllowed: true }, select: { id: true, clientCode: true, name: true }, orderBy: { name: "asc" } }),
      db.subsidy.findMany({ select: { item: { select: { id: true, name: true } } }, distinct: ["itemId"] }),
    ]);
    return success({ sites, clients, items: subsidies.map((s) => s.item) });
  });

  app.get("/pdf", { preHandler: [app.authenticate, read] }, async (request, reply) =>
    reply.header("Content-Type", "application/pdf").header("Content-Disposition", 'attachment; filename="Subsidy_Transactions.pdf"')
      .send(await subsidyPdf(db, reportFilter(request.query))));
  app.get("/csv", { preHandler: [app.authenticate, read] }, async (request, reply) =>
    reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", 'attachment; filename="Transactions.csv"')
      .send(subsidyCsv(await subsidyReport(db, reportFilter(request.query)))));

  app.post("/apply", { preHandler: [app.authenticate, app.authorize("subsidy.transactions.apply", "subsidy.transactions.manage")] }, async (request) => {
    const body = parseInput(applyBody, request.body);
    if (!body.ids?.length && !body.startDate) {
      throw new BusinessError("DATES_REQUIRED", "Choose the days to apply the subsidy to, or pick the sales");
    }
    let rows = await classifySales(db, body);
    if (body.ids?.length) {
      const wanted = new Set(body.ids);
      rows = rows.filter((r) => wanted.has(r.id));
    }
    const result = await applySubsidies(db, rows);
    request.log.info({ userId: request.contextUser!.userId, ...result, filter: { ...body, ids: body.ids?.length } }, "Subsidy applied to POS sales");
    return success(result);
  });
};

export default routes;
