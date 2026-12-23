import { describe, it, expect } from "vitest";
import { pinterestBlockReason, buildPinterestPayload, sanitizeRestoredPinterest, effectiveBoardId } from "./pinterest-post";

const ready = { status: "ready" as const, boards: [{ id: "1", name: "A", secret: false }], truncated: false, defaultBoardId: null as string | null, error: null };
const base = { selected: [{ id: "p", name: "Pin" }], choices: {}, boards: { p: ready }, mediaCount: 1, videoCount: 0 };

describe("Pinterest in Compose", () => {
  it("does nothing without a Pinterest channel", () => {
    expect(pinterestBlockReason({ ...base, selected: [], mediaCount: 0 })).toBeNull();
  });
  it("needs a board: the choice, or the connected default while it still exists", () => {
    expect(pinterestBlockReason(base)).toMatch(/Choose a board/);
    expect(pinterestBlockReason({ ...base, choices: { p: { boardId: "1", boardName: "A" } } })).toBeNull();
    expect(pinterestBlockReason({ ...base, boards: { p: { ...ready, defaultBoardId: "1" } } })).toBeNull();
    expect(effectiveBoardId(undefined, { ...ready, defaultBoardId: "gone" })).toBe("");
    expect(pinterestBlockReason({ ...base, choices: { p: { boardId: "9", boardName: "deleted" } } })).toMatch(/Choose a board/);
  });
  it("needs exactly one image", () => {
    const b = { ...base, boards: { p: { ...ready, defaultBoardId: "1" } } };
    for (const m of [{ mediaCount: 0 }, { mediaCount: 2 }, { videoCount: 1 }]) {
      expect(pinterestBlockReason({ ...b, ...m })).toMatch(/exactly one image/);
    }
  });
  it("passes the account's own problem through", () => {
    expect(pinterestBlockReason({ ...base, boards: { p: { ...ready, status: "error", error: "Switch it" } } })).toContain("Switch it");
  });
  it("sends only selected channels and drops malformed saved choices", () => {
    expect(buildPinterestPayload({ p: { boardId: "1", boardName: "" }, q: { boardId: "2", boardName: "" } }, ["p"])).toEqual({ byChannel: { p: { boardId: "1", boardName: "" } } });
    expect(buildPinterestPayload({}, ["p"])).toBeUndefined();
    expect(sanitizeRestoredPinterest({ p: { boardId: "1" }, q: { boardId: "x" }, r: null })).toEqual({ p: { boardId: "1", boardName: "" } });
  });
});

describe("Compose wiring", () => {
  it("the one Pinterest blocker gates the handler, both buttons and the visible notice", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const compose = readFileSync(resolve(__dirname, "../components/content-agent/ComposeTab.tsx"), "utf8");
    expect(compose).toMatch(/if \(pinterestBlock\) \{\s*toast\(/);
    expect(compose.match(/\|\| !!pinterestBlock/g)).toHaveLength(2);
    expect(compose.match(/\.\.\.pinterestPayload\(\),/g)).toHaveLength(2);
    expect(compose).toMatch(/\|\| pinterestBlock\) && \(/);
  });
});

describe("Pinterest test mode", () => {
  it("only a target the worker marked is a test Pin", async () => {
    const { isPinterestTestPin } = await import("./pinterest-post");
    expect(isPinterestTestPin({ metadata: { pinterestSandbox: true } })).toBe(true);
    for (const metadata of [undefined, null, {}, { pinterestSandbox: "true" }]) {
      expect(isPinterestTestPin({ metadata })).toBe(false);
    }
  });
});
