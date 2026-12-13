import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

export const createOpaqueToken = () => randomBytes(48).toString("base64url");
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
export const hashPin = (pin: string, secret: string) =>
  createHmac("sha256", secret).update(pin).digest("hex");
export const generateTemporaryPin = () => randomInt(0, 1_000_000).toString().padStart(6, "0");
/** A user's PIN when none is given: five digits, like every user PIN chosen here. */
export const generateUserPin = () => randomInt(0, 100_000).toString().padStart(5, "0");
export const generateClientCode = () => `CLT-${randomBytes(6).toString("hex").toUpperCase()}`;
export function verifyPin(pin: string, expected: string, secret: string): boolean {
  const actual = Buffer.from(hashPin(pin, secret), "hex");
  const stored = Buffer.from(expected, "hex");
  return actual.length === stored.length && timingSafeEqual(actual, stored);
}
