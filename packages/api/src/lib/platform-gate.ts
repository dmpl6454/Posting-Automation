/**
 * Server-side enforcement of the premium-platform gate (2026-12-03).
 * The rule itself lives in @postautomation/db (platformAccess) so the worker's
 * publish backstop applies exactly the same one.
 */
import { TRPCError } from "@trpc/server";
import type { PrismaClient } from "@postautomation/db";
// Imported from the file, not the package root: the pure rule must stay real in
// tests that vi.mock("@postautomation/db") with only { prisma }.
import {
  platformAccess,
  isPremiumPlatform,
  premiumPlatformMessage,
  isPlatformGateEnabled,
  type PlatformAccess,
} from "@postautomation/db/src/platform-access";

type Db = Pick<PrismaClient, "organization" | "channel">;

export async function getPlatformAccess(db: Db, organizationId: string, isSuperAdmin?: boolean): Promise<PlatformAccess> {
  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { plan: true, trialEndsAt: true },
  });
  return platformAccess({ plan: org?.plan ?? "FREE", trialEndsAt: org?.trialEndsAt ?? null }, { isSuperAdmin });
}

/** Throws FORBIDDEN when any of these platforms is premium and the workspace is locked. */
export async function assertPlatformsAllowed(
  db: Db,
  organizationId: string,
  platforms: string[],
  isSuperAdmin?: boolean
): Promise<void> {
  // Gate off ⇒ no extra query on any request path.
  if (!isPlatformGateEnabled()) return;
  const premium = platforms.filter(isPremiumPlatform);
  if (premium.length === 0) return;
  const access = await getPlatformAccess(db, organizationId, isSuperAdmin);
  if (access.kind !== "locked") return;
  throw new TRPCError({ code: "FORBIDDEN", message: premiumPlatformMessage(premium, access) });
}

/** Same check for a list of channel ids (looked up inside this workspace). */
export async function assertChannelPlatformsAllowed(
  db: Db,
  organizationId: string,
  channelIds: string[],
  isSuperAdmin?: boolean
): Promise<void> {
  if (channelIds.length === 0 || !isPlatformGateEnabled()) return;
  const rows = await db.channel.findMany({
    where: { id: { in: channelIds }, organizationId },
    select: { platform: true },
  });
  await assertPlatformsAllowed(db, organizationId, rows.map((r) => String(r.platform)), isSuperAdmin);
}
