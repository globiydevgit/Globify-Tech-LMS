"use client";

/*
 * The Meta (Facebook) Pixel: tells Meta which public pages are visited, so the
 * ads can be measured and shown to the right people.
 *
 * This is Meta's own base code with two of its automatic features switched off,
 * because the site changes pages without reloading and the script, once loaded
 * on a public page, is still there when the visitor opens a dashboard:
 *  - disablePushState: Meta would report every address change by itself,
 *    dashboards included. The effect below reports the public ones instead;
 *  - autoConfig: Meta would report the buttons people press, on any page.
 * A page view also carries the address of the page before it. The pages the pixel
 * leaves out therefore pass on only the site's name when a visitor leaves them, or
 * the token in a password reset link would reach Meta from the next page. The value
 * must not be "no-referrer": forms on those pages would then be refused, because
 * the browser would no longer say which site they were sent from.
 *
 * Production only, so development never counts as visitors.
 */

import * as React from "react";
import Script from "next/script";
import { usePathname } from "next/navigation";
import { isPixelPage, META_PIXEL_ID } from "@/lib/meta-pixel";

declare global {
  interface Window {
    fbq?: (...args: unknown[]) => void;
  }
}

const BASE_CODE = `!function(f,b,e,v,n,t,s)
{if(f.fbq)return;n=f.fbq=function(){n.callMethod?
n.callMethod.apply(n,arguments):n.queue.push(arguments)};
if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
n.queue=[];t=b.createElement(e);t.async=!0;
t.src=v;s=b.getElementsByTagName(e)[0];
s.parentNode.insertBefore(t,s)}(window, document,'script',
'https://connect.facebook.net/en_US/fbevents.js');
fbq.disablePushState = true;
fbq.allowDuplicatePageViews = true;
fbq('set', 'autoConfig', false, '${META_PIXEL_ID}');
fbq('init', '${META_PIXEL_ID}');`;

export function MetaPixel() {
  const pathname = usePathname();
  const isPublic = isPixelPage(pathname);
  const active = process.env.NODE_ENV === "production" && isPublic;

  // Runs after the script below, whose own effect comes first because it is a child.
  React.useEffect(() => {
    if (active) window.fbq?.("track", "PageView");
  }, [active, pathname]);

  if (!isPublic) return <meta name="referrer" content="strict-origin" />;
  if (!active) return null;
  return (
    <>
      <Script id="meta-pixel">{BASE_CODE}</Script>
      <noscript>
        {/* eslint-disable-next-line @next/next/no-img-element -- a tracking pixel, not a picture */}
        <img height="1" width="1" style={{ display: "none" }} alt="" src={`https://www.facebook.com/tr?id=${META_PIXEL_ID}&ev=PageView&noscript=1`} />
      </noscript>
    </>
  );
}
