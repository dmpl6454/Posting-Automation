import { z } from "zod";
import { PINTEREST_BOARD_ID_RE } from "@postautomation/social/src/utils/pinterest-boards";

/** The board chosen in Compose for each Pinterest channel. */
export const pinterestInputSchema = z.object({
  byChannel: z
    .record(
      z.string().min(1).max(64),
      z.object({ boardId: z.string().regex(PINTEREST_BOARD_ID_RE), boardName: z.string().max(200).default("") })
    )
    .refine((m) => Object.keys(m).length <= 500, { message: "Too many Pinterest channels on one post." }),
});

/** Kept only for Pinterest channels this post targets; undefined ⇒ metadata unchanged. */
export function buildPinterestByChannel(
  input: z.infer<typeof pinterestInputSchema> | undefined,
  channels: Array<{ id: string; platform: string }>
): Record<string, { boardId: string; boardName: string }> | undefined {
  if (!input) return undefined;
  const out: Record<string, { boardId: string; boardName: string }> = {};
  for (const c of channels) {
    if (c.platform !== "PINTEREST" || !Object.prototype.hasOwnProperty.call(input.byChannel, c.id)) continue;
    const e = input.byChannel[c.id]!;
    out[c.id] = { boardId: e.boardId, boardName: e.boardName };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
