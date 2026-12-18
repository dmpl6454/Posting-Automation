import type { SocialPlatform } from "@postautomation/db";
import { SocialProvider } from "../abstract/social.abstract";
import type {
  SocialPostPayload,
  SocialPostResult,
  SocialAnalytics,
  OAuthTokens,
  OAuthConfig,
  SocialProfile,
  PlatformConstraints,
} from "../abstract/social.types";
import { fetchT } from "../utils/fetch-timeout";
import { PublishRefusedError } from "../utils/publish-refused";
import { AmbiguousPublishError, isIndeterminatePublishError } from "../utils/ambiguous-publish";
import {
  isPinterestPersonalAccountError,
  listPinterestBoards,
  PINTEREST_NO_BOARD_MESSAGE,
  PINTEREST_ONE_IMAGE_MESSAGE,
  PINTEREST_PERSONAL_ACCOUNT_MESSAGE,
} from "../utils/pinterest-boards";
import { pinterestApiBase } from "../utils/pinterest-api";

export class PinterestProvider extends SocialProvider {
  readonly platform: SocialPlatform = "PINTEREST";
  readonly displayName = "Pinterest";
  readonly constraints: PlatformConstraints = {
    maxContentLength: 500,
    supportedMediaTypes: ["image/jpeg", "image/png"],
    maxMediaCount: 1,
    maxMediaSize: 20 * 1024 * 1024, // 20 MB
  };

  getOAuthUrl(config: OAuthConfig, state: string): string {
    const params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.callbackUrl,
      response_type: "code",
      scope: config.scopes.join(","),
      state,
    });
    return `https://www.pinterest.com/oauth/?${params.toString()}`;
  }

  async exchangeCodeForTokens(code: string, config: OAuthConfig): Promise<OAuthTokens> {
    const res = await fetchT(`${pinterestApiBase()}/v5/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: config.callbackUrl,
      }),
    });

    const data: any = await res.json();
    if (!res.ok) throw new Error(`Pinterest token exchange failed: ${JSON.stringify(data)}`);

    // A Pin must be created on a board. Pick (or create) one now and store it
    // on the channel: the OAuth callback saves `metadata` into
    // Channel.metadata, and the publish worker passes channel metadata to
    // publishPost as payload.metadata.boardId.
    const board = await this.pickBoard(data.access_token);

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: new Date(Date.now() + data.expires_in * 1000),
      scopes: data.scope?.split(","),
      ...(board && { metadata: { boardId: board.id, boardName: board.name } }),
    };
  }

  /**
   * The first board on the account, else a new "PostAutomation" board.
   * Never throws: a failure here must not fail the whole connect. Without a
   * board, publishPost refuses with a "reconnect" message instead.
   */
  async pickBoard(accessToken: string): Promise<{ id: string; name: string } | null> {
    // Same paged lister Compose uses (follows the bookmark — the sandbox can
    // return an empty first page with a bookmark even when boards exist).
    const listed = await listPinterestBoards(accessToken);
    if (listed.kind === "ok" && listed.boards[0]) {
      return { id: listed.boards[0].id, name: listed.boards[0].name };
    }
    // A personal account / dead token cannot create a board either.
    if (listed.kind === "personal_account" || listed.kind === "reconnect") return null;
    // Empty account, or the list was unreachable: try creating one.

    try {
      const res = await fetchT(`${pinterestApiBase()}/v5/boards`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "PostAutomation", privacy: "PUBLIC" }),
      });
      const data: any = await res.json().catch(() => null);
      if (res.ok && data?.id) return { id: String(data.id), name: String(data.name ?? "PostAutomation") };
      console.warn(`[Pinterest] board create failed (HTTP ${res.status})`);
    } catch (err) {
      console.warn("[Pinterest] board create failed:", (err as Error).message);
    }
    return null;
  }

  async refreshAccessToken(refreshToken: string, config: OAuthConfig): Promise<OAuthTokens> {
    const res = await fetchT(`${pinterestApiBase()}/v5/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`,
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    });

    const data: any = await res.json();
    if (!res.ok) throw new Error(`Pinterest token refresh failed: ${JSON.stringify(data)}`);

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: new Date(Date.now() + data.expires_in * 1000),
    };
  }

  async publishPost(tokens: OAuthTokens, payload: SocialPostPayload): Promise<SocialPostResult> {
    const boardId = payload.metadata?.boardId as string | undefined;
    if (!boardId) {
      throw new PublishRefusedError(PINTEREST_NO_BOARD_MESSAGE, { reason: "rejected", platform: "PINTEREST" });
    }
    // Only image Pins are built here (a video needs Pinterest's separate media
    // upload); sending a video as image_url fails with an opaque 400.
    if (
      payload.mediaUrls?.length !== 1 ||
      payload.mediaTypes?.[0]?.startsWith("video/") ||
      /\.(mp4|mov|m4v|webm)(\?|$)/i.test(payload.mediaUrls[0] ?? "")
    ) {
      throw new PublishRefusedError(PINTEREST_ONE_IMAGE_MESSAGE, { reason: "rejected", platform: "PINTEREST" });
    }

    const pinBody: Record<string, unknown> = {
      board_id: boardId,
      description: payload.content,
      title: (payload.metadata?.title as string) || "",
      link: (payload.metadata?.link as string) || undefined,
      alt_text: (payload.metadata?.altText as string) || "",
    };

    // Attach media source — image URL or base64
    if (payload.mediaUrls?.length) {
      pinBody.media_source = {
        source_type: "image_url",
        url: payload.mediaUrls[0],
      };
    }

    // 🔴 Creating a Pin is NOT idempotent. Any outcome we cannot read (request
    // dispatched then lost, timeout, 5xx, unreadable body, OK without an id)
    // MAY have created the Pin, so it is parked as "Needs check" instead of
    // being retried into a duplicate (the 2026-08-18 duplicate-post rule).
    const unknown = (why: string, cause?: unknown) =>
      new AmbiguousPublishError(
        `Pinterest may have created this Pin (${why}). Check the board before retrying.`,
        { platform: "PINTEREST", cause }
      );

    let res: Response;
    try {
      res = await fetch(`${pinterestApiBase()}/v5/pins`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokens.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(pinBody),
        signal: AbortSignal.timeout(90_000),
      });
    } catch (err) {
      // DNS failure / connection refused = never reached Pinterest: retry is safe.
      if (!isIndeterminatePublishError(err)) throw err;
      throw unknown("no response", err);
    }

    const data: any = await res.json().catch(() => null);
    if (res.status >= 500) throw unknown(`HTTP ${res.status}`);
    if (!res.ok) {
      if (isPinterestPersonalAccountError(data)) {
        throw new PublishRefusedError(PINTEREST_PERSONAL_ACCOUNT_MESSAGE, { reason: "rejected", platform: "PINTEREST" });
      }
      const detail = typeof data?.message === "string" ? data.message.slice(0, 300) : `HTTP ${res.status}`;
      // 401 (expired token) and 429 (rate limit) stay retryable so the worker
      // can refresh / back off. Every other 4xx is a definite refusal: retrying
      // the same request only fails again (e.g. code 29, Trial on production).
      if (res.status === 429) throw new Error(`Pinterest rate limit reached (HTTP 429): ${detail}`);
      if (res.status === 401) throw new Error(`Pinterest pin creation failed (HTTP 401): ${detail}`);
      throw new PublishRefusedError(`Pinterest refused this Pin: ${detail}`, { reason: "rejected", platform: "PINTEREST" });
    }
    if (!data?.id) throw unknown("no Pin id in the reply");

    return {
      platformPostId: String(data.id),
      url: `https://www.pinterest.com/pin/${data.id}/`,
      metadata: data,
    };
  }

  async deletePost(tokens: OAuthTokens, platformPostId: string): Promise<void> {
    const res = await fetch(
      `${pinterestApiBase()}/v5/pins/${platformPostId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${tokens.accessToken}` },
      }
    );
    if (!res.ok) {
      const data: any = await res.json();
      throw new Error(`Pinterest pin delete failed: ${JSON.stringify(data)}`);
    }
  }

  async getProfile(tokens: OAuthTokens): Promise<SocialProfile> {
    const res = await fetchT(`${pinterestApiBase()}/v5/user_account`, {
      headers: { Authorization: `Bearer ${tokens.accessToken}` },
    });

    const data: any = await res.json();
    if (!res.ok) throw new Error(`Pinterest profile fetch failed: ${JSON.stringify(data)}`);

    return {
      id: data.username || data.id || "",
      name: data.business_name || data.username || "",
      username: data.username,
      avatar: data.profile_image,
    };
  }

  async getPostAnalytics(tokens: OAuthTokens, platformPostId: string): Promise<SocialAnalytics | null> {
    const res = await fetch(
      `${pinterestApiBase()}/v5/pins/${platformPostId}/analytics?start_date=${this.getDateDaysAgo(30)}&end_date=${this.getToday()}&metric_types=IMPRESSION,PIN_CLICK,SAVE,OUTBOUND_CLICK`,
      { headers: { Authorization: `Bearer ${tokens.accessToken}` } }
    );

    const data: any = await res.json();
    if (!res.ok) return null;

    const all = data.all || {};
    const impressions = this.sumMetric(all.IMPRESSION);
    const clicks = this.sumMetric(all.PIN_CLICK) + this.sumMetric(all.OUTBOUND_CLICK);
    const saves = this.sumMetric(all.SAVE);

    return {
      impressions,
      clicks,
      likes: saves, // Pinterest uses "saves" instead of likes
      shares: 0,
      comments: 0,
      reach: impressions,
      engagementRate: impressions > 0 ? ((clicks + saves) / impressions) * 100 : 0,
      saved: saves,
      likeKind: "saves", // the "likes" column actually holds Pin saves
      reachIsDistinct: false, // reach aliased from impressions
      source: "api",
      metricsAvailable: { comments: false, shares: false, reach: false },
    };
  }

  private sumMetric(metricObj: Record<string, number> | undefined): number {
    if (!metricObj) return 0;
    return Object.values(metricObj).reduce((sum, val) => sum + (val || 0), 0);
  }

  private getToday(): string {
    return new Date().toISOString().split("T")[0] ?? "";
  }

  private getDateDaysAgo(days: number): string {
    const date = new Date();
    date.setDate(date.getDate() - days);
    return date.toISOString().split("T")[0] ?? "";
  }
}
