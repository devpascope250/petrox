import { z } from "zod";
import { emailSchema, opaqueTokenSchema, pagedDatesQuerySchema, passwordSchema, pinSchema, recordIdSchema, userPinSchema } from "../../shared/validation/index.js";

/**
 * Login only asks that a password be given: the length rule is for choosing a
 * new one. Passwords carried over from the old system may be shorter, and they
 * must still sign in.
 */
export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, "Your password is required").max(128, "Must contain at most 128 characters"),
});
export const pinLoginSchema = z.object({ email: emailSchema, pin: pinSchema });
/**
 * The emailed code that finishes a login. Exactly six digits — anything else
 * is refused before a database row is touched.
 */
export const verifyOtpSchema = z.object({
  challengeId: z.uuid(),
  code: z.string().trim().regex(/^\d{6}$/, "The code is six digits"),
});
export const resendOtpSchema = z.object({ challengeId: z.uuid() });
export const resetRequestSchema = z.object({ email: emailSchema });
export const resetPasswordSchema = z.object({ token: opaqueTokenSchema, password: passwordSchema });
/** Changing your own password: the current one proves it is you. */
export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Your current password is required"),
  newPassword: passwordSchema,
}).refine((data) => data.currentPassword !== data.newPassword, {
  message: "The new password must differ from the current one",
  path: ["newPassword"],
});
export type LoginInput = z.infer<typeof loginSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

/**
 * Your own PIN, the one used at the pump: confirmed with your password, so a
 * forgotten PIN (or none yet) can still be replaced.
 */
export const changePinSchema = z.object({
  currentPassword: z.string().min(1, "Your current password is required"),
  newPin: userPinSchema,
});
export type ChangePinInput = z.infer<typeof changePinSchema>;

/** Starting a view-as session: the user to work as. */
export const impersonateSchema = z.object({ userId: recordIdSchema });

/** The view-as history: a page, a date window on when it started, and who. */
export const impersonationListSchema = pagedDatesQuerySchema.extend({
  adminId: recordIdSchema.optional(),
  userId: recordIdSchema.optional(),
});
export type ImpersonationListQuery = z.infer<typeof impersonationListSchema>;
