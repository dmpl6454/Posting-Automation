# CLAUDE.md

Guidance for Claude Code when working in this repo.

## Project

**Posting-Automation** — multi-channel social posting platform. Next.js web app + BullMQ worker, backed by Postgres, Redis, and S3-compatible storage. Deployed to a Linode VPS via Docker Compose.

- Repo: https://github.com/dmpl6454/Posting-Automation.git
- **Canonical domain:** `https://postautomation.co.in` (Google OAuth callback registered here; sitemap, metadataBase, SMTP From all use this host).
- **Secondary domain:** `https://postautomation.in` — nginx 301-redirects all traffic to `.co.in` (preserves path + query). Do NOT serve the app from `.in` directly; OAuth and session cookies are scoped to the canonical host.
- Hosting: Linode VPS, deploy user `deploy`, app dir `/home/deploy/postautomation`
- SSH alias: `posting-automation` (configured in `~/.ssh/config`)

## Stack

- **Package manager**: pnpm@9.15.0 (NOT npm). Node >= 20.
- **Monorepo**: Turborepo (`turbo.json`, `pnpm-workspace.yaml`)
- **Web**: Next.js, port 3000 — [apps/web](apps/web/)
- **Worker**: BullMQ — [apps/worker](apps/worker/)
- **DB**: Postgres 16 + Prisma — [packages/db](packages/db/)
- **Queue**: Redis 7 — [packages/queue](packages/queue/)
- **Storage**: MinIO locally / S3 in prod
- **Auth**: NextAuth (Auth.js core, patched — see [patches/](patches/))
- **Deploy**: Docker Compose ([docker-compose.prod.yml](docker-compose.prod.yml)), GitHub Actions

## Workspace layout

```
apps/
  web/           @postautomation/web — Next.js app
  worker/        @postautomation/worker — BullMQ worker
  ios/           Native SwiftUI companion app (NOT a pnpm workspace — see below)
packages/
  ai/            AI provider abstraction (OpenAI, Anthropic, Gemini, etc.)
  api/           Shared API layer
  auth/          NextAuth config
  billing/       Stripe integration
  db/            Prisma schema, client, migrations
  logger/        Shared logger
  queue/         BullMQ queue definitions
  social/        Social platform OAuth + posting (Twitter, LinkedIn, FB, IG, Reddit, YouTube, TikTok, Pinterest)
docker/          Dockerfiles (web, worker, migrate) + nginx config
scripts/         deploy.sh, server-setup.sh
.github/workflows/  CI/CD (deploy to Linode)
```

## 📱 iOS companion app (2026-09-05, `apps/ios/PostAutomation`) — read before touching it or the auth/tRPC contract it depends on

Native **SwiftUI** client (iOS 17+) for the platform. Ships **ZERO backend
changes**: it authenticates through the existing NextAuth *credentials* provider
and calls the same tRPC procedures the web app does. Full detail:
[apps/ios/PostAutomation/README.md](apps/ios/PostAutomation/README.md).

- **⚠️ NOT a pnpm workspace.** `pnpm-workspace.yaml` globs `apps/*`, but the
  directory has **no `package.json`**, so pnpm and Turbo skip it entirely. `pnpm
  install` / `pnpm build` / `pnpm test` are unaffected — the app is built with
  `xcodebuild`, never with Turbo. **Do NOT add a `package.json`** unless you
  genuinely want it in the JS graph (it would join every `turbo run` pipeline).
- **⚠️ Never hand-edit `PostAutomation.xcodeproj`.** It is GENERATED from
  [project.yml](apps/ios/PostAutomation/project.yml) by `xcodegen generate`
  (Homebrew: `brew install xcodegen`). Adding a source file needs no project
  edit — the target globs the `Sources/` directory — but adding a *target* or
  changing build settings means editing `project.yml` and regenerating. The
  generated `.pbxproj` IS committed so a fresh clone can build without xcodegen.
- **Auth is a cookie flow, not a token flow** ([AuthService.swift](apps/ios/PostAutomation/Sources/Core/AuthService.swift)),
  mirroring the web login form exactly: `GET /api/auth/csrf` →
  `POST /api/auth/callback/credentials` (form-encoded `csrfToken, email,
  password, loginType=email, json=true`). The resulting
  `__Secure-authjs.session-token` lives in the shared `HTTPCookieStorage`, which
  `URLSession` replays on every tRPC call and persists across launches.
  - **⚠️ It deliberately refuses to follow 3xx** (`NoRedirectDelegate`) so the
    `?error=CredentialsSignin` outcome can be read from `Location` / the JSON
    `url`. Auth.js returns **HTTP 200 for a FAILED login** when `json=true` — a
    naive `if response.ok { signedIn = true }` would treat every wrong password
    as success. `parseCallbackOutcome` therefore requires the session cookie to
    have actually landed before reporting success; it is pure and unit-tested.
  - **⚠️ Base URL MUST be `.co.in`** ([APIConfig.swift](apps/ios/PostAutomation/Sources/Core/APIConfig.swift)).
    `postautomation.in` 301-redirects, and the session cookie is scoped to the
    canonical host — pointing at `.in` drops the cookie and every call 401s.
  - Google sign-in is NOT wired (needs `ASWebAuthenticationSession` + a mobile
    redirect URI registered in Cloud Console). A Google-only user must set a
    password on the web first; the login screen says so.
- **tRPC wire format** ([TRPCClient.swift](apps/ios/PostAutomation/Sources/Core/TRPCClient.swift)):
  the router uses the **superjson** transformer, so every payload is wrapped —
  query `GET /api/trpc/<proc>?input={"json":{…}}`, mutation `POST` with body
  `{"json":{…}}`, success `{"result":{"data":{"json":…}}}`, error
  `{"error":{"json":{message,code,data:{code,httpStatus,path}}}}`. Forgetting the
  `json` wrapper is the #1 way to get a confusing 400 from a valid-looking call.
  - Non-JSON bodies (nginx's HTML 429/502/504 pages) become a typed `.http`
    error instead of a decode crash — the same `"Unexpected token '<'"` class of
    failure the web client hit (see the Edge reliability section).
  - `x-organization-id` is sent explicitly from `user.me.memberships[0]`, which
    matches the server's own OWNER-first/oldest-first default ordering.
- **⚠️ `Platform` is a String wrapper, NOT a Swift enum** ([Models.swift](apps/ios/PostAutomation/Sources/Models/Models.swift)).
  A new `SocialPlatform` added server-side would make `channel.list` **undecodable
  for every existing installed build** if this were an enum — an unknown case is a
  hard decoding failure, and shipped apps cannot be hotfixed. Same reasoning is
  why Prisma `Json` (`metadata`, `contentVariants`) and any BigInt column are
  deliberately NOT modelled. `Decodable` ignores undeclared keys, so **additive**
  server changes are always safe; only renames/removals of the fields listed in
  `Models.swift` / `User.swift` break the app.
- **Build + test headlessly** (no Xcode GUI, no signing — simulator only):
  ```bash
  cd apps/ios/PostAutomation && xcodegen generate
  xcodebuild -project PostAutomation.xcodeproj -scheme PostAutomation \
    -destination 'platform=iOS Simulator,name=iPhone 17' \
    -derivedDataPath build build CODE_SIGNING_ALLOWED=NO
  xcodebuild test -project PostAutomation.xcodeproj -scheme PostAutomation \
    -destination 'platform=iOS Simulator,name=iPhone 17' \
    -derivedDataPath build CODE_SIGNING_ALLOWED=NO
  ```
  A machine with no iOS runtime installed needs `xcodebuild -downloadPlatform iOS`
  first (several GB). Verified green on iPhone 17 / iOS 26.5, Xcode 26.6.
- **Tests: 13 XCTest + 2 XCUITest, all green.** The unit tests decode **verbatim
  production envelopes** (captured from real `postautomation.co.in` responses), so
  they fail if the wire contract drifts. **⚠️ `UITests/LoginUITests` hits the LIVE
  auth endpoint** — it performs exactly ONE deliberately-failed sign-in per run
  using IETF-reserved `example.invalid` credentials (never real ones) to prove the
  whole CSRF → callback → error → UI path. It is not a mock; running the suite in
  CI would put that traffic on production.
- **`--reset-session` launch argument** clears cookies at startup so UI tests
  always begin signed out regardless of a persisted session from manual use.
- **Compose parity (2026-11-14, web-parity Phases 1–2):** photo/video posting
  via the SAME presigned multipart flow as the web ([MediaUploader.swift](apps/ios/PostAutomation/Sources/Core/MediaUploader.swift):
  `upload.initiate` → `signPart` → PUT → `upload.complete`; photos re-encoded to
  JPEG because iPhone HEIC is refused), Draft / Publish now / Schedule, Post or
  Story mode, first comments (≤5, delay), per-channel captions, TikTok settings
  from `tiktok.creatorInfo` (TikTok's guideline rules), YouTube title/visibility,
  video cover (fitted ≤2 MB), campaign label. The request is built by the pure
  `ComposeRules` ([ComposePayload.swift](apps/ios/PostAutomation/Sources/Features/Compose/ComposePayload.swift),
  unit-tested); unused features add no keys. No server changes.
  - Channels are picked in a **sheet** (plain List + system search), not inline:
    with ~500 channels a search field inside the Form swallowed the first tap on
    a result while the keyboard was up.
  - **`UITests/ComposeDraftUITests` drives the real screen against the LIVE API
    and saves a DRAFT** (never publishes); it needs a signed-in simulator and
    must run ALONE (`-only-testing:PostAutomationUITests/ComposeDraftUITests`),
    because `LoginUITests` launches with `--reset-session`. ⚠️ Incremental
    `xcodebuild test` reused a STALE UI-test binary twice — delete
    `build/Build/Products/Debug-iphonesimulator/PostAutomationUITests-Runner.app`
    and the `PostAutomationUITests.build` intermediates before re-running.
- **Posts parity (2026-11-14, Phase 3):** post page loads fresh via `post.getById`
  ([PostDetailView.swift](apps/ios/PostAutomation/Sources/Features/Posts/PostDetailView.swift)):
  edit caption/schedule/campaign (`post.update` — only CHANGED keys are sent, and
  clearing a schedule/label sends an explicit `null`, see `UpdatePostInput`),
  cancel schedule, publish all / retry per channel, **"Needs check" channels are
  never offered Retry** (only "It didn't publish" → `clearPublishAmbiguity`),
  per-channel caption (`updateTargetContent`), delete from Facebook/Instagram,
  archive/unarchive, delete; Posts list gets sort + Archived + swipe-archive and
  a month **Calendar** (≤5 pages of 100, says when it stopped short). Rules are
  ported from the web into the pure `PostRules` (unit-tested). New `PostTarget` /
  `Post` fields decode with `try?` so a server change can't empty the list.
  `UITests/PostsUITests` (live, run alone) edits/archives/unarchives ONLY the
  "UITest draft"; retry, publish and platform-delete are NOT exercised live.
- **Insights parity (2026-11-14, Phase 4):** an **Insights** tab (range 7/30/90 d
  as UTC day boundaries like the web, platform filter, channel-health banner,
  overview, engagement tiles limited to `reportableMetrics`, channel performance)
  and **More → Reports** (`postReports` window/mode/platform/campaign, share CSV,
  email to me). The web's honesty rules are ported into the pure `InsightsRules`:
  **"—" = not reported / not captured, a captured 0 stays 0** (`unavailable`,
  `hasSnapshot`, `reachIsDistinct`), the engagement-rate cell (nil ⇒ "—", basis
  "(1/10)", low-base, rate_impossible), Reactions/Saves/Upvotes labels,
  "Reach (summed)" on aggregates, empty states, CSV formula-injection guard.
  Tab bar is now Home · Posts · Compose · Insights · **More** (Channels, Reports,
  Account — later inboxes go here); `MaybeNavigationStack` stops pushed screens
  from nesting a second NavigationStack. `UITests/InsightsUITests` is READ-ONLY
  (never Sync now / Email). Live-checked: FB rows showing "—" had no snapshot;
  an IG row's Likes "—" matched a capture declaring likes unavailable.
- **Inboxes (2026-11-14, Phase 5)** under More: **Comments** (`comment.accounts`
  → `comment.posts` → `comment.list`; comment on the post, reply, like/unlike,
  hide/unhide, delete behind a confirm, edit the Page's own FB comment, like the
  IG post), **Mentions** (`comment.mentions`, reply — a second reply sends
  `again:true` — dismiss/restore) and **Messages** (`message.accounts` →
  `conversations` → `thread` → `send`, respecting `windowOpen`). Rules ported into
  the pure `InboxRules`: `classify` mirrors the web's classifyReplyFailure (**an
  unknown outcome — "may already be posted", a 5xx, or no structured answer — is
  UNCONFIRMED: refresh the thread and relabel the button "…again anyway", never
  auto-retry**), `apply` mirrors applyModeration (IG like count from the server's
  re-read; `likeCount` key absent ⇒ FB ±1), Graph `+0000` timestamps, IG "name
  hidden". `likedByAccount` is null on IG, so "Liked" is shown only for likes made
  in this session. `UITests/InboxUITests` is READ-ONLY (never replies/likes/sends);
  writes are NOT exercised live. Automation rules, sentiment, private replies and
  AI-suggested replies stay on the web for now.
- **Library, groups, workspaces, notifications (2026-11-14, Phase 6)** under More:
  **Media library** (`media.list` paged 40, all/photos/videos + debounced search,
  upload via the same `AttachmentPreparer` + presigned multipart `MediaUploader`
  as Compose, `media.delete` behind a confirm; videos play the optimize rendition
  when `metadata.optimize.status == "done"`, and a video file is NEVER handed to
  `AsyncImage` — the web's OOM rule), **Channel groups** (`channelGroup.*`: create,
  rename, delete, members via `setChannels` add/remove from `LibraryRules.groupDiff`,
  chunked ≤500) with **group pills in the Compose channel picker** (active members
  present in the list only — `selectableMembers`), **Notifications**
  (`notification.list/markRead/markAllRead`; a `/dashboard/posts/<id>` link opens
  the post). **Workspace switcher**: Account → Workspaces rows call
  `SessionStore.switchOrganization`, which accepts only a real membership, sets
  `x-organization-id` and remembers it (`activeOrganizationId` in UserDefaults; a
  workspace the user has left falls back to the server default). `RootTabView` is
  keyed `.id(activeOrganization.id)` so every tab rebuilds — no data from the
  previous workspace stays on screen. `UITests/LibraryUITests` is READ-ONLY.
- **AI (2026-11-14, Phase 7):** Compose **Write with AI** sheet (`ai.generateContent`
  / `optimizeContent` / `suggestHashtags`; nothing applied until "Use"), More →
  **Repurpose a link** (`repurpose.repurposeFromUrl`, photo + carousel only — reels
  and AI video stay on the web; "Save as draft" sends the web's Create Drafts
  request: first channel's caption + every platform caption as `contentVariants`,
  blocked for IG/FB when no image was made) and More → **Super Agent** (threads via
  `chat.*`; the reply streams from `POST /api/chat/stream` (SSE, not tRPC) through
  `TRPCClient.streamChat`). **Agent actions never auto-run**: each needs a tap plus a
  confirm (publish_now warns it can't be undone), `clientActionId` = the server's
  `idempotencyKey` (else message id), and "Done" is re-seeded from the persisted
  `executedActionId` markers so a re-tap can't make a second live post. AI calls use
  `mutate(..., long: true)` — a separate URLSession with a ~590 s timeout (the
  default session gives up after 30 s of silence; nginx allows 600 s for repurpose).
- **Admin (2026-11-14, Phase 8):** More → **Admin**, shown only when
  `user.me.isSuperAdmin` (every call is `superAdminProcedure`; the server is the
  real gate). Overview (`admin.overview.stats` + `monitor.stats`), **Users** (search,
  access role via `setAppRole`, make/remove super admin, ban/unban — you can't
  change your own super-admin/ban status from the phone; both are server-side
  **toggles**, so after any outcome the app RE-READS the user instead of retrying),
  **Organizations** (plan, Meta app for new connections — `metaAppId: null` is sent
  explicitly to restore the default), **Queues** (counts + failed jobs, retry/delete
  behind confirms; a publish-queue retry warns it re-runs the publish), **Error
  monitoring** (unresolved list, swipe to resolve, "Resolve all" uses
  `monitor.resolveAll` over the whole filter, not the loaded page) and **Audit log**.
  Impersonation, deleting users/orgs and agent/channel/media admin stay on the web.
  `UITests/AdminUITests` is READ-ONLY and skips unless signed in as a super admin.
- **App icon** (2026-11-14): `Sources/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png`,
  a single 1024×1024 universal icon made from `apps/web/public/logo.png`, flattened
  onto white. **It must stay OPAQUE** — App Store Connect rejects an icon with an
  alpha channel. Wired via `ASSETCATALOG_COMPILER_APPICON_NAME: AppIcon` in project.yml.
- **Signing / TestFlight (2026-11-14):** team `DYA37GDBH3` (Apple ID
  sudhanshu@digitalsukoon.com), bundle ID `co.in.postautomation.ios` registered
  (`APA9D32RD7`). This Mac has NO Xcode account, so everything goes through the
  **App Store Connect API key** `5H3Q9WGAY3` (App Manager role; issuer
  `3d0ed003-579d-4923-b655-aa8555f8e052`; file in
  `~/.appstoreconnect/private_keys/`, never in the repo). ⚠️ App Manager can NOT use
  cloud signing ("Cloud signing permission error"), so distribution is **manual**:
  an `Apple Distribution` certificate (`QARVVS6QTS`, expires 2027-11-14) whose private
  key lives only in this Mac's login keychain (+ `~/.appstoreconnect/signing/`), and
  the `PostAutomation App Store` profile. The team's OTHER distribution certificate
  belongs to Expo (its key is on Expo's servers) — leave it alone. Build: archive with
  `-allowProvisioningUpdates -authenticationKey{Path,ID,IssuerID}`, export with
  `signingStyle manual` + that profile. `build-device/` is gitignored.
- **Account deletion (2026-11-15, App Store 5.1.1(v))** — `user.deleteAccount`
  (password when the account has one + literal `confirm: "DELETE"`), surfaced in iOS
  Account → Delete Account and web Settings (the /data-deletion page already promised
  it there). Refused while impersonating (the swap in protectedProcedure sets
  `ctx.isImpersonating` from the signed cookie — tested through that real path), for
  super admins, and for the sole OWNER of a workspace with other members ("transfer
  ownership first"). Immediately: soft-deletes + wipes the User (email →
  `deleted-<id>@deleted.invalid`, so the address can sign up again), deletes its
  memberships/sessions/OAuth links; in SOLO workspaces disconnects every channel
  (`DISCONNECTED_TOKEN`) and cancels SCHEDULED posts+targets so nothing publishes.
  ⚠️ **Operator duty:** solo workspaces' posts/media must be purged within 30 days
  (the promise on /data-deletion) — the `user.account_deleted` audit entry's
  `metadata.purgeOrganizationIds` lists them. Not automated yet.
  Test: [user-delete-account.test.ts](packages/api/src/__tests__/user-delete-account.test.ts).
- **App Store listing (2026-11-15):** app `6834765794` "Post Automation", version 1.0;
  metadata/categories (Business + Social Networking)/age rating (16+ override)/content
  rights (third-party) set via the API; copyright Digital Sukoon Private Limited. App
  Review demo account `appreview@postautomation.co.in` (workspace "Demo Coffee Co.";
  password only in `~/.appstoreconnect/app-review-demo-account.txt` on the build Mac).
  App Privacy can only be filled in by an Admin in the web UI.
- **Reports → Export Excel (2026-11-23)** mirrors the web export: same keyset
  paging (`limit 2001` + `cursor`, `InsightsRules.nextReportCursor`), an
  "All" window (current metrics only; switching to "At that age" falls back to
  30d; Email is disabled for All — the server caps it at 30 days). The .xlsx is
  written by [XlsxWriter.swift](apps/ios/PostAutomation/Sources/Core/XlsxWriter.swift),
  a port of `apps/web/lib/xlsx.ts` (inline strings, never formulas; links only
  for safe http(s) URLs) with its own ZIP + CRC32 (`NSData.compressed(.zlib)` =
  raw DEFLATE). Tested by `XlsxWriterTests`, which unzips the output.
- **Platform parity (2026-12-26, build 1.0 (6)):** Pinterest board per post + create a
  board + test-mode notice ([PinterestSettingsView.swift](apps/ios/PostAutomation/Sources/Features/Compose/PinterestSettingsView.swift)),
  "Test only, not public" on sandbox Pins, `instagramTags` on posts/reels (the same tag field
  as stories), Snapchat = exactly one file, and the premium-platform gate from
  `billing.currentPlan.platformGate` ([PlanGate.swift](apps/ios/PostAutomation/Sources/Models/PlanGate.swift)),
  checked BEFORE drafts because `post.create` gates drafts too. ⚠️ The gate copy has no price,
  link or "upgrade on the web" (App Store 3.1.1); server error text can still mention Billing.
  Screens were checked against a local fake server, not a live signed-in account.
  Tests: `PlatformParityTests`.
- Not yet built: Google sign-in, push
  notifications for publish results. Story insights and group
  stats from the web Insights page are not in the app yet.

## Local setup

**⚠️ Keep the clone OUT of iCloud-synced folders (`~/Desktop`, `~/Documents`).** iCloud Desktop sync
rewrote `.git` with a months-old snapshot twice (2026-08-12 and 2026-09-24: refs jumping to old commits,
`Could not read <sha>`, `bad tree object HEAD`, pack files modified while no git command ran). The
owner's clone now lives at `~/dev/Dashmani-PostAutomation`. Recovery is always a fresh clone — salvage
`.env`, `apps/web/.env` (a symlink to `../../.env`) and `packages/db/.env` first. GitHub, not the local
clone, is the source of truth; prod runs its own checkout on the box and is unaffected.

1. Install deps: `pnpm install`
2. Start infra: `docker compose up -d` (Postgres on 5433, Redis on 6380, MinIO on 9000/9001)
3. Copy env: `cp .env.example .env` and fill in secrets
4. Generate NextAuth secret: `openssl rand -base64 32` → `NEXTAUTH_SECRET`
5. Push schema: `pnpm db:push`
6. Seed (optional): `pnpm db:seed`
7. Run dev: `pnpm dev` (Turborepo runs web + worker)

Web: http://localhost:3000 · MinIO console: http://localhost:9001 (minioadmin/minioadmin)

## Common commands

```bash
pnpm dev               # turbo dev — all apps
pnpm build             # turbo build
pnpm lint              # turbo lint
pnpm type-check        # turbo type-check
pnpm test              # turbo test (vitest)
pnpm db:push           # prisma db push (no migration file)
pnpm db:migrate        # prisma migrate dev
pnpm db:seed           # seed dev data
pnpm db:studio         # prisma studio
pnpm db:backfill-orgs  # one-time: create personal orgs for users who have none (idempotent)
pnpm clean             # turbo clean + nuke node_modules
```

Filter to one workspace: `pnpm --filter @postautomation/web <cmd>`

## Environment variables

- **Local**: `.env` (gitignored). Template: [.env.example](.env.example).
- **Production**: `.env.production` on the server (gitignored). Template: [.env.production.example](.env.production.example).
- Many OAuth/API credentials are intentionally left blank (Twitter, LinkedIn, FB, IG, Reddit, YouTube, TikTok, Pinterest, OpenAI, Anthropic, Gemini, Stripe, Resend, Hunter, Sentry). The app boots without them; affected features just don't work until filled in.
- **Configured in production**: `AUTH_GOOGLE_ID/SECRET`, `AUTH_SECRET`/`NEXTAUTH_SECRET`, `SMTP_*` (Google Workspace), `TWITTER_CLIENT_ID/SECRET` (live — Consumer Key/Secret, public posting active), plus the Meta + YouTube OAuth creds. GitHub OAuth was removed — not needed. (TikTok creds ARE set — Direct Post audited, video posting LIVE since 2026-10-30; accounts are connected via VPN from India; see Channel Connections → TikTok specifics.)

## Deployment

- **Method**: Docker Compose on Linode VPS (NOT PM2)
- **First-time server bootstrap**: `bash scripts/deploy.sh setup`
- **Routine deploys**: `bash scripts/deploy.sh deploy` (also triggered by GitHub Actions on push to `main`)
- **Containers built**: `web`, `worker`, `migrate` (all three must be rebuilt on each deploy — see quirks below)

### Production quirks (read before debugging deploys)

1. **`.env.production` symlink**: The server's real env file is `.env.prod`, but `deploy.sh` looks for `.env.production`. A symlink exists: `/home/deploy/postautomation/.env.production -> .env.prod`. If you wipe/re-clone on the server, recreate the symlink or the deploy will fail with `.env.production not found`.

2. **Migrate container must rebuild every deploy**: `docker/Dockerfile.migrate` bakes in a copy of `packages/db/prisma/schema.prisma`. If only `web`/`worker` rebuild, the migrate container runs a stale schema and `prisma db push` may propose dropping live tables. Fixed in commit `17f260b` — but if a deploy ever proposes dropping tables, first check `docker inspect postautomation-migrate:latest --format='{{.Created}}'` vs `postautomation-web:latest`.

3. **Prisma `_AB_unique` on implicit M:N tables**: Newer Prisma drops the redundant `_AB_unique` constraint on implicit join tables. If `prisma db push` fails with `cannot drop index "_XXX_AB_unique" because constraint ... requires it`, run `ALTER TABLE "_XXX" DROP CONSTRAINT "_XXX_AB_unique";` manually, then retry. Safe — the PK already enforces the same uniqueness.

4. **Worker Docker build (canvas / pixman-1)**: **Fixed in QA_FIX_PLAN_V2 Module 9** — `docker/Dockerfile.worker` now installs `cairo-dev pango-dev jpeg-dev giflib-dev pixman-dev librsvg-dev build-base python3 pkgconfig` plus runtime libs (`cairo pango jpeg giflib pixman librsvg`). The worker container now builds cleanly with `canvas@2.x`. If a deploy ever proposes dropping the worker container, do NOT do a partial deploy — use the standard `bash scripts/deploy.sh deploy`. The older partial-deploy escape hatch is no longer needed but kept here for emergencies: `docker compose -f docker-compose.prod.yml --env-file .env.production build web migrate && docker compose -f docker-compose.prod.yml --env-file .env.production up -d --no-deps web migrate`

5. **S3 key naming:** `apps/web/app/api/upload/route.ts` reads `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` (AWS standard names) with `|| S3_ACCESS_KEY || S3_SECRET_KEY` fallbacks. `.env.example` uses the short names; production `.env.prod` must have at least one of each pair set or uploads will fail silently with "Upload failed" toast. Local `.env` should have `S3_ACCESS_KEY_ID=minioadmin` and `S3_SECRET_ACCESS_KEY=minioadmin` alongside the short-name variants. Also: the local MinIO bucket `postautomation-media` must exist — create it once with `docker exec dashmani-postautomation-minio-1 mc mb local/postautomation-media && docker exec dashmani-postautomation-minio-1 mc anonymous set download local/postautomation-media`.

7. **YouTube invalid_grant after scope change:** If the OAuth consent screen scopes are changed (e.g. adding `youtube.readonly`) after a user has already connected a channel, Google invalidates their existing refresh token. The next publish attempt will fail with "Access token expired". Fix: user disconnects the channel and reconnects via OAuth to get fresh tokens with the updated scopes. This is expected Google OAuth behaviour — no code change can prevent it.

8. **Upload route error surfacing:** `apps/web/app/api/upload/route.ts` now wraps both `file.arrayBuffer()` and `s3.send()` in try/catch and returns descriptive JSON errors. If uploads fail, check the `pnpm dev` terminal for `[upload]` prefixed logs showing the exact S3 or body-read error. The generic "Upload failed" toast with no detail means the catch blocks aren't firing — check for a 401/403 auth response instead.

6. **`.env.production` symlink lost**: If `.env.production` points to a broken symlink, recreate `.env.prod` from the running container: `docker inspect postautomation-web-1 --format "{{json .Config.Env}}" | python3 -c "import json,sys; [print(e) for e in sorted(json.load(sys.stdin)) if e.split('=')[0] not in {'PATH','NODE_VERSION','YARN_VERSION','PUPPETEER_EXECUTABLE_PATH','PUPPETEER_SKIP_CHROMIUM_DOWNLOAD','SKIP_ENV_VALIDATION','PORT','HOSTNAME','NODE_ENV'}]" > .env.prod`. **Important:** that recovery captures only what the web container reads at runtime — `DATABASE_URL` and `REDIS_URL` come through, but the raw `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `TWITTER_BEARER_TOKEN`, `OLLAMA_BASE_URL`, and `META_AD_LIBRARY_ACCESS_TOKEN` keys (which compose substitutes at compose-up time) are **not** baked into the container env and will be missing. After running it, also extract those from the worker (`docker exec postautomation-worker-1 env | grep -E "REDIS_URL|DATABASE_URL"` to read the passwords back out of the URLs) and append the five keys to `.env.prod`. Without them, the next deploy will fail with `P1000: Authentication failed against database server` because compose silently substitutes empty strings into `DATABASE_URL`, while the postgres role still expects the original password.

9. **⚠️ NEVER hand-edit tracked files (`docker-compose.prod.yml`, `nginx.conf`, etc.) directly on the server via SSH — always commit the change and deploy through git.** `deploy.sh update` ([scripts/deploy.sh](scripts/deploy.sh)) runs a bare `git pull origin main` with no stash/reconciliation step. If the server's working tree has ANY uncommitted local diff on a tracked file, and a later commit on `main` touches that same file, `git pull` aborts with `error: Your local changes ... would be overwritten by merge` — even when the local diff and the incoming commit are byte-identical. This is not a one-time failure: it silently blocks **every subsequent deploy** until someone notices and SSHes in to reconcile it. **Incident 2026-07-15:** an SMTP env-var fix was applied by hand on the server on 2026-07-10 (to unblock things quickly) instead of only via a merged commit, and never reconciled — it left prod stuck 5 days and 2 merged PRs (#116, #117) behind, both failing identically at the `git pull` step, with zero indication in the GitHub Actions UI beyond a generic red X on "Deploy via SSH." **If a deploy ever fails at "Deploy via SSH" / "Pulling latest code":** SSH in (`ssh posting-automation`), `cd /home/deploy/postautomation`, run `git status` — if it shows `modified:` on a tracked file, diff it against the incoming commit; if identical, `git checkout -- <file>` to discard, then re-run `bash scripts/deploy.sh update`. If the local diff is NOT identical to what's incoming (i.e. represents real unrecorded prod-only config), stop and reconcile manually — do not blindly discard. **The actual fix is behavioral, not technical:** any prod config change belongs in a commit on a branch, merged via PR, deployed via the normal pipeline — never applied ad hoc on the box, even as a "temporary" measure, even to unblock an incident. If a change absolutely must be hotfixed live on the server, immediately follow up in the same session with a matching commit + `git pull` to bring the tree back in sync before ending the session.

10. **⚠️ Adding a workspace package? `docker/Dockerfile.worker` needs TWO lines, not one — and you CANNOT validate it by building from your working tree.** The worker image is multi-stage: the **deps** stage copies each package's `package.json` then runs `pnpm install`, and the **builder** stage copies each package's installed `node_modules` back, **one explicit `COPY --from=deps` per package**. Add a package to only the first list and the image builds fine but the worker dies at boot with `Cannot find module '<dep>'` — pnpm's isolated layout means a dep is reachable ONLY via `packages/<pkg>/node_modules`, which never got copied. **Incident 2026-07-28:** `packages/super-text` was added to the `package.json` list but not the `node_modules` list; the worker crash-looped on `Cannot find module 'zod'`, taking down ALL queue processing (publishing, analytics sync, autopilot) for ~19 min. Web was unaffected (it is a single-stage build, so its in-image `pnpm install` survives). **The trap that let it through pre-flight: `.dockerignore` is EMPTY.** `COPY packages/ ./packages/` therefore copies the developer's LOCAL `node_modules`, so an image built from a working tree resolves deps that a server build — a clean `git pull` checkout with no `node_modules` — cannot. A local `docker build .` is NOT a valid deploy check. **Validate a new package like this:**
    ```bash
    rm -rf /tmp/cleanbuild && mkdir -p /tmp/cleanbuild
    git ls-files -z | tar --null -T - -cf - | tar -xf - -C /tmp/cleanbuild   # tracked files only
    cd /tmp/cleanbuild && docker build -f docker/Dockerfile.worker -t cleanworker .
    docker run --rm cleanworker sh -c "ls /app/packages/<pkg>/node_modules/"  # deps present?
    docker run --rm -e DATABASE_URL=postgresql://x:x@127.0.0.1:5432/x -e REDIS_URL=redis://127.0.0.1:6379 \
      cleanworker sh -c "cd /app && ./node_modules/.pnpm/node_modules/.bin/tsx apps/worker/src/index.ts" | head -30
    ```
    Smoke-testing a library function inside the image is NOT sufficient — it exercises a different resolution path than the worker entrypoint. **Boot the actual worker.**

    **✅ `.dockerignore` now excludes `**/node_modules` (2026-11-12).** The trap above bit for real in production: the SERVER checkout had its own `node_modules` folders from a manual install on 2026-04-13, and every build's `COPY packages/` / `COPY . .` copied them over the freshly installed ones. The 2026-11-10 Sentry lockfile change gave `@langchain/core` a new install directory name (its optional `@opentelemetry/*` peers were now present), the stale `packages/ai/node_modules/@langchain/core` symlink pointed at the old name, and **the worker crash-looped on `Cannot find module '@langchain/core/output_parsers'` from 2026-11-10 ~17:58 UTC for ~33 hours (1,848 restarts) — nothing published.** The web image survived only by luck of resolution order. Never delete the `.dockerignore` entry; it is test-locked in [dockerignore.test.ts](apps/worker/src/__tests__/dockerignore.test.ts). **After any deploy, check `docker ps` shows the worker `Up`, not `Restarting`** — the deploy workflow went green while the worker was dead. **Since 2026-11-12 the deploy checks this itself** (`gate_worker` in deploy.sh) and rolls the worker back automatically — see "Publishing never stops silently" below.

## Authentication

NextAuth v5 beta (`next-auth@^5.0.0-beta.25`), PrismaAdapter, JWT sessions (30 days).

**Env vars required (production):** All of these must be set on the server, with `AUTH_SECRET === NEXTAUTH_SECRET`:
- `AUTH_SECRET` — NextAuth v5 reads this preferentially.
- `NEXTAUTH_SECRET` — same value (middleware / older import paths still read it).
- `AUTH_URL=https://postautomation.co.in` — canonical site URL for NextAuth v5.
- `NEXTAUTH_URL=https://postautomation.co.in` — kept for backwards compat with tRPC client / other callers.
- `AUTH_TRUST_HOST=true` — also set via `trustHost: true` in [packages/auth/src/config.ts](packages/auth/src/config.ts). Both must agree in proxied deployments.

**Domain canonicalization:** Nginx 301-redirects `postautomation.in` → `postautomation.co.in` so that all OAuth callbacks and session cookies live on the registered domain. Hitting the app directly on `.in` will silently bounce to `.co.in` before any auth logic runs. The Google OAuth client in Cloud Console has exactly two authorised redirect URIs: `https://postautomation.co.in/api/auth/callback/google` and `http://localhost:3000/api/auth/callback/google`.

**Auth error page:** custom page at [apps/web/app/auth/error/page.tsx](apps/web/app/auth/error/page.tsx); declared via `pages.error: "/auth/error"`. Replaces NextAuth's default black "Server error" page. Receives `?error=<code>` and maps each NextAuth error code (Configuration, AccessDenied, OAuthAccountNotLinked, CredentialsSignin, etc.) to a friendly title + description.

**Providers:** Google and Credentials (email/password + phone OTP). GitHub was intentionally removed — Google + credentials covers all use cases.

**Unified email identity:** Same email = same user regardless of sign-in method. Enforced via:
- `allowDangerousEmailAccountLinking: true` on OAuth providers (links to existing credentials account)
- Case-insensitive, lowercased email storage
- Register route rejects re-registration with an OAuth-only email
- Login page detects OAuth-only users and shows the correct provider button
- `events.createUser` auto-creates a personal workspace org for new OAuth sign-ups

**Backfill:** If users exist without orgs (e.g. signed up via OAuth before `events.createUser` was added), run `pnpm db:backfill-orgs` once after deploying. The command uses `NODE_PATH=packages/db/node_modules` so `@prisma/client` resolves correctly. On production run it directly via docker exec:
```bash
docker exec postautomation-web-1 sh -c 'cd /app && NODE_PATH=/app/packages/db/node_modules /app/packages/db/node_modules/.bin/tsx scripts/backfill-user-orgs.ts'
```
Already ran on production 2026-05-26 — all users had orgs, nothing to fix.

## Email (SMTP)

Transactional emails (password reset, email verification) are sent via nodemailer (`packages/api/src/lib/email.ts`). If `SMTP_HOST` is not set, emails fall back to console logging — the app does not crash.

**Provider:** Google Workspace (`smtp.gmail.com:587`, STARTTLS). Sending account: `hr@digitalsukoon.com`.
**From:** `PostAutomation <hr@digitalsukoon.com>`

Required env vars (same keys in `.env` and `.env.prod`):
```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=hr@digitalsukoon.com
SMTP_PASS=<Google App Password>   # myaccount.google.com/apppasswords
SMTP_FROM=PostAutomation <hr@digitalsukoon.com>
```

> **Google App Password:** 2-Step Verification must be enabled on the Google account. Go to [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords), create an app password for "Mail", and use that 16-character code as `SMTP_PASS`.

**Forgot-password security invariants** (in `packages/api/src/routers/auth.router.ts`):
- Always returns `{ success: true }` — never leaks whether an email exists
- Silently skips banned users, deleted users, and OAuth-only accounts
- `resetPassword` sets `passwordChangedAt` on the user and deletes all DB sessions
- JWT callback invalidates any token issued before the most recent `passwordChangedAt` (forces re-login everywhere after a reset)

## Channel Connections

Two connection paths exist:

### Token-based (no operator setup required)
Users enter their own credentials directly in a dialog. Implemented via `connectWithToken` tRPC mutation + per-platform validators in [packages/api/src/lib/channel-token-validators.ts](packages/api/src/lib/channel-token-validators.ts).

| Platform | What the user provides |
|----------|----------------------|
| TELEGRAM | Bot token (from @BotFather) + chat ID (auto-detected via `detectTelegramChats` mutation) |
| DISCORD | Webhook URL (from Discord channel settings) |
| BLUESKY | Handle + app password (from Bluesky settings) |
| MASTODON | Instance URL + access token (from Mastodon developer settings) |
| WORDPRESS | Site URL + username + application password (self-hosted WP REST API) |
| MEDIUM | Integration token (from Medium settings) |
| DEVTO | API key (from dev.to settings) |

### OAuth (operator must register an app per platform)
Requires `<PLATFORM>_CLIENT_ID` and `<PLATFORM>_CLIENT_SECRET` env vars. Until set, the Connect button shows "Setup required". Guide: [docs/OAUTH_SETUP.md](docs/OAUTH_SETUP.md).

Platforms: TWITTER, LINKEDIN, FACEBOOK, INSTAGRAM, REDDIT, YOUTUBE, TIKTOK, PINTEREST, THREADS, SLACK.

The `platformAuthInfo` tRPC query tells the UI which type each platform is and whether OAuth platforms are configured.

**🟡 SNAPCHAT — POSTING + INSIGHTS BUILT (2026-11-23, branch `feat/snapchat-posting-2026-11-23`); blocked on Snap allowlisting, NOT verified live.** Built from the docs at developers.snap.com/marketing-api/Public-Profile-API (GetStarted, Profiles, ProfileAssetManagement, Metrics — fetch them with curl; WebFetch 404s the index).
- **OAuth app:** Client ID `61e77c7f-6b79-4270-9304-555cabffb967`, confirmed by the owner (2026-11-23) to be listed under **Ads Manager → Business Details → OAuth Apps** — the right place (Snap: an app made in the Developer Portal "will not work with the Public Profile API"; older notes here said kit.snapchat.com, which was wrong). Prod `SNAPCHAT_CLIENT_ID/SECRET` already hold it. The ONLY blocker is Snap allowlisting that client id (`profile-api-dev-support@snapchat.com`, ref Case #05443628). Until then every call is 403 `AUTHORIZATION_PERMISSION_DENIED` — connect fails at `my_profile`, so no Snapchat channel can exist. ⚠️ Business Settings → **Apps** is a different thing (mobile-app attribution, iOS/Android ids) — not OAuth.
- **OAuth endpoints are the business ones:** authorize `accounts.snapchat.com/login/oauth2/authorize`, token `…/login/oauth2/access_token` (both grants). The old `/accounts/oauth2/auth|token` are Login Kit addresses. Scope `snapchat-profile-api`; access TTL 1h; refresh returns a new refresh_token (persisted).
- **Posting** ([snapchat.provider.ts](packages/social/src/providers/snapchat.provider.ts) + pure helpers [snapchat-publish.ts](packages/social/src/utils/snapchat-publish.ts)): AES-256-CBC encrypt (random key/IV, PKCS#7) → `POST /v1/public_profiles/{profile_id}/media` `{type,name,key,iv}` (base64) → multipart `ADD` parts ≤32 MB (1..35, ≤1 GB) to `add_path` → `FINALIZE` → `POST …/spotlights` `{media_id, description ≤160, locale}` (→ `spotlight_id`, status SUBMITTED until Snap reviews it) or `POST …/stories` `{media_id}` (returns NO id). Encryption + upload is streamed: peak memory ≈ 2 parts. Surface: format STORY → Story; image → Story; video → Spotlight. One media only. Story captions are NOT sent (Snap's caption overlay bans emoji and needs 9:16) — `captionNotPosted` is recorded.
- **`{profile_id}` = `channel.platformId`.** The publish worker passes it as `snapProfileId` (plus `channelUsername`) and analytics-sync merges it into `tokens.metadata` — both gated on `platform === "SNAPCHAT"`, so every other payload is byte-identical. The provider falls back to `my_profile` if absent.
- **🔴 Duplicate safety:** `snapPublish {mediaId, surface, dispatchedAt}` is checkpointed (fatal) BEFORE the create. A retry that sees `dispatchedAt` never posts again — a Spotlight is adopted only if the listing shows exactly one match (created after dispatch, same caption); otherwise `AmbiguousPublishError` ("needs check"). Network error / 5xx / unreadable body / `MEDIA_POSTING_ALREADY_IN_PROGRESS` / OK-without-id ⇒ ambiguous. A definite 4xx refusal checkpoints `dispatchedAt: null` so a plain retry is safe. Story ids are `story:{media_id}` and link to `snapchat.com/add/{username}`.
- **Delete:** Spotlight via `DELETE …/spotlights/{id}`; Stories can't be deleted by API (throws a clear message). Saved Stories are not built.
- **Insights:** `GET …/spotlights/{id}/stats` (lifetime): `SPOTLIGHT_VIEWS`→views (also written to impressions, declared unavailable), `SPOTLIGHT_UNIQUES`→reach, `SPOTLIGHT_FAVORITES`→likes, `SPOTLIGHT_SHARES`→shares; availability per metric from what Snap returned. API refusal ⇒ the old public-page scraper. Stories ⇒ null. CAPS.SNAPCHAT updated accordingly.
- Tests: [snapchat-publish.test.ts](packages/social/src/__tests__/snapchat-publish.test.ts) (15 — encryption round-trip byte-identical to one-shot AES, call order + checkpoint-before-create, ambiguity paths, stats mapping), [snapchat-oauth.test.ts](packages/social/src/__tests__/snapchat-oauth.test.ts).

**YouTube specifics — LIVE in production for all users (2026-06-09):** Uses the same Google Cloud project as Google sign-in (`Post Automation Web` OAuth client) but needs a separate set of env vars (`YOUTUBE_CLIENT_ID` / `YOUTUBE_CLIENT_SECRET`, both set on prod). The app requests two scopes: `youtube.upload` (for posting) AND `youtube.readonly` (required by `getProfile` → `channels.list` API — without it you get 403 PERMISSION_DENIED). Redirect URI: `${APP_URL}/api/oauth/callback/youtube` (= `https://postautomation.co.in/api/oauth/callback/youtube`, registered on the OAuth client alongside the localhost variant).

- **Google verification COMPLETE (2026-06-09).** Google Auth Platform → **Data access** = *verified* (both sensitive scopes approved for the public), **Audience → Publishing status** = *In production*, **User type** = *External*. Public, no-allowlist, no "unverified app" warning. Any external Google account can connect their own channel and post — verified end-to-end via code trace (connect→store→post.create→worker publish has NO plan gate / allowlist / superadmin / test-user check beyond the normal `enforcePlanLimit("postsPerMonth")` at post-creation).
- **OAuth user cap (100) does NOT apply now.** The Audience page still *displays* a lifetime user-cap counter (e.g. "4 / 100") — that's historical accounting from the pre-verification period. Google's own text: the cap "does not apply if you are only requesting approved sensitive or restricted scopes." Our request is exactly the two approved scopes, so there is no cap and no unverified-app screen. Not a throttle.
- **Do NOT click "Back to testing" or "Make internal"** on the Audience page — either would re-lock connect (to the test-user allowlist / to the Workspace domain respectively). No reason to touch them.
- **Existing pre-verification connections have DEAD refresh tokens** (the scope/consent changes during verification invalidated them — see quirk #7 below). Those users (incl. earlier test connections) must Disconnect → reconnect ONCE to mint fresh tokens. `prompt: "consent"` in `getOAuthUrl` ([youtube.provider.ts](packages/social/src/providers/youtube.provider.ts)) guarantees a reconnect re-issues a refresh token. New connections from 2026-06-09 onward are clean.

**Twitter / X specifics — LIVE in production for all users (2026-06-06):**

- **Protocol is OAuth 1.0a, NOT OAuth 2.0.** [twitter.provider.ts](packages/social/src/providers/twitter.provider.ts) reads `TWITTER_CLIENT_ID` / `TWITTER_CLIENT_SECRET` as the **Consumer Key + Secret** (the "OAuth 1.0 Keys → Consumer Key" in the X Developer Console — **NOT** the "OAuth 2.0 Keys → Client ID", which is a different `UWZ5...`-style base64 value that will 401 against `oauth/request_token`). The connect flow is 3-legged: request_token → user authorize → access_token, HMAC-SHA1 signed. Tokens never expire (`refreshAccessToken` throws by design).
- **The scope arrays in `getDefaultScopes` (`tweet.read`, etc.) are decorative for Twitter** — OAuth 1.0a sends no per-request scopes; permissions are fixed at app-registration time ("Read and write" in the portal). Don't "fix" them.
- **Request-token secret is held in process memory** ([oauth1a-temp-store.ts](packages/social/src/utils/oauth1a-temp-store.ts), 10-min TTL). Fine on the single-container prod deploy; would break under horizontal scaling / mid-flow restart. Symptom: "request token secret not found or expired" on a clean connect attempt → just retry.
- **Public, multi-user posting = a BILLING gate, not a free review (unlike FB/YT).** Every post by every user is billed to the operator's enrolled X account; there is NO free "submit for review → open to public" path.
  - **App is on "Pay Per Use" and was MOVED from the Development → Production environment slot** (X Console → Apps → Move). This unlocked authorization for arbitrary (non-test) users. The move keeps the same keys/app ID (no redeploy needed). **Verified 2026-06-06:** a second, ordinary Twitter account connected + posted successfully.
  - On Pay Per Use, posting **draws down a loaded credit balance** — a saved card alone is NOT enough; credits must be purchased (Billing → Credits) or every post fails with `{"title":"CreditsDepleted", .../2/problems/credits}`. The alternative is a flat subscription tier (**Basic ~$100/mo ≈ 50k writes/mo**, Pro ~$5k/mo). The per-org `enforcePlanLimit(postsPerMonth)` is what protects the shared quota from one org draining it.
- **Account:** dev account `@admnaccn` (X account id `2063190127115968512`, project `33027825`). Redirect URIs registered (both): `http://localhost:3000/api/oauth/callback/twitter` and `https://postautomation.co.in/api/oauth/callback/twitter`. App permissions: Read and write; type: Web App.
- **Token invalidation:** regenerating the Consumer Key/Secret in the portal invalidates ALL stored Twitter tokens → users must reconnect (the OAuth 1.0a analogue of the YT `invalid_grant` quirk).
- **Analytics needs a paid tier:** `getPostAnalytics` hits `/2/tweets/{id}?tweet.fields=public_metrics` which 403s on Free; posting works regardless.
- Full operator guide: [docs/TWITTER_TIKTOK_SETUP.md](docs/TWITTER_TIKTOK_SETUP.md).

**TikTok specifics — VIDEO POSTING LIVE in production (2026-10-30, PR #249, merge `e3f2553`) — read before touching the TikTok provider, Compose's TikTok card or `Post.metadata.tiktokByChannel`:**

- **✅ LIVE 2026-10-30:** merged and deployed 09:13 UTC (deploy run green; worker verified running the TikTok
  code, `TIKTOK_CLIENT_ID` present, `TIKTOK_RESEARCH_ENABLED` unset = off). Pre-deploy dump:
  `/root/backups/predeploy-pr249-20261030T090148Z.dump`; rollback commit `56f7bab`. **⏳ Not yet verified
  end to end:** no TikTok channel is connected on prod yet — the first real connect (via VPN) and first
  Direct Post are the outstanding proof. Update this line once a live post is confirmed.

Design + the audit that drove it: [docs/superpowers/specs/2026-10-28-tiktok-video-posting-design.md](docs/superpowers/specs/2026-10-28-tiktok-video-posting-design.md).
The pre-2026-10-28 provider could neither connect nor publish: TikTok's v2 SUCCESS body carries
`"error":{"code":"ok"}`, and `if (data.error?.code) throw` fired on every success — so every connect
ended "Sign-in failed" and every successful publish threw, after which the worker's retry branches
posted the video again (a `log_id` containing "401" even took the token_expired re-publish branch).

- **Owner decisions (2026-10-28):** the app's Content Posting API **Direct Post is AUDITED** (public
  posts allowed) and `TIKTOK_CLIENT_ID/SECRET` ARE set in prod. Accounts are connected by **our team on
  a VPN**: from India `www.tiktok.com/v2/auth/authorize/` 302s to `tiktok.com/in/about`, but the Mumbai
  server reaches `open.tiktokapis.com`, so token refresh and publishing run server-side; only the consent
  step needs the VPN. The channels page shows an India notice before every TikTok connect.
- **Success = HTTP 2xx AND `error.code === "ok"`** — everywhere. creator_info returns its can't-post codes
  (`spam_risk_*`, `reached_active_user_cap`) with **HTTP 200**. Bodies are read as TEXT first.
- **Contract:** [tiktok-posting.ts](packages/social/src/utils/tiktok-posting.ts) (dependency-free; the
  browser deep-imports it). Settings live in **`Post.metadata.tiktokByChannel = { [channelId]:
  TikTokPostSettings }`**, written ONLY by the server from post.create/update's `tiktok.byChannel` input (a
  raw client copy, and the old top-level `privacyLevel`, are stripped). The worker hands the provider ONLY
  its own channel's block as `metadata.tiktok` (+ `channelUsername`, `videoDurationSec`). Per channel
  because each creator allows different options.
- **🔴 No defaults, ever.** A TikTok target without settings is refused before anything is sent; the
  privacy dropdown has no default; Comment/Duet/Stitch start unchecked and are disabled when the creator
  disabled them; commercial disclosure needs "Your brand" and/or "Branded content"; branded content
  cannot be "Only me"; the consent line is verbatim from TikTok's Content Sharing Guidelines (the default
  line has no full stop). Chat actions, CSV import and NewsGrid refuse TikTok channels; autopilot,
  agents and RSS auto-post skip them; caption fan-out never writes an AI caption for a TikTok target,
  and per-channel AI super text never burns an AI line into a TikTok video (the user must have seen
  the exact content posted).
- **🔴 TikTok settings exist ONLY in Compose.** No screen edits an existing post's TikTok settings, so
  nothing may create a TikTok target without them: Compose's Save as Draft is blocked until every
  selected TikTok channel has a privacy choice; the post page's "Add channel" never offers TikTok;
  Repurpose "Create Drafts" and CSV import exclude TikTok. Arming an existing post without them says
  "create this TikTok post again in Content Studio". The post page and Bulk Schedule show TikTok's
  consent line (and the creator's nickname, from creator_info) where they publish.
- **creator_info before every post** (provider) and live in Compose (`tiktok.creatorInfo`, re-fetched every
  minute while the card is mounted; **15/min per TikTok account** is the real budget (TikTok allows 20 per
  token and publishing spends the same budget); the per-USER limit is 200/min — it was 20, which blocked
  an agency selecting 20+ accounts. It refreshes a nearly-expired token first under an optimistic lock
  that also requires `disconnectedAt: null`.)
- **🔴 Captions over 2,200 UTF-16 units are REFUSED, never cut** — at create, post.update and
  updateTargetContent (`findOverlongTikTokCaption`, computed as the worker does: own caption ⇒ TikTok
  variant ⇒ shared caption), by the worker's own validation, and by the provider. TIKTOK is deliberately
  absent from `PLATFORM_CHAR_LIMITS`: a cut used to drop the trailing #ad disclosure.
- **🔴 Duplicate safety — init is the irreversible step and TikTok has NO delete API.** A lost init
  reply / 5xx / unreadable body ⇒ `AmbiguousPublishError`. The moment init returns a `publish_id` it is
  checkpointed in `PostTarget.metadata.tiktokPublish` (a failed checkpoint write on PULL is ambiguous).
  EVERY later attempt resumes that publish_id with status/fetch — COMPLETE ⇒ adopt, PROCESSING ⇒ keep
  waiting, FAILED ⇒ a new init ONLY for `internal`/`video_pull_failed`/`auth_removed`, or once the
  caption changed (the checkpoint stores `captionHash`); every other reason (spam_risk*, *_check_failed,
  publish_cancelled) TikTok says not to retry, so it is refused again. The checkpoint also stores the
  @handle, and stays in the PUBLISHED result's metadata so a target that is ever re-armed adopts instead
  of re-posting.
  - **🔴 The checkpoint comes from the TARGET only** (`tiktokInheritedMetadata`): post metadata is
    client-writable at create, and a forged `tiktokPublish` there made the provider adopt an unrelated
    publish. post.create also strips `tiktokPublish`/`channelUsername`/`videoDurationSec`.
  - **"It didn't publish" KEEPS the checkpoint, marked `clearedAt`** (an atomic `jsonb_set`, only while the
    row is still parked). Retry still resumes it — PROCESSING waits, COMPLETE adopts — and only a definite
    "TikTok can't report on this publish_id" answer then posts afresh. Deleting it (the first version)
    made Retry post a second copy of a video still processing or private.
  - `post.update` channel replacement carries a KEPT target's metadata + ambiguity (it used to drop them —
    for every platform) and is **refused while any target is PUBLISHING or PUBLISHED**: it recreates every
    target as SCHEDULED, which re-posted a published one in the seconds after Retry.
- **Poll budget 3 min per attempt** — under the worker's 270 s graceful shutdown, so a deploy never kills a
  poll (the reaper would park it "Needs check", and checking TikTok from India needs a VPN). Longer
  processing ends in a **`TikTokStillProcessingError`** (duck-typed): the worker sets the target
  SCHEDULED with `TIKTOK_PROCESSING_WAIT_MESSAGE` (a watchdog keep-alive marker) and queues a delayed
  re-check of the SAME publish_id — no BullMQ attempt is spent. Past `TIKTOK_PROCESSING_CEILING_MS` (3 h)
  it is parked for a human as "may still go live" — never FAILED (three attempts used to run out and mark
  a video FAILED that then went live). A PUBLIC post waits up to 90 s after PUBLISH_COMPLETE for its post
  id; a FILE_UPLOAD still PROCESSING_UPLOAD past the upload_url's hour is dropped and posted afresh.
- **PULL_FROM_URL first** (TikTok: never FILE_UPLOAD for files already on your server); the domain
  signature file is `apps/web/public/tiktok4XVx…txt`. `url_ownership_unverified` (pre-write) falls back to a
  streamed FILE_UPLOAD (`planTikTokChunks`: 10 MiB chunks, ranged reads, never the whole file in memory).
- **Ids:** post ids are 19-digit integers sent as JSON numbers — `JSON.parse` rounds them; read them from
  the raw body (`extractPublicPostIds`). URL `tiktok.com/@<creator_username>/video/<id>`, else the profile.
  The @handle comes from creator_info (user/info `display_name` is not a handle).
- **Tokens:** access 24 h, refresh 365 days from first issue (stored as `metadata.refreshExpiresAt`;
  refreshing does not extend it). The publish worker now refreshes through
  [channel-token-refresh.ts](apps/worker/src/lib/channel-token-refresh.ts) — re-read the row, reuse a token
  another refresher produced, else refresh with the FRESH refresh token under an optimistic lock on
  `tokenExpiresAt` — because the job-start copy of a ROTATED refresh token may already be spent
  (`invalid_grant` ⇒ a false "reconnect"); a FAILED refresh re-reads the row and reuses a newer token
  another refresher wrote; writes require `disconnectedAt: null`. The 30-min cron uses the same helper
  (it used to write unconditionally). After a SUCCESSFUL refresh the re-publish's own error is kept (a
  terminal refusal stays terminal). The refresh cron adds with `removeOnFail: true`: a failed job
  with the fixed `refresh-<id>` jobId used to block every later refresh. Connect sends
  `disable_auto_auth=1` and refuses a consent where "post content" (`video.publish`) was unticked.
- **Create-time limits:** a TikTok target needs exactly one video; media-constraints refuses what no
  rendition can fix (>10 min, <23 fps, <360 px a side), falling back to the Media duration/width/height
  columns when a failed optimization dropped the probe. TikTok's "4 GB" is read as 4,000,000,000 bytes;
  an original above it waits for the rendition (`planOptimizeGate`). Durations allow 0.5 s and print m:ss
  rounded up. A connect whose creator_info is refused stores NO @handle (never the display name);
  avatar-cache refreshes TikTok avatars through getProfile (the URL lives 2 h).
- **Scopes stay `user.info.basic, video.publish, video.upload`** — changing them forces every account to
  reconnect (VPN). No analytics yet (`video.list` not requested); no webhooks; no photo posts.
- **Social listening / brand sync called TikTok's RESEARCH API with the posting keys** (unapproved and
  malformed) every 30 min — now gated by `TIKTOK_RESEARCH_ENABLED === "true"` (default off).
- **Audit-risk notes (TikTok's "intended use"):** they reject "a utility tool to help upload contents to the
  account(s) you or your team manages" and "copies arbitrary contents from other platforms" (Repurpose).
  No watermark may ever be added on the TikTok path.
- Tests: `packages/social/src/__tests__/tiktok-*.test.ts`, `apps/worker/src/__tests__/tiktok-*.test.ts`,
  `channel-token-refresh.test.ts`, `packages/api/src/__tests__/tiktok-*.test.ts`, `apps/web/lib/tiktok-*.test.ts`.

### Facebook / Instagram (Meta) specifics — read before debugging FB/IG

- **One Meta app for both:** "Post Automation 2", App ID `298449321694397` (Business type, Live, business-verified + Tech-Provider verified). Env vars: `FACEBOOK_CLIENT_ID`/`FACEBOOK_CLIENT_SECRET` and `INSTAGRAM_CLIENT_ID`/`INSTAGRAM_CLIENT_SECRET` (same App ID + secret for both). Redirect URIs (Facebook Login for Business → Settings, Strict Mode + Enforce HTTPS ON, lowercase, `.co.in` only): `https://postautomation.co.in/api/oauth/callback/facebook` and `.../instagram`.
- **App settings → Advanced → "Native or desktop app?" MUST be OFF.** If ON, the server-side `client_secret` token exchange fails with `OAuthException code:1 "the app is configured as a desktop app"`. (Fixed 2026-06-02.)
- **IG is posted via FB Pages:** the app resolves Instagram through `me/accounts → instagram_business_account`. A connecting user's IG must be a **Professional/Business account linked to a Facebook Page they admin**, else connect returns `?error=ig_no_business_account` and there's nothing to publish to. The count of IG accounts a user sees on connect = the subset of their admined Pages that have a linked IG Business account — NOT "their IG accounts".
- **⚠️ App Review SUBMISSION 1 (2026-06-03) REJECTED → resubmission prepared 2026-06-22 (BLOCKED by Data Access Renewal, see below).** `instagram_manage_comments` → **"Disallowed Use Case" (Dev Policy 1.6)** — Meta correctly determined the perm isn't needed: `getPostAnalytics` ([instagram.provider.ts](packages/social/src/providers/instagram.provider.ts)) only reads the `comments_count` integer (which rides on `instagram_basic`), never reads/creates/hides/deletes comment threads. **Dropped from `getDefaultScopes` INSTAGRAM 2026-06-17, PR #89 `08a9544`, CONFIRMED LIVE on prod 2026-06-22** (verified inside the running web container: `.next/server`=0 occurrences; the sole `getDefaultScopes` array at `channel.router.ts:446` = the 6 scopes; raw-grep hits were all `.next/cache` build-scratch + 1 comment) (do NOT re-add without building real comment moderation). The other 6 (`instagram_content_publish, instagram_basic, pages_read_engagement, pages_manage_posts, business_management, pages_show_list`) → **"Screencast Not Aligned with Use Case Details"** — use cases fine, but the screencast (`ApprovalForMeta.mov`) showed the Facebook **returning-user** dialog ("Continue as … / previous settings") instead of the **first-time permission-grant consent screen with the scope checklist**, the IG grant was a blank flash, and there was no audio/captions. **FIXED 2026-06-22:** re-recorded via Loom, frame-by-frame VERIFIED satisfactory — both FB (≈1:24) and IG (≈4:30) now show Meta's **"Review Post Automation 2's access request"** screen listing all 6 scopes with cursor on Save (presenter clicked "Edit settings" to force the full grant wizard past the returning-user dialog), plus live FB+IG posts and Analytics, with audio narration. Final submission file `MetaNewSubmission_final.mp4` (in `~/Downloads`) = the Loom video with 130s of publish-wait dead-air trimmed + English captions burned in (this Homebrew ffmpeg lacks libass → captions rendered as PIL PNG `overlay` per cue; scripts in session scratchpad). Resubmission form filled (6 perms, video, non-contradictory reviewer notes declaring "standard web app using Facebook Login for Business, browser OAuth, NOT server-to-server"). See memory `project-meta-app-review-rejection-2026-06-17`.
- **⚠️ Data Access Renewal GATES App Review submission (2026-06-22).** Meta now requires the periodic **Data Access Renewal** (re-affirming data-handling for already-approved scopes `public_profile`+`email`; due Aug 19 2026) to be **cleared before a new App Review request can be submitted** — "Submit for review" is greyed out with "Complete data access renewal requirements to submit for App Review" until then. The renewal is its **own separate submission** (~10-day processing); clearing it only **unlocks** the App Review button — you must then go to App Review → Requests → Submit for review and submit the 6 perms. The **same `MetaNewSubmission_final.mp4`** serves both (renewal doc field is optional; renewal is judged mostly on the data-handling answers — processors=No, controller=Digital Sukoon Private Limited/India, nat-sec=No, policies=None — plus the live privacy policy `https://postautomation.co.in/privacy`). Do NOT change app config (scopes/redirect URIs) during the wait (invalidates tokens / resets review). Rotate test creds `tabish@dashmani.com / <test password>` after approval.
- **Permissions need App Review Advanced Access for the public.** Of the requested scopes only `public_profile` (+ `email`, auto-granted) work for non-app-role users. `pages_show_list, pages_read_engagement, pages_manage_posts, instagram_basic, instagram_content_publish, business_management` all require **Advanced Access via App Review**. Until approved, ordinary users get Meta's "This app needs at least one supported permission" screen; only app roles (admin/dev/tester) can connect. Scopes in `channel.router.ts getDefaultScopes` (`email` dropped 2026-06-02, `instagram_manage_comments` dropped 2026-06-17 after rejection — both slim the review).
- **App Review "test API call" gate:** the dashboard won't activate a permission's "Request Advanced Access" button until the app has made one successful Graph call exercising THAT permission (≤24h propagation). Map: `me/accounts`=pages_show_list/business_management [connect]; `{page}/feed`+`/photos`+`/videos`=pages_manage_posts [publish]; `{post}?fields=reactions.summary,comments.summary`=pages_read_engagement [Analytics sync, runs in WORKER]; IG profile read=instagram_basic; `{ig}/media`+`/media_publish`=instagram_content_publish [publishes a LIVE post — IG has no draft mode]. All 6 exercised 2026-06-03 via test account (`{media}/comments`=instagram_manage_comments was also exercised then, but that perm is now dropped — see above).
- **Token invalidation after scope/config change:** changing the Meta app's scopes/config invalidates ALL existing stored FB/IG tokens (`"session has been invalidated..."`), same class as the YouTube `invalid_grant` quirk above. After winning Advanced Access, existing connected accounts must **reconnect** (fresh OAuth) — Advanced Access does not revive dead tokens. A freshly-connected channel has a working token end-to-end (proves the code is fine).
- **Compliance URLs (App settings → Basic):** Privacy `https://postautomation.co.in/privacy`, Terms `/terms`, Data Deletion Instructions `/data-deletion` (page at [apps/web/app/data-deletion/page.tsx](apps/web/app/data-deletion/page.tsx)). All must be live (200) before App Review.
- **✅ APP REVIEW APPROVED + APP IS LIVE (verified 2026-07-17).** The Data Access Renewal gate cleared; App Review shows "Submission approved". All 6 Advanced-Access perms (`pages_manage_posts, pages_show_list, instagram_content_publish, business_management, pages_read_engagement, instagram_basic`) = **Approved**; `public_profile`+`email` = **Renewed**. Verified WITHOUT trusting the dashboard alone: (a) approved set is an EXACT match for `getDefaultScopes` FACEBOOK(4)+INSTAGRAM(6) — zero unapproved scopes in the request array; (b) app is **Live** — probing FB `/dialog/oauth?client_id=298449321694397` 302s to `login.php` (routes anonymous users into consent), vs an invalid-app-id control that 200s with no login (Dev-mode/refused behavior); (c) prod `docker exec` env has FACEBOOK/INSTAGRAM `_CLIENT_ID`=…4397 + secrets set, `APP_URL=NEXTAUTH_URL=https://postautomation.co.in`. **Anyone can now connect+post** subject to Meta's own platform prerequisites (below). Full evidence: memory `project-meta-app-review-approved-2026-07-17`. Definitive final proof still recommended: one live post from a truly external account that HAS a Page.
- **⏳ INSIGHTS APP REVIEW SUBMITTED — IN PROGRESS (2026-07-24), awaiting Meta decision.** A SECOND App Review submission requesting the **3 analytics-read permissions** external users still lack: **`pages_read_user_content`** (FB comment counts + fields-reactions), **`read_insights`** (FB `post_clicks`/`post_video_views` VALUES), **`instagram_manage_insights`** (IG reach/views/saved). Prereqs done first: the IG v18 metric-set bug + FB impressions/reach "—" fixes shipped (PR #148, `3a06791`) so `getPostAnalytics` sends VALID calls; the test-call gate was satisfied (published FB+IG posts as admin `tabish@dashmani.com` + Sync Now → all 3 Graph calls fired, verified in prod snapshots) which un-greyed the "Request advanced access" buttons. Submission contents: per-permission usage descriptions (truthful to code — **`read_insights` describes ONLY `post_clicks`/`post_video_views`, NOT impressions/reach** since Meta deleted those; `pages_read_user_content` explicitly says "counts only, NO comment moderation" to preempt the `instagram_manage_comments`-style rejection), Data-handling answers unchanged from the approved renewal (processor "DS"=Digital Sukoon, controller Digital Sukoon Private Limited/India, nat-sec=No, policies=None), reviewer instructions (test creds `tabish@dashmani.com / <test password>`, and a **"click Sync Now" step** so the reviewer populates the dashboard). Screencast: **`MetaSubmissionTwo_captioned.mp4`** (`~/Downloads`, 18MB, burned-in captions via libass) — shows BOTH new grant screens ("Access insights for the Instagram account" + "Read user content on your Page"/"Access your Page and App insights") + publish + Insights. **KNOWN weak point (accepted risk):** the demo posts show near-0 metrics because insights only cover posts published THROUGH the app (never account-wide/pre-existing — a real data-minimization point, stated in the notes) and fresh posts start at 0; the reach-104/106 IG posts on the account are NOT app-published so are unreachable by the dashboard by design. **Do NOT during the wait:** change scopes/redirect URIs (resets review/invalidates tokens), click "Back to testing"/"Make internal", re-add `instagram_manage_comments` or any `post_impressions*`. **After approval:** existing FB/IG users reconnect once; verify prod SQL (`comments_gt0`/`reach_gt0` > 0 on engaged posts); rotate `<test password>`. The 8 already-approved scopes are UNAFFECTED by this new request (a new submission never revokes them). Full context: memory `project-insights-app-review-in-progress-2026-07-24`.
- **⚠️ NEW-USER CONNECT FAILS WITHOUT A PAGE / IG-BUSINESS (verified 2026-07-17 via `ConnectionIssue.mp4`) — this is a Meta PREREQUISITE, not an approval failure.** The video shows a fresh external user (with the returning-user "Continue as…" dialog) whose FB connect → toast `fb_no_pages` ("No Facebook Page found…") and IG connect → generic `oauth_failed` ("Sign-in to the platform failed"). Root causes:
  - **FB (correct behavior, user prerequisite; UX improved 2026-07-17):** `FacebookProvider.getPages` ([facebook.provider.ts](packages/social/src/providers/facebook.provider.ts) ~248) returns `[]` (does NOT throw) when `me/accounts` is empty → callback ([route.ts:193-202](apps/web/app/api/oauth/callback/%5Bprovider%5D/route.ts#L193)) cleanly redirects `?error=fb_no_pages`. The user must **admin a Facebook Page** AND (in Facebook Login for Business) actually **tick that Page in the "Edit settings" grant step** — the returning-user "Continue with previous settings" path can carry a stale/empty Page selection, so a user who taps "Continue" (not "Edit settings") may grant zero Pages even if they own one. `me/accounts` returns only Pages the user selected during consent. **FIX (2026-07-17, branch `fix/connect-flow-and-bulk-delete-2026-07-17`):** `getOAuthUrl` now sends **`auth_type=rerequest`** ([facebook.provider.ts:143-158](packages/social/src/providers/facebook.provider.ts#L143)) to force Facebook to RE-PRESENT the permission + Page-selection wizard instead of the silent "Continue as…/previous settings" shortcut; and the `fb_no_pages`/`ig_no_business_account` toasts now explicitly tell the user to click "Edit settings" and tick a Page. Regression test asserts `auth_type=rerequest` in [oauth-flow.test.ts](packages/social/src/__tests__/oauth-flow.test.ts). Do NOT remove `auth_type=rerequest`.
  - **🐛→✅ IG (a REAL CODE BUG on top of the prerequisite — misleading error; FIXED on branch `fix/connect-flow-and-bulk-delete-2026-07-17`):** the callback called `provider.getProfile(tokens)` at [route.ts:187](apps/web/app/api/oauth/callback/%5Bprovider%5D/route.ts#L187) for EVERY platform BEFORE the IG-specific branch. For IG, `getProfile` → `getInstagramBusinessAccountId` ([instagram.provider.ts:333-360](packages/social/src/providers/instagram.provider.ts#L333)) **THROWS** `"No Instagram Business Account found…"` (line 357) when the user has no linked IG-Business → hits the OUTER catch → generic `oauth_failed`, so the clean `getAllInstagramAccounts`→`[]`→`ig_no_business_account` guard ([route.ts:258-266](apps/web/app/api/oauth/callback/%5Bprovider%5D/route.ts#L258)) was **DEAD CODE for personal-IG users**. **FIX (2026-07-17):** (A) `getProfile` is now SKIPPED for `INSTAGRAM` (`const profile = platform === "INSTAGRAM" ? {id:"",name:""} : await provider.getProfile(tokens)`) — the IG branch never reads `profile` (builds channels from `getAllInstagramAccounts`), so the clean `ig_no_business_account` message now surfaces (also drops a duplicate `me/accounts` round-trip); (B) defense-in-depth: the outer catch remaps `/No Instagram Business Account|Instagram Professional account/i` → `ig_no_business_account`. FB is unaffected (its `getProfile` succeeds for a page-less user, so it doesn't pre-empt `fb_no_pages`). ⚠️ Do NOT re-add an unconditional `getProfile` before the IG branch. Tests: [instagram-connect-errors.test.ts](packages/social/src/__tests__/instagram-connect-errors.test.ts) (getProfile throws the matchable msg; getAllInstagramAccounts returns []). Prerequisite unchanged (user needs a Professional/Business IG linked to an admin'd Page) — the bug was only the label.
- **🐛→✅ CHANNEL BULK-DELETE >100 (verified + FIXED 2026-07-17, same branch) — was "Array must contain at most 100 element(s)".** `channel.bulkDisconnect` input is `z.array(z.string()).min(1).max(100)` ([channel.router.ts:392](packages/api/src/routers/channel.router.ts#L392)); the UI used to send the FULL selection uncapped `mutate({channelIds:[...selectedIds]})`. **FIX:** [channels/page.tsx](apps/web/app/dashboard/channels/page.tsx) now chunks client-side into ≤100-id batches via `runBulkDelete()` (`mutateAsync` in a loop over `BULK_DELETE_BATCH=100`, sums `deleted`, surfaces partial-progress on error), driven by a new `isBulkDeleting` state (spans the whole loop, unlike per-call `.isPending`). Server `.max(100)` kept as a guardrail. Do NOT revert to `.mutate({channelIds:[...selectedIds]})`. This account accrued 110+ channels (autopilot/test: filmiimemes, creatorspaparazzi, priyanshu123321123).

## 🔀 TWO Meta apps — per-org selection (2026-09-11, branch `feat/meta-multi-app`)

A Meta access token is **bound to the app that minted it**, so the moment a second Meta app
exists every `process.env.FACEBOOK_CLIENT_SECRET` read becomes a coin flip. Resolution now
happens in exactly ONE place: [meta-app-registry.ts](packages/social/src/utils/meta-app-registry.ts).

| | |
|---|---|
| **App A** (live, 9 perms approved) | `298449321694397` — `FACEBOOK_*` / `INSTAGRAM_*` env pairs |
| **App B** (awaiting App Review) | `259982148841906` — `META_APP_2_ID` / `META_APP_2_SECRET` |

- **`Channel.metaAppId String?`** records which app minted that row's token. **NULL = the legacy
  app**, so all ~1,338 pre-existing rows are byte-identical and there is **no backfill**.
- **`Organization.metaAppId String?`** selects which app an org's **NEW** connects use. Set it
  with `admin.orgs.setMetaApp` (**`superAdminProcedure`** — deliberately NOT `adminOrgProcedure`,
  because `requireAppAdmin` early-returns under `RBAC_DISABLED=true`, and impersonation clears
  `isSuperAdmin` but **not** `appRole`).
- **⛔ There is deliberately NO global `META_APP_DEFAULT_ID`.** `getDefaultScopes` is keyed on
  PLATFORM, not app, and app B holds **zero** approved scopes — a global flip would make every
  org's users complete OAuth and then silently fail to publish. Per-org keeps the blast radius to
  one workspace you chose. **This is also what makes App Review possible at all**: you pin only
  the reviewer's workspace to app B, its test-call gate fills, and the other 1,338 channels never
  notice.

### Invariants — each of these was a real defect caught before merge

- **🔴 App A is TWO credential pairs, not one.** `FACEBOOK_CLIENT_ID/SECRET` and
  `INSTAGRAM_CLIENT_ID/SECRET` are four distinct env keys; they hold the same value today but
  every consumer reads its OWN platform's pair. `resolveMetaCredentials` therefore takes a
  **platform**. Collapsing them into one "app A" entry silently repoints Instagram the day they
  diverge.
- **🔴 The signed OAuth state carries `metaAppId`** ([oauth-helper.ts](packages/social/src/utils/oauth-helper.ts)).
  Authorize and callback are separate requests up to the 10-minute TTL apart; re-deriving the app
  in the callback exchanges the code against the wrong app whenever anything changed in between —
  and Meta **burns the single-use code**. Absent ⇒ legacy app (states signed by the previous build
  are still in flight for 10 minutes after a deploy).
- **🔴 `metaAppId` is written in BOTH the `create` AND `update` branch of every Meta upsert.** The
  upsert key is `(organizationId, platform, platformId)`, so reconnecting under a different app
  UPDATES the row. Stamping only on `create` leaves a row claiming app A while holding an app-B
  token — **strictly worse than not having the column**. Writing app A back needs an explicit
  `null`; Prisma omits `undefined` keys from an UPDATE.
- **🔴 `markChannelsMissingFromGrant` is app-scoped** via `metaAppChannelScope`
  ([meta-app-scope.ts](packages/api/src/lib/meta-app-scope.ts)). An app-B consent can never include
  an app-A Page, so without the scope every app-A channel gets stamped "reconnect me" — the
  perpetual-banner incident of 2026-08-12 at ~1,338-channel scale. The filter must be in the
  **QUERY**: `take: 300` runs before any post-hoc filtering and would let the other app's rows
  consume the cap.
- **🔴 The scope is an explicit `OR`, never `{ metaAppId: { in: [id, null] } }`.** In SQL
  `x IN (NULL,'a')` never matches a NULL row, so an `in` silently excludes every legacy channel.
  `metaAppChannelScope` **throws** on an empty/undefined appId, because Prisma reads
  `where: { metaAppId: undefined }` as NO FILTER — widening instead of narrowing, and tsc cannot
  catch it.
- **Fail CLOSED on `""`.** `docker-compose.prod.yml` uses an explicit `environment:` allowlist, so
  a key in `.env.prod` but missing from compose arrives as an empty string. An app registers ONLY
  when BOTH halves are non-empty — `crypto.createHmac("sha256","")` yields a valid,
  attacker-computable digest, so an empty secret reaching the webhook verifier is an **auth
  bypass**, not a disabled feature. `META_APP_2_*`/`META_APP_3_*` are plumbed for **web AND worker**.
- **Never fall back to another app.** An unknown/unconfigured app resolves to `null` and surfaces
  as `platform_not_configured`; publishing with the wrong app's secret is worse than a clean error.
  The resolver **never throws** (it runs inside the publish worker's retry path).
- Registry lookups use an **array `find`**, never `id in obj` (`in` matches `__proto__`).

### Two pre-existing bugs fixed in the same change

1. **🔴 `.env.prod` was NOT gitignored.** `.gitignore` covered `.env`/`.env.production` but the
   REAL production secrets file is `.env.prod` (the symlink target). One `git add -A` on the box
   would have committed every secret. Verified nothing was ever committed.
2. **🔴 Any anonymous caller could 500 both webhook routes.** The old guard compared
   `signature.length` (a **JS string**, UTF-16 code units) then called `timingSafeEqual` (which
   compares **bytes**) — a 71-char header carrying one 2-byte UTF-8 character passed the guard at
   72 bytes and threw `ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH` out of the route, on an endpoint nginx
   deliberately exempts from rate limiting. Now structural: a strict
   `/^sha256=([a-f0-9]{64})$/` decoded to a fixed 32-byte buffer, so the throw is unreachable by
   construction. Verifier is shared — [meta-webhook-signature.ts](packages/social/src/utils/meta-webhook-signature.ts) —
   tries every configured app's secret without short-circuiting, and **returns which app matched**
   so `enqueueFacebookFeedAnalytics` can scope the lookup (app B's secret must not authenticate
   events about app A's Pages). Bodies are capped at 1MB before hashing.

Tests: [meta-app-registry.test.ts](packages/social/src/__tests__/meta-app-registry.test.ts) (37),
[meta-app-scope.test.ts](packages/api/src/__tests__/meta-app-scope.test.ts) (15),
[oauth-state-meta-app.test.ts](packages/social/src/__tests__/oauth-state-meta-app.test.ts) (6).

## NewsGrid Bot — HIDDEN FROM UI 2026-06-23 (code intact, not deleted)

NewsGrid Bot is a manual, on-demand multi-channel news-card publisher: type a headline (+ optional celeb/event/location), pick channels, and it fans out one AI-generated branded card **per channel** (per-channel logo/template/tone via `updateChannelProfile`/`assignLogoToChannel`), with per-channel approve + schedule, then `bulkPublish`. Backend: [packages/api/src/routers/newsgrid.router.ts](packages/api/src/routers/newsgrid.router.ts) (`generate`, `bulkPublish`, `prefillFromHeadline`, `updateChannelProfile`, `getLogos`/`assignLogoToChannel`/`deleteLogo`, `channelsWithProfiles`). UI pages: [apps/web/app/dashboard/newsgrid/page.tsx](apps/web/app/dashboard/newsgrid/page.tsx) + `/logos`. Renders via the legacy `generateStaticNewsCreativeImage` + the 8 news templates (`cinematic`/`breaking_news`/`paparazzi_stamp`/…) in [news-image-generator.ts](packages/ai/src/tools/news-image-generator.ts).

- **⚠️ HIDDEN FROM THE UI as redundant with Repurpose (user decision 2026-06-23).** For the single-card case it does what Repurpose's `static` format already does on the same Puppeteer + creative-template render stack, so it was confusing to keep as a peer nav item. The only thing it does that Repurpose does NOT is the **per-channel branded fan-out** (one headline → N differently-branded channels) and **no-URL headline-only** input — but the user opted to "do one thing" and removed it rather than reposition it.
- **What was changed (UI-only, fully reversible):** the sidebar nav entry ([apps/web/components/layout/sidebar.tsx](apps/web/components/layout/sidebar.tsx)) and the dashboard feature card ([apps/web/app/dashboard/page.tsx](apps/web/app/dashboard/page.tsx)) are **commented out** (with their `Newspaper` icon imports), dated `2026-06-23`. NOTHING ELSE was touched: the `/dashboard/newsgrid` + `/dashboard/newsgrid/logos` routes still compile and resolve (a bookmarked URL still works), `newsgrid.router.ts` is unchanged, the `activity-panel.tsx` `newsgrid.published` icon map stays (so historical NewsGrid posts still render in the activity feed).
- **To re-add later:** uncomment the three commented blocks (two icon imports + the sidebar entry + the dashboard card). No backend or route change needed. Search `NewsGrid Bot hidden from UI 2026-06-23`.

## AI Content — Repurpose / Content Studio (read before debugging image/video gen)

The repurpose flow ([packages/api/src/routers/repurpose.router.ts](packages/api/src/routers/repurpose.router.ts), UI [apps/web/components/content-agent/RepurposeTab.tsx](apps/web/components/content-agent/RepurposeTab.tsx)) turns a URL into captions + media (static / carousel / reel / ai_video). Fixed end-to-end in PR #44 (`b4b6772`, 2026-06-05); the creative renderer, brand templates, carousel/reel publish, and social-URL ingestion were overhauled again on `fix/audit-2026-06-06` (2026-06-09 — see the 4-style renderer + B1/B4/B5/B6 bullets below). Key invariants:

- **⚠️ KNOWN GAP — style-reference mimicry is COLOR/THEME ONLY, NOT LAYOUT (as of Round 9, 2026-06-15).** A style reference (`aestheticRefUrl`) can (a) PRE-SELECT which of the 4 hand-coded templates to use (`classifyStyleReference`→`suggestedStyle`) and (b) supply accent color + theme + logo. It CANNOT reproduce the reference's actual LAYOUT — the render is always one of the 4 fixed `buildStaticCreative` templates. So a ref the user pastes is "applied" for color/theme but the structure (centered vs bottom headline, filmstrip rows, footer) is the template's, not the ref's. The user has flagged this repeatedly ("you only change the colours, not the style"). Round 7 (PR #64) DID build true layout mimicry (`extract-card-layout.ts`→`cardLayoutToSpec`→`renderCard` block engine in [card-engine.ts](packages/ai/src/tools/card-engine.ts)) but Round 8 (PR #65) REVERSED it from the Repurpose path because the block engine ignored the user's picker. That block-engine code STILL EXISTS (used by NewsGrid/autopilot, exported from `@postautomation/ai`), just unwired from Repurpose. Gemini image-to-image (billing now ON) conditions the BACKGROUND, not the card chrome. **Do NOT write UI copy claiming "style mimicked" until the rendered LAYOUT actually matches the ref.** Resolving this (mimic-layout vs user-picks-style tension) is the open Round-10 design. Full context: memory `project-repurpose-style-mimicry-gap`. **Copy brought into compliance 2026-06-29 (PR #104):** the "Recreate this reference's layout" toggle helper in [RepurposeTab.tsx](apps/web/components/content-agent/RepurposeTab.tsx) no longer promises layout/alignment/logo-position unconditionally — it now states it's a best-effort AI image-to-image that FALLS BACK to colors & theme when it can't recreate (e.g. Gemini refusing celebrity images), matching the honest per-rung result chip. The default (mimicry-OFF) helper was already accurate (theme/accent/logo + closest style) and is unchanged.

- **Image generation: Gemini (Nano Banana) primary → OpenAI fallback.** `generateImageSafe` ([packages/ai/src/utils/safe-image-generator.ts](packages/ai/src/utils/safe-image-generator.ts)) tries Gemini, then falls back to OpenAI via [dalle.provider.ts](packages/ai/src/providers/dalle.provider.ts). **The OpenAI account has NO `dall-e-*` access — only `gpt-image-*`.** The provider MUST use `model: "gpt-image-1"` and MUST NOT send `response_format` (gpt-image-1 returns b64 by default and 400s on that param). Sizes: `1024x1024|1024x1536|1536x1024|auto`; quality `low|medium|high|auto`. Legacy `1024x1792`/`1792x1024`/`standard`/`hd` from older callers are normalized internally — do NOT re-introduce `dall-e-3`.
- **Text generation defaults to OpenAI** (mutation + UI), with auto-fallback to OpenAI (`repurposeContentResilient`/`generateContentResilient`) when a chosen provider throws. Reason: the Google-family providers (`gemini`/`gemma4`) share the billing-held Cloud project below, so defaulting to them killed captions before any media.
- **Static posts + carousel covers now use a 4-style creative renderer** (`fix/audit-2026-06-06`, 2026-06-09). New module [packages/ai/src/tools/creative-templates.ts](packages/ai/src/tools/creative-templates.ts): pure `opts → HTML` builders behind `buildStaticCreative(opts)`, one per **`CreativeStyle`** — `premium_editorial` (default; full photo + gradient scrim + italic brand label + big headline), `hook_bars` (viral desi-news 2-bar: punchy hook line with `**word**` brand-color highlight markup + factual headline + optional circular inset), `tweet_card` (tweet-screenshot: logo + verified tick + @handle + text + image pair), `bold_typographic` (huge headline on brand bg + accent band). Rendered to PNG by `generateStyledCreativeImage` ([news-image-generator.ts](packages/ai/src/tools/news-image-generator.ts)) — `waitUntil:"load"` (NOT `networkidle0`), screenshot-on-timeout fallback, 1080×1350. The repurpose router static + carousel-cover BOTH route through `buildHeadlineCreative` → the chosen style (so the cover inherits the look). UI picks the style + logo position in [RepurposeTab.tsx](apps/web/components/content-agent/RepurposeTab.tsx). The legacy `generateStaticNewsCreativeImage` is still used by NewsGrid/autopilot (unchanged).
  - **SECURITY — every brandColor/image-URL interpolation is sanitized.** `safeColor` (strict `^#[0-9a-fA-F]{3,8}$` → else DEFAULT_ACCENT) + `safeImageUrl` (https/data-image allowlist, rejects `"'()<>\\`/whitespace) gate ALL `brandColor`/`bgImageUrl`/`secondaryImageUrl`/`logoUrl` interpolations; text fields go through `escapeHtml`/`renderHighlightMarkup` (escape-then-markup). Do NOT interpolate any of these raw. Tests: [creative-templates.test.ts](packages/ai/src/__tests__/creative-templates.test.ts) asserts `</style><script>`, CSS `url()` breakout, and attribute breakout are all dropped.
- **Brand reference images + reusable templates** (B4, 2026-06-09). UI: logo uploader (`category:"logo"`) + corner-position picker + "Save as template" + a template dropdown. Backend: `CreativeTemplate` Prisma model (org-scoped; back-relations on Organization/Media/User) + `creativeTemplate` tRPC router (`list/create/update/delete`, `assertLogoMediaOwned` IDOR guard). The logo is (a) baked deterministically into the template corner + (b) passed as `referenceImages` to `generateImageSafe` so **Gemini (Nano Banana)** styles the AI background to the brand. **Reference conditioning is Gemini-only** — the OpenAI fallback has NO image-input path (do NOT add `images/edits`; `gpt-image-1` only supports it on `dall-e-2`, which this account lacks). When Gemini is on its billing hold, the AI background just isn't brand-conditioned, but logo+brand-color still bake via the template, so a branded creative always renders. **No-reference path** (no logo) renders cleanly logo-less with the default accent — generation never blocks on a missing reference.
- **Carousel/reel publish fix** (B1, 2026-06-09). The carousel branch now creates a `Media` DB row per slide (not just an S3 url) and returns an ordered `carouselMediaIds: string[]`; the UI's "Create Drafts" prefers `carouselMediaIds` over `mediaMap` so ALL slides attach to the post. The reel (slideshow) branch creates a `Media` row for the stitched MP4 and resets `carouselMediaIds` to `[videoMedia.id]` so publish attaches the VIDEO, not the slide images. Root cause of the old failure: slides had no Media rows → `post.create` got zero `mediaIds`.
- **Social-post URL ingestion** (B6, 2026-06-09). `decodeEntities` ([url-extractor.ts](packages/ai/src/utils/url-extractor.ts), named+decimal+hex+emoji, normalizes curly quotes→ASCII) is applied inside `getMeta`/`getTitle`/`stripHtml` at the extraction boundary — fixes the `&quot;`/`&#x1f37f;` garbled headlines from IG/FB post links. For `extracted.type === "social"` the router ALWAYS synthesizes a clean headline from the caption via `generateContentResilient` (not just for generic titles); `capHeadline` (~12 words / 80 chars) caps every format's headline so the template font-size logic stays readable. `capHeadline` caps every format's headline to **≤16 words / ≤90 chars** (sentence-aware — prefers cutting at the last sentence boundary, else appends "…", never mid-word; font ladder in creative-templates.ts renders 13–16 words at 46px so 16/90 is the real layout ceiling). All headline prompts ask for "one complete headline, max 14 words". `capBody` (word-aware, appends "…") replaces the raw `.slice(0,120)` / `.slice(0,100)` cuts on carousel slide/cover body text. `capHookLine` (≤7 words, hook_bars) is unchanged. `decodeEntities` is internal to url-extractor — NOT exported from `@postautomation/ai` root.
- **Video format menu** (B5): Veo3 is kept VISIBLE but disabled ("Temporarily unavailable" — billing hold); `reel` relabeled "Slideshow Reel", `seedance_video` relabeled "AI Video".
- **AI-video (Veo3 / Seedance) plan gate** uses `requirePlan(orgId, "PROFESSIONAL", "AI video generation", ctx.isSuperAdmin)` — superadmins bypass. Do NOT revert to a hand-rolled `org.plan === "FREE"||"STARTER"` check (it ignored superadmin).
- **Seedance 2.0 video (fal.ai)** — the WORKING AI-video path (`FAL_KEY` set, billing fine), unlike Veo3. [seedance.provider.ts](packages/ai/src/providers/seedance.provider.ts). Two gotchas, both fixed (PR #45): (a) **model ID is `bytedance/seedance-2.0/text-to-video`** — the BARE `bytedance/...` namespace, NOT `fal-ai/bytedance/...` (older fal models like `fal-ai/wan/...` DO use the `fal-ai/` prefix; Seedance 2.0 does not). A wrong ID is accepted but instant-"COMPLETED" (0.027s, empty logs, 404 result) — it silently never generates. (b) **Poll the `status_url`/`response_url` that fal.ai returns in the submit response** — do NOT reconstruct the poll path from the model ID (the queue API uses the app-prefix `bytedance/seedance-2.0/requests/{id}`, and reconstructing the full path 405s every poll → "perpetual generating" timeout).
- **Error messages:** all AI failures route through `friendlyAIMessage` / `toFriendlyAIError` ([packages/api/src/lib/ai-errors.ts](packages/api/src/lib/ai-errors.ts)) — billing/permission/quota 403s become "temporarily unavailable", NEVER leak raw Google project IDs / `PERMISSION_DENIED` JSON. When all media fails the mutation returns `mediaFailed: true` (honest toast + UI failure card), not a false "success".
- **⚠️ Google Cloud billing hold (project `518560861182`):** native Gemini images + **Veo3 video** currently 403 with "Lightning dunning decision is deny … PERMISSION_DENIED" — a billing/dunning suspension, NOT a code bug. Static + carousel work via the OpenAI/gpt-image-1 fallback; **native Veo3 video stays dead until billing is resolved in Cloud Console** (project owned by admin@dashmani.com). No code change fixes the billing hold.

### Repurpose overhaul 2026-06-17 (PRs #81–#86 — all MERGED) — read before touching the renderer or carousel/postcard paths

A 4-phase overhaul shipped 2026-06-17 (audit → design spec [docs/superpowers/specs/2026-06-17-platform-issues-and-repurpose-overhaul-design.md](docs/superpowers/specs/2026-06-17-platform-issues-and-repurpose-overhaul-design.md), plan [docs/superpowers/plans/2026-06-17-platform-issues-and-repurpose-overhaul.md](docs/superpowers/plans/2026-06-17-platform-issues-and-repurpose-overhaul.md)). Every change is **additive** and guarded by a byte-identical render gate.

- **🔒 GOLDEN-RENDER GATE — keep green, never `-u` blindly.** [packages/ai/src/__tests__/repurpose-render-golden.test.ts](packages/ai/src/__tests__/repurpose-render-golden.test.ts) snapshots `buildStaticCreative` output for all 5 styles + cover/body/cta slide roles + with/without brandColor (17 snapshots). It is the enforcement of "don't regress existing renders": any change that alters a default-path render fails it. When adding a render feature, gate it behind an OPTIONAL opt that defaults to the existing behavior so the gate passes with **0 snapshots written** — that 0-written result IS the byte-identical proof. Only run `-u` for a deliberately-approved change, and confirm the existing snapshots are unchanged (additions-only).
- **REP-1 — Claude model id.** [anthropic.provider.ts](packages/ai/src/providers/anthropic.provider.ts) defaults to `claude-sonnet-4-6` (current, NO date suffix) + an `ANTHROPIC_MODEL` env override (mirrors `OPENAI_MODEL`). The old hardcoded `claude-sonnet-4-20250514` 404'd → captions broke when OpenAI was down. Valid ids have NO `-YYYYMMDD` suffix. The `[chosen→openai→anthropic]` fallback ([provider-chain.ts](packages/ai/src/utils/provider-chain.ts)) is correct; it surfaces the LAST provider's error.
- **⚠️ REP-1b — `getAnthropicModel` MUST pass `topP: 1`; do NOT remove it or "simplify" to `undefined`/`null`** ([anthropic.provider.ts](packages/ai/src/providers/anthropic.provider.ts), PR #105, LIVE on prod 2026-06-29). `@langchain/anthropic@0.3.34` defaults `topP` to a `-1` "unset" sentinel and ONLY strips it for model names containing `opus-4-1`/`sonnet-4-5`/`haiku-4-5`. The default `claude-sonnet-4-6` matches NONE → ctor else-branch `this.topP = fields?.topP ?? this.topP` = `undefined ?? -1` = **-1** → ships literal `top_p:-1` → Anthropic 400 `"top_p cannot be set to -1 for this model"` (request_id `req_011C…`, an ANTHROPIC envelope — NOT OpenAI). Latent until the fallback chain reaches the anthropic hop (i.e. OpenAI depleted), so it READS like a credits bug but is NOT — don't chase OpenAI credits for this error. `topP:1` is the ONLY working value (matches ChatOpenAI's own default; `undefined`/`null` both collapse back to `-1`). `getAnthropicModel` is the SOLE `ChatAnthropic` construction site, so this one line protects every text path (repurpose, chat/super-agent, autopilot workers, hashtag/schedule). Regression test asserts `topP !== -1` in [provider-chain.test.ts](packages/ai/src/__tests__/provider-chain.test.ts). **Same PR:** `repurpose.regenerateImage`'s hook-line rewrite (~`repurpose.router.ts:3260`) was hardcoded `provider:"openai"` no-fallback → now wraps `generateContent` in `withTextProviderFallback(undefined, …)` so regenerate escalates `[openai→anthropic]` like initial-generate instead of silently degrading to the stale hook. Both fixes are inert unless `ANTHROPIC_API_KEY` is set — confirmed present in prod web+worker containers, prod-key `top_p:1`→HTTP 200 (2026-06-29). See memory `project-anthropic-topp-sentinel-2026-06-29`.
- **REP-2 — per-slide carousel text.** The main mutation returns `carouselSlides: {index,role,title,body,mediaId}[]` (built INSIDE the upload loop, lock-step with `carouselMediaIds` so a failed slide can't misalign). `regenerateImage` takes optional `slideRole` + `slideBody` to re-render one body slide. UI ([RepurposeTab.tsx](apps/web/components/content-agent/RepurposeTab.tsx)) has a per-slide title/body editor + per-slide regenerate. **All slide↔card lookups use the COMPACTED display position (`carouselSlides[i]`), NOT `.find(s => s.index === i)`** (s.index is the original allSlides index; they diverge on a mid-carousel failure).
- **REP-3 — `postcard_grid` CreativeStyle (the Moviefied-style posts).** New 5th `CreativeStyle` + `buildPostcardGrid` in [creative-templates.ts](packages/ai/src/tools/creative-templates.ts): tweet header (logo+name+tick+@handle+caption) ABOVE a fixed-preset collage — `two_up` / `three_up` (1 big top + 2 below, via `grid-column:1 / span 2`) / `grid_2x2`. Gated by optional `gridImageUrls?: string[]` + `gridPreset?`. Every tile through `safeImageUrl`. Router resolves N tiles via the existing `resolveImageSlot` (slot keys `grid:N`, IDOR-covered by the existing `imageAssignments` guard) and returns ONE composited image (single `mediaMap`, `carouselMediaIds` stays `[]`). **Precedence is user→article→AI:** `resolveImageSlot`'s AI rung fires on `aiToggle` ALONE (ignores `aiPrompt`), and `aiImages` defaults TRUE, so the postcard branch gates `aiToggle` OFF per-tile when a user/article photo exists — otherwise a real photo would be replaced by AI. UI: a "Postcard" format option that maps to `format:"static" + creativeStyle:"postcard_grid" + gridPreset` (the UI-only `"postcard"` never reaches the backend, whose format enum has no `"postcard"`). tweet_card/postcard_grid render the logo INLINE (no `.logo` corner wrapper).
- **REP-4 — Canva-like free-drag positioning — ⚠️ REVERTED 2026-06-17 (commit `git revert d581f15 9eb88be`).** Free-drag shipped a BROKEN static-post UX and was reverted (livelihood-critical): (R1) the draggable logo CHIP drew a SECOND logo OVER the one already baked into the PNG (`creative-templates.ts` `logoHtml`) — two logos; (R2) the draggable hook CHIP rendered `results.hookLine` RAW, showing literal `**markup**` asterisks instead of the accent-highlighted text the PNG bakes. The revert removed `logoPosXY`/`hookPosXY`/`clampPct`/`logoCssBody`/`posDragRef` + the drag-overlay DOM and restored the plain pre-REP-4 `<img>` preview. **Do NOT re-add the free-drag overlay** without verifying the RENDERED IMAGE + the publish flow (not just byte-identical snapshots — the snapshots passed while the UI overlay was broken; the lesson: adversarial-verify the END-USER visual output and the full Create-Drafts→publish flow, not just code additivity). REP-2 (#84) + REP-3 (#85) are independent and remain intact.
- **R3 (pre-existing, fixed 2026-06-17) — empty headline pill in `hook_bars`.** `buildHookBars` ([creative-templates.ts](packages/ai/src/tools/creative-templates.ts)) emitted the headline `.bar` (a white pill, `background:#fff`+box-shadow) UNCONDITIONALLY even when `opts.headline` was empty/whitespace → a blank white box in the PNG. Now guarded like the sibling hook bar: `${opts.headline?.trim() ? \`<div class="bar">…\` : ""}` (mirrors the Round-19 empty-pill guard in `card-engine.ts` `renderCaptionStack`). Golden gate stays 17/17 (0 written — all fixtures use non-empty headlines).
- **R4 (pre-existing, LIVELIHOOD-CRITICAL, fixed 2026-06-17) — render-fail no longer produces a media-less draft.** In `repurposeFromUrl` ([repurpose.router.ts](packages/api/src/routers/repurpose.router.ts)) BOTH static-image catches (the single-bg static catch + the `postcard_grid` catch) used to SWALLOW a render/upload error (log + `progress("…","error",…)`, no rethrow) → `mediaUrls=[]` → soft `mediaFailed:true` (200) → UI hid the preview ("not in draft") AND let "Create Drafts" create a **media-less draft** → IG/FB publish failed with "requires an image; none attached". Both catches now **rethrow** (mirroring the captions catch: classified errors via `toFriendlyAIError`, unknown render/upload failures via an actionable `BAD_REQUEST` "try again or add your own photo") — a hard, sanitized error, never a silent media-less success. This is reachable ONLY for `format:"static"` (the `if/else if` on `input.format` isolates it — ai_video/seedance/carousel/reel have their own branches + early returns and legitimately return `mediaFailed:false`/`videoPending`, so they are UNAFFECTED). The AI-fails-but-render-SUCCEEDS path (article-photo fallback) still returns `mediaFailed:false`. **Frontend defense-in-depth:** `shouldBlockMediaLessPublish(mediaIds, format, selectedPlatforms)` ([apps/web/lib/repurpose-media-guard.ts](apps/web/lib/repurpose-media-guard.ts)) blocks the Create-Drafts call (actionable toast) when `mediaIds` is empty AND the format is an IMAGE format (NOT `ai_video`/`seedance_video`/`reel`) AND a selected channel targets a media-required platform (INSTAGRAM/FACEBOOK); channel-less drafts are allowed (savable, channels added later). Pure/testable helper. Tests: [repurpose-render-fail.test.ts](packages/api/src/__tests__/repurpose-render-fail.test.ts) (mutation throws, not soft-fails) + [repurpose-media-guard.test.ts](apps/web/lib/repurpose-media-guard.test.ts). **NOTE:** a draft that already failed under the OLD media-less behavior won't self-heal — delete + recreate it.

#### Non-Repurpose fixes shipped in the same 2026-06-17 batch (Phases 1–3)
- **AP-1 (autopilot review gate, HIGH):** [content-generate.worker.ts](apps/worker/src/workers/content-generate.worker.ts) auto-approval is now governed ONLY by the explicit `agent.accountGroup?.skipReviewGate === true`. The old `|| autopilotPost.sensitivity === "LOW"` clause auto-approved most posts (LOW is the classifier default) → unreviewed AI content could publish. Do NOT re-add the `|| sensitivity === "LOW"` bypass; `sensitivity` stays advisory metadata.
- **APPR-1:** `approval.submit` (long-built, zero callers) now has a "Submit for review" entry point on the post detail page ([apps/web/app/dashboard/posts/[id]/page.tsx](apps/web/app/dashboard/posts/%5Bid%5D/page.tsx)) — reviewer picker from `team.members` (org-scoped), passes USER ids (not membership ids).
- **NG-1:** NewsGrid no-photo fallback is now a self-contained inline CSS `linear-gradient` ([news-card-template.ts](packages/ai/src/tools/news-card-template.ts)) — the old `/newsgrid-bg/bg-N.svg` site-root-relative URL never resolved under Puppeteer `page.setContent` (about:blank base) → black card. The `.bg-photo` rule emits the gradient FIRST then `background-image` (real photo overrides the shorthand) — order is load-bearing.
- **AP-3:** autopilot Pipeline Logs read the real Prisma `PipelineRun` fields (`itemsDiscovered`/`postsGenerated`/`completedAt`, not `discovered`/`generated`/`finishedAt`).
- **SL-1:** Social Listening `syncMutation.onSuccess` now also invalidates `listQueries` (the mention badge `_count.mentions` lives there) so it updates without a refresh.
- **RSS-1:** `humanizeError` ([apps/web/lib/errors.ts](apps/web/lib/errors.ts)) reads the structured `err.data.zodError` and never leaks raw `[{...}]` Zod JSON into toasts. SHARED by 15+ callers — the `zodError &&` truthy check MUST precede the `typeof === "object"` check (typeof null === "object").
- **AP-4:** autopilot agent delete is gated behind `confirm()`. **NG-2:** "1 channel" pluralization.
- **Refuted (NOT bugs, do not "fix"):** RSS-2 (empty-form submit is correctly disabled), AP-2 (Agents page doesn't hang — `runNow` enqueues + returns), SL-2 (delete already invalidates `listQueries`).

## Super Agent (chat assistant) — read before touching chat.router or super-agent UI

The Super Agent ([apps/web/app/dashboard/super-agent/page.tsx](apps/web/app/dashboard/super-agent/page.tsx), [packages/api/src/routers/chat.router.ts](packages/api/src/routers/chat.router.ts), prompt in [packages/ai/src/prompts/chat-agent.prompt.ts](packages/ai/src/prompts/chat-agent.prompt.ts)) is a conversational agent that emits ` ```action ` blocks. The streaming route ([apps/web/app/api/chat/stream/route.ts](apps/web/app/api/chat/stream/route.ts)) only *parses* the action and forwards it in the `done` SSE event; the **client** decides execution. Invariants (audit fix 2026-06-06, PR for `fix/audit-2026-06-06`):

- **Every `executeAction` case is plan-gated + channel-ownership-validated. Do NOT remove these.** `create_agent` → `requirePlan(STARTER)`; `schedule_post`/`bulk_schedule`/`publish_now` → `enforcePlanLimit(postsPerMonth)`; `generate_news_image` → `enforcePlanLimit(aiImagesPerMonth)`. All pass `ctx.isSuperAdmin`. Before 2026-06-06 the agent had ZERO gating — a FREE user could create STARTER agents and exceed quotas via chat.
- **`assertChannelsOwned(prisma, orgId, channelIds)`** (exported from `chat.router.ts`) runs before any action that writes channel targets — closes a cross-org IDOR where AI-supplied `channelIds` were written without an org check. Mirrors the block in `post.router.ts:create`. Keep it on `create_agent`/`schedule_post`/`bulk_schedule`/`publish_now`.
- **`publish_now` is NOT auto-executed.** It renders an explicit "Publish now" button with an "immediate, cannot be undone" warning, like every other action. Do NOT re-add the `if (event.action?.type === "publish_now") executeAction(...)` auto-fire — it pushed live posts with no review.
- **Media attachments:** the chat input has a paperclip (uploads via `/api/upload`, which returns `{ id, url, fileName, fileType }`) and a Media Library picker (`MediaPickerDialog`, whose `onSelect` is `(url, fileName, mediaId?)` — NOT an object). Attachments are sent as `sendMessage({ attachmentMediaIds })` (the backend already persisted these). The welcome screen lists the user's connected channels (`trpc.channel.list`, fields `name`/`username`/`platform`) so it's obvious where posts can go.
- **Multimodal vision — the agent CAN see uploaded/picked images** (`fix/audit-2026-06-06`, 2026-06-09). Root cause of the old "please describe the image" bug was the **stream route** ([apps/web/app/api/chat/stream/route.ts](apps/web/app/api/chat/stream/route.ts)) never loading the `attachments` relation + hardcoding `hasAttachments:false` — the bytes never reached the model. Fixed: the route loads `attachments → media`, builds multimodal messages (`content: [{type:"text"}, {type:"image_url", image_url:{url}}]`) for the last user message with image attachments; `ChatMessage.content` is widened to `string | ChatMessageContentPart[]` in [chat-agent.chain.ts](packages/ai/src/chains/chat-agent.chain.ts); the LangChain branch passes array content to `HumanMessage` (OpenAI/Anthropic read `image_url`); the Gemini branch builds `Content[]` with `inlineData` (via `fetchImageAsBase64`), and `callGemini` now accepts `string | Content[]`. **`FALLBACK_PRIORITY` is vision-only (`["gemini","openai","anthropic"]`) when images are attached** — grok/deepseek/gemma4 have NO vision API; never put them in the vision fallback.
- **SSRF guard on the Gemini image fetch:** `fetchImageAsBase64` ([chat-agent.chain.ts](packages/ai/src/chains/chat-agent.chain.ts)) fails CLOSED — only fetches from configured S3 hosts (`S3_PUBLIC_URL`/`S3_ENDPOINT`/s3.amazonaws.com), blocks RFC1918/loopback/link-local/metadata + IPv6 unique-local/link-local/mapped, and uses `redirect:"manual"`. Tests: [image-fetch-ssrf.test.ts](packages/ai/src/__tests__/image-fetch-ssrf.test.ts).
- **Post-with-image:** post actions (`publish_now`/`schedule_post`/`bulk_schedule`) now carry attachment `mediaIds` (the client merges the thread's last-attachment mediaIds into the action payload). `assertMediaOwned(prisma, orgId, mediaIds)` (exported from `chat.router.ts`) org-scopes them before they're attached to the created post — keep it alongside `assertChannelsOwned`. The prompt ([chat-agent.prompt.ts](packages/ai/src/prompts/chat-agent.prompt.ts)) has an **ATTACHED MEDIA** section so the agent knows it can see + attach images. Test: [chat-action-media.test.ts](packages/api/src/__tests__/chat-action-media.test.ts).
- **`get_analytics`** returns post counts AND an engagement summary (impressions/likes/comments/shares/reach) summed from the latest `AnalyticsSnapshot` per published target — the SAME source as `analytics.engagement`, so chat and dashboard agree.
- **`requireText(value, field)`** guards required string payload fields (post `content`, news-image `headline`) → clean `BAD_REQUEST` instead of an opaque Prisma error when the AI omits a field. `executeAction` payload is still `z.record(z.unknown())` (a full discriminated union was deemed too brittle for AI-emitted payloads); the per-field guards cover the crash-prone cases.
- Regression tests: [packages/api/src/__tests__/chat-action-gating.test.ts](packages/api/src/__tests__/chat-action-gating.test.ts) (plan matrix), [chat-channel-ownership.test.ts](packages/api/src/__tests__/chat-channel-ownership.test.ts) (IDOR guard), [s3-config.test.ts](packages/api/src/__tests__/s3-config.test.ts) (upload pre-flight).

## Campaigns & Brand Outreach — read before touching campaign.router / brand-leads / the brand-content + outreach workers

Two PROFESSIONAL-gated features backed by [packages/api/src/routers/campaign.router.ts](packages/api/src/routers/campaign.router.ts) (campaigns + brand trackers + influencer discovery) and [packages/api/src/routers/brand-leads.router.ts](packages/api/src/routers/brand-leads.router.ts). All campaign procedures call `gateCampaigns` (`requirePlan(PROFESSIONAL)`, dormant under `BILLING_DISABLED`). End-to-end verified 2026-06-29; the honesty relabel below is **PR #104** (branch `feat/campaigns-honesty-and-capability-copy-2026-06-29`).

**Brand Outreach — LIVE, real send pipeline, HONEST UI ([apps/web/app/dashboard/brand-leads/page.tsx](apps/web/app/dashboard/brand-leads/page.tsx)):** a detector cron finds brand-partnership leads (Meta Ad Library / news / social), enriches contacts, lists them. Operator **approves** a lead → `scheduleOutreachPoll` cron (every 5 min) → `outreach-poll.worker` LLM-drafts a personalized message per channel (`OutreachMessage` status DRAFT) + enqueues `outreach-send` → `outreach-send.worker` routes by channel: **EMAIL = real Resend API send**, **TWITTER = real X v2 DM**, **LINKEDIN/INSTAGRAM = `PENDING_MANUAL`** (their DM APIs need access we don't have — the UI shows "Send manually" with copy ready; we never mark those "Sent" unless delivered). No inbox automation — replies land in the operator inbox; outcomes are logged manually. Degrades silently to FAILED/PENDING_MANUAL if `RESEND_API_KEY` / `TWITTER_BEARER_TOKEN` / `HUNTER_API_KEY` are unset. The page's "How Brand Outreach works" Alert already discloses all of this — **do not** bolt on more disclaimer copy.

**Campaigns — a brand/influencer/content MONITORING tool, deliberately NOT a posting/scheduling engine (honesty relabel, PR #104, 2026-06-29).** A campaign groups `BrandTracker`s (+ niche-matched influencer discovery). The `brand-content-sync` cron fetches each active tracker's recent posts every ~6h. **Invariants — do NOT "fix" these as bugs:**
- **`CampaignPost` is never created anywhere** (`campaignPost.create` = 0 hits repo-wide; the only write is an `.update()` in [campaign-analytics-sync.worker.ts](apps/worker/src/workers/campaign-analytics-sync.worker.ts)). The worker IS alive and its queue name matches the cron enqueue (`QUEUE_NAMES.CAMPAIGN_ANALYTICS_SYNC`), so jobs are processed — they just aggregate an always-empty `campaignPosts`. This is **dormant by design**, not a dead worker. Per-campaign performance metrics (`totalImpressions` etc. on the `Campaign` model) are **never surfaced in the UI** and should not be claimed there. Don't wire post→campaign attachment unless the user explicitly reverses the "monitoring, not engine" decision.
- **The fake `ACTIVE/PAUSED` status + play/pause/archive buttons were REMOVED.** Replaced by a real **"Monitoring on/off"** toggle: `campaign.setMonitoring(id, enabled)` flips `isActive` on ALL the campaign's `BrandTracker`s — exactly the field `scheduleBrandContentSync` reads (`brandTracker.findMany({ where: { isActive: true } })`) — so the toggle has a REAL effect. Org-scoped `findFirstOrThrow` pre-check + org-scoped `updateMany` (IDOR-safe; foreign/unknown id throws, no cross-org write). `campaign.list` derives `{ monitoring, activeTrackers, totalTrackers }` (`monitoring = activeTrackers > 0`); mixed state shows "Monitoring N/M"; toggle disabled (with "Add a brand to monitor") when 0 trackers. The `Campaign.status` column is kept but no longer surfaced/mutated in the UI; `campaign.create` still defaults `status:"ACTIVE"` (invisible). Don't re-add the status badge or play/pause controls.
- **Capability copy:** dashboard card is "Brand Campaigns / Monitor brands & competitors… (not for scheduling your posts)" ([apps/web/app/dashboard/page.tsx](apps/web/app/dashboard/page.tsx)); page header + empty state say monitoring fetches recent posts ~6h and campaigns don't schedule your own posts.
- Test: [packages/api/src/__tests__/campaign-set-monitoring.test.ts](packages/api/src/__tests__/campaign-set-monitoring.test.ts) (org-scope/IDOR + list derivation). Design + decision log: [docs/superpowers/specs/2026-06-29-campaigns-honesty-and-capability-copy-design.md](docs/superpowers/specs/2026-06-29-campaigns-honesty-and-capability-copy-design.md).

**⏸️ DEFERRED — cost-breakdown page** (per model / per API spend). User deferred 2026-06-29. Accuracy tradeoff captured in the design doc above: official billing APIs = authoritative but account-level (no per-org/feature/model split); self-metered = granular but an estimate; recommended hybrid (self-meter + reconcile against official totals, show the delta). Providers: OpenAI (gpt-image-1/text), Anthropic, Gemini/Veo3, fal.ai (Seedance), + non-AI Resend/Twitter/Hunter/SMTP.

## Routing / deep-link contract (Content Studio)

`/dashboard/content-agent` reads **`?tab=`** (values: `compose | create | repurpose | bulk`) and **`?view=`** (`posts | calendar`) and **`?subTab=image`** (opens the Image generator under `create`). It also accepts legacy `?expanded=` as a fallback for `?tab=`. **Cards and redirects MUST emit `?tab=`/`?view=`, never `?expanded=` or a non-existent tab id.** Before 2026-06-06 the dashboard Repurpose/Bulk cards emitted `?expanded=` (silently landed on Compose) and `/dashboard/ai`→`?tab=generate`, `/dashboard/image-studio`→`?tab=image`, `/dashboard/posts`→`?tab=posts`, `/dashboard/calendar`→`?tab=calendar` all pointed at tab ids that don't exist. Fixed: cards use `?tab=repurpose|bulk`; redirect shims use `?tab=create`/`?tab=create&subTab=image`/`?view=posts`/`?view=calendar`.

## Edge reliability — nginx 503/504 (FIXED 2026-07-17, PR #119) — read before touching nginx.conf or adding exec calls

- **503s were nginx `limit_req` friendly fire, NOT outages.** `limit_req` rejections default to **503**; the api zone was 30r/s+burst20 keyed per client IP (an office NAT shares ONE bucket), and `/api/oauth/callback/*` fell under `/api/` — users got the bare "503 nginx" page mid-OAuth-consent (2,002 5xx/7d). NOW: `limit_req_status 429` (+`limit_conn_status`), api zone 60r/s burst=120, and a dedicated **un-rate-limited `location /api/oauth/callback/`** (one-shot consent codes must never bounce — do NOT remove it or re-tighten without keeping the exemption). Verified live: 150-request burst → 401s+429s, **zero 503s**.
- **504s were the web container's event loop FROZEN by synchronous ffmpeg.** `execSync` encodes (reel-generator up to 180s; repurpose bg-music tone) blocked EVERY request until nginx timed out. Both are now **async `execFile` with argv arrays** ([reel-generator.ts](packages/ai/src/tools/reel-generator.ts), [repurpose.router.ts](packages/api/src/routers/repurpose.router.ts) music bed). **NEVER add `execSync`/`execFileSync`/`spawnSync` to code the WEB process serves** (packages/ai, packages/api, apps/web) — argv-form async `execFile` only. Worker-side sync ffmpeg (video-overlay.ts) is tolerable (blocks a queue thread, not HTTP).
- **nginx healthcheck fixed**: `location = /nginx-health` on port 80 + compose probe hits it. The old probe (`/api/health`) followed the 301 to https://localhost and died on TLS → `(unhealthy)` for 3 weeks while serving fine. Verify after nginx changes: `curl http://127.0.0.1/nginx-health` on the box → 200, container → `(healthy)`.
- **Friendly maintenance page**: `error_page 502 503 504 @maintenance` (auto-retry HTML, Retry-After 6). Only nginx-GENERATED errors (upstream unreachable/timeout) — app JSON 5xx passes through (`proxy_intercept_errors` stays off).
- Remember the standing gotcha: nginx.conf changes need `docker compose … up -d --force-recreate nginx` after the pull. `deploy.sh` (deploy/update/rollback) now does this automatically, after an `nginx -t` gate, whenever the running nginx's config differs from the file on disk.
- **Scanner probes are dropped at nginx (2026-10-23).** This stack runs NO PHP/WordPress/CGI, so a
  request for `*.php`, `/wp-login.php`, `/xmlrpc.php`, `/phpmyadmin`, `/vendor/phpunit`, `/.env`,
  `/.git` or `composer.json` is always an exploit scanner. The `$is_scanner_path` map (over the
  DECODED `$uri`, so `%2e%2f` tricks match) + `if ($is_scanner_path) { return 444; }` in all three
  named servers close the connection before any proxying: no 404 page to fingerprint, no web-container
  render, no spend of the shared api rate-limit bucket. Two `default_server` blocks catch bare-IP /
  unknown-Host traffic: port 80 keeps `location = /nginx-health` (the docker healthcheck probes it with
  `Host: 127.0.0.1` and would otherwise be dropped) and 444s the rest; port 443 uses
  `ssl_reject_handshake on` (TLS alert 112 — the bot never learns the hostname on the cert). ⚠️ A
  client sending no SNI lands there too (every modern browser/curl/monitor sends it). Keep `.well-known`
  OUT of the dot-file rule or certificate renewal breaks. Source-locked by
  [nginx-scanner-block.test.ts](apps/web/lib/nginx-scanner-block.test.ts); behaviour verified by running
  the config under nginx 1.24 on spare ports with a stub backend (legit paths 200, probes closed,
  ACME path 404 not 444). `nginx -t` locally needs the cert paths swapped for a self-signed pair.

## Phase-B batch — 2026-07-18 (branch `feat/snapchat-connect-2026-07-18`) — read before touching these areas

Seven-commit batch (`241ffcf`…`0c50f2d`), each independently gated. Full audit + design: [docs/PHASE-B-AUDIT-AND-PLAN.md](docs/PHASE-B-AUDIT-AND-PLAN.md).

- **Publish email (`65c4ecb`; body simplified 2026-09-15 — see the creator-only section)**: a `publish-report-<postId>.csv` attachment (platform/channel/handle/url/status/UTC/IST) rides every publish email. `buildPublishReportCsv` in [publish-email.ts](apps/worker/src/lib/publish-email.ts) replicates the `apps/web/lib/csv.ts` formula-injection guard (web lib not importable from worker — do NOT "deduplicate" by importing). CSV failure never blocks email; email failure never blocks publish.
- **Connect-path fetch timeouts (`299ad45`)**: `fetchT` ([fetch-timeout.ts](packages/social/src/utils/fetch-timeout.ts), 25s `AbortSignal.timeout`) on ALL providers' connect-path fetches (exchange/refresh/getProfile/getPages/IG account resolution). FB `graphFetch` takes opts `{maxSleepMs, retries, timeoutMs}` — connect callers clamp to 5s/1-retry; **worker publish paths pass no opts and keep the full 60s pause + 3-retry backoff (deliberate — protects shared app quota; do NOT clamp them)**. FB/IG pagination capped at 20 pages w/ warn. Do NOT remove signals or add timeouts to publish/upload fetches.
- **Stability (`4d98f16`)**: `repurposeFromUrl`/`regenerateImage` are rate-limited (shared `aiRateLimiter` 20/min); Chromium launches bounded by a FIFO semaphore (`CREATIVE_RENDER_CONCURRENCY`, default 3, releases on browser `disconnected` — covers crash + launchCreativeBrowser); worker ffmpeg is async `execFile` (identical argv — keep argv-form). **Chat RBAC side-door CLOSED**: `create_campaign`/`create_brand_tracker`/`create_listening_query` now carry the same `isAppAdmin` gate as `create_agent` (+ `requirePlan(PROFESSIONAL)` on campaigns), locked by [chat-rbac-side-door.test.ts](packages/api/src/__tests__/chat-rbac-side-door.test.ts) (23 tests). ai_video Veo3-fallback worker-offload DEFERRED (needs UI videoPending contract check first).
- **Insights freshness (`0f3ba23`)**: NEW once-daily long-tail sync (7–90d, non-FB) — metrics no longer freeze at 30d (they now freeze at 90d; a like after 90d is still never captured). Tagged at-age jobs rethrow so BullMQ attempts:3 engages (untagged cron jobs keep soft-null); daily reconciliation re-enqueues missed checkpoints (jobId `atage-late:{targetId}:{tag}` — BullMQ forbids 4-segment colon ids; `capturedLate:true` stamped; 45d floor so permanently-erroring targets aren't re-enqueued forever). `triggerSync` optional `days` (1–90, default 30). Reports: Captured (UTC) column + >24h stale hint + FB cadence note; Export refetches limit:1000 + `-truncated` filename marker. `analytics.emailReport` (rate-limited 5/h `emailReportRateLimiter`, audit-logged `ANALYTICS_REPORT_EMAILED`, CSV via [report-csv.ts](packages/api/src/lib/report-csv.ts) — another deliberate guard replica) + "Email report" button in ReportsTab. `sendEmail` gained optional `attachments` (the local [nodemailer.d.ts](packages/api/src/types/nodemailer.d.ts) shim governs tsc — extend it too if you extend options).
- **Per-channel unique captions (`0c50f2d`)**: `PostTarget.contentOverride String? @db.Text`; publish worker precedence `contentOverride ?? contentVariants?.[platform] ?? post.content` (NULL = byte-identical legacy path — do NOT reorder). Opt-in via Compose "Unique caption per channel (AI)" toggle (>1 channel only) or chat `uniqueCaptions:true` on `schedule_post`/`publish_now` → post parks as DRAFT + `metadata.captionFanout` + ONE `caption-fanout:{postId}` job → [caption-fanout.worker.ts](apps/worker/src/workers/caption-fanout.worker.ts) (chunked ~10/call via provider fallback chain, idempotent — skips non-null overrides) flips DRAFT→SCHEDULED exactly once; **safety valve: a PARTIAL failure still flips (the failed channels publish the shared caption); a TOTAL failure HOLDS the post as a draft (2026-09-28 — see the fan-out HOLD section).** `publish_now` on this path skips direct enqueue (cron picks up post-flip — do NOT dual-enqueue). Per-target caption editor on post detail via `post.updateTargetContent` (org-scoped `assertTargetEditable`, NOT_FOUND for cross-org, PUBLISHED immutable). Quota unchanged: 1 post = 1 unit. Super Agent prompt does NOT yet advertise the flag (1-line follow-up in chat-agent.prompt.ts if wanted).

## Audit fixes 2026-07-27 (7-area sweep) — do NOT regress these

Verified against real code (a 155-agent audit surfaced them; each was then hand-confirmed by reading the source — the automated verification pass had died on a session limit, so none were trusted on the agents' word alone).

- **🔒 `bulk.*` was a cross-org IDOR.** All five procedures in [bulk.router.ts](packages/api/src/routers/bulk.router.ts) were `protectedProcedure` reading `ctx.organizationId`, which comes VERBATIM from the client's `x-organization-id` header — with no membership check. Any authenticated user could `csvExport` another org's entire post history or `bulkDelete` its posts. Now `orgProcedure`. **Never downgrade them back**: the per-query `organizationId` filters are only as strong as the membership check that produced that id.
- **🔴 Bulk Schedule never published anything.** `bulkSchedule` updated only the Post row; BulkTab lists **DRAFT** posts whose targets are also DRAFT, and the publish cron selects `targets: { where: { status: "SCHEDULED" } }` → zero jobs enqueued, post flipped to PUBLISHING anyway, watchdog reaped it FAILED ~45 min later, after the UI said "N post(s) scheduled successfully". Now flips DRAFT/FAILED targets too (never PUBLISHED/PUBLISHING/CANCELLED — that would re-post live content). Locked by [bulk-schedule-targets.test.ts](packages/api/src/__tests__/bulk-schedule-targets.test.ts).
- **🔴 Manually-approved autopilot posts all showed FAILED.** `autopilot.router` `approvePost` enqueues with `pipelineRunId: ""` (there is no pipeline run behind a human clicking Approve), and the worker's step 11 `pipelineRun.update({ where: { id: "" } })` THROWS P2025 → the catch stamped the AutopilotPost FAILED even though steps 7–10 had already scheduled the post successfully. Now guarded with `if (pipelineRunId)`.
- **📉 PR #148 regression — real FB video views were hidden as "—".** `platformMetricCapabilities` is a platform-wide constant, but FB capability varies PER POST: a FEED post genuinely has no impressions (Meta deleted the metric) while a VIDEO/REEL post returns REAL `total_video_views` through `video_insights`/the reel scraper. Marking FACEBOOK impressions+reach unavailable in the static map alone hid captured data in Reports/CSV/email. **Root cause: the per-capture `AnalyticsSnapshot.metadata.metricsAvailable` the worker writes was read by NOTHING.** `gatePostReportRow` now prefers it (explicit `false` ⇒ "—"; metadata present and key not false ⇒ trust the value; no metadata ⇒ static map, unchanged) and the SQL selects `s.metadata`. Locked in [report-metric-gate.test.ts](packages/api/src/__tests__/report-metric-gate.test.ts).
- **🔒 `analytics.postMetrics` cross-org read.** `orgProcedure` proved the CALLER's membership but nothing scoped the supplied `postTargetId` — any member could read another org's snapshot history. Now pre-checks ownership via the target's parent post. ⚠️ `AnalyticsSnapshot` has **no Prisma relation** to PostTarget (bare `postTargetId` column) — a nested `postTarget: {...}` filter does not exist; the separate lookup is required.
- **🔒 `campaign.createBrand`/`updateBrand` accepted a foreign `campaignId`** straight into `data`. Now ownership-checked, mirroring the existing `brandContent` guard.
- **Remaining (reported, NOT yet fixed):** ~40 lower-severity findings from the same sweep (auto-healer duplicate warning rows every 10 min; Monitoring showing the green all-clear on query failure; `listening` LinkedIn mentions never deduping (sourceUrl always null) + surge alerts with no cooldown; "Use in Post" not switching tabs; ImageTab double-attaching generated images; Compose schedule-picker `min` computed in UTC; CSV export end-date excluding the end day; several list caps presented as totals). Each has a file:line in the session's audit output — they were NOT independently re-verified, so treat them as leads, not facts.

## Super Text — burned-in video text strip (2026-07-27) — read before touching the burn path or Compose video tiles

Optional Instagram-style text strip (emoji + per-word colours + free positioning) burned into a video BEFORE it publishes, so **every** selected channel gets the same baked video. **Posting WITHOUT super text is byte-identical to before** — absent `metadata.superText`, every touched code path evaluates to its pre-feature branch (locked by [super-text-plan.test.ts](packages/api/src/__tests__/super-text-plan.test.ts) + [super-text-payload.test.ts](apps/web/lib/super-text-payload.test.ts)). Plan: [docs/superpowers/plans/2026-07-27-super-text-video-overlay.md](docs/superpowers/plans/2026-07-27-super-text-video-overlay.md).

- **ONE renderer for preview AND burn — do not add a second.** [packages/super-text](packages/super-text/src/html.ts) `buildStripInnerHtml` (strip markup) + `buildSuperTextFrameHtml` (transparent full-frame page) are consumed by BOTH the compose preview ([super-text-strip.tsx](apps/web/components/content-agent/super-text-strip.tsx), `dangerouslySetInnerHTML`) and the worker's Puppeteer page. This is the REP-4 lesson made structural: a preview drawn by a parallel path drifts from the baked artifact. Geometry is `em`-based off ONE font-size and positions are PERCENTAGES, so the ~280px preview stage and a 1080px video lay out identically.
- **Why HTML→PNG→ffmpeg `overlay`, NOT `drawtext`:** ffmpeg `drawtext` cannot render colour emoji or per-word colours. Chromium can. The strip renders to a transparent PNG at the video's native size, composited at `overlay=0:0` — so **no user text ever reaches ffmpeg** (the drawtext escaping minefield is bypassed entirely). The legacy `metadata.videoOverlayText` drawtext watermark path in [video-overlay.ts](apps/worker/src/lib/video-overlay.ts) is untouched and still dormant (nothing sets it).
- **SECURITY:** all text goes through `escapeHtml`, all colours through a strict `^#[0-9a-fA-F]{6}$` (`safeHexColor`) — the builder generates 100% of the markup and never accepts user HTML (same discipline as `creative-templates.ts`). XSS/CSS-injection locked by [super-text.test.ts](packages/super-text/src/__tests__/super-text.test.ts).
- **Burn once, publish everywhere:** [super-text.worker.ts](apps/worker/src/workers/super-text.worker.ts) probes → renders strip → streams source to /tmp (never let a long encode read http through nginx — PR #144) → ffmpeg composite → **duration integrity check (≥98% of source, else FAIL)** → uploads to `supertext/{org}/{mediaId}-{cfgHash}.mp4` → creates a **DERIVED Media row** → `postMedia.updateMany` repoints the attachment → enqueues the standard `optimize:{id}:v1`. Because the post ends up holding an ordinary video Media row, **the frozen IG/FB publish paths, media-optimize, streamed uploads and the watchdog need ZERO changes**. concurrency 1 (one ffmpeg on the 4-core box); Puppeteer additionally bounded by `CREATIVE_RENDER_CONCURRENCY`.
- **Gate coordination — [publish-gates.ts](packages/queue/src/publish-gates.ts)** (moved from apps/worker 2026-09-28; the worker path re-exports it). Super text and caption-fanout BOTH park a post as DRAFT. Each worker clears its OWN flag then calls `flipParkedPostIfReady`, which flips DRAFT→SCHEDULED only when NO gate remains, re-reading fresh metadata after its own write (so simultaneous completion can't strand the post). `caption-fanout`'s flip now defers when `superText.pendingBurn` is true. **Targets are flipped BEFORE the post** — a SCHEDULED post with DRAFT targets enqueues zero jobs (the bulkSchedule bug class).
- **🔴 The strip canvas is the DISPLAY size, never ffprobe's coded `width`/`height` (2026-10-03).** Owner
  screenshot: an Instagram story's strip sat at MID-height, began right of centre and ran off the frame.
  The source was a phone video — coded 1920×1080 with a 90° display matrix. ffprobe prints the CODED
  size and the rotation separately (`side_data_list[].rotation: ±90` on ffmpeg ≥ 5, `tags.rotate` on
  older files) while ffmpeg auto-rotates on decode, so the PNG was laid out on a landscape canvas and
  composited top-left onto a portrait frame (reproduced with real ffmpeg: coded-size strip ⇒ top at
  45%, clipped right; display-size strip ⇒ 81%, in frame). `probe()` now goes through
  `displayDimensions` ([super-text-burn.ts](apps/worker/src/lib/super-text-burn.ts)), which swaps the
  axes for 90°/270°; the cover path never had the bug because it sizes the strip to a frame ffmpeg
  already rotated. ⚠️ Any new code that renders at "the video's size" must use the display size.
  A post burned before this fix keeps its `results[mediaId].status === "done"` and is never re-burned —
  recreate the post. Tests: [super-text-burn-orientation.test.ts](apps/worker/src/lib/super-text-burn-orientation.test.ts)
  (verbatim ffprobe 6.1 side data) + the rotated-source case in `super-text.worker.test.ts`.
- **FAIL-VISIBLE, unlike caption-fanout.** A shared caption is an acceptable degraded fallback; a MISSING text strip changes the post's meaning. On final retry exhaustion `markSuperTextFailed` marks the post + targets FAILED with an actionable message — it never publishes the un-burned video. `post.publishNow` also refuses while `pendingBurn` is true.
- **Retry idempotency:** `metadata.superText.results[mediaId].status === "done"` is persisted per entry, so a BullMQ retry never re-burns (the Media swap is not reversible). jobId `supertext:{postId}:v1` — **exactly 3 colon segments** (BullMQ >=5.70 rejects other counts).
- **Worker image fonts ([docker/Dockerfile.worker](docker/Dockerfile.worker)): `font-noto-emoji` + `ttf-liberation` are REQUIRED.** Without the emoji font the user's 😍 burns as tofu; Liberation Sans is Arial-metric-compatible so the strip wraps at the same words in preview and burn. Do not drop either.
- **Compose UI** ([SuperTextEditor.tsx](apps/web/components/content-agent/SuperTextEditor.tsx)): drag-to-position over a live stage, per-word colour swatches, S/M/L size, strip+text colour, 150-char cap. Video tiles only. **Inherits the OOM rules**: local files >256MB get a placeholder stage (never a `<video>`), the aspect probe is keyed on the URL STRING and released the moment metadata arrives, no `<img>` ever gets a video URL. `draftMediaSignature` includes `superText` so overlay edits re-persist the draft; restore re-validates via zod (a stale draft can never 400 the whole post). **Dialog ergonomics fixed 2026-09-02 (owner-reported: "no submit button … click outside and it disappears"):** the editor stack is taller than a laptop viewport and DialogContent had no max-height, so the FOOTER — the only way to apply — rendered below the fold unreachable; now `max-h-[92dvh]` flex-col with ONE scrollable middle (`min-h-0 flex-1 overflow-y-auto`), header+footer pinned `flex-none`. And `onInteractOutside` is `preventDefault`ed — an outside click used to dismiss and silently discard every edit; Escape still cancels (deliberate gesture). Locked by [super-text-editor-contract.test.ts](apps/web/lib/super-text-editor-contract.test.ts) — browser-verified on a 646px viewport (Apply visible, outside click keeps the dialog, Apply flips the tile to "Super text ✓").
- **Font picker — Classic / Sans / Instagram / Instagram Medium / Instagram Light (2026-07-28; Instagram cuts added 2026-10-03).** `SuperTextConfig.font` is an OPTIONAL `z.enum(["classic","sans","instagram","instagram_medium","instagram_light"])`. **The three `instagram*` keys are the REAL Instagram Sans** — Bold 700 / Medium 500 / Light 300, owner-supplied TTFs converted whole to woff2 (~25KB each), Latin-only, embedded from [packages/super-text/src/fonts/instagram-sans-{700,500,300}.ts](packages/super-text/src/fonts/) via `python3 scripts/gen-super-text-font-instagram.py <ttf> <weight>` (refuses a file whose OS/2 weight disagrees). **`instagram` = Bold is the DEFAULT for new strips** — it is the cut the reference reel uses (Medium rendered visibly lighter side by side). ONE CSS family (`Instagram Sans`) with one `@font-face` per weight. ⚠️ It is Meta's proprietary typeface, embedded at the owner's explicit decision — never serve it from a CDN, the marketing site or a package. The worker's `fonts.load()` wait asks for the registry's WEIGHT (a hardcoded `700` would resolve the wrong cut of a shared family, or a synthesised one, and bake the fallback). The bold-or-heavier test rule applies to classic/sans/instagram; the weight-equality rule applies to every embedded face. Measured over the reference frame: **Bold @ 4.8 = cap 37px (ref 37), pill 156 (ref 152), same break after "PVR"**; Bold @ 4.6 and Medium @ 4.8 keep "Any" on line one. Fonts live in ONE registry, `SUPER_TEXT_FONTS` in [constants.ts](packages/super-text/src/constants.ts), mapping the key → `{label, stack, weight, letterSpacingEm, embedded}`.
  - **`classic` is today's exact CSS** (same stack, same weight, and NO `letter-spacing` declaration — even `letter-spacing:0em` would be a byte change). `sans` is **Plus Jakarta Sans 800 (SIL OFL)** embedded as a base64 data-URI `@font-face` from [plus-jakarta-sans-800-latin.ts](packages/super-text/src/fonts/plus-jakarta-sans-800-latin.ts) (generated — `node scripts/gen-super-text-font.mjs`). It was the stand-in while Instagram Sans was unavailable (superseded as the default 2026-10-03 — see the Instagram bullet above; the `sans` key stays so stored configs keep rendering). Fidelity dial = `SUPER_TEXT_FONTS.sans.letterSpacingEm`.
  - **⚠️ Judge a candidate face by whether a user can TELL IT APART from Classic at ~23px — not by how well its metrics match Instagram Sans. Render it; don't reason about it.** `sans` first shipped as **DM Sans 700** because it was the closest match to Instagram Sans on paper (double-storey `a`, x-height, metrics). At the dialog's real size it was nearly indistinguishable from Arial — measured **0.4%** width delta on typical text — and the owner reported "I can see no difference" the same day. Plus Jakarta Sans 800 gives **4.8%**. Weight is **800 deliberately**: at 700 it sits too close to Arial Bold. The `@font-face` weight and `SUPER_TEXT_FONTS.sans.weight` must stay equal or Chromium synthesises bold (which rasterises differently on macOS vs Alpine) — test-locked.
  - **⚠️ `font` must stay `.optional()` and NEVER `.default()`.** A zod default INJECTS the key, changing `JSON.stringify` and therefore the worker's S3 burn-cache hash (`sha1(JSON.stringify(parsed.data))`) for every pre-existing config — needlessly re-burning correct videos. Absent ⇒ `resolveSuperTextFont()` ⇒ classic. The editor likewise OMITS `font` when it is classic.
  - **⚠️ `config.font` is NEVER interpolated into CSS.** `resolveSuperTextFont` looks the spec up via an **array `includes` allowlist**, deliberately not `key in SUPER_TEXT_FONTS` (`in` matches `__proto__`/`constructor`/`toString` and would return a garbage spec). Same discipline as `safeHexColor`. The emoji stack is appended in `buildStripInnerHtml` **outside** the registry so no font entry can forget it.
  - **⚠️ The worker MUST await the font before screenshotting — do NOT remove it.** `page.setContent(html, {waitUntil:"load"})` does **not** wait for `@font-face`; without the explicit `document.fonts.load()` + `fonts.ready` (10s-bounded) in `renderStripPng` ([super-text.worker.ts](apps/worker/src/workers/super-text.worker.ts)), Chromium screenshots early and **silently bakes the FALLBACK face** while the preview showed the real one. Skipped when the font needs no loading, so the classic path is untouched.
  - **No Dockerfile change:** embedding is what makes preview/burn parity structural (verified: local Chromium and the Alpine worker Chromium produce IDENTICAL layout — classic 2 lines 545×162, sans 2 lines 571×168), and it sidesteps quirk #10 / the empty `.dockerignore`. `font-noto-emoji` + `ttf-liberation` are still required (above); only the **latin** subset is embedded, so non-Latin still falls through to Noto exactly as before.
  - **🔒 Golden gate:** [super-text-render-golden.test.ts](packages/super-text/src/__tests__/super-text-render-golden.test.ts) snapshots the default render. It must pass with **0 snapshots written** — that is the byte-identity proof for existing posts. Never `-u` it blindly. Plan: [docs/superpowers/plans/2026-07-28-super-text-instagram-fonts.md](docs/superpowers/plans/2026-07-28-super-text-instagram-fonts.md).
- **Limits (v1):** configured at compose time only (no editing super text on an existing post), one strip per video, source ≤950MB (matches `OPTIMIZE_SIZE_BYTES`, refused at create with a friendly message). YouTube receives the burned video too — intended ("post it everywhere").
- **Sidebar preview shows the REEL safe area and the strip (2026-10-03, owner ask).** On the Instagram
  AND Facebook cards, exactly ONE video (= a reel; two or more is a carousel/grid, an image a feed post —
  `isSingleReel`) renders in a 9:16 frame instead of the 4:5 / 16:9 box — through the ONE shared
  [reel-frame.tsx](apps/web/components/previews/reel-frame.tsx) (`ReelFrame`, `platformName` prop for the
  legend). ⚠️ Never give a card its own copy of the frame: Facebook kept its 16:9 box for an hour after the
  Instagram frame shipped because the frame was inlined there; the contract test now refuses a private
  `data-testid="reel-frame"` / `<ReelSafeZone` / `<SuperTextOverlay` inside either card. In the frame: the video is CONTAINED (never
  cropped, as the reel viewer letterboxes a non-9:16 upload), [reel-safe-zone.tsx](apps/web/components/previews/reel-safe-zone.tsx)
  shades **Meta's published safe zone — top 14%, bottom 35%, sides 6%** (`REEL_SAFE_ZONE` in
  [reel-safe-area.ts](apps/web/lib/reel-safe-area.ts), source linked there; zones are of the SCREEN,
  not the video), and [super-text-overlay.tsx](apps/web/components/previews/super-text-overlay.tsx)
  draws the first video tile's strip INSIDE the video's contained rect (`containedRect`) through the
  ONE shared `SuperTextStrip` renderer, measuring that rect's width so the font is `fontSizePct` of
  the VIDEO width like the burn. YouTube's 16:9 player gets the same overlay (pillarboxed). A chip
  names the scope ("cover only" / "first Ns" / "whole video") so a cover-scoped strip is not read as
  playback. `PostPreviewProps` gained `superText` + `videoAspect` (all five copies + the switcher's
  explicit rebuild); Compose passes `postMedia.find(isVideoMediaItem)?.superText` and the probed
  `videoAspect`. Browser-verified in Chromium: frame 0.5625, strip centre at 84.0% of the video rect
  for 9:16, letterboxed 16:9 and the YouTube pillarbox, font 14.4px at a 300px frame. Tests:
  [reel-safe-area.test.ts](apps/web/lib/reel-safe-area.test.ts), [reel-preview-contract.test.ts](apps/web/lib/reel-preview-contract.test.ts).

## 🔴🔴 DUPLICATE POSTS after Retry — a transient error is NOT a failed write (2026-08-18)

**The worst class of bug this product can have: the same post published 5-6 times to a live
audience account.** Reported by Nikhil; root-caused from production data, not from the code alone.

### What happened (all measured on prod)

Post `cmsrxo9tq0003nq0itqw1nuw9` — 36 Instagram channels, one 28MB reel, `nikhil's Workspace`.

| IST (14 Aug) | UTC (13 Aug) | Event |
|---|---|---|
| 01:21 | 19:51 | created, publishes immediately |
| 01:22→01:31 | 19:52→20:01 | 24 accounts publish cleanly |
| ~01:30 | ~20:00 | IG starts returning `code: 2, is_transient: true` on `media_publish` |
| **01:32:55** | **20:02:55** | **Retry click #1** |
| **01:34:09–01:34:33** | **20:04:09–20:04:33** | **Retry click #2** → 12 fresh jobs |

Final DB state: **25 PUBLISHED / 11 FAILED**. Reality on Instagram: **all 36 published**, and
`viralpaparazzii` got **5 copies** (20:00, 20:02, 20:06, 20:08, 20:10 — bracketing the click).

| platform | FAILED targets | actually live | duplicated |
|---|---|---|---|
| FACEBOOK | 41 | **0** | 0 |
| INSTAGRAM | 11 | **11 (100%)** | 1 target × 5 |

Facebook is the control that validates the method: those 41 were genuine token expiries,
correctly reported. Instagram's 11 were **100% false negatives**.

### Root cause — four compounding mechanisms

1. **Retry restarted at the wrong layer.** IG `publishPost` always does *create container → wait
   → publish*. A JOB-level retry mints a NEW container, which IS a new post. Retrying
   `media_publish` with the same `creation_id` would have been safe (containers are single-use);
   retrying `publishPost` never is.
2. **`FAILED` is a re-claimable status.** The claim is `SCHEDULED|FAILED|DRAFT → PUBLISHING`, and
   four error branches deliberately write FAILED **then rethrow** (to avoid orphaning at
   PUBLISHING). So BullMQ's `attempts: 3` re-claimed and fully re-published.
3. **The only real idempotency key is written too late.** The `publishedId` short-circuit is the
   one guard that could stop this, but `publishedId` is only set AFTER success — so it is NULL in
   exactly the false-negative case.
4. **`publishNow` could not be deduplicated.** It passed **no `jobId`**, so BullMQ minted a fresh
   auto-increment id per call. Verified in prod Redis: the same target as jobs **1576349 and
   1576351**, 81s apart. `2 clicks × 3 attempts = 6` ⇒ the reported "5-6 times".

⚠️ **The claim is a MUTUAL-EXCLUSION guard, not an idempotency guard** — the code called it an
"atomic idempotency claim" and that name is why this looked covered. It prevents two jobs
publishing *simultaneously*; it does nothing about publishing again a minute later.

### The fix — never re-run a create whose outcome you do not know

- **[ambiguous-publish.ts](packages/social/src/utils/ambiguous-publish.ts)** — `AmbiguousPublishError`
  + `isIndeterminatePublishError`. ⚠️ **The asymmetry is load-bearing**: a wrong "indeterminate"
  costs one manual re-publish; a wrong "definitely failed" costs a duplicate on a live account. When
  unsure, the answer is INDETERMINATE.
  - ⚠️ **`is_transient` was read NOWHERE in the codebase before this.** Meta was explicitly saying
    "this may have partially succeeded" and we discarded it.
  - Keys on `cause.code` FIRST: `ECONNREFUSED`/`ENOTFOUND`/`EAI_AGAIN` prove the request never
    left ⇒ safe to retry. `ETIMEDOUT`/`ECONNRESET`/`EPIPE` ⇒ dispatched, outcome unknown. Do NOT
    collapse these; a bare `"fetch failed"` means either.
  - A structured Meta error RETURNS EARLY, so a digit run inside `fbtrace_id` can never reach the
    loose message patterns. (`classifyError` in the worker still substring-matches `"401"`/`"403"`
    — a known latent misroute, deliberately untouched here.)
  - **Duck-typed flag, never `instanceof`** — under pnpm's isolated layout the worker and a
    provider can resolve different copies of the module.
- **Providers reconcile before giving up.** IG `publishContainer` and the FB `publishPost` wrapper
  ask the account "is it already there?" (`listRecentPosts` + `captionsMatch`) and ADOPT the
  existing post rather than writing again. ⚠️ `findPublishedMatch` keeps THREE outcomes distinct —
  result / `null` (readable and absent) / **throw** (cannot tell). `listRecentPosts` swallows Graph
  errors into an empty page (correct for the insights sweep, fatal here), so a degradation AND an
  empty first page both throw: we had just written to that account, it should not look empty.
- **`PostTarget.ambiguousAt` / `ambiguousReason`** (nullable). The claim now requires
  `ambiguousAt IS NULL` via **`buildPublishClaimWhere`** — that one predicate is what makes an
  unknown-outcome target unreachable by EVERY retry layer (BullMQ attempts, the 30s cron, chat/
  agent publishes, the Retry button). Status stays FAILED so the watchdog, UI and publish report
  behave exactly as before. NULL on every pre-existing row ⇒ no behaviour change on deploy.
- **Worker:** pre-flight `findExistingPost` before any re-publish on a retry (closes the
  publishedId gap: an attempt that published but whose DB write never landed). ⚠️ It refuses to
  adopt a platform id already recorded against a DIFFERENT target — this account posts
  near-identical captions routinely. The inner `fetch failed`/ETIMEDOUT loop **no longer replays an
  ambiguous publish**. Success now clears `errorMessage` + the ambiguity stamp (which is why
  `papcontent`/`filmiimemes` sat PUBLISHED while still displaying "Instagram publish failed").
- **`post.publishNow`:** deterministic `pubnow:{targetId}:{bucket}` jobId (3 colon segments), and
  ambiguous targets are refused **even when named explicitly** — an explicit id must not be a
  bypass. ⚠️ Keep `priority` UNSET: no-priority IS the interactive fast lane.
- **`post.clearPublishAmbiguity`** — the operator's "I checked, it did NOT publish" override, the
  only way out of the ambiguous state. Deliberately a human decision: the platform could not tell
  us, so somebody has to look. UI shows an amber **"Needs check"** badge + an *"It didn't publish"*
  button behind a confirm, and the ambiguous panel is styled as an UNKNOWN, not a failure — calling
  it "failed" is what makes a user click Retry and create the duplicate.

**Accepted trade-off, stated plainly:** an indeterminate error raised BEFORE any write (e.g. a
socket reset while streaming FB media) also parks for a human check, where it used to auto-retry.
That is the cheap error. Tunable via `IG_RECONCILE_SETTLE_MS` / `FB_RECONCILE_SETTLE_MS` (default
8s) — a longer settle means more ambiguities auto-resolve instead of reaching the operator.

**Do NOT:** re-add a raw timestamp to a publish jobId; remove `ambiguousAt: null` from the claim;
"simplify" the three-outcome reconciliation contract to a boolean; or make `AmbiguousPublishError`
detection use `instanceof`.

Tests: [ambiguous-publish.test.ts](packages/social/src/__tests__/ambiguous-publish.test.ts) (13),
[instagram-publish-ambiguity.test.ts](packages/social/src/__tests__/instagram-publish-ambiguity.test.ts) (11),
[facebook-publish-ambiguity.test.ts](packages/social/src/__tests__/facebook-publish-ambiguity.test.ts) (8),
[publish-ambiguity.test.ts](apps/worker/src/__tests__/publish-ambiguity.test.ts) (9),
[publish-now-ambiguity.test.ts](packages/api/src/__tests__/publish-now-ambiguity.test.ts) (10),
[publish-now-jobid.test.ts](packages/queue/src/__tests__/publish-now-jobid.test.ts) (7).

### 🔎 What the adversarial review of THIS fix caught (all fixed before merge)

A 6-dimension review found real defects **in the fix itself**. Recorded because each is a trap
that will recur:

- **🔴 ORDER IS LOAD-BEARING in the publish `catch`.** The pre-flight's
  `throw new UnrecoverableError` sits INSIDE the publish `try`, so `classifyError(err.message)` ran
  first — and that classifier substring-matches, so `"token"` + `"invalid"` anywhere yields
  `token_expired`, **whose branch refreshes the credential and calls `publishPost` AGAIN**. The
  commonest reason reconciliation cannot confirm an outcome is a dead Meta token, whose error reads
  `"...(token_invalid) — cannot confirm whether the post published"`. So the fix would have routed
  an UNKNOWN outcome straight into a re-publish. **`routePublishError` now runs BEFORE any
  classification** (`ambiguous` → park, `terminal` → rethrow untouched, `classify` → old chain), and
  ambiguity OUTRANKS terminality so the stamp is always written. The same guard is applied in
  `worker.on("failed")`, where re-classification would also have overwritten the actionable
  "may already be live" text with a misleading "Access token expired. Please reconnect".
- **🔴 `job.attemptsMade` is per-JOB and useless as a "has this been tried?" signal.** Four
  producers mint a brand-new job for the same target (`publishNow`'s new 60s bucket, the rate-limit
  re-queue, the heavy-slot defer, the optimize-wait defer), each starting at 0 — so a pre-flight
  keyed on it alone **never runs on the human-Retry path it exists to protect**. Use
  `PostTarget.retryCount` (incremented by `worker.on("failed")`, so it survives across jobs).
- **🔴 `publishNow` admitted a `PUBLISHING` target via explicit `targetIds`** and RESET it to
  SCHEDULED, making an in-flight target claimable again so a second job could publish concurrently.
  A mid-flight target has `ambiguousAt = null`, so the new guard does not cover it. Both
  `PUBLISHED` and `PUBLISHING` are now excluded.
- **⚠️ `UnrecoverableError` is final even on attempt 1, but the arithmetic says otherwise.** BullMQ
  increments `attemptsMade` regardless, so `attemptsMade >= attempts` is false and EVERYTHING gated
  on `isFinalAttempt` — the FAILED write, the notification, the parent-post finalization and the
  publish email — silently never ran. That was already true for the pre-existing `media_required`
  path; it is now fixed for both.
- **⚠️ The two SECONDARY publish call sites were outside the guard.** The `token_expired` and
  `content_too_large` branches call `provider.publishPost` themselves, and their catches used
  `markTargetFailed` — writing plain FAILED (no `ambiguousAt`) and rethrowing retryably. When you
  add a guard around publishing, grep for EVERY `publishPost(` call site, not just the main one.
- **⚠️ Deriving only the LABEL from config is worse than hardcoding both.** The coverage-notice
  GATE kept a literal `2026-08-01` while its text became server-driven, so a lowered floor made the
  notice fire on ranges it had just started covering. Both halves now come from the server
  (`externalFloorLabel` + `externalFloorIso`), and the notice stays hidden until the query resolves
  rather than guessing.
- **⚠️ `new Date(raw)` is not fail-closed.** V8 parses `"01-08-2026"` and `"August 2026"`, so a
  plausible typo could silently WIDEN the ingestion window — the expensive direction.
  `EXTERNAL_POST_FLOOR` now demands a strict ISO shape and logs what it ignored.
- **⚠️ A mid-pagination stop was silent.** `if (next?.degraded || !next?.posts?.length) break;`
  truncated the post count with no warning while a cursor was still outstanding — a cap rendering
  as a count, the exact failure the listing design exists to prevent. It now logs loudly and names
  the deep-pagination ceiling as the likely cause.
- **⚠️ Clearing the ambiguity left `errorMessage` set**, so the ambiguity prose reappeared in the
  RED failure banner pointing at a button that had just vanished. Also: "Retry All Failed" became a
  **silent dead click** when every target was parked — which is the NORMAL case here, since one
  transient error hits the whole fan-out.

**Round 2 — the verification pass confirmed two HIGHs that the first pass had not surfaced, one of
which shipped to prod before it was caught:**

- **🔴 `findExistingPost` threw on an EMPTY listing, so BullMQ retries stopped publishing at all.**
  The "an empty first page is inconclusive" heuristic is sound ONLY after a write (we just published
  there, so it should not look empty). The PRE-write pre-flight is the opposite case: empty is the
  EXPECTED answer. Throwing there parked the target as "may already be live" and stopped — so the
  post was never published and the operator was told something false. Because the window starts at
  `post.createdAt` (minutes old), this fired on the first retry of ANY transient failure for any
  channel that had not posted recently — effectively killing retries for both Meta platforms.
  `findPublishedMatch` now takes an explicit **`emptyIsInconclusive`** flag: `true` post-write,
  `false` pre-write. **When one helper serves two contexts, check whether its heuristics are valid
  in BOTH.**
- **🔴 Ambiguity was discarded by a LATER attempt.** Every attempt in the `publishContainer` loop
  reuses the SAME `creation_id`, so once one attempt has left the outcome unknown, a
  definite-looking error from a later one (Meta rejecting an already-consumed container) is NOT
  evidence that nothing was created. `sawIndeterminate` is now **sticky** for the whole loop.
- **⚠️ A 5xx is indeterminate whatever the body says** — Meta returns `code: 1 "unknown error"` on
  some server faults, which the body-only classifier read as a definite rejection. `res.status >= 500`
  now forces indeterminate.
- **⚠️ An unreadable body is indeterminate.** `await res.json()` sat outside the try, so a proxy's
  HTML 502 threw a raw `SyntaxError` past every guard and became a plain re-claimable FAILED.
- **⚠️ The caption prefix match was symmetric, so it could adopt a post whose caption merely
  EXTENDS ours** — a live risk on an account that posts near-identical copy. It is now
  one-directional and requires the LISTED value to sit exactly at the 2000-char truncation cap.
- **⚠️ `bulk.bulkSchedule` armed ambiguous targets** (`DRAFT|FAILED → SCHEDULED` with no
  `ambiguousAt` predicate). The claim then refused them, so the post would flip to PUBLISHING,
  publish nothing, and be reaped FAILED ~45 min later. **Every writer that flips a target INTO a
  claimable status needs the `ambiguousAt: null` predicate too** — the claim alone is not enough.

**Known limitation (accepted, documented):** a media-only post with an EMPTY caption cannot be
reconciled — `captionsMatch` has nothing to match on. Post-write that fails safe (parks as
ambiguous); pre-write it returns null and publishes, which is the pre-fix risk level. Matching on
media fingerprint would be the real answer.

**Process note:** the verifiers ran while these were being fixed, so their verdicts read "refuted —
the code the claim describes does not exist". That is the fixes landing, not the findings being
wrong; each was confirmed by reading the source before it was changed.

### ⏳ A THROTTLE is a definite refusal — `is_transient` does not mean "may have half-landed" (2026-09-21)

**An amendment to the doctrine above, from measured production evidence.** On 2026-09-19 a
~93-channel Facebook **story** fan-out exhausted the Meta app quota; its tail came back with

```json
{"message":"(#4) Application request limit reached","type":"OAuthException","is_transient":true,"code":4}
```

and **17 targets parked as "Needs check — may already be live"**. Nothing was wrong with the
parking machinery; it did exactly what it was built to do. The defect was upstream, in TWO places:

- **🔴 `is_transient: true` was read literally.** Meta sets that flag on a throttle to mean *"try
  again later"*, NOT *"the write may have partially landed"* — a rate limit is refused at the API
  **gateway**, before the request reaches a handler, so nothing is created. `RATE_LIMIT_CODES`
  (4, 17, 32, 341, 613) in [ambiguous-publish.ts](packages/social/src/utils/ambiguous-publish.ts) is
  now the ONE place that flag is overruled. ⚠️ **ORDER IS LOAD-BEARING** — the code test must run
  BEFORE the `is_transient` test or the flag swallows it again. Code 2 is deliberately NOT in the
  set: that is a genuine server fault where work may have begun.
- **🔴 `classifyError` never recognised `#4` at all.** Meta's wording is "**request** limit
  reached"; the branch only matched "**rate** limit", "limit how often", "too many", `code":368`
  and `code":32`. So even once rethrown, a throttle classified as **`unknown`** and burned three
  fast BullMQ attempts instead of taking the backoff re-queue that exists for exactly this.
  Now also matches `"request limit reached"` / `"application limit reached"`.
  ⚠️ **Matched on the MESSAGE, never on `code":4`** — that substring also sits inside `"code":400`,
  `"code":463` and `"code":467`, so a dead token would be re-queued as a throttle and retried
  forever.

**⚠️ Why the "when unsure, say INDETERMINATE" default is WRONG for a throttle.** An ambiguous park
is **TERMINAL**: it makes the target unclaimable by every retry layer. So a condition that clears
itself in minutes instead means the post **never publishes at all** and a human must clear each
target by hand — permanent content loss. Retrying a request the gateway refused cannot duplicate
anything. The asymmetry that governs the rest of this module genuinely inverts here.

**The evidence (do not re-derive by reasoning).** All 17 parked targets were checked against their
own Page's `/stories` listing, inside the 24h story window, with a probe replicating
`findStoryByMediaId`: **17 of 17 had NOT published.** Corroborating: 0 of 17 had any story in the
tray within ±5 min of our upload; listings were readable and COMPLETE (every tray returned far
fewer than the `limit=100` requested, so absence is conclusive, not truncation); and the 2 Pages
that did return 100 reach back a year. ⚠️ Two wrong turns on the way, recorded so they are not
repeated: story `media_id` values sit numerically ADJACENT to our uploaded photo id (they are the
Page's *other* stories, not ours — timing disproved it), and a published sibling carries **no**
`fbStoryMedia` checkpoint, so comparing against it yields `undefined !== id` and proves nothing.
#4 is the code the evidence covers; the siblings share the identical gateway-refusal mechanism and
the identical "X request limit reached" wording.

**Not a bypass:** the FB story path DOES go through `graphFetch`, so it already had the
usage-aware pacing and backoff. The stagger was not touched — owner decision, see PR #190.

Tests: 5 cases in [ambiguous-publish.test.ts](packages/social/src/__tests__/ambiguous-publish.test.ts)
and 4 in [publish-recovery.test.ts](apps/worker/src/lib/publish-recovery.test.ts), both built on the
**verbatim production error body** rather than a hand-written approximation; all 4 new guards were
verified FAILING against the pre-fix sources before being kept.

### 📜 All-time historical insights — LIVE-PROBED, and the floor is now configurable (2026-08-18)

**Question asked: "can we fetch all-time historical insights?" Answer: the floor was never an API
limit.** Probed against production Graph with real decrypted tokens:

| edge | reached back to | rows before I stopped |
|---|---|---|
| IG `/{ig-user}/media` | **2025-11-21** | 6,000 (hit MY page cap, not the end) |
| FB `/{page}/published_posts` | 2026-04-04 | 4,000+ (still not exhausted at 40 pages) |

- **Listing is CHEAP** (~1 call per 100 posts) — a 4,000-post Page costs ~40 calls.
- **METRICS are the cost: 2 Graph calls PER POST.** That same Page costs ~8,000 calls to measure.
  Walking full history for 8 accounts exceeded a 10-minute probe. So all-time *listing* is a config
  change; all-time *metrics* is a metered backfill, not a flag flip.
- ⚠️ **Deep pagination has its own ceiling**: Meta returns `code: 1 "Please reduce the amount of
  data you're asking for"` at roughly **52-58 pages of 100**. Genuinely old history needs
  time-WINDOWED queries (month by month), not one deep walk.
- **`EXTERNAL_POST_FLOOR`** (ISO timestamp) now governs it from ONE place —
  [external-post-floor.ts](packages/queue/src/external-post-floor.ts) — replacing three hardcoded
  `2026-08-01` literals (api lib, worker `HARD_FLOOR`, cron `since`). Parsing **fails CLOSED** to
  2026-08-01 on empty/garbage/future values, because compose's explicit `environment:` allowlist
  delivers an unplumbed key as `""`. Plumbed for **both** web and worker — they must agree, since
  the worker decides what is ingested and the web container renders "included from …".
- **The UI label is DERIVED** (`externalFloorLabel`, returned by `analytics.engagement` and
  `analytics.postReports`). Six hardcoded "1 Aug 2026" strings used to sit in the UI; lowering the
  floor would have made every one of them lie.
- **To walk it back: one month at a time**, watching the external-sync logs and the box. Remember
  `EXTERNAL_METRICS_PER_RUN` is per ACCOUNT per run, and an unmeasured post is honest (NULL
  `metricsSyncedAt` ⇒ renders "—", contributes to neither side of the engagement rate), so the
  post COUNT is complete immediately while numbers fill in newest-first.
- ⚠️ **Token health, not the floor, is the real ceiling** — and the stored verdicts are stale:
  **0 of 400** active FB channels carried `insightsHealth.status === "ok"`, yet **3 of 3** FB pages
  probed directly answered fine. Do not trust a stale health verdict as evidence a token is dead.

## 📸 INSTAGRAM STORIES from Content Studio (2026-09-15) — read before touching the story path or `PostTarget.format`

Compose has a first-class **Post | Story** switch. Story mode publishes ONE image or video
as an Instagram Story to many Instagram accounts at once, with `@mention` tags. **Absent a
story, every touched path evaluates to its pre-feature branch** — locked by byte-identity
assertions on the serialized container body.

### Representation — no schema change

| where | value |
|---|---|
| `PostTarget.format = "STORY"` | forced on EVERY target of a story post; the worker already forwards it as `metadata.format` |
| `Post.metadata.instagramStory = { mentions: string[] }` | the story-MODE marker. Written ONLY by the `story` input |
| `PostTarget.metadata.igStoryContainer = { id, createdAt, kind }` | the media container checkpoint (below) |
| `post.create` input `story: { mentions }` | its PRESENCE is what makes the post a story |

⚠️ **`format === "STORY"` and story MODE are DIFFERENT questions.** The pre-existing
per-channel Reel/Story picker (videos only) also yields `format: "STORY"` with **no**
`instagramStory` marker. Publish/analytics behaviour keys on the FORMAT (so picker-stories
get the same, better treatment); the "exactly one media" refusal keys on the **MODE**, because
that picker has always published a carousel for multiple media and must keep doing so.
`isStoryFormat` vs `isStoryModePost` in [instagram-story.ts](packages/social/src/utils/instagram-story.ts).

### Meta contract (docs fetched 2026-09-15)

- `POST /{ig-user}/media` with **`media_type=STORIES`** + `image_url` OR `video_url`.
- **`user_tags=[{username}]` works on image AND video stories** — "Required for user tagging in
  images, videos, and stories"; `x`/`y` are optional for stories. Sticker-less mentions are
  explicitly supported; **link/poll/location stickers are NOT publishable** via the API.
- ⚠️ **NOT supported on a STORIES container: `cover_url`, `collaborators`, `alt_text`.** A
  `cover_url` there 400s container creation and fails the WHOLE publish.
- Stories **expire after 24h**, and so do their insights.
- ⚠️ **`GET /{ig-user}/media` does NOT list stories** — `GET /{ig-user}/stories` does.
- Image story: JPEG ≤8MB, 9:16. Video story: MP4/MOV, **3–60s**, ≤100MB.

### 🔴 The CONTAINER is a story's identity — never the caption, never the listing

A story has **no caption to reconcile on**, so the feed path's `findPublishedMatch` cannot
serve it. The tempting substitute — "exactly one story appeared in the window, adopt it" — is
**wrong and was rejected**: these accounts post stories constantly from the phone, and the same
IG account is connected to several orgs, so that rule records a FOREIGN story id as ours and the
user's story never goes out. Instead:

- `SocialPostPayload.onCheckpoint` (additive; only the IG story path calls it) persists the
  container id into `PostTarget.metadata` **BEFORE** publishing. The worker writes it to the row
  AND mutates `providerMetadata` in place, so a later attempt inside the SAME job sees it too.
- 🔴 **The checkpoint is FATAL, never best-effort.** The worker's closure RETHROWS and
  `publishStory` aborts before `media_publish` if it could not be stored. It first shipped as
  best-effort, which silently defeated the whole guard: the checkpoint write and the later
  `PUBLISHED` write share one Prisma client and one database, so they fail TOGETHER — leaving a
  live story no retry can find, and the retry then posts a second one. Aborting at the checkpoint
  is completely safe (nothing has been sent to Instagram); it costs one orphaned container.
- ⚠️ The checkpoint stores **two timestamps with opposite safety directions**: `createdAt` is the
  TRUE creation time and drives the container's 24h AGE; `windowStart` is deliberately
  back-dated and drives story IDENTIFICATION. Using one back-dated value for both made a live
  story's container read "expired" minutes early — and expired is the one verdict that permits a
  second container.
- On any retry `publishStory` asks Meta about THAT container: **`PUBLISHED`** ⇒ the story is
  live, identify it; anything usable ⇒ **re-publish the same `creation_id`** (single-use, so it
  cannot duplicate); only `ERROR`/`EXPIRED` earns a fresh container.
- ⚠️ **An UNREADABLE container status THROWS.** Creating a second container is the one
  irreversible option, so it is never taken on a guess. The lone exception is a container past
  the 24h lifetime, which bounds the retry instead of wedging it forever.
- ⚠️ `classifyContainerStatus` maps an **unknown** status to `reusable`, never `dead` —
  asymmetric on purpose.
- `/stories` is consulted **only to NAME** a story the container already proved exists. Zero or
  several candidates ⇒ still **PUBLISHED**, with the container id standing in for the media id
  and the account's story-tray URL (`metadata.storyMediaUnresolved`). A post that is genuinely
  live must never be reported failed.
- `findExistingPost` returns **null** for stories — it defers to the stronger container check.
- The published URL is `https://www.instagram.com/stories/{username}/{id}/`. **`/p/{id}` is a
  404 for a story.** The worker adds `channelUsername` to provider metadata **only** when
  `format === "STORY"`.

### Other invariants

- **No AI auto-image for a STORY.** The worker's media-required auto-generation is skipped: a
  story is the user's own media, and inventing one is the product publishing content nobody
  asked for. Media-less ⇒ the provider's own clear error.
  ⚠️ That is also why `mediaRequiredReason(platform, { isStory })` has its own STORY copy: the
  generic "enable AI image generation" remedy can never work for a story. Both worker call sites
  pass `isStoryTarget`; the non-story string is byte-identical (test-locked in
  [publish-recovery.test.ts](apps/worker/src/lib/publish-recovery.test.ts)).
- **A private/non-existent tagged account fails container creation for every channel at once.**
  It is PRE-write (duplicate-safe) and now surfaces as an actionable message naming the tags.
- **`post.update` CARRIES `format`** onto recreated targets. It used to select only `channelId`
  and recreate with `channelId + status`, so the post detail page's one-click "Add channel"
  silently republished a Story as a **REEL** (the provider's default). Pre-existing bug, fixed
  here. ⚠️ A KEPT target keeps **exactly** what it had — a null is the user's Reel, and
  promoting it to STORY would silently turn a Reel into a 24-hour story. Only a NEW channel on a
  story-MODE post gets STORY.
- 🔴 **Server story rules key on the story-MODE marker ONLY** — never on
  `targets.some(format === "STORY")`. `post.update`, `post.publishNow` and `bulk.bulkSchedule`
  all use `isStoryModeMetadata`. It first shipped with the OR, and a per-channel picker post (one
  Instagram channel set to Story beside a Facebook Page) then failed every Retry and every
  channel edit with "Stories can only be published to Instagram channels. Remove: <FB page>" —
  permanently, since the post page cannot remove channels. The provider already drew this line
  (`isStoryModePost` vs `isStoryFormat`); the API now agrees with it.
- A story is validated wherever it can be armed: `post.update` runs the check on channel
  replacement **or** whenever the update leaves the post scheduled (it was nested under
  `channelIds`, so scheduling a media-less story draft passed); `bulk.bulkSchedule` **skips and
  counts** a story without exactly one media (returns `skippedStories`, surfaced in the toast)
  instead of arming it to fail. `assertMediaForPlatforms` cannot cover this — it short-circuits
  on the default `aiImages: true`, and the worker never generates an image for a story.
- **`sanitizeFormatByChannelId`** filters the per-channel picker map at `post.create`. That map
  has ONE setter and is never pruned, so *attach video → pick Story → remove video → attach
  image → Publish* would have posted an image STORY from a normal post. Entries are DROPPED
  (the user never asked for that format), never rejected.
- **`metadata.instagramStory` is STRIPPED from the client passthrough.** `metadata` is
  `.passthrough()`, so without that a client could write the marker directly and skip every
  story check.
- **`content` may be empty** for a story on create AND update (Instagram displays no caption).
  `post.update` had `min(1)`, which made a note-less story impossible to reschedule.

### Analytics — a story lives 24 hours

- ONE at-age checkpoint, at **23h, tagged `24h`**. ⚠️ A flat 24h delay is measured from
  *enqueue*, so it always lands AFTER expiry — the capture fails, and at-age jobs rethrow
  (one-shot), burning all three attempts for nothing.
- `reconcileAtAgeCheckpoints` **skips STORY entirely**: an overdue story checkpoint is
  post-expiry by definition and would re-enqueue daily until the 45-day floor.
- **`excludeExpiredStoriesWhere`** ([story-analytics.ts](packages/queue/src/story-analytics.ts))
  is used by `scheduleAnalyticsSync`, `scheduleLongTailAnalyticsSync` **and**
  `analytics.triggerSync` — it lives in `packages/queue` for the same reason
  `insights-population.ts` does: both containers must agree.
  ⚠️ It states the NULL branch **explicitly**. `NOT: { format: "STORY", ... }` over a nullable
  enum is a NULL TRAP — nearly every existing target has `format IS NULL`, and a NOT over a
  NULL comparison yields NULL, which drops the row. That one predicate would have silently
  removed EVERY legacy target from both analytics passes, and tsc cannot see it.
- Reports `at_age` hides stories in the 7d/15d/30d windows (`pt.format IS DISTINCT FROM
  'STORY'` — **not `<>`**, which would drop NULL formats). A story has no checkpoint there, so
  it would render a permanent all-"—" row indistinguishable from a missed capture.
- **STORY captures declare `likes`/`comments`/`saved` UNAVAILABLE.** Meta lists those insight
  metrics for FEED/REELS only. An OMITTED key reads as *available* at every consumer, which
  would print a confident fake "0 likes" on every story row.
- The STORY metric ladder does **not** descend to `BASE_SET` — it carries `saved,likes,comments`,
  a certain `#100` for a story.
- ⚠️ **Meta `#10 "Not enough viewers for the media to show insights"` is a QUIET STORY, not a
  missing scope.** It is in `MISSING_SCOPE_CODES`, so every small account's stories would have
  raised a false "reconnect this channel" banner. `diagnoseMetaError` now returns no degradation
  for that message specifically.

### Compose UI

- Story mode shows only **Instagram** channels; Groups pills union only their **active Instagram**
  members; a group with none renders no pill.
- ⚠️ The platform filter is **IGNORED, not reset**, in story mode. The pills that clear it are
  hidden, so a leftover filter would empty the list unrecoverably — and resetting it would throw
  away the user's Post-mode filter when they switch back. The mode-switch handler resets
  **neither** it nor the unique-captions toggle (it first did both, after a `!channels` early
  return, so the same click did or didn't depending on query timing).
- The story blocker is rendered in the amber banner, not only in the buttons' `title` — a touch
  device never shows a tooltip, so both buttons were disabled with no visible reason.
- **🔴 Story mode does NOT survive a publish, and it is LOUD (2026-10-03).** Owner report: "I posted a
  reel but it went as a story." Server side a target gets `STORY` only from story MODE or the
  per-channel Reel/Story picker — both Compose state — and the create-success handler reset content,
  channels, media, captions and mentions but deliberately KEPT the mode ("someone posting a story
  usually has another to post") and never touched `formatByChannelId`. The only in-form cues were the
  small Post|Story tab, a muted 11px line and the button label. Now `setPostType("post")` +
  `setFormatByChannelId({})` run in `onSuccess` (before `removeTask`, so the persist effect cannot
  write a story draft on the way out), and story mode shows an amber banner above every card
  ("Story mode. This publishes a 24-hour story … not a reel or feed post") with a one-click
  **Switch to Post**. A draft saved IN story mode still restores as a story — that is the user's own
  in-progress choice, not a leak. Locked in [story-ui-contract.test.ts](apps/web/lib/story-ui-contract.test.ts)
  (the previous "keeps the mode" assertion was the bug, and was reversed).
- Hidden AND kept out of the payload: the per-channel Post Format card, unique captions, the
  carousel generator, "Create with AI", the AI image panel, the video cover. A cover already set
  in Post mode is **not even displayed** — showing it would promise something the publish drops.
- `youtubeBlockReason` is silenced in story mode (a story cannot target YouTube).
- Restored draft mentions are re-validated **entry by entry** — ⚠️ never by re-running the
  typed-input splitter over a joined string, which turns one stored `"bad name"` into two
  valid-looking mentions that tag the wrong accounts.
- The preview is a dedicated 9:16 `InstagramStoryPreview`, rendered **instead of**
  `PostPreviewSwitcher`, so the five `PostPreviewProps` copies and the switcher's explicit prop
  rebuild are untouched. Media goes through `PreviewMedia`; **no `poster`** is passed.
- Story badge on post-detail target rows and the Posts list; an empty note renders as
  "Instagram story", never a blank title. The post detail "Add channel" row offers Instagram
  channels only on a story post.

Tests: [instagram-story.test.ts](packages/social/src/__tests__/instagram-story.test.ts) (21),
[instagram-story-publish.test.ts](packages/social/src/__tests__/instagram-story-publish.test.ts) (20),
[instagram-story-analytics.test.ts](packages/social/src/__tests__/instagram-story-analytics.test.ts) (6),
[story-analytics.test.ts](packages/queue/src/__tests__/story-analytics.test.ts) (8),
[instagram-story-create.test.ts](packages/api/src/__tests__/instagram-story-create.test.ts) (19),
[instagram-story-router.test.ts](packages/api/src/__tests__/instagram-story-router.test.ts) (19),
[instagram-story.test.ts](apps/web/lib/instagram-story.test.ts) (13),
[story-ui-contract.test.ts](apps/web/lib/story-ui-contract.test.ts) (25).
Design: [docs/superpowers/specs/2026-09-15-instagram-stories-design.md](docs/superpowers/specs/2026-09-15-instagram-stories-design.md).

**Deployed to prod 2026-09-15** (PR #186, `b08f029`). Before merge the story analytics exclusion
was run against real Postgres (rolled-back transaction): null-format rows kept, a fresh story kept,
a 30h story dropped, and `IS DISTINCT FROM 'STORY'` valid on the enum column — while the rejected
bare `NOT` form really did drop a 5-day null-format row.

✅ **LIVE-VERIFIED on Instagram (owner, 2026-09-16):** stories publish end to end with tags, from
prod. Four tagged stories confirmed on `priyanshu123321123`. Two follow-ups came out of that
verification — the 9:16 canvas and Facebook Page stories — see the section below.

⚠️ **Tag NOTIFICATIONS are not ours to promise.** Meta documents `user_tags` on a story as
"mentioning users without a sticker" and promises a notification only for caption @mentions (and a
story has no caption); the API cannot create the app's @mention sticker at all. Instagram's own
Help Centre makes even in-app story mentions conditional: the recipient's "Who can @mention you"
setting, and a mention from someone they do not follow arriving as a MESSAGE REQUEST. Compose used
to claim "Instagram notifies them" — that promise was removed 2026-09-16; no Meta source supports
it. Do not re-add it.

## ⚡ Speed pass (2026-11-10) — what was changed, and what was already in place

Owner sent a 31-item "make the app fast" checklist. Each item was checked against the code first;
most were already in place. Changed in this pass (all measured or proven):

- **Content Studio code split** ([content-agent/page.tsx](apps/web/app/dashboard/content-agent/page.tsx)):
  Create (Content/Image), Repurpose, Bulk and Calendar load via `next/dynamic` with a skeleton.
  Compose (forceMounted, holds uploads) and the Posts list stay static. First Load JS 398 → 360 kB.
  ⚠️ The next ~120 KB is the base64 super-text fonts: `@postautomation/super-text` constants embed
  them and Compose imports the package for its zod schema. Splitting that touches the golden-gated
  burn path, so it was deliberately NOT done here.
- **Compose channel picker** rows are a memoized [ComposeChannelRow](apps/web/components/content-agent/ComposeChannelRow.tsx)
  with a stable `toggleChannel` callback and a `Set` lookup: typing a caption no longer rebuilds
  ~500 rows. Rows carry `content-visibility:auto` so off-screen rows skip layout/paint.
- [app/dashboard/loading.tsx](apps/web/app/dashboard/loading.tsx): route-level skeleton inside the
  dashboard layout, shown the moment a navigation starts.
- `loading="lazy" decoding="async"` on the grids that hold many images (media picker, editor
  uploads/templates, message attachments). Avatars and the Media page already had it.
- **`analytics.platformBreakdown`** is a `groupBy` count + one channel lookup instead of loading every
  published target (all columns, incl. metadata JSON) to count in JS. Same answer, proven by
  [platform-breakdown.e2e.test.ts](packages/api/src/__tests__/platform-breakdown.e2e.test.ts) on real
  Postgres against both the old and new code.
- **Indexes:** `PostTarget(channelId,status)` (the unique index leads with postId; Postgres never
  indexes FKs), `PostTarget(status,publishedAt)` (analytics passes), `Post(organizationId,createdAt)`
  (Posts list sort), `PostMedia(mediaId)`. Additive; `db push` applies them without a data-loss prompt.

Already in place (do not re-do): skeletons on 51 screens, React Query dedupe (staleTime 5s, no
refetch on focus), BullMQ for all slow work, gzip + 1-year immutable `_next/static` caching in nginx,
self-hosted Inter via next/font (one variable file, latin), `fetchT` timeouts on platform calls,
streamed Super Agent replies, paginated post/media/comment/monitoring lists, debounced server-side
searches (other search boxes filter in the browser), web/worker on the same box as Postgres.

**Not done — need an owner decision or data first:** CDN (DNS change; static files already cache a
year), Brotli (stock nginx:alpine has no module; gzip is on), load balancing (one box; `CRON_LEADER`
already prepares a second worker), OpenTelemetry / real-user monitoring — now covered by Sentry (see the Sentry section).
Redis caching and WebP thumbnails were built the same day — next section.

## 🖼️ WebP Media thumbnails + ⚡ Redis Insights cache (2026-11-10) — read before touching media-process, Media.thumbnailUrl, lib/cache.ts or analytics procedures

### WebP thumbnails
- Every image/video Media row gets ONE 512px WebP (`orgs/{org}/media/{id}/thumb_512_v1.webp`, q72),
  stored in **`Media.thumbnailUrl`**. Images: sharp `.rotate()` (EXIF) + cover crop, first frame of
  animations, never upscaled (a smaller image stays its size; the grid's object-cover crops it).
  Videos: one ffmpeg frame (input seek at 1s, then 0.2s for short clips, under `nice`) → same WebP.
  SVG and images over 60 MB are skipped. Code: [media-thumbnail.ts](apps/worker/src/lib/media-thumbnail.ts),
  the `thumbnail` op of [media-process.worker.ts](apps/worker/src/workers/media-process.worker.ts)
  (concurrency 3 → 2).
- **Outcome on `Media.metadata.thumbnail = {status: done|skipped|failed, at, …}`** via atomic jsonb merge
  (media-optimize writes the same column). Failed is written only on the final attempt.
- **Queued two ways, one job id `thumb:{mediaId}:v1`** ([media-thumbnail-jobs.ts](packages/queue/src/media-thumbnail-jobs.ts)):
  immediately from `upload.complete`, `/api/upload` and image.router (best-effort, never fails an
  upload); and by `scheduleMediaThumbnails` (worker cron, every 5 min, newest first, 40 per run) for
  every other creation path and the existing library. It selects rows with no current thumbnail whose
  status is not failed/skipped. Bump `THUMB_VERSION` to regenerate everything.
  Env: `MEDIA_THUMBNAILS_ENABLED=false` (kill switch), `MEDIA_THUMBNAIL_BATCH`.
- **UI:** Media page, media picker and editor uploads use `mediaThumbSrc()` ([media-thumb.ts](apps/web/lib/media-thumb.ts)):
  an http(s), non-video URL or null — never a video file in `<img>`. A video WITH a thumbnail renders
  an `<img>` + film badge instead of a `<video preload=metadata>` per tile; without one, the old video
  tile. Lightbox and publishing still use the original. Publishing never reads `Media.thumbnailUrl`
  (custom covers are `metadata.videoThumbnail`).
- Consumers that already used `thumbnailUrl ?? (video ? null : url)` (comments inbox, story insights,
  chat) now show a frame for videos too.

### Redis Insights cache
- [lib/cache.ts](packages/api/src/lib/cache.ts) + [cached-procedure.ts](packages/api/src/lib/cached-procedure.ts).
  **`cachedOrgProcedure`** = orgProcedure + a tRPC middleware that serves the result from Redis for
  **120 s**. Used on analytics `overview, engagement, dashboardStats, platformBreakdown, postsOverTime,
  perChannelStats, groupStats, postReports, storyInsights, reportPosts` (wiring locked in
  [insights-cache.test.ts](packages/api/src/__tests__/insights-cache.test.ts)). NOT on insightsHealth,
  postMetrics, recentActivity, campaignLabels, platformsInWindow, or any mutation.
- ⚠️ Only for READ-ONLY queries whose output depends on the org + input alone, never on the calling
  user. Key = `cache:analytics:{ctx.organizationId}:{version}:{tRPC path}:{sha1(raw input)}`.
- **Invalidation by per-org version** (`cache:analytics-ver:{org}`, [analytics-cache.ts](packages/queue/src/analytics-cache.ts)):
  bumped by the worker after a target is PUBLISHED and after every analytics snapshot write
  ([insights-cache-bump.ts](apps/worker/src/lib/insights-cache-bump.ts)), by Sync Now, and by
  **`insightsInvalidatingOrgProcedure`** mutations (channel connectWithToken/disconnect/bulkDisconnect/
  toggleActive, every channelGroup write, post create/update/delete, bulk delete/csvImport).
  Other changes show within 120 s.
- **Never in the way:** its own ioredis client (`commandTimeout` 250 ms, no offline queue, 1 retry —
  NOT the BullMQ connection, whose `maxRetriesPerRequest: null` would hang a request). Waits at most
  300 ms for the first connection (else the first requests after a restart always missed and a bump
  could be lost); after a failed wait it does not wait again for 10 s, so a Redis outage costs
  one 300 ms request, then nothing. Errors are never cached; results > 512 KB are not cached (Redis is
  `noeviction` and shared with BullMQ). superjson, so Dates/BigInt come back typed.
  Verified against a real redis-server: cold-start hit, TTL 120, bump recomputes, Redis down → falls through.
- Kill switch `ANALYTICS_CACHE_ENABLED=false` (web). Off under vitest unless a test sets it to "true".

## 🔧 Publish fixes 2026-11-10 — 5s Meta spacing, lost rate-limit retries, dead Meta sessions

Owner approved three changes the same day:

- **Facebook/Instagram stagger 10s → 5s** (`STAGGER_META_MS` in
  [publish-stagger.ts](packages/queue/src/publish-stagger.ts)). THREADS and X stay 10s. The
  `PUBLISH_STAGGER_<PLATFORM>_MS` env override still wins. Backstops are unchanged: graphFetch's
  usage-aware pacing and the rate-limit re-queue. If Meta throttles start appearing (`#4`, `368`), set
  `PUBLISH_STAGGER_FACEBOOK_MS=10000` / `_INSTAGRAM_MS` on BOTH web and worker. No code change needed.
- **Lost rate-limit retries are failed automatically.** A rate-limited target sits SCHEDULED with
  `rateLimitWaitMessage()` ("Rate-limited, retrying in Nmin") while its delayed job waits. If that job is
  lost, nothing ever touched the target again (7 such targets from 19 Oct). `failOrphanedRateLimitTargets`
  ([auto-healer.worker.ts](apps/worker/src/workers/auto-healer.worker.ts)) runs every auto-heal cycle.
  It acts only past the promised retry time + 30 min AND when no waiting/delayed/prioritized/active
  publish job names the target; if the queue can't be read, it does nothing. The write is conditional
  on the row being unchanged, and the result is FAILED (not "Needs check") because a rate limit is a
  refusal. ⚠️ Keep the worker writing the marker through `rateLimitWaitMessage`, or the sweep stops
  matching.
- **A dead Meta session stops further posts to that channel.** On a definite auth failure (190, e.g.
  460) that no refresh could fix, the publish worker writes `Channel.metadata.publishSessionDead =
  {at, fingerprint, platform, reason}` ([publish-session-dead.ts](packages/queue/src/publish-session-dead.ts),
  [dead-session.ts](apps/worker/src/lib/dead-session.ts)). It is an atomic jsonb merge; the token is
  never stored, only a sha256 fingerprint. Every later publish to that channel fails at guard 3c
  BEFORE any platform call, with "…ended this channel's session … Reconnect". `channel.list` returns
  `publishBlocked`, which shows a red "Reconnect to post" badge on the Channels page and "Reconnect" in
  Compose. A reconnect stores a new token, so the fingerprint stops matching (and the OAuth upsert
  also replaces metadata). FACEBOOK/INSTAGRAM only.
- Verified on a real Postgres 16: sibling metadata kept, record matches only the current token, raw
  token absent, the lost-retry sweep fails an overdue target. Tests:
  [publish-session-dead.test.ts](packages/queue/src/__tests__/publish-session-dead.test.ts),
  [rate-limit-orphan.test.ts](apps/worker/src/lib/rate-limit-orphan.test.ts), plus new blocks in
  `post-publish-claim-guard.test.ts` and `auto-healer-reaper.test.ts`. Both guard tests fail with the
  fix disabled.

## 🛟 Publishing never stops silently (2026-11-12) — read before touching deploy.sh's worker steps, the scheduled-post scan or /api/health/publishing

Owner ask after the 2026-11-10 incident (worker crash-looped ~33 h, 1,848 restarts, nothing published,
deploy green, website up, nobody told): "build robust where posting never fails". A post can still fail
on the platform's side (expired token, Meta refusal) — those were already surfaced per target. What
was missing was any signal that the **worker as a whole** had stopped. Four layers now cover it:

- **Heartbeat** ([publishing-health.ts](packages/queue/src/publishing-health.ts)): `publishScheduledPosts`
  writes `health:publish-scan` (epoch ms, 1 h TTL) **only after a scan completes** — inside the `try`,
  after the batch loop, never in `finally`. A dead, crash-looping or DB-less worker stops writing it.
  Verdict `evaluatePublishingHealth`: `down` = no heartbeat for 3 min / none / Redis unreadable;
  `delayed` = a post still SCHEDULED >10 min past its time; `unknown` = neither Redis nor DB readable.
  ⚠️ The heartbeat comes from the cron LEADER: with `CRON_LEADER=false` on every worker it never
  updates. Keep exactly one leader.
- **`GET /api/health/publishing`** (web; [publishing-health.ts](packages/api/src/lib/publishing-health.ts)):
  200 only when `ok`, else 503. Counts only, no user data. Reads are time-boxed at 2 s (the shared queue
  connection uses `maxRetriesPerRequest: null`, so an unbounded await hangs exactly when Redis is down);
  one verdict cached 30 s and shared by concurrent callers.
- **Deploy gate + automatic WORKER rollback** (scripts/deploy.sh): `save_worker_rollback_image` tags the
  RUNNING worker's image `<name>:rollback` before the build (only if it is running with 0 restarts — a
  broken worker is no rollback target); after the restart `gate_worker` → `verify_worker` requires the
  new container running, **RestartCount 0**, and a heartbeat **newer than the container's StartedAt**,
  within `WORKER_VERIFY_SECONDS` (180). On failure: prints 60 log lines, re-tags the rollback image to
  the compose image name, `up -d --no-deps --no-build --force-recreate` worker, re-verifies, and **fails
  the deploy either way** (red run). The website keeps the new build; migrations already ran (additive
  by convention). The Redis password reaches redis-cli via `REDISCLI_AUTH`, never argv. `cmd_rollback`
  is gated too. Exercised against a fake `docker` for: healthy, crash loop → rollback, running without
  a fresh heartbeat → rollback, no rollback image, `CRON_LEADER=false`. ⚠️ `update` runs the deploy.sh
  that was on disk before its own `git pull`, so the gate first applies on the deploy AFTER the one
  that ships it.
- **Alert email from the WEB process** ([publishing-alerts.ts](packages/api/src/lib/publishing-alerts.ts),
  started in [instrumentation-node.ts](apps/web/instrumentation-node.ts)): checks every 5 min (first at
  3 min), emails after **2 bad checks in a row** (a deploy blip never emails), repeats every 6 h while
  bad, one "resumed" email after. Recipients: every super admin + `PUBLISHING_ALERT_EMAIL` (comma list).
  State in memory on purpose (Redis may be the broken part). Off in dev, during `next build`
  (`NEXT_PHASE`), and with `PUBLISHING_ALERTS_ENABLED=false`. Both keys plumbed for web in compose.
- **Outside check**: [.github/workflows/publishing-monitor.yml](.github/workflows/publishing-monitor.yml)
  curls the endpoint every 15 min (two tries 60 s apart) and fails → GitHub emails. Catches the case
  where the web server itself is down. GitHub's schedule is best-effort and pauses after 60 days of
  no repo activity.
- **Banner for every user** ([publishing-status-banner.tsx](apps/web/components/layout/publishing-status-banner.tsx),
  rules in [publishing-banner.ts](apps/web/lib/publishing-banner.ts)): amber strip under the header when
  `down`/`delayed` ("your scheduled posts are safe and will go out automatically"); nothing for
  `unknown`, a failed fetch, or a non-JSON (nginx) answer. Polls once a minute while visible.
- Posts scheduled during an outage still publish automatically when the worker returns (the 30 s scan
  picks up every SCHEDULED post whose time has passed). There is deliberately **no "too late, skip"
  rule** yet — that is an owner decision (2026-11-11: 11 IG targets were held by hand instead).
- Tests: [publishing-health.test.ts](packages/queue/src/__tests__/publishing-health.test.ts),
  [publishing-health.test.ts](packages/api/src/__tests__/publishing-health.test.ts) (verdict reads,
  hung-Redis timeout, alert state machine), [publishing-banner.test.ts](apps/web/lib/publishing-banner.test.ts),
  [publishing-gate.test.ts](apps/worker/src/__tests__/publishing-gate.test.ts) (source locks on the deploy
  gate and heartbeat placement), plus heartbeat cases in `publish-cron.test.ts`.

## 🚨 Sentry error tracking (2026-11-10) — read before touching instrumentation*.ts, sentry-scrub or worker failure hooks

Off until `SENTRY_DSN` is set (`.env.prod`, web AND worker are plumbed in compose). With no DSN nothing loads:
the browser never downloads the Sentry chunk and the server never imports `@sentry/node`.

- **Packages: `@sentry/node` (server) + `@sentry/browser` (client), NOT `@sentry/nextjs`.** `@sentry/nextjs`
  peers on `next`, which made pnpm create a SECOND `next`/`next-auth` variant (two copies of next-auth =
  broken sessions). Check `pnpm-lock.yaml` still has one `next@14.2.35` variant after any Sentry upgrade.
- **Server:** `instrumentation.ts` (needs `experimental.instrumentationHook`) imports
  `instrumentation-node.ts` ONLY inside `if (process.env.NEXT_RUNTIME === "nodejs")` — the file is also
  compiled for edge, and an early return does not strip the import (build fails on `diagnostics_channel`).
  The default `OnUncaughtException`/`OnUnhandledRejection` integrations are removed (they can exit the process).
  tRPC route: each request is a `trpc <procedures>` transaction; only `INTERNAL_SERVER_ERROR` is reported,
  tagged `trpc.path` + `org`, user = id only.
- **Browser:** static pages cannot read runtime env, so `SentryLazyInit` fetches `/api/client-config` after
  idle, then lazy-imports `@sentry/browser` with `browserTracingIntegration` (page loads + Web Vitals = the RUM).
  `global-error.tsx` reports too.
- **Worker:** `initWorkerSentry()` in `apps/worker/src/lib/sentry.ts`; every worker's `failed` event reports
  ONLY on the final attempt or an `UnrecoverableError` (`shouldReportJobFailure`) — a retry that later
  succeeds is not an error. Process-level errors report; shutdown flushes (2s) before exit. No tracing (rate 0).
- **🔴 Nothing secret may leave the box.** ONE scrubber, `packages/queue/src/sentry-scrub.ts` (dependency-free,
  deep-imported by the browser), runs in `beforeSend`/`beforeSendTransaction`/`beforeBreadcrumb` everywhere:
  secret-named keys at any depth, `access_token=`/`client_secret`/Bearer/OAuth values, OAuth `code`/`state`
  ONLY in query strings (so Meta's `"code":190` stays readable), known key shapes (EAA…, sk-…, enc:v1:…);
  request cookies/headers/body dropped; user reduced to id. `sendDefaultPii: false`. No lookbehind regex
  (old Safari cannot parse one). Tests: sentry-scrub.test.ts, apps/worker/src/lib/sentry.test.ts.
- Env: `SENTRY_DSN`, `SENTRY_ENVIRONMENT` (default production), `SENTRY_TRACES_SAMPLE_RATE` (web, default 0.1).
  Release = `NEXT_PUBLIC_COMMIT_HASH` (= deploy.sh's short `COMMIT_HASH`).
- **Source maps (added same day):** only when `.env.prod` has `SENTRY_AUTH_TOKEN` (+ `SENTRY_ORG`,
  `SENTRY_PROJECT`, optional `SENTRY_URL`). deploy.sh reads those keys itself (`env_file_value`, never
  sourced or echoed) and sets the build arg `SENTRY_SOURCEMAPS=1` → next.config sets webpack
  `devtool: "hidden-source-map"` (no `sourceMappingURL` in the js) → Dockerfile.web runs
  [sentry-sourcemaps-prepare.sh](scripts/sentry-sourcemaps-prepare.sh): `sentry-cli sourcemaps inject`
  (debug ids into .next/static + .next/server) then MOVES every `.map` out of `.next` to
  `/app/sentry-sourcemaps` — 🔴 a map left under .next/static is served publicly at /_next/static (verified:
  404 after the move). After the build, `upload_sentry_sourcemaps` uploads from a throwaway
  `docker compose run --rm web` with the token passed by env NAME, so it never enters an image layer or
  the runtime container (not in the web `environment:` allowlist). Upload failure is a warning, never a
  failed deploy (log: /tmp/sentry-sourcemaps-upload.log on the box). Rollback builds skip maps. Adds ~50MB
  to the web image. No token ⇒ the build is unchanged.
- Verified locally against a fake Sentry endpoint: worker final failures arrive scrubbed, retryable ones do
  not; `next start` sends tRPC transactions, a `/login` pageload with LCP/TTFB, and scrubbed errors.

## 🗑️ DELETE FROM FACEBOOK / INSTAGRAM (2026-11-05) — read before touching platform-delete or `PostTarget.platformDeletedAt`

Owner: "build facebook and instagram post delete which is posted from post automation". Deletes the LIVE
post for targets PostAutomation published — never anything posted directly on the platform.

- **UI:** post page → per channel "Delete from Instagram/Facebook" + a "Delete from Facebook/Instagram (N)"
  button for the whole post; Content Studio → Posts list → tick posts (only rows with a published FB/IG
  channel get a checkbox) → "Delete from Facebook/Instagram". Both behind a confirm dialog. Both poll while
  a request runs. A deleted channel shows "Deleted from platform", its View link and comments are hidden.
- **Graph (docs re-checked 2026-11-05):** Facebook `DELETE /{page_post}` (composite) or `/{video-id}` (a
  video publish stores the bare Video id) with the Page token — `pages_manage_posts`, already approved.
  Instagram `DELETE /{ig-media-id}` with the user token — added by Meta **2025-12-03**, needs
  **`instagram_manage_contents`** (NEW, requested since this change, **needs App Review**; app-role
  accounts get it on reconnect). Supports feed, reels, stories, whole carousels; NOT ads or a single
  carousel item (subcode 2207073). The scope was verified recognised on BOTH apps' live login dialog
  (302; a bogus scope 500s) before being added — **never add a scope without that check**.
- **Flow:** `post.deleteFromPlatforms({postId, targetIds?})` / `bulk.deleteFromPlatforms({postIds ≤100})` →
  [platform-delete-request.ts](packages/api/src/lib/platform-delete-request.ts): org-scoped through the
  PARENT post, ≤1000 targets per request, atomic claim (`claimTargetsForPlatformDelete`), one job per
  target on the `platform-delete` queue (jobId `pdelete:{targetId}:{requestMs}`, spaced 1.5s) →
  [platform-delete.worker.ts](apps/worker/src/workers/platform-delete.worker.ts) (concurrency 2) →
  [lib/platform-delete.ts](apps/worker/src/lib/platform-delete.ts) → provider `deletePublishedPost`
  (never throws) → [utils/platform-delete.ts](packages/social/src/utils/platform-delete.ts) classifier.
- **State:** `PostTarget.metadata.platformDelete = {status queued|deleting|deleted|not_found|failed, requestedAt,
  requestedBy, message, finishedAt}` via ATOMIC jsonb merge only
  ([platform-delete-state.ts](packages/queue/src/platform-delete-state.ts)); a confirmed delete also sets
  **`PostTarget.platformDeletedAt`** (new nullable column). **Status stays PUBLISHED** so history and
  Insights are kept. A queued/deleting record older than 30 min is treated as lost and can be asked again.
- **Deleting is idempotent**, so unknown outcomes (network, 5xx, throttle codes 1/2/4/17/32/341/368/613,
  is_transient) are retried by BullMQ (3 attempts, 30s exponential) and only the final attempt records a
  failure. The FB provider calls graphFetch with `retries: 0` — the worker owns retries.
- 🔴 **`#100/33` is NOT "deleted"** — Meta uses it for "doesn't exist" AND "can't be loaded due to missing
  permissions". It becomes `not_found` (amber, retryable) and never sets `platformDeletedAt`.
- The worker checks the channel's recorded `grantedScopes` first and names the missing permission without
  calling Meta. An IG story with `storyMediaUnresolved` (only its container id is stored) is refused.
- **Skipped once deleted:** every analytics pass (6-hourly, long-tail, FB budget pass, at-age reconcile,
  Sync Now) filters `platformDeletedAt: null`, and analytics-sync returns early for an already-queued
  at-age job; delayed first comments are abandoned; the Comments inbox hides the post.
- Tests: [platform-delete.test.ts](packages/social/src/__tests__/platform-delete.test.ts),
  [platform-delete.test.ts](apps/worker/src/lib/platform-delete.test.ts),
  [platform-delete-request.test.ts](packages/api/src/__tests__/platform-delete-request.test.ts),
  [platform-delete-view.test.ts](apps/web/lib/platform-delete-view.test.ts), and the **real-Postgres**
  [platform-delete-state.e2e.test.ts](packages/api/src/__tests__/platform-delete-state.e2e.test.ts)
  (`LIVE_E2E=1`; verified 2026-11-05 on Postgres 16: claim scope, stale re-claim, sibling metadata kept,
  platformDeletedAt stamped in UTC).
- ⏳ **Not yet proven live:** no real Graph delete has been run from prod. Facebook should work for any
  channel whose token is valid; Instagram only for accounts reconnected by an app-role user until Meta
  approves `instagram_manage_contents`. Update this line after the first real delete.

## 📊 STORY INSIGHTS — Insights → Stories tab (2026-11-05) — read before touching story analytics

Owner ask: "add feature for story posted insight". **Insights → Stories** (`?tab=stories`,
[StoriesTab.tsx](apps/web/components/analytics/StoriesTab.tsx)) lists every story published through
PostAutomation (last 24h/7d/30d/90d, Instagram/Facebook filter) with views, reach, replies, shares,
taps forward/back, exits, next-story swipes, profile visits, follows and link clicks, plus a
"Refresh live stories" button (`analytics.triggerSync({days:2})`) and a CSV export (`toCsv`).

- **Capture** ([instagram-story-insights.ts](packages/social/src/utils/instagram-story-insights.ts)):
  `replies`/`navigation`/`total_interactions` were already in the STORY metric set and were being
  DROPPED; they now ride on `SocialAnalytics.story`. Two extra best-effort calls run ONLY for a STORY
  and ONLY after the core set succeeded: `metric=navigation&breakdown=story_navigation_action_type`
  (tap_forward/tap_back/tap_exit/swipe_forward — Meta documents upper case, returns lower case) and
  `metric=profile_visits,follows,link_clicks`. ⚠️ Never merge either into the core call: /insights is
  all-or-nothing, and Meta warns a breakdown mixed with an unsupported metric is "An unknown error".
  A failed extra costs only itself (never throws, never degrades). `#10 "Not enough viewers"`
  (under 5 viewers) sets `story.notEnoughViewers` — a quiet story, not a broken channel.
- **Storage:** `AnalyticsSnapshot.metadata.story` via `buildSnapshotMetadata` (an empty object is
  dropped so non-story rows stay byte-identical). `shouldWriteSnapshot` also writes when ONLY the
  story numbers moved — otherwise rising exits on flat views would never be saved.
- **API:** `analytics.storyInsights({days, platform?})` (orgProcedure, scoped via
  `post.organizationId`; newest 500 rows with the true `total` + `truncated`). Pure rules in
  [story-insights.ts](packages/api/src/lib/story-insights.ts): newest CLEAN snapshot (same
  clean-first rule as Reports), unreported metric ⇒ `null`, statuses `measured | pending |
  low_viewers | reconnect | not_available` (every Facebook story — Meta has no per-story metrics),
  `final` when the 23h `windowTag:"24h"` checkpoint exists. Thumbnails: an image's url or a
  video's `thumbnailUrl` only — never a video file into `<img>`.
- Stories published before this shipped have views/reach/shares but no taps/exits/profile numbers
  (those render "—"). Capture cadence is unchanged: publish snapshot, the 6-hourly pass while live,
  and the 23h checkpoint; nothing can be read after 24h.
- Tests: [instagram-story-insights.test.ts](packages/social/src/__tests__/instagram-story-insights.test.ts),
  the extras block in [instagram-story-analytics.test.ts](packages/social/src/__tests__/instagram-story-analytics.test.ts),
  [story-insights.test.ts](packages/api/src/__tests__/story-insights.test.ts),
  [story-insights-view.test.ts](apps/web/lib/story-insights-view.test.ts), plus story cases in the
  snapshot-dedup / snapshot-metadata suites.

## 📖 FACEBOOK Page stories + the 9:16 STORY CANVAS (2026-09-16) — read before touching story media or the FB publish path

Two owner reports, one change: Instagram stories were **cropped on phones** (caption cut off at
both ends) while the same story looked fine on instagram.com, and Facebook had no story support at
all — worse, a FACEBOOK target carrying `format: "STORY"` silently published an ordinary **feed
post**, because `FacebookProvider` read `metadata.format` nowhere.

### The crop: we were making Meta decide

Meta does NOT normalise an organic story. Its own spec says only *"Aspect ratio: We recommended
9:16 to avoid cropping or blank space"* — naming both outcomes and promising neither. So each
client resolved our non-9:16 upload differently: the phone app fills (crops the long edge), the web
viewer fits. Posting the same photo by hand looks right because the Instagram app's composer IS a
9:16 canvas — what it uploads is the rendered frame, not your file.

**The fix is renderer-agnostic: an exactly-9:16 asset is a fixed point for BOTH fill and fit.** We
compose one — content contained, padding filled with a blurred, darkened copy of the image (owner's
choice; it is what the app does) — and nothing is left for any client to crop.

- **Geometry is pure and shared**: [story-fit.ts](apps/worker/src/lib/story-fit.ts) — `1080x1920` as
  a CONSTANT (Meta's ads guidance allows only a 1% ratio tolerance, so deriving it from the source
  re-opens the divergence), even integers everywhere (libx264/yuv420p rejects odd dimensions), and
  `needsStoryFit` with a **0.5% tolerance** so an already-correct story is passed through UNTOUCHED
  and its publish stays byte-identical.
- **Images**: [story-render.ts](apps/worker/src/lib/story-render.ts) (sharp — ALREADY a worker
  dependency, so no Dockerfile change and no quirk-#10 exposure) + [story-media.ts](apps/worker/src/lib/story-media.ts).
  ⚠️ `.rotate()` is mandatory: sharp reports PRE-rotation dimensions, so a phone photo would
  otherwise be planned as landscape and render sideways.
- **Video padding rides INSIDE the existing watermark encode** — `storyCanvas` on
  [video-overlay.ts](apps/worker/src/lib/video-overlay.ts), splicing
  [buildStoryCanvasFilter](apps/worker/src/lib/story-render-args.ts) into the FRONT of its graph.
  🔴 A second ffmpeg pass per target is the **2026-08-07 incident** (per-target re-encode pegged the
  4-core box and turned 22 of 39 targets into false FAILEDs). One download, one encode. The filter
  is **expression-based** (`force_original_aspect_ratio`), never probed pixels, because ffmpeg
  auto-rotates on decode and probed numbers describe the pre-rotation frame.
- **Where it runs**: the publish worker, after the overlay block and before the AI-image block —
  the one place where story-ness, platform, `mediaTypes` and a mutable `mediaUrls` coexist. The
  PROVIDER is untouched, so every byte-identity lock stays green unedited.
- ⚠️ **FAIL OPEN, always.** `ensureStoryImageUrl` returns the ORIGINAL url on any error. A throw
  here would land inside the publish `try`, where `classifyError` can route it into the
  token-refresh **re-publish** branch — a documented duplicate-post vector.
- ⚠️ **DETERMINISTIC S3 key + HeadObject short-circuit** (`storyfit/{org}/{mediaId}-1080x1920-v1.jpg`).
  Story mode fans ONE image out to many accounts at concurrency 10; a random key would mint an
  object per channel per attempt. Keep the `.jpg` — `instagram.provider.ts` sniffs video by URL
  EXTENSION first.
- **Format gate**: a non-JPEG image is re-rendered for INSTAGRAM only ("JPEG is the only image
  format supported"); Facebook photo stories accept png/gif/bmp/tiff, so a correct-aspect PNG is
  left alone there.
- 🔴 **Reshaping keys on `publishesAsStory` (format STORY **and exactly one media**), never on the
  format label alone.** `instagram.provider.ts` sends anything longer than one media to
  `publishCarouselPost`, so a legacy per-channel-picker post — Post mode, one Instagram channel set
  to "Story", two attachments — publishes an ordinary CAROUSEL; padding those slides would silently
  change what the user published. Facebook stories only come from story MODE (media capped at 1),
  so it is a no-op there.
- **Known gap, now LOUD**: a story VIDEO skips padding when the overlay itself is skipped — over
  `VIDEO_OVERLAY_MAX_MB` (250) or `VIDEO_OVERLAY_ENABLED=false`. The worker logs
  `story 9:16 canvas NOT applied` in every such case (url identity is the exact signal, since
  `processVideoOverlay` returns a new URL whenever it ran). Large source videos are normally
  already 9:16.
- **Backdrop blur runs at 1/4 canvas size and scales back up** — a full-resolution `gblur` measured
  ~3.2× the filter cost per target, for an indistinguishable result, on the box that is also
  serving the media to Meta.

### Facebook Page stories

**Permissions we ALREADY hold cover this** (`pages_manage_posts`, `pages_read_engagement`,
`pages_show_list`) — no App Review, no scope change, **no forced reconnect** of the ~1,300 Meta
channels. The one condition we cannot check is the per-user, per-Page **CREATE_CONTENT task**; a
Page connected by a moderator publishes feed posts but fails here, so that failure is named rather
than reported as a media problem.

| | flow |
|---|---|
| **Photo** | `POST /{page}/photos?published=false` → `photo_id` → `POST /{page}/photo_stories {photo_id}` |
| **Video** | `POST /{page}/video_stories upload_phase=start` → `{video_id, upload_url}` → POST to **rupload.facebook.com** with headers `Authorization: OAuth <page token>` + `file_url` → `POST /{page}/video_stories {video_id, upload_phase:"finish"}` |

- ⚠️ The upload host is **not** graph.facebook.com and takes the source as a **header**, not a body
  field. It deliberately does not go through `graphFetch` (that is Graph's rate-limit/backoff path)
  and not through `fetchT` (documented for connect-sized budgets; Meta's pull can outlast one).
- 🔴 **DUPLICATE PREVENTION — the uploaded media id is the story's identity.** A Facebook story has
  no caption and is not on the `published_posts` edge, so the caption reconciliation every other FB
  path relies on cannot work. The media id is checkpointed via `onCheckpoint` BEFORE the story is
  created (**FATAL, never best-effort** — same reasoning as the IG container), and a retry asks
  `GET /{page}/stories` whether a story already carries THAT media id. ⚠️ An unreadable listing
  **throws**: "I could not check" must never be treated as "nothing was published".
  Facebook deletes an unpublished photo after ~24h, so past that window the media is re-uploaded.
- **NO TAGGING.** Meta's Page Stories API documents exactly `photo_id` for photo stories and
  `video_id`/`upload_phase`/`is_ai_generated` for video stories — no tag, mention or sticker
  parameter, while the Instagram reference documents `user_tags` for stories explicitly. Compose
  therefore shows the Tag people card **only when an Instagram channel is selected**. The one
  unproven avenue: `POST /{page}/photos` (story step 1) does document `tags` with `tag_uid` — a
  numeric USER id, not a username — but whether it survives into a story is undocumented and
  unprobed. Do not ship FB tagging on the Instagram precedent.
- 🔴 **The story route is UNCONDITIONAL, and a media-less story THROWS.** Gating it on
  `mediaUrls?.length` let a media-less story fall through to the TEXT branch, which publishes the
  story's private note as a permanent PUBLIC Page post. Caught in review before shipping.
- ⚠️ **A story is never reconciled by caption.** `findExistingPost` returns null for stories and
  `resolveUnknownPublish` looks the story up by its checkpointed media id — caption matching on
  `published_posts` can only ever return an unrelated Page post that happens to share the note text.
- ⚠️ **A 5xx or an unparseable body is UNKNOWN, not failed.** It raises `AmbiguousPublishError`
  (after asking the listing), because a definite-failure verdict makes the target re-claimable and
  the retry publishes a SECOND story.
- ⚠️ The adoption listing is **narrowed by `since`** (the checkpoint's own timestamp, minus the
  reconcile skew) and follows up to `FB_STORY_LIST_MAX_PAGES`; running out of pages **throws**
  rather than reporting "not published". These Pages post stories from the phone all day, so an
  unfiltered first page is not an answer.
- **Analytics: publish-time snapshot only.** At-age checkpoints are SKIPPED for a Facebook story
  (`skipAtAgeCheckpoints`): v25.0 removed `PAGE_STORY_IMPRESSIONS_BY_STORY_ID*` in favour of names
  whose reference page 404s, and one invalid metric name 400s the whole insights call. Scheduling
  is otherwise free — `story-analytics.ts` keys on FORMAT, not platform, so the 24h expiry
  exclusion already covers Facebook stories.

### UI

⚠️ **Tags are dropped from the payload, the preview and the draft the moment the last Instagram
channel is deselected** (`effectiveStoryMentions`), while the typed state is KEPT so re-selecting
Instagram restores it. Otherwise a Facebook-only story still carried tags nothing could deliver.

Story mode now offers Instagram accounts AND Facebook Pages (`isStoryChannel` /`STORY_PLATFORMS`),
groups union both, and `validateStoryPost` names anything else ("Instagram or Facebook"). The story
preview renders the **blurred fit** the pipeline actually produces — previously it showed
`object-contain` on a plain dark frame while the publish handed Meta the raw URL, so preview and
publish disagreed about framing. Tagging copy is Instagram-scoped.

Tests: [story-fit.test.ts](apps/worker/src/lib/story-fit.test.ts) (12),
[story-render.test.ts](apps/worker/src/lib/story-render.test.ts) (6, real pixels),
[story-render-args.test.ts](apps/worker/src/lib/story-render-args.test.ts) (6),
[story-media.test.ts](apps/worker/src/lib/story-media.test.ts) (8),
[story-fit-wiring.test.ts](apps/worker/src/__tests__/story-fit-wiring.test.ts) (11),
[facebook-story.test.ts](packages/social/src/__tests__/facebook-story.test.ts) (14),
[facebook-story-publish.test.ts](packages/social/src/__tests__/facebook-story-publish.test.ts) (9).

## 🖼️ Custom uploaded THUMBNAILS for reels/videos (2026-09-01) — read before touching a video publish path

Users upload a cover image per video on the Compose tile; it is applied wherever the
platform supports one. **Absent a cover, every request is byte-identical** — the gate
that keeps the frozen IG/FB publish paths honoured.

| platform | mechanism | cost |
|---|---|---|
| **Instagram REELS** | `cover_url` on the media container | **zero extra calls** — Meta cURLs it exactly as it already cURLs `video_url`; no new permission (`instagram_content_publish` covers it), no API-version bump |
| **Facebook** | `POST /{video-id}/thumbnails` (multipart, `is_preferred=true`) AFTER publish | +1 call per video with a cover |
| **YouTube** | `thumbnails.set` after upload | +1 call; **NO new OAuth scope** — `youtube.upload` already authorizes it |
| **X/Twitter** | impossible on any API tier | picker not shown |

- ⚠️ **IG `cover_url` is REELS-ONLY and the gate is on the RESOLVED `media_type`, never
  on "is this a video".** On a STORIES container it 400s container creation and fails
  the WHOLE publish. Carousel children never reach this branch (`publishCarouselPost`).
- ⚠️ **FB's `/videos` `thumb` param takes RAW BYTES, not a URL** — it cannot ride the
  >64MB `file_url` urlencoded body, and converting that to multipart would change the
  frozen large-video call shape. The separate `/{video-id}/thumbnails` edge avoids it.
- 🔴 **BOTH post-publish steps NEVER THROW, and that is load-bearing.** The video is
  already live when they run; an escaping error fails the job and BullMQ re-uploads —
  publishing a **DUPLICATE**. That is the 2026-08-18 duplicate-post class reached from
  a new direction. YouTube is the sharper case: it has no `findExistingPost`, so a
  throw there really would duplicate. Both image fetches are time-bounded so a
  cosmetic step cannot hold a publish-worker slot.
- **SECURITY — only a `mediaId` crosses the wire.** `post.create` runs
  `assertMediaOwned`, requires `image/*`, requires an http(s) URL, and resolves the
  public URL **server-side**. A client-supplied URL would be an SSRF/exfil vector
  because Meta and Google FETCH it. The inner zod object is **strip-mode** (the
  `.passthrough()` is on the OUTER object), so a `url` sent alongside `mediaId` is
  discarded at parse, and the raw client key is stripped before the DB write.
  ⚠️ IG's `access_token` travels in the JSON **body**, so `cover_url` cannot exfiltrate
  it via a query string — verify that stays true if the container call is ever rewritten.
- ⚠️ **ONE cover per post, on `Post.metadata.videoThumbnail`, NOT keyed by mediaId.**
  Super-text and media-optimize create DERIVED Media rows and repoint `PostMedia`, so a
  mediaId-keyed lookup misses at publish time. It also matches the platforms: a reel, an
  FB video and a YouTube upload each have exactly one cover.
- **YouTube specifics:** 2MB API cap (its own UI allows more — guarded client AND
  server side); a 403 almost always means the channel is **not phone-verified**
  (youtube.com/verify) and Google returns no distinct reason code, so the log names the
  likely cause; **Shorts feeds IGNORE custom thumbnails** — the image shows in the
  channel grid and search only.
- **🖼️→✅ SMART FIT, not refusal (2026-09-02, PR after owner report "thumbnail must work as
  intended").** The first release HARD-REFUSED any image >2MB ("Thumbnail is too large") — phone
  photos are routinely 3–8MB, so the picker was unusable; and non-JPEG/PNG (HEIC from iPhones —
  `accept` is advisory on mobile) died server-side with an opaque allowlist error. Now
  [thumbnail-image.ts](apps/web/lib/thumbnail-image.ts) fits the image CLIENT-SIDE before upload:
  decode (`createImageBitmap`, so Safari handles HEIC) → **center-crop to the video's own aspect**
  (reuses the probed `videoAspect`, only when the tile IS `firstVideoUrl` — never guesses) →
  downscale to 1920 long edge → JPEG quality ladder until ≤2MB. Geometry/decisions are PURE and
  tested ([thumbnail-image.test.ts](apps/web/lib/thumbnail-image.test.ts)); an already-fitting
  JPEG/PNG passes through **byte-identical**. Zero server load — the server only ever receives a
  ≤2MB JPEG/PNG, and post.create's validation is unchanged. Verified in a real browser against the
  real upload path: 9.7MB 4000×3000 landscape + 540×960 reel → 1080×1920, 1.1MB, attached, draft
  carries the right `metadata.videoThumbnail`. Transparency flattens to WHITE (JPEG has no alpha).
- **🖼️→✅ The set cover is VISIBLE, not just toasted about (2026-09-02, second batch).** Owner:
  "we can never see what thumbnail was set … and see it in preview". Three additions, all locked in
  [thumbnail-ui-contract.test.ts](apps/web/lib/thumbnail-ui-contract.test.ts): (a) a tile with a
  cover renders the PROCESSED cover image as its visual (`src={item.thumbnail.url}` — an image URL,
  safe under the classifier rules) with a corner film badge instead of the full scrim; (b) a
  **"Cover ✕" chip** (top-LEFT; the tile's own X is top-right) removes ONLY the cover, keyed on the
  tile URL like every other cover write; (c) the cover threads into the Post Preview as the video's
  **`poster`** — `videoPosterUrl` on `PostPreviewProps`, using the SAME `postMedia.find((m) =>
  m.thumbnail)` rule as post.create so preview and publish agree. ⚠️ **PostPreviewSwitcher rebuilds
  `previewProps` from an EXPLICIT field list** — a new PostPreviewProps field must be added to its
  destructure + rebuild or it silently drops (this bit during the build: poster reached every
  preview component but not the switcher). `PreviewMedia.poster` applies ONLY on video branches
  (image branch ignores it, so callers pass it unconditionally); on the local-blob branch it
  replaces the dark placeholder with the cover image.
- **📺 "Thumbnail not applied on YouTube Shorts" (owner report 2026-09-02) — TWO separate causes,
  neither a code bug.** Prod worker log showed the real one: `thumbnails.set` → **403
  `youtube.thumbnail/forbidden` "The authenticated user doesn't have permissions to upload and set
  custom video thumbnails"** = the connected channel is **not phone-verified** (youtube.com/verify;
  the log line names this). The never-throw rule correctly skipped the cover and kept the video
  live. Separately, even on a verified channel the **Shorts FEED ignores custom thumbnails**
  (channel grid + search only) — the tile tooltip now says so. Facebook's thumbnail succeeded on
  the same publish, proving the pipeline. Remedy = verify the channel's phone, reconnect nothing.
- **🔴→✅ The FALSE "That video was removed while the cover was uploading" toast (2026-09-02).**
  The write-back read a `landed` flag **mutated inside the `setPostMedia` updater** and checked it
  synchronously after dispatch. React runs an updater eagerly ONLY when that hook's queue is empty
  — with any other update in flight the flag was still `false` at the check, so the user saw the
  failure toast while the cover HAD attached (screenshot-reported: tile visibly present, toast
  claiming it was removed). Now: existence is read post-await from **`postMediaRef`** (a render-body
  mirror — deliberately NOT a `[postMedia]`-keyed effect, per the OOM dep rule) and the updater
  stays pure. **Never read back a side effect from inside a React state updater** — contract-locked
  in thumbnail-ui-contract.test.ts (`landed = true|false` banned, mirror + purity asserted).

### ⚠️ Three UI defects an adversarial review caught BEFORE shipping — do not reintroduce

All three silently lose an explicit user input while reporting success, which is the
worst failure shape for a publishing product. Locked by
[thumbnail-ui-contract.test.ts](apps/web/lib/thumbnail-ui-contract.test.ts).

1. **The cover upload armed no in-flight flag**, so both submit guards passed
   mid-upload and the post published WITHOUT the cover while the success toast still
   fired — unrecoverable for an IG Reel, whose cover cannot be changed after publish.
   Fixed with ONE shared `mediaBusy` predicate feeding all three gates (wake lock /
   beforeunload, submit, save-as-draft) so a future upload path cannot desync them.
2. **The post-await write-back used the array INDEX.** The tile X-button re-indexes
   with `filter((_, i) => i !== idx)`, so a cover could land on the WRONG tile — or
   none — and still toast success. Now keyed on a tile URL captured at pick time, with
   an explicit "not attached" message. The picker is **disabled while that tile's video
   is uploading**, which is what keeps the URL stable (`startAutoUpload` swaps a tile's
   `blob:` url to the durable S3 url on completion).
3. **A restored draft's cover mediaId bypassed the `verifyIds` reconciliation**, so a
   deleted cover killed the ENTIRE post with an opaque FORBIDDEN and no affordance to
   clear it. Cover ids are now verified and stripped like any other media id.

Tests: [video-thumbnail.test.ts](packages/social/src/__tests__/video-thumbnail.test.ts) (8),
[video-thumbnail-post-create.test.ts](packages/api/src/__tests__/video-thumbnail-post-create.test.ts) (7),
[thumbnail-ui-contract.test.ts](apps/web/lib/thumbnail-ui-contract.test.ts) (8).

## 🏋️ LOAD-READINESS VERDICT for the multi-user surge (measured 2026-08-31)

Owner asked: can the platform take multiple people posting thousands of posts/day, including
500MB+ videos, without failures — and is the Retry-duplicates incident closed? **Verdict: yes
at the stated scale, with four documented ceilings.** Everything below was MEASURED on prod,
not inferred.

- **✅ Retry can no longer multi-post — verified at every layer on the live box.**
  `buildPublishClaimWhere` + `ambiguousAt` exclusion present in the deployed worker,
  `pubnow:{targetId}:{bucket}` jobId + ambiguous/PUBLISHING refusal in the deployed api.
  Since the fix (2026-08-18): **0 targets parked ambiguous, 0 duplicate platform post ids,
  0 targets accrued any retry.** ⚠️ `max(retryCount) = 4789` looks alarming — it is a
  **2026-04-08 artifact** of the pre-fix retry loop (target FAILED, untouched since). Do not
  re-investigate it.
- **🔴 THE REAL RISK WAS DISK, and it was Docker, not media.** The 157GB disk sat at **83%
  (26GB free)** — days from full under heavy video upload, and disk-full takes Postgres down
  (shared volume). `docker system df` showed **build cache 77GB (0 in use) + stale image
  layers ~73GB = ~150GB reclaimable**; MinIO media was only **28GB**. Pruned live →
  **37% used, 95GB free** (7 running containers untouched; image prune never removes layers a
  container references). **`deploy.sh` now self-caps**: `docker builder prune -f
  --keep-storage 20GB` + `docker image prune -f` after each deploy, best-effort. First deploy
  after a full cache prune rebuilds from scratch (slower once); keep-storage retains the hot
  cache thereafter.
- **Throughput ceilings (defaults confirmed live — every tunable unset ⇒ code default):**
  publish worker concurrency 10, limiter 10/5s ⇒ **~7,200 target-jobs/hour**. Thousands of
  posts/day, even ×5 channel fan-out, is well inside that. ⚠️ **A single scheduled wave over
  ~3,600 targets outlasts the 30-min watchdog** on its tail (post flips PUBLISHING at cron
  pick-up; queued-but-unclaimed targets don't write `updatedAt`). Spread big schedules, or
  raise `PUBLISH_LIMITER_MAX` (env-only, plumbed).
- **500MB+ videos are the CHEAP case for the worker, by design:** browser→S3 multipart is
  direct (web process untouched); IG/FB publish by URL-pull with **>250MB skipping the
  watermark overlay entirely** (zero ffmpeg); YT/X/LI stream under the heavy lane
  (3 concurrent, excess defers); only **>950MB** gates on the optimize rendition.
  ⚠️ Residual: an OUT-OF-SPEC ≤950MB video (HEVC/PCM) can publish its original before the
  concurrency-1 optimize pass produces the rendition → platform may reject with an actionable
  error. A spec problem, not a load problem; the >950MB gate already covers the worst files.
- **Redis (512MB, noeviction) arithmetic:** measured 27MB used / 2,348 keys with queues
  drained. At-age checkpoints keep `targets/day × 53` delayed jobs alive steady-state
  (24h+7d+15d+30d lifetimes) ≈ ~1KB each ⇒ **~4–5k targets/day sustained approaches the
  512MB cap** (~2k/day ≈ ~100MB: fine). If sustained volume crosses that, raise redis
  `--maxmemory` in compose (needs redis recreate — do it in a quiet window) and watch
  `INFO memory`.
- **Publish-report email**: one per POST via Google Workspace SMTP, whose cap is ~2,000
  msgs/day. At thousands of posts/day emails will throttle — **publishes are unaffected**
  (send is try/catch'd), the reports just stop arriving. Batching/digest is the fix if it
  matters.
- **Meta quota headroom is large**: external-post ingestion off freed ~250k Graph calls/day,
  and the publish path self-throttles on the shared `usageCache` (uncapped 60s sleeps at
  ≥95% app usage) — the protection that makes analytics volume, not publish volume, the thing
  to keep small.

## Publish pipeline speed/fairness + exact-time scheduling (2026-07-18 PR #131 + 2026-07-20 Phase 2) — read before touching the publish queue

Full audit + phased plan: [docs/PUBLISH-PIPELINE-SPEED-PLAN.md](docs/PUBLISH-PIPELINE-SPEED-PLAN.md). Phase 1 (PR #131, deployed + E2E-verified on prod: X +14.6s, IG +32.3s from scheduled time, live URLs):
- **Platform-aware stagger** ([publish-stagger.ts](packages/queue/src/publish-stagger.ts), pure + tested): targets stagger only WITHIN a platform group (Meta/X 10s — shared app quota; other OAuth 5s; token-based 2s; first target of every platform = delay 0). Was a blind `index × 10s` — a 60-channel multi-platform post tailed out ~10 min. **Keep same-platform Meta/X spacing ≥10s** (FB error-368 throttles last hours).
- **Scheduled-post cron every 30s (was 2 min) + drain loop** (batches of 50, ≤10 batches/scan, module-level re-entrancy guard).
- **Worker `concurrency` 3→10 and limiter 3/5s→10/5s, env-tunable** (`PUBLISH_CONCURRENCY`, `PUBLISH_LIMITER_MAX`). The limiter is a GLOBAL safety valve, not platform protection — platform pacing = stagger + reactive rate_limit re-queue + FB provider backoff. At 3/5s, three slow jobs froze publishing for every org.
- **Priority lanes** ([publish-priority.ts](packages/queue/src/publish-priority.ts)): interactive publishes (post.router publishNow, chat publish_now, newsgrid bulkPublish) are deliberately **UNPRIORITIZED** — BullMQ drains the plain wait list before ANY prioritized job, so no-priority IS the fast lane. Cron + autopilot publish jobs = `priority: 5`, rate-limit retries = `priority: 10`. **Do NOT "fix" interactive producers by adding a priority** — that demotes them.

**Phase 2 — exact-time scheduling (branch `feat/exact-time-publish-2026-07-20`):** `post.create`/`post.update` enqueue per-target DELAYED jobs at save time via [schedule-publish.ts](packages/queue/src/schedule-publish.ts) — deterministic jobId **`sched:{targetId}:{scheduledAtEpoch}`** (exactly 3 colon segments), `delay = scheduledAt − now` + stagger, job data carries **`enqueuedFor`** (the scheduledAt epoch snapshot). The 30s cron is now a **reconciliation sweep with the SAME helper → SAME ids → BullMQ dedupe** (covers Redis-blip-at-save, caption-fanout flips, chat schedule_post, pre-Phase-2 posts). Invariants:
- **`isStaleScheduleJob` guard** ([publish-recovery.ts](apps/worker/src/lib/publish-recovery.ts)) runs BEFORE the atomic claim, ONLY for jobs with `enqueuedFor`: skip when the post's CURRENT `scheduledAt` no longer matches (reschedule keeps target ids, so old-time jobs survive and must never publish early; unschedule/publishNow/delete also mismatch). Do NOT remove, and do NOT set `enqueuedFor` on interactive producers.
- **Creation-path enqueue is best-effort** (try/catch, warn) — a queue error must never fail post.create/update; the cron reconciles (≤30s late).
- **Cron keeps the post-level SCHEDULED→PUBLISHING flip** — load-bearing for the rate-limit retry path (retried targets flip back to SCHEDULED; the post-level flip keeps reconciliation from re-enqueuing ahead of the long FB backoff).
- Correctness underneath is unchanged: atomic target claim (`SCHEDULED/FAILED/DRAFT→PUBLISHING`) + `publishedId` short-circuit make duplicate jobs harmless (no double-posting).

**Phase 4 — large-video (3–4GB) streaming (branch `feat/large-video-streaming-2026-07-20`, adversarially reviewed — 24-agent workflow, 5 real defects fixed pre-merge):** **`Media.fileSize` is now Prisma `BigInt`** (int4 capped ~2.1GB and crashed `media.create` AFTER a 3GB S3 upload; writes still accept plain numbers, READS return bigint — wrap with `Number(...)` at any new arithmetic/display site or tsc/web-build fails). Watchdog has a **12h hard reap ceiling** over the active-upload skip (perpetual rate-limit loops keep targets fresh). X/LinkedIn streamed uploads emit per-chunk `onProgress` (watchdog signal + UX — don't remove). creators upload 3–4GB Shorts/Reels source files. [ranged-media.ts](packages/social/src/utils/ranged-media.ts) (`headRemoteMedia` size-probe, `fetchByteRange` — **fail-closed: throws if the host ignores Range rather than silently buffering the full body**, `computeByteRanges`) lets the buffer-upload platforms stream: **YouTube** ≤64MB keeps the classic buffered path byte-for-byte (incl. buffer Shorts probe), larger files range-fetch each 16MB resumable chunk just before its PUT (large Shorts probed via `ffprobe <url>` — range-seeks, metadata-only); **X** probes type/size first and range-fetches each 5MB APPEND segment (INIT declares total_bytes → oversized files rejected before any transfer; images keep the buffered path); **LinkedIn** range-fetches each uploadInstruction. **Upload cap 500MB→4GB in [media.router.ts](packages/api/src/routers/media.router.ts) (presigned-multipart path ONLY — browser→S3 direct in 8MB parts; the proxied `/api/upload` route keeps old caps because it buffers in the web process — do NOT raise it)**. IG/FB watermark overlay skips videos > `VIDEO_OVERLAY_MAX_MB` (default 250 — multi-GB re-encode would exhaust worker disk/CPU) and posts the original. **Watchdog: a PUBLISHING post whose non-terminal target has a recent `updatedAt` (upload-progress writes) is SKIPPED, not failed** — long uploads must never be falsely FAILED at 30min; idle-target semantics unchanged ([watchdog.test.ts](apps/worker/src/scheduler/__tests__/watchdog.test.ts)). `maxMediaSize` constraint metadata deliberately untouched (informational; not in the publish path; test-locked).

**Phase 3 (2026-07-20, branch `feat/phase3-leader-activity-2026-07-20`):** (a) **`CRON_LEADER` gate** in [apps/worker/src/index.ts](apps/worker/src/index.ts) — crons run only when `CRON_LEADER !== "false"`; future extra worker replicas set `false` (pure queue processors). Do NOT run two cron leaders. (b) Autopilot channel stagger reuses `computePublishDelays`. (c) **Post archive** (owner-requested activity management): `Post.archivedAt DateTime?` — a VIEW-level soft archive, deliberately NOT a `PostStatus` (the pipeline's status machine must never see a new state); `post.archive` REFUSES SCHEDULED/PUBLISHING posts (their delayed jobs would still publish); `post.list` `archived`/`sort` inputs are additive with pre-Phase-3 defaults (`archivedAt: null` + `createdAt desc`) — locked by [post-archive.test.ts](packages/api/src/__tests__/post-archive.test.ts) (10 tests). PostsTab: sort dropdown + Archived tab + per-card archive; ActivityPanel: client-side status chips (header badges count the UNFILTERED feed). Per-platform token buckets + second worker container deliberately deferred (reasons in the plan doc).

## Insights data-accuracy overhaul + Meta metric reality (2026-07-22/23, branch `fix/insights-accuracy-and-caption-bug-2026-07-22`, PR #147+) — READ before touching analytics providers or claiming an insight needs a permission

Shipped to prod: providers declare honesty metadata (`likeKind` reactions/saves/upvotes · `reachIsDistinct` · `metricsAvailable` · `source` api/scrape) persisted into `AnalyticsSnapshot.metadata` ([snapshot-metadata.ts](apps/worker/src/lib/snapshot-metadata.ts)); [platform-metrics.ts](packages/api/src/lib/platform-metrics.ts) derives per-platform capabilities; the Channel Performance table + Reports render **`—` (unavailable) vs a real 0** ([metric-cell.ts](apps/web/lib/metric-cell.ts)), hide Reach when it just duplicates Impressions, and label Likes honestly per platform. Aggregation fixed: engagement rate pools only impressioned rows ([engagement-rate.ts](packages/api/src/lib/engagement-rate.ts)); `published ≤ totalTargets`; `engagement` proc filters `isActive` + `DISTINCT ON` tie-dedup. Snapshot dedup ([snapshot-dedup.ts](apps/worker/src/lib/snapshot-dedup.ts)) kills the FB 47×-per-target bloat. `social-scrapers` vendored as `@postautomation/social-scrapers` (consumed as SRC not dist — dist gitignored; `types/*.d.ts` committed) → FB-reel + Snapchat-spotlight scraper fallback (source=scrape, fail-open; **needs deploy-IP validation**). Full audit + fix list: [docs/INSIGHTS-REPORTS-ACCURACY-AUDIT-2026-07-22.md](docs/INSIGHTS-REPORTS-ACCURACY-AUDIT-2026-07-22.md).

**🔴🔴 DEFINITIVE ADMIN-vs-EXTERNAL TEST (2026-07-23) — the authoritative permission map. Tested the SAME calls with an admin token AND a genuinely external token (`karankumar1166dt@gmail.com`, real FB Pages):**
- **External FB users 400 (#10 `pages_read_user_content`) reading `reactions.summary`/`comments.summary` via the fields API.** The app read reactions+comments via FIELDS → for EXTERNAL users those 400 AND the OLD code returned NULL (lost ALL FB data). "reactions/comments work on pages_read_engagement" was WRONG — fields reactions/comments need **`pages_read_user_content`** (App Review; now requested).
- **FIX (1d28359): reactions now come from the INSIGHTS edge (`post_reactions_by_type_total`, external-safe on current perms); fields fetch is BEST-EFFORT (never NULL) — on 400 it retries shares alone + marks comments `metricsAvailable:false` → UI "—".** So external users get **reactions + shares + clicks** NOW; **comments stay "—" until `pages_read_user_content` App Review**.
- App-role users (admin/operator like tabish@/sudhanshu@) get EVERY requested scope free of App Review — so an "it works" test on those accounts proves NOTHING for external users. **Always test with a genuinely external token.**
- Per-call external result: reactions.summary/comments.summary→400 (pages_read_user_content); shares→200; insights post_clicks/post_reactions_by_type_total/post_video_views→200; page fan_count→200; ALL post_impressions*→#100 deleted.

**🔴 LIVE-VERIFIED META METRIC REALITY (2026-07-23) — do NOT re-add deleted metrics or claim a permission fixes them:**
- **⚠️ PARTLY SUPERSEDED 2026-08-11 (see the RECOVERABLE section below).** Still true: **EVERY `post_impressions*` (organic/paid/unique/fan) AND `post_engaged_users` = `#100 "must be a valid insights metric"`**, and requesting a dead metric **400s the WHOLE call** (zeroing even valid metrics), so those names must never be re-added. **No longer true:** the claim that impressions/reach are gone at the platform level and that "NO permission resurrects them" — Meta RENAMED them to `post_media_view` / `post_total_media_view_unique`, which work on the already-approved scopes. Reactions/comments/shares still come from post FIELDS (`pages_read_engagement`).
- **⚠️ IG insights REQUIRE `instagram_manage_insights` for EXTERNAL users (App Review) — the admin test does NOT generalize.** Live test `GET /{ig-media}/insights?metric=reach` → 200 `reach:2619` — BUT that account is the OPERATOR's (`sudhanshu@dashmani.com`, isSuperAdmin), i.e. effectively app-role. **Meta's v25 docs (Instagram Media Insights → Reading → Requirements) explicitly require `instagram_basic` + `instagram_manage_insights` + `pages_read_engagement` for the Facebook-Login path.** App-role users (admin/dev/tester) get EVERY requested scope at Standard Access with NO App Review — that's the ONLY reason it worked. External users get only Advanced-Access-APPROVED scopes; `instagram_manage_insights` is REQUESTED (channel.router.ts:500) but NOT approved → external users' IG insights will FAIL until App Review grants it. **So IG DOES need the `instagram_manage_insights` App Review after all** (my earlier "IG needs no permission" was the app-role trap — corrected).
- **"Only two permissions remain" — partly true again:** IG genuinely needs `instagram_manage_insights` (App Review) for external users. FB's gap is a deleted-metric code fix (done) — `read_insights` won't restore impressions/reach (Meta deleted them), only helps `post_clicks`/`post_video_views` values. **Net: submit `instagram_manage_insights` (needed for external IG insights) + optionally `read_insights` (FB clicks/video-views values).**
  > **✅ SUPERSEDED 2026-08-06 — all three were submitted and APPROVED.** See the "Insight permissions APPROVED" section below for the post-approval reality, which corrects two things stated above: `read_insights` is **required** (not optional) for FB clicks/video-views — without it the feed edge returns a *silent* HTTP-200 empty rather than an error — and the approval does **not** reach tokens issued before it, so channels must be reconnected.
- **DECRYPT GOTCHA for any token probe:** only DIRECT `prisma.channel.findUnique/findFirst/findMany` auto-decrypts `accessToken` (the `$extends` in [packages/db/src/index.ts](packages/db/src/index.ts)); reading `channel` through a `postTarget` RELATION returns `enc:v1:` ciphertext → `#190 "Cannot parse access token"`. The analytics-sync worker uses direct `channel.findUniqueOrThrow` (correct). To probe: `docker cp` a tsx script into `postautomation-worker-1:/app/apps/worker/`, run `/app/node_modules/.pnpm/node_modules/.bin/tsx`.

## ✅ Insight permissions APPROVED + honest-capability plumbing (2026-08-06, branch `fix/insights-meta-permissions-2026-08-06`)

Meta approved all three analytics-read permissions (`pages_read_user_content`, `read_insights`, `instagram_manage_insights`; the 8 pre-existing scopes show **Renewed**). Everything below was **live-probed against the production Graph API** from inside `postautomation-worker-1` with real decrypted tokens — never inferred from the dashboard (the app-role trap makes an admin-token test worthless for external users). Full audit + plan: [docs/INSIGHTS-META-PERMISSIONS-GRANTED-2026-08-06.md](docs/INSIGHTS-META-PERMISSIONS-GRANTED-2026-08-06.md).

- **⚠️ SUPERSEDED 2026-08-11 — the metric NAMES are dead, but the CAPABILITY is not.** This bullet used to read "FB impressions/reach are DELETED … stop re-testing it." That was **wrong**: Meta **renamed** the metrics. See the "FB impressions/reach are RECOVERABLE" section below. What remains true: all nine `post_impressions*` variants PLUS `post_engaged_users`, `post_negative_feedback`, `post_clicks_unique`, `post_reach`, `post_views` return `#100 "must be a valid insights metric"` (⚠️ **`post_activity*` was listed here and that was WRONG** — live-probed 2026-08-25, `post_activity_by_action_type` RETURNS data: `{"like":1,"comment":1}`. It is a valid metric; it simply reports no `share` key when nothing was shared, so it does not rescue shares) **on the same token that gets accepted rows for `post_clicks`** — so a missing permission is NOT the cause, and those names must never be re-added (one invalid name 400s the whole call). **The error was concluding "the metric is gone" from "the name is invalid."** `#100` says the NAME is wrong; the successor names are `post_media_view` and `post_total_media_view_unique`.
- **🔴 A missing scope on the FB feed-post `/insights` edge is a SILENT EMPTY: HTTP 200 + `{"data":[]}`, no error.** This was the core data bug — the empty array was read as "every metric is zero" and stored as a confident `0`, making a dead/under-scoped token indistinguishable from genuinely zero engagement. `post_clicks` + `post_reactions_by_type_total` ALWAYS return a row when permitted (even on a zero-engagement post), so they are reliable **sentinels**: *200 with zero rows ⇒ scope missing*. The FB **video** edge fails loudly instead (`#200 read_insights permission missing`). Classification lives in [meta-insight-diagnosis.ts](packages/social/src/utils/meta-insight-diagnosis.ts) — **`#100` is deliberately NOT mapped to `missing_scope`** (it means a deleted/unsupported metric NAME; mapping it would nag users to reconnect for data no permission can return).
- **⚠️ IG metric sets are per-`media_product_type` and MUTUALLY EXCLUSIVE — never union them.** Verified valid: **FEED** (incl. carousels — a carousel is `media_product_type: FEED` with `media_type: CAROUSEL_ALBUM`) gains `profile_visits,profile_activity,follows`; **REELS** gains `ig_reels_avg_watch_time,ig_reels_video_view_total_time`; **STORY** keeps `replies,navigation`. The FEED-only three are **NOT supported for REELS** — adding them to a shared set makes the combined REELS call fail outright (`#100 does not support the profile_visits… metric for this media product type`), zeroing EVERY metric for that Reel — the same all-or-nothing regression PR #148 already fixed once. A **3-rung ladder** (`preferred → base → reach`) in [instagram.provider.ts](packages/social/src/providers/instagram.provider.ts) makes this fail-safe: an unexpected rejection can only cost the extras, never the core metrics. Still invalid: `impressions` ("no longer supported" from v22.0), `plays`, `engagement`, `clips_replays_count`, `ig_reels_aggregated_all_plays_count`, `video_views`.
- **`metricsAvailable` is now derived from what Meta ACTUALLY returned, per metric.** The old IG `hasInsights = metrics.reach != null || impressions > 0` was one boolean for the whole call, so a partial success (product-type set fails, `reach`-only retry succeeds) declared impressions AND shares "available" while they were never returned. Presence is tracked per metric name.
- **Aggregates now honor per-capture capability — the other half of the PR #148 regression.** `gatePostReportRow` was taught to prefer `AnalyticsSnapshot.metadata.metricsAvailable` in 2026-07-27, but `perChannelStats`/`groupStats` still consulted the STATIC map only, so a FB **video** post's real views showed as a number in Reports and as "—" in Channel Performance *on the same page*. `fetchChannelStatRows` now aggregates declared availability in SQL (`BOOL_OR` over `s.metadata->'metricsAvailable'->>'<key>'`; uses `->>'key' IS NULL` rather than the jsonb `?` operator, which some drivers read as a placeholder) and `effectiveChannelUnavailable` ([platform-metrics.ts](packages/api/src/lib/platform-metrics.ts)) applies the same precedence: *some capture reported it ⇒ available; every capture said no ⇒ "—"; a legacy metadata-less capture ⇒ static map*. It returns the EFFECTIVE `unavailable` array — the shape `metricCellValue` already consumes, so no UI change was needed.
- **Engagement rate is gated on IMPRESSIONS availability.** It *is* engagement ÷ impressions, so it can only be as honest as its denominator: with impressions rendering "—", a printed rate is derived from a hidden number, and `0.00%` misreads as "no engagement" when the truth is "not reported". Gated in `gatePostReportRow` (Reports/CSV/email) and in the Channel Performance cell.
- **🔴 An App Review approval does NOT retro-add scopes to already-issued tokens** — scopes are granted only at consent time, and Meta additionally invalidated many sessions when the app config changed. Audited all **1328** active FB/IG channels via `debug_token`: only **1 FB + 1 IG** channel was simultaneously token-valid, holding the new scopes, AND had published posts. So **channel owners must reconnect once** for the approval to reach their data — no code change substitutes for that. `Channel.metadata.insightsHealth` (written by the analytics-sync worker via [channel-insights-health.ts](apps/worker/src/lib/channel-insights-health.ts), read via [insights-health.ts](packages/api/src/lib/insights-health.ts)) drives a reconnect banner on Insights, a per-row pill in Channel Performance, and an "Insights off" badge on Channels. **Health is derived from the Graph calls the pipeline ALREADY makes — deliberately NOT a `debug_token` sweep** (an N+1 over ~1300 channels; a batched version trips `#4 Application request limit reached`, which happened during the audit). Writes only when the verdict CHANGES, and the metadata merge MUST preserve sibling keys (`igUserId`/`orgId`/`instance`/`service`).
- **Meta serves `v20.0` for our `v18.0` requests** (visible in the `paging` URLs it echoes back) — we are silently auto-upgraded, which is why an IG error can cite a v22.0 removal. **Deliberately NOT changed:** bumping `apiVersion` touches the frozen publish path ("the posting process works — do NOT break it") and current behavior is correct. Schedule separately if ever needed.
- Tests: [meta-insight-diagnosis.test.ts](packages/social/src/__tests__/meta-insight-diagnosis.test.ts), [facebook-insights-metrics.test.ts](packages/social/src/__tests__/facebook-insights-metrics.test.ts), [instagram-insights-metrics.test.ts](packages/social/src/__tests__/instagram-insights-metrics.test.ts), [channel-metric-availability.test.ts](packages/api/src/__tests__/channel-metric-availability.test.ts), [channel-insights-health.test.ts](apps/worker/src/__tests__/channel-insights-health.test.ts), plus a **real-Postgres** suite [insights-availability-sql.e2e.test.ts](packages/api/src/__tests__/insights-availability-sql.e2e.test.ts) (skipped by default — the jsonb availability SQL cannot be covered by a mocked Prisma; run with `DATABASE_URL=… TOKEN_ENCRYPTION_KEY=… LIVE_E2E=1 npx vitest run insights-availability-sql`).

## ✅ FB impressions/reach are RECOVERABLE — Meta RENAMED them (2026-08-11)

**This overturns every earlier claim in this file that FB per-post impressions/reach were deleted and unrestorable.** From [Meta's own deprecated-metrics page](https://developers.facebook.com/documentation/pages-api/platforminsights/page/deprecated-metrics):

```
post_impressions_unique*  (Alternative: post_total_media_view_unique)
page_impressions_unique*  (Alternative: page_total_media_view_unique)
```

Live-probed on production (real decrypted Page tokens, one metric per call, 5 mediaTypes + 25 reels). **Full plan: [docs/FB-MEDIA-VIEW-METRICS-PLAN-2026-08-11.md](docs/FB-MEDIA-VIEW-METRICS-PLAN-2026-08-11.md).**

| metric | photo | album | status | video | link | → |
|---|---|---|---|---|---|---|
| **`post_media_view`** | 14 | 144 | 3 | 276 | 58 | **impressions** |
| **`post_total_media_view_unique`** | 3 | 106 | 1 | 255 | 36 | **reach** |

- **🔑 NO App Review, NO reconnect, NO consent change.** `debug_token` on the answering token shows only already-approved scopes; **`read_insights` suffices**. Same edge, new names.
- **⚠️ The names are ASYMMETRIC and unguessable.** `post_media_view` is valid but `post_media_view_unique` is DEAD; `post_total_media_view_unique` is valid but `post_total_media_view` is DEAD. Also dead: `post_media_views`, `post_total_media_views`, `post_organic_media_view`, `post_paid_media_view`, `post_media_view_organic/_paid/_time`, `post_views`, `post_views_unique`. **Probe any new name individually against a live token** — one invalid name 400s the whole call. `post_engagements` returns a silent EMPTY200; unusable.
- **🔴 The new metrics exist ONLY on the POST node.** On a Video node → `#100`; `video_insights` → `EMPTY200`. That is why reels looked unrecoverable: the code was asking the *Video* node, which reports nothing for reels. `getPostAnalytics` routes bare video ids to `getVideoAnalytics`, so app-published videos need `resolveVideoPostId` first.
- **🔴🔴 THE FAKE-ZERO TRAP — Meta returns BOTH a `lifetime` AND a stale zero-valued `day` row** for `post_total_media_view_unique` (and `post_video_views`), and the `day` row comes **LAST**. A last-wins parse therefore stores **reach = 0 while declaring it available**. **ALWAYS select `period === "lifetime"`** — use `readMetricValue` from [fb-insight-metrics.ts](packages/social/src/utils/fb-insight-metrics.ts), never a plain `metrics[name] = value` loop.
- **The combined call is safe**: 5 requested names return 7 rows, HTTP 200, zero extra round-trips. The "network shape is FROZEN" comment on `getFeedPostAnalytics` means **round-trips, not query strings** — its enforcing test asserts call COUNT (`seen).toHaveLength(2)`), never the metric list. New names are **APPENDED** so that lock and `facebook-video.test.ts`'s prefix assertion both stay green.
- **Two-rung ladder** ([facebook.provider.ts](packages/social/src/providers/facebook.provider.ts)): rung 1 = base + the two new names; rung 2 = byte-identical to the pre-2026-08-11 call. **Descend ONLY on a metric-NAME error** — never on HTTP-200-with-zero-rows (the missing-scope sentinel) and never on 190/10/200/4. `#100` is **overloaded** (it is also object-not-found), so `classifyFbRung` requires code 100 **AND** `subcode !== 33` **AND** a name-error message. Because `#100` maps to NO degradation, the **loud `console.error` on descent is the ONLY signal** that Meta renamed a metric again — do not remove it.
- **The scraper was undercounting ~13×** (stored 6,421 where `post_media_view` reports 83,582). Still **KEEP** it: it is the only token-free path, ~49% of tokens are dead, and it is test-locked. It is **demoted** — fired only when the feed produced no POSITIVE count, gated on `(feed.impressions ?? 0) > 0` with an **EARLY return** (a fall-through would clobber the good value back to a declared-unavailable 0). The external merge is **MAX-preferring**, never `views ?? 0`, so a stored number can only go UP.
- **🔴 `SUM(reach)` is NOT reach.** `post_total_media_view_unique` is unique **per post**, so summing across posts counts the same person once per post they saw. Aggregate labels therefore say **"Reach (summed)"**; per-POST labels stay "Reach" (accurate there). A deduplicated figure needs the page-level edge — **the repo has no page-level insights code path at all**; that is a separate feature.
- **`CAPS.FACEBOOK.unavailable` stays `["impressions","reach"]` byte-identical.** Capability widens ONLY via per-capture `metricsAvailable` (editing CAPS was PR #148's mistake). Legacy metadata-less captures correctly fall back to the static map.
- **Kill switch `FB_MEDIA_VIEW_METRICS_ENABLED`, default OFF and fail-CLOSED (`=== "true"`, not `!== "false"`)** — the compose `environment:` allowlist means an unplumbed key arrives as `""`, and a fail-open check reads that as ENABLED (the PR #166 incident). It is plumbed in `docker-compose.prod.yml`.
- **Backfill** = `EXTERNAL_RECAPTURE_BEFORE` (ISO timestamp), a one-shot floor on `needsMetrics`. No new job, no new column: `metricsSyncedAt` is already the self-clearing progress marker. Metrics ordering measures **non-video first** (those rows have nothing today and are cheaper) — bucket with `isFacebookVideoLike`, never a bare `mediaType` equality check (mediaType carries two Meta vocabularies, so `added_video` would be mis-bucketed; locked by `external-video-budget.test.ts`).
- **Engagement rate is safe**: measured 0 of 120 live posts would trip `rate_impossible`. Both sides of the ratio now come from the same post's metrics, so the 200%/1400% class cannot recur.
- **METHOD LESSON:** a probe answers *"does name X work?"* — it can **never** answer *"does a name Y exist that I haven't thought of?"* The `#100 "must be a valid insights metric"` message was literally naming the problem. **When an API says a name is invalid, search the vendor's docs for the replacement before concluding the capability is gone.**
- Tests: [fb-insight-metrics.test.ts](packages/social/src/__tests__/fb-insight-metrics.test.ts) (19), [facebook-media-view-ladder.test.ts](packages/social/src/__tests__/facebook-media-view-ladder.test.ts) (11), [external-recapture-floor.test.ts](apps/worker/src/__tests__/external-recapture-floor.test.ts) (9).
- **⚠️ Run the real-Postgres availability suite before enabling the flag** — it is the ONLY executable proof the aggregate `has_meta`/`avail`/`BOOL_OR` jsonb logic works (a mocked Prisma cannot cover `$queryRawUnsafe`), and being `skipIf(!LIVE_E2E)` it never runs in a normal pass, so its fixtures rot silently. Verified 12/12 on 2026-08-11. Exact invocation (note: the psql role is `postautomation`, NOT `postgres`, and the key falls back to `NEXTAUTH_SECRET` from `.env`):
  ```bash
  cd packages/db && DATABASE_URL="postgresql://postautomation:postautomation_dev@localhost:5433/postautomation" \
    npx prisma db push --skip-generate            # local DB drifts; sync it first
  cd .. && set -a; source .env; set +a
  DATABASE_URL="postgresql://postautomation:postautomation_dev@localhost:5433/postautomation" \
    LIVE_E2E=1 npx vitest run insights-availability-sql
  ```
  One assertion in it had gone stale (`engagementRate` `toBe(0)` where `pooledEngagementRate` now correctly returns `null` for a zero base) — confirmed pre-existing by running the suite at `6482fa8` in a throwaway worktree, then fixed with a note. **When a skipped suite fails, check it against the pre-change commit before assuming your diff caused it.**

## ⏱️ Insights freshness + accuracy — MEASURED, and who is worst served (2026-08-13 08:46 UTC)

All figures timestamped; the recapture floor was SET when measured, so this is the **backfill
regime**, not steady state.

**Direct posts (`ExternalPost`, the larger population) — healthy:**

| platform | rows | never measured | p50 age | p90 | max |
|---|---|---|---|---|---|
| FACEBOOK | 65,536 | **0** | 2.95h | 15.65h | 45.0h |
| INSTAGRAM | 66,909 | **0** | 5.68h | 39.79h | 135.7h |

**App-published posts (`AnalyticsSnapshot`) — Facebook is badly served, and it is structural:**

| platform | targets | p50 age | p90 | max |
|---|---|---|---|---|
| FACEBOOK | 38 | 25.7h | **260.6h (10.9d)** | **387h (16d)** |
| INSTAGRAM | 145 | 3.1h | 63.7h | 169.5h |
| YOUTUBE | 5 | 164.7h | 164.7h | 164.7h |

- **🔴 ROOT CAUSE: `scheduleAnalyticsSync` and the daily long-tail BOTH filter
  `platform: { not: "FACEBOOK" }`** (cron-jobs.ts:249 and **:308** — CLAUDE.md said :311 until
  2026-08-13; line 311 is `select: {`). So an app-published FB post is
  refreshed ONLY by the publish-time snapshot, its at-age checkpoints (24h/7d/15d/30d) and manual
  Sync Now. **Once the 30-day checkpoint passes, nothing refreshes it again** — measured: FB targets
  older than 31 days carry snapshots averaging **3,115h (130 days) old**. Instagram, which IS in the
  recurring passes, shows 1.8h / 10.6h / 70.4h by post age.
  **✅ ADDRESSED 2026-08-13 by `scheduleFacebookAnalyticsSync` — see the section below.**
- At-age checkpoints so far: 24h=164, 7d=92, 15d=16, **30d=0** (the system started 2026-07-17, so
  30d checkpoints begin firing ~2026-08-16). Consistent, not a bug.

**🔴 THE DOMINANT LIMIT IS TOKEN HEALTH, NOT THE PIPELINE.** Of active channels never listed at all:

| platform | health | channels | never listed |
|---|---|---|---|
| FACEBOOK | `needs_reconnect` | 670 | **670 (100%)** |
| FACEBOOK | (no verdict) | 170 | 42 (24.7%) |
| FACEBOOK | `ok` | 135 | 12 (8.9%) |
| INSTAGRAM | `needs_reconnect` | 165 | 125 (75.8%) |
| INSTAGRAM | `ok` | 96 | 1 (1.0%) |

**A dead token means literally zero data (100% of FB `needs_reconnect` channels have no rows).** No
amount of sync tuning changes that — driving reconnects is the only lever. 68.7% of active FB
channels are `needs_reconnect`.

**Accuracy — the honesty contract holds:** value/declaration disagreement is **0** on FACEBOOK for
both views and impressions, and 0 for views on INSTAGRAM. Degraded rows: 30 FB, 0 IG out of 132k.
⚠️ **One deliberate exception**: 66,903 IG rows have `impressions > 0` while declaring
`impressions:false`. That is BY DESIGN — the value is retained so the engagement-rate denominator
and historical rows keep working, while the declaration keeps it off screen. **Do not "fix" it.**

**⛔ DECIDED AGAINST: a `viewsBasis` coverage chip.** Measured `pct_measured` is **100.0% on both
platforms** — impressions/reach/likes/comments/shares/clicks have full coverage, so the original
justification ("aggregates cover only 11-14% of posts") is gone. Only `views` is partial, and a
naive chip there would itself mislead: against ALL FB rows it reads 47.8%, but **4,356 non-video
rows can never have views** (video-only metric, zero suppressed — measured: 0 of 4,356 non-video
rows carry views, exactly as intended). Against the honest video-only denominator it is 51.2% and
climbing. A chip would need a mediaType-aware denominator the aggregate does not select. Revisit
only if a metric with genuinely partial coverage appears.

**Lifecycle — a new channel waits for its shard, unless the user clicks Sync Now.**
`scheduleExternalPostSync` picks its shard as `floor(Date.now() / 2h) % EXTERNAL_SYNC_SHARDS`, so
with 4 shards on a 2h cron a newly connected channel waits **0-8h** for its first listing, then
metrics. **`analytics.triggerSync` ("Sync Now") enqueues external sync for ALL the org's Meta
channels, bypassing the shard** — that is the documented escape hatch for a new user who wants data
now. ⚠️ The realised new-channel latency could NOT be measured reliably: only 3 channels were
created after 2026-08-07 (none since 08-08), and that window overlaps the scrape-breaker outage, so
the 4-day figure the data suggests is contaminated. **Unproven — re-measure after the next real
signup.**

## 🔵 Budgeted FACEBOOK analytics pass + the per-row never-measured gate (2026-08-13)

Three changes, one branch. Gate: vitest **2360 passed** (baseline 2342, +18), `pnpm type-check`
10/10, web build clean.

### 1. `scheduleFacebookAnalyticsSync` — FB app-published targets refresh again

FB is excluded from BOTH recurring analytics passes, so a target stopped refreshing **forever** once
its 30d at-age checkpoint passed (`reconcileAtAgeCheckpoints` only re-enqueues MISSING checkpoints
and is floored at 45d). New daily, hard-capped, stalest-first pass in
[cron-jobs.ts](apps/worker/src/scheduler/cron-jobs.ts) over the pure planner
[fb-analytics-budget.ts](apps/worker/src/lib/fb-analytics-budget.ts) (13 tests).

- **⚠️⚠️ THE REAL REASON THE EXCLUSION EXISTS IS NOT QUOTA — and it was undocumented.**
  `usageCache` in [facebook.provider.ts:58-66](packages/social/src/providers/facebook.provider.ts#L58)
  is **MODULE-GLOBAL**, and post-publish runs in the **SAME OS process** as analytics-sync. The
  publish path passes no `maxSleepMs`, so once app usage reads **≥95% every publish Graph call
  sleeps an uncapped 60s**; `MIN_REQUEST_GAP_MS = 300` additionally serialises ALL FB traffic
  through one gate while post-publish runs at concurrency 10. **FB analytics volume can stall
  PUBLISHING.** Keep the cap low; never raise it to "catch up" faster.
- **Do NOT build the "dedicated FB analytics queue with concurrency=1"** that the in-file comment
  asks for. A new worker's concurrency-1 would run *alongside* analytics-sync's concurrency-2 =
  THREE concurrent FB callers on one shared usage cache — strictly worse for the throttle-bypass
  race that the number 2 was chosen to prevent (analytics-sync.worker.ts:144-147). Reusing
  `analyticsSyncQueue` makes FB jobs interleave INSIDE the existing budget.
- **MEASURED COST (2026-08-13):** 2 Graph round-trips per target happy-path, 4 worst-case (locked by
  a call-COUNT assertion in `facebook-external-video-analytics.test.ts` — appending metric NAMES is
  safe, adding a round-trip is not). FB has **44** published targets vs **318** already covered
  across the other four platforms (TWITTER 148, INSTAGRAM 145, YOUTUBE 18, LINKEDIN 7), so full
  coverage is a **+14%** delta ≈ ≤80 calls/day against a ~4,000-call external sweep. 42 of the 44
  are on reachable channels (31 `ok`, 11 no-verdict, 2 `needs_reconnect`).
- **Env (all plumbed into `docker-compose.prod.yml`'s explicit `environment:` allowlist — a key in
  `.env.prod` alone arrives as `""`):** `FB_ANALYTICS_SYNC_ENABLED` **fail-CLOSED (`=== "true"`)**,
  default OFF; `FB_ANALYTICS_PER_RUN` (40); `FB_ANALYTICS_MIN_STALE_HOURS` (48).
- **⚠️ STARVATION GUARD — `DEFAULT_NEVER_MEASURED_SHARE = 0.5`, never 1.** A permanently-failing
  target never gets a snapshot written at all: for an **untagged** cron job the analytics-sync worker
  returns null WITHOUT writing on BOTH the throw path (:43) and the null-analytics path (:53). Its
  `lastSnapshotAt` stays NULL forever, so pure stalest-first ordering would re-pick it every run and
  starve the healthy targets behind it — the `DATA_ACCESS_RECHECK_COOLDOWN_MS` lesson applied to
  target selection. The reserve is a FLOOR for the minority, never a ceiling: unused slots backfill
  both ways so a run is never short. **Residual (accepted):** a *measured-long-ago* target on a
  healthy channel whose individual post is permanently unreadable still sits at the head of the
  measured queue. Harmless at 44 targets vs cap 40; a real fix needs a per-target attempt marker.
- jobId `fbanalytics:{targetId}:{dayBucket}` — **exactly 3 colon segments**, day-bucketed so a
  restart loop cannot re-enqueue. ⚠️ **The two existing passes still use `...-${Date.now()}`**
  (cron-jobs.ts:273, :332) so **BullMQ dedup can never fire for them** — the mistake already fixed
  for Sync Now. Not changed here (independent); worth bucketing to a sub-interval window.
- Observability is **the only signal if this pass hits quota**: Graph `#4` (rate limit) and `#100`
  (bad metric name) BOTH return `undefined` from `diagnoseMetaError`, and `deriveInsightsHealth`
  maps no-degradation to `"ok"` — so a throttled FB pass raises no verdict and shows the user
  nothing. The run always logs its full accounting, and a saturated candidate window `warn`s.

### 2. 🔴 Reports printed confident zeros for a listed-but-never-measured post

`gatePostReportRow` had **no never-measured guard**, and the root cause is the **schema, not the
SQL**: `ExternalPost.impressions/clicks/likes/comments/shares/reach` are `Int @default(0)` **NOT
NULL** ([schema.prisma:324-329](packages/db/prisma/schema.prisma)), so a never-measured row
**physically stores 0**. Only `views` is nullable. The app-published arm is safe purely by accident
of SQL shape (its `LEFT JOIN LATERAL` yields SQL NULL, tripping the gate's null check) — the
external arm structurally cannot honor that contract.

- Measured pre-fix: FACEBOOK rendered `likes 0, comments 0, shares 0, clicks 0` **beside its own
  "Metric captured at (UTC)" cell showing "—"** — the row contradicted itself on screen, and the same
  fake zeros went into the downloaded CSV and the emailed report. INSTAGRAM additionally faked `reach 0`.
- **FIX:** `PostReportRow.hasMetrics?: boolean`, projected as `(ep."metricsSyncedAt" IS NOT NULL)` /
  `(s."snapshotAt" IS NOT NULL)` from the two SQL arms, gated with **`=== false`** so an absent flag
  leaves legacy callers byte-identical. Mirrors `metricCellValue`'s FIRST rule
  (`if (meta.hasSnapshot === false) return null`) — which is exactly why the channel-level aggregate
  never had this bug while Reports did.
- **⚠️ The state is reachable BY DESIGN, not a rare transient** — `METRICS_PER_RUN` caps the metrics
  pass and `shouldDeferUnmeasured` defers rows on purpose, both leaving `metricsSyncedAt` NULL so the
  row stays at the front of the next run. (Prod happened to have **0** such rows when measured at
  2026-08-13 09:29, because the backfill was running at `PER_RUN=600`.)
- **🔴 THE EXISTING TEST ASSERTED THE BUG.** `report-metric-gate.test.ts`'s fixture defaulted
  `snapshotAt: null` **while handing the gate numeric counters** — a shape IMPOSSIBLE on the app arm,
  so it only ever described an external row, and "a captured 0 stays 0" was locking in the fake zero.
  The fixture now models a genuinely captured row (`snapshotAt` set, `hasMetrics: true`) and the
  never-measured shape has its **own** describe block, so both contracts have a real guard. **Do not
  collapse them back into one fixture.** 3 of the 5 new tests verified FAILING against `main`
  (`git stash` of the router only); the 2 backwards-compat tests pass in both, proving they are
  genuine no-ops rather than tautologies.
- **DO NOT** fix this class by editing `CAPS` (per-capture `metricsAvailable` overrides the static map
  — PR #148's mistake), by making the counter columns nullable (132k rows; the aggregate's ext arm
  selects them without COALESCE and its `impressions > 0` filters would break), or by applying a
  hasMetrics guard to `fetchChannelStatRows` (a never-measured row contributing 0 to channel SUMs is
  deliberate, and the rate already excludes it via `FILTER (WHERE impressions > 0)`).

### 3. Posts Over Time / Platform Breakdown now disclose their narrower population

Both count **app-published only** (`PostTarget`), while Channel Performance and the engagement tiles
UNION in `ExternalPost`. Measured 2026-08-13, last 30 days: `sds` showed **0** here beside **28,401**
in the table; `Tabish's Workspace` **2** vs **28,439** (a **14,219×** gap) — presented side by side as
if they counted the same thing. That is the documented "no posts in the last 30 days" false bug report.

Relabelled to "Posts you published through PostAutomation", donut hole `Published` → `Sent by you`,
and the **empty state now says direct FB/IG posts aren't counted here and points at Channel
Performance** — a bare relabel still leaves an apparently-broken empty chart. Router docblocks on both
procedures record that the divergence is deliberate. **If you ever widen the population, drop those
qualifiers in the same commit.** No test referenced any of these strings.

### ⏱️ The recapture floor drains in SHARD BURSTS, not smoothly

`EXTERNAL_RECAPTURE_BEFORE` was still set while measuring. Progress is **bursty and shard-keyed** —
`floor(now/2h) % EXTERNAL_SYNC_SHARDS` means each 2h window drains one quarter, so a full cycle is
**8h** and a 10-minute sample can read as a total stall. Measured: 2,700–3,300 rows/10min while an
FB-heavy shard was active, then **0 across two consecutive samples** (10:07 → 10:17) while an
IG-heavy shard ran (5,765 rows measured in that window, **all Instagram**).

- **Do not diagnose a stall from one sample.** Check *which platform* is being measured, not just the
  aggregate count.
- **⚠️ `EXTERNAL_METRICS_PER_RUN` IS PER ACCOUNT, NOT PER RUN** — visible in the worker log as
  `[ExternalSync] FACEBOOK:112035290218472 listed=659 channels=4 measured=600`. A shard holds ~130
  accounts processed at `EXTERNAL_SYNC_CONCURRENCY`, so ONE run measures thousands of rows even though
  each account is capped at 600. Measured 2026-08-13: **1,845 rows in 10 minutes** while an FB-heavy
  shard was active.
- **🔴🔴 THE CAP IS DENOMINATED IN *POSTS* (per account); every natural backlog query counts *ROWS*
  (per channel). DIVIDE BY THE FAN-OUT BEFORE APPLYING THE CAP.** This is the "fetch per ACCOUNT,
  store per CHANNEL" architecture biting a capacity calculation, and I got the drain estimate wrong
  **twice** by ignoring it — first quoting ~8h, then ~40h, when the truth was ~1 shard window.
  Measured 2026-08-13 11:38 UTC, `due_rows / COUNT(DISTINCT platformPostId)` per account was exactly
  **4.00–5.00** — i.e. the channel fan-out, nothing else. The biggest account's **1,524 due rows were
  only 381 distinct posts**, which fits in ONE 600-post run.
  Correct formula:
  `runs = ceil((due_rows / channel_fanout) / METRICS_PER_RUN)`, then
  `wall_clock = runs × (EXTERNAL_SYNC_SHARDS × 2h)` since an account sits in exactly ONE shard.
  Always compute `due_posts` as `count(DISTINCT ep."platformPostId")`, never `count(*)`.
- **Drain is continuous WITHIN a 2h window, not one burst per tick.** The cron enqueues one job per
  account and the worker chews through them at `EXTERNAL_SYNC_CONCURRENCY`, so rows keep landing for
  the whole window — 8,000 rows in 30 minutes with no intervening cron tick (11:07 → 11:37).
- ⚠️ **Completeness is still a per-ACCOUNT question** — check `max(due_posts)` grouped by
  `platformId`, never the aggregate row count.
- **🔴 THE FLOOR IS ALL-PLATFORM, AND THAT IS MOSTLY WASTED WORK.** `EXTERNAL_RECAPTURE_BEFORE` is a
  bare timestamp compared against `metricsSyncedAt` with **no platform predicate**, so setting it to
  chase one platform's metric re-measures EVERY platform. Measured 2026-08-13 11:39 UTC, while the
  floor was set for FB `post_video_views`: **INSTAGRAM 17,907 due rows / 3,380 due posts vs FACEBOOK
  3,248 / 787** — i.e. **4× more unnecessary IG work than the FB work it was set for**, and IG's views
  had already been backfilled by hand (`views = impressions`). Because accounts share
  `EXTERNAL_SYNC_CONCURRENCY` inside each 2h window, that IG churn DELAYS the FB completion the floor
  exists to achieve — it is the real reason FB progress read as a total stall from 10:07 to 10:17
  (5,765 rows measured in that window, **all Instagram**).
  **So: verify completion on the TARGET platform, and unset promptly — every extra hour is mostly
  spent re-measuring platforms that did not need it.** A platform-scoped floor would be the better
  primitive if this is ever needed again.
- **Correct completion check** (per-account posts on the target platform, not aggregate rows) —
  see [scripts/check-recapture-floor.sql](scripts/check-recapture-floor.sql).
- **Separate BACKLOG from CEILING when judging completeness.** Raw "63.4% of FB video rows have
  views" conflated "not yet swept" with "swept, genuinely no view count". Splitting on
  `metricsSyncedAt >= floor` showed **99.4% of already-swept video rows got a views value** — so
  genuine suppression is **0.6%**, not ~37%. Use:
  `count(*) FILTER (WHERE ep."metricsSyncedAt" >= '<floor>')` as the swept denominator.
- ⚠️ `EXTERNAL_METRICS_PER_RUN` was raised to **600** (4× the documented 150 default) for the
  backfill. Decide explicitly whether to revert it when unsetting the floor.

### ✅ FIXED: the auto-healer fabricated a `pipelineRunId` that never exists

~2 `prisma.pipelineRun.update()` P2025 errors/hour on prod. **Not** a regression of the documented
`if (pipelineRunId)` guard (intact at autopilot-schedule.worker.ts:159, added in `90453d5`, never
removed). [auto-healer.worker.ts:248 and :284](apps/worker/src/workers/auto-healer.worker.ts) pass
a template-literal `pipelineRunId` of `autohealer-<Date.now()>` while `PipelineRun.id` is
`@default(cuid())` and nothing
ever creates such a row — so P2025 is **guaranteed, not racy**. Nothing deletes `PipelineRun`.

- In `content-generate.worker.ts` it is swallowed by bare `catch {}` (log noise only).
- **The guard tests TRUTHINESS, not existence**, so `"autohealer-…"` passes it and throws at
  autopilot-schedule.worker.ts:160 **after** steps 7–10 already set the post + targets `SCHEDULED` —
  the outer catch then stamps the post `FAILED`. That is verbatim the bug the guard was written to
  prevent, reachable again.
- **Was LATENT when found:** the corrupting path requires `skipReviewGate === true`, and prod had
  **0 of 3** account groups set; **0 of 378** FAILED AutopilotPosts carried a P2025-shaped error.

**THE FIX (2026-08-13).** `pipelineRunId` is now **`?: string` (OPTIONAL)** on
`ContentGenerateJobData` and `AutopilotScheduleJobData`, the auto-healer OMITS it (both sites), and
`autopilot.router`'s two `pipelineRunId: ""` sentinels were dropped. Consumers guard on presence:
3 blocks in [content-generate.worker.ts](apps/worker/src/workers/content-generate.worker.ts) and the
site in [autopilot-schedule.worker.ts:171](apps/worker/src/workers/autopilot-schedule.worker.ts#L171),
which ALSO moved `update` → `updateMany` so a present-but-nonexistent id is a no-op instead of a throw.

- **⚠️ NEVER make `pipelineRunId` required again, and NEVER satisfy it with a placeholder.** A truthy
  fake id defeats every `if (pipelineRunId)` guard in the codebase — that is exactly how this bug
  reopened after being fixed once.
- **⚠️ THE GUARD AND `updateMany` ARE BOTH REQUIRED — one without the other is worse than neither.**
  Prisma treats **`where: { id: undefined }` as "no filter"**, so an unguarded
  `updateMany({ where: { id: undefined } })` would match **EVERY PipelineRun ROW**. `update` merely
  throws; `updateMany` silently mass-updates.
- **⚠️ `tsc` CANNOT catch this class.** Prisma's `WhereUniqueInput` types `id` as OPTIONAL
  (`id?: string`), so `{ id: undefined }` type-checks cleanly at every call site. Making the job
  field optional produced **zero** compiler errors — the sites had to be found by grep and reasoned
  about. Do not assume the type system is guarding a Prisma `where`.
- content-generate deliberately keeps `update` (not `updateMany`): the returned row drives the
  run-settle math. Its guard is what removes the log noise — the `catch {}` was already swallowing the
  throw, but Prisma logs `prisma:error` before the catch ever runs, which is why the noise was visible
  despite the swallow.
- `trend-discover.worker.ts:235` and `trend-score.worker.ts:185/206` are untouched: they read
  `TrendDiscoverJobData`/`TrendScoreJobData`, whose `pipelineRunId` stays REQUIRED because both
  producers (cron-jobs.ts:724, autopilot.router.ts:352) always pass a real cuid.

## 📒 Insights views + accuracy — what shipped, and the prod data corrections (2026-08-13)

Three PRs, all live. Read the three sections below this one for the mechanisms; this is the ledger.

| PR | What | Verified result on prod |
|---|---|---|
| **#171** | scrape breaker counted API SUCCESS as a scrape miss | FB never-measured **14,104 → 0**; impressions>0 **38.9% → 99.9%**; reach>0 **14.0% → 99.8%** |
| **#172** | `views` as a first-class metric | schema applied via `db push`; IG backfilled 66,487 + 1,758 rows |
| **#173** | #172 shipped BROKEN — duplicate column + 9 defects | IG **0 of 237** channels impressions-available (duplicate gone); FB **251 of 251** (correctly keeps both) |

**⚠️ Data corrections applied by hand on prod (not in any migration — record them here or they look
like drift):**
1. `views = NULL` + `metricsAvailable.views = false` for **818** FACEBOOK rows that had stored a
   measured `0`. `post_video_views` is VIDEO-only, so a photo/album legitimately returns 0 — but a
   channel of photos then rendered "Views 0", which reads as "nobody watched".
2. `metricsAvailable.impressions = false` on **66,293 ExternalPost + 1,641 AnalyticsSnapshot** rows
   for IG/YT/Threads/Reddit/dev.to. **A code fix alone was not enough**: captures store their own
   declarations, so the duplicate column would have persisted until every row happened to
   re-capture.
3. IG/YT `views = impressions` backfill (**66,487 + 1,758** rows, 2.27B views) — exact, because
   that slot provably always held views.

**Recapture floor is STILL SET** (`EXTERNAL_RECAPTURE_BEFORE=2026-08-13T05:37:00Z`) so FB rows pick
up `post_video_views`. ⚠️ **Unset it once the FB sweep is clean**, or every run re-measures
everything forever. Progress is measurable — do not quote a figure without a timestamp:

```
2026-08-13 06:0x  FB   38 of 251 channels,  11,720 of ~64,800 rows carry views
2026-08-13 08:5x  FB  128 of 251 channels,  30,001 of  65,480 rows carry views
```

**FB views coverage will never reach 100% of ROWS and that is correct** — `post_video_views` is
video-only and a zero is suppressed, so photo/album/link/status rows legitimately have no views.
Compare channels-with-any-video, never rows.

## 🔴 A capability test that skips the production call shape is not a test (2026-08-13)

**PR #172 shipped its central claim broken, and a green test suite said otherwise.** The static
`CAPS.INSTAGRAM.unavailable = ["clicks","impressions"]` edit was **dead code in production**:
per-capture `metricsAvailable` OVERRIDES the static map at every consumer, and the providers still
declared `impressions: true`. Instagram shipped rendering **Impressions AND Views as two columns
holding the identical number** — measured on 66,073 prod rows, both summing 2.26B, printed twice.

- **Why the test passed:** it called `reportableMetrics([platform])` with ONE argument. **Neither
  production call site does** — `analytics.engagement` and `analytics.postReports` both pass the
  per-capture declarations. The test exercised a shape that only exists in the test.
  [views-capability.test.ts](packages/api/src/__tests__/views-capability.test.ts) now has a
  `production-shaped` block that passes the EXACT `metricsAvailable` objects the providers emit.
- **⚠️ Declaring a metric unavailable requires an EXPLICIT `false` in the provider — omitting the
  key is NOT equivalent.** `gatePostReportRow` treats "this capture declared other keys, so an
  omitted one worked" as available. (Measured: both aggregate paths — `reportableMetrics` and
  `effectiveChannelUnavailable` — are safe with an omitted key; only the per-ROW gate is not. Don't
  assume; the two behave differently.)
- **⚠️ FIX-ORDERING HAZARD.** Making the five providers declare `impressions: false` immediately
  activates every gate keyed on impressions. The per-row engagement-rate suppression
  (`hidden = unavailable.includes("impressions")`) would have blanked the rate for EVERY Instagram
  and YouTube channel. Provider change + all dependent gates are ONE atomic change.
- **`views` availability must equal `views !== undefined`** — the provider emits the value and the
  declaration under the SAME predicate. A stored value beside a `false` declaration (or the
  reverse) is the exact fabricated-zero shape; the aggregate reads `BOOL_OR(views IS NOT NULL)` and
  would count a value the capture disowned.
- **FB `post_video_views` is VIDEO-ONLY, so a 0 is suppressed.** Meta genuinely returns lifetime 0
  for a photo/album (live-probed), so storing it is not a fabricated zero — but within one sweep
  **750 non-video rows** stored 0 and declared it available, and one channel already rendered
  "Views 0". Accepted cost: a genuinely 0-view VIDEO renders "—". Unknown beats a misleading zero.
- **⚠️ `snapshot-dedup` KEYS and the caller's `latest` select must change TOGETHER.** A key in
  KEYS but absent from the select reads `undefined → 0` every comparison, so every capture writes
  unconditionally — reintroducing the 47-snapshots-per-target bloat.
- **A refuted claim hid in the canonical schema.** PR #171 corrected "the feed edge returns
  post_video_views = 0 for every video (measured 40/40)" in `facebook.provider.ts` and
  `social.types.ts` — but the same sentence survived in **`schema.prisma`**, the most
  authoritative place it could hide. When correcting a refuted claim, grep the whole repo for it.
- **Don't put backticks in SQL comments inside a template literal.** I broke the build with this
  twice in one day — the backtick terminates the JS string.
- **⚠️ Re-measure before building a fix for a number a previous fix already moved.** The audit
  flagged "FB aggregates cover only 11-14% of posts"; after the scrape-breaker fix, coverage was
  99.8% and the planned disclosure chip was unnecessary.

## 👁️ VIEWS is a first-class metric — and "Impressions" was the wrong name on 5 of 8 platforms (2026-08-13)

**Surveyed every provider's `getPostAnalytics` return.** Five platforms had no impressions metric at
all and were storing a VIEW count in the `impressions` slot:

| platform | what the "Impressions" column actually held |
|---|---|
| **INSTAGRAM** | Meta's `views` — the `impressions` metric was **deleted in v22.0** |
| **YOUTUBE** | `statistics.viewCount` — Data API v3 exposes no impressions metric |
| **THREADS** | `views` |
| **DEVTO** | `page_views_count` |
| **REDDIT** | `view_count` |
| FACEBOOK | `post_media_view` — renders/plays, **plus** a separate `post_video_views` |
| TWITTER / LINKEDIN | genuine `impression_count` / `impressions` |

- **🔴 On Facebook the two are genuinely different numbers.** Live-measured on ONE reel:
  `post_media_view` **5,063** (matches the Video node's `fb_reels_total_plays` 5,069) vs
  `post_video_views` **1,468** — a **3.45×** gap. Both columns are real; conflating them
  misreports Facebook views by a factor of three. Every other platform's two values are the SAME
  number, so those declare `impressions` unavailable and show ONE honest Views column.
- **`post_video_views` was already requested on every call and never read** — it is in
  `FB_INSIGHT_METRICS_BASE`, so surfacing it costs **zero extra quota, no App Review, no
  reconnect**. What blocked it was a code comment asserting it "returns 0 for every video
  (measured 40/40)", which was the last-wins parse reading its trailing `period=day` row.
  **A measurement taken through a known-buggy parser is not evidence about the API.**
- **Storage:** `AnalyticsSnapshot.views` / `ExternalPost.views` are **`Int?` — nullable on
  purpose**. NULL means "never captured" and renders "—"; `@default(0)` could not distinguish that
  from a measured zero. Persist with `?? null`, **never `?? 0`**.
- **⚠️ Availability for `views` is derived from the DATA (`BOOL_OR(views IS NOT NULL)`), not from a
  `metricsAvailable` key.** The metadata rule is "has_meta but key absent ⇒ available", which would
  declare views available on every capture that predates the column and render a confident 0
  across all history. The column is nullable and therefore self-describing.
- **⚠️ The engagement-rate denominator is `impressions ?? views`, NOT impressions alone.** Gating
  on impressions would blank the rate for every Instagram and YouTube channel — the largest
  population here. Same rule in `gatePostReportRow` and in the UI's Eng. Rate column gate
  (`c.key === "impressions" || c.key === "views"`).
- **IG writes the SAME number to both slots deliberately.** `views` is the honest column;
  `impressions` is retained so historical rows and the rate denominator behave byte-identically.
  The static capability map is what stops it rendering twice.
- **Deploy mechanics:** schema changes apply via `prisma db push` in the migrate container — a
  nullable column needs no migration file. After deploying, set `EXTERNAL_RECAPTURE_BEFORE` to the
  deploy timestamp so existing rows re-capture and pick up `views`; that is exactly what the floor
  is for. IG/YT history can be backfilled instantly with `views = impressions` because that slot
  provably always held views.
- Tests: [facebook-video-views.test.ts](packages/social/src/__tests__/facebook-video-views.test.ts) (7),
  [views-capability.test.ts](packages/api/src/__tests__/views-capability.test.ts) (16). Four
  pre-existing tests asserted the old mislabelling (`impressions === 100` for IG/YT) and were
  updated with notes.

## 🔴 The scrape breaker counted SUCCESS as failure — FB reel measurement collapsed (2026-08-12)

**A capability improvement silently disabled the pipeline that fed it.** When
`FB_MEDIA_VIEW_METRICS_ENABLED=true` landed (2026-08-11 11:35 UTC), FB reel measurement stopped
within the hour. Found by audit, not by an alert.

- **Mechanism — three correct pieces composing into a stall.** (1) `getExternalPostAnalytics`
  returns EARLY with `source: "api"` whenever `post_media_view` yields a positive count — the happy
  path, no scrape needed. (2) The external-sync circuit breaker (which exists to detect a soft IP
  ban) inferred "a scrape missed" from `source !== "scrape"` — **which is also exactly what a clean
  API success looks like**. (3) After 5 consecutive *successes* it zeroed `scrapeBudget`, and the
  up-front `if (wantsScrape && scrapeBudget <= 0) continue;` then skipped **every remaining reel in
  the account without measuring it at all**.
- **Measured damage:** scrape-sourced captures `1,824/h → 0` inside the flag-flip hour and stayed
  0 for a day; **12,845 of 13,615 FB reels (94.3%) unmeasured or stale**, backlog *growing* ~163/day
  (933 new reels/day vs ~770 measured). Non-reel FB was fully caught up the whole time, which is why
  nothing looked broken. The scraper itself was fine — run live it returned real numbers in ~2s, so
  the "deploy IP is blocked" hypothesis was wrong.
- **Fix:** `SocialAnalytics.scrapeAttempted` is set ONLY when a scrape actually executed, and the
  breaker keys off that. **Never re-derive a scrape miss from `source`** — locked at the source
  level by [external-video-budget.test.ts](apps/worker/src/__tests__/external-video-budget.test.ts)
  (comments stripped before matching, since the explanatory note quotes the banned expression).
  Arithmetic extracted to pure [scrape-budget.ts](apps/worker/src/lib/scrape-budget.ts).
- **The up-front skip moved AFTER the capture** (`shouldDeferUnmeasured`): defer only when the row
  wanted a view count, no scrape was available, AND the API supplied no impressions either. The old
  guard predated the media-view metrics and was discarding good API captures to protect a fallback
  that is no longer needed.
- **🔴 Companion fix — availability must come from the SAME row as the value.** `presentMetricNames`
  iterates EVERY row, so a lone stale `period=day` row marked a metric present, while the value came
  from `selectLifetimeRow`. A day-only response therefore stored **0 declared available** — a
  fabricated zero. **Measured: 113 FB rows on 2026-08-12** with `impressions>0, reach=0,
  source=api, metricsAvailable.reach=true`, one storing reach 0 while Graph reported 16,438.
  `post_media_view` is lifetime-only, which is why impressions survived on the same row — that
  asymmetry fingerprints the bug. Use **`hasTrustedValue`**, never `present.has`, for any
  metricsAvailable key derived from insight rows.
- **⚠️ Two code comments were REFUTED by live probing and corrected** (facebook.provider.ts,
  social.types.ts): both claimed the feed edge "returns `post_video_views` = 0 for every video
  (measured 40/40)". It returns a real `lifetime` value (1,468 on a live reel) plus a trailing
  `period=day` row valued 0 — the 40/40 zero **was the last-wins parse**. That comment is what kept
  a working metric from ever being wired up. **A measurement taken through a known-buggy parser is
  not evidence about the API.**

## 🔁 The PERPETUAL "reconnect channels" banner — an ORPHANED channel row (2026-08-12)

**A channel left out of a later consent can never be healed by reconnecting, because the reconnect
never touches it.** Root-caused live on prod; fix on branch `fix/orphaned-channel-grant-2026-08-12`.

- **The mechanism.** The Meta OAuth callback upserts **only the pages/accounts the platform
  returns** for that consent. A page the user does not tick is never visited, so its
  `metadata.insightsHealth` keeps whatever it last had — and the only other thing that clears a
  verdict is a **clean capture** (`shouldApplyHealthVerdict`), which can never happen while the
  token keeps failing. **Measured:** one consent on 2026-08-11 granted 72 pages and healed all 72
  channels; the single page left out kept a verdict written 2026-08-10 reading *"The platform
  rejected the stored access token. Reconnect this channel."* The owner reconnected repeatedly on
  that advice. The banner was right about the symptom and **wrong about the remedy**.
- **🔴 `#190` + `error_subcode 492` is NOT a dead token.** *"The user must be an administrator,
  editor, or moderator of the page in order to impersonate it…"* — on the same request the backing
  **user token was `is_valid: true`**, held all 12 scopes, had `data_access_expires_at` 3 months
  out, and read **72 other pages fine — 33 of them in the SAME Business** as the failing one. So
  it is not the credential, not a scope, not the 90-day cliff, and **not business-wide 2FA**
  (ruled out by those 33). `diagnoseMetaError` now checks the **subcode BEFORE** the broad
  `TOKEN_INVALID_CODES` test — 492 arrives *with* code 190, so the generic branch swallowed it.
- **⚠️ Deselection vs role-loss is UNDETERMINABLE through the API** (`me/assigned_pages` → `#10`;
  `{page}/roles` needs the very page token you cannot mint). Do NOT assert either cause. Both are
  fixed by the same action, so the copy names the **action** ("reconnect → *Edit settings* → tick
  it; if it is not listed, pause/disconnect"), never a cause.
- **⚠️ `markChannelsMissingFromGrant` ([orphaned-grant.ts](packages/api/src/lib/orphaned-grant.ts))
  is deliberately NARROW — only channels ALREADY `needs_reconnect` are re-stamped.** A workspace
  can hold two platform logins granting different page sets; reconnecting login B must never
  slander login A's healthy channels. It also **fails CLOSED on an empty grant** (an empty page
  list is evidence of an upstream failure, not of mass revocation) and is **idempotent**. It runs
  best-effort after the upsert loop — a bookkeeping failure must never fail a connect that already
  succeeded.
- **⚠️ Every actionable `AnalyticsDegradeReason` MUST be listed in `deriveInsightsHealth`.** An
  unlisted reason falls through to `"ok"`, marking a channel that reports nothing as healthy —
  silent data loss with no explanation anywhere. `page_access_lost` outranks `token_invalid` in
  `worstDegradation` so the specific diagnosis is not discarded when both occur.
- **Scale (measured):** 67 of 100 Digital-Sukoon-owned pages are non-impersonable by that login;
  **84 channels** repo-wide carry `needs_reconnect`; **5 of 13** stored FB user tokens are already
  invalid. The banner shows a small number only because it is **scoped to the active workspace**.
- ⚠️ **`channel.connected` is not audited** (only `channel.disconnected`), so the audit log cannot
  confirm a reconnect. Token `issued_at` + row `updatedAt` is the reliable substitute. **Counting
  distinct DECRYPTED `userAccessToken` values per org = counting distinct consents** — that is
  what cracked this, and it costs zero API calls.
- **METHOD:** `me/accounts` returning N pages proves those N are granted; it proves **nothing**
  about *why* a missing one is missing. A single such call is an *effect*, not a *cause* — I first
  concluded "admin lost, reconnect can never fix it" from exactly that, and both halves were wrong.
- Tests: [orphaned-grant.test.ts](packages/api/src/__tests__/orphaned-grant.test.ts) (14),
  plus the 492 cases in [meta-insight-diagnosis.test.ts](packages/social/src/__tests__/meta-insight-diagnosis.test.ts)
  and [channel-insights-health.test.ts](apps/worker/src/__tests__/channel-insights-health.test.ts)
  — all three verified FAILING against `main` in a throwaway worktree before the fix.

## 🔑 Meta token lifetime — the 90-day DATA-ACCESS cliff (2026-08-06) — READ before debugging "insights stopped working"

**This is why Meta insights die every ~3 months, and it had ZERO monitoring.** All live-verified from prod with `debug_token` on freshly reconnected channels.

- **Meta tokens do NOT expire, but their DATA ACCESS does.** Both FB **Page** tokens and IG **user** tokens report `expires_at = 0` (⇒ never) **and** `data_access_expires_at = +90 days`. A token stays valid for **posting** indefinitely while losing the right to **read data** at the 90-day mark. So "the token expired" is almost never the right diagnosis — say "data access lapsed".
- **`Channel.tokenExpiresAt` is legitimately NULL for every Meta channel** (974 FB + 364 IG measured) because `expires_at` really is never. That is CORRECT — do not "fix" it by inventing an expiry.
- **⚠️ `scheduleTokenRefreshes` has never selected a single Meta channel, and cannot.** It filters `tokenExpiresAt: { lte: soon }`, and in SQL `NULL <= x` is NULL ⇒ row excluded. Measured: **1338 of 1339** active FB+IG channels unreachable by that cron. This is now documented in the function itself — it is NOT a bug to fix, because:
- **🔴 A SERVER-SIDE REFRESH CANNOT EXTEND DATA ACCESS — verified empirically.** Re-exchanging a live IG token via `grant_type=fb_exchange_token` returned a new token whose `data_access_expires_at` was **byte-identical (delta 0 days)**. Only a **user re-authorization** through the consent dialog resets the window. So auto-refresh is useless here; do not build it. The only remedy is a reconnect, and the only useful engineering is knowing the deadline in advance.
- **What was built instead:** [meta-data-access.ts](packages/social/src/utils/meta-data-access.ts) `fetchMetaTokenWindow` (one `debug_token` call) is called **ONCE PER CONSENT** in the OAuth callback (the same user token backs every Page/IG account from that consent) and stamps `Channel.metadata.dataAccessExpiresAt`. `evaluateChannelInsightsStatus` ([insights-health.ts](packages/api/src/lib/insights-health.ts)) then yields `ok | expiring_soon | needs_reconnect` (warn window `DATA_ACCESS_WARN_DAYS = 14`), driving the Insights banner + a per-channel "Insights end in Nd" badge. A live capability failure OUTRANKS a future deadline (it's broken now). `scheduleMetaDataAccessBackfill` (daily) fills the value for pre-existing channels — **token-DEDUPED and hard-capped at 40 calls/run**, because a naive 1328-channel `debug_token` sweep trips `#4 Application request limit reached` (that happened during the audit).
- **Probing tokens:** only DIRECT `prisma.channel.findUnique/findFirst/findMany` auto-decrypts `accessToken`. `/me/permissions` does NOT work on an FB **Page** token (`me` resolves to the Page, which has no `permissions` edge → `#100 nonexisting field`) — use `debug_token` with an app token (`{id}|{secret}`) for Page tokens.

## 📊 Engagement rate MUST pool over impressioned posts only (fixed 2026-08-06)

**The bug it prevents was live on prod: a channel showed `Eng. Rate 1400.00%`.** The rate summed
the numerator over **all** of a channel's posts but built the denominator from **only** the posts
that reported impressions. On Facebook only VIDEO posts carry an impression figure, so a
channel's entire reaction count got divided by one video's view count (14 reactions ÷ 1 view).

- The correct rule already existed in [engagement-rate.ts](packages/api/src/lib/engagement-rate.ts)
  (`computeEngagementRate`: only rows WITH impressions contribute to **both** sides) and
  `analytics.engagement` used it. **`perChannelStats` and `groupStats` never did** — they
  computed the rate inline from raw channel sums, and `group-stats.ts` `rateFromRows` pooled at
  *channel* granularity, inheriting the inflated numerator one level up (group "fb" showed
  32.76% where the truth was 10.34%).
- Fix: `fetchChannelStatRows` emits `impressioned{Impressions,Likes,Comments,Shares}` +
  `impressionedPosts` via `SUM(...) FILTER (WHERE s.impressions > 0)`. **Any new rate calculation
  must use those, never the raw sums.** Verified prod values: Bollywood `8.77% → 7.02%`,
  Contents of bollywood `1400% → 200%`.
- **Also disclose the base.** `engagementRateBasis {impressionedPosts, totalPosts}` renders as
  `7.02% (1/10)`. A rate derived from one post must not read as the channel's overall rate — on
  Facebook that is the *normal* case. Zero base ⇒ **"—"**, never `0.00%`.
- Locked by [engagement-rate-pooling.test.ts](packages/api/src/__tests__/engagement-rate-pooling.test.ts)
  (reproduces both prod numbers) and the real-Postgres
  [insights-availability-sql.e2e.test.ts](packages/api/src/__tests__/insights-availability-sql.e2e.test.ts).

## "Posts" ≠ the platform's post count (a recurring false bug report)

Channel Performance's **"Posts sent"** counts posts published **through PostAutomation** inside
the selected date range. The platform's own count is legitimately higher. **MEASURED 2026-08-06**
by diffing the Page's `published_posts` edge against our `PostTarget` rows:

| | Bollywood | Contents of bollywood |
|---|---|---|
| Facebook reports | 13 | 12 |
| our DB | 10 | 7 |
| id-matched both | 8 | 6 |
| only on Facebook (posted directly) | 5 | 6 |
| only in our DB | 2 | 1 |

Both sides close: `8+5=13`, `8+2=10`. ⚠️ **"only in our DB" is partly an artifact:** video
publishes store a bare **Video-node id** while `published_posts` returns `{page}_{post}` ids, so
videos can never be id-matched. One of Bollywood's two was still live (the reel scraper returned
57 views for it in the same run); only `1748002179986936` was genuinely deleted. Column renamed +
footnoted so the comparison stops looking like a bug.

## ✅ Disconnecting a channel is now a SOFT delete (2026-08-06) — history is preserved

`Channel.disconnectedAt DateTime?` replaces the old hard `delete`. Three states:

| State | `isActive` | `disconnectedAt` | Postable | Channels page | Insights |
|---|---|---|---|---|---|
| Connected | `true` | `null` | ✅ | ✅ | ✅ |
| Paused | `false` | `null` | ❌ | ✅ badge *Paused* | ✅ history |
| Disconnected | `false` | set | ❌ | hidden | ✅ history, badge *Disconnected* |

- **`channel.delete`/`deleteMany` must NEVER return** — locked by
  [channel-soft-delete.test.ts](packages/api/src/__tests__/channel-soft-delete.test.ts). `PostTarget.channel`
  is `onDelete: Cascade`, so a hard delete destroys every record of posts sent to the channel plus
  its Insights history (see the section below for the damage already done).
- Disconnect writes `accessToken = DISCONNECTED_TOKEN` (exported from `@postautomation/db`),
  **not `""`**: the column is NOT NULL and `encryptToken("")` returns `null`, so an empty string
  makes Prisma reject the update ("Argument `accessToken` must not be null") — i.e. disconnect
  would throw. Caught by the real-Postgres test, not by tsc. The real credential is still
  destroyed; if the sentinel ever reaches a platform call it fails auth, which the insights-health
  layer already surfaces as "reconnect this channel".
- **Reconnect REVIVES the same row** — every OAuth upsert clears `disconnectedAt` alongside
  `isActive: true`. This preserves history *and* stops the duplicate-channel proliferation that
  disconnect→reconnect used to cause. The test asserts one `disconnectedAt: null` per
  `isActive: true` site; **add both when adding a platform.**
- **Posting guards:** `post.create`/`post.update` and `assertChannelsOwned` (chat/agent actions)
  filter `disconnectedAt: null`. Without them a disconnected, token-less channel could be targeted
  and would only fail at publish time.
- **Insights count history from paused AND disconnected channels** (owner decision: "count all
  real history"). The stat aggregate no longer filters the Channel join on `isActive` — that
  filter is precisely why disconnecting made history vanish. ⚠️ Consequence: org totals are
  *higher* than before, because real engagement on paused/disconnected channels now counts. Rows
  carry `channelStatus` so the UI badges them, and they age out of the window naturally.

## 📊 Shares per platform — what is actually obtainable (settled 2026-08-07)

| platform | shares? | source | notes |
|---|---|---|---|
| **FACEBOOK** | ✅ yes | post-FIELDS edge `?fields=shares` | needs `pages_read_user_content`. Graph **OMITS** the key at zero, so absent ≠ 0. |
| **INSTAGRAM** | ✅ yes | insights `shares` metric | present in FEED/REELS/STORY sets. Measured max on prod: **27,119** on one post. |
| **YOUTUBE** | ❌ **never** | — | Data API v3 `statistics` has **no share count at all**. |

**🔴 YouTube shares are IMPOSSIBLE on the current API — do not try to "fix" this.**
`statistics` exposes only `viewCount` / `likeCount` / `commentCount` / `favoriteCount`. The
provider used to map `favoriteCount` into the shares slot, but Google deprecated that field
years ago and it returns **0 for every video, permanently**. Verified on prod 2026-08-07:
**263 YouTube snapshots, ZERO with shares > 0**, while 78 had likes and 137 had views — the
pipeline is healthy; the metric does not exist. Share counts are only available from the
**YouTube Analytics API** (`sharingService` dimension), a DIFFERENT API requiring
`yt-analytics.readonly` + channel ownership — not wired, and a separate project.
`metricsAvailable.shares: false` is therefore CORRECT for YouTube: the UI renders "—"
("not reported") rather than "0" ("measured as zero").

## 🔁 "Shares not visible in Insights" — an OMITTED key is NOT evidence of availability (2026-08-07)

User-reported. Two different causes, only one of them a bug:

- **INSTAGRAM (63 of 64 posts): not a bug.** Those captures declare `shares:false` AND carry
  `degraded` — dead tokens (`190/460`), so nothing is returned and "—" is correct. Fixed by
  reconnecting, not by code.
- **🐛 FACEBOOK (12 snapshots, 2026-08-02 → 2026-08-07): a real bug.** Those rows have the
  `shares` key **OMITTED** from `metricsAvailable` and `shares = 0`, so they rendered a
  confident **"0 shares"**.

**Root cause — a metric with an INDEPENDENT failure mode cannot inherit availability from
its siblings.** The honesty contract's general rule is *"this capture declared other keys,
so an omitted one must have worked"*. That holds only when every metric came from ONE
platform call. On Facebook it does not: `clicks`/`likes` come from the post-**insights**
edge while `shares` comes from the post-**fields** edge (which additionally needs
`pages_read_user_content`). Insights can succeed — declaring clicks/likes — while the
fields call silently fails, leaving `shares` omitted and stored as 0.

Compounding it: **Graph OMITS the `shares` field entirely for a post with genuinely zero
shares** (verified in the probes), so "0 shares" and "we could not read shares" are
indistinguishable in storage. "—" is the only honest render for a capture that never
declared it.

**Fix is in TWO halves — keep both:**
1. *Write side* (PR #161): `facebook.provider` now declares `shares: shares !== null`
   explicitly, so NEW captures are trustworthy.
2. *Read side* (this change): `requiresExplicitDeclaration(platform, key)` in
   [platform-metrics.ts](packages/api/src/lib/platform-metrics.ts) — currently
   `{ FACEBOOK: ["shares"] }` — makes `gatePostReportRow` AND
   `effectiveChannelUnavailable` render "—" for an undeclared FB `shares`, so the 12 stale
   rows stop lying immediately instead of waiting to self-heal.

⚠️ Deliberately NARROW. Do not widen it to other metrics/platforms without evidence of a
genuinely separate call path — over-applying it would hide real zeros.

**⚠️⚠️ The per-row rule must NEVER be applied to the AGGREGATE — I made exactly this mistake
and it hid real data on prod.** `effectiveChannelUnavailable` receives `declaredAvailable`
as a `BOOL_OR` across EVERY capture on the channel, so it already answers *"did ANY capture
report this metric?"*. An undefined key there means "no evidence at all", NOT "one call
failed". Applying `requiresExplicitDeclaration` there blanked the **Shares column for whole
channels** while the stored `metricsAvailable` held `shares: true` — 629 external posts with
real shares (one Instagram post at 27,119) rendered "—". Fixed by removing the clause from
the aggregate and keeping it in `gatePostReportRow`, which is per-row and where it belongs.
Regression-guarded in [shares-visibility.test.ts](packages/api/src/__tests__/shares-visibility.test.ts). IG reads everything
from one insights call, so its siblings ARE valid evidence and it is excluded.
⚠️ Two pre-existing tests asserted the OLD behavior (`shares === 3` / `=== 0` from an
undeclared key) — they encoded the bug as expected and were updated with a note.
Tests: [shares-visibility.test.ts](packages/api/src/__tests__/shares-visibility.test.ts)
(verified FAILING pre-fix), [facebook-shares-availability.test.ts](packages/api/src/__tests__/facebook-shares-availability.test.ts).

## 🎯 Insights covers POSTS SENT THROUGH POSTAUTOMATION only — direct-post ingestion is OFF (2026-08-19)

**Owner decision, and it REVERSES the default described in the section immediately below.**
Insights measures and displays posts published through PostAutomation end to end. Posts made
directly on a connected FB Page / IG account are **neither fetched from Meta nor shown**. Read
this before debugging anything about "missing" Insights data or the `ExternalPost` table.

- **ONE master switch, plumbed to BOTH containers**: `INSIGHTS_INCLUDE_EXTERNAL_POSTS`
  ([insights-population.ts](packages/queue/src/insights-population.ts), re-exported via
  [packages/api/src/lib/insights-population.ts](packages/api/src/lib/insights-population.ts)).
  **Fail-CLOSED (`=== "true"`)** — an unplumbed compose key arrives as `""`, and a fail-open
  check would read that as ENABLED (the PR #166 incident). Default/unset ⇒ app-published only.
  It lives in `packages/queue` for the same reason `EXTERNAL_POST_FLOOR` does: **the worker
  decides what is INGESTED and the web container decides what is DISPLAYED**, so if they
  disagree you either burn Graph quota on rows nobody can see, or render a population that
  stopped refreshing. Plumbed for web AND worker in `docker-compose.prod.yml` — keep both.
- **What it gates** (4 sites): the `ext_rows` CTE in `fetchChannelStatRows` (Channel
  Performance, Group Performance, engagement tiles, AND chat's `get_analytics`, which shares
  it); the `externalUnion` arm of `fetchPostReportRows` (Reports/CSV/email); the account-level
  enqueue in `analytics.triggerSync` ("Sync Now"); and `scheduleExternalPostSync` (the 2-hourly
  sweep). **`EXTERNAL_SYNC_ENABLED=false` remains an INDEPENDENT ingestion-only brake** —
  either alone stops the sweep.
- **⚠️ `all_rows` is deliberately kept as a single-arm pass-through CTE** (`SELECT * FROM
  app_rows`). That is what makes the ~60-line outer aggregate — `availExpr`, the
  impressioned-only sums, `COUNT(DISTINCT post_key)`, `hasLegacySnapshot` — **byte-identical**
  in both modes. Inlining `app_rows` into the outer SELECT is a "tidier" diff that silently
  re-derives every honesty rule. Don't.
- **⚠️ POSITIONAL PARAMS ARE UNCHANGED ($1 org, $2 from, $3 to, $4 platform).** The dropped arm
  consumed the same four, so nothing renumbers — but in a `$queryRawUnsafe` template a shift
  here would rescope the aggregate to **another organization**, i.e. an IDOR, not a cosmetic
  bug. Locked by an explicit `expect(params).toEqual([...])`.
- **The gate precedes the DB round-trip** in both `scheduleExternalPostSync` and `triggerSync`.
  That channel query covers every active FB/IG row (~1,339 on prod); running it to discard the
  result is waste with no upside.
- **Server tells the UI, the UI never infers.** `analytics.engagement` and
  `analytics.postReports` return **`includesDirectPosts`**, and `externalFloorLabel`/`Iso` are
  **undefined** when excluded. Every direct-post qualifier in the UI is **gated on that flag,
  never deleted** — so re-enabling the population restores its disclosure with it. Channel
  Performance's column flips `Posts` ⇄ `Posts sent` (bare "Posts" over-claims when the
  platform's own count is legitimately higher — measured: FB reported 13 where we published
  10). Reports' "Direct" badge is data-driven off `r.isExternal`, so it goes dark on its own.
- **⚠️ Existing `ExternalPost` rows are RETAINED, not deleted** (132k+ on prod). They are
  excluded from every read path, so this is fully reversible. Deleting them was not asked for
  and would be irreversible. `EXTERNAL_POST_FLOOR` / `EXTERNAL_RECAPTURE_BEFORE` /
  `EXTERNAL_METRICS_PER_RUN` are inert while the switch is off.
- **Verified no side-effect on app-published FB freshness:** prod has
  `FB_ANALYTICS_SYNC_ENABLED=true`, so `scheduleFacebookAnalyticsSync` still refreshes FB
  app-published targets. External sync never fed `AnalyticsSnapshot` (it writes `ExternalPost`
  rows only), so turning it off cannot freeze app-published metrics. **Check that flag before
  concluding otherwise.**
- **⚠️ The `*.e2e` suites inline a HAND-COPIED approximation of the aggregate** (it had already
  drifted — missing the `views` column and the platform filter), so they cannot catch a syntax
  error in the statement the app actually sends. Since the population switch makes the SQL
  *structural* (two shapes), a real-Postgres block that calls the **production**
  `fetchChannelStatRows` in BOTH modes was added to
  [external-posts-insights.e2e.test.ts](packages/api/src/__tests__/external-posts-insights.e2e.test.ts).
  Run it after any change to that query:
  ```bash
  cd packages/db && DATABASE_URL="postgresql://postautomation:postautomation_dev@localhost:5433/postautomation" npx prisma db push --skip-generate
  cd .. && set -a; source .env; set +a
  DATABASE_URL="postgresql://postautomation:postautomation_dev@localhost:5433/postautomation" LIVE_E2E=1 npx vitest run external-posts-insights insights-availability-sql
  ```
- **To re-enable**: set `INSIGHTS_INCLUDE_EXTERNAL_POSTS=true` on **both** web and worker and
  redeploy. Re-read the cost notes on `EXTERNAL_POST_FLOOR` first — listing is cheap (~1 call
  per 100 posts) but **METRICS are 2 Graph calls PER POST**.
- Tests: [insights-population.test.ts](packages/queue/src/__tests__/insights-population.test.ts) (6),
  [insights-app-published-only.test.ts](packages/api/src/__tests__/insights-app-published-only.test.ts) (14),
  [external-sync-gate.test.ts](apps/worker/src/scheduler/__tests__/external-sync-gate.test.ts) (7),
  [insights-empty-state.test.ts](apps/web/lib/insights-empty-state.test.ts) (6),
  [insights-health-population-scope.test.ts](packages/api/src/__tests__/insights-health-population-scope.test.ts) (4).
  ⚠️ The worker suite pins `EXTERNAL_SYNC_SHARDS=1`: the sweep is sharded by a stable hash, so
  with the default 4 a single fixture account lands in the active shard 1 run in 4 — which made
  "enqueues nothing" pass for the wrong reason. Full suite 2489 passed / 0 failed.

### 📏 MEASURED ON PROD before deploying (2026-08-19)

**Call waste eliminated: ~62,000 Graph calls in a 6-hour window** (31,083 direct posts × 2 calls
each) ≈ **~250k calls/day**, against 288,147 direct-post rows on 918 channels. ⚠️ This also
REDUCES publish risk: FB `usageCache` is MODULE-GLOBAL and shared with the publish path, and at
≥95% app usage every publish Graph call sleeps an uncapped 60s — so the old volume could stall
PUBLISHING. Turning it off makes posting safer, not riskier.

| org | app-published (what Insights now shows) | direct rows removed from view | active channels |
|---|---|---|---|
| nikhil's Workspace | **105 posts** across 39 channels, 3.33M impressions, 29,434 likes | 40,125 | 121 |
| karankumar1166dt | **23 posts** across 4 channels | 2 | 3 (+1 disconnected) |
| tabish@dashmani | **2 posts**, 0 impressions | 40,125 | 121 |

- ⚠️ **`tabish@dashmani`'s workspace legitimately looks near-empty** (2 posts, zero engagement) —
  it has barely published through the app. That is the honest number, not a bug. Its 40,125 direct
  rows are the SAME rows as nikhil's: **all 121 platformIds are shared between the two orgs**, and
  external sync fans one account's posts out to every channel row for it, so identical counts
  across orgs are expected, not a query bug.
- **✅ DISCONNECT/RECONNECT PROVEN SAFE on real rows.** Ran the ACTUAL production statement (dumped
  from the code, not hand-copied) against prod via `PREPARE`: karan's **disconnected** channel
  `contenttt0505` (`isActive=false`, `disconnectedAt` set) **still appears**, carrying its 1 post
  and `hasSnapshot=true`, with availability flags `false` so its metrics render `—` rather than
  fake zeros. `app_rows` deliberately does NOT filter `c."isActive"` (owner decision 2026-08-06),
  and `perChannelStats` keeps `isActive || hasRow`, so **no channel vanishes on pause/disconnect
  and reconnecting revives the same row.** Both zero-cases render honestly: one channel shows a
  real `0` (Meta measured zero), the other `—` (not reported).

### 🔧 UI gaps this change CREATED, and how they were closed

Found by a dedicated audit pass; each verified against source/prod before fixing.

- **🔴 The zero-state banner started blaming sync lag for a permanent condition.**
  `perChannelStats` keeps every active channel and LEFT-joins stats, so a workspace that posts
  mainly directly now gets a full table of all-zero rows → the old single banner fired, saying
  *"no engagement data has synced yet … try Sync Now, or check back later"*. Clicking Sync Now
  then answered the **opposite** — "Nothing to sync". Telling a user to wait for data that cannot
  arrive is a false statement about the system, not just unhelpful copy. Now TWO states via the
  pure [insights-empty-state.ts](apps/web/lib/insights-empty-state.ts): `postCount === 0`
  everywhere ⇒ "these channels haven't received posts through PostAutomation in this range"
  (no Sync Now suggestion); `postCount > 0` with zero metrics ⇒ the original sync-lag copy, which
  is correct there. ⚠️ `no_app_posts` is suppressed when direct posts ARE included, since
  `postCount` then counts them too.
- **🔴 The Super Agent asserted the old population and the LLM repeated it.**
  `chat.router.ts` wrote `"Engagement (last 30 days, all posts on connected channels …)"` into a
  `chatMessage` that the model reads back and paraphrases. `get_analytics` shares
  `fetchChannelStatRows`, so the claim became false. Now "posts published through PostAutomation".
  ⚠️ Keep the literal substring `last 30 days` — `chat-dashboard-parity.test.ts` asserts it.
- **🟡 The reconnect banner would have nagged forever about channels Insights no longer measures.**
  Measured: **673 active channels carry `needs_reconnect`; 665 (98.8%) have NEVER held an
  app-published PostTarget.** Those verdicts were written by `external-post-sync.worker`'s
  `writeHealth`; with that sweep dormant such a channel is visited by NEITHER health writer, and
  `shouldApplyHealthVerdict` clears `needs_reconnect` only on a later CLEAN capture — so the
  verdict freezes on screen. That is the perpetual-banner class PR #170 fixed, re-entered by a new
  mechanism. `analytics.insightsHealth` is now scoped to `postTargets: { some: { status:
  "PUBLISHED" } }` when direct posts are excluded — **self-maintaining, because that is exactly
  the set analytics-sync revisits**, so verdicts stay fresh and can still self-clear. Preferred
  over a one-off metadata cleanup for that reason. Scope is dropped when the flag is on.
- **🟡 `hasChannels` was dead code with a now-wrong name** (zero readers; it meant "channels with
  rows in the window", not "the org has channels") — deleted, so nobody revives it as a false
  signal. A genuine has-channels signal should come from `platformsInWindow` / `channel.list`.
- **Stale rationale corrected in 4 places** (`chat.router` docblock, `chat-dashboard-parity`
  header, `external-post-sync.worker` header, `external-post-dedup`): all argued the shared
  aggregate mattered because it CAUGHT direct posts — "the LARGER population, ~5x more rows".
  That reason is now **inverted** (sharing is what keeps chat EXCLUDING them); the capability-gate
  and `views` reasons stand. Per this file's own rule: when a claim is refuted, grep the repo.
- **Checked and clean:** every `externalFloorLabel`/`Iso` consumer is already guarded
  (`!!directFloorIso`, `?? "the coverage start date"`, or a ternary), so no "included from
  undefined onward" is reachable; the CSV header and emailed report never referenced the floor or
  the population; `includesDirectPosts` is read with `=== true` so a stale client cannot crash;
  "No active channels found" only fires for orgs genuinely without channels.

### 🚚 DEPLOYED 2026-08-19 (PR #178, merge `f94046c`) — and the trap it exposed

Flag verified `false` in BOTH containers; new code and new copy confirmed in the deployed
`.next/server` bundle. Publishing stayed clean through the deploy (0 PUBLISHING before and after,
0 FAILED, 0 ambiguous, publish queue 0/0/0).

- **🔴 GATING THE CRON DOES NOT STOP WORK ALREADY QUEUED.** Immediately after deploy the worker was
  still logging `[ExternalSync] …` and spending Graph calls: **99 jobs sat waiting in
  `bull:external-post-sync`**, enqueued by the last PRE-deploy cron run (worth up to ~30k calls).
  The deploy replaced the code, not Redis — queue state survives a restart by design. Drained with
  BullMQ's own `drain(true)` from a one-off tsx script inside the worker container (`docker cp` +
  `/app/node_modules/.pnpm/node_modules/.bin/tsx`), which is safe only because those jobs write
  rows no read path consumes; `bull:post-publish` was verified untouched. **`drain()` does NOT kill
  `active` jobs** — 2 finished naturally afterwards. **Whenever you disable a producer, check the
  consumer's queue depth in the same session.**
- ⚠️ **A per-minute ROW rate is not a per-minute POST rate.** `measured=37 channels=5` writes **185**
  `ExternalPost` rows, because one account fans out to every channel row sharing it. The winding-down
  tail looks ~5× larger than it is; don't mistake it for the sweep still running.
- ⚠️ The `auto-healer` ErrorLog rows every ~10 min ("4 permanent failures detected… rate_limit") are
  **pre-existing** (the known duplicate-warning finding), not deploy fallout. Check timestamps
  against pre-deploy before blaming a release.
- **Orgs materially affected (measured):** DASHMANI 314 app-published / 66,206 direct hidden ·
  nikhil's 105 / 40,150 · sds 4 / 66,420 · Digital Sukoon 4 / 65,870 · Tabish's 2 / 40,150 ·
  **arman's 0 / 9,494 — a completely empty Insights page.** Four of six now read near-empty. That is
  the honest number, and precisely the case the `no_app_posts` banner exists to explain.
- **Inert leftovers on prod** (harmless while the switch is off; decide explicitly if ever cleaning
  up): `EXTERNAL_METRICS_PER_RUN=150`, `EXTERNAL_VIEW_SCRAPE_ENABLED=true`,
  `EXTERNAL_SCRAPE_PER_RUN=40`. **`FB_ANALYTICS_SYNC_ENABLED=true` must STAY** — it serves
  app-published FB targets, which are now the whole population.

### 🔎 "No metrics visible whatsoever" (2026-08-21) — NOT A BUG. The population is simply tiny.

Reported as a regression after the switch. **Investigated three ways; the code is correct.** Record
this before re-debugging it.

**How it was proved (do not re-derive by reasoning — reproduce these):**
1. **Server-side, real procedures, real DB.** Ran `createCallerFactory(analyticsRouter)` inside the
   PROD web container against the live database for every org that has data. ⚠️ Must run from
   INSIDE a package dir (`/app/packages/api`) — pnpm's isolated layout means `@postautomation/db`
   resolves only via `packages/<pkg>/node_modules` (quirk #10), so a script at `/app` fails with
   `Cannot find module '@postautomation/db'`. Result: **every org with app-published posts returns
   fully populated payloads** — DASHMANI 386 rows / 700,869 impressions / 500,063 reach;
   nikhil 121 rows / 3,336,129 views / 28,950 likes; `hasSnapshot: true`, `reportableMetrics`
   correct.
2. **The real page in a browser, on an org WITH data** (superadmin → /admin/users → Impersonate).
   nikhil's Workspace renders Views 3.3M, Likes 28.9K, Reach 236.8K, Eng. Rate 0.87%, and a
   populated table (paptalks 4 posts / 122.2K views / 932 likes / 0.79%). Impressions correctly
   absent (IG-only org). No banners. **The UI works.**
3. **38-agent adversarial code review**: 32 candidate root causes, **all 32 refuted**, zero
   confirmed. Notably `reportableMetrics` **fails OPEN** — `reportableStat.size === 0 || …` means an
   empty capability set renders EVERY tile, not none, so a broken capability computation could only
   ever show all-zero tiles, never missing ones. `hasChannels` was git-verified dead BEFORE the edit.
   `includesDirectPosts` gates copy only, never a numeric value.

**THE ACTUAL REASON (measured):** app-published volume is tiny next to direct-post volume.

| | count |
|---|---|
| orgs total | 50 |
| orgs with active channels | 17 |
| orgs that have EVER published through PostAutomation | **11** |
| orgs that published within the last 30 days (the page's DEFAULT window) | **5** |

So ~71% of orgs with channels see an empty Insights page, and that is arithmetic, not a defect.
Before 2026-08-19 every one of them showed thousands of rows because **the same Meta accounts are
shared across many orgs** and external sync fanned one account's posts into every channel row — which
is also why "the columns used to populate accordingly". ⚠️ The owner's own workspace is one of the
sparse ones (**2 posts, genuinely 0 engagement**), so signing in as `tabish@dashmani.com` shows an
empty page that is nonetheless truthful. Check WHICH workspace a report comes from before debugging.

**Metric CAPTURE is unaffected** — `AnalyticsSnapshot` writes continued across the deploy
(272/361/276/175 per day around it). It is bursty because the cron is 6-hourly; a quiet hour is not a
stall.

**Two GENUINE defects this investigation did find, both fixed:**
- **🔴 The zero-state banner blamed a pending sync for a settled fact.** Tabish's Workspace showed
  "no engagement data has synced yet — try Sync Now" for two posts that BOTH already had snapshots
  (`hasSnapshot: true`); their engagement is genuinely zero, so Sync Now could never change it — the
  same "wait for data that cannot arrive" falsehood one layer deeper. `deriveInsightsEmptyState` now
  returns **`zero_engagement`** when every posted row is captured, and only says `no_metrics_yet`
  while a capture is actually outstanding (ANY uncaptured row wins, since real work is pending).
- **🔴 History outside the default window was invisible with no hint.** 11 orgs have published
  through the app but only 5 within 30 days, so six orgs own real history and saw a blank page.
  Saying "you haven't published here" would be FALSE. `analytics.overview` now returns
  **`publishedAllTime`** (one cheap indexed COUNT) and the new **`no_app_posts_in_range`** state says
  "none in this range, but N in total — try 90 days", which is the opposite advice from
  `no_app_posts` and therefore a separate state.

**⚠️ THE OPEN PRODUCT DECISION (not a bug to fix):** if Insights should look populated for most
users, the only lever is the population itself — `INSIGHTS_INCLUDE_EXTERNAL_POSTS=true` on both
containers restores direct posts with no code change (and re-incurs ~250k Graph calls/day). Keeping
it off is honest but sparse. Do not "fix" the sparseness by widening the population silently; that
reverses an explicit owner decision.

## 🎥 `total_video_impressions` is RETIRED — video_insights asks for `total_video_views` only (2026-10-27)

Prod worker logged `[Facebook] video_insights failed for <id>: (#100) The value must be a valid
insights metric` for every Facebook video. Meta retired `total_video_impressions` (and the other
video impression metrics) in June 2026 for ALL Graph versions. Both `video_insights` calls asked
for `total_video_impressions,total_video_views`, and one retired name 400s the WHOLE call, so the
valid `total_video_views` was lost too and FB video views fell back to the scraper or "—".

- The metric list now lives in ONE constant, `FB_VIDEO_INSIGHT_METRICS` in
  [facebook.provider.ts](packages/social/src/providers/facebook.provider.ts), used by
  `getVideoAnalytics` and `getExternalPostAnalytics`. Views map onto impressions as before.
- ⚠️ `#100` maps to NO degradation, so a retired name produces no banner and no health verdict.
  The worker log line is the only signal. Probe any new name on its own against a live token.
- [facebook-video.test.ts](packages/social/src/__tests__/facebook-video.test.ts) asserts the
  retired name is never requested (verified failing against the old request).

## 🎬 FACEBOOK REELS need their VIDEO id resolved to a POST id, or they report nothing (2026-08-25)

**Reported as "I watched and shared the reel but only likes and comments are fetched".
The data was available the whole time, on the same token.** LIVE-PROBED the exact posts:

| | Video node (what the code asked) | resolved POST node |
|---|---|---|
| Maahadev reel | `video_insights` → **EMPTY200** | `post_media_view=4` `post_total_media_view_unique=1` `post_video_views=1` |
| LastSawan reel | `video_insights` → **EMPTY200** | `post_media_view=5` `post_total_media_view_unique=1` `post_video_views=1` |

- **Mechanism.** A Facebook VIDEO publish stores a **BARE Video-node id** in
  `PostTarget.publishedId` (the `{page}/videos` edge returns only `{id}`), while every
  other path stores a composite `{pageId}_{postId}`. `getPostAnalytics` routes bare ids
  to `getVideoAnalytics`, and **the media-view metrics exist ONLY on the POST node** —
  so a reel yielded impressions ~1, reach 0, views "—".
- **🔴 THE REGRESSION.** `resolveVideoPostId` has existed since 2026-08-07, but its
  **only caller was `external-post-sync.worker`, which went DORMANT on 2026-08-19**
  when Insights narrowed to app-published posts. From that moment no app-published reel
  was ever resolved again. **When you make a pipeline dormant, grep for what ELSE
  depended on it** — this is the second bug of that exact shape (the first was the
  reconnect banner's health writer).
- **FIX:** `analytics-sync.worker` plans the id via the pure
  [fb-video-post-id.ts](apps/worker/src/lib/fb-video-post-id.ts) `planFacebookAnalyticsId`,
  resolves a bare FB video id **once**, **persists it to
  `PostTarget.metadata.resolvedPostId`**, and asks the POST node thereafter.
  **Cost: exactly ONE extra Graph call per video target, ever.** Feed posts and
  non-Facebook platforms cost nothing. Resolution failure never fails the job — it falls
  back to the Video-node path so degradation is still recorded.
- ⚠️ **Deliberately NOT in the publish path.** `getFeedPostAnalytics` carries a
  "network shape is FROZEN — do not add calls here" contract because it runs inside
  post-publish. The first snapshot stays Video-node; analytics-sync corrects it within
  the hour, and dedup writes because the values differ.
- ⚠️ **A stored `resolvedPostId` must itself be composite** or the planner rejects it —
  otherwise we ask the Video node again under a different name and get EMPTY200 forever.
- ⚠️ **The fake-zero trap is live on these metrics**: the probe returned
  `post_total_media_view_unique[lifetime]=1` followed by `[day]=0`, and the day row comes
  LAST. Always select `period === "lifetime"` via `readMetricValue` — never a last-wins loop.
- ⚠️ **One dead metric name 400s the WHOLE call.** My first probe included
  `post_impressions` and got `#100 "must be a valid insights metric"` for everything,
  which looked like "the POST node has nothing". It has everything — the request was
  malformed. Valid set: `post_media_view, post_total_media_view_unique, post_video_views,
  post_clicks, post_reactions_by_type_total`.
- **Instagram was NOT broken.** SHIV IG live-probed `views=1 reach=0`; the stored 0 was a
  capture taken 30 minutes after publish, before Meta populated it. Also note that media
  was `media_product_type=FEED, media_type=IMAGE` — not a reel — and the 8-metric REELS
  set correctly 400s on it (`ig_reels_avg_watch_time` unsupported), which the 3-rung
  ladder absorbs.
- **"I posted 4 but it shows 3" was a LABELLING bug, not a count bug.** That workspace has
  **3 posts delivered to 4 channels** (one post went to FB + IG). The cards said "Total
  Posts" and "Published Targets" and left the reader to reconcile them. Now **"Posts
  Created"** / **"Channel Deliveries"**, each naming the other in its subtitle, with
  tooltips. Every other number on the page is per DELIVERY, which is why the deliveries
  card is the one that reconciles with the table.
- Tests: [fb-video-post-id.test.ts](apps/worker/src/__tests__/fb-video-post-id.test.ts) (6).

### ✅ Meta e2e coverage matrix + what RECONNECTION does (measured 2026-08-25)

Every app-published Meta target and the path that refreshes it:

| platform / id shape | targets | ≤7d | 7–90d | >90d (no path) | on paused/disconnected |
|---|---|---|---|---|---|
| FACEBOOK video (bare id, needs resolve) | 19 | 2 | 17 | **0** | 0 |
| FACEBOOK feed (composite) | 130 | 1 | 125 | **4** | 0 |
| INSTAGRAM | 173 | 3 | 170 | **0** | 3 |

- **A NEW Facebook video is covered at 4 points:** publish snapshot (Video node, no
  views) → **early untagged sync at ~45 min** (resolves the id, POST node, views land)
  → at-age checkpoints 24h/7d/15d/30d → `scheduleFacebookAnalyticsSync` daily.
- **A NEW Instagram post:** publish snapshot → 6-hourly `scheduleAnalyticsSync` (≤7d) →
  daily `scheduleLongTailAnalyticsSync` (7–90d).
- ⚠️ **FACEBOOK's effective refresh cadence is ~4 DAYS, not daily.**
  `scheduleFacebookAnalyticsSync` is capped at `FB_ANALYTICS_PER_RUN` (40) against 149 FB
  targets, with `FB_ANALYTICS_MIN_STALE_HOURS` 48. **Do NOT raise the cap to "fix" this**
  — FB analytics traffic raises the MODULE-GLOBAL `usageCache` that the publish path
  shares, and at ≥95% app usage every publish Graph call sleeps an uncapped 60s. Slow
  analytics is the correct trade against stalled publishing.
- ⚠️ **>90 days = never refreshed** (4 FB feed targets today, 0 IG). Both recurring
  passes and the long-tail stop at 90d. Those posts keep their last captured values.
- ⚠️ **Paused/disconnected channels are never refreshed either** (3 IG targets) — both
  crons filter `channel: { isActive: true }`. This is CORRECT: their history still
  displays because `app_rows` deliberately does not filter `isActive`, so the last known
  values survive rather than vanishing.

**RECONNECTION is safe, and structurally so:**
- **`PostTarget` is never touched by the OAuth callback** (0 references), so
  `metadata.resolvedPostId` **survives a reconnect** — no re-resolution cost, no repeat
  Graph call.
- **`Channel.metadata` is REPLACED wholesale**, which is why it must re-set what
  analytics needs: the IG branch writes `{ igUserId, ...metaWindowMeta }` and the FB
  branch `{ pageId, userAccessToken, ...metaWindowMeta }`. **If you add a metadata key
  that analytics depends on, add it to those upserts or a reconnect silently breaks it.**
- Dropping `insightsHealth` on reconnect is intended — the channel gets a clean slate.
- `disconnectedAt: null` appears in all 6 upsert sites, so a reconnect **revives the SAME
  channel row** (`@@unique([organizationId, platform, platformId])`), keeping every
  PostTarget attached and all history intact.
- If a capture after reconnect still fails, the degraded-capture guard preserves the last
  clean snapshot rather than zeroing it.

### 🤝 SHARES on Meta: both platforms genuinely report zero (live-probed 2026-08-25)

Reported as "I shared the reel but shares show 0". **Not a bug — Meta does not count it.**

- **FACEBOOK**: `?fields=shares` is **OMITTED** on all three reels. Graph omits the key
  at zero, and [facebook.provider.ts](packages/social/src/providers/facebook.provider.ts)
  correctly treats an OK response with no key as a real **0** (`shares = postData.shares?.count ?? 0`)
  and declares `shares: shares !== null`. `post_shares` is **not a valid metric** (`#100`).
  `post_activity_by_action_type` — which WOULD list a share action — returns only
  `{"like":1,"comment":1}`.
- **INSTAGRAM**: the `shares` insights metric returns an explicit **0**.
- **Why the user's share did not count:** a DM/story share is not a post-level share on
  either platform. Only a public re-share increments it. Nothing to fix.
- ⚠️ Do NOT "fix" this by defaulting shares to something else, and do NOT reintroduce
  `shares: 0` on a FAILED fields call — 26 prod captures once stored a fabricated 0 that
  way, which is why the provider starts from `null`.

## 🔴 A FAILED capture must never bury the metrics you already hold (2026-08-25)

**Reported as "views etc are not depicted accurately even for posts made through
PostAutomation". The permissions were never at fault — our own zero-write was erasing
history from view.** Root-caused by LIVE-PROBING production, not by reasoning.

- **What the probe showed.** The Instagram accounts' tokens answered normally
  (`archivebollywood` media_count=10,717, `bollywoodchronicle` 69,314) while the stored
  media ids returned Graph **`#100 / subcode 33` "Object … does not exist"** — those
  posts were removed on Instagram. ⚠️ `#100/33` is **object-not-found, NOT a token
  error**; `TOKEN_INVALID_CODES` is `{190,102,463,467}` and correctly excludes it.
- **The mechanism.** When a capture degrades (rejected token, deleted media),
  `getPostAnalytics` returns all-zero metrics plus a `degraded` marker, and the worker
  wrote that as a normal snapshot. **Every read path selects the NEWEST snapshot per
  target**, so the zero row became the displayed value and buried the real numbers
  captured earlier — **permanently**, because a deleted post can never be re-measured.
- **Measured damage:** 64 Instagram targets carried a degraded latest snapshot; **25 of
  them were hiding 68,276 views and 630 likes behind zeros.** All 64 had captured
  cleanly before (411 snapshots between them). Preferring the last clean capture moves
  Instagram views **3,343,240 → 3,411,516** and likes **28,174 → 28,804**.
- **THE FIX IS TWO HALVES, both required.**
  1. *Read side* — both latest-snapshot LATERALs (`fetchChannelStatRows` and
     `fetchPostReportRows`) order by **`(metadata->>'degraded' IS NULL) DESC,
     snapshotAt DESC`**: clean first, newest within each group. A target with ONLY
     degraded captures still yields its newest, so `hasSnapshot` is unchanged. **Both
     paths must use the IDENTICAL ordering** or Reports and Channel Performance show
     two different numbers for one post. This repairs existing rows.
  2. *Write side* — [degraded-capture-guard.ts](apps/worker/src/lib/degraded-capture-guard.ts)
     `shouldWriteDegradedSnapshot` skips persisting a degraded capture when a clean one
     already exists. A FIRST failing capture is still written (it carries the reason
     behind the reconnect banner); **at-age checkpoints are exempt** because that mode
     needs its pinned row. The health verdict is written BEFORE this point, so skipping
     never hides the failure.
- ⚠️ The write-side existence test is **raw SQL using the SAME predicate as the read
  ordering** (`(metadata->>'degraded') IS NULL`). Prisma's JSON filters cannot express
  "key absent OR metadata NULL", and drift there would make writer and reader disagree
  about what counts as clean.
- ⚠️ **Backtick trap, hit again:** a backtick inside a SQL comment terminates the
  enclosing JS template literal and breaks the build. CLAUDE.md already warned about
  this; it still cost a cycle. Never put backticks in SQL comments here.
- **Locked by** [degraded-snapshot-preference.test.ts](packages/api/src/__tests__/degraded-snapshot-preference.test.ts) (4),
  [degraded-capture-guard.test.ts](apps/worker/src/__tests__/degraded-capture-guard.test.ts) (4),
  plus a **real-Postgres** regression lock in
  [external-posts-insights.e2e.test.ts](packages/api/src/__tests__/external-posts-insights.e2e.test.ts)
  that seeds clean-then-degraded snapshots and asserts the production aggregate returns
  the CLEAN values — a mocked Prisma never evaluates an ORDER BY inside a
  `$queryRawUnsafe` LATERAL.

### 📊 Freshness of app-published metrics, MEASURED 2026-08-25 (the other half of "inaccurate")

Latest snapshot per app-published target, and whether the recurring crons can reach it:

| platform | targets | in 6h-cron window (≤7d) | in long-tail (7–90d) | **beyond 90d = NEVER re-synced** | avg age |
|---|---|---|---|---|---|
| INSTAGRAM | 172 | 2 | 170 | 0 | 145h |
| FACEBOOK | 148 | 2 | 142 (but FB is EXCLUDED from both) | 4 | 57h |
| TWITTER | 148 | 0 | 0 | **148** | **3,343h (139 days)** |
| YOUTUBE | 18 | 0 | 18 | 0 | 845h |
| LINKEDIN | 7 | 0 | 0 | **7 (and ZERO snapshots ever)** | — |

- ⚠️ **`scheduleAnalyticsSync` only covers 7 days**, and `scheduleLongTailAnalyticsSync`
  covers **7–90 days**. So **anything older than 90 days is never refreshed again** —
  Twitter's entire 148-target population and all 7 LinkedIn targets sit there. The page
  defaults to a 30-day window so they are usually off-screen, but a widened range shows
  months-old numbers with no staleness indication.
- ⚠️ **`snapshotAt` is NOT a freshness signal.** `snapshot-dedup` deliberately skips
  writing when nothing changed, so a successfully-confirmed-unchanged target keeps an
  old timestamp. Do not infer "not synced" from an old `snapshotAt` — check whether a
  job ran instead.
- **Instagram views are legitimately NULL on 7 post-column captures**; the other 57
  NULLs were captures taken BEFORE the `views` column shipped 2026-08-13. **Facebook
  views are NULL by design** — `post_video_views` is video-only and a 0 is suppressed;
  FB's view-equivalent (`post_media_view`) is mapped to Impressions.
- **Still open (not fixed here):** the >90d ceiling, LinkedIn never capturing at all,
  YouTube averaging 35 days stale, and Twitter being unmeasurable on the free API tier.

## 📥 Insights now cover ALL posts on a connected page, not just ones we published (2026-08-07)

> **⚠️ SUPERSEDED 2026-08-19 — this population is now OFF BY DEFAULT.** Everything below still
> describes how the pipeline works and what was live-probed (all of it remains accurate and is
> the reference if it is ever re-enabled), but the default is app-published-only. See the
> section immediately above.

Insights was built entirely on `PostTarget` — posts published **through** PostAutomation —
which is why it looked so sparse. **Measured on prod: reachable Pages average 17.7 posts
since 2026-08-01 while Pages we publish through average 3.7 — ~5x more activity was
invisible.** New `ExternalPost` model + ingestion pipeline closes that gap for FB/IG from
**2026-08-01 onward** (the product floor; never list older).

**Everything below was LIVE-PROBED against the production Graph API** — see
[docs/EXTERNAL-POSTS-INSIGHTS-GROUND-TRUTH-2026-08-06.md](docs/EXTERNAL-POSTS-INSIGHTS-GROUND-TRUTH-2026-08-06.md).
Do NOT re-derive these by reasoning; that document wins over any inference.

- **✅ We CAN read insights for posts we did NOT publish.** A Page token reads
  `/{post}/insights` for any post on that Page (HTTP 200, 4 metric rows on a foreign post).
  No extra permission beyond the approved set. Verified on 4 Pages we never posted through:
  **14 of 16 posts returned real engagement**.
- **Listing edge is `/{page}/published_posts`, NOT `/feed`.** Both respond, but `/feed`
  admits visitor posts. `since=<unix>` IS honored; paging is cursor-based; ids come back
  composite `{pageId}_{postId}`. IG uses `/{ig-user}/media` (bare ids; `media_product_type`
  captured because IG metric sets are per-product-type and mutually exclusive).
- **🔑 The FB video dedup problem is SOLVED.** `GET /{video-id}?fields=id,post_id` returns a
  `post_id` that is the **second half** of the composite id, so the match key is
  **`{pageId}_{post_id}`**. CLAUDE.md previously recorded that videos "can never be
  id-matched" — they can. [facebook.provider.ts](packages/social/src/providers/facebook.provider.ts)
  `resolveVideoPostId`; result persisted to `PostTarget.metadata.resolvedPostId` so the call
  never repeats. IG needs none of this (exact string match).
- **⚠️ Rate limits are PER-PAGE (Business Use Case), not one global pool.**
  `x-business-use-case-usage` is keyed by page id; measured `call_count: 1` (=1%) after a
  real listing call. A full cold sweep ≈ 4,000 calls ≈ 38/page. **Meta is NOT the
  constraint — the 4-core box is.** Hence sharding + concurrency 2, never burst parallelism.
- **🔴 Coverage is limited by DEAD TOKENS, not code.** Unbiased 30-Page sample: **23% of FB
  Pages reachable** (~95 of 409); **0 of 12 IG accounts** (all `190/460 session
  invalidated`). Only a user reconnect fixes it. ⚠️ Sibling-token failover sounds like it
  should double coverage but measured **zero** lift — `190/460` is a USER-level event so a
  user's tokens die together. Ranking still matters (19/20 succeed on the first ranked
  token); failover is a ~0-5% edge case, not a strategy.

**Architecture — fetch per ACCOUNT, store per CHANNEL.** 1339 active FB+IG channel rows
collapse to **524 distinct `platformId`s** (the same Page legitimately exists in many orgs).
One Graph call per account, then cheap rows fanned out to every channel sharing it (~4k rows
total). That buys account-level API efficiency while keeping the ordinary
`-> Channel -> organizationId` join every Insights query already uses, so org scoping needs
no new machinery.

- **🔒 Do NOT synthesize Post/PostTarget rows for external posts.** The publish cron only
  selects `SCHEDULED`, so that specific risk is containable — but synthetic `Post` rows
  would also leak into Content Studio's list, the calendar, the archive, bulk
  delete/export, the activity feed, the watchdog, and **`enforcePlanLimit("postsPerMonth")`**,
  burning a user's quota on posts they made directly on Facebook.
- **Read paths union ONLY `postTargetId IS NULL`** (posts we did *not* publish) on top of the
  existing PostTarget aggregates — purely additive, so a dedup mistake LOSES a row
  (conservative) instead of double-counting. `fetchChannelStatRows` is now a
  `WITH app_rows / ext_rows / all_rows` union; `analytics.engagement` was rewritten to reuse
  it, so the headline tiles and the Channel Performance table now agree BY CONSTRUCTION.
- **`metricsSyncedAt IS NULL` = listed but never measured ⇒ every metric renders "—", never
  a fake 0**, and the row contributes to NEITHER side of the engagement-rate ratio (the
  1400% bug class cannot recur through this population).
- **⚠️ `has_meta` and `avail` are SEPARATE columns in the aggregate.** Collapsing them into
  "avail IS NULL ⇒ unknown" silently changes behavior for snapshots carrying metadata
  WITHOUT a `metricsAvailable` claim (e.g. at-age captures stamped only with `windowTag`) —
  flipping them from "available" to the static map, which on Facebook turns a real number
  into "—".
- **Reports `at_age` mode deliberately EXCLUDES external posts** — at-age checkpoints are
  enqueued at publish time, so a post we didn't publish can never have one. Including them
  would render a table of "—".
- **Cron**: `scheduleExternalPostSync` every 2h, **sharded into quarters** (full sweep per
  8h) via a stable hash, 8-min warmup, `CRON_LEADER`-gated. jobId
  `extsync:{platform}-{platformId}:{bucket}` — **exactly 3 colon segments** (BullMQ rejects
  other counts). **Kill switch: `EXTERNAL_SYNC_ENABLED=false`.** Tunables:
  `EXTERNAL_SYNC_SHARDS`, `EXTERNAL_SYNC_CONCURRENCY`, `EXTERNAL_METRICS_PER_RUN`,
  `EXTERNAL_LIST_PAGE_SIZE`, `EXTERNAL_LIST_PAGE_HARD_STOP`.
- **🔴 LISTING RUNS TO EXHAUSTION — there must be NO cap that truncates a post count.**
  v1 used 4 pages × limit 25 = exactly 100, and every busy channel reported **"Posts: 100"**
  — a cap masquerading as a count (ten channels all showing precisely 100 on prod).
  A displayed number must be the truth, not a ceiling. Listing is the CHEAP half (ONE call
  per 100 posts vs TWO calls per post for metrics), so even a 5,000-post channel costs 50
  calls ≈ 1% of a Page's budget. `LIST_PAGE_HARD_STOP` (5000 pages) is a **runaway guard**
  for a non-terminating cursor, logged loudly as an anomaly — never a silent product cap.
  A repeated cursor also breaks the loop.
  **`METRICS_PER_RUN` (150) IS a legitimate throttle** — metrics cost 2 calls/post — and it
  is safe ONLY because an unmeasured post keeps `metricsSyncedAt = NULL`, renders "—" (not
  a fake 0), and contributes to neither side of the engagement rate. So the post COUNT is
  always complete immediately; the numbers fill in newest-first over later passes.
  **Rule of thumb: a cap that changes a displayed value is a bug; one that only defers a
  value is a budget.**
- **"Sync Now" (`analytics.triggerSync`)** refreshes BOTH populations: app-published targets
  AND direct posts (it enqueues external sync per ACCOUNT for the org's FB/IG channels).
  ⚠️ jobIds are bucketed to a **2-minute window** (`syncnow:{targetId}:{bucket}` /
  `extsyncnow:{platform}-{platformId}:{bucket}`). They previously used `Date.now()`, which
  is unique per click, so BullMQ dedup NEVER fired and N users clicking enqueued N copies
  of identical work. Do NOT reintroduce a timestamp in a jobId.
- **UI**: Channel Performance column renamed **"Posts sent" → "Posts"** (it is no longer only
  what we sent — this also resolves the long-standing "we show 10, Facebook says 13"
  complaint); Reports rows carry a **"Direct"** badge; a restrained partial-coverage notice
  appears only when the selected range starts before 2026-08-01 AND a Meta channel exists.
- Tests: [external-post-dedup.test.ts](apps/worker/src/__tests__/external-post-dedup.test.ts),
  [external-sync-accounts.test.ts](apps/worker/src/__tests__/external-sync-accounts.test.ts),
  plus **real-Postgres** [external-posts-insights.e2e.test.ts](packages/api/src/__tests__/external-posts-insights.e2e.test.ts)
  (`LIVE_E2E=1`) — a mocked Prisma cannot catch a broken CTE/UNION.

## 🧹 Orphaned AnalyticsSnapshot janitor

`AnalyticsSnapshot` has **no FK** to `PostTarget` (bare `postTargetId`, indexes only), so every
cascade-deleted target stranded its snapshots permanently — unreadable (no join path) and
uncollected. **MEASURED 2026-08-06: 1,324,188 FB + 2,953 IG + 487 TWITTER + 70 YOUTUBE orphans.**

`purgeOrphanedAnalyticsSnapshots` ([cron-jobs.ts](apps/worker/src/scheduler/cron-jobs.ts)) runs
daily, batched (5k) and capped (50k/run) so it never holds a long lock on the 4-core box.
**REPORT-ONLY until `ORPHAN_PURGE_ENABLED=true`** (owner decision: see the real count first —
deletion is irreversible). Soft delete stops the channel-driven source, but post deletion
(`bulk.bulkDelete`, `post.delete`) still cascades targets, so this is a permanent janitor.
**Deferred:** adding a real FK — the structural fix, but it needs the table clean first and would
lock 1.3M rows.

## ⚠️ Disconnecting a channel DESTROYED its post history (pre-2026-08-06 damage)

`PostTarget.channel` is `@relation(onDelete: Cascade)`, and `channel.disconnect` / `bulkDisconnect` do a **hard `delete`**. So disconnecting a channel permanently deletes **every PostTarget for it** — the entire record of posts sent to that channel plus its Insights history — and leaves **orphaned `AnalyticsSnapshot` rows forever** (AnalyticsSnapshot has NO FK to PostTarget, so nothing cleans them up).

Measured on prod 2026-08-06: **329 PUBLISHED + 1262 FAILED + 91 DRAFT posts already have zero targets** from past disconnects, and 111 `channel.disconnected` audit entries landed in a 14-minute window during one reconnect session. The confirm dialogs now say this explicitly and point at **Pause** (`isActive: false`) as the non-destructive alternative. **Open decision (NOT implemented):** making disconnect a soft-delete. It would preserve history but changes what "disconnect" means (the channel would linger), so it needs an owner call — don't change it unilaterally.

## Insights are scoped to the ACTIVE WORKSPACE (a common false bug report)

"No posts in the last 30 days" / an empty Insights page usually means **org isolation working correctly**, not data loss. Superadmin does NOT bypass org membership (see Roles & Access Control). Diagnosed 2026-08-06: `tabish@dashmani.com` is a member of exactly ONE org, and the posts they remembered lived in **other** members' workspaces (DASHMANI 60 targets, karankumar 9, kritika 8, Aditi 5, Digital Sukoon 4) while their own workspace had 0. Reconnecting also created channels in the ACTIVE org, so the same IG account can legitimately exist in 6 orgs at once (`@@unique([organizationId, platform, platformId])` is per-org). Before hunting a bug: check which org the session resolves to, and `SELECT ... GROUP BY organizationId` on the published targets. The "Nothing to sync" toast now names the workspace and says Insights only cover posts sent *from* it.

## Capability-driven Insights columns — no dead "—" furniture (2026-08-06)

`reportableMetrics(platforms, declaredAvailable?)` ([platform-metrics.ts](packages/api/src/lib/platform-metrics.ts)) returns the metrics ANY connected platform can ever populate. `analytics.engagement` and `analytics.postReports` both return it, and the UI **drops whole columns/tiles** rather than rendering an all-"—" column:
- An **FB-only org** loses the Impressions, Reach and Eng.% columns, the Impressions/Reach engagement tiles, and the "Total Reach" stat card (which becomes "Total Views", or "Total Engagement" when neither is reportable). Browser-verified.
- An **IG-only org** loses Clicks (Instagram has no click metric).
- A per-capture override widens it back: a Facebook channel that posted a **video** does report views, so Impressions stays.
- ⚠️ Derived from **platform capability, NOT from "are all values null?"** — an all-null column also means "not synced yet", and hiding it then would erase a column that is about to fill in. While the query loads, everything shows so the header doesn't reflow.
- The CSV export assembles its metric columns the same way, so a dropped column can't reappear as an all-empty CSV column; header and row indexes are built from one filtered list to stay aligned.
- **No scraper alternative exists for FB impressions/reach.** They are private Page Insights that Meta deleted from the API — they appear nowhere on a public page, so scraping cannot recover them (unlike FB **video/reel view counts**, which are public and already have a scraper fallback in `getVideoAnalytics`). Page-level `page_impressions` still exists but is page-wide, not per-post — a different feature, not a substitute.

## Insights page (Analytics) + Reports — 2026-07-17, PR #122

`/dashboard/analytics` is now **Insights** with two tabs (`?tab=insights|reports` deep link, Suspense-wrapped `useSearchParams`): the unchanged analytical view, and **Reports** — per-post × per-channel table over **24h/7d/15d/30d** windows with CSV export ([ReportsTab.tsx](apps/web/components/analytics/ReportsTab.tsx), [csv.ts](apps/web/lib/csv.ts)). Backed by `analytics.postReports` ([analytics.router.ts](packages/api/src/routers/analytics.router.ts)) — orgProcedure (USER-readable), `$queryRawUnsafe` + `LEFT JOIN LATERAL` latest-snapshot pattern.
- **Two modes (owner decision):** `current` = targets PUBLISHED in-window w/ latest snapshot (works on all existing data); `at_age` = metrics pinned to **at-age checkpoints**: [post-publish.worker.ts](apps/worker/src/workers/post-publish.worker.ts) step 4c enqueues 4 DELAYED analytics-sync jobs per published target (24h/7d/15d/30d, `jobId atage:{targetId}:{tag}` dedupes, best-effort) and [analytics-sync.worker.ts](apps/worker/src/workers/analytics-sync.worker.ts) stamps `AnalyticsSnapshot.metadata.windowTag`. At-age data **accrues from 2026-07-17 onward** — older posts show "—" (by design, no backfill possible). At-age jobs include FACEBOOK (the 6-hourly cron still excludes FB for quota; 4 one-shot calls/post are negligible).
- Metric caveats (platform APIs, NOT bugs — don't "fix"): views ride on `impressions` (YT/Threads/IG-Reels/DevTo/Reddit); Twitter metrics 0 on free tier; IG never fills clicks (Reels DO fill shares/saved); **FB impressions/reach are GONE (Meta deleted the metrics — see the metric-reality section above), render "—"**. `—` = "not reported by this platform / not synced", NOT zero.
- **CSV export is formula-injection-hardened** ([csv.ts](apps/web/lib/csv.ts)): string cells starting `= + - @ \t \r` get a neutralizing `'` prefix (numbers like `-7` unaffected). Test: [csv.test.ts](apps/web/lib/csv.test.ts). Don't remove.
- **Export Excel + "All time" (2026-11-23)** — owner: an Excel insight report with the link of every post sent through PostAutomation. Reports gained an **All time** window (`window: "all"` ⇒ boundary = epoch; **"current" mode only** — `postReports` refuses it with `at_age`, the pill is hidden there, and **Email report is disabled for it** because `emailReport` stays ≤30 days) and an **Export Excel** button. The export pages with a **keyset cursor** (`publishedAt DESC, targetId DESC`; 2,000 rows/page, cap 100,000 rows ⇒ `-truncated` file name) because one all-time fetch for a big workspace (37k+ rows) would be a 15+ MB response. ⚠️ The cursor compares `("publishedAt","targetId") < (($N::timestamptz AT TIME ZONE 'UTC'), $M)` — `publishedAt` is `timestamp WITHOUT time zone` holding UTC, and comparing it to a timestamptz converts through the SESSION zone, which made pages repeat forever on a non-UTC Postgres (caught by [report-all-time-paging.e2e.test.ts](packages/api/src/__tests__/report-all-time-paging.e2e.test.ts), run in IST/UTC/LA). The cursor params are pushed **after** `postId` and interpolated unconditionally (placeholder-renumbering = IDOR). The workbook is written by the dependency-free [xlsx.ts](apps/web/lib/xlsx.ts) (inline strings — never formulas, so NO `'` guard; real hyperlinks only for `safeLink` http(s) URLs; null metric ⇒ empty cell, not 0) and compressed by `buildZipCompressed` in [zip.ts](apps/web/lib/zip.ts) (native `CompressionStream`, STORE fallback; `buildZip` is byte-identical). Columns come from the SAME `buildExportColumns` as CSV/ZIP — contract-locked in [report-post-filter-contract.test.ts](apps/web/lib/report-post-filter-contract.test.ts).

## 📄 Reports: ONE post = one report (2026-10-03)

Owner, from a 10-channel fan-out whose Reports export was the whole window: "there should be an
individual campaign report, not all". The optional `Post.campaignLabel` (2026-09-21) could not
isolate it — most posts carry none (the screenshot's Campaign column was all "—").

- **`analytics.postReports` / `emailReport` take an optional `postId`**, applied server-side in
  `fetchPostReportRows` as a FOURTH positional filter (`$1` org, `$2` boundary, then platform,
  campaign, post — pushed and interpolated UNCONDITIONALLY on BOTH union arms; the external arm
  goes empty under a post filter, a direct post is not one of ours). Same reasoning as the platform
  filter: the query is capped, so a client-side filter would silently drop rows past the cap.
- **`analytics.reportPosts({window, mode})`** feeds the Reports tab's **Post** picker — the posts
  with a PUBLISHED target inside the window, with the in-window published-channel count. It uses the
  SAME `reportWindowBoundary` + current/at_age comparison as the rows query, so a listed post always
  has rows and an unlisted one never does. Never derive the picker from the rows on screen.
- UI: Post `<select>` (+ a per-row filter icon on hover), a scope banner ("Export CSV and Email
  report cover only this post", with "All posts" to clear), `?post=<id>` deep link (its own
  Suspense-wrapped reader, like the page's `?tab=`; widens to 30d ONCE when the post is outside the
  current window), and a **"Report for this post"** button on the post page whenever a channel
  published. Downloaded AND emailed CSVs are named by scope via `reportFileScope`
  ([api lib](packages/api/src/lib/report-file-scope.ts) + a deliberate web replica
  [apps/web/lib/report-file-scope.ts](apps/web/lib/report-file-scope.ts), parity-tested):
  `post-<id tail>-` / `<campaign slug>-` / unchanged when unfiltered. The emailed CSV also gained
  the **Campaign** column the downloaded one already had.
- Browser-verified with stubbed tRPC: 16 rows → 4 after the row filter, filename
  `postautomation-report-post-0bbbb222-7d-current-…csv`, email payload carries `postId`, deep link
  selects the post. Tests: [report-post-filter.test.ts](packages/api/src/__tests__/report-post-filter.test.ts),
  [report-post-filter-contract.test.ts](apps/web/lib/report-post-filter-contract.test.ts).

## 📦 Reports: "Download per campaign" ZIP (2026-10-03)

Owner, same day as the per-post filter: "campaign wise report download". ONE click on the Reports
tab produces `postautomation-reports-by-campaign-<window>-<mode>-<date>.zip` holding **one CSV per
campaign label** (`campaigns/<slug>.csv`, every post carrying that label), **one CSV per unlabelled
post** (`posts/post-<id tail>-<caption slug>.csv` — most posts carry no label, and a fan-out IS the
owner's "campaign"), plus `index.csv` (type, posts, channels published, summed metrics, file).

- **ONE fetch + column builder for both downloads.** `fetchExportRows` in
  [ReportsTab.tsx](apps/web/components/analytics/ReportsTab.tsx) refetches the on-screen filters
  (platform/campaign/post) at `EXPORT_LIMIT + 1` and builds the capability-filtered header + row
  mapper; Export CSV and the bundle both consume it, so a per-campaign file is column-identical to
  the single download (browser-verified: same header incl. BOM, same row multiset). Never give the
  bundle its own column list. Contract-locked in
  [report-post-filter-contract.test.ts](apps/web/lib/report-post-filter-contract.test.ts).
- [report-bundle.ts](apps/web/lib/report-bundle.ts) is pure: `groupReportRows` (first-appearance
  order, slug dedup with `-2`), `buildIndexRows` (a metric NO row reported stays blank, never 0;
  reach is labelled "Reach (summed)" for the usual per-post-unique reason), `buildReportBundle`.
  Every file gets the same `\uFEFF` BOM `downloadCsv` adds, or Excel shows emoji/Devanagari
  captions as mojibake. `slugify` cuts on a word boundary.
- [zip.ts](apps/web/lib/zip.ts) is a ~90-line **store-only** ZIP writer (CRC-32, UTF-8 name flag,
  central directory, EOCD) — no dependency added; CSVs are small. Verified against Python's
  `zipfile` and `unzip -t`. It cannot write >4GB or >65535 entries (no ZIP64), which the 1000-row
  export cap makes unreachable.
- Tests: [report-bundle.test.ts](apps/web/lib/report-bundle.test.ts), [zip.test.ts](apps/web/lib/zip.test.ts).

## Admin gate + Channel Groups + Insights groupStats + Durable Logos + 429 toast (2026-07-18, branch `feat/groups-insights-admin-logos-2026-07-17`)

Five owner-reported issues, all fixed on one branch (off main @152a287), adversarially reviewed (5-lens workflow — every CONFIRMED finding fixed) and verified locally: a 17-assertion **real-Postgres** analytics e2e (`createCaller` against the actual SQL) + Playwright browser flows + 1437 tests green + web build 0. See memory `project-admin-groups-insights-logos-2026-07-18`.

### 1. `/admin` no longer has a parallel login (the OAuth-only super-admin lockout)
**Root cause:** `/admin` was gated by a bespoke `admin-token` cookie-JWT (`middleware.ts` `verifyAdminToken`) minted ONLY by `POST /api/admin/login`, which hard-required a bcrypt password (`if (!user || !user.password) → 401`). A Google-OAuth-only user (`User.password` NULL — incl. the owner) could NEVER mint it → permanent lockout on a dark "Super Admin — Sign in with your admin credentials" screen (no Google button). Admin DATA was already protected by `superAdminProcedure` over the NextAuth session, so the whole `admin-token` layer was redundant.
**FIX:** DELETED `app/admin/login/`, `app/api/admin/login/`, `app/api/admin/logout/`. [middleware.ts](apps/web/middleware.ts) now gates `/admin` on NextAuth **session-cookie presence** only (redirect to **`/login?callbackUrl=`** — the real route is `/login`, NOT `/auth/login`); the AUTHORITATIVE gate is [app/admin/layout.tsx](apps/web/app/admin/layout.tsx), now an async server component (`await auth()` → no session ⇒ `/login`, `!isSuperAdmin` ⇒ `/dashboard`). `AdminSidebar` logout → `signOut({callbackUrl:"/"})`. The `admin-impersonate` cookie is a SEPARATE mechanism — untouched. `jose` is now an unused dep (drop later); `ADMIN_JWT_SECRET` is read by nothing. **Do NOT re-introduce a second `/admin` login gate** — the session + `isSuperAdmin` layout check IS the gate. Verified: `curl /admin`→307 `/login?callbackUrl=%2Fadmin`, `POST /api/admin/login`→404; browser as super-admin → `/admin/users` renders the Users panel directly.

### 2. Channel-group quick-select in Content Studio Compose
[ComposeTab.tsx](apps/web/components/content-agent/ComposeTab.tsx) "Select Channels" card now has a **GROUPS** row (renders only when ≥1 group has an active member): one pill per group (color dot, name, active-member count). Per-group state is **derived** none/partial/all from `selectedChannels` vs the group's ACTIVE member ids — click-not-all unions active ids (Set-dedup), click-all removes them, partial shows "n/m". Backed by the existing USER-accessible `channelGroup.list` (no backend change; `post.create` still takes flat `channelIds`). **Only unions ids present in the LIVE `channel.list`** (`liveIds` intersection) so a stale/disconnected id can't make `post.create` reject the whole request. Group state is DERIVED, never persisted (draft still saves flat ids). [channels/page.tsx](apps/web/app/dashboard/channels/page.tsx) also got: enriched create-group toast + scroll-into-view + 2.5s highlight ring (clear-timer gated on the card actually being present so a slow refetch can't consume the window), add/remove-channel toasts, Enter-key double-create guard, `bulkDisconnect` no-op hook-`onError` (kills the double-toast per the react.tsx contract), and a **"Refresh logos"** header button (→ `channel.refreshAvatars`).

**Group cards are COLLAPSED by default (2026-10-04, owner ask).** Each card used to render the full
channel picker — 493 rows per group on this org — so the groups list itself was unreadable. Now the
header row is the toggle (`expandedGroupIds`, empty at mount; chevron + `aria-expanded`), and the
platform pills, Select all / Remove all and the checkbox grid are **rendered only while open** (not
merely hidden — the paint cost is the point). Rename/delete `stopPropagation` so they never flip the
card; a just-created group opens itself so the "Add channels to it below" toast stays true. Locked by
[channel-groups-collapse.test.ts](apps/web/lib/channel-groups-collapse.test.ts).

### 3. Insights `groupStats` (campaign view) + 6 accuracy fixes
NEW `analytics.groupStats` (orgProcedure) powers a **Group Performance** card in Insights (renders only when `groupCount>0`; `placeholderData` avoids CLS on range change). Pure helper [group-stats.ts](packages/api/src/lib/group-stats.ts) `sumChannelRowsIntoGroups` — a channel in multiple groups counts in EACH; an "Ungrouped" bucket; `engagementRate` from the SUMS ×100. The "Posts" column is labelled **"Publishes"** (a post to N channels counts N times — footnoted). A shared `fetchChannelStatRows` (ONE org-scoped `LEFT JOIN LATERAL` latest-snapshot aggregate) replaced the perChannelStats **N+1** AND feeds groupStats; it has `INNER JOIN "Channel" c … AND c."isActive"=true` so BOTH procedures are active-only and reconcile with each other. **The 6 accuracy fixes (all verified against real Postgres):**
- **`at_age` postReports** was structurally empty forever (row filter `pt.publishedAt >= now-window` contradicted the `windowTag = same-window` snapshot filter — the checkpoint fires exactly one window AFTER publish). Now selects posts OLD ENOUGH (`pt.publishedAt <= now-window`). ReportsTab copy corrected.
- **Reports Eng.%** was 100× off (stored `engagementRate` is a 0–1 fraction for YT/IG/FB/Reddit but a percent for Threads/Pinterest/DevTo). Now recomputed in SQL `(likes+comments+shares)/impressions*100`; `WHEN s."snapshotAt" IS NOT NULL THEN 0 ELSE NULL` so a captured **zero-impression** snapshot renders `0`, not "—" (which means "no snapshot").
- **overview.failed** undercounted (only FAILED targets of `status='PUBLISHED'` posts) → org-wide FAILED target count; the NULL-publishedAt branch keys on the **target's own `updatedAt`** (not the mutable parent `Post.updatedAt`, which a later edit would re-date).
- **overview.published** rescoped to a target-level count matching platformBreakdown's population (same-page cards agree).
- **platformBreakdown** ignored the date picker → optional `{from,to}` input (whole-object `.optional()` to keep the openapi bare-call working); copy "Published targets per platform".
- **postsOverTime** `setHours`→`setUTCHours` (analytics dates are UTC).
Hidden data surfaced: **Clicks** column (Channel Performance + Reports table), "across N targets" sub-caption. Everything stays orgProcedure (USER-readable — `app-role-gating.test.ts` locks it). New tests: [group-stats.test.ts](packages/api/src/__tests__/group-stats.test.ts).

### 4. Durable channel logos (avatars stop rotting)
**Root cause:** `Channel.avatar` stored a one-shot platform CDN URL; IG/FB signed URLs expire in days → the browser broken-image icon (no `onError` fallback existed). Shared **[ChannelAvatar](apps/web/components/channel-avatar.tsx)** (`onError`→initials; import via **`~/`**, NOT `@/` — apps/web has no `src` dir) replaced every raw `<img>` avatar site. Pipeline: an `avatar-cache` BullMQ queue + [avatar-cache.worker.ts](apps/worker/src/workers/avatar-cache.worker.ts) (resolve a fresh platform picture → `safeFetchPublicImage` SSRF-gated → S3 `avatars/{org}/{channel}.{ext}` → `Channel.avatar = ${base}/${key}?v=${Date.now()}` so the versioned URL busts the object's 24h `max-age` and "Refresh logos" is visible immediately) + a daily `scheduleAvatarCache` cron + **`channel.refreshAvatars`** (orgProcedure). Invariants: the worker threads **`Channel.metadata`** into tokens so Mastodon(`instance`)/Bluesky(`service`) `getProfile` hit the RIGHT host (else the bearer token is sent to the default host = wrong result + credential exposure); `refreshAvatars` enqueues **fire-and-forget off the request path** (the shared queue Redis is `maxRetriesPerRequest:null` — awaiting would hang the mutation on a Redis blip), active channels only, `removeOnComplete:{age:3600}` for real hour-bucket dedupe, and jobIds MUST be **exactly 3 colon-segments** (BullMQ throws otherwise → `avatar:{id}:manual-{yyyymmddhh}`). Provider fixes: FB `getPages` now requests `picture{url}` (Pages had NO avatar); Reddit stops stripping the signed query (decodes `&amp;` instead). The OAuth callback best-effort enqueues on connect (fire-and-forget) — the INSTAGRAM `getProfile`-skip + `fb_no_pages`/`ig_no_business_account` paths are UNTOUCHED.

### 5. tRPC "Unexpected token '<'…" 429 toast
nginx serves its HTML 429 page for rate-limited `/api/trpc`; `@trpc/client` parsed it as JSON → a raw `SyntaxError` in the toast. FIX: a `guardedFetch` wrapper in [react.tsx](apps/web/lib/trpc/react.tsx) — on `!res.ok` it intercepts ONLY when the content-type is **not** `application/json` (429→"Too many requests…", otherwise "unexpected response"). **A JSON 429 — the app's OWN `TOO_MANY_REQUESTS` envelope from [rate-limit.middleware.ts](packages/api/src/middleware/rate-limit.middleware.ts) — MUST pass through untouched** (content-type check gates the 429 check; order matters), else its actionable reset-time message and error code are lost. `humanizeError` [errors.ts](apps/web/lib/errors.ts) also gained JSON-parse patterns (defense-in-depth); the `zodError`-before-`typeof` invariant is kept.

## SSE reconnect storm + large-upload resilience (2026-07-20, branch `fix/sse-storm-upload-resilience-2026-07-20`) — read before touching ActivityPanel SSE or upload-multipart

Root cause of "multi-GB upload fails at some %, page flashes/reloads, nothing saved" (evidence: nginx logs showed ~20-25 SSE connections/sec per dashboard tab, ~700k `/api/notifications/sse` requests/day platform-wide since the panel shipped 2026-03-29; the crashing tab fetched Next's `global-error` chunk at the moment of the reload; `upload.initiate` with no matching `abort`/`complete`; one orphaned multipart in MinIO):

- **[activity-panel.tsx](apps/web/components/layout/activity-panel.tsx) SSE effect deps MUST stay referentially stable (`[utils]`).** The old deps `[refetch, postActivity]` contained the whole useQuery result object (new identity every render) → the EventSource was torn down + recreated EVERY render; each new connection instantly receives the SSE route's first frame → refetch → re-render → reconnect: a self-sustaining ~20-25/s connect+refetch storm in every dashboard tab (~40 notification `findMany`/s per tab on Postgres). Under a multi-GB Compose upload the storming tab eventually crashed into the global-error boundary → page reload → upload state annihilated. **Never put query results or refetch closures back in that dep array.** The effect also dedupes identical SSE payloads (server re-sends the unread list every 5s unconditionally) and reconnects after 10s on error, mirroring NotificationBell (whose `[utils]` effect was always correct).
- **[upload-multipart.ts](apps/web/lib/upload-multipart.ts) has per-part retry — keep it.** 4 attempts/part, FRESH presigned URL each attempt (URL expiry can't fail a retry), expo backoff 1s/3s/9s + jitter, 10-min XHR timeout, user-abort NOT retried, `api.abort` only after a part exhausts all attempts. Progress reports only whole-percent CHANGES (was ~40-80 setState/s for the whole upload). Locked by [upload-multipart.test.ts](apps/web/lib/upload-multipart.test.ts) (6 tests; 4 verified-failing against the pre-fix code).
- **ComposeTab warns on `beforeunload` while any media is uploading** — closing mid-multipart orphans the parts (no abort fires) and no Media row exists yet (`upload.complete` creates it).
- **MinIO hygiene:** incomplete multipart uploads from crashed tabs are invisible disk use — but MinIO's built-in janitor already purges them (`stale_uploads_expiry=24h`, swept every 6h; verified active on prod 2026-07-20, no ILM rule needed — this mc version has no incomplete-upload ILM flag anyway). The 2026-07-20 orphan was aborted manually. To inspect: `docker exec postautomation-minio-1 sh -c 'mc alias set local http://localhost:9000 $MINIO_ROOT_USER $MINIO_ROOT_PASSWORD && mc ls --incomplete --recursive local/postautomation-media'`.
- Scope note: only Compose uses multipart (files >8MB). Media page + chat use the proxied `/api/upload` (≤512MB, fails fast) — multi-GB uploads are Compose-only by design.

## Video/mobile/stress/insights scenario batch (2026-07-20, branch `fix/video-mobile-stress-insights-2026-07-20`) — read before touching these areas

44-agent scenario audit (upload lifecycle, mobile, multi-user stress, video insights accuracy): 38 findings → 33 confirmed, all fixed. Key invariants:

- **Compose survives tab switches**: the compose `TabsContent` has **`forceMount` + `data-[state=inactive]:hidden`** ([content-agent/page.tsx](apps/web/app/dashboard/content-agent/page.tsx)) — Radix unmounts inactive tabs by default, which killed in-flight uploads + state. ONLY compose gets forceMount. ComposeTab aborts in-flight uploads on TRUE unmount (route nav) via an unmount-only cleanup on `uploadAbortsRef`. Draft restore is hydration-aware (re-fires on `getTask` identity change; `restoredRef` + empty-state guards) and restores non-blob media (`draft.media`); submit-time uploads write `mediaId` back into `postMedia` (failed-retry no longer re-uploads finished files). Module-scope 2-slot semaphore bounds concurrent FILE uploads (spans image+video pickers).
- **Mobile upload**: wake lock while `anyUploading` (feature-detected, re-acquired on visibility); coarse-pointer-only visibility-return warning + inline keep-open hint (iOS never fires beforeunload — do NOT abort on pagehide, bfcache resume + retry ladder can recover); tile X/Edit controls always visible on no-hover devices via `[@media(hover:hover)]` variants (desktop pixel-identical).
- **`/api/upload` is 64MB-max for video** (route buffers ~2x file size in web-process RSS — the old 500MB cap was the OOM vector; nginx location now 100M — **force-recreate nginx on deploy**). Media page + BOTH chat paperclips route >8MB through [use-smart-upload.ts](apps/web/lib/use-smart-upload.ts) (multipart, progress, retry). Video cap is **4GB everywhere** (upload.router, media.router, ComposeTab).
- **`upload.complete` HEADs the finalized object** — authoritative `fileSize` (presigned part PUTs don't bind Content-Length; an understated size bypassed the overlay gate) + per-type cap enforced on the HEAD values w/ DeleteObject on violation; HEAD failure degrades to declared size (never fails a finished upload). Client `complete()` has its own budget: `COMPLETE_ATTEMPTS=10`, 60s-capped backoff (~5.7min — rides out a deploy window); deterministic BAD_REQUEST/FORBIDDEN break immediately; MinIO 507 is terminal at the part level with a friendly message.
- **Worker heavy-upload lane** ([post-publish.worker.ts](apps/worker/src/workers/post-publish.worker.ts)): streamed platforms (YT/X/LinkedIn) with media > `HEAVY_MEDIA_THRESHOLD_MB` (300) are capped at `HEAVY_MEDIA_CONCURRENCY` (3) — excess DEFERS via the rate-limit re-queue pattern (SCHEDULED flip + jittered 45-90s PRIORITY_RETRY re-add). **Never convert this to a blocking wait** (holds the slot + trips the watchdog). Counter increments immediately before the publish try (finally releases) — do not move it earlier. IG/FB are URL-pull and exempt.
- **Overlay bounded**: [video-overlay.ts](apps/worker/src/lib/video-overlay.ts) runs under a FIFO semaphore (`VIDEO_OVERLAY_CONCURRENCY`, default 2; `createSemaphore` re-exported from @postautomation/ai), STREAMS download+upload (no more 2× full-video heap), and re-checks the real Content-Length against `maxBytes` (fail-open when header absent).
- **Video insights are real now** ([packages/social](packages/social/src/providers)): FB video posts route to `video_insights` (views→impressions) + summary likes/comments and get a working `/videos/` URL; FB >64MB videos publish via `file_url` remote-pull (no worker buffering); IG picks metric sets by `media_product_type` (REELS plays/saved/shares; FEED byte-identical); LinkedIn org posts merge share-statistics (impressions/clicks/shares/reach were hardcoded 0) and finalize failure THROWS; X throws when all media/video uploads fail (no more silent text-only tweets) and the STATUS poll honors `check_after_secs` w/ size-scaled deadline; YT streamed chunks retry w/ protocol offset-query resume (≤64MB path test-locked byte-identical). analytics-sync threads `channel.metadata` into tokens.
- Post-detail: stale SSE percent no longer shadows the DB-polled `uploadProgress` (onerror deletes the live entry); action/target rows wrap/truncate at 360px.

## Video-upload tab-OOM + presign checksum (2026-07-21, branch `fix/video-upload-oom-2026-07-21`) — read before touching ComposeTab effects or lib/s3.ts

Root cause of "browser balloons to 17GB / whole PC dies while uploading a video (images fine, all browsers)" — live-confirmed via prod nginx logs (parts 200 OK, then all 4 in-flight parts cut with 400 the second the tab died) + a matching orphaned MinIO MPU:

- **Every whole-percent upload-progress tick rewrites `postMedia` with a new array identity.** Any ComposeTab effect keyed on `[postMedia]` therefore runs several times per SECOND on a fast uplink for the whole upload. Two effects did exactly that: the Shorts **aspect probe** created a fresh detached `<video>` (a whole media player + metadata demux) per tick — WebKit caps live players and frees them lazily, so Safari exhausted the pool in seconds and ballooned until macOS killed it (videos only — the expensive branch needs a video item, which is why images never triggered it); and the **active-task draft persist** did a synchronous localStorage JSON write + ActiveTaskProvider subtree re-render per tick. Both are now keyed on STABLE derivations (`firstVideoUrl` string; `draftMediaSignature` = JSON of url+mediaId pairs). **Never key a ComposeTab effect on the `postMedia` array identity** — same bug class as the ActivityPanel SSE-storm dep rule. The probe teardown must keep `removeAttribute("src") + load()` (setting `src=""` alone leaves the WebKit player alive until GC). Tile progress paints are throttled to ~4/s in `uploadFileToS3` (100% always paints).
- **`lib/s3.ts` MUST keep `requestChecksumCalculation/responseChecksumValidation: "WHEN_REQUIRED"` on BOTH clients.** AWS SDK ≥3.729 otherwise pins the CRC32 of the EMPTY server-side command body (`x-amz-checksum-crc32=AAAAAA==`) into every presigned UploadPart/PutObject query. MinIO ignores it today (parts return 200); AWS S3 or a future MinIO validates it and would reject EVERY part with BadDigest = all video uploads dead. Locked by [presign-no-pinned-checksum.test.ts](packages/api/src/__tests__/presign-no-pinned-checksum.test.ts) (verified fail-without-fix).
- **Video MIME normalization** ([apps/web/lib/video-mime.ts](apps/web/lib/video-mime.ts), used by Compose + Media page): empty `file.type` (Windows registry gaps for .mov/.mp4/.m4v/.webm) is mapped from the extension; `video/x-m4v` → `video/mp4`; `video/x-m4v` added to all three server allowlists (upload.router / media.router / api/upload route — keep in sync). mkv/avi stay rejected server-side with an actionable "convert to MP4" message — do NOT map them to mp4; platform publishes (IG/FB URL-pull, X chunked) reject those containers and a publish-time failure is worse than an upfront one.
- Capacity fact (2026-07-21): prod is ONE 4-core / 7.8GiB Linode with the disk at 82% (28GB free) shared by Postgres+MinIO. Part PUTs bypass Node (nginx→MinIO), so uploads don't block sign-in/tRPC — the binding constraint for simultaneous multi-GB uploads is DISK, and disk-full breaks Postgres too. MinIO's 24h stale-MPU janitor is the cleanup; watch `df` before raising caps.
- **ROUND 2 (same day, PR #140) — `<img>` must NEVER receive a video URL.** A 1.6GB 4K camera file still killed the Safari tab at ~30% AFTER the churn fix. Empirical matrix (Playwright WebKit 26.0, real file): `<img src={videoBlob}>` = **+1.57GB RSS full-file ingest** (WebKit buffers the whole blob before giving up; Chromium sniffs + cancels in 9ms, so Chrome hides the bug); `<video preload="metadata">` = flat ~+180MB but with a ~1.2GB transient read burst on idle; the multipart XHR loop itself = **flat 316MB for all 209 parts** (fully exonerated). The IG/FB/X/LI/generic previews all fed `mediaUrls[0]` into bare `<img>` — Instagram is the DEFAULT preview tab. FIX: all preview media renders through **[PreviewMedia](apps/web/components/previews/preview-media.tsx)** (`mediaKinds` prop threaded from ComposeTab; extension sniff fallback): image→`<img>`, remote video→metadata `<video>`, **local blob video→static placeholder (NO media element)**. ComposeTab tile skips its inline `<video>` for local files > 256MB, and the aspect probe releases its element the MOMENT metadata arrives. Locked by [preview-media-classify.test.ts](apps/web/lib/preview-media-classify.test.ts). Do NOT add any `<img src={mediaUrls[...]}>` back into previews, and route any new media rendering through PreviewMedia.
  - **🔴 RECURRENCE via CLASSIFICATION, not rendering (2026-09-01).** ComposeTab kept a LOCAL, case-sensitive video test (`/\.(mp4|webm|mov)/`, no `/i`, missing m4v/ogv) for its media tiles + the preview `mediaKinds`, while two sibling classifiers in the SAME file were correct. A Media-Library pick or restored draft has **no `File` object**, and S3 keys preserve the original extension's CASE (`fileName.split(".").pop()` — iPhone videos are `.MOV`) → the video classified as IMAGE → broken `<img>` tile, the **Thumbnail and Super-text controls hidden** (both gate on `isVideo`), and `classifyMediaUrl` **trusted the caller's kind**, feeding the video into `<img>` — the exact WebKit memory kill this bullet documents, reached through a bad prop instead of a bad render site. Owner-reported as "our work has been sabotaged". **FIX:** ONE exported classifier — `isVideoMediaItem` + `VIDEO_EXT_RE` in [preview-media.tsx](apps/web/components/previews/preview-media.tsx) — shared by the tile, the submit gates (`firstVideoUrl`/`hasVideoAttached`) and `mediaKinds`; and `classifyMediaUrl` now OVERRIDES a caller's `kind:"image"` when the URL matches a video extension (fail toward `<video>` — misrendering an image is cosmetic, `<img>` on a video is an OOM). Do NOT reintroduce a local video classifier in ComposeTab, and never `trust kind` blindly again. Same batch: **Generate Carousel is hidden when a video is attached** (`!hasVideoAttached` — image slides + a video is not a publishable combination). Locked in [preview-media-classify.test.ts](apps/web/lib/preview-media-classify.test.ts) (one prior assertion there encoded the blind-trust behavior and was updated with a note). **VIDEO_EXT_RE is now the ONLY video-extension regex in the repo — verify with `grep -rn "mp4|webm|mov" apps/web` before adding another.**
  - **🔴 A SECOND, INDEPENDENT instance of the same hazard was found DURING verification of the above and shipped in a follow-up (PR #180).** [youtube-preview.tsx](apps/web/components/previews/youtube-preview.tsx) computed `isVideo = firstKind ? firstKind === "video" : isVideoUrl(url)` — trusting a caller's kind ABSOLUTELY — and its else-branch (the wrong-media-type warning) rendered a **bare `<img src={firstMedia}>`**, bypassing PreviewMedia entirely. So the same `.MOV` mislabel would have fed a video into `<img>` on the YouTube preview tab even after the tile was fixed. It now defers to `classifyMediaUrl` (widened for this tab only: `blob:` counts as video, since YouTube accepts nothing else and a blob carries no extension) and the warning branch renders through `PreviewMedia`. **LESSON: a safety rule enforced only at the render site is defeated by any upstream classifier that mislabels its input — and "route everything through PreviewMedia" was already documented, yet one bare `<img>` had survived. After fixing a classifier, grep for EVERY render site AND every other copy of the classifier; the fix is not done until both greps come back clean.**
- **ROUND 5/6 LIVE RESULTS (2026-07-21 evening):** ✅ Instagram published the 1.6GB camera master's post end-to-end via the rendition (user-confirmed); ✅ lightbox playback "near flawless" (user's words). Addenda shipped after live E2E: **PR #144** — ffmpeg reading the S3 URL through nginx got silently TRUNCATED (63s→40s, exit 0) when encode stalls out-ran nginx's send timeout → source now streams to /tmp first AND the output's probed duration must be ≥ source−2% or the job fails (NEVER let ffmpeg read http via nginx for long encodes); **PR #145 (owner resolution constraint)** — stored originals are always untouched full-res; YouTube always gets the master; **FACEBOOK (4K-capable) publishes the full-res original unless probe shows a bad codec or >950MB**; Instagram always gets the 1080×1920 rendition (IG's own serving ceiling — nothing real lost). ⚠️ Owner: "the posting process works — do NOT break it": IG/FB publish paths are working and frozen; extend, don't rewrite.
- **ROUND 5 (same day, PR #143) — media-optimize pipeline (owner-approved pre-publish validation + auto-transcode).** New `media-optimize` queue + [media-optimize.worker.ts](apps/worker/src/workers/media-optimize.worker.ts) (concurrency 1 — ONE ffmpeg at a time on the 4-core box): on video upload (upload.router stamps `Media.metadata.optimize={status:"pending"}` + enqueues `optimize:{mediaId}:v1`), the worker ffprobes the S3 URL and — when out of spec (non-AAC audio, non-H.264, >950MB, >12Mbps, >1920 edge; pure verdicts in [media-optimize.ts](apps/worker/src/lib/media-optimize.ts), tested) — produces ONE web rendition (H.264 veryfast CRF23 ≤8Mbps, AAC, long-edge 1920, +faststart) at `optimized/{org}/{mediaId}.mp4`, recorded in `metadata.optimize`. **Publish worker: IG/FB video prefers the rendition (`choosePublishUrl`); >950MB originals are GATED (`planOptimizeGate`) — defer via SCHEDULED-flip + `OPTIMIZE_WAIT_MESSAGE` (a watchdog keep-alive marker like HEAVY_SLOT_WAIT_MESSAGE), self-heal-enqueue for legacy rows, 45-min wait ceiling, actionable failure messages. ≤950MB videos publish immediately (zero regression); YouTube always gets the MASTER.** post.create refuses KNOWN-fatal combos early ([media-constraints.ts](packages/api/src/lib/media-constraints.ts): optimize-failed, >15min on IG). Media lightbox plays the rendition (fixes 222Mbps stutter + PCM silence). `Media.metadata Json?` added to schema. Tests: media-optimize.test.ts (11) + media-constraints.test.ts (4).
- **ROUND 4 (same day, PR #142) — "videos never preview" + IG 2207076.** (a) **Safari never paints a poster frame for `preload="metadata"` videos** — every video tile (Media library, picker, previews) rendered as a BLACK box on Safari while Chrome showed frame 1. Fix: `withPosterHint(url)` ([apps/web/lib/video-poster.ts](apps/web/lib/video-poster.ts)) appends `#t=0.001` (WebKit-verified: frame available in ~0.4s) — use it on EVERY `preload="metadata"` video src. (b) Compose now swaps a tile's blob: URL to the durable S3 URL when its upload completes (`uploadFileToS3` returns `{id, url}`; deferred `revokeObjectURL`) — uploaded videos preview for real and drafts restore them. (c) **IG error 2207076 = the FILE violates Instagram's hard limits, not an app bug**: verified live with a 1.75GB 4K/50fps 222Mbps H.264 + **PCM-audio** camera master — IG requires MP4/MOV ≤1GB with AAC audio; IG pulls the S3 URL and rejects server-side (6/6 attempts). Pre-publish spec validation / auto-transcode is an OPEN product decision — `maxMediaSize` constraint metadata deliberately stays informational (test-locked); do not wire size gates into the publish path without an explicit owner decision.

## 🔴 The watermark overlay UNDID the optimizer and collapsed a 39-channel publish (2026-08-07)

**Symptom:** one post fanned out to 39 Instagram channels → **17 published, 22 FAILED** with
`Instagram media processing timed out after 90 seconds`. Perfect step function: everything
completing before 11:00 succeeded, everything after 11:04 failed. All live-measured on prod.

**Root cause — there were TWO ffmpeg paths and only one had rate control.**
[media-optimize.ts](apps/worker/src/lib/media-optimize.ts) correctly transcoded the source
(214MB HEVC 16.8Mbps, 102s, 1080×1920) down to a **35.7MB** H.264 rendition. The per-channel
watermark pass in [video-overlay.ts](apps/worker/src/lib/video-overlay.ts) then re-encoded that
rendition with `-preset ultrafast` and **no `-crf`/`-maxrate` at all** → **128MB output, a 3.6×
BLOAT (~10Mbps)**. The second stage silently undid the first.

`ultrafast` disables CABAC/B-frames/motion refinement; with no rate control the encoder still
holds its default quality, so it simply **spends more bits**. Fast preset ⇒ bigger file, not a
cheaper one.

**The chain:** 128MB × N served to Instagram from a **4-core** box whose CPU was already pegged
by the encodes themselves (measured `load 14.72`, **2% idle**, two ffmpeg at **350%** of 400%)
⇒ IG's own fetch was starved ⇒ container processing outran the publish poll budget ⇒ FAILED.

**⚠️ Retries AMPLIFY it — this is a congestion collapse, not a linear slowdown.** Every retry
re-runs the whole publish job including a fresh overlay encode + re-upload + new IG fetch.
Measured: **83 encodes for 39 targets (2.1×)**, ≈**10.6 GB egress for ONE post**. Failures
manufacture the load that causes more failures, which is why it flipped to 100% failure rather
than degrading gradually.

**Fixes (keep all of them):**
- `buildOverlayFfmpegArgs` moved to its own dependency-free
  [video-overlay-args.ts](apps/worker/src/lib/video-overlay-args.ts) and now pins
  `-c:v libx264 -preset veryfast -crf 23 -maxrate 6M -bufsize 12M -pix_fmt yuv420p` —
  **mirroring media-optimize's proven settings. The two ffmpeg paths MUST stay in step.**
- `-threads` capped (`VIDEO_OVERLAY_THREADS`, default 2). ffmpeg otherwise takes every core.
  ⚠️ Keep `VIDEO_OVERLAY_CONCURRENCY × VIDEO_OVERLAY_THREADS` under the core count.
- ffmpeg runs under **`nice -n 10`** (verified present at `/bin/nice` in the worker image).
  Encoding is throughput work; serving the file to Instagram is latency work — under contention
  the encode must yield, or it starves the very fetch the publish depends on.
- IG video poll budget was **duration-blind** (flat 90s for a 5s clip and a 102s reel alike) →
  now `IG_VIDEO_READY_TIMEOUT_MS`, default **240s**. Still bounded (it holds a worker slot) and
  far inside the watchdog's 30-min idle reap.
- The timeout message now reports **actual elapsed**, not the budget — each iteration sleeps
  *then* awaits a network read, so a busy worker overshoots and "after 90 seconds" was a lie
  that hid how close the containers were to finishing. It also states the video is still
  processing on Instagram's side, **not rejected**.
- **Kill switch `VIDEO_OVERLAY_ENABLED=false`** (`isVideoOverlayEnabled()`, checked before the
  semaphore) disables ALL publish-time IG/FB video re-encoding — ⚠️ including the story 9:16
  canvas and the Meta-ready normalization. Since 2026-09-16 it is plumbed in compose.
- ~~The overlay ALWAYS runs for IG/FB videos ≤250MB~~ — **superseded 2026-09-16**: the
  per-channel watermark is OFF by default (`VIDEO_WATERMARK_ENABLED`, fail-closed) and the
  encode is once per VIDEO, not per channel. See the next section.

Tests: [video-overlay.test.ts](apps/worker/src/lib/video-overlay.test.ts) (rate-control guard
verified FAILING against the pre-fix args; the pre-existing shell-injection assertions still
pass). The pure argv builder was split out precisely so this guard runs in ms — importing
`video-overlay.ts` drags `@postautomation/ai` → langchain → langsmith and the test could not
execute at all.

## ⚡ IG/FB publish speed — watermark removed, one encode per video (2026-09-16, PR #190) — read before touching video prep, the claim-miss path, the reaper or worker shutdown

**Measured before (prod, 60 days):** IG video fan-outs (~53 channels) took p50 **535s** / p90 935s /
max 1906s per channel; **240s of the median** (p90 659s) was waiting in the per-CHANNEL watermark
encode (FIFO semaphore of 2). Image fan-outs had ~0s of processing on top of the stagger — for them
the 10s stagger IS the latency. 28.7 GB of never-deleted `videos/overlay_*` copies sat in MinIO.

### Video prep ([meta-video-prep.ts](apps/worker/src/lib/meta-video-prep.ts), [video-overlay.ts](apps/worker/src/lib/video-overlay.ts))
- **Per-channel watermark OFF by default** (owner decision). `VIDEO_WATERMARK_ENABLED=true`
  (fail-CLOSED `=== "true"`) restores the legacy per-target encode exactly, including its
  ORIGINAL-size gate.
- `planMetaVideoPrep` per video: `skip-too-big` → `watermark` → `skip-rendition` (an optimize
  rendition is already H.264/yuv420p/AAC/+faststart/≤8Mbps → **zero encode**; never for stories or
  overlay text) → `normalize`.
- `normalize` = ONE shared encode per (source URL, text, story canvas), with the **same argv** as the
  old overlay (rate control, yuv420p, +faststart — the old overlay was silently normalizing
  moov-at-end/yuv444p originals, so dropping the encode entirely was NOT safe). Stored at a
  deterministic `videos/metaready/<sha256>.mp4`; in-flight promise dedupe; HeadObject cache.
  - ⚠️ An artifact is cached only after a **download-length check** and the **98% duration rule**;
    an unmeasurable source (browser WebM) is stored under a one-off `videos/overlay_` key and never
    shared. A truncated shared artifact would be served to every later target and post.
  - ⚠️ **Reuse-age guard:** a cached artifact is a hit only if younger than
    `META_READY_REUSE_MAX_AGE_MS` (5 days). MinIO lifecycle rules (added 2026-09-16, provisioned
    idempotently by `ensure_minio_lifecycle` in [deploy.sh](scripts/deploy.sh)): `videos/overlay_`
    **3 days**, `videos/metaready/` **7 days**. The metaready rule MUST stay ≥ reuse age + 2 days, or
    the scanner can delete a file between our HeadObject and Meta's download.
  - Bump `META_READY_ARGS_VERSION` whenever the normalize argv/filter changes.
- The size cap uses the file actually being prepared (`metadata.optimize.size` when a rendition is
  sent), so a small rendition of a >250MB original still gets the story canvas.
- Every unpadded story logs `story 9:16 canvas NOT applied`, including when prep THROWS.

### Orphans, retries and the reaper ([publish-recovery.ts](apps/worker/src/lib/publish-recovery.ts), [post-publish.worker.ts](apps/worker/src/workers/post-publish.worker.ts), [auto-healer.worker.ts](apps/worker/src/workers/auto-healer.worker.ts))
- **Pre-publish claim guard:** the processor is wrapped; a throw after the atomic claim but BEFORE
  `state.dispatched` (set as the first statement of the publish `try`) releases the target to
  FAILED (conditional on PUBLISHING) and BullMQ retries. Validation and optimize failures are
  terminal (`markTargetFailed` + `UnrecoverableError`) with the real reason — an 11-image IG post
  (max 10) had orphaned 60 targets for 30–56 min. `classifyError` (moved to publish-recovery) no
  longer reads "Validation failed … too many" as a rate limit.
- **🔴 Unheld orphans are PARKED, never auto-republished — on every platform and attempt.**
  `decideClaimMiss` → `park-orphan` (FAILED + `ambiguousAt`, "Needs check") only on POSITIVE
  evidence that no job holds the target: BullMQ `getActive()` (excluding self) **plus**
  [local-claims.ts](apps/worker/src/lib/local-claims.ts) (a lapsed-lock re-run of the SAME job id is
  invisible in the active list). No evidence (Redis error) or a live holder ⇒ skip. Two review
  rounds found every automatic-recovery variant duplicating: platforms with no `findExistingPost`,
  IG story-format carousels (no checkpoint, pre-flight returns null), final attempts announced as
  definite failures. **Do NOT reintroduce an auto-retry branch.**
- The **reaper** (every auto-healer cycle, oldest first, 100/cycle) uses the same rule
  (`decideReap`): skips targets a running job holds, reaps nothing if the active list can't be read,
  parks the rest (conditional write + `retryCount++`).
- **Dead token:** in the `token_expired` branch, if the refresh did not succeed and EITHER the
  original error or the refresh error is a definite auth failure (`isDefiniteAuthFailure`: real
  credential codes 190/102/463/467, invalid_grant, "session has been invalidated"…; a bare
  `OAuthException` is NOT evidence; `is_transient`/codes 1/2/4/17/32/341/613/800xx veto) ⇒
  `UnrecoverableError` "reconnect", not a retry into a false "may already be live" park (73 of those
  since 2026-09-14).
- Defers (optimize wait, heavy slot) write SCHEDULED **before** re-adding the job.

### Instagram poll + carousel ([instagram.provider.ts](packages/social/src/providers/instagram.provider.ts))
- Status GET bounded at 15s. Dead-token (190/102/463/467) or vanished-container (24, 100/33) bodies
  end the wait on the first read with classifier-friendly wording (a raw `"code":100` body matched the
  worker's `code":10` PERMISSION pattern). Transient/throttle bodies are waited out uncounted; other
  unreadable reads are tolerated 3 in a row. All pre-`media_publish`, so duplicate-safe.
- Carousel children are created 3 at a time, order preserved; video children use the 240s budget.

### Shutdown & deploy
- Worker `stop_grace_period: 5m`; [shutdown.ts](apps/worker/src/lib/shutdown.ts) drains up to
  `WORKER_SHUTDOWN_TIMEOUT_MS` (270s), then waits (remaining budget) for BullMQ `failed`-listener
  bookkeeping tracked in [background-tasks.ts](apps/worker/src/lib/background-tasks.ts) — BullMQ does
  not await those listeners (post status, report email, super-text failure, caption fan-out valve).
  media-optimize and repurpose-video are closed but NOT awaited (long jobs; stalled re-run as before).
- ⚠️ **No `init: true`.** Under tini, pnpm's SIGTERM forwarder is `process.once`, so a second SIGTERM
  killed pnpm and every in-flight publish. pnpm as PID 1 ignores it (verified with a live in-flight
  job). Trade-off: Chromium helper zombies are not reaped between deploys (pre-existing).
- `deploy.sh` recreates the worker with `--timeout 300` (a container keeps the stop timeout it was
  CREATED with). deploy.yml has a `concurrency` group. ⚠️ A deploy may now wait up to ~5 min at the
  worker step while in-flight publishes finish.
- Newly plumbed compose keys (all `""` ⇒ default): `VIDEO_WATERMARK_ENABLED`, `VIDEO_OVERLAY_*`,
  `PUBLISH_CONCURRENCY`, `PUBLISH_LIMITER_MAX`, `IG_VIDEO_READY_TIMEOUT_MS`,
  `WORKER_SHUTDOWN_TIMEOUT_MS`, and `PUBLISH_STAGGER_INSTAGRAM_MS`/`_FACEBOOK_MS` (web AND worker).

### Verified live (2026-09-16, deploy 8e66b5a)
- Deploy succeeded; worker `StopTimeout=300`, no init, all new keys delivered (`VIDEO_WATERMARK_ENABLED=false`).
- **Prod smoke (no publish):** a 34 MB / 19.6s original — two concurrent callers ⇒ **one** encode in
  22.3s (duration 19.567s → 19.573s, output 14 MB), next caller a **cache hit in 11 ms**, public URL
  200 `video/mp4`. For a 53-channel post that replaces ~53 queued encodes (2 at a time).
- MinIO lifecycle rules applied by hand for this first deploy (it ran the OLD deploy.sh): `videos/`
  dropped **27 GiB / 821 objects → 4 GiB / 417** within minutes; prod disk 57% → 42%.
- Clean-image test: SIGTERM reaches node through pnpm (PID 1); with a publish in flight a SECOND
  SIGTERM was ignored and the drain exited 0.
- ⏳ Real post timings still to be measured on the next organic IG/FB video fan-out — compare
  against the "Measured before" numbers above (per-target `[PublishTiming]` and
  `video prep … plan=` log lines now make this a grep).

### Decided against (and why)
- **Lowering the 10s Meta stagger** — owner kept it (tunable per platform, clamped 1–60s). Meta's
  documented limits are per account/Page and prod had **zero** rate-limit/368 errors in 60 days, but
  the spam classifiers are undisclosed. For a 53-channel post the stagger alone is ~9 min.
- **An in-process same-post dispatch pacer** — it slept while holding a worker slot, so one large
  "Publish now" stalled every org. publishNow already sends 10 concurrent Meta publishes routinely.

Tests (all new or extended): meta-video-prep, story-fit-wiring, post-publish-claim-guard (drives the
real processor), publish-recovery, auto-healer-reaper, shutdown, background-tasks, local-claims,
instagram-media-ready, instagram-carousel-parallel, publish-stagger.

## Publish notification email — creator-only (2026-07-17, PR #123)

`sendPublishReportEmail` in [post-publish.worker.ts](apps/worker/src/workers/post-publish.worker.ts) fires for EVERY publish path (compose/scheduled/autopilot/newsgrid/chat — single worker funnel). Redesigned: **recipient = the post CREATOR** (`post.createdById`; falls back to org OWNERs only for creatorless system posts — logged), outcome subjects (`✅/⚠️/❌ N/M channels`). **Body since 2026-09-15 (owner ask): the live post links ONLY, one per line** — no platform, channel or timestamp — so they can be copied by hand or read by a script; the plain-text part is the same URLs, one per line, with the dashboard link deliberately kept OUT of that block. A failed channel has no link, so a count line ("N channels failed to publish") and an "N published posts have no public link" line stop a partial failure reading as a shorter list. A channel parked as needs-check (`ambiguousAt` set, stored FAILED) is counted separately as "could not be confirmed and may already be live — check before retrying", **never as failed** (the 2026-08-18 duplicate-post lesson), and the heading says "may not have published" when nothing published and one is unconfirmed. A URL containing whitespace, a control character or a line separator is **not listed** — `safeHref` only checks the prefix and self-hosted WordPress/Mastodon return URLs verbatim, so one could forge extra link lines in the machine-read text part; it counts toward the "no public link" note. Both checks live in `buildPublishEmail`, NOT `safeHref`, precisely so the CSV cannot change. The per-channel detail (platform, channel, handle, url, status, UTC, IST) lives in the attached CSV, which is **unchanged and locked byte-for-byte** in publish-email.test.ts — do not let an email edit touch it. Template is PURE + tested in [publish-email.ts](apps/worker/src/lib/publish-email.ts) — **all user content HTML-escaped, hrefs must be http(s)** (the old inline template interpolated raw). Never let email failure break publish (try/catch preserved); console fallback when SMTP unset. SMTP already configured on the worker (BO-01).

## Analytics — date handling

- **Date ranges are UTC.** The date-range picker builds `YYYY-MM-DDT00:00:00.000Z` / `…T23:59:59.999Z` so a non-UTC user's "today" doesn't shift a day. The `postsOverTime` query already used `setUTCHours`; do NOT reintroduce local-time `new Date(value).toISOString()` on the date inputs (it parses as local midnight → off-by-one for e.g. UTC+5:30).
- **`perChannelStats` raw SQL uses `COALESCE(p."publishedAt", p."updatedAt")`** in its date predicates so PUBLISHED posts with a NULL `publishedAt` aren't silently dropped.
- The Channel Performance card shows a distinct "connected but no engagement synced yet" banner (vs. the "no channels connected" empty state) when all channels have zero metrics — so pending FB/IG Advanced Access reads as "not synced", not "zero performance".

## Monitoring (Error tracking) — read before touching the Monitoring page

Super-admin error dashboard at [apps/web/app/dashboard/monitoring/page.tsx](apps/web/app/dashboard/monitoring/page.tsx), backed by [packages/api/src/routers/monitor.router.ts](packages/api/src/routers/monitor.router.ts) over the cross-tenant `ErrorLog` table. All read/write procedures are `superAdminProcedure` (the table spans orgs and holds stack traces / PII).

- **⚠️ COUNT and LIST read DIFFERENT scopes — keep "Resolve All" tied to the COUNT scope, not the loaded page.** The big "Unresolved" stat comes from `monitor.stats` (a server-side `count({where:{resolved:false}})` over the WHOLE table). The list comes from `monitor.list` (paginated, `limit:50`, cursor). **Bug fixed 2026-06-22:** the "Resolve All" button used to map the IDs of only the 50 loaded list rows and call `bulkResolve` → clicking it on a 6294-row backlog resolved only 50 (6294→6244). It was a REAL DB write, just the WRONG scope (not UI-only). Now the button calls **`monitor.resolveAll`** — one `updateMany({where:{resolved:false, ...source/severity filter}})` over the same scope the count reports — so it drains the whole filtered backlog in one click. `resolved:false` is always pinned. The old `bulkResolve` endpoint is still exported but no longer called by this page; if you remove it, drop its caller-less endpoint too. Test: [monitor-resolve-all.test.ts](packages/api/src/__tests__/monitor-resolve-all.test.ts) asserts the WHERE scope (the whole point) + super-admin gate.
- **List uses `useInfiniteQuery` + "Load more"** (2026-06-22). `monitor.list` returns `{errors, nextCursor}`; the page flattens `data.pages.flatMap(p=>p.errors)` into `loadedErrors` and renders a "Showing N of {total}" line + a "Load more" button (`fetchNextPage`/`hasNextPage`). Before this, the page only ever showed the first 50 rows (the returned `nextCursor` was unused) — which is why "not all issues were visible" while the count showed thousands.
- **"Resolve" is bookkeeping, NOT remediation** — it marks the `ErrorLog` row acknowledged (`resolved/resolvedAt/resolvedBy`); it does not fix the underlying bug. **"Clear Resolved"** (`clearResolved`) is the only DESTRUCTIVE action — it hard-`deleteMany({where:{resolved:true}})`. Much of a large backlog is demo seed-noise (see the monitoring-hygiene work: daily `purgeOldErrorLogs` cron, `isSeedNoise` skip, `resolveChannelErrorsOnReconnect`).
- **`ERROR_LOG_SOURCES`** in `monitor.router.ts` is the single source of truth for the `source` enum (the log schema, list filter, and UI tabs all derive from it) — a worker can't write a `source` the UI can't filter on. Includes `auto-healer` (added 2026-06-22).

## Patched dependencies

- `@auth/core@0.41.0` — see [patches/@auth__core@0.41.0.patch](patches/). Applied automatically via pnpm `patchedDependencies` on install.

## Testing

- Framework: Vitest ([vitest.config.ts](vitest.config.ts))
- Coverage: `@vitest/coverage-v8`
- Run all: `pnpm test`
- Per-package: `pnpm --filter @postautomation/ai test` / `pnpm --filter @postautomation/api test`. (Neither package has a `type-check` npm script — run `pnpm --filter <pkg> exec tsc --noEmit`, or `pnpm type-check` at the root which builds all packages.) E2E suites (`*-live.e2e.test.ts`) are skipped by default — they hit live providers.
- Security-regression suites (keep green): `creative-templates.test.ts` (XSS/CSS-injection sanitizers), `image-fetch-ssrf.test.ts` (SSRF fail-closed), `creative-template-ownership.test.ts` + `chat-action-media.test.ts` (IDOR guards), plus the existing `chat-action-gating` / `chat-channel-ownership` / `s3-config`.

## Roles & Access Control

### ⭐ App-level RBAC (`User.appRole`) — LIVE on prod 2026-07-17 (PRs #120 schema+backfill, #121 gates)
A THIRD access concept, orthogonal to org `MemberRole` AND to `isSuperAdmin`: `enum AppRole { USER ADMIN }`, `User.appRole @default(USER)`.
- **USER** = Dashboard, Content Studio (incl. bulk), Super Agent (minus `create_agent`), Media, Insights (analytics), **Channels (FULL — incl. connect/disconnect + groups; owner decision)**, approvals *submit*, notifications, profile settings, `team.members` read, `billing.currentPlan` read. **ADMIN** = everything. `isSuperAdmin === true` implies ADMIN at every gate.
- **Enforcement (authoritative)**: `isAppAdmin` + `adminOrgProcedure`/`adminProtectedProcedure` in [packages/api/src/trpc.ts](packages/api/src/trpc.ts). Fully gated routers: rss, shortlink, agent, autopilot, account-group, listening, campaign, brand-leads, newsgrid, webhook(+delivery), apikey, audit. Selectively gated: team (invite/updateRole/transferOwnership/removeMember), billing (createCheckout/createPortalSession), approval (review), user (createOrganization), notification (create), deployment (current/list/register), chat executeAction `create_agent`. **Wiring locked by [app-role-gating.test.ts](packages/api/src/__tests__/app-role-gating.test.ts) (29 tests) — a procedure swapped back to bare `orgProcedure` fails CI-less local runs; keep green.**
- **Claim freshness**: the NextAuth jwt callback re-reads the User row on EVERY `auth()` (config.ts) — `appRole` was added to that select, so role changes enforce **immediately server-side**; only the client-cached `useSession()` nav lags until reload. **The claim is `appRole`, NEVER rename to `role`** — `session.user.role` is the org MemberRole the sidebar depends on.
- **UI**: `NavItem.appAdminOnly` / `superAdminOnly` flags in [sidebar.tsx](apps/web/components/layout/sidebar.tsx) (Monitoring is now superAdminOnly — it used to leak into every user's nav); dashboard cards filtered; 16 admin pages wrapped in [RequireAppAdmin](apps/web/components/auth/require-app-admin.tsx) (UX only — tRPC is the boundary).
- **Role management**: `/admin` → Users → "Access" selector (`admin.users.setAppRole`, superAdminProcedure, audited `admin.user.approle_changed`). Super-admin toggle + last-super-admin guard pre-existed. Selector is disabled for super admins (their appRole is moot).
- **Kill switch**: `RBAC_DISABLED=true` in `.env.prod` + `up -d --no-deps web` bypasses ALL appRole gates instantly (mirrors `BILLING_DISABLED`). Do NOT delete the checks — they are the toggle.
- **Backfill DONE on prod 2026-07-17** (`scripts/backfill-app-roles.ts`, idempotent, `RBAC_ADMIN_CUTOFF` env): 35 existing users → ADMIN, 0 USER, verified by SQL count + no-op re-run. New signups default USER. **Live-smoked on prod**: fresh account → session `appRole:"USER"` → `rss.list` FORBIDDEN ("requires an admin role"), `channel.list`/`billing.currentPlan` 200.
- ⚠️ Prod had **4 super admins** at backfill time (not just tabish@dashmani.com) — pre-existing data; review in /admin if unintended.

### Member roles
`MemberRole` enum (Prisma): `OWNER | ADMIN | MEMBER`. **VIEWER was removed** — never re-add it to the schema without also updating all routers and UI.

- **OWNER**: full access; can transfer ownership, manage billing, remove members, update roles
- **ADMIN**: same as OWNER except cannot transfer ownership or change billing
- **MEMBER**: standard access; cannot manage team, billing, webhooks, API keys, audit log, or versions
- Default role on new sign-up: **OWNER** (auto-created personal workspace)

### Super admin
`User.isSuperAdmin` (boolean DB column) is a separate concept from org membership roles.

- **How it works**: `orgProcedure` reads `session.user.isSuperAdmin` and passes it as `ctx.isSuperAdmin`; all plan-limit helpers (`requirePlan`, `checkUsageLimit`, `enforcePlanLimit`) accept an optional `isSuperAdmin` flag and return early / return unlimited when true; `planExpiresAt` auto-revert is skipped for superadmin orgs; sidebar lock icons are skipped.
- **HARD ISOLATION (changed 2026-06-03, commit on `fix/channel-org-isolation`):** Superadmin **NO LONGER bypasses org membership.** `orgProcedure` requires a real `OrganizationMember` for every actor (the `if (!membership)` gate at ~`trpc.ts:158`, and the `ctx.membership` is the real record — no implicit-OWNER fallback). `isSuperAdmin` is now ONLY a plan/billing exemption, NOT a cross-org access grant. **Do NOT re-add `&& !isSuperAdmin` to the membership gate.** Superadmins reach other orgs ONLY via the impersonation flow (which swaps the acting `session.user.id` to the target user, so `orgProcedure` runs as a real member of the target's own org). Cross-org support tooling lives in `/admin` (gated by the separate `superAdminProcedure`, `trpc.ts:106`), which is unaffected.
- **Who has it**: `tabish@dashmani.com` — applied directly via psql on 2026-05-26.
- **Granting on local**: `UPDATE "User" SET "isSuperAdmin" = true WHERE email = 'you@example.com';` in `prisma studio` or psql. Also ensure an OWNER membership exists.
- **Granting on production** (psql): `ssh posting-automation 'docker exec postautomation-postgres-1 psql -U postgres postautomation -c "UPDATE \"User\" SET \"isSuperAdmin\" = true WHERE email = '\''you@example.com'\'';"'`
- After granting, the user must **sign out and back in** for the new JWT claim to take effect.

### Org resolution & personal-org creation (invariants — 2026-06-03)
- **Deterministic active-org selection:** the "first/default membership" is selected with `orderBy: [{ role: "asc" }, { createdAt: "asc" }]` (OWNER-first via Postgres enum order, oldest tie-break) in THREE places that MUST stay identical: `orgProcedure` fallback (`trpc.ts`), `user.me` memberships (`user.router.ts`), and `org.current` fallback (`org.router.ts`). The OrgSwitcher default is driven by `user.me.memberships[0]`, so all three must agree or the active workspace diverges from the OAuth-state org — which caused channels to be connected into the WRONG org. Never drop these `orderBy` clauses.
- **Single personal-org provisioner:** `ensurePersonalOrg(prisma, userId, email)` in [packages/db/src/ensure-personal-org.ts](packages/db/src/ensure-personal-org.ts) is the ONLY place that creates a personal org. It guards on `userId` (existing OWNER membership → reuse) and catches `P2002` to recover from races. All four former inline `organization.create` sites (auth `events.createUser`, register route, `orgProcedure` fallback, `org.current`) call it. Do NOT re-introduce inline org creation — it caused duplicate personal orgs ("X's Workspace" ×2).
- **OWNER-org partial unique index (pending):** a migration at `packages/db/prisma/migrations/*_one_owner_org_per_user/` adds `CREATE UNIQUE INDEX ... ON "OrganizationMember"("userId") WHERE role='OWNER'`. Prisma can't express a partial unique, so it's raw SQL and `prisma db push` won't apply it — apply by hand (psql role/db are both `postautomation`, NOT `postgres`). **Apply only AFTER deduping existing duplicate OWNER orgs**, or `CREATE INDEX` fails.
- **getOAuthUrl pins to membership:** channel connect signs the OAuth state with the org ONLY if the user is a real member (`channel.router.ts` getOAuthUrl re-checks membership; no connect-on-behalf, no superadmin carve-out).
- **Channel IDOR guards:** `agent.getById` org-scopes channel resolution; `agent.create/update` and `channelGroup.add/removeChannel` validate every `channelId` belongs to `ctx.organizationId`. Keep these.
- **Bulk channel delete:** `channel.bulkDisconnect` (org-scoped `deleteMany`, max 100) backs the select-all + "Delete Selected" UI on the channels page.

### Plan enforcement
- `MemberRole` is independent of `Organization.plan`. Plans are `FREE | STARTER | PROFESSIONAL | ENTERPRISE`.
- Feature gates via `requirePlan(orgId, minPlan, featureName, isSuperAdmin?)` — throws `FORBIDDEN` if org plan is below minimum.
- Resource limits via `enforcePlanLimit(orgId, resource, isSuperAdmin?)` — throws `FORBIDDEN` if quota exceeded.
- `planExpiresAt` on `Organization`: if set and in the past, `orgProcedure` silently reverts the org to FREE on next request (except for superadmin orgs).
- Sidebar shows lock icons for plan-gated nav items (redirects to `/dashboard/settings/billing` when clicked).
- Team page shows an upgrade CTA banner when the team-member limit is reached.
- All limits are `-1` (unlimited) on ENTERPRISE and for `postsPerMonth`/`teamMembers` on PROFESSIONAL.

### ⚠️ Billing temporarily DISABLED — everyone has free rein (2026-06-11)
**Current state:** `BILLING_DISABLED=true` is set on production (`.env.prod`), so **all plan/quota gates are bypassed for every org** (new + old, any plan). This is a deliberate, reversible product decision — billing code is fully intact, NOT removed. Design spec: [docs/superpowers/specs/2026-06-11-disable-billing-temporarily-design.md](docs/superpowers/specs/2026-06-11-disable-billing-temporarily-design.md).
- **Switch:** `isBillingDisabled()` in [plan-limit.middleware.ts](packages/api/src/middleware/plan-limit.middleware.ts) reads `process.env.BILLING_DISABLED === "true"` at call time. Default (unset/other) = billing enforced exactly as the rest of this section describes.
- **Four bypass points**, each mirroring the existing `isSuperAdmin` early-return: `requirePlan` (returns), `checkUsageLimit` (returns `{allowed:true, limit:-1, planName:"Unlimited"}`), the `planExpiresAt` auto-revert in [trpc.ts](packages/api/src/trpc.ts) (skipped — no org-row mutation while disabled), and the UI `planAllowed()` predicates in [sidebar.tsx](apps/web/components/layout/sidebar.tsx) + [dashboard/page.tsx](apps/web/app/dashboard/page.tsx) (no lock icons / "Upgrade to X" cards). UI reads `billing.currentPlan.billingDisabled`.
- **All ~20 backend gate call sites are UNCHANGED** — they keep their `requirePlan(...)`/`enforcePlanLimit(...)` lines + `ctx.isSuperAdmin` arg, dormant until re-armed. Stripe, plan definitions, the billing settings page, and default-FREE-on-signup are untouched (usage UI just reads "unlimited"). Sign-up/sign-in never call these helpers, so they are unaffected.
- **Re-arm later:** set `BILLING_DISABLED=false` (or remove it) in `.env.prod` and redeploy. **Zero code change.** Do NOT delete the `isBillingDisabled()` checks — they ARE the toggle.
- **Regression guard:** [billing-disabled.test.ts](packages/api/src/__tests__/billing-disabled.test.ts) locks both flag-ON bypass (no DB read) and flag-OFF unchanged enforcement. Keep green.

## ✍️ Hand-written caption per channel in Compose (2026-09-18, PR #192)

Optional **"Different caption per channel"** toggle under the Captions card (>1 channel selected, never in
story mode). Each selected channel gets a textarea; blank = shared caption. Stored as
**`PostTarget.contentOverride`** — the SAME column the AI caption-fanout and the post page's editor write —
so the publish precedence `contentOverride ?? contentVariants?.[platform] ?? post.content` is untouched.

- Server: `post.create` input `captionOverrides` (channelId → caption) → `sanitizeCaptionOverrides`
  ([caption-overrides.ts](packages/api/src/lib/caption-overrides.ts)): own channels only, no blanks, and a
  caption **identical to the shared one is dropped** (a no-op override shows a fake "Custom" badge and blocks
  later shared-caption edits). The key is spread into the target **only when present** — unused ⇒ pre-feature
  row byte-for-byte. Coexists with the AI toggle (fanout skips non-null overrides).
- **`post.update` now carries `contentOverride` through channel replacement** (`contentOverrideForReplacedTarget`).
  Before, adding one channel on the post page recreated targets with channelId+status+format only and **wiped
  every per-channel caption**, AI or manual — same class as the format-drop bug. Keep it in the select.
- Web: `buildCaptionOverridesPayload` ([caption-overrides-payload.ts](apps/web/lib/caption-overrides-payload.ts))
  sends only STILL-selected channels (the editor map is never pruned on deselect) with the same blank/identical
  rule, on BOTH create paths (publish/schedule + save-draft). Draft persistence keys on a STRING signature
  (OOM dep rule); restore re-validates and turns the editor on.
- Tests: [caption-overrides.test.ts](packages/api/src/__tests__/caption-overrides.test.ts),
  [caption-overrides-payload.test.ts](apps/web/lib/caption-overrides-payload.test.ts).

## 🎞️ Different SUPER TEXT per channel (AI) — one burned video per channel (2026-10-02)

The on-video text strip now has the same per-channel mode as captions: Compose shows a
**"Different super text per channel (AI)"** switch (only when a video tile carries super text
AND >1 channel is selected). `post.create` input `uniqueSuperText` → `planSuperText(...).perChannel`
→ `metadata.superText.perChannel: true` (written ONLY when on — an ordinary super-text post keeps
its metadata byte-for-byte). Still ONE `supertext:{postId}:v1` job.

- **The user's own line is variant 0 = the ordinary shared burn** (repoints PostMedia exactly as
  before). AI writes N−1 further lines ([super-text-variants.ts](apps/worker/src/lib/super-text-variants.ts):
  same hook, ≤ `variantCharLimit(base)` chars, de-duplicated against the base and each other,
  per-word highlight colours carried by POSITION, position/size/font/colours unchanged) and
  [super-text-per-channel.ts](apps/worker/src/lib/super-text-per-channel.ts) burns each one through
  the SAME `burnConfig` as the base (one encode contract), assigning targets **round-robin**.
- **In `video`/`intro` scope every variant is one more ffmpeg encode** on the 4-core box, serial
  (worker concurrency 1). Distinct variants are therefore CAPPED — `SUPER_TEXT_MAX_VARIANTS`
  (default 40); beyond it channels reuse variants. Do NOT raise the cap to "finish faster": that
  is the 2026-08-07 per-target-encode incident shape. In the default **`cover` scope** a variant
  is one composited JPEG (`SUPER_TEXT_MAX_COVER_VARIANTS`, default 250) — see the next section.
- **Per-target media lives on the TARGET**: `PostTarget.metadata.superTextMedia[sourceMediaId] =
  { mediaId, text, variant }`. The publish worker swaps it in right after loading the target
  ([per-target-media.ts](apps/worker/src/lib/per-target-media.ts), step 2a) — BEFORE the optimize
  gate / `choosePublishUrl` / video prep, so everything downstream sees one ordinary Media row.
  ⚠️ The match goes through the derived row's `metadata.superText.sourceMediaId`, because by
  publish time the shared attachment already points at the BASE burn, not the source. A target
  with no map gets the SAME attachments array back (test-locked); a derived row that fails to load
  degrades to the shared burn, never fails the publish.
- **The Compose switch is ON by default (2026-10-03).** The first live post went out with the same
  line on every channel because the switch sat off and the owner's ask was "automatic". It is still
  sent only when a video carries a strip and >1 channel is selected; the card stays visible to turn
  it off per post.
- **Generation asks TWICE before giving up (2026-10-03).** Pass 1 asks for N−1 lines; whatever the
  sanitizer drops (echo of the base, duplicates, over the length cap, unrepresentable) is asked for
  ONCE more, for just the missing count, with the accepted lines listed as "already taken". Never a
  third ask, never after an out-of-credit signal. `variantCharLimit` is **2× the base, floor 60**
  (was 1.6× / 40): under the tighter cap a short base could see EVERY candidate dropped, and the
  only visible symptom was "all channels got the same text". An empty parse logs the raw model
  output (first 300 chars) and a total failure logs a `NO usable variant line` line — grep
  `[super-text]` in the worker log when this is reported again.
- **Degrade, never lose, never un-burned**: a variant that fails to generate or burn leaves its
  targets on the user's own strip (`perChannelDegraded: true` + a `post.supertext_degraded`
  notification). Lines are persisted (`superText.perChannelState[mediaId].texts`) BEFORE the first
  burn so a BullMQ retry burns the same words; each variant result is persisted as it lands; a
  variant marked `failed` is not retried. Unlike captions this does NOT hold the post — the fallback
  is still the text the user wrote.
- Retry subtlety: after the base burn the attachment no longer carries the source id, so the
  per-channel pass loads the ORIGINAL Media row by id (never deleted). Each derived row gets the
  standard `optimize:{id}:v1` job like any upload.
- Tests: [super-text-variants.test.ts](apps/worker/src/lib/super-text-variants.test.ts),
  [super-text-per-channel.test.ts](apps/worker/src/lib/super-text-per-channel.test.ts) (state machine
  with injected burn/model), [per-target-media.test.ts](apps/worker/src/lib/per-target-media.test.ts),
  plus the perChannel cases in `super-text-plan.test.ts` / `super-text-create.test.ts`.

## 🎞️ Super text: the reference LOOK (`layout: "insta"`), the COVER scope, and the frame choice (2026-10-02)

Same day, same branch as the per-channel section above. The owner sent a reference reel
(`90adac81-…MOV`, 1080×1920): a white two-line pill, bold sans, black text with orange highlight
words, lower third. Everything below was MEASURED on its frames with sharp and verified by
re-rendering the same words over the same frame in the preinstalled Chromium — not eyeballed.

- **Measured geometry (1080 frame):** pill rows 1550–1701 (152px for two lines), x 87→994
  (84.1%, CENTRED, the shorter first line sharing the same LEFT edge), cap height 37px, text
  inset 33–39px, highlight ≈ `#D8501B`, text `#111`. ⇒ a centred block up to ~84% wide with
  `text-align:left`, font 4.6% of width (the embedded sans hits a 37px cap exactly there; 4.8
  gave 39), line-height 1.5, padding `0.1em 0.68em`, radius 0.24em.
- **It is an opt-in preset — `SuperTextConfig.layout: "insta"`** ([constants.ts](packages/super-text/src/constants.ts)
  `SUPER_TEXT_LAYOUTS`, `resolveSuperTextLayout` — array `includes`, never `in`). Absent ⇒
  classic ⇒ the pre-preset CSS **byte-for-byte**; the golden gate passed with its 4 classic
  snapshots unchanged (2 NEW insta snapshots added). `superTextAnchorCss()` is shared by the burn
  frame AND the React preview so the two cannot disagree about wrapping.
- **🔴 `width: max-content` is load-bearing for insta.** An absolutely positioned block at
  `left:50%` shrink-wraps to the space on its RIGHT (50% of the frame) and wrapped the strip at
  ~540px. The classic layout has always done this; it is left alone for byte-identity.
- **⚠️ Chromium line-breaking with `box-decoration-break: clone` counts a fragment's START
  padding but not its END padding** (width matrix, 78–86%): subtracting both pads from the block
  wrapped a word early, subtracting none let the pill overflow the block on the right by one pad.
  The anchor is therefore `calc(maxWidthPct% - padXem)`. `maxWidthPct` is 86, not the measured
  84, because at an identical cap height the embedded face sets the reference's second line
  ~2.4% wider than Instagram Sans.
- **Sans tracking dial is now 0** (was −0.02em): at the same cap height −0.02 left the same two
  lines 6% narrower than the reference (853 vs 908px); 0 lands within 2%. A zero dial emits no
  `letter-spacing` at all. `FONT_SIZE_PRESETS` moved to S 3.6 / M 4.6 / L 5.6 and the editor
  highlights the NEAREST preset so old 3.2/4.2/5.4 strips still show a selected size.
  **Re-measured 2026-10-03 with the REAL Instagram Sans Bold: presets are now S 3.8 / M 4.8 /
  L 5.8.** At 4.8 the Bold cut reproduces the reference (cap 37px = 37, pill 156 vs 152, the same
  break after "PVR"; at 4.6 it still fits "Any" on line one); `maxWidthPct` stays 86 — Medium's
  longer first line needs 85.2%, and at 84 those words wrap to three lines.
- **Manual line break (2026-10-03):** `SuperTextSegment.break?: true` = a line break AFTER that
  word, rendered as `<br>` between the word spans ([html.ts](packages/super-text/src/html.ts) joins
  with reduce so a break-less config is byte-identical — golden gate unchanged). The editor's text
  field is a **Textarea**; Enter = break; [text.ts](packages/super-text/src/text.ts)
  `textToTokens`/`segmentsToText` round-trip the typed breaks and `countStripChars` caps on word
  characters only. Only ever written as `true`, never injected. AI per-channel variants carry NO
  breaks (`variantConfigFromBase` rebuilds segments from the model's line) — they wrap naturally.
- **New-strip defaults** (`SUPER_TEXT_DEFAULTS`): `layout:"insta"`, `font:"instagram"` (the real
  Instagram Sans Bold; was `"sans"` until 2026-10-03), `scope:"cover"`, `yPct:84`; `HIGHLIGHT_ORANGE` is the first accent swatch. A strip being
  RE-EDITED keeps exactly what it stored (absent keys = classic / video).

### `scope` — cover / intro / video (owner: "only for thumbnail, not the whole video")

- **`cover` (default for new strips): no video encode at all.** The strip is rendered at the
  COVER's pixel size, composited with sharp ([super-text-cover.ts](apps/worker/src/lib/super-text-cover.ts)
  `prepareCoverBase` → `composeCoverJpeg`, JPEG under 8MB, long edge ≤1920), uploaded to
  `supertext/{org}/{label}-{hash}-cover.jpg` as an IMAGE Media row, and written to
  **`Post.metadata.videoThumbnail`** — the exact path the providers already apply (IG
  `cover_url` on REELS, FB `/thumbnails`, YT `thumbnails.set`; see the thumbnails section).
  The video file and PostMedia are untouched. Per-channel variants write
  **`PostTarget.metadata.videoThumbnail`**, which wins because the publish worker spreads target
  metadata over post metadata when building the provider payload — zero worker change; the
  per-target entry carries NO `mediaId`, so `per-target-media.ts` never swaps the video.
  Per-channel cap for covers: `SUPER_TEXT_MAX_COVER_VARIANTS` (default 250) — one JPEG each.
- **Which frame?** The user's uploaded Compose cover wins when present (`planCoverBase`; a cover
  WE generated on an earlier attempt is recognised by `videoThumbnail.superText` and never
  stacked on). Otherwise `coverCandidateTimes` samples a few EARLY moments (0.2s, 1s, 2s, ≤4s /
  25% of the duration; never past the end), `scoreCoverCandidate` scores Laplacian sharpness ×
  contrast with a 10× penalty for near-black/blown-out frames, and `pickBestCover` keeps the
  EARLIER frame unless a later one beats it by >10%, so the cover still reads as the opening. The
  grab is `ffmpeg -ss t -i <url> -frames:v 1` (input seek = a short read, not the long http
  encode PR #144 forbids); ffmpeg applies the rotation tag so the frame is display-oriented, and
  the strip is rendered at the FRAME's size, not the probe's coded size.
- **A cover is a still image: it has no duration.** It shows in the profile grid / reels tab and
  as the poster before playback; the video plays WITHOUT the text in the feed. That is the honest
  trade of "cover only" — the reference reel itself had the text in every frame. For text that
  must be seen while playing use **`intro`** (burned into the first `introSeconds`, 1–30, default
  3, via `overlay=…:enable='lte(t,N)'` — still a full re-encode, same cost as `video`) or
  **`video`** (every frame, the original behaviour, absent key).
- **Story-mode posts force `cover` → `video`** (Meta rejects `cover_url` on a STORIES
  container). Platforms with no cover concept (X, LinkedIn, …) simply get the plain video in
  cover scope — stated in the editor copy.
- `scope`/`introSeconds` never reach the CSS (test-locked), so they do not change the strip
  render or the burn-cache hash of a config that omits them.
- Tests: [super-text-cover.test.ts](apps/worker/src/lib/super-text-cover.test.ts) (real pixels:
  black vs textured frame scoring, tie rule, size cap, composite, mismatch refusal),
  [super-text-burn-intro.test.ts](apps/worker/src/lib/super-text-burn-intro.test.ts), the layout /
  scope block in [super-text.test.ts](packages/super-text/src/__tests__/super-text.test.ts), and
  the insta additions in the golden gate.

## ⏸️ Caption fan-out HOLDS on total failure; "out of credit" is final (2026-09-28)

**Incident:** a DASHMANI post to **240 Facebook Pages** with per-channel AI captions sat as a DRAFT
for 30+ min, then would have published the SAME caption to all 240 Pages. It was stopped by hand
(backup: `/root/backups/stopped-post-cmuldd50u02urqg0i7huh5g82-*` on the box). Measured causes:

- **OpenAI AND Anthropic were both out of credit** (worker log from 24 Sep 06:30 UTC onward; 1,117
  OpenAI failures). DeepSeek held $34.17 but was not in the fallback chain.
- **🔴 LangChain retried "no credit" as a rate limit.** OpenAI now returns HTTP 429,
  `type: "insufficient_quota"`, **`code: "credit_balance_exhausted"`**; LangChain's AsyncCaller only
  stops on `code === "insufficient_quota"`, so it retried 6× with backoff ≈ **95s per call**. The
  fan-out makes one call per 10 channels ⇒ 24 × ~97s ≈ 39 min before anything failed.

**Fixes (branch `fix/ai-credit-exhaustion-fanout-hold-2026-09-28`):**
- [credit-exhaustion.ts](packages/ai/src/utils/credit-exhaustion.ts): `aiFailedAttemptHandler` is the
  `onFailedAttempt` of **every** text model we construct (openai/deepseek/grok/anthropic + the
  image-style describer). It reproduces LangChain's default rules exactly and adds "out of credit is
  final". It rethrows the ORIGINAL error (LangChain's own quota branch replaces it with a bare
  `Error(message)`, losing status/code). A per-minute rate limit is still retried — test-locked
  against the REAL AsyncCaller. **Any new `new ChatOpenAI/ChatAnthropic` must pass it.**
- **Text fallback chain is now `[chosen, openai, anthropic, deepseek]`** (owner decision). DeepSeek
  is skipped when `DEEPSEEK_API_KEY` is unset, so the chain is otherwise byte-identical.
- **Fan-out:** the loop stops at the first out-of-credit chunk. When **no** pending channel got a
  caption and the post was waiting to publish, it is **HELD**: stays DRAFT,
  `captionFanout = { pendingSchedule: false, held: true, heldAt, reason }`, creator notified
  (`post.captions_held`, body says **NOT published**). Partial success still publishes (failed
  channels use the shared caption). A plain unscheduled draft is never held.
- **`held` is a publish GATE** in [publish-gates.ts](packages/queue/src/publish-gates.ts) — otherwise a
  super-text burn finishing later calls `flipParkedPostIfReady` and publishes it anyway.
- **Ways out (post page banner):** `post.retryUniqueCaptions` (re-arms + queues
  `caption-fanout-{id}-retry{n}` — a FRESH id, because finished jobs are retained and re-adding the
  original id is silently ignored; puts the hold back if queueing fails) and
  `post.releaseWithSharedCaption` (releases + flips via the SAME gate, so it waits for a pending burn).
  Both are compare-and-set on `metadata.captionFanout.held` (`updateMany` + JSON-path WHERE).
- ⚠️ `publishNow` on a held draft still works and publishes immediately with the shared caption.
- Tests: [credit-exhaustion.test.ts](packages/ai/src/__tests__/credit-exhaustion.test.ts) (17),
  [publish-gates.test.ts](packages/queue/src/__tests__/publish-gates.test.ts) (4),
  [caption-fanout-hold.test.ts](packages/api/src/__tests__/caption-fanout-hold.test.ts) (12, real
  router), + the worker suite. Each new behaviour was verified FAILING with its fix disabled.

## 💬 COMMENTS INBOX — Facebook Pages + Instagram (IG 2026-09-19 #194, FB 2026-09-23 #199, moderation + granted-scope awareness 2026-09-23, IG likes 2026-09-23) — read before touching comment.router, the comment providers, or the FB/IG scope lists

Read, reply to and **moderate** comments (FB: reply · like/unlike · hide/unhide · delete · edit the
Page's own reply; IG: reply · like/unlike (comments, replies and the post itself) · hide/unhide · delete)
on posts published **through PostAutomation**, from the
`/dashboard/comments` inbox (1. pick the Page/account → 2. pick a post → 3. live thread) and
from "Show comments" under each PUBLISHED FB/IG target on the post detail page. Both render the
ONE shared [comment-thread.tsx](apps/web/components/comments/comment-thread.tsx). On-demand
only: no DB model, no webhook, nothing stored. App Review steps for both Meta apps:
[docs/META-COMMENTS-APP-REVIEW-RUNBOOK-2026-09-23.md](docs/META-COMMENTS-APP-REVIEW-RUNBOOK-2026-09-23.md).

### Permissions (research workflow wf_cbe12111-213, every claim re-verified against developers.facebook.com)

| | read | reply + moderate | App A `298449321694397` (everyone) | App B `259982148841906` (Tabish's Workspace) |
|---|---|---|---|---|
| Facebook | `pages_read_user_content` (+ pages_read_engagement, Page token, MODERATE task) | `pages_manage_engagement` | read ✅ approved · write ⏳ requested | read ❌ rejected 2026-09-12 (screencast showed counts only) · write ⏳ |
| Instagram | `instagram_manage_comments` (without it the list works but Meta HIDES `username`) | same | ⏳ requested (rejected 2026-06 when no feature existed) | ⏳ requested |
| Instagram likes (PR #201, `47ad49b`, 2026-09-24) | — | `instagram_manage_engagement` (deps: instagram_basic, **pages_read_user_content**, pages_show_list) | ⏳ requested | ⏳ requested |

Graph calls: FB hide `POST /{comment} {is_hidden}`, delete `DELETE /{comment}`, like `POST|DELETE
/{comment}/likes`, edit `POST /{comment} {message}`; IG hide `POST /{ig-comment} {hide}`, delete
`DELETE /{ig-comment}`; IG like/unlike `POST|DELETE /{ig-user-id}/likes` with `comment_id` or `media_id`
(user token; Graph changelog 2026-04-22, "applies to all versions").

- **`pages_manage_engagement` lists `pages_read_user_content` as a DEPENDENCY** — submit together.
  Do NOT drop either scope without removing the feature (the 2026-06 "Disallowed Use Case" lesson).
- NOT needed (do not request): `pages_manage_metadata` (webhooks only), `instagram_business_manage_comments`
  (Instagram-Login path). Locked in [meta-scopes.test.ts](packages/api/src/__tests__/meta-scopes.test.ts).
- `instagram_manage_engagement` IS requested (2026-09-23) — the INSTAGRAM list also requests its dependency
  `pages_read_user_content`, so an Instagram-only connect grants it. Both apps' live login dialog accepted the
  final list (302; a bogus scope 500s).
- **Conditional:** Meta's IG comment docs add `ads_management`/`ads_read` when the connecting person's
  Page role comes via **Business Manager** — per person, unverified in prod. The test-call step settles
  it; if it bites, adding `ads_read` is a NEW reviewed permission, not a toggle.
- **Requesting an unapproved scope does not break connect — MEASURED 2026-09-23**: Facebook's live
  login dialog 302s to login for both apps with `pages_manage_engagement` / `instagram_manage_comments`
  in the scope list, while a bogus scope returns **HTTP 500** (Meta validates scopes pre-login). Only
  app-role accounts are GRANTED it until approval.
- **Existing tokens don't gain new scopes** — measured on prod: App B tokens in Tabish's Workspace hold
  `pages_read_user_content` but NOT `pages_manage_engagement` / `instagram_manage_comments`; a reconnect
  is required before the App Review test call. The operator's App A tokens (DASHMANI etc.) were all
  dead (`190/460`) on 2026-09-23.
- Test-call gate: one successful call **per permission**, within 30 days of submitting, logged within
  **up to 2 days** (Meta's figure — not 24h).

### 🔴 The 2026-09-23 incident — requested ≠ GRANTED, so the app must KNOW the grant

Owner report: IG reply failed ("Instagram couldn't post that reply"), IG commenters showed as "Instagram
user", Facebook had no Reply button. Measured on prod: both test channels' tokens were minted
**2026-09-19**, before the comment scopes were requested — the prod log showed IG answering
**`(#100) Missing Permission`**, Meta withholds IG `username` without `instagram_manage_comments`, and
Facebook reports `can_comment=false` to a Page token lacking `pages_manage_engagement` (the UI then hid
Reply). Fixes, each load-bearing:

- **`Channel.metadata.grantedScopes` (+ `grantedScopesCheckedAt`)** = what `debug_token` says was GRANTED.
  Written by the OAuth callback (same debug_token call it already made — no extra cost; channel metadata
  is REPLACED wholesale on reconnect, so it refreshes), by the daily data-access backfill cron, and lazily
  by `comment.list` (first page) for channels connected earlier — re-read when a "missing" answer is over
  1h old or any answer over 7 days. **Only from a VALID token** (a dead token reports no scopes; recording
  that as "granted nothing" would blame a permission for a #190). The lazy write is an **atomic
  `metadata || patch` jsonb merge via `$executeRaw`** — never a whole-column rewrite (the worker writes
  `insightsHealth` into the same column concurrently).
- `commentCapabilities(platform, grantedScopes)` → `known/canRead/canReply/canModerate/namesHidden/missing`.
  The inbox shows an amber **Reconnect** badge per account + a banner naming the missing scope, keeps the
  actions VISIBLE but disabled (with the reason), and labels IG names "(name hidden)". Unknown ⇒ nothing
  guessed.
- `(#100) Missing Permission` is a permission error — **matched EXACTLY with subcode 33 excluded**:
  Meta's standard `#100/33` text reads "…cannot be loaded due to missing permission**s**…", and a loose
  `/missing permission/` turned every deleted post/comment into a fake permission problem (review catch).
- A permission refusal re-reads the grant (incl. from the IG ownership lookup) so the banner catches up.

### Graph facts established live (read-only prod probes, 2026-09-23)

- **🔴 Graph does NOT validate FIELD names on an EMPTY edge** — a bogus field on a post with zero
  comments returns HTTP 200. A renamed field therefore surfaces only on the first post that HAS
  comments (i.e. in front of the App Review reviewer). Hence the **two-rung field ladder** in both
  readers: on `isGraphFieldError` (`#100` + "nonexisting field"/"tried accessing") retry ONCE with
  `FB_COMMENT_FIELDS_MINIMAL` / `IG_COMMENT_FIELDS_MINIMAL`, logged loudly. Never descend on `#100/33`.
- **Graph DOES validate the `order` modifier** (`comments.order(bogus)` → `#100 "order must be one of
  chronological, reverse_chronological"`). Embedded FB replies are requested
  `comments.order(reverse_chronological).limit(25)` — the NEWEST 25, so the Page's just-sent reply is
  visible on a busy comment — and the parser flips them back to oldest-first.
- FB `publishedId` is a composite `{page}_{post}` or a BARE Video-node id; both nodes carry `/comments`
  (probe: HTTP 200 on both shapes). A DELETED post answers `(#100) Tried accessing nonexisting field
  (comments)` — mapped to "post no longer available", never sent down the field ladder.
- **FB comment ids are `{postObjectId}_{commentId}`** where postObjectId = the 2nd half of the post's
  `{pageId}_{postId}` (live: post `1200847766436751_122136671235340772` → comment
  `122136671235340772_1452846363362337`); replies share the prefix. A Page POST id always starts with the
  PAGE id.

### Invariants — each one a defect a review caught

- **🔴🔴 `commentId` is the ONLY client-supplied value that reaches a Graph URL PATH — `GRAPH_OBJECT_ID_RE`
  (`/^\d+(_\d+)?$/`) at the router AND `encodeURIComponent` at the interpolation site. Do not relax
  either layer.** Unconstrained it was an arbitrary authenticated Graph POST primitive (#194 review):
  `17841400000000000/media?image_url=…&x=` retargets the POST to Create Media on the org's token, and an
  IG channel stores the FB **user** token (reaches every Page that consent granted).
- **🔴 Creating a reply is NOT idempotent — an UNKNOWN outcome must never read as "failed".** Providers
  throw the `*_REPLY_UNCONFIRMED_MESSAGE` ("…may already be posted") for: a request that never completed
  (timeout/reset), **any 5xx** (whatever the body says), a **4xx carrying `is_transient:true` or code 2**
  (the 2026-08-18 duplicate-post shape — via `isIndeterminateReplyError`, which delegates to
  `isIndeterminatePublishError` so throttle-first ordering lives in one place), and an OK body without an id.
  FB reply uses `graphFetch` with **`retries: 0`** (never auto-retry the POST). The UI classifies failures
  with [comment-reply-outcome.ts](apps/web/lib/comment-reply-outcome.ts): unknown ⇒ "Reply not confirmed"
  toast, thread auto-refetch, amber note in the composer, button becomes **"Send again anyway"**. Our own
  request dying without a tRPC envelope (network, nginx 502/504) is also unknown; a 429 is a refusal.
- **🔴🔴 Every WRITE must prove the comment is ON THE TARGET POST (`assertCommentOnTarget`).**
  - **Facebook:** the Page token limits damage to the Page, NOT to comments — the id-shape regex also
    accepts a Page post id or a bare photo/video id, so `DELETE /{id}` / `POST /{id} {message}` could have
    deleted or rewritten ANY live Page post, including other workspaces' posts on a shared Page (review
    catch, 2026-09-23). Rule: comment id must be composite, must not equal the post or start with
    `${pageId}_`, and its prefix must be the post's object id (or, for a video post, the video id or its
    feed-post id — `metadata.resolvedPostId`, else `resolveVideoPostId` once). Applies to reply too.
  - **Instagram:** an IG channel stores the Facebook USER token, which reaches every IG account that
    consent granted (other workspaces' included) — so writes first read `GET /{comment}?fields=media{id}`
    and require it to equal the target's media id.
- Moderation actions are idempotent: an unknown outcome → "Change not confirmed — refreshing"; confirmed
  outcomes PATCH the cached pages (`setInfiniteData`) instead of re-reading every page (each read spends the
  Page's budget). Busy state is tracked per comment id (one shared mutation's `variables` follows only the
  latest call). Delete sits behind a confirm dialog. Unconfirmed reply/moderation outcomes are STILL
  audit-logged with `outcome: "unconfirmed"` — they may have happened.
- **🔴 DECRYPT GOTCHA:** `resolvePublishedCommentTarget` does TWO queries — `postTarget.findUnique`
  (org via `post.organizationId`, **no `include: { channel }`**) then a DIRECT `channel.findUnique` — and
  re-checks `channel.organizationId` (defence in depth: it is the row whose decrypted token gets used).
  Identical gate on `list` and `reply` (PUBLISHED + publishedId, FB/IG, not STORY, not disconnected).
- **NULL trap:** the "not a story" filter is `OR: [{ format: null }, { format: { not: "STORY" } }]` —
  `format: { not: "STORY" }` alone drops every NULL-format (i.e. nearly every) post. Test-locked.
- **Rate limits:** reply 30/min/user, list 60/min/user, moderate 60/min/user (middleware), plus
  **per-PAGE budgets** keyed `${platform}:${platformId}` across ALL users/orgs (120 reads, 30 replies,
  60 moderations per minute) — the same Page can be connected in several workspaces, and Meta's quota is
  per Page and shared with the publish worker. Audit actions `comment.replied/hidden/unhidden/deleted/
  liked/unliked/edited` (who/where/ids, **never the text**).
- **Error messages are stable and actionable, never raw Graph JSON** (`humanizeError` renders it
  verbatim). Order matters: `#190` ("reconnect") before the permission family (FB `#10`+wording and
  `#200–299` incl. `#283`; IG `#10`+"does not have permission"), then `#100/33` — which means the POST is
  gone on the LIST call (`FB_COMMENT_POST_GONE_MESSAGE` / `COMMENT_MEDIA_GONE_MESSAGE`) and the COMMENT is
  gone on REPLY — then throttles (`4/17/32/368/613/800xx`).
- Instagram: only TOP-LEVEL comments are replyable and **never a hidden one** (`canReply` false). IG has
  no reply total; FB's `comment_count` is the true total (never report fewer than shown). FB
  `summary.total_count` with `filter=toplevel` counts top-level only and can exceed the listable set —
  the empty state says so instead of "No comments yet".
- UI: `<img>` only ever gets an IMAGE url (the posts query never returns a video file as `thumbnailUrl`);
  the thread header never GUESSES the platform (neutral until known); a failed refresh / "load more" keeps
  the loaded thread (full-panel error only when nothing loaded); Graph timestamps (`+0000`) go through
  [graph-time.ts](apps/web/lib/graph-time.ts) (Safari); future times clamp to "just now". Inbox: 3 columns
  only from `xl`; below that the thread sits under the pickers and scrolls into view on selection.
- Limits: posts published through PostAutomation only (same population as Insights); first page of
  replies embedded (25); no real-time webhook.

### ❤️ Instagram likes (2026-09-23) — invariants, each measured or from Meta's reference

- **Like state is UNREADABLE.** IG Comment/Media expose only `like_count`; `/{ig-user-id}/likes` is
  POST/DELETE only. The parser keeps `likedByAccount: null`; the UI shows **Liked** only for likes made in
  this session (`likedHere`, survives refetch; the thread remounts per post). Never fake a state.
- **Idempotent writes hide prior state** ("has no effect" if already liked/not liked, still `success:true`).
  So the router RE-READS `like_count` after a like (`readLikeCount`, never throws → `likeCount: null`) and
  `applyModeration` ([comment-moderation-patch.ts](apps/web/lib/comment-moderation-patch.ts)) uses it:
  number → set; `null`/garbage → leave the count; `undefined` (Facebook never sends one) → the ORIGINAL
  Facebook ±1 arithmetic byte-for-byte (test-locked). Don't "unify" these.
- **🔴 `#100/33 "Authorization Error"` on the likes edge = missing permission** (probed live with a real
  media id). The comment node's object-gone check reads the same code as "deleted", so `igLikeError` tests
  `isInstagramLikeRefusedError` FIRST. Order is load-bearing.
- **Private accounts:** Meta can't like "Media and Comments from Private Accounts". If a like is refused
  while the channel's recorded grant already includes `instagram_manage_engagement`, the router replies with
  `COMMENT_LIKE_REFUSED_MESSAGE` ("private account") instead of "reconnect" — the reconnect loop of the
  morning incident, reached a new way. The grant is still re-read.
- **`canLike` is a SEPARATE capability.** The Reconnect badge (`canReply === false`), the lazy grant
  re-check and `missing` are unchanged, so a like-only gap never marks a working account broken; the UI shows
  a quiet grey line + disabled Like instead of the amber banner.
- **Burst limit:** Meta locks an IG account out for 1h above 50 like requests in 5s.
  `commentIgLikeBurstLimiter` = 10 per 10s per IG account across all orgs (checked in `moderate` like/unlike
  and `likePost`). Likes also share the per-account moderation budget, exactly like Facebook likes.
- `comment.likePost` likes the TARGET's own media id from our DB (no client-supplied Graph id); IG only.
  Meta's screencast requirements for this permission ask for a like on MEDIA and on a COMMENT — both exist.
- The act-as id is `t.account.igUserId` (DB); refused with "reconnect" if absent, never guessed.
- **Requesting an unapproved scope does not block external connects** — proven with prod data: external
  `karankumar1166dt` connected 2026-07-23 11:27 UTC, ~2h after `read_insights` (unapproved until 08-06) went
  into the request. Meta's FL4B doc line "all permissions … must be granted or none are" does not bite for
  `scope`-requested, not-yet-approved permissions (they are simply not shown/granted).
- Tests: [facebook-comments.test.ts](packages/social/src/__tests__/facebook-comments.test.ts),
  [facebook-comment-reply.test.ts](packages/social/src/__tests__/facebook-comment-reply.test.ts),
  [instagram-comments.test.ts](packages/social/src/__tests__/instagram-comments.test.ts),
  [instagram-comment-reply.test.ts](packages/social/src/__tests__/instagram-comment-reply.test.ts),
  [comment-router.test.ts](packages/api/src/__tests__/comment-router.test.ts),
  [comment-reply-rate-limit.test.ts](packages/api/src/__tests__/comment-reply-rate-limit.test.ts),
  [comment-page-budget.test.ts](packages/api/src/__tests__/comment-page-budget.test.ts),
  [comment-capabilities.test.ts](packages/social/src/__tests__/comment-capabilities.test.ts),
  [comment-moderation.test.ts](packages/social/src/__tests__/comment-moderation.test.ts),
  [instagram-comment-likes.test.ts](packages/social/src/__tests__/instagram-comment-likes.test.ts),
  [comment-moderation-patch.test.ts](apps/web/lib/comment-moderation-patch.test.ts),
  [comment-reply-outcome.test.ts](apps/web/lib/comment-reply-outcome.test.ts),
  [graph-time.test.ts](apps/web/lib/graph-time.test.ts).

## 💬 Instagram: new comments on our posts, first comment, @mention replies (2026-10-17) — read before touching instagram-mentions.ts or InstagramMention

Instagram's API only lets an account comment on media it OWNS, plus reply where another account
@mentioned ours. Full detail: runbook §29 ([docs/META-COMMENTS-APP-REVIEW-RUNBOOK-2026-09-23.md](docs/META-COMMENTS-APP-REVIEW-RUNBOOK-2026-09-23.md)).

- **`comment.create`** → `commentOnMedia` (`POST /{ig-media-id}/comments`) on the TARGET's own media id
  from our DB. All three IG writes go through ONE provider helper, `createIgComment`
  ([instagram.provider.ts](packages/social/src/providers/instagram.provider.ts)) — unknown outcome ⇒ a
  "may already be posted" message (the web classifier keys on that phrase). `replyToComment` now uses it too.
- **First comment**: `post.create` `firstComment` → `Post.metadata.instagramFirstComment` (stripped from the
  client passthrough). [first-comment.ts](apps/worker/src/lib/first-comment.ts) runs right after the target is
  marked PUBLISHED: Instagram only, never a story, once per target, **never throws** (a throw would re-publish
  the post), outcome on `PostTarget.metadata.firstComment` via atomic jsonb merge. Do not move it before the
  PUBLISHED write. **Extended 2026-11-03 — see the next bullet.**
- **First comments v2 (2026-11-03)**: up to **5** comments posted **in order**, on Instagram **and Facebook
  Pages** (as the Page, `FacebookProvider.commentOnPost` → `POST /{publishedId}/comments`; a bare video id works
  too), **optionally delayed 0–1440 min**. Marker `Post.metadata.firstComments = { comments, delayMinutes }`,
  written only via [first-comments-input.ts](packages/api/src/lib/first-comments-input.ts); read by
  `readFirstCommentsPlan` ([first-comments.ts](packages/social/src/utils/first-comments.ts)), which still
  honours the legacy `instagramFirstComment` (Instagram-only, immediate). The inbox "Comment on this post" box
  now works on Facebook too.
  - ✅ **LIVE in production since 2026-11-03** (PR #253, `3a288cd`; pre-deploy dump
    `/root/backups/predeploy-pr253-20261103T071859Z.dump`, copy in `~/Backups/PostAutomation/predeploy/`). The
    worker boots the `first-comment` queue worker.
  - ✅ **FACEBOOK VERIFIED LIVE 2026-11-14** on the Dashmani Media page (DASHMANI workspace): a text post
    (target `fctest20261114tgt2`, [post](https://www.facebook.com/180475845709106/posts/1170863761973385))
    published 06:16:39 UTC, the 1-minute delay held (`scheduled` → `posting` at 06:17:39), and both comments
    posted AS THE PAGE in order at 06:17:39 and 06:17:43. Read back from Graph `/{post}/comments` — they match
    the stored record (`posted 2/2`, both comment ids). The post was left up on purpose.
  - ✅ **INSTAGRAM VERIFIED LIVE 2026-11-14** on `digitalsukoonn` (DASHMANI workspace): an image post
    (target `fctest20261114tgt3`, [post](https://www.instagram.com/p/DftkHdMFKu1/), a plain 1080×1080 "Test
    post" card) published 06:29:29 UTC, the 1-minute delay held, and both comments posted as the account in
    order at 06:30:29 and 06:30:32. Read back from Graph `/{media}/comments` — they match the stored record
    (`posted 2/2`). Left up; the app cannot delete Instagram posts. `priyanshu123321123` was dead (`190/460`) in
    every workspace that day, so digitalsukoonn was the only usable IG account.
  - **How these live tests were run** (repeatable): insert a `Post` (`SCHEDULED`, `scheduledAt = now()` UTC,
    `metadata.firstComments`) + `PostTarget` (`SCHEDULED`) + `PostMedia` straight into prod Postgres; the 30s
    reconciliation cron publishes it through the normal worker path. For an image, render one with sharp in the
    worker container and `mc cp` it into `postautomation-media/{orgId}/…` in the MinIO container, then add a
    `Media` row with the public `https://postautomation.co.in/media/…` URL.
  - ⚠️ **A stored `insightsHealth: ok` does NOT prove a token works** — the first test targeted "Demo Test"
    (health `ok`) and failed at publish with `190/460` (session invalidated). Before a live test, probe the
    token read-only (`GET /me` with the decrypted Page token via a tsx script in `/app/packages/api`). On
    2026-11-14 Demo Test was dead in all three workspaces; Dashmani Media / Dashmani / Digital Sukoon in
    DASHMANI were valid with `pages_manage_engagement`.
  - 🔴 **Once per target is an ATOMIC SQL CLAIM**, not a read-then-write: immediate = *no record → `posting`*;
    delayed = publish worker writes *no record → `scheduled` (+`dueAt`)* and queues `first-comment`
    (`fcomment:{targetId}:v1`, **attempts: 1**), whose job claims *`scheduled` → `posting`*. Only the claim
    winner posts — verified against real Postgres with two concurrent runs. Never replace it with a check of
    the record followed by a separate write.
  - The first comment that doesn't post **stops the run**; the rest are `skipped` (an unknown outcome may be
    live; posting the next ones would scramble the order). Multi-comment records add `posted/total/items`;
    a single comment keeps the exact 2026-10-17 shape.
  - `runFirstCommentSweep` (cron, 10 min): an overdue `scheduled` record (> 5 min) is re-queued under a
    BUCKETED id `fcomment:{id}:r{bucket}` (a failed job's id would otherwise dedupe the re-queue forever);
    > 48 h overdue ⇒ abandoned as `failed`; a `posting` record > 30 min old ⇒ **`unconfirmed`, never re-posted**.
  - The delayed job re-reads the channel DIRECTLY (decrypts the token) and abandons with a clear reason if the
    target is no longer PUBLISHED or the channel was paused/disconnected.
  - 🔴 **Never rewrite the whole `PostTarget.metadata` column after publish.** `firstComment` is now written
    up to 24 h later, so a worker that read the row earlier and writes `{ ...old, x }` back restores a stale
    `scheduled` record — and the sweep posts the comments AGAIN (review catch: the FB `resolvedPostId`
    writers in analytics-sync and external-post-sync; both now use the atomic `||` merge, source-locked).
  - A client still sending only the old `firstComment` input keeps the Instagram-only legacy marker (that
    user was told Facebook doesn't get it).
  - Facebook needs `pages_manage_engagement` (890 of 1,163 FB channels with a recorded grant held it on
    2026-11-03); Instagram needs `instagram_manage_comments` (371 of 372). Without it the record says why.
- **Mentions**: discovered ONLY via the IG `mentions` webhook (no list endpoint; Meta stores nothing).
  [instagram-mention-store.ts](packages/api/src/lib/instagram-mention-store.ts) writes `InstagramMention` rows
  (one per channel, `@@unique([channelId, dedupKey])` on a NEW table) BEFORE any Graph call, scoped to the
  signing Meta app; details via `mentioned_comment`/`mentioned_media` with a minimal-field fallback. Ids reach a
  field EXPANSION, so the provider re-checks them with `GRAPH_OBJECT_ID_RE`. Reply = `POST /{ig-user-id}/mentions`;
  a second reply requires `again: true`.
- **Page subscription is automatic on connect** (runbook §30): [page-subscriptions.ts](packages/api/src/lib/page-subscriptions.ts)
  → `ensurePageSubscribed` ([meta-page-subscription.ts](packages/social/src/utils/meta-page-subscription.ts)), fired
  and forgotten from the OAuth callback for FB Pages and IG accounts' linked Pages. GET first — an existing
  subscription is never touched (a POST REPLACES its fields); otherwise POST `subscribed_fields=name` (quiet field).
  Skipped when the recorded grant lacks `pages_manage_metadata`; outcome on `Channel.metadata.pageSubscription`.
  `getAllInstagramAccounts` now also returns `pageId`/`pageAccessToken` (memory only — never stored).
- **Existing channels: daily backfill** (runbook §31) — `scheduleMetaPageSubscriptionBackfill` →
  [page-subscription-backfill.ts](apps/worker/src/lib/page-subscription-backfill.ts). FB = stored Page token; IG =
  one `listLinkedPages` (`me/accounts`) per user token to find the linked Page. One call per (app, Page), freshest
  first, 60 Pages + 20 listings per run; skips dead tokens and grants without `pages_manage_metadata` with NO call;
  failures cool down 7d, successes re-checked (GET only) every 30d.
- ⚠️ **Mentions do not arrive yet**: `pages_manage_metadata` IS requested (FB + IG, since the Messages inbox) but
  needs App Review, as does `instagram_manage_comments`; the `mentions` field must be ticked in the App Dashboard;
  and existing accounts need one reconnect after approval. The UI's empty state says so.

## 👂 Social listening sync — efficiency pass (2026-10-04) — read before touching listening-sync, sentiment-analysis or `Mention`

Owner: "finetune social listening tools … make it more efficient". Every change below was found by
reading the worker, not by guessing; the shape of a run is in the header of
[listening-sync.worker.ts](apps/worker/src/workers/listening-sync.worker.ts) and all decisions are
pure in [listening-sync-plan.ts](apps/worker/src/lib/listening-sync-plan.ts).

- **`Mention.dedupKey` + `@@index([listeningQueryId, dedupKey])`** carries the identity.
  Key precedence: platform post id → normalised permalink (fragment + `utm_*`/`fbclid`/`gclid`/
  `igshid`/`ref` stripped) → sha1 of the normalised text; anything over 200 chars is hashed. The
  worker now does ONE `findMany` over the candidate keys/urls, one in-memory `planMentionBatch`, and
  ONE `createManyAndReturn` per 500 rows — it used to run a `findFirst` per fetched mention and
  skipped the check entirely for a url-less mention. **LinkedIn posts had no URL and were
  re-inserted every 30 minutes** (the long-standing lead in the 2026-07-27 audit); they now carry the
  `urn:li:…` id and a real `linkedin.com/feed/update/<urn>/` permalink. NULL on pre-existing rows (the
  legacy `sourceUrl` check still covers those); no backfill, applied by `prisma db push`.
  - **🔴 It is a plain index, NOT `@@unique` — deploy #284 failed on exactly that.** `prisma db push`
    refuses to ADD a unique constraint to a populated table without `--accept-data-loss` ("if there
    are existing duplicate values, this will fail" — it cannot see that every existing row is NULL),
    and that flag would also wave through any unrelated destructive diff (quirk #2's stale-schema
    table drops). Concurrent sweeps of one query are kept apart by the bucketed job ids plus an
    in-process `inFlightQueries` set in the worker (a second job for a query already syncing is
    skipped with `reason: "already_running"`; prod runs ONE worker). `skipDuplicates: true` stays on
    the insert so that, once the index is made unique by hand, it does its job with no code change:
    `CREATE UNIQUE INDEX CONCURRENTLY "Mention_listeningQueryId_dedupKey_key" ON "Mention"
    ("listeningQueryId", "dedupKey");` — under Prisma's own name, so flipping the schema to
    `@@unique` afterwards is a no-op diff. ⚠️ The migrate step runs BEFORE `up`, so a failed push
    leaves prod on the previous images with the DB untouched — that is what happened; nothing was
    half-applied.
- **Requests per run collapsed.** Twitter, Reddit and Google News take ONE request per keyword
  CHUNK (`a OR "b c"`, ≤5 keywords / ≤400 chars via `chunkKeywords`; result caps scale with the chunk);
  TikTok's `IN` takes every keyword in one query; LinkedIn reads each Page ONCE and matches keywords
  locally; Reddit/TikTok app tokens are **cached** for their lifetime (they were minted per keyword
  per query per run). `query.language` now reaches Twitter's `lang:` and News' `hl=` (both were
  hardcoded `en`).
- **🔴 Instagram hashtag search runs on ONE account, not every channel.** A hashtag's `recent_media`
  is global, so sweeping it on each of an org's IG channels (110 on this org ⇒ 220 Graph calls per
  keyword per run) only burned the Meta app quota the publish worker shares — and Meta caps hashtag
  lookups at 30 per account per week. `IG_PROBE_CHANNELS` (3, freshest token first) is the fallback
  depth when a token is refused; a hashtag that does not exist stops after the first account.
- **Sentiment is scored `SENTIMENT_BATCH_SIZE` (20) mentions per model call**, enqueued with ONE
  `addBulk`. `scoreMentionsBatch` keeps the single path's contract: a verdict the model returned is
  written as-is, a skipped mention / unparseable reply / all-providers-failed persists NEUTRAL/0 (the
  all-failed case logs the same greppable `[Sentiment] scoring unavailable` line). Items are matched by
  the model's `i` field, position as fallback; prompt lines are JSON string literals so a quote or
  newline inside a tweet cannot break the numbering. Legacy `{mentionId, content}` jobs still drain.
- **Alerts have a 24h cooldown per type** (`alertOnCooldown`; a sustained surge used to raise 48
  identical alerts a day), and the negative-spike ratio counts **scored** mentions only — the rows the
  same run just inserted are NEUTRAL placeholders until their sentiment job lands and were diluting
  every ratio. Both still require `hasSurgeBaseline`.
- **Deterministic job ids** ([listening-jobs.ts](packages/queue/src/listening-jobs.ts), 3 colon
  segments): cron `listening:{id}:cron-{30min bucket}` (the old `-${Date.now()}` suffix defeated BullMQ
  dedupe, so a worker that was down two hours woke to four stacked sweeps per query), manual
  `…:manual-{minute}`, create `…:create`. Cron enqueues with one `addBulk`. Chat's
  `create_listening_query` now kicks the same first sync the UI does (it told the user to wait for
  the next cycle).
- `listening.sentimentOverview` is 2 statements (groupBy + aggregate) instead of 7; the page polls
  every 60s instead of 15s (mentions arrive every 30 min; Sync Now invalidates directly).
  `volumeOverTime` deliberately keeps its `findMany` shape — the IDOR lock in
  `listening-campaign-idor.test.ts` asserts it.
- **Facebook = the connected Pages' `/tagged` edge, NOT a keyword search (2026-10-04, owner: "no
  data from facebook").** Graph post search needs Public Content Access, which Meta no longer grants
  to anyone, so the old search fetcher was dead and was removed. `GET /{page}/tagged` ("all public
  posts in which the page has been tagged") needs only `pages_read_user_content` + `pages_show_list`
  — approved for the live app since 2026-08-06, so no App Review, no reconnect. `fetchFacebookTagged`:
  a post counts when a keyword matches its text OR the Page's own name; ONE call per Page per run,
  Pages deduped by `platformId` (`uniqueByPlatformId`), and only `FB_LISTENING_PAGES_PER_RUN` (20)
  Pages per run in a stateless rotating window (`rotateWindow`, bucketed on the 30-min cron) because
  these calls count against the Meta app quota the publish worker shares and this org has hundreds of
  Pages. `from` is only returned for the requester's own posts (Meta's rule), so a stranger's post has
  no author. Two-rung field ladder (`#100 nonexisting field` ⇒ minimal fields) — Graph validates
  field names only on a non-empty edge. The UI lists it as "Facebook (posts tagging your Pages)".
- **Google News logs every non-feed outcome** (HTTP status; a 200 with 0 `<item>`s prints the first
  160 chars of the body — Google's consent/interstitial page is HTML with a 200). Before 2026-10-04 a
  non-200 was a silent `continue`, so "no news data" was undiagnosable from the log. Google answers a
  bare `hl=` with a 302 to the full locale URL; fetch follows it (verified: 100 items for an OR query).
  To see what prod gets: `docker logs postautomation-worker-1 --since 6h 2>&1 | grep ListeningSync`.
  Per-run accounting is one log line: `[ListeningSync] query=… requests=N raw=N new=N
  skipped(excluded/dup/stored) alerts=N …ms [twitter=12/830ms news=… facebook=… ]`.
- Tests: [listening-sync-plan.test.ts](apps/worker/src/lib/listening-sync-plan.test.ts) (27),
  [listening-fetchers.test.ts](apps/worker/src/workers/__tests__/listening-fetchers.test.ts) (6, stubbed fetch),
  [sentiment-batch.test.ts](apps/worker/src/workers/__tests__/sentiment-batch.test.ts) (10),
  [listening-jobs.test.ts](packages/queue/src/__tests__/listening-jobs.test.ts) (4); the pre-existing
  single-mention sentiment suite is unchanged and green.

## 📝 WordPress ARTICLE mode in Compose (2026-10-04) — read before touching the WordPress provider, Compose modes or `metadata.wordpressArticle`

Owner: "build the article mode for wordpress". Compose has a third tab, **Post | Story | Article**.
Article mode publishes ONE blog post — title, **Markdown body** (`Post.content`), excerpt, WordPress
status (publish / draft / pending), existing categories & tags per site, new tag names, every image
(first = featured, rest appended as figures) — to one or more **self-hosted WordPress** channels.
Before this the provider posted the social caption with its first line as the title.

- **Marker = `Post.metadata.wordpressArticle`** `{ title, excerpt?, status, newTags, taxonomyBySite }`,
  written ONLY by `post.create`'s `article` input ([wordpress-article.ts](packages/api/src/lib/wordpress-article.ts));
  the client passthrough strips the key, exactly like `instagramStory`. Its PRESENCE is what makes
  the publish an article: [wordpress.provider.ts](packages/social/src/providers/wordpress.provider.ts)
  `readWordPressArticle` → `publishSelfHostedArticle`; absent ⇒ the legacy caption path **byte-for-byte**
  (the exact body is locked in `wordpress-user-host.test.ts`). The worker needed ZERO changes — it
  already spreads post metadata into the provider payload.
- **🔴 Term ids are PER SITE.** A category id from one install means nothing on another, so the
  client sends `taxonomyByChannelId` (the only handle it has) and the server re-keys it by the
  channel's `metadata.siteUrl` (`buildStoredArticle`) — only for channels this post targets. The
  provider looks its own site up and never sends another site's ids. Tag NAMES (`newTags`) are
  created or reused on EVERY target site (`POST /wp/v2/tags`; 400 `term_exists` ⇒ reuse
  `data.term_id`); a tag that cannot be resolved is dropped, never fails the publish. Media and tags
  are written BEFORE the post, so those failures are pre-create and plainly retryable.
- **Markdown → HTML is [markdown-lite.ts](packages/social/src/utils/markdown-lite.ts)**, a small
  safe subset: the input is escaped as TEXT first (no raw HTML ever reaches the site — the worker
  posts with an editor credential), links/images allow http(s)/mailto only, refused images are
  protected from the link pass. ⚠️ **An IDENTICAL replica lives at
  [apps/web/lib/markdown-lite.ts](apps/web/lib/markdown-lite.ts)** so the Compose preview renders the
  SAME HTML the site receives; [markdown-lite-parity.test.ts](packages/api/src/__tests__/markdown-lite-parity.test.ts)
  demands byte identity — edit both or it fails. The preview's `dangerouslySetInnerHTML` is safe
  ONLY because of that converter.
- **Server rules** (`validateArticlePost`): WordPress-only channels (named on refusal), a title
  always (≤200), a body to publish (a DRAFT may be body-less). `post.update` refuses adding a
  non-WordPress channel to an article; the post page's "Add channel" offers WordPress only. An
  article never gets caption fan-out, per-channel captions or a per-channel format; story and
  article are mutually exclusive.
- **`channel.wordpressTaxonomies({channelId})`** lists a site's categories/tags for the picker:
  DIRECT `channel.findUnique` (the decrypting shape), org re-checked, `userHostFetch` only (a server
  the user named), fixed-text errors, rate-limited 30/min. Cached 5 min client-side.
- **Compose** ([ComposeTab.tsx](apps/web/components/content-agent/ComposeTab.tsx)): `isArticleMode`
  is the one derived flag; `articleBlock` is the ONE predicate feeding submit, both buttons and the
  visible banner; the channel list is WordPress-only (platform filter ignored, pills hidden, pruned
  on mode switch with a toast AND whenever the channel list resolves); hidden: Create with AI,
  carousel generator, video upload, captions card. Draft persistence keys on a STRING signature
  (OOM dep rule) and the restore re-validates (`sanitizeRestoredArticle`). Article fields reset with
  the mode after a successful create. Per-site pickers: [ArticleTaxonomyPicker.tsx](apps/web/components/content-agent/ArticleTaxonomyPicker.tsx);
  preview: [wordpress-article-preview.tsx](apps/web/components/previews/wordpress-article-preview.tsx).
- **Browser-verified in Chromium** (stubbed tRPC): switching with an Instagram channel selected
  prunes it with a toast; the list shows the two WordPress sites only; the preview renders
  h1/strong/link/list/quote from the Markdown; two per-site pickers load; the create payload carried
  `article` with `taxonomyByChannelId: { w1: { categoryIds: [7], tagIds: [11] } }` and nothing for
  the untouched site; the draft task persisted the article block.
- **Still a gap:** no live publish to a real WordPress site has been confirmed yet (prod had zero
  WordPress channels when the self-hosted path was fixed on 2026-10-01). Treat the first real
  article as a smoke test. WordPress.com OAuth remains dormant (token-only platform, no client id).
- Tests: [markdown-lite.test.ts](packages/social/src/__tests__/markdown-lite.test.ts),
  [wordpress-article.test.ts](packages/social/src/__tests__/wordpress-article.test.ts) (provider),
  [wordpress-article.test.ts](packages/api/src/__tests__/wordpress-article.test.ts) (api + router contract),
  [wordpress-article.test.ts](apps/web/lib/wordpress-article.test.ts), [article-ui-contract.test.ts](apps/web/lib/article-ui-contract.test.ts).

## 🛡️ Servers a USER names — userHostFetch only (2026-10-01) — read before contacting any user-supplied host

A Mastodon instance, a self-hosted WordPress site, a Discord webhook, an outbound-webhook endpoint
and an RSS feed are all URLs a user typed in. **Contact them only through `userHostFetch`**
([user-host-fetch.ts](packages/social/src/utils/user-host-fetch.ts)) — never plain `fetch()`.
Plain fetch resolved the name AGAIN after the connect-time check (DNS rebinding to 10.x / 172.18.x
Docker services / 169.254.169.254), followed redirects into the network, had no deadline, and the
providers put the response body into user-visible errors.

- **What it does:** `node:http(s)` with OUR `lookup` — resolve once, refuse if ANY answer is
  non-public, connect only to the checked addresses (SNI/cert stay on the hostname). IP literals are
  checked up front (`net.connect` never calls `lookup` for them). `agent: false` (a pooled socket
  that skipped the lookup is never reused). No redirects (3xx = error). Deadline + size cap
  (`truncateAtCap` opt-in for status-only callers). URLs with `user:pass@` are refused.
- **Every error is a `UserHostError` with FIXED text** — no hostname, address or body, because
  `classifyError()` substring-matches (`token-invalid.example` reads as "token expired",
  `fd00::401` as a 401) — and carries **`requestSent`**, which is what lets a publish tell
  "nothing was sent" from "the post may exist".
- **Publish outcomes** ([user-host-publish.ts](packages/social/src/utils/user-host-publish.ts),
  shared by Mastodon, self-hosted WordPress and Discord webhooks): a create that reached the server
  and then failed (or 5xx, or a 2xx with no readable id) → `AmbiguousPublishError` ("Needs check");
  never sent → plain retryable error; media failures are never ambiguous (no post exists yet);
  401/403/redirect/private address/other 4xx → **`PublishRefusedError`, whose `name` is
  deliberately `"UnrecoverableError"`** so routePublishError and BullMQ treat it as final with no
  worker change — do not rename it. Retryable texts never say "will retry" (the same text is stored
  on the final attempt). Locked against the REAL classifier by
  [user-host-publish-classification.test.ts](apps/worker/src/__tests__/user-host-publish-classification.test.ts).
- **The publish worker now passes `Channel.metadata` in tokens for MASTODON / WORDPRESS / DISCORD
  only** ([publish-tokens.ts](apps/worker/src/lib/publish-tokens.ts)). Before, none got it: Mastodon
  posted to mastodon.social **with another instance's token**, self-hosted WordPress always took the
  WordPress.com path, Discord webhooks the bot path — all three always failed. Every other platform
  gets byte-identical `{ accessToken, refreshToken }` (test-locked). Both token sites (main + the
  token_expired re-publish) use `buildPublishTokens`. Mastodon also gets an `Idempotency-Key`
  (`pa-{targetId}-{sha256(content+media)}`) — it narrows the duplicate window but does NOT replace
  parking, because Mastodon records the key only AFTER creating the post.
- **The address classifier lives in TWO places**: canonical
  [public-address.ts](packages/social/src/utils/public-address.ts) and a replica in
  [packages/ai/src/utils/private-address.ts](packages/ai/src/utils/private-address.ts) (ai has no
  workspace deps). [private-address-parity.test.ts](packages/api/src/__tests__/private-address-parity.test.ts)
  compares them on every IPv4/IPv6 range boundary plus seeded samples — never edit one alone.
- **The `ai` string guards** (`isPublicPageUrl` / `isPublicImageUrl`) now judge IP literals with the
  full rules (they used to ACCEPT `[::ffff:a9fe:a9fe]` = the metadata address, NAT64, 6to4, CGNAT)
  and reject single-label names (`minio`, `web`, `redis`) and `.internal/.local/.localhost`.
  `isAllowedImageUrl` keeps accepting the configured `S3_ENDPOINT` (`minio` in prod). They are still
  STRING checks: use `hostResolvesPublic` / `fetchPublicUrl` (ai) or `userHostFetch` (social) to
  actually fetch.
- **Repurpose URL extraction**: platform detection is EXACT host matching (substring matching sent
  `instagram.com.attacker.tld` down the Instagram path), and every request to the user's URL uses
  `fetchPublicUrl` (redirects followed by hand, each hop checked by string AND DNS). Fixed third-party
  helpers (oEmbed, r.jina.ai, fxtwitter, ddinstagram) keep plain fetch.
- **Connect-time** (channel-token-validators): Mastodon `platformId` is `"<instance>#<accountId>"`
  (account ids are only unique per instance; the instance is normalised to lower-case https first);
  WordPress `siteUrl` is stored normalised (no userinfo/query/hash). Zero rows of either existed when
  this shipped. `connectWithToken`'s update branch now clears `disconnectedAt`. `post.create` strips
  `blog_id/siteUrl/instance/service/webhookUrl/kind` from client metadata.
- **Known residual (follow-up):** the `ai` fetchers (repurpose extractor, `safeFetchPublicImage`,
  image proxy, NewsGrid background, `extractDominantColor`) check DNS but then `fetch()` resolves
  again, so a fast-flipping DNS answer is not closed there — `ai` cannot import the pinned client.

Tests: [user-host-fetch.test.ts](packages/social/src/__tests__/user-host-fetch.test.ts),
[user-host-publish.test.ts](packages/social/src/__tests__/user-host-publish.test.ts),
[mastodon-user-host.test.ts](packages/social/src/__tests__/mastodon-user-host.test.ts),
[wordpress-user-host.test.ts](packages/social/src/__tests__/wordpress-user-host.test.ts),
[discord-webhook.test.ts](packages/social/src/__tests__/discord-webhook.test.ts),
[publish-tokens.test.ts](apps/worker/src/lib/publish-tokens.test.ts),
[webhook-delivery-ssrf.test.ts](apps/worker/src/__tests__/webhook-delivery-ssrf.test.ts),
[channel-token-validators-ssrf.test.ts](packages/api/src/__tests__/channel-token-validators-ssrf.test.ts),
[webhook-create-ssrf.test.ts](packages/api/src/__tests__/webhook-create-ssrf.test.ts),
[rss-feed-ssrf.test.ts](packages/api/src/__tests__/rss-feed-ssrf.test.ts),
[public-url-guard.test.ts](packages/ai/src/__tests__/public-url-guard.test.ts),
[url-extractor-redirect-ssrf.test.ts](packages/ai/src/__tests__/url-extractor-redirect-ssrf.test.ts).

## ⚠️ NEVER commit a macOS `" 2"` duplicate file — and there is exactly ONE CLAUDE.md

Finder appends `" 2"` when resolving a filename collision (duplicate-on-copy, or a sync client reconciling two versions). These are **never** intentional source files, and three have already reached this repo:

| File | What it was | Fate |
|---|---|---|
| `packages/social/src/providers/youtube 2.provider.ts` | a **pre-streaming** snapshot missing `fetchByteRange`/`headRemoteMedia`/`YT_STREAM_THRESHOLD_BYTES` — 305 diff lines behind | deleted 2026-08-08 |
| `packages/super-text/tsconfig 2.json` | unreferenced | deleted 2026-08-08 |
| `CLAUDE 2.md` | a stale 19-June snapshot, 351 lines vs 943 | deleted 2026-08-11 |

**Why it matters beyond tidiness:** an unreferenced duplicate still **compiles into the image** and sits one careless auto-import away from silently reverting the fix it predates. The YouTube one would have reintroduced multi-GB upload OOM.

**Rules:**
- **There must only ever be ONE `CLAUDE.md`.** If a second appears, diff it against the real one (`comm -23` on the headings confirms superset), back it up outside the repo, and delete it. Never merge a stale snapshot back in.
- Before any broad `git add`, run `find . -name "* 2.*" -not -path "./node_modules/*" -not -path "./.git/*"` — it must return nothing.
- A broad `git add -A` is how all three got committed. Prefer staging explicit paths.

## Conventions

- TypeScript strict, shared base config in [tsconfig.base.json](tsconfig.base.json)
- Workspace package names: `@postautomation/<name>`
- Cross-workspace imports use the package name, not relative paths

## 💳 7-day trial + premium platforms (2026-12-03, branch `feat/trial-and-platform-gating-2026-12-03`)

**Owner decision:** Facebook, Instagram and Threads are free. Every other platform (X, YouTube,
LinkedIn, TikTok, Snapchat, Pinterest, Reddit, Telegram, …) needs **any paid plan** (STARTER and up)
or an active **7-day trial**. Only this gate turns on: post/AI/channel limits stay off
(`BILLING_DISABLED=true` is untouched). Super admins are exempt.

- **Switch:** `PLATFORM_GATE_ENABLED=true`, fail-CLOSED (`=== "true"`), plumbed for **web AND worker**.
  Off ⇒ every helper returns before touching the database. The rule is ONE pure module,
  [platform-access.ts](packages/db/src/platform-access.ts).
- ⚠️ **Import it from `@postautomation/db/src/platform-access`, not the package root.** Many tests
  `vi.mock("@postautomation/db", () => ({ prisma }))`; a root import turns every helper into a
  missing-export throw (94 failures when first tried).
- **`Organization.trialEndsAt DateTime?`**: stamped `now + 7d` by `ensurePersonalOrg` and
  `user.createOrganization`. NULL on a Free org = no trial (locked once the gate is on).
- **Enforced at:** `channel.getOAuthUrl`/`connectWithToken`, `post.create`/`update`/`publishNow`,
  every chat action that writes channel targets (`assertChannelPlatformsAllowed` after
  `assertChannelsOwned`), and a **worker backstop** in post-publish (covers autopilot/bulk/scheduled
  posts made before the trial ended): FAILED + `UnrecoverableError`, never retried.
- **UI:** Channels shows a "Premium" badge and sends a locked connect to Billing; Compose blocks
  publishing to locked channels (rides the YouTube blocker); Billing shows trial days left.
- **Billing is now open to workspace OWNERs** (was app-admin only): new signups are app role USER,
  so without this a trial-ended owner could not upgrade. `createCheckout`/`createPortalSession` are
  `orgProcedure` + their existing OWNER check.
- **Existing workspaces:** run [scripts/grant-platform-trials.sql](scripts/grant-platform-trials.sql)
  once when enabling (8 Free workspaces with non-Meta channels on 2026-12-03). Channels and history
  are never removed; only new connects and publishes stop.
- ⚠️ Stripe on prod has only `STRIPE_STARTER_PRICE_ID` — Starter is the only purchasable plan.

## 📌 Pinterest: board per post (2026-12-17)

- Every Pin needs a board. Connect stores a default (`Channel.metadata.boardId`, PR #285); Compose's
  picker ([PinterestBoardPicker.tsx](apps/web/components/content-agent/PinterestBoardPicker.tsx)) overrides it
  per post in `Post.metadata.pinterestByChannel`, written ONLY by post.create's `pinterest` input. In the
  worker the override is spread AFTER `channelMetadata`, or the default would always win.
- 🔴 **Personal accounts connect but cannot post.** Live-probed: `user_account` 200 (`account_type: PINNER`),
  `/boards` and `/pins` 403 **code 6410 "does not have access to read pinner data"**. Pinterest applies this to
  apps registered on/after 2026-09-14. It is not a scope or token fault; the remedy is a Pinterest BUSINESS
  account (inferred from the docs' "non-business users", not yet verified live).
- Trial access: Pins are created but **visible only to their creator** until Pinterest grants Standard access.
- Exactly one image. Video Pins need Pinterest's separate media upload and are refused up front.

## 📌 Pinterest test mode is shown as a test (2026-12-23)

Until Pinterest grants Standard access the app posts to its SANDBOX (`PINTEREST_API_ENV` unset), where a Pin is visible only to its creator.
- A sandbox Pin stores **no `publishedUrl`** and `PostTarget.metadata.pinterestSandbox: true` → "Test only, not public" on the post page; Compose's board card shows a test-mode note (`pinterest.boards` returns `sandbox`). Do not put the pinterest.com link back for sandbox Pins.
- Analytics are read from **`all.summary_metrics`** (Pinterest's OpenAPI spec). They used to be read from `all.IMPRESSION`, which does not exist, so every Pin stored 0. No totals ⇒ `null` (not captured). The endpoint is not offered in the sandbox, so it is not called there. The window is 89 days (API limit 90). Not yet verified against a live production Pin.
- `pickBoard` creates a board ONLY when Pinterest answered that the account has none, never when the list could not be read.
- After approval: set `PINTEREST_API_ENV=production` (web AND worker), redeploy, reconnect every Pinterest channel.

## 💾 Nightly database backup (2026-12-23)

The `backup` compose service sat behind a profile nobody started, so production had **no automatic backup**. It now has no profile and `deploy.sh` (`ensure_backup`) recreates it on every deploy (the script is a bind-mounted file; a running container keeps the pre-pull copy).
- 21:30 UTC (03:00 IST) nightly, plus at container start when the newest is over 20 h old. Kept 14 days (`BACKUP_RETENTION_DAYS`) in the `db_backups` volume.
- [docker/backup.sh](docker/backup.sh): dump to `*.partial`, checked with `pg_restore --list`, then renamed, so any `.dump` is complete. Old ones are deleted only after a good run. Refuses under 5 GB free. ⚠️ Do not pipe pg_dump into gzip again: it hid failures.
- Unhealthy in `docker ps` = newest backup over 26 h old. Nothing pages anyone about it. Look: `docker logs postautomation-backup-1`; run now: `docker exec postautomation-backup-1 sh /usr/local/bin/backup.sh`.
- **⚠️ Same disk as the database.** This covers bad deploys and deleted data, NOT losing the server. Media (MinIO) is not backed up at all.
