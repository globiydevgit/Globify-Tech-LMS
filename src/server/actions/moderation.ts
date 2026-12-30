"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ok, fail, AppError, type ActionResult } from "@/server/errors";
import { requirePermission } from "@/server/auth/session";
import { can } from "@/lib/rbac";
import { moderateReport } from "@/server/services/social";

const schema = z.object({ reportId: z.string().uuid(), action: z.enum(["remove", "restore", "suspend", "resolve", "dismiss"]) });

/** What a moderator decides about one report in Admin → Reports & safety. */
export async function moderateReportAction(input: z.infer<typeof schema>): Promise<ActionResult<void>> {
  try {
    const actor = await requirePermission("community.moderate");
    const parsed = schema.safeParse(input);
    if (!parsed.success) throw AppError.validation();
    // Suspending an account is the same power as on the Students page.
    if (parsed.data.action === "suspend" && !can(actor, "students.update")) throw AppError.forbidden();
    await moderateReport({ id: actor.id, roles: actor.roles }, parsed.data.reportId, parsed.data.action);
    revalidatePath("/admin/moderation");
    return ok(undefined);
  } catch (error) {
    return fail(error);
  }
}
