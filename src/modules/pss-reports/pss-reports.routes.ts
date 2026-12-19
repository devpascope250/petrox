import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { isSiteBound } from "../../shared/auth/context-user.js";
import { success } from "../../shared/http/index.js";
import { parseInput, uuidSchema } from "../../shared/validation/index.js";
import { pisteSheetData, renderPisteSheet } from "../lubbay/sheets/piste-sheet.js";

const daySchema = z.object({
  date: z.coerce.date("Choose the day").transform((d) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00Z`)),
  siteId: uuidSchema.optional(),
});

/**
 * `/api/v1/pss-reports` — PSS Reports (module PSS_REPORTS, prefix `pss.reports`):
 * the old "PSS Report" menu of a forecourt. A site's people see their own
 * station; head office picks one.
 */
export const pssReportRoutes: FastifyPluginAsync = async (app) => {
  const read = app.authorize("pss.reports.read", "pss.reports.manage", "lubbay.reports.read", "lubbay.reports.manage");

  /** The forecourts the reports can be drawn for: stations with a tank. */
  app.get("/sites", { preHandler: [app.authenticate, read] }, async (request) => {
    const actor = request.contextUser!;
    return success(await app.prisma.tblSite.findMany({
      where: { tblCuves: { some: {} }, ...(isSiteBound(actor) ? { id: actor.siteId ?? "-" } : {}) },
      select: { id: true, name: true }, orderBy: { name: "asc" },
    }));
  });

  /** Feuille de Tour – Piste, as the old system printed it. */
  app.get("/piste/pdf", { preHandler: [app.authenticate, read] }, async (request, reply) => {
    const pdf = await renderPisteSheet(await pisteSheetData(app.prisma, parseInput(daySchema, request.query), request.contextUser!));
    return reply.header("Content-Type", "application/pdf").header("Content-Disposition", 'attachment; filename="feuille_de_tour_piste.pdf"').send(pdf);
  });
};
