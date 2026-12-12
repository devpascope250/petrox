import { describe, expect, it } from "vitest";
import { isSiteBound, seesEverySite, type AuthUser } from "../src/shared/auth/context-user.js";
import { assertSuperAdmin, siteScope } from "../src/modules/shifts/shift-scope.js";
import { assertCanManageSite } from "../src/modules/mobile/auth/mobile-scope.js";

/**
 * Head office staff work across every site, like a super administrator, but
 * are not held to a site and hold no site of their own: a director with no
 * site must not be refused as "site staff without a site".
 */
const actor = (position: AuthUser["position"], siteId: string | null = null): AuthUser => ({
  userId: "u", roleId: "r", role: "Role", permissions: [], position, siteId, clientId: null,
});

describe("head office sees every site", () => {
  it("is not site-bound, and sees every site", () => {
    expect(isSiteBound(actor("headOffice"))).toBe(false);
    expect(seesEverySite(actor("headOffice"))).toBe(true);
    expect(seesEverySite(actor("superAdmin"))).toBe(true);
    expect(seesEverySite(actor("siteManager", "s1"))).toBe(false);
    expect(seesEverySite(actor("others", "s1"))).toBe(false);
  });

  it("works on every site's shifts and POS devices without a site of its own", () => {
    expect(siteScope(actor("headOffice"))).toBeUndefined();
    expect(() => assertSuperAdmin(actor("headOffice"))).not.toThrow();
    expect(() => assertCanManageSite(actor("headOffice"), "any-site")).not.toThrow();
  });

  it("still holds site staff to their own site", () => {
    expect(siteScope(actor("siteManager", "s1"))).toBe("s1");
    expect(() => assertCanManageSite(actor("siteManager", "s1"), "s2")).toThrow();
    expect(() => siteScope(actor("others", "s1"))).toThrow();
  });
});
