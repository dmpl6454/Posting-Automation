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
