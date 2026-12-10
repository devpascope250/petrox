import type { FastifyPluginAsync } from "fastify";
import { created, success } from "../../shared/http/index.js";
import { idParamsSchema, parseInput } from "../../shared/validation/index.js";
import { TankDips, tankDipBodySchema, tankDipListSchema, tankDipUpdateSchema } from "./tank-dips.js";

/** `/api/v1/tank-dips` — the Tank dips page (module TANK_DIPS, prefix `tank.dips`). */
export const tankDipRoutes: FastifyPluginAsync = async (app) => {
  const dips = new TankDips(app.prisma);
  const read = app.authorize("tank.dips.read", "tank.dips.create", "tank.dips.manage");
  const write = app.authorize("tank.dips.create", "tank.dips.manage");
  app.get("/", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await dips.list(parseInput(tankDipListSchema, request.query), request.contextUser!)));
  app.get("/options", { preHandler: [app.authenticate, read] }, async (request) => success(await dips.options(request.contextUser!)));
  app.post("/", { preHandler: [app.authenticate, write] }, async (request, reply) =>
    created(reply, await dips.create(parseInput(tankDipBodySchema, request.body), request.contextUser!)));
  app.put("/:id", { preHandler: [app.authenticate, app.authorize("tank.dips.edit", "tank.dips.manage")] }, async (request) =>
    success(await dips.update(parseInput(idParamsSchema, request.params).id, parseInput(tankDipUpdateSchema, request.body), request.contextUser!)));
};
