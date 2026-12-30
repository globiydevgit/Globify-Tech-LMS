import "server-only";
import { prisma, type Prisma } from "@/server/db/prisma";
import { AppError } from "@/server/errors";
import { storage } from "@/server/providers/storage";
import { requestMeta, audit } from "@/server/audit";
import { log } from "@/server/log";
import { sanitizeRichText } from "@/lib/sanitize";
import { ROLE_KEYS, permissionsForRoles } from "@/lib/rbac";
import {
  AUDIT,
  COMMUNITY_RULES,
  COMMUNITY_RULES_VERSION,
  REPORT_CATEGORIES,
  SOCIAL_IMAGE_MIME,
  SOCIAL_LIMITS,
  badgeForRoles,
  composePostBody,
  decodeReport,
  encodeReport,
  foldBlocks,
  isForEveryone,
  isStaffRoles,
  messagePreview,
  parsePostImages,
  postExcerpt,
  postText,
  postTitle,
  storageKeyFromUrl,
  type ReportCategory,
  type ReportKind,
} from "@/lib/social";
import { getSetting } from "./settings";
import { notify } from "./notifications";
import { deleteMedia } from "./media";
import { createDiscussion, hasBlocked, replyToDiscussion, sendMessage, toggleReaction, unreadMessageCount } from "./community";

/**
 * The community's social side, for the mobile app and the admin's moderation
 * page: posts with pictures that everyone with an account can see, private
 * messages between any two people, blocking, and reports.
 *
 * It sits on the tables the website already had (discussions, conversations,
 * messages, reports). See src/lib/social.ts for how the rest is stored.
 */

export interface Viewer {
  id: string;
  roles: readonly string[];
}

// ───────────── Switches and rules ─────────────

export async function socialFlags(): Promise<{ messagesEnabled: boolean; postsEnabled: boolean }> {
  const [messages, posts] = await Promise.all([getSetting("community.messagesEnabled") as Promise<boolean>, getSetting("community.postsEnabled") as Promise<boolean>]);
  return { messagesEnabled: messages !== false, postsEnabled: posts !== false };
}

/** Audit entries that carry state. Unlike `audit()`, a failed write must fail the request. */
async function record(actorId: string | null, action: string, entityType: string, entityId: string, after?: Prisma.InputJsonValue) {
  const meta = await requestMeta();
  await prisma.auditLog.create({ data: { actorId, actorRoles: [], action, entityType, entityId, after, ip: meta.ip, userAgent: meta.userAgent, requestId: meta.requestId } });
}

export async function hasAcceptedRules(userId: string): Promise<boolean> {
  const row = await prisma.auditLog.findFirst({ where: { actorId: userId, entityType: "CommunityRules", entityId: COMMUNITY_RULES_VERSION }, select: { id: true } });
  return !!row;
}

export async function acceptRules(userId: string): Promise<void> {
  if (!(await hasAcceptedRules(userId))) await record(userId, AUDIT.rules, "CommunityRules", COMMUNITY_RULES_VERSION);
}

async function requireRules(userId: string) {
  if (!(await hasAcceptedRules(userId))) throw AppError.forbidden("Please read and accept the community rules first.");
}

/** Everything the app's Community tab needs to know before it draws itself. */
export async function socialState(userId: string) {
  const [flags, accepted, unread] = await Promise.all([socialFlags(), hasAcceptedRules(userId), unreadMessageCount(userId)]);
  return {
    ...flags,
    rulesVersion: COMMUNITY_RULES_VERSION,
    rules: COMMUNITY_RULES,
    accepted,
    unread,
    limits: { postText: SOCIAL_LIMITS.postText, postImages: SOCIAL_LIMITS.postImages, messageText: SOCIAL_LIMITS.messageText },
    reportCategories: Object.entries(REPORT_CATEGORIES).map(([key, label]) => ({ key, label })),
  };
}

// ───────────── People ─────────────

const PERSON = {
  id: true,
  name: true,
  status: true,
  deletedAt: true,
  isTestData: true,
  avatar: { select: { url: true } },
  roles: { select: { role: { select: { key: true } } } },
} satisfies Prisma.UserSelect;

type PersonRow = Prisma.UserGetPayload<{ select: typeof PERSON }>;

export interface PersonDto {
  id: string;
  name: string;
  avatar: { url: string } | null;
  badge: "Instructor" | "Team" | null;
}

const roleKeys = (u: { roles: Array<{ role: { key: string } }> }) => u.roles.map((r) => r.role.key);

export function toPerson(u: PersonRow): PersonDto {
  return { id: u.id, name: u.name, avatar: u.avatar ? { url: u.avatar.url } : null, badge: badgeForRoles(roleKeys(u)) };
}

const BLOCK_ACTIONS = [AUDIT.block, AUDIT.unblock];

/** Everyone this person has blocked. */
export async function blockedIdsOf(userId: string): Promise<Set<string>> {
  const rows = await prisma.auditLog.findMany({ where: { actorId: userId, entityType: "User", action: { in: BLOCK_ACTIONS } }, orderBy: { createdAt: "asc" }, select: { action: true, entityId: true } });
  return foldBlocks(rows);
}

// One lookup for the website's messages and the app's: it lives with the message service.
export { hasBlocked };

function directWhere(a: string, b: string): Prisma.ConversationWhereInput {
  return { isGroup: false, AND: [{ participants: { some: { userId: a } } }, { participants: { some: { userId: b } } }] };
}

export async function blockPerson(viewerId: string, targetId: string): Promise<void> {
  if (viewerId === targetId) throw AppError.validation("You can't block yourself.");
  const target = await prisma.user.findUnique({ where: { id: targetId }, select: PERSON });
  if (!target) throw AppError.notFound("Person");
  if (isStaffRoles(roleKeys(target))) throw AppError.validation("You can't block Globify Tech's team. If something is wrong, report it and we'll look into it.");
  if (await hasBlocked(viewerId, targetId)) return;
  await record(viewerId, AUDIT.block, "User", targetId);
  // Their chat leaves the list, so nothing in it may keep counting as unread.
  const chat = await prisma.conversation.findFirst({ where: directWhere(viewerId, targetId), select: { id: true } });
  if (chat) await prisma.conversationParticipant.update({ where: { conversationId_userId: { conversationId: chat.id, userId: viewerId } }, data: { lastReadAt: new Date() } });
}

export async function unblockPerson(viewerId: string, targetId: string): Promise<void> {
  if (await hasBlocked(viewerId, targetId)) await record(viewerId, AUDIT.unblock, "User", targetId);
}

export async function listBlocked(viewerId: string): Promise<PersonDto[]> {
  const ids = [...(await blockedIdsOf(viewerId))];
  if (!ids.length) return [];
  const rows = await prisma.user.findMany({ where: { id: { in: ids } }, select: PERSON, orderBy: { name: "asc" } });
  return rows.map(toPerson);
}

/** Whom the viewer may find: active accounts, never themselves, never people they blocked. Demo accounts stay among themselves. */
async function findable(viewerId: string): Promise<Prisma.UserWhereInput> {
  const [blocked, me] = await Promise.all([blockedIdsOf(viewerId), prisma.user.findUnique({ where: { id: viewerId }, select: { isTestData: true } })]);
  return { status: "ACTIVE", deletedAt: null, id: { notIn: [viewerId, ...blocked] }, ...(me?.isTestData ? {} : { isTestData: false }) };
}

/** Without a search: the people this student most likely wants, their instructors and batchmates. */
export async function suggestedPeople(viewerId: string): Promise<PersonDto[]> {
  const student = await prisma.studentProfile.findUnique({
    where: { userId: viewerId },
    select: {
      enrollments: { select: { course: { select: { instructors: { select: { instructor: { select: { userId: true } } } } } } } },
      batches: { where: { leftAt: null }, select: { batchId: true, batch: { select: { instructor: { select: { userId: true } } } } } },
    },
  });
  if (!student) return [];
  const teachers = new Set<string>();
  for (const e of student.enrollments) for (const i of e.course.instructors) teachers.add(i.instructor.userId);
  for (const b of student.batches) if (b.batch.instructor) teachers.add(b.batch.instructor.userId);
  const batchIds = student.batches.map((b) => b.batchId);
  const mates = batchIds.length
    ? (await prisma.batchStudent.findMany({ where: { batchId: { in: batchIds }, leftAt: null, student: { userId: { not: viewerId } } }, select: { student: { select: { userId: true } } }, take: 60 })).map((m) => m.student.userId)
    : [];
  const ids = [...new Set([...teachers, ...mates])];
  if (!ids.length) return [];
  const rows = await prisma.user.findMany({ where: { AND: [await findable(viewerId), { id: { in: ids } }] }, select: PERSON });
  const order = new Map(ids.map((id, i) => [id, i]));
  return rows
    .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
    .slice(0, 30)
    .map(toPerson);
}

export async function searchPeople(viewerId: string, q: string): Promise<PersonDto[]> {
  const term = q.trim().slice(0, 60);
  if (term.length < 2) return suggestedPeople(viewerId);
  const rows = await prisma.user.findMany({ where: { AND: [await findable(viewerId), { name: { contains: term } }] }, select: PERSON, orderBy: { name: "asc" }, take: 25 });
  return rows.map(toPerson);
}

export async function getPerson(viewerId: string, id: string) {
  const row = await prisma.user.findUnique({ where: { id }, select: PERSON });
  if (!row || row.deletedAt || row.status !== "ACTIVE") throw AppError.notFound("Person");
  const [blocked, chat] = await Promise.all([hasBlocked(viewerId, id), id === viewerId ? null : prisma.conversation.findFirst({ where: directWhere(viewerId, id), select: { id: true } })]);
  return { ...toPerson(row), isSelf: id === viewerId, isStaff: isStaffRoles(roleKeys(row)), blocked, conversationId: chat?.id ?? null };
}

// ───────────── Pictures ─────────────

const signed = new Map<string, { url: string; until: number }>();

/**
 * The address to show a file from. Pictures in private messages are private:
 * they get a signed link, reused for a while so the same picture keeps the
 * same address between refreshes of a chat.
 */
export async function mediaReadUrl(m: { key: string; url: string; isPublic: boolean }): Promise<string> {
  if (m.isPublic) return m.url;
  const now = Date.now();
  const hit = signed.get(m.key);
  if (hit && hit.until > now) return hit.url;
  const url = await storage().getSignedReadUrl(m.key, 6 * 3600);
  if (signed.size > 2000) signed.clear();
  signed.set(m.key, { url, until: now + 3 * 3600 * 1000 });
  return url;
}

/** The pictures a person is attaching: theirs, finished uploading, a plain image, and in the right folder. */
async function ownImages(userId: string, mediaIds: readonly string[], folder: "community" | "messages") {
  const unique = [...new Set(mediaIds)];
  if (!unique.length) return [];
  const rows = await prisma.media.findMany({ where: { id: { in: unique }, deletedAt: null } });
  const byId = new Map(rows.map((r) => [r.id, r]));
  return unique.map((id) => {
    const m = byId.get(id);
    const meta = m?.metadata && typeof m.metadata === "object" && !Array.isArray(m.metadata) ? (m.metadata as { pending?: unknown }) : null;
    if (!m || m.uploadedById !== userId || meta?.pending === true || m.kind !== "IMAGE" || !SOCIAL_IMAGE_MIME.test(m.mime) || !m.key.startsWith(`${folder}/`)) {
      throw AppError.validation("That picture couldn't be attached. Please choose it again.");
    }
    return m;
  });
}

const postImagePrefixes = () => [storage().publicUrl("community/")];

/** Removes the files behind a post's pictures, when the author takes the post down. */
async function deleteOwnPostImages(body: string, authorId: string) {
  const base = storage().publicUrl("");
  const keys = parsePostImages(body, postImagePrefixes())
    .map((i) => storageKeyFromUrl(i.url, base))
    .filter((k): k is string => !!k);
  if (!keys.length) return;
  const rows = await prisma.media.findMany({ where: { key: { in: keys }, uploadedById: authorId, deletedAt: null }, select: { id: true } });
  for (const r of rows) await deleteMedia(r.id).catch(() => undefined);
}

// ───────────── Posts ─────────────

const POST_INCLUDE = (viewerId: string) =>
  ({
    author: { select: PERSON },
    course: { select: { id: true, title: true } },
    batch: { select: { id: true, code: true } },
    group: { select: { id: true, name: true } },
    reactions: { where: { userId: viewerId }, select: { id: true }, take: 1 },
    _count: { select: { reactions: true } },
  }) satisfies Prisma.DiscussionInclude;

type PostRow = Prisma.DiscussionGetPayload<{ include: ReturnType<typeof POST_INCLUDE> }>;

function toPost(d: PostRow, viewerId: string, prefixes: readonly string[]) {
  return {
    id: d.id,
    title: d.title,
    body: d.body,
    text: postText(d.body),
    images: parsePostImages(d.body, prefixes),
    isQuestion: d.isQuestion,
    isResolved: d.isResolved,
    isPinned: d.isPinned,
    isLocked: d.isLocked,
    createdAt: d.createdAt,
    lastReplyAt: d.lastReplyAt,
    author: toPerson(d.author),
    course: d.course,
    batch: d.batch,
    group: d.group,
    audience: isForEveryone(d) ? ("everyone" as const) : d.groupId ? ("group" as const) : d.batchId ? ("batch" as const) : ("course" as const),
    replyCount: d.replyCount,
    likeCount: d._count.reactions,
    liked: d.reactions.length > 0,
    mine: d.authorId === viewerId,
    // Read by app versions up to 1.0.13.
    _count: { replies: d.replyCount, reactions: d._count.reactions },
  };
}

/** The courses, batches and groups whose discussions this person takes part in. */
async function scopesOf(userId: string) {
  const student = await prisma.studentProfile.findUnique({
    where: { userId },
    select: { id: true, enrollments: { select: { courseId: true } }, batches: { where: { leftAt: null }, select: { batchId: true } } },
  });
  const groups = await prisma.groupMember.findMany({ where: { userId }, select: { groupId: true } });
  return { studentId: student?.id ?? null, courseIds: student?.enrollments.map((e) => e.courseId) ?? [], batchIds: student?.batches.map((b) => b.batchId) ?? [], groupIds: groups.map((g) => g.groupId) };
}

const EVERYONE: Prisma.DiscussionWhereInput = { courseId: null, batchId: null, lessonId: null, groupId: null };

export interface FeedParams {
  /** "everyone": posts for all accounts. "courses": the person's course, batch and group discussions. */
  scope?: "all" | "everyone" | "courses";
  courseId?: string;
  authorId?: string;
  q?: string;
  /** "new": newest post first. "active" (the default): pinned, then latest reply. */
  sort?: "new" | "active";
  page?: number;
  pageSize?: number;
}

/** Posts for everyone plus the discussions of the viewer's own courses, batches and groups. */
export async function feed(viewer: Viewer, params: FeedParams = {}) {
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(50, Math.max(1, params.pageSize ?? 20));
  const [flags, blocked, scopes] = await Promise.all([socialFlags(), blockedIdsOf(viewer.id), scopesOf(viewer.id)]);
  const mine: Prisma.DiscussionWhereInput[] = [{ courseId: { in: scopes.courseIds } }, { batchId: { in: scopes.batchIds } }, { groupId: { in: scopes.groupIds } }, { group: { isPrivate: false } }];
  // With posts switched off, people still see their own, so nothing looks lost.
  const everyone: Prisma.DiscussionWhereInput = flags.postsEnabled ? EVERYONE : { ...EVERYONE, authorId: viewer.id };
  const visible: Prisma.DiscussionWhereInput[] = params.courseId
    ? [{ courseId: params.courseId, ...(isStaffRoles(viewer.roles) ? {} : { OR: mine }) }]
    : params.scope === "everyone"
      ? [everyone]
      : params.scope === "courses"
        ? mine
        : [everyone, ...mine];
  const where: Prisma.DiscussionWhereInput = {
    deletedAt: null,
    AND: [
      { OR: visible },
      ...(blocked.size ? [{ authorId: { notIn: [...blocked] } }] : []),
      ...(params.authorId ? [{ authorId: params.authorId }] : []),
      ...(params.q?.trim() ? [{ OR: [{ title: { contains: params.q.trim() } }, { body: { contains: params.q.trim() } }] }] : []),
    ],
  };
  const orderBy: Prisma.DiscussionOrderByWithRelationInput[] =
    params.sort === "new" ? [{ isPinned: "desc" }, { createdAt: "desc" }] : [{ isPinned: "desc" }, { lastReplyAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }];
  const [rows, total] = await Promise.all([prisma.discussion.findMany({ where, orderBy, skip: (page - 1) * pageSize, take: pageSize, include: POST_INCLUDE(viewer.id) }), prisma.discussion.count({ where })]);
  const prefixes = postImagePrefixes();
  return { items: rows.map((d) => toPost(d, viewer.id, prefixes)), total, page, pageSize };
}

type Scoped = { authorId: string; courseId: string | null; batchId: string | null; lessonId: string | null; groupId: string | null };

/** May this person read (and so reply to, like or report) the discussion? */
async function canSee(viewer: Viewer, d: Scoped): Promise<boolean> {
  if (isStaffRoles(viewer.roles) || d.authorId === viewer.id) return true;
  if (isForEveryone(d)) return (await socialFlags()).postsEnabled;
  if (d.groupId) {
    const g = await prisma.group.findUnique({ where: { id: d.groupId }, select: { isPrivate: true, members: { where: { userId: viewer.id }, select: { userId: true } } } });
    return !!g && (!g.isPrivate || g.members.length > 0);
  }
  const student = await prisma.studentProfile.findUnique({ where: { userId: viewer.id }, select: { id: true } });
  if (!student) return false;
  if (d.batchId) {
    const m = await prisma.batchStudent.findUnique({ where: { batchId_studentId: { batchId: d.batchId, studentId: student.id } }, select: { leftAt: true } });
    if (m && !m.leftAt) return true;
  }
  if (d.courseId) {
    const e = await prisma.enrollment.findUnique({ where: { studentId_courseId: { studentId: student.id, courseId: d.courseId } }, select: { id: true } });
    if (e) return true;
  }
  return false;
}

async function visibleDiscussion(viewer: Viewer, id: string) {
  const d = await prisma.discussion.findFirst({ where: { id, deletedAt: null }, select: { id: true, authorId: true, courseId: true, batchId: true, lessonId: true, groupId: true, isLocked: true, body: true, title: true } });
  // "Not found" either way: an address must not confirm that a discussion exists.
  if (!d || !(await canSee(viewer, d))) throw AppError.notFound("Discussion");
  return d;
}

export async function getPost(viewer: Viewer, id: string) {
  await visibleDiscussion(viewer, id);
  const [d, blocked] = await Promise.all([
    prisma.discussion.findUniqueOrThrow({
      where: { id },
      include: {
        ...POST_INCLUDE(viewer.id),
        lesson: { select: { id: true, title: true } },
        replies: { where: { deletedAt: null }, orderBy: [{ isAccepted: "desc" }, { createdAt: "asc" }], include: { author: { select: PERSON }, reactions: { select: { userId: true, emoji: true } } } },
      },
    }),
    blockedIdsOf(viewer.id),
  ]);
  const replies = d.replies
    .filter((r) => !blocked.has(r.authorId))
    .map((r) => ({
      id: r.id,
      parentId: r.parentId,
      body: r.body,
      text: postText(r.body),
      createdAt: r.createdAt,
      author: toPerson(r.author),
      isAccepted: r.isAccepted,
      isStaff: isStaffRoles(roleKeys(r.author)),
      likeCount: r.reactions.length,
      liked: r.reactions.some((x) => x.userId === viewer.id),
      mine: r.authorId === viewer.id,
      // Read by app versions up to 1.0.13.
      isAcceptedAnswer: r.isAccepted,
      reactions: r.reactions.map((x) => ({ emoji: x.emoji })),
    }));
  const post = toPost(d, viewer.id, postImagePrefixes());
  return { ...post, lesson: d.lesson, replies, reactions: Array.from({ length: post.likeCount }, () => ({ emoji: "❤️" })) };
}

export interface NewPost {
  text: string;
  title?: string;
  mediaIds?: readonly string[];
  courseId?: string | null;
  lessonId?: string | null;
  isQuestion?: boolean;
}

export async function createPost(viewer: Viewer, input: NewPost): Promise<{ id: string }> {
  const text = input.text.trim();
  const mediaIds = input.mediaIds ?? [];
  if (text.length > SOCIAL_LIMITS.postText) throw AppError.validation(`Posts can be up to ${SOCIAL_LIMITS.postText} characters.`);
  if (mediaIds.length > SOCIAL_LIMITS.postImages) throw AppError.validation(`A post can have up to ${SOCIAL_LIMITS.postImages} pictures.`);
  if (!text && !mediaIds.length) throw AppError.validation("Write something or add a picture.");
  if (mediaIds.length) await requireRules(viewer.id);
  const images = await ownImages(viewer.id, mediaIds, "community");
  const body = composePostBody(text, images.map((m) => ({ url: m.url, width: m.width, height: m.height })));
  const title = input.title?.trim() || postTitle(text, images.length);
  if (input.courseId) {
    // A course discussion: the existing service checks the enrolment.
    const d = await createDiscussion({ authorId: viewer.id, isStaff: isStaffRoles(viewer.roles), courseId: input.courseId, lessonId: input.lessonId ?? null, title, body, isQuestion: !!input.isQuestion });
    return { id: d.id };
  }
  if (!(await socialFlags()).postsEnabled) throw AppError.forbidden("Posting for everyone is switched off right now.");
  const d = await prisma.discussion.create({ data: { authorId: viewer.id, title, body: sanitizeRichText(body), isQuestion: !!input.isQuestion } });
  return { id: d.id };
}

export async function replyToPost(viewer: Viewer, discussionId: string, text: string, parentId?: string | null): Promise<{ id: string }> {
  if (!text.trim()) throw AppError.validation("Write a reply first.");
  const d = await visibleDiscussion(viewer, discussionId);
  if (d.authorId !== viewer.id && (await hasBlocked(d.authorId, viewer.id))) throw AppError.forbidden("You can't reply to this post.");
  // The scope was checked above, for people with and without a student profile alike.
  const reply = await replyToDiscussion({ authorId: viewer.id, isStaff: true, discussionId, parentId: parentId ?? null, body: composePostBody(text, []) });
  return { id: reply.id };
}

export async function likePost(viewer: Viewer, discussionId: string, replyId: string | null, emoji: string) {
  await visibleDiscussion(viewer, discussionId);
  if (replyId) {
    const r = await prisma.discussionReply.findFirst({ where: { id: replyId, discussionId, deletedAt: null }, select: { id: true } });
    if (!r) throw AppError.notFound("Reply");
  }
  return toggleReaction({ userId: viewer.id, discussionId: replyId ? null : discussionId, replyId, emoji });
}

export async function deleteOwnPost(viewer: Viewer, id: string): Promise<void> {
  const d = await prisma.discussion.findFirst({ where: { id, deletedAt: null }, select: { id: true, authorId: true, body: true } });
  if (!d) throw AppError.notFound("Discussion");
  if (d.authorId !== viewer.id) throw AppError.forbidden("You can only delete your own posts.");
  await prisma.discussion.update({ where: { id }, data: { deletedAt: new Date() } });
  await deleteOwnPostImages(d.body, viewer.id);
}

async function hideReply(id: string, discussionId: string) {
  await prisma.$transaction([prisma.discussionReply.update({ where: { id }, data: { deletedAt: new Date() } }), prisma.discussion.updateMany({ where: { id: discussionId, replyCount: { gt: 0 } }, data: { replyCount: { decrement: 1 } } })]);
}

export async function deleteOwnReply(viewer: Viewer, replyId: string): Promise<void> {
  const r = await prisma.discussionReply.findFirst({ where: { id: replyId, deletedAt: null }, select: { id: true, authorId: true, discussionId: true } });
  if (!r) throw AppError.notFound("Reply");
  if (r.authorId !== viewer.id) throw AppError.forbidden("You can only delete your own replies.");
  await hideReply(r.id, r.discussionId);
}

// ───────────── Reports ─────────────

/** The roles that may moderate, from the permission table. */
function moderatorRoles(): string[] {
  return ROLE_KEYS.filter((r) => permissionsForRoles([r]).has("community.moderate"));
}

const MODERATION_PATH = "/admin/moderation";

/** One line in each moderator's notifications, until they have looked. Never fails the report. */
async function notifyModerators() {
  try {
    const mods = await prisma.user.findMany({ where: { status: "ACTIVE", deletedAt: null, roles: { some: { role: { key: { in: moderatorRoles() as never } } } } }, select: { id: true }, take: 40 });
    for (const m of mods) {
      const waiting = await prisma.notification.findFirst({ where: { userId: m.id, channel: "IN_APP", event: "SYSTEM", readAt: null, href: MODERATION_PATH }, select: { id: true } });
      if (waiting) continue;
      await notify({ userId: m.id, event: "SYSTEM", data: {}, href: MODERATION_PATH, fallback: { title: "New report in the community", body: "Someone reported a post, a message or a person. Please review it." }, channels: ["IN_APP"] });
    }
  } catch (error) {
    log.error("moderator notification failed", { error: (error as Error).message });
  }
}

function cleanNote(note: string | undefined): string {
  return (note ?? "").trim().slice(0, SOCIAL_LIMITS.reportNote);
}

export async function reportPost(viewer: Viewer, target: { discussionId: string; replyId?: string | null }, category: ReportCategory, note?: string): Promise<void> {
  await visibleDiscussion(viewer, target.discussionId);
  const reply = target.replyId ? await prisma.discussionReply.findFirst({ where: { id: target.replyId, discussionId: target.discussionId, deletedAt: null }, select: { id: true, authorId: true, body: true } }) : null;
  if (target.replyId && !reply) throw AppError.notFound("Reply");
  const post = reply ? null : await prisma.discussion.findUniqueOrThrow({ where: { id: target.discussionId }, select: { authorId: true, body: true, title: true } });
  const authorId = reply?.authorId ?? post!.authorId;
  if (authorId === viewer.id) throw AppError.validation("You can't report your own post.");
  const where = reply ? { replyId: reply.id } : { discussionId: target.discussionId, replyId: null };
  const mine = await prisma.report.findFirst({ where: { ...where, reporterId: viewer.id, status: "OPEN" }, select: { id: true } });
  if (mine) return;
  const kind: ReportKind = reply ? "reply" : "post";
  const excerpt = reply ? postText(reply.body).slice(0, 500) : postExcerpt(post!.title, post!.body);
  await prisma.report.create({ data: { reporterId: viewer.id, discussionId: reply ? null : target.discussionId, replyId: reply?.id ?? null, reason: encodeReport({ kind, category, note: cleanNote(note), userId: authorId, excerpt }) } });

  // Enough different people reporting the same thing hides it until a moderator decides.
  const reporters = await prisma.report.findMany({ where: { ...where, status: "OPEN" }, select: { reporterId: true }, distinct: ["reporterId"] });
  if (reporters.length >= SOCIAL_LIMITS.autoHideReports) {
    if (reply) await hideReply(reply.id, target.discussionId);
    else await prisma.discussion.update({ where: { id: target.discussionId }, data: { deletedAt: new Date() } });
    await record(null, AUDIT.autoHide, reply ? "DiscussionReply" : "Discussion", reply?.id ?? target.discussionId, { reports: reporters.length });
  }
  await notifyModerators();
}

export async function reportPerson(viewer: Viewer, userId: string, category: ReportCategory, note?: string): Promise<void> {
  if (userId === viewer.id) throw AppError.validation("You can't report yourself.");
  const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!target) throw AppError.notFound("Person");
  await prisma.report.create({ data: { reporterId: viewer.id, reason: encodeReport({ kind: "user", category, note: cleanNote(note), userId }) } });
  await notifyModerators();
}

export async function reportMessage(viewer: Viewer, conversationId: string, messageId: string, category: ReportCategory, note?: string): Promise<void> {
  await membership(conversationId, viewer.id);
  const m = await prisma.message.findFirst({ where: { id: messageId, conversationId, deletedAt: null }, select: { id: true, senderId: true, body: true, attachmentId: true } });
  if (!m) throw AppError.notFound("Message");
  if (m.senderId === viewer.id) throw AppError.validation("You can't report your own message.");
  await prisma.report.create({
    data: { reporterId: viewer.id, reason: encodeReport({ kind: "message", category, note: cleanNote(note), userId: m.senderId, messageId: m.id, conversationId, excerpt: m.body.slice(0, 500), mediaId: m.attachmentId }) },
  });
  await notifyModerators();
}

// ───────────── Moderation (admin) ─────────────

export interface ReportView {
  id: string;
  createdAt: Date;
  status: "OPEN" | "RESOLVED" | "DISMISSED";
  kind: ReportKind;
  category: string;
  note: string;
  reporter: { id: string; name: string };
  person: { id: string; name: string; email: string; status: string; isStaff: boolean } | null;
  excerpt: string;
  images: string[];
  /** The content is hidden right now (removed by a moderator, by its author, or by reports). */
  removed: boolean;
  /** There is something to remove or put back. */
  hasContent: boolean;
  link: string | null;
}

/** The moderation queue: every report with what it is about, newest first. */
export async function listReports(params: { status?: "OPEN" | "ALL"; page?: number; pageSize?: number } = {}) {
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(100, params.pageSize ?? 30);
  const where: Prisma.ReportWhereInput = params.status === "ALL" ? {} : { status: "OPEN" };
  const [rows, total, open] = await Promise.all([
    prisma.report.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: {
        reporter: { select: { id: true, name: true } },
        discussion: { select: { id: true, title: true, body: true, deletedAt: true, authorId: true } },
        reply: { select: { id: true, body: true, deletedAt: true, authorId: true, discussionId: true } },
      },
    }),
    prisma.report.count({ where }),
    prisma.report.count({ where: { status: "OPEN" } }),
  ]);
  const decoded = rows.map((r) => ({ row: r, details: decodeReport(r.reason) }));
  const messageIds = decoded.map((d) => d.details?.messageId).filter((id): id is string => !!id);
  const messages = messageIds.length ? await prisma.message.findMany({ where: { id: { in: messageIds } }, select: { id: true, body: true, deletedAt: true, senderId: true, attachment: { select: { key: true, url: true, isPublic: true, deletedAt: true } } } }) : [];
  const messageById = new Map(messages.map((m) => [m.id, m]));
  const personIds = new Set<string>();
  for (const { row, details } of decoded) {
    const id = details?.userId ?? row.reply?.authorId ?? row.discussion?.authorId;
    if (id) personIds.add(id);
  }
  const people = personIds.size ? await prisma.user.findMany({ where: { id: { in: [...personIds] } }, select: { id: true, name: true, email: true, status: true, roles: { select: { role: { select: { key: true } } } } } }) : [];
  const personById = new Map(people.map((p) => [p.id, { id: p.id, name: p.name, email: p.email, status: p.status as string, isStaff: isStaffRoles(roleKeys(p)) }]));
  const prefixes = postImagePrefixes();

  const items: ReportView[] = [];
  for (const { row, details } of decoded) {
    const kind: ReportKind = details?.kind ?? (row.replyId ? "reply" : "post");
    const message = details?.messageId ? messageById.get(details.messageId) : undefined;
    const personId = details?.userId ?? row.reply?.authorId ?? row.discussion?.authorId ?? null;
    const images =
      kind === "post" && row.discussion
        ? parsePostImages(row.discussion.body, prefixes).map((i) => i.url)
        : message?.attachment && !message.attachment.deletedAt
          ? [await mediaReadUrl(message.attachment)]
          : [];
    const discussionId = row.discussion?.id ?? row.reply?.discussionId ?? null;
    items.push({
      id: row.id,
      createdAt: row.createdAt,
      status: row.status,
      kind,
      category: details ? REPORT_CATEGORIES[details.category] : "Reported on the website",
      note: details ? details.note : row.reason,
      reporter: row.reporter,
      person: personId ? (personById.get(personId) ?? null) : null,
      excerpt: details?.excerpt ?? (row.reply ? postText(row.reply.body).slice(0, 500) : row.discussion ? postExcerpt(row.discussion.title, row.discussion.body) : ""),
      images,
      removed: kind === "post" ? !!row.discussion?.deletedAt : kind === "reply" ? !!row.reply?.deletedAt : kind === "message" ? !message || !!message.deletedAt : false,
      hasContent: kind === "post" ? !!row.discussion : kind === "reply" ? !!row.reply : kind === "message" ? !!message : false,
      link: discussionId ? `/student/community/${discussionId}` : null,
    });
  }
  return { items, total, open, page, pageSize };
}

export type ModerationAction = "remove" | "restore" | "suspend" | "resolve" | "dismiss";

/**
 * What a moderator does with a report. Removing or suspending also closes the
 * other open reports about the same thing, so the queue shows it once.
 */
export async function moderateReport(actor: Viewer, reportId: string, action: ModerationAction): Promise<void> {
  const report = await prisma.report.findUnique({ where: { id: reportId }, include: { reply: { select: { id: true, discussionId: true, deletedAt: true, authorId: true } }, discussion: { select: { id: true, deletedAt: true, authorId: true } } } });
  if (!report) throw AppError.notFound("Report");
  const details = decodeReport(report.reason);
  const kind: ReportKind = details?.kind ?? (report.replyId ? "reply" : "post");
  const personId = details?.userId ?? report.reply?.authorId ?? report.discussion?.authorId ?? null;
  const close = (status: "RESOLVED" | "DISMISSED", where: Prisma.ReportWhereInput) => prisma.report.updateMany({ where: { ...where, status: "OPEN" }, data: { status, resolvedById: actor.id, resolvedAt: new Date() } });
  const sameTarget: Prisma.ReportWhereInput = kind === "post" && report.discussionId ? { discussionId: report.discussionId, replyId: null } : kind === "reply" && report.replyId ? { replyId: report.replyId } : { id: report.id };

  if (action === "remove" || action === "restore") {
    const deletedAt = action === "remove" ? new Date() : null;
    if (kind === "post" && report.discussion) {
      await prisma.discussion.update({ where: { id: report.discussion.id }, data: { deletedAt } });
    } else if (kind === "reply" && report.reply) {
      if (!!report.reply.deletedAt !== (action === "remove")) {
        await prisma.$transaction([
          prisma.discussionReply.update({ where: { id: report.reply.id }, data: { deletedAt } }),
          action === "remove" ? prisma.discussion.updateMany({ where: { id: report.reply.discussionId, replyCount: { gt: 0 } }, data: { replyCount: { decrement: 1 } } }) : prisma.discussion.update({ where: { id: report.reply.discussionId }, data: { replyCount: { increment: 1 } } }),
        ]);
      }
    } else if (kind === "message" && details?.messageId) {
      await prisma.message.updateMany({ where: { id: details.messageId }, data: { deletedAt } });
    } else {
      throw AppError.validation("There is nothing to remove for this report.");
    }
    await close(action === "remove" ? "RESOLVED" : "DISMISSED", sameTarget);
  } else if (action === "suspend") {
    if (!personId) throw AppError.validation("This report doesn't name a person.");
    if (personId === actor.id) throw AppError.validation("You can't suspend yourself.");
    const person = await prisma.user.findUnique({ where: { id: personId }, select: { roles: { select: { role: { select: { key: true } } } } } });
    if (!person) throw AppError.notFound("Person");
    if (isStaffRoles(roleKeys(person))) throw AppError.validation("This account belongs to the team. Suspend a team member under Users, not from a report.");
    // Suspending signs the person out everywhere.
    await prisma.user.update({ where: { id: personId }, data: { status: "SUSPENDED", sessionVersion: { increment: 1 } } });
    await close("RESOLVED", sameTarget);
  } else {
    await close(action === "resolve" ? "RESOLVED" : "DISMISSED", { id: report.id });
  }
  await audit({ actorId: actor.id, actorRoles: [...actor.roles], action: `community.report.${action}`, entityType: "Report", entityId: report.id, after: { kind, personId } });
}

// ───────────── Private messages ─────────────

const CHAT_PEOPLE = { participants: { include: { user: { select: PERSON } } } } satisfies Prisma.ConversationInclude;

async function membership(conversationId: string, userId: string) {
  const member = await prisma.conversationParticipant.findUnique({ where: { conversationId_userId: { conversationId, userId } } });
  // "Not found" and not "forbidden": an id must not confirm that a conversation exists.
  if (!member) throw AppError.notFound("Conversation");
  return member;
}

function chatDto(c: { id: string; title: string | null; isGroup: boolean; participants: Array<{ userId: string; user: PersonRow }> }, viewerId: string, blocked: ReadonlySet<string>, messagesEnabled: boolean) {
  const others = c.participants.filter((p) => p.userId !== viewerId).map((p) => p.user);
  const other = !c.isGroup ? (others[0] ?? null) : null;
  const iBlocked = !!other && blocked.has(other.id);
  const gone = !!other && (other.status !== "ACTIVE" || !!other.deletedAt);
  return {
    id: c.id,
    title: c.title ?? (others.map((o) => o.name).join(", ") || "Conversation"),
    isGroup: c.isGroup,
    other: other ? { ...toPerson(other), isStaff: isStaffRoles(roleKeys(other)) } : null,
    people: others.map(toPerson),
    blocked: iBlocked,
    canSend: messagesEnabled && !iBlocked && !gone,
  };
}

/** The viewer's conversations that have at least one message, newest first. Chats with blocked people are left out. */
export async function listChats(viewerId: string) {
  const [blocked, flags, rows] = await Promise.all([
    blockedIdsOf(viewerId),
    socialFlags(),
    prisma.conversationParticipant.findMany({
      where: { userId: viewerId, conversation: { lastMessageAt: { not: null } } },
      orderBy: { conversation: { lastMessageAt: "desc" } },
      take: 60,
      include: { conversation: { include: { ...CHAT_PEOPLE, messages: { where: { deletedAt: null }, orderBy: { createdAt: "desc" }, take: 1, select: { body: true, senderId: true, createdAt: true, attachmentId: true } } } } },
    }),
  ]);
  const items = [];
  for (const r of rows) {
    const dto = chatDto(r.conversation, viewerId, blocked, flags.messagesEnabled);
    if (dto.blocked) continue;
    const last = r.conversation.messages[0] ?? null;
    const unread = await prisma.message.count({ where: { conversationId: r.conversationId, deletedAt: null, NOT: { senderId: viewerId }, createdAt: { gt: r.lastReadAt ?? new Date(0) } } });
    items.push({ ...dto, unread, last: last ? { text: messagePreview(last.body, !!last.attachmentId), mine: last.senderId === viewerId, createdAt: last.createdAt } : null, lastMessageAt: r.conversation.lastMessageAt });
  }
  return { items, unread: items.reduce((sum, i) => sum + i.unread, 0) };
}

/** Opens the chat between two people, making it if they never wrote to each other. Sends nothing. */
export async function openChat(viewer: Viewer, otherId: string): Promise<{ id: string }> {
  if (otherId === viewer.id) throw AppError.validation("You can't message yourself.");
  if (!(await socialFlags()).messagesEnabled) throw AppError.forbidden("Messages are switched off right now.");
  await requireRules(viewer.id);
  const other = await prisma.user.findUnique({ where: { id: otherId }, select: { id: true, status: true, deletedAt: true } });
  if (!other || other.deletedAt || other.status !== "ACTIVE") throw AppError.notFound("Person");
  if (await hasBlocked(viewer.id, otherId)) throw AppError.conflict("You blocked this person. Unblock them to send a message.");
  if (await hasBlocked(otherId, viewer.id)) throw AppError.forbidden("You can't message this person.");
  const existing = await prisma.conversation.findFirst({ where: directWhere(viewer.id, otherId), select: { id: true } });
  if (existing) return existing;
  const created = await prisma.conversation.create({ data: { isGroup: false, participants: { create: [{ userId: viewer.id }, { userId: otherId }] } }, select: { id: true } });
  return created;
}

const MESSAGE_SELECT = {
  id: true,
  body: true,
  senderId: true,
  createdAt: true,
  sender: { select: PERSON },
  attachment: { select: { id: true, key: true, url: true, isPublic: true, kind: true, width: true, height: true, fileName: true, deletedAt: true } },
} satisfies Prisma.MessageSelect;

type MessageRow = Prisma.MessageGetPayload<{ select: typeof MESSAGE_SELECT }>;

async function messageDto(m: MessageRow, viewerId: string) {
  const a = m.attachment && !m.attachment.deletedAt ? m.attachment : null;
  const url = a ? await mediaReadUrl(a) : null;
  return {
    id: m.id,
    text: m.body,
    createdAt: m.createdAt,
    mine: m.senderId === viewerId,
    sender: toPerson(m.sender),
    image: a && a.kind === "IMAGE" ? { id: a.id, url: url!, width: a.width, height: a.height } : null,
    file: a && a.kind !== "IMAGE" ? { id: a.id, url: url!, name: a.fileName } : null,
  };
}

const THREAD_PAGE = 40;

/** One conversation: who is in it and a page of messages, oldest first. Reading it marks it read. */
export async function chatThread(viewer: Viewer, conversationId: string, before?: Date | null) {
  await membership(conversationId, viewer.id);
  const [conversation, rows, blocked, flags] = await Promise.all([
    prisma.conversation.findUniqueOrThrow({ where: { id: conversationId }, include: CHAT_PEOPLE }),
    prisma.message.findMany({ where: { conversationId, deletedAt: null, ...(before ? { createdAt: { lt: before } } : {}) }, orderBy: { createdAt: "desc" }, take: THREAD_PAGE + 1, select: MESSAGE_SELECT }),
    blockedIdsOf(viewer.id),
    socialFlags(),
  ]);
  const hasMore = rows.length > THREAD_PAGE;
  const page = rows.slice(0, THREAD_PAGE).reverse();
  if (!before) {
    await Promise.all([
      prisma.conversationParticipant.update({ where: { conversationId_userId: { conversationId, userId: viewer.id } }, data: { lastReadAt: new Date() } }),
      prisma.notification.updateMany({ where: { userId: viewer.id, channel: "IN_APP", event: "MESSAGE", readAt: null, href: { endsWith: `/messages/${conversationId}` } }, data: { readAt: new Date(), status: "READ" } }),
    ]);
  }
  return { conversation: chatDto(conversation, viewer.id, blocked, flags.messagesEnabled), messages: await Promise.all(page.map((m) => messageDto(m, viewer.id))), hasMore };
}

export async function sendChatMessage(viewer: Viewer, conversationId: string, input: { text?: string; mediaId?: string | null }) {
  const text = (input.text ?? "").trim();
  if (text.length > SOCIAL_LIMITS.messageText) throw AppError.validation(`Messages can be up to ${SOCIAL_LIMITS.messageText} characters.`);
  if (!text && !input.mediaId) throw AppError.validation("Write a message or add a picture.");
  await membership(conversationId, viewer.id);
  if (!(await socialFlags()).messagesEnabled) throw AppError.forbidden("Messages are switched off right now.");
  await requireRules(viewer.id);
  const conversation = await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId }, select: { isGroup: true, participants: { select: { userId: true, user: { select: { status: true, deletedAt: true } } } } } });
  if (!conversation.isGroup) {
    const other = conversation.participants.find((p) => p.userId !== viewer.id);
    if (!other || other.user.deletedAt || other.user.status !== "ACTIVE") throw AppError.forbidden("This person can't receive messages any more.");
    if (await hasBlocked(viewer.id, other.userId)) throw AppError.conflict("You blocked this person. Unblock them to send a message.");
    if (await hasBlocked(other.userId, viewer.id)) throw AppError.forbidden("You can't message this person.");
  }
  const [image] = input.mediaId ? await ownImages(viewer.id, [input.mediaId], "messages") : [];
  const sent = await sendMessage({ conversationId, senderId: viewer.id, body: text, attachmentId: image?.id ?? null, blocksChecked: true });
  const row = await prisma.message.findUniqueOrThrow({ where: { id: sent.id }, select: MESSAGE_SELECT });
  return messageDto(row, viewer.id);
}

/** A sender takes back their own message; its picture goes with it. */
export async function deleteOwnMessage(viewer: Viewer, conversationId: string, messageId: string): Promise<void> {
  const m = await prisma.message.findFirst({ where: { id: messageId, conversationId, deletedAt: null }, select: { id: true, senderId: true, attachmentId: true } });
  if (!m) throw AppError.notFound("Message");
  if (m.senderId !== viewer.id) throw AppError.forbidden("You can only delete your own messages.");
  await prisma.message.update({ where: { id: m.id }, data: { deletedAt: new Date() } });
  if (m.attachmentId) await deleteMedia(m.attachmentId).catch(() => undefined);
}
