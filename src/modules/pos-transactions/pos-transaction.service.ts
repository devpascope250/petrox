import { isSiteBound, type AuthUser, seesEverySite } from "../../shared/auth/context-user.js";
import { forbidden } from "../../utils/errors.js";
import { PosTransactionRepository } from "./pos-transaction.repository.js";
import type { PosTransactionListQuery, PosTransactionReportQuery } from "./pos-transaction.schema.js";

export class PosTransactionService {
  constructor(private repo: PosTransactionRepository) {}

  /** A super administrator sees every site, or narrows to one; site staff always get their own. */
  list(query: PosTransactionListQuery, actor: AuthUser) {
    return this.repo.list(this.scope(actor) ?? query.siteId, query);
  }

  /** The financial report over everything the same filters match. */
  report(query: PosTransactionReportQuery, actor: AuthUser) {
    return this.repo.report(this.scope(actor) ?? query.siteId, query);
  }

  find(id: string, actor: AuthUser) {
    return this.repo.find(id, this.scope(actor));
  }

  /** Whoever edits subsidy transactions works on every site there, as that page does. */
  clients(actor: AuthUser) {
    return this.repo.clients(this.scope(actor));
  }

  setEbm(id: string, ebmSlipNo: string | null, actor: AuthUser) {
    const everySite = ["subsidy.transactions.edit", "subsidy.transactions.manage"].some((code) => actor.permissions.includes(code));
    return this.repo.setEbm(id, everySite ? undefined : this.scope(actor), ebmSlipNo);
  }

  /** The site someone is held to: none for a super administrator, their own for site staff. */
  private scope(actor: AuthUser) {
    if (seesEverySite(actor)) return undefined;
    if (!isSiteBound(actor) || !actor.siteId) {
      throw forbidden("POS transactions require a super administrator or site staff assigned to a site");
    }
    return actor.siteId;
  }
}
