import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db, dbAvailable, disconnect, TEST_DATABASE_URL, uniq } from "./setup-db";

/**
 * The community's social side against a real database: posts with pictures
 * that everyone sees, private messages, blocking, reports and moderation,
 * through the same services the mobile API and the admin page call. Only the
 * outgoing notifications are stubbed.
 */

// Outside Next there is no data cache, so settings are read straight from the table.
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn, revalidateTag: () => {}, revalidatePath: () => {} }));
// Real rows, no real messages. The calls are still checked.
vi.mock("@/server/services/notifications", async (original) => ({ ...(await original<Record<string, unknown>>()), notify: vi.fn(async () => {}) }));

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const suite = dbAvailable ? describe : describe.skip;
const FLAGS = ["community.postsEnabled", "community.messagesEnabled"];

interface Person {
  id: string;
  studentId: string;
  name: string;
  viewer: { id: string; roles: string[] };
}

async function expectCode(run: () => Promise<unknown>, code: string) {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect((caught as { code?: string } | undefined)?.code, `expected the call to fail with ${code}`).toBe(code);
}

suite("community posts, messages, blocks and reports on a real database", () => {
  let social: typeof import("@/server/services/social");
  let community: typeof import("@/server/services/community");
  let users: typeof import("@/server/services/users");
  let appDb: typeof import("@/server/db/prisma");
  let store: typeof import("@/server/providers/storage");
  let notifyMock: ReturnType<typeof vi.fn>;

  const tag = uniq("zq").replace(/-/g, "");
  const userIds: string[] = [];
  const mediaIds: string[] = [];
  const conversationIds: string[] = [];
  let previous: Array<{ key: string; value: unknown; group: string }> = [];
  let courseId = "";
  let batchId = "";

  let a: Person, b: Person, c: Person, d: Person, e: Person, teacher: Person, admin: Person, real: Person;

  // Shared between the steps below, which run in order.
  let everyonePost = "";
  let coursePost = "";
  let picturePost = "";
  let chat = "";
  let longChat = "";
  let hiddenPost = "";
  let hostPost = "";
  let nastyReply = "";
  let reportedMessage = "";

  async function person(label: string, opts: { role?: "INSTRUCTOR" | "ADMIN"; real?: boolean } = {}): Promise<Person> {
    const name = `${tag} ${label}`;
    // Written straight to the tables, with a student number outside the GT-<year>
    // sequence. createStudentAccount takes "highest number + 1" with no retry, so
    // two test files signing people up at the same moment collide on the number.
    const user = await db().user.create({ data: { name, email: `${uniq("social")}@example.com`, status: "ACTIVE", isTestData: !opts.real } });
    userIds.push(user.id);
    await users.ensureRole(user.id, "STUDENT");
    const profile = await db().studentProfile.create({ data: { userId: user.id, studentNumber: uniq("ZQ").toUpperCase(), isTestData: !opts.real } });
    if (opts.role) await users.ensureRole(user.id, opts.role);
    const roles = opts.role === "ADMIN" ? ["ADMIN"] : opts.role ? ["STUDENT", opts.role] : ["STUDENT"];
    return { id: user.id, studentId: profile.id, name, viewer: { id: user.id, roles } };
  }

  async function picture(ownerId: string, folder: "community" | "messages", extra: Record<string, unknown> = {}) {
    const key = `${folder}/test/${uniq("pic")}.jpg`;
    const row = await db().media.create({
      data: { key, url: store.storage().publicUrl(key), kind: "IMAGE", mime: "image/jpeg", size: 1234, width: 800, height: 600, fileName: "pic.jpg", uploadedById: ownerId, isPublic: folder === "community", metadata: {}, ...extra },
    });
    mediaIds.push(row.id);
    return row;
  }

  const setFlag = (key: string, value: boolean) => db().setting.upsert({ where: { key }, update: { value }, create: { key, value, group: "community" } });
  const idsOf = (rows: ReadonlyArray<{ id: string }>) => rows.map((r) => r.id);
  const reportsBy = async (reporterId: string, status: "OPEN" | "ALL" = "ALL") => (await social.listReports({ status, pageSize: 100 })).items.filter((r) => r.reporter.id === reporterId);
  const lastNotice = () => notifyMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;

  beforeAll(async () => {
    // The services use the application's own client, which reads DATABASE_URL.
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    social = await import("@/server/services/social");
    community = await import("@/server/services/community");
    users = await import("@/server/services/users");
    appDb = await import("@/server/db/prisma");
    store = await import("@/server/providers/storage");
    notifyMock = (await import("@/server/services/notifications")).notify as unknown as ReturnType<typeof vi.fn>;

    previous = (await db().setting.findMany({ where: { key: { in: FLAGS } } })).map((s) => ({ key: s.key, value: s.value, group: s.group }));
    await db().setting.deleteMany({ where: { key: { in: FLAGS } } });

    a = await person("Asha");
    b = await person("Bilal");
    c = await person("Chand");
    d = await person("Dawood");
    e = await person("Erum");
    teacher = await person("Teacher", { role: "INSTRUCTOR" });
    admin = await person("Moderator", { role: "ADMIN" });
    real = await person("Real", { real: true });

    const course = await db().course.create({ data: { slug: uniq("social-course"), title: "Social test course", status: "PUBLISHED", publishedAt: new Date(), price: 1000, isTestData: true } });
    courseId = course.id;
    const batch = await db().batch.create({ data: { code: uniq("SOC").toUpperCase(), name: "Social test batch", courseId, capacity: 10, status: "OPEN", startDate: new Date(Date.now() + 86_400_000), isTestData: true } });
    batchId = batch.id;
    // Asha is enrolled; Asha and Bilal share a batch.
    await db().enrollment.create({ data: { studentId: a.studentId, courseId, batchId, isTestData: true } });
    await db().batchStudent.createMany({ data: [{ batchId, studentId: a.studentId }, { batchId, studentId: b.studentId }] });
  });

  afterAll(async () => {
    if (userIds.length) {
      await db().setting.deleteMany({ where: { key: { in: FLAGS } } });
      for (const s of previous) await db().setting.create({ data: { key: s.key, value: s.value as never, group: s.group } });
      await db().conversation.deleteMany({ where: { id: { in: conversationIds } } });
      await db().media.deleteMany({ where: { id: { in: mediaIds } } });
      if (courseId) await db().course.delete({ where: { id: courseId } });
      // Posts, replies, likes, reports and notifications go with their people.
      await db().user.deleteMany({ where: { id: { in: userIds } } });
    }
    await appDb?.prisma.$disconnect();
    await disconnect();
  });

  // ───────────── Rules ─────────────

  it("asks for the rules before pictures and messages, not before a text post", async () => {
    const state = await social.socialState(a.id);
    expect(state).toMatchObject({ messagesEnabled: true, postsEnabled: true, accepted: false, unread: 0, rulesVersion: "2026-12", limits: { postText: 2000, postImages: 4, messageText: 4000 } });
    expect(state.rules.length).toBeGreaterThan(4);
    expect(state.reportCategories.map((x) => x.key)).toEqual(["spam", "harassment", "inappropriate", "safety", "other"]);

    const pic = await picture(a.id, "community");
    await expectCode(() => social.createPost(a.viewer, { text: "With a picture", mediaIds: [pic.id] }), "FORBIDDEN");
    await expectCode(() => social.openChat(a.viewer, b.id), "FORBIDDEN");

    // App versions before the rules existed can still post words.
    everyonePost = (await social.createPost(a.viewer, { text: `${tag} first words\nsecond line` })).id;

    await social.acceptRules(a.id);
    await social.acceptRules(a.id);
    expect(await db().auditLog.count({ where: { actorId: a.id, action: "community.rules.accepted" } })).toBe(1);
    expect((await social.socialState(a.id)).accepted).toBe(true);
    expect((await social.socialState(b.id)).accepted).toBe(false);
  });

  // ───────────── Posts ─────────────

  it("shows a post for everyone to every account, in the app and on the website", async () => {
    const seen = (await social.feed(b.viewer, { authorId: a.id })).items.find((p) => p.id === everyonePost);
    expect(seen).toMatchObject({
      title: `${tag} first words`,
      text: `${tag} first words\nsecond line`,
      audience: "everyone",
      mine: false,
      liked: false,
      likeCount: 0,
      replyCount: 0,
      images: [],
      course: null,
      author: { id: a.id, name: a.name, badge: null, avatar: null },
      _count: { replies: 0, reactions: 0 },
    });
    expect(idsOf((await social.feed(b.viewer, { scope: "everyone", q: tag })).items)).toContain(everyonePost);
    expect(idsOf((await social.feed(b.viewer, { scope: "courses", q: tag })).items)).not.toContain(everyonePost);
    expect((await social.feed(a.viewer, { q: tag, sort: "new" })).items.find((p) => p.id === everyonePost)?.mine).toBe(true);
    expect(idsOf((await social.feed(admin.viewer, { q: tag })).items)).toContain(everyonePost);
    // An account with no student profile at all sees it too, and can post.
    const bare = await db().user.create({ data: { email: `${uniq("bare")}@example.com`, name: "No Profile", status: "ACTIVE", isTestData: true } });
    userIds.push(bare.id);
    const outsider = { id: bare.id, roles: [] as string[] };
    expect(idsOf((await social.feed(outsider, { q: tag })).items)).toEqual([everyonePost]);
    const theirs = (await social.createPost(outsider, { text: "hello from outside" })).id;
    expect((await social.getPost(b.viewer, theirs)).author).toMatchObject({ id: bare.id, badge: null });
    await social.deleteOwnPost(outsider, theirs);
    // The website's community page.
    expect(idsOf((await community.feedForStudent(b.studentId, { q: tag })).items)).toContain(everyonePost);
    expect((await social.getPost(b.viewer, everyonePost)).replies).toEqual([]);
  });

  it("keeps a course discussion inside the course", async () => {
    coursePost = (await social.createPost(a.viewer, { text: `${tag} course question`, courseId, isQuestion: true })).id;
    const mine = (await social.feed(a.viewer, { q: tag })).items.find((p) => p.id === coursePost);
    expect(mine).toMatchObject({ audience: "course", isQuestion: true, course: { id: courseId } });
    expect(idsOf((await social.feed(a.viewer, { courseId })).items)).toEqual([coursePost]);
    expect(idsOf((await social.feed(a.viewer, { scope: "courses", q: tag })).items)).toEqual([coursePost]);

    expect(idsOf((await social.feed(b.viewer, { q: tag })).items)).not.toContain(coursePost);
    expect((await social.feed(b.viewer, { courseId })).items).toEqual([]);
    expect(idsOf((await community.feedForStudent(b.studentId, { q: tag })).items)).not.toContain(coursePost);
    await expectCode(() => social.getPost(b.viewer, coursePost), "NOT_FOUND");
    await expectCode(() => social.replyToPost(b.viewer, coursePost, "hello"), "NOT_FOUND");
    await expectCode(() => social.likePost(b.viewer, coursePost, null, "❤️"), "NOT_FOUND");
    await expectCode(() => social.reportPost(b.viewer, { discussionId: coursePost }, "spam"), "NOT_FOUND");
    await expectCode(() => social.createPost(b.viewer, { text: "Let me in", courseId }), "FORBIDDEN");

    // The institute's own accounts see every course.
    expect((await social.getPost(teacher.viewer, coursePost)).id).toBe(coursePost);
    expect(idsOf((await social.feed(teacher.viewer, { courseId })).items)).toEqual([coursePost]);
  });

  it("attaches the author's own pictures and nobody else's", async () => {
    const p1 = await picture(a.id, "community", { width: 1200, height: 900 });
    const p2 = await picture(a.id, "community", { width: null, height: null });
    picturePost = (await social.createPost(a.viewer, { text: `${tag} two pictures`, mediaIds: [p1.id, p2.id, p1.id] })).id;
    const post = await social.getPost(b.viewer, picturePost);
    expect(post.images).toEqual([
      { url: p1.url, width: 1200, height: 900 },
      { url: p2.url, width: null, height: null },
    ]);
    expect(post.text).toBe(`${tag} two pictures`);
    expect(post.title).toBe(`${tag} two pictures`);
    expect((await social.feed(b.viewer, { q: tag })).items.find((p) => p.id === picturePost)?.images).toHaveLength(2);

    const p3 = await picture(a.id, "community");
    const only = await social.getPost(a.viewer, (await social.createPost(a.viewer, { text: "   ", mediaIds: [p3.id] })).id);
    expect(only).toMatchObject({ title: "Photo", text: "", images: [{ url: p3.url, width: 800, height: 600 }] });

    const refuse = (mediaIds: string[], text = "x") => expectCode(() => social.createPost(a.viewer, { text, mediaIds }), "VALIDATION");
    await refuse([(await picture(b.id, "community")).id]);
    await refuse([(await picture(a.id, "messages")).id]);
    await refuse([(await picture(a.id, "community", { metadata: { pending: true } })).id]);
    await refuse([(await picture(a.id, "community", { mime: "image/svg+xml" })).id]);
    await refuse([(await picture(a.id, "community", { kind: "DOCUMENT", mime: "application/pdf" })).id]);
    await refuse([(await picture(a.id, "community", { deletedAt: new Date() })).id]);
    await refuse([randomUUID()]);
    await refuse([p3.id, p3.id, p3.id, p3.id, p3.id]);
    await refuse([], "   ");
    await refuse([], "x".repeat(2001));
  });

  it("lets people reply, like and delete only what is theirs", async () => {
    notifyMock.mockClear();
    const reply = await social.replyToPost(b.viewer, everyonePost, "Nice <b>one</b>\nsecond line");
    expect(notifyMock).toHaveBeenCalledWith(expect.objectContaining({ userId: a.id, href: `/student/community/${everyonePost}` }));
    let detail = await social.getPost(a.viewer, everyonePost);
    expect(detail.replyCount).toBe(1);
    expect(detail.replies).toHaveLength(1);
    expect(detail.replies[0]).toMatchObject({ id: reply.id, text: "Nice <b>one</b>\nsecond line", mine: false, isStaff: false, liked: false, likeCount: 0, isAccepted: false, isAcceptedAnswer: false, author: { id: b.id, badge: null } });
    // What they typed is text, never markup.
    expect(detail.replies[0]!.body).not.toContain("<b>");
    await expectCode(() => social.replyToPost(b.viewer, everyonePost, "   "), "VALIDATION");

    expect(await social.likePost(b.viewer, everyonePost, null, "❤️")).toEqual({ reacted: true });
    detail = await social.getPost(b.viewer, everyonePost);
    expect(detail).toMatchObject({ liked: true, likeCount: 1, _count: { replies: 1, reactions: 1 } });
    expect(detail.reactions).toHaveLength(1);
    expect((await social.feed(a.viewer, { q: tag })).items.find((p) => p.id === everyonePost)).toMatchObject({ liked: false, likeCount: 1, replyCount: 1 });
    expect(await social.likePost(a.viewer, everyonePost, reply.id, "👍")).toEqual({ reacted: true });
    expect((await social.getPost(a.viewer, everyonePost)).replies[0]).toMatchObject({ liked: true, likeCount: 1 });
    expect((await social.getPost(b.viewer, everyonePost)).replies[0]).toMatchObject({ liked: false, likeCount: 1, mine: true });
    expect(await social.likePost(b.viewer, everyonePost, null, "❤️")).toEqual({ reacted: false });
    // A reply belongs to its own discussion.
    await expectCode(() => social.likePost(a.viewer, picturePost, reply.id, "👍"), "NOT_FOUND");

    await social.replyToPost(teacher.viewer, everyonePost, "From the team");
    detail = await social.getPost(a.viewer, everyonePost);
    expect(detail.replies.map((r) => r.isStaff)).toEqual([false, true]);
    expect(detail.replies[1]!.author.badge).toBe("Instructor");

    await expectCode(() => social.deleteOwnPost(b.viewer, everyonePost), "FORBIDDEN");
    await expectCode(() => social.deleteOwnReply(a.viewer, reply.id), "FORBIDDEN");
    await social.deleteOwnReply(b.viewer, reply.id);
    await expectCode(() => social.deleteOwnReply(b.viewer, reply.id), "NOT_FOUND");
    detail = await social.getPost(a.viewer, everyonePost);
    expect(detail.replyCount).toBe(1);
    expect(detail.replies).toHaveLength(1);

    // Taking a post down takes its pictures with it.
    const keys = (await social.getPost(a.viewer, picturePost)).images.map((i) => i.url.split("/api/storage/")[1]!);
    expect(keys).toHaveLength(2);
    await social.deleteOwnPost(a.viewer, picturePost);
    await expectCode(() => social.getPost(a.viewer, picturePost), "NOT_FOUND");
    await expectCode(() => social.deleteOwnPost(a.viewer, picturePost), "NOT_FOUND");
    expect(idsOf((await social.feed(b.viewer, { q: tag })).items)).not.toContain(picturePost);
    const files = await db().media.findMany({ where: { key: { in: keys } } });
    expect(files).toHaveLength(2);
    expect(files.every((f) => f.deletedAt !== null)).toBe(true);
  });

  // ───────────── Blocks and people ─────────────

  it("hides a blocked person's posts and replies from the one who blocked them", async () => {
    const dPost = (await social.createPost(d.viewer, { text: `${tag} from Dawood` })).id;
    const cPost = (await social.createPost(c.viewer, { text: `${tag} from Chand` })).id;
    await social.replyToPost(d.viewer, cPost, "Dawood was here");
    expect(idsOf((await social.feed(c.viewer, { q: tag })).items)).toContain(dPost);
    expect((await social.getPost(c.viewer, cPost)).replies).toHaveLength(1);

    await social.blockPerson(c.id, d.id);
    await social.blockPerson(c.id, d.id);
    expect(await db().auditLog.count({ where: { actorId: c.id, action: "community.block", entityId: d.id } })).toBe(1);
    expect(idsOf((await social.feed(c.viewer, { q: tag })).items)).not.toContain(dPost);
    expect((await social.feed(c.viewer, { authorId: d.id })).items).toEqual([]);
    expect((await social.getPost(c.viewer, cPost)).replies).toEqual([]);
    expect(idsOf(await social.listBlocked(c.id))).toEqual([d.id]);
    expect((await social.getPerson(c.id, d.id)).blocked).toBe(true);
    expect((await social.getPerson(d.id, c.id)).blocked).toBe(false);

    // One way only: Dawood still sees Chand's post, but cannot write under it.
    expect(idsOf((await social.feed(d.viewer, { q: tag })).items)).toContain(cPost);
    await expectCode(() => social.replyToPost(d.viewer, cPost, "again"), "FORBIDDEN");

    await expectCode(() => social.blockPerson(c.id, c.id), "VALIDATION");
    await expectCode(() => social.blockPerson(c.id, randomUUID()), "NOT_FOUND");
    // The institute's own accounts cannot be blocked.
    await expectCode(() => social.blockPerson(c.id, teacher.id), "VALIDATION");
    await expectCode(() => social.blockPerson(c.id, admin.id), "VALIDATION");
    expect(idsOf(await social.listBlocked(c.id))).toEqual([d.id]);

    await social.unblockPerson(c.id, d.id);
    await social.unblockPerson(c.id, d.id);
    expect(await social.listBlocked(c.id)).toEqual([]);
    expect(idsOf((await social.feed(c.viewer, { q: tag })).items)).toContain(dPost);
    expect((await social.getPost(c.viewer, cPost)).replies).toHaveLength(1);
    expect((await social.replyToPost(d.viewer, cPost, "thanks")).id).toBeTruthy();
  });

  it("finds people by name, never the viewer, the blocked, or demo accounts for real ones", async () => {
    const found = await social.searchPeople(a.id, tag);
    expect(idsOf(found).sort()).toEqual([b.id, c.id, d.id, e.id, teacher.id, admin.id, real.id].sort());
    expect(found.find((p) => p.id === teacher.id)).toMatchObject({ name: teacher.name, badge: "Instructor", avatar: null });
    expect(found.find((p) => p.id === admin.id)?.badge).toBe("Team");
    expect(found.find((p) => p.id === b.id)?.badge).toBeNull();

    await social.blockPerson(a.id, e.id);
    expect(idsOf(await social.searchPeople(a.id, tag))).not.toContain(e.id);
    await social.unblockPerson(a.id, e.id);
    expect(idsOf(await social.searchPeople(a.id, tag))).toContain(e.id);

    // A real account never sees the demo ones.
    expect(await social.searchPeople(real.id, tag)).toEqual([]);

    // With nothing typed: the people in the viewer's own batch.
    const suggested = idsOf(await social.searchPeople(a.id, " "));
    expect(suggested).toContain(b.id);
    expect(suggested).not.toContain(a.id);
    expect(suggested).not.toContain(c.id);

    expect(await social.getPerson(a.id, b.id)).toMatchObject({ id: b.id, name: b.name, isSelf: false, isStaff: false, blocked: false, conversationId: null, badge: null });
    expect(await social.getPerson(a.id, a.id)).toMatchObject({ isSelf: true, conversationId: null });
    expect((await social.getPerson(a.id, teacher.id)).isStaff).toBe(true);
    await expectCode(() => social.getPerson(a.id, randomUUID()), "NOT_FOUND");
  });

  // ───────────── Private messages ─────────────

  it("opens one private chat between two people and delivers the message", async () => {
    await social.acceptRules(b.id);
    chat = (await social.openChat(a.viewer, b.id)).id;
    conversationIds.push(chat);
    expect((await social.openChat(a.viewer, b.id)).id).toBe(chat);
    expect((await social.openChat(b.viewer, a.id)).id).toBe(chat);
    await expectCode(() => social.openChat(a.viewer, a.id), "VALIDATION");
    await expectCode(() => social.openChat(a.viewer, randomUUID()), "NOT_FOUND");
    await expectCode(() => social.openChat(c.viewer, a.id), "FORBIDDEN");
    // Nothing shows in either list until someone writes.
    expect(idsOf((await social.listChats(a.id)).items)).not.toContain(chat);
    expect((await social.getPerson(a.id, b.id)).conversationId).toBe(chat);
    expect((await social.chatThread(a.viewer, chat)).messages).toEqual([]);

    notifyMock.mockClear();
    const sent = await social.sendChatMessage(a.viewer, chat, { text: "  hello there  " });
    expect(sent).toMatchObject({ text: "hello there", mine: true, image: null, file: null, sender: { id: a.id, name: a.name } });
    expect(notifyMock).toHaveBeenCalledTimes(1);
    expect(lastNotice()).toMatchObject({ userId: b.id, event: "MESSAGE", href: `/student/messages/${chat}`, channels: ["IN_APP", "PUSH"], fallback: { title: `Message from ${a.name}`, body: "hello there" } });

    const forB = await social.listChats(b.id);
    expect(forB.unread).toBe(1);
    expect(forB.items.find((i) => i.id === chat)).toMatchObject({ unread: 1, isGroup: false, blocked: false, canSend: true, title: a.name, other: { id: a.id, name: a.name, isStaff: false, badge: null }, last: { text: "hello there", mine: false } });
    expect((await social.socialState(b.id)).unread).toBe(1);
    expect((await social.listChats(a.id)).items.find((i) => i.id === chat)).toMatchObject({ unread: 0, other: { id: b.id }, last: { text: "hello there", mine: true } });

    // Reading the chat marks it read.
    const thread = await social.chatThread(b.viewer, chat);
    expect(thread.hasMore).toBe(false);
    expect(thread.messages).toHaveLength(1);
    expect(thread.messages[0]).toMatchObject({ id: sent.id, text: "hello there", mine: false, sender: { id: a.id } });
    expect(thread.conversation).toMatchObject({ id: chat, canSend: true, blocked: false, other: { id: a.id } });
    expect((await social.listChats(b.id)).unread).toBe(0);
    expect((await social.socialState(b.id)).unread).toBe(0);

    // Only the two of them can read or write here; an id alone gives nothing away.
    await expectCode(() => social.chatThread(e.viewer, chat), "NOT_FOUND");
    await expectCode(() => social.sendChatMessage(e.viewer, chat, { text: "hi" }), "NOT_FOUND");
    await expectCode(() => social.sendChatMessage(a.viewer, chat, { text: "   " }), "VALIDATION");
    await expectCode(() => social.sendChatMessage(a.viewer, chat, { text: "x".repeat(4001) }), "VALIDATION");

    // Someone who has not accepted the rules cannot write, even in a chat that already exists.
    const old = await db().conversation.create({ data: { isGroup: false, participants: { create: [{ userId: c.id }, { userId: a.id }] } } });
    conversationIds.push(old.id);
    await expectCode(() => social.sendChatMessage(c.viewer, old.id, { text: "hi" }), "FORBIDDEN");
    expect((await social.sendChatMessage(a.viewer, old.id, { text: "hi Chand" })).text).toBe("hi Chand");
  });

  it("keeps one line per chat in the notification list until it is read", async () => {
    // What the real notify() wrote for the first message.
    const note = await db().notification.create({ data: { userId: b.id, event: "MESSAGE", channel: "IN_APP", title: "Message", body: "hello there", href: `/student/messages/${chat}`, status: "SENT", sentAt: new Date() } });
    notifyMock.mockClear();
    await social.sendChatMessage(a.viewer, chat, { text: "second" });
    expect(lastNotice()).toMatchObject({ userId: b.id, channels: ["PUSH"] });

    await social.chatThread(b.viewer, chat);
    const after = await db().notification.findUniqueOrThrow({ where: { id: note.id } });
    expect(after.readAt).not.toBeNull();
    expect(after.status).toBe("READ");

    notifyMock.mockClear();
    await social.sendChatMessage(a.viewer, chat, { text: "third" });
    expect(lastNotice()).toMatchObject({ channels: ["IN_APP", "PUSH"] });
    // The team's messages page is a different address.
    await social.acceptRules(teacher.id);
    const withTeacher = (await social.openChat(a.viewer, teacher.id)).id;
    conversationIds.push(withTeacher);
    await social.sendChatMessage(a.viewer, withTeacher, { text: "Sir, a question" });
    expect(lastNotice()).toMatchObject({ userId: teacher.id, href: `/instructor/messages/${withTeacher}` });
    expect((await social.listChats(teacher.id)).items.find((i) => i.id === withTeacher)?.other).toMatchObject({ id: a.id });
    expect((await social.listChats(a.id)).items.find((i) => i.id === withTeacher)?.other).toMatchObject({ id: teacher.id, isStaff: true, badge: "Instructor" });
  });

  it("sends a picture through a private, signed address", async () => {
    const pic = await picture(a.id, "messages", { width: 640, height: 480 });
    expect(pic.isPublic).toBe(false);
    notifyMock.mockClear();
    const msg = await social.sendChatMessage(a.viewer, chat, { mediaId: pic.id });
    expect(msg.text).toBe("");
    expect(msg.image).toMatchObject({ id: pic.id, width: 640, height: 480 });
    expect(msg.image!.url).toContain(pic.key);
    expect(msg.image!.url).toContain("rsig=");
    expect(msg.image!.url).not.toBe(pic.url);
    expect(msg.file).toBeNull();
    expect(lastNotice()).toMatchObject({ fallback: { body: "Photo" } });
    expect((await social.listChats(b.id)).items.find((i) => i.id === chat)?.last?.text).toBe("Photo");
    // The same picture keeps the same address between refreshes.
    expect((await social.chatThread(b.viewer, chat)).messages.at(-1)?.image?.url).toBe(msg.image!.url);

    const both = await social.sendChatMessage(a.viewer, chat, { text: "and words", mediaId: (await picture(a.id, "messages")).id });
    expect(both).toMatchObject({ text: "and words", image: { width: 800, height: 600 } });

    await expectCode(async () => social.sendChatMessage(a.viewer, chat, { mediaId: (await picture(a.id, "community")).id }), "VALIDATION");
    await expectCode(async () => social.sendChatMessage(a.viewer, chat, { mediaId: (await picture(b.id, "messages")).id }), "VALIDATION");
    await expectCode(() => social.sendChatMessage(a.viewer, chat, { mediaId: randomUUID() }), "VALIDATION");

    // Takes it back: the message and its file go, and the list falls back to the one before.
    await expectCode(() => social.deleteOwnMessage(b.viewer, chat, both.id), "FORBIDDEN");
    await social.deleteOwnMessage(a.viewer, chat, both.id);
    await expectCode(() => social.deleteOwnMessage(a.viewer, chat, both.id), "NOT_FOUND");
    expect(idsOf((await social.chatThread(b.viewer, chat)).messages)).not.toContain(both.id);
    expect((await db().media.findUniqueOrThrow({ where: { id: both.image!.id } })).deletedAt).not.toBeNull();
    expect((await social.listChats(b.id)).items.find((i) => i.id === chat)?.last?.text).toBe("Photo");

    // A message taken back before it was read no longer counts as unread.
    const gone = await social.sendChatMessage(a.viewer, chat, { text: "oops" });
    expect((await social.listChats(b.id)).unread).toBe(1);
    expect((await social.socialState(b.id)).unread).toBe(1);
    await social.deleteOwnMessage(a.viewer, chat, gone.id);
    expect((await social.listChats(b.id)).unread).toBe(0);
    expect((await social.socialState(b.id)).unread).toBe(0);
    expect((await community.listConversations(b.id)).find((x) => x.id === chat)?.unread).toBe(0);
  });

  it("pages through a long chat, oldest first", async () => {
    const convo = await db().conversation.create({ data: { isGroup: false, lastMessageAt: new Date(), participants: { create: [{ userId: d.id }, { userId: e.id }] } } });
    longChat = convo.id;
    conversationIds.push(longChat);
    const start = Date.now() - 3_600_000;
    await db().message.createMany({ data: Array.from({ length: 45 }, (_, i) => ({ conversationId: longChat, senderId: i % 2 ? d.id : e.id, body: `m${i + 1}`, createdAt: new Date(start + i * 1000) })) });

    expect((await social.listChats(d.id)).items.find((i) => i.id === longChat)).toMatchObject({ unread: 23, last: { text: "m45", mine: false } });
    const first = await social.chatThread(d.viewer, longChat);
    expect(first.hasMore).toBe(true);
    expect(first.messages.map((m) => m.text)).toEqual(Array.from({ length: 40 }, (_, i) => `m${i + 6}`));
    expect((await social.listChats(d.id)).items.find((i) => i.id === longChat)?.unread).toBe(0);

    const older = await social.chatThread(d.viewer, longChat, new Date(first.messages[0]!.createdAt));
    expect(older.hasMore).toBe(false);
    expect(older.messages.map((m) => m.text)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
  });

  it("stops messages when either person has blocked the other", async () => {
    await social.sendChatMessage(a.viewer, chat, { text: "are you there?" });
    expect((await social.listChats(b.id)).unread).toBe(1);

    await social.blockPerson(b.id, a.id);
    const list = await social.listChats(b.id);
    expect(idsOf(list.items)).not.toContain(chat);
    expect(list.unread).toBe(0);
    expect((await social.socialState(b.id)).unread).toBe(0);
    await expectCode(() => social.sendChatMessage(a.viewer, chat, { text: "still there?" }), "FORBIDDEN");
    await expectCode(() => social.sendChatMessage(b.viewer, chat, { text: "no" }), "CONFLICT");
    await expectCode(() => social.openChat(a.viewer, b.id), "FORBIDDEN");
    await expectCode(() => social.openChat(b.viewer, a.id), "CONFLICT");
    expect((await social.chatThread(b.viewer, chat)).conversation).toMatchObject({ blocked: true, canSend: false });
    // The website's messages page writes to the same chats, so the block holds there too.
    const before = await db().message.count({ where: { conversationId: chat } });
    await expectCode(() => community.sendMessage({ conversationId: chat, senderId: a.id, body: "from the website" }), "FORBIDDEN");
    await expectCode(() => community.sendMessage({ conversationId: chat, senderId: b.id, body: "from the website" }), "CONFLICT");
    await expectCode(() => community.startConversation({ userId: a.id, participantIds: [b.id], body: "Hi" }), "FORBIDDEN");
    expect(await db().message.count({ where: { conversationId: chat } })).toBe(before);
    // No empty chat is left behind when two people never wrote before.
    await social.blockPerson(c.id, e.id);
    await expectCode(() => community.startConversation({ userId: e.id, participantIds: [c.id], body: "Hi" }), "FORBIDDEN");
    expect(await db().conversation.count({ where: { AND: [{ participants: { some: { userId: c.id } } }, { participants: { some: { userId: e.id } } }] } })).toBe(0);
    await social.unblockPerson(c.id, e.id);
    const web = await community.startConversation({ userId: e.id, participantIds: [c.id], body: "Hello from the website" });
    conversationIds.push(web.id);
    expect((await social.listChats(c.id)).items.find((i) => i.id === web.id)).toMatchObject({ unread: 1, other: { id: e.id }, last: { text: "Hello from the website", mine: false } });
    // The blocked person is not told: the chat stays in their list.
    expect((await social.listChats(a.id)).items.find((i) => i.id === chat)).toMatchObject({ blocked: false });

    await social.unblockPerson(b.id, a.id);
    expect((await social.sendChatMessage(a.viewer, chat, { text: "back again" })).text).toBe("back again");
    expect((await social.listChats(b.id)).items.find((i) => i.id === chat)).toMatchObject({ unread: 1, canSend: true, last: { text: "back again" } });
  });

  // ───────────── Reports ─────────────

  it("takes one report per person and hides a post after three different people", async () => {
    hiddenPost = (await social.createPost(d.viewer, { text: `${tag} rude post\nwith a second line` })).id;
    await expectCode(() => social.reportPost(d.viewer, { discussionId: hiddenPost }, "spam"), "VALIDATION");

    notifyMock.mockClear();
    await social.reportPost(a.viewer, { discussionId: hiddenPost }, "harassment", "  He is rude  ");
    await social.reportPost(a.viewer, { discussionId: hiddenPost }, "spam");
    expect(await db().report.count({ where: { discussionId: hiddenPost } })).toBe(1);
    expect(notifyMock.mock.calls.some((call) => (call[0] as { href?: string; channels?: string[] }).href === "/admin/moderation" && (call[0] as { channels?: string[] }).channels?.join() === "IN_APP")).toBe(true);

    await social.reportPost(b.viewer, { discussionId: hiddenPost }, "spam");
    expect((await db().discussion.findUniqueOrThrow({ where: { id: hiddenPost } })).deletedAt).toBeNull();
    expect((await social.getPost(c.viewer, hiddenPost)).id).toBe(hiddenPost);

    await social.reportPost(c.viewer, { discussionId: hiddenPost }, "inappropriate");
    expect((await db().discussion.findUniqueOrThrow({ where: { id: hiddenPost } })).deletedAt).not.toBeNull();
    expect(await db().auditLog.count({ where: { action: "community.autohide", entityType: "Discussion", entityId: hiddenPost } })).toBe(1);
    await expectCode(() => social.getPost(b.viewer, hiddenPost), "NOT_FOUND");
    expect(idsOf((await social.feed(b.viewer, { q: tag })).items)).not.toContain(hiddenPost);
  });

  it("puts every kind of report in the moderation queue with what it is about", async () => {
    const [post] = await reportsBy(a.id, "OPEN");
    expect(post).toMatchObject({ kind: "post", status: "OPEN", category: "Harassment or bullying", note: "He is rude", reporter: { id: a.id, name: a.name }, person: { id: d.id, name: d.name, status: "ACTIVE", isStaff: false }, images: [], removed: true, hasContent: true, link: `/student/community/${hiddenPost}` });
    expect(post!.excerpt).toContain("rude post");
    expect(post!.person!.email).toContain("@example.com");

    // A reply.
    hostPost = (await social.createPost(a.viewer, { text: `${tag} host post` })).id;
    nastyReply = (await social.replyToPost(d.viewer, hostPost, "a nasty reply")).id;
    await expectCode(() => social.reportPost(b.viewer, { discussionId: everyonePost, replyId: nastyReply }, "spam"), "NOT_FOUND");
    await expectCode(() => social.reportPost(d.viewer, { discussionId: hostPost, replyId: nastyReply }, "spam"), "VALIDATION");
    await social.reportPost(b.viewer, { discussionId: hostPost, replyId: nastyReply }, "harassment");
    await social.reportPost(b.viewer, { discussionId: hostPost, replyId: nastyReply }, "harassment");
    const replies = (await reportsBy(b.id, "OPEN")).filter((r) => r.kind === "reply");
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ person: { id: d.id }, excerpt: "a nasty reply", removed: false, hasContent: true, link: `/student/community/${hostPost}` });

    // A private message, with its picture.
    const pic = await picture(a.id, "messages");
    const message = await social.sendChatMessage(a.viewer, chat, { text: "meet me outside", mediaId: pic.id });
    reportedMessage = message.id;
    await expectCode(() => social.reportMessage(a.viewer, chat, message.id, "spam"), "VALIDATION");
    await expectCode(() => social.reportMessage(e.viewer, chat, message.id, "spam"), "NOT_FOUND");
    await expectCode(() => social.reportMessage(b.viewer, chat, randomUUID(), "spam"), "NOT_FOUND");
    await social.reportMessage(b.viewer, chat, message.id, "safety", "scary");
    const messages = (await reportsBy(b.id, "OPEN")).filter((r) => r.kind === "message");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ category: "Someone may be in danger", note: "scary", person: { id: a.id }, excerpt: "meet me outside", removed: false, hasContent: true, link: null });
    expect(messages[0]!.images).toHaveLength(1);
    expect(messages[0]!.images[0]).toContain("rsig=");

    // A person.
    await expectCode(() => social.reportPerson(a.viewer, a.id, "spam"), "VALIDATION");
    await expectCode(() => social.reportPerson(a.viewer, randomUUID(), "spam"), "NOT_FOUND");
    await social.reportPerson(a.viewer, e.id, "other", "fake account");
    const people = (await reportsBy(a.id, "OPEN")).filter((r) => r.kind === "user");
    expect(people).toHaveLength(1);
    expect(people[0]).toMatchObject({ category: "Something else", note: "fake account", person: { id: e.id, name: e.name }, excerpt: "", images: [], removed: false, hasContent: false, link: null });

    // A report typed on the website, before any of this existed.
    await community.fileReport({ reporterId: e.id, discussionId: hostPost, reason: "This looks like spam to me." });
    const [legacy] = await reportsBy(e.id, "OPEN");
    expect(legacy).toMatchObject({ kind: "post", category: "Reported on the website", note: "This looks like spam to me.", person: { id: a.id }, removed: false, hasContent: true });
    expect(legacy!.excerpt).toContain("host post");

    const open = await social.listReports({ status: "OPEN", pageSize: 100 });
    const all = await social.listReports({ status: "ALL", pageSize: 100 });
    expect(open.open).toBe(open.total);
    expect(all.total).toBeGreaterThanOrEqual(open.total);
    expect(open.total).toBeGreaterThanOrEqual(7);
    expect((await social.listReports({ pageSize: 2 })).items).toHaveLength(2);
  });

  it("lets a moderator put back, remove, suspend, resolve and dismiss", async () => {
    const id = async (reporterId: string, kind: string) => (await reportsBy(reporterId)).find((r) => r.kind === kind)!.id;
    const statusOf = async (reportId: string) => (await db().report.findUniqueOrThrow({ where: { id: reportId } })).status;

    // Putting the hidden post back closes every waiting report about it.
    await social.moderateReport(admin.viewer, await id(a.id, "post"), "restore");
    expect((await db().discussion.findUniqueOrThrow({ where: { id: hiddenPost } })).deletedAt).toBeNull();
    const closed = await db().report.findMany({ where: { discussionId: hiddenPost } });
    expect(closed).toHaveLength(3);
    expect(closed.every((r) => r.status === "DISMISSED" && r.resolvedById === admin.id && r.resolvedAt !== null)).toBe(true);
    expect((await social.getPost(b.viewer, hiddenPost)).id).toBe(hiddenPost);
    // Reporting it again starts a new count.
    await social.reportPost(a.viewer, { discussionId: hiddenPost }, "spam");
    expect((await db().discussion.findUniqueOrThrow({ where: { id: hiddenPost } })).deletedAt).toBeNull();

    // A reply: removed, put back, removed for good. The post's count follows.
    const replyReport = await id(b.id, "reply");
    const count = async () => (await db().discussion.findUniqueOrThrow({ where: { id: hostPost } })).replyCount;
    expect(await count()).toBe(1);
    await social.moderateReport(admin.viewer, replyReport, "remove");
    expect((await db().discussionReply.findUniqueOrThrow({ where: { id: nastyReply } })).deletedAt).not.toBeNull();
    expect(await count()).toBe(0);
    expect(await statusOf(replyReport)).toBe("RESOLVED");
    expect((await social.getPost(a.viewer, hostPost)).replies).toEqual([]);
    await social.moderateReport(admin.viewer, replyReport, "remove");
    expect(await count()).toBe(0);
    await social.moderateReport(admin.viewer, replyReport, "restore");
    expect(await count()).toBe(1);
    expect((await social.getPost(a.viewer, hostPost)).replies).toHaveLength(1);
    expect((await reportsBy(b.id)).find((r) => r.id === replyReport)).toMatchObject({ removed: false, status: "RESOLVED" });

    // A private message.
    const messageReport = await id(b.id, "message");
    await social.moderateReport(admin.viewer, messageReport, "remove");
    expect(idsOf((await social.chatThread(b.viewer, chat)).messages)).not.toContain(reportedMessage);
    expect(await statusOf(messageReport)).toBe("RESOLVED");
    expect((await reportsBy(b.id)).find((r) => r.id === messageReport)).toMatchObject({ removed: true, hasContent: true, excerpt: "meet me outside" });
    await social.moderateReport(admin.viewer, messageReport, "restore");
    expect(idsOf((await social.chatThread(b.viewer, chat)).messages)).toContain(reportedMessage);

    // A person: nothing to remove, but the account can be suspended, which signs them out.
    const personReport = await id(a.id, "user");
    await expectCode(() => social.moderateReport(admin.viewer, personReport, "remove"), "VALIDATION");
    const before = await db().user.findUniqueOrThrow({ where: { id: e.id } });
    await social.moderateReport(admin.viewer, personReport, "suspend");
    const after = await db().user.findUniqueOrThrow({ where: { id: e.id } });
    expect(after.status).toBe("SUSPENDED");
    expect(after.sessionVersion).toBe(before.sessionVersion + 1);
    expect(await statusOf(personReport)).toBe("RESOLVED");
    expect((await reportsBy(a.id)).find((r) => r.id === personReport)?.person).toMatchObject({ id: e.id, status: "SUSPENDED" });
    // A suspended account is gone from search and can't be written to.
    await expectCode(() => social.getPerson(a.id, e.id), "NOT_FOUND");
    expect(idsOf(await social.searchPeople(a.id, tag))).not.toContain(e.id);
    await expectCode(() => social.openChat(a.viewer, e.id), "NOT_FOUND");
    await social.acceptRules(d.id);
    expect((await social.chatThread(d.viewer, longChat)).conversation.canSend).toBe(false);
    await expectCode(() => social.sendChatMessage(d.viewer, longChat, { text: "hello?" }), "FORBIDDEN");

    // The team is not suspended from a report, and nobody suspends themselves.
    await social.reportPerson(b.viewer, teacher.id, "other");
    const staffReport = await id(b.id, "user");
    await expectCode(() => social.moderateReport(admin.viewer, staffReport, "suspend"), "VALIDATION");
    expect((await db().user.findUniqueOrThrow({ where: { id: teacher.id } })).status).toBe("ACTIVE");
    await social.reportPerson(c.viewer, admin.id, "other");
    await expectCode(async () => social.moderateReport(admin.viewer, await id(c.id, "user"), "suspend"), "VALIDATION");
    expect((await db().user.findUniqueOrThrow({ where: { id: admin.id } })).status).toBe("ACTIVE");

    await social.moderateReport(admin.viewer, staffReport, "resolve");
    expect(await statusOf(staffReport)).toBe("RESOLVED");
    const legacy = await id(e.id, "post");
    await social.moderateReport(admin.viewer, legacy, "dismiss");
    expect(await statusOf(legacy)).toBe("DISMISSED");
    expect((await db().discussion.findUniqueOrThrow({ where: { id: hostPost } })).deletedAt).toBeNull();
    await expectCode(() => social.moderateReport(admin.viewer, randomUUID(), "resolve"), "NOT_FOUND");

    // Removing a post closes the reports about it as handled.
    await social.moderateReport(admin.viewer, (await reportsBy(a.id, "OPEN")).find((r) => r.kind === "post")!.id, "remove");
    expect((await db().discussion.findUniqueOrThrow({ where: { id: hiddenPost } })).deletedAt).not.toBeNull();
    expect(await db().report.count({ where: { discussionId: hiddenPost, status: "OPEN" } })).toBe(0);

    expect(await db().auditLog.count({ where: { actorId: admin.id, action: { startsWith: "community.report." } } })).toBe(10);
  });

  // ───────────── Switches ─────────────

  it("switches posts for everyone off without touching course discussions", async () => {
    const mine = (await social.createPost(b.viewer, { text: `${tag} Bilal's own` })).id;
    await setFlag("community.postsEnabled", false);
    try {
      expect(await social.socialState(b.id)).toMatchObject({ postsEnabled: false, messagesEnabled: true });
      await expectCode(() => social.createPost(b.viewer, { text: "hello everyone" }), "FORBIDDEN");
      // People still see their own, so nothing looks lost; other people's are gone.
      expect(idsOf((await social.feed(b.viewer, { scope: "everyone", q: tag })).items)).toEqual([mine]);
      expect((await social.getPost(b.viewer, mine)).id).toBe(mine);
      await expectCode(() => social.getPost(b.viewer, everyonePost), "NOT_FOUND");
      await expectCode(() => social.replyToPost(b.viewer, everyonePost, "hi"), "NOT_FOUND");
      // Course discussions carry on.
      expect((await social.createPost(a.viewer, { text: `${tag} still in class`, courseId })).id).toBeTruthy();
      expect(idsOf((await social.feed(a.viewer, { scope: "courses", q: tag })).items)).toContain(coursePost);
      // The team still reads everything.
      expect((await social.getPost(admin.viewer, everyonePost)).id).toBe(everyonePost);
    } finally {
      await setFlag("community.postsEnabled", true);
    }
    expect(idsOf((await social.feed(b.viewer, { scope: "everyone", q: tag })).items)).toContain(everyonePost);
  });

  it("switches private messages off", async () => {
    await setFlag("community.messagesEnabled", false);
    try {
      expect(await social.socialState(a.id)).toMatchObject({ postsEnabled: true, messagesEnabled: false });
      await expectCode(() => social.openChat(a.viewer, c.id), "FORBIDDEN");
      await expectCode(() => social.sendChatMessage(a.viewer, chat, { text: "anyone?" }), "FORBIDDEN");
      // Old chats can still be read.
      const thread = await social.chatThread(a.viewer, chat);
      expect(thread.conversation.canSend).toBe(false);
      expect(thread.messages.length).toBeGreaterThan(0);
      expect((await social.listChats(a.id)).items.find((i) => i.id === chat)?.canSend).toBe(false);
    } finally {
      await setFlag("community.messagesEnabled", true);
    }
    expect((await social.sendChatMessage(a.viewer, chat, { text: "on again" })).text).toBe("on again");
  });
});
