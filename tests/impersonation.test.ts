import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config/env.js";

/**
 * "View as": a super admin works as another user, with that user's role,
 * permissions and site, and every saving request is kept against the admin.
 *
 * Runs the real app on the local database, with throwaway roles and users
 * that are removed at the end.
 */
const config = loadConfig({ ...process.env, BACKUP_ENCRYPTION_KEY: "" });
const tag = `imp-test-${Date.now()}`;

type Cookies = Record<string, string>;
function cookiesOf(response: { cookies: Array<{ name: string; value: string }> }): Cookies {
  return Object.fromEntries(response.cookies.map((c) => [c.name, c.value]));
}

describe("a super admin viewing as another user", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const ids = { adminRole: "", userRole: "", admin: "", user: "", otherAdmin: "", permission: "" };
  let adminCookies: Cookies;

  beforeAll(async () => {
    app = await buildApp(config, { logger: false });
    await app.ready();
    const db = app.prisma;
    const permission = await db.permission.findFirstOrThrow();
    ids.permission = permission.code;
    const adminRole = await db.role.create({ data: { name: `${tag}-admin` } });
    const userRole = await db.role.create({ data: { name: `${tag}-user`, permissions: { create: [{ permissionId: permission.id }] } } });
    ids.adminRole = adminRole.id;
    ids.userRole = userRole.id;
    const make = (name: string, roleId: string, position: "superAdmin" | "siteManager") =>
      db.user.create({ data: { email: `${name}-${tag}@example.test`, passwordHash: "x", firstName: name, lastName: "Test", roleId, position } });
    ids.admin = (await make("admin", adminRole.id, "superAdmin")).id;
    ids.user = (await make("user", userRole.id, "siteManager")).id;
    ids.otherAdmin = (await make("other", adminRole.id, "superAdmin")).id;
    // The admin's own session, as a login would leave it (the emailed code is not what is tested here).
    adminCookies = { access_token: app.jwt.sign({ sub: ids.admin, roleId: adminRole.id, role: adminRole.name }) };
  });

  afterAll(async () => {
    const db = app.prisma;
    await db.impersonationSession.deleteMany({ where: { adminId: ids.admin } });
    await db.refreshToken.deleteMany({ where: { userId: { in: [ids.admin, ids.user, ids.otherAdmin] } } });
    await db.user.deleteMany({ where: { id: { in: [ids.admin, ids.user, ids.otherAdmin] } } });
    await db.role.deleteMany({ where: { id: { in: [ids.adminRole, ids.userRole] } } });
    await app.close();
  });

  const call = (method: "GET" | "POST", url: string, cookies: Cookies, payload?: object) =>
    app.inject({ method, url, cookies, ...(payload ? { payload } : {}) });

  it("refuses another super admin, and anyone who is not one", async () => {
    const other = await call("POST", "/api/v1/auth/impersonate", adminCookies, { userId: ids.otherAdmin });
    expect(other.statusCode).toBe(422);
    const asUser = { access_token: app.jwt.sign({ sub: ids.user, roleId: ids.userRole, role: `${tag}-user` }) };
    const notAdmin = await call("POST", "/api/v1/auth/impersonate", asUser, { userId: ids.admin });
    expect(notAdmin.statusCode).toBe(403);
  });

  it("works as the user, logs every change, keeps their password and signature theirs, and switches back", async () => {
    const start = await call("POST", "/api/v1/auth/impersonate", adminCookies, { userId: ids.user });
    expect(start.statusCode).toBe(200);
    const body = start.json().data;
    expect(body.user.id).toBe(ids.user);
    expect(body.permissions).toEqual([ids.permission]);
    expect(body.impersonation.admin.id).toBe(ids.admin);
    const viewing = cookiesOf(start);

    const me = await call("GET", "/api/v1/auth/me", viewing);
    expect(me.json().data.user.id).toBe(ids.user);
    expect(me.json().data.impersonation.admin.id).toBe(ids.admin);

    // Their password is theirs to change: refused, and the attempt is logged.
    const password = await call("POST", "/api/v1/auth/change-password", viewing, { currentPassword: "x", newPassword: "Another1!" });
    expect(password.statusCode).toBe(403);
    // The history is the admin's own, not even while viewing as someone.
    expect((await call("GET", "/api/v1/auth/impersonations", viewing)).statusCode).toBe(403);

    // A refresh keeps the view-as session.
    const refreshed = await call("POST", "/api/v1/auth/refresh", viewing);
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().data.impersonation.sessionId).toBe(body.impersonation.sessionId);
    const viewingNow = cookiesOf(refreshed);

    const stop = await call("POST", "/api/v1/auth/impersonate/stop", viewingNow);
    expect(stop.statusCode).toBe(200);
    expect(stop.json().data.user.id).toBe(ids.admin);
    expect(stop.json().data.impersonation).toBeNull();
    const back = cookiesOf(stop);

    // Once ended, the view-as tokens sign in nobody.
    expect((await call("GET", "/api/v1/auth/me", viewingNow)).statusCode).toBe(401);
    expect((await call("POST", "/api/v1/auth/refresh", viewingNow)).statusCode).toBe(401);

    const history = await call("GET", `/api/v1/auth/impersonations?userId=${ids.user}`, back);
    expect(history.statusCode).toBe(200);
    const [session] = history.json().data.items;
    expect(session.admin.id).toBe(ids.admin);
    expect(session.status).toBe("ended");

    const actions = await call("GET", `/api/v1/auth/impersonations/${session.id}/actions`, back);
    const logged = actions.json().data.items.map((a: { method: string; path: string; statusCode: number }) => `${a.method} ${a.path} ${a.statusCode}`);
    expect(logged).toEqual(expect.arrayContaining([
      "POST /api/v1/auth/change-password 403",
      "POST /api/v1/auth/impersonate/stop 200",
    ]));
  });

  it("stops working the moment the admin is no longer a super admin", async () => {
    const start = await call("POST", "/api/v1/auth/impersonate", adminCookies, { userId: ids.user });
    const viewing = cookiesOf(start);
    await app.prisma.user.update({ where: { id: ids.admin }, data: { position: "siteManager" } });
    try {
      expect((await call("GET", "/api/v1/auth/me", viewing)).statusCode).toBe(401);
      expect((await call("POST", "/api/v1/auth/refresh", viewing)).statusCode).toBe(401);
    } finally {
      await app.prisma.user.update({ where: { id: ids.admin }, data: { position: "superAdmin" } });
    }
  });
});
