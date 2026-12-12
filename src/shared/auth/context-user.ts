import { UserPositions } from "../../../prisma/generated/prisma/enums.js";

export interface AuthUser {
  userId: string;
  position: UserPositions;
  roleId: string;
  role: string;
  permissions: readonly string[];
  siteId: string | null;
  clientId: string | null;
  /**
   * Set while a super admin works as this user ("view as"). Everything runs
   * as `userId`; `adminId` is who is really at the keyboard, and every saving
   * request is logged against the session.
   */
  impersonation?: { sessionId: string; adminId: string } | null;
}

/**
 * Staff whose view is limited to their own site: site managers, and other site
 * staff such as pompistes. A super administrator is the only staff position
 * that sees every site. Being site-bound only limits what someone can *see*;
 * what they can *do* is still decided by their role and, where it matters, by
 * checking for `siteManager` explicitly.
 */
export function isSiteBound(actor: Pick<AuthUser, "position">): boolean {
  return actor.position === "siteManager" || actor.position === "others";
}

/**
 * Whether someone works across every site: a super administrator, or head
 * office staff (directors, finance, ICT…). Head office sees and works on every
 * site as its role allows, but holds none of a super administrator's own
 * powers: managing users, viewing as someone.
 */
export function seesEverySite(actor: Pick<AuthUser, "position">): boolean {
  return actor.position === "superAdmin" || actor.position === "headOffice";
}
