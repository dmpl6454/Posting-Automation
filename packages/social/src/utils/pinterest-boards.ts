import { pinterestApiBase } from "./pinterest-api";

/**
 * Pinterest boards (2026-12-17). Every Pin needs a board, so the board is
 * chosen per post in Compose; without a choice the Pin goes to the board picked
 * at connect (Channel.metadata.boardId).
 *
 * Dependency-free: the browser, the API and the worker all import it by file.
 */

/** Post.metadata key: channelId → { boardId, boardName }. Written only by post.create's `pinterest` input. */
export const PINTEREST_BY_CHANNEL_KEY = "pinterestByChannel";
export const PINTEREST_BOARD_ID_RE = /^\d{1,32}$/;

export interface PinterestBoard {
  id: string;
  name: string;
  secret: boolean;
}

/**
 * Live-probed 2026-12-17: apps registered after 2026-09-14 get HTTP 403 code
 * 6410 on boards AND pins for a personal account (account_type PINNER), while
 * user_account still answers 200. So connecting works and posting cannot.
 */
export const PINTEREST_PERSONAL_ACCOUNT_MESSAGE =
  "Pinterest doesn't let PostAutomation use boards on this personal account. Switch it to a free Pinterest business account, then reconnect it on the Channels page.";
export const PINTEREST_RECONNECT_MESSAGE = "Reconnect this Pinterest account on the Channels page, then try again.";
export const PINTEREST_UNREACHABLE_MESSAGE = "Couldn't load boards from Pinterest. Try again in a minute.";
export const PINTEREST_NO_BOARD_MESSAGE =
  "No Pinterest board was chosen for this post. Choose one in Content Studio, or reconnect Pinterest on the Channels page.";
export const PINTEREST_ONE_IMAGE_MESSAGE = "Pinterest posts need exactly one image. Videos aren't supported yet.";

export function isPinterestPersonalAccountError(body: unknown): boolean {
  const b = body as { code?: unknown; message?: unknown } | null;
  return b?.code === 6410 || (typeof b?.message === "string" && /pinner.data/i.test(b.message));
}

/** This channel's chosen board, or null. Own keys only, digits only. */
export function readPinterestBoardForChannel(
  postMetadata: unknown,
  channelId: string
): { boardId: string; boardName: string } | null {
  const map = (postMetadata as Record<string, unknown> | null | undefined)?.[PINTEREST_BY_CHANNEL_KEY];
  if (!map || typeof map !== "object" || !Object.prototype.hasOwnProperty.call(map, channelId)) return null;
  const e = (map as Record<string, unknown>)[channelId] as { boardId?: unknown; boardName?: unknown } | null;
  if (typeof e?.boardId !== "string" || !PINTEREST_BOARD_ID_RE.test(e.boardId)) return null;
  return { boardId: e.boardId, boardName: typeof e.boardName === "string" ? e.boardName : "" };
}

export type PinterestBoardsResult =
  | { kind: "ok"; boards: PinterestBoard[]; truncated: boolean }
  | { kind: "personal_account" }
  | { kind: "reconnect" }
  | { kind: "unreachable" };

const MAX_PAGES = 10;

/** Every board the account can pin to (100 a page). Never throws and never returns Pinterest's own text. */
export async function listPinterestBoards(accessToken: string): Promise<PinterestBoardsResult> {
  const boards: PinterestBoard[] = [];
  let bookmark: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({ page_size: "100" });
    if (bookmark) params.set("bookmark", bookmark);
    let res: Response;
    let body: any;
    try {
      res = await fetch(`${pinterestApiBase()}/v5/boards?${params}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(15_000),
      });
      body = await res.json().catch(() => null);
    } catch {
      return { kind: "unreachable" };
    }
    if (!res.ok) {
      if (isPinterestPersonalAccountError(body)) return { kind: "personal_account" };
      console.warn(`[Pinterest] board list failed (HTTP ${res.status}, code ${body?.code ?? "-"})`);
      return { kind: res.status === 401 ? "reconnect" : "unreachable" };
    }
    if (!Array.isArray(body?.items)) return { kind: "unreachable" };
    for (const b of body.items) {
      if (b?.id && PINTEREST_BOARD_ID_RE.test(String(b.id))) {
        boards.push({ id: String(b.id), name: String(b.name ?? "Untitled board"), secret: b.privacy === "SECRET" });
      }
    }
    const next = typeof body.bookmark === "string" && body.bookmark ? body.bookmark : null;
    if (!next || next === bookmark) return { kind: "ok", boards, truncated: false };
    bookmark = next;
  }
  return { kind: "ok", boards, truncated: true };
}

export type PinterestBoardCreateResult =
  | { kind: "ok"; board: PinterestBoard }
  | { kind: "personal_account" }
  | { kind: "reconnect" }
  | { kind: "unreachable" };

/**
 * Create a public board (2026-12-18). Needed on Trial access: the app talks to
 * the API sandbox, whose boards are separate from the ones on pinterest.com,
 * so a fresh sandbox account has none. Never throws and never returns
 * Pinterest's own text.
 */
export async function createPinterestBoard(accessToken: string, name: string): Promise<PinterestBoardCreateResult> {
  let res: Response;
  let body: any;
  try {
    res = await fetch(`${pinterestApiBase()}/v5/boards`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name, privacy: "PUBLIC" }),
      signal: AbortSignal.timeout(15_000),
    });
    body = await res.json().catch(() => null);
  } catch {
    return { kind: "unreachable" };
  }
  if (!res.ok) {
    if (isPinterestPersonalAccountError(body)) return { kind: "personal_account" };
    console.warn(`[Pinterest] board create failed (HTTP ${res.status}, code ${body?.code ?? "-"})`);
    return { kind: res.status === 401 ? "reconnect" : "unreachable" };
  }
  if (!body?.id || !PINTEREST_BOARD_ID_RE.test(String(body.id))) return { kind: "unreachable" };
  return { kind: "ok", board: { id: String(body.id), name: String(body.name ?? name), secret: body.privacy === "SECRET" } };
}
