import { describe, it, expect } from "vitest";
import {
  platformAccess,
  canUsePlatform,
  premiumPlatformMessage,
  isPlatformGateEnabled,
  newTrialEndsAt,
  TRIAL_DAYS,
} from "../platform-access";

const ON = { PLATFORM_GATE_ENABLED: "true" };
const now = new Date("2026-12-03T12:00:00Z");

describe("platform gate switch", () => {
  it("is fail-closed: only the literal 'true' turns it on", () => {
    expect(isPlatformGateEnabled({})).toBe(false);
    expect(isPlatformGateEnabled({ PLATFORM_GATE_ENABLED: "" })).toBe(false);
    expect(isPlatformGateEnabled({ PLATFORM_GATE_ENABLED: "TRUE" })).toBe(false);
    expect(isPlatformGateEnabled(ON)).toBe(true);
  });
  it("gate off ⇒ everything allowed, even a lapsed Free workspace", () => {
    const a = platformAccess({ plan: "FREE", trialEndsAt: null }, { env: {}, now });
    expect(a.kind).toBe("gate_off");
    expect(canUsePlatform("TWITTER", a)).toBe(true);
  });
});

describe("platformAccess with the gate on", () => {
  it("super admin is exempt", () => {
    expect(platformAccess({ plan: "FREE" }, { env: ON, now, isSuperAdmin: true }).kind).toBe("super_admin");
  });
  it("any paid plan unlocks", () => {
    for (const plan of ["STARTER", "PROFESSIONAL", "ENTERPRISE"]) {
      expect(platformAccess({ plan }, { env: ON, now }).kind).toBe("paid");
    }
  });
  it("Free with a future trial is in trial", () => {
    const a = platformAccess({ plan: "FREE", trialEndsAt: new Date("2026-12-05T00:00:00Z") }, { env: ON, now });
    expect(a.kind).toBe("trial");
    expect(canUsePlatform("YOUTUBE", a)).toBe(true);
  });
  it("Free with an ended trial is locked to Meta", () => {
    const a = platformAccess({ plan: "FREE", trialEndsAt: "2026-12-01T00:00:00Z" }, { env: ON, now });
    expect(a.kind).toBe("locked");
    expect(canUsePlatform("TWITTER", a)).toBe(false);
    for (const p of ["FACEBOOK", "INSTAGRAM", "THREADS"]) expect(canUsePlatform(p, a)).toBe(true);
  });
  it("Free with no trial at all is locked; a garbage date counts as none", () => {
    expect(platformAccess({ plan: "FREE", trialEndsAt: null }, { env: ON, now })).toEqual({ kind: "locked", trialEndedAt: null });
    expect(platformAccess({ plan: "FREE", trialEndsAt: "nope" }, { env: ON, now })).toEqual({ kind: "locked", trialEndedAt: null });
  });
});

describe("messages and trial length", () => {
  it("names the platforms and the reason", () => {
    const ended = premiumPlatformMessage(["TWITTER", "YOUTUBE"], { kind: "locked", trialEndedAt: now });
    expect(ended).toContain("Your 7-day free trial has ended.");
    expect(ended).toContain("X, YouTube need a paid plan");
    const never = premiumPlatformMessage(["LINKEDIN"], { kind: "locked", trialEndedAt: null });
    expect(never).toContain("Free plan. LinkedIn needs a paid plan");
  });
  it("a new trial is exactly 7 days", () => {
    expect(newTrialEndsAt(now).getTime() - now.getTime()).toBe(TRIAL_DAYS * 86_400_000);
  });
});
