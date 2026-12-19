import { z } from "zod";

/**
 * Backdating a supply-chain record.
 *
 * A form may name the day a record belongs to (`createdAt: "2026-06-12"`): paperwork
 * keyed in late lands on its own day in every list, report and balance. Left out,
 * or today, the record is stamped now as always. The real moment it was typed is
 * kept apart in the model's `enteredAt`, so a backdated row can always be told
 * from one typed on the day.
 */
const KIGALI_MS = 2 * 3_600_000;

/** Today in Kigali (UTC+2), as `2026-12-19`. */
export const kigaliDay = (now = new Date()) => new Date(now.getTime() + KIGALI_MS).toISOString().slice(0, 10);

/** The optional day a form sends: any day up to today, never one still to come. */
export const backdateSchema = z.iso.date("Must be a date like 2026-06-12")
  .refine((day) => day <= kigaliDay(), "The date cannot be after today")
  .optional();

/**
 * The instant to store for a chosen day: that day at the current Kigali time of
 * day, so records typed one after another keep their order. `undefined` (the
 * database's own now) when no day, or today, was chosen.
 */
export function backdatedAt(day: string | undefined, now = new Date()): Date | undefined {
  if (!day || day === kigaliDay(now)) return undefined;
  const clock = new Date(now.getTime() + KIGALI_MS).toISOString().slice(11, 23);
  return new Date(`${day}T${clock}+02:00`);
}

/** `{ createdAt }` to spread into a Prisma `data`, or nothing. */
export const stamped = (at: Date | undefined) => (at ? { createdAt: at } : {});
