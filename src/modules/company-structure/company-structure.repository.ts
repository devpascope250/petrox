import { sortedBy } from "../../shared/pagination/sorting.js";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { paginationArgs } from "../../shared/pagination/index.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import type {
  CreateDepartmentSchema,
  CreateOfficeSchema,
  DepartmentListQuery,
  OfficeListQuery
} from "./company-structure.schema.js";

const departmentSelect = {
  id: true,
  departmentName: true,
  departmentCode: true,
  description: true,
  status: true,
  createdAt: true,
  /// How many offices sit under it, so the list can say whether closing it
  /// would leave people behind.
  _count: { select: { offices: true } }
} satisfies Prisma.CompanyDepartmentSelect;

const officeSelect = {
  id: true,
  officeName: true,
  officeCode: true,
  departmentId: true,
  status: true,
  createdAt: true,
  department: {
    select: { id: true, departmentName: true, departmentCode: true, status: true }
  },
  /// How many people sit in it. A closed office keeps its staff, so this is
  /// what the page shows instead of pretending it is empty.
  _count: { select: { users: true } },
  /// The roles someone here may hold. Empty: not set up, so any role.
  roles: {
    orderBy: { role: { name: "asc" } },
    select: { role: { select: { id: true, name: true, isActive: true } } }
  }
} satisfies Prisma.CompanyOfficeSelect;

type OfficeRow = Prisma.CompanyOfficeGetPayload<{ select: typeof officeSelect }>;

/** The office with its roles as a plain list rather than the join rows. */
const officeOut = ({ roles, ...office }: OfficeRow) => ({ ...office, roles: roles.map((row) => row.role) });

export class CompanyStructureRepository {
  constructor(private db: PrismaClient) {}

  /* -------------------------------------------------------------- */
  /* Departments                                                     */
  /* -------------------------------------------------------------- */

  listDepartments(query: DepartmentListQuery) {
    const where = this.departmentsMatching(query);
    return this.db.$transaction([
      this.db.companyDepartment.findMany({
        ...paginationArgs(query),
        where,
        // `createdAt` alone is not a total order: rows written in the same
        // millisecond can come back in a different order per query, which
        // repeats one row across two pages and drops another.
        orderBy: sortedBy("CompanyDepartment", query, [{ departmentName: "asc" }, { id: "asc" }]),
        select: departmentSelect
      }),
      this.db.companyDepartment.count({ where })
    ]);
  }

  findDepartment(id: string) {
    return this.db.companyDepartment.findUnique({ where: { id }, select: departmentSelect });
  }

  /** By code, for the uniqueness check. `exceptId` is the row being edited. */
  findDepartmentByCode(departmentCode: string, exceptId?: string) {
    return this.db.companyDepartment.findFirst({
      where: { departmentCode, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true, departmentName: true }
    });
  }

  createDepartment(data: CreateDepartmentSchema) {
    return this.db.companyDepartment.create({ data, select: departmentSelect });
  }

  async updateDepartment(id: string, data: CreateDepartmentSchema) {
    if (!(await this.findDepartment(id))) throw new NotFoundError("Department");
    return this.db.companyDepartment.update({ where: { id }, data, select: departmentSelect });
  }

  async changeDepartmentStatus(id: string) {
    const department = await this.findDepartment(id);
    if (!department) throw new NotFoundError("Department");
    return this.db.companyDepartment.update({
      where: { id },
      data: { status: department.status === "active" ? "inactive" : "active" },
      select: departmentSelect
    });
  }

  private departmentsMatching(query: DepartmentListQuery): Prisma.CompanyDepartmentWhereInput {
    const term = query.search?.trim();
    return {
      ...(query.status ? { status: query.status } : {}),
      ...(term
        ? {
            OR: [
              { departmentName: { contains: term } },
              { departmentCode: { contains: term } },
              { description: { contains: term } }
            ]
          }
        : {})
    };
  }

  /* -------------------------------------------------------------- */
  /* Offices                                                         */
  /* -------------------------------------------------------------- */

  listOffices(query: OfficeListQuery) {
    const where = this.officesMatching(query);
    return this.db.$transaction([
      this.db.companyOffice.findMany({
        ...paginationArgs(query),
        where,
        // Grouped by department, the way the org chart reads.
        orderBy: sortedBy("CompanyOffice", query, [
          { department: { departmentName: "asc" } },
          { officeName: "asc" },
          { id: "asc" }
        ]),
        select: officeSelect
      }),
      this.db.companyOffice.count({ where })
    ]).then(([rows, total]) => [rows.map(officeOut), total] as const);
  }

  async findOffice(id: string) {
    const office = await this.db.companyOffice.findUnique({ where: { id }, select: officeSelect });
    return office ? officeOut(office) : null;
  }

  /**
   * Sets the roles this office offers, replacing the list.
   *
   * A role still held by someone sitting in this office cannot be taken off
   * the list — they would be left holding a role their office no longer
   * offers. Move them to another role first.
   */
  setOfficeRoles(officeId: string, roleIds: string[]) {
    return this.db.$transaction(async (tx) => {
      const office = await tx.companyOffice.findUnique({ where: { id: officeId }, select: { id: true } });
      if (!office) throw new NotFoundError("Office");
      const roles = await tx.role.findMany({ where: { id: { in: roleIds } }, select: { id: true, name: true, isActive: true } });
      if (roles.length !== roleIds.length) throw new NotFoundError("Role");
      const current = await tx.companyOfficeRole.findMany({ where: { officeId }, select: { roleId: true } });
      const removed = current.map((row) => row.roleId).filter((id) => !roleIds.includes(id));
      // Only an empty list makes every role choosable again; anything else must
      // still cover the people already here.
      const held = await tx.user.findMany({
        where: { officeId, roleId: roleIds.length === 0 ? { not: null } : { in: removed } },
        select: { firstName: true, lastName: true, role: { select: { name: true } } },
        take: 5
      });
      if (roleIds.length > 0 && held.length) {
        const who = held.map((user) => `${user.firstName} ${user.lastName} (${user.role?.name})`).join(", ");
        throw new BusinessError("ROLE_STILL_HELD",
          `Still held by people in this office: ${who}. Give them another role first.`);
      }
      const inactive = roles.filter((role) => !role.isActive && !current.some((row) => row.roleId === role.id));
      if (inactive.length) {
        throw new BusinessError("ROLE_INACTIVE", `${inactive.map((role) => role.name).join(", ")} is inactive`);
      }
      await tx.companyOfficeRole.deleteMany({ where: { officeId, roleId: { notIn: roleIds } } });
      await tx.companyOfficeRole.createMany({
        data: roleIds.map((roleId) => ({ officeId, roleId })), skipDuplicates: true
      });
      const updated = await tx.companyOffice.findUniqueOrThrow({ where: { id: officeId }, select: officeSelect });
      return officeOut(updated);
    });
  }

  findOfficeByCode(officeCode: string, exceptId?: string) {
    return this.db.companyOffice.findFirst({
      where: { officeCode, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true, officeName: true }
    });
  }

  createOffice(data: CreateOfficeSchema) {
    return this.db.companyOffice.create({ data, select: officeSelect }).then(officeOut);
  }

  async updateOffice(id: string, data: CreateOfficeSchema) {
    if (!(await this.findOffice(id))) throw new NotFoundError("Office");
    return this.db.companyOffice.update({ where: { id }, data, select: officeSelect }).then(officeOut);
  }

  async changeOfficeStatus(id: string) {
    const office = await this.findOffice(id);
    if (!office) throw new NotFoundError("Office");
    return this.db.companyOffice.update({
      where: { id },
      data: { status: office.status === "active" ? "inactive" : "active" },
      select: officeSelect
    }).then(officeOut);
  }

  private officesMatching(query: OfficeListQuery): Prisma.CompanyOfficeWhereInput {
    const term = query.search?.trim();
    return {
      ...(query.status ? { status: query.status } : {}),
      ...(query.departmentId ? { departmentId: query.departmentId } : {}),
      ...(term
        ? {
            OR: [
              { officeName: { contains: term } },
              { officeCode: { contains: term } },
              // The department is how people name an office out loud, so it is
              // searchable from here too.
              { department: { is: { departmentName: { contains: term } } } },
              { department: { is: { departmentCode: { contains: term } } } }
            ]
          }
        : {})
    };
  }
}
