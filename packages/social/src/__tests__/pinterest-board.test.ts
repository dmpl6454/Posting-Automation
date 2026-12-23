import { describe, it, expect, vi, afterEach } from "vitest";
import { PinterestProvider } from "../providers/pinterest.provider";

const config = {
  clientId: "cid",
  clientSecret: "secret",
  callbackUrl: "https://postautomation.co.in/api/oauth/callback/pinterest",
  scopes: ["boards:read", "pins:write"],
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const tokenBody = { access_token: "tok", refresh_token: "ref", expires_in: 3600, scope: "boards:read,pins:write" };

afterEach(() => vi.unstubAllGlobals());

describe("Pinterest connect picks a board", () => {
  it("stores the first existing board on the channel metadata", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/oauth/token")) return json(200, tokenBody);
      if (url.includes("/v5/boards")) return json(200, { items: [{ id: "1001", name: "Recipes" }, { id: "1002", name: "Other" }] });
      throw new Error("unexpected " + url);
    }));
    const tokens = await new PinterestProvider().exchangeCodeForTokens("code", config);
    expect(tokens.accessToken).toBe("tok");
    expect(tokens.metadata).toEqual({ boardId: "1001", boardName: "Recipes" });
    expect(calls.some((c) => c.startsWith("POST https://api-sandbox.pinterest.com/v5/boards"))).toBe(false);
  });

  it("creates a PostAutomation board when the account has none", async () => {
    let created: any = null;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/oauth/token")) return json(200, tokenBody);
      if (url.includes("/v5/boards") && init?.method === "POST") {
        created = JSON.parse(String(init.body));
        return json(201, { id: "9001", name: "PostAutomation" });
      }
      if (url.includes("/v5/boards")) return json(200, { items: [] });
      throw new Error("unexpected " + url);
    }));
    const tokens = await new PinterestProvider().exchangeCodeForTokens("code", config);
    expect(created).toEqual({ name: "PostAutomation", privacy: "PUBLIC" });
    expect(tokens.metadata).toEqual({ boardId: "9001", boardName: "PostAutomation" });
  });

  it("does not fail the connect, or create a stray board, when boards cannot be read", async () => {
    let created = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/oauth/token")) return json(200, tokenBody);
      created ||= init?.method === "POST";
      return json(403, { message: "missing scope" });
    }));
    const tokens = await new PinterestProvider().exchangeCodeForTokens("code", config);
    expect(tokens.accessToken).toBe("tok");
    expect(tokens.metadata).toBeUndefined();
    expect(created).toBe(false);
  });

  it("publishes a Pin to the stored board", async () => {
    let body: any = null;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return json(201, { id: "pin9" });
    }));
    const res = await new PinterestProvider().publishPost(
      { accessToken: "tok" },
      { content: "hello", mediaUrls: ["https://x.test/a.jpg"], metadata: { boardId: "b1" } } as any
    );
    expect(body.board_id).toBe("b1");
    expect(body.media_source).toEqual({ source_type: "image_url", url: "https://x.test/a.jpg" });
    // Default = sandbox: no public link, and the target is marked as a test.
    expect(res.url).toBe("");
    expect(res.metadata).toEqual({ id: "pin9", pinterestSandbox: true });
  });

  it("asks for a reconnect when no board is stored", async () => {
    await expect(
      new PinterestProvider().publishPost({ accessToken: "tok" }, { content: "x", mediaUrls: [] } as any)
    ).rejects.toThrow(/reconnect Pinterest/i);
  });
});
