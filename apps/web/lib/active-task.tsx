"use client";

import { createContext, useContext, useState, useCallback, useEffect, type ReactNode } from "react";

export interface ActiveTask {
  id: string;
  type: "compose" | "generate" | "repurpose" | "publish" | "image";
  label: string;
  description?: string;
  href: string;
  /** Partial draft data to restore */
  draft?: {
    content?: string;
    channels?: string[];
    /** @deprecated kept for back-compat with persisted payloads — use `media` */
    mediaUrls?: string[];
    /**
     * Restorable attachments: items with a Media row id or a non-blob URL.
     * `superText` is the optional burned-strip config (kept as `unknown` so this
     * provider stays package-agnostic — ComposeTab re-validates it on restore).
     */
    media?: { url: string; mediaId?: string; superText?: unknown }[];
    /**
     * Compose's post type (2026-09-15). ABSENT ⇒ "post", so every draft written by
     * an earlier build restores exactly as it did before.
     */
    postType?: "post" | "story" | "article";
    /**
     * Instagram Story mentions (usernames, no `@`). Kept as `string[]` but
     * re-validated on restore — one malformed username reaching post.create
     * rejects the whole post.
     */
    storyMentions?: string[];
    /**
     * Manual per-channel captions (channelId → caption) from Compose's
     * "Different caption per channel" editor (2026-09-18). ABSENT ⇒ off, so a
     * draft from an earlier build restores exactly as before. Re-validated on
     * restore — kept loose here so this provider stays package-agnostic.
     */
    captionOverrides?: Record<string, string>;
    /**
     * Internal campaign name (2026-09-21) — groups the post in Insights →
     * Reports, never sent to a platform. ABSENT ⇒ an earlier build's draft,
     * which restores exactly as before.
     */
    campaignLabel?: string;
    /**
     * WordPress article fields (2026-10-04): title, excerpt, status, tag names,
     * per-channel term ids. Kept as `unknown` — ComposeTab re-validates it on
     * restore. ABSENT ⇒ an earlier build's draft, which restores unchanged.
     */
    article?: unknown;
    /**
     * TikTok posting choices per channel (2026-10-28): channelId → privacy,
     * interactions, disclosure, AI label. Kept as `unknown` — ComposeTab
     * re-validates it field by field (sanitizeRestoredTikTok). ABSENT ⇒ an
     * earlier build's draft, which restores unchanged.
     */
    tiktok?: unknown;
    /** Pinterest board per channel; re-validated by sanitizeRestoredPinterest. */
    pinterest?: unknown;
  };
  createdAt: number;
}

interface ActiveTaskContextValue {
  tasks: ActiveTask[];
  addTask: (task: ActiveTask) => void;
  updateTask: (id: string, updates: Partial<ActiveTask>) => void;
  removeTask: (id: string) => void;
  getTask: (id: string) => ActiveTask | undefined;
}

const ActiveTaskContext = createContext<ActiveTaskContextValue | null>(null);

const BASE_STORAGE_KEY = "pa-active-tasks";

function storageKey(userId?: string | null) {
  return userId ? `${BASE_STORAGE_KEY}:${userId}` : BASE_STORAGE_KEY;
}

function loadTasks(userId?: string | null): ActiveTask[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(storageKey(userId));
    if (!raw) return [];
    const tasks = JSON.parse(raw) as ActiveTask[];
    // Expire tasks older than 24 hours
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    return tasks.filter((t) => t.createdAt > cutoff);
  } catch {
    return [];
  }
}

function saveTasks(tasks: ActiveTask[], userId?: string | null) {
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(tasks));
  } catch {}
}

export function ActiveTaskProvider({ children, userId }: { children: ReactNode; userId?: string | null }) {
  const [tasks, setTasks] = useState<ActiveTask[]>([]);

  // Load from localStorage on mount and whenever userId changes (account switch)
  useEffect(() => {
    setTasks(loadTasks(userId));
  }, [userId]);

  // Persist whenever tasks change
  useEffect(() => {
    if (tasks.length > 0 || localStorage.getItem(storageKey(userId))) {
      saveTasks(tasks, userId);
    }
  }, [tasks, userId]);

  const addTask = useCallback((task: ActiveTask) => {
    setTasks((prev) => {
      const filtered = prev.filter((t) => t.id !== task.id);
      return [task, ...filtered].slice(0, 10); // max 10 tasks
    });
  }, []);

  const updateTask = useCallback((id: string, updates: Partial<ActiveTask>) => {
    setTasks((prev) =>
      prev.map((t) => (t.id === id ? { ...t, ...updates } : t))
    );
  }, []);

  const removeTask = useCallback((id: string) => {
    setTasks((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const getTask = useCallback(
    (id: string) => tasks.find((t) => t.id === id),
    [tasks]
  );

  return (
    <ActiveTaskContext.Provider value={{ tasks, addTask, updateTask, removeTask, getTask }}>
      {children}
    </ActiveTaskContext.Provider>
  );
}

export function useActiveTask() {
  const ctx = useContext(ActiveTaskContext);
  if (!ctx) throw new Error("useActiveTask must be used within ActiveTaskProvider");
  return ctx;
}
