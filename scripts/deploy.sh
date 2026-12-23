#!/bin/bash
# ══════════════════════════════════════════════════════════════════
# PostAutomation — Deployment Script
# Usage:
#   ./scripts/deploy.sh setup     # First-time SSL + deploy
#   ./scripts/deploy.sh deploy    # Normal deployment (build & restart)
#   ./scripts/deploy.sh update    # Pull latest code and redeploy
#   ./scripts/deploy.sh logs      # View logs
#   ./scripts/deploy.sh status    # Check service health
#   ./scripts/deploy.sh migrate   # Run database migrations
#   ./scripts/deploy.sh backup    # Run manual database backup
#   ./scripts/deploy.sh ssl-renew # Force SSL certificate renewal
#   ./scripts/deploy.sh rollback  # Rollback to previous deployment
#   ./scripts/deploy.sh rollback <hash>  # Rollback to specific commit
#   ./scripts/deploy.sh versions  # List all deployment versions
# ══════════════════════════════════════════════════════════════════
set -euo pipefail

DOMAIN="postautomation.co.in"
EMAIL="admin@postautomation.co.in"
COMPOSE_FILE="docker-compose.prod.yml"
ENV_FILE=".env.production"
# Seconds a replaced worker gets to finish in-flight publishes (2026-09-16).
# MUST match `stop_grace_period: 5m` on the worker in docker-compose.prod.yml.
# Passed EXPLICITLY on every worker recreate because, on recreate, Compose stops
# the OLD container with the stop timeout it was CREATED with — not the new
# file's stop_grace_period (verified locally: a container created without a
# grace was SIGKILLed even though the new file said 60s; `--timeout 60` let it
# drain). So a worker created WITHOUT the grace — e.g. by a rollback to an
# older commit — would otherwise be killed at Docker's 10s default on the next
# deploy, exactly like the 2026-09-15 incident.
# ⚠️ `update` runs the copy of this script that was on disk BEFORE its own
# `git pull` (git replaces the file; bash keeps reading the old one), so this
# flag first applies on the deploy AFTER the one that ships it.
WORKER_STOP_TIMEOUT=300
# How long the health check keeps retrying before calling the site down
# (2026-10-06). Right after a deploy the new web container needs a few seconds
# before it answers: run 293 was marked failed by ONE check made 30 s after the
# restart, while the site answered normally moments later.
HEALTH_WAIT_SECONDS="${HEALTH_WAIT_SECONDS:-90}"
# How long a freshly started worker gets to prove it is publishing (2026-11-12):
# running, never restarted, and its scheduled-post scan has written the
# publishing heartbeat SINCE it started. See verify_worker below.
WORKER_VERIFY_SECONDS="${WORKER_VERIFY_SECONDS:-180}"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

log() { echo -e "${BLUE}[deploy]${NC} $1"; }
success() { echo -e "${GREEN}[✓]${NC} $1"; }
warn() { echo -e "${YELLOW}[!]${NC} $1"; }
error() { echo -e "${RED}[✗]${NC} $1"; exit 1; }

# ── Check prerequisites ──────────────────────────────────────────
check_prereqs() {
  command -v docker >/dev/null 2>&1 || error "Docker not installed"
  docker compose version >/dev/null 2>&1 || error "Docker Compose not installed"
  [ -f "$COMPOSE_FILE" ] || error "${COMPOSE_FILE} not found. Run from project root."
  [ -f "$ENV_FILE" ] || error "${ENV_FILE} not found. Copy from .env.production.example"
}

# ── First-time setup (SSL + initial deploy) ──────────────────────
cmd_setup() {
  log "Starting first-time setup for ${DOMAIN}..."
  check_prereqs

  # Step 1: Use initial nginx config (no SSL)
  log "Step 1: Starting services with HTTP-only nginx..."
  cp docker/nginx/nginx-initial.conf docker/nginx/nginx.conf.bak
  cp docker/nginx/nginx-initial.conf docker/nginx/nginx-active.conf

  # Temporarily use the initial config
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" build web worker migrate

  # Start with initial config (modify nginx volume temporarily)
  NGINX_CONF="./docker/nginx/nginx-initial.conf"
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d postgres redis minio
  log "Waiting for databases to be healthy..."
  sleep 10

  # Run migrations
  log "Step 2: Running database migrations..."
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" --profile migration run --rm migrate
  success "Migrations complete"

  # Start web with initial nginx
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d web worker

  # Start nginx with initial config
  docker run -d --name nginx-init \
    --network postautomation_internal \
    -p 80:80 \
    -v "$(pwd)/docker/nginx/nginx-initial.conf:/etc/nginx/nginx.conf:ro" \
    -v postautomation_certbot_www:/var/www/certbot \
    nginx:1.27-alpine

  sleep 5

  # Step 2: Get SSL certificate
  log "Step 3: Obtaining SSL certificate from Let's Encrypt..."
  docker run --rm \
    -v postautomation_certbot_www:/var/www/certbot \
    -v postautomation_certbot_certs:/etc/letsencrypt \
    certbot/certbot certonly \
    --webroot \
    --webroot-path=/var/www/certbot \
    --email "${EMAIL}" \
    --agree-tos \
    --no-eff-email \
    -d "${DOMAIN}" \
    -d "www.${DOMAIN}"

  success "SSL certificate obtained"

  # Step 3: Stop temporary nginx and start full stack
  log "Step 4: Switching to full HTTPS nginx config..."
  docker stop nginx-init && docker rm nginx-init

  # Restore the production nginx.conf
  cp docker/nginx/nginx.conf.bak docker/nginx/nginx.conf 2>/dev/null || true

  # Start everything
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d
  success "All services started with HTTPS!"

  echo ""
  success "═══════════════════════════════════════════════════"
  success "  Deployment complete!"
  success "  Visit: https://${DOMAIN}"
  success "═══════════════════════════════════════════════════"
}

# ── Generate version info ────────────────────────────────────────
get_version_info() {
  COMMIT_HASH=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")
  COMMIT_MSG=$(git log -1 --format=%s 2>/dev/null || echo "manual deploy")
  BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "main")
  COMMIT_DATE=$(git log -1 --format=%cI 2>/dev/null || echo "")
  COMMIT_COUNT=$(git rev-list --count HEAD 2>/dev/null || echo "0")
  APP_VERSION="1.0.${COMMIT_COUNT}"
  # BUG-14: export so `docker compose build` interpolates them into the web
  # service's build args (docker-compose.prod.yml → Dockerfile.web → Next).
  # Without this the Alpine build image (no `git`) produced commit "unknown"
  # and version "1.0.0-dev" on the Versions page.
  export COMMIT_HASH COMMIT_MSG BRANCH COMMIT_DATE APP_VERSION
  # Changelog: commits since last deploy tag
  LAST_TAG=$(git describe --tags --abbrev=0 2>/dev/null || echo "")
  if [ -n "$LAST_TAG" ]; then
    CHANGELOG=$(git log "${LAST_TAG}..HEAD" --oneline 2>/dev/null || echo "")
  else
    CHANGELOG=$(git log --oneline -10 2>/dev/null || echo "")
  fi
}

# ── Sentry source maps (2026-11-10) ─────────────────────────────
# Reads ONE key from the env file without sourcing it (the file is not shell-safe
# and we do not want every secret in this shell). Never echoed.
env_file_value() {
  { grep -E "^$1=" "$ENV_FILE" 2>/dev/null || true; } | tail -n 1 | cut -d= -f2- | sed -e 's/^["'\'']//' -e 's/["'\'']$//'
}

# Turns source maps on for the web build only when an auth token is configured.
sentry_sourcemaps_setup() {
  if [ -n "$(env_file_value SENTRY_AUTH_TOKEN)" ]; then
    SENTRY_SOURCEMAPS=1
    log "Sentry source maps: on"
  else
    SENTRY_SOURCEMAPS=
  fi
  export SENTRY_SOURCEMAPS
}

# Uploads the maps the web image prepared (/app/sentry-sourcemaps) from a
# throwaway container, so the token never enters an image layer. Best-effort:
# a failed upload only means minified stack traces, never a failed deploy.
upload_sentry_sourcemaps() {
  [ "${SENTRY_SOURCEMAPS:-}" = "1" ] || return 0
  log "Uploading source maps to Sentry (release ${COMMIT_HASH})..."
  (
    SENTRY_AUTH_TOKEN="$(env_file_value SENTRY_AUTH_TOKEN)"
    SENTRY_ORG="$(env_file_value SENTRY_ORG)"
    SENTRY_PROJECT="$(env_file_value SENTRY_PROJECT)"
    SENTRY_URL="$(env_file_value SENTRY_URL)"
    export SENTRY_AUTH_TOKEN SENTRY_ORG SENTRY_PROJECT SENTRY_URL
    [ -n "$SENTRY_URL" ] || unset SENTRY_URL
    docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" run --rm --no-deps -T \
      -e SENTRY_AUTH_TOKEN -e SENTRY_ORG -e SENTRY_PROJECT -e SENTRY_URL \
      --entrypoint sh web -c \
      "/app/apps/web/node_modules/.bin/sentry-cli sourcemaps upload --release '${COMMIT_HASH}' /app/sentry-sourcemaps"
  ) >/tmp/sentry-sourcemaps-upload.log 2>&1 \
    && success "Source maps uploaded" \
    || warn "Source map upload failed (non-fatal) — see /tmp/sentry-sourcemaps-upload.log"
}

# ── Tag deployment in git ────────────────────────────────────────
tag_deployment() {
  local tag="deploy-v${APP_VERSION}-$(date +%Y%m%d%H%M%S)"
  git tag "$tag" 2>/dev/null || true
  log "Tagged deployment: $tag"
}

# ── Save version file for rollback ───────────────────────────────
save_version() {
  local version_dir=".deployments"
  mkdir -p "$version_dir"
  local version_file="${version_dir}/v${APP_VERSION}-${COMMIT_HASH}.json"
  cat > "$version_file" <<VEOF
{
  "version": "${APP_VERSION}",
  "commitHash": "${COMMIT_HASH}",
  "commitMsg": $(echo "$COMMIT_MSG" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read().strip()))' 2>/dev/null || echo "\"${COMMIT_MSG}\""),
  "branch": "${BRANCH}",
  "deployedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "changelog": $(echo "$CHANGELOG" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read().strip()))' 2>/dev/null || echo "\"\"")
}
VEOF
  # Keep pointer to current version
  echo "${version_file}" > "${version_dir}/current"
  # Keep pointer to previous version for quick rollback
  if [ -f "${version_dir}/current.prev" ]; then
    cp "${version_dir}/current.prev" "${version_dir}/current.prev2"
  fi
  if [ -f "${version_dir}/current" ]; then
    cp "${version_dir}/current" "${version_dir}/current.prev"
  fi
  success "Version v${APP_VERSION} (${COMMIT_HASH}) saved"
}

# ── Normal deployment ─────────────────────────────────────────────
# MinIO lifecycle rules for throwaway publish-time video copies (2026-09-16).
# Idempotent and best-effort (a failure never fails a deploy):
#   videos/overlay_   → 3 days. Per-channel watermark copies (only made when
#                       VIDEO_WATERMARK_ENABLED=true) and unverifiable normalize
#                       encodes; Meta pulls them within minutes (Facebook's
#                       file_url within hours). 28.7GB had piled up by 2026-09-16.
#   videos/metaready/ → 7 days. Shared normalize encodes, one per source video.
# ⚠️ The metaready rule MUST stay at least 2 days longer than
# META_READY_REUSE_MAX_AGE_MS (5 days, apps/worker/src/lib/meta-video-prep.ts):
# the worker hands a cached copy to Meta only while it is younger than that, so
# the lifecycle scanner can never delete a file Meta is about to download.
ensure_minio_lifecycle() {
  local bucket
  bucket=$(grep -E '^S3_BUCKET=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"' || true)
  bucket=${bucket:-postautomation-media}
  local rules
  if ! rules=$(docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T minio sh -c \
      "mc alias set local http://localhost:9000 \"\$MINIO_ROOT_USER\" \"\$MINIO_ROOT_PASSWORD\" >/dev/null 2>&1 && mc ilm rule ls local/$bucket 2>&1" 2>&1); then
    rules=""
  fi
  local prefix days
  for spec in "videos/overlay_:3" "videos/metaready/:7"; do
    prefix=${spec%%:*}
    days=${spec##*:}
    if printf '%s' "$rules" | grep -qF "$prefix"; then
      continue
    fi
    log "Adding MinIO lifecycle rule: expire $prefix after $days days"
    docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T minio sh -c \
      "mc alias set local http://localhost:9000 \"\$MINIO_ROOT_USER\" \"\$MINIO_ROOT_PASSWORD\" >/dev/null 2>&1 && mc ilm rule add --prefix '$prefix' --expire-days $days local/$bucket" \
      >/dev/null 2>&1 || warn "MinIO lifecycle rule for $prefix failed (non-fatal)"
  done
}

# ── nginx.conf changes ───────────────────────────────────────────
# docker-compose.prod.yml bind-mounts the single FILE docker/nginx/nginx.conf. git
# replaces that file (new inode) on pull/checkout and a file bind mount keeps the
# inode it was created with, so the running nginx keeps the OLD config — and
# `up -d --no-deps nginx` is a no-op because the service definition is unchanged.
# Detect by comparing what the running container sees with the file on disk. A git
# diff of the pulled range would miss a retry after a failed deploy, a plain
# `deploy`, the `git checkout main` that ends a rollback, and the release that ships
# this check (its own `update` runs the old copy of this script, see above).
NGINX_CONF_CHANGED=false

nginx_conf_changed() {
  local running
  # Unreadable (nginx not running?) counts as changed: validate + recreate is harmless.
  running=$(docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" \
    exec -T nginx cat /etc/nginx/nginx.conf 2>/dev/null) || return 0
  [ "$running" != "$(cat docker/nginx/nginx.conf)" ]
}

# Runs BEFORE anything is rebuilt or restarted, so a bad config fails the deploy
# while the old nginx keeps serving. `nginx -t` runs as a one-off container of the
# nginx service itself (compose run): that gives it the service's own mounts — the
# new nginx.conf and the certbot_certs volume whose certificates `nginx -t` loads —
# and the compose network, where upstream hostnames must resolve. A standalone
# `docker run nginx -t` has neither and would reject a good config. No ports are
# published (no --service-ports), so it cannot clash with the running nginx.
check_nginx_conf() {
  NGINX_CONF_CHANGED=false
  nginx_conf_changed || return 0
  log "docker/nginx/nginx.conf differs from the running nginx — validating it..."
  if ! docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" \
      run --rm --no-deps -T nginx nginx -t; then
    error "docker/nginx/nginx.conf FAILED 'nginx -t' (output above). Nothing was restarted; the running nginx keeps its old config. Fix nginx.conf and redeploy."
  fi
  success "nginx.conf is valid"
  NGINX_CONF_CHANGED=true
}

# ── Worker gate + automatic worker rollback (2026-11-12) ─────────
# 2026-11-10: a deploy shipped a worker that crash-looped at boot
# (`Cannot find module '@langchain/core/output_parsers'`). The deploy went
# green, the website answered, and NOTHING published for ~33 hours. The
# website health check cannot see the worker, so the worker gets its own:
#   1. before the build, the RUNNING worker's image is tagged `:rollback`
#      (only if that worker is healthy — a broken one is no rollback target);
#   2. after the restart, verify_worker requires the new container to be
#      running with zero restarts AND to have written the publishing heartbeat
#      (packages/queue/src/publishing-health.ts) after it started;
#   3. if it does not within WORKER_VERIFY_SECONDS, the old image is put back
#      and the worker recreated from it — publishing continues on the previous
#      build — and the deploy FAILS so the red run is impossible to miss.
# Migrations have already run at that point; they are additive by convention,
# exactly as during any normal rolling restart.
WORKER_IMAGE_REF=""
WORKER_ROLLBACK_IMAGE=""

worker_cid() {
  { docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" ps -q worker 2>/dev/null || true; } | head -n 1
}

save_worker_rollback_image() {
  local cid state restarts img
  cid="$(worker_cid)"
  if [ -z "$cid" ]; then warn "No running worker — no worker rollback image saved"; return 0; fi
  state="$(docker inspect -f '{{.State.Status}}' "$cid" 2>/dev/null || true)"
  restarts="$(docker inspect -f '{{.RestartCount}}' "$cid" 2>/dev/null || echo 1)"
  WORKER_IMAGE_REF="$(docker inspect -f '{{.Config.Image}}' "$cid" 2>/dev/null || true)"
  img="$(docker inspect -f '{{.Image}}' "$cid" 2>/dev/null || true)"
  if [ "$state" != "running" ] || [ "$restarts" != "0" ] || [ -z "$img" ] || [ -z "$WORKER_IMAGE_REF" ]; then
    warn "Current worker is not healthy (state=${state:-?}, restarts=${restarts}) — it is not a rollback target"
    return 0
  fi
  WORKER_ROLLBACK_IMAGE="${WORKER_IMAGE_REF%%:*}:rollback"
  if docker tag "$img" "$WORKER_ROLLBACK_IMAGE"; then
    log "Saved current worker image as ${WORKER_ROLLBACK_IMAGE}"
  else
    WORKER_ROLLBACK_IMAGE=""
    warn "Could not tag the current worker image — automatic worker rollback unavailable"
  fi
}

# Epoch ms of the last completed scheduled-post scan, or empty.
read_publish_heartbeat() {
  local pw
  pw="$(env_file_value REDIS_PASSWORD)"
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T -e REDISCLI_AUTH="$pw" redis \
    redis-cli --no-auth-warning GET health:publish-scan 2>/dev/null | tr -dc '0-9' || true
}

# 0 = the current worker container is publishing; 1 = it is not.
verify_worker() {
  local deadline=$((SECONDS + WORKER_VERIFY_SECONDS)) cid state restarts started started_ms hb
  local need_heartbeat=true
  if [ "$(env_file_value CRON_LEADER)" = "false" ]; then need_heartbeat=false; fi
  log "Verifying the worker is publishing (up to ${WORKER_VERIFY_SECONDS}s)..."
  while [ "$SECONDS" -lt "$deadline" ]; do
    cid="$(worker_cid)"
    if [ -n "$cid" ]; then
      state="$(docker inspect -f '{{.State.Status}}' "$cid" 2>/dev/null || true)"
      restarts="$(docker inspect -f '{{.RestartCount}}' "$cid" 2>/dev/null || echo 0)"
      if [ "$state" = "restarting" ] || [ "$state" = "exited" ] || [ "$state" = "dead" ] || [ "${restarts:-0}" != "0" ]; then
        warn "Worker is ${state} (restarts=${restarts})"
        return 1
      fi
      if [ "$state" = "running" ]; then
        if [ "$need_heartbeat" = false ]; then
          success "Worker is running (CRON_LEADER=false — heartbeat not checked)"
          return 0
        fi
        started="$(docker inspect -f '{{.State.StartedAt}}' "$cid" 2>/dev/null || true)"
        started_ms=$(( $(date -d "$started" +%s 2>/dev/null || echo 0) * 1000 ))
        hb="$(read_publish_heartbeat)"
        if [ -n "$hb" ] && [ "$started_ms" -gt 0 ] && [ "$hb" -ge "$started_ms" ]; then
          success "Worker is running and publishing (scheduled-post scan completed)"
          return 0
        fi
      fi
    fi
    sleep 5
  done
  warn "Worker did not report a completed publishing scan within ${WORKER_VERIFY_SECONDS}s"
  return 1
}

gate_worker() {
  if verify_worker; then return 0; fi
  local cid
  cid="$(worker_cid)"
  warn "The new worker is NOT publishing. Its last log lines:"
  [ -n "$cid" ] && docker logs --tail 60 "$cid" 2>&1 || true
  if [ -z "$WORKER_ROLLBACK_IMAGE" ]; then
    error "Worker is not publishing and there is no rollback image. Fix it now: docker logs postautomation-worker-1 --tail 100"
  fi
  warn "Rolling the WORKER back to the previous build (${WORKER_ROLLBACK_IMAGE})..."
  docker tag "$WORKER_ROLLBACK_IMAGE" "$WORKER_IMAGE_REF"
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --no-deps --no-build --force-recreate --timeout "$WORKER_STOP_TIMEOUT" worker
  if verify_worker; then
    error "Deploy FAILED: the new worker could not publish, so the previous worker build was restored and publishing continues. The website runs the new build. See the log lines above."
  fi
  error "Deploy FAILED and the worker rollback is ALSO not publishing. Act now: docker logs postautomation-worker-1 --tail 100"
}

restart_nginx() {
  if [ "$NGINX_CONF_CHANGED" = true ]; then
    log "Recreating nginx to load the new nginx.conf..."
    docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --no-deps --force-recreate nginx
  else
    docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --no-deps nginx
  fi
}

# The nightly database backup (docker/backup.sh). Recreated each time because the
# script is a bind-mounted file: after a `git pull` the running container still
# holds the old one. Never fails a deploy; the site does not depend on it.
ensure_backup() {
  log "Starting the nightly database backup..."
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --no-deps --force-recreate backup \
    || warn "The nightly database backup did NOT start: docker logs postautomation-backup-1"
}

cmd_deploy() {
  log "Deploying PostAutomation..."
  check_prereqs
  get_version_info

  log "Deploying version v${APP_VERSION} (${COMMIT_HASH})..."
  log "Commit: ${COMMIT_MSG}"
  sentry_sourcemaps_setup

  check_nginx_conf

  # Tag current images for rollback
  log "Saving current state for rollback..."
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" \
    images --format json 2>/dev/null | jq -r '.[].Tag' > .last-deploy-tags 2>/dev/null || true

  save_worker_rollback_image

  # Build new images
  log "Building Docker images..."
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" build web worker migrate
  upload_sentry_sourcemaps

  # Run migrations
  log "Running database migrations..."
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" --profile migration run --rm migrate

  # Rolling restart — zero downtime
  log "Restarting services..."
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --no-deps web
  sleep 5
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --no-deps --timeout "$WORKER_STOP_TIMEOUT" worker
  restart_nginx
  gate_worker
  ensure_backup

  # Cap Docker build-cache / stale-image growth. Every deploy leaves the previous
  # images' layers and the full builder cache behind; measured 2026-08-31 these had
  # accumulated to ~150GB of the 157GB disk (media itself was only 28GB), leaving
  # 26GB free — days from disk-full under heavy video upload, which takes Postgres
  # down with it (shared volume). --keep-storage retains the hot cache so routine
  # deploys stay fast; dangling-image prune never touches images a container
  # references. Best-effort: cleanup must never fail a finished deploy.
  log "Pruning Docker build cache (keep 20GB) and dangling images..."
  docker builder prune -f --keep-storage 20GB >/dev/null 2>&1 || warn "builder prune failed (non-fatal)"
  docker image prune -f >/dev/null 2>&1 || warn "image prune failed (non-fatal)"

  ensure_minio_lifecycle

  # Save version info + tag in git
  save_version
  tag_deployment

  # Register deployment in the database via API (best-effort; never block the deploy)
  log "Registering deployment in database..."
  {
    DEPLOY_SECRET=$(grep DEPLOY_SECRET "$ENV_FILE" 2>/dev/null | cut -d= -f2-)
    APP_URL=$(grep APP_URL "$ENV_FILE" 2>/dev/null | cut -d= -f2- || echo "http://localhost:3000")
    if [ -n "$DEPLOY_SECRET" ]; then
      curl -sf -X POST "${APP_URL}/api/deploy/register" \
        -H "Content-Type: application/json" \
        -H "x-deploy-secret: ${DEPLOY_SECRET}" \
        -d "{\"version\":\"${APP_VERSION}\",\"commitHash\":\"${COMMIT_HASH}\",\"commitMsg\":$(echo "$COMMIT_MSG" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read().strip()))' 2>/dev/null || echo "\"${COMMIT_MSG}\""),\"branch\":\"${BRANCH}\",\"changelog\":$(echo "$CHANGELOG" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read().strip()))' 2>/dev/null || echo "\"\"")}" \
        >/dev/null 2>&1 && success "Deployment registered in database" || warn "Could not register deployment (API may not be ready)"
    else
      warn "DEPLOY_SECRET not set — skipping database registration"
    fi
  } || warn "Deployment registration step failed (non-fatal)"

  # Cleanup old images
  docker image prune -f >/dev/null 2>&1

  echo ""
  success "═══════════════════════════════════════════════════"
  success "  Deployed v${APP_VERSION} (${COMMIT_HASH})"
  success "  ${COMMIT_MSG}"
  success "═══════════════════════════════════════════════════"
  cmd_status
}

# ── Pull latest code and deploy ──────────────────────────────────
cmd_update() {
  log "Pulling latest code..."
  git pull origin main
  cmd_deploy
}

# ── View logs ────────────────────────────────────────────────────
cmd_logs() {
  local service="${2:-}"
  if [ -n "$service" ]; then
    docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" logs -f "$service"
  else
    docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" logs -f --tail=100
  fi
}

# ── Check service status ─────────────────────────────────────────
cmd_status() {
  echo ""
  log "Service Status:"
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" ps
  echo ""

  # Health check — retried every 5 s for up to HEALTH_WAIT_SECONDS, so a web
  # container that is still starting isn't reported as down.
  log "Health Check:"
  local deadline=$((SECONDS + HEALTH_WAIT_SECONDS)) up=false
  while true; do
    if curl -sf --max-time 10 "https://${DOMAIN}/api/health" >/dev/null 2>&1; then
      up=true
      break
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then break; fi
    log "Not answering yet — retrying in 5s (up to ${HEALTH_WAIT_SECONDS}s)..."
    sleep 5
  done
  if [ "$up" = true ]; then
    success "Website is UP at https://${DOMAIN}"
  elif curl -sf --max-time 10 "http://localhost:3000/api/health" >/dev/null 2>&1; then
    warn "App is running but HTTPS may not be configured"
  else
    error "Website appears DOWN (no healthy answer within ${HEALTH_WAIT_SECONDS}s)"
  fi

  # Publishing (2026-11-12): the website being up says nothing about the worker.
  log "Publishing:"
  local pub
  pub="$(curl -s --max-time 10 "https://${DOMAIN}/api/health/publishing" 2>/dev/null || true)"
  echo "  ${pub:-no answer}"

  # Disk usage
  echo ""
  log "Disk Usage:"
  docker system df
}

# ── Run database migration ───────────────────────────────────────
cmd_migrate() {
  log "Running database migrations..."
  check_prereqs
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" --profile migration run --rm migrate
  success "Migrations complete"
}

# ── Manual backup ────────────────────────────────────────────────
cmd_backup() {
  log "Running manual database backup..."
  TIMESTAMP=$(date +%Y%m%d_%H%M%S)
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec postgres \
    pg_dump -U "${POSTGRES_USER:-postautomation}" -Fc "${POSTGRES_DB:-postautomation}" \
    > "backup_${TIMESTAMP}.dump"
  success "Backup saved to backup_${TIMESTAMP}.dump"
}

# ── Force SSL renewal ────────────────────────────────────────────
cmd_ssl_renew() {
  log "Forcing SSL certificate renewal..."
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" \
    exec certbot certbot renew --force-renewal
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" \
    exec nginx nginx -s reload
  success "SSL certificate renewed and nginx reloaded"
}

# ── List versions ────────────────────────────────────────────────
cmd_versions() {
  local version_dir=".deployments"
  if [ ! -d "$version_dir" ]; then
    warn "No deployment history found"
    return
  fi

  echo ""
  log "Deployment History:"
  echo ""
  printf "  %-12s %-10s %-22s %s\n" "VERSION" "COMMIT" "DATE" "MESSAGE"
  printf "  %-12s %-10s %-22s %s\n" "-------" "------" "----" "-------"

  local current_file=""
  [ -f "${version_dir}/current" ] && current_file=$(cat "${version_dir}/current")

  for f in $(ls -t "${version_dir}"/v*.json 2>/dev/null); do
    local ver=$(python3 -c "import json; d=json.load(open('$f')); print(d.get('version','?'))" 2>/dev/null || echo "?")
    local hash=$(python3 -c "import json; d=json.load(open('$f')); print(d.get('commitHash','?'))" 2>/dev/null || echo "?")
    local date=$(python3 -c "import json; d=json.load(open('$f')); print(d.get('deployedAt','?')[:19])" 2>/dev/null || echo "?")
    local msg=$(python3 -c "import json; d=json.load(open('$f')); print(d.get('commitMsg','?')[:50])" 2>/dev/null || echo "?")
    local marker="  "
    [ "$f" = "$current_file" ] && marker="${GREEN}▸ ${NC}"
    printf "  ${marker}%-12s %-10s %-22s %s\n" "v${ver}" "${hash}" "${date}" "${msg}"
  done
  echo ""
}

# ── Rollback ─────────────────────────────────────────────────────
cmd_rollback() {
  check_prereqs
  local target_commit="${2:-}"
  local version_dir=".deployments"

  if [ -z "$target_commit" ]; then
    # Rollback to previous version
    if [ -f "${version_dir}/current.prev" ]; then
      local prev_file=$(cat "${version_dir}/current.prev")
      if [ -f "$prev_file" ]; then
        target_commit=$(python3 -c "import json; d=json.load(open('$prev_file')); print(d['commitHash'])" 2>/dev/null)
        local target_ver=$(python3 -c "import json; d=json.load(open('$prev_file')); print(d['version'])" 2>/dev/null)
        warn "Rolling back to previous version v${target_ver} (${target_commit})..."
      fi
    fi
  fi

  if [ -z "$target_commit" ]; then
    error "No previous version found. Specify a commit hash: ./scripts/deploy.sh rollback <commit-hash>"
  fi

  warn "Rolling back to commit ${target_commit}..."

  # Checkout the target commit
  git fetch origin 2>/dev/null || true
  git checkout "$target_commit" 2>/dev/null || {
    error "Could not checkout commit ${target_commit}"
  }

  check_nginx_conf

  # Rebuild and deploy
  log "Rebuilding from ${target_commit}..."
  save_worker_rollback_image
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" build web worker migrate
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" --profile migration run --rm migrate

  log "Restarting services..."
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --no-deps web
  sleep 5
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --no-deps --timeout "$WORKER_STOP_TIMEOUT" worker
  restart_nginx

  # Go back to main branch BEFORE the gate: gate_worker exits on failure.
  git checkout main 2>/dev/null || true
  gate_worker

  success "Rollback complete to ${target_commit}. Check status with: ./scripts/deploy.sh status"
}

# ── Main ─────────────────────────────────────────────────────────
case "${1:-help}" in
  setup)     cmd_setup ;;
  deploy)    cmd_deploy ;;
  update)    cmd_update ;;
  logs)      cmd_logs "$@" ;;
  status)    cmd_status ;;
  migrate)   cmd_migrate ;;
  backup)    cmd_backup ;;
  ssl-renew) cmd_ssl_renew ;;
  rollback)  cmd_rollback "$@" ;;
  versions)  cmd_versions ;;
  *)
    echo "Usage: $0 {setup|deploy|update|logs|status|migrate|backup|ssl-renew|rollback|versions}"
    echo ""
    echo "Commands:"
    echo "  setup      First-time deployment (SSL + full stack)"
    echo "  deploy     Build and deploy latest code (auto-versions)"
    echo "  update     Git pull + deploy"
    echo "  logs       View service logs (optionally specify service name)"
    echo "  status     Check all service health"
    echo "  migrate    Run database migrations"
    echo "  backup     Manual database backup"
    echo "  ssl-renew  Force SSL certificate renewal"
    echo "  rollback   Rollback to previous deployment (or specify commit hash)"
    echo "  versions   List all deployment versions"
    ;;
esac
