import { describe, expect, it } from "vitest";
import { isPixelPage } from "@/lib/meta-pixel";

describe("isPixelPage", () => {
  it.each(["/", "/courses", "/courses/ai-chatbot", "/apply", "/workshop", "/offer/EID25", "/verify", "/sign-in", "/sign-up", "/privacy", "/student-stories", "/administration"])("reports %s", (path) => {
    expect(isPixelPage(path)).toBe(true);
  });

  it.each(["/admin", "/admin/students", "/instructor/dashboard", "/student/payments/abc", "/employer", "/reset-password", "/verify-email", "/403", "/apply/cm123", "/verify/GT-2026-0001"])("never reports %s", (path) => {
    expect(isPixelPage(path)).toBe(false);
  });
});
