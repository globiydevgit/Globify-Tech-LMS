import { handle, jsonOk } from "@/lib/api/respond";
import { requireApiUser } from "@/server/api/principal";
import { listBlocked, searchPeople } from "@/server/services/social";
import { enforceRateLimit } from "@/server/rate-limit";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/community/people — people to message. With `q` (two letters or
 * more) it searches active accounts by name; without, it suggests the caller's
 * instructors and batchmates. `filter=blocked` lists the people they blocked.
 * Only a name, a picture and a staff badge are returned, never contact details.
 */
export const GET = handle(async (req) => {
  const user = await requireApiUser(req);
  const p = new URL(req.url).searchParams;
  if (p.get("filter") === "blocked") return jsonOk(await listBlocked(user.id));
  await enforceRateLimit(`people-search:${user.id}`, 90, 60);
  return jsonOk(await searchPeople(user.id, p.get("q") ?? ""));
});
