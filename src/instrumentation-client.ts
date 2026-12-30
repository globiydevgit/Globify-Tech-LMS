/**
 * Runs in the browser before the app becomes interactive.
 *
 * Next.js calls onRouterTransitionStart whenever a navigation inside the app
 * begins, by a link or by Back and Forward. It is passed on as a window event
 * so the page loader (components/brand/page-loader.tsx) can show itself while
 * the next page loads, and so the opening film (components/brand/intro.tsx)
 * can play when that page is the home page. The event name is repeated here,
 * not imported, to keep this file free of component code.
 *
 * It also keeps the Google tag (components/analytics/google-tag.tsx) quiet about
 * private addresses. The tag reports an address the moment it changes, so the
 * decision has to be made first: as the address is being changed, and ahead of
 * the tag's own listener when the visitor goes Back or Forward. This file runs
 * before the tag loads, which is what puts it first in line. The rules are in
 * lib/google-tag.ts.
 */
import { createGoogleTagGate, GOOGLE_TAG_OFF, isPrivateReferrer } from "@/lib/google-tag";

type DataLayer = Array<Record<string, unknown>>;
const page = window as unknown as { dataLayer?: DataLayer; gtag?: (...args: unknown[]) => void } & Record<string, unknown>;
const home = `${location.origin}/`;

// The tag names document.referrer as the page before the one it starts on. When that
// was a private address of this site, every script on the page is shown the site's
// home address in its place. If the browser refuses, the tag stays off on this page.
let referrerIsClean = true;
if (isPrivateReferrer(document.referrer, location.origin)) {
  try {
    Object.defineProperty(document, "referrer", { configurable: true, get: () => home });
  } catch {
    // Checked on the next line.
  }
  referrerIsClean = document.referrer === home;
}

const gate = createGoogleTagGate(
  {
    // The tag's snippet creates the data layer, so its presence means the tag was asked for.
    started: () => Array.isArray(page.dataLayer),
    // A page restored from the browser's back/forward cache leaves a note of the same
    // name that says nothing about where the tag's own record stands, so it is skipped.
    lastSeenByTag: () => {
      const moves = (page.dataLayer ?? []).filter((entry) => entry?.event === "gtm.historyChange-v2" && entry["gtm.historyChangeSource"] !== "bfcache");
      const last = moves[moves.length - 1]?.["gtm.newUrl"];
      return typeof last === "string" ? last : null;
    },
    href: () => location.href.split("#")[0],
    setOff: (off) => {
      page[GOOGLE_TAG_OFF] = off || !referrerIsClean;
    },
    reportPage: () => page.gtag?.("event", "page_view", { page_location: location.href, page_referrer: home }),
    later: (run, ms) => window.setTimeout(run, ms),
    cancel: (handle) => window.clearTimeout(handle as number),
  },
  location.pathname,
  location.search,
);

function onAddress(address?: string | URL | null) {
  let to: { pathname: string; search: string } = location;
  try {
    if (address != null) to = new URL(address, location.href);
  } catch {
    // An address that cannot be read leaves the visitor where they are.
  }
  gate.onAddress(to.pathname, to.search);
}

for (const method of ["pushState", "replaceState"] as const) {
  const change = history[method];
  history[method] = function (this: History, data: unknown, unused: string, url?: string | URL | null) {
    onAddress(url);
    return change.call(this, data, unused, url);
  };
}
window.addEventListener("popstate", () => onAddress(), true);

export function onRouterTransitionStart(url: string) {
  window.dispatchEvent(new CustomEvent("gt:navigate", { detail: url }));
}
