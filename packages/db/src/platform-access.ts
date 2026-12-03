/**
 * Premium platforms + 7-day trial (2026-12-03, owner decision).
 *
 * Meta platforms (Facebook, Instagram, Threads) are free. Every other platform
 * (X, YouTube, LinkedIn, TikTok, Snapchat, Pinterest, Reddit, Telegram, …) needs
 * a PAID plan (STARTER and up) or an active trial (Organization.trialEndsAt in
 * the future). Super admins are exempt, as with every other plan gate.
 *
 * Switch: PLATFORM_GATE_ENABLED=true (fail-CLOSED: anything else, including the
 * empty string an unplumbed compose key arrives as, means OFF). It is separate
 * from BILLING_DISABLED on purpose: the owner wants only this gate on while
 * post/AI/channel limits stay off.
 *
 * Lives in packages/db because the web app (connect, create) AND the worker
 * (publish backstop) must agree, and both already depend on this package.
 * Pure: no database access here.
 */

/** Platforms everyone can use. */
export const FREE_PLATFORMS: ReadonlySet<string> = new Set(["FACEBOOK", "INSTAGRAM", "THREADS"]);

/** Length of the trial every new workspace gets. */
export const TRIAL_DAYS = 7;

export function isPlatformGateEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PLATFORM_GATE_ENABLED === "true";
}

export function isPremiumPlatform(platform: string): boolean {
  return !FREE_PLATFORMS.has(platform);
}

export interface PlatformAccessOrg {
  plan: string;
  trialEndsAt?: Date | string | null;
}

export type PlatformAccess =
  | { kind: "gate_off" }
  | { kind: "super_admin" }
  | { kind: "paid"; plan: string }
  | { kind: "trial"; trialEndsAt: Date }
  | { kind: "locked"; trialEndedAt: Date | null };

/** Why (or whether) this workspace may use premium platforms right now. */
export function platformAccess(
  org: PlatformAccessOrg,
  opts: { isSuperAdmin?: boolean; now?: Date; env?: Record<string, string | undefined> } = {}
): PlatformAccess {
  if (!isPlatformGateEnabled(opts.env)) return { kind: "gate_off" };
  if (opts.isSuperAdmin) return { kind: "super_admin" };
  if (org.plan && org.plan !== "FREE") return { kind: "paid", plan: org.plan };
  const ends = org.trialEndsAt ? new Date(org.trialEndsAt) : null;
  const now = opts.now ?? new Date();
  if (ends && !Number.isNaN(ends.getTime()) && ends > now) return { kind: "trial", trialEndsAt: ends };
  return { kind: "locked", trialEndedAt: ends && !Number.isNaN(ends.getTime()) ? ends : null };
}

export function canUsePlatform(platform: string, access: PlatformAccess): boolean {
  return !isPremiumPlatform(platform) || access.kind !== "locked";
}

/** Platform name as people know it, for messages. */
const LABEL: Record<string, string> = {
  TWITTER: "X",
  YOUTUBE: "YouTube",
  LINKEDIN: "LinkedIn",
  TIKTOK: "TikTok",
  WORDPRESS: "WordPress",
  DEVTO: "dev.to",
};
export function platformLabel(platform: string): string {
  return LABEL[platform] ?? platform.charAt(0) + platform.slice(1).toLowerCase();
}

/** The message shown when a locked workspace tries a premium platform. */
export function premiumPlatformMessage(platforms: string[], access: PlatformAccess): string {
  const names = [...new Set(platforms)].map(platformLabel).join(", ");
  const why =
    access.kind === "locked" && access.trialEndedAt
      ? "Your 7-day free trial has ended."
      : "This workspace is on the Free plan.";
  return `${why} ${names} ${platforms.length > 1 ? "need" : "needs"} a paid plan — Facebook and Instagram stay free. Upgrade under Settings → Billing.`;
}

/** trialEndsAt for a workspace created now. */
export function newTrialEndsAt(now: Date = new Date()): Date {
  return new Date(now.getTime() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
}
