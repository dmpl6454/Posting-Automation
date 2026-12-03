import { describe, it, expect, afterEach, vi } from "vitest";
import { assertPlatformsAllowed, assertChannelPlatformsAllowed } from "../lib/platform-gate";

function db(org: { plan: string; trialEndsAt: Date | null }, platforms: string[] = []) {
  return {
    organization: { findUnique: vi.fn().mockResolvedValue(org) },
    channel: { findMany: vi.fn().mockResolvedValue(platforms.map((platform) => ({ platform }))) },
  } as any;
}
const LAPSED = { plan: "FREE", trialEndsAt: new Date("2020-01-01") };

afterEach(() => vi.unstubAllEnvs());

describe("assertPlatformsAllowed", () => {
  it("does nothing while the gate is off", async () => {
    vi.stubEnv("PLATFORM_GATE_ENABLED", "");
    await expect(assertPlatformsAllowed(db(LAPSED), "o", ["TWITTER"])).resolves.toBeUndefined();
  });
  it("never reads the org for Meta-only requests", async () => {
    vi.stubEnv("PLATFORM_GATE_ENABLED", "true");
    const d = db(LAPSED);
    await assertPlatformsAllowed(d, "o", ["FACEBOOK", "INSTAGRAM"]);
    expect(d.organization.findUnique).not.toHaveBeenCalled();
  });
  it("refuses a premium platform on a lapsed Free workspace", async () => {
    vi.stubEnv("PLATFORM_GATE_ENABLED", "true");
    await expect(assertPlatformsAllowed(db(LAPSED), "o", ["FACEBOOK", "TWITTER"])).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("X needs a paid plan"),
    });
  });
  it("allows trials, paid plans and super admins", async () => {
    vi.stubEnv("PLATFORM_GATE_ENABLED", "true");
    const future = new Date(Date.now() + 86_400_000);
    await expect(assertPlatformsAllowed(db({ plan: "FREE", trialEndsAt: future }), "o", ["YOUTUBE"])).resolves.toBeUndefined();
    await expect(assertPlatformsAllowed(db({ plan: "STARTER", trialEndsAt: null }), "o", ["YOUTUBE"])).resolves.toBeUndefined();
    await expect(assertPlatformsAllowed(db(LAPSED), "o", ["YOUTUBE"], true)).resolves.toBeUndefined();
  });
  it("checks channel ids by their platform, scoped to the workspace", async () => {
    vi.stubEnv("PLATFORM_GATE_ENABLED", "true");
    const d = db(LAPSED, ["LINKEDIN"]);
    await expect(assertChannelPlatformsAllowed(d, "org1", ["c1"])).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(d.channel.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ["c1"] }, organizationId: "org1" } }));
  });
});

describe("gate wiring (source locks)", () => {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const read = (p: string) => fs.readFileSync(path.resolve(__dirname, p), "utf8");
  it("post.create/update/publishNow, channel connect and chat actions call the gate", () => {
    expect(read("../routers/post.router.ts").match(/assertPlatformsAllowed\(/g)?.length).toBeGreaterThanOrEqual(3);
    expect(read("../routers/channel.router.ts").match(/assertPlatformsAllowed\(/g)?.length).toBeGreaterThanOrEqual(2);
    expect(read("../routers/chat.router.ts").match(/assertChannelPlatformsAllowed\(/g)?.length).toBeGreaterThanOrEqual(4);
  });
  it("the worker refuses a locked premium publish without retrying", () => {
    const w = read("../../../../apps/worker/src/workers/post-publish.worker.ts");
    expect(w).toMatch(/isPlatformGateEnabled\(\)/);
    expect(w).toMatch(/canUsePlatform\(/);
    expect(w).toMatch(/premiumPlatformMessage\([\s\S]{0,400}UnrecoverableError/);
  });
});
