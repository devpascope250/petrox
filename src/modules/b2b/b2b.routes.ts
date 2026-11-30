import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { created, success } from "../../shared/http/index.js";
import { idParamsSchema, parseInput } from "../../shared/validation/index.js";
import { B2BClientRepository } from "./b2b-client.repository.js";
import { B2BOrderRepository } from "./b2b-order.repository.js";
import { QuotationRepository } from "./quotation.repository.js";
import { B2BService } from "./b2b.service.js";
import {
  b2bClientListQuerySchema,
  b2bClientSchema,
  b2bOrderListQuerySchema,
  b2bOrderReasonSchema,
  createB2BOrderSchema,
  quotationListQuerySchema,
  quotationSchema,
  quotationStatusSchema,
} from "./b2b.schema.js";

function serviceFor(app: FastifyInstance) {
  return new B2BService(
    new B2BClientRepository(app.prisma),
    new QuotationRepository(app.prisma),
    new B2BOrderRepository(app.prisma),
  );
}

/** `/api/v1/b2b-clients` — companies we sell to in bond. */
export const b2bClientRoutes: FastifyPluginAsync = async (app) => {
  const service = serviceFor(app);
  const can = (...actions: string[]) =>
    [app.authenticate, app.authorize(...actions.map((action) => `b2b.clients.${action}`), "b2b.clients.manage")];

  app.get("/", { preHandler: can("read") }, async (request) =>
    success(await service.listClients(parseInput(b2bClientListQuerySchema, request.query), request.contextUser!)));
  app.get("/:id", { preHandler: can("read") }, async (request) =>
    success(await service.findClient(parseInput(idParamsSchema, request.params).id, request.contextUser!)));
  app.post("/", { preHandler: can("create") }, async (request, reply) =>
    created(reply, await service.createClient(parseInput(b2bClientSchema, request.body), request.contextUser!)));
  app.put("/:id", { preHandler: can("edit") }, async (request) =>
    success(await service.updateClient(
      parseInput(idParamsSchema, request.params).id, parseInput(b2bClientSchema, request.body), request.contextUser!)));
  /** Active ↔ inactive. There is no delete: its quotations and orders name it. */
  app.patch("/:id/status", { preHandler: can("edit") }, async (request) =>
    success(await service.toggleClient(parseInput(idParamsSchema, request.params).id, request.contextUser!)));
};

/** `/api/v1/quotations` — what we offered a B2B client. */
export const quotationRoutes: FastifyPluginAsync = async (app) => {
  const service = serviceFor(app);
  const can = (...actions: string[]) =>
    [app.authenticate, app.authorize(...actions.map((action) => `quotations.${action}`), "quotations.manage")];

  app.get("/", { preHandler: can("read") }, async (request) =>
    success(await service.listQuotations(parseInput(quotationListQuerySchema, request.query), request.contextUser!)));
  app.get("/:id", { preHandler: can("read") }, async (request) =>
    success(await service.findQuotation(parseInput(idParamsSchema, request.params).id, request.contextUser!)));
  app.post("/", { preHandler: can("create") }, async (request, reply) =>
    created(reply, await service.createQuotation(parseInput(quotationSchema, request.body), request.contextUser!)));
  /** The whole quotation again, lines included — only while draft or sent. */
  app.put("/:id", { preHandler: can("edit") }, async (request) =>
    success(await service.updateQuotation(
      parseInput(idParamsSchema, request.params).id, parseInput(quotationSchema, request.body), request.contextUser!)));
  /** Sent, rejected or cancelled. Accepting is done by making the B2B order. */
  app.patch("/:id/status", { preHandler: can("edit") }, async (request) =>
    success(await service.quotationStatus(
      parseInput(idParamsSchema, request.params).id, parseInput(quotationStatusSchema, request.body), request.contextUser!)));
};

/** `/api/v1/b2b-orders` — fuel going out to another company. */
export const b2bOrderRoutes: FastifyPluginAsync = async (app) => {
  const service = serviceFor(app);
  const can = (...actions: string[]) =>
    [app.authenticate, app.authorize(...actions.map((action) => `b2b.orders.${action}`), "b2b.orders.manage")];

  app.get("/", { preHandler: can("read") }, async (request) =>
    success(await service.listOrders(parseInput(b2bOrderListQuerySchema, request.query), request.contextUser!)));
  app.get("/:id", { preHandler: can("read") }, async (request) =>
    success(await service.findOrder(parseInput(idParamsSchema, request.params).id, request.contextUser!)));
  /** From an open quotation, which becomes accepted. */
  app.post("/", { preHandler: can("create") }, async (request, reply) =>
    created(reply, await service.createOrder(parseInput(createB2BOrderSchema, request.body), request.contextUser!)));
  /** Approving draws the fuel. Its own permission: deciding is not raising. */
  app.patch("/:id/approve", { preHandler: can("approve") }, async (request) =>
    success(await service.approveOrder(parseInput(idParamsSchema, request.params).id, request.contextUser!)));
  app.patch("/:id/reject", { preHandler: can("approve") }, async (request) =>
    success(await service.rejectOrder(
      parseInput(idParamsSchema, request.params).id,
      parseInput(b2bOrderReasonSchema, request.body).comment, request.contextUser!)));
  app.patch("/:id/cancel", { preHandler: can("create", "edit") }, async (request) =>
    success(await service.cancelOrder(
      parseInput(idParamsSchema, request.params).id,
      parseInput(b2bOrderReasonSchema, request.body).comment, request.contextUser!)));
};
