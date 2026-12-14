import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config/env.js";

const config = loadConfig({ ...process.env, BACKUP_ENCRYPTION_KEY: "" });

/** A signed-in user as the auth hook leaves it on the request. */
const as = (over: Record<string, unknown> = {}) => ({
  contextUser: { userId: "u1", roleId: "r1", role: "r", permissions: [], position: "headOffice", clientId: null, siteId: null, impersonation: null, ...over },
});
/** Runs a guard; resolves to the HTTP status it refuses with, or 200 when it lets the request through. */
const run = async (guard: unknown, request: unknown) => {
  try {
    await (guard as (this: unknown, request: unknown, reply: unknown) => Promise<void>)(request, {});
    return 200;
  } catch (error) {
    return (error as { statusCode?: number }).statusCode ?? 500;
  }
};

describe("permission guards", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp(config, { logger: false });
    await app.ready();
  });
  afterAll(async () => app.close());

  it("staff: any staff position reads shared lookups; a client login does not", async () => {
    expect(await run(app.staff, as())).toBe(200);
    expect(await run(app.staff, as({ position: "others" }))).toBe(200);
    expect(await run(app.staff, as({ position: "clientAdmin", clientId: "c1" }))).toBe(403);
    expect(await run(app.staff, as({ position: "clientUser" }))).toBe(403);
    expect(await run(app.staff, { contextUser: null })).toBe(401);
  });

  it("authorizeOrApprover: the permission, or being that kind's approver, opens it", async () => {
    const guard = app.authorizeOrApprover("WALLET_DEPOSIT", "wallet.deposits.read", "wallet.deposits.manage");
    const count = vi.spyOn(app.prisma.moduleApprover, "count");

    expect(await run(guard, as({ permissions: ["wallet.deposits.read"] }))).toBe(200);
    expect(count).not.toHaveBeenCalled();

    count.mockResolvedValueOnce(1);
    expect(await run(guard, as())).toBe(200);
    expect(count).toHaveBeenLastCalledWith({ where: { userId: "u1", type: "WALLET_DEPOSIT", status: "active" } });

    count.mockResolvedValueOnce(0);
    expect(await run(guard, as({ permissions: ["expenses.read"] }))).toBe(403);
    count.mockRestore();
  });

  it("the opened lookups still need a signed-in user", async () => {
    for (const url of ["/api/v1/items", "/api/v1/items/groups", "/api/v1/items/units", "/api/v1/company-settings", "/api/v1/roles/options"]) {
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    }
  });
});
