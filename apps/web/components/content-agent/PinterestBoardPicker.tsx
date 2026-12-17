"use client";

import { AlertCircle, Loader2, RefreshCw } from "lucide-react";
import { trpc } from "~/lib/trpc/client";
import { humanizeError } from "~/lib/errors";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { Button } from "~/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { ChannelAvatar } from "~/components/channel-avatar";
import { effectiveBoardId, type PinterestBoardsState, type PinterestChoice } from "~/lib/pinterest-post";

/** One board list per selected Pinterest channel; the card and the submit gate read the same state. */
export function usePinterestBoards(channelIds: string[]) {
  const results = trpc.useQueries((t) =>
    channelIds.map((channelId) => t.pinterest.boards({ channelId }, { staleTime: 60_000, retry: false }))
  );
  const boards: Record<string, PinterestBoardsState> = {};
  channelIds.forEach((id, i) => {
    const q = results[i];
    boards[id] = {
      status: q?.data ? "ready" : q?.error ? "error" : "loading",
      boards: q?.data?.boards ?? [],
      truncated: q?.data?.truncated ?? false,
      defaultBoardId: q?.data?.defaultBoardId ?? null,
      error: q?.error ? humanizeError(q.error, "Couldn't load boards. Try again.") : null,
    };
  });
  return { boards, retry: (id: string) => void results[channelIds.indexOf(id)]?.refetch() };
}

export function PinterestBoardPicker({
  channels,
  boards,
  choices,
  onChange,
  onRetry,
}: {
  channels: Array<{ id: string; name: string; avatar?: string | null }>;
  boards: Record<string, PinterestBoardsState>;
  choices: Record<string, PinterestChoice>;
  onChange: (channelId: string, next: PinterestChoice) => void;
  onRetry: (channelId: string) => void;
}) {
  return (
    <Card data-testid="pinterest-board-picker">
      <CardHeader className="pb-3">
        <CardTitle>Pinterest board</CardTitle>
        <CardDescription>Choose the board this Pin is saved to.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {channels.map((ch) => {
          const s = boards[ch.id];
          return (
            <div key={ch.id} className="space-y-2">
              <div className="flex items-center gap-2 text-sm font-medium">
                <ChannelAvatar avatar={ch.avatar} name={ch.name} className="h-6 w-6" fallbackClassName="text-[10px]" />
                <span className="truncate">{ch.name}</span>
              </div>
              {!s || s.status === "loading" ? (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" /> Loading boards…
                </p>
              ) : s.status === "error" ? (
                <div className="flex flex-wrap items-center gap-2 text-sm text-amber-600 dark:text-amber-400">
                  <AlertCircle className="h-4 w-4 flex-none" />
                  <span className="min-w-0 flex-1">{s.error}</span>
                  <Button type="button" variant="outline" size="sm" onClick={() => onRetry(ch.id)}>
                    <RefreshCw className="mr-1 h-3.5 w-3.5" /> Try again
                  </Button>
                </div>
              ) : s.boards.length === 0 ? (
                <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                  <span className="min-w-0 flex-1">This account has no boards. Create one on Pinterest, then reload.</span>
                  <Button type="button" variant="outline" size="sm" onClick={() => onRetry(ch.id)}>
                    <RefreshCw className="mr-1 h-3.5 w-3.5" /> Reload
                  </Button>
                </div>
              ) : (
                <>
                  <Select
                    value={effectiveBoardId(choices[ch.id], s)}
                    onValueChange={(id) => {
                      const b = s.boards.find((x) => x.id === id);
                      if (b) onChange(ch.id, { boardId: b.id, boardName: b.name.slice(0, 200) });
                    }}
                  >
                    <SelectTrigger aria-label={`Pinterest board for ${ch.name}`}>
                      <SelectValue placeholder="Choose a board" />
                    </SelectTrigger>
                    <SelectContent>
                      {s.boards.map((b) => (
                        <SelectItem key={b.id} value={b.id}>
                          {b.name}
                          {b.secret ? " (secret)" : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {s.truncated ? (
                    <p className="text-xs text-muted-foreground">Showing the first {s.boards.length} boards.</p>
                  ) : null}
                </>
              )}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
