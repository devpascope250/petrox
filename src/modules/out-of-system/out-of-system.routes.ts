import type { FastifyPluginAsync } from "fastify";
import { created, success } from "../../shared/http/index.js";
import { idParamsSchema, parseInput } from "../../shared/validation/index.js";
import { OutOfSystem, cardsQuerySchema, editSchema, optionsQuerySchema, recordSchema, reportQuerySchema } from "./out-of-system.js";

/**
 * `/api/v1/out-of-system` — New Out Of System (OUT_OF_SYSTEM, `out.of.system`: `create`
 * records) and Out Of System Report (OUT_OF_SYSTEM_REPORT, `out.of.system.report`:
 * `read`, `edit`, `delete`). A site's staff work on their own site only.
 */
export const outOfSystemRoutes: FastifyPluginAsync = async (app) => {
  const oos = new OutOfSystem(app.prisma);
  const record = app.authorize("out.of.system.create", "out.of.system.manage");
  const read = app.authorize("out.of.system.report.read", "out.of.system.report.manage");
  const edit = app.authorize("out.of.system.report.edit", "out.of.system.report.manage");
  const remove = app.authorize("out.of.system.report.delete", "out.of.system.report.manage");
  const actor = (request: { contextUser?: unknown }) => request.contextUser as never;

  app.get("/options", { preHandler: [app.authenticate, record] }, async (request) =>
    success(await oos.options(parseInput(optionsQuerySchema, request.query), actor(request))));
  app.get("/cards", { preHandler: [app.authenticate, record] }, async (request) =>
    success(await oos.cards(parseInput(cardsQuerySchema, request.query).clientId)));
  app.post("/", { preHandler: [app.authenticate, record] }, async (request, reply) =>
    created(reply, await oos.record(parseInput(recordSchema, request.body), actor(request))));
  app.get("/report", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await oos.report(parseInput(reportQuerySchema, request.query), actor(request))));
  app.patch("/:id", { preHandler: [app.authenticate, edit] }, async (request) =>
    success(await oos.edit(parseInput(idParamsSchema, request.params).id, parseInput(editSchema, request.body), actor(request))));
  app.delete("/:id", { preHandler: [app.authenticate, remove] }, async (request) =>
    success(await oos.remove(parseInput(idParamsSchema, request.params).id, actor(request))));
};
