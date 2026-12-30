"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { takeNewAccount } from "@/lib/meta-pixel";

/** The report normally leaves well within this. With an ad blocker it never does, and nobody should wait for it. */
const WAIT_AT_MOST = 3000;
/** The page view and the new account are reported one right after the other. */
const SEND_TIME = 300;

/** True once the browser has sent something to Meta from this page. */
const reported = () => performance.getEntriesByType("resource").some((r) => r.name.startsWith("https://www.facebook.com/tr"));

/** /sign-in forwards a signed-in visitor to their own dashboard. Without the cookie it does not send them back here. */
function openDashboard() {
  takeNewAccount();
  // A full page load on purpose: nothing of Meta's comes along into the dashboard.
  window.location.replace("/sign-in");
}

export function OpenDashboard() {
  React.useEffect(() => {
    const since = Date.now();
    let leave: ReturnType<typeof setTimeout> | undefined;
    const check = setInterval(() => {
      if (!reported() && Date.now() - since < WAIT_AT_MOST) return;
      clearInterval(check);
      leave = setTimeout(openDashboard, SEND_TIME);
    }, 100);
    return () => {
      clearInterval(check);
      clearTimeout(leave);
    };
  }, []);
  return (
    <Button className="mt-2" onClick={openDashboard}>
      Go to my dashboard
    </Button>
  );
}
