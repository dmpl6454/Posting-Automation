import { describe, it, expect, vi, afterEach } from "vitest";
import { pinterestApiBase } from "../utils/pinterest-api";
import { listPinterestBoards } from "../utils/pinterest-boards";
import { PinterestProvider } from "../providers/pinterest.provider";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("Pinterest API host", () => {
  it("defaults to the SANDBOX (Trial access cannot create Pins on production, code 29)", () => {
    vi.stubEnv("PINTEREST_API_ENV", "");
    expect(pinterestApiBase()).toBe("https://api-sandbox.pinterest.com");
  });

  it("uses production only when PINTEREST_API_ENV=production", () => {
    vi.stubEnv("PINTEREST_API_ENV", "production");
    expect(pinterestApiBase()).toBe("https://api.pinterest.com");
  });

  it("token exchange, board list and Pin creation all hit the same host", async () => {
    vi.stubEnv("PINTEREST_API_ENV", "");
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(String(url));
      if (String(url).includes("/oauth/token")) return json(200, { access_token: "t", refresh_token: "r", expires_in: 60 });
      if (String(url).includes("/v5/pins")) return json(201, { id: "p1" });
      return json(200, { items: [{ id: "123", name: "b" }], bookmark: null });
    }));
    const p = new PinterestProvider();
    await p.exchangeCodeForTokens("c", { clientId: "a", clientSecret: "b", callbackUrl: "https://x/cb", scopes: [] });
    await listPinterestBoards("t");
    await p.publishPost({ accessToken: "t" }, { content: "x", mediaUrls: ["https://x.test/a.jpg"], mediaTypes: ["image/jpeg"], metadata: { boardId: "123" } } as any).catch(() => {});
    expect(urls.length).toBeGreaterThan(2);
    expect(urls.every((u) => u.startsWith("https://api-sandbox.pinterest.com/v5/"))).toBe(true);
  });
});

describe("Pinterest Pin creation outcomes (no duplicate Pins)", () => {
  const payload = { content: "x", mediaUrls: ["https://x.test/a.jpg"], mediaTypes: ["image/jpeg"], metadata: { boardId: "123" } } as any;
  const run = () => new PinterestProvider().publishPost({ accessToken: "t" }, payload);

  it("a dropped connection after sending is UNKNOWN (Needs check), not retried", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    }));
    await expect(run()).rejects.toMatchObject({ isAmbiguousPublish: true });
  });

  it("a connection that never opened is a plain retryable error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }));
    const err: any = await run().catch((e) => e);
    expect(err.isAmbiguousPublish).toBeUndefined();
    expect(err.isPublishRefused).toBeUndefined();
  });

  it("a 5xx or an HTML body is UNKNOWN", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>502</html>", { status: 502 })));
    await expect(run()).rejects.toMatchObject({ isAmbiguousPublish: true });
  });

  it("a 4xx refusal (Trial on production, code 29) is final, not retried", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      json(403, { code: 29, message: "Apps with Trial access may not create Pins in production" })
    ));
    const err: any = await run().catch((e) => e);
    expect(err.isPublishRefused).toBe(true);
    expect(err.message).toContain("Trial access");
  });

  it("401 and 429 stay retryable for token refresh / back-off", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(429, { code: 8, message: "slow down" })));
    const err: any = await run().catch((e) => e);
    expect(err.isPublishRefused).toBeUndefined();
    expect(err.message).toMatch(/rate limit/);
  });

  it("an OK reply without an id is UNKNOWN", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(201, {})));
    await expect(run()).rejects.toMatchObject({ isAmbiguousPublish: true });
  });
});
