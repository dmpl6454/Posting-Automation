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
  createPinterestBoard,
  isPinterestPersonalAccountError,
  listPinterestBoards,
  PINTEREST_NO_BOARD_MESSAGE,
  PINTEREST_ONE_IMAGE_MESSAGE,
  PINTEREST_PERSONAL_ACCOUNT_MESSAGE,
} from "../utils/pinterest-boards";
import { isPinterestSandbox, PINTEREST_SANDBOX_KEY, pinterestApiBase } from "../utils/pinterest-api";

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
    // Create one ONLY when Pinterest said the account has none. An unreadable
    // list used to create a stray public "PostAutomation" board on accounts that
    // had boards; without a default the user simply picks one in Compose.
    if (listed.kind !== "ok") return null;

    const created = await createPinterestBoard(accessToken, "PostAutomation");
    if (created.kind === "ok") return { id: created.board.id, name: created.board.name };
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

    // A sandbox Pin is not public: a pinterest.com link would present a test as
    // live. No link, plus a marker the post page shows as "Test only".
    const sandbox = isPinterestSandbox();
    return {
      platformPostId: String(data.id),
      url: sandbox ? "" : `https://www.pinterest.com/pin/${data.id}/`,
      metadata: sandbox ? { ...data, [PINTEREST_SANDBOX_KEY]: true } : data,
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
    // Pinterest's API spec marks this endpoint "x-sandbox: disabled".
    if (isPinterestSandbox()) return null;
    // 89 days: the API refuses a start more than 90 days back, and our syncs stop
    // at 90. With 30, a Pin's totals would shrink once it was a month old.
    const res = await fetch(
      `${pinterestApiBase()}/v5/pins/${platformPostId}/analytics?start_date=${this.getDateDaysAgo(89)}&end_date=${this.getToday()}&metric_types=IMPRESSION,PIN_CLICK,SAVE,OUTBOUND_CLICK`,
      { headers: { Authorization: `Bearer ${tokens.accessToken}` } }
    );

    const data: any = await res.json();
    if (!res.ok) return null;

    // { all: { summary_metrics: { IMPRESSION: 240, ... }, daily_metrics, lifetime_metrics } }.
    // The totals used to be read from `all.IMPRESSION`, which does not exist, so
    // every Pin stored a confident 0.
    const totals = data?.all?.summary_metrics;
    if (!totals || typeof totals !== "object") return null;
    const read = (k: string) => (typeof totals[k] === "number" ? (totals[k] as number) : undefined);
    const pinClicks = read("PIN_CLICK");
    const outbound = read("OUTBOUND_CLICK");
    const has = {
      impressions: read("IMPRESSION") !== undefined,
      clicks: pinClicks !== undefined || outbound !== undefined,
      likes: read("SAVE") !== undefined,
    };
    // Nothing reported yet is "not captured", never a measured zero.
    if (!has.impressions && !has.clicks && !has.likes) return null;
    const impressions = read("IMPRESSION") ?? 0;
    const clicks = (pinClicks ?? 0) + (outbound ?? 0);
    const saves = read("SAVE") ?? 0;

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
      metricsAvailable: { ...has, comments: false, shares: false, reach: false, views: false },
    };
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
