"use client";

import { isPinterestTestPin, PINTEREST_TEST_MODE_MESSAGE } from "~/lib/pinterest-post";
import { humanizeError } from "~/lib/errors";

import { useState, useEffect } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { trpc } from "~/lib/trpc/client";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "~/components/ui/card";
import { Button } from "~/components/ui/button";
import { Badge } from "~/components/ui/badge";
import { Textarea } from "~/components/ui/textarea";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { DateTimePicker } from "~/components/ui/datetime-picker";
import { toLocalDateTimeInput, nowLocalDateTimeInput } from "~/lib/local-datetime";
import { Separator } from "~/components/ui/separator";
import { Skeleton } from "~/components/ui/skeleton";
import { useToast } from "~/hooks/use-toast";
import { firstCommentLine } from "~/lib/first-comment";
import { ConfirmDialog } from "~/components/ui/confirm-dialog";
import {
  targetDeleteState,
  canRequestDelete,
  postDeleteSummary,
  targetDeleteLine,
  deleteRequestToast,
  platformName,
} from "~/lib/platform-delete-view";
import {
  tiktokPublishingLabel,
  TIKTOK_PROCESSING_NOTICE,
  TIKTOK_ADD_IN_COMPOSE_TEXT,
  armableTikTokTargets,
  storedTikTokConsentLine,
  tiktokPostingAsLine,
  excludeTikTokChannels,
} from "~/lib/tiktok-post";

// Platform names whose casing first-letter capitalisation gets wrong.
const PLATFORM_LINK_NAMES: Record<string, string> = { TIKTOK: "TikTok", YOUTUBE: "YouTube", LINKEDIN: "LinkedIn" };
function platformLinkName(platform: string): string {
  return PLATFORM_LINK_NAMES[platform] ?? platform.charAt(0) + platform.slice(1).toLowerCase();
}
import { CommentThread } from "~/components/comments/comment-thread";
import {
  ArrowLeft,
  PenSquare,
  Clock,
  CheckCircle,
  XCircle,
  Loader2,
  AlertCircle,
  Save,
  Send,
  Trash2,
  ExternalLink,
  ImageIcon,
  Tag,
  CalendarIcon,
  RotateCcw,
  Ban,
  Plus,
  BarChart3,
} from "lucide-react";
import { format } from "date-fns";

const statusConfig: Record<
  string,
  { color: string; variant: "default" | "secondary" | "destructive" | "outline"; icon: any }
> = {
  DRAFT: { color: "bg-gray-100 text-gray-700", variant: "secondary", icon: PenSquare },
  SCHEDULED: { color: "bg-blue-100 text-blue-700", variant: "outline", icon: Clock },
  PUBLISHING: { color: "bg-yellow-100 text-yellow-700", variant: "outline", icon: Loader2 },
  PUBLISHED: { color: "bg-green-100 text-green-700", variant: "default", icon: CheckCircle },
  FAILED: { color: "bg-red-100 text-red-700", variant: "destructive", icon: XCircle },
  CANCELLED: { color: "bg-gray-100 text-gray-500", variant: "secondary", icon: AlertCircle },
};

export default function PostDetailPage() {
  const params = useParams();
  const router = useRouter();
  const { toast } = useToast();
  const postId = params.id as string;
  // Per-target SSE-driven progress: postTargetId → percent (0-100)
  const [liveProgress, setLiveProgress] = useState<Record<string, number>>({});

  const isPublishing = (post: any) =>
    post?.status === "PUBLISHING" || post?.targets?.some((t: any) => t.status === "PUBLISHING");

  // PR-5: a unique-captions post is parked as DRAFT while the caption-fanout
  // worker writes per-channel captions, then flipped to SCHEDULED.
  const isPendingCaptionFanout = (post: any) =>
    post?.status === "DRAFT" && (post?.metadata as any)?.captionFanout?.pendingSchedule === true;

  // Degraded terminal state: the fanout completed but caption generation was
  // unavailable for some/all channels — those targets keep a NULL override and
  // publish with the shared caption. Driven by metadata.captionFanout.degraded
  // (stamped by the worker) + the per-target null-override count.
  const isDegradedCaptionFanout = (post: any) =>
    (post?.metadata as any)?.captionFanout?.degraded === true &&
    (post?.metadata as any)?.captionFanout?.pendingSchedule !== true;
  const degradedTargetCount = (post: any) =>
    (post?.targets ?? []).filter((t: any) => t.contentOverride == null).length;

  // HELD (owner decision 2026-09-28): no unique caption could be generated for
  // ANY channel, so the worker kept the post as a draft instead of publishing the
  // shared caption everywhere. The user must choose; nothing publishes until then.
  const isHeldCaptionFanout = (post: any) =>
    post?.status === "DRAFT" && (post?.metadata as any)?.captionFanout?.held === true;

  const { data: post, isLoading, refetch } = trpc.post.getById.useQuery(
    { id: postId },
    // Poll every 2s while any target is PUBLISHING so status changes appear
    // quickly; every 5s while unique captions are being generated (PR-5).
    {
      refetchInterval: (query) => {
        const data = (query as any).state?.data;
        if (isPublishing(data)) return 2000;
        // Delete-from-platform requests run in the background (2026-11-05).
        if (data?.targets && postDeleteSummary(data.targets).inProgress > 0) return 3000;
        return isPendingCaptionFanout(data) ? 5000 : false;
      },
    }
  );

  // Subscribe to SSE progress events for each PUBLISHING target
  useEffect(() => {
    if (!post?.targets) return;
    const publishingTargets = post.targets.filter((t: any) => t.status === "PUBLISHING");
    if (publishingTargets.length === 0) return;

    const sources: EventSource[] = [];
    for (const target of publishingTargets) {
      const es = new EventSource(`/api/progress?id=${target.id}`);
      es.onmessage = (e) => {
        try {
          const { percent } = JSON.parse(e.data);
          if (typeof percent === "number") {
            setLiveProgress((prev) => ({ ...prev, [target.id]: percent }));
            // Once at 100, trigger a final refetch so status flips to PUBLISHED
            if (percent >= 100) refetch();
          }
        } catch {}
      };
      es.onerror = () => {
        // Drop this target's live value BEFORE closing: the render falls back
        // to the DB-polled target.uploadProgress (refetched every 2s), instead
        // of a stale SSE percent shadowing it forever — an SSE blip at 42% of
        // a 4GB upload used to freeze the bar at 42% for the remaining hour.
        setLiveProgress((prev) => {
          const next = { ...prev };
          delete next[target.id];
          return next;
        });
        es.close();
      };
      sources.push(es);
    }
    return () => sources.forEach((es) => es.close());
  }, [post?.targets?.map((t: any) => t.id + t.status).join(",")]); // eslint-disable-line react-hooks/exhaustive-deps

  const [content, setContent] = useState("");
  const [tags, setTags] = useState("");
  const [scheduledAt, setScheduledAt] = useState("");
  const [hasChanges, setHasChanges] = useState(false);

  // Sync local state when post data loads
  useEffect(() => {
    if (post) {
      setContent(post.content);
      setTags(post.tags.map((t: any) => t.tag).join(", "));
      // LOCAL clock face for the picker — a UTC slice showed IST users a time
      // 5½ hours early and every Save then moved the schedule to match it.
      setScheduledAt(toLocalDateTimeInput(post.scheduledAt));
      setHasChanges(false);
    }
  }, [post]);

  const isEditable = post?.status === "DRAFT" || post?.status === "SCHEDULED";

  // Channels not yet targeted by this post — offered as one-click "Add"
  // buttons on editable (draft/scheduled) posts, so a channel-less draft
  // saved from Content Studio can be given channels here.
  const { data: allChannels } = trpc.channel.list.useQuery(undefined, { enabled: isEditable });
  const [addingChannelId, setAddingChannelId] = useState<string | null>(null);
  const targetedChannelIds = new Set((post?.targets ?? []).map((t: any) => t.channelId));
  // A story post only accepts Instagram channels — the server enforces it, and
  // offering a Facebook "Add" button here would be a click that can only fail.
  const isStoryPost =
    !!(post?.metadata as { instagramStory?: unknown } | null)?.instagramStory ||
    ((post?.targets ?? []) as any[]).some((t: any) => t.format === "STORY");
  // A WordPress article (Compose → Article mode) only goes to WordPress sites —
  // the server refuses anything else, so don't offer a button that can only fail.
  const articleMeta = (post?.metadata as { wordpressArticle?: { title?: string; status?: string } } | null)?.wordpressArticle;
  const isArticlePost = typeof articleMeta?.title === "string";
  const addableCandidates = (allChannels ?? []).filter(
    (c: any) =>
      !targetedChannelIds.has(c.id) &&
      (!isStoryPost || c.platform === "INSTAGRAM" || c.platform === "FACEBOOK") &&
      (!isArticlePost || c.platform === "WORDPRESS")
  );
  // No TikTok "Add": a TikTok target needs its TikTok settings (privacy,
  // interactions, disclosure), which only Compose can choose — added here it
  // fails on a scheduled post and can never be armed on a draft.
  const addableChannels = excludeTikTokChannels(addableCandidates);
  const tiktokNotAddableHere = addableCandidates.length > addableChannels.length;

  // TikTok's Content Sharing Guidelines: the creator's nickname and the consent
  // line on the screen where the user posts. This page posts EXISTING TikTok
  // targets (Publish now / Retry / Schedule) with the settings chosen in
  // Compose and stored on the post — so the line follows those settings.
  const armableTikTok = armableTikTokTargets((post?.targets ?? []) as any[]);
  const armableTikTokTargetIds = new Set(armableTikTok.map((t: any) => t.id as string));
  const armableTikTokChannelIds = Array.from(new Set(armableTikTok.map((t: any) => t.channelId as string)));
  const tiktokCreatorQueries = trpc.useQueries((t) =>
    armableTikTokChannelIds.map((channelId) =>
      t.tiktok.creatorInfo({ channelId }, { staleTime: 60_000, retry: false })
    )
  );
  // The nickname is omitted when creator_info could not be read.
  const tiktokNicknameByChannel: Record<string, string | null> = {};
  armableTikTokChannelIds.forEach((channelId, i) => {
    tiktokNicknameByChannel[channelId] = tiktokCreatorQueries[i]?.data?.creator?.nickname ?? null;
  });
  const tiktokPostingLines = Array.from(
    new Set(armableTikTokChannelIds.map((channelId) => tiktokPostingAsLine(tiktokNicknameByChannel[channelId])))
  );
  const tiktokPostConsent = storedTikTokConsentLine(
    armableTikTok.map((t: any) => ({ postMetadata: post?.metadata, channelId: t.channelId as string }))
  );

  const handleAddChannel = (channelId: string) => {
    setAddingChannelId(channelId);
    updatePost.mutate(
      { id: postId, channelIds: [...targetedChannelIds, channelId] as string[] },
      { onSettled: () => setAddingChannelId(null) }
    );
  };

  const updatePost = trpc.post.update.useMutation({
    onSuccess: () => {
      toast({ title: "Post updated", description: "Your changes have been saved." });
      setHasChanges(false);
      refetch();
    },
    onError: (err) => {
      toast({ title: "Update failed", description: humanizeError(err), variant: "destructive" });
    },
  });

  const deletePost = trpc.post.delete.useMutation({
    onSuccess: () => {
      toast({ title: "Post deleted", description: "The post has been removed." });
      router.push("/dashboard/posts");
    },
    onError: (err) => {
      toast({ title: "Delete failed", description: humanizeError(err), variant: "destructive" });
    },
  });

  const publishNow = trpc.post.publishNow.useMutation({
    onSuccess: () => {
      toast({ title: "Publishing started", description: "Publishing to selected channels." });
      refetch();
    },
    onError: (err) => {
      toast({ title: "Publish failed", description: humanizeError(err), variant: "destructive" });
    },
  });

  const retryUniqueCaptions = trpc.post.retryUniqueCaptions.useMutation({
    onSuccess: () => {
      toast({
        title: "Retrying unique captions",
        description: "The post will be scheduled automatically once they're written.",
      });
      refetch();
    },
    onError: (err) =>
      toast({ title: "Couldn't retry captions", description: humanizeError(err), variant: "destructive" }),
  });

  const releaseWithSharedCaption = trpc.post.releaseWithSharedCaption.useMutation({
    onSuccess: (res) => {
      toast({
        title: res.scheduled ? "Scheduled with your shared caption" : "Shared caption chosen",
        description: res.waitingForVideo
          ? "It will be scheduled as soon as the text on your video has been applied."
          : res.scheduled
            ? "Every channel will use the main caption. If the scheduled time has passed, it publishes within a minute."
            : "Refresh the page to see its current state.",
      });
      refetch();
    },
    onError: (err) =>
      toast({ title: "Couldn't schedule the post", description: humanizeError(err), variant: "destructive" }),
  });

  const [retryingTargetId, setRetryingTargetId] = useState<string | null>(null);

  // ── Ambiguous publish outcome ("we don't know if it went live") ─────────────
  // A target parked with ambiguousAt must NOT offer a plain Retry: the platform
  // may already hold the post. The only way forward is a human confirming it did
  // not publish, which is what this mutation records.
  const [clearingTargetId, setClearingTargetId] = useState<string | null>(null);
  const clearAmbiguity = trpc.post.clearPublishAmbiguity.useMutation({
    onSuccess: () => {
      toast({
        title: "Retry unlocked",
        description: "You can publish to this channel again.",
      });
      refetch();
    },
    onError: (err) =>
      toast({ title: "Couldn't unlock retry", description: humanizeError(err), variant: "destructive" }),
    onSettled: () => setClearingTargetId(null),
  });

  const handleClearAmbiguity = (targetId: string) => {
    if (
      !confirm(
        "Only do this if you have checked the account and the post is NOT there.\n\n" +
          "If it did publish, retrying will post a second copy."
      )
    ) {
      return;
    }
    setClearingTargetId(targetId);
    clearAmbiguity.mutate({ id: postId, targetIds: [targetId] });
  };

  // ── PR-5: per-channel caption override (unique captions review surface) ────
  const [editingCaptionTargetId, setEditingCaptionTargetId] = useState<string | null>(null);
  const [captionDraft, setCaptionDraft] = useState("");
  const updateTargetContent = trpc.post.updateTargetContent.useMutation({
    onSuccess: (res: any) => {
      toast(
        res?.contentOverride
          ? { title: "Caption updated", description: "This channel will publish with its own caption." }
          : { title: "Caption reset", description: "This channel will use the shared post caption." }
      );
      setEditingCaptionTargetId(null);
      refetch();
    },
    onError: (err) => {
      toast({ title: "Couldn't update caption", description: humanizeError(err), variant: "destructive" });
    },
  });

  // ── Comments (IG 2026-09-19, FB 2026-09-23) ─────────────────────────────────
  // One expanded target at a time (accordion). The thread itself — live load,
  // pagination, reply-as-the-Page — is the shared CommentThread component, the
  // same one the /dashboard/comments inbox renders.
  const [expandedCommentsTargetId, setExpandedCommentsTargetId] = useState<string | null>(null);

  // ── Submit for review (APPR-1) ──────────────────────────────────────────────
  const [reviewerOpen, setReviewerOpen] = useState(false);
  const [reviewerIds, setReviewerIds] = useState<string[]>([]);
  const { data: teamMembers } = trpc.team.members.useQuery(undefined, {
    enabled: post?.status === "DRAFT",
  });
  const submitForReview = trpc.approval.submit.useMutation({
    onSuccess: () => {
      toast({ title: "Sent for review", description: "Reviewers have been notified." });
      setReviewerOpen(false);
      setReviewerIds([]);
      refetch();
    },
    onError: (err) => toast({ title: "Couldn't submit", description: humanizeError(err), variant: "destructive" }),
  });
  // ────────────────────────────────────────────────────────────────────────────

  const handleRetryTarget = (targetId: string) => {
    setRetryingTargetId(targetId);
    publishNow.mutate(
      { id: postId, targetIds: [targetId] },
      { onSettled: () => setRetryingTargetId(null) }
    );
  };

  const handleSave = () => {
    const parsedTags = tags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    updatePost.mutate({
      id: postId,
      content,
      tags: parsedTags,
      scheduledAt: scheduledAt ? new Date(scheduledAt).toISOString() : null,
    });
  };

  // Delete the LIVE post from Facebook / Instagram (2026-11-05).
  const [pendingPlatformDelete, setPendingPlatformDelete] = useState<
    { targetIds?: string[]; label: string; count: number } | null
  >(null);
  const deleteFromPlatforms = trpc.post.deleteFromPlatforms.useMutation({
    onSuccess: (summary) => {
      toast(deleteRequestToast(summary));
      setPendingPlatformDelete(null);
      refetch();
    },
    onError: (err) => {
      toast({ title: "Couldn't start the delete", description: humanizeError(err), variant: "destructive" });
    },
  });

  const handleDelete = () => {
    if (confirm("Are you sure you want to delete this post? This action cannot be undone.")) {
      deletePost.mutate({ id: postId });
    }
  };

  const handlePublishAll = () => {
    // Ambiguous targets are excluded: the server refuses them anyway, and a
    // "Publish to N channels?" count that included them would be a lie.
    const retryable =
      post?.targets.filter(
        (t: any) => t.status === "FAILED" || t.status === "DRAFT" || t.status === "SCHEDULED"
      ) ?? [];
    const eligible = retryable.filter((t: any) => !t.ambiguousAt);
    const parked = retryable.length - eligible.length;

    if (eligible.length === 0) {
      // ⚠️ Do NOT return silently. The 2026-08-13 shape was ONE transient error
      // hitting every target of a 36-channel post, so "all targets parked" is the
      // normal case here — and a dead button would leave the user with no idea
      // why, which is exactly the confusion that got Retry clicked repeatedly.
      toast({
        title: parked > 0 ? "Nothing safe to publish yet" : "No eligible channels",
        description:
          parked > 0
            ? `${parked} channel${parked !== 1 ? "s" : ""} may already have this post published — the platform never confirmed. Check the account, then use "It didn't publish" on that channel to allow a retry.`
            : "Every channel is already published or has nothing to send.",
      });
      return;
    }
    const msg = `Publish to ${eligible.length} channel${eligible.length !== 1 ? "s" : ""}?`;
    if (confirm(msg)) {
      publishNow.mutate({ id: postId, targetIds: eligible.map((t: any) => t.id) });
    }
  };

  const handleCancelSchedule = () => {
    updatePost.mutate({
      id: postId,
      scheduledAt: null,
    });
  };

  const handleContentChange = (value: string) => {
    setContent(value);
    setHasChanges(true);
  };

  const handleTagsChange = (value: string) => {
    setTags(value);
    setHasChanges(true);
  };

  const handleScheduleChange = (value: string) => {
    setScheduledAt(value);
    setHasChanges(true);
  };

  // Loading state
  if (isLoading) {
    return (
      <div className="mx-auto max-w-3xl space-y-6">
        <div className="flex items-center gap-3">
          <Skeleton className="h-5 w-5" />
          <Skeleton className="h-5 w-24" />
        </div>
        <div className="flex items-center justify-between">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-6 w-20" />
        </div>
        <Skeleton className="h-64 rounded-xl" />
        <Skeleton className="h-40 rounded-xl" />
        <Skeleton className="h-24 rounded-xl" />
      </div>
    );
  }

  // Post not found
  if (!post) {
    return (
      <div className="mx-auto max-w-3xl">
        <Card>
          <CardContent className="flex flex-col items-center py-16">
            <AlertCircle className="h-12 w-12 text-muted-foreground/30" />
            <h3 className="mt-4 text-lg font-medium">Post not found</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              This post may have been deleted or you don&apos;t have access to it.
            </p>
            <Button asChild className="mt-4" variant="outline">
              <Link href="/dashboard/posts">
                <ArrowLeft className="mr-2 h-4 w-4" />
                Back to Posts
              </Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const config = statusConfig[post.status] ?? statusConfig.DRAFT!;
  const StatusIcon = config!.icon;

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      {/* Header */}
      <div>
        <Link
          href="/dashboard/posts"
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Posts
        </Link>
      </div>

      <div className="flex items-start justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight">Post Details</h1>
            <Badge variant={config.variant} className="gap-1">
              <StatusIcon className={`h-3 w-3 ${post.status === "PUBLISHING" ? "animate-spin" : ""}`} />
              {post.status.charAt(0) + post.status.slice(1).toLowerCase()}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            Created {format(new Date(post.createdAt), "MMM d, yyyy 'at' h:mm a")}
            {post.publishedAt && (
              <> &middot; Published {format(new Date(post.publishedAt), "MMM d, yyyy 'at' h:mm a")}</>
            )}
          </p>
        </div>
        {post.aiGenerated && (
          <Badge variant="outline" className="gap-1 text-gold border-[hsl(var(--accent-border))] bg-tile">
            AI Generated
          </Badge>
        )}
      </div>

      {/* Content Editor */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle>Content</CardTitle>
          {!isEditable && (
            <CardDescription>
              This post is {post.status.toLowerCase()} and cannot be edited.
            </CardDescription>
          )}
        </CardHeader>
        <CardContent className="space-y-3">
          {isEditable ? (
            <>
              <Textarea
                value={content}
                onChange={(e) => handleContentChange(e.target.value)}
                className="min-h-[200px] resize-none"
                placeholder="Post content..."
              />
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{content.length} characters</span>
                {hasChanges && (
                  <span className="text-amber-600 font-medium">Unsaved changes</span>
                )}
              </div>
            </>
          ) : (
            <div className="whitespace-pre-wrap rounded-lg bg-muted/50 p-4 text-sm leading-relaxed">
              {isArticlePost && (
                <div className="mb-3 border-b pb-2">
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                    WordPress article · {articleMeta?.status ?? "publish"} · body is Markdown
                  </span>
                  <h3 className="text-base font-bold leading-snug">{articleMeta?.title}</h3>
                </div>
              )}
              {/* A story's note is optional and Instagram never displays it, so an
                  empty one must read as "no note", not as a blank panel. */}
              {post.content || (
                <span className="italic text-muted-foreground">
                  {isStoryPost ? "No note — stories don't display a caption." : "No content"}
                </span>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Channel Targets */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle>Channels</CardTitle>
          <CardDescription>
            {post.targets.length} channel{post.targets.length !== 1 ? "s" : ""} targeted
          </CardDescription>
          {isPendingCaptionFanout(post) && (
            <div className="mt-2 flex items-center gap-2 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-800 dark:border-blue-900/40 dark:bg-blue-950/30 dark:text-blue-300">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Generating a unique caption for each channel — the post will be scheduled automatically when they&apos;re ready.
            </div>
          )}
          {isHeldCaptionFanout(post) && (
            <div className="mt-2 space-y-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2.5 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <div className="space-y-0.5">
                  <p className="font-medium">Not published — unique captions couldn&apos;t be generated.</p>
                  <p>
                    {(post.metadata as any)?.captionFanout?.reason === "every AI provider is out of credit"
                      ? "Every AI provider is out of credit. "
                      : "The AI caption service failed. "}
                    This post is saved as a draft. Retry the captions, or send it to all {post.targets.length} channel
                    {post.targets.length !== 1 ? "s" : ""} with your main caption.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap gap-2 pl-5">
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                  disabled={retryUniqueCaptions.isPending || releaseWithSharedCaption.isPending}
                  onClick={() => retryUniqueCaptions.mutate({ id: postId })}
                >
                  {retryUniqueCaptions.isPending && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
                  Retry unique captions
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 text-xs"
                  disabled={retryUniqueCaptions.isPending || releaseWithSharedCaption.isPending}
                  onClick={() => {
                    if (
                      confirm(
                        `Send the same main caption to all ${post.targets.length} channels?\n\n` +
                          "Posting identical text to many Pages at once can look like spam to the platform."
                      )
                    ) {
                      releaseWithSharedCaption.mutate({ id: postId });
                    }
                  }}
                >
                  {releaseWithSharedCaption.isPending && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
                  Use shared caption
                </Button>
              </div>
            </div>
          )}
          {isDegradedCaptionFanout(post) && degradedTargetCount(post) > 0 && (
            <div className="mt-2 flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/40 dark:bg-amber-950/30 dark:text-amber-300">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              Unique captions were unavailable for {degradedTargetCount(post)} channel
              {degradedTargetCount(post) !== 1 ? "s" : ""} — they use the shared caption.
            </div>
          )}
        </CardHeader>
        <CardContent>
          <div className="space-y-3">
            {post.targets.map((target: any) => {
              const targetConfig = statusConfig[target.status] ?? statusConfig.DRAFT!;
              const TargetStatusIcon = targetConfig!.icon;
              return (
                <div
                  key={target.id}
                  className="rounded-lg border p-3 space-y-2"
                >
                  {/* min-w-0 + truncate + shrink-0: long channel names must
                      truncate instead of pushing status/actions off a phone
                      viewport (360-414px). */}
                  <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted">
                      <TargetStatusIcon
                        className={`h-4 w-4 text-muted-foreground ${
                          target.status === "PUBLISHING" ? "animate-spin" : ""
                        }`}
                      />
                    </div>
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">{target.channel.name}</p>
                      <div className="flex items-center gap-2">
                        <Badge variant="outline" className="text-[10px]">
                          {target.channel.platform}
                        </Badge>
                        {/* A story is a different product from a feed post and
                            disappears after 24 hours — say so wherever the post
                            is reviewed, not just where it was composed. */}
                        {target.format === "STORY" && (
                          <Badge variant="secondary" className="text-[10px]">
                            Story
                          </Badge>
                        )}
                        {target.channel.username && (
                          <span className="truncate text-xs text-muted-foreground">
                            @{target.channel.username}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Badge
                      variant={target.ambiguousAt ? "outline" : targetConfig.variant}
                      className={
                        target.ambiguousAt
                          ? "border-amber-500 text-amber-600 dark:text-amber-400 text-xs"
                          : "text-xs"
                      }
                    >
                      {target.ambiguousAt
                        ? "Needs check"
                        : target.platformDeletedAt
                          ? "Deleted from platform"
                          : target.status.charAt(0) + target.status.slice(1).toLowerCase()}
                    </Badge>
                    {target.status === "PUBLISHED" && isPinterestTestPin(target) && (
                      <Badge
                        variant="outline"
                        title={PINTEREST_TEST_MODE_MESSAGE}
                        className="border-amber-500 text-xs text-amber-600 dark:text-amber-400"
                      >
                        Test only, not public
                      </Badge>
                    )}
                    {target.ambiguousAt && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 px-2 text-xs"
                        onClick={() => handleClearAmbiguity(target.id)}
                        disabled={clearingTargetId === target.id}
                        title="Only if you have confirmed the post is not on the account"
                      >
                        {clearingTargetId === target.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <RotateCcw className="h-3 w-3" />
                        )}
                        <span className="ml-1">It didn&apos;t publish</span>
                      </Button>
                    )}
                    {!target.ambiguousAt &&
                      (target.status === "FAILED" || target.status === "DRAFT" || target.status === "SCHEDULED") && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 px-2 text-xs"
                        onClick={() => handleRetryTarget(target.id)}
                        disabled={retryingTargetId === target.id}
                      >
                        {retryingTargetId === target.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : target.status === "FAILED" ? (
                          <RotateCcw className="h-3 w-3" />
                        ) : (
                          <Send className="h-3 w-3" />
                        )}
                        <span className="ml-1">{target.status === "FAILED" ? "Retry" : "Publish"}</span>
                      </Button>
                    )}
                    {target.publishedUrl && !target.platformDeletedAt && (
                      <a
                        href={target.publishedUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                      >
                        View
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                  </div>
                  {(() => {
                    const del = targetDeleteState(target);
                    const line = targetDeleteLine(del, target.channel.platform);
                    if (!line && !canRequestDelete(del)) return null;
                    return (
                      <div className="flex flex-wrap items-center gap-2" data-testid="platform-delete-row">
                        {line && (
                          <p
                            className={
                              line.tone === "ok"
                                ? "text-xs text-emerald-600 dark:text-emerald-400"
                                : line.tone === "warn"
                                  ? "text-xs text-amber-700 dark:text-amber-400"
                                  : line.tone === "error"
                                    ? "text-xs text-red-600"
                                    : "flex items-center gap-1 text-xs text-muted-foreground"
                            }
                          >
                            {del.kind === "in_progress" && <Loader2 className="mr-1 inline h-3 w-3 animate-spin" />}
                            {line.text}
                          </p>
                        )}
                        {canRequestDelete(del) && (
                          <button
                            type="button"
                            className="text-left text-xs text-muted-foreground hover:text-destructive hover:underline"
                            onClick={() =>
                              setPendingPlatformDelete({
                                targetIds: [target.id],
                                label: `${platformName(target.channel.platform)} (${target.channel.name})`,
                                count: 1,
                              })
                            }
                          >
                            {del.kind === "eligible" ? "Delete from" : "Try deleting from"} {platformName(target.channel.platform)}
                          </button>
                        )}
                      </div>
                    );
                  })()}
                  {/* TikTok guideline: nickname + consent next to this row's
                      Publish/Retry, from the settings stored on the post. */}
                  {armableTikTokTargetIds.has(target.id) && (
                    <p className="text-[11px] text-muted-foreground" data-testid="post-tiktok-target-consent">
                      {tiktokPostingAsLine(tiktokNicknameByChannel[target.channelId])}
                      {" · "}
                      {storedTikTokConsentLine([{ postMetadata: post.metadata, channelId: target.channelId }])}
                    </p>
                  )}
                  {/* Per-channel super text (2026-10-02): this channel publishes its
                      own burned video with the line AI wrote for it. */}
                  {(() => {
                    const own = Object.values((target.metadata?.superTextMedia ?? {}) as Record<string, { text?: unknown }>)
                      .map((e) => (typeof e?.text === "string" ? e.text : ""))
                      .filter(Boolean);
                    return own.length > 0 ? (
                      <div className="rounded-md bg-muted/50 p-2">
                        <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                          Super text on this channel&apos;s video
                        </span>
                        <p className="mt-0.5 text-xs text-muted-foreground">{own.join(" · ")}</p>
                      </div>
                    ) : null;
                  })()}
                  {/* PR-5: per-channel caption (contentOverride wins over the shared content) */}
                  {editingCaptionTargetId === target.id ? (
                    <div className="space-y-2">
                      <Textarea
                        value={captionDraft}
                        onChange={(e) => setCaptionDraft(e.target.value)}
                        rows={4}
                        placeholder="Write this channel's caption…"
                        className="text-sm"
                      />
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          size="sm"
                          className="h-7 px-2 text-xs"
                          onClick={() =>
                            updateTargetContent.mutate({ targetId: target.id, contentOverride: captionDraft })
                          }
                          disabled={updateTargetContent.isPending}
                        >
                          {updateTargetContent.isPending && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
                          Save caption
                        </Button>
                        {target.contentOverride && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-xs"
                            onClick={() => updateTargetContent.mutate({ targetId: target.id, contentOverride: null })}
                            disabled={updateTargetContent.isPending}
                          >
                            Reset to shared caption
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-xs"
                          onClick={() => setEditingCaptionTargetId(null)}
                          disabled={updateTargetContent.isPending}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : target.contentOverride ? (
                    <div className="space-y-1 rounded-md bg-muted/50 p-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                          Unique caption
                        </span>
                        {target.status !== "PUBLISHED" && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-6 px-2 text-xs"
                            onClick={() => {
                              setCaptionDraft(target.contentOverride ?? "");
                              setEditingCaptionTargetId(target.id);
                            }}
                          >
                            Edit
                          </Button>
                        )}
                      </div>
                      <p className="whitespace-pre-wrap text-xs text-muted-foreground">{target.contentOverride}</p>
                    </div>
                  ) : target.status !== "PUBLISHED" ? (
                    <button
                      type="button"
                      className="text-left text-xs text-muted-foreground hover:text-primary hover:underline"
                      onClick={() => {
                        setCaptionDraft("");
                        setEditingCaptionTargetId(target.id);
                      }}
                    >
                      + Add a unique caption for this channel
                    </button>
                  ) : null}
                  {/* Comments (IG 2026-09-19, FB 2026-09-23). Facebook needs
                      pages_read_user_content (read) + pages_manage_engagement
                      (reply); Instagram needs instagram_manage_comments. App-role
                      accounts have them after a reconnect; external accounts once
                      Meta approves Advanced Access. */}
                  {(target.channel.platform === "INSTAGRAM" || target.channel.platform === "FACEBOOK") &&
                    target.status === "PUBLISHED" &&
                    target.publishedId &&
                    !target.platformDeletedAt &&
                    // A story has no comments edge and expires in 24h — offering
                    // the affordance there can only produce a confusing error.
                    target.format !== "STORY" && (
                    <div className="space-y-2">
                      {(() => {
                        const line = firstCommentLine(target.metadata);
                        if (!line) return null;
                        return (
                          <p
                            data-testid="first-comment-status"
                            className={
                              line.tone === "ok"
                                ? "text-xs text-muted-foreground"
                                : line.tone === "warn"
                                  ? "text-xs text-amber-700 dark:text-amber-400"
                                  : "text-xs text-red-600"
                            }
                          >
                            {line.text}
                          </p>
                        );
                      })()}
                      <div className="flex flex-wrap items-center gap-3">
                        <button
                          type="button"
                          className="text-left text-xs text-muted-foreground hover:text-primary hover:underline"
                          onClick={() =>
                            setExpandedCommentsTargetId((prev) => (prev === target.id ? null : target.id))
                          }
                        >
                          {expandedCommentsTargetId === target.id ? "Hide comments" : "Show comments"}
                        </button>
                        <Link
                          href={`/dashboard/comments?channel=${encodeURIComponent(target.channel.id)}&post=${encodeURIComponent(target.id)}`}
                          className="text-xs text-muted-foreground hover:text-primary hover:underline"
                        >
                          Open in Comments inbox
                        </Link>
                      </div>
                      {expandedCommentsTargetId === target.id && (
                        <CommentThread
                          targetId={target.id}
                          platform={target.channel.platform}
                          accountName={target.channel.name}
                          accountAvatar={target.channel.avatar}
                          publishedUrl={target.publishedUrl}
                          className="rounded-md border p-2"
                        />
                      )}
                    </div>
                  )}
                  {/* Upload progress bar — live via SSE; falls back to DB-polled value */}
                  {target.status === "PUBLISHING" && (() => {
                    const pct = liveProgress[target.id] ?? target.uploadProgress;
                    // TikTok pulls/receives the video, then processes it — which
                    // can take minutes after the transfer (TikTok's guideline asks
                    // us to say so).
                    const isTikTok = target.channel.platform === "TIKTOK";
                    if (pct != null) {
                      return (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-xs text-muted-foreground">
                            <span>{isTikTok ? tiktokPublishingLabel(pct) : "Uploading…"}</span>
                            <span>{pct}%</span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                            <div
                              className="h-full rounded-full bg-primary transition-all duration-300"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          {isTikTok && pct >= 100 ? (
                            <p className="text-[11px] text-muted-foreground">{TIKTOK_PROCESSING_NOTICE}</p>
                          ) : null}
                        </div>
                      );
                    }
                    return (
                      <div className="space-y-1">
                        <div className="text-xs text-muted-foreground">{isTikTok ? tiktokPublishingLabel(null) : "Publishing…"}</div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                          <div className="h-full w-full rounded-full bg-primary/40 animate-pulse" />
                        </div>
                        {isTikTok ? <p className="text-[11px] text-muted-foreground">{TIKTOK_PROCESSING_NOTICE}</p> : null}
                      </div>
                    );
                  })()}
                </div>
              );
            })}

            {/* Publish outcome UNKNOWN — deliberately NOT styled as a failure.
                The post may be live; the platform simply never confirmed. Telling
                the user "failed" here is what makes them click Retry and create a
                duplicate. */}
            {post.targets
              .filter((t: any) => t.ambiguousAt)
              .map((target: any) => (
                <div
                  key={`ambiguous-${target.id}`}
                  className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-800/60 dark:bg-amber-950/30"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-500" />
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-amber-800 dark:text-amber-300">
                      {target.channel.name} ({target.channel.platform}) — may already be published
                    </p>
                    <p className="mt-0.5 text-xs text-amber-700 dark:text-amber-400">
                      {target.ambiguousReason ??
                        "The platform did not confirm this post. Nothing was re-sent, so there is no duplicate."}
                    </p>
                    <p className="mt-1 text-xs text-amber-600 dark:text-amber-500">
                      Open the account and check. If the post is there, no action is needed. If it is
                      not, use &quot;It didn&apos;t publish&quot; above to allow a retry.
                    </p>
                  </div>
                </div>
              ))}

            {/* Show error messages for failed targets */}
            {post.targets
              .filter((t: any) => t.status === "FAILED" && t.errorMessage && !t.ambiguousAt)
              .map((target: any) => (
                <div
                  key={`error-${target.id}`}
                  className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3"
                >
                  <XCircle className="mt-0.5 h-4 w-4 flex-shrink-0 text-red-500" />
                  <div>
                    <p className="text-xs font-medium text-red-700">
                      {target.channel.name} ({target.channel.platform})
                    </p>
                    <p className="mt-0.5 text-xs text-red-600">{target.errorMessage}</p>
                    {target.retryCount > 0 && (
                      <p className="mt-1 text-xs text-red-400">
                        Retried {target.retryCount} time{target.retryCount !== 1 ? "s" : ""}
                      </p>
                    )}
                  </div>
                </div>
              ))}

            {/* Add channels — drafts/scheduled only. A channel-less draft (saved
                from Content Studio without selecting channels) gets its channels
                here before it can be published. */}
            {isEditable && addableChannels.length > 0 && (
              <div className="rounded-lg border border-dashed p-3 space-y-2">
                <p className="text-xs text-muted-foreground">
                  {post.targets.length === 0
                    ? "This draft has no channels yet — add at least one to publish it."
                    : "Add more channels:"}
                </p>
                <div className="flex flex-wrap gap-2">
                  {addableChannels.map((channel: any) => (
                    <Button
                      key={channel.id}
                      size="sm"
                      variant="outline"
                      className="h-7 gap-1 px-2 text-xs"
                      disabled={addingChannelId === channel.id || updatePost.isPending}
                      onClick={() => handleAddChannel(channel.id)}
                    >
                      {addingChannelId === channel.id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Plus className="h-3 w-3" />
                      )}
                      {channel.name}
                      <Badge variant="secondary" className="ml-1 text-[9px]">
                        {channel.platform}
                      </Badge>
                    </Button>
                  ))}
                </div>
              </div>
            )}
            {isEditable && tiktokNotAddableHere && (
              <p className="text-xs text-muted-foreground" data-testid="post-tiktok-add-hint">
                {TIKTOK_ADD_IN_COMPOSE_TEXT}
              </p>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Media Attachments */}
      {post.mediaAttachments.length > 0 && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2">
              <ImageIcon className="h-4 w-4" />
              Media
            </CardTitle>
            <CardDescription>
              {post.mediaAttachments.length} file{post.mediaAttachments.length !== 1 ? "s" : ""} attached
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid gap-3 sm:grid-cols-2">
              {post.mediaAttachments.map((attachment: any) => (
                <div
                  key={attachment.id}
                  className="flex items-center gap-3 rounded-lg border p-3"
                >
                  {attachment.media.fileType?.startsWith("video/") ? (
                    <video
                      src={`${attachment.media.url}#t=0.5`}
                      className="h-14 w-14 rounded-md object-cover bg-muted"
                      muted
                      preload="metadata"
                      playsInline
                    />
                  ) : attachment.media.url ? (
                    <img
                      src={attachment.media.url}
                      alt={attachment.media.fileName}
                      className="h-14 w-14 rounded-md object-cover"
                    />
                  ) : (
                    <div className="flex h-14 w-14 items-center justify-center rounded-md bg-muted">
                      <ImageIcon className="h-6 w-6 text-muted-foreground" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{attachment.media.fileName}</p>
                    <p className="text-xs text-muted-foreground">
                      {attachment.media.fileType}
                      {attachment.media.width && attachment.media.height && (
                        <> &middot; {attachment.media.width}x{attachment.media.height}</>
                      )}
                      {attachment.media.fileSize && (
                        <> &middot; {(Number(attachment.media.fileSize) / 1024).toFixed(0)} KB</>
                      )}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Tags */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2">
            <Tag className="h-4 w-4" />
            Tags
          </CardTitle>
        </CardHeader>
        <CardContent>
          {isEditable ? (
            <div className="space-y-2">
              <Input
                value={tags}
                onChange={(e) => handleTagsChange(e.target.value)}
                placeholder="Enter tags separated by commas (e.g. marketing, launch, product)"
              />
              <p className="text-xs text-muted-foreground">
                Separate tags with commas
              </p>
            </div>
          ) : post.tags.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {post.tags.map((t: any) => (
                <Badge key={t.id} variant="secondary">
                  {t.tag}
                </Badge>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">No tags</p>
          )}
        </CardContent>
      </Card>

      {/* Schedule */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2">
            <CalendarIcon className="h-4 w-4" />
            Schedule
          </CardTitle>
        </CardHeader>
        <CardContent>
          {isEditable ? (
            <div className="flex items-center gap-3">
              <div className="flex-1">
                <Label htmlFor="schedule-date" className="sr-only">
                  Schedule date
                </Label>
                <DateTimePicker
                  id="schedule-date"
                  value={scheduledAt}
                  onChange={handleScheduleChange}
                  min={nowLocalDateTimeInput()}
                />
              </div>
              {scheduledAt && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => handleScheduleChange("")}
                  className="text-muted-foreground"
                >
                  Clear
                </Button>
              )}
            </div>
          ) : post.scheduledAt ? (
            <p className="text-sm">
              {post.status === "PUBLISHED" ? "Was scheduled for " : "Scheduled for "}
              <span className="font-medium">
                {format(new Date(post.scheduledAt), "EEEE, MMMM d, yyyy 'at' h:mm a")}
              </span>
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">No schedule set</p>
          )}
        </CardContent>
      </Card>

      {/* Actions */}
      <Separator />
      {/* TikTok guideline: the creator's nickname and the consent line where
          the user posts — shown while Publish now / Retry / Schedule would
          send a TikTok target. */}
      {tiktokPostConsent && (
        <div className="space-y-0.5 text-xs text-muted-foreground sm:text-right" data-testid="post-tiktok-consent">
          {tiktokPostingLines.map((line) => (
            <p key={line}>{line}</p>
          ))}
          <p>{tiktokPostConsent}</p>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-8">
        <div>
          {/* Delete — available for DRAFT, SCHEDULED, FAILED, CANCELLED */}
          {post.status !== "PUBLISHED" && post.status !== "PUBLISHING" && (
            <Button
              variant="outline"
              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={handleDelete}
              disabled={deletePost.isPending}
            >
              {deletePost.isPending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Trash2 className="mr-2 h-4 w-4" />
              )}
              Delete
            </Button>
          )}
          {(() => {
            const sum = postDeleteSummary(post.targets);
            if (sum.requestable === 0) return null;
            return (
              <Button
                variant="outline"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() =>
                  setPendingPlatformDelete({ label: sum.platformsLabel, count: sum.requestable })
                }
                disabled={deleteFromPlatforms.isPending}
                data-testid="delete-from-platforms"
              >
                <Trash2 className="mr-2 h-4 w-4" />
                Delete from {sum.platformsLabel}
                {sum.requestable > 1 ? ` (${sum.requestable})` : ""}
              </Button>
            );
          })()}
          <ConfirmDialog
            open={pendingPlatformDelete !== null}
            onOpenChange={(open) => {
              if (!open) setPendingPlatformDelete(null);
            }}
            title={
              pendingPlatformDelete
                ? `Delete from ${pendingPlatformDelete.label}?`
                : "Delete from the platform?"
            }
            description={
              pendingPlatformDelete
                ? `This removes the live post${pendingPlatformDelete.count > 1 ? ` from ${pendingPlatformDelete.count} channels` : ""} on ${pendingPlatformDelete.label}, including its likes and comments. It can't be undone. The post and its history stay in PostAutomation.`
                : ""
            }
            confirmLabel="Delete from platform"
            isPending={deleteFromPlatforms.isPending}
            onConfirm={() => {
              if (!pendingPlatformDelete) return;
              deleteFromPlatforms.mutate({ postId, targetIds: pendingPlatformDelete.targetIds });
            }}
          />
        </div>

        {/* flex-wrap: at 360-414px the Save/Schedule/Publish cluster must wrap
            instead of overflowing the viewport. */}
        <div className="flex flex-wrap items-center gap-3">
          {/* Save — only for editable posts */}
          {isEditable && (
            <Button
              variant="outline"
              onClick={handleSave}
              disabled={updatePost.isPending || !hasChanges}
            >
              {updatePost.isPending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Save className="mr-2 h-4 w-4" />
              )}
              Save Changes
            </Button>
          )}

          {/* Cancel Schedule — only for SCHEDULED */}
          {post.status === "SCHEDULED" && (
            <Button
              variant="outline"
              onClick={handleCancelSchedule}
              disabled={updatePost.isPending}
            >
              <Ban className="mr-2 h-4 w-4" />
              Cancel Schedule
            </Button>
          )}

          {/* Publish Now — for DRAFT (immediate); Publish All — for SCHEDULED (re-queue immediately) */}
          {(post.status === "DRAFT" || post.status === "SCHEDULED") && (
            <Button
              onClick={handlePublishAll}
              disabled={publishNow.isPending || post.targets.length === 0}
              title={post.targets.length === 0 ? "Add at least one channel before publishing" : undefined}
            >
              {publishNow.isPending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Send className="mr-2 h-4 w-4" />
              )}
              {post.status === "DRAFT" ? "Publish Now" : "Publish All Channels"}
            </Button>
          )}

          {/* Submit for review — for DRAFT */}
          {post.status === "DRAFT" && (
            <Button variant="outline" onClick={() => setReviewerOpen((v) => !v)}>
              Submit for review
            </Button>
          )}

          {/* Retry All Failed — for FAILED */}
          {post.status === "FAILED" && (
            <Button onClick={handlePublishAll} disabled={publishNow.isPending}>
              {publishNow.isPending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <RotateCcw className="mr-2 h-4 w-4" />
              )}
              Retry All Failed
            </Button>
          )}

          {/* This post's own Insights report (2026-10-03): the Reports tab opened
              pre-filtered to this one fan-out, so its CSV covers only these
              channels — not every campaign in the window. Shown whenever at
              least one channel published (a partly-failed post still has rows). */}
          {post.targets.some((t: any) => t.status === "PUBLISHED") && (
            <Button variant="outline" asChild>
              <Link href={`/dashboard/analytics?tab=reports&post=${encodeURIComponent(post.id)}`}>
                <BarChart3 className="mr-2 h-4 w-4" />
                Report for this post
              </Link>
            </Button>
          )}

          {/* View on platform links — for PUBLISHED */}
          {post.status === "PUBLISHED" &&
            post.targets
              .filter((t: any) => t.publishedUrl)
              // A post deleted from the platform has no live page to open.
              .filter((t: any) => !t.platformDeletedAt)
              .map((target: any) => (
                <Button key={target.id} variant="outline" asChild>
                  <a href={target.publishedUrl!} target="_blank" rel="noopener noreferrer">
                    <ExternalLink className="mr-2 h-4 w-4" />
                    View on {platformLinkName(target.channel.platform)}
                  </a>
                </Button>
              ))}
        </div>
      </div>

      {/* Reviewer picker panel — shown when Submit for review is toggled on a DRAFT post */}
      {reviewerOpen && post.status === "DRAFT" && (
        <div className="mt-3 rounded-lg border p-3 space-y-2 pb-8">
          <Label>Choose reviewers</Label>
          <div className="flex flex-col gap-1">
            {(teamMembers ?? []).map((m: any) => {
              const uid = m.user.id as string;
              const checked = reviewerIds.includes(uid);
              return (
                <label key={uid} className="flex items-center gap-2 text-sm cursor-pointer">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() =>
                      setReviewerIds((ids) =>
                        checked ? ids.filter((x) => x !== uid) : [...ids, uid]
                      )
                    }
                  />
                  {m.user.name ?? m.user.email}
                </label>
              );
            })}
          </div>
          <Button
            size="sm"
            disabled={reviewerIds.length === 0 || submitForReview.isPending}
            onClick={() => submitForReview.mutate({ postId, reviewerIds })}
          >
            {submitForReview.isPending ? "Submitting…" : "Send for review"}
          </Button>
        </div>
      )}
    </div>
  );
}
