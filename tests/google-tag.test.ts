import { describe, expect, it } from "vitest";
import { createGoogleTagGate, GOOGLE_TAG_ID, GOOGLE_TAG_OFF, isGoogleTagAddress, isGoogleTagPage, isPrivateReferrer, type GoogleTagGateEnv } from "@/lib/google-tag";

describe("the Google tag", () => {
  it("uses the off switch Google documents for its ID", () => {
    expect(GOOGLE_TAG_OFF).toBe(`ga-disable-${GOOGLE_TAG_ID}`);
  });

  it.each(["/", "/courses", "/courses/ai-chatbot", "/apply", "/sign-in", "/sign-up"])("reports %s", (path) => {
    expect(isGoogleTagPage(path)).toBe(true);
  });

  it.each(["/admin", "/student/payments/abc", "/instructor/dashboard", "/reset-password", "/verify-email", "/apply/cm123", "/verify/GT-2026-0001"])("never reports %s", (path) => {
    expect(isGoogleTagPage(path)).toBe(false);
  });

  it("reports a sign-in address that leads on to a public page or nowhere", () => {
    expect(isGoogleTagAddress("/sign-in")).toBe(true);
    expect(isGoogleTagAddress("/sign-up", "?next=%2Fcourses%2Fai-chatbot")).toBe(true);
    expect(isGoogleTagAddress("/courses", "?level=beginner")).toBe(true);
  });

  it("never reports an address that names a private page as the next one", () => {
    expect(isGoogleTagAddress("/sign-in", "?next=%2Fstudent%2Fpayments%2Fabc")).toBe(false);
    expect(isGoogleTagAddress("/sign-up", "?next=/apply/cm123")).toBe(false);
    expect(isGoogleTagAddress("/sign-in", "?next=https%3A%2F%2Felsewhere.test%2Fadmin")).toBe(false);
    expect(isGoogleTagAddress("/reset-password", "?token=abc")).toBe(false);
  });

  it("knows a private page of this site when it is named as the page before", () => {
    const origin = "https://site.test";
    expect(isPrivateReferrer("https://site.test/reset-password?token=abc", origin)).toBe(true);
    expect(isPrivateReferrer("https://site.test/sign-up?next=/apply/cm123", origin)).toBe(true);
    expect(isPrivateReferrer("https://site.test/courses", origin)).toBe(false);
    expect(isPrivateReferrer("https://site.test/", origin)).toBe(false);
    expect(isPrivateReferrer("https://elsewhere.test/admin", origin)).toBe(false);
    expect(isPrivateReferrer("", origin)).toBe(false);
  });
});

/** A stand-in browser: the test moves the address, starts the tag and lets the tag catch up by hand. */
function browser(first: string, tagStarted: boolean) {
  const split = (address: string) => {
    const at = address.indexOf("?");
    return at < 0 ? ([address, ""] as const) : ([address.slice(0, at), address.slice(at)] as const);
  };
  const state = { href: `https://site.test${first}`, started: tagStarted, seen: null as string | null, off: null as boolean | null, reports: [] as string[], timers: [] as Array<() => void> };
  const env: GoogleTagGateEnv = {
    started: () => state.started,
    lastSeenByTag: () => state.seen,
    href: () => state.href,
    setOff: (off) => (state.off = off),
    reportPage: () => state.reports.push(state.href),
    later: (run) => state.timers.push(run),
    cancel: () => (state.timers = []),
  };
  const gate = createGoogleTagGate(env, ...split(first));
  return {
    state,
    go(address: string) {
      gate.onAddress(...split(address));
      state.href = `https://site.test${address}`;
    },
    /** The tag takes in the address showing now, as it does about a second after a move. */
    tagCatchesUp: () => (state.seen = state.href),
    /** Runs the checks that are due. */
    tick() {
      const due = state.timers;
      state.timers = [];
      due.forEach((run) => run());
    },
  };
}

describe("the Google tag gate", () => {
  it("is on for a public page and off for a private one", () => {
    expect(browser("/courses", false).state.off).toBe(false);
    expect(browser("/student/dashboard", false).state.off).toBe(true);
    expect(browser("/sign-in?next=/student/dashboard", false).state.off).toBe(true);
  });

  it("lets the tag speak straight away between public pages", () => {
    const b = browser("/", true);
    b.go("/courses");
    expect(b.state.off).toBe(false);
    expect(b.state.reports).toEqual([]);
  });

  it("stays off after a private page until the tag has moved on, then reports the page itself", () => {
    const b = browser("/sign-in", true);
    b.go("/reset-password?token=abc");
    expect(b.state.off).toBe(true);
    b.go("/sign-up");
    expect(b.state.off).toBe(true);
    b.tick(); // the tag has not caught up yet
    expect(b.state.off).toBe(true);
    expect(b.state.reports).toEqual([]);
    b.tagCatchesUp();
    b.tick(); // seen once: the tag may still be building its own report
    expect(b.state.off).toBe(true);
    expect(b.state.reports).toEqual([]);
    b.tick(); // seen twice
    expect(b.state.off).toBe(false);
    expect(b.state.reports).toEqual(["https://site.test/sign-up"]);
    b.go("/courses"); // clean again from here on
    expect(b.state.off).toBe(false);
    expect(b.state.reports).toHaveLength(1);
  });

  it("does not switch on if the visitor is back on a private page before the tag caught up", () => {
    const b = browser("/sign-in", true);
    b.go("/student/dashboard");
    b.go("/courses");
    b.go("/student/dashboard");
    b.tagCatchesUp();
    b.tick();
    b.tick();
    expect(b.state.off).toBe(true);
    expect(b.state.reports).toEqual([]);
  });

  it("starts counting again when the visitor moves on to another public page", () => {
    const b = browser("/sign-in", true);
    b.go("/reset-password");
    b.go("/sign-up");
    b.tagCatchesUp();
    b.tick(); // seen once for /sign-up
    b.go("/courses");
    b.tick(); // the tag has not noted /courses yet
    b.tick();
    expect(b.state.off).toBe(true);
    b.tagCatchesUp();
    b.tick();
    b.tick();
    expect(b.state.off).toBe(false);
    expect(b.state.reports).toEqual(["https://site.test/courses"]);
  });

  it("stays off for good if the tag never says it moved on", () => {
    const b = browser("/sign-in", true);
    b.go("/reset-password");
    b.go("/sign-in");
    for (let i = 0; i < 40; i++) b.tick();
    expect(b.state.off).toBe(true);
    expect(b.state.timers).toEqual([]);
    expect(b.state.reports).toEqual([]);
  });

  it("needs no waiting when the tag was not running on the private page", () => {
    const b = browser("/reset-password", false);
    b.go("/sign-in");
    expect(b.state.off).toBe(false);
    expect(b.state.reports).toEqual([]);
  });

  it("waits when the tag started after the visitor arrived on a private address", () => {
    const b = browser("/sign-up?next=/apply/cm123", false);
    b.state.started = true; // the sign-up page loads the tag, which stays off there
    b.go("/courses");
    expect(b.state.off).toBe(true);
    b.tagCatchesUp();
    b.tick();
    b.tick();
    expect(b.state.off).toBe(false);
    expect(b.state.reports).toEqual(["https://site.test/courses"]);
  });
});
