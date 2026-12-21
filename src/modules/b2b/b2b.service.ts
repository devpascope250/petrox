import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { paginatedData } from "../../shared/pagination/index.js";
import { forbidden } from "../../utils/errors.js";
import type { B2BClientRepository } from "./b2b-client.repository.js";
import type { B2BOrderRepository } from "./b2b-order.repository.js";
import type { QuotationRepository } from "./quotation.repository.js";
import { loanBalances, openBorrows, openLends } from "./fuel-loans.js";
import { announceSigning, pendingForSigner, signOrder } from "./b2b-authorization.js";
import type {
  ApproveB2BOrderInput,
  B2BClientInput,
  B2BClientListQuery,
  B2BOrderListQuery,
  CreateB2BOrderInput,
  CreateLoanOrderInput,
  LoanFilter,
  QuotationInput,
  QuotationListQuery,
  QuotationStatusInput,
} from "./b2b.schema.js";

/**
 * B2B is head office's business. A station sells at the pump and asks for its
 * own fuel through requisitions; it never sells the depot's stock to another
 * company, so a site-bound account is refused whatever role it was given.
 */
export function assertHeadOffice(actor: AuthUser) {
  if (isSiteBound(actor)) throw forbidden("B2B orders are handled by head office");
}

export class B2BService {
  constructor(
    private clients: B2BClientRepository,
    private quotations: QuotationRepository,
    private orders: B2BOrderRepository,
  ) {}

  /* Clients */

  async listClients(query: B2BClientListQuery, actor: AuthUser) {
    assertHeadOffice(actor);
    const [items, total] = await this.clients.list(query);
    return paginatedData(items, total, query);
  }
  findClient(id: string, actor: AuthUser) { assertHeadOffice(actor); return this.clients.find(id); }
  createClient(input: B2BClientInput, actor: AuthUser) { assertHeadOffice(actor); return this.clients.create(input); }
  updateClient(id: string, input: B2BClientInput, actor: AuthUser) {
    assertHeadOffice(actor);
    return this.clients.update(id, input);
  }
  toggleClient(id: string, actor: AuthUser) { assertHeadOffice(actor); return this.clients.toggleStatus(id); }

  /* Quotations */

  async listQuotations(query: QuotationListQuery, actor: AuthUser) {
    assertHeadOffice(actor);
    const [[items, total], counts] = await Promise.all([this.quotations.list(query), this.quotations.counts(query)]);
    return { ...paginatedData(items, total, query), counts };
  }
  findQuotation(id: string, actor: AuthUser) { assertHeadOffice(actor); return this.quotations.find(id); }
  createQuotation(input: QuotationInput, actor: AuthUser) {
    assertHeadOffice(actor);
    return this.quotations.create(input, actor.userId);
  }
  updateQuotation(id: string, input: QuotationInput, actor: AuthUser) {
    assertHeadOffice(actor);
    return this.quotations.update(id, input);
  }
  quotationStatus(id: string, input: QuotationStatusInput, actor: AuthUser) {
    assertHeadOffice(actor);
    return this.quotations.changeStatus(id, input);
  }

  /* Orders */

  async listOrders(query: B2BOrderListQuery, actor: AuthUser) {
    assertHeadOffice(actor);
    const [[items, total], counts] = await Promise.all([this.orders.list(query), this.orders.counts(query)]);
    return { ...paginatedData(items, total, query), counts };
  }
  findOrder(id: string, actor: AuthUser) { assertHeadOffice(actor); return this.orders.find(id); }
  async createOrder(input: CreateB2BOrderInput, actor: AuthUser) {
    assertHeadOffice(actor);
    const order = await this.orders.create(input, actor.userId);
    // Its first signers are told; a failed notice never undoes the order.
    await announceSigning(this.orders.db, order.id, actor.userId).catch((error) => {
      console.error(`Could not tell the signers of B2B order ${order.orderNo}:`, error);
    });
    return order;
  }
  /** A LEND or REPAY with a supplier — no quotation. */
  createLoanOrder(input: CreateLoanOrderInput, actor: AuthUser) {
    assertHeadOffice(actor);
    return this.orders.createLoan(input, actor.userId);
  }

  /* Fuel loans */

  loanBalances(filter: LoanFilter, actor: AuthUser) {
    assertHeadOffice(actor);
    return loanBalances(this.orders.db, filter);
  }
  openLends(filter: LoanFilter, actor: AuthUser) {
    assertHeadOffice(actor);
    return openLends(this.orders.db, filter);
  }
  openBorrows(filter: LoanFilter, actor: AuthUser) {
    assertHeadOffice(actor);
    return openBorrows(this.orders.db, filter);
  }

  /** Signs the step it waits for, with the signature on the actor's profile. */
  signOrder(id: string, actor: AuthUser) {
    assertHeadOffice(actor);
    return signOrder(this.orders.db, id, actor.userId);
  }
  /** What is waiting for the actor to sign now. */
  pendingSignatures(actor: AuthUser) {
    assertHeadOffice(actor);
    return pendingForSigner(this.orders.db, actor.userId);
  }

  /** The receipts each line can be taken from, with their uncleared balances. */
  orderStock(id: string, actor: AuthUser) { assertHeadOffice(actor); return this.orders.stockFor(id); }
  approveOrder(id: string, input: ApproveB2BOrderInput, actor: AuthUser) {
    assertHeadOffice(actor);
    return this.orders.approve(id, input, actor.userId);
  }
  rejectOrder(id: string, comment: string, actor: AuthUser) {
    assertHeadOffice(actor);
    return this.orders.decline(id, "rejected", comment, actor.userId);
  }
  cancelOrder(id: string, comment: string, actor: AuthUser) {
    assertHeadOffice(actor);
    return this.orders.decline(id, "cancelled", comment, actor.userId);
  }
}
