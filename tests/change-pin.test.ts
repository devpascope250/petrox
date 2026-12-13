import bcrypt from "bcryptjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config/env.js";
import { hashPin, verifyPin } from "../src/utils/crypto.js";

/**
 * Changing your own pump PIN from the Profile page: confirmed with your
 * password, never through view-as. Runs the real app on the local database
 * with a throwaway role and user, removed at the end.
 */
const config = loadConfig({ ...process.env, BACKUP_ENCRYPTION_KEY: "" });
const tag = `pin-test-${Date.now()}`;
const password = "Correct-horse-9";

describe("changing your own PIN", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let userId = "";
  let roleId = "";
  let cookies: Record<string, string>;

  beforeAll(async () => {
    app = await buildApp(config, { logger: false });
    await app.ready();
    const role = await app.prisma.role.create({ data: { name: `${tag}-role` } });
    roleId = role.id;
    const user = await app.prisma.user.create({ data: {
      email: `user-${tag}@example.test`, passwordHash: await bcrypt.hash(password, 4), firstName: "Pin", lastName: "Test",
      roleId, position: "siteManager", pinHash: hashPin("1234", config.PIN_HMAC_SECRET) // an old-system PIN: four digits,
    } });
    userId = user.id;
    cookies = { access_token: app.jwt.sign({ sub: userId, roleId, role: role.name }) };
  });

  afterAll(async () => {
    await app.prisma.user.deleteMany({ where: { id: userId } });
    await app.prisma.role.deleteMany({ where: { id: roleId } });
    await app.close();
  });

  const change = (payload: object, as = cookies) =>
    app.inject({ method: "POST", url: "/api/v1/auth/change-pin", cookies: as, payload });
  const storedPin = async () => (await app.prisma.user.findUniqueOrThrow({ where: { id: userId } })).pinHash!;

  it("needs a signed-in user", async () => {
    expect((await change({ currentPassword: password, newPin: "5678" }, {})).statusCode).toBe(401);
  });

  it("keeps an old four-digit PIN working until it is changed", async () => {
    const pinLogin = await app.inject({ method: "POST", url: "/api/v1/auth/pin-login", payload: { email: `user-${tag}@example.test`, pin: "1234" } });
    expect(pinLogin.statusCode).toBe(200);
  });

  it("refuses a wrong password and any new PIN that is not exactly 5 digits", async () => {
    const wrong = await change({ currentPassword: "nope", newPin: "56789" });
    expect(wrong.statusCode).toBe(422);
    expect(wrong.json().error.code).toBe("CURRENT_PASSWORD_WRONG");
    expect((await change({ currentPassword: password, newPin: "1234" })).statusCode).toBe(400);
    expect((await change({ currentPassword: password, newPin: "123456" })).statusCode).toBe(400);
    expect(verifyPin("1234", await storedPin(), config.PIN_HMAC_SECRET)).toBe(true);
  });

  it("sets the new PIN, which then signs in at the pump", async () => {
    const response = await change({ currentPassword: password, newPin: "09817" });
    expect(response.statusCode).toBe(200);
    expect(verifyPin("09817", await storedPin(), config.PIN_HMAC_SECRET)).toBe(true);
    const pinLogin = await app.inject({ method: "POST", url: "/api/v1/auth/pin-login", payload: { email: `user-${tag}@example.test`, pin: "09817" } });
    expect(pinLogin.statusCode).toBe(200);
  });

  it("is rate limited like the password, against guessing it", async () => {
    // Five tries a minute, the 401 included: the calls above used them all.
    expect((await change({ currentPassword: "guess", newPin: "11111" })).statusCode).toBe(429);
  });
});
