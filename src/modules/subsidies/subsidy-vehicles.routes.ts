import { sortedBy } from "../../shared/pagination/sorting.js";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { success } from "../../shared/http/index.js";
import { idParamsSchema, paginationQuerySchema, parseInput } from "../../shared/validation/index.js";
import { NotFoundError } from "../../utils/errors.js";

/**
 * Subsidy vehicles — the cars that may earn a subsidy, and the clients they
 * belong to. A car earns one only when **it** and **its client** are both
 * allowed, it is active, and it takes the product being sold (subsidy-rules.ts).
 *
 *   GET   /subsidy-vehicles            cars, with a summary at the top
 *   GET   /subsidy-vehicles/options    clients and products to filter by
 *   PATCH /subsidy-vehicles/allow      { carIds, allowed } — many cars at once
 *   PATCH /subsidy-vehicles/clients/:id { allowed } — the client's own flag
 */
const listQuery = paginationQuerySchema.extend({
  search: z.string().trim().optional(),
  clientId: z.string().optional(),
  itemId: z.string().optional(),
  state: z.enum(["allowed", "notAllowed", "all"]).default("allowed"),
});
const allowBody = z.object({ carIds: z.array(z.string()).min(1).max(5000), allowed: z.boolean() });
const clientBody = z.object({ allowed: z.boolean() });

const routes: FastifyPluginAsync = async (app) => {
  // The client generated from prisma/schema.prisma, as the repositories take it.
  const db = app.prisma as unknown as PrismaClient;
  const read = app.authorize("subsidy.vehicles.read", "subsidy.vehicles.manage");
  const edit = app.authorize("subsidy.vehicles.edit", "subsidy.vehicles.manage");

  app.get("/", { preHandler: [app.authenticate, read] }, async (request) => {
    const q = parseInput(listQuery, request.query);
    const where: Prisma.ClientCarWhereInput = {
      ...(q.clientId ? { clientId: q.clientId } : {}),
      ...(q.itemId ? { itemId: q.itemId } : {}),
      ...(q.state === "allowed" ? { subsidyAllowed: true } : q.state === "notAllowed" ? { subsidyAllowed: false } : {}),
      ...(q.search ? { OR: [
        { plateNo: { contains: q.search } },
        { client: { name: { contains: q.search } } },
        { client: { clientCode: { contains: q.search } } },
      ] } : {}),
    };
    const [total, cars] = await Promise.all([
      db.clientCar.count({ where }),
      db.clientCar.findMany({
        where, ...paginationArgs(q),
        orderBy: sortedBy("ClientCar", q, [{ client: { name: "asc" } }, { plateNo: "asc" }]),
        select: {
          id: true, plateNo: true, status: true, subsidyAllowed: true, tancapacity: true,
          client: { select: { id: true, clientCode: true, name: true, subsidyAllowed: true } },
          item: { select: { id: true, name: true } },
          clientCarCardAssignments: {
            where: { status: "active", unassignedAt: null },
            select: { cardCopy: { select: { id: true, card: { select: { cardNumber: true } }, copyCard: { select: { cardNumber: true } } } } },
          },
        },
      }),
    ]);

    // The summary covers every car, whatever the page and filters.
    const [clientsAllowed, flagged, earning, flaggedNoClient, byProduct] = await Promise.all([
      db.client.count({ where: { subsidyAllowed: true } }),
      db.clientCar.count({ where: { subsidyAllowed: true } }),
      db.clientCar.count({ where: { subsidyAllowed: true, status: "active", client: { subsidyAllowed: true } } }),
      db.clientCar.count({ where: { subsidyAllowed: true, client: { subsidyAllowed: false } } }),
      db.clientCar.groupBy({ by: ["itemId"], where: { subsidyAllowed: true, status: "active", client: { subsidyAllowed: true } }, _count: { _all: true } }),
    ]);
    const items = await db.item.findMany({ where: { id: { in: byProduct.map((p) => p.itemId) } }, select: { id: true, name: true } });

    return success({
      summary: {
        clientsAllowed, carsAllowed: flagged, carsEarning: earning, carsWaitingOnClient: flaggedNoClient,
        byProduct: byProduct.map((p) => ({ itemId: p.itemId, name: items.find((i) => i.id === p.itemId)?.name ?? "", cars: p._count._all }))
          .sort((a, b) => b.cars - a.cars),
      },
      ...paginatedData(cars.map(({ clientCarCardAssignments, tancapacity, ...car }) => ({
        ...car,
        tankCapacity: Number(tancapacity),
        cards: clientCarCardAssignments.map((a) => a.cardCopy.copyCard?.cardNumber ?? a.cardCopy.card?.cardNumber ?? String(a.cardCopy.id)),
        // What the POS will do with this car today.
        earns: car.subsidyAllowed && car.client.subsidyAllowed && car.status === "active",
      })), total, q),
    });
  });

  app.get("/options", { preHandler: [app.authenticate, read] }, async () => {
    const [clients, products] = await Promise.all([
      db.client.findMany({
        where: { clientCars: { some: {} } },
        select: { id: true, clientCode: true, name: true, subsidyAllowed: true },
        orderBy: { name: "asc" },
      }),
      db.clientCar.groupBy({ by: ["itemId"] }),
    ]);
    const items = await db.item.findMany({ where: { id: { in: products.map((p) => p.itemId) } }, select: { id: true, name: true }, orderBy: { name: "asc" } });
    return success({ clients, items });
  });

  app.patch("/allow", { preHandler: [app.authenticate, edit] }, async (request) => {
    const body = parseInput(allowBody, request.body);
    const { count } = await db.clientCar.updateMany({ where: { id: { in: body.carIds } }, data: { subsidyAllowed: body.allowed } });
    request.log.info({ userId: request.contextUser!.userId, cars: count, allowed: body.allowed }, "Subsidy vehicles changed");
    return success({ updated: count });
  });

  app.patch("/clients/:id", { preHandler: [app.authenticate, edit] }, async (request) => {
    const { id } = parseInput(idParamsSchema, request.params);
    const body = parseInput(clientBody, request.body);
    const client = await db.client.findUnique({ where: { id }, select: { id: true } });
    if (!client) throw new NotFoundError("Client");
    await db.client.update({ where: { id }, data: { subsidyAllowed: body.allowed } });
    request.log.info({ userId: request.contextUser!.userId, clientId: id, allowed: body.allowed }, "Client subsidy flag changed");
    return success({ id, subsidyAllowed: body.allowed });
  });
};

export default routes;
