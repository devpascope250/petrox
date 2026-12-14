import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { registerApprovalHandler } from "../approvals/approvals.js";
import { parseWalletMovementMultipart } from "../client-wallets/client-wallet-upload.js";
import { created, success } from "../../shared/http/index.js";
import { idParamsSchema, parseInput } from "../../shared/validation/index.js";
import { WalletDeposits, depositBodySchema, depositCancelSchema, depositListSchema, depositRejectSchema, depositSignSchema } from "./wallet-deposits.js";

/**
 * `/api/v1/wallet-deposits` — the Wallet Deposits page (module WALLET_DEPOSITS, prefix `wallet.deposits`).
 * Signing a step is not a permission: it is being that step's approver (General
 * Settings › Approvals, Wallet deposits). Reading the page is `wallet.deposits.read`.
 * Recording one is `wallet.deposits.create`, or `client.wallets.edit` (the wallet's own Deposit).
 */
export const walletDepositRoutes: FastifyPluginAsync = async (app) => {
  const deposits = new WalletDeposits(app.prisma);
  registerApprovalHandler("WALLET_DEPOSIT", deposits.handler());
  // Its approvers (Approvals page) may read what they sign, as may anyone with a read permission.
  const read = app.authorizeOrApprover("WALLET_DEPOSIT", "wallet.deposits.read", "wallet.deposits.create", "wallet.deposits.manage");
  const write = app.authorize("wallet.deposits.create", "wallet.deposits.manage", "client.wallets.edit");
  const id = (request: { params: unknown }) => parseInput(idParamsSchema, request.params).id;
  const user = (request: { contextUser?: { userId: string } | null }) => request.contextUser!.userId;

  app.get("/", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await deposits.list(parseInput(depositListSchema, request.query), user(request))));
  app.get("/clients", { preHandler: [app.authenticate, write] }, async (request) =>
    success(await deposits.clients(parseInput(z.object({ search: z.string().max(80).optional() }), request.query).search)));
  app.get("/:id", { preHandler: [app.authenticate, read] }, async (request) => success(await deposits.find(id(request))));
  // The bank slip may come as a file (multipart, field `slip`) or as a path already uploaded.
  app.post("/", { preHandler: [app.authenticate, write] }, async (request, reply) => {
    const raw = request.isMultipart() ? await parseWalletMovementMultipart(request) : (request.body as Record<string, unknown>);
    const { supportingDocUrl, ...rest } = raw as Record<string, unknown>;
    const body = parseInput(depositBodySchema, { ...rest, ...(supportingDocUrl ? { slipUrl: supportingDocUrl } : {}) });
    return created(reply, await deposits.create(body, user(request)));
  });
  app.post("/:id/sign", { preHandler: [app.authenticate] }, async (request) => {
    const body = parseInput(depositSignSchema, request.body);
    return success(await deposits.sign(id(request), body.step, user(request), body.comment));
  });
  app.post("/:id/reject", { preHandler: [app.authenticate] }, async (request) => {
    const body = parseInput(depositRejectSchema, request.body);
    return success(await deposits.reject(id(request), body.step, user(request), body.comment));
  });
  app.post("/:id/cancel", { preHandler: [app.authenticate, write] }, async (request) =>
    success(await deposits.cancel(id(request), parseInput(depositCancelSchema, request.body).reason, {
      userId: user(request), manages: request.contextUser!.permissions.includes("wallet.deposits.manage"),
    })));
};
