"use client";

import { humanizeError } from "~/lib/errors";
import { orgHeaders } from "~/lib/org-header";
import { withNormalizedVideoMime } from "~/lib/video-mime";
import { withPosterHint } from "~/lib/video-poster";
import { prepareThumbnail } from "~/lib/thumbnail-image";
import { isVideoMediaItem, VIDEO_EXT_RE } from "~/components/previews/preview-media";
import { superTextConfigSchema, type SuperTextConfig } from "@postautomation/super-text";
import { buildSuperTextPayload } from "~/lib/super-text-payload";
import { SuperTextEditor } from "./SuperTextEditor";
import { VideoCoverPicker } from "./VideoCoverPicker";

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useRouter } from "next/navigation";
import { useActiveTask } from "~/lib/active-task";
import { trpc } from "~/lib/trpc/client";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "~/components/ui/card";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { DateTimePicker } from "~/components/ui/datetime-picker";
import { nowLocalDateTimeInput, scheduleTimeProblem } from "~/lib/local-datetime";
import { Badge } from "~/components/ui/badge";
import { Separator } from "~/components/ui/separator";
import { Switch } from "~/components/ui/switch";
import { buildCaptionOverridesPayload, sanitizeRestoredCaptionOverrides } from "~/lib/caption-overrides-payload";
import { buildFirstCommentsPayload, FIRST_COMMENTS_MAX, FIRST_COMMENT_TEXT_MAX, FIRST_COMMENT_DELAY_OPTIONS } from "~/lib/first-comment";
import { useToast } from "~/hooks/use-toast";
import {
  Sparkles,
  Send,
  Clock,
  Loader2,
  Save,
  AlertCircle,
  Eye,
  ImagePlus,
  X,
  Upload,
  FolderOpen,
  Search,
  Check,
  Video,
  Film,
  LayoutGrid,
} from "lucide-react";
import dynamic from "next/dynamic";
import { PostPreviewSwitcher } from "~/components/previews";
import { MediaPickerDialog } from "~/components/media-picker-dialog";
import { ImageGenerationPanel } from "~/components/content-agent/ImageGenerationPanel";
import { ChannelAvatar } from "~/components/channel-avatar";
import { ComposeChannelRow } from "~/components/content-agent/ComposeChannelRow";
import { PlatformIcon } from "~/components/icons/platform-icons";
import {
  platformCounts,
  filterByPlatform,
  computeSelectAll,
} from "~/lib/channel-platform-filter";
import {
  type PostType,
  storySelectableChannels,
  pruneSelectionForStory,
  groupSelectableIds,
  addMentions,
  sanitizeRestoredMentions,
  storyBlockReason,
  STORY_MAX_MENTIONS,
} from "~/lib/instagram-story";
import { captionBlockReason } from "~/lib/caption-coverage";
import { InstagramStoryPreview } from "~/components/previews/instagram-story-preview";
import {
  type ArticleState,
  EMPTY_ARTICLE,
  ARTICLE_TITLE_MAX,
  ARTICLE_EXCERPT_MAX,
  ARTICLE_STATUSES,
  ARTICLE_STATUS_LABELS,
  pruneSelectionForArticle,
  articleBlockReason,
  addArticleTags,
  buildArticlePayload,
  sanitizeRestoredArticle,
} from "~/lib/wordpress-article";
import { WordPressArticlePreview } from "~/components/previews/wordpress-article-preview";
import { ArticleTaxonomyPicker } from "~/components/content-agent/ArticleTaxonomyPicker";
import { TikTokPostSettings, useTikTokCreators } from "~/components/content-agent/TikTokPostSettings";
import { PinterestBoardPicker, usePinterestBoards } from "~/components/content-agent/PinterestBoardPicker";
import {
  type PinterestChoice,
  buildPinterestPayload,
  pinterestBlockReason,
  sanitizeRestoredPinterest,
} from "~/lib/pinterest-post";
import {
  type TikTokDraft,
  tiktokBlockReason,
  buildTikTokPayload,
  sanitizeRestoredTikTok,
  pickTikTokDrafts,
  tiktokConsentLine,
  tiktokDraftBlockReason,
  tiktokDraftNotice,
  selectedNonTikTokCount,
  aiCaptionTargetCount,
  tiktokProcessingNoticeApplies,
  TIKTOK_PROCESSING_NOTICE,
  TIKTOK_AI_CAPTIONS_ALL_TIKTOK_TEXT,
  TIKTOK_AI_CAPTIONS_ONE_OTHER_TEXT,
  TIKTOK_AI_CAPTIONS_MIXED_TEXT,
} from "~/lib/tiktok-post";
import {
  type VideoProbeOutcome,
  VIDEO_PROBE_TIMEOUT_MS,
  videoLengthStatus,
  probedDurationFor,
} from "~/lib/video-length-probe";

const MediaEditor = dynamic(
  () => import("~/components/media-editor/MediaEditor").then((m) => ({ default: m.MediaEditor })),
  { ssr: false }
);

interface ComposeTabProps {
  initialContent?: string;
  initialImage?: string;
  initialImageMediaId?: string;
  /**
   * Multiple pre-uploaded media ids (in order) to pre-attach — used by the
   * Repurpose carousel "Create Post" deep link so ALL slides attach, not just
   * the cover. Each already has a Media DB row, so post-create uses the id
   * directly (no URL download needed). Takes precedence over initialImage.
   */
  initialMediaIds?: string[];
  /** Parallel slide preview URLs for initialMediaIds (same order). */
  initialMediaUrls?: string[];
  onPostCreated?: () => void;
  externalMediaToAdd?: { dataUrl: string } | null;
  onExternalMediaConsumed?: () => void;
  /**
   * Whether the compose tab is the ACTIVE tab. Under forceMount the component
   * stays mounted across tab switches, so the sessionStorage "Use in Post"
   * pickup keys off this instead of mount. Leave undefined where ComposeTab
   * is always visible — undefined behaves as active.
   */
  isActive?: boolean;
  /**
   * Monotonic counter bumped by the page header's "Create Design" button. The
   * design puts that CTA in the page header (not inside the compose column), so
   * the header owns the click and this opens the MediaEditor here. Any increase
   * opens the editor; the initial 0/undefined never does.
   */
  openDesignSignal?: number;
}

// Fix #24: sessionStorage key for carrying draft content from GenerateTab / ImageTab
const COMPOSE_DRAFT_KEY = "compose:draftContent";

// The shared video classifier for postMedia items lives in preview-media.tsx
// (imported above) so the media tile, the submit gates and the Post Preview
// `mediaKinds` cannot drift apart again — a local case-sensitive copy of it
// misclassified uppercase-".MOV" library picks as images, which hid the
// Thumbnail/Super-text controls AND fed the video URL into <img> (the WebKit
// whole-file memory ingest, 2026-09-01).
// Tiles for local videos above this size skip the inline metadata <video> —
// WebKit does GB-scale opportunistic read bursts on high-bitrate blobs.
const TILE_VIDEO_PREVIEW_MAX_BYTES = 256 * 1024 * 1024;

/*
 * The tile's hover-reveal control strip (Edit / Thumbnail / Super text).
 * ONE base so the three cannot drift apart visually — they stack on the same
 * tile edge, so a difference in height or type size reads as a rendering bug.
 * The `[@media(hover:hover)]` gating is load-bearing: it keeps the controls
 * permanently visible on touch devices while desktop stays hover-reveal.
 */
const TILE_STRIP =
  "absolute left-0 right-0 py-0.5 text-center text-[10px] leading-[1.6] tracking-[0.02em] opacity-100 transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100";
// Control carries no value yet — a quiet scrim over the media.
const TILE_STRIP_IDLE = "bg-black/55 font-medium text-white";
/*
 * Control HAS a value. The design's active fill is the gold accent, NOT
 * `bg-primary` — primary is the bone surface fill here, so an "on" strip
 * painted with it reads as off (the same trap `.pa-cta-gold` exists for).
 */
const TILE_STRIP_SET = "bg-gold font-semibold text-[hsl(var(--gold-foreground))]";

// Module-scope FIFO semaphore bounding CONCURRENT FILE uploads (spans the
// image + video pickers and survives re-renders). Each multipart upload
// already runs 4 parallel part-PUTs; without this, selecting 8 files starts
// 32 competing pipelines on one uplink and queued parts burn their 10-min
// timers on congestion. Cap 2: a stalled multi-GB video never fully blocks a
// quick image upload.
const MAX_CONCURRENT_FILE_UPLOADS = 2;
let activeFileUploads = 0;
const fileUploadWaiters: (() => void)[] = [];
async function acquireUploadSlot(signal?: AbortSignal): Promise<void> {
  while (activeFileUploads >= MAX_CONCURRENT_FILE_UPLOADS) {
    await new Promise<void>((resolve) => fileUploadWaiters.push(resolve));
    if (signal?.aborted) {
      // We consumed a wakeup meant to admit one waiter — pass it on.
      fileUploadWaiters.shift()?.();
      throw new Error("Upload aborted");
    }
  }
  activeFileUploads++;
}
function releaseUploadSlot(): void {
  activeFileUploads = Math.max(0, activeFileUploads - 1);
  fileUploadWaiters.shift()?.();
}

export function ComposeTab({ initialContent, initialImage, initialImageMediaId, initialMediaIds, initialMediaUrls, onPostCreated, externalMediaToAdd, onExternalMediaConsumed, isActive, openDesignSignal }: ComposeTabProps) {
  const router = useRouter();
  const { toast } = useToast();
  const [content, setContent] = useState(initialContent || "");
  const [selectedChannels, setSelectedChannels] = useState<string[]>([]);
  // Stable across renders so the memoized ComposeChannelRow skips re-rendering
  // while the user types a caption (2026-11-10).
  const toggleChannel = useCallback((id: string) => {
    setSelectedChannels((prev) => (prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]));
  }, []);
  const [scheduledAt, setScheduledAt] = useState("");
  // The Schedule button opens the picker when no usable time is set yet.
  const [schedulePickerOpen, setSchedulePickerOpen] = useState(false);
  const scheduleCardRef = useRef<HTMLDivElement>(null);
  // PR-5: unique caption per channel (AI) — only meaningful with >1 channel.
  const [uniqueCaptions, setUniqueCaptions] = useState(false);
  // Per-channel SUPER TEXT (2026-10-02): AI writes a different strip line per
  // channel and each channel publishes its own burned video. Sent only when a
  // video actually carries super text and >1 channel is selected.
  // ON by default (owner, 2026-10-03: the ask was "automatic" — a multi-channel
  // video with a strip should fan out different lines without a second click;
  // the first live post went out with one line on every channel because the
  // switch sat off). The card stays visible so it can be turned off per post.
  const [uniqueSuperText, setUniqueSuperText] = useState(true);
  // Manual per-channel captions (2026-09-18): channelId → caption, edited under
  // the Captions card when `customCaptions` is on. The map is never pruned on
  // deselect; buildCaptionOverridesPayload sends only STILL-selected channels.
  // Off / empty ⇒ the payload omits the key and the post is byte-identical.
  // Internal campaign name (2026-09-21). Never sent to a platform — it only
  // groups posts in Insights → Reports. Persisted with the draft like any other
  // compose field.
  const [campaignLabel, setCampaignLabel] = useState("");
  const [customCaptions, setCustomCaptions] = useState(false);
  // Automatic first comments on every Instagram and Facebook target, posted
  // after the post goes live (2026-10-17; several, Facebook and a delay since
  // 2026-11-03). Sent only when an Instagram or Facebook channel is selected
  // and never for a story or an article — see firstCommentPayload.
  const [firstComments, setFirstComments] = useState<string[]>([""]);
  const [firstCommentDelay, setFirstCommentDelay] = useState(0);
  const [captionOverrides, setCaptionOverrides] = useState<Record<string, string>>({});
  const [isGenerating, setIsGenerating] = useState(false);
  const [postMedia, setPostMedia] = useState<{ url: string; mediaId?: string; file?: File; uploading?: boolean; progress?: number; superText?: SuperTextConfig; thumbnail?: { mediaId: string; url: string }; thumbnailUploading?: boolean }[]>([]);
  // Index into postMedia whose super text is being edited (null = dialog closed).
  const [superTextEditIndex, setSuperTextEditIndex] = useState<number | null>(null);
  // Cover picker for one video tile, keyed on the tile URL (never the index —
  // the tile X-button re-indexes postMedia while the dialog is open).
  const [coverPickerTileUrl, setCoverPickerTileUrl] = useState<string | null>(null);
  // Live mirror of postMedia for post-await reads in async handlers. A `landed`
  // flag mutated INSIDE a setPostMedia updater is unreliable: React runs the
  // updater eagerly only when that hook's queue is empty, so with any other
  // update in flight the flag was still false when read back — which toasted
  // "That video was removed while the cover was uploading" while the attach had
  // in fact landed (owner-reported 2026-09-02). A ref read at event time sees
  // the last committed state, which after a seconds-long upload is exact.
  // ⚠️ Deliberately a render-body assignment, NOT a [postMedia]-keyed effect —
  // see the OOM rule: never key a ComposeTab effect on the array identity.
  const postMediaRef = useRef(postMedia);
  postMediaRef.current = postMedia;
  // Aspect ratio of the first attached video (width/height). Null until measured.
  // Used to block non-vertical videos chosen as YouTube Shorts before publishing,
  // since YouTube only treats 9:16 vertical/square clips as Shorts and the worker
  // would otherwise reject a landscape Short after a slow upload.
  const [videoAspect, setVideoAspect] = useState<number | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingImageIndex, setEditingImageIndex] = useState<number | null>(null);
  const [editorPreview, setEditorPreview] = useState<string | null>(null);
  const [showMediaPicker, setShowMediaPicker] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [channelSearch, setChannelSearch] = useState("");
  const [channelDropdownOpen, setChannelDropdownOpen] = useState(false);
  // Platform filter for the channel picker. `null` = All. This narrows only what
  // the picker DISPLAYS (and therefore what "Select all" acts on) — it never
  // touches `selectedChannels`, so switching filters preserves picks made under
  // a previous filter.
  const [platformFilter, setPlatformFilter] = useState<string | null>(null);
  const [formatByChannelId, setFormatByChannelId] = useState<Record<string, "FEED" | "REEL" | "STORY" | "SHORT" | "VIDEO" | "CAROUSEL">>({});
  const [ytMetadata, setYtMetadata] = useState<{ title?: string; privacyStatus?: "public" | "unlisted" | "private" }>({});
  // Story mode (2026-09-15; Facebook Pages added 2026-09-16). "story" publishes
  // ONE image or video as a STORY to Instagram accounts and/or Facebook Pages,
  // and can tag people on Instagram (Meta's Page Stories API has no tagging).
  // Every branch below that reads `isStoryMode` is the pre-feature code when it
  // is false.
  const [postType, setPostType] = useState<PostType>("post");
  const isStoryMode = postType === "story";
  // Article mode (2026-10-04): ONE blog post (title + Markdown body + excerpt +
  // status + categories/tags) to WordPress sites only. `content` is the body.
  const isArticleMode = postType === "article";
  const [article, setArticle] = useState<ArticleState>(EMPTY_ARTICLE);
  const [articleTagInput, setArticleTagInput] = useState("");
  // Stable string for the draft-persist effect (the OOM dep rule: never key an
  // effect on an object identity that is rebuilt per keystroke).
  const articleSignature = JSON.stringify(article);
  const [storyMentions, setStoryMentions] = useState<string[]>([]);
  // TikTok posting card (2026-10-28): one draft per TikTok channel (each
  // creator allows different options). Never pruned on deselect —
  // buildTikTokPayload sends only still-selected channels.
  const [tiktokDrafts, setTiktokDrafts] = useState<Record<string, TikTokDraft>>({});
  // Board per Pinterest channel. Never pruned on deselect; the payload is.
  const [pinterestChoices, setPinterestChoices] = useState<Record<string, PinterestChoice>>({});
  // Length of the first attached video, from the SAME metadata probe as
  // videoAspect (no second media element). Null until measured.
  const [videoDurationSec, setVideoDurationSec] = useState<number | null>(null);
  // Which URL the probe last finished, and how. A reading counts only for the
  // URL it was taken from (videoLengthStatus) — so TikTok's length check never
  // judges video B by video A's duration, even for the one render before the
  // effect below resets the numbers.
  const [videoProbe, setVideoProbe] = useState<VideoProbeOutcome | null>(null);
  const [storyMentionInput, setStoryMentionInput] = useState("");
  const [storyMentionError, setStoryMentionError] = useState<string | null>(null);
  const channelSectionRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const { addTask, removeTask, getTask } = useActiveTask();
  const TASK_ID = "compose-draft";

  // Fix #24: read draft content/image from sessionStorage (set by GenerateTab /
  // ImageTab "Use in Post"). Re-fires whenever the compose tab becomes ACTIVE —
  // with forceMount the component never remounts on tab switch, so a mount-only
  // effect would run once at page load (key absent) and the handoff would die.
  // The keys only exist right after a "Use in Post" click, so re-firing on
  // every activation is harmless; removeItem keeps a key from firing later.
  useEffect(() => {
    if (typeof window === "undefined" || isActive === false) return;
    if (!initialContent) {
      const draft = sessionStorage.getItem(COMPOSE_DRAFT_KEY);
      if (draft) {
        setContent(draft);
        sessionStorage.removeItem(COMPOSE_DRAFT_KEY);
      }
    }
    if (!initialImage) {
      const imgRaw = sessionStorage.getItem("compose:draftImage");
      if (imgRaw) {
        try {
          const img = JSON.parse(imgRaw) as { url: string; mediaId: string };
          setPostMedia((prev) => [...prev, { url: img.url, mediaId: img.mediaId }]);
        } catch {}
        sessionStorage.removeItem("compose:draftImage");
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive]);

  // Close channel dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (channelSectionRef.current && !channelSectionRef.current.contains(e.target as Node)) {
        setChannelDropdownOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Restore draft from active task. Hydration-aware: on a hard reload the
  // ActiveTaskProvider loads localStorage in a parent effect AFTER this child
  // mounts, so getTask() is empty on first run — getTask's identity changes
  // when the provider hydrates (useCallback on [tasks]), re-firing this effect.
  // restoredRef + empty-state guards prevent clobbering anything typed since.
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current || initialContent) return;
    const saved = getTask(TASK_ID);
    if (!saved?.draft) return;
    restoredRef.current = true;
    if (saved.draft.content && !content.trim()) setContent(saved.draft.content);
    if (saved.draft.channels?.length && selectedChannels.length === 0) {
      setSelectedChannels(saved.draft.channels);
    }
    // Story mode + mentions. Absent ⇒ Post mode, so a draft from an older build
    // restores exactly as before. The mentions are re-validated rather than
    // trusted: one malformed username reaching post.create rejects the WHOLE
    // post, the same failure shape the superText/cover restores guard against.
    // Pruning the channel list to Instagram is left to the effect below, which
    // also covers the (common) case of the channel query resolving after this.
    if (saved.draft.postType === "story") setPostType("story");
    if (saved.draft.postType === "article") {
      setPostType("article");
      const restoredArticle = sanitizeRestoredArticle(saved.draft.article);
      if (restoredArticle) setArticle(restoredArticle);
    }
    // TikTok settings: re-validated field by field; an unknown privacy level
    // comes back as "not chosen" and the gate asks again.
    const restoredTikTok = sanitizeRestoredTikTok(saved.draft.tiktok);
    if (Object.keys(restoredTikTok).length > 0) setTiktokDrafts(restoredTikTok);
    const restoredPinterest = sanitizeRestoredPinterest(saved.draft.pinterest);
    if (Object.keys(restoredPinterest).length > 0) setPinterestChoices(restoredPinterest);
    const restoredMentions = sanitizeRestoredMentions(saved.draft.storyMentions);
    if (restoredMentions.length > 0) setStoryMentions(restoredMentions);
    // Per-channel captions: re-validated (a malformed entry from an older build
    // or hand-edited storage is dropped, never sent). Presence turns the editor
    // on so the restored captions are visible, not silently attached.
    const restoredOverrides = sanitizeRestoredCaptionOverrides(saved.draft.captionOverrides);
    if (Object.keys(restoredOverrides).length > 0) {
      setCaptionOverrides(restoredOverrides);
      setCustomCaptions(true);
    }
    // Campaign label: re-validated like everything else — a hand-edited or
    // older-build value that is not a string is dropped, and the server caps it
    // at 120 anyway.
    if (typeof saved.draft.campaignLabel === "string" && saved.draft.campaignLabel.trim()) {
      setCampaignLabel(saved.draft.campaignLabel.slice(0, 120));
    }
    // Restore attachments that are losslessly restorable (Media-row id or a
    // non-blob URL). Never resurrect blob: tiles (their File died with the old
    // page) and never pre-empt deep-link media (carousel/initialImage flow).
    const hasDeepLinkMedia = (initialMediaIds && initialMediaIds.length > 0) || !!initialImage;
    const media = (saved.draft.media ?? []).filter(
      (m) => m.mediaId || (m.url && !m.url.startsWith("blob:"))
    );
    if (!hasDeepLinkMedia && media.length > 0) {
      setPostMedia((prev) =>
        prev.length === 0
          ? media.map(({ url, mediaId, superText, thumbnail }: any) => {
              // Re-validate: a draft persisted by an older build (or hand-edited
              // localStorage) must never inject an invalid config into post.create.
              const parsed = superText ? superTextConfigSchema.safeParse(superText) : null;
              // Same defensive rule for the cover: only a well-formed reference
              // survives, and only its mediaId is ever sent onward. A stale id is
              // caught by post.create's ownership check rather than trusted here.
              const cover =
                thumbnail && typeof thumbnail.mediaId === "string" && thumbnail.mediaId
                  ? { mediaId: thumbnail.mediaId, url: typeof thumbnail.url === "string" ? thumbnail.url : "" }
                  : null;
              return {
                url,
                mediaId,
                ...(parsed?.success ? { superText: parsed.data } : {}),
                ...(cover ? { thumbnail: cover } : {}),
              };
            })
          : prev
      );
      // Reconcile restored ids against the live library (best-effort, mirrors
      // the channel-id reconciliation above): a Media row deleted since the
      // draft was saved would otherwise fail the ENTIRE post.create at submit.
      // Stripping the id keeps the tile — resolvePostMediaIds re-resolves the
      // URL losslessly if the object still exists, else surfaces a clear
      // per-item error instead of an opaque whole-post rejection.
      // ⚠️ Include the restored COVER ids. They are sent to post.create, which
      // runs assertMediaOwned on them — so a cover whose Media row was deleted
      // since the draft was saved would kill the ENTIRE post with an opaque
      // FORBIDDEN, with no UI affordance to clear it. Verified alongside the
      // attachment ids and stripped the same way.
      const ids = media
        .flatMap((m: any) => [m.mediaId, m.thumbnail?.mediaId])
        .filter((x: unknown): x is string => typeof x === "string" && !!x);
      if (ids.length > 0) {
        void utils.media.verifyIds
          .fetch({ ids })
          .then(({ ownedIds }) => {
            const owned = new Set(ownedIds);
            if (ids.every((id) => owned.has(id))) return;
            setPostMedia((prev) =>
              prev.map((m) => {
                const next = m.mediaId && !owned.has(m.mediaId) ? { ...m, mediaId: undefined } : m;
                // Drop a cover whose Media row is gone: the tile survives, the
                // user simply re-picks, instead of every submit failing.
                return next.thumbnail && !owned.has(next.thumbnail.mediaId)
                  ? { ...next, thumbnail: undefined }
                  : next;
              })
            );
          })
          .catch(() => {
            // Transient verify failure — keep the restored tiles untouched.
          });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [getTask]);

  // Track compose as active task when content is being written.
  // Keyed on a signature of the PERSISTED fields (url + mediaId) — not the
  // postMedia array identity, which changes on every upload-progress tick.
  // The old [postMedia] dep made every tick do a synchronous localStorage
  // JSON write plus an ActiveTaskProvider re-render of the whole subtree,
  // several times per second for the duration of a video upload.
  const draftMediaSignature = useMemo(
    // superText included so an overlay edit re-persists the draft; still a
    // STRING (never the postMedia array identity — see the comment above).
    () => JSON.stringify(postMedia.map((m) => [m.url, m.mediaId ?? null, m.superText ?? null, m.thumbnail?.mediaId ?? null])),
    [postMedia]
  );
  // Mentions change only on an explicit edit, so a string signature is enough to
  // key the persist effect without reintroducing an identity-keyed dependency.
  const storyMentionsSignature = storyMentions.join(",");
  // Same rule for the per-channel captions: a string signature, so the persist
  // effect re-fires on an actual edit and never on object identity.
  const captionOverridesSignature = customCaptions ? JSON.stringify(captionOverrides) : "";
  // TikTok drafts of the SELECTED channels only, keyed by a JSON string — never
  // the drafts object (the OOM dep rule).
  const tiktokDraftsToPersist = pickTikTokDrafts(tiktokDrafts, selectedChannels);
  const tiktokDraftsSignature = JSON.stringify(tiktokDraftsToPersist);
  const pinterestToPersist = buildPinterestPayload(pinterestChoices, selectedChannels)?.byChannel;
  const pinterestSignature = JSON.stringify(pinterestToPersist ?? {});
  useEffect(() => {
    if (
      content.trim().length > 0 ||
      selectedChannels.length > 0 ||
      postMedia.length > 0 ||
      storyMentions.length > 0 ||
      article.title.trim().length > 0
    ) {
      addTask({
        id: TASK_ID,
        type: "compose",
        label: isStoryMode ? "Composing story" : isArticleMode ? "Composing article" : "Composing post",
        description:
          (isArticleMode ? article.title.slice(0, 60) : "") ||
          content.slice(0, 60) ||
          (isStoryMode ? "New story" : isArticleMode ? "New article" : "New post"),
        href: "/dashboard/content-agent?tab=compose",
        draft: {
          content,
          channels: selectedChannels,
          postType,
          storyMentions,
          // Only when the editor is on and holds something — an older-build draft
          // (key absent) restores exactly as before.
          ...(customCaptions && Object.keys(captionOverrides).length > 0 ? { captionOverrides } : {}),
          // Same rule: only when set, so an older-build draft restores unchanged.
          ...(campaignLabel.trim() ? { campaignLabel } : {}),
          // Article fields only in article mode — an older-build draft (key
          // absent) restores exactly as before.
          ...(isArticleMode ? { article } : {}),
          // Only when a TikTok channel has settings — an older-build draft (key
          // absent) restores exactly as before.
          ...(Object.keys(tiktokDraftsToPersist).length > 0 ? { tiktok: tiktokDraftsToPersist } : {}),
          ...(pinterestToPersist ? { pinterest: pinterestToPersist } : {}),
          mediaUrls: postMedia.map((m) => m.url),
          // Only losslessly-restorable items (library picks, AI images,
          // completed uploads) — blob-only tiles can't survive a remount.
          media: postMedia
            .filter((m) => m.mediaId || (m.url && !m.url.startsWith("blob:")))
            .map(({ url, mediaId, superText, thumbnail }) => ({
              url,
              mediaId,
              ...(superText ? { superText } : {}),
              ...(thumbnail ? { thumbnail } : {}),
            })),
        },
        createdAt: getTask(TASK_ID)?.createdAt || Date.now(),
      });
    } else {
      removeTask(TASK_ID);
    }
    // postMedia is read in the body but deliberately keyed via its persisted
    // signature — see the comment above draftMediaSignature. Same for mentions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content, selectedChannels, draftMediaSignature, postType, storyMentionsSignature, captionOverridesSignature, campaignLabel, articleSignature, tiktokDraftsSignature, pinterestSignature]);

  useEffect(() => {
    if (initialContent) setContent(initialContent);
    // Carousel deep link: pre-attach ALL slide media ids (in order) so the post
    // attaches every slide. Each id already has a Media row, so post-create uses
    // the id directly; the parallel URL (if present) is only for the thumbnail.
    if (initialMediaIds && initialMediaIds.length > 0) {
      setPostMedia((prev) =>
        prev.length === 0
          ? initialMediaIds.map((mediaId, i) => ({ url: initialMediaUrls?.[i] || "", mediaId }))
          : prev
      );
    } else if (initialImage) {
      setPostMedia((prev) => (prev.length === 0 ? [{ url: initialImage, mediaId: initialImageMediaId }] : prev));
    }
  }, [initialContent, initialImage, initialMediaIds, initialMediaUrls]);

  useEffect(() => {
    if (!externalMediaToAdd) return;
    const { dataUrl } = externalMediaToAdd;
    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (match) {
      const mimeType = match[1] ?? "image/png";
      const byteString = atob(match[2] ?? "");
      const ab = new ArrayBuffer(byteString.length);
      const ia = new Uint8Array(ab);
      for (let i = 0; i < byteString.length; i++) ia[i] = byteString.charCodeAt(i);
      const file = new File([ab], `ai-image-${Date.now()}.png`, { type: mimeType });
      const objectUrl = URL.createObjectURL(file);
      // Add without auto-uploading — media record is created only when the post is submitted
      setPostMedia((prev) => [...prev, { url: objectUrl, file }]);
    }
    onExternalMediaConsumed?.();
  }, [externalMediaToAdd]);

  const { data: channels, isLoading: channelsLoading } = trpc.channel.list.useQuery();
  // Campaign names already used by this org — suggestions only, so a typo just
  // starts a new group rather than failing anything.
  const { data: existingCampaigns } = trpc.analytics.campaignLabels.useQuery();
  const { data: recentlyUsedIds } = trpc.channel.recentlyUsed.useQuery();
  // Channel Groups (org-scoped) power the "Groups" quick-select block below.
  // Group selection state is always DERIVED from selectedChannels — never
  // persisted (draft persistence saves the flat channel id list only).
  const { data: channelGroups } = trpc.channelGroup.list.useQuery();
  const utils = trpc.useUtils();

  // Reconcile the selected channels against the live (org-scoped) channel list.
  // A restored draft or stale UI state can hold channel IDs that no longer exist
  // — e.g. a channel that was deleted, or disconnected+reconnected (which mints a
  // NEW id). Submitting those phantom IDs makes post.create reject the whole
  // request with "One or more channels do not belong to this organization."
  // Drop any selected ID that isn't in the current channel list so only real,
  // owned channels are ever submitted.
  // ⚠️ Also keyed on postType. This is the ONLY place that sees channels arriving
  // AFTER a draft restore, so it is where a story's Instagram-only rule has to be
  // enforced for anything the mode-switch handler never touched: a restored
  // draft, a group cache that lags a platform change, or hand-edited storage.
  // Without it a Facebook id stays selected while the picker shows only
  // Instagram, and post.create rejects the whole thing AFTER the media upload.
  useEffect(() => {
    if (!channels) return;
    const liveIds = new Set((channels as any[]).map((c) => c.id));
    setSelectedChannels((prev) => {
      const reconciled = prev.filter((id) => liveIds.has(id));
      if (postType === "article") {
        const { next } = pruneSelectionForArticle(reconciled, channels as any[]);
        return next.length === prev.length ? prev : next;
      }
      if (postType !== "story") {
        return reconciled.length === prev.length ? prev : reconciled;
      }
      const { next } = pruneSelectionForStory(reconciled, channels as any[]);
      return next.length === prev.length ? prev : next;
    });
  }, [channels, postType]);

  // Measure the first attached video's aspect ratio so we can warn about
  // non-vertical Shorts before publishing.
  //
  // ⚠️ MUST stay keyed on the first video's URL STRING — never on the postMedia
  // array. Every whole-percent upload-progress tick rewrites postMedia with a
  // new identity; a [postMedia] dep re-ran this effect per tick, creating a
  // fresh detached <video> (a whole media player + metadata demux of the file)
  // several times per second for the entire upload. WebKit caps live media
  // players and frees them lazily, so a fast uplink exhausted the pool within
  // seconds and ballooned the tab until the OS killed it (confirmed on prod
  // nginx logs 2026-07-21: parts 200 OK, then all in-flight parts cut at the
  // moment the tab died). Same class of bug as the ActivityPanel SSE storm.
  const firstVideoUrl = useMemo(() => {
    const videoItem = postMedia.find((m) => {
      const t = m.file?.type ?? "";
      return t.startsWith("video/") || VIDEO_EXT_RE.test(m.url);
    });
    return videoItem?.url ?? null;
  }, [postMedia]);
  useEffect(() => {
    // A different video (or none): forget the previous one's measurements
    // first. They used to survive a swap, so the Shorts check and TikTok's
    // length check could judge the new video by the old one's numbers.
    setVideoAspect(null);
    setVideoDurationSec(null);
    if (!firstVideoUrl) {
      setVideoProbe(null);
      return;
    }
    const probedUrl = firstVideoUrl;
    const el = document.createElement("video");
    el.preload = "metadata";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (status: VideoProbeOutcome["status"]) => {
      if (settled) return;
      settled = true;
      setVideoProbe({ url: probedUrl, status });
    };
    // Full WebKit teardown: clearing the handler alone leaves the media
    // player alive until GC — removeAttribute + load() releases it now.
    // Released the moment metadata arrives (not just on unmount): an idle
    // media element bound to a high-bitrate blob triggers GB-scale
    // opportunistic read bursts in WebKit (measured 2026-07-21).
    const release = () => {
      if (timer !== undefined) clearTimeout(timer);
      el.onloadedmetadata = null;
      el.onerror = null;
      el.removeAttribute("src");
      el.load();
    };
    el.onloadedmetadata = () => {
      if (el.videoWidth > 0 && el.videoHeight > 0) {
        setVideoAspect(el.videoWidth / el.videoHeight);
      }
      // TikTok's max_video_post_duration_sec check reads this — same element.
      if (Number.isFinite(el.duration) && el.duration > 0) {
        setVideoDurationSec(el.duration);
        finish("done");
      } else {
        finish("failed");
      }
      release();
    };
    // Unreadable here (codec, network): the length is UNKNOWN, not zero and not
    // the previous video's. TikTok's gate does not block on it — the server
    // and the publish worker check the length again.
    el.onerror = () => {
      setVideoAspect(null);
      setVideoDurationSec(null);
      finish("failed");
      release();
    };
    // A probe that never answers (stalled remote URL) must not hold the
    // TikTok gate on "Checking the video's length…" forever.
    timer = setTimeout(() => {
      finish("failed");
      release();
    }, VIDEO_PROBE_TIMEOUT_MS);
    el.src = probedUrl;
    return release;
  }, [firstVideoUrl]);

  // Warn before leaving while media is still uploading. Closing/refreshing the
  // tab mid-multipart-upload is unrecoverable: the in-flight parts are orphaned
  // on S3 (no abort fires) and no Media row exists yet. This guards accidental
  // navigation — it cannot (and shouldn't) block a real crash.
  // `isUploading` covers the submit-time path (resolvePostMediaIds re-uploads
  // items whose auto-upload failed) which never sets item-level flags.
  // Any media transfer in flight — INCLUDING a cover upload, which arms its own
  // flag. Kept as one predicate so a future upload path cannot desync the three
  // places that gate on it (wake lock / beforeunload, submit, save-as-draft).
  const mediaBusy = postMedia.some((m) => m.uploading || m.thumbnailUploading);
  const anyUploading = isUploading || mediaBusy;
  useEffect(() => {
    if (!anyUploading) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [anyUploading]);

  // iOS Safari never fires beforeunload and suspends the page on backgrounding
  // (XHRs stall; WebKit may jettison the tab). We can't prevent that — but on
  // return we can tell the user their upload may have been interrupted instead
  // of leaving a silently frozen tile. Coarse-pointer gate keeps desktop
  // tab-switching (where background XHRs continue fine) noise-free; the toast
  // renders on RETURN only (rendering is paused while hidden).
  const isTouchDevice =
    typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches;
  const hiddenAtRef = useRef<number | null>(null);
  useEffect(() => {
    if (!anyUploading || !isTouchDevice) return;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAtRef.current = Date.now();
      } else if (hiddenAtRef.current && Date.now() - hiddenAtRef.current > 10_000) {
        hiddenAtRef.current = null;
        toast({
          title: "Upload may have been interrupted",
          description:
            "The app was in the background for a while. Keep this screen open and awake until the upload finishes.",
          variant: "destructive",
        });
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [anyUploading, isTouchDevice]);

  // Keep the screen awake while media uploads run — mobile auto-lock suspends
  // the page exactly like backgrounding (XHRs stall; iOS may jettison the tab,
  // orphaning multipart parts). Best-effort + additive: no-op where
  // unsupported, no permission prompt, and the OS auto-releases the sentinel
  // whenever the page hides — so re-acquire on return to visibility.
  useEffect(() => {
    if (!anyUploading || typeof navigator === "undefined" || !("wakeLock" in navigator)) return;
    let sentinel: { release(): Promise<void> } | null = null;
    let disposed = false;
    const acquire = async () => {
      try {
        const s = await (
          navigator as unknown as {
            wakeLock: { request(t: "screen"): Promise<{ release(): Promise<void> }> };
          }
        ).wakeLock.request("screen");
        if (disposed) {
          // Effect cleaned up while the request was pending — don't leak it.
          s.release().catch(() => {});
          return;
        }
        sentinel = s;
      } catch {
        // Page hidden / battery saver / unsupported — ignore.
      }
    };
    void acquire();
    const onVis = () => {
      if (!disposed && document.visibilityState === "visible") void acquire();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVis);
      sentinel?.release().catch(() => {});
      sentinel = null;
    };
  }, [anyUploading]);

  const createPost = trpc.post.create.useMutation({
    onSuccess: (post: any, variables) => {
      // PR-5: a unique-captions post is parked while the fanout worker writes
      // one caption per channel — say so instead of the generic toast. TikTok
      // targets are not counted: the fan-out never writes a TikTok caption.
      const fanoutCount = post?.metadata?.captionFanout?.requested ? aiCaptionTargetCount(post?.targets) : 0;
      const created =
        fanoutCount > 0
          ? { title: "Post created!", description: `Generating ${fanoutCount} unique captions — publishing when ready.` }
          : { title: "Post created!", description: "Your post has been saved successfully." };
      // TikTok processes a video after it is sent (guideline notice). Read from
      // the SERVER's targets. Keyed on what the user did (publish/schedule send
      // scheduledAt; Save as Draft never does), not on the post's status: a
      // post parked as DRAFT for caption fan-out or a super-text burn still
      // publishes on its own.
      const toTikTok = tiktokProcessingNoticeApplies({
        sentForPublishing: !!variables?.scheduledAt,
        targets: post?.targets,
      });
      toast(toTikTok ? { ...created, description: `${created.description} ${TIKTOK_PROCESSING_NOTICE}` } : created);
      // Invalidate recently used cache so it refreshes
      utils.channel.recentlyUsed.invalidate();
      setContent("");
      setSelectedChannels([]);
      setScheduledAt("");
      setUniqueCaptions(false);
      setCustomCaptions(false);
      setCaptionOverrides({});
      setFirstComments([""]);
      setFirstCommentDelay(0);
      setPostMedia([]);
      // Mentions are per-story. Carrying them over would silently re-tag the
      // previous story's people on the next one.
      setStoryMentions([]);
      setStoryMentionInput("");
      setStoryMentionError(null);
      // ⚠️ The MODE and the per-channel Reel/Story picker reset too (2026-10-03).
      // They used to be kept ("someone posting a story usually has another to
      // post"), and the owner's next video went out as a 24-hour STORY instead
      // of a reel: nothing in the form had asked again, and the only signs were
      // the small tab and the button label. A format that silently carries into
      // the next post is a quiet loss of the user's intent — the same class as
      // the stale-picker trap sanitizeFormatByChannelId closes server-side. A
      // fresh post starts as a Post; choosing Story is one click.
      setPostType("post");
      setFormatByChannelId({});
      // Article fields are per article — the next one starts blank.
      setArticle(EMPTY_ARTICLE);
      setArticleTagInput("");
      // TikTok choices are per post — the next one must be chosen again
      // (TikTok's guidelines forbid a carried-over default).
      setPinterestChoices({});
      setTiktokDrafts({});
      removeTask(TASK_ID);
      onPostCreated?.();
      // Open the post's detail page so the live upload/publish progress and final
      // status are visible immediately — instead of leaving the user on compose
      // with no indication of where the post went.
      if (post?.id) router.push(`/dashboard/posts/${post.id}`);
    },
    onError: (err) => {
      toast({ title: "Error", description: humanizeError(err), variant: "destructive" });
    },
  });
  const saveGeneratedImage = trpc.image.saveGenerated.useMutation();
  const generateAI = trpc.ai.generateContent.useMutation();
  const { data: aiConfig } = trpc.ai.getConfig.useQuery();
  const generateCarousel = trpc.post.generateCarousel.useMutation();
  // Multipart upload mutations — used by uploadFileToS3 below
  const uploadInitiate = trpc.upload.initiate.useMutation();
  const uploadSignPart = trpc.upload.signPart.useMutation();
  const uploadComplete = trpc.upload.complete.useMutation();
  const uploadAbort = trpc.upload.abort.useMutation();
  const [isGeneratingCarousel, setIsGeneratingCarousel] = useState(false);
  const [carouselSlideCount, setCarouselSlideCount] = useState(5);
  const [aiPrompt, setAiPrompt] = useState("");
  const [isCreatingWithAI, setIsCreatingWithAI] = useState(false);

  const handleAIGenerate = async () => {
    if (!content) return;
    if (!aiConfig?.anyConfigured) {
      toast({
        title: "AI not configured",
        description: "No AI provider API key is set. Add OPENAI_API_KEY, ANTHROPIC_API_KEY, or GOOGLE_GEMINI_API_KEY to your environment.",
        variant: "destructive",
      });
      return;
    }
    setIsGenerating(true);
    // Pick the first available provider
    const provider = aiConfig.deepseek ? "deepseek" : aiConfig.openai ? "openai" : aiConfig.anthropic ? "anthropic" : "gemini";
    try {
      const enhancePrompt = `ENHANCE the following social media post for better engagement. IMPORTANT RULES:
1. Do NOT change the core meaning or topic
2. Do NOT invent or fabricate any facts, names, movie titles, dates, prices, or statistics
3. If the content mentions specific items (movies, people, events), keep ONLY those that are factually correct
4. If the content asks about upcoming/latest/trending topics, the system will provide VERIFIED REAL-TIME DATA — use ONLY that data
5. Remove any information you cannot verify as factual
6. Improve writing quality, grammar, formatting, and add relevant hashtags
7. If the original content contains a list, only include items that are verified in the real-time data provided

Original post:
${content}`;
      const result = await generateAI.mutateAsync({ prompt: enhancePrompt, provider });
      setContent(result.content);
      toast({ title: "Content enhanced!", description: "AI verified and improved your content." });
    } catch {
      // Error toast is surfaced by the global mutationCacheOnError handler
      // (lib/trpc/react.tsx). Do NOT toast here too — it would double-toast.
    }
    setIsGenerating(false);
  };

  const handleCreateWithAI = async () => {
    if (!aiPrompt.trim()) return;
    if (!aiConfig?.anyConfigured) {
      toast({
        title: "AI not configured",
        description: "No AI provider API key is set. Add OPENAI_API_KEY, ANTHROPIC_API_KEY, or GOOGLE_GEMINI_API_KEY to your environment.",
        variant: "destructive",
      });
      return;
    }
    setIsCreatingWithAI(true);
    const provider = aiConfig.deepseek ? "deepseek" : aiConfig.openai ? "openai" : aiConfig.anthropic ? "anthropic" : "gemini";
    try {
      const selectedPlatform = channels?.find((ch: any) => selectedChannels.includes(ch.id))?.platform as string | undefined;
      const result = await generateAI.mutateAsync({
        prompt: aiPrompt,
        provider,
        platform: selectedPlatform || undefined,
      });
      setContent(result.content);
      setAiPrompt("");
      toast({ title: "Content created!", description: "AI generated your post. You can edit it before publishing." });
    } catch {
      // Error toast is surfaced by the global mutationCacheOnError handler
      // (lib/trpc/react.tsx). Do NOT toast here too — it would double-toast.
    }
    setIsCreatingWithAI(false);
  };

  // Track carousel generation as active task
  useEffect(() => {
    if (isGeneratingCarousel) {
      addTask({
        id: "compose-carousel",
        type: "image",
        label: `Generating ${carouselSlideCount} carousel slides`,
        description: content.slice(0, 40) || "Carousel",
        href: "/dashboard/content-agent?tab=compose",
        createdAt: Date.now(),
      });
    } else {
      removeTask("compose-carousel");
    }
  }, [isGeneratingCarousel]);

  const handleGenerateCarousel = async () => {
    if (!content || content.trim().length < 10) {
      toast({ title: "Content too short", description: "Write some content first to generate carousel slides.", variant: "destructive" });
      return;
    }
    setIsGeneratingCarousel(true);
    // Find selected channel info for branding
    const selectedChannel = (channels as any[])?.find((c: any) => selectedChannels.includes(c.id));
    try {
      const result = await generateCarousel.mutateAsync({
        content,
        slideCount: carouselSlideCount,
        channelName: selectedChannel?.name || "",
        channelHandle: selectedChannel?.username || "",
        channelLogoUrl: selectedChannel?.avatar || undefined,
      });
      // Replace existing media with carousel slides
      setPostMedia(result.slides.map((s) => ({ url: s.url, mediaId: s.mediaId })));
      toast({
        title: "Carousel generated!",
        description: `${result.slideCount} slides created and ready to post.`,
      });
    } catch {
      // Error toast is surfaced by the global mutationCacheOnError handler
      // (lib/trpc/react.tsx). Do NOT toast here too — it would double-toast.
    }
    setIsGeneratingCarousel(false);
  };

  /**
   * Switch between a normal post and an Instagram story.
   *
   * Going INTO story mode prunes non-Instagram picks and says how many went —
   * silently dropping a channel the user chose is the kind of quiet loss this
   * compose screen has been bitten by before. Going back to Post mode keeps the
   * (Instagram) selection: nothing about it is invalid for a normal post.
   */
  const switchPostType = (next: PostType) => {
    if (next === postType) return;
    setPostType(next);
    if (next === "post") return;
    // ⚠️ Only prune against a LOADED list. With `channels` still undefined the
    // helper sees zero Instagram ids and would wipe the whole selection — then
    // toast that it removed them. The [channels, postType] effect below prunes
    // for real once the query resolves.
    if (!channels) return;
    const { next: pruned, removed } =
      next === "story"
        ? pruneSelectionForStory(selectedChannels, channels as any[])
        : pruneSelectionForArticle(selectedChannels, channels as any[]);
    if (removed > 0) {
      setSelectedChannels(pruned);
      toast({
        title: next === "story" ? "Switched to Story" : "Switched to Article",
        description:
          next === "story"
            ? `${removed} channel${removed === 1 ? "" : "s"} removed — stories publish to Instagram and Facebook only.`
            : `${removed} channel${removed === 1 ? "" : "s"} removed — articles publish to WordPress sites only.`,
      });
    }
    // ⚠️ Deliberately NOT resetting platformFilter or uniqueCaptions here. Both
    // are already neutralised wherever story mode reads them (the list uses
    // `isStoryMode ? null : platformFilter`; the payload and the captions card
    // both check `!isStoryMode`). Resetting them only destroyed the user's
    // Post-mode choices on the way back — and because this line sat after the
    // `!channels` early return, the same click did it or not depending on
    // whether the channel query had resolved.
  };

  const commitMentionInput = () => {
    if (!storyMentionInput.trim()) return;
    const { mentions, invalid, dropped } = addMentions(storyMentions, storyMentionInput);
    setStoryMentions(mentions);
    setStoryMentionInput("");
    setStoryMentionError(
      invalid.length > 0
        ? `Not a valid Instagram username: ${invalid.join(", ")}`
        : dropped > 0
          ? `You can tag up to ${STORY_MAX_MENTIONS} people.`
          : null
    );
  };

  const handleOpenEditor = (imageIndex?: number) => {
    setEditingImageIndex(imageIndex ?? null);
    setEditorOpen(true);
  };

  /**
   * The page header's "Create Design" CTA. Keyed on the signal value ONLY — not
   * on `handleOpenEditor`, which is a fresh closure every render and would
   * re-open the editor on any re-render (the ActivityPanel SSE-storm dep rule).
   */
  useEffect(() => {
    if (!openDesignSignal) return;
    setEditingImageIndex(null);
    setEditorOpen(true);
  }, [openDesignSignal]);

  const handleEditorApply = async (blobUrl: string) => {
    // Convert blob URL to File
    const resp = await fetch(blobUrl);
    const blob = await resp.blob();
    const file = new File([blob], `design-${Date.now()}.png`, { type: "image/png" });
    if (editingImageIndex !== null) {
      // The tile being replaced may still be auto-uploading — abort the OLD
      // transfer first (mirrors the X-button) or it completes headless into an
      // orphan Media row while its abort handle desyncs from the new url.
      const old = postMedia[editingImageIndex];
      if (old) uploadAbortsRef.current.get(old.url)?.abort();
      setPostMedia((prev) => prev.map((item, i) => (i === editingImageIndex ? { url: blobUrl, file, uploading: true } : item)));
    } else {
      setPostMedia((prev) => [...prev, { url: blobUrl, file, uploading: true }]);
    }
    startAutoUpload(file, blobUrl);
    setEditorOpen(false);
    setEditingImageIndex(null);
    setEditorPreview(null);
  };

  const handleEditorCancel = () => {
    setEditorOpen(false);
    setEditingImageIndex(null);
    setEditorPreview(null);
  };

  const startAutoUpload = (file: File, objectUrl: string) => {
    // One AbortController per in-flight tile, keyed by its preview objectUrl —
    // removing the tile aborts the transfer (frees the S3 multipart parts)
    // instead of leaving a ghost multi-GB upload running.
    const controller = new AbortController();
    uploadAbortsRef.current.set(objectUrl, controller);
    (async () => {
      await acquireUploadSlot(controller.signal);
      try {
        return await uploadFileToS3(file, objectUrl, controller.signal);
      } finally {
        releaseUploadSlot();
      }
    })()
      .then(({ id, url }) => {
        // Swap the tile/preview to the durable S3 URL once the Media row
        // exists: the blob: URL only lives as long as this page, previews
        // render local blobs as a placeholder (WebKit ingest guard), and a
        // restored draft can't resurrect a blob — the remote URL fixes all
        // three at once.
        setPostMedia((prev) =>
          prev.map((item) =>
            item.url === objectUrl ? { ...item, mediaId: id, url: url || item.url, uploading: false, progress: 100 } : item
          )
        );
        if (url && objectUrl.startsWith("blob:")) {
          // Deferred so the re-rendered <video> has committed its new src
          // before the blob backing the old src is released.
          setTimeout(() => URL.revokeObjectURL(objectUrl), 5_000);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return; // user removed the tile — silent
        toast({ title: "Upload failed", description: humanizeError(err), variant: "destructive" });
        setPostMedia((prev) =>
          prev.map((item) => (item.url === objectUrl ? { ...item, uploading: false } : item))
        );
      })
      .finally(() => {
        uploadAbortsRef.current.delete(objectUrl);
      });
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;
    Array.from(files).forEach((file) => {
      if (!file.type.startsWith("image/")) {
        // Windows/mobile pickers occasionally report an EMPTY type for odd
        // extensions — say so instead of silently dropping the file.
        toast({
          title: "File skipped",
          description: `"${file.name}" isn't a recognized image${file.type ? ` (${file.type})` : ""}. Use JPG, PNG, GIF, WebP or AVIF.`,
          variant: "destructive",
        });
        return;
      }
      if (file.size > 50 * 1024 * 1024) {
        toast({ title: "Image too large", description: "Images must be under 50MB.", variant: "destructive" });
        return;
      }
      const url = URL.createObjectURL(file);
      setPostMedia((prev) => [...prev, { url, file, uploading: true }]);
      startAutoUpload(file, url);
    });
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleVideoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;
    Array.from(files).forEach((rawFile) => {
      // Normalize patchy OS MIME reporting (empty type for .mov/.mp4 on
      // Windows, Apple's video/x-m4v alias) before the type gates — the
      // server allowlist keys on this type.
      const file = withNormalizedVideoMime(rawFile) ?? rawFile;
      if (!file.type.startsWith("video/")) {
        toast({
          title: "File skipped",
          description: `"${file.name}" isn't a recognized video${file.type ? ` (${file.type})` : ""}. Use MP4, MOV or WebM.`,
          variant: "destructive",
        });
        return;
      }
      if (file.size > 4 * 1024 * 1024 * 1024) {
        toast({ title: "Video too large", description: "Videos must be under 4GB.", variant: "destructive" });
        return;
      }
      const url = URL.createObjectURL(file);
      setPostMedia((prev) => [...prev, { url, file, uploading: true }]);
      startAutoUpload(file, url);
    });
    if (videoInputRef.current) videoInputRef.current.value = "";
  };

  const handleMediaLibrarySelect = (url: string, _fileName: string, mediaId?: string) => {
    setPostMedia((prev) => [...prev, { url, mediaId }]);
    setShowMediaPicker(false);
  };

  // Abort controllers for in-flight tile uploads, keyed by preview objectUrl.
  const uploadAbortsRef = useRef(new Map<string, AbortController>());

  // On TRUE unmount (route navigation away — tab switches keep this mounted
  // via forceMount), abort every in-flight upload: the component state that
  // could ever attach the result is gone, so letting the transfer run headless
  // just wastes bandwidth and orphans parts. Drives the same abort path as the
  // tile X-button; aborts are toast-silent. StrictMode-safe: map is empty at
  // mount, so the dev double-invoke aborts nothing.
  useEffect(() => {
    const aborts = uploadAbortsRef.current;
    return () => {
      aborts.forEach((c) => c.abort());
    };
  }, []);

  /**
   * Attach a user-uploaded custom cover to a video tile.
   *
   * The image is uploaded through the SAME path as any other media, so it lands
   * as an ordinary org-owned Media row — which is what lets post.create verify
   * ownership and resolve the public URL server-side instead of trusting us.
   *
   * ⚠️ Only the mediaId is ever sent to the API; the url kept here is purely for
   * the tile preview.
   */
  const handleThumbnailUpload = async (idx: number, file: File) => {
    if (!file.type.startsWith("image/")) {
      toast({
        title: "Thumbnails must be an image",
        description: "Choose a photo — JPEG, PNG, HEIC or WebP all work; it's converted and resized automatically.",
        variant: "destructive",
      });
      return;
    }
    // ⚠️ Capture a STABLE identity before the await. `idx` is a positional index
    // and the tile X-button re-indexes with `filter((_, i) => i !== idx)`, so a
    // post-await positional write can land on the WRONG tile — or on none — while
    // still toasting success. The Thumbnail control is disabled while the tile's
    // own video is uploading, which is what keeps this url stable (startAutoUpload
    // swaps a tile's blob: url to the durable S3 url when that upload completes).
    const tileUrl = postMedia[idx]?.url;
    if (!tileUrl) return;

    // ⚠️ Arm an in-flight flag. Without one, both submit guards pass mid-upload and
    // the post publishes WITHOUT the cover while the success toast still fires —
    // silent loss of an explicit user input, and unrecoverable for an IG Reel whose
    // cover cannot be changed after publishing.
    setPostMedia((prev) => prev.map((m) => (m.url === tileUrl ? { ...m, thumbnailUploading: true } : m)));
    try {
      // Fit the image CLIENT-SIDE instead of refusing it. The old hard 2MB
      // refusal ("Thumbnail is too large") fired on routine phone photos, and
      // non-JPEG/PNG formats died server-side with an opaque error. Cropped to
      // the video's aspect when known — a cover is a stand-in frame — and
      // compressed under YouTube's 2MB cap. Zero server load: canvas work
      // happens in the browser and only the ≤2MB result is uploaded.
      const prepared = await prepareThumbnail(
        file,
        tileUrl === firstVideoUrl ? videoAspect : null
      );
      if (!prepared.ok) {
        toast({ title: "Couldn't use that image", description: prepared.reason, variant: "destructive" });
        return;
      }
      const { id, url } = await uploadFileToS3(prepared.file);
      // Post-await existence check via the ref mirror, NOT a flag mutated inside
      // the state updater (React doesn't guarantee when updaters run — the flag
      // pattern toasted a false "video was removed" whenever another update was
      // in flight, while the attach actually landed). The updater stays pure.
      if (!postMediaRef.current.some((m) => m.url === tileUrl)) {
        toast({
          title: "Thumbnail not attached",
          description: "That video was removed while the cover was uploading. Pick it again.",
          variant: "destructive",
        });
        return;
      }
      setPostMedia((prev) =>
        prev.map((m) =>
          m.url === tileUrl
            ? { ...m, thumbnail: { mediaId: id, url: url || URL.createObjectURL(prepared.file) } }
            : m
        )
      );
      toast({
        title: "Thumbnail attached",
        description: prepared.note
          ? `${prepared.note} It will be used as the cover where the platform supports it.`
          : "It will be used as the cover where the platform supports it.",
      });
    } catch (err: any) {
      toast({
        title: "Couldn't upload that thumbnail",
        description: humanizeError(err) || "Please try a different image.",
        variant: "destructive",
      });
    } finally {
      setPostMedia((prev) => prev.map((m) => (m.url === tileUrl ? { ...m, thumbnailUploading: false } : m)));
    }
  };

  const uploadFileToS3 = async (
    file: File,
    objectUrl?: string,
    signal?: AbortSignal
  ): Promise<{ id: string; url?: string }> => {
    // Small files (≤8MB) use the legacy single-shot endpoint — faster and no CORS prerequisite.
    // Larger files use direct-to-S3 multipart uploads (browser → S3) so we don't buffer
    // multi-GB videos in the Next.js process memory.
    const MULTIPART_THRESHOLD = 8 * 1024 * 1024;

    if (file.size <= MULTIPART_THRESHOLD) {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/upload", { method: "POST", headers: orgHeaders(), body: form, signal });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((err as any).error || "Upload failed");
      }
      const data = await res.json();
      return { id: data.id, url: data.url };
    }

    const { uploadFileMultipart } = await import("~/lib/upload-multipart");
    // Cap progress re-paints at ~4/s. The multipart engine already reports
    // whole-percent changes only, but on a fast uplink a mid-size video
    // crosses 10+ percent boundaries per second — and every setPostMedia
    // re-renders the entire compose tree. 100% always paints (completion).
    let lastProgressPaintAt = 0;
    const result = await uploadFileMultipart({
      file,
      signal,
      onProgress: (percent) => {
        if (!objectUrl) return;
        const now = Date.now();
        if (percent < 100 && now - lastProgressPaintAt < 250) return;
        lastProgressPaintAt = now;
        setPostMedia((prev) =>
          prev.map((item) => (item.url === objectUrl ? { ...item, progress: percent } : item))
        );
      },
      api: {
        initiate: (input) => uploadInitiate.mutateAsync(input),
        signPart: (input) => uploadSignPart.mutateAsync(input),
        complete: (input) => uploadComplete.mutateAsync(input),
        abort: (input) => uploadAbort.mutateAsync(input),
      },
    });
    return { id: result.id, url: result.url };
  };

  /**
   * Turn the current `postMedia` into the ordered mediaIds the post needs,
   * resolving EVERY item shape — and NEVER silently dropping one.
   *
   * Item shapes:
   *  - { mediaId }            → use it directly (already an org Media row)
   *  - { file }               → upload now → mediaId
   *  - { url } (no id, no file) → resolve to an existing org Media row by URL
   *      (lossless), else download+reupload as a last resort.
   *
   * Bug this fixes (live-repro'd on prod 2026-06-26): a Repurpose "Create Post"
   * deep link `?aiImage=<url>` that arrives WITHOUT `aiMediaId` hydrates a
   * url-only `postMedia` item. The old create handlers persisted only
   * `mediaId`/`file`, so the url-only item was SKIPPED → a post with no image
   * while the preview still showed it. We now resolve it; if an image item
   * genuinely can't be resolved we THROW so the caller blocks the create with a
   * clear toast instead of silently saving a media-less post.
   *
   * blob: object-URLs are local-only previews and are NEVER a resolvable source
   * on their own — such an item must also carry a `file` (it always does), so a
   * blob-without-file is treated as unresolvable.
   */
  const resolvePostMediaIds = async (): Promise<string[]> => {
    // First pass: collect url-only items (no mediaId, no file, non-blob) and
    // resolve them to existing org Media ids in ONE round-trip.
    const urlOnly = postMedia
      .filter((m) => !m.mediaId && !m.file && m.url && !m.url.startsWith("blob:"))
      .map((m) => m.url);
    let urlToId: Record<string, string> = {};
    if (urlOnly.length > 0) {
      try {
        const { map } = await utils.media.resolveByUrl.fetch({ urls: Array.from(new Set(urlOnly)) });
        urlToId = map;
      } catch {
        // resolver unavailable → fall through to per-item download+reupload below
      }
    }

    const mediaIds: string[] = [];
    const unresolved: string[] = [];
    for (const item of postMedia) {
      if (item.mediaId) {
        mediaIds.push(item.mediaId);
      } else if (item.file) {
        const { id } = await uploadFileToS3(item.file, item.url);
        // Persist the id so a later failure in this loop (or a createPost
        // error) doesn't force a full re-upload on retry — the retry then
        // takes the item.mediaId fast path above.
        setPostMedia((prev) => prev.map((m) => (m.url === item.url ? { ...m, mediaId: id } : m)));
        mediaIds.push(id);
      } else if (item.url && !item.url.startsWith("blob:")) {
        // Prefer the lossless resolve (existing org Media row for this URL)…
        const resolved = urlToId[item.url];
        if (resolved) {
          mediaIds.push(resolved);
          continue;
        }
        // …otherwise download the external URL and re-upload it. If THAT fails,
        // record it as unresolved (do NOT silently drop — the old bug).
        try {
          const resp = await fetch(item.url);
          if (!resp.ok) throw new Error(`fetch ${resp.status}`);
          const blob = await resp.blob();
          const ext = item.url.match(/\.(png|jpg|jpeg|webp|gif|mp4|webm|mov)(?:\?|$)/i)?.[1] || "jpg";
          const file = new File([blob], `compose-${Date.now()}.${ext}`, { type: blob.type || "image/jpeg" });
          mediaIds.push((await uploadFileToS3(file)).id);
        } catch {
          unresolved.push(item.url);
        }
      } else {
        // blob: with no file, or empty url — nothing we can persist.
        unresolved.push(item.url || "(unknown)");
      }
    }

    if (unresolved.length > 0) {
      throw new Error(
        `${unresolved.length} attached ${unresolved.length === 1 ? "image" : "images"} could not be saved. ` +
          `Please re-attach the image and try again.`,
      );
    }
    return mediaIds;
  };

  const handleSubmit = async (publishNow: boolean) => {
    // A story carries no visible caption, so its note is optional — but it still
    // needs somewhere to go.
    if (needsSharedCaption || selectedChannels.length === 0) {
      toast({
        title: "Missing required fields",
        description: isStoryMode
          ? "Select at least one Instagram or Facebook channel."
          : isArticleMode
            ? "Select at least one WordPress site."
            : selectedChannels.length === 0
            ? "Select at least one channel."
            : // Names the actual way out when per-channel captions are half-filled,
              // e.g. "1 of 3 channels still have no caption."
              (captionBlock ?? "Add a caption."),
        variant: "destructive",
      });
      return;
    }

    const stillUploading = postMedia.some((item) => item.uploading || item.thumbnailUploading);
    if (stillUploading) {
      toast({ title: "Please wait", description: "Media is still uploading...", variant: "destructive" });
      return;
    }

    if (storyBlock) {
      toast({ title: "Story not ready", description: storyBlock, variant: "destructive" });
      return;
    }

    if (articleBlock) {
      toast({ title: "Article not ready", description: articleBlock, variant: "destructive" });
      return;
    }

    if (pinterestBlock) {
      toast({ title: "Pinterest post not ready", description: pinterestBlock, variant: "destructive" });
      return;
    }

    if (tiktokBlock) {
      toast({ title: "TikTok post not ready", description: tiktokBlock, variant: "destructive" });
      return;
    }

    // Only meaningful in Post mode — `youtubeBlockReason` is null in story mode
    // (a story cannot target YouTube at all).
    if (youtubeBlockReason) {
      toast({
        title: premiumBlock ? "Paid plan needed" : "Cannot publish to YouTube",
        description: youtubeBlockReason,
        variant: "destructive",
      });
      return;
    }

    // Schedule with no time, or a time that has passed: say so and open the
    // picker. The button used to be silently DISABLED until a time was set,
    // which read as "the schedule option is gone" (2026-10-12).
    if (!publishNow) {
      const problem = scheduleTimeProblem(scheduledAt);
      if (problem) {
        toast({ title: "Choose when to publish", description: problem, variant: "destructive" });
        scheduleCardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
        setSchedulePickerOpen(true);
        return;
      }
    }

    try {
      setIsUploading(true);
      // Resolve every attached media item to a real mediaId. Throws (and blocks
      // the create) if an attached image can't be saved — no silent media-less post.
      const mediaIds = await resolvePostMediaIds();

      // Super text: key each config by its RESOLVED media id. resolvePostMediaIds
      // pushes exactly one id per postMedia item (or throws), so index i lines up
      // with postMedia[i]. Re-validated here so a stale restored draft can never
      // 400 the whole post — an invalid config is simply dropped.
      const superTextByMediaId = buildSuperTextPayload(postMedia, mediaIds);
      // Manual per-channel captions: only still-selected channels, only captions
      // that actually differ from the shared one. Never for a story (no caption).
      const manualCaptions =
        !isStoryMode && !isArticleMode && customCaptions
          ? buildCaptionOverridesPayload(captionOverrides, selectedChannels, content)
          : {};

      createPost.mutate({
        content,
        channelIds: selectedChannels,
        ...(Object.keys(manualCaptions).length > 0 && { captionOverrides: manualCaptions }),
        ...firstCommentPayload(),
        // TikTok settings per channel (privacy, interactions, disclosure, AI
        // label). Omitted without a TikTok channel ⇒ the post is sent as before.
        ...tiktokPayload(),
        ...pinterestPayload(),
        // Internal grouping label for Reports. Omitted when blank ⇒ the post is
        // written exactly as before.
        ...(campaignLabel.trim() && { campaignLabel: campaignLabel.trim() }),
        // DateTimePicker emits a LOCAL "YYYY-MM-DDTHH:mm" string; the API's
        // z.string().datetime() requires full ISO — convert at the submit
        // boundary exactly like BulkTab and the post-detail page do. Sending
        // the raw picker value 400s every Compose "Schedule" click.
        scheduledAt: publishNow
          ? new Date().toISOString()
          : scheduledAt
            ? new Date(scheduledAt).toISOString()
            : undefined,
        // PR-5: only sent on the schedule/publish path (draft-save keeps it off).
        // Never for a story — it displays no caption to vary.
        // Not when every selected channel is TikTok: the fan-out never writes a
        // TikTok caption, so there would be nothing for it to do.
        ...(!isStoryMode && !isArticleMode && uniqueCaptions && selectedChannels.length > 1 && aiCaptionChannelCount > 1 && { uniqueCaptions: true }),
        // Per-channel super text: only meaningful when a strip is actually
        // configured on a video AND the post fans out to >1 channel.
        ...(uniqueSuperText && selectedChannels.length > 1 && Object.keys(superTextByMediaId).length > 0 && { uniqueSuperText: true }),
        ...(mediaIds.length > 0 && { mediaIds }),
        // The per-channel picker is a Post-mode control, and its map is never
        // pruned. The server forces STORY on every story target anyway; not
        // sending it keeps a stale REEL/SHORT out of the story payload entirely.
        ...(!isStoryMode && !isArticleMode && Object.keys(formatByChannelId).length > 0 && { formatByChannelId }),
        ...(isStoryMode && { story: { mentions: effectiveStoryMentions } }),
        // Tags on an Instagram feed post / reel (2026-11-24). Same list as the
        // story tags; sent only in Post mode with an Instagram channel selected.
        ...(!isStoryMode && !isArticleMode && effectiveStoryMentions.length > 0 && { instagramTags: effectiveStoryMentions }),
        // Article mode: title/excerpt/status/taxonomy. Its PRESENCE makes the
        // post an article server-side (WordPress-only channels enforced there too).
        ...(isArticleMode && { article: buildArticlePayload(article, selectedChannels) }),
        ...(() => {
          // ONE cover per post: the platforms each have exactly one (a reel
          // cover, a Facebook video thumbnail, a YouTube thumbnail), and keying
          // by mediaId would break anyway — super-text/optimize repoint the
          // attachment to a DERIVED Media row before publish. Take the first
          // video that has one.
          //
          // A story takes NEITHER: Meta rejects cover_url on a STORIES container,
          // and YouTube metadata is meaningless. Super text still applies — it is
          // burned into the video before anything publishes.
          const cover = postMedia.find((m) => m.thumbnail)?.thumbnail;
          // An article takes neither a video cover nor YouTube metadata.
          const md = isStoryMode || isArticleMode
            ? { ...(Object.keys(superTextByMediaId).length > 0 ? { superText: superTextByMediaId } : {}) }
            : {
                ...ytMetadata,
                ...(Object.keys(superTextByMediaId).length > 0 ? { superText: superTextByMediaId } : {}),
                ...(cover ? { videoThumbnail: { mediaId: cover.mediaId } } : {}),
              };
          return Object.keys(md).length > 0 ? { metadata: md } : {};
        })(),
      });
    } catch (err: any) {
      toast({
        title: "Couldn't attach your image",
        description: humanizeError(err) || "Failed to save the attached image. Please re-attach and try again.",
        variant: "destructive",
      });
    } finally {
      setIsUploading(false);
    }
  };

  const charCount = content.length;

  /** First comments for post.create, or nothing (no IG/FB channel, story, article, all blank). */
  function firstCommentPayload(): { firstComments?: string[]; firstCommentDelayMinutes?: number } {
    const hasCommentChannel = (channels ?? []).some(
      (ch: any) => selectedChannels.includes(ch.id) && (ch.platform === "INSTAGRAM" || ch.platform === "FACEBOOK")
    );
    return buildFirstCommentsPayload({
      comments: firstComments,
      delayMinutes: firstCommentDelay,
      hasCommentChannel,
      isStoryMode,
      isArticleMode,
    });
  }

  /** `{ tiktok: { byChannel } }` for post.create, or nothing (no TikTok channel / nothing chosen yet). */
  function tiktokPayload(): { tiktok?: NonNullable<ReturnType<typeof buildTikTokPayload>> } {
    if (isStoryMode || isArticleMode) return {};
    const tiktok = buildTikTokPayload(tiktokDrafts, selectedTikTokIds);
    return tiktok ? { tiktok } : {};
  }

  /** `{ pinterest: { byChannel } }`, or nothing (the server then uses the connected board). */
  function pinterestPayload(): { pinterest?: NonNullable<ReturnType<typeof buildPinterestPayload>> } {
    const pinterest = buildPinterestPayload(pinterestChoices, selectedPinterestChannels.map((ch) => ch.id));
    return pinterest ? { pinterest } : {};
  }

  const selectedPlatforms: string[] = channels
    ? channels
        .filter((ch: any) => selectedChannels.includes(ch.id))
        .map((ch: any) => (ch.platform as string).toLowerCase())
        .filter((p: string, i: number, arr: string[]) => arr.indexOf(p) === i)
    : [];

  // YouTube only accepts video uploads — gate the UI to prevent invalid combinations.
  // ⚠️ `false` in story mode. A story can only target Instagram, so any YouTube id
  // still sitting in the selection is stale state the prune effect is about to
  // clear — surfacing "YouTube requires a video" there would name a platform the
  // user cannot even see in the picker.
  const hasYouTube = !isStoryMode && !isArticleMode && selectedPlatforms.includes("youtube");
  const hasInstagram = selectedPlatforms.includes("instagram");
  // ⚠️ Tags only mean something on Instagram, and only while an Instagram
  // channel is actually selected. The raw state is KEPT (re-selecting Instagram
  // restores what the user typed), but nothing downstream — preview, payload or
  // draft — sees tags that cannot be delivered.
  const effectiveStoryMentions = hasInstagram ? storyMentions : [];
  const hasVideoAttached = postMedia.some((m) => {
    const t = m.file?.type ?? "";
    return t.startsWith("video/") || VIDEO_EXT_RE.test(m.url);
  });
  const hasImageAttached = postMedia.some((m) => {
    const t = m.file?.type ?? "";
    return t.startsWith("image/") || /\.(jpe?g|png|gif|webp|avif)(\?|$)/i.test(m.url);
  });
  // Is any selected YouTube channel set to publish as a Short?
  const youtubeShortSelected = (channels as any[] | undefined)?.some(
    (ch) => ch.platform === "YOUTUBE" && selectedChannels.includes(ch.id) && formatByChannelId[ch.id] === "SHORT"
  ) ?? false;
  // A Short must be vertical/square (height >= width). videoAspect = width/height,
  // so a Short requires aspect <= 1. Landscape (aspect > 1) can't become a Short.
  const shortNeedsVertical = youtubeShortSelected && hasVideoAttached && videoAspect !== null && videoAspect > 1;

  // Block publish if YouTube is selected with: (a) no video, (b) any image attached,
  // or (c) a non-vertical video chosen as a Short.
  // Premium-platform gate (2026-12-03): on a Free workspace with no active trial,
  // only Facebook/Instagram/Threads can publish. Rides the YouTube blocker so the
  // buttons, the amber notice and the submit check all pick it up; the server
  // enforces the same rule (post.create) and the worker backstops it.
  const { data: planForGate } = trpc.billing.currentPlan.useQuery(undefined, { staleTime: 60_000 });
  const lockedPremiumPlatforms =
    planForGate?.platformGate?.access === "locked"
      ? [
          ...new Set(
            (channels ?? [])
              .filter(
                (ch: any) =>
                  selectedChannels.includes(ch.id) &&
                  !(planForGate.platformGate.freePlatforms as string[]).includes(ch.platform)
              )
              .map((ch: any) => premiumPlatformName(ch.platform as string))
          ),
        ]
      : [];
  const premiumBlock = lockedPremiumPlatforms.length
    ? `${lockedPremiumPlatforms.join(", ")} ${lockedPremiumPlatforms.length > 1 ? "need" : "needs"} a paid plan — ${
        planForGate?.platformGate?.trialEndsAt ? "your free trial has ended" : "this workspace is on the Free plan"
      }. Deselect ${lockedPremiumPlatforms.length > 1 ? "them" : "it"} or upgrade under Billing. Facebook and Instagram stay free.`
    : null;
  const youtubeBlockReason = premiumBlock ?? (hasYouTube
    ? !hasVideoAttached
      ? "YouTube requires a video. Attach an MP4/WebM/MOV before publishing."
      : hasImageAttached
        ? "YouTube does not accept images. Remove image attachments before publishing."
        : shortNeedsVertical
          ? "This video is landscape — YouTube Shorts must be vertical (9:16). Switch the format to “Video”, or attach a vertical clip."
          : null
    : null);

  // Why this post has no usable caption yet, or null. An empty shared caption is
  // fine once EVERY selected channel carries its own — see lib/caption-coverage.
  // One predicate feeds the submit handler AND all three buttons, so the gate and
  // its message cannot disagree (same shape as storyBlock below).
  const captionBlock = isStoryMode || isArticleMode
    ? null
    : captionBlockReason({ content, customCaptions, selectedChannels, captionOverrides });
  const needsSharedCaption = !!captionBlock;

  // Why the story cannot be submitted yet, or null. One predicate feeds the
  // submit handler AND both buttons' disabled/title, so they cannot disagree.
  const storyBlock = isStoryMode
    ? storyBlockReason({
        mediaCount: postMedia.length,
        selectedCount: selectedChannels.length,
        uploading: mediaBusy,
      })
    : null;

  // Why the article cannot be submitted yet, or null. Same single-predicate
  // shape: submit handler, both buttons and the visible banner read this one.
  const articleBlock = isArticleMode
    ? articleBlockReason({
        title: article.title,
        bodyLength: content.trim().length,
        selectedCount: selectedChannels.length,
        uploading: mediaBusy,
      })
    : null;

  // TikTok (2026-10-28). Post mode only — story and article modes prune TikTok
  // out of the selection already; the mode check keeps a stale id inert.
  const selectedTikTokChannels: Array<{ id: string; name: string; avatar?: string | null }> =
    !isStoryMode && !isArticleMode
      ? ((channels as any[] | undefined) ?? []).filter(
          (ch) => ch.platform === "TIKTOK" && selectedChannels.includes(ch.id)
        )
      : [];
  const selectedTikTokIds = selectedTikTokChannels.map((ch) => ch.id);
  // Pinterest (2026-12-17): every Pin needs a board, and exactly one image.
  const selectedPinterestChannels: Array<{ id: string; name: string; avatar?: string | null }> =
    !isStoryMode && !isArticleMode
      ? ((channels as any[] | undefined) ?? []).filter(
          (ch) => ch.platform === "PINTEREST" && selectedChannels.includes(ch.id)
        )
      : [];
  const { boards: pinterestBoards, retry: retryPinterestBoards, addBoard: addPinterestBoard } = usePinterestBoards(
    selectedPinterestChannels.map((ch) => ch.id)
  );
  const pinterestBlock = pinterestBlockReason({
    selected: selectedPinterestChannels,
    choices: pinterestChoices,
    boards: pinterestBoards,
    mediaCount: postMedia.length,
    videoCount: postMedia.filter((m) => isVideoMediaItem(m)).length,
  });
  // Selected channels the AI "unique caption per channel" fan-out can write
  // for — never TikTok (the user must have seen the exact text TikTok gets).
  const aiCaptionChannelCount = selectedNonTikTokCount(selectedChannels, selectedTikTokIds);
  // The server fans out only across 2+ non-TikTok channels (TikTok keeps the
  // caption the user wrote), so one other channel beside TikTok has nothing to vary.
  const aiCaptionsActive = uniqueCaptions && aiCaptionChannelCount > 1;
  // This video's length, only once it was measured from THIS video.
  const videoLengthState = videoLengthStatus(firstVideoUrl, videoProbe);
  const tiktokDurationSec = probedDurationFor(firstVideoUrl, videoProbe, videoDurationSec);
  // One creator_info query per selected TikTok channel; the card and the gate
  // read the same state.
  const { creators: tiktokCreators, retry: retryTikTokCreator } = useTikTokCreators(selectedTikTokIds);
  const tiktokVideoCount = postMedia.filter((m) => isVideoMediaItem(m)).length;
  // Why the TikTok part of this post cannot go yet, or null — the same single
  // predicate feeds the submit handler, both buttons and the banner.
  const tiktokBlock =
    selectedTikTokIds.length > 0
      ? tiktokBlockReason({
          selectedTikTok: selectedTikTokChannels.map((ch) => ({ id: ch.id, name: ch.name })),
          drafts: tiktokDrafts,
          creators: tiktokCreators,
          media: {
            count: postMedia.length,
            videoCount: tiktokVideoCount,
            imageCount: postMedia.length - tiktokVideoCount,
            durationSec: tiktokDurationSec,
            durationPending: videoLengthState === "pending",
          },
          // The caption each TikTok channel will carry: its own (when the
          // per-channel editor holds one) or the shared caption.
          captionLengths: Object.fromEntries(
            selectedTikTokIds.map((id) => {
              const own = customCaptions ? captionOverrides[id] : undefined;
              return [id, typeof own === "string" && own.trim() ? own.length : content.length];
            })
          ),
        })
      : null;
  // TikTok's consent line, shown above the action buttons whenever a TikTok
  // channel is selected.
  const tiktokConsent = tiktokConsentLine(tiktokDrafts, selectedTikTokIds);
  // Save as Draft needs only the privacy choice for every selected TikTok
  // channel: TikTok settings can be chosen nowhere else, so a TikTok draft
  // saved without them could never be scheduled or published.
  const tiktokDraftBlock =
    selectedTikTokIds.length > 0
      ? tiktokDraftBlockReason(
          selectedTikTokChannels.map((ch) => ({ id: ch.id, name: ch.name })),
          tiktokDrafts
        )
      : null;
  // Shown under the amber notice's reason unless that reason already asks for
  // the privacy choice. (A blocked draft always comes with a blocked publish
  // gate, so the notice is already visible.)
  const tiktokDraftLine = tiktokDraftNotice(
    youtubeBlockReason ?? storyBlock ?? articleBlock ?? captionBlock ?? tiktokBlock,
    tiktokDraftBlock
  );

  return (
    <div className="w-full space-y-6">
      <div className="grid min-w-0 gap-6 xl:grid-cols-[1fr,400px]">
        {/* Left column - Editor.
            `gap:16px` between cards, per the design's compose column (line 192)
            — `space-y-6` (24px) spread the stack noticeably looser. */}
        <div className="min-w-0 space-y-4">
          {editorOpen ? (
            <MediaEditor
              initialImage={editingImageIndex !== null ? postMedia[editingImageIndex]?.url : undefined}
              onApply={handleEditorApply}
              onCancel={handleEditorCancel}
              onPreviewUpdate={setEditorPreview}
            />
          ) : (
          <>
          {/* Post type. A story is a different product from a feed post — one
              image or video, Instagram or Facebook, gone in 24 hours — so it gets a
              first-class switch rather than being buried in a per-channel
              format picker that only appears once a video is attached. */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div
              role="tablist"
              aria-label="Post type"
              className="inline-flex flex-none rounded-lg border bg-muted/40 p-1"
            >
              {(["post", "story", "article"] as PostType[]).map((t) => (
                <button
                  key={t}
                  role="tab"
                  type="button"
                  aria-selected={postType === t}
                  onClick={() => switchPostType(t)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                    postType === t
                      ? "bg-background shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {t === "post" ? "Post" : t === "story" ? "Story" : "Article"}
                </button>
              ))}
            </div>
          </div>
          {/* ⚠️ Story mode is LOUD (2026-10-03). A muted one-liner under the tab was
              the only in-form cue, and a video went out as a 24-hour story when
              the owner meant a reel. This banner names what will happen and offers
              the way back in one click; it sits above every card so it cannot
              scroll out of view with the media tile. */}
          {isStoryMode && (
            <div
              role="status"
              data-testid="story-mode-banner"
              className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/40 dark:bg-amber-950/30 dark:text-amber-200"
            >
              <AlertCircle className="h-4 w-4 flex-shrink-0" />
              <span className="min-w-0 flex-1 leading-snug">
                <span className="font-semibold">Story mode.</span> This publishes a 24-hour story on
                Instagram &amp; Facebook — not a reel or feed post. One image or video, no caption.
              </span>
              <button
                type="button"
                onClick={() => switchPostType("post")}
                className="flex-none rounded-md border border-amber-400 bg-background px-2.5 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-100 dark:text-amber-100 dark:hover:bg-amber-900/40"
              >
                Switch to Post
              </button>
            </div>
          )}
          {isArticleMode && (
            <div
              role="status"
              data-testid="article-mode-banner"
              className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-sky-300 bg-sky-50 px-3 py-2 text-xs text-sky-900 dark:border-sky-900/40 dark:bg-sky-950/30 dark:text-sky-200"
            >
              <AlertCircle className="h-4 w-4 flex-shrink-0" />
              <span className="min-w-0 flex-1 leading-snug">
                <span className="font-semibold">Article mode.</span> This publishes a blog post to your
                WordPress site(s): title, Markdown body, excerpt, categories and tags. The first image is the
                featured image.
              </span>
              <button
                type="button"
                onClick={() => switchPostType("post")}
                className="flex-none rounded-md border border-sky-400 bg-background px-2.5 py-1 text-xs font-semibold text-sky-900 hover:bg-sky-100 dark:text-sky-100 dark:hover:bg-sky-900/40"
              >
                Switch to Post
              </button>
            </div>
          )}

          {!isStoryMode && !isArticleMode && (
          <>
          {/* Create with AI — the design's first compose card. Plain `--card`
              surface on a `--border` hairline: the pre-restyle blue gradient
              (which also carried a bare `dark:` no-op class) is gone, and
              "Create Design" now lives only in the page header, which drives
              the editor through `openDesignSignal`. */}
          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <div className="flex min-w-0 items-center gap-2">
                  <Sparkles className="h-4 w-4 shrink-0 text-gold" />
                  <CardTitle>Create with AI</CardTitle>
                </div>
                {aiConfig?.anyConfigured && (
                  <span className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground">
                    via {aiConfig.anthropic ? "Claude" : aiConfig.openai ? "GPT-4" : "Gemini"}
                  </span>
                )}
              </div>
              <CardDescription>Describe what you want to post and AI will write it for you</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex items-center gap-2">
                <Input
                  value={aiPrompt}
                  onChange={(e) => setAiPrompt(e.target.value)}
                  placeholder="e.g. Write a post about upcoming Marvel movies in 2026..."
                  className="min-w-0 flex-1 bg-background"
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && aiPrompt.trim()) {
                      e.preventDefault();
                      handleCreateWithAI();
                    }
                  }}
                  disabled={isCreatingWithAI}
                />
                <Button
                  onClick={handleCreateWithAI}
                  disabled={!aiPrompt.trim() || isCreatingWithAI || !aiConfig?.anyConfigured}
                  /* Design line 207: this Generate is GOLD, not the bone fill —
                     it is the accent action of the accent card. */
                  className="pa-cta-gold h-[38px] shrink-0 gap-1.5"
                  title={!aiConfig?.anyConfigured ? "No AI provider configured — add an API key to enable" : undefined}
                >
                  {isCreatingWithAI ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  {isCreatingWithAI ? "Creating..." : "Generate"}
                </Button>
              </div>
            </CardContent>
          </Card>
          </>
          )}

          {/* Content Editor */}
          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-2">
                <CardTitle>{isStoryMode ? "Note (optional)" : isArticleMode ? "Article" : "Content"}</CardTitle>
                <div className="flex items-center gap-2">
                  {!isStoryMode && !isArticleMode && aiConfig?.anyConfigured && (
                    <span className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground">
                      via {aiConfig.anthropic ? "Claude" : aiConfig.openai ? "GPT-4" : "Gemini"}
                    </span>
                  )}
                  {!isStoryMode && !isArticleMode && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleAIGenerate}
                    disabled={isGenerating || !content || !aiConfig?.anyConfigured}
                    className="shrink-0 gap-1.5"
                    title={!aiConfig?.anyConfigured ? "No AI provider configured — add an API key to enable" : undefined}
                  >
                    {isGenerating ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className={`h-3.5 w-3.5 ${aiConfig?.anyConfigured ? "text-gold" : "text-muted-foreground"}`} />
                    )}
                    {isGenerating ? "Enhancing..." : "Enhance with AI"}
                  </Button>
                  )}
                </div>
              </div>
              {isStoryMode && (
                <CardDescription>
                  Stories don&apos;t display a caption. This note is kept with the post for your records.
                </CardDescription>
              )}
            </CardHeader>
            <CardContent className="space-y-3">
              {isArticleMode && (
                <div className="space-y-1.5">
                  <Label htmlFor="article-title">Title</Label>
                  <Input
                    id="article-title"
                    data-testid="article-title"
                    value={article.title}
                    maxLength={ARTICLE_TITLE_MAX}
                    onChange={(e) => setArticle((a) => ({ ...a, title: e.target.value }))}
                    placeholder="Article headline"
                    className="bg-background text-base font-semibold"
                  />
                  <p className="text-[11px] text-muted-foreground">
                    Body below — Markdown works: # headings, **bold**, lists, [links](https://…), &gt; quotes.
                  </p>
                </div>
              )}
              <Textarea
                value={content}
                onChange={(e) => setContent(e.target.value)}
                placeholder={
                  isStoryMode
                    ? "Optional note for your own records — it is not shown on the story."
                    : isArticleMode
                      ? "Write the article body in Markdown…"
                      : "Write your post here, or use 'Create with AI' above to generate content..."
                }
                className={isStoryMode ? "min-h-[90px] resize-none" : isArticleMode ? "min-h-[360px] font-mono text-[13px]" : "min-h-[200px] resize-none"}
              />
              <div className="flex items-center justify-end text-xs">
                <span className="tabular-nums text-muted-foreground">
                  {charCount} characters
                </span>
              </div>
            </CardContent>
          </Card>

          {/* Article details — article mode only (2026-10-04). Excerpt, WordPress
              status, new tag names, and per-site categories/tags (term ids are
              per install, so each selected site gets its own picker). */}
          {isArticleMode && (
            <Card data-testid="article-details">
              <CardHeader className="pb-3">
                <CardTitle>Article details</CardTitle>
                <CardDescription>How WordPress files and shows this article.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="article-excerpt">Excerpt (optional)</Label>
                  <Textarea
                    id="article-excerpt"
                    value={article.excerpt}
                    maxLength={ARTICLE_EXCERPT_MAX}
                    onChange={(e) => setArticle((a) => ({ ...a, excerpt: e.target.value }))}
                    placeholder="One or two sentences shown in listings and previews. Left blank, WordPress derives one from the body."
                    className="min-h-[70px] resize-none"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>Status on the site</Label>
                  <div className="flex flex-wrap gap-2">
                    {ARTICLE_STATUSES.map((st) => (
                      <button
                        key={st}
                        type="button"
                        aria-pressed={article.status === st}
                        data-testid={`article-status-${st}`}
                        onClick={() => setArticle((a) => ({ ...a, status: st }))}
                        className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
                          article.status === st ? "border-primary bg-primary/10 font-semibold" : "text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {ARTICLE_STATUS_LABELS[st]}
                      </button>
                    ))}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    “Publish” goes live when this post publishes. “Draft” and “Pending” create the article on the site
                    without publishing it, for editing there.
                  </p>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="article-tags">New tags</Label>
                  <div className="flex gap-2">
                    <Input
                      id="article-tags"
                      data-testid="article-tag-input"
                      value={articleTagInput}
                      onChange={(e) => setArticleTagInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === ",") {
                          e.preventDefault();
                          if (!articleTagInput.trim()) return;
                          setArticle((a) => ({ ...a, newTags: addArticleTags(a.newTags, articleTagInput) }));
                          setArticleTagInput("");
                        }
                      }}
                      onBlur={() => {
                        if (!articleTagInput.trim()) return;
                        setArticle((a) => ({ ...a, newTags: addArticleTags(a.newTags, articleTagInput) }));
                        setArticleTagInput("");
                      }}
                      placeholder="Type a tag and press Enter (created on every selected site)"
                      className="bg-background"
                    />
                  </div>
                  {article.newTags.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {article.newTags.map((t) => (
                        <span key={t} className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs">
                          {t}
                          <button
                            type="button"
                            aria-label={`Remove tag ${t}`}
                            onClick={() => setArticle((a) => ({ ...a, newTags: a.newTags.filter((x) => x !== t) }))}
                            className="text-muted-foreground hover:text-foreground"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="space-y-2">
                  <Label>Existing categories &amp; tags</Label>
                  {selectedChannels.length === 0 ? (
                    <p className="text-xs text-muted-foreground">Select a WordPress site below to pick from its categories and tags.</p>
                  ) : (
                    ((channels as any[]) ?? [])
                      .filter((c: any) => selectedChannels.includes(c.id))
                      .map((c: any) => (
                        <ArticleTaxonomyPicker
                          key={c.id}
                          channelId={c.id}
                          siteName={c.name}
                          selection={article.taxonomyByChannelId[c.id] ?? { categoryIds: [], tagIds: [] }}
                          onChange={(next) =>
                            setArticle((a) => ({ ...a, taxonomyByChannelId: { ...a.taxonomyByChannelId, [c.id]: next } }))
                          }
                        />
                      ))
                  )}
                </div>
              </CardContent>
            </Card>
          )}

          {/* AI Image Generation — Post mode only. A story is the user's own
              photo or clip; the publish worker refuses to generate one for a
              story, so offering the generator here would be a dead end. */}
          {!isStoryMode && (
          <ImageGenerationPanel
            postContent={content}
            onAddToPost={async (imageDataUrl) => {
              // Upload the AI image to S3 immediately so we have a real mediaId
              const match = imageDataUrl.match(/^data:([^;]+);base64,(.+)$/);
              if (!match) {
                toast({ title: "Invalid image format", variant: "destructive" });
                return;
              }
              const mimeType = match[1] ?? "image/png";
              const imageBase64 = match[2] ?? "";
              try {
                const result = await saveGeneratedImage.mutateAsync({
                  imageBase64,
                  mimeType,
                  fileName: `ai-image-${Date.now()}.png`,
                });
                setPostMedia((prev) => [...prev, { url: result.url, mediaId: result.id }]);
                toast({ title: "Image uploaded and added to post!" });
              } catch {
                // Fallback: add as file for upload at post time
                const byteString = atob(imageBase64);
                const ab = new ArrayBuffer(byteString.length);
                const ia = new Uint8Array(ab);
                for (let i = 0; i < byteString.length; i++) ia[i] = byteString.charCodeAt(i);
                const file = new File([ab], `ai-image-${Date.now()}.png`, { type: mimeType });
                setPostMedia((prev) => [...prev, { url: imageDataUrl, file }]);
                toast({ title: "Image added to post", description: "Will upload when publishing." });
              }
            }}
          />
          )}

          {/* Media Attachments */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle>Media</CardTitle>
              <CardDescription>
                {isStoryMode
                  ? "One image or video · 9:16 recommended · image up to 8MB, video 3–60s up to 100MB"
                  : isArticleMode
                    ? "Images only. The first becomes the featured image; the rest are added at the end of the article."
                    : hasYouTube
                    ? "YouTube requires a video upload (MP4, WebM, or MOV)"
                    : "Attach images or videos to your post"}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {isStoryMode && postMedia.length > 1 && (
                <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800 dark:border-amber-900/40 dark:bg-amber-950/30 dark:text-amber-200">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
                  <span>
                    A story takes exactly one image or video. Remove {postMedia.length - 1} attachment
                    {postMedia.length - 1 === 1 ? "" : "s"}, or switch back to Post.
                  </span>
                </div>
              )}
              {hasYouTube && (
                <div className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-300">
                  <Video className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
                  <span>
                    YouTube channel selected. Only video uploads are supported — images and text-only posts cannot be published to YouTube.
                  </span>
                </div>
              )}
              <div className="flex gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  // A story takes exactly one — don't invite a multi-pick that the
                  // warning above then asks the user to undo.
                  multiple={!isStoryMode}
                  className="hidden"
                  onChange={handleFileUpload}
                />
                <input
                  ref={videoInputRef}
                  type="file"
                  accept="video/mp4,video/webm,video/quicktime"
                  className="hidden"
                  onChange={handleVideoUpload}
                />
                {!hasYouTube && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="flex-1 gap-1.5"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload className="h-3.5 w-3.5" />
                    Image
                  </Button>
                )}
                {!isArticleMode && (
                <Button
                  variant={hasYouTube ? "default" : "outline"}
                  size="sm"
                  className="flex-1 gap-1.5"
                  onClick={() => videoInputRef.current?.click()}
                >
                  <Video className="h-3.5 w-3.5" />
                  Video
                </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  className="flex-1 gap-1.5"
                  onClick={() => setShowMediaPicker(true)}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  Library
                </Button>
              </div>
              {/* Generate Carousel — hidden when YouTube is the target (YT does not
                  support image carousels) AND when a video is attached: the generator
                  produces image slides, and image-slides-plus-a-video is not a
                  publishable combination (owner flagged the button's presence beside
                  an uploaded video as a bug, 2026-09-01). */}
              {!hasYouTube && !hasVideoAttached && !isStoryMode && !isArticleMode && (
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="flex-1 gap-1.5 border-dashed"
                  onClick={handleGenerateCarousel}
                  disabled={!content || isGeneratingCarousel}
                >
                  {isGeneratingCarousel ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Generating slides...
                    </>
                  ) : (
                    <>
                      <LayoutGrid className="h-3.5 w-3.5" />
                      Generate Carousel
                    </>
                  )}
                </Button>
                <select
                  value={carouselSlideCount}
                  onChange={(e) => setCarouselSlideCount(Number(e.target.value))}
                  disabled={isGeneratingCarousel}
                  className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                >
                  {[3, 4, 5, 6, 7, 8, 10].map((n) => (
                    <option key={n} value={n}>{n} slides</option>
                  ))}
                </select>
              </div>
              )}
              {anyUploading && isTouchDevice && (
                <p className="text-[11px] text-muted-foreground">
                  Keep this tab open — switching apps or locking the screen can interrupt the upload.
                </p>
              )}
              {postMedia.length > 0 && (
                <div className="flex gap-2 overflow-x-auto pb-1">
                  {postMedia.map((item, idx) => {
                    const isVideo = isVideoMediaItem(item);
                    // No inline <video> for very large local files: even a
                    // metadata-only media element on a high-bitrate blob
                    // triggers GB-scale read bursts in WebKit. The Film-icon
                    // overlay below still marks the tile as a video.
                    const skipInlineVideo = !!item.file && item.file.size > TILE_VIDEO_PREVIEW_MAX_BYTES;
                    return (
                      <div key={idx} className="group relative flex-shrink-0">
                        {isVideo ? (
                          <div className="relative h-16 w-24 overflow-hidden rounded-md border bg-muted">
                            {/* A SET COVER becomes the tile's visual: the whole
                                point of a cover is what the post leads with, and
                                the owner reported never being able to SEE the
                                processed result (crop included). thumbnail.url is
                                always an image, so <img> is correct here. */}
                            {/* ⚠️ `!isStoryMode`: Meta rejects cover_url on a
                                STORIES container, so a cover set in Post mode is
                                NOT sent for a story. Showing it here would
                                promise a cover the publish silently drops. */}
                            {item.thumbnail && !isStoryMode ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img
                                src={item.thumbnail.url}
                                alt="Video cover"
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              !skipInlineVideo && (
                                <video
                                  src={withPosterHint(item.url)}
                                  className="h-full w-full object-cover"
                                  muted
                                  preload="metadata"
                                />
                              )
                            )}
                            {/* With a cover showing, the full scrim + centered
                                film icon would hide the very image the user asked
                                to see — shrink it to a corner badge instead. */}
                            {item.thumbnail && !isStoryMode && !item.uploading ? (
                              <span
                                className="absolute right-1 top-1 rounded bg-black/60 p-0.5"
                                title="Video — showing its custom cover"
                              >
                                <Film className="h-3 w-3 text-white" />
                              </span>
                            ) : (
                              <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/40">
                                {item.uploading ? (
                                  <>
                                    <Loader2 className="h-5 w-5 animate-spin text-white drop-shadow" />
                                    {typeof item.progress === "number" && (
                                      <span className="text-[10px] font-medium text-white drop-shadow">{item.progress}%</span>
                                    )}
                                  </>
                                ) : (
                                  <Film className="h-6 w-6 text-white drop-shadow" />
                                )}
                              </div>
                            )}
                            {/* Remove ONLY the cover (top-left; the tile's own X
                                sits top-right). Keyed on the tile URL like every
                                other cover write — never the array index. */}
                            {item.thumbnail && !isStoryMode && !item.thumbnailUploading && (
                              <button
                                type="button"
                                onClick={() => {
                                  const tileUrl = item.url;
                                  setPostMedia((prev) =>
                                    prev.map((m) => (m.url === tileUrl ? { ...m, thumbnail: undefined } : m))
                                  );
                                }}
                                title="Remove the custom cover (the platform will pick a frame instead)"
                                className="absolute left-1 top-1 z-10 flex items-center gap-0.5 rounded bg-black/60 px-1 py-0.5 text-[9px] font-medium text-white"
                              >
                                Cover
                                <X className="h-2.5 w-2.5" />
                              </button>
                            )}
                          </div>
                        ) : (
                          <div className="relative h-16 w-16">
                            <img
                              src={item.url}
                              alt={`Attached ${idx + 1}`}
                              className="h-16 w-16 rounded-md border object-cover"
                            />
                            {item.uploading && (
                              <div className="absolute inset-0 flex items-center justify-center rounded-md bg-black/40">
                                <Loader2 className="h-4 w-4 animate-spin text-white" />
                              </div>
                            )}
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            // Cancel any in-flight upload for this tile first.
                            uploadAbortsRef.current.get(item.url)?.abort();
                            setPostMedia((prev) => prev.filter((_, i) => i !== idx));
                          }}
                          className="absolute -right-1 -top-1 rounded-full bg-destructive p-1.5 [@media(hover:hover)]:p-0.5 text-destructive-foreground opacity-100 [@media(hover:hover)]:opacity-0 transition-opacity [@media(hover:hover)]:group-hover:opacity-100"
                        >
                          <X className="h-3 w-3" />
                        </button>
                        {!isVideo && (
                          <button
                            type="button"
                            onClick={() => handleOpenEditor(idx)}
                            className={`${TILE_STRIP} ${TILE_STRIP_IDLE} bottom-0`}
                          >
                            Edit
                          </button>
                        )}
                        {/* Super text — videos only. Controls stay visible on
                            touch devices ([@media(hover:hover)] gates the
                            hover-reveal so desktop is pixel-identical). */}
                        {isVideo && (
                          <button
                            type="button"
                            onClick={() => setSuperTextEditIndex(idx)}
                            className={`${TILE_STRIP} bottom-0 ${
                              item.superText ? TILE_STRIP_SET : TILE_STRIP_IDLE
                            }`}
                          >
                            {item.superText ? "Super text ✓" : "Super text"}
                          </button>
                        )}
                        {/* Custom cover — videos only, stacked directly above the
                            Super text control. `bottom-5` is exactly one strip
                            height (10px text × 1.6 leading + 2×2px padding), so
                            the two sit flush; it must track TILE_STRIP's metrics.
                            ONE fill class is emitted — busy / set / idle are
                            mutually exclusive, because two competing `bg-*`
                            utilities resolve by stylesheet order, not by their
                            order in this string. */}
                        {/* ⚠️ Hidden for a story: a custom cover is a Reels
                            feature and Meta rejects it on a STORIES container,
                            so offering the control would be a dead end. */}
                        {isVideo && !isStoryMode && (
                          <button
                            type="button"
                            className={`${TILE_STRIP} bottom-5 ${
                              item.uploading || item.thumbnailUploading
                                ? "cursor-wait bg-black/70 font-medium text-white"
                                : `cursor-pointer ${item.thumbnail ? TILE_STRIP_SET : TILE_STRIP_IDLE}`
                            }`}
                            title="Choose the cover (Instagram Reels, Facebook and YouTube): pick a frame from this video, or upload an image. Note: YouTube's Shorts FEED ignores custom covers — yours still shows in the channel grid and search."
                            // Disabled while THIS tile's video is still uploading:
                            // startAutoUpload swaps the tile's blob: url to the
                            // durable S3 url on completion, and the cover write-back
                            // is keyed on that url — picking mid-upload would race it.
                            // Also disabled during a cover upload so a second pick
                            // cannot interleave.
                            disabled={!!item.uploading || !!item.thumbnailUploading}
                            onClick={() => setCoverPickerTileUrl(item.url)}
                          >
                            {item.thumbnailUploading
                              ? "Thumbnail…"
                              : item.thumbnail
                                ? "Thumbnail ✓"
                                : "Thumbnail"}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Channel Selection — compact search & select */}
          <Card ref={channelSectionRef}>
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between">
                <div>
                  <CardTitle>Select Channels</CardTitle>
                  <CardDescription>
                    {isStoryMode
                      ? "Stories publish to Instagram accounts and Facebook Pages"
                      : "Search and pick channels to publish to"}
                  </CardDescription>
                </div>
                {selectedChannels.length > 0 && (
                  <Badge variant="secondary">{selectedChannels.length} selected</Badge>
                )}
              </div>
            </CardHeader>
            <CardContent className="space-y-3">
              {channelsLoading ? (
                <div className="h-10 animate-pulse rounded-md border bg-muted" />
              ) : channels?.length === 0 ? (
                <div className="flex flex-col items-center rounded-lg border border-dashed p-6 text-center">
                  <AlertCircle className="mb-2 h-6 w-6 text-muted-foreground" />
                  <p className="text-sm font-medium">No channels connected</p>
                  <Button variant="outline" size="sm" className="mt-2" asChild>
                    <a href="/dashboard/channels">Connect Channel</a>
                  </Button>
                </div>
              ) : (
                <>
                  {/* Groups quick-select — pick a whole Channel Group as a unit.
                      Selection state is DERIVED from selectedChannels vs the
                      group's ACTIVE member ids (none / partial / all); it is
                      never stored, so draft persistence keeps saving the flat
                      channel id list. Inactive channels are excluded from the
                      union — they can't be published to. */}
                  {(() => {
                    // Only ever union ids that STILL exist in the live channel
                    // list — the channelGroup cache can lag a disconnect, and a
                    // stale id in selectedChannels would make post.create reject
                    // the whole request (foreign-channel FORBIDDEN).
                    const liveIds = new Set<string>(
                      ((channels as any[]) ?? []).map((c: any) => c.id as string)
                    );
                    // In story mode a group contributes only its Instagram
                    // members, so one click can never pull a Facebook Page into a
                    // story — and a group with none shows no pill at all rather
                    // than one that does nothing.
                    const groupsWithActive = ((channelGroups as any[]) ?? [])
                      .map((group: any) => ({
                        ...group,
                        activeIds: groupSelectableIds(group, liveIds, postType),
                      }))
                      .filter((group: any) => group.activeIds.length > 0);
                    if (groupsWithActive.length === 0) return null;
                    return (
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                          Groups
                        </span>
                        {groupsWithActive.map((group: any) => {
                          const selectedCount = group.activeIds.filter((id: string) =>
                            selectedChannels.includes(id)
                          ).length;
                          const allSelected = selectedCount === group.activeIds.length;
                          const partial = selectedCount > 0 && !allSelected;
                          return (
                            <button
                              key={group.id}
                              type="button"
                              aria-pressed={allSelected}
                              aria-label={
                                allSelected
                                  ? `Deselect all ${group.activeIds.length} active channels in group ${group.name}`
                                  : `Select all ${group.activeIds.length} active channels in group ${group.name}`
                              }
                              onClick={() => {
                                if (allSelected) {
                                  // Remove the group's active member ids from the selection.
                                  const memberIds = new Set<string>(group.activeIds);
                                  setSelectedChannels((prev) => prev.filter((id) => !memberIds.has(id)));
                                } else {
                                  // Union the group's active member ids into the selection (deduped).
                                  setSelectedChannels((prev) => [
                                    ...new Set<string>([...prev, ...group.activeIds]),
                                  ]);
                                }
                              }}
                              className={`inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                                allSelected
                                  ? "border-primary bg-primary/10"
                                  : partial
                                    ? "border-primary/50 bg-primary/5"
                                    : "hover:bg-muted/50"
                              }`}
                            >
                              <span
                                className="h-2 w-2 shrink-0 rounded-full"
                                style={{ background: group.color }}
                              />
                              <span className="truncate">{group.name}</span>
                              <span className="shrink-0 text-[10px] text-muted-foreground">
                                {partial
                                  ? `${selectedCount}/${group.activeIds.length}`
                                  : group.activeIds.length}
                              </span>
                              {allSelected && <Check className="h-3 w-3 shrink-0 text-primary" />}
                            </button>
                          );
                        })}
                      </div>
                    );
                  })()}

                  {/* Platform filter pills — narrow the picker to one platform.
                      Purely a DISPLAY filter: it changes what the list shows (and
                      therefore what "Select all" below acts on) and never mutates
                      selectedChannels, so switching platforms keeps earlier picks. */}
                  {(() => {
                    const counts = platformCounts((channels as any[]) ?? []);
                    // Nothing to filter with a single platform — don't add chrome
                    // that can only ever be a no-op. Hidden in story mode too:
                    // the list is already Instagram-only there.
                    if (isStoryMode || isArticleMode || counts.length < 2) return null;
                    const totalCount = ((channels as any[]) ?? []).length;
                    return (
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                          Platform
                        </span>
                        <button
                          type="button"
                          aria-pressed={platformFilter === null}
                          onClick={() => setPlatformFilter(null)}
                          className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                            platformFilter === null ? "border-primary bg-primary/10" : "hover:bg-muted/50"
                          }`}
                        >
                          All
                          <span className="text-[10px] text-muted-foreground">{totalCount}</span>
                        </button>
                        {counts.map(({ platform, count }) => {
                          const active = platformFilter === platform;
                          return (
                            <button
                              key={platform}
                              type="button"
                              aria-pressed={active}
                              aria-label={`Show only ${platform} channels (${count})`}
                              // Clicking the active pill returns to All — a filter
                              // you can't clear from the pill row is a trap.
                              onClick={() => setPlatformFilter(active ? null : platform)}
                              className={`inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                                active ? "border-primary bg-primary/10" : "hover:bg-muted/50"
                              }`}
                            >
                              <PlatformIcon platform={platform} size="sm" className="shrink-0" />
                              <span className="truncate">{platform}</span>
                              <span className="shrink-0 text-[10px] text-muted-foreground">{count}</span>
                            </button>
                          );
                        })}
                      </div>
                    );
                  })()}

                  {/* Selected channels as chips.
                      Capped and scrollable: this account runs 110+ channels, and
                      selecting them all made the chip block 991px tall (measured),
                      pushing Schedule and Publish far below the fold on the app's
                      primary workflow. Same failure as the Insights radar legend —
                      a list that scales with channel count must never set the
                      height of the card that contains the controls. */}
                  {selectedChannels.length > 0 && (
                    <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
                      {selectedChannels.map((id) => {
                        const ch = channels?.find((c: any) => c.id === id) as any;
                        if (!ch) return null;
                        return (
                          <span
                            key={id}
                            /* `title` carries the full name, because the label
                               below truncates. */
                            title={ch.name}
                            className="inline-flex max-w-full items-center gap-1.5 rounded-full border bg-primary/5 px-2.5 py-1 text-xs font-medium"
                          >
                            <ChannelAvatar
                              avatar={ch.avatar}
                              name={ch.name}
                              className="h-4 w-4 shrink-0"
                              fallbackClassName="text-[8px]"
                            />
                            {/* Truncated: platform display names run long (YouTube
                                allows 100 chars, Facebook Pages 75+). Measured
                                untruncated in a 554px card: a 60-char name made a
                                472px chip, and 120 chars made an 880px one that
                                overflowed the card horizontally. */}
                            <span className="max-w-[160px] truncate">{ch.name}</span>
                            <button
                              type="button"
                              onClick={() => setSelectedChannels(prev => prev.filter(i => i !== id))}
                              className="ml-0.5 rounded-full p-0.5 hover:bg-destructive/10"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </span>
                        );
                      })}
                      {selectedChannels.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setSelectedChannels([])}
                          className="text-[11px] text-muted-foreground hover:text-destructive"
                        >
                          Clear all
                        </button>
                      )}
                    </div>
                  )}

                  {/* Search input */}
                  <div className="relative">
                    <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
                    <Input
                      value={channelSearch}
                      onChange={(e) => { setChannelSearch(e.target.value); setChannelDropdownOpen(true); }}
                      placeholder="Search channels by name, platform, or @handle..."
                      className="h-9 pl-8 text-sm"
                      onFocus={() => setChannelDropdownOpen(true)}
                      onClick={() => setChannelDropdownOpen(true)}
                    />
                  </div>

                  {/* Dropdown results — always visible when section is active */}
                  {(channelDropdownOpen || channels?.length) && (() => {
                    const recentSet = new Set(recentlyUsedIds || []);
                    // O(1) lookups for ~500 rows instead of an array scan per row.
                    const selectedSet = new Set(selectedChannels);
                    // Platform filter is applied BEFORE the text search, so the
                    // visible list (and therefore Select all) can never include a
                    // channel from a platform the user filtered out.
                    // ⚠️ In story mode `platformFilter` is IGNORED, not reset. The
                    // pills that clear it are hidden, so a filter left over from
                    // Post mode would intersect with the Instagram-only list and
                    // could empty it with no way to recover — while resetting it
                    // would throw away the user's Post-mode filter when they
                    // switch back.
                    const modeScoped = storySelectableChannels((channels as any[]) ?? [], postType);
                    const platformScoped = filterByPlatform(modeScoped, isStoryMode || isArticleMode ? null : platformFilter);
                    const allFiltered = platformScoped.filter((channel: any) => {
                      const matchesSearch =
                        !channelSearch ||
                        channel.name.toLowerCase().includes(channelSearch.toLowerCase()) ||
                        channel.platform.toLowerCase().includes(channelSearch.toLowerCase()) ||
                        (channel.username || "").toLowerCase().includes(channelSearch.toLowerCase());
                      return matchesSearch;
                    }) || [];

                    // Sort: recently used first, then alphabetical
                    const sorted = [...allFiltered].sort((a: any, b: any) => {
                      const aRecent = recentSet.has(a.id) ? 0 : 1;
                      const bRecent = recentSet.has(b.id) ? 0 : 1;
                      if (aRecent !== bRecent) return aRecent - bRecent;
                      return a.name.localeCompare(b.name);
                    });

                    // Select-all operates on exactly what is visible above.
                    const visibleIds = sorted.map((c: any) => c.id as string);
                    const { allSelected, selectedVisibleCount, next } = computeSelectAll(
                      visibleIds,
                      selectedChannels
                    );

                    return (
                      <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs text-muted-foreground">
                          {sorted.length}{" "}
                          {isArticleMode
                            ? `WordPress site${sorted.length === 1 ? "" : "s"}`
                            : `${isStoryMode ? "story " : ""}channel${sorted.length === 1 ? "" : "s"}`}
                          {!isStoryMode && !isArticleMode && platformFilter ? ` · ${platformFilter}` : ""}
                          {selectedVisibleCount > 0 ? ` · ${selectedVisibleCount} selected` : ""}
                        </span>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs"
                          disabled={sorted.length === 0}
                          // Acts on the filtered+searched list only. Deselect
                          // removes just those ids, so picks made under another
                          // platform filter survive.
                          onClick={() => setSelectedChannels(next)}
                        >
                          {allSelected
                            ? `Deselect all (${sorted.length})`
                            : `Select all (${sorted.length})`}
                        </Button>
                      </div>
                      <div className="max-h-48 overflow-y-auto rounded-md border bg-background shadow-sm">
                        {sorted.length === 0 ? (
                          <p className="p-3 text-center text-xs text-muted-foreground">
                            {isStoryMode && !channelSearch
                              ? "No Instagram accounts or Facebook Pages connected — connect one on the Channels page"
                              : isArticleMode && !channelSearch
                                ? "No WordPress site connected — add one on the Channels page (WordPress · self-hosted, application password)"
                                : "No channels found"}
                          </p>
                        ) : (
                          sorted.map((channel: any) => (
                            <ComposeChannelRow
                              key={channel.id}
                              channel={channel}
                              isSelected={selectedSet.has(channel.id)}
                              isRecent={recentSet.has(channel.id)}
                              onToggle={toggleChannel}
                            />
                          ))
                        )}
                      </div>
                      </>
                    );
                  })()}
                </>
              )}
            </CardContent>
          </Card>

          {/* Tag people — story only. Meta supports sticker-less @mentions on a
              story via `user_tags`; link/poll/location stickers are not
              publishable through the API at all. */}
          {/* Instagram-only: Meta's Page Stories API documents no tag, mention or
              sticker parameter, so a tag cannot be delivered to a Facebook
              story. Hidden entirely for a Facebook-only selection rather than
              shown and silently ignored. */}
          {/* 2026-11-24: also in Post mode, for Instagram feed posts and reels.
              The same list is used; Meta takes `user_tags` on photo, reel and
              story containers. Never for articles (WordPress only). */}
          {!isArticleMode && selectedPlatforms.includes("instagram") && (
            <Card>
              <CardHeader className="pb-3">
                <CardTitle>Tag people</CardTitle>
                <CardDescription>
                  {isStoryMode
                    ? "Mention public Instagram accounts. Instagram only — Facebook\u2019s story API has no tagging."
                    : "Tag public Instagram accounts on this Instagram post or reel. On a carousel the tags go on the first photo. Other platforms don\u2019t receive tags."}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-2">
                {storyMentions.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {storyMentions.map((u) => (
                      <span
                        key={u}
                        className="inline-flex items-center gap-1 rounded-full border bg-primary/5 px-2.5 py-1 text-xs font-medium"
                      >
                        @{u}
                        <button
                          type="button"
                          aria-label={`Remove @${u}`}
                          onClick={() => setStoryMentions((prev) => prev.filter((x) => x !== u))}
                          className="ml-0.5 rounded-full p-0.5 hover:bg-destructive/10"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <Input
                  value={storyMentionInput}
                  onChange={(e) => {
                    setStoryMentionInput(e.target.value);
                    if (storyMentionError) setStoryMentionError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === "," ) {
                      e.preventDefault();
                      commitMentionInput();
                    }
                  }}
                  // Commit on blur so a typed name is never silently lost by
                  // clicking straight through to Publish.
                  onBlur={commitMentionInput}
                  placeholder={
                    storyMentions.length >= STORY_MAX_MENTIONS
                      ? `You can tag up to ${STORY_MAX_MENTIONS} people`
                      : "@username — press Enter to add"
                  }
                  disabled={storyMentions.length >= STORY_MAX_MENTIONS}
                  aria-label="Instagram username to tag"
                  className="h-9 text-sm"
                />
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  {storyMentionError ? (
                    <span className="min-w-0 text-destructive">{storyMentionError}</span>
                  ) : (
                    <span className="min-w-0 text-muted-foreground">
                      {isStoryMode
                        ? "Added as mentions, without a sticker. Instagram decides whether the account is notified."
                        : "Shown as tags on the photo or reel. Instagram decides whether the account is notified."}
                    </span>
                  )}
                  <span className="flex-none tabular-nums text-muted-foreground">
                    {storyMentions.length}/{STORY_MAX_MENTIONS}
                  </span>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Post Format — shown when YouTube or Instagram+video channels are selected.
              Never in story mode: the server forces STORY on every target there. */}
          {!isStoryMode && ((hasYouTube && hasVideoAttached) || (hasInstagram && hasVideoAttached)) ? (
            <Card>
              <CardHeader className="pb-3">
                <CardTitle>Post Format</CardTitle>
                <CardDescription>Choose how this video will be posted per platform</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {channels?.filter((ch: any) => selectedChannels.includes(ch.id) && ["YOUTUBE", "INSTAGRAM"].includes(ch.platform)).map((ch: any) => {
                  const options: { value: "FEED" | "REEL" | "STORY" | "SHORT" | "VIDEO" | "CAROUSEL"; label: string }[] = ch.platform === "YOUTUBE"
                    ? [{ value: "VIDEO", label: "Video" }, { value: "SHORT", label: "Short" }]
                    : [{ value: "REEL", label: "Reel" }, { value: "STORY", label: "Story" }];
                  const current = formatByChannelId[ch.id] ?? options[0]!.value;
                  return (
                    <div key={ch.id} className="flex items-center justify-between gap-3">
                      <span className="text-sm text-muted-foreground min-w-0 truncate">{ch.name}</span>
                      <div className="flex gap-1 flex-shrink-0">
                        {options.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setFormatByChannelId((prev) => ({ ...prev, [ch.id]: opt.value }))}
                            className={`rounded px-3 py-1 text-xs font-medium border transition-colors ${current === opt.value ? "bg-primary text-primary-foreground border-primary" : "border-border text-muted-foreground hover:bg-accent"}`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })}
                {hasYouTube && (
                  <div className="mt-2 space-y-2 border-t pt-2">
                    <p className="text-xs text-muted-foreground font-medium">YouTube options</p>
                    <input
                      type="text"
                      placeholder="Video title (defaults to first 100 chars of content)"
                      className="w-full rounded border border-border bg-background px-2 py-1.5 text-sm"
                      value={ytMetadata.title ?? ""}
                      onChange={(e) => setYtMetadata((prev) => ({ ...prev, title: e.target.value || undefined }))}
                    />
                    <select
                      className="w-full rounded border border-border bg-background px-2 py-1.5 text-sm"
                      value={ytMetadata.privacyStatus ?? "public"}
                      onChange={(e) => setYtMetadata((prev) => ({ ...prev, privacyStatus: e.target.value as "public" | "unlisted" | "private" }))}
                    >
                      <option value="public">Public</option>
                      <option value="unlisted">Unlisted</option>
                      <option value="private">Private</option>
                    </select>
                  </div>
                )}
              </CardContent>
            </Card>
          ) : null}

          {selectedPinterestChannels.length > 0 && (
            <PinterestBoardPicker
              channels={selectedPinterestChannels.map((ch) => ({ id: ch.id, name: ch.name, avatar: ch.avatar ?? null }))}
              boards={pinterestBoards}
              choices={pinterestChoices}
              onChange={(channelId, next) => setPinterestChoices((prev) => ({ ...prev, [channelId]: next }))}
              onRetry={retryPinterestBoards}
              onCreated={addPinterestBoard}
            />
          )}

          {/* TikTok — per-channel posting settings (TikTok's Content Sharing
              Guidelines). Post mode only, and only with a TikTok channel. */}
          {!isStoryMode && !isArticleMode && selectedTikTokChannels.length > 0 && (
            <TikTokPostSettings
              channels={selectedTikTokChannels.map((ch) => ({ id: ch.id, name: ch.name, avatar: ch.avatar ?? null }))}
              creators={tiktokCreators}
              drafts={tiktokDrafts}
              onChange={(channelId, next) => setTiktokDrafts((prev) => ({ ...prev, [channelId]: next }))}
              onRetry={retryTikTokCreator}
              videoDurationSec={tiktokDurationSec}
              videoLengthStatus={videoLengthState}
            />
          )}

          {/* Schedule */}
          <Card ref={scheduleCardRef} data-testid="compose-schedule-card">
            <CardHeader className="pb-3">
              <CardTitle>Schedule</CardTitle>
              <CardDescription>Set a date and time for publishing</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="flex items-center gap-3">
                <div className="flex-1">
                  <Label htmlFor="schedule-date" className="sr-only">
                    Schedule date
                  </Label>
                  <DateTimePicker
                    id="schedule-date"
                    value={scheduledAt}
                    onChange={setScheduledAt}
                    min={nowLocalDateTimeInput()}
                    open={schedulePickerOpen}
                    onOpenChange={setSchedulePickerOpen}
                  />
                </div>
                {scheduledAt && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setScheduledAt("")}
                    className="text-muted-foreground"
                  >
                    Clear
                  </Button>
                )}
              </div>
              {scheduledAt && scheduleTimeProblem(scheduledAt) && (
                <p className="mt-2 text-xs text-amber-700 dark:text-amber-400" data-testid="compose-schedule-past">
                  {scheduleTimeProblem(scheduledAt)}
                </p>
              )}
            </CardContent>
          </Card>

          {/* Internal campaign name (2026-09-21). Groups this post with others in
              Insights → Reports so their live links and metrics can be read
              together. Never sent to any platform. */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle>Campaign</CardTitle>
              <CardDescription>
                Optional. Internal only — never posted. Groups this post in Insights → Reports.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Label htmlFor="campaign-label" className="sr-only">
                Campaign name
              </Label>
              <Input
                id="campaign-label"
                value={campaignLabel}
                onChange={(e) => setCampaignLabel(e.target.value)}
                placeholder="e.g. Diwali 2026"
                maxLength={120}
                list="campaign-label-options"
              />
              {/* Existing names, so a second post joins a campaign instead of
                  creating a near-duplicate (grouping is an exact match). */}
              <datalist id="campaign-label-options">
                {(existingCampaigns ?? []).map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
            </CardContent>
          </Card>

          {/* Unique captions (PR-5) — shown only when >1 channel is selected.
              Never in story mode: a story displays no caption to vary. */}
          {!isStoryMode && !isArticleMode && selectedChannels.length > 1 && (
            <Card>
              <CardHeader className="pb-3">
                <CardTitle>Captions</CardTitle>
                <CardDescription>
                  Give each of your {selectedChannels.length} selected channels its own caption — by hand, with AI, or both
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {/* Manual per-channel captions (2026-09-18). Channels left blank
                    use the shared caption — or the AI caption when that toggle is
                    also on (the fanout worker skips channels that already have one). */}
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <Label htmlFor="custom-captions" className="text-sm">
                      Different caption per channel
                    </Label>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Write your own caption for any selected channel. Channels you leave blank use the shared caption{aiCaptionsActive ? " (or the AI caption)" : ""}.
                    </p>
                  </div>
                  <Switch
                    id="custom-captions"
                    checked={customCaptions}
                    onCheckedChange={setCustomCaptions}
                  />
                </div>
                {customCaptions && (() => {
                  const customIds = Object.keys(buildCaptionOverridesPayload(captionOverrides, selectedChannels, content));
                  return (
                    <div className="space-y-3">
                      <p className="text-xs text-muted-foreground">
                        {customIds.length} of {selectedChannels.length} channels have a custom caption.
                      </p>
                      {selectedChannels.map((id) => {
                        const ch = channels?.find((c: any) => c.id === id) as any;
                        if (!ch) return null;
                        const value = captionOverrides[id] ?? "";
                        const isCustom = customIds.includes(id);
                        return (
                          <div key={id} className="space-y-1.5 rounded-md border p-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-2">
                                <ChannelAvatar
                                  avatar={ch.avatar}
                                  name={ch.name}
                                  className="h-5 w-5"
                                  fallbackClassName="text-[9px]"
                                />
                                <span className="truncate text-sm font-medium">{ch.name}</span>
                                <PlatformIcon platform={ch.platform} size="sm" className="shrink-0" />
                                {isCustom ? (
                                  <Badge variant="secondary" className="text-[10px]">Custom</Badge>
                                ) : (
                                  <span className="text-[11px] text-muted-foreground">Uses shared caption</span>
                                )}
                              </div>
                              <div className="flex shrink-0 gap-2">
                                <button
                                  type="button"
                                  className="text-[11px] text-muted-foreground hover:text-foreground"
                                  onClick={() => setCaptionOverrides((prev) => ({ ...prev, [id]: content }))}
                                  disabled={!content}
                                >
                                  Start from shared
                                </button>
                                {value && (
                                  <button
                                    type="button"
                                    className="text-[11px] text-muted-foreground hover:text-destructive"
                                    onClick={() =>
                                      setCaptionOverrides((prev) => {
                                        const next = { ...prev };
                                        delete next[id];
                                        return next;
                                      })
                                    }
                                  >
                                    Clear
                                  </button>
                                )}
                              </div>
                            </div>
                            <Textarea
                              value={value}
                              onChange={(e) => setCaptionOverrides((prev) => ({ ...prev, [id]: e.target.value }))}
                              rows={3}
                              placeholder="Leave blank to use the shared caption"
                              className="text-sm"
                            />
                            <p className="text-right text-[11px] text-muted-foreground">{value.length} characters</p>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
                {/* The fan-out never writes a TikTok caption (the user must have
                    seen the exact text TikTok gets). With only TikTok selected
                    the toggle has nothing to do, so it is not offered. */}
                {aiCaptionChannelCount < 2 ? (
                  <div className="border-t pt-3" data-testid="unique-captions-tiktok-only">
                    <p className="text-sm">Unique caption per channel (AI)</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {aiCaptionChannelCount === 0 ? TIKTOK_AI_CAPTIONS_ALL_TIKTOK_TEXT : TIKTOK_AI_CAPTIONS_ONE_OTHER_TEXT}
                    </p>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-3 border-t pt-3">
                    <div className="min-w-0">
                      <Label htmlFor="unique-captions" className="text-sm">
                        Unique caption per channel (AI)
                      </Label>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Captions are generated in the background — the post publishes when they&apos;re ready. You can review and edit each one on the post page.
                      </p>
                      {selectedTikTokIds.length > 0 && (
                        <p className="mt-0.5 text-xs text-muted-foreground" data-testid="unique-captions-tiktok-note">
                          {TIKTOK_AI_CAPTIONS_MIXED_TEXT}
                        </p>
                      )}
                    </div>
                    <Switch
                      id="unique-captions"
                      checked={uniqueCaptions}
                      onCheckedChange={setUniqueCaptions}
                    />
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          {/* Automatic first comments (2026-10-17; several, Facebook Pages and a
              delay since 2026-11-03) — never for a story or an article. */}
          {!isStoryMode &&
            !isArticleMode &&
            (selectedPlatforms.includes("instagram") || selectedPlatforms.includes("facebook")) && (
            <Card data-testid="first-comment-card">
              <CardHeader className="pb-3">
                <CardTitle>First comments</CardTitle>
                <CardDescription>
                  Posted on each Instagram and Facebook post as your account or Page after it goes live — handy for
                  hashtags, a link or a question. Up to {FIRST_COMMENTS_MAX}, posted in order. Leave blank for none.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {firstComments.map((text, i) => (
                  <div key={i} className="space-y-1">
                    <div className="flex items-start gap-2">
                      <Textarea
                        id={i === 0 ? "first-comment" : `first-comment-${i + 1}`}
                        aria-label={`First comment ${i + 1}`}
                        value={text}
                        maxLength={FIRST_COMMENT_TEXT_MAX}
                        rows={2}
                        placeholder={i === 0 ? "#hashtags #go #here" : "Another comment"}
                        onChange={(e) => {
                          const v = e.target.value;
                          setFirstComments((prev) => prev.map((c, j) => (j === i ? v : c)));
                        }}
                      />
                      {firstComments.length > 1 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="shrink-0"
                          aria-label={`Remove comment ${i + 1}`}
                          onClick={() => setFirstComments((prev) => prev.filter((_, j) => j !== i))}
                        >
                          <X className="h-4 w-4" />
                        </Button>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {text.length.toLocaleString()}/{FIRST_COMMENT_TEXT_MAX.toLocaleString()}
                    </p>
                  </div>
                ))}
                <div className="flex flex-wrap items-center gap-3">
                  {firstComments.length < FIRST_COMMENTS_MAX && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setFirstComments((prev) => [...prev, ""])}
                    >
                      Add another comment
                    </Button>
                  )}
                  <label className="flex items-center gap-2 text-sm">
                    <span className="text-muted-foreground">Post</span>
                    <select
                      aria-label="When to post the first comments"
                      className="rounded border border-border bg-background px-2 py-1.5 text-sm"
                      value={firstCommentDelay}
                      onChange={(e) => setFirstCommentDelay(Number(e.target.value))}
                    >
                      {FIRST_COMMENT_DELAY_OPTIONS.map((o) => (
                        <option key={o.minutes} value={o.minutes}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <p className="text-xs text-muted-foreground">
                  Instagram and Facebook only — other channels don&apos;t get them. The delay counts from when each post
                  goes live.
                </p>
              </CardContent>
            </Card>
          )}

          {/* Per-channel super text (2026-10-02) — shown only when a video tile
              carries super text and >1 channel is selected. The user's line stays
              on one channel; AI writes a different line for each of the others and
              every channel publishes its own burned video. */}
          {selectedChannels.length > 1 && postMedia.some((m) => m.superText) && (
            <Card>
              <CardHeader className="pb-3">
                <CardTitle>Super text</CardTitle>
                <CardDescription>
                  Give each of your {selectedChannels.length} selected channels its own on-video text
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <Label htmlFor="unique-super-text" className="text-sm">
                      Different super text per channel (AI)
                    </Label>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      On by default. AI rewrites your line for every channel (same position, size and colours); your own line goes on the first. With &quot;Cover only&quot; each channel gets its own cover image in seconds; with &quot;First seconds&quot; or &quot;Whole video&quot; each channel is a separate video encode, so a large fan-out takes longer before it publishes. Turn off to put the same text on every channel. Channels whose line can&apos;t be prepared use the text you wrote.
                    </p>
                  </div>
                  <Switch
                    id="unique-super-text"
                    checked={uniqueSuperText}
                    onCheckedChange={setUniqueSuperText}
                  />
                </div>
              </CardContent>
            </Card>
          )}

          {/* Actions */}
          <Separator />
          {tiktokConsent && (
            <p className="text-xs text-muted-foreground sm:text-right" data-testid="tiktok-consent">
              {tiktokConsent}
            </p>
          )}
          <div className="flex flex-col gap-2 pb-8 sm:flex-row sm:justify-end sm:gap-3">
            <Button
              variant="outline"
              className="w-full sm:w-auto"
              onClick={async () => {
                if (postMedia.some((item) => item.uploading || item.thumbnailUploading)) {
                  toast({ title: "Please wait", description: "Media is still uploading...", variant: "destructive" });
                  return;
                }
                if (tiktokDraftBlock) {
                  toast({ title: "TikTok settings needed", description: tiktokDraftBlock, variant: "destructive" });
                  return;
                }
                try {
                  setIsUploading(true);
                  // Resolve EVERY attached item (incl. url-only deep-link images) to a
                  // real mediaId. Throws if an image can't be saved → we block the
                  // create instead of silently saving a draft with no image (the bug).
                  const mediaIds = await resolvePostMediaIds();
                  // Carry super text on the draft path too, so a saved draft keeps
                  // the strip the user placed (the burn runs now; the draft simply
                  // isn't scheduled, so there is no flip to wait for).
                  const superTextByMediaId = buildSuperTextPayload(postMedia, mediaIds);
                  // A draft carries the per-channel captions too, so they are
                  // already on the post page when it is scheduled later.
                  const manualCaptions =
                    !isStoryMode && !isArticleMode && customCaptions
                      ? buildCaptionOverridesPayload(captionOverrides, selectedChannels, content)
                      : {};
                  createPost.mutate({
                    content,
                    channelIds: selectedChannels.length > 0 ? selectedChannels : [],
                    ...(Object.keys(manualCaptions).length > 0 && { captionOverrides: manualCaptions }),
                    ...firstCommentPayload(),
                    // A draft keeps the TikTok choices too, so scheduling it later
                    // does not publish without them (the server refuses a TikTok
                    // target with no settings).
                    ...tiktokPayload(),
                    ...pinterestPayload(),
                    ...(campaignLabel.trim() && { campaignLabel: campaignLabel.trim() }),
                    // A saved draft burns its per-channel variants now too, so scheduling it
                    // later needs no further wait.
                    ...(uniqueSuperText && selectedChannels.length > 1 && Object.keys(superTextByMediaId).length > 0 && { uniqueSuperText: true }),
                    ...(mediaIds.length > 0 && { mediaIds }),
                    // ⚠️ The draft must carry the story marker too. Without it the
                    // server stores an ordinary post, and scheduling that draft
                    // later would publish a FEED post to the account — the exact
                    // "never post a normal post to this channel" rule this mode
                    // exists to keep.
                    ...(isStoryMode && { story: { mentions: effectiveStoryMentions } }),
                    ...(!isStoryMode && !isArticleMode && effectiveStoryMentions.length > 0 && { instagramTags: effectiveStoryMentions }),
                    // The draft carries the article marker too, or scheduling it
                    // later would publish the Markdown body as a plain post.
                    ...(isArticleMode && { article: buildArticlePayload(article, selectedChannels) }),
                    ...(() => {
                      const cover = postMedia.find((m) => m.thumbnail)?.thumbnail;
                      const md = isStoryMode || isArticleMode
                        ? {
                            ...(Object.keys(superTextByMediaId).length > 0
                              ? { superText: superTextByMediaId }
                              : {}),
                          }
                        : {
                            ...(Object.keys(superTextByMediaId).length > 0
                              ? { superText: superTextByMediaId }
                              : {}),
                            ...(cover ? { videoThumbnail: { mediaId: cover.mediaId } } : {}),
                          };
                      return Object.keys(md).length > 0 ? { metadata: md } : {};
                    })(),
                  });
                } catch (err: any) {
                  toast({
                    title: "Couldn't attach your image",
                    description: humanizeError(err) || "Failed to save the attached image. Please re-attach and try again.",
                    variant: "destructive",
                  });
                } finally {
                  setIsUploading(false);
                }
              }}
              // A story's note is optional, so a draft needs media OR a note —
              // but never two attachments, which the server refuses outright.
              disabled={
                (isStoryMode
                  ? (postMedia.length === 0 && !content) || postMedia.length > 1
                  : isArticleMode
                    ? !article.title.trim()
                    : needsSharedCaption) ||
                createPost.isPending ||
                isUploading ||
                !!tiktokDraftBlock
              }
              title={tiktokDraftBlock ?? undefined}
            >
              <Save className="mr-2 h-4 w-4" />
              Save as Draft
            </Button>
            <Button
              variant="secondary"
              className="w-full sm:w-auto"
              onClick={() => handleSubmit(false)}
              disabled={
                needsSharedCaption || selectedChannels.length === 0 || createPost.isPending || isUploading || !!youtubeBlockReason || !!storyBlock || !!articleBlock || !!tiktokBlock || !!pinterestBlock
              }
              title={youtubeBlockReason ?? storyBlock ?? articleBlock ?? captionBlock ?? tiktokBlock ?? pinterestBlock ?? undefined}
            >
              <Clock className="mr-2 h-4 w-4" />
              {isStoryMode ? "Schedule story" : isArticleMode ? "Schedule article" : "Schedule"}
            </Button>
            <Button
              className="w-full sm:w-auto"
              onClick={() => handleSubmit(true)}
              disabled={needsSharedCaption || selectedChannels.length === 0 || createPost.isPending || isUploading || !!youtubeBlockReason || !!storyBlock || !!articleBlock || !!tiktokBlock || !!pinterestBlock}
              title={youtubeBlockReason ?? storyBlock ?? articleBlock ?? captionBlock ?? tiktokBlock ?? pinterestBlock ?? undefined}
            >
              {(createPost.isPending || isUploading) ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Send className="mr-2 h-4 w-4" />
              )}
              {isUploading ? "Uploading..." : isStoryMode ? "Publish story" : isArticleMode ? "Publish article" : "Publish Now"}
            </Button>
          </div>
          {/* The disabled buttons explain themselves only through `title`, which a
              touch device never shows — so the same predicate is rendered here. */}
          {/* Shown only once a channel is picked — before that an empty composer
              would nag about a caption the user has not started writing. A touch
              device never shows a `title` tooltip, so a disabled button needs a
              visible reason or it reads as broken. */}
          {(youtubeBlockReason || storyBlock || (articleBlock && (article.title.trim() || selectedChannels.length > 0)) || (captionBlock && selectedChannels.length > 0) || tiktokBlock || pinterestBlock) && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/40 dark:bg-amber-950/30 dark:text-amber-300">
              {youtubeBlockReason ?? storyBlock ?? articleBlock ?? captionBlock ?? tiktokBlock ?? pinterestBlock}
              {tiktokDraftLine && (
                <p className="mt-1" data-testid="tiktok-draft-block">
                  {tiktokDraftLine}
                </p>
              )}
            </div>
          )}
          </>
          )}
        </div>

        {/* Right column - Preview Panel */}
        <div className="min-w-0 space-y-4 xl:sticky xl:top-6 xl:self-start">
          {/* Design: accent eye, title, and the platform count as an uppercase
              micro-label on the right. */}
          <div className="flex items-center gap-2.5">
            <Eye className="h-[15px] w-[15px] flex-none text-gold" />
            <h2 className="min-w-0 flex-1 text-[12.5px] font-semibold leading-[1.2] text-foreground">
              {isStoryMode ? "Story Preview" : isArticleMode ? "Article Preview" : "Post Preview"}
            </h2>
            {!isStoryMode && !isArticleMode && selectedPlatforms.length > 0 && (
              <span className="flex-none text-[9px] font-medium uppercase leading-none tracking-[0.16em] text-muted-foreground">
                {selectedPlatforms.length}{" "}
                {selectedPlatforms.length === 1 ? "platform" : "platforms"}
              </span>
            )}
          </div>
          {isStoryMode ? (
            // A story is a full-bleed 9:16 frame, not a feed card — showing it as
            // one would misrepresent what publishes. Rendered INSTEAD of the
            // switcher so the five PostPreviewProps copies and the switcher's
            // explicit prop rebuild stay untouched.
            <InstagramStoryPreview
              mediaUrl={postMedia[0]?.url}
              mediaKind={postMedia[0] ? (isVideoMediaItem(postMedia[0]) ? "video" : "image") : undefined}
              mentions={effectiveStoryMentions}
              accounts={((channels as any[]) ?? [])
                .filter((c: any) => selectedChannels.includes(c.id))
                .map((c: any) => ({ name: c.name, username: c.username, avatar: c.avatar }))}
              note={content}
            />
          ) : isArticleMode ? (
            // A blog post, rendered with the SAME Markdown converter the publish
            // uses — see wordpress-article-preview.tsx. Rendered INSTEAD of the
            // switcher, like the story frame.
            <WordPressArticlePreview
              title={article.title}
              body={content}
              excerpt={article.excerpt}
              status={article.status}
              mediaUrls={postMedia.length > 0 ? postMedia.map((m) => m.url) : undefined}
              mediaKinds={postMedia.length > 0 ? postMedia.map((m) => (isVideoMediaItem(m) ? "video" : "image")) : undefined}
              sites={((channels as any[]) ?? [])
                .filter((c: any) => selectedChannels.includes(c.id))
                .map((c: any) => ({ name: c.name, username: c.username }))}
              tagNames={article.newTags}
              timestamp={scheduledAt ? new Date(scheduledAt) : new Date()}
            />
          ) : (
          <PostPreviewSwitcher
            content={content}
            mediaUrls={editorOpen && editorPreview ? [editorPreview] : postMedia.length > 0 ? postMedia.map(m => m.url) : undefined}
            mediaKinds={editorOpen && editorPreview ? ["image"] : postMedia.length > 0 ? postMedia.map((m) => (isVideoMediaItem(m) ? "video" : "image")) : undefined}
            platforms={selectedPlatforms.length > 0 ? selectedPlatforms : undefined}
            timestamp={scheduledAt ? new Date(scheduledAt) : new Date()}
            // Same rule as submit (post.create takes the FIRST tile with a
            // cover), so what the preview shows is what actually publishes.
            videoPosterUrl={postMedia.find((m) => m.thumbnail)?.thumbnail?.url}
            // The strip on the FIRST video tile — the one the previews render —
            // and that video's probed aspect, so the strip sits in the video's
            // own frame inside the preview (2026-10-03).
            superText={postMedia.find((m) => isVideoMediaItem(m))?.superText ?? null}
            videoAspect={videoAspect}
          />
          )}
          {!isStoryMode && !isArticleMode && !content && selectedPlatforms.length === 0 && (
            <p className="text-center text-xs text-muted-foreground">
              Start typing and select channels to see platform previews
            </p>
          )}
        </div>
      </div>
      <MediaPickerDialog
        open={showMediaPicker}
        onOpenChange={setShowMediaPicker}
        onSelect={handleMediaLibrarySelect}
        title="Attach Image from Library"
      />
      {/* Cover picker — mounted only while open, so no <video> exists for it
          otherwise. A large LOCAL file never gets a media element (OOM rule);
          after upload the tile url is the remote file and previews normally. */}
      {(() => {
        const tile = coverPickerTileUrl ? postMedia.find((m) => m.url === coverPickerTileUrl) : undefined;
        if (!tile) return null;
        const isLargeLocal = !!tile.file && tile.file.size > TILE_VIDEO_PREVIEW_MAX_BYTES && tile.url.startsWith("blob:");
        return (
          <VideoCoverPicker
            open
            videoUrl={tile.url}
            canPreview={!isLargeLocal}
            onOpenChange={(o) => {
              if (!o) setCoverPickerTileUrl(null);
            }}
            onPickImage={(file) => {
              const pickedUrl = tile.url;
              const idx = postMediaRef.current.findIndex((m) => m.url === pickedUrl);
              if (idx < 0) {
                toast({
                  title: "Thumbnail not attached",
                  description: "That video was removed. Pick it again.",
                  variant: "destructive",
                });
                return;
              }
              void handleThumbnailUpload(idx, file);
            }}
          />
        );
      })()}
      {/* Super text editor — mounted only while open so its aspect probe and
          ResizeObserver don't exist for the (common) no-super-text case. */}
      {superTextEditIndex !== null && postMedia[superTextEditIndex] && (
        <SuperTextEditor
          open
          onOpenChange={(o) => {
            if (!o) setSuperTextEditIndex(null);
          }}
          videoUrl={postMedia[superTextEditIndex]!.url}
          videoFile={postMedia[superTextEditIndex]!.file}
          initial={postMedia[superTextEditIndex]!.superText ?? null}
          onSave={(cfg) => {
            const idx = superTextEditIndex;
            setPostMedia((prev) =>
              prev.map((m, i) => (i === idx ? { ...m, superText: cfg ?? undefined } : m))
            );
            setSuperTextEditIndex(null);
          }}
        />
      )}
    </div>
  );
}

/** Platform names as people know them, for the premium-plan notice. */
function premiumPlatformName(platform: string): string {
  const names: Record<string, string> = { TWITTER: "X", YOUTUBE: "YouTube", LINKEDIN: "LinkedIn", TIKTOK: "TikTok", WORDPRESS: "WordPress", DEVTO: "dev.to" };
  return names[platform] ?? platform.charAt(0) + platform.slice(1).toLowerCase();
}
