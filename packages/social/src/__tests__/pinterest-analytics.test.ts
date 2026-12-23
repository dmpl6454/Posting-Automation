import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { PinterestProvider } from "../providers/pinterest.provider";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const get = () => new PinterestProvider().getPostAnalytics({ accessToken: "t" }, "123");

beforeEach(() => vi.stubEnv("PINTEREST_API_ENV", "production"));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Pinterest Pin analytics", () => {
  it("reads the totals from all.summary_metrics (Pinterest's published response shape)", async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      json(200, {
        all: {
          daily_metrics: [{ date: "2026-12-20", data_status: "READY", metrics: { IMPRESSION: 240 } }],
          lifetime_metrics: { TOTAL_COMMENTS: 10 },
          summary_metrics: { IMPRESSION: 240, OUTBOUND_CLICK: 20, PIN_CLICK: 37, SAVE: 12 },
        },
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const a = await get();
    expect(a).toMatchObject({ impressions: 240, clicks: 57, likes: 12, saved: 12 });
    expect(a?.metricsAvailable).toMatchObject({ impressions: true, clicks: true, likes: true, reach: false });
    const start = new URL(String(fetchMock.mock.calls[0]![0])).searchParams.get("start_date")!;
    const days = (Date.now() - Date.parse(start)) / 86_400_000;
    expect(days).toBeGreaterThan(80);
    expect(days).toBeLessThanOrEqual(90);
  });

  it("keeps a measured zero, but marks a metric Pinterest left out as unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(200, { all: { summary_metrics: { IMPRESSION: 0 } } })));
    const a = await get();
    expect(a?.impressions).toBe(0);
    expect(a?.metricsAvailable).toMatchObject({ impressions: true, clicks: false, likes: false });
  });

  it("captures nothing when Pinterest reports no totals yet", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(200, { all: { daily_metrics: [], summary_metrics: {} } })));
    expect(await get()).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => json(200, {})));
    expect(await get()).toBeNull();
  });

  it("does not call the endpoint in the sandbox, which does not offer it", async () => {
    vi.stubEnv("PINTEREST_API_ENV", "");
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    expect(await get()).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it("links to pinterest.com only in production", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(201, { id: "77" })));
    const payload = { content: "x", mediaUrls: ["https://x.test/a.jpg"], metadata: { boardId: "1" } } as any;
    const res = await new PinterestProvider().publishPost({ accessToken: "t" }, payload);
    expect(res.url).toBe("https://www.pinterest.com/pin/77/");
    expect(res.metadata).toEqual({ id: "77" });
  });
});
