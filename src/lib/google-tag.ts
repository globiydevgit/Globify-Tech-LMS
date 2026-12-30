import { isPixelPage } from "./meta-pixel";

/** The Google tag of the Globify Analytics property. Public: it is readable in every page's code. */
export const GOOGLE_TAG_ID = "G-RR10XGJQYY";

/** Google's own off switch: while this property of `window` is true, the tag sends nothing. */
export const GOOGLE_TAG_OFF = `ga-disable-${GOOGLE_TAG_ID}`;

/**
 * Google is told about the same pages as Meta, the public ones. Dashboards, links
 * that carry a secret token and one person's own pages are left out (see meta-pixel.ts).
 */
export function isGoogleTagPage(pathname: string): boolean {
  return isPixelPage(pathname);
}

/**
 * Whether Google may be told a whole address, not only which page it is. The
 * sign-in and sign-up addresses can name the page the visitor goes on to (`next`):
 * a dashboard page, or the visitor's own application. Reporting such an address
 * would report that private page with it, so it counts as private.
 */
export function isGoogleTagAddress(pathname: string, search = ""): boolean {
  if (!isGoogleTagPage(pathname)) return false;
  const next = new URLSearchParams(search).get("next");
  if (next === null) return true;
  try {
    return isGoogleTagPage(new URL(next, "https://site.invalid").pathname);
  } catch {
    return false;
  }
}

/** True when the page that led to this one was a private address of this site. */
export function isPrivateReferrer(referrer: string, origin: string): boolean {
  try {
    const from = new URL(referrer);
    return from.origin === origin && !isGoogleTagAddress(from.pathname, from.search);
  } catch {
    return false; // no referrer, or not an address
  }
}

/** What the gate needs from the browser. Passed in, so the rules can be tested without one. */
export interface GoogleTagGateEnv {
  /** True once the tag has been asked for on this document, even if it is still loading. */
  started(): boolean;
  /** The address, without its # part, that the tag last noted a move to inside the site, or null. */
  lastSeenByTag(): string | null;
  /** The address showing now, without its # part. */
  href(): string;
  setOff(off: boolean): void;
  /** Reports the page showing now, naming only the site as the page before it. */
  reportPage(): void;
  later(run: () => void, ms: number): unknown;
  cancel(handle: unknown): void;
}

const CHECK_EVERY_MS = 400;
const GIVE_UP_AFTER = 25; // ten seconds

/**
 * Decides, at every change of address, whether the Google tag may speak.
 *
 * Switching the tag off on private addresses is not enough. The tag keeps
 * following the address while it is off, and its report of the next page names
 * the page before it. After a private address that would hand it to Google, for
 * example a password reset link with its token.
 *
 * So after a private address the tag stays off until it has itself taken in the
 * move to the public page. It notes each move on the page's data layer, one
 * second after the address last changed, and builds its report in the same
 * breath or, in some browsers, on a zero-delay timer. The gate therefore waits
 * until it has seen that note on two checks in a row; by then the tag's own
 * report of the move has been dropped, and the gate sends a clean one in its
 * place. If the note never comes, the tag stays off: a page view may go
 * uncounted, but a private address is never sent.
 */
export function createGoogleTagGate(env: GoogleTagGateEnv, firstPathname: string, firstSearch = "") {
  let wasPrivate = false; // the address showing before the current change
  let stale = false; // the tag was running while a private address was showing
  let timer: unknown = null;
  let checks = 0;
  let seenBefore = false;

  function settle() {
    timer = null;
    const seen = env.lastSeenByTag() === env.href();
    if (seen && seenBefore) {
      stale = false;
      env.setOff(false);
      env.reportPage();
      return;
    }
    seenBefore = seen;
    if (++checks < GIVE_UP_AFTER) timer = env.later(settle, CHECK_EVERY_MS);
  }

  function onAddress(pathname: string, search = "") {
    if (timer !== null) {
      env.cancel(timer);
      timer = null;
    }
    // Asked on the way out of a private address, because the tag may have started after the visitor arrived there.
    if (wasPrivate && env.started()) stale = true;
    wasPrivate = !isGoogleTagAddress(pathname, search);
    if (wasPrivate) {
      env.setOff(true);
    } else if (!stale) {
      env.setOff(false);
    } else {
      env.setOff(true);
      checks = 0;
      seenBefore = false;
      timer = env.later(settle, CHECK_EVERY_MS);
    }
  }

  onAddress(firstPathname, firstSearch);
  return { onAddress };
}
