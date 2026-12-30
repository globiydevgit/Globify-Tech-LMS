import { z } from "zod";
import { handle, jsonOk, readJson } from "@/lib/api/respond";
import { requireApiUser } from "@/server/api/principal";
import { blockPerson, getPerson, reportPerson, unblockPerson } from "@/server/services/social";
import { REPORT_CATEGORIES, SOCIAL_LIMITS, type ReportCategory } from "@/lib/social";
import { enforceRateLimit } from "@/server/rate-limit";
import { AppError } from "@/server/errors";

export const dynamic = "force-dynamic";

const category = z.enum(Object.keys(REPORT_CATEGORIES) as [ReportCategory, ...ReportCategory[]]);

/** GET /api/v1/community/people/:id — one person: name, picture, staff badge, whether the caller blocked them, and their chat if there is one. */
export const GET = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const user = await requireApiUser(req);
  return jsonOk(await getPerson(user.id, (await ctx.params).id));
});

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("block") }),
  z.object({ action: z.literal("unblock") }),
  z.object({ action: z.literal("report"), category, note: z.string().max(SOCIAL_LIMITS.reportNote).optional() }),
]);

/**
 * POST /api/v1/community/people/:id — block or unblock a person, or report
 * them. A blocked person can't message the caller, and their posts and replies
 * disappear from the caller's feed. The institute's own team can't be blocked.
 */
export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const user = await requireApiUser(req);
  const { id } = await ctx.params;
  if (!z.string().uuid().safeParse(id).success) throw AppError.notFound("Person");
  const input = bodySchema.parse(await readJson(req));
  if (input.action === "report") {
    await enforceRateLimit(`report:${user.id}`, 20, 3600);
    await reportPerson(user, id, input.category, input.note);
    return jsonOk({ reported: true });
  }
  await enforceRateLimit(`block:${user.id}`, 60, 3600);
  if (input.action === "block") await blockPerson(user.id, id);
  else await unblockPerson(user.id, id);
  return jsonOk(await getPerson(user.id, id));
});
