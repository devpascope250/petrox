import fp from "fastify-plugin";
import { forbidden, unauthorized } from "../utils/errors.js";
import { AuthRepository } from "../modules/auth/auth.repository.js";
import type { ApprovalType } from "../../prisma/generated/prisma/client.js";

export default fp(async (app) => {
  app.decorateRequest("contextUser", null);
  const authRepo = new AuthRepository(app.prisma)
  app.decorate("authenticate", async function (request) {
    try {
      await request.jwtVerify();
      const user = await authRepo.findUserById(request.user.sub);
      if(!user) throw unauthorized();
      const permissions = user?.role ? user.role.permissions.map((item) => item.permission.code) : null;
      const siteId = (user?.sites && user?.sites?.length > 0) ? user.sites[0].siteId : null;
      // A view-as session works only while it is open and its admin is still
      // an active super admin: ending it, or demoting the admin, stops it at once.
      let impersonation: { sessionId: string; adminId: string } | null = null;
      if (request.user.imp) {
        const session = await app.prisma.impersonationSession.findUnique({
          where: { id: request.user.imp },
          select: { id: true, adminId: true, userId: true, endedAt: true, expiresAt: true, admin: { select: { isActive: true, position: true } } },
        });
        if (!session || session.userId !== user.id || session.endedAt || session.expiresAt <= new Date()
          || !session.admin.isActive || session.admin.position !== "superAdmin") throw unauthorized();
        impersonation = { sessionId: session.id, adminId: session.adminId };
      }
      request.contextUser = {
        impersonation,
        userId: request.user.sub,
        roleId: request.user.roleId,
        role: request.user.role,
        permissions: (permissions as readonly string[]),
        position: user.position,
        clientId: user?.clientId,
        siteId: siteId
      };
    } catch {
      throw unauthorized("Invalid or expired access token");
    }
  });
  // Every saving request made while viewing as someone is kept against the
  // session, whatever its outcome: the admin's trail of what they did as whom.
  app.addHook("onResponse", async (request, reply) => {
    const imp = request.contextUser?.impersonation;
    if (!imp || ["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
    try {
      await app.prisma.impersonationAction.create({
        data: { sessionId: imp.sessionId, method: request.method, path: request.url.split("?")[0].slice(0, 500), statusCode: reply.statusCode },
      });
    } catch (error) {
      request.log.error({ error }, "could not log a view-as action");
    }
  });

 function hasPermission(
  userPermissions: readonly string[],
  requiredPermission: string
): boolean {
  if (userPermissions.includes(requiredPermission)) {
    return true;
  }

  const parts = requiredPermission.split(".");

  if (parts.length < 2) {
    return false;
  }

  const resource = parts.slice(0, -1).join(".");
  const managePermission = `${resource}.manage`;

  return userPermissions.includes(managePermission);
}

const CLIENT_POSITIONS: readonly string[] = ["clientAdmin", "clientUser"];
app.decorate("staff", async function (request) {
  if (!request.contextUser) throw unauthorized();
  if (request.contextUser.clientId || CLIENT_POSITIONS.includes(request.contextUser.position ?? "")) throw forbidden();
});

app.decorate("authorizeOrApprover", (type: ApprovalType, ...required: string[]) =>
  async function (request) {
    if (!request.contextUser) throw unauthorized();
    if (required.some((permission) => hasPermission(request.contextUser!.permissions ?? [], permission))) return;
    const approver = await app.prisma.moduleApprover.count({ where: { userId: request.contextUser.userId, type, status: "active" } });
    if (!approver) throw forbidden();
  });

app.decorate(
  "authorize",
  (...required: string[]) =>
    async function (request) {
      if (!request.contextUser) {
        throw unauthorized();
      }

      const permissions = request.contextUser.permissions;

      if (!required.some((permission) =>  hasPermission(permissions, permission))) {
        throw forbidden();
      }
    }
);
}, { name: "auth", dependencies: ["jwt"] });
