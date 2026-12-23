"use client";

import { useState } from "react";
import { AlertCircle, Loader2, Plus, RefreshCw } from "lucide-react";
import { trpc } from "~/lib/trpc/client";
import { humanizeError } from "~/lib/errors";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { toast } from "~/hooks/use-toast";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { ChannelAvatar } from "~/components/channel-avatar";
import { effectiveBoardId, PINTEREST_TEST_MODE_MESSAGE, type PinterestBoardsState, type PinterestChoice } from "~/lib/pinterest-post";

/** One board list per selected Pinterest channel; the card and the submit gate read the same state. */
export function usePinterestBoards(channelIds: string[]) {
  const results = trpc.useQueries((t) =>
    channelIds.map((channelId) => t.pinterest.boards({ channelId }, { staleTime: 60_000, retry: false }))
  );
  // Boards created here. The sandbox list can lag behind a create, so they are
  // merged in until Pinterest lists them itself.
  const [created, setCreated] = useState<Record<string, PinterestBoardsState["boards"]>>({});
  const boards: Record<string, PinterestBoardsState> = {};
  channelIds.forEach((id, i) => {
    const q = results[i];
    const listed = q?.data?.boards ?? [];
    const extra = (created[id] ?? []).filter((b) => !listed.some((x) => x.id === b.id));
    boards[id] = {
      status: q?.data ? "ready" : q?.error ? "error" : "loading",
      boards: [...listed, ...extra],
      truncated: q?.data?.truncated ?? false,
      defaultBoardId: q?.data?.defaultBoardId ?? null,
      sandbox: q?.data?.sandbox ?? false,
      error: q?.error ? humanizeError(q.error, "Couldn't load boards. Try again.") : null,
    };
  });
  return {
    boards,
    retry: (id: string) => void results[channelIds.indexOf(id)]?.refetch(),
    addBoard: (id: string, board: PinterestBoardsState["boards"][number]) =>
      setCreated((prev) => ({ ...prev, [id]: [...(prev[id] ?? []), board] })),
  };
}

export function PinterestBoardPicker({
  channels,
  boards,
  choices,
  onChange,
  onRetry,
  onCreated,
}: {
  channels: Array<{ id: string; name: string; avatar?: string | null }>;
  boards: Record<string, PinterestBoardsState>;
  choices: Record<string, PinterestChoice>;
  onChange: (channelId: string, next: PinterestChoice) => void;
  onRetry: (channelId: string) => void;
  onCreated: (channelId: string, board: PinterestBoardsState["boards"][number]) => void;
}) {
  return (
    <Card data-testid="pinterest-board-picker">
      <CardHeader className="pb-3">
        <CardTitle>Pinterest board</CardTitle>
        <CardDescription>Choose the board this Pin is saved to.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {channels.some((ch) => boards[ch.id]?.sandbox) ? (
          <p
            role="note"
            className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-400"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 flex-none" />
            <span>{PINTEREST_TEST_MODE_MESSAGE}</span>
          </p>
        ) : null}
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
                <CreateBoard
                  channelId={ch.id}
                  onRetry={() => onRetry(ch.id)}
                  onCreated={(board) => {
                    onCreated(ch.id, board);
                    onChange(ch.id, { boardId: board.id, boardName: board.name.slice(0, 200) });
                  }}
                />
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

/** Empty board list: create one here (on Trial access the app uses Pinterest's sandbox, which has its own boards). */
function CreateBoard({
  channelId,
  onRetry,
  onCreated,
}: {
  channelId: string;
  onRetry: () => void;
  onCreated: (board: PinterestBoardsState["boards"][number]) => void;
}) {
  const [name, setName] = useState("PostAutomation");
  const create = trpc.pinterest.createBoard.useMutation({
    onSuccess: ({ board }) => {
      onCreated(board);
      toast({ title: `Board "${board.name}" created` });
    },
    onError: (err) =>
      toast({ title: humanizeError(err, "Couldn't create the board. Try again."), variant: "destructive" }),
  });
  const trimmed = name.trim();
  return (
    <div className="space-y-2 text-sm">
      <p className="text-muted-foreground">No boards found for this account. Create one to save the Pin to.</p>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={name}
          maxLength={50}
          onChange={(e) => setName(e.target.value)}
          aria-label="New board name"
          className="h-9 min-w-0 flex-1"
        />
        <Button
          type="button"
          size="sm"
          disabled={!trimmed || create.isPending}
          onClick={() => create.mutate({ channelId, name: trimmed })}
        >
          {create.isPending ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Plus className="mr-1 h-3.5 w-3.5" />}
          Create board
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          <RefreshCw className="mr-1 h-3.5 w-3.5" /> Reload
        </Button>
      </div>
    </div>
  );
}
