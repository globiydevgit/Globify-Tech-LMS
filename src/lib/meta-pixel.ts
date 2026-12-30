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
