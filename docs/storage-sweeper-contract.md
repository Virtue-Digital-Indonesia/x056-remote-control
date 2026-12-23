# Storage sweeper: build contract (2026-10-27)

Efran, via Bot (2026-10-26): add a storage sweeper for unused data.
- AUTOMATIC deletion only for regenerable data: build and package caches, build outputs, and `node_modules` in finished worktrees.
- NEVER delete chat transcripts, uncommitted source, worktrees whose Git metadata is missing, the UAT detached checkout, uploads, artifacts, rollback images, or running/pinned containers.
- Everything else goes into a dry-run manifest that Efran approves before anything is deleted.
- Log every run and what it reclaimed.

## Facts this design rests on (measured 2026-10-26/27)

- **Disk:** 89% used (833G of 982G). A host session already removed ~42 GB of dependencies and retired 118 broken worktrees, with a recovery snapshot.
  - Its records live in valbox `/home/efran/backups/cleanup-plan-20261026/`.
  - A host cron `disk-guard` already runs `docker builder prune -af`, `image prune -af` and an anonymous `volume prune` on dind every day.
  - So keep dind AUTO minimal.
- **`/app/state/chats/<id>/work`:** ~110 GiB of workspaces (source checkouts, git worktrees, release/evidence trees). Transcripts are NOT there.
- **Live Claude transcripts:** `/home/efran/.claude-x056-a/projects`, the dir CLAUDE.md wrongly calls an orphan. Every account's `projects/` links there. **Protect by realpath, never by name.**
- **Missing-gitdir worktrees:** 169 still present (AHU 82, UAT 57, f422edbe 13, others). Detect at run time: `.git` is a file whose `gitdir:` target does not exist.
  - The likely cause is a `git worktree prune`/`gc` run from the host, where `/app/state/...` does not resolve.
  - **The sweeper never runs `git worktree prune` or `git gc`.** It runs all git commands from the container.
- **UAT detached checkout:** `/app/state/chats/c06d266a-…/work/uat/qol-chatbot/worktree`. Detached HEAD `0cbad69bf1cd`, which no ref contains, with 471 changed lines.
- **Workspace** `/home/efran/remote-development`: 193 worktrees (gitdirs intact), 269 `node_modules` at depth ≤2.
- **Container-local data:** `/tmp` 18G (`go-build*`, `gocache-*`, plus unknown dirs), `~/.cache` 2.5G, `~/go` 2.3G, `~/.local/share/pnpm` 1.1G, `~/.npm` 726M. All of it resets on a deploy swap.
- **dind:**
  - 87 images (all referenced)
  - 128 containers (85 up, 25 `pin-*` in Created state)
  - 81 volumes, 5.47GB reclaimable, including unused Go-cache volumes (`docintel-audit-gocache` 2.0GB, `obs-gocache`, `obs-gomod*`, …)
  - build cache 16kB
  - No `rollback-*` tags on dind. Gateway rollbacks are on the HOST daemon, which the sweeper never touches.

## Scope

- **IN:** `/app/state/chats/*/work/**`, the workspace root `X056_WORKSPACE_ROOT`, container caches (`$HOME/.cache/{go-build,pip}`, `$HOME/.npm/_cacache`, `/tmp/go-build*`, `/tmp/gocache-*`), pnpm stores (via `pnpm store prune` only), and dind via the `docker` CLI.
- **OUT** (never read for deletion):
  - everything else under `/app/state`: accounts, codex-sessions, conversation-journal, events, uploads, artifacts, project-files, chat files, frontend-releases, secrets, every sqlite file
  - the realpath of every account's `projects/`
  - the gateway's own checkout and `.deploy/`
  - the dev instance
  - host Docker
  - `/home/efran/backups`

## Classes

### PROTECTED

Never deleted and never offered for approval. Reported in a `protected` section with sizes, so Efran sees them.

- transcripts (realpaths above), uploads, artifacts, and everything OUT
- a worktree whose Git metadata is missing: its source. Its `node_modules`/caches may only be MANIFEST.
- the UAT checkout: the whole tree, configurable as `protectedPaths` (default contains it)
- any checkout whose HEAD is detached and contained in no ref (branch, tag, remote): the whole tree
- uncommitted source: no dirty or untracked file is ever deleted; a whole-worktree removal requires a clean status
- images tagged `*rollback*`, or any image referenced by a container
- running containers, `pin-*` containers, containers with a restart policy, and containers with mounts holding data (fixtures/DBs)
- any path a live process uses: a container `/proc/*/cwd`, open fds, or a `GOCACHE`/`npm_config_cache` env pointing inside; also any running dind container's bind-mount source
  - Host processes and host containers are invisible from the container: nothing here can see what the host uses.
- any path inside a chat whose conversation is running, has background work or queue items, is a cron target, or has a live workflow (asked through an injected callback from the manager)

### AUTO

Regenerable. Runs without approval. Each item is RE-CHECKED immediately before deletion.

- **A1. `node_modules` in a finished worktree.** Search depth ≤4 below the worktree root, including `web/node_modules` and the like; never follow symlinks. A finished worktree means all of these hold:
  - `.git` is a FILE whose gitdir exists (a linked worktree)
  - `git status --porcelain --untracked-files=normal` is empty
  - HEAD is contained in some branch, tag or remote ref
  - a lockfile is present (`package-lock.json` / `pnpm-lock.yaml` / `yarn.lock` / `bun.lock*`)
  - no git repository inside the `node_modules` (`find <nm> -maxdepth 3 -name .git`), no `patches/` dir and no `patch-package` in `package.json` at the checkout root or beside the `node_modules` (otherwise M1 with that reason)
  - idle ≥ 7 days: the gitdir's `index`, `HEAD` and `logs/HEAD`, and every file outside `node_modules`, `.next`, `dist`, `build`, `target`, `.turbo` and `coverage`, are older than 7 days (a bounded `find -newer`, stop at the first hit)
  - nothing PROTECTED applies
- **A2. Pure caches in a finished worktree** (same test as A1): `.next/cache`, `node_modules/.vite`, `node_modules/.vite-temp`, `node_modules/.cache`, `.turbo`, `.parcel-cache`, `.pytest_cache`.
- **A3. Container caches:**
  - `go clean -cache` when no `go` process runs
  - `rm` of `~/.cache/pip`
  - `npm cache clean --force` when no `npm` process runs
  - `/tmp/go-build*` and `/tmp/gocache-*` older than 3 days with no live process referencing them
  - `pnpm store prune` on `/app/state/.pnpm-store` and `~/.local/share/pnpm/store` when no `pnpm` process runs
- **A4. dind:** build cache older than 7 days (`docker builder prune -f --filter until=168h`). Nothing else in dind is AUTO; unused volumes are M4.
- A1/A2 remove only the named directory (`rm` of a real directory, never through a symlink, never across a mount). Ignored files elsewhere in the worktree are not touched.

### MANIFEST

A dry run lists these; nothing is removed until Efran approves the items.

- **M1.** `node_modules`/caches in a checkout that is idle ≥ 7 days but not "finished": dirty, missing metadata, no lockfile, or HEAD reachable only from a local branch. Each item carries the reason.
- **M2.** Git-ignored build outputs (`git check-ignore`; never tracked content): `dist`, `build`, `.next` minus its cache, `target`, `out`, `coverage`, in checkouts idle ≥ 14 days.
- **M3.** Whole linked worktrees that are finished (A1) and idle ≥ 30 days, removed with `git worktree remove` run in the container. Refused (a note, not an item) when any of these holds, at plan time and in the approval re-plan:
  - `git ls-files -v` shows a lowercase tag (assume-unchanged) or `S` (skip-worktree)
  - `git status --porcelain=v1 -z --ignored=matching` lists an ignored path outside the regenerable names `node_modules .next dist build out target coverage .turbo .parcel-cache .pytest_cache .vite .vite-temp .cache __pycache__ *.pyc .gradle .angular`
  - the worktree has `refs/worktree/*` (or `refs/bisect/*`, `refs/rewritten/*`)
  - a commit in the last 200 entries of its `logs/HEAD` is in no branch, tag or remote ref
  - another repository sits anywhere inside, `node_modules` included

  Only a checkout whose gitdir holds a `commondir` file is a linked worktree. A submodule (a `.git` file into `<parent>/.git/modules/<name>`, no `commondir`) is never M3; its own `node_modules` and outputs follow the main-checkout rules (M1/M2). A locked one is listed with `locked: true` and is unlocked only at execution. A clean worktree whose HEAD is on local refs only is listed as `needsBundle: true` and is NOT executable until a bundle exists. Bundling is out of scope for v1, so these are informational.
- **M4.** dind:
  - exited or created containers with no mounts and not `pin-*`, sized with `docker inspect --size`. A writable layer over 50 MB, an unknown size, or a name containing `before`, `rollback` or `backup` makes it PROTECTED instead.
  - dangling images older than 72h
  - unused anonymous volumes
  - unused named volumes, flagged `mayHoldData: true`. A name ENDING in a cache segment (`gocache`, `gomod`, `go-cache`, `go-mod`, `npm-cache`, `pnpm-store`, `pip-cache`, optional digits) gets the hint "looks like a build cache" in its reason; it is still approval-only.
  - a volume whose `com.docker.compose.project` label names a project with a running container is PROTECTED, at plan time and in the approval re-check (by label only; no name-prefix guessing). A name or compose short name with a data segment (`db`, `pg`, `postgres`, `mysql`, `mariadb`, `mongo`, `minio`, `redis`, `s3`, `*data`, `upload(s)`, `staff`, `config`, `audit`) is still M4 but flagged `dataVolume: true` with "looks like a data volume" in its reason; a cache name (`gocache`, `gomodcache`, `*-cache`, ...) wins over it. Volume contents are never read.
- **M5.** Unknown large `/tmp` dirs in the container: over 500 MB, older than 7 days, no live process.

## Approval: a human gate, not a convention

The manifest is persisted at `<stateDir>/storage-sweeper/manifests/<id>.json`: `{ id, createdAt, digest, items: [{ id, rule, target, bytes, reason, evidence }], protected: [...] }`. An approval names `manifestId`, the exact `digest` and the `itemIds`. Before deleting, each approved item is re-checked; an item whose conditions changed is skipped with a reason. A manifest expires after 7 days.

The approve route must be one an AI session cannot call. Every session has `$X056_TOKEN`, so a bearer-only route is NOT a gate. Find what the panel has that sessions do not:
- a login cookie or session
- WebAuthn/passkey
- the push endpoint of a registered device

Require that. If nothing like it exists, build the smallest real gate. For example: the panel asks for approval, and the gateway sends a one-time 6-digit code by web push to the owner's registered devices; approval needs that code, and sessions cannot read pushes. Document the choice. Also:
- no MCP tool approves
- the routes refuse calls carrying the MCP bridge's session identity
- the agents' system note never mentions the route

## Running

- `server/storage-sweeper.ts`, class `StorageSweeper`, started in `server/app.module.ts` in the same way as `McpOAuth`: `start()` / `stop()`, `unref`, stopped in `onModuleDestroy`.
- Scheduled once a day at 04:00 Asia/Jakarta (`X056_SWEEP_AT=HH:MM`). It runs AUTO and then writes a fresh manifest. The schedule is OPT-IN: only `X056_SWEEP=on` starts it (both vars are in `compose.yaml`'s x056 environment, since compose passes only listed vars).
- On a workspace root that is, or is inside, a `poc-ahu-ai` directory (the dev instance), the schedule, a manual delete run and an approval are refused; a manual dry run is allowed.
- Manual: `POST /api/storage/sweep {dryRun?: boolean}` (default `dryRun: true`, which lists AUTO items too without deleting).
- Routes: `GET /api/storage` (status, last 20 runs, the current manifest summary), `GET /api/storage/manifest`, plus the approve route (gated as above).
- One run at a time (a lock file). A `STOP` file in the sweeper dir aborts between items. Each run has a time budget. Use `nice`/`ionice` for `du`/`find`, and a bounded walk; never stat the whole tree twice.
- Deletion: `lstat` (never follow symlinks). The `realpath` must be inside an IN root and outside every PROTECTED realpath; this is checked on every item, at plan time and again at delete time. Use `fs.rm` with `recursive: true` on the real directory only.

## Logging

- `<stateDir>/storage-sweeper/runs.jsonl`: one line per run, `{ runId, trigger: 'scheduled'|'manual'|'approval', mode: 'auto'|'dry-run'|'approved', startedAt, endedAt, items: n, deleted: n, skipped: n, estimatedBytes, reclaimedBytes, df: { before, after } }`.
  - `estimatedBytes` comes from `du`, which overstates because of hardlinks.
  - `reclaimedBytes` is the `df` delta of the filesystems touched.
- `<stateDir>/storage-sweeper/runs/<runId>.json`: per-item receipts `{ rule, target, bytes, action, result, reason?, error? }`.
- `events.jsonl`: `storage_sweep {runId, mode, reclaimedBytes}`.
- A new manifest with ≥ 1 GiB approvable emits `storage_manifest` with a QUIET notice (bell + dot, no push).

## Panel

Settings > Storage (`/settings/storage`), following the existing settings sections:
- last runs: date, mode, reclaimed
- the current manifest grouped by rule, with sizes, reasons, checkboxes and select-all per group
- "Approve selected" (confirm dialog showing the total), then the human gate above
- the protected list, collapsed

Keep it plain, and reuse existing classes.

## Tests

Use temp dirs, real `git` and a mocked `docker`:
- A1: a finished worktree's `node_modules` is removed. A dirty one and one with a fresh file stay out of AUTO (they go to M1).
- Missing gitdir: the source is protected and `node_modules` goes to M1.
- A detached-unreachable HEAD is protected whole; so is a `protectedPaths` entry.
- A symlinked `node_modules` is not followed, and the target outside is untouched.
- A transcript realpath under a root is never touched, even when reached via a symlink.
- Approval: only approved items are deleted, after a re-check; a changed item is skipped; a wrong digest is refused; the session-identity call is refused; the gate's code is required.
- Every run writes `runs.jsonl` and the receipts.
- A process cwd inside a candidate skips it (inject the process lister).

## As built (2026-10-26)

**The gate is a WebAuthn passkey assertion, pinned by key.** A session holds `$X056_TOKEN`, can read `state/webauthn/` (so the login cookie is no gate), and can list, remove and register passkeys with the token alone. What it cannot do is sign with the owner's private key. So:

- `POST /api/storage/approve/options` returns a challenge (user verification required, single use, 5 min) bound to `sha256(manifestId | digest | sorted itemIds)`. `POST /api/storage/approve` needs the signed assertion for exactly that binding. A login challenge cannot approve and a step-up challenge cannot log in.
- Only an **approver** passkey counts. An approver is pinned by credential id AND a fingerprint of its public key (`state/storage-sweeper/approvers.json`). The seed is every passkey registered before 2026-10-26 (the sweeper did not exist then, so no session could have registered one to pass this). Anything else joins only with an assertion from an existing approver (Settings > Storage > Passkeys that can approve).
- Registering a passkey under an id that already exists is refused (it used to replace the key). A session that removes the owner's passkey and re-registers its own key under that id fails the fingerprint.
- No approver = 403 at every step. There is never a token-only fallback.
- Routes also refuse a body carrying the MCP bridge's identity (`from`, `self`, `delegate`). No MCP tool, and no system note, mentions storage.
- Residual: a session with filesystem write could edit `approvers.json` or `credentials.json`. It could equally `rm -rf` anything itself, so this gate keeps the API honest. It is not a sandbox. A session can also *remove* the owner's passkey (denial of service: approvals then fail closed).

**Other choices:**
- `{workspaceRoot}/poc-ahu-ai` is in the default `protectedPaths`. The dev instance works in that tree, and its processes, turns and containers are invisible from this container, so none of the live-use checks could protect them.
- `{workspaceRoot}/ahu-codebase` is in the default `protectedPaths` for the same reason: the dev instance's `compose.override.yaml` bind-mounts it into its containers at `poc-ahu-ai/ahu-codebase`, so from production it sits outside `poc-ahu-ai`.
- A checkout nested inside a missing-gitdir or detached-unreachable tree is protected too (checked by walking up from each target at plan and delete time).
- M2 and M3 are refused when another repository sits inside (an ignored clone would go with `rm` or `git worktree remove`).
- Execution acts on the re-plan, never on the stored manifest: docker commands are rebuilt from the target, path actions come from the fresh plan.
- Without a readable `accounts.json` nothing runs.
- `storage_sweep` and `storage_manifest` are appended to `events.jsonl` and broadcast. The manifest notice is quiet (category `finished`, so "Automation and background" does not push it).
- A worktree with a fresh file is left out entirely, not listed as M1: M1 requires idle >= 7 days, so the A1 test bullet "fresh -> M1" is read as "fresh -> not AUTO".

## Review fixes (2026-10-27)

An adversarial review found these; each has a test in `test/storage-sweeper.test.ts` ("review fixes") that fails on the previous code.

1. **M3 deleted real source.** `git status` is empty for ignored files and for skip-worktree / assume-unchanged edits, and `git worktree remove` takes them, plus the worktree's reflog and `refs/worktree/*`. `worktreeOnlyData` now refuses M3 on any of the conditions listed under M3. It runs in `evalCheckout`, so the approval re-plan runs it too.
2. **Live-use checks failed open.** A failure to list running dind binds (with dind on), to read `/proc`, or to read mountinfo used to become an empty list. Now it aborts the whole run with a logged reason. `listProcesses` / `listMounts` throw. A process-table failure between plan and delete skips the item.
3. **Dev instance.** The schedule is opt-in (`X056_SWEEP=on`; `X056_SWEEP` and `X056_SWEEP_AT` are in `compose.yaml`). A `poc-ahu-ai` workspace root (by path or realpath) refuses the schedule, manual delete runs and approvals; a dry run still works.
4. **M4 containers** are sized with `--size`. Over 50 MB of writable layer, an unknown size, or a before/rollback/backup name is PROTECTED, at plan time and in the approval re-check.
5. **No volume is AUTO.** All unused volumes are M4; the anchored cache-name pattern is only a hint. A4 is `docker builder prune` only.
6. **The project list** failing aborts the run. **Remaining gap:** a worktree outside every project cwd (and outside every chat) has no busy check; only idle >= 7 days and the process checks protect it.
7. **A1** becomes M1 when a repository is inside `node_modules` (bounded `find`, depth 3) or patch-package is in use (`patches/`, or `patch-package` in `package.json`). `nestedRepo` (M2/M3/M5) no longer skips `node_modules`.
8. **Low.**
   - A failed `git ls-files` (or `check-ignore` erroring) protects every candidate of the checkout.
   - `config.json` `protectedPaths` (and the option) add to the defaults instead of replacing them.
   - Command items (`go clean`, `npm cache clean`, `pnpm store prune`) pass the delete-time `guard`. The pnpm stores are cache roots now and pass the same refusal and in-use gates as path items.
   - Host processes and host containers are invisible from the container (see PROTECTED).

## Live-manifest review fixes (2026-10-29)

A review of the first live manifest found three gaps; each has a test in `test/storage-sweeper.test.ts` that fails on the previous code.

1. **Submodules were offered as M3.** `gitInfo` treated any `.git` file as a linked worktree, so `ahu-online/protected/modules/*` and `ahu-cv-firma/protected/modules/*` were offered for `git worktree remove`, which refuses them. Linked now means the gitdir holds `commondir`.
2. **The dev instance's `ahu-codebase` was swept.** It is bind-mounted into the dev containers inside `poc-ahu-ai`, but production sees it at `{workspaceRoot}/ahu-codebase`: 13 items were offered and `ahu-apostille/ap-fe/.next/cache` was AUTO-deleted. It is now a default protected path (no env list exists; `config.json` `protectedPaths` only adds).
3. **Volumes of a live compose stack were offered.** `ahu-ai-sso-demo_*` volumes were listed as unused while `ahu-ai-sso-demo-native-auth-1` ran. A volume of a compose project with a running container is now protected (plan and approval), and data-looking names carry `dataVolume: true` (the panel tags them "data volume").

## Walk limit and Go cache trim (2026-12-23)

- From 28 Nov to 22 Dec 2026, 24 of 25 nightly runs found nothing: the workspace passed the walk's 400,000-directory limit, and hitting it threw away the whole plan, caches and docker included. Now a root that is too big costs only what was not reached (a manifest note names it, `truncated` stays true), the caches and docker are planned before the checkouts, protected trees are not walked, the limit is 1,500,000 directories per root, and all walks together get 40% of the planning time. Directories are read 8 at a time off the main thread: on the real workspace (444,654 directories, load 76 to 93) the walk took 4.6 min and blocked the process for at most 0.3 s; the synchronous walk had blocked it for up to 10.9 s.
- `go clean -cache` still runs only when no Go process does, which is rare here (17 nights skipped for it). So the Go build cache is also trimmed by age every 3 hours (`GO_TRIM`, only with `X056_SWEEP=on`): entries no build used for 6 hours go, by Go's own rule (`-a` / `-d` entries, mtime plus one hour). It is safe while Go runs. Each trim logs `storage_go_trim` to `events.jsonl`; a `STOP` file, a protected path or an unreadable process table stops it.
