import type { PrismaClient } from "../../generated/prisma/client.js";
import type { AppConfig } from "../config/env.js";
import type { AuthUser } from "../shared/auth/context-user.js";
import type { AuthDevice } from "../modules/mobile/auth/device-auth.ts";

declare module "fastify" {
  interface FastifyInstance {
    prisma: PrismaClient;
    config: AppConfig;
    authenticate: import("fastify").preHandlerHookHandler;
    authorize: (...permissions: string[]) => import("fastify").preHandlerHookHandler;
    /**
     * Any signed-in staff member (not a client login): for shared lookups that
     * many pages need to read (the item catalogue, units, the letterhead), so a
     * page someone may open never fails on another module's read permission.
     */
    staff: import("fastify").preHandlerHookHandler;
    /**
     * As `authorize`, or an active approver of that kind of document (Approvals
     * page): whoever signs a step must be able to open what they sign, even
     * without the module's read permission.
     */
    authorizeOrApprover: (type: import("../../prisma/generated/prisma/client.js").ApprovalType, ...permissions: string[]) => import("fastify").preHandlerHookHandler;
  }
  interface FastifyRequest {
    contextUser: AuthUser | null;
    /** The POS device behind a mobile request, set by the mobile module's device authentication. */
    device: AuthDevice | null;
  }
}

declare module "@fastify/jwt" {
  interface FastifyJWT {
    /** `imp`: the view-as session, when a super admin is working as `sub`. */
    payload: { sub: string; roleId: string; role: string; imp?: string };
    user: { sub: string; roleId: string; role: string; permissions: string[]; imp?: string };
  }
}
