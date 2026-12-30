"use client";

import { ActionButton, ConfirmAction } from "@/components/admin/confirm-action";
import { moderateReportAction } from "@/server/actions/moderation";

type Action = "remove" | "restore" | "suspend" | "resolve" | "dismiss";

/** The decisions a moderator can take on one report. */
export function ReportActions({ reportId, open, hasContent, removed, canSuspend, personName, suspended }: { reportId: string; open: boolean; hasContent: boolean; removed: boolean; canSuspend: boolean; personName: string | null; suspended: boolean }) {
  const run = (action: Action) => () => moderateReportAction({ reportId, action });
  return (
    <div className="flex flex-wrap justify-end gap-2">
      {hasContent && !removed ? (
        <ConfirmAction title="Remove this content?" description="Nobody will see it any more. You can put it back later from this page." confirmLabel="Remove" variant="danger" action={run("remove")} successMessage="Removed.">
          Remove
        </ConfirmAction>
      ) : null}
      {hasContent && removed ? (
        <ActionButton action={run("restore")} successMessage="It is visible again.">
          Put back
        </ActionButton>
      ) : null}
      {canSuspend && personName && !suspended ? (
        <ConfirmAction title={`Suspend ${personName}?`} description="They are signed out everywhere and can't sign in again until you reactivate the account under Students or Users." confirmLabel="Suspend account" variant="danger" action={run("suspend")} successMessage="Account suspended.">
          Suspend account
        </ConfirmAction>
      ) : null}
      {open ? (
        <>
          <ActionButton action={run("resolve")} successMessage="Marked as handled.">
            Mark handled
          </ActionButton>
          <ActionButton action={run("dismiss")} variant="ghost" successMessage="Dismissed.">
            Dismiss
          </ActionButton>
        </>
      ) : null}
    </div>
  );
}
