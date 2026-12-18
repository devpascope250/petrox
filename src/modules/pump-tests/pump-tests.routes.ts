import type { FastifyPluginAsync } from "fastify";
import { created, success } from "../../shared/http/index.js";
import { idParamsSchema, parseInput } from "../../shared/validation/index.js";
import { readMobileForm } from "../mobile/transactions/transaction-form.js";
import { PumpTests, pumpTestBodySchema, pumpTestDecideSchema, pumpTestListSchema, pumpTestOptionsSchema, pumpTestUpdateSchema } from "./pump-tests.js";

/**
 * `/api/v1/pump-tests` — Pump Tests (module PUMP_TESTS, prefix `pump.tests`).
 * Reading `read`; recording `create`; correcting a waiting one `edit`;
 * approving or rejecting `manage`. A site's people see only their sites'.
 */
export const pumpTestRoutes: FastifyPluginAsync = async (app) => {
  const tests = new PumpTests(app.prisma);
  const read = app.authorize("pump.tests.read", "pump.tests.create", "pump.tests.edit", "pump.tests.manage");
  const make = app.authorize("pump.tests.create", "pump.tests.manage");
  const edit = app.authorize("pump.tests.edit", "pump.tests.create", "pump.tests.manage");
  const decide = app.authorize("pump.tests.manage");
  const id = (request: { params: unknown }) => parseInput(idParamsSchema, request.params).id;
  /** JSON, or multipart with the photo in `photo`. */
  const form = async (request: Parameters<typeof readMobileForm>[0]) => {
    if (!request.isMultipart()) return { raw: request.body as Record<string, unknown>, discard: async () => {} };
    const f = await readMobileForm(request, [{ field: /^photo$/, kind: "document" }], 1);
    return { raw: { ...f.fields, ...(f.files.photo ? { documentUrl: f.files.photo } : {}) }, discard: f.discard };
  };

  app.get("/", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await tests.list(parseInput(pumpTestListSchema, request.query), request.contextUser!)));
  app.get("/options", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await tests.options(parseInput(pumpTestOptionsSchema, request.query), request.contextUser!)));
  app.get("/:id", { preHandler: [app.authenticate, read] }, async (request) => success(await tests.find(id(request), request.contextUser!)));
  app.post("/", { preHandler: [app.authenticate, make] }, async (request, reply) => {
    const { raw, discard } = await form(request);
    try { return created(reply, await tests.create(parseInput(pumpTestBodySchema, raw), request.contextUser!)); }
    catch (error) { await discard(); throw error; }
  });
  app.put("/:id", { preHandler: [app.authenticate, edit] }, async (request) => {
    const { raw, discard } = await form(request);
    try { return success(await tests.update(id(request), parseInput(pumpTestUpdateSchema, raw), request.contextUser!)); }
    catch (error) { await discard(); throw error; }
  });
  app.post("/:id/decide", { preHandler: [app.authenticate, decide] }, async (request) =>
    success(await tests.decide(id(request), parseInput(pumpTestDecideSchema, request.body), request.contextUser!)));
};
