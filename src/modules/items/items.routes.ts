import type { FastifyPluginAsync } from "fastify";
import { created, success } from "../../shared/http/index.js";
import { idParamsSchema, paginationQuerySchema, parseInput } from "../../shared/validation/index.js";
import { ItemsService } from "./items.service.js";
import { ItemsRepository } from "./items.repository.js";
import { createItemSchema, createUnitSchema, itemCatalogueQuerySchema } from "./items.schema.js";
import { ItemsCatalogue } from "./items-catalogue.js";
import { ItemsImporter } from "./items.import.js";
import { sheetImportSchema } from "../../shared/import/sheet-import.js";

const routes: FastifyPluginAsync = async (app) => {
  const service = new ItemsService(new ItemsRepository(app.prisma), app.config);
  app.get("/", { preHandler: [app.authenticate, app.authorize("items.read","stockout.orders.create", "items.manage")] }, async (request) =>
    success(await service.list()));
  // Static paths, registered before `/:id` reads them as an id.
  const catalogue = new ItemsCatalogue(app.prisma);
  const importer = new ItemsImporter(app.prisma);
  // Also the filters of the Item units, Item prices, Order Pricing pages and the P.O and transfer forms.
  app.get("/groups", { preHandler: [app.authenticate, app.authorize("items.read", "items.manage", "item.units.read", "item.price.read", "lubbay.order.pricing.read", "lubbay.order.pricing.manage", "lubbay.stock.read", "lubbay.stock.manage", "lubbay.receipts.create", "lubbay.receipts.edit", "lubbay.receipts.manage", "lubbay.transfers.create", "lubbay.transfers.edit", "lubbay.transfers.manage")] }, async () =>
    success(await catalogue.groups()));
  // Every Class › Item › Category name, for the import template's drop-downs.
  app.get("/names", { preHandler: [app.authenticate, app.authorize("items.read", "items.create", "items.manage")] }, async () =>
    success(await catalogue.names()));
  app.get("/catalogue", { preHandler: [app.authenticate, app.authorize("items.read", "items.manage")] }, async (request) =>
    success(await catalogue.list(parseInput(itemCatalogueQuerySchema, request.query))));
  app.post("/import", { preHandler: [app.authenticate, app.authorize("items.create", "items.manage")] }, async (request) =>
    success(await importer.run(parseInput(sheetImportSchema, request.body))));
  app.get("/:id", { preHandler: [app.authenticate, app.authorize("items.read", "items.manage")] }, async (request) =>
    success(await service.find(parseInput(idParamsSchema, request.params).id)));
  app.post("/", { preHandler: [app.authenticate, app.authorize("items.create", "items.manage")] }, async (request, reply) =>
    created(reply, await service.create(parseInput(createItemSchema, request.body))));

    app.put("/:id", { preHandler: [app.authenticate, app.authorize("items.edit", "items.manage")] }, async (request, reply) =>
    created(reply, await service.update(parseInput(idParamsSchema, request.params).id, parseInput(createItemSchema, request.body))));

     app.put("/status/:id", { preHandler: [app.authenticate, app.authorize("items.edit", "items.manage")] }, async (request, reply) =>
    created(reply, await service.updateItemStatus(parseInput(idParamsSchema, request.params).id)));

    app.get("/units", { preHandler: [app.authenticate, app.authorize("units.read", "units.manage")] }, async (request, reply) =>
      success(await service.listUnits()));

    app.get("/units/:id", { preHandler: [app.authenticate, app.authorize("items.read", "items.manage")] }, async (request, reply) =>
      success(await service.findUnit(parseInput(idParamsSchema, request.params).id)));

     app.post("/units", { preHandler: [app.authenticate, app.authorize("units.create", "units.manage")] }, async (request, reply) =>
      created(reply,await service.createUnit(parseInput(createUnitSchema, request.body))));

     app.put("/units/:id", { preHandler: [app.authenticate, app.authorize("units.read", "units.manage")] }, async (request, reply) =>
      created(reply, await service.updateUnit(parseInput(idParamsSchema, request.params).id, parseInput(createUnitSchema, request.body))));

     app.put("/units/status/:id", { preHandler: [app.authenticate, app.authorize("units.read", "units.manage")] }, async (request, reply) =>
      created(reply, await service.updateUnitStatus(parseInput(idParamsSchema, request.params).id)));

};

export default routes;
