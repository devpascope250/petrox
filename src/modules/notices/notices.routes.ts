import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { success } from "../../shared/http/index.js";
import { idParamsSchema, paginationQuerySchema, parseInput } from "../../shared/validation/index.js";
import { Notices } from "./notices.js";

const listSchema = paginationQuerySchema.extend({ unread: z.enum(["true", "false"]).optional().transform((v) => v === "true") });

/** `/api/v1/notices` — the signed-in person's own notices. No permission: everyone has a bell. */
export const noticeRoutes: FastifyPluginAsync = async (app) => {
  const notices = new Notices(app.prisma);
  const me = (request: { contextUser?: { userId: string } | null }) => request.contextUser!.userId;
  app.get("/", { preHandler: [app.authenticate] }, async (request) => success(await notices.list(me(request), parseInput(listSchema, request.query))));
  app.get("/unread-count", { preHandler: [app.authenticate] }, async (request) => success(await notices.unread(me(request))));
  app.post("/read-all", { preHandler: [app.authenticate] }, async (request) => success(await notices.readAll(me(request))));
  app.post("/:id/read", { preHandler: [app.authenticate] }, async (request) =>
    success(await notices.read(me(request), parseInput(idParamsSchema, request.params).id)));
};
