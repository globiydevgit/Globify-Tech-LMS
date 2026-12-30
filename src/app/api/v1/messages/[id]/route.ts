import { z } from "zod";
import { handle, jsonOk, readJson } from "@/lib/api/respond";
import { requireApiUser } from "@/server/api/principal";
import { chatThread, deleteOwnMessage, reportMessage, sendChatMessage } from "@/server/services/social";
import { REPORT_CATEGORIES, SOCIAL_LIMITS, type ReportCategory } from "@/lib/social";
import { enforceRateLimit } from "@/server/rate-limit";

export const dynamic = "force-dynamic";

const uuid = z.string().uuid();
const category = z.enum(Object.keys(REPORT_CATEGORIES) as [ReportCategory, ...ReportCategory[]]);

/**
 * GET /api/v1/messages/:id — one conversation: who is in it and its latest
 * messages, oldest first. `before` (the createdAt of the oldest message the
 * app holds) loads the page before it. Reading the latest page marks it read.
 */
export const GET = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const user = await requireApiUser(req);
  const raw = new URL(req.url).searchParams.get("before");
  const before = raw ? new Date(raw) : null;
  return jsonOk(await chatThread(user, (await ctx.params).id, before && !Number.isNaN(before.getTime()) ? before : null));
});

const bodySchema = z.union([
  z.object({ action: z.literal("report"), messageId: uuid, category, note: z.string().max(SOCIAL_LIMITS.reportNote).optional() }),
  z.object({ action: z.literal("delete"), messageId: uuid }),
  // No action: send. Words, one picture (uploaded first to the "messages" folder), or both.
  z.object({ action: z.undefined().optional(), text: z.string().max(SOCIAL_LIMITS.messageText).optional(), mediaId: uuid.nullable().optional() }),
]);

/** POST /api/v1/messages/:id — send a message, report someone else's, or delete your own. */
export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const user = await requireApiUser(req);
  const { id } = await ctx.params;
  const input = bodySchema.parse(await readJson(req));
  if (input.action === "report") {
    await enforceRateLimit(`report:${user.id}`, 20, 3600);
    await reportMessage(user, id, input.messageId, input.category, input.note);
    return jsonOk({ reported: true });
  }
  if (input.action === "delete") {
    await deleteOwnMessage(user, id, input.messageId);
    return jsonOk({ deleted: true });
  }
  await enforceRateLimit(`chat-send:${user.id}`, 40, 60);
  await enforceRateLimit(`chat-send-day:${user.id}`, 1500, 86400);
  return jsonOk(await sendChatMessage(user, id, { text: input.text, mediaId: input.mediaId ?? null }));
});
