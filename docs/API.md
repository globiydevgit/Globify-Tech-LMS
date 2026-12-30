# Globify Tech — API

Two entry points share the same service layer:

1. **Server Actions** (`src/server/actions/*`) — used by the web app. Input validated with Zod, authorized with `requirePermission`, audited.
2. **REST API** (`/api/v1/*`) — used by mobile apps and integrations. Same services, JSON envelopes, bearer tokens.

## Envelope

```json
{ "data": { }, "meta": { "nextCursor": "…" } }
{ "error": { "code": "FORBIDDEN", "message": "You do not have permission to publish courses." } }
```

Error codes: `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `VALIDATION`, `RATE_LIMITED`, `CONFLICT`, `INTERNAL`.

## Authentication

- Web: session cookie (Auth.js).
- Mobile: `POST /api/v1/auth/token` with email + password returns a session JWT; send as `Authorization: Bearer <token>`. Refresh via `POST /api/v1/auth/refresh`. Tokens are invalidated by bumping `sessionVersion` (sign-out everywhere).
- Mobile, Google/Facebook (`src/server/auth/app-sign-in.ts`): the app opens `GET /api/app-sign-in/start?provider=google&challenge=<base64url SHA-256 of its secret verifier>&ref=<referral?>` in a browser. That route ends any website session in the browser, keeps the challenge in a 10-minute cookie and hands over to Auth.js. `GET /api/app-sign-in/complete` then redirects to `globifytech://sign-in?code=…` (one use, 2 minutes, bound to the challenge) or `?error=…`; the sign-in page forwards failures there while the cookie is set. `/complete` issues at most 10 codes per person in 10 minutes, then returns `error=RateLimited`, and deletes that person's expired codes as it issues a new one. The app trades code + verifier at `POST /api/v1/auth/app-sign-in` for the same response as `/auth/token`. The OAuth clients keep the website's own callback.

## Pagination

Cursor-based: `?cursor=<id>&limit=20`. Responses include `meta.nextCursor`.

## Resources (v1)

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/api/v1/me` | authenticated | profile, roles, permissions |
| GET | `/api/v1/courses` | public | published only; filters `category, level, mode, q`; cards from `src/server/api/course-card.ts`, with `poster` |
| GET | `/api/v1/courses/:slug` | public | full curriculum outline, preview lessons, `poster` |
| GET | `/api/v1/programs` | public | published programs with their courses' posters; only courses that are published and not deleted are listed |
| GET | `/api/v1/programs/:slug` | public | one program with its course cards in order; 404 when unpublished |
| GET | `/api/v1/about` | public | the CMS page `about` (HERO, TEXT, STATS, FEATURES, TIMELINE, INSTRUCTOR_GRID, FAQ, CTA sections in order), else `src/config/about.ts`; plus `contact` and `social` |
| GET | `/api/v1/auth/providers` | public | configured OAuth providers `[{ id, name }]` for "Continue with …" buttons |
| POST | `/api/v1/auth/app-sign-in` | public (10/min per IP) | `{ code, verifier }` from the mobile Google/Facebook flow (see Authentication) |
| GET | `/api/v1/offers/app-signup` | public (session optional) | the app sign-up offer, or `null` while none runs: `{ headline, details, endsOn, course, batch, claimed, yourBatch }` (see below) |
| GET | `/api/v1/student/dashboard` | `student.self` | cockpit payload |
| GET | `/api/v1/student/courses` | `student.self` | enrollments with progress |
| GET | `/api/v1/student/courses/:id/lessons/:lessonId` | enrolled | lesson content + signed video URL |
| POST | `/api/v1/student/lessons/:lessonId/progress` | enrolled | `{ positionSeconds, completed }` |
| POST | `/api/v1/student/quizzes/:quizId/attempts` | enrolled | start attempt |
| PUT | `/api/v1/student/quiz-attempts/:id` | owner | submit answers |
| POST | `/api/v1/student/assignments/:id/submissions` | enrolled | create submission |
| GET | `/api/v1/student/certificates` | owner | |
| GET | `/api/v1/student/notifications` | owner | |
| GET | `/api/v1/student/live-classes` | `student.self` | own batches' classes; `hasLink` instead of the meeting link; `recordings[]` |
| POST | `/api/v1/student/live-classes` | `student.self` | `{ liveClassId }`: marks present and returns the link, only from 15 min before the start until the end |
| POST | `/api/v1/ai/tutor` | enrolled | streaming chat, context = lesson |
| GET | `/api/v1/instructor/batches` | `batches.read` (own) | |
| POST | `/api/v1/instructor/attendance` | `attendance.mark` (own batch) | bulk mark |
| GET | `/api/v1/instructor/submissions` | `submissions.read` (own) | |
| POST | `/api/v1/instructor/submissions/:id/grade` | `submissions.grade` | rubric scores |
| POST | `/api/v1/leads` | public (rate-limited) | website lead capture |
| GET | `/api/v1/applications` | authenticated | own applications |
| POST | `/api/v1/applications` | public (rate-limited, 5/hour per user or IP) | submit application; attached to the account when signed in |
| GET | `/api/v1/verify/:code` | public | certificate verification |
| POST | `/api/v1/uploads/presign` | authenticated | returns presigned PUT URL; `folder` decides where the file goes: `community` (post pictures, public), `messages` and `student-content` (private, opened only through signed links) |
| POST | `/api/v1/uploads/complete` | owner | `{ mediaId, width?, height? }` after the PUT; a picture can be attached to a post or message only once this is done |
| GET | `/api/v1/community/me` | authenticated | what the app's Community tab needs first: `{ messagesEnabled, postsEnabled, rulesVersion, rules[], accepted, unread, limits, reportCategories[] }` |
| POST | `/api/v1/community/me` | authenticated | `{ action: "accept-rules", version }`; counts only for the current `rulesVersion`; returns the same state |
| GET | `/api/v1/community/discussions` | authenticated | the feed: posts for everyone plus the caller's course, batch and group discussions; `scope=everyone\|courses`, `courseId`, `authorId`, `q`, `sort=new`, `page`, `pageSize` (max 50); `meta: { page, pageSize, total }` |
| POST | `/api/v1/community/discussions` | authenticated (20/hour) | `{ text?, mediaIds?[≤4], courseId?, lessonId?, isQuestion? }`, or the older `{ title, body }`; returns `{ id }` |
| GET | `/api/v1/community/discussions/:id` | can see it | the post with `replies[]`; 404 when the caller is not in its course, batch or private group |
| POST | `/api/v1/community/discussions/:id` | can see it | `action`: `reply` `{ body, parentId? }` (60/hour), `react` `{ emoji, replyId? }` (toggle, 300/hour), `report` `{ category, note?, replyId? }` (20/hour), `delete` `{ replyId? }` (own post or reply) |
| GET | `/api/v1/community/people` | authenticated (90/min) | `?q=` (2+ letters) searches active accounts by name; without it, the caller's instructors and batchmates; `?filter=blocked` lists who they blocked. `[{ id, name, avatar, badge }]`, never contact details |
| GET | `/api/v1/community/people/:id` | authenticated | `{ id, name, avatar, badge, isSelf, isStaff, blocked, conversationId }` |
| POST | `/api/v1/community/people/:id` | authenticated | `action`: `block`, `unblock` (60/hour, return the person), `report` `{ category, note? }` (20/hour) |
| GET | `/api/v1/messages` | authenticated | the caller's chats that have a message, newest first: `[{ id, title, isGroup, other, people[], blocked, canSend, unread, last: { text, mine, createdAt }, lastMessageAt }]`; `meta.unread` is the total |
| POST | `/api/v1/messages` | authenticated (60/hour) | `{ userId }`: the chat with that person, made empty if there is none; returns `{ id }` and sends nothing |
| GET | `/api/v1/messages/:id` | participant | `{ conversation, messages[], hasMore }`, 40 messages oldest first; `?before=<createdAt of the oldest one held>` loads the page before; the latest page marks the chat read |
| POST | `/api/v1/messages/:id` | participant | send `{ text?, mediaId? }` (40/min, 1500/day), returns the message; `{ action: "report", messageId, category, note? }`; `{ action: "delete", messageId }` (own message) |
| GET | `/api/v1/search?q=` | authenticated | scoped global search |
| GET | `/api/health` | public | liveness |

### App sign-up offer

Whoever creates their account in the mobile app while the offer runs gets one course free (`src/server/services/app-signup-offer.ts`).

- Set up in Admin → Settings → App sign-up offer: `offers.appSignupEnabled`, `offers.appSignupCourseSlug`, `offers.appSignupHeadline`, `offers.appSignupDetails`, `offers.appSignupEndsOn` (a Pakistan date, YYYY-MM-DD; a date that can't be read keeps the offer off). The page says whether it is running and why not.
- `POST /api/v1/auth/register` enrols every new student. `POST /api/v1/auth/app-sign-in` (Google/Facebook) does so only when the account is at most 30 minutes old. The website's own sign-up does not.
- The enrolment has no invoice, goes into the course's first OPEN or PLANNED batch with room (else no batch), happens once per student, pays no referral reward and is audited as `offer.app_signup`. A failure is logged and never fails the sign-up.
- `GET /api/v1/offers/app-signup`: `batch` is the one a new sign-up joins, with `seatsLeft`. With a session, `claimed` says the offer gave this student the course (read from the audit entry; someone who paid for the same course is not "claimed") and `yourBatch` is the batch they were put in.

### Community: posts with pictures, private messages, blocks and reports

For the mobile app's Community tab (`src/server/services/social.ts`, helpers in `src/lib/social.ts`). It needed no schema change: everything sits on the tables the website already had.

- **Posts.** A post is a `Discussion`. With no course, batch, lesson or group it is for everyone with an account; with `courseId` it is that course's discussion and only enrolled students and the team see it. The app sends plain `text`; the server escapes it and adds each picture as a `<figure><img>` built from the author's own finished uploads in the `community` folder (JPEG, PNG, WebP or GIF; no SVG). A post in the feed: `{ id, title, body, text, images: [{ url, width, height }], isQuestion, isResolved, isPinned, isLocked, createdAt, lastReplyAt, author: { id, name, avatar, badge }, course, batch, group, audience: "everyone" | "course" | "batch" | "group", replyCount, likeCount, liked, mine }`. `images` only ever lists files in our own storage. The detail adds `lesson` and `replies: [{ id, parentId, body, text, createdAt, author, isAccepted, isStaff, likeCount, liked, mine }]`. `_count`, `reactions`, `isAcceptedAnswer` are kept for app versions up to 1.0.13.
- **Private messages** use `Conversation` / `Message`. One chat per pair of people. A message: `{ id, text, createdAt, mine, sender, image: { id, url, width, height } | null, file }`. Its picture is uploaded to the `messages` folder first, is private, and `image.url` is a signed link (6 hours, the same address is reused for about 3). The recipient gets a push every time and one line in their notification list per chat until they read it; the link is `/student/messages/<id>`, `/instructor/messages/<id>` or `/admin/messages/<id>` according to who they are.
- **Community rules.** `rules` and `rulesVersion` come from `/community/me`. Accepting them is required by the server before a message or a post with pictures (text-only posts still work for older app versions); the app asks before any post.
- **Blocking.** A blocked person's posts and replies leave the blocker's feed, their chat leaves the blocker's list, and neither can message the other, on the website's Messages page as well. The blocked person is not told. The institute's own accounts (`badge` "Instructor" or "Team") cannot be blocked. Blocks and the rules acceptance are audit entries (`community.block`, `community.unblock`, `community.rules.accepted`); the latest entry decides.
- **Reports** go to the `Report` table and to Admin → Engagement → Reports & safety (`/admin/moderation`, permission `community.moderate`), where a moderator can remove the content, put it back, suspend the account (also needs `students.update`; never the team's accounts), or close the report. `category` is one of `spam`, `harassment`, `inappropriate`, `safety`, `other`. One open report per person per post or reply; a post or reply that three different people report is hidden until a moderator decides. Reports about a message or a person keep their target as JSON in `reason`.
- **Switches** in Admin → Settings → Community: `community.postsEnabled` (posts for everyone; course discussions carry on, and people still see their own posts) and `community.messagesEnabled` (old chats stay readable, `canSend` is false).
- **Errors the app should expect:** 403 with a message when the rules are not accepted, a feature is switched off, or the other person blocked the caller; 409 when the caller blocked the other person; 404 for a post or chat the caller may not see (it never confirms that one exists); 422 for a picture that is not the caller's own finished upload in the right folder.

## Webhooks (inbound)

| Path | Provider | Verification |
|---|---|---|
| `/api/webhooks/stripe` | Stripe | signature header |
| `/api/webhooks/paypal` | PayPal | transmission signature |
| `/api/webhooks/jazzcash` | JazzCash | secure hash |
| `/api/webhooks/easypaisa` | Easypaisa | hash |
| `/api/webhooks/whatsapp` | Meta Cloud API | `X-Hub-Signature-256` + verify token |
| `/api/webhooks/zoom` | Zoom | secret token |

All webhooks are idempotent via `WebhookEvent(provider, providerEventId)`.

## Versioning

Breaking changes create `/api/v2`. `v1` is supported for 12 months after `v2` ships.
