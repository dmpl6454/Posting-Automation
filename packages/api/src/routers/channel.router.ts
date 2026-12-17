import { assertPlatformsAllowed } from "../lib/platform-gate";
import { platformAccess, isPremiumPlatform, canUsePlatform } from "@postautomation/db/src/platform-access";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { createRouter, orgProcedure } from "../trpc";
import { insightsInvalidatingOrgProcedure } from "../lib/cached-procedure";
import { avatarCacheQueue, readPublishSessionDead } from "@postautomation/queue";
import {
  getSocialProvider,
  getSupportedPlatforms,
  signState,
  isMetaPlatform,
  resolveMetaCredentials,
  userHostFetch,
} from "@postautomation/social";
import { channelSiteUrl } from "../lib/wordpress-article";
import { createRateLimitMiddleware } from "../middleware/rate-limit.middleware";
import { wordpressTaxonomyRateLimiter } from "../middleware/rate-limit";
import { resolveChannelErrorsOnReconnect, DISCONNECTED_TOKEN } from "@postautomation/db";
import { createAuditLog, AUDIT_ACTIONS } from "../lib/audit";
import { evaluateChannelInsightsStatus } from "../lib/insights-health";
import { PUBLIC_CHANNEL_SELECT, toPublicChannel } from "../lib/public-channel";
import { enforcePlanLimit } from "../middleware/plan-limit.middleware";
import {
  TOKEN_PLATFORMS,
  TOKEN_PLATFORM_SPECS,
  validateAndBuildChannel,
  type TokenPlatform,
} from "../lib/channel-token-validators";

// OAuth platforms that require <PLATFORM>_CLIENT_ID and <PLATFORM>_CLIENT_SECRET
// env vars before the Connect button can do anything useful. Used by the
// `platformAuthInfo` query so the UI can show a "Setup required" state
// instead of a misleading Connect button.
const OAUTH_PLATFORMS = [
  "TWITTER",
  "LINKEDIN",
  "FACEBOOK",
  "INSTAGRAM",
  "REDDIT",
  "YOUTUBE",
  "TIKTOK",
  "PINTEREST",
  "THREADS",
  "SLACK",
] as const;

const TOKEN_PLATFORM_SET = new Set<string>(TOKEN_PLATFORMS);

export const channelRouter = createRouter({
  list: orgProcedure.query(async ({ ctx }) => {
    const channels = await ctx.prisma.channel.findMany({
      // Disconnected channels are soft-deleted: hidden here (the user removed
      // them) while their post history survives for Insights.
      where: { organizationId: ctx.organizationId, disconnectedAt: null },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        platform: true,
        name: true,
        username: true,
        avatar: true,
        isActive: true,
        tokenExpiresAt: true,
        createdAt: true,
        // Read for insightsHealth only — deliberately NOT forwarded to the client
        // raw (it carries provider internals like igUserId / orgId / instance).
        metadata: true,
        // Read only to match the dead-session record to the CURRENT token
        // (fingerprint compare). Never forwarded.
        accessToken: true,
      },
    });
    // Additive field: whether this channel's stored token still lets the platform
    // report analytics. Written by the analytics-sync worker from the Graph errors
    // it already observes (see apps/worker/src/lib/channel-insights-health.ts),
    // so it costs no extra API calls here. Drives the "Reconnect" affordance —
    // otherwise a dead token is silently indistinguishable from zero engagement.
    return channels.map(({ metadata, accessToken, ...c }) => ({
      ...c,
      insightsHealth: evaluateChannelInsightsStatus(metadata),
      // Meta ended this token's session (error 190, e.g. subcode 460): posts to
      // it fail without calling Meta until the channel is reconnected.
      publishBlocked: readPublishSessionDead(metadata, accessToken, c.platform) !== null,
    }));
  }),

  recentlyUsed: orgProcedure.query(async ({ ctx }) => {
    // Get channel IDs from the most recent post targets (last 30 days)
    const recentTargets = await ctx.prisma.postTarget.findMany({
      where: {
        post: { organizationId: ctx.organizationId },
        createdAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
      },
      select: { channelId: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    // Deduplicate: keep first occurrence (most recent) of each channel
    const seen = new Set<string>();
    const orderedIds: string[] = [];
    for (const t of recentTargets) {
      if (!seen.has(t.channelId)) {
        seen.add(t.channelId);
        orderedIds.push(t.channelId);
      }
    }
    return orderedIds;
  }),

  supportedPlatforms: orgProcedure.query(() => {
    return getSupportedPlatforms().map((platform) => {
      const provider = getSocialProvider(platform);
      return {
        platform,
        displayName: provider.displayName,
        constraints: provider.constraints,
      };
    });
  }),

  /**
   * Per-platform connection info — tells the UI how to wire the Connect
   * button. For OAuth platforms, returns whether the operator has set
   * CLIENT_ID/SECRET env vars. For token platforms, returns the field spec
   * the dialog should render.
   */
  /**
   * Categories and tags of a connected self-hosted WordPress site, for Compose's
   * Article mode (2026-10-04). Read-only. The channel row is loaded with a
   * DIRECT findUnique (the only shape that decrypts `accessToken`) and its org
   * re-checked; the site is contacted through userHostFetch only (it is a server
   * the user named — see user-host-fetch.ts). Errors carry fixed text, never the
   * site's reply.
   */
  wordpressTaxonomies: orgProcedure
    .use(createRateLimitMiddleware(wordpressTaxonomyRateLimiter))
    .input(z.object({ channelId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const channel = await ctx.prisma.channel.findUnique({ where: { id: input.channelId } });
      if (!channel || channel.organizationId !== ctx.organizationId || channel.disconnectedAt) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Channel not found" });
      }
      if (channel.platform !== "WORDPRESS") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Categories and tags are available for WordPress sites only." });
      }
      const siteUrl = channelSiteUrl(channel.metadata);
      if (!siteUrl) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Reconnect this WordPress site to load its categories and tags." });
      }
      const headers = { Authorization: `Basic ${channel.accessToken}` };
      const load = async (kind: "categories" | "tags") => {
        let res: Response;
        try {
          res = await userHostFetch(
            `${siteUrl}/wp-json/wp/v2/${kind}?per_page=100&orderby=count&order=desc&_fields=id,name,parent,count`,
            { headers, timeoutMs: 15_000, maxResponseBytes: 2 * 1024 * 1024 }
          );
        } catch {
          throw new TRPCError({ code: "BAD_GATEWAY", message: "Couldn't reach the WordPress site to load its categories and tags." });
        }
        if (res.status === 401 || res.status === 403) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "WordPress rejected the saved credentials. Reconnect this site." });
        }
        if (!res.ok) {
          throw new TRPCError({ code: "BAD_GATEWAY", message: "The WordPress site could not list its categories and tags." });
        }
        const data: unknown = await res.json().catch(() => null);
        if (!Array.isArray(data)) return [];
        return data
          .filter((t: any) => t && typeof t.id === "number" && typeof t.name === "string")
          .map((t: any) => ({
            id: t.id as number,
            name: t.name as string,
            parent: typeof t.parent === "number" ? (t.parent as number) : 0,
            count: typeof t.count === "number" ? (t.count as number) : 0,
          }));
      };
      const [categories, tags] = await Promise.all([load("categories"), load("tags")]);
      return { channelId: channel.id, siteName: channel.name, siteUrl, categories, tags };
    }),

  platformAuthInfo: orgProcedure.query(async ({ ctx }) => {
    // Meta platforms are "configured" only if the app THIS ORG connects
    // through is configured — an org pinned to an app whose credentials are
    // missing must show "Setup required", not a Connect button that throws.
    const org = await ctx.prisma.organization.findUnique({
      where: { id: ctx.organizationId },
      select: { metaAppId: true, plan: true, trialEndsAt: true },
    });
    // Premium-platform gate: `premium` marks non-Meta platforms, `locked` says
    // this workspace can't connect them right now (UI shows an upgrade badge).
    const access = platformAccess(
      { plan: org?.plan ?? "FREE", trialEndsAt: org?.trialEndsAt ?? null },
      { isSuperAdmin: ctx.isSuperAdmin }
    );

    return getSupportedPlatforms().map((platform) => {
      const provider = getSocialProvider(platform);
      const platformKey = String(platform);
      const gate = {
        premium: isPremiumPlatform(platformKey),
        locked: !canUsePlatform(platformKey, access),
      };

      if (TOKEN_PLATFORM_SET.has(platformKey)) {
        const spec = TOKEN_PLATFORM_SPECS[platformKey as TokenPlatform];
        return {
          platform,
          displayName: provider.displayName,
          authType: "token" as const,
          configured: true,
          description: spec.description,
          helpUrl: spec.helpUrl,
          helpLinkLabel: spec.helpLinkLabel ?? null,
          steps: spec.steps,
          features: spec.features ?? null,
          fields: spec.fields,
          ...gate,
        };
      }

      // Default: OAuth platform — check that env vars are set. Meta platforms
      // resolve through the registry so the answer reflects the org's app;
      // every other platform keeps the plain env read unchanged.
      const configured = isMetaPlatform(platformKey)
        ? resolveMetaCredentials(platformKey, org?.metaAppId) !== null
        : Boolean(
            process.env[`${platformKey}_CLIENT_ID`] && process.env[`${platformKey}_CLIENT_SECRET`]
          );
      return {
        platform,
        displayName: provider.displayName,
        authType: "oauth" as const,
        configured,
        description: configured
          ? "Click Connect to authorize via the official sign-in flow."
          : "OAuth credentials not configured — see docs/OAUTH_SETUP.md.",
        helpUrl: null,
        helpLinkLabel: null,
        steps: [] as string[],
        features: null,
        fields: [] as never[],
        ...gate,
      };
    });
  }),

  getOAuthUrl: orgProcedure
    .input(z.object({ platform: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // Enforce plan limit for connected channels
      await enforcePlanLimit(ctx.organizationId, "channels", ctx.isSuperAdmin);
      // Premium platforms need a paid plan or an active trial (Meta stays free).
      await assertPlatformsAllowed(ctx.prisma, ctx.organizationId, [input.platform], ctx.isSuperAdmin);

      const provider = getSocialProvider(input.platform as any);

      // SECURITY: state must be unforgeable. We sign an HMAC token that
      // binds {organizationId, userId} together with a TTL so the OAuth
      // callback can verify (a) the state was issued by us and not crafted
      // by an attacker, (b) the user completing the flow is the same user
      // who started it, and (c) the org binding hasn't been swapped.
      const userId = (ctx.session.user as any).id as string;

      // SECURITY: pin the signed OAuth state to a *validated* membership.
      // Defense-in-depth — orgProcedure already rejects non-members after the
      // hard-isolation change, but connecting a channel writes a Channel row
      // bound to ctx.organizationId, so we re-verify here with a connect-
      // specific error. No superadmin carve-out (hard isolation, no
      // connect-on-behalf): a superadmin may only connect channels for orgs
      // they are a real member of.
      const membership = await ctx.prisma.organizationMember.findUnique({
        where: {
          userId_organizationId: { userId, organizationId: ctx.organizationId },
        },
      });
      if (!membership) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "You are not a member of this workspace; switch workspaces to connect a channel here.",
        });
      }

      const platformEnvPrefix = input.platform.toUpperCase();

      // ── Meta app selection (FACEBOOK/INSTAGRAM only) ───────────────────────
      // Which Meta app this org connects through. NULL org setting = the
      // legacy app, i.e. byte-identical to the pre-multi-app behaviour. Every
      // OTHER platform keeps the exact `${PREFIX}_CLIENT_ID` read below.
      let clientId: string | undefined;
      let clientSecret: string | undefined;
      let metaAppId: string | undefined;

      if (isMetaPlatform(platformEnvPrefix)) {
        const org = await ctx.prisma.organization.findUnique({
          where: { id: ctx.organizationId },
          select: { metaAppId: true },
        });
        const creds = resolveMetaCredentials(platformEnvPrefix, org?.metaAppId);
        if (!creds) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: org?.metaAppId
              ? `This workspace is pinned to Meta app ${org.metaAppId}, which is not configured on this server. Contact support.`
              : `${input.platform} is not configured by the administrator. Please contact support.`,
          });
        }
        clientId = creds.clientId;
        clientSecret = creds.clientSecret;
        // Pin the RESOLVED app into the signed state so the callback exchanges
        // the code against this exact app — never a re-derived value.
        metaAppId = creds.appId;
      } else {
        clientId = process.env[`${platformEnvPrefix}_CLIENT_ID`];
        clientSecret = process.env[`${platformEnvPrefix}_CLIENT_SECRET`];
      }

      // Fix #19: surface missing env vars before attempting OAuth redirect
      if (!clientId || !clientSecret) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${input.platform} is not configured by the administrator. Please contact support.`,
        });
      }

      const signedState = signState({
        organizationId: ctx.organizationId,
        userId,
        metaAppId,
      });

      const config = {
        clientId,
        clientSecret,
        callbackUrl: `${process.env.APP_URL}/api/oauth/callback/${input.platform.toLowerCase()}`,
        scopes: getDefaultScopes(input.platform),
      };

      try {
        const url = await provider.getOAuthUrl(config, signedState);
        return { url, state: signedState };
      } catch (err: any) {
        console.error(`[channel.getOAuthUrl] ${input.platform} failed:`, err.message);
        throw err;
      }
    }),

  /**
   * Telegram-only: given a bot token, return the list of chats the bot has
   * recently seen messages in. Lets the user pick a chat from a dropdown
   * instead of hunting for a numeric chat ID.
   *
   * Telegram's getUpdates returns ~24 hours of recent updates. The user must
   * add the bot to a channel/group as admin AND post a message there for
   * the chat to appear here.
   */
  detectTelegramChats: orgProcedure
    .input(z.object({ botToken: z.string().min(1) }))
    .mutation(async ({ input }) => {
      const botToken = input.botToken.trim();
      if (!/^\d{6,}:[A-Za-z0-9_-]{20,}$/.test(botToken)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "That doesn't look like a Telegram bot token. Format: 123456789:ABCdef...",
        });
      }

      // Verify the token works at all
      const meRes = await fetch(`https://api.telegram.org/bot${botToken}/getMe`);
      const meData: any = await meRes.json().catch(() => null);
      if (!meRes.ok || !meData?.ok) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Telegram rejected that bot token. Double-check it by sending /mybots to @BotFather.",
        });
      }

      const updatesRes = await fetch(
        `https://api.telegram.org/bot${botToken}/getUpdates?allowed_updates=${encodeURIComponent(
          JSON.stringify(["message", "edited_message", "channel_post", "edited_channel_post", "my_chat_member"])
        )}`
      );
      const updatesData: any = await updatesRes.json().catch(() => null);

      if (!updatesRes.ok || !updatesData?.ok) {
        // 409 Conflict means a webhook is currently set on the bot — getUpdates won't work
        if (updatesData?.error_code === 409) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "This bot has a webhook set, which blocks chat detection. Either delete the webhook (DM @BotFather → /mybots → your bot → Edit Webhook → Remove Webhook) or enter the chat ID manually.",
          });
        }
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Telegram returned an error fetching chats. Try again in a moment.",
        });
      }

      const updates: any[] = updatesData.result ?? [];
      const seen = new Map<
        string,
        { id: string; title: string; type: string; username: string | null }
      >();
      for (const u of updates) {
        const chat =
          u.message?.chat ??
          u.channel_post?.chat ??
          u.edited_message?.chat ??
          u.edited_channel_post?.chat ??
          u.my_chat_member?.chat;
        if (!chat?.id) continue;
        const id = String(chat.id);
        if (seen.has(id)) continue;
        const title: string =
          chat.title ||
          [chat.first_name, chat.last_name].filter(Boolean).join(" ") ||
          (chat.username ? `@${chat.username}` : `Chat ${id}`);
        seen.set(id, {
          id,
          title,
          type: chat.type as string,
          username: (chat.username as string | undefined) ?? null,
        });
      }

      return {
        botUsername: meData.result.username as string,
        botName: (meData.result.first_name as string) || meData.result.username,
        chats: Array.from(seen.values()),
      };
    }),

  /**
   * Connect a token-based platform (Telegram bot, Discord webhook, Bluesky
   * app password, Mastodon access token, WordPress app password, etc).
   *
   * Validates the credentials by calling the platform's own API, then
   * upserts the Channel row. No OAuth redirect — the dialog stays in-app.
   */
  connectWithToken: insightsInvalidatingOrgProcedure
    .input(
      z.object({
        platform: z.enum(TOKEN_PLATFORMS as readonly [string, ...string[]]),
        credentials: z.record(z.string()),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await enforcePlanLimit(ctx.organizationId, "channels", ctx.isSuperAdmin);
      await assertPlatformsAllowed(ctx.prisma, ctx.organizationId, [input.platform], ctx.isSuperAdmin);

      const validated = await validateAndBuildChannel(
        input.platform as TokenPlatform,
        input.credentials
      );

      const channel = await ctx.prisma.channel.upsert({
        where: {
          organizationId_platform_platformId: {
            organizationId: ctx.organizationId,
            platform: input.platform as any,
            platformId: validated.platformId,
          },
        },
        create: {
          organizationId: ctx.organizationId,
          platform: input.platform as any,
          platformId: validated.platformId,
          name: validated.name,
          username: validated.username,
          avatar: validated.avatar,
          accessToken: validated.accessToken,
          refreshToken: validated.refreshToken ?? null,
          tokenExpiresAt: validated.tokenExpiresAt ?? null,
          scopes: validated.scopes,
          metadata: validated.metadata as any,
          isActive: true,
        },
        update: {
          accessToken: validated.accessToken,
          refreshToken: validated.refreshToken ?? null,
          tokenExpiresAt: validated.tokenExpiresAt ?? null,
          scopes: validated.scopes,
          metadata: validated.metadata as any,
          name: validated.name,
          username: validated.username,
          avatar: validated.avatar,
          isActive: true,
          // Revive a disconnected row (the soft delete), as every OAuth upsert does.
          disconnectedAt: null,
        },
      });

      // Fresh credentials → clear this channel's open token/auth monitoring errors.
      await resolveChannelErrorsOnReconnect(ctx.prisma as any, channel.id);

      createAuditLog({
        organizationId: ctx.organizationId,
        userId: (ctx.session.user as any).id,
        action: AUDIT_ACTIONS.CHANNEL_CONNECTED,
        entityType: "Channel",
        entityId: channel.id,
        metadata: {
          platform: input.platform,
          name: validated.name,
          method: "token",
        },
      }).catch((err) => {
        console.error("audit_log_write_failed", {
          err: err?.message,
          action: AUDIT_ACTIONS.CHANNEL_CONNECTED,
        });
      });

      // The row was just upserted with the credentials the caller supplied; the
      // client needs none of them back.
      return toPublicChannel(channel);
    }),

  disconnect: insightsInvalidatingOrgProcedure
    .input(z.object({ channelId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const channel = await ctx.prisma.channel.findFirst({
        where: { id: input.channelId, organizationId: ctx.organizationId },
      });
      if (!channel) throw new TRPCError({ code: "NOT_FOUND" });
      // SOFT DELETE (2026-08-06). This used to be `channel.delete`, which — via
      // PostTarget's onDelete: Cascade — permanently destroyed every record of
      // posts sent to this channel plus its entire Insights history, and orphaned
      // its AnalyticsSnapshot rows forever. Tokens are cleared so a disconnected
      // channel retains no usable credentials, while the rows (and therefore the
      // history) survive. Reconnecting the same account revives this row.
      await ctx.prisma.channel.update({
        where: { id: input.channelId },
        data: {
          disconnectedAt: new Date(),
          isActive: false,
          accessToken: DISCONNECTED_TOKEN,
          refreshToken: null,
        },
      });

      // Fire-and-forget audit log
      createAuditLog({
        organizationId: ctx.organizationId,
        userId: (ctx.session.user as any).id,
        action: AUDIT_ACTIONS.CHANNEL_DISCONNECTED,
        entityType: "Channel",
        entityId: input.channelId,
        metadata: { platform: channel.platform, name: channel.name },
      }).catch(() => {});

      return { success: true };
    }),

  bulkDisconnect: insightsInvalidatingOrgProcedure
    .input(z.object({ channelIds: z.array(z.string()).min(1).max(100) }))
    .mutation(async ({ ctx, input }) => {
      // Fetch the to-be-disconnected channels scoped to the org (audit + count)
      const channels = await ctx.prisma.channel.findMany({
        where: { id: { in: input.channelIds }, organizationId: ctx.organizationId },
        select: { id: true, platform: true, name: true },
      });
      // SOFT DELETE — see the note on `disconnect` above. This was `deleteMany`,
      // which cascade-destroyed the post history of up to 100 channels per call
      // (111 such deletions landed in a single 14-minute window on prod).
      const result = await ctx.prisma.channel.updateMany({
        where: {
          id: { in: input.channelIds },
          organizationId: ctx.organizationId,
          disconnectedAt: null,
        },
        data: {
          disconnectedAt: new Date(),
          isActive: false,
          accessToken: DISCONNECTED_TOKEN,
          refreshToken: null,
        },
      });

      // Fire-and-forget audit per deleted channel
      for (const ch of channels) {
        createAuditLog({
          organizationId: ctx.organizationId,
          userId: (ctx.session.user as any).id,
          action: AUDIT_ACTIONS.CHANNEL_DISCONNECTED,
          entityType: "Channel",
          entityId: ch.id,
          metadata: { platform: ch.platform, name: ch.name, bulk: true },
        }).catch(() => {});
      }

      return { deleted: result.count };
    }),

  toggleActive: insightsInvalidatingOrgProcedure
    .input(z.object({ channelId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const channel = await ctx.prisma.channel.findFirst({
        where: { id: input.channelId, organizationId: ctx.organizationId },
      });
      if (!channel) throw new TRPCError({ code: "NOT_FOUND" });
      // ⚠️ Never return the raw row: the db extension decrypts the tokens on
      // write, and this is callable by ANY member of the workspace.
      const updated = await ctx.prisma.channel.update({
        where: { id: input.channelId },
        data: { isActive: !channel.isActive },
        select: PUBLIC_CHANNEL_SELECT,
      });
      return toPublicChannel(updated);
    }),

  /**
   * On-demand: queue an avatar re-cache job for every channel in this org
   * (mirrors analytics.triggerSync). The worker resolves a fresh platform
   * profile picture and pins it to durable S3 storage — fixes expired IG/FB
   * signed CDN avatar URLs without a full reconnect.
   */
  refreshAvatars: orgProcedure.mutation(async ({ ctx }) => {
    const channels = await ctx.prisma.channel.findMany({
      where: { organizationId: ctx.organizationId, isActive: true },
      select: { id: true },
    });

    // Hour-bucket dedupe (one manual refresh per channel per hour). NOTE:
    // BullMQ only allows ':' in custom jobIds when there are EXACTLY three
    // colon-separated segments — hence `manual-{yyyymmddhh}` as ONE segment.
    // `removeOnComplete: { age: 3600 }` keeps a finished job's id alive for the
    // hour so the jobId dedupe actually holds (a bare `true` frees the id the
    // instant the job completes, defeating the throttle on FB/IG Graph reads).
    const hourBucket = new Date().toISOString().slice(0, 13).replace(/[-T]/g, ""); // yyyymmddhh (UTC)

    // Enqueue OFF the request path: the shared queue's Redis connection uses
    // maxRetriesPerRequest:null, so awaiting an add against a degraded Redis
    // would hang the mutation (and the HTTP response) indefinitely. Fire the
    // loop and report the channel count optimistically — the worker log is the
    // source of truth for what actually ran.
    const queued = channels.length;
    void (async () => {
      for (const channel of channels) {
        try {
          await avatarCacheQueue.add(
            `avatar-${channel.id}`,
            { channelId: channel.id },
            {
              jobId: `avatar:${channel.id}:manual-${hourBucket}`,
              removeOnComplete: { age: 3600 },
              removeOnFail: 100,
            }
          );
        } catch (err) {
          console.error(`[refreshAvatars] enqueue failed for channel ${channel.id}:`, err);
        }
      }
    })();

    return { queued };
  }),
});

function getDefaultScopes(platform: string): string[] {
  const scopeMap: Record<string, string[]> = {
    TWITTER: ["tweet.read", "tweet.write", "media.write", "users.read", "offline.access"],
    LINKEDIN: ["openid", "profile", "w_member_social", "w_organization_social", "r_organization_social"],
    // Pinterest: boards:read/boards:write let the connect pick (or create) the
    // board Pins go to; pins:write publishes. Without these the OAuth URL asked
    // for NO scopes and publishing could never work.
    PINTEREST: ["user_accounts:read", "boards:read", "boards:write", "pins:read", "pins:write"],
    // `email` intentionally omitted: sign-in is via Google, and the FB/IG
    // providers never read the FB-provided email. Dropping it slims the Meta
    // App Review surface (one fewer permission to get Advanced Access for).
    // Analytics-read scopes (all need Advanced Access via App Review; requesting
    // an unapproved scope does NOT block connect — verified: external users still
    // connect, Meta just doesn't grant the unapproved ones):
    //  - `pages_read_user_content`: REQUIRED to read a post's reactions.summary /
    //    comments.summary via the fields API — live-verified 2026-07-23 that
    //    EXTERNAL users 400 (#10) without it. Reactions have an insights fallback
    //    (post_reactions_by_type_total, external-safe); COMMENTS do NOT → comments
    //    stay "—" for external users until this is approved.
    //  - `read_insights`: helps the post_clicks/post_video_views insight VALUES.
    //    Does NOT restore impressions/reach (Meta deleted those metrics).
    //
    // Comment scopes (2026-09-23) — back the Comments inbox (comment.router.ts,
    // facebook.provider.ts getPostComments/replyToComment):
    //  - `pages_read_user_content` ALSO backs READING the comment thread
    //    (GET /{post}/comments needs it on a Page token). Approved on the legacy
    //    app; rejected once on app B for a screencast that only showed counts —
    //    the Comments page is exactly the "live retrieval of user content" the
    //    reviewer asked to see.
    //  - `pages_manage_engagement`: REPLYING as the Page (POST /{comment}/comments).
    //    Requested on both apps, approved on neither yet — same "requested ≠
    //    granted" pattern as above: app-role accounts get it on reconnect (which
    //    satisfies the App Review test-call gate), external users simply aren't
    //    granted it and see an actionable "not approved yet" message. Do NOT drop
    //    it without also removing the reply feature (the 2026-06
    //    instagram_manage_comments "Disallowed Use Case" lesson, reversed).
    //
    // Messaging scopes (2026-10-05) — back private replies and the Messages
    // inbox (message.router.ts, facebook.provider.ts sendPrivateReply /
    // listConversations / getConversation / sendMessage):
    //  - `pages_messaging`: send a private reply to a commenter and messages
    //    inside the 24-hour window (POST /{page}/messages).
    //  - `pages_manage_metadata`: required by Meta's Conversations API
    //    (GET /{page}/conversations), together with pages_messaging and
    //    pages_read_engagement.
    // Both verified as recognised scopes on BOTH apps' live login dialog before
    // being added (302 ×5 each; a bogus scope returns 500). Not approved on
    // either app yet — the same "requested ≠ granted" pattern as above; the UI
    // gates on the GRANTED scopes. Do not drop either without removing the
    // feature.
    FACEBOOK: ["public_profile", "pages_show_list", "pages_manage_posts", "pages_read_engagement", "pages_read_user_content", "read_insights", "pages_manage_engagement", "pages_messaging", "pages_manage_metadata"],
    // `instagram_manage_insights` is REQUIRED (with instagram_basic +
    // pages_read_engagement) to read /{ig-media}/insights on the Facebook-Login
    // path (Meta Media Insights Requirements table). Without it the insights
    // call 403s and IG reach/impressions/shares are stored as 0 while only
    // like_count/comments_count (which ride on instagram_basic) are real —
    // confirmed against prod. Needs Advanced Access via App Review.
    //
    // `instagram_manage_comments` (2026-09-19): re-added after being dropped
    // 2026-06 for "Disallowed Use Case" (Dev Policy 1.6) — at that time nothing
    // in the app actually replied to/moderated comments, only read counts (which
    // ride on instagram_basic and never needed this scope). The comment-reply
    // feature this scope now backs (comment.router.ts, instagram.provider.ts
    // getMediaComments/replyToComment) is exactly what was missing last time —
    // do NOT drop this again without also removing that feature. Requesting an
    // unapproved scope does not block connect for external users (verified
    // pattern, see instagram_manage_insights above); it just isn't GRANTED to
    // them until Advanced Access is approved. App-role accounts (admin/dev/
    // tester) get it immediately on reconnect, which also satisfies Meta's
    // "one successful call exercising the permission" App Review test-call gate.
    //
    // `instagram_manage_engagement` (2026-09-23): LIKING comments/replies and the
    // post itself as the account (POST|DELETE /{ig-user-id}/likes — Graph
    // changelog 2026-04-22, "applies to all versions"). Meta lists
    // instagram_basic, pages_read_user_content and pages_show_list as its
    // DEPENDENCIES, so pages_read_user_content is requested here too: a person
    // who connects only Instagram would otherwise never grant it. Both were
    // verified as recognised scopes on BOTH apps' live login dialog (302, while a
    // bogus scope returns 500) before being added. Same "requested ≠ granted"
    // pattern as above; the UI gates Like on the GRANTED scopes, separately from
    // reply/hide/delete, so a missing like grant never marks the account broken.
    //
    // `instagram_manage_messages` + `pages_manage_metadata` (2026-10-05): the
    // Instagram half of the Messages inbox — Meta's Conversations API for an
    // Instagram professional account needs instagram_basic +
    // instagram_manage_messages + pages_manage_metadata on the LINKED Page's
    // token. A private reply to an Instagram commenter needs only the already-
    // approved comment scopes (instagram_basic + instagram_manage_comments +
    // pages_read_engagement). Verified on both apps' live login dialog first.
    //
    // `instagram_manage_contents` (2026-11-05): DELETING media this account
    // published (DELETE /{ig-media-id}, Graph changelog 2025-12-03). Verified a
    // recognised scope on BOTH apps' live login dialog (302; a bogus scope 500s)
    // before being added. Same "requested ≠ granted" pattern: the delete worker
    // checks the GRANTED scopes and names the missing permission instead of
    // calling. Do not drop it without removing "Delete from Instagram".
    INSTAGRAM: ["public_profile", "pages_show_list", "pages_read_engagement", "instagram_basic", "instagram_content_publish", "business_management", "instagram_manage_insights", "instagram_manage_comments", "pages_read_user_content", "instagram_manage_engagement", "instagram_manage_messages", "pages_manage_metadata", "instagram_manage_contents"],
    REDDIT: ["submit", "identity", "read"],
    // TikTok Content Posting API. `video.publish` = Direct Post (what publishPost
    // uses via PULL_FROM_URL); `video.upload` = upload-to-drafts; `user.info.basic`
    // backs getProfile (/v2/user/info/). The provider joins these with "," (TikTok's
    // required separator). The app's Content Posting API (Direct Post) is AUDITED
    // (owner, 2026-10-28), so public posts are allowed. Changing this list forces
    // every connected TikTok account to reconnect — which from India needs a VPN.
    TIKTOK: ["user.info.basic", "video.publish", "video.upload"],
    YOUTUBE: [
      "https://www.googleapis.com/auth/youtube.upload",
      // channels.list (used by getProfile to fetch channel name/avatar) needs a read scope;
      // youtube.upload alone returns 403 ACCESS_TOKEN_SCOPE_INSUFFICIENT.
      "https://www.googleapis.com/auth/youtube.readonly",
    ],
    WORDPRESS: ["global"],
    // Snapchat Public Profile API. `snapchat-profile-api` is the single scope that
    // covers both reading the connected Public Profile (getProfile -> /my_profile)
    // and — once our client ID is allowlisted — posting + insights. Space-joined in
    // getOAuthUrl. See docs/SNAPCHAT-BUILD-PLAN.md.
    SNAPCHAT: ["snapchat-profile-api"],
  };
  return scopeMap[platform] || [];
}

/** Test-only export so the scope matrix can be asserted without a tRPC caller. */
export const getDefaultScopesForTest = getDefaultScopes;
