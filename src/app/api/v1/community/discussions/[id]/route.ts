import { z } from "zod";
import { handle, jsonOk, readJson } from "@/lib/api/respond";
import { requireApiUser } from "@/server/api/principal";
import { deleteOwnPost, deleteOwnReply, getPost, likePost, replyToPost, reportPost } from "@/server/services/social";
import { REPORT_CATEGORIES, SOCIAL_LIMITS, type ReportCategory } from "@/lib/social";
import { enforceRateLimit } from "@/server/rate-limit";

export const dynamic = "force-dynamic";

const uuid = z.string().uuid();
const category = z.enum(Object.keys(REPORT_CATEGORIES) as [ReportCategory, ...ReportCategory[]]);

/**
 * GET /api/v1/community/discussions/:id — one post with its pictures, replies
 * and likes. Only for people who can see it: posts for everyone, or the
 * discussions of a course, batch or group the caller belongs to.
 */
export const GET = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const user = await requireApiUser(req);
  return jsonOk(await getPost(user, (await ctx.params).id));
});

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("reply"), body: z.string().trim().min(1).max(SOCIAL_LIMITS.postText * 2), parentId: uuid.nullable().optional() }),
  z.object({ action: z.literal("react"), emoji: z.string().min(1).max(16), replyId: uuid.nullable().optional() }),
  z.object({ action: z.literal("report"), category, note: z.string().max(SOCIAL_LIMITS.reportNote).optional(), replyId: uuid.nullable().optional() }),
  z.object({ action: z.literal("delete"), replyId: uuid.nullable().optional() }),
]);

/**
 * POST /api/v1/community/discussions/:id — reply, like (toggle), report, or
 * delete your own post or reply. `replyId` points the action at a reply.
 */
export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const user = await requireApiUser(req);
  const { id } = await ctx.params;
  const input = bodySchema.parse(await readJson(req));
  if (input.action === "reply") {
    await enforceRateLimit(`discussion-post:${user.id}`, 60, 3600);
    return jsonOk(await replyToPost(user, id, input.body, input.parentId ?? null));
  }
  if (input.action === "react") {
    await enforceRateLimit(`discussion-react:${user.id}`, 300, 3600);
    return jsonOk(await likePost(user, id, input.replyId ?? null, input.emoji));
  }
  if (input.action === "report") {
    await enforceRateLimit(`report:${user.id}`, 20, 3600);
    await reportPost(user, { discussionId: id, replyId: input.replyId ?? null }, input.category, input.note);
    return jsonOk({ reported: true });
  }
  if (input.replyId) await deleteOwnReply(user, input.replyId);
  else await deleteOwnPost(user, id);
  return jsonOk({ deleted: true });
});
