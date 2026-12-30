/**
 * Pure helpers for the community's social side: posts with pictures, private
 * messages, blocking and reports. No database, no server-only imports, so the
 * unit tests and both the website and the mobile API can share them.
 *
 * Nothing here needed a schema change:
 * - a post is a Discussion; its pictures are <img> tags in the body, written
 *   by the server from files the author uploaded (never from client HTML);
 * - a "block" and "I accept the rules" are audit entries, folded into state;
 * - a report about a message or a person keeps its target as JSON in `reason`.
 */

export const COMMUNITY_RULES_VERSION = "2026-12";

/** Shown in the app before someone's first post or message; they have to accept them. */
export const COMMUNITY_RULES: readonly string[] = [
  "Be respectful. No harassment, bullying, hate speech or threats.",
  "No nudity, sexual content or violence, in posts, pictures or messages.",
  "Nothing that sexualises or endangers children. We remove it and report it to the authorities.",
  "No spam, scams or advertising that has nothing to do with learning.",
  "Don't share other people's private information, and take care with your own.",
  "Only post pictures that are yours or that you are allowed to share.",
  "Report anything that breaks these rules. Globify Tech reviews every report and can remove content or suspend accounts.",
];

export const SOCIAL_LIMITS = {
  postText: 2000,
  postImages: 4,
  messageText: 4000,
  reportNote: 500,
  /** This many different people reporting one post or reply hides it until a moderator looks. */
  autoHideReports: 3,
} as const;

/** Picture types people may post. SVG is left out on purpose: it can carry scripts. */
export const SOCIAL_IMAGE_MIME = /^image\/(jpeg|png|webp|gif)$/;

export const AUDIT = {
  rules: "community.rules.accepted",
  block: "community.block",
  unblock: "community.unblock",
  autoHide: "community.autohide",
} as const;

// ───────────── People ─────────────

const NOT_STAFF = new Set(["STUDENT", "ALUMNI", "GUEST", "EMPLOYER"]);
const TEACHING = new Set(["INSTRUCTOR", "TEACHING_ASSISTANT"]);

/** Works for the institute: instructors and office staff. They cannot be blocked. */
export function isStaffRoles(roles: readonly string[]): boolean {
  return roles.some((r) => !NOT_STAFF.has(r));
}

/** The small label next to a name, so people can tell the institute's own accounts apart. */
export function badgeForRoles(roles: readonly string[]): "Instructor" | "Team" | null {
  if (roles.some((r) => TEACHING.has(r))) return "Instructor";
  return isStaffRoles(roles) ? "Team" : null;
}

/** Where a person's messages live on the website, for links in notifications. */
export function messagesPathForRoles(roles: readonly string[]): string {
  if (!isStaffRoles(roles)) return "/student/messages";
  return roles.some((r) => TEACHING.has(r)) && !roles.some((r) => r === "ADMIN" || r === "SUPER_ADMIN") ? "/instructor/messages" : "/admin/messages";
}

// ───────────── Blocks ─────────────

/**
 * Turns a person's block / unblock entries, oldest first, into the set of
 * people they have blocked right now.
 */
export function foldBlocks(events: ReadonlyArray<{ action: string; entityId: string | null }>): Set<string> {
  const blocked = new Set<string>();
  for (const e of events) {
    if (!e.entityId) continue;
    if (e.action === AUDIT.block) blocked.add(e.entityId);
    else if (e.action === AUDIT.unblock) blocked.delete(e.entityId);
  }
  return blocked;
}

// ───────────── Posts ─────────────

export interface PostImage {
  url: string;
  width: number | null;
  height: number | null;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Plain text and uploaded pictures become the stored HTML body. The text is escaped: no markup comes from the client. */
export function composePostBody(text: string, images: readonly PostImage[]): string {
  const paragraphs = text
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br />")}</p>`);
  const figures = images.map((i) => {
    const size = i.width && i.height ? ` width="${Math.round(i.width)}" height="${Math.round(i.height)}"` : "";
    return `<figure><img src="${escapeHtml(i.url)}" alt=""${size} loading="lazy" /></figure>`;
  });
  return [...paragraphs, ...figures].join("");
}

/**
 * The pictures of a post, read back from its body. Only files under one of the
 * given address prefixes count (our own storage), so an <img> someone typed on
 * the website with an outside address is never handed to the app as a picture.
 */
export function parsePostImages(html: string | null | undefined, allowedPrefixes: readonly string[]): PostImage[] {
  if (!html) return [];
  const out: PostImage[] = [];
  const tags = html.match(/<img\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const src = /\ssrc="([^"]+)"/i.exec(tag)?.[1]?.replace(/&amp;/g, "&");
    if (!src || !allowedPrefixes.some((p) => p && src.startsWith(p))) continue;
    const width = Number(/\swidth="(\d+)"/i.exec(tag)?.[1]);
    const height = Number(/\sheight="(\d+)"/i.exec(tag)?.[1]);
    out.push({ url: src, width: width > 0 ? width : null, height: height > 0 ? height : null });
  }
  return out;
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " " };

/** The words of a stored body, with paragraphs kept as line breaks. */
export function postText(html: string | null | undefined): string {
  if (!html) return "";
  return html
    .replace(/<figure\b[\s\S]*?<\/figure>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|blockquote|pre)>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Discussions need a title; a post made in the app takes its first line. */
export function postTitle(text: string, imageCount: number): string {
  const first = text.trim().split(/\n/)[0]?.trim() ?? "";
  if (first) return first.length > 80 ? `${first.slice(0, 77).trimEnd()}…` : first;
  return imageCount > 1 ? "Photos" : "Photo";
}

/**
 * A post's words for a moderator: the title, then the text. A post made in the
 * app takes its title from its first line (or is titled "Photo"), so there the
 * title is left out and nothing is said twice.
 */
export function postExcerpt(title: string, html: string | null | undefined, max = 500): string {
  const text = postText(html);
  const heading = title.trim();
  const stem = heading.endsWith("…") ? heading.slice(0, -1).trimEnd() : heading;
  const repeats = !heading || text.startsWith(stem) || (!text && (heading === "Photo" || heading === "Photos"));
  return (repeats ? text : `${heading}\n${text}`).slice(0, max);
}

/** A post with no course, batch, lesson or group is for everyone with an account. */
export function isForEveryone(d: { courseId?: string | null; batchId?: string | null; lessonId?: string | null; groupId?: string | null }): boolean {
  return !d.courseId && !d.batchId && !d.lessonId && !d.groupId;
}

/** Storage keys look like `community/2026/<uuid>-name.jpg`; this takes one back out of a public address. */
export function storageKeyFromUrl(url: string, publicBase: string): string | null {
  const m = new RegExp(`^${escapeRegExp(publicBase.replace(/\/+$/, ""))}/(.+)$`).exec(url);
  return m?.[1]?.split("?")[0] ?? null;
}

// ───────────── Reports ─────────────

export const REPORT_CATEGORIES = {
  spam: "Spam or scam",
  harassment: "Harassment or bullying",
  inappropriate: "Nudity, violence or other inappropriate content",
  safety: "Someone may be in danger",
  other: "Something else",
} as const;

export type ReportCategory = keyof typeof REPORT_CATEGORIES;
export type ReportKind = "post" | "reply" | "message" | "user";

export interface ReportDetails {
  v: 1;
  kind: ReportKind;
  category: ReportCategory;
  note: string;
  /** Whose content or account is reported. */
  userId: string | null;
  messageId?: string;
  conversationId?: string;
  /** What the reporter was looking at, kept so a later edit or delete can't hide it. */
  excerpt?: string;
  mediaId?: string | null;
}

export function encodeReport(details: Omit<ReportDetails, "v">): string {
  return JSON.stringify({ v: 1, ...details });
}

/** Reports filed on the website are plain sentences; those return null. */
export function decodeReport(reason: string | null | undefined): ReportDetails | null {
  if (!reason || !reason.startsWith('{"v":1')) return null;
  try {
    const d = JSON.parse(reason) as Partial<ReportDetails>;
    if (d.v !== 1 || !d.kind || !["post", "reply", "message", "user"].includes(d.kind)) return null;
    return {
      v: 1,
      kind: d.kind,
      category: d.category && d.category in REPORT_CATEGORIES ? d.category : "other",
      note: typeof d.note === "string" ? d.note : "",
      userId: typeof d.userId === "string" ? d.userId : null,
      messageId: typeof d.messageId === "string" ? d.messageId : undefined,
      conversationId: typeof d.conversationId === "string" ? d.conversationId : undefined,
      excerpt: typeof d.excerpt === "string" ? d.excerpt : undefined,
      mediaId: typeof d.mediaId === "string" ? d.mediaId : null,
    };
  } catch {
    return null;
  }
}

/** One line for lists and notifications: "Photo" stands in for a picture with no words. */
export function messagePreview(body: string | null | undefined, hasImage: boolean): string {
  const text = (body ?? "").replace(/\s+/g, " ").trim();
  if (text) return text.length > 140 ? `${text.slice(0, 137)}…` : text;
  return hasImage ? "Photo" : "";
}
