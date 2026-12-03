import type { FastifyPluginAsync } from "fastify";
import { created, success } from "../../shared/http/index.js";
import { idParamsSchema, parseInput } from "../../shared/validation/index.js";
import { createSiteSchema } from "./sites.schema.js";
import { SiteRepository } from "./sites.repository.js";
import { SitesService } from "./sites.service.js";
import { SiteItems } from "./site-items.js";
import { z } from "zod";
import { uuidSchema } from "../../shared/validation/index.js";

const siteItemsBodySchema = z.object({ itemIds: z.array(uuidSchema).max(200) });
const routes: FastifyPluginAsync = async (app) => {
  const service = new SitesService(new SiteRepository(app.prisma), app.config);
  const siteItems = new SiteItems(app.prisma);

  // What the site sells: Classes or Items, each covering everything under it.
  app.get("/:id/items", { preHandler: [app.authenticate, app.authorize("pss.read", "pss.manage")] }, async (request) =>
    success(await siteItems.of(parseInput(idParamsSchema, request.params).id)));
  app.put("/:id/items", { preHandler: [app.authenticate, app.authorize("pss.edit", "pss.manage")] }, async (request) =>
    success(await siteItems.set(
      parseInput(idParamsSchema, request.params).id,
      parseInput(siteItemsBodySchema, request.body).itemIds,
      request.contextUser?.userId,
    )));
  app.get("/", { preHandler: [app.authenticate, app.authorize("pss.read", "pss.manage")] }, async (request) =>
    success(await service.list(request.contextUser!)));
  app.get("/:id", { preHandler: [app.authenticate, app.authorize("pss.read", "pss.manage")] }, async (request) =>
    success(await service.find(parseInput(idParamsSchema, request.params).id)));
  app.post("/", { preHandler: [app.authenticate, app.authorize("pss.create", "pss.manage")] }, async (request, reply) =>
    created(reply, await service.create(parseInput(createSiteSchema, request.body))));

    app.put("/:id", { preHandler: [app.authenticate, app.authorize("pss.edit", "pss.manage")] }, async (request, reply) =>
    created(reply, await service.update(parseInput(idParamsSchema, request.params).id, parseInput(createSiteSchema, request.body))));

     app.put("/status/:id", { preHandler: [app.authenticate, app.authorize("pss.edit", "pss.manage")] }, async (request, reply) =>
    created(reply, await service.updateStatus(parseInput(idParamsSchema, request.params).id)));

};

export default routes;