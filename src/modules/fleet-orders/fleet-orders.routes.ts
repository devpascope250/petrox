import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { created, success } from "../../shared/http/index.js";
import { idParamsSchema, parseInput, uuidSchema } from "../../shared/validation/index.js";
import { readMobileForm } from "../mobile/transactions/transaction-form.js";
import { FleetOrders, fleetBodySchema, fleetCancelSchema, fleetListSchema, type FleetActor } from "./fleet-orders.js";

/**
 * `/api/v1/fleet-orders` — Fleet Orders (module FLEET_ORDERS, prefix `fleet.orders`).
 * A client's own users (clientAdmin / clientUser) see and make only their
 * company's orders; head office sees all. Reading `read`; making `create`;
 * approving `approve`; `manage` does all, and cancels any order.
 */
export const fleetOrderRoutes: FastifyPluginAsync = async (app) => {
  const orders = new FleetOrders(app.prisma);
  const read = app.authorize("fleet.orders.read", "fleet.orders.create", "fleet.orders.approve", "fleet.orders.manage");
  const make = app.authorize("fleet.orders.create", "fleet.orders.manage");
  const approve = app.authorize("fleet.orders.approve", "fleet.orders.manage");
  const id = (request: { params: unknown }) => parseInput(idParamsSchema, request.params).id;
  const actor = (request: FastifyRequest): FleetActor => {
    const u = request.contextUser!;
    return { userId: u.userId, position: u.position ?? null, clientId: u.clientId ?? null, permissions: u.permissions };
  };

  app.get("/", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await orders.list(parseInput(fleetListSchema, request.query), actor(request))));
  app.get("/pickers", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await orders.pickers(actor(request), parseInput(z.object({ clientId: uuidSchema.optional() }), request.query).clientId)));
  app.get("/:id", { preHandler: [app.authenticate, read] }, async (request) => success(await orders.find(id(request), actor(request))));

  // JSON, or multipart with the order paper in `document` and the trucks as a JSON string in `lines`.
  app.post("/", { preHandler: [app.authenticate, make] }, async (request, reply) => {
    let raw: Record<string, unknown> = request.body as Record<string, unknown>;
    let discard: (() => Promise<void>) | null = null;
    if (request.isMultipart()) {
      const form = await readMobileForm(request, [{ field: /^document$/, kind: "document" }], 1);
      discard = form.discard;
      raw = { ...form.fields, lines: form.fields.lines ? JSON.parse(form.fields.lines) : [], ...(form.files.document ? { documentUrl: form.files.document } : {}) };
    }
    try {
      return created(reply, await orders.create(parseInput(fleetBodySchema, raw), actor(request)));
    } catch (error) {
      await discard?.();
      throw error;
    }
  });
  app.post("/:id/approve", { preHandler: [app.authenticate, approve] }, async (request) => success(await orders.approve(id(request), actor(request))));
  app.post("/:id/cancel", { preHandler: [app.authenticate, make] }, async (request) =>
    success(await orders.cancel(id(request), parseInput(fleetCancelSchema, request.body).reason, actor(request))));
};
