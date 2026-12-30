import type { Metadata } from "next";
import { CheckCircle2 } from "lucide-react";
import { OpenDashboard } from "./open-dashboard";

export const metadata: Metadata = { title: "Your account is ready", robots: { index: false } };

/** Where a new Google or Facebook account stops for a moment on its way to the dashboard (see src/proxy.ts). */
export default function SignUpDonePage() {
  return (
    <div className="flex flex-col items-center gap-3 text-center">
      <CheckCircle2 className="size-10 text-success" />
      <h1 className="text-h3">Your account is ready.</h1>
      <p className="text-body-sm text-fg-muted">Opening your dashboard…</p>
      <OpenDashboard />
    </div>
  );
}
