import type { Metadata } from "next";
import Link from "next/link";
import { ShieldCheck } from "lucide-react";
import { requirePermission } from "@/server/auth/session";
import { can, canAccessSurface } from "@/lib/rbac";
import { listReports, socialFlags } from "@/server/services/social";
import { PageHeader } from "@/components/layout/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Pagination } from "@/components/ui/pagination";
import { formatDateTime } from "@/lib/utils";
import { ReportActions } from "./report-actions";

export const metadata: Metadata = { title: "Reports & safety" };
export const dynamic = "force-dynamic";

const KIND_LABEL = { post: "Post", reply: "Reply", message: "Private message", user: "Person" } as const;

export default async function ModerationPage({ searchParams }: { searchParams: Promise<{ show?: string; page?: string }> }) {
  const [sp, user] = await Promise.all([searchParams, requirePermission("community.moderate")]);
  const showAll = sp.show === "all";
  const page = Number(sp.page ?? 1) || 1;
  const [{ items, total, open, pageSize }, flags] = await Promise.all([listReports({ status: showAll ? "ALL" : "OPEN", page }), socialFlags()]);
  const canSuspend = can(user, "students.update");
  // The discussion page belongs to the student area; most of the team would land on "no access".
  const canOpen = canAccessSurface(user, "student");
  const hrefFor = (p: number) => `/admin/moderation?${showAll ? "show=all&" : ""}page=${p}`;
  const off = [!flags.postsEnabled && "posts for everyone", !flags.messagesEnabled && "private messages"].filter(Boolean).join(" and ");
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Reports & safety"
        description="What people reported in the community: posts, replies, private messages and accounts. A post or reply that three different people report is hidden until you decide."
        actions={
          <>
            <Button asChild size="sm" variant={showAll ? "secondary" : "primary"}><Link href="/admin/moderation">Waiting ({open})</Link></Button>
            <Button asChild size="sm" variant={showAll ? "primary" : "secondary"}><Link href="/admin/moderation?show=all">All reports</Link></Button>
          </>
        }
      />
      {off ? <p className="surface p-3 text-sm text-fg-muted">Right now {off} {off.includes(" and ") ? "are" : "is"} switched off under Settings.</p> : null}
      {items.length ? (
        <ul className="flex flex-col gap-3">
          {items.map((r) => (
            <li key={r.id} className="surface flex flex-col gap-3 p-4">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{KIND_LABEL[r.kind]}</Badge>
                <Badge variant={r.category.startsWith("Someone may be") ? "danger" : "warning"}>{r.category}</Badge>
                {r.status === "OPEN" ? <Badge variant="info">Waiting</Badge> : <Badge variant={r.status === "RESOLVED" ? "success" : "default"}>{r.status === "RESOLVED" ? "Handled" : "Dismissed"}</Badge>}
                {r.hasContent && r.removed ? <Badge variant="danger">Hidden</Badge> : null}
                <span className="ms-auto text-caption text-fg-subtle">{formatDateTime(r.createdAt)}</span>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="text-sm">
                  <p className="text-caption text-fg-subtle">About</p>
                  {r.person ? (
                    <p>
                      <span className="font-medium">{r.person.name}</span>
                      {r.person.isStaff ? <Badge className="ms-2" variant="accent">Team</Badge> : null}
                      {r.person.status !== "ACTIVE" ? <Badge className="ms-2" variant="danger">{r.person.status === "SUSPENDED" ? "Suspended" : r.person.status}</Badge> : null}
                      <span className="block text-caption text-fg-subtle">{r.person.email}</span>
                    </p>
                  ) : (
                    <p className="text-fg-subtle">Unknown</p>
                  )}
                </div>
                <div className="text-sm">
                  <p className="text-caption text-fg-subtle">Reported by</p>
                  <p className="font-medium">{r.reporter.name}</p>
                  {r.note ? <p className="mt-1 whitespace-pre-wrap text-fg-muted">“{r.note}”</p> : null}
                </div>
              </div>
              {r.excerpt || r.images.length ? (
                <div className="rounded-lg border border-border bg-bg-subtle p-3">
                  {r.excerpt ? <p className="whitespace-pre-wrap break-words text-sm">{r.excerpt}</p> : null}
                  {r.images.length ? (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {r.images.map((src) => (
                        <a key={src} href={src} target="_blank" rel="noreferrer" className="block size-28 overflow-hidden rounded-lg border border-border">
                          {/* eslint-disable-next-line @next/next/no-img-element -- people's uploads, some behind a signed link */}
                          <img src={src} alt="Reported picture" className="size-full object-cover" loading="lazy" />
                        </a>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                {canOpen && r.link && !r.removed ? <Link href={r.link} className="text-sm text-accent hover:underline">Open the discussion</Link> : null}
                <div className="ms-auto">
                  <ReportActions reportId={r.id} open={r.status === "OPEN"} hasContent={r.hasContent} removed={r.removed} canSuspend={canSuspend && !!r.person && !r.person.isStaff && r.person.id !== user.id} personName={r.person?.name ?? null} suspended={r.person?.status === "SUSPENDED"} />
                </div>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState icon={<ShieldCheck />} title={showAll ? "No reports yet" : "Nothing is waiting"} description="When someone reports a post, a message or a person in the app, it shows up here." />
      )}
      <Pagination page={page} pageSize={pageSize} total={total} hrefFor={hrefFor} />
    </div>
  );
}
