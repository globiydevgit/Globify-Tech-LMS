import { z } from "zod";
import { handle, jsonOk, readJson } from "@/lib/api/respond";
import { requireApiUser } from "@/server/api/principal";
import { listChats, openChat } from "@/server/services/social";
import { enforceRateLimit } from "@/server/rate-limit";

export const dynamic = "force-dynamic";

/** GET /api/v1/messages — the caller's conversations, newest first, each with its last message and unread count. `meta.unread` is the total. */
export const GET = handle(async (req) => {
  const user = await requireApiUser(req);
  const result = await listChats(user.id);
  return jsonOk(result.items, { unread: result.unread });
});

const schema = z.object({ userId: z.string().uuid() });

/**
 * POST /api/v1/messages — open the chat with a person. Returns the existing
 * conversation between the two, or makes an empty one. Nothing is sent, and
 * the other person sees nothing until the first message.
 */
export const POST = handle(async (req) => {
  const user = await requireApiUser(req);
  await enforceRateLimit(`chat-open:${user.id}`, 60, 3600);
  const input = schema.parse(await readJson(req));
  return jsonOk(await openChat(user, input.userId));
});
