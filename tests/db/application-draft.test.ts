import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applicationSchema, applicationDraftSchema } from "@/lib/validation/crm";
import { db, dbAvailable, disconnect, TEST_DATABASE_URL, uniq } from "./setup-db";

/**
 * Saving an unfinished application, coming back to it and submitting it, through
 * the same services the form calls. Only the messages are stubbed.
 */
const notify = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn, revalidateTag: () => {}, revalidatePath: () => {} }));
vi.mock("@/server/services/notifications", async (original) => ({ ...(await original<Record<string, unknown>>()), notify }));

const suite = dbAvailable ? describe : describe.skip;

suite("application drafts on a real database", () => {
  let service: typeof import("@/server/services/applications");
  let appDb: typeof import("@/server/db/prisma");
  let student = "";
  let other = "";
  let courseA = "";
  let courseB = "";
  let ownFile = "";
  let otherFile = "";
  const email = `${uniq("draft")}@example.com`;

  const halfFilled = (courseId: string, extra: Record<string, unknown> = {}) =>
    applicationDraftSchema.parse({ courseId, preferredMode: "LIVE_ONLINE", preferredBatchId: null, personal: { firstName: "Owais", phone: "0300-1234567", email: "" }, education: [], experience: [], goals: "", documents: [], ...extra });
  const mine = () => db().application.findMany({ where: { applicantUserId: student }, orderBy: { createdAt: "asc" }, include: { documents: true } });

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    service = await import("@/server/services/applications");
    appDb = await import("@/server/db/prisma");
    student = (await db().user.create({ data: { name: "Draft Student", email, isTestData: true } })).id;
    other = (await db().user.create({ data: { name: "Other Student", email: `${uniq("other")}@example.com`, isTestData: true } })).id;
    const course = (title: string) => db().course.create({ data: { slug: uniq("draft-course"), title, status: "PUBLISHED", publishedAt: new Date(), price: 1000, isTestData: true } });
    courseA = (await course("Draft course A")).id;
    courseB = (await course("Draft course B")).id;
    const file = (uploadedById: string) => db().media.create({ data: { key: uniq("draft-file"), url: "https://example.com/file.pdf", kind: "DOCUMENT", mime: "application/pdf", size: 10, fileName: "result.pdf", uploadedById } });
    ownFile = (await file(student)).id;
    otherFile = (await file(other)).id;
  });

  afterAll(async () => {
    await db().lead.deleteMany({ where: { courseId: { in: [courseA, courseB] } } });
    await db().application.deleteMany({ where: { courseId: { in: [courseA, courseB] } } });
    await db().media.deleteMany({ where: { id: { in: [ownFile, otherFile] } } });
    await db().course.deleteMany({ where: { id: { in: [courseA, courseB] } } });
    await db().user.deleteMany({ where: { id: { in: [student, other] } } });
    await appDb.prisma.$disconnect();
    await disconnect();
  });

  it("saves a half-filled form and gives it back as it was typed", async () => {
    await service.saveApplicationDraft(halfFilled(courseA, { documents: [{ kind: "TRANSCRIPT", mediaId: ownFile }] }), { userId: student });
    const draft = await service.findApplicationDraft(student, courseA);
    expect(draft?.values).toMatchObject({ courseId: courseA, preferredMode: "LIVE_ONLINE", personal: { firstName: "Owais", lastName: "", phone: "0300-1234567" } });
    expect(draft?.documents).toMatchObject([{ kind: "TRANSCRIPT", mediaId: ownFile, fileName: "result.pdf" }]);
  });

  it("tells nobody about a draft: no lead, no message, not in the admissions list", async () => {
    expect(await db().lead.count({ where: { courseId: courseA } })).toBe(0);
    expect(notify).not.toHaveBeenCalled();
    expect((await service.listApplications({ courseId: courseA })).total).toBe(0);
  });

  it("updates the same draft when it is saved again", async () => {
    await service.saveApplicationDraft(halfFilled(courseA, { goals: "Freelance work" }), { userId: student });
    const rows = await mine();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "DRAFT", goals: "Freelance work", submittedAt: null });
  });

  it("moves the opened draft along when the applicant picks another course", async () => {
    const [draft] = await mine();
    await service.saveApplicationDraft(halfFilled(courseB), { userId: student, draftId: draft!.id });
    expect((await mine()).map((a) => [a.id, a.courseId])).toEqual([[draft!.id, courseB]]);
    expect(await service.findApplicationDraft(student, courseA)).toBeNull();
    expect((await service.findApplicationDraft(student))?.id).toBe(draft!.id);
  });

  it("never opens or overwrites another person's draft or shows another person's file", async () => {
    const [draft] = await mine();
    expect(await service.findApplicationDraft(other)).toBeNull();
    const theirs = await service.saveApplicationDraft(halfFilled(courseB, { goals: "Not yours", documents: [{ kind: "CV", mediaId: ownFile }] }), { userId: other, draftId: draft!.id });
    expect(theirs.id).not.toBe(draft!.id);
    expect((await mine())[0]!.goals).toBe("");
    expect((await service.findApplicationDraft(other))?.documents).toEqual([]);
  });

  it("turns the draft into the real application when it is submitted", async () => {
    const [draft] = await mine();
    const input = applicationSchema.parse({ courseId: courseB, preferredMode: "HYBRID", personal: { firstName: "Owais", lastName: "Rasheed", email, phone: "0300-1234567", city: "Faisalabad" }, education: [{ level: "FSc", institution: "Test College" }], goals: "I want to find freelance clients.", acceptTerms: true });
    const sent = await service.submitApplication(input, { userId: student, draftId: draft!.id });
    expect(sent).toMatchObject({ id: draft!.id, number: draft!.number, status: "SUBMITTED" });
    expect(sent.personal).toMatchObject({ phone: "923001234567" });
    expect(await service.findApplicationDraft(student)).toBeNull();
    expect(await db().lead.count({ where: { applicationId: sent.id } })).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("leaves a submitted application alone when an old tab saves a draft", async () => {
    const [sent] = await mine();
    const saved = await service.saveApplicationDraft(halfFilled(courseB), { userId: student, draftId: sent!.id });
    expect(saved.id).not.toBe(sent!.id);
    expect((await mine())[0]).toMatchObject({ id: sent!.id, status: "SUBMITTED" });
  });
});
