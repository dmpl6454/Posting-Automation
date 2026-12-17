import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const channelFindFirst = vi.fn();
vi.mock("@postautomation/db", () => ({
  prisma: {
    organizationMember: {
      findUnique: vi.fn(async () => ({ id: "m1", userId: "u", organizationId: "org-1", role: "OWNER" })),
      findFirst: vi.fn(async () => ({ organizationId: "org-1" })),
    },
    organization: { findUnique: vi.fn(async () => ({ plan: "FREE", planExpiresAt: null })) },
    channel: { findFirst: (...a: any[]) => channelFindFirst(...a) },
  },
  ensurePersonalOrg: vi.fn(),
}));

import { createCallerFactory } from "../trpc";
import { pinterestRouter } from "../routers/pinterest.router";
import { buildPinterestByChannel } from "../lib/pinterest-post";
import { prisma } from "@postautomation/db";
import { PinterestProvider } from "@postautomation/social/src/providers/pinterest.provider";
import { readPinterestBoardForChannel } from "@postautomation/social/src/utils/pinterest-boards";

const caller = () =>
  createCallerFactory(pinterestRouter)({
    prisma: prisma as any,
    organizationId: "org-1",
    session: { user: { id: "u", email: "u@example.com", isSuperAdmin: false }, expires: "2099-01-01" } as any,
  });
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
// Verbatim from production, 2026-12-17.
const PERSONAL = { code: 6410, message: "Your application does not have access to read pinner data. Your application must be approved for pinner data access." };

beforeEach(() => channelFindFirst.mockResolvedValue({ id: "c1", accessToken: "tok", metadata: { boardId: "11" } }));
afterEach(() => { vi.unstubAllGlobals(); channelFindFirst.mockReset(); });

describe("pinterest.boards", () => {
  it("returns every page of boards and the connected default, scoped to the workspace", async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(reply(200, { items: [{ id: "11", name: "A", privacy: "PUBLIC" }], bookmark: "next" }))
      .mockResolvedValueOnce(reply(200, { items: [{ id: "22", name: "B", privacy: "SECRET" }], bookmark: null }));
    vi.stubGlobal("fetch", f);
    const r = await caller().boards({ channelId: "c1" });
    expect(r.boards.map((b) => [b.id, b.secret])).toEqual([["11", false], ["22", true]]);
    expect(r.defaultBoardId).toBe("11");
    expect(String(f.mock.calls[1]![0])).toContain("bookmark=next");
    expect(channelFindFirst.mock.calls[0]![0].where).toEqual({ id: "c1", organizationId: "org-1", platform: "PINTEREST", disconnectedAt: null });
  });
  it("a personal account says to switch to a business account, never Pinterest's own text", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(403, PERSONAL)));
    await expect(caller().boards({ channelId: "c1" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringMatching(/business account/),
    });
  });
  it("401 ⇒ reconnect; an outage ⇒ try again", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(401, { code: 2 })));
    await expect(caller().boards({ channelId: "c1" })).rejects.toThrow(/Reconnect/);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("fetch failed"); }));
    await expect(caller().boards({ channelId: "c1" })).rejects.toThrow(/Try again/);
  });
});

describe("board choice", () => {
  it("is kept only for this post's Pinterest channels, and read back per channel", () => {
    const input = { byChannel: { p1: { boardId: "22", boardName: "B" }, fb: { boardId: "33", boardName: "" }, foreign: { boardId: "44", boardName: "" } } };
    const stored = buildPinterestByChannel(input, [{ id: "p1", platform: "PINTEREST" }, { id: "fb", platform: "FACEBOOK" }]);
    expect(stored).toEqual({ p1: { boardId: "22", boardName: "B" } });
    expect(readPinterestBoardForChannel({ pinterestByChannel: stored }, "p1")?.boardId).toBe("22");
    expect(readPinterestBoardForChannel({ pinterestByChannel: stored }, "p2")).toBeNull();
    expect(readPinterestBoardForChannel({ pinterestByChannel: { p1: { boardId: "../x" } } }, "p1")).toBeNull();
    expect(buildPinterestByChannel(undefined, [{ id: "p1", platform: "PINTEREST" }])).toBeUndefined();
  });
  it("the worker applies it AFTER channel metadata, or the connected board would always win", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(resolve(__dirname, "../../../../apps/worker/src/workers/post-publish.worker.ts"), "utf8");
    expect(src.indexOf("readPinterestBoardForChannel(postTarget")).toBeGreaterThan(src.indexOf("...channelMetadata, // pageId"));
  });
});

describe("publishing", () => {
  const pub = (over: object) =>
    new PinterestProvider().publishPost({ accessToken: "t" }, { content: "x", mediaUrls: ["https://x.test/a.jpg"], metadata: { boardId: "1" }, ...over } as any);
  it("refuses video, several images and a missing board without calling Pinterest", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    await expect(pub({ mediaUrls: ["https://x.test/a.MP4"] })).rejects.toMatchObject({ isPublishRefused: true });
    await expect(pub({ mediaUrls: ["https://x.test/a", "https://x.test/b"] })).rejects.toMatchObject({ isPublishRefused: true });
    await expect(pub({ metadata: {} })).rejects.toMatchObject({ isPublishRefused: true });
    expect(f).not.toHaveBeenCalled();
  });
  it("a personal account fails once, with the actionable message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(403, PERSONAL)));
    await expect(pub({})).rejects.toMatchObject({ isPublishRefused: true, message: expect.stringMatching(/business account/) });
  });
});
