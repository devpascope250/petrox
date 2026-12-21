import { sortedBy } from "../../shared/pagination/sorting.js";
import type { ApprovalType, Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { emailService } from "../../utils/emailService.js";
import { NotFoundError } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Notices: the bell. A `Notice` says what happened and where to look; each
 * person it is for has a `NoticeRecipient` row saying whether they read it.
 * Any module tells people something with `notify`, inside the transaction
 * that did the thing, so a notice is never sent for something rolled back.
 */
export async function notify(db: Db, notice: {
  type: string; title: string; description: string; link?: string | null; createdBy?: string | null; userIds: string[];
}) {
  // Not the person who caused it: they know.
  const userIds = [...new Set(notice.userIds)].filter((id) => id !== notice.createdBy);
  if (!userIds.length) return null;
  return db.notice.create({
    data: {
      type: notice.type, title: notice.title.slice(0, 191), description: notice.description, link: notice.link ?? null,
      createdBy: notice.createdBy ?? null, recipients: { create: userIds.map((userId) => ({ userId })) },
    },
    select: { id: true },
  });
}

const noticeSelect = {
  id: true, isRead: true, readAt: true,
  notice: { select: { id: true, type: true, title: true, description: true, link: true, createdAt: true, creator: { select: { id: true, firstName: true, lastName: true } } } },
} satisfies Prisma.NoticeRecipientSelect;

const present = ({ notice, ...row }: Prisma.NoticeRecipientGetPayload<{ select: typeof noticeSelect }>) => ({ ...notice, id: row.id, isRead: row.isRead, readAt: row.readAt });

/** One person's notices: their own only. */
export class Notices {
  constructor(private db: PrismaClient) {}

  async list(userId: string, query: { page: number; pageSize: number; unread?: boolean }) {
    const where: Prisma.NoticeRecipientWhereInput = { userId, ...(query.unread ? { isRead: false } : {}) };
    const [rows, total] = await this.db.$transaction([
      this.db.noticeRecipient.findMany({ ...paginationArgs(query), where, select: noticeSelect, orderBy: sortedBy("NoticeRecipient", query, [{ notice: { createdAt: "desc" } }])}),
      this.db.noticeRecipient.count({ where }),
    ]);
    return paginatedData(rows.map(present), total, query);
  }

  async unread(userId: string) {
    return { unread: await this.db.noticeRecipient.count({ where: { userId, isRead: false } }) };
  }

  async read(userId: string, id: string) {
    const done = await this.db.noticeRecipient.updateMany({ where: { id, userId, isRead: false }, data: { isRead: true, readAt: new Date() } });
    if (!done.count && !(await this.db.noticeRecipient.findFirst({ where: { id, userId }, select: { id: true } }))) throw new NotFoundError("Notice");
    return this.unread(userId);
  }

  async readAll(userId: string) {
    await this.db.noticeRecipient.updateMany({ where: { userId, isRead: false }, data: { isRead: true, readAt: new Date() } });
    return this.unread(userId);
  }
}

/** Everyone whose role holds any of these permission codes — who a notice about that work is for. */
export async function usersWithPermission(db: Db, codes: string[]) {
  const users = await db.user.findMany({
    where: { role: { isActive: true, permissions: { some: { permission: { code: { in: codes } } } } } },
    select: { id: true },
  });
  return users.map((user) => user.id);
}

/** Of those, the people who work at this site: their home site, or one they are assigned to. */
export async function siteUsersWithPermission(db: Db, siteId: string, codes: string[]) {
  const users = await db.user.findMany({
    where: {
      isActive: true,
      role: { isActive: true, permissions: { some: { permission: { code: { in: codes } } } } },
      OR: [{ siteId }, { sites: { some: { siteId, status: "active" } } }],
    },
    select: { id: true },
  });
  return users.map((user) => user.id);
}

/**
 * The same notice by email to the active approvers of `type` who asked for
 * emails (`ModuleApprover.receiveEmail`). Called after the transaction has
 * committed; a failed address is logged and never fails the work.
 */
export async function emailApprovers(
  db: Db,
  type: ApprovalType,
  notice: { title: string; description: string; link?: string | null; createdBy?: string | null; actionLabel?: string },
) {
  const approvers = await db.moduleApprover.findMany({
    where: { type, status: "active", receiveEmail: true, user: { isActive: true } },
    select: { user: { select: { id: true, email: true, firstName: true } } },
  });
  const to = approvers.map((a) => a.user).filter((u) => u.email && u.id !== notice.createdBy);
  const results = await Promise.allSettled(to.map((u) =>
    emailService.sendNoticeEmail(u.email, u.firstName, {
      title: notice.title, description: notice.description, actionPath: notice.link ?? null, actionLabel: notice.actionLabel,
    })));
  results.forEach((result, i) => {
    if (result.status === "rejected") console.error(`Could not email ${to[i]!.email} about "${notice.title}":`, result.reason);
  });
  return to.filter((_, i) => results[i]!.status === "fulfilled").map((u) => u.email);
}
