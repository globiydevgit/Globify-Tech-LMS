"use server";

import { revalidatePath } from "next/cache";
import { ok, fail, AppError, type ActionResult } from "@/server/errors";
import { applicationSchema, applicationDraftSchema, type ApplicationInput, type ApplicationDraftInput } from "@/lib/validation/crm";
import { fieldErrors } from "@/lib/validation/common";
import { submitApplication, saveApplicationDraft } from "@/server/services/applications";
import { getSession } from "@/server/auth/session";
import { enforceRateLimit } from "@/server/rate-limit";
import { requestMeta } from "@/server/audit";
import { audit } from "@/server/audit";

export async function submitApplicationAction(input: ApplicationInput, options: { draftId?: string } = {}): Promise<ActionResult<{ id: string; number: string; status: string }>> {
  const parsed = applicationSchema.safeParse(input);
  if (!parsed.success) return fail(AppError.validation(undefined, fieldErrors(parsed.error)));
  const { ip } = await requestMeta();
  try {
    const session = await getSession();
    await enforceRateLimit(`apply:${session?.id ?? ip ?? "unknown"}`, 6, 3600);
    const app = await submitApplication(parsed.data, { userId: session?.id ?? null, draftId: options.draftId });
    await audit({ actorId: session?.id ?? null, actorRoles: session?.roles ?? [], action: "application.submit", entityType: "Application", entityId: app.id, after: { number: app.number, courseId: app.courseId } });
    revalidatePath("/admin/applications");
    return ok({ id: app.id, number: app.number, status: app.status });
  } catch (error) {
    return fail(error);
  }
}

/** Save an unfinished application. Has its own limit, so saving often never uses up the attempts to submit. */
export async function saveApplicationDraftAction(input: ApplicationDraftInput, options: { draftId?: string } = {}): Promise<ActionResult<{ id: string }>> {
  const parsed = applicationDraftSchema.safeParse(input);
  if (!parsed.success) return fail(AppError.validation(undefined, fieldErrors(parsed.error)));
  try {
    const session = await getSession();
    if (!session) throw AppError.unauthenticated("You've been signed out. Sign in again in another tab, then press Save draft here.");
    await enforceRateLimit(`apply-draft:${session.id}`, 60, 3600);
    const app = await saveApplicationDraft(parsed.data, { userId: session.id, draftId: options.draftId });
    await audit({ actorId: session.id, actorRoles: session.roles, action: "application.draft", entityType: "Application", entityId: app.id, after: { number: app.number, courseId: app.courseId } });
    // Also drops the browser's copy of the form page, so going back shows the saved draft and not a blank form.
    revalidatePath("/apply");
    return ok({ id: app.id });
  } catch (error) {
    return fail(error);
  }
}
