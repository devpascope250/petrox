import type { FastifyRequest } from "fastify";
import { parseInput } from "../../../shared/validation/index.js";
import { deviceSite } from "../auth/device-auth.js";
import { readMobileForm } from "./transaction-form.js";
import { MobileTransactionsRepository } from "./transactions.repository.js";
import {
  cancelTransactionSchema, confirmTransactionSchema, initiateTransactionSchema, listTransactionsQuerySchema,
  printStatusSchema, ebmNumberSchema, quoteTransactionSchema,
} from "./transactions.schema.js";

const REFERENCE_DOC = /^referenceDoc\.(\d+)$/;

/** The company details a receipt prints; `null` until the company profile is saved. */
export type ReceiptCompany = () => Promise<Record<string, unknown> | null>;

export class MobileTransactionsService {
  constructor(private repo: MobileTransactionsRepository, private receiptCompany: ReceiptCompany = async () => null) {}

  /** A single sale, with the company it is printed under. */
  private async withCompany<T extends object>(sale: Promise<T>) {
    const [row, company] = await Promise.all([sale, this.receiptCompany()]);
    return { ...row, company };
  }

  list(request: FastifyRequest) {
    return this.repo.list(deviceSite(request), parseInput(listTransactionsQuerySchema, request.query).status);
  }

  find(request: FastifyRequest, code: string) {
    return this.withCompany(this.repo.find(code, deviceSite(request)));
  }

  /** What the sale comes to at the volume given, discount included. */
  quote(request: FastifyRequest, code: string) {
    const quantity = parseInput(quoteTransactionSchema, request.query).quantity;
    return this.repo.quote(code, deviceSite(request), quantity);
  }

  /** Form fields as listed in the schema; the `platePicture` file becomes `platePictureUrl`. */
  async initiate(request: FastifyRequest) {
    const form = await readMobileForm(request, [{ field: /^platePicture$/, kind: "image" }], 1);
    try {
      const input = parseInput(initiateTransactionSchema, form.fields);
      const siteId = deviceSite(request);
      return await this.repo.initiate({ ...input, platePictureUrl: form.files.platePicture }, siteId, request.device!.deviceId);
    } catch (error) {
      // Nothing was recorded, so the pictures it came with are not kept.
      await form.discard();
      throw error;
    }
  }

  /**
   * Form fields as listed in the schema; the `displayPicture` file becomes
   * `displayPictureUrl`, and `referenceDoc.<n>` the document of payment `n`.
   */
  async confirm(request: FastifyRequest, code: string) {
    const siteId = deviceSite(request);
    const form = await readMobileForm(request, [
      { field: /^displayPicture$/, kind: "image" },
      { field: REFERENCE_DOC, kind: "document" },
    ]);
    try {
      const input = parseInput(confirmTransactionSchema, form.fields);
      const referenceDocs: Record<number, string> = {};
      for (const [field, url] of Object.entries(form.files)) {
        const index = REFERENCE_DOC.exec(field)?.[1];
        if (index !== undefined) referenceDocs[Number(index)] = url;
      }
      const doneBy = await this.repo.attendant(input.phone, input.pin, siteId);
      return await this.withCompany(this.repo.confirm(code, siteId, { ...input, displayPictureUrl: form.files.displayPicture, referenceDocs }, doneBy));
    } catch (error) {
      await form.discard();
      throw error;
    }
  }

  /** Accepts the reason as form data or JSON. */
  async cancel(request: FastifyRequest, code: string) {
    const siteId = deviceSite(request);
    const fields = request.isMultipart() ? (await readMobileForm(request, [], 0)).fields : request.body ?? {};
    return this.repo.cancel(code, siteId, parseInput(cancelTransactionSchema, fields).reason);
  }

  /** Accepts `printStatus` as form data or JSON; an empty body marks the receipt printed. */
  async printStatus(request: FastifyRequest, code: string) {
    const siteId = deviceSite(request);
    const fields = request.isMultipart() ? (await readMobileForm(request, [], 0)).fields : request.body ?? {};
    return this.withCompany(this.repo.setPrintStatus(code, siteId, parseInput(printStatusSchema, fields).printStatus));
  }

  /** Accepts `ebmSlipNo` as form data or JSON. */
  async ebm(request: FastifyRequest, code: string) {
    const siteId = deviceSite(request);
    const fields = request.isMultipart() ? (await readMobileForm(request, [], 0)).fields : request.body ?? {};
    return this.withCompany(this.repo.setEbm(code, siteId, parseInput(ebmNumberSchema, fields).ebmSlipNo));
  }
}
