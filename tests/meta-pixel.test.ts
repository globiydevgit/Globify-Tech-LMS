import { afterEach, describe, expect, it, vi } from "vitest";
import { isPixelAddress, isPixelPage, NEW_ACCOUNT_COOKIE, pauseReports, reportResult, takeNewAccount } from "@/lib/meta-pixel";

describe("isPixelPage", () => {
  it.each(["/", "/courses", "/courses/ai-chatbot", "/apply", "/workshop", "/offer/EID25", "/verify", "/sign-in", "/sign-up", "/sign-up/done", "/privacy", "/student-stories", "/administration"])("reports %s", (path) => {
    expect(isPixelPage(path)).toBe(true);
  });

  it.each(["/admin", "/admin/students", "/instructor/dashboard", "/student/payments/abc", "/employer", "/reset-password", "/verify-email", "/403", "/apply/cm123", "/verify/GT-2026-0001"])("never reports %s", (path) => {
    expect(isPixelPage(path)).toBe(false);
  });
});

describe("isPixelAddress", () => {
  it.each(["", "?next=/courses/ai-chatbot", "?next=%2Fcourses", "?ref=ABC", "?utm_source=facebook"])("reports /sign-up%s", (search) => {
    expect(isPixelAddress("/sign-up", search)).toBe(true);
  });

  it.each(["?next=/apply/cm123", "?next=%2Fstudent%2Fmessages%2F1", "?next=/admin/pages", "?next=https://globifytech.com/student/dashboard"])("never reports /sign-in%s", (search) => {
    expect(isPixelAddress("/sign-in", search)).toBe(false);
  });

  it("never reports a private page, whatever follows it", () => {
    expect(isPixelAddress("/reset-password", "?token=x&next=/courses")).toBe(false);
  });
});

describe("reports to Meta", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends a result from a public page, and never from a dashboard", () => {
    const fbq = vi.fn();
    vi.stubGlobal("window", { fbq, location: { pathname: "/apply", search: "" } });
    reportResult("SubmitApplication", { content_name: "AI Chatbot" });
    expect(fbq).toHaveBeenCalledExactlyOnceWith("track", "SubmitApplication", { content_name: "AI Chatbot" });
    vi.stubGlobal("window", { fbq, location: { pathname: "/student/dashboard", search: "" } });
    reportResult("CompleteRegistration");
    expect(fbq).toHaveBeenCalledTimes(1);
  });

  it("does nothing where the pixel is not running", () => {
    vi.stubGlobal("window", { location: { pathname: "/apply", search: "" } });
    expect(() => reportResult("Schedule")).not.toThrow();
  });

  it("counts a new Google or Facebook account once", () => {
    vi.stubGlobal("document", { cookie: `gt_ref=abc; ${NEW_ACCOUNT_COOKIE}=1` });
    expect(takeNewAccount()).toBe(true);
    expect(document.cookie).toContain("max-age=0");
    expect(takeNewAccount()).toBe(false);
  });

  it("on a private page, drops reports waiting for Meta's script and pauses the rest", () => {
    const queue: unknown[][] = [["init", "1"], ["track", "PageView"]];
    const fbq = Object.assign(vi.fn(), { queue });
    vi.stubGlobal("window", { fbq });
    pauseReports();
    expect(queue).toEqual([["init", "1"]]);
    expect(fbq).toHaveBeenCalledExactlyOnceWith("consent", "revoke");
  });
});
