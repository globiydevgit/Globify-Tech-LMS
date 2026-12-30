"use client";

/*
 * The Google tag: tells Google Analytics which public pages are visited.
 *
 * This is Google's own snippet, loaded the Next.js way. Once loaded, the tag
 * reports every change of address by itself, and it is still there when a
 * visitor moves from a public page into a dashboard. So the tag is only added
 * on public pages, and src/instrumentation-client.ts turns it off (with the
 * switch Google provides) whenever the address is not a public page.
 *
 * Production only, so development never counts as visitors.
 */

import Script from "next/script";
import { usePathname } from "next/navigation";
import { GOOGLE_TAG_ID, isGoogleTagPage } from "@/lib/google-tag";

const BASE_CODE = `window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
gtag('js', new Date());`;

export function GoogleTag() {
  const pathname = usePathname();
  if (process.env.NODE_ENV !== "production" || !isGoogleTagPage(pathname)) return null;
  return (
    <>
      <Script id="google-tag-base">{BASE_CODE}</Script>
      <Script id="google-tag" src={`https://www.googletagmanager.com/gtm.js?id=${GOOGLE_TAG_ID}`} />
    </>
  );
}
