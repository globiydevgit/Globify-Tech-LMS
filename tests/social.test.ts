import { describe, expect, it } from "vitest";
import {
  AUDIT,
  REPORT_CATEGORIES,
  SOCIAL_IMAGE_MIME,
  badgeForRoles,
  composePostBody,
  decodeReport,
  encodeReport,
  foldBlocks,
  isForEveryone,
  isStaffRoles,
  messagePreview,
  messagesPathForRoles,
  parsePostImages,
  postExcerpt,
  postText,
  postTitle,
  storageKeyFromUrl,
} from "@/lib/social";
import { sanitizeRichText } from "@/lib/sanitize";

const OURS = "https://files.example.com/community/";

describe("post bodies", () => {
  it("escapes everything the author typed", () => {
    const body = composePostBody('<script>alert(1)</script> & "quotes" <img src=x onerror=1>', []);
    expect(body).toBe("<p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot; &lt;img src=x onerror=1&gt;</p>");
    expect(body).not.toContain("<script");
    expect(body).not.toContain("<img");
  });

  it("keeps paragraphs and line breaks", () => {
    expect(composePostBody("one\ntwo\r\n\r\n\r\nthree  ", [])).toBe("<p>one<br />two</p><p>three</p>");
    expect(composePostBody("   \n\n ", [])).toBe("");
  });

  it("adds each picture as a figure with its size", () => {
    const body = composePostBody("Hi", [
      { url: `${OURS}2026/a.jpg`, width: 1200.4, height: 800 },
      { url: `${OURS}2026/b.png?x=1&y=2`, width: null, height: null },
    ]);
    expect(body).toBe(
      `<p>Hi</p><figure><img src="${OURS}2026/a.jpg" alt="" width="1200" height="800" loading="lazy" /></figure><figure><img src="${OURS}2026/b.png?x=1&amp;y=2" alt="" loading="lazy" /></figure>`,
    );
  });

  it("survives the sanitiser and reads back the same pictures", () => {
    const images = [
      { url: `${OURS}2026/a.jpg`, width: 1200, height: 800 },
      { url: `${OURS}2026/b.png?x=1&y=2`, width: null, height: null },
    ];
    const stored = sanitizeRichText(composePostBody("Look at this\n\nSecond paragraph", images));
    expect(parsePostImages(stored, [OURS])).toEqual(images);
    expect(postText(stored)).toBe("Look at this\n\nSecond paragraph");
  });

  it("only counts pictures from our own storage", () => {
    const html = `<p>x</p><img src="https://evil.example.com/track.gif" /><img src="${OURS}ok.webp" width="10" height="20"><img alt="no source">`;
    expect(parsePostImages(html, [OURS])).toEqual([{ url: `${OURS}ok.webp`, width: 10, height: 20 }]);
    expect(parsePostImages(html, [])).toEqual([]);
    expect(parsePostImages(html, [""])).toEqual([]);
    expect(parsePostImages(null, [OURS])).toEqual([]);
  });

  it("turns a stored body back into plain text", () => {
    expect(postText("<p>Tom &amp; Jerry &lt;3</p><p>line one<br />line two</p><figure><img src=\"x\" /></figure>")).toBe("Tom & Jerry <3\n\nline one\nline two");
    expect(postText("<h2>Title</h2><ul><li>a</li><li>b</li></ul>")).toBe("Title\n\na\n\nb");
    expect(postText(undefined)).toBe("");
  });

  it("round-trips what a person typed", () => {
    const typed = 'if (a < b && c > d) { say("hi") }\nsecond line\n\nnew paragraph';
    expect(postText(composePostBody(typed, []))).toBe(typed);
  });

  it("takes the title from the first line", () => {
    expect(postTitle("Hello there\nmore", 0)).toBe("Hello there");
    expect(postTitle("", 1)).toBe("Photo");
    expect(postTitle("  \n ", 3)).toBe("Photos");
    const long = postTitle("x".repeat(200), 0);
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.endsWith("…")).toBe(true);
  });

  it("knows which posts are for everyone", () => {
    expect(isForEveryone({})).toBe(true);
    expect(isForEveryone({ courseId: null, batchId: null, lessonId: null, groupId: null })).toBe(true);
    expect(isForEveryone({ courseId: "c" })).toBe(false);
    expect(isForEveryone({ groupId: "g" })).toBe(false);
  });

  it("takes a storage key back out of a public address", () => {
    expect(storageKeyFromUrl("http://localhost:3000/api/storage/community/2026/a-b.jpg", "http://localhost:3000/api/storage/")).toBe("community/2026/a-b.jpg");
    expect(storageKeyFromUrl("https://cdn.example.com/community/a.jpg?v=2", "https://cdn.example.com")).toBe("community/a.jpg");
    expect(storageKeyFromUrl("https://elsewhere.example.com/community/a.jpg", "https://cdn.example.com")).toBeNull();
    // A dot in the base is a dot, not "any character".
    expect(storageKeyFromUrl("https://cdnXexample.com/a.jpg", "https://cdn.example.com")).toBeNull();
  });

  it("accepts ordinary pictures and refuses SVG", () => {
    for (const ok of ["image/jpeg", "image/png", "image/webp", "image/gif"]) expect(SOCIAL_IMAGE_MIME.test(ok)).toBe(true);
    for (const bad of ["image/svg+xml", "image/svg", "text/html", "application/pdf", "image/jpeg; x", "ximage/png"]) expect(SOCIAL_IMAGE_MIME.test(bad)).toBe(false);
  });
});

describe("people", () => {
  it("tells the institute's accounts from everyone else", () => {
    expect(isStaffRoles(["STUDENT"])).toBe(false);
    expect(isStaffRoles(["ALUMNI", "GUEST", "EMPLOYER"])).toBe(false);
    expect(isStaffRoles([])).toBe(false);
    expect(isStaffRoles(["INSTRUCTOR"])).toBe(true);
    expect(isStaffRoles(["STUDENT", "COUNSELLOR"])).toBe(true);
    expect(isStaffRoles(["SUPER_ADMIN"])).toBe(true);
  });

  it("labels them", () => {
    expect(badgeForRoles(["STUDENT"])).toBeNull();
    expect(badgeForRoles(["INSTRUCTOR"])).toBe("Instructor");
    expect(badgeForRoles(["TEACHING_ASSISTANT", "STUDENT"])).toBe("Instructor");
    expect(badgeForRoles(["ADMIN"])).toBe("Team");
    expect(badgeForRoles(["FINANCE_MANAGER"])).toBe("Team");
  });

  it("links each person to their own messages page", () => {
    expect(messagesPathForRoles(["STUDENT"])).toBe("/student/messages");
    expect(messagesPathForRoles([])).toBe("/student/messages");
    expect(messagesPathForRoles(["INSTRUCTOR"])).toBe("/instructor/messages");
    expect(messagesPathForRoles(["INSTRUCTOR", "ADMIN"])).toBe("/admin/messages");
    expect(messagesPathForRoles(["COUNSELLOR"])).toBe("/admin/messages");
  });

  it("folds block and unblock entries into who is blocked now", () => {
    const events = [
      { action: AUDIT.block, entityId: "a" },
      { action: AUDIT.block, entityId: "b" },
      { action: AUDIT.unblock, entityId: "a" },
      { action: AUDIT.block, entityId: "c" },
      { action: AUDIT.unblock, entityId: "c" },
      { action: AUDIT.block, entityId: "c" },
      { action: AUDIT.block, entityId: null },
      { action: "something.else", entityId: "d" },
    ];
    expect([...foldBlocks(events)].sort()).toEqual(["b", "c"]);
    expect(foldBlocks([]).size).toBe(0);
  });
});

describe("reports", () => {
  it("round-trips the details of a report", () => {
    const reason = encodeReport({ kind: "message", category: "harassment", note: "He keeps writing", userId: "u1", messageId: "m1", conversationId: "c1", excerpt: "hello", mediaId: "media1" });
    expect(reason.startsWith('{"v":1')).toBe(true);
    expect(decodeReport(reason)).toEqual({ v: 1, kind: "message", category: "harassment", note: "He keeps writing", userId: "u1", messageId: "m1", conversationId: "c1", excerpt: "hello", mediaId: "media1" });
  });

  it("reads a report filed on the website as a plain sentence", () => {
    expect(decodeReport("This is spam, please remove it.")).toBeNull();
    expect(decodeReport("")).toBeNull();
    expect(decodeReport(null)).toBeNull();
    // A sentence someone typed that happens to look like our format.
    expect(decodeReport('{"v":1, oops')).toBeNull();
    expect(decodeReport('{"v":1,"kind":"planet"}')).toBeNull();
  });

  it("falls back to safe values for anything unexpected", () => {
    const d = decodeReport('{"v":1,"kind":"user","category":"made-up","note":5,"userId":7}');
    expect(d).toMatchObject({ kind: "user", category: "other", note: "", userId: null, mediaId: null });
    expect(Object.keys(REPORT_CATEGORIES)).toEqual(["spam", "harassment", "inappropriate", "safety", "other"]);
  });
});

describe("message previews", () => {
  it("shows the words, or Photo for a picture on its own", () => {
    expect(messagePreview("  hello\n  there ", false)).toBe("hello there");
    expect(messagePreview("", true)).toBe("Photo");
    expect(messagePreview("look", true)).toBe("look");
    expect(messagePreview(null, false)).toBe("");
    const long = messagePreview("y".repeat(300), false);
    expect(long.length).toBe(138);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("what a moderator reads", () => {
  it("does not repeat the first line of a post made in the app", () => {
    const text = "Hello everyone\nSecond line";
    expect(postExcerpt(postTitle(text, 0), composePostBody(text, []))).toBe("Hello everyone\nSecond line");
  });

  it("drops the stand-in title of a post that is only pictures", () => {
    const body = composePostBody("", [{ url: `${OURS}a.jpg`, width: 10, height: 10 }]);
    expect(postExcerpt(postTitle("", 1), body)).toBe("");
  });

  it("keeps the title of a discussion written on the website", () => {
    expect(postExcerpt("How do I start?", "<p>I am new here.</p>")).toBe("How do I start?\nI am new here.");
  });

  it("recognises a long first line that the title cut short", () => {
    const text = `${"word ".repeat(30).trim()}\nmore`;
    expect(postExcerpt(postTitle(text, 0), composePostBody(text, []))).toBe(text);
  });
});
