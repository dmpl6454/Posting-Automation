import {
  PINTEREST_BOARD_ID_RE,
  PINTEREST_ONE_IMAGE_MESSAGE,
} from "@postautomation/social/src/utils/pinterest-boards";
import { PINTEREST_SANDBOX_KEY } from "@postautomation/social/src/utils/pinterest-api";

export interface PinterestChoice {
  boardId: string;
  boardName: string;
}
export interface PinterestBoardsState {
  status: "loading" | "ready" | "error";
  boards: Array<{ id: string; name: string; secret: boolean }>;
  truncated: boolean;
  defaultBoardId: string | null;
  error: string | null;
  /** The server posts to Pinterest's test environment. */
  sandbox?: boolean;
}

export const PINTEREST_TEST_MODE_MESSAGE =
  "Test mode: Pinterest hasn't approved this app for public posting yet. Pins are created in Pinterest's test environment, and only the account that made them can see them.";

/** A published target that is only a test Pin (PostTarget.metadata, set by the worker). */
export function isPinterestTestPin(target: { metadata?: unknown }): boolean {
  return (target.metadata as Record<string, unknown> | null | undefined)?.[PINTEREST_SANDBOX_KEY] === true;
}

/** The board a Pin will land on: the user's choice, else the connected default, else none. */
export function effectiveBoardId(choice: PinterestChoice | undefined, state: PinterestBoardsState | undefined): string {
  if (choice) return choice.boardId;
  const d = state?.defaultBoardId;
  return d && state!.boards.some((b) => b.id === d) ? d : "";
}

/** Only still-selected channels; undefined when nothing was chosen. */
export function buildPinterestPayload(choices: Record<string, PinterestChoice>, ids: string[]) {
  const byChannel: Record<string, PinterestChoice> = {};
  for (const id of ids) if (Object.prototype.hasOwnProperty.call(choices, id)) byChannel[id] = choices[id]!;
  return Object.keys(byChannel).length > 0 ? { byChannel } : undefined;
}

/** A persisted draft, re-validated entry by entry. */
export function sanitizeRestoredPinterest(raw: unknown): Record<string, PinterestChoice> {
  const out: Record<string, PinterestChoice> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, e] of Object.entries(raw as Record<string, any>).slice(0, 200)) {
    if (!/^[a-z0-9]{1,64}$/i.test(id) || id === "constructor") continue;
    if (typeof e?.boardId !== "string" || !PINTEREST_BOARD_ID_RE.test(e.boardId)) continue;
    out[id] = { boardId: e.boardId, boardName: typeof e.boardName === "string" ? e.boardName.slice(0, 200) : "" };
  }
  return out;
}

/** Why the Pinterest part of this post cannot go yet, or null. */
export function pinterestBlockReason(input: {
  selected: Array<{ id: string; name: string }>;
  choices: Record<string, PinterestChoice>;
  boards: Record<string, PinterestBoardsState>;
  mediaCount: number;
  videoCount: number;
}): string | null {
  if (input.selected.length === 0) return null;
  for (const ch of input.selected) {
    const s = input.boards[ch.id];
    if (!s || s.status === "loading") return `Loading boards for ${ch.name} (Pinterest)…`;
    if (s.status === "error") return `${ch.name} (Pinterest): ${s.error}`;
    const id = effectiveBoardId(input.choices[ch.id], s);
    if (!id || !s.boards.some((b) => b.id === id)) return `Choose a board for ${ch.name} (Pinterest).`;
  }
  if (input.mediaCount !== 1 || input.videoCount > 0) return PINTEREST_ONE_IMAGE_MESSAGE;
  return null;
}
