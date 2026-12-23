import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { createRouter, orgProcedure } from "../trpc";
import { createRateLimitMiddleware } from "../middleware/rate-limit.middleware";
import { pinterestBoardsRateLimiter } from "../middleware/rate-limit";
import {
  createPinterestBoard,
  listPinterestBoards,
  PINTEREST_PERSONAL_ACCOUNT_MESSAGE,
  PINTEREST_RECONNECT_MESSAGE,
  PINTEREST_UNREACHABLE_MESSAGE,
} from "@postautomation/social/src/utils/pinterest-boards";
import { isPinterestSandbox } from "@postautomation/social/src/utils/pinterest-api";

/**
 * Pinterest boards for Compose's board picker (2026-12-17). Read live, never
 * stored. The channel is read with a DIRECT findFirst: the only read path that
 * decrypts the token. Pinterest's own error text never reaches the caller.
 */
export const pinterestRouter = createRouter({
  boards: orgProcedure
    .use(createRateLimitMiddleware(pinterestBoardsRateLimiter))
    .input(z.object({ channelId: z.string().min(1).max(64) }))
    .query(async ({ ctx, input }) => {
      const channel = await ctx.prisma.channel.findFirst({
        where: { id: input.channelId, organizationId: ctx.organizationId, platform: "PINTEREST", disconnectedAt: null },
      });
      if (!channel) throw new TRPCError({ code: "NOT_FOUND", message: "Pinterest account not found." });

      const result = await listPinterestBoards(channel.accessToken);
      if (result.kind === "ok") {
        const md = channel.metadata as { boardId?: unknown } | null;
        const defaultBoardId = typeof md?.boardId === "string" ? md.boardId : null;
        return { boards: result.boards, truncated: result.truncated, defaultBoardId, sandbox: isPinterestSandbox() };
      }
      if (result.kind === "personal_account") {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: PINTEREST_PERSONAL_ACCOUNT_MESSAGE });
      }
      if (result.kind === "reconnect") {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: PINTEREST_RECONNECT_MESSAGE });
      }
      throw new TRPCError({ code: "BAD_GATEWAY", message: PINTEREST_UNREACHABLE_MESSAGE });
    }),

  /** Create a board (the sandbox has none of the user's pinterest.com boards). Nothing stored. */
  createBoard: orgProcedure
    .use(createRateLimitMiddleware(pinterestBoardsRateLimiter))
    .input(z.object({ channelId: z.string().min(1).max(64), name: z.string().trim().min(1).max(50) }))
    .mutation(async ({ ctx, input }) => {
      const channel = await ctx.prisma.channel.findFirst({
        where: { id: input.channelId, organizationId: ctx.organizationId, platform: "PINTEREST", disconnectedAt: null },
      });
      if (!channel) throw new TRPCError({ code: "NOT_FOUND", message: "Pinterest account not found." });

      const result = await createPinterestBoard(channel.accessToken, input.name);
      if (result.kind === "ok") return { board: result.board };
      if (result.kind === "personal_account") {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: PINTEREST_PERSONAL_ACCOUNT_MESSAGE });
      }
      if (result.kind === "reconnect") {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: PINTEREST_RECONNECT_MESSAGE });
      }
      throw new TRPCError({ code: "BAD_GATEWAY", message: "Couldn't create the board on Pinterest. Try again in a minute." });
    }),
});
