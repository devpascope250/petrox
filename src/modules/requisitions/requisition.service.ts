import type { AuthUser } from "../../shared/auth/context-user.js";
import { isSiteBound } from "../../shared/auth/context-user.js";
import { paginatedData } from "../../shared/pagination/index.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { FINAL_STEP, RequisitionRepository } from "./requisition.repository.js";
import {
  announceStep, assertSignsStep, decisionsOf, emailStepApprovers, stepName, type ApprovalHandler,
} from "../approvals/approvals.js";
import { notify } from "../notices/notices.js";

const TYPE = "FUEL_REQUISITION" as const;
import type {
  AcceptRequisitionSchema,
  CreateRequisitionSchema,
  EditRequisitionSchema,
  RequisitionListQuery,
} from "./requisition.schema.js";

/**
 * A station asking head office for stock.
 *
 * Who may do what is decided here rather than by the schema: a station raises
 * and corrects its own requisitions, head office decides them. A station
 * manager is held to their own station throughout — on the list, on the one
 * record, and on every move.
 */
export class RequisitionService {
  constructor(private repo: RequisitionRepository) {}

  /** The station a site-bound actor is pinned to; nothing for head office. */
  private scope(actor: AuthUser): string | undefined {
    if (!isSiteBound(actor)) return undefined;
    if (!actor.siteId) throw forbidden("Your account is not assigned to a station");
    return actor.siteId;
  }

  async list(query: RequisitionListQuery, actor: AuthUser) {
    const siteId = this.scope(actor);
    const [[items, total], counts] = await Promise.all([
      this.repo.list(query, siteId),
      this.repo.counts(query, siteId),
    ]);
    // The per-rung counts travel with the page so the stepper's header does not
    // need a second round trip, and cannot disagree with the rows.
    return { ...paginatedData(items, total, query), counts };
  }

  steps() { return this.repo.steps(); }

  async find(id: string, actor: AuthUser) {
    const requisition = await this.repo.find(id);
    if (!requisition) throw new NotFoundError("Requisition");
    this.assertReachable(requisition.siteId, actor);
    const waitingStep = requisition.step === "submitted" ? requisition.approvalStep + 1 : null;
    return {
      ...requisition, waitingStep, waitingStepName: waitingStep ? stepName(TYPE, waitingStep) : null,
      decisions: await decisionsOf(this.repo.db, TYPE, id),
    };
  }

  async timeline(id: string, actor: AuthUser) {
    await this.find(id, actor);
    return this.repo.timeline(id);
  }

  /**
   * What the cleared stock can still serve for each product on it.
   *
   * Read before deciding, so whoever accepts sees the figure rather than
   * meeting it as a refusal.
   */
  async availability(id: string, actor: AuthUser) {
    await this.find(id, actor);
    return this.repo.availability(id);
  }

  /** The loads carrying it, and how far their authorization has got. */
  async loads(id: string, actor: AuthUser) {
    await this.find(id, actor);
    return this.repo.loads(id);
  }

  /**
   * Raises one. A site-bound actor's own station is used whatever the request
   * said; head office must name a station, since it has none of its own.
   */
  async create(input: CreateRequisitionSchema, actor: AuthUser) {
    const own = this.scope(actor);
    const siteId = own ?? input.siteId;
    if (!siteId) throw new BusinessError("SITE_REQUIRED", "Name the station this is for");
    const created = await this.repo.create({ ...input, siteId, requestedBy: actor.userId });
    await this.waitingFor(created.id, created.requisitionNo, created.site.name, 1, actor.userId);
    return created;
  }

  /** Tells the approvers of the step it now waits for: the bell, then email with a link. */
  private async waitingFor(id: string, requisitionNo: string, site: string, step: number, by: string) {
    const call = await announceStep(this.repo.db, {
      type: TYPE, documentId: id, step, createdBy: by, link: `/requisitions?open=${id}`,
      title: `Requisition ${requisitionNo} waits for you`, description: `${site} asks for fuel`,
    });
    void emailStepApprovers(this.repo.db, call);
  }

  /** The step it waits for, and that this person signs it. */
  private async signer(id: string, actor: Pick<AuthUser, "userId" | "position">) {
    const requisition = await this.assertHeadOffice(id, actor);
    if (requisition.step !== "submitted") {
      throw new BusinessError("REQUISITION_STEP", `A ${requisition.step} requisition is not waiting for a decision`);
    }
    const step = requisition.approvalStep + 1;
    await assertSignsStep(this.repo.db, actor.userId, TYPE, step);
    return { requisition, step };
  }

  /** Review, Verify or Approve: the steps before Finalize. */
  async sign(id: string, step: number, comment: string | null, actor: Pick<AuthUser, "userId" | "position">, viaEmail = false) {
    const { requisition, step: waiting } = await this.signer(id, actor);
    if (step !== waiting) throw new BusinessError("REQUISITION_STEP", `It waits for "${stepName(TYPE, waiting)}"`);
    const signed = await this.repo.signStep(id, step, comment, actor.userId, viaEmail);
    await this.waitingFor(id, requisition.requisitionNo, requisition.site.name, step + 1, actor.userId);
    return signed;
  }

  /** Finalize: the last step, which accepts it with its quantities. Head office's, never the station's. */
  async accept(id: string, input: AcceptRequisitionSchema, actor: Pick<AuthUser, "userId" | "position">, viaEmail = false) {
    const { requisition, step } = await this.signer(id, actor);
    if (step !== FINAL_STEP) throw new BusinessError("REQUISITION_STEP", `It waits for "${stepName(TYPE, step)}" first`);
    const accepted = await this.repo.accept(id, input, actor.userId, viaEmail);
    await notify(this.repo.db, {
      type: TYPE, title: `Requisition ${requisition.requisitionNo} accepted`, description: "It can now be loaded.",
      link: `/requisitions?open=${id}`, createdBy: actor.userId, userIds: [requisition.requestedBy],
    });
    return accepted;
  }

  async reject(id: string, comment: string, actor: Pick<AuthUser, "userId" | "position">, viaEmail = false) {
    const { requisition, step } = await this.signer(id, actor);
    const rejected = await this.repo.decide(id, "rejected", comment, actor.userId, viaEmail);
    await notify(this.repo.db, {
      type: TYPE, title: `Requisition ${requisition.requisitionNo} rejected`, description: `${stepName(TYPE, step)}: ${comment}`,
      link: `/requisitions?open=${id}`, createdBy: actor.userId, userIds: [requisition.requestedBy],
    });
    return rejected;
  }

  async requestChange(id: string, comment: string, actor: AuthUser) {
    const { requisition, step } = await this.signer(id, actor);
    const changed = await this.repo.decide(id, "changeRequested", comment, actor.userId);
    await notify(this.repo.db, {
      type: TYPE, title: `Requisition ${requisition.requisitionNo} sent back to you`, description: `${stepName(TYPE, step)}: ${comment}`,
      link: `/requisitions?open=${id}`, createdBy: actor.userId, userIds: [requisition.requestedBy],
    });
    return changed;
  }

  /** For the emailed links: acts as the approver the link was sent to. */
  handler(): ApprovalHandler {
    const as = async (userId: string) => {
      const user = await this.repo.db.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, position: true } });
      return { userId: user.id, position: user.position };
    };
    return {
      describe: async (documentId) => {
        const r = await this.repo.find(documentId);
        if (!r) return null;
        return {
          title: `Requisition ${r.requisitionNo}`, link: `/requisitions?open=${r.id}`,
          waitingStep: r.step === "submitted" ? r.approvalStep + 1 : null,
          facts: [
            ["Station", r.site.name], ["Requisition date", r.requisitionDate.toISOString().slice(0, 10)], ["Asked by", `${r.requester.firstName} ${r.requester.lastName}`],
            ...r.lines.map((line) => [line.item.name, `${Number(line.quantity).toLocaleString("en-US")} L`] as [string, string]),
            ...(r.reason ? [["Reason", r.reason] as [string, string]] : []),
          ],
        };
      },
      decide: async (documentId, step, userId, decision, comment, viaEmail) => {
        const actor = await as(userId);
        if (decision === "rejected") return this.reject(documentId, comment ?? "", actor, viaEmail);
        // Finalize from the email accepts what was asked; cutting a quantity is done in the app.
        return step === FINAL_STEP
          ? this.accept(documentId, { comment: comment ?? undefined }, actor, viaEmail)
          : this.sign(documentId, step, comment, actor, viaEmail);
      },
    };
  }

  /**
   * Withdrawn. The station may withdraw its own while it is still undecided;
   * head office may withdraw any.
   */
  async cancel(id: string, comment: string, actor: AuthUser) {
    const requisition = await this.owned(id, actor);
    if (isSiteBound(actor) && requisition.requestedBy !== actor.userId) {
      throw forbidden("Only whoever raised a requisition can withdraw it");
    }
    return this.repo.decide(id, "cancelled", comment, actor.userId);
  }

  /** The station's own correction, after it was handed back. */
  async edit(id: string, input: EditRequisitionSchema, actor: AuthUser) {
    const requisition = await this.owned(id, actor);
    // Head office does not retype the figure: the station owns the request, so
    // it goes back with a reason and they change it.
    if (!isSiteBound(actor) && requisition.requestedBy !== actor.userId) {
      throw forbidden("A requisition is corrected by the station that raised it");
    }
    return this.repo.edit(id, input, actor.userId);
  }

  private async owned(id: string, actor: AuthUser) {
    const requisition = await this.repo.owner(id);
    if (!requisition) throw new NotFoundError("Requisition");
    this.assertReachable(requisition.siteId, actor);
    return requisition;
  }

  private async assertHeadOffice(id: string, actor: Pick<AuthUser, "position">) {
    if (isSiteBound(actor)) {
      throw forbidden("A station cannot decide its own requisition");
    }
    const requisition = await this.repo.owner(id);
    if (!requisition) throw new NotFoundError("Requisition");
    return requisition;
  }

  private assertReachable(siteId: string, actor: AuthUser) {
    const own = this.scope(actor);
    if (own && own !== siteId) throw new NotFoundError("Requisition");
  }
}
