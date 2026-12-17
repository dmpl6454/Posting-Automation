import { assertPlatformsAllowed } from "../lib/platform-gate";
import { z } from "zod";
import { TIKTOK_CHECKPOINT_KEY, TIKTOK_TITLE_MAX } from "@postautomation/social/src/utils/tiktok-posting";
import { TRPCError } from "@trpc/server";
import { createRouter, orgProcedure } from "../trpc";
import { insightsInvalidatingOrgProcedure } from "../lib/cached-procedure";
import { PUBLIC_CHANNEL_SELECT } from "../lib/public-channel";
import { requestPlatformDeletion } from "../lib/platform-delete-request";
import { postPublishQueue, captionFanoutQueue, superTextQueue, enqueueScheduledPublishJobs, buildPublishNowJobId, pendingPublishGates } from "@postautomation/queue";
import { superTextMapSchema } from "@postautomation/super-text";
import { planSuperText, superTextJobId, type SuperTextPlan } from "../lib/super-text";
import {
  storyInputSchema,
  normalizeStoryMentions,
  validateStoryPost,
  isStoryModeMetadata,
  sanitizeFormatByChannelId,
  formatForReplacedTarget,
} from "../lib/instagram-story";
import {
  articleInputSchema,
  validateArticlePost,
  isArticleModeMetadata,
  buildStoredArticle,
  channelSiteUrl,
  type StoredWordPressArticle,
} from "../lib/wordpress-article";
import { createAuditLog, AUDIT_ACTIONS } from "../lib/audit";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import crypto from "crypto";
import { enforcePlanLimit, checkUsageLimit } from "../middleware/plan-limit.middleware";
import { createRateLimitMiddleware } from "../middleware/rate-limit.middleware";
import { carouselRateLimiter } from "../middleware/rate-limit";
import { assertMediaOwned, assertMediaForPlatforms } from "./chat.router";
import {
  planCaptionFanout,
  captionFanoutJobId,
  captionFanoutRetryJobId,
  SHARED_CAPTION_CHOSEN_REASON,
} from "../lib/caption-fanout";
// By FILE, not the package root: the root builds every BullMQ queue at load time.
import { flipParkedPostIfReady } from "@postautomation/queue/src/publish-gates";
import {
  captionOverridesSchema,
  sanitizeCaptionOverrides,
  contentOverrideForReplacedTarget,
  everyChannelHasOwnCaption,
  everyTargetHasOwnCaption,
  MISSING_CAPTION_MESSAGE,
} from "../lib/caption-overrides";
import { campaignLabelSchema, normalizeCampaignLabel } from "../lib/campaign-label";
import { stripChannelRoutingKeys } from "../lib/client-post-metadata";
import {
  tiktokInputSchema,
  buildTikTokByChannel,
  mergeTikTokByChannel,
  storedTikTokByChannel,
  validateTikTokPost,
  hasTikTokChannel,
  findOverlongTikTokCaption,
  tiktokCaptionTooLongMessage,
} from "../lib/tiktok-post";
import { pinterestInputSchema, buildPinterestByChannel } from "../lib/pinterest-post";

/**
 * The state a KEPT target carries when post.update replaces a post's channels
 * (targets are deleted and recreated). Without it a TikTok publish checkpoint
 * (`metadata.tiktokPublish`) or a "Needs check" park (`ambiguousAt`) was lost on
 * the recreated row, and the next publish could post a duplicate. Keys are only
 * spread when set, so a target without them is written exactly as before; a NEW
 * channel carries nothing.
 */
export function carriedTargetState(
  channelId: string,
  existingTargets: Array<{
    channelId: string;
    metadata?: unknown;
    ambiguousAt?: Date | null;
    ambiguousReason?: string | null;
  }>
): { metadata?: any; ambiguousAt?: Date; ambiguousReason?: string } {
  const kept = existingTargets.find((t) => t.channelId === channelId);
  if (!kept) return {};
  return {
    ...(kept.metadata != null ? { metadata: kept.metadata as any } : {}),
    ...(kept.ambiguousAt ? { ambiguousAt: kept.ambiguousAt } : {}),
    ...(kept.ambiguousReason ? { ambiguousReason: kept.ambiguousReason } : {}),
  };
}

/** Instagram's comment ceiling (FIRST_COMMENT_TEXT_MAX in @postautomation/social). */
const FIRST_COMMENT_MAX = 2200;
/** FIRST_COMMENTS_MAX / FIRST_COMMENT_DELAY_MAX_MINUTES in @postautomation/social. */
const FIRST_COMMENTS_COUNT_MAX = 5;
const FIRST_COMMENT_DELAY_MAX = 1440;
import { gatesBlockingManualPublish } from "../lib/publish-gate-scope";
import { firstCommentMetadata } from "../lib/first-comments-input";

/**
 * PR-5: load a PostTarget with its parent post's org and require it to belong
 * to `organizationId` — IDOR guard for per-target caption edits (mirrors
 * assertChannelsOwned in chat.router.ts). Throws NOT_FOUND for missing AND
 * foreign targets alike (no cross-org existence leak); rejects edits to
 * already-PUBLISHED targets. Exported for tests.
 */
/** Load a post that the caption fan-out HELD; anything else is refused. */
async function loadHeldFanoutPost(ctx: { prisma: any; organizationId: string }, id: string) {
  const post = await ctx.prisma.post.findFirst({
    where: { id, organizationId: ctx.organizationId },
    select: { id: true, status: true, metadata: true },
  });
  if (!post) throw new TRPCError({ code: "NOT_FOUND" });
  const meta = (post.metadata ?? {}) as Record<string, any>;
  const fanout = (meta.captionFanout ?? {}) as Record<string, any>;
  if (post.status !== "DRAFT" || fanout.held !== true) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "This post isn't waiting on unique captions." });
  }
  return { post, meta, fanout };
}

/** Compare-and-set: write `next` only while the post is STILL held. */
async function claimHeldFanout(ctx: { prisma: any; organizationId: string }, id: string, next: Record<string, unknown>) {
  const claimed = await ctx.prisma.post.updateMany({
    where: {
      id,
      organizationId: ctx.organizationId,
      status: "DRAFT",
      metadata: { path: ["captionFanout", "held"], equals: true },
    },
    data: { metadata: next },
  });
  if (claimed.count === 0) {
    throw new TRPCError({ code: "CONFLICT", message: "This post was just updated — refresh and try again." });
  }
}

export async function assertTargetEditable(
  prisma: { postTarget: { findUnique: (args: any) => Promise<any> } },
  organizationId: string,
  targetId: string
): Promise<{ id: string; status: string }> {
  const target = await prisma.postTarget.findUnique({
    where: { id: targetId },
    select: { id: true, status: true, post: { select: { organizationId: true } } },
  });
  if (!target || target.post?.organizationId !== organizationId) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Post target not found" });
  }
  if (target.status === "PUBLISHED") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "This channel's caption was already published and can no longer be edited.",
    });
  }
  return { id: target.id, status: target.status };
}

export const postRouter = createRouter({
  list: orgProcedure
    .input(
      z.object({
        status: z.enum(["DRAFT", "SCHEDULED", "PUBLISHING", "PUBLISHED", "FAILED", "CANCELLED"]).optional(),
        limit: z.number().min(1).max(100).default(20),
        cursor: z.string().optional(),
        // Phase 3 activity management (both additive — defaults reproduce the
        // pre-Phase-3 list exactly, since no post has archivedAt set until a
        // user archives one):
        // archived=false (default) hides archived posts; true shows ONLY them.
        archived: z.boolean().default(false),
        sort: z.enum(["newest", "oldest", "recently_updated"]).default("newest"),
      })
    )
    .query(async ({ ctx, input }) => {
      // `id` breaks ties so the cursor walk is stable when two posts share a
      // timestamp (bulk creates); without it a page can repeat or drop a row.
      const orderBy =
        input.sort === "oldest"
          ? [{ createdAt: "asc" as const }, { id: "asc" as const }]
          : input.sort === "recently_updated"
            ? [{ updatedAt: "desc" as const }, { id: "desc" as const }]
            : [{ createdAt: "desc" as const }, { id: "desc" as const }];

      const posts = await ctx.prisma.post.findMany({
        where: {
          organizationId: ctx.organizationId,
          ...(input.status && { status: input.status }),
          archivedAt: input.archived ? { not: null } : null,
        },
        include: {
          targets: { include: { channel: { select: PUBLIC_CHANNEL_SELECT } } },
          mediaAttachments: { include: { media: true } },
          tags: true,
        },
        orderBy,
        take: input.limit + 1,
        ...(input.cursor && { cursor: { id: input.cursor }, skip: 1 }),
      });

      let nextCursor: string | undefined;
      if (posts.length > input.limit) {
        // Drop the look-ahead row and point at the LAST row we return. The next
        // call skips the cursor row (skip: 1), so pointing at the dropped row
        // (as before 2026-12-11) silently lost one post at every page boundary.
        posts.pop();
        nextCursor = posts[posts.length - 1]?.id;
      }

      return { posts, nextCursor };
    }),

  getById: orgProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const post = await ctx.prisma.post.findFirst({
        where: { id: input.id, organizationId: ctx.organizationId },
        include: {
          targets: { include: { channel: { select: PUBLIC_CHANNEL_SELECT } } },
          mediaAttachments: { include: { media: true }, orderBy: { order: "asc" } },
          tags: true,
        },
      });
      if (!post) throw new TRPCError({ code: "NOT_FOUND" });
      return post;
    }),

  create: insightsInvalidatingOrgProcedure
    .input(
      z.object({
        // ⚠️ Not `.min(1)`. An Instagram STORY displays no caption, so its note is
        // optional; every other post still requires content, enforced below so the
        // message stays friendly instead of a raw zod string.
        content: z.string(),
        contentVariants: z.record(z.string()).optional(),
        // Empty is allowed for channel-less DRAFTS (save now, pick channels
        // later on the post page). Scheduling still requires ≥1 channel —
        // enforced below, not in the schema, so the error message is friendly.
        channelIds: z.array(z.string()).default([]),
        scheduledAt: z.string().datetime().optional(),
        mediaIds: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(),
        aiGenerated: z.boolean().default(false),
        aiProvider: z.string().optional(),
        aiPrompt: z.string().optional(),
        // D2 (deferred Plan-1 media block): whether AI image generation is ON for
        // this post. Default true preserves current behaviour (the publish worker
        // auto-generates an image for media-less IG/FB). When explicitly false +
        // no media + an IG/FB target, scheduling is blocked (the post can never
        // publish). Drafts are exempt (only enforced when scheduledAt is set).
        aiImages: z.boolean().default(true),
        // PR-5: generate a DISTINCT AI caption per selected channel (async
        // caption-fanout worker writes PostTarget.contentOverride, then flips
        // the parked DRAFT to SCHEDULED). Only meaningful with >1 channel —
        // false / single-channel keeps today's shared-caption path untouched.
        uniqueCaptions: z.boolean().default(false),
        // Per-channel SUPER TEXT (2026-10-02): AI writes a different strip line
        // per selected channel and the super-text worker burns one video per
        // channel (PostTarget.metadata.superTextMedia). Only meaningful with a
        // burnable `metadata.superText` config AND >1 channel; false / absent
        // keeps the single shared burn exactly as before.
        uniqueSuperText: z.boolean().default(false),
        // Manual per-channel captions (channelId → caption) from Compose's
        // "Different caption per channel" editor (2026-09-18). Written to
        // PostTarget.contentOverride — the same column the AI fanout and the post
        // page's editor use — so the publish worker needs no change. Absent ⇒ the
        // targets are written exactly as before. See lib/caption-overrides.ts.
        captionOverrides: captionOverridesSchema.optional(),
        // Internal campaign name for grouped reporting. Never reaches a platform.
        campaignLabel: campaignLabelSchema.optional(),
        formatByChannelId: z.record(z.enum(["FEED", "REEL", "STORY", "SHORT", "VIDEO", "CAROUSEL"])).optional(),
        // Instagram Story mode (2026-09-15). Its PRESENCE is what makes this a
        // story post: every target is forced to format STORY, channels must all be
        // Instagram, exactly one media is required to publish, and the mentions
        // become `user_tags` on the STORIES container.
        story: storyInputSchema.optional(),
        // People to tag on an Instagram FEED post or REEL (2026-11-24). Stored as
        // `metadata.instagramUserTags = { usernames }` and sent as `user_tags` on
        // the media container. Ignored for stories (they use `story.mentions`)
        // and articles. Same username rules and 20-tag cap as story mentions.
        instagramTags: z.array(z.string().max(64)).max(50).optional(),
        // WordPress Article mode (2026-10-04). Its PRESENCE makes this an
        // article: WordPress-only channels, a title, the body (`content`) as
        // Markdown, plus excerpt / status / taxonomy — stored under
        // `metadata.wordpressArticle` and rendered by the provider.
        article: articleInputSchema.optional(),
        // Automatic first comment on every Instagram target, posted by the
        // publish worker right after the post goes live (2026-10-17). Stored as
        // `metadata.instagramFirstComment`; ignored for stories and articles.
        // Kept for older clients (Instagram only); `firstComments` wins when both are sent.
        firstComment: z.string().trim().max(FIRST_COMMENT_MAX, "The first comment can be at most 2,200 characters.").optional(),
        // 2026-11-03: up to five comments, on Instagram AND Facebook Page
        // targets, optionally after a delay (minutes, max one day). Stored as
        // `metadata.firstComments = { comments, delayMinutes }`.
        firstComments: z
          .array(z.string().trim().min(1, "A first comment can't be empty.").max(FIRST_COMMENT_MAX, "Each first comment can be at most 2,200 characters."))
          .max(FIRST_COMMENTS_COUNT_MAX, "You can add at most 5 first comments.")
          .optional(),
        firstCommentDelayMinutes: z
          .number()
          .int()
          .min(0)
          .max(FIRST_COMMENT_DELAY_MAX, "The first comment delay can be at most 24 hours.")
          .optional(),
        // TikTok (2026-10-28): the user's choices per TikTok channel — who can
        // see it, comments/Duet/Stitch, commercial-content disclosure, AI label.
        // Stored as `metadata.tiktokByChannel` for TikTok channels this post
        // targets only. Required for every TikTok channel to SCHEDULE (TikTok's
        // guidelines forbid a default); a draft may be saved without it.
        tiktok: tiktokInputSchema.optional(),
        // The board chosen per Pinterest channel (2026-12-17), stored as
        // `metadata.pinterestByChannel`. Omitted ⇒ the board picked at connect.
        pinterest: pinterestInputSchema.optional(),
        metadata: z.object({
          title: z.string().optional(),
          tags: z.array(z.string()).optional(),
          privacyStatus: z.enum(["public", "unlisted", "private"]).optional(),
          videoOverlayText: z.string().optional(),
          // Super text: per-mediaId strip config (text + emoji + per-word colours
          // + position), burned into the video by the super-text worker BEFORE
          // publish. Optional — when absent every path below is byte-identical to
          // the pre-feature behaviour.
          superText: superTextMapSchema.optional(),
          // User-uploaded custom cover for a published video/reel.
          //
          // ⚠️ Only the mediaId is accepted. The public URL is resolved from the
          // DB below, because a client-supplied url would be an SSRF/exfil vector:
          // it is handed to Meta/Google to FETCH, and Instagram interpolates it
          // into a container that fails the whole publish when malformed.
          videoThumbnail: z.object({ mediaId: z.string().min(1) }).optional(),
        }).passthrough().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // Enforce plan limit for posts per month
      await enforcePlanLimit(ctx.organizationId, "postsPerMonth", ctx.isSuperAdmin);

      // Story mode. `content` is optional ONLY here — Instagram shows no caption
      // on a story, so the note may be blank. Everything else keeps the old rule.
      const isStory = !!input.story;
      // Article mode: the body may be empty on a DRAFT (validated below with the
      // article's own rules), and a post is never both a story and an article.
      const isArticle = !!input.article;
      if (isStory && isArticle) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "A post cannot be both a story and an article." });
      }
      // ...and when every selected channel supplies its OWN caption. The publish
      // worker never falls through to the shared caption in that case, so nothing
      // can publish blank. Partial coverage still fails: one uncovered channel
      // would publish empty text.
      if (
        !isStory &&
        !isArticle &&
        input.content.trim().length === 0 &&
        !everyChannelHasOwnCaption(input.captionOverrides, input.channelIds, input.content)
      ) {
        throw new TRPCError({ code: "BAD_REQUEST", message: MISSING_CAPTION_MESSAGE });
      }
      let storyMentions: string[] = [];
      if (input.story) {
        const norm = normalizeStoryMentions(input.story.mentions);
        if (norm.invalid.length > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              `These aren't valid Instagram usernames: ${norm.invalid.join(", ")}. ` +
              `Use letters, numbers, dots or underscores (max 30 characters).`,
          });
        }
        if (norm.dropped > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `You can tag up to 20 people on a story — remove ${norm.dropped}.`,
          });
        }
        storyMentions = norm.mentions;
      }
      let postUserTags: string[] = [];
      if (input.instagramTags && !isStory && !isArticle) {
        const norm = normalizeStoryMentions(input.instagramTags);
        if (norm.invalid.length > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              `These aren't valid Instagram usernames: ${norm.invalid.join(", ")}. ` +
              `Use letters, numbers, dots or underscores (max 30 characters).`,
          });
        }
        if (norm.dropped > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `You can tag up to 20 people on a post — remove ${norm.dropped}.`,
          });
        }
        postUserTags = norm.mentions;
      }

      // Reject past scheduled dates (allow up to 60s in the past for clock skew)
      if (input.scheduledAt) {
        const scheduled = new Date(input.scheduledAt);
        const now = new Date(Date.now() - 60_000);
        if (scheduled < now) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Scheduled time cannot be in the past." });
        }
        // A scheduled post must have somewhere to publish; only DRAFTS may be
        // saved channel-less (channels are added later on the post page).
        if (input.channelIds.length === 0) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Select at least one channel to schedule a post." });
        }
      }

      // Validate every channelId belongs to this organization before persisting
      const ownedChannels = await ctx.prisma.channel.findMany({
        // disconnectedAt: null — a disconnected channel has no usable token, so a
        // post targeting it could never publish (the error copy below already
        // names this case).
        where: { id: { in: input.channelIds }, organizationId: ctx.organizationId, disconnectedAt: null },
        select: { id: true, platform: true, name: true },
      });
      // Premium platforms need a paid plan or an active trial (Meta stays free).
      await assertPlatformsAllowed(ctx.prisma, ctx.organizationId, ownedChannels.map((c) => String(c.platform)), ctx.isSuperAdmin);
      if (ownedChannels.length !== new Set(input.channelIds).size) {
        // Identify which requested IDs are invalid (deleted, or belong to another
        // org). Stale IDs commonly come from a restored draft referencing a channel
        // that was since disconnected/reconnected (new id). Name them so the error
        // is actionable instead of a vague "wrong organization".
        const ownedSet = new Set(ownedChannels.map((c) => c.id));
        const invalidIds = [...new Set(input.channelIds)].filter((id) => !ownedSet.has(id));
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            `Some selected channels are no longer available (they were removed or reconnected): ` +
            `${invalidIds.join(", ")}. Please re-select your channels and try again.`,
        });
      }

      // Story rules: Instagram-only channels, exactly one media to publish.
      // Runs AFTER the ownership check so a foreign id is never named back.
      if (isStory) {
        const storyError = validateStoryPost({
          channels: ownedChannels,
          mediaCount: input.mediaIds?.length ?? 0,
          scheduling: !!input.scheduledAt,
        });
        if (storyError) throw new TRPCError({ code: "BAD_REQUEST", message: storyError });
      }

      // Article rules: WordPress-only channels, a title, a body to publish. Term
      // ids arrive keyed by channel id and are re-keyed by that channel's SITE
      // URL (ids are per install) — only for channels this post actually targets.
      let storedArticle: StoredWordPressArticle | undefined;
      if (isArticle) {
        const articleError = validateArticlePost({
          channels: ownedChannels,
          title: input.article!.title,
          bodyLength: input.content.trim().length,
          scheduling: !!input.scheduledAt,
        });
        if (articleError) throw new TRPCError({ code: "BAD_REQUEST", message: articleError });
        const siteRows = ownedChannels.length
          ? await ctx.prisma.channel.findMany({
              where: { id: { in: ownedChannels.map((c) => c.id) } },
              select: { id: true, metadata: true },
            })
          : [];
        storedArticle = buildStoredArticle(
          input.article!,
          Object.fromEntries(siteRows.map((r) => [r.id, channelSiteUrl(r.metadata)]))
        );
      }

      // Reject any mediaId that doesn't belong to this organization.
      // Mirrors the channel ownership guard above — prevents a user from
      // attaching another org's Media row to their post (cross-org IDOR).
      // Whether this post carries a video. Only meaningful alongside channels —
      // it gates the per-channel format map (see sanitizeFormatByChannelId).
      let hasVideoMedia = false;
      // The attached media's types — read once here, also used by the TikTok
      // rules below (exactly one video).
      let attachedMedia: Array<{ fileType: string }> = [];
      if (input.mediaIds?.length) {
        await assertMediaOwned(ctx.prisma as any, ctx.organizationId, input.mediaIds);
        // Early platform-constraint validation (owner-approved 2026-07-21):
        // refuse KNOWN-unpublishable video/platform combos at creation with a
        // plain message instead of an opaque platform code minutes later.
        // The publish worker stays authoritative for everything else.
        if (input.channelIds.length) {
          const { validateVideoAgainstPlatforms } = await import("../lib/media-constraints");
          const mediaRows = await ctx.prisma.media.findMany({
            where: { id: { in: input.mediaIds } },
            select: { fileName: true, fileType: true, fileSize: true, metadata: true, duration: true, width: true, height: true },
          });
          attachedMedia = mediaRows;
          hasVideoMedia = mediaRows.some((r) => r.fileType.startsWith("video/"));
          const constraintError = validateVideoAgainstPlatforms(
            mediaRows.map((r) => ({ ...r, fileSize: Number(r.fileSize) })),
            [...new Set(ownedChannels.map((c) => c.platform as string))]
          );
          if (constraintError) {
            throw new TRPCError({ code: "BAD_REQUEST", message: constraintError });
          }
        }
      }

      // TikTok: the user's own choices per TikTok channel, kept only for TikTok
      // channels this post targets. Runs AFTER the ownership check (a foreign id
      // is never named back). Scheduling requires them for every TikTok channel
      // plus exactly one video; a draft may be saved without either.
      const pinterestByChannel = buildPinterestByChannel(input.pinterest, ownedChannels);
      const tiktokByChannel = buildTikTokByChannel(input.tiktok, ownedChannels);
      if (hasTikTokChannel(ownedChannels)) {
        const tiktokError = validateTikTokPost({
          channels: ownedChannels,
          byChannel: tiktokByChannel,
          media: attachedMedia,
          scheduling: !!input.scheduledAt,
        });
        if (tiktokError) throw new TRPCError({ code: "BAD_REQUEST", message: tiktokError });
        // Over TikTok's 2,200 is refused here, drafts included: nothing later may
        // cut it (a cut caption is text the user never saw).
        const overlong = findOverlongTikTokCaption({
          targets: ownedChannels.map((c) => {
            const own = input.captionOverrides?.[c.id];
            return { channel: c, contentOverride: typeof own === "string" && own.trim() ? own : null };
          }),
          content: input.content,
          contentVariants: input.contentVariants,
        });
        if (overlong) throw new TRPCError({ code: "BAD_REQUEST", message: overlong });
      }

      // Block a media-less IG/FB SCHEDULE when AI is off (it can never publish).
      // Only enforced for scheduled posts — DRAFTS may be saved media-less and
      // filled in later. aiImages defaults true, so this is dormant by default.
      if (input.scheduledAt) {
        await assertMediaForPlatforms(ctx.prisma as any, ctx.organizationId, input.channelIds, {
          hasMedia: !!input.mediaIds?.length,
          aiEnabled: input.aiImages,
        });
      }

      // PR-5: unique-captions fanout — the post is parked as DRAFT (the publish
      // cron only picks SCHEDULED) while the caption-fanout worker generates
      // per-channel captions; the worker flips DRAFT→SCHEDULED when done (or
      // degraded). Quota unchanged: 1 post = 1 unit regardless of caption count.
      const captionFanout = planCaptionFanout({
        // A story shows no caption, so per-channel caption generation would spend
        // AI calls on text nobody ever sees.
        // An article has one body, not a caption to vary per channel.
        uniqueCaptions: isStory || isArticle ? false : input.uniqueCaptions,
        // TikTok channels never get an AI caption (the caption-fanout worker
        // skips them — the user must see the exact text posted), so only the
        // OTHER channels count: TikTok plus one other has nothing to vary, and
        // must not be parked waiting on a fan-out.
        channelCount: ownedChannels.filter((c) => c.platform !== "TIKTOK").length,
        scheduledAt: input.scheduledAt ?? null,
      });

      // Super text: the strip is burned into the video ONCE (a derived Media row
      // replaces the attachment) before anything publishes, so the post parks as
      // DRAFT exactly like caption-fanout and the worker owns the flip.
      let superTextPlan: SuperTextPlan = {
        enabled: false,
        parkedSchedule: false,
        byMediaId: {},
        oversized: [],
        perChannel: false,
      };
      if (input.metadata?.superText && input.mediaIds?.length) {
        const stRows = await ctx.prisma.media.findMany({
          where: { id: { in: input.mediaIds } },
          select: { id: true, fileType: true, fileSize: true },
        });
        superTextPlan = planSuperText({
          superText: input.metadata.superText as any,
          // fileSize is BigInt on read — Number() at the arithmetic boundary.
          mediaRows: stRows.map((r) => ({
            id: r.id,
            fileType: r.fileType,
            fileSize: Number(r.fileSize),
          })),
          scheduledAt: input.scheduledAt ?? null,
          uniqueSuperText: input.uniqueSuperText,
          channelCount: input.channelIds.length,
        });
        if (superTextPlan.oversized.length > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Super text is supported for videos up to 950MB. Remove the super text from the large video, or attach a smaller one.",
          });
        }
      }

      // Resolve a user-uploaded custom video cover to its PUBLIC url, server-side.
      //
      // ⚠️ Validated UP FRONT rather than at publish time on purpose: Instagram
      // cURLs cover_url and a bad one puts the media container into ERROR, which
      // fails the ENTIRE reel publish. An actionable error here beats a FAILED
      // target discovered minutes later.
      let videoThumbnail: { mediaId: string; url: string } | null = null;
      // Never for a story: Meta rejects `cover_url` on a STORIES container and
      // that fails the whole publish. The provider gates on it too; this keeps a
      // cover the user set in Post mode out of the row entirely.
      const thumbMediaId = isStory
        ? undefined
        : ((input.metadata as any)?.videoThumbnail?.mediaId as string | undefined);
      if (thumbMediaId) {
        // Same org-scope guard the chat action path uses — a foreign mediaId must
        // never become a URL we hand to a platform.
        await assertMediaOwned(ctx.prisma, ctx.organizationId, [thumbMediaId]);
        const thumbRow = await ctx.prisma.media.findUnique({
          where: { id: thumbMediaId },
          select: { url: true, fileType: true },
        });
        if (!thumbRow?.url) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "That thumbnail image could not be found." });
        }
        if (!thumbRow.fileType?.startsWith("image/")) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "A video thumbnail must be an image (JPEG or PNG).",
          });
        }
        if (!/^https?:\/\//i.test(thumbRow.url)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "That thumbnail is not publicly reachable, so the platform could not fetch it. Re-upload the image.",
          });
        }
        videoThumbnail = { mediaId: thumbMediaId, url: thumbRow.url };
      }

      const status =
        captionFanout.enabled || superTextPlan.parkedSchedule
          ? "DRAFT"
          : input.scheduledAt
            ? "SCHEDULED"
            : "DRAFT";

      const post = await ctx.prisma.post.create({
        data: {
          organizationId: ctx.organizationId,
          createdById: (ctx.session.user as any).id,
          content: input.content,
          contentVariants: input.contentVariants || undefined,
          scheduledAt: input.scheduledAt ? new Date(input.scheduledAt) : null,
          status,
          aiGenerated: input.aiGenerated,
          aiProvider: input.aiProvider,
          aiPrompt: input.aiPrompt,
          // Internal-only grouping label. `undefined` when absent ⇒ Prisma omits
          // the column, so a post created without one is the pre-feature row.
          campaignLabel: normalizeCampaignLabel(input.campaignLabel) ?? undefined,
          // Gate metadata. The RAW client `superText` map is stripped and replaced
          // by the normalized block (validated + attached-video-only), so the DB
          // never carries configs for media that isn't on this post. With NO gates
          // and no metadata this evaluates to `undefined` — byte-identical to the
          // pre-feature write.
          metadata: (() => {
            const {
              superText: _rawSuperText,
              // Stripped and replaced by the server-resolved reference below, so
              // the DB never carries a client-supplied URL.
              videoThumbnail: _rawThumb,
              // ⚠️ Stripped too. `metadata` is `.passthrough()`, so without this a
              // client could write the story marker directly and skip EVERY story
              // check above (Instagram-only channels, one media, mention
              // validation) while still being treated as a story downstream. The
              // only writer is the `story` input below.
              instagramStory: _rawStory,
              // Tags come ONLY from the validated `instagramTags` input.
              instagramUserTags: _rawUserTags,
              // Same rule for the article marker: only the `article` input writes it.
              wordpressArticle: _rawArticle,
              // Only the `firstComment(s)` inputs write these markers.
              instagramFirstComment: _rawFirstComment,
              firstComments: _rawFirstComments,
              // TikTok choices come ONLY from the `tiktok` input, validated and
              // restricted to this post's TikTok channels. A raw client copy —
              // or the old top-level `privacyLevel` the provider used to read
              // for EVERY TikTok target — must never reach the provider.
              tiktokByChannel: _rawTikTokByChannel,
              tiktok: _rawTikTok,
              // Board choices come ONLY from the `pinterest` input.
              pinterestByChannel: _rawPinterestByChannel,
              boardId: _rawBoardId,
              privacyLevel: _rawPrivacyLevel,
              // The TikTok publish checkpoint, the creator's @handle and the
              // probed video length are written only by the worker. A forged
              // checkpoint here made the provider RESUME an unrelated publish and
              // mark this post PUBLISHED without sending the video.
              [TIKTOK_CHECKPOINT_KEY]: _rawTikTokCheckpoint,
              channelUsername: _rawChannelUsername,
              videoDurationSec: _rawVideoDurationSec,
              ...rest
            } = (input.metadata ?? {}) as Record<string, unknown>;
            // Destination keys (siteUrl, instance, blog_id, …) only ever come
            // from the channel row — see client-post-metadata.ts.
            const out: Record<string, unknown> = stripChannelRoutingKeys(rest);
            if (tiktokByChannel) out.tiktokByChannel = tiktokByChannel;
            if (pinterestByChannel) out.pinterestByChannel = pinterestByChannel;
            if (videoThumbnail) out.videoThumbnail = videoThumbnail;
            if (isStory) out.instagramStory = { mentions: storyMentions };
            if (postUserTags.length > 0) out.instagramUserTags = { usernames: postUserTags };
            if (storedArticle) out.wordpressArticle = storedArticle;
            Object.assign(out, firstCommentMetadata({ ...input, isStory, isArticle }));
            if (captionFanout.enabled) {
              out.captionFanout = {
                requested: true,
                pendingSchedule: captionFanout.pendingSchedule,
              };
            }
            if (superTextPlan.enabled) {
              out.superText = {
                requested: true,
                pendingBurn: true,
                parkedSchedule: superTextPlan.parkedSchedule,
                byMediaId: superTextPlan.byMediaId,
                // Written ONLY when on — an ordinary super-text post keeps the
                // pre-feature metadata shape byte-for-byte.
                ...(superTextPlan.perChannel ? { perChannel: true } : {}),
              };
            }
            return (Object.keys(out).length > 0 ? out : undefined) as any;
          })(),
          targets: {
            create: (() => {
              // Story mode forces STORY on every target. Otherwise the per-channel
              // picker value survives only if it can be true — see
              // sanitizeFormatByChannelId for the stale-picker trap it closes.
              const formats = isStory || isArticle
                ? undefined
                : sanitizeFormatByChannelId(input.formatByChannelId, ownedChannels, hasVideoMedia);
              // Manual per-channel captions. A story displays no caption, so none
              // apply there. Only channels this post targets, only non-blank, only
              // when different from the shared caption — a no-op override must not
              // be stored (it would block a later shared-caption edit from reaching
              // that channel). The key is spread in ONLY when present so a post
              // without custom captions writes the pre-feature row.
              const overrides = isStory || isArticle
                ? undefined
                : sanitizeCaptionOverrides(input.captionOverrides, input.channelIds, input.content);
              return input.channelIds.map((channelId) => ({
                channelId,
                status,
                format: (isStory ? "STORY" : (formats?.[channelId] ?? null)) as any,
                ...(overrides?.[channelId] ? { contentOverride: overrides[channelId] } : {}),
              }));
            })(),
          },
          ...(input.mediaIds?.length && {
            mediaAttachments: {
              create: input.mediaIds.map((mediaId, index) => ({
                mediaId,
                order: index,
              })),
            },
          }),
          ...(input.tags?.length && {
            tags: {
              create: input.tags.map((tag) => ({ tag })),
            },
          }),
        },
        include: {
          targets: { include: { channel: { select: PUBLIC_CHANNEL_SELECT } } },
          mediaAttachments: { include: { media: true } },
          tags: true,
        },
      });

      // Phase 2 exact-time scheduling: enqueue per-target DELAYED publish jobs
      // now, with DETERMINISTIC jobIds (sched:{targetId}:{scheduledAtEpoch}) —
      // the 30s reconciliation cron re-adds the SAME ids at due time, so BullMQ
      // dedupes and the two producers can overlap freely. (The old "do NOT
      // enqueue here" rule existed because the cron's jobIds were
      // non-deterministic; deterministic ids are what make this safe.)
      // Best-effort: a Redis blip here must never fail post creation — the
      // cron reconciles, costing only exactness (≤30s), never the post.
      // Caption-fanout posts are parked DRAFT and enqueue after the flip via
      // the cron path instead.
      if (post.status === "SCHEDULED" && post.scheduledAt && post.targets.length > 0) {
        try {
          await enqueueScheduledPublishJobs({
            postId: post.id,
            organizationId: ctx.organizationId,
            scheduledAt: post.scheduledAt,
            targets: post.targets.map((t) => ({
              id: t.id,
              channelId: t.channelId,
              platform: t.channel.platform,
            })),
          });
        } catch (queueErr: any) {
          console.warn(`[post.create] exact-time enqueue failed for ${post.id} (cron will reconcile): ${queueErr?.message}`);
        }
      }

      // PR-5: ONE caption-fanout job per post (jobId dedupes re-submits). The
      // worker writes the per-target captions, then flips DRAFT→SCHEDULED for
      // the cron above to pick up.
      // Super text: ONE burn job per post (jobId dedupes re-submits). The worker
      // burns each configured video, repoints PostMedia at the derived Media row,
      // then flips DRAFT→SCHEDULED once no gate remains. Best-effort enqueue —
      // a Redis blip must never fail post creation; the post stays a DRAFT the
      // user can retry rather than a scheduled post that publishes un-burned.
      if (superTextPlan.enabled) {
        try {
          await superTextQueue.add(
            "burn",
            { postId: post.id, organizationId: ctx.organizationId },
            {
              jobId: superTextJobId(post.id),
              attempts: 2,
              backoff: { type: "exponential", delay: 60_000 },
              removeOnComplete: { age: 3600 },
              removeOnFail: { age: 24 * 3600 },
            }
          );
        } catch (queueErr: any) {
          console.warn(
            `[post.create] super-text enqueue failed for ${post.id}: ${queueErr?.message}`
          );
        }
      }

      if (captionFanout.enabled) {
        await captionFanoutQueue.add(
          captionFanoutJobId(post.id),
          { postId: post.id, organizationId: ctx.organizationId },
          { jobId: captionFanoutJobId(post.id) }
        );
      }

      // Fire-and-forget audit log
      createAuditLog({
        organizationId: ctx.organizationId,
        userId: (ctx.session.user as any).id,
        action: AUDIT_ACTIONS.POST_CREATED,
        entityType: "Post",
        entityId: post.id,
      }).catch(() => {});

      return post;
    }),

  // PR-5: edit one channel's caption override (review surface on the post
  // detail page). Org-scoped via assertTargetEditable (IDOR guard); PUBLISHED
  // targets are immutable. Passing null / blank clears the override so the
  // target falls back to the shared caption.
  updateTargetContent: orgProcedure
    .input(
      z.object({
        targetId: z.string(),
        contentOverride: z.string().max(100_000).nullable(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertTargetEditable(ctx.prisma as any, ctx.organizationId, input.targetId);
      const trimmed = input.contentOverride?.trim() ?? "";
      // Clearing an override falls the target back to the shared caption — which
      // is only safe if there IS one. On a post whose shared caption is empty
      // (allowed when every channel supplies its own), clearing would leave this
      // channel with no caption at all and publish empty text.
      if (trimmed.length === 0) {
        const target = await ctx.prisma.postTarget.findUnique({
          where: { id: input.targetId },
          select: { post: { select: { content: true } } },
        });
        if ((target?.post?.content ?? "").trim().length === 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "This post has no shared caption, so this channel needs its own. Add a shared caption first, or write one here.",
          });
        }
      }
      // A TikTok channel's caption over 2,200 would be refused at publish —
      // refuse it here, where the user can still shorten it. Only looked up when
      // the text is long enough to matter.
      if (trimmed.length > 0 && (input.contentOverride ?? "").length > TIKTOK_TITLE_MAX) {
        const target = await ctx.prisma.postTarget.findUnique({
          where: { id: input.targetId },
          select: { channel: { select: { platform: true, name: true } } },
        });
        if (target?.channel?.platform === "TIKTOK") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: tiktokCaptionTooLongMessage(
              (target.channel.name ?? "").trim() || "your account",
              (input.contentOverride ?? "").length
            ),
          });
        }
      }
      const updated = await ctx.prisma.postTarget.update({
        where: { id: input.targetId },
        data: { contentOverride: trimmed.length > 0 ? input.contentOverride : null },
      });
      return { id: updated.id, contentOverride: updated.contentOverride };
    }),

  update: insightsInvalidatingOrgProcedure
    .input(
      z.object({
        id: z.string(),
        // ⚠️ Not `.min(1)`. A story's note may legitimately be empty, and the post
        // detail page's Save sends `content` with every edit — so a min(1) here
        // made a note-less story impossible to reschedule, retag or unschedule.
        // The "Content is required" rule is re-applied below for non-story posts.
        content: z.string().optional(),
        contentVariants: z.record(z.string()).optional(),
        scheduledAt: z.string().datetime().nullable().optional(),
        tags: z.array(z.string()).optional(),
        // Replace the post's target channels (drafts/scheduled only). Enables
        // adding channels to a channel-less draft saved from Content Studio.
        channelIds: z.array(z.string()).optional(),
        // Internal campaign name. `null` clears it back to ungrouped.
        campaignLabel: campaignLabelSchema.nullable().optional(),
        // Mirrors create: whether AI image generation is on for this post. Default
        // true keeps the worker's auto-gen behaviour; an explicit false blocks a
        // media-less IG/FB SCHEDULE (the post-update path of the media-required
        // guard — closes the create-only gap so it can't be reached via edit).
        aiImages: z.boolean().default(true),
        // TikTok choices per channel (see create). Merged into the stored
        // `metadata.tiktokByChannel`; every other metadata key is left alone.
        tiktok: tiktokInputSchema.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.prisma.post.findFirst({
        where: { id: input.id, organizationId: ctx.organizationId },
        include: {
          // `format` is selected because channel replacement RECREATES targets:
          // without it every target came back with format NULL, which silently
          // republished an Instagram Story as a Reel (the provider's default).
          // `contentOverride` for the same reason: recreating targets without it
          // wiped every per-channel caption (AI-generated or hand-written) the
          // moment one channel was added on the post page.
          // `metadata` / `ambiguousAt` / `ambiguousReason` too (2026-10-28): a
          // kept target's TikTok publish checkpoint or "Needs check" park must
          // survive the recreation, or the next publish can post a duplicate.
          // `channel` (platform + name only — never tokens) tells the TikTok
          // rules which targets are TikTok without another query.
          targets: {
            select: {
              channelId: true,
              format: true,
              contentOverride: true,
              metadata: true,
              ambiguousAt: true,
              ambiguousReason: true,
              channel: { select: { platform: true, name: true } },
              // `status`: channel replacement deletes and recreates EVERY target,
              // so it is refused once any target is publishing or published.
              status: true,
            },
          },
          _count: { select: { mediaAttachments: true } },
        },
      });
      if (!existing) throw new TRPCError({ code: "NOT_FOUND" });
      if (existing.status === "PUBLISHED" || existing.status === "PUBLISHING") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Cannot edit published posts" });
      }

      // Is this a story-MODE post? Keyed on the marker ONLY.
      //
      // ⚠️ Deliberately NOT `|| targets.some(format === "STORY")`. The per-channel
      // Reel/Story picker predates story mode and produces STORY targets on
      // otherwise-ordinary posts — e.g. one Instagram channel set to Story beside
      // a Facebook Page. Applying story rules to that post blocked every Retry
      // ("Stories can only be published to Instagram channels. Remove: <FB page>")
      // and every channel edit, with no way out. The provider already draws the
      // same line (isStoryModePost vs isStoryFormat).
      const isStoryPost = isStoryModeMetadata(existing.metadata);
      const isArticlePost = isArticleModeMetadata(existing.metadata);

      // Same rule as create: an empty shared caption is allowed only while every
      // target carries its own. Derived from the RESULTING target set, so adding
      // a channel to a caption-less post is refused here rather than silently
      // creating a target with no caption at all (a new channel starts with none).
      const resultingTargets = input.channelIds
        ? input.channelIds.map((channelId) => ({
            contentOverride: contentOverrideForReplacedTarget(channelId, existing.targets),
          }))
        : existing.targets;

      if (
        !isStoryPost &&
        input.content !== undefined &&
        input.content.trim().length === 0 &&
        !everyTargetHasOwnCaption(resultingTargets)
      ) {
        throw new TRPCError({ code: "BAD_REQUEST", message: MISSING_CAPTION_MESSAGE });
      }

      // `aiImages` is a guard input, not a Post column — keep it out of `data`.
      // `tiktok` likewise: it is merged into metadata below, never a column.
      const { id, tags, channelIds, aiImages, tiktok: tiktokInput, ...data } = input;

      // Channel replacement: only for DRAFT/SCHEDULED posts (a FAILED post may
      // hold already-PUBLISHED targets that must not be deleted). Every id is
      // org-ownership-validated — same IDOR guard as create.
      let replacementChannels: Array<{ id: string; platform: string; name: string | null }> | undefined;
      if (channelIds) {
        if (existing.status !== "DRAFT" && existing.status !== "SCHEDULED") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Channels can only be changed on draft or scheduled posts." });
        }
        // Replacement deletes EVERY target and recreates it with the post's
        // status. A target already published (or mid-publish) would come back
        // SCHEDULED with no publishedId and be posted AGAIN — reachable in the
        // moments after Retry, when the post is SCHEDULED but the cron has not
        // flipped it to PUBLISHING yet. For TikTok the copy is permanent (no
        // delete API).
        if (existing.targets.some((t) => t.status === "PUBLISHED" || t.status === "PUBLISHING")) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Channels can't be changed while this post is publishing or after some of its channels have published. Create a new post for other channels.",
          });
        }
        const ownedChannels = await ctx.prisma.channel.findMany({
          where: { id: { in: channelIds }, organizationId: ctx.organizationId, disconnectedAt: null },
          select: { id: true, platform: true, name: true },
        });
        if (ownedChannels.length !== new Set(channelIds).size) {
          throw new TRPCError({ code: "FORBIDDEN", message: "Some selected channels are no longer available. Please re-select your channels and try again." });
        }
        await assertPlatformsAllowed(ctx.prisma, ctx.organizationId, ownedChannels.map((c) => String(c.platform)), ctx.isSuperAdmin);
        replacementChannels = ownedChannels as typeof replacementChannels;
      }

      // Full-coverage media-required guard (closes the create-only gap): if this
      // update leaves the post SCHEDULED (effective scheduledAt set), block a
      // media-less IG/FB target when AI is off — it can never publish. Uses the
      // EFFECTIVE channels (input replacement OR the post's existing targets) and
      // the post's existing media count (update can't change media). Dormant by
      // default (aiImages defaults true). Runs AFTER the channel IDOR check.
      const effectiveScheduledAt =
        input.scheduledAt !== undefined ? input.scheduledAt : existing.scheduledAt;

      // A NEW schedule time must not be in the past (same 60s skew allowance
      // as post.create; update used to have no check at all). Only a CHANGED
      // time is judged: a caption edit resends the existing value, and a post
      // that is already due must stay editable. 2026-10-10: the post page
      // seeded its picker from a UTC slice, so every Save moved the schedule
      // 5½ hours earlier for IST users — and without this guard a time that
      // landed in the past made the post publish immediately.
      if (input.scheduledAt) {
        const next = new Date(input.scheduledAt).getTime();
        const current = existing.scheduledAt ? existing.scheduledAt.getTime() : null;
        const changed = current === null || Math.abs(next - current) > 60_000;
        if (changed && next < Date.now() - 60_000) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Scheduled time cannot be in the past." });
        }
      }

      // A story stays a story. Runs on EITHER route that could break it — a
      // channel replacement (the post detail page's one-click "Add channel") or
      // an update that leaves the post scheduled.
      //
      // ⚠️ Not nested under `channelIds`. It used to be, so scheduling a
      // media-less story draft from the post page sailed through; the media
      // backstop (assertMediaForPlatforms) is dormant because aiImages defaults
      // true, and the worker refuses to invent an image for a story — so the post
      // was reported scheduled and failed minutes later.
      if (isStoryPost && (channelIds || effectiveScheduledAt)) {
        const storyChannels = await ctx.prisma.channel.findMany({
          where: {
            id: { in: channelIds ?? existing.targets.map((t) => t.channelId) },
            organizationId: ctx.organizationId,
          },
          select: { id: true, platform: true, name: true },
        });
        const storyError = validateStoryPost({
          channels: storyChannels,
          mediaCount: existing._count.mediaAttachments,
          scheduling: !!effectiveScheduledAt,
        });
        if (storyError) throw new TRPCError({ code: "BAD_REQUEST", message: storyError });
      }

      // An article only ever goes to WordPress sites — the post page's "Add
      // channel" must not be able to send a Markdown body to a Facebook Page.
      if (isArticlePost && channelIds) {
        const articleChannels = await ctx.prisma.channel.findMany({
          where: { id: { in: channelIds }, organizationId: ctx.organizationId },
          select: { id: true, platform: true, name: true },
        });
        const articleError = validateArticlePost({
          channels: articleChannels,
          title: String((existing.metadata as { wordpressArticle?: { title?: unknown } }).wordpressArticle?.title ?? ""),
          bodyLength: 1,
          scheduling: false,
        });
        if (articleError) throw new TRPCError({ code: "BAD_REQUEST", message: articleError });
      }

      if (effectiveScheduledAt) {
        const effectiveChannelIds = channelIds ?? existing.targets.map((t) => t.channelId);
        await assertMediaForPlatforms(ctx.prisma as any, ctx.organizationId, effectiveChannelIds, {
          hasMedia: existing._count.mediaAttachments > 0,
          aiEnabled: aiImages,
        });
      }

      // TikTok: the choices AFTER this update (stored ones for channels still
      // targeted, overlaid with the input). Validated whenever the update leaves
      // the post armed — same rule as stories — including a channel replacement
      // that adds a TikTok channel. Effective channels come from the replacement
      // (ownership-checked above) or the existing targets' channel platform.
      const effectiveChannels =
        replacementChannels ??
        existing.targets.map((t) => ({
          id: t.channelId,
          platform: (t.channel?.platform as string | undefined) ?? "",
          name: t.channel?.name ?? null,
        }));
      const storedTikTok = storedTikTokByChannel(existing.metadata);
      const nextTikTok = mergeTikTokByChannel(storedTikTok, tiktokInput, effectiveChannels);
      if (hasTikTokChannel(effectiveChannels) && effectiveScheduledAt) {
        const attached = await ctx.prisma.postMedia.findMany({
          where: { postId: id },
          select: { media: { select: { fileType: true } } },
        });
        const tiktokError = validateTikTokPost({
          channels: effectiveChannels,
          byChannel: nextTikTok,
          media: attached.map((a) => ({ fileType: a.media?.fileType })),
          scheduling: true,
          existingPost: true,
        });
        if (tiktokError) throw new TRPCError({ code: "BAD_REQUEST", message: tiktokError });
      }
      // A TikTok caption over 2,200 — after this edit, worked out as the worker
      // will — is refused now, while it can still be shortened (the worker used
      // to cut it silently at publish).
      if (hasTikTokChannel(effectiveChannels) && (input.content !== undefined || input.contentVariants !== undefined || channelIds)) {
        const overlong = findOverlongTikTokCaption({
          targets: effectiveChannels.map((c) => ({
            channel: c,
            contentOverride: contentOverrideForReplacedTarget(c.id, existing.targets),
          })),
          content: input.content !== undefined ? input.content : existing.content,
          contentVariants: input.contentVariants !== undefined ? input.contentVariants : existing.contentVariants,
        });
        if (overlong) throw new TRPCError({ code: "BAD_REQUEST", message: overlong });
      }

      // Persist the TikTok choices with an ATOMIC jsonb merge, never a
      // read-modify-write of the whole column: the super-text and caption-fanout
      // workers write their gate flags into this same `metadata` while a post is
      // parked, and a whole-column write could resurrect a flag they cleared
      // (leaving the post parked forever). Only the `tiktokByChannel` key is
      // touched, and only when it actually changes.
      if (tiktokInput !== undefined || (channelIds && storedTikTok !== undefined)) {
        const changed = JSON.stringify(nextTikTok) !== JSON.stringify(storedTikTok ?? {});
        if (changed && Object.keys(nextTikTok).length > 0) {
          const patch = JSON.stringify({ tiktokByChannel: nextTikTok });
          await ctx.prisma.$executeRaw`UPDATE "Post" SET "metadata" = COALESCE("metadata", '{}'::jsonb) || ${patch}::jsonb WHERE "id" = ${id} AND "organizationId" = ${ctx.organizationId}`;
        } else if (changed && storedTikTok !== undefined) {
          await ctx.prisma.$executeRaw`UPDATE "Post" SET "metadata" = "metadata" - 'tiktokByChannel' WHERE "id" = ${id} AND "organizationId" = ${ctx.organizationId}`;
        }
      }

      const updatedPost = await ctx.prisma.post.update({
        where: { id },
        data: {
          ...data,
          scheduledAt: data.scheduledAt ? new Date(data.scheduledAt) : data.scheduledAt === null ? null : undefined,
          // ⚠️ `...data` would otherwise write the RAW typed string here while
          // create writes a normalized one. Grouping is an exact-match on this
          // column, so "Diwali " and "Diwali" would show as two campaigns.
          campaignLabel: normalizeCampaignLabel(data.campaignLabel),
          ...(tags && {
            tags: {
              deleteMany: {},
              create: tags.map((tag) => ({ tag })),
            },
          }),
          ...(channelIds && {
            targets: {
              deleteMany: {},
              create: channelIds.map((channelId) => ({
                channelId,
                status: existing.status,
                // ⚠️ Carry the format. Recreating targets with channelId+status
                // alone dropped it for EVERY target, so adding one channel from
                // the post detail page silently turned a Story into a Reel.
                format: formatForReplacedTarget(channelId, existing.targets, isStoryPost) as any,
                // A kept channel keeps its per-channel caption; a new one starts
                // with the shared caption (null).
                contentOverride: contentOverrideForReplacedTarget(channelId, existing.targets),
                // A kept channel keeps its metadata (a TikTok publish checkpoint)
                // and its ambiguity park — dropping either lets the next publish
                // post a duplicate. See carriedTargetState.
                ...carriedTargetState(channelId, existing.targets),
              })),
            },
          }),
        },
        include: {
          targets: { include: { channel: { select: PUBLIC_CHANNEL_SELECT } } },
          mediaAttachments: { include: { media: true } },
          tags: true,
        },
      });

      // Phase 2 exact-time scheduling: (re-)enqueue the delayed publish jobs
      // for the post's CURRENT schedule + targets. Idempotent — deterministic
      // jobIds (sched:{targetId}:{epoch}) dedupe against jobs the create path
      // or a previous update already added. A reschedule mints NEW ids (the
      // epoch changed) and the orphaned old-time jobs are neutralized by the
      // worker's isStaleScheduleJob guard; a channel swap recreates targets
      // (new ids), and the old targets' jobs die on the atomic claim.
      // Best-effort: the 30s cron reconciles on a Redis blip.
      if (updatedPost.status === "SCHEDULED" && updatedPost.scheduledAt && updatedPost.targets.length > 0) {
        try {
          await enqueueScheduledPublishJobs({
            postId: updatedPost.id,
            organizationId: ctx.organizationId,
            scheduledAt: updatedPost.scheduledAt,
            targets: updatedPost.targets.map((t) => ({
              id: t.id,
              channelId: t.channelId,
              platform: t.channel.platform,
            })),
          });
        } catch (queueErr: any) {
          console.warn(`[post.update] exact-time enqueue failed for ${updatedPost.id} (cron will reconcile): ${queueErr?.message}`);
        }
      }

      // Fire-and-forget audit log
      createAuditLog({
        organizationId: ctx.organizationId,
        userId: (ctx.session.user as any).id,
        action: AUDIT_ACTIONS.POST_UPDATED,
        entityType: "Post",
        entityId: id,
      }).catch(() => {});

      return updatedPost;
    }),

  delete: insightsInvalidatingOrgProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const post = await ctx.prisma.post.findFirst({
        where: { id: input.id, organizationId: ctx.organizationId },
      });
      if (!post) throw new TRPCError({ code: "NOT_FOUND" });
      await ctx.prisma.post.delete({ where: { id: input.id } });

      // Fire-and-forget audit log
      createAuditLog({
        organizationId: ctx.organizationId,
        userId: (ctx.session.user as any).id,
        action: AUDIT_ACTIONS.POST_DELETED,
        entityType: "Post",
        entityId: input.id,
      }).catch(() => {});

      return { success: true };
    }),

  /**
   * Delete the LIVE post from Facebook / Instagram (2026-11-05) — only what
   * PostAutomation published. Optional `targetIds` limits it to some channels.
   * Queues one background job per channel and returns what was queued; the
   * result per channel appears on the post (metadata.platformDelete).
   */
  deleteFromPlatforms: orgProcedure
    .input(z.object({ postId: z.string(), targetIds: z.array(z.string()).min(1).max(1000).optional() }))
    .mutation(async ({ ctx, input }) => {
      const post = await ctx.prisma.post.findFirst({
        where: { id: input.postId, organizationId: ctx.organizationId },
        select: { id: true },
      });
      if (!post) throw new TRPCError({ code: "NOT_FOUND" });
      return requestPlatformDeletion(ctx.prisma, {
        organizationId: ctx.organizationId,
        userId: (ctx.session.user as any)?.id ?? null,
        postIds: [post.id],
        targetIds: input.targetIds,
      });
    }),

  /**
   * Phase 3 activity management — soft-archive an old post out of the default
   * list. Archiving is a VIEW concern only (archivedAt column), never a
   * status change: SCHEDULED/PUBLISHING posts are blocked because they have
   * live pipeline work in flight (delayed jobs would still publish them,
   * which would look like a bug against an "archived" post).
   */
  archive: orgProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const post = await ctx.prisma.post.findFirst({
        where: { id: input.id, organizationId: ctx.organizationId },
        select: { id: true, status: true, archivedAt: true },
      });
      if (!post) throw new TRPCError({ code: "NOT_FOUND" });
      if (post.status === "SCHEDULED" || post.status === "PUBLISHING") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This post is still scheduled to publish. Cancel or let it publish before archiving.",
        });
      }
      if (post.archivedAt) return { success: true }; // already archived — idempotent

      await ctx.prisma.post.update({
        where: { id: input.id },
        data: { archivedAt: new Date() },
      });

      createAuditLog({
        organizationId: ctx.organizationId,
        userId: (ctx.session.user as any).id,
        action: AUDIT_ACTIONS.POST_UPDATED,
        entityType: "Post",
        entityId: input.id,
        metadata: { archived: true },
      }).catch(() => {});

      return { success: true };
    }),

  /** Undo archive — restores the post to the default list. */
  unarchive: orgProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const post = await ctx.prisma.post.findFirst({
        where: { id: input.id, organizationId: ctx.organizationId },
        select: { id: true },
      });
      if (!post) throw new TRPCError({ code: "NOT_FOUND" });

      await ctx.prisma.post.update({
        where: { id: input.id },
        data: { archivedAt: null },
      });

      createAuditLog({
        organizationId: ctx.organizationId,
        userId: (ctx.session.user as any).id,
        action: AUDIT_ACTIONS.POST_UPDATED,
        entityType: "Post",
        entityId: input.id,
        metadata: { archived: false },
      }).catch(() => {});

      return { success: true };
    }),

  publishNow: orgProcedure
    .input(z.object({ id: z.string(), targetIds: z.array(z.string()).optional() }))
    .mutation(async ({ ctx, input }) => {
      const post = await ctx.prisma.post.findFirst({
        where: { id: input.id, organizationId: ctx.organizationId },
        include: {
          targets: { include: { channel: { select: PUBLIC_CHANNEL_SELECT } } },
          _count: { select: { mediaAttachments: true } },
        },
      });
      if (!post) throw new TRPCError({ code: "NOT_FOUND" });

      // A story needs exactly one image or video. The publish worker is still the
      // backstop (it refuses to invent an AI image for a story), but an upfront
      // message beats a target that fails minutes later.
      // Story-MODE posts only — see the note in post.update. A per-channel picker
      // post (one IG target set to Story beside other platforms) must stay
      // retryable.
      if (isStoryModeMetadata(post.metadata)) {
        const storyError = validateStoryPost({
          channels: post.targets.map((t) => ({
            id: t.channelId,
            platform: t.channel.platform,
            name: t.channel.name,
          })),
          mediaCount: post._count.mediaAttachments,
          scheduling: true,
        });
        if (storyError) throw new TRPCError({ code: "BAD_REQUEST", message: storyError });
      }

      // 🔒 Refuse to publish while ANY parking gate is open (security audit
      // 2026-09-28). This used to check ONLY superText.pendingBurn — a post
      // mid caption fan-out, or HELD because no unique caption could be
      // generated (packages/queue/src/publish-gates.ts), still had every
      // target sitting DRAFT, which the implicit FAILED/DRAFT/SCHEDULED filter
      // below happily picked up: publishNow would push the SHARED caption to
      // every channel right now, the exact outcome the fan-out/hold machinery
      // exists to prevent (the 2026-09-28 240-Facebook-Page incident, reached
      // through this second door). pendingPublishGates is the SAME check the
      // workers use to decide whether a post may be flipped to SCHEDULED.
      // The caption fan-out gates only apply while the post is still DRAFT
      // (a stale flag on a FAILED/CANCELLED post must not block Retry).
      const openGates = gatesBlockingManualPublish(
        post.status,
        pendingPublishGates(post.metadata as Record<string, unknown> | null)
      );
      if (openGates.includes("superText")) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Super text is still being applied to your video. This post will publish automatically as soon as it's ready.",
        });
      }
      if (openGates.includes("captionFanout")) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Unique captions are still being generated for each channel. This post will publish automatically once they're ready.",
        });
      }
      if (openGates.includes("captionFanoutHeld")) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Unique captions couldn't be generated for this post, so it was held. Open the post to retry, or publish with your shared caption instead.",
        });
      }

      // ⚠️ A target whose publish outcome is UNKNOWN (ambiguousAt) must never be
      // re-published from here. On 2026-08-13 this button re-ran a create that
      // Instagram had already completed, and one account ended up with 5 copies
      // of the same reel. The operator clears the flag from the post detail page
      // once they have checked the account — see clearPublishAmbiguity.
      const isAmbiguous = (t: { ambiguousAt?: Date | null }) => t.ambiguousAt != null;

      // Premium platforms: refuse up front rather than queue jobs the worker
      // would fail (the worker checks too, as a backstop).
      await assertPlatformsAllowed(ctx.prisma, ctx.organizationId, post.targets.map((t) => String(t.channel.platform)), ctx.isSuperAdmin);

      // If specific targetIds provided, use those; otherwise use all FAILED/DRAFT/SCHEDULED targets
      // ⚠️ PUBLISHING is excluded as well as PUBLISHED. A mid-flight target has
      // ambiguousAt = null, so the ambiguity guard does not cover it — and this
      // procedure RESETS the status to SCHEDULED, which would make the in-flight
      // target claimable again and let a second job publish it concurrently. The
      // implicit branch never admitted PUBLISHING; the explicit branch did.
      const requested = input.targetIds?.length
        ? post.targets.filter(
            (t) => input.targetIds!.includes(t.id) && t.status !== "PUBLISHED" && t.status !== "PUBLISHING"
          )
        : post.targets.filter((t) => t.status === "FAILED" || t.status === "DRAFT" || t.status === "SCHEDULED");

      const blockedAsAmbiguous = requested.filter(isAmbiguous);
      let targetsToPublish = requested.filter((t) => !isAmbiguous(t));

      if (targetsToPublish.length === 0) {
        // Naming an ambiguous target explicitly is NOT a bypass — say why.
        if (blockedAsAmbiguous.length > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              `${blockedAsAmbiguous.length} channel(s) may already have this post published — the platform never confirmed. ` +
              `Check the account first; if it did not publish, use "It didn't publish" on the channel to allow a retry.`,
          });
        }
        throw new TRPCError({ code: "BAD_REQUEST", message: "No eligible channels to publish." });
      }
      if (blockedAsAmbiguous.length > 0) {
        console.warn(`[publishNow] skipped ${blockedAsAmbiguous.length} ambiguous target(s) on post ${post.id}`);
      }

      // TikTok: a target is only published with the user's own choices and
      // exactly one video. Checked over the targets about to publish, BEFORE any
      // status flips. The media lookup only runs when a TikTok target is in the set.
      const publishChannels = targetsToPublish.map((t) => ({
        id: t.channelId,
        platform: t.channel.platform as string,
        name: t.channel.name,
      }));
      if (hasTikTokChannel(publishChannels)) {
        const attached = await ctx.prisma.postMedia.findMany({
          where: { postId: post.id },
          select: { media: { select: { fileType: true } } },
        });
        const tiktokError = validateTikTokPost({
          channels: publishChannels,
          byChannel: storedTikTokByChannel(post.metadata),
          media: attached.map((a) => ({ fileType: a.media?.fileType })),
          scheduling: true,
          existingPost: true,
        });
        if (tiktokError) throw new TRPCError({ code: "BAD_REQUEST", message: tiktokError });
      }

      await ctx.prisma.post.update({
        where: { id: input.id },
        data: { status: "SCHEDULED", scheduledAt: new Date() },
      });

      await ctx.prisma.postTarget.updateMany({
        where: { id: { in: targetsToPublish.map((t) => t.id) } },
        data: { status: "SCHEDULED", errorMessage: null },
      });

      // ⚠️ jobId is DETERMINISTIC (bucketed). Before this, publishNow passed no
      // jobId at all, so BullMQ assigned a fresh auto-increment id per call and a
      // double-click produced two fully independent jobs — each with attempts: 3.
      // Verified in prod Redis on 2026-08-13: the same target enqueued as jobs
      // 1576349 and 1576351, 81s apart. Keep `priority` UNSET: BullMQ drains the
      // unprioritized wait list first, so no-priority IS the interactive fast lane.
      const enqueuedAt = Date.now();
      for (const target of targetsToPublish) {
        await postPublishQueue.add(
          `publish-now-${target.id}`,
          {
            postId: post.id,
            postTargetId: target.id,
            channelId: target.channelId,
            platform: target.channel.platform,
            organizationId: ctx.organizationId,
          },
          {
            jobId: buildPublishNowJobId(target.id, enqueuedAt),
            delay: 0,
            attempts: 3,
            backoff: { type: "exponential", delay: 30000 },
          }
        );
      }

      return { success: true };
    }),

  /**
   * Operator override: "I checked the account — it did NOT publish."
   *
   * Clears `PostTarget.ambiguousAt`, which re-arms the ordinary retry path (the
   * publish worker's atomic claim requires ambiguousAt IS NULL). This is the ONLY
   * way out of the ambiguous state, and it is deliberately a human decision: the
   * platform could not tell us, so somebody has to look.
   *
   * PUBLISHED targets are refused — their outcome is already known, and clearing
   * a flag there would only invite a duplicate.
   */
  /**
   * The two ways out of a HELD caption fan-out (owner decision 2026-09-28).
   *
   * The worker holds a post — DRAFT, `captionFanout.held = true`, a publish
   * gate — when no unique caption could be generated for ANY channel, instead
   * of publishing the shared caption everywhere (a 240-Page Facebook post came
   * within minutes of that). A held post must never be a dead end, so both of
   * these are reachable from the post page.
   *
   * Both are a compare-and-set on the held flag: `updateMany` whose WHERE
   * requires it to still be true, so two clicks can never queue two AI runs or
   * flip the post twice.
   */
  retryUniqueCaptions: orgProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { post, meta, fanout } = await loadHeldFanoutPost(ctx, input.id);
      const attempt = (Number(fanout.retries) || 0) + 1;
      // A fresh run from a clean slate: the worker only regenerates targets whose
      // override is still NULL, so captions written by an earlier partial run stay.
      const next = { ...meta, captionFanout: { requested: true, pendingSchedule: true, retries: attempt } };
      await claimHeldFanout(ctx, post.id, next);

      const jobId = captionFanoutRetryJobId(post.id, attempt);
      try {
        await captionFanoutQueue.add(jobId, { postId: post.id, organizationId: ctx.organizationId }, { jobId });
      } catch (err) {
        // Put the hold back: "pending" with no job behind it would sit forever.
        console.error(`[retryUniqueCaptions] could not queue ${jobId}:`, err);
        await ctx.prisma.post.update({ where: { id: post.id }, data: { metadata: meta as any } }).catch(() => {});
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Couldn't start the retry. Please try again in a moment.",
        });
      }
      return { retrying: true, attempt };
    }),

  releaseWithSharedCaption: orgProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { post, meta, fanout } = await loadHeldFanoutPost(ctx, input.id);
      const now = new Date().toISOString();
      const next = {
        ...meta,
        captionFanout: {
          ...fanout,
          held: false,
          pendingSchedule: false,
          degraded: true,
          reason: SHARED_CAPTION_CHOSEN_REASON,
          releasedAt: now,
          completedAt: now,
        },
      };
      await claimHeldFanout(ctx, post.id, next);

      // The SAME gate the workers use: it re-reads the row, refuses while a
      // super-text burn is pending (that worker flips it when the burn lands),
      // and flips targets before the post.
      const scheduled = await flipParkedPostIfReady(ctx.prisma as any, post.id, ctx.organizationId);
      return { scheduled, waitingForVideo: !scheduled && meta.superText?.pendingBurn === true };
    }),

  clearPublishAmbiguity: orgProcedure
    .input(z.object({ id: z.string(), targetIds: z.array(z.string()).min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      const post = await ctx.prisma.post.findFirst({
        where: { id: input.id, organizationId: ctx.organizationId },
        include: { targets: true },
      });
      if (!post) throw new TRPCError({ code: "NOT_FOUND" });

      // IDOR guard: every supplied id must belong to THIS post (which is already
      // org-scoped above). Mirrors assertChannelsOwned in spirit.
      const byId = new Map(post.targets.map((t) => [t.id, t]));
      const resolved = input.targetIds.map((id) => byId.get(id));
      if (resolved.some((t) => !t)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "One or more channels do not belong to this post." });
      }
      if (resolved.some((t) => t!.status === "PUBLISHED")) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "That channel is already published — there is nothing to retry.",
        });
      }

      // A TikTok target keeps its publish_id checkpoint, MARKED as cleared
      // (2026-10-28) — never deleted. Retry still resumes THAT publish: still
      // processing ⇒ wait, live after all ⇒ adopt. Only when TikTok itself says
      // it can no longer report on the publish_id does the mark let the provider
      // post afresh. Deleting it made Retry post a second copy of a video that
      // was still processing — or private, so invisible from outside the
      // creator's login — and TikTok has no delete API.
      //
      // Atomic and conditional on the row STILL being parked: a second click
      // from a stale page must not mark the fresh checkpoint an in-flight retry
      // has just written. Runs BEFORE the park is lifted, for the same reason.
      const clearedAt = new Date().toISOString();
      for (const t of resolved) {
        const md = (t!.metadata ?? null) as Record<string, unknown> | null;
        const hasCheckpoint = !!md && typeof md === "object" && !Array.isArray(md) && !!md[TIKTOK_CHECKPOINT_KEY];
        if (!t!.ambiguousAt || !hasCheckpoint) continue;
        await ctx.prisma.$executeRaw`UPDATE "PostTarget" SET "metadata" = jsonb_set("metadata", '{tiktokPublish,clearedAt}', to_jsonb(${clearedAt}::text)) WHERE "id" = ${t!.id} AND "ambiguousAt" IS NOT NULL AND jsonb_typeof("metadata"->'tiktokPublish') = 'object'`;
      }

      const res = await ctx.prisma.postTarget.updateMany({
        where: { id: { in: input.targetIds }, postId: post.id },
        // errorMessage is cleared too: markTargetAmbiguous writes the ambiguity
        // prose to BOTH errorMessage and ambiguousReason, so leaving it behind
        // makes the same text reappear in the RED failure banner — pointing at an
        // "It didn't publish" button that has just disappeared.
        data: { ambiguousAt: null, ambiguousReason: null, errorMessage: null },
      });

      // This is the ONLY action that authorises re-posting content which may
      // already be live, so it is recorded like every other mutation here.
      createAuditLog({
        organizationId: ctx.organizationId,
        userId: (ctx.session.user as any).id,
        action: AUDIT_ACTIONS.POST_UPDATED,
        entityType: "Post",
        entityId: input.id,
        metadata: { publishAmbiguityCleared: input.targetIds, cleared: res.count },
      }).catch(() => {});

      return { cleared: res.count };
    }),

  /** Recent post target activity for the activity feed */
  recentActivity: orgProcedure
    .input(z.object({ limit: z.number().min(1).max(50).default(20) }))
    .query(async ({ ctx, input }) => {
      const targets = await ctx.prisma.postTarget.findMany({
        where: {
          post: { organizationId: ctx.organizationId },
          // Exclude pure drafts — only show targets that have been acted on
          status: { not: "DRAFT" },
        },
        include: {
          channel: { select: { name: true, platform: true } },
          post: { select: { content: true, scheduledAt: true } },
        },
        orderBy: { updatedAt: "desc" },
        take: input.limit,
      });

      return targets.map((t) => ({
        id: t.id,
        postId: t.postId,
        status: t.status,
        platform: t.channel.platform,
        channelName: t.channel.name,
        content: t.post.content?.slice(0, 100),
        errorMessage: t.errorMessage,
        publishedAt: t.publishedAt,
        scheduledAt: t.post.scheduledAt,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      }));
    }),

  /** Generate Instagram carousel slides from text content */
  generateCarousel: orgProcedure
    .use(createRateLimitMiddleware(carouselRateLimiter))
    .input(
      z.object({
        content: z.string().min(10).max(10000),
        slideCount: z.number().min(3).max(10).default(6),
        channelName: z.string().default(""),
        channelHandle: z.string().default(""),
        channelLogoUrl: z.string().optional(),
        theme: z.enum(["dark", "light", "gradient"]).default("dark"),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // Security audit 2026-09-28: up to 10 AI images per call. Checked against
      // the WHOLE batch — enforcePlanLimit's `current < limit` would let a
      // 10-slide carousel through on one image of headroom.
      const usage = await checkUsageLimit(ctx.organizationId, "aiImagesPerMonth", ctx.isSuperAdmin);
      if (usage.limit !== -1 && usage.current + input.slideCount > usage.limit) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `Plan limit reached: ${usage.planName} plan allows ${usage.limit} AI images this month (currently ${usage.current}, this carousel would add ${input.slideCount}). Upgrade your plan or generate fewer slides.`,
        });
      }

      const { generateContent, generateImage: generateGeminiImage, generateCarouselImages } = await import("@postautomation/ai");
      const userId = (ctx.session.user as any).id as string;

      // S3 helpers
      function getS3() {
        return new S3Client({
          region: process.env.S3_REGION || "us-east-1",
          endpoint: process.env.S3_ENDPOINT || undefined,
          forcePathStyle: true,
          credentials: {
            accessKeyId: process.env.S3_ACCESS_KEY_ID || process.env.S3_ACCESS_KEY || "",
            secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || process.env.S3_SECRET_KEY || "",
          },
        });
      }
      const bucket = process.env.S3_BUCKET || "postautomation-media";
      function getPublicUrl(key: string): string {
        if (process.env.S3_PUBLIC_URL) return `${process.env.S3_PUBLIC_URL}/${key}`;
        return `${process.env.S3_ENDPOINT || "https://s3.amazonaws.com"}/${bucket}/${key}`;
      }

      async function uploadAndCreateMedia(imageBase64: string, mimeType: string, prefix: string, aiGenerated: boolean) {
        const s3 = getS3();
        const ext = mimeType.includes("png") ? "png" : "jpg";
        const contentType = mimeType.includes("png") ? "image/png" : "image/jpeg";
        const key = `carousel/${prefix}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.${ext}`;
        const buf = Buffer.from(imageBase64, "base64");
        await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: buf, ContentType: contentType }));
        const url = getPublicUrl(key);
        const media = await ctx.prisma.media.create({
          data: {
            organizationId: ctx.organizationId,
            uploadedById: userId,
            // The aiImagesPerMonth counter counts Media rows whose fileName
            // starts with "ai-" (plan-limit.middleware.ts). Template slides
            // are not AI images and stay un-prefixed.
            fileName: `${aiGenerated ? "ai-" : ""}carousel-slide-${prefix}.${ext}`,
            fileType: contentType,
            fileSize: buf.length,
            url,
          },
        });
        return { url, mediaId: media.id };
      }

      // 1. Break content into carousel slides via AI
      console.log(`[Carousel] Generating ${input.slideCount} slide outlines from content...`);
      const slidePrompt = `Analyze this content and break it into exactly ${input.slideCount - 2} key points for an Instagram carousel post.

Content: ${input.content.slice(0, 5000)}

Return a JSON array of objects with "title" (short, 3-6 words) and "body" (1-2 sentences, max 120 chars each).
Example: [{"title": "Key Insight", "body": "The main takeaway explained simply."}]

Return ONLY the JSON array, no other text.`;

      let slideData: Array<{ title: string; body: string }> = [];
      try {
        // Resilient chain: 'gemini' was hardcoded — during the Google billing
        // hold carousels silently degraded to the dumb text-split fallback.
        // Default chain since 2026-10-09: deepseek first.
        const { withTextProviderFallback } = await import("@postautomation/ai");
        const slideResponse = await withTextProviderFallback(undefined, (p) =>
          generateContent({
            provider: p as any,
            platform: "INSTAGRAM",
            userPrompt: slidePrompt,
            tone: "professional",
          }),
        );
        const cleaned = slideResponse.replace(/```json\s*/g, "").replace(/```\s*/g, "").trim();
        const arrMatch = cleaned.match(/\[[\s\S]*\]/);
        // Capped: the quota above was checked against input.slideCount images,
        // and the model can return more points than it was asked for.
        if (arrMatch) slideData = (JSON.parse(arrMatch[0]) as typeof slideData).slice(0, input.slideCount - 2);
      } catch (e) {
        console.warn(`[Carousel] AI slide generation failed, using fallback:`, (e as Error).message);
      }

      // Fallback: split content into chunks
      if (slideData.length === 0) {
        const sentences = input.content.split(/[.!?]+/).filter((s) => s.trim().length > 15);
        slideData = sentences.slice(0, input.slideCount - 2).map((s, i) => ({
          title: `Point ${i + 1}`,
          body: s.trim().slice(0, 120),
        }));
      }

      // 2. Build all slides: cover + content + CTA
      const headline = input.content.split("\n")[0]?.slice(0, 80) || "Key Insights";
      const handle = input.channelHandle || input.channelName || "channel";
      const channelName = input.channelName || "Channel";
      const allSlides = [
        { type: "cover", title: headline, body: "" },
        ...slideData.map((d) => ({ type: "content", title: d.title, body: d.body })),
        { type: "cta", title: "Follow for More", body: `@${handle}` },
      ];

      console.log(`[Carousel] Generating ${allSlides.length} AI carousel images...`);

      // 3. Generate AI images one at a time with delay to avoid Gemini rate limits
      const DELAY_BETWEEN_SLIDES = 4000; // 4s between each slide
      const slideImages: Array<{ imageBase64: string; mimeType: string; aiGenerated: boolean } | null> = [];

      const slidePrompts = allSlides.map((slide, i) => {
        if (slide.type === "cover") {
          return `Create a professional Instagram carousel COVER slide image.
Topic: "${slide.title}"
Channel: "${channelName}"
Style: Bold headline text "${slide.title.slice(0, 60)}" with dramatic background. Modern typography, vibrant colors, 4:5 portrait ratio. Premium social media design.`;
        } else if (slide.type === "cta") {
          return `Create an Instagram carousel CTA slide image.
Large centered text: "Follow for More"
Handle: @${handle}
Style: Clean minimal design, bold typography, 4:5 portrait ratio.`;
        } else {
          return `Create an Instagram carousel content slide image (slide ${i + 1} of ${allSlides.length}).
Heading: "${slide.title}"
Body text: "${slide.body}"
Style: Clean readable typography, visual hierarchy, 4:5 portrait ratio. Professional social media design.`;
        }
      });

      for (let i = 0; i < slidePrompts.length; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, DELAY_BETWEEN_SLIDES));
        let success = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            if (attempt > 0) {
              const backoff = 5000 * (attempt + 1); // 10s, 15s
              console.log(`[Carousel] Retrying slide ${i + 1} (attempt ${attempt + 1}) after ${backoff}ms...`);
              await new Promise((r) => setTimeout(r, backoff));
            }
            console.log(`[Carousel] Generating slide ${i + 1}/${slidePrompts.length}...`);
            const result = await generateGeminiImage({ prompt: slidePrompts[i]!, aspectRatio: "3:4" });
            slideImages.push({ imageBase64: result.imageBase64, mimeType: result.mimeType, aiGenerated: true });
            console.log(`[Carousel] Slide ${i + 1} generated successfully`);
            success = true;
            break;
          } catch (e) {
            console.warn(`[Carousel] Slide ${i + 1} attempt ${attempt + 1} failed:`, (e as Error).message);
          }
        }
        if (!success) {
          console.warn(`[Carousel] Slide ${i + 1} failed after 3 attempts, skipping`);
          slideImages.push(null);
        }
      }

      // 4. Fallback: if Gemini AI failed for all/most slides, use Puppeteer HTML templates
      const successCount = slideImages.filter((s) => s !== null).length;
      if (successCount < Math.ceil(allSlides.length / 2)) {
        console.log(`[Carousel] Only ${successCount}/${allSlides.length} AI slides succeeded — falling back to Puppeteer templates`);
        try {
          const carouselResult = await generateCarouselImages({
            slides: allSlides.map((s) => ({
              type: s.type as "cover" | "content" | "cta",
              title: s.title,
              body: s.body,
            })),
            channelName,
            handle,
            theme: input.theme,
          });
          // Replace all slide images with Puppeteer results
          slideImages.length = 0;
          for (const slide of carouselResult.slides) {
            slideImages.push({ imageBase64: slide.imageBase64, mimeType: slide.mimeType, aiGenerated: false });
          }
          console.log(`[Carousel] Puppeteer fallback generated ${carouselResult.slides.length} slides`);
        } catch (puppeteerErr) {
          console.warn(`[Carousel] Puppeteer fallback also failed:`, (puppeteerErr as Error).message);
        }
      }

      // Upload successful slides to S3
      const mediaItems: Array<{ url: string; mediaId: string }> = [];
      for (let i = 0; i < slideImages.length; i++) {
        const slide = slideImages[i];
        if (!slide) continue;
        const result = await uploadAndCreateMedia(slide.imageBase64, slide.mimeType, `slide-${i + 1}`, slide.aiGenerated);
        mediaItems.push(result);
      }

      if (mediaItems.length === 0) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to generate carousel images. Check GOOGLE_GEMINI_API_KEY or try with fewer slides.",
        });
      }

      console.log(`[Carousel] Generated ${mediaItems.length}/${allSlides.length} slides successfully`);
      return {
        slides: mediaItems,
        slideCount: mediaItems.length,
        slideOutlines: allSlides.map((s) => ({ type: s.type, title: s.title, body: s.body })),
      };
    }),
});
