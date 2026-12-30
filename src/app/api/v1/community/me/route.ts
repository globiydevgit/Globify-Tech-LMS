import { z } from "zod";
import { handle, jsonOk, readJson } from "@/lib/api/respond";
import { requireApiUser } from "@/server/api/principal";
import { acceptRules, socialState } from "@/server/services/social";
import { COMMUNITY_RULES_VERSION } from "@/lib/social";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/community/me — what the app's Community tab needs first: which
 * features are switched on, the community rules and whether this person has
 * accepted them, and how many messages are unread.
 */
export const GET = handle(async (req) => {
  const user = await requireApiUser(req);
  return jsonOk(await socialState(user.id));
});

const schema = z.object({ action: z.literal("accept-rules"), version: z.string().max(20) });

/** POST /api/v1/community/me — accept the community rules (needed before the first post or message). */
export const POST = handle(async (req) => {
  const user = await requireApiUser(req);
  const input = schema.parse(await readJson(req));
  // An app that shows older rules must show the current ones before they count as accepted.
  if (input.version === COMMUNITY_RULES_VERSION) await acceptRules(user.id);
  return jsonOk(await socialState(user.id));
});
