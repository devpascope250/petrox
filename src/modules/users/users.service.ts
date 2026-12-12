import bcrypt from "bcryptjs";
import type { AppConfig } from "../../config/env.js";
import type { AuthUser } from "../../shared/auth/context-user.js";
import { emailNewAccount } from "../../shared/emails/new-account-email.js";
import { paginatedData } from "../../shared/pagination/index.js";
import type { PaginationQuery } from "../../shared/validation/index.js";
import { generateTemporaryPin, hashPin } from "../../utils/crypto.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import type { CreateUserInput, UpdateUserInput } from "./users.schema.js";
import { UsersRepository } from "./users.repository.js";

export class UsersService {
  constructor(private repo: UsersRepository, private config: AppConfig) {}

  async list(query: PaginationQuery) {
    const [items, total] = await this.repo.list(query);
    return paginatedData(items, total, query);
  }

  async find(id: string) {
    const user = await this.repo.find(id);
    if (!user) throw new NotFoundError("User");
    return user;
  }

  /**
   * What a create-user form may offer: the positions this actor is allowed to
   * create, each with the extra field it requires, plus the lists those fields
   * select from. The rules mirror `create` exactly, so the form can never offer
   * a choice the API would then reject.
   */
  async formOptions(actor: AuthUser) {
    if (actor.position !== "superAdmin" && actor.position !== "clientAdmin") {
      throw forbidden("Only super administrators and client administrators can create users");
    }
    const isClientAdmin = actor.position === "clientAdmin";
    if (isClientAdmin && !actor.clientId) {
      throw forbidden("Your user account is not assigned to a client");
    }

    const [sites, clients, offices] = await this.repo.formOptions(
      isClientAdmin ? actor.clientId! : undefined
    );

    // A client administrator may only ever create client users for its own
    // client, so it is offered that one position and no sites.
    const positions = isClientAdmin
      ? [{ value: "clientUser", label: "Client user", requires: "clientId" }]
      : [
          { value: "siteManager", label: "Site manager", requires: "siteId" },
          { value: "clientAdmin", label: "Client administrator", requires: "clientDetails" },
          { value: "clientUser", label: "Client user", requires: "clientId" },
          { value: "superAdmin", label: "Super administrator", requires: null },
          { value: "headOffice", label: "Head office", requires: null },
          { value: "others", label: "Other site staff", requires: null }
        ];

    // Offices are the company's own staff structure, so a client
    // administrator — which only ever creates that client's users — is offered
    // none, the same way it is offered no sites.
    return {
      positions,
      sites: isClientAdmin ? [] : sites,
      clients,
      offices: isClientAdmin ? [] : offices
    };
  }

  async create(input: CreateUserInput, actor: AuthUser) {
    if (actor.position === "clientAdmin") {
      if (input.position !== "clientUser") {
        throw forbidden("Client administrators can only create client users");
      }
      if (!actor.clientId || input.clientId !== actor.clientId) {
        throw forbidden("Client administrators can only create users for their own client");
      }
    } else if (actor.position !== "superAdmin") {
      throw forbidden("Only super administrators and client administrators can create users");
    }

    await this.assertOffice(input.officeId);
    await this.assertRoleOffered(input.officeId ?? null, input.roleId ?? null, false);

    // The PIN entered on the form; without one, a generated PIN is shown once.
    const temporaryPin = input.pin ? undefined : generateTemporaryPin();
    const user = await this.repo.create(
      input,
      await bcrypt.hash(input.password, 12),
      hashPin(input.pin ?? temporaryPin!, this.config.PIN_HMAC_SECRET)
    );
    // The password is only ever known here, so this is the one chance to send it.
    emailNewAccount(user, { password: input.password, pin: temporaryPin });
    return { ...user, ...(temporaryPin ? { temporaryPin } : {}) };
  }

  /** `find` for request handlers, so a caller cannot read outside its reach. */
  async get(id: string, actor: AuthUser) {
    const user = await this.find(id);
    this.assertCanManage(user, actor);
    return user;
  }

  async update(id: string, input: UpdateUserInput, actor: AuthUser) {
    const target = await this.find(id);
    this.assertCanManage(target, actor);
    const { password, pin, ...profile } = input;

    const changesAccess = profile.roleId !== undefined || profile.position !== undefined;
    // Otherwise a client administrator could promote a user, or itself, into
    // an administrative role or position.
    if (changesAccess && actor.position !== "superAdmin") {
      throw forbidden("Only super administrators can change a user's role or position");
    }
    // Guards against locking yourself out, or quietly widening your own access.
    if (changesAccess && id === actor.userId) {
      throw forbidden("You cannot change your own role or position");
    }
    if (profile.position !== undefined && profile.position !== target.position) {
      const isClient = (position: string | null) =>
        position === "clientAdmin" || position === "clientUser";
      // This endpoint has no field for the client, so moving into or out of a
      // client position would leave the user attached to the wrong one, or none.
      if (isClient(target.position) || isClient(profile.position)) {
        throw new BusinessError(
          "POSITION_CHANGE_NOT_ALLOWED",
          "Only staff positions can be changed here. Client users stay attached to their client."
        );
      }
    }

    await this.assertOffice(profile.officeId);
    // Checked only when the office or the role is being changed, so a user
    // whose office was set up after they joined is left alone until edited.
    if (profile.officeId !== undefined || profile.roleId !== undefined) {
      const officeId = profile.officeId !== undefined ? profile.officeId : target.officeId;
      const roleId = profile.roleId !== undefined ? profile.roleId : target.role?.id;
      const movedOffice = profile.officeId !== undefined && profile.officeId !== target.officeId;
      await this.assertRoleOffered(officeId ?? null, roleId ?? null, movedOffice && profile.roleId === undefined);
    }

    return this.repo.update(id, {
      ...profile,
      ...(password ? { passwordHash: await bcrypt.hash(password, 12) } : {}),
      ...(pin !== undefined
        ? { pinHash: pin ? hashPin(pin, this.config.PIN_HMAC_SECRET) : null }
        : {})
    });
  }

  async changeStatus(id: string, actor: AuthUser) {
    if (id === actor.userId) throw forbidden("You cannot deactivate your own account");
    this.assertCanManage(await this.find(id), actor);
    return this.repo.updateStatus(id);
  }

  async assignSite(userId: string, siteId: string, actor: AuthUser) {
    this.assertCanManage(await this.find(userId), actor);
    if (!(await this.repo.findSite(siteId))) throw new NotFoundError("Site");
    return this.repo.assignSite(userId, siteId);
  }

  async delete(id: string, actor: AuthUser) {
    if (id === actor.userId) throw forbidden("You cannot delete your own account");
    this.assertCanManage(await this.find(id), actor);
    return this.repo.delete(id);
  }

  /**
   * The office exists and is still open. Checked here rather than left to the
   * foreign key, so an id that is wrong — or an office that has been closed —
   * comes back as a 404 naming the office instead of a database error.
   *
   * `null` is a deliberate "no office"; `undefined` means the request did not
   * mention one, and neither is checked.
   */
  private async assertOffice(officeId: string | null | undefined) {
    if (!officeId) return;
    const office = await this.repo.findOffice(officeId);
    if (!office) throw new NotFoundError("Office");
    if (office.status !== "active" || office.department.status !== "active") {
      throw new BusinessError("OFFICE_INACTIVE", "That office is closed. Choose an active one.");
    }
  }

  /**
   * The role must be one the office offers. An office whose list is still
   * empty offers every role, so nothing breaks before it is set up.
   *
   * `keptRole` is a move to another office that did not choose a new role:
   * the old one is checked against the new office, and refused with a message
   * that says to pick one there — it must not follow the person by default.
   */
  private async assertRoleOffered(officeId: string | null, roleId: string | null, keptRole: boolean) {
    if (!officeId || !roleId) return;
    const offered = await this.repo.officeRoles(officeId);
    if (offered.roles.length === 0 || offered.roles.some((role) => role.id === roleId)) return;
    const names = offered.roles.map((role) => role.name).join(", ");
    throw new BusinessError(
      "ROLE_NOT_IN_OFFICE",
      keptRole
        ? `${offered.officeName} does not offer their current role. Choose one it offers: ${names}.`
        : `${offered.officeName} offers these roles: ${names}. Choose one of them.`
    );
  }

  /** A client administrator may only reach users inside its own client. */
  private assertCanManage(target: { clientId: string | null }, actor: AuthUser) {
    if (actor.position === "superAdmin") return;
    if (actor.position === "clientAdmin") {
      if (!actor.clientId || target.clientId !== actor.clientId) {
        throw forbidden("Client administrators can only manage users for their own client");
      }
      return;
    }
    throw forbidden("Only super administrators and client administrators can manage users");
  }
}
