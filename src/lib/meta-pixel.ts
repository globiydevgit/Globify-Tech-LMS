/** The Meta (Facebook) Pixel of the Globify ad account. Public: it is readable in every page's code. */
export const META_PIXEL_ID = "2342493946678175";

/**
 * A page view tells Meta the full address of the page. These pages are left out:
 *  - the dashboards, which are private;
 *  - password reset and email confirmation, whose address carries a secret token;
 *  - one person's application status or certificate, which the address identifies.
 */
const PRIVATE_PAGES = /^\/(?:(?:admin|employer|instructor|student|reset-password|verify-email|403)(?:\/|$)|(?:apply|verify)\/.)/;

export function isPixelPage(pathname: string): boolean {
  return !PRIVATE_PAGES.test(pathname);
}

/**
 * Whether Meta may be told a whole address. The sign-in and sign-up addresses can name
 * the page the visitor goes on to (`next`): a dashboard page, or their own application.
 * Reporting such an address would report that private page with it.
 */
export function isPixelAddress(pathname: string, search: string): boolean {
  if (!isPixelPage(pathname)) return false;
  const next = new URLSearchParams(search).get("next");
  if (next === null) return true;
  try {
    return isPixelPage(new URL(next, "https://site.invalid").pathname);
  } catch {
    return false;
  }
}

/** Pages that leave only the site's name behind for the page after them. */
export function hidesItsAddress(pathname: string): boolean {
  return !isPixelPage(pathname) || pathname === "/sign-in" || pathname === "/sign-up";
}

declare global {
  interface Window {
    /** Meta's function. `callMethod` appears once its script has loaded; until then calls wait in `queue`. */
    fbq?: { (...args: unknown[]): void; callMethod?: unknown; queue?: ArrayLike<unknown>[] };
  }
}

/**
 * The results the ads are meant to bring, under Meta's own names for them:
 *  - SubmitApplication: a course application was sent (not a draft);
 *  - Schedule: a workshop seat was booked;
 *  - CompleteRegistration: a new account was made.
 */
export type PixelResult = "SubmitApplication" | "Schedule" | "CompleteRegistration";

/** Tells Meta about a result. Never pass anything about the person: no name, email or phone number. */
export function reportResult(result: PixelResult, details?: { content_name: string }) {
  if (isPixelAddress(window.location.pathname, window.location.search)) window.fbq?.("track", result, details ?? {});
}

/**
 * For private pages. A report can still be waiting when a visitor moves on to one, and
 * Meta's script would send it with the address of the page open by then. Reports waiting
 * for the script are dropped; those the script itself holds back (it waits for its
 * settings) are paused until resumeReports().
 */
export function pauseReports() {
  const fbq = window.fbq;
  if (!fbq) return;
  if (fbq.queue && !fbq.callMethod) fbq.queue.splice(0, fbq.queue.length, ...fbq.queue.filter((call) => call[0] !== "track"));
  fbq("consent", "revoke");
}

export function resumeReports() {
  window.fbq?.("consent", "grant");
}

/**
 * Set when Google or Facebook sign-in has just made a new account. The visitor comes
 * back to the site by a redirect, so no form is there to report it: the next public
 * page does, and removes the cookie. Readable by the page on purpose; it holds only "1".
 */
export const NEW_ACCOUNT_COOKIE = "gt_new_account";

/** True once for each new account: reading it removes it. */
export function takeNewAccount(): boolean {
  const found = document.cookie.split("; ").includes(`${NEW_ACCOUNT_COOKIE}=1`);
  if (found) document.cookie = `${NEW_ACCOUNT_COOKIE}=; path=/; max-age=0`;
  return found;
}
