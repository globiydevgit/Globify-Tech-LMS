import { z } from "zod";
import { handle, jsonOk, readJson } from "@/lib/api/respond";
import { requireApiUser } from "@/server/api/principal";
import { createPost, feed } from "@/server/services/social";
import { SOCIAL_LIMITS } from "@/lib/social";
import { enforceRateLimit } from "@/server/rate-limit";

export const dynamic = "force-dynamic";

const uuid = z.string().uuid();

/**
 * GET /api/v1/community/discussions — the community feed: posts for everyone
 * with an account, plus the discussions of this person's own courses, batches
 * and groups. `scope` narrows it (everyone | courses), `sort=new` puts the
 * newest post first. People the caller blocked are left out.
 */
export const GET = handle(async (req) => {
  const user = await requireApiUser(req);
  const p = new URL(req.url).searchParams;
  const scope = p.get("scope");
  const courseId = uuid.safeParse(p.get("courseId"));
  const authorId = uuid.safeParse(p.get("authorId"));
  const result = await feed(user, {
    scope: scope === "everyone" || scope === "courses" ? scope : "all",
    courseId: courseId.success ? courseId.data : undefined,
    authorId: authorId.success ? authorId.data : undefined,
    q: p.get("q") ?? undefined,
    sort: p.get("sort") === "new" ? "new" : "active",
    page: Number(p.get("page") ?? 1) || 1,
    pageSize: Number(p.get("pageSize") ?? 20) || 20,
  });
  return jsonOk(result.items, { page: result.page, pageSize: result.pageSize, total: result.total });
});

const createSchema = z
  .object({
    // `text` is what the app sends today; `title` + `body` is what versions up to 1.0.13 send.
    text: z.string().max(SOCIAL_LIMITS.postText).optional(),
    title: z.string().trim().max(200).optional(),
    body: z.string().max(20000).optional(),
    mediaIds: z.array(uuid).max(SOCIAL_LIMITS.postImages).optional(),
    courseId: uuid.nullable().optional(),
    lessonId: uuid.nullable().optional(),
    isQuestion: z.boolean().default(false),
  })
  .refine((v) => !!(v.text ?? v.body ?? "").trim() || !!v.mediaIds?.length, { message: "Write something or add a picture." });

/**
 * POST /api/v1/community/discussions — a new post: words, up to four pictures
 * (uploaded first to the "community" folder), or both. Without a course it is
 * for everyone; with `courseId` it is a discussion in that course.
 */
export const POST = handle(async (req) => {
  const user = await requireApiUser(req);
  await enforceRateLimit(`discussion-create:${user.id}`, 20, 3600);
  const input = createSchema.parse(await readJson(req));
  const created = await createPost(user, {
    text: (input.text ?? input.body ?? "").slice(0, SOCIAL_LIMITS.postText),
    title: input.title || undefined,
    mediaIds: input.mediaIds,
    courseId: input.courseId ?? null,
    lessonId: input.lessonId ?? null,
    isQuestion: input.isQuestion,
  });
  return jsonOk(created);
});
