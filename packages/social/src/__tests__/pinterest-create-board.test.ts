import { afterEach, describe, expect, it, vi } from "vitest";
import { createPinterestBoard } from "../utils/pinterest-boards";

function stub(status: number, body: unknown) {
  const calls: Array<{ url: string; init: any }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  }));
  return calls;
}

describe("createPinterestBoard", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("creates a public board on the sandbox host and returns it", async () => {
    const calls = stub(201, { id: "5551", name: "PostAutomation", privacy: "PUBLIC" });
    const r = await createPinterestBoard("tok", "PostAutomation");
    expect(r).toEqual({ kind: "ok", board: { id: "5551", name: "PostAutomation", secret: false } });
    expect(calls[0]!.url).toBe("https://api-sandbox.pinterest.com/v5/boards");
    expect(JSON.parse(calls[0]!.init.body)).toEqual({ name: "PostAutomation", privacy: "PUBLIC" });
  });

  it("maps a personal account, a dead token and other failures", async () => {
    stub(403, { code: 6410, message: "does not have access to read pinner data" });
    expect(await createPinterestBoard("t", "x")).toEqual({ kind: "personal_account" });
    stub(401, { code: 2 });
    expect(await createPinterestBoard("t", "x")).toEqual({ kind: "reconnect" });
    stub(500, null);
    expect(await createPinterestBoard("t", "x")).toEqual({ kind: "unreachable" });
    stub(201, { id: "not-a-number" });
    expect(await createPinterestBoard("t", "x")).toEqual({ kind: "unreachable" });
  });

  it("never throws when the request fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("socket hang up"); }));
    expect(await createPinterestBoard("t", "x")).toEqual({ kind: "unreachable" });
  });
});
