# X056 Remote Control

Self-hosted Claude Code "remote control" with automatic failover between two Claude Max accounts: a supervisor drives headless `claude -p --output-format stream-json` sessions and, when the active account hits its usage limit, respawns `claude -p --resume <session-id>` under the other account's `CLAUDE_CONFIG_DIR` (shared `projects/` tree), so one continuous session survives the switch. A NestJS gateway (`server/`) + vanilla panel (`server/public/panel.html`) expose it in the browser, with parallel projects, session adoption, and live activity.

## Publishing outputs

- Finished shareable outputs belong on `https://x056.think.val.id`. Treat `/panel-drafts/` as preview/staging only.
- Think has two publishing modes. Read `https://x056.think.val.id/help` for the current commands and supported formats.
- **Native document is the default:** use it for reports, recaps, plans, runbooks, evidence write-ups, and other reading-first deliverables. Upload the original Markdown plus referenced images or media. Mermaid diagrams and rich Markdown render inside Reading room.
- Do not convert an ordinary reading deliverable into hand-written HTML.
- **Custom experience is the exception:** use `/sites/<slug>/` when the output genuinely requires custom HTML, CSS, JavaScript, or interactive behavior. Upload the complete bundle with `index.html` and its assets.
- Verify the returned URL. Use the configured upload credential or trusted valbox bypass, and never print or embed secrets in commands, logs, source, or memory.

## YOU ARE (PROBABLY) RUNNING INSIDE THE DEPLOYED CONTAINER

Sessions started through the panel run **inside the Docker container** this repo deploys. That changes how you must work:

- **`docker` works, but it drives an ISOLATED daemon — not the host's.** The `docker` CLI + `docker compose` in the container point at a dind (Docker-in-Docker) sidecar via `DOCKER_HOST=tcp://dind:2375`, so a project can build images and run its own compose e2e stacks. That daemon is nested and cannot see or touch the **host's** Docker — from inside the container you cannot build/restart/inspect the x056 gateway or any host container, and there is no host socket. (When you genuinely need the host's Docker, use the `ssh valbox` escape hatch below — deliberately.) Two gotchas for a project's compose: (a) **bind mounts** resolve on the dind daemon, which shares the workspace at the same path `/home/efran/remote-development`, so relative mounts under the workspace work — mounts of paths OUTSIDE it won't; (b) **published ports** land on the `dind` host, so reach a service from your session at hostname `dind:<port>` (or run the test as a compose service and use service names), not `localhost`.
- **Deploying the x056 gateway itself is NOT done with `docker` — it goes through the host actuator below.** The dind sidecar is for *projects'* docker needs only; the gateway's own build/swap is the `.deploy/requested` flow.
- **Host escape hatch: `ssh valbox`** (aliases `legacy`, `103.30.246.154`; dedicated key in `state/ssh/`). This reaches the **actual host machine** that runs this gateway, as user `efran`, who is in the `docker` group — so from there you have the host's **real** Docker (all 90+ host containers, every project's stack). Use it for genuine host infra work (freeze/inspect a sibling service, manage another stack). This is NOT a sandbox: never disturb the `x056-remote-control-x056`/`-dind` containers or other projects' containers.
- **Edge nginx (the host's `/etc/nginx/sites-enabled/`) is self-serve via scoped passwordless sudo** — no need to hand this to the user:
  - `sudo nginx -t` — test the current config
  - `sudo systemctl reload nginx` — reload after a change
  - `sudo x056-write-vhost.sh <bare-filename> <<< "$content"` — write ONE vhost file under `sites-enabled/` (the wrapper refuses path traversal / non-bare names, writes atomically, and runs `nginx -t` itself — a change that fails the test is left in place *unreloaded*, not applied)
  - That's the **entire** sudo grant (`/etc/sudoers.d/x056-nginx`) — no blanket root shell, no arbitrary file writes, no other host-OS sudo. Anything outside these three actions (installing a cert, editing `nginx.conf` itself, restarting non-nginx services) still needs the user, same as any other host change.
- **Deployments happen via the host-side actuator** (`scripts/deployer.sh`, cron every minute):
  1. Commit your changes, then `touch .deploy/requested`.
  2. The actuator **builds immediately** (safe while turns run; skipped when
     the image for this exact tree -- HEAD, uncommitted diff, untracked list --
     is already built, `.deploy/built-key`), then **swaps only when the gateway
     is idle**: no running turn, no background work, no live workflow. It
     re-checks every 5 s for 45 s inside each cron tick
     (`X056_DEPLOY_POLL_EVERY` / `_WINDOW`; each poll counts at least 1 s, so
     an interval of 0 cannot loop forever), so an idle gateway swaps within
     seconds. **`touch .deploy/force` swaps despite running turns** (they resume
     on the new container) and is honoured within one poll even mid-wait.
     A live **workflow run** blocks it with **no timeout**, because a killed
     workflow does not resume — its agents are gone and someone has to notice
     and relaunch it by run id. `GET /api/workflows/live` is what the actuator
     asks; "live" means incomplete AND written to within 5 minutes, so a crashed
     run stops blocking on its own. `touch .deploy/force` to override.
  3. Verify afterwards via `.deploy/status.json` (`{status, commit, ts}`) and `.deploy/last.log`. If status says `build_failed`, read the log, fix, re-touch the flag.
- **The panel needs a deploy too now.** Production's `X056_PANEL_PATH` is `/app/server/public/panel.html`, the copy baked into the image, so a `panel.html` or `server/public/*` edit reaches the browser only after the actuator flow above -- the same as backend changes (`server/`, `src/`, `Dockerfile`, `compose.yaml`). (It used to point at this checkout and serve edits live.)
- **A container swap restarts every session, including you.** Graceful swaps wait for idle so no turn is killed; your session resumes on the user's next message. Ungraceful restarts (crash/reboot) kill in-flight turns — they resume on next message too.
- **Background work now SURVIVES a turn** — the CLI process is kept alive between turns, so `run_in_background` shells, backgrounded agents and `Workflow` keep going and you collect their output on a later turn. Plain subagents were never affected (a Task call runs *inside* the turn). Nothing wakes you when one finishes, and a stop, a failover, a container swap or ~30 min idle still ends it. See "Background work SURVIVES a turn" below.
- Mounts you can see: the failover config dirs (see "Accounts are a fleet" below — `~/.claude-x056-b` is account **b**; `~/.claude-x056-a` is no longer an account (the live `a` is `/app/state/accounts/a`) BUT its `projects/` is the shared transcript tree every account links to -- never delete it), the workspace (`/home/efran/remote-development`), `~/.claude/projects` **read-only** (interactive transcripts, for session adoption), and the `/app/state` volume. The host's `~/.claude` credentials are NOT visible.
- Tests: `npm test` (vitest, serialized files — keep it green), `npm run typecheck`. Both must pass before requesting a deploy. **Inside the container, run the suite with the gateway's own env unset** -- `env $(env | grep -oE '^X056_[A-Z_]+' | sed 's/^/-u /') npm test` -- or `X056_PROJECT_SPACES_ENABLED`/`X056_CHAT_ENABLED` and friends leak into the fixtures and ~9 manager/chat/routing tests fail with "Project membership is being reconciled" or "Conversation unavailable". Those are not regressions; the same tests pass with the vars unset.
- Browser tests (`test/browser/<name>.cjs`) run against a fixture gateway: `X056_TEST_PORT=<port> node --import tsx test/browser/fixture.ts`, wait for `/api/projects` to answer, then `node test/browser/<name>.cjs http://127.0.0.1:<port>`.
- **You CAN screenshot** to eyeball UI work: a headless Chromium (Playwright) is baked into the image at `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`. Start the project's dev server, then `node /app/scripts/shot.cjs <url> <out.png> [width] [height]` and Read the PNG. Any project's own Playwright/Puppeteer also finds the browser via that env var. (Requires a container built after this note — if `shot.cjs` says playwright not found, the image predates it; commit + request a deploy.)
- **Toolchains baked into the image** (so any project builds, not just Node): Go (`GOTOOLCHAIN=auto`), Java 17 + Maven (Gradle via each project's `./gradlew`), Python 3 with pip/venv (system Python is PEP-668 externally-managed — always work in a venv), PHP + Composer, plus gcc/make/git/ripgrep/jq. `git push` over SSH works to GitHub, the VPN host `192.168.83.20` (`ssh ocr`), and the gateway host `ssh valbox` (dedicated keys in `state/ssh/`).

## Composer: the quiet pill (2026-09-30)

The owner chose draft D ("quiet until you type" + "one pill"). At rest the
composer is one line with send and a faded caption of model · effort ·
helpers; text (typed, pasted or a programmatic `value` write), files, a saved
draft, an open menu or a click on the caption open it into the
pill. **Focus alone never opens it (2026-10-27, owner):** opening a
conversation focuses `#prompt`, and the next click anywhere used to fold the
pill again, a flicker on every click. Once open it stays open while focus is
anywhere in the box (backspacing to empty does not fold it) and folds on blur
when empty; a programmatic clear (send, a conversation switch) folds it at once,
so the first click after a send changes nothing. Focus moved onto a hidden control (⌥M/⌥E, `revealComposer`) still
opens it. The pill shows: `+` (attach, template, reference), the helpers chip, ONE chip holding
the two native `#model` / `#effort` selects (kept native on purpose: phones
get the OS picker and tests use `selectOption`), send. While a turn runs an
empty box's send is Stop; with content it is Steer + Queue. Status, account
chip and delivery dot share the quiet line under it. All element ids are
unchanged. Tests that touch the hidden controls must open the pill first: click
`#composerCaption` (opens the model popover; Escape leaves the pill open) or
type a character; clicking `#prompt` no longer opens it. While a turn runs the
caption is hidden, so there it is typing, ⌥M/⌥E or a dropped/pasted file.
`test/browser/composer-quiet-focus.cjs` measures that nothing resizes.
Collapse on blur checks `relatedTarget` and holds on pointerdown, so a tap on
send never lands on a moved button.

**Formatting shortcuts (2026-10-01)**, ⌘ on a Mac and Ctrl elsewhere, never
Alt, so AltGr still types: ⌘B bold, ⌘I italic, ⌘U underline, ⌘⇧C inline
code, ⌘⇧X code block, ⌘⇧9 quote, ⌘⇧- rule, ⌘⇧8 bullets, ⌘⇧7 numbers.
Each one toggles: press it again to remove the format. The transforms and the
key table live in `server/public/composer-format.js`, which is pure, unit
tested and served from the fixed static list. One table drives the handler,
the `+` menu's "Formatting shortcuts" sheet, the help dialog and the
screen-reader hint. The box stays a plain textarea holding Markdown source:
contenteditable would break the padded list display, IME and the draft and
send paths. So each action is ONE native `insertText`, and Ctrl/⌘Z undoes it
in one step. Underline has no Markdown syntax, so it is `<u>…</u>`, and the
chat renderer lets exactly a bare `<u>` through and nothing else. The handler
calls `stopPropagation`, because the document handler would also read ⌘⇧8 as
"jump to project 8". The model and effort popovers are ⌥M / ⌥E, untouched.
**Live styling (2026-10-01):** the textarea's text is transparent over a
mirror (`#promptHighlight`) with the same metrics, drawn from the pure
tokenizer in `composer-format.js`; markers stay visible but faint, and every
style keeps character widths (faux bold via text-shadow, no font-weight or
monospace, quote bar and code tint drawn as backgrounds), so the caret lines
up (measured within 0.05 px). Your sent bubble renders the same Markdown.
Playwright proves that the page receives these keys. It cannot prove that a
browser won't take one first, such as ⌘⇧C (Firefox inspector) or ⌘⇧- (zoom).

**Live Markdown in the box (2026-10-01)**: the textarea's text is
transparent and `#promptHighlight` behind it paints the same characters,
classed by `ComposerFormat.highlightLines` (markers faint, quote bar,
code tint, etc.). The textarea stays the only source of truth. Every style is
width-neutral so the native caret and selection land on the mirror's glyphs:
bold is a faux `-webkit-text-stroke`, italic is a tint (a real italic face
changes widths), and there is no size, weight, monospace or padding change.
Kerning and ligatures are off on both layers. The mirror copies the
textarea's computed type and box on each render, catches programmatic
`value` writes through an instance setter, rebuilds only the changed lines,
and hides during IME composition. Measured drift is under 0.1px.

## There is a SECOND instance on this host (`/home/efran/x056-devs`)

A dev-facing gateway for employed developers runs beside production on the same
host. You are almost certainly in **production**; do not confuse them.

| | production (you) | dev |
|---|---|---|
| checkout | `/home/efran/remote-development/x056-remote-control` | `/home/efran/x056-devs` |
| compose project | `x056-remote-control` | `x056-devs` |
| host port | 4056 | 4057 |
| domain | `x056.rc.val.id` | `x056.rc-dev.val.id` |
| workspace | `/home/efran/remote-development` | `/home/efran/dev-workspace` |
| accounts | `.claude-x056-b` + state volume | `.claude-devs-{a,b}` |
| deploy lock | `/tmp/x056-deploy.lock` | `/tmp/x056-devs-deploy.lock` |

- **Compose already isolates most of it**: the project name comes from the
  directory, so containers, named volumes (`x056-devs_x056-state`) and the dind
  sidecar are per-instance. `X056_PORT` was the one hardcoded thing and is now a
  variable, defaulting to 4056 so production needs no `.env` change.
- **CPU pin (2026-12-24, owner)**: `compose.yaml` keeps the gateway AND its dind
  sidecar on cores `0-7,12-19`, off 8-11, which the owner gave to the Valid
  Workspace releases. Live change: `docker update --cpuset-cpus <list> <container>`
  (no restart; a re-created container takes the compose value). `nproc` in here
  says 16, not 20. The dev instance takes the same lines when it updates.
- **Three defaults were real leaks** and are overridden in the dev `.env`: the
  workspace root (would have exposed this repo, its `state/`, and every other
  project's `.env`), `X056_INTERACTIVE_PROJECTS` (the owner's `~/.claude`
  transcripts, read-only), and the deploy lock (a fixed name, so either instance
  could block the other's deploys for a minute at a time).
- The dev checkout lives **outside** the shared workspace on purpose — inside
  it, every production session could read its `.env` and token.
- It has **no SSH key** for `ssh valbox` (those live in the per-instance state
  volume) and `X056_HOST_NOTE` is unset, so its sessions are not taught the host
  escape hatch or the nginx sudo.
- Tokens are separate and mutually rejected (verified 401 both directions).
- **The compose defaults were the trap, and are now fail-fast.** They pointed at
  the author's own paths, so an instance that merely *forgot* a variable
  silently mounted the other's: its workspace (which holds that instance's
  `.env`, hence `X056_TOKEN` — and both containers run as uid 1001, so 0600 does
  not help), its account dirs (every account's `projects/` is symlinked into ONE
  shared tree, so that is every transcript, writable), and its
  `~/.claude/projects`. `X056_WORKSPACE_ROOT`, `X056_ACCOUNT_{A,B}_DIR`,
  `X056_INTERACTIVE_PROJECTS` and `X056_PANEL_PATH` now use `:?` and refuse to
  start unset. Production pins them explicitly and renders byte-identical.
- The dev instance's workspace is `poc-ahu-ai`, not the whole tree: its devs get
  the OCR worktrees, the chatbot and that programme -- plus **`ahu-codebase`**,
  bind-mounted INSIDE that root at `poc-ahu-ai/ahu-codebase` (on the dev `x056`
  container and its dind, same path) by `/home/efran/x056-devs/compose.override.yaml`.
  Inside the root because `resolveCwd` refuses any project outside
  `X056_WORKSPACE_ROOT`, and widening the root to the whole tree would hand
  devs this repo's `.env`. Compose merges the override on every `up`, so dev
  deploys keep it. On the host that path is an empty directory (the mount only
  exists in the containers); prod's discovery ignores it. The mount includes
  `epasti/pasti-api/.env` (real DB passwords) -- the owner chose to include it.
- **One isolation break is deliberate**: dev's container is attached to
  `x056-remote-control_default` so its `codegraph` MCP server can reach THIS
  instance's knowledge service at `x056-remote-control-dind-1:8421`. Its devs can
  therefore `wiki_search` every project's memories and the code graph. Chosen
  over standing up a second indexer; undo with
  `docker network disconnect x056-remote-control_default x056-devs-x056-1`.

## Code graph (`codegraph` MCP server)

This repo is indexed as a call graph, exposed to every Claude account as the
`codegraph` MCP server. Use it for **"what calls this / what breaks if I change
this"** — questions ripgrep answers only as line numbers you then have to read.

- **Graph id: `cg-t54lyf43`** — every tool needs it as `code_graph_id`, and there
  is no tool that lists graphs, so take it from here.
- Tools: `code_search`, `code_explore`, `code_callers`, `code_callees`,
  `code_impact`, `code_node`, `code_files`, `code_status`.
- It indexes **committed `main`**, not your working tree — uncommitted edits are
  invisible to it. Re-indexes itself every 10 min; force one with
  `POST http://dind:8421/v3/code-graph/sync` (header `x-tdai-service-id: x056`,
  body `{"team_id":"x056","code_graph_id":"cg-t54lyf43"}`).
- Backing service runs on the **dind sidecar** (`x056-codegraph`, port 8421), not
  in this container and not on the host — so it survives gateway deploys. It holds
  no API key and makes no outbound calls. Ops notes: `docs/codegraph.md`.

### Cross-project memory search

The same server also indexes **every project's auto-memory files** as a wiki, so
you can search memories from projects other than the one you're in — the
auto-memory injection only ever gives you the *current* project's.

- **Wiki id: `wiki-h0cbwx1t`** (`wiki_search`, `wiki_read`, `wiki_list`,
  `wiki_graph`). 368 memories across 23 projects.
- Reach for it when a problem smells like one already solved elsewhere —
  deployment, auth, e2e, dind networking. Your own project's memories are
  already in context; this is for the other eight.
- It is a **mirror**, refreshed by `node scripts/codegraph-sync-memories.mjs`
  (idempotent). Edits to memory files do not appear until that runs.
- Search is lexical (BM25 + a distinct-term-match re-rank), not semantic — so
  name things concretely. Two or three specific words beat a sentence.

## Accounts are a fleet — keep them identical

The Claude accounts are **`a`, `b`, `f`** and the ChatGPT ones `d`, `e`, `g`, `h`, `j`, `k` (2026-09-29; `accounts.json` is the truth -- this list goes stale). Note
that account **b lives at `/home/efran/.claude-x056-b`**, a HOME path — it is
live, not stale. `~/.claude-x056-a` is no longer an account, but its
`projects/` holds every account's transcripts (all `projects/` link there). Reading plugin state from
the wrong one is an easy and repeated mistake; take the truth from
`/app/state/accounts.json`.

**Never launch `claude` or `codex` directly against a live account's config dir
for a probe or a check.** Starting the CLI can refresh the OAuth token, and a
refresh rotates the refresh token; a launch that exits or is killed around that
moment can leave the account holding a dead token, and the next start clears it
("OAuth session expired and could not be refreshed"). Account `f` was signed out
this way on 2026-09-29 around a series of short `--advisor` launch checks. Probe
with a scratch config dir, or through the gateway, which owns the accounts.

Anything per-account must be applied to **all** of them, or it fires only when
failover happens to land on the right one — which reads as "randomly broken":

- **Plugins / MCP servers** — use the panel or the API, never the `claude` CLI
  directly; `PluginManager` and `McpServerManager` fan out across every account
  **of a provider**. Codex speaks the same plugin/marketplace format as Claude
  (verified: `codex plugin add code-review@claude-plugins-official` installs
  from the real Claude marketplace), so the same plugin id means the same thing
  on both — but into Codex's own accounts, with `add`/`remove` instead of
  `install`/`uninstall`, and with no enable/disable. The plugins popover has a
  Claude / ChatGPT switch; every plugin route takes `provider`.
- **MCP servers are on Codex too** — `codegraph`, `Obscura`, `midtrans-docs`
  and Context7 (which registers its own server on install) on every Codex
  account, 3/3 synced. Two things are NOT replicable and never will be through
  the gateway: `claude-design` (Anthropic first-party, bound to a Claude
  login), and the **claude.ai connectors** (Valid Recruitment, Canva, ClickUp,
  Gmail, Calendar, Drive, …) — those live in the claude.ai account, not in any
  config dir, and reach only Claude sessions. The gateway's own `x056` server
  is per-turn config on both providers. Codex's `mcp add --url` has no header
  flag, so an authenticated http server is written into `config.toml` directly
  (`[mcp_servers.X.http_headers]`), which `mcp list` and `mcp remove` round-trip.
  **To prove a Codex account's servers load without spending a credit:**
  `codex app-server` → `initialize` → `thread/start` → `mcpServerStatus/list
  {threadId}` returns every server with its tool count and auth status
  (`bearerToken` = the header authenticated; `notLoggedIn` = the server wants
  its own login, as Context7 does; `unsupported` + 0 tools = dead upstream, as
  midtrans-docs is on both providers). It works even when the account's own
  ChatGPT token is revoked, because MCP init does not touch OpenAI auth.
- **Opt-in flag files** (e.g. `.i-have-adhd-always`, resolved by hooks through
  `$CLAUDE_CONFIG_DIR`) — `POST /api/accounts/flag {flag, on}`. Note `$HOME/.claude`
  is only the fallback when `CLAUDE_CONFIG_DIR` is unset, which it never is here,
  so touching `~/.claude/...` does nothing.
- **Claude Design** needs a per-account grant, and it is **not** the login you
  would guess. Two different things:
  - `/design-consent` (`POST /api/accounts/design-consent`, or the panel's
    **Grant design access**) is what the `mcp__claude-design__*` tools check.
    Without it every call returns *"the user hasn't granted this — run
    `/design consent`… (it can't be approved automatically in this permission
    mode)"*. That last clause is the trap: turns run with
    `--dangerously-skip-permissions`, so the prompt can never fire and the grant
    must be made out of band. It is non-interactive — a plain `claude -p`.
  - `/design-login` (panel: **Claude Design login**) is design-*system* access
    for `/design-sync`, and is interactive-only, hence the PTY in
    `server/design-login.ts`. It does **not** unlock the MCP tools.
  - The grant is server-side per **claude.ai identity**, and the three accounts
    are three different identities — so each sees its own Design projects, and a
    failover changes which projects `list_projects` returns. Sharing one
    workspace across them means adding the others as project members.
- **Skills that get EDITED live in one shared copy: `/app/state/skills/<name>`,
  symlinked from every account's `skills/` on BOTH providers** (Claude reads
  `$CLAUDE_CONFIG_DIR/skills/`, Codex `$CODEX_HOME/skills/`, same SKILL.md
  format -- `skills/list` over `codex app-server` shows them without a turn).
  `writing-style` + `pushback` are installed this way because `/pushback`
  rewrites `rules.json` in place: eight private copies would drift on the
  first complaint. The shared copy is a git repo (the loop commits there).
  Two things bit on install: (1) everything under `/app` inherits
  `"type": "module"` from `/app/package.json`, so the kit's CommonJS scripts
  need a `package.json` with `"type": "commonjs"` in the skill dir; (2) under
  `claude -p` the transcript file does NOT yet hold the final assistant entry
  when the Stop hook fires, so a hook that reads the transcript sees empty text
  and lets everything through -- read `last_assistant_message` from the hook
  input instead (patched in the shared copy, commit a5ed053). Verified live:
  a stiff paragraph on haiku was blocked once, rewritten, and passed 100/100.
- **Hooks are per account** (`<configDir>/settings.json`, NOT `~/.claude`),
  so a kit's `install-hooks.js` cannot be run as-is; merge its snippet into
  every Claude account with the shared absolute path. Codex (0.156.1+) now has
  stable hooks too (PreToolUse, PostToolUse, SessionStart, ...), but this kit
  is not wired into them -- there the SKILL.md instruction is the
  enforcement. `WRITING_STYLE_HOOK=off`
  disables both hooks for a process.
- **A newly onboarded account** is provisioned automatically to the fleet's
  baseline (`server/provision.ts`), design consent included. A Claude account
  also gets `cleanupPeriodDays` (the fleet's highest, never below 365) and the
  fleet's `hooks` in its `settings.json` when it has no `hooks` of its own. A shared skill
  is provisioned as the SAME symlink, never a copy. `GET
  /api/accounts/baseline` shows that baseline and which accounts lag; `POST
  /api/accounts/provision` re-applies it.

- **Availability loop, age rule, self-healing (2026-11-23).** Usage probes
  used to run only when something polled `GET /api/accounts`, so a reading
  could age with nobody looking and routing kept acting on it.
  `server/usage-probes.ts` (`UsageProbes`) now owns the readings, TTL (Claude
  90 s, Codex 5 min), backoff and in-flight dedupe for both the route and
  `server/availability-loop.ts`, which ticks every 60 s (first tick 15 s after
  boot): the STALEST due account of each provider, one probe at a time, at most
  one Claude and one Codex spawn per tick. An account whose limit ended after its
  last reading (stored `until` or a window reset) is due at once (recovery
  check). Skipped: paused, signed out, `notReadyReason` (Codex indexing),
  backoff, a live Codex process pushing limits. `X056_AVAILABILITY_LOOP=off`
  stops it; under vitest or the browser fixture it needs `=on`.
  **Age rule** (`QUOTA_MAX_AGE_MS`, 4x TTL: Claude 6 min, Codex 20 min): a 100%
  reading older than that no longer benches an account (`quotaLimit`,
  `explain`), it is "recheck me". A stored `limited` from a real limit event
  holds until its `until`. **Self-healing**: `unauthenticated` is cleared by a
  successful usage probe (credentials still present) and by a completed turn
  (`AccountRegistry.markProven`, also clears `unknown` and an estimated or
  elapsed `limited`; a real future limit stays while the reading says 100%). A
  real sign-out (no tokens) stays, since its probe never runs or fails. Codex
  `AUTH_RE` no longer matches a bare "401" or "sign in". Ledger: a row with a
  `notReadyReason` reads Preparing even when ok; rows carry `skipReasons`
  (router `explain()`), shown in the detail as "Not used because".
  **Idle (2026-11-24)**: a Claude account whose access token's own `expiresAt`
  is past is resting, not failing (only a running CLI renews it, so the usage
  endpoint would 401 for as long as it is unused). `UsageProbes.idle` reads the
  credentials file (`accessTokenState`), makes no call, drops any stored auth
  failure/backoff, and the loop skips it; the first turn that renews the file
  makes it due again. Rows carry `idle: true` (old reading and age kept, no
  `quotaError`); the Ledger says "idle · usage read on next use".
  **Test sign-in**: an account stored `unauthenticated` that still holds a
  refresh token gets `canTestSignin`; `POST /api/accounts/test-signin {name}`
  (operator only, one at a time) runs one haiku turn (`server/signin-test.ts`,
  `--no-session-persistence`, 180 s, never killed earlier). A result or a limit
  text proves the login (`markProven` / `markLimited`); an auth failure keeps it
  out; anything else changes nothing. Manual only, logged as `account_signin_test`.
  **Expired login = signed out**: `refreshTokenExpiresAt` in the past makes
  `effectiveState` unauthenticated and `explain()` say "Login expired: sign in
  again", derived from the credentials file (never written to accounts.json, a
  re-login clears it). Rows carry `loginExpired` / `loginExpiredAt`, no idle, no
  Test sign-in.

- **Login expiry warning (2026-11-13).** A Claude login ends when its OAuth
  REFRESH token reaches its lifetime; the CLI then empties the tokens in
  `.credentials.json` and the account is signed out (j and n, 10-12 Nov).
  `src/login-expiry.ts` reads `claudeAiOauth.refreshTokenExpiresAt` straight
  from that file (read-only JSON, never launches the CLI, cached 60 s per
  account); `GET /api/accounts` rows carry `loginExpiresAt` / `loginDaysLeft`
  and the panel shows "Signs in again by <date> (N days)" (amber at <= 10
  days). `server/login-expiry.ts` ticks at boot + 15 s and every 30 min and
  emits ONE `login_expiry` event per Claude account per threshold (10, 3, 1
  days, expired-with-tokens-still-present), remembered in
  `state/login-expiry.json` and reset when the expiry moves forward (a
  re-login). `noticeFor`: normal at 10, urgent `needs_you` at <= 3, link
  `/?accounts=1`. Paused and unauthenticated accounts are skipped.
- **Codex models reach plans at different times, so failover checks.** The
  catalog is server-side, per account AND per `client_version`: GPT-6.1-Sol
  (2026-09-29) was offered only to client >=0.159.0 and only to the Pro
  account (`e`); the Business/ProLite accounts still listed GPT-6-Sol. The
  picker merges every account's `models_cache.json` and drops a model once
  any account offers its successor (`SUCCESSOR` in
  `src/codex-model-policy.ts`; saved `gpt-6-sol` / `gpt-5.6-sol` map forward).
  Each Codex turn then re-checks the account failover actually picked
  (`codexTurnForAccount`, in `SessionManager.turnStarter`): an account without
  the model runs its newest predecessor, effort clamped, and the panel shows a
  `model_fallback` banner. A new model: bump `@openai/codex` in the
  Dockerfile, add it to `SUCCESSOR` and the panel's `LEGACY_MODEL_IDS`, price it
  in `transcript-stats.ts`.

- **Persistent effort (Codex, 2026-12-14, owner).** GPT-6.3-Astra's catalog
  lists the effort `persistent` ("Keep working on long-running tasks": one task
  for up to 24 hours, the model managing its own time). It is a MODE, not a
  level: offered only for models whose catalog lists it (panel "Persistent",
  the MCP guard, `send_message`), never a Jev candidate, a saved `persistent`
  is never overridden by a pick (neither effort nor model), and a fallback to
  a model without it runs that model's default effort (not `max`). No gateway
  watchdog limits a turn's length, so a persistent turn can hold the deployer's
  idle wait for its whole run.
- **Speed (ChatGPT only, 2026-10-09).** `Conversation.speed` (`fast` | `ultrafast`,
  absent = off) is saved beside model/effort (`/api/conversations/preferences`,
  `send_message {speed}`, queue items and approvals keep it; an explicit `off`
  beats the saved one; a Claude conversation refuses it, since Claude's fast
  mode bills usage credits). It rides on every Codex `turn/start` as
  `serviceTierForTurn` (`priority` = Fast, `ultrafast`; `default` when off, so
  a thread tier is never left stuck) and as `-c service_tier=` on the one-shot
  path. It is NOT process identity, so toggling it never respawns. Tiers come
  from each account's `models_cache.json` `service_tiers`; Ultrafast is on the
  highest plans and only on models whose catalog lists it (GPT-6.3-Astra has
  Fast only). `turnStarter` runs
  `codexSpeedForAccount` on the account AND the model the turn really runs on
  (after the model fallback and a Jev pick): Ultrafast steps down to Fast, Fast
  to off, with a `speed_fallback` event and banner, and a tier the catalog does
  not list is never sent. The panel's Speed row (model popover) shows only the
  tiers the selected model offers on some account; `/api/models` carries
  `tiers` with the account names. Not shown in the agent tree yet.

## Background work SURVIVES a turn (persistent sessions)

Turns used to be one `claude -p` process each, so "the turn ended" and "the
process died" were the same event — background shells, backgrounded agents and
the `Workflow` tool were destroyed the moment the model stopped talking.
(Ordinary subagents never were: a Task call runs *inside* the turn and blocks
it.)

`src/persistent.ts` keeps **one long-lived process per conversation**, fed a
message per turn over `--input-format stream-json`. A turn now ends at the
`result` event, not at process exit.

- **It slots in without touching failover.** `runSession` drives turns through
  `startTurnFn(opts) -> TurnHandle` and only asks three things of a handle:
  stream events, say when the turn is over, stop it. `PersistentTurns` implements
  that over a shared process, so `src/failover.ts` is unchanged.
- **Failover works because `kill()` really ends the process.** On a usage limit
  the loop kills the handle and re-enters with the next account's configDir,
  finds no live process for that pair, and spawns one with `--resume`. Verified
  against the real CLI: a second process resuming the same id recalls the first
  one's context.
- `interrupt()` sends the CLI's `control_request`/`interrupt` rather than a
  signal — the turn stops, the process lives, and it is usable immediately after.
- **Identity is what the CLI fixes at spawn, and the transport decides**
  (`Transport.identity`). Claude bakes model and effort into argv, so a
  different model keys to a different entry and respawns. Codex sends model
  and effort on every `turn/start`, so they are NOT identity there -- keying
  on them opened a second app-server on the same thread when the effort was
  changed mid-conversation, and the first still held the rollout: `thread
  already has an active writer`. Both key on configDir, the **conversation
  id** (`TurnOptions.conversationId`, the gateway's own, constant), the MCP
  config and the system prompt. NOT `sessionId`: for Codex that is the
  gateway's id on the first turn and the thread id on every resume, so a key
  built on it never matched the first turn's process again -- every Codex
  conversation collided with itself on its second turn, four times in a row,
  live, while the idle first process sat in the pool holding the thread.
  Steer, interrupt and the working indicator look entries up by the same id.
- **Switching a Claude model and back must not reuse the first process.**
  Model is identity, so sonnet -> opus spawns a second process; opus ->
  sonnet then found the FIRST one by key, whose context never saw the opus
  turns. A process is stale once a sibling of the same conversation started a
  turn after it (`isStale`): it is never reused -- destroyed if idle, moved to
  a `#retired:N` key if still working -- and a new spawn destroys its idle
  siblings (`retireSiblings`). Jev on Auto made this routine.
- **A Claude conversation that is still working keeps ONE process too
  (2026-10-12).** A Jev effort pick (high, then the saved xhigh) keyed a
  new process while the first still ran background agents: two writers on
  one transcript (it forked), and the old process, woken by its own agent,
  never saw the user's message and told them "another instance of this
  conversation" had it. Now `startTurn` runs the turn ON the conversation's
  active process (busy, tasks running, or mid-reply; never a stale one) and
  `onHeld` logs it; `launch()` asks `heldIdentity()` first and, when held,
  skips the picker, runs on that process's model/effort/advisor and emits
  `identity_held` (one line in the chat) if the saved choice differed.
  A model change once nothing runs still respawns. **Mid-reply** (`queryOpen`:
  a top-level assistant/stream event since the last `result`, silent less
  than the working grace) holds a new prompt (`deferred`) until that reply's
  own `result`, which never ends the new turn; a Stop meanwhile drops it
  unsent. **A panel steer with no gateway turn running becomes a tracked
  turn** (`/api/steer` answers `{started: true}`), and a human steer closes
  a pending ASK question (`question_answered`). `background_state` carries
  `agents` (top-level agent tasks, workflows included) and `shells` (other
  top-level tasks); nested tasks are not counted. The agent tree's latest
  turn is open-ended, so agents launched after it ended show there.
- **Hold and retire use ONE predicate (2026-10-29, incident d3d950c5).**
  The hold ignored the 2-minute output grace and the sibling retire honoured
  it, so a process that had written 2 s before a Jev effort change was
  neither held nor killed: two processes on account d wrote one transcript
  for ~3 minutes. Both now ask `hasInFlightWork` (busy, a reply open, a
  main-thread `tool_use` with no `tool_result` yet -- never timed out, a
  silent `sleep 300` counts -- or a live top-level task); every other sibling
  is killed at a new spawn, grace or not. An identity change never kills a
  process with a tool call in flight or a background task still running;
  the turn is held on it instead. Eviction and the TTL keep the grace. The
  price: a reply thinking silently with no tool and no task in flight is
  killed by an identity change (the new process resumes from the
  transcript) -- one lost reply instead of two writers. A notification for
  a task the process never saw start is NOT a wake: `task_notification`
  carries no nesting fields, so that would also catch nested tasks and hold
  ordinary prompts for 3 minutes (tried and reverted).
- **The real ending of background work and autopilot (2026-10-12).** A turn
  often ends "agents launched"; the summary and the ASK question come later in
  the reply a finished task WAKES. That reply was stripped of its ASK and
  ignored, and the settle notice quoted the turn's own text. Now the manager
  watches a Claude conversation's out-of-turn events after its turn
  (`afterTurns`, `observeIdle`) and the completion gate calls `onSettled`:
  a woken reply with an ASK becomes the question card (no done notice), one
  without becomes the notice text, and work that never got a reply after its
  last task gets ONE recap turn (sender kind `recap`, origin `recap`, tier
  normal; only after a human-origin turn, never after a recap, not while a
  turn runs, a queue item waits, a question is pending or autopilot is armed).
  **The silent gap**: after a top-level `task_notification` the model thinks
  without writing (no partial messages), so `ProviderActivity.waking()` keeps
  the conversation active for up to `WAKE_WINDOW_MS` (3 min) until the woken
  reply's result; the pool holds a new prompt through it, and
  `startDeferWatch` releases a held prompt if the wake never comes.
  **Autopilot** records the questions its steps asked (`AutopilotEntry.questions`,
  the final step's included) and, on `done` / `exhausted` only, sends one
  recap turn after the advisor review and background quiet, re-asking them;
  the end notice is then quiet. A boot-time entry with no steps left is
  disarmed as `exhausted` (it used to stay armed forever).
- **A Codex thread takes ONE writer, so a Codex conversation gets one
  process.** codex 0.159 holds `<CODEX_HOME>/thread-writer-locks/<thread>.lock`
  (an flock) for the life of the app-server that opened the thread. A helper
  toggle changes the identity (team/advisor -> system prompt, `codexConfig`),
  so a new process spawned while the old one, still inside its working grace,
  held the lock: every turn failed in 400 ms with "thread ... already has an
  active writer" (seen live 2026-09-30, twice, 22 s apart). The Codex
  transport is `singleWriter`: before a spawn, every other process of that
  conversation is killed, working or not (an account switch included, where
  the locks are in different homes but the rollout is the same file). A
  killed process can hold its lock for a moment, so a resume refused that way
  is retried (`WRITER_RETRIES` x `WRITER_RETRY_MS`, 5 x 1 s) before it fails.
- **Resume WITHOUT the history, and read the stream in linear time.**
  `thread/resume` puts the thread's whole history in `thread.turns` unless
  `excludeTurns: true` (1.8 MB reply for a 7 MB thread, 4 KB with it); the
  gateway only reads the id. For the 802 MB UAT thread that was hundreds of
  MB on ONE line, and `onData` re-split its growing buffer on every 64 KB
  chunk -- quadratic -- so the gateway spent 94% of its CPU there and every
  request, helper toggles included, took 4-8 s (CPU-profiled live via
  `kill -USR1` + the inspector, 2026-09-30). Every new Codex process on a big
  thread (deploy, helper toggle, failover) re-triggered it. Now resume sends
  `excludeTurns`, and `onData` splits only a chunk that holds a newline, with
  a `StringDecoder` so a multi-byte character across two chunks survives.
- **A failed handshake frees its slot.** A Codex process whose thread could
  not be opened is alive but can never take a prompt; left in the pool it
  swallowed the NEXT turn (parked as `pendingPrompt`, five minutes of
  "working…" with no output). A turn that ends before the process was ever
  ready now destroys the process, so the next turn respawns.
- **A turn ending is NOT the process going idle**, and conflating the two killed
  a real session. After `result` a finishing background task wakes the model and
  it keeps working; the pool marked the entry idle, and the next conversation's
  `startTurn` evicted it — SIGKILLing a process 0.6s after its last write.
  Eviction and the TTL now key off `lastOutput` (any stdout, turn or not) with a
  2-minute grace, never off turn recency. If everything is working the pool runs
  over its cap rather than destroying live work.
- **Out-of-turn events reach the panel** via `onIdleEvent`. The turn's `onEvent`
  feeds the failover classifier and must stop at `result` — handing a finished
  turn's classifier a limit verdict is meaningless — but the UI still needs the
  work. Before this, 28 seconds of real work went only to the CLI's own
  transcript and the conversation simply looked dead.
- **Claude Code 2.1.333+ / 2.1.341+ (2026-12-14).** stream-json carries
  `keep_alive` lines: every Claude reader drops them, and the pool stamps
  `lastOutput` per real line (never for a keep_alive, whole or still
  buffering), or every idle process would look working forever and the
  deployer would never see idle. And `claude -p` stops before continuing
  another account's session unless `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`
  (or `--allow-account-switch`): failover IS that, so every Claude spawn gets
  the variable through `claudeSpawnEnv` (src/turn.ts) and the Dockerfile ENV.
  Env only, never argv: argv is process identity. Neither was verified
  against a live CLI.
- **Claude Code 2.1.354: Opus 5.6 + Sonnet 5.6 (2026-12-22).** The aliases
  moved: `opus` = Opus 5.6 (`claude-opus-5-6`), `sonnet` = Sonnet 5.6
  (`claude-sonnet-5-6`); `haiku` = Haiku 5.5, `fable` = Fable 5.2. Both new
  models: 1M context, default effort medium, low..max. The panel and iOS
  label them "Opus 5.6" / "Sonnet 5.6" (values stay the aliases); a saved
  full id `claude-opus-5-5` / `claude-sonnet-5-5` is NOT remapped and keeps
  running 5.5. Priced in `transcript-stats.ts`; `CLAUDE_DEFAULT_EFFORT` knows
  both. The advisor rule (Fable main -> `fable`, else `opus`) still holds,
  since `opus` is now Opus 5.6. CLI 2.1.347+ shows the account-switch prompt
  in more cases, so a RESUME now also carries `--allow-account-switch` in
  argv (`accountSwitchArgs`, src/turn.ts; both Claude paths; never on
  `--session-id`; kill switch `X056_ALLOW_ACCOUNT_SWITCH=off`); the env var
  stays. The pool key does not include the flag, so it causes no respawn.
  Also since 2.1.347, `~/.claude` instructions are not loaded when
  `CLAUDE_CONFIG_DIR` is set (checked 2026-12-22: no account relies on them).
- **The aliases are pinned (2026-12-22).** `CLAUDE_ALIAS_PINS` (src/turn.ts,
  through `claudeSpawnEnv`) sets `ANTHROPIC_DEFAULT_OPUS_MODEL` /
  `ANTHROPIC_DEFAULT_SONNET_MODEL` on every Claude process. Chat 88e2fe1d had
  "Opus 5.6" selected and ran `claude-opus-5-5`: the CLI resolved `opus` to
  5.5 for that whole process, a new worker included. It was the first process
  on account n after the CLI update; later ones on n got 5.6. The cause is
  UNKNOWN: about 20 scratch runs (old cached flags, account switch, expired
  token, fast mode) all gave 5.6. Env only (not identity), a full id still
  runs as asked, an explicit env value wins. **A new Opus or Sonnet: bump the
  pins with the panel labels** (`test/claude-model-pins.test.ts` fails if they
  differ). A continued OLD subagent keeps the model it was started on, so 5.5
  there is normal. To see what was really asked for, read `params.model` on
  the transcript's `api-request` rows.
- **Boot must stay quick: the recovery report is indexed (2026-12-22).**
  `projectSpacesRecoveryReport` runs in the `SessionManager` constructor,
  before the server listens. It scanned every memory source version once per
  source; at 94k sources that held the gateway down for 12 minutes (10:28 to
  10:40 WIB), and cron jobs due in the gap were skipped, one-offs included
  (`CronScheduler` never catches up). Lookups are Maps/Sets now: 19.5 s on a
  copy of the live data under heavy load, same output. Never add a per-row
  scan there.
- Bounded: `X056_PERSISTENT_TTL_MS` (30 min without output) and
  `X056_PERSISTENT_MAX` (6 live; was 4, below the number of conversations
  actually in play). Eviction skips anything still **working** and never the
  session whose turn is starting — with no output yet it is LRU's first pick,
  and it killed itself between spawn and first write. A turn whose process dies
  before `runOn` has nothing to resolve it, so it hangs forever and a stop
  cannot clear it: the abort path waits on the same promise.
  `X056_PERSISTENT=off` restores a process per turn, for BOTH providers.
- **Live streaming (Claude only).** Both argv builders pass
  `--include-partial-messages` (kill switch `X056_PARTIAL_MESSAGES=off`) and
  `--permission-prompts none` (CLI 2.1.259+, insurance on top of
  `--dangerously-skip-permissions`: a prompt is denied, never hangs;
  `X056_PERMISSION_PROMPTS=off` omits it). The CLI then emits `stream_event`
  lines. They go ONLY to `TurnOptions.onDelta` (the pool's `deltaSink`, or the
  one-shot wrapper): never the turn sink, so the failover classifier, metrics,
  tap, turn-results and the idle limit watcher never see them; they still
  count as output (`lastOutput`, `queryOpen`, activity) and are parsed once.
  `src/stream-delta.ts` keeps main-thread `text_delta`s (no `parent_tool_use_id`,
  no tool-input or thinking deltas) and `DeltaCoalescer` joins them to at most
  ~10 events/s. The manager emits `assistant_delta {sessionId, projectId,
  messageId, blockIndex, text}` through `emitTransient`: subscribers only,
  never the journal, replay buffer, read-state, push or live activities. The
  panel grows one plain-text `.msg.live-stream` bubble, replaced by the real
  `assistant_text` (or removed at `session_done`/`session_error`); a reload or
  a second tab just shows the final message. iOS ignores the unknown kind
  (`default: break`).
- **Codex has the same thing, over `codex app-server`.** `codex exec --json`
  has no streaming input, so Codex used to be one process per turn. The app
  server is JSON-RPC on stdio with the primitives the pool needs — `thread/start`,
  `thread/resume {threadId}`, `turn/start`, `turn/steer {expectedTurnId}`,
  `turn/interrupt {turnId}` — verified live on 0.153.4 (thread → turn →
  completed in 3.1s; `thread/resume` picks up a thread `exec` created, with its
  original model). So `PersistentTurns` is one pool over a **`Transport`**
  (`src/persistent-transport.ts`): the Claude one is the old inline code
  verbatim; the Codex one (`src/persistent-codex.ts`) **translates** every
  app-server notification into the flat `exec --json` shape the codex adapter
  was written against, so `classify`/`toActivity`/`captureSessionId` run
  unchanged. The manager runs two pools, one per provider.
  - The Codex handshake can complete **synchronously inside `spawn()`**, before
    `runOn` has attached a sink — events from that window are held and replayed
    once the turn is wired, and a handshake that fails there settles the turn.
    That hold is scoped to the pre-first-turn window only: widening it leaked a
    between-turn Claude event into the next turn's classifier.
  - **Live-verified on 0.153.4, real process, real account:** a `gpt-6-astra`
    turn completes through the pool (6.2s, "OK"); a second turn reuses the same
    process and thread with no re-handshake; `turn/steer` sent 4s into a turn is
    answered *inside* that turn (one `turn.completed`); `turn/interrupt` stops
    a turn in 0.1s as `turn.failed {status:'interrupted'}` (classified
    `irrelevant` — not a limit, so no failover), the process survives, and the
    next turn runs on it. An account that is out of credits fails the turn with
    `turn.failed`, classified as a limit.
- **Codex rollouts live in ONE shared store, or failover cannot resume.**
  Codex files each thread under `$CODEX_HOME/sessions/` and `thread/resume`
  looks it up THERE: an empty home answers `no rollout found for thread id …`
  (verified on 0.153.4, and the converse: a home whose `sessions/` merely
  links to another's resumes that home's threads, preview and all). Claude
  gets this for free from the symlinked `projects/` tree; Codex did not, so a
  limit on `g` re-entered on `h` with a thread `h` had never seen and the turn
  died 300 ms later. `server/codex-sessions.ts` links every Codex account's
  `sessions/` to `state/codex-sessions/` -- at boot for the accounts that
  exist (their rollouts are moved in first; a name already present is the
  same thread and is never overwritten) and again at onboarding, before the
  first turn.
- **A NEW Codex account's first start indexes the whole shared store, and a
  gateway timeout mid-index wedges the account.** codex 0.153 runs a one-time
  "state db backfill" the first time a CODEX_HOME starts; with `sessions/`
  linked to the shared store that is every rollout on the gateway (1.6 GB, 127
  files on 2026-09-17). The gateway's spawn timeouts (15 s for the usage probe,
  30 s for a turn) killed it part-way, which left `backfill_state.status =
  'running'` in the account's `state_5.sqlite` with no process behind it; every
  later start waited 30 s for that phantom and exited 1, so each turn on the
  account failed after exactly 30 s with `error: null` and the panel showed
  "Not checked · Usage temporarily unavailable". Seen live on account `j`,
  and again on `g` after a re-login (2026-09-30): 3.5 GB, 205 threads.
  **The app-server answers nothing, `initialize` included, until the index is
  done** -- measured in a scratch home: 224 s -- and each killed start begins
  it again (`backfill_state = running`, no watermark). `prepareCodexHome`
  (`server/codex-sessions.ts`) holds ONE app-server open until `initialize`
  answers, then closes stdin so it exits on its own; meanwhile the router
  skips the account (`notReadyReason`, "Indexing the shared session store").
  Onboarding runs it, and boot runs it for any home whose newest
  `state_N.sqlite` says the backfill is unfinished (`codexHomeIndexed`), so a
  swap mid-index heals itself. It used to be `codex migrate-rollouts --apply`,
  which on 0.159 is a different migration (legacy sessions to paginated
  history) and never finished this index.
  **A killed start leaves a phantom that blocks every later one**, the
  preparing app-server included: "state db backfill is running ... waiting up
  to 30s" then "timed out waiting for state db backfill ... (status:
  running)", exit 1 (reproduced from g's state in a scratch home -- the first
  boot-time prepare died exactly so). So a home whose index is unfinished gets
  its `state_N.sqlite*` set aside (`setAsideCodexState`, renamed
  `.unfinished-<ts>`, the other sqlite files untouched) before the prepare:
  it has never served a turn, so the file holds only a partial index. The
  likely phantom-maker, the 15 s usage probe (`fetchUsage`, which spawns an
  app-server and kills it), now refuses a home that is indexing.
- **A thread whose first turn died has an id but no history, and used to wedge
  the conversation.** `thread/start` assigns the id at once but writes no
  rollout until a turn runs, so a 401, a limit or a swap on the first turn
  leaves a `providerSessionId` that every later `thread/resume` refuses --
  in 400 ms, with a reason the panel never showed. Seen live across a
  re-login, a failover AND a deploy on one conversation. The transport now
  answers that exact error with a fresh `thread/start`, once: `thread.started`
  carries the NEW id (the manager stores it), a `thread.reset` event is logged
  and the panel says "no saved history for this thread -- started a fresh
  one". With the shared store above, "no rollout found" means no history
  anywhere, so nothing is lost. A second miss is final.
- **A Claude conversation whose transcript is gone continues in a fresh
  session (2026-10-29).** `claude -p --resume <id>` with no
  `projects/<encoded cwd>/<id>.jsonl` answers "No conversation found with
  session ID" in an error `result` that has `errors[]` and no `result`
  string, so every turn failed in about a second as `exit code 0` with
  `error: null`. The obscura "Mobile" chat stopped this way on 2026-10-28,
  most likely because of Claude Code's own 30-day transcript cleanup (no
  account sets `cleanupPeriodDays`): any conversation idle that long would
  hit it. Before a resuming Claude turn, `launch()` calls
  `checkClaudeTranscript` (`src/claude-transcript.ts`). If the file is at the
  expected path, nothing changes. If it is under another project dir (one
  level deep, never a recursive walk), it is symlinked into the expected
  path, together with its `<id>/` subagents dir, and the event is
  `transcript_relinked`. If it is nowhere, the turn starts a NEW session id
  (`--session-id`). That id is stored as `providerSessionId`, which
  `runSession` now honours for Claude. The CLI alone receives a bounded recap
  from the conversation journal (last 20 messages, 600 chars each, 12k
  total), and `stripMemoryContext` strips it from readback. The journal holds
  only the prompts the gateway dispatched, with no assistant text, so older
  replies are lost. The chat shows one `session_reset` notice, live and on
  reload. The check fails open: it is skipped when there is no `projects/`
  tree, the path is over-long, a read fails, or the conversation still has a
  live process. Separately, a Claude failure now carries the CLI's text:
  `failureText` reads `errors[]`, and both spawn paths pipe stderr (still
  forwarded to the log) and, for Claude only, use its last line when the
  stream gave no reason. `session_started` keeps the `resume` the caller asked
  for and adds `freshSession: true`. Delegates call `runSession` directly and do not get the check yet.
- **codex-cli 0.153.4 rollouts carry the text as ITEMS, not message events.**
  There is no `event_msg/user_message` or `agent_message` any more; the user
  and assistant text are `item_completed` items of type `UserMessage` /
  `AgentMessage` (content parts `text`, or `Text` for the agent). The reader
  handles both shapes, deduped per role, or a reload showed the actions and
  the `task_complete` echo and nothing the user had typed.
- **A failed turn reports the stream's own message, not `exit code 0`.**
  Adapters expose `failureText(e)` (Codex: `error`/`turn.failed`/
  `thread.failed` messages; Claude: an error `result`); `runSession` keeps the
  last one as the reason and in the `turn_failed` log row. A persistent
  process does not exit when a turn fails, so its exit code says nothing.
- **The UI must show background work, or it reads as dead.** Every busy
  indicator used to key off `SessionManager.runs` — gateway turns — so a
  conversation whose turn had ended but whose process was still driving a
  browser showed no spinner, no Stop, and no strip entry, while its tool calls
  streamed into the view. `PersistentTurns.workingSessions()` reports which
  processes are producing output and whether a turn is behind it; the manager
  turns the not-busy ones into `backgroundSessionIds` / `backgroundProjects`,
  and the panel spins them **violet** (`--bgwork`, its own variable -- `--amber`
  is the warning colour in a dozen other places) to say "working, but not a
  turn"; a running turn outranks it, so a project row carrying both states
  renders accent. Violet because it is the one hue with no other job here, and
  because no yellow survives light mode: bright enough to separate from
  `--accent` puts it under 3:1 on the sidebar, dark enough for contrast puts it
  back beside the accent hue.
  Stop on one calls `interruptSession()` — interrupt, not abort, so the session
  survives and the next message still lands on the same process.
- What still ends background work: an operator stop, a failover, a container
  swap, or the idle TTL. **Nothing wakes the model when a background task
  finishes** — it collects the output on its next turn.

## Helpers: advisor + agent team + a model/effort picker, combinable

`Conversation.helpers` = `{ advisor?, team?, router?: 'jev' | 'decisions' | 'none' }`,
any combination (`POST /api/conversations/helpers`). The older single field
`decisionMaker` is still read through `helpersOf` and dropped on the first
combined save; `POST /api/conversations/decision-maker` still sets it. They
were exclusive until 2026-09-30 because the owner first asked for "only one";
the thread they come from uses them together, and so do we now.

- **Jev is the DEFAULT picker (2026-10-02, owner).** `router` is what the
  user SAVED; absent = not overridden. `effectiveRouter(helpers,
  jevAvailable)` (`server/projects.ts`, beside `helpersOf`) is the one rule:
  `'none'` -> no picker (the panel's "Your choice", saved explicitly, so the
  default never overrides it), `'jev'`/`'decisions'` -> that one, absent ->
  `'jev'` while Jev is available, else none. Available = a key in
  `state/secrets/typesafe.json` AND credits on the gateway's own meter (synced
  balance minus spend since > 0; never synced counts as available),
  `JevService.availability()`, cached 5 s and cleared by a sync or a metered
  call; `GET /api/jev/status` carries `available` + `unavailableReason`
  (`no_key` / `no_credits`). Everything that acts on the picker goes through
  `SessionManager.routerFor`: the turn's pick, the team line, Auto, the agent
  tree (`helpers.router` there is effective, `savedRouter` the saved one),
  the fork backend's preference. Conversation rows (`/api/projects`, the
  `conversation` event), both helpers endpoints and MCP `read_conversation` /
  `list_conversations` / `set_helpers` report `effectiveRouter` (null =
  none) beside the saved `helpers`. The fork layer's EXISTENCE still depends
  on keys only, never credits: it is in the team's system prompt (process
  identity), so running out must not respawn every team conversation. A key
  with no credits and no saved picker turns Auto into the house default
  (`AUTO_MODEL`), never the CLI default: a panel that believed Jev would pick
  sent `''`. The panel marks Jev "default" ("default while credits last") and
  says "Jev unavailable: no credits" under "Your choice"; clicking the router
  item that is already effective is a no-op (it used to save a `'none'` that
  outlived the outage). The legacy
  decision-maker endpoint's `none`/`advisor` store `router: 'none'`. iOS uses the
  row's `effectiveRouter` (`AppModel.effectiveRouter`); its "Your choice"
  saves `'none'`.

- **Agent team** (`server/team.ts`) is that thread's tree: the main session
  (its own model/effort) plans and decides; **explorer** (reads code,
  read-only), **worker** (bounded edit + tests) and **researcher** (docs,
  read-only) do the legwork at effort **medium** (or what the picker names
  for the turn, below); the advisor is on call if
  on (Claude subagents inherit it); small forks go to the fork layer.
  Nothing is installed into an account. Claude gets the three on argv
  (`--agents` JSON, Opus, part of the process identity so toggling respawns
  with `--resume`); read-only roles use `disallowedTools`, never an allowlist,
  which would also strip the MCP tools. Codex already has built-in `explorer`
  and `worker` roles, so it gets `agents.default_subagent_reasoning_effort =
  "medium"` as thread config (`TurnOptions.codexConfig`, `-c` on the one-shot
  path) and a `default` agent briefed as researcher. Both get the team
  instructions appended to the system prompt. **The brief says WHEN, not just
  how**: a Codex chat with the team on ran a 28-command turn alone
  (2026-09-30), its brief delivered, after 218 solo turns. It now names the
  triggers (unread code -> explorers in parallel, a multi-file change -> a
  worker per part, outside docs -> researcher), says it holds even if earlier
  turns worked alone, and asks for one line naming the spawns (or why none)
  before the first command. Still a prompt: nothing in the gateway forces a
  spawn. **Codex overrides the brief**: 0.159 follows it with its own
  developer message (`<multi_agent_mode>`: "Any earlier instruction enabling
  proactive multi-agent delegation no longer applies. Do not spawn sub-agents
  unless the user ... explicitly ask[s]"), lifted only at effort `ultra` --
  0 spawns in 28 team turns across three chats (2026-10-01). So every Codex
  turn with the team on carries an explicit ask in the USER message
  (`teamTurnLine('codex')`, picker or not): delegate per the brief, or do a
  genuinely small turn (one command, a known one-file edit, a single deploy,
  a direct answer) alone and say why. Claude gets the line with a pick, and
  with a fork backend on EVERY team turn, naming `quick_decision` for small
  either-or forks (2026-10-07: 0 Claude forks vs 113 Codex in a week).
- **With a picker on, it also picks the TEAM's model and effort per turn**
  (2026-09-30): two more questions in the same call (`subagent_model`,
  `subagent_effort`, written whole per lean like the main ones; model only
  when there is a choice), for Jev and OpenAI Decisions alike.
  `applySubagentPolicy` uses the same lean bars, measured from the team's
  own base -- Claude Opus/medium, Codex the main session's model this turn
  at medium -- with no switching gap and no Auto; a missing, off-list, weak
  or (Codex) not-offered pick keeps the base. **Opus high whenever Jev says
  so (2026-12-14, owner)**: the team's effort RAISE bar is the lower of the
  lean's and `JEV_POLICY.teamEffortUpMin` (0.4), and a team that ends at high
  on Haiku or Sonnet runs on Opus ("team high effort runs on opus"; Fable
  stays Fable). Candidates: the main pick's
  model list; efforts low/medium/high on Claude, up to xhigh on Codex.
  **The choice rides in the turn's MESSAGE**, one line before the sender
  marker (`[Agent team this turn: ...]`, `teamTurnLine` + `withTeamLine`),
  never in the system prompt, `--agents` or `codexConfig`: those are process
  identity, and a per-turn value there would respawn every turn (Claude
  losing its prompt cache, Codex the kill-then-resume single-writer path).
  Codex's `spawn_agent` takes `model` and `reasoning_effort` per call.
  Claude's Agent tool takes `model` per call but no effort, so `--agents`
  defines each role three times -- `explorer` (medium), `explorer-low`,
  `explorer-high`, same for worker and researcher -- constant JSON, and the
  line names the variant. `stripTeamLine` removes it wherever a prompt is
  read back (history readers, `cleanMemorySource`: titles, memory,
  `previousRequest`). No line when the picker is off or failed: medium, as
  before. The decision row carries `team`; the chat card shows "Team ·
  Sonnet · High", the terminal `team sonnet · high`, the agent tree the
  picked model · effort and "Jev NN%".
- **Fork layer**: the x056 MCP tool `quick_decision {question, options[2-6],
  context}` -> `POST /api/jev/fork` -> Jev (or OpenAI Decisions when that is
  the picker) as ONE choice question. `confidence >= 0.75`
  (`JEV_POLICY.forkSharp`) is **SHARP** (follow it), else **SPLIT** (the main
  model decides). Only for a conversation whose team is on. Never throws: no
  key, a timeout or an off-list answer is a SPLIT with the reason. Logged in
  `state/jev/forks/<sid>.jsonl`, metered in Jev's ledger, live as `jev_fork`,
  shown in the terminal view as `◇ jev · fork · …`. Live-checked 2026-09-30:
  "which file" with the stack trace naming it = SHARP 100% in 434 ms; retry-vs-
  stop and REST-vs-GraphQL = SPLIT; ~$0.000015 per fork.

- **Advisor on Claude** is Claude Code's own advisor tool: the gateway passes
  `--advisor <model>` (one-shot argv and the persistent transport; it is part
  of the process identity, so toggling respawns with `--resume`). The pairing
  is automatic -- verified on 2.1.280 that an Opus advisor on a Fable main
  model is NOT an error, Claude Code warns and runs WITHOUT it, which would
  look "on" while doing nothing -- so Fable mains get `fable`, everything else
  `opus`, chosen from the model the turn RUNS on, after the Jev pick (it was
  the saved model, so a Fable pick on an Opus conversation ran advisor-less).
  Since CLI 2.1.321 `fable` (main and `--advisor`) resolves to Fable 5.2, and a
  Fable 5.2 main accepts only a Fable 5.2 advisor, which `fable` is.
  Every advisor turn carries `[Advisor on: consult it before committing to an
  approach ..., when stuck, and before declaring done.]` in the MESSAGE
  (`advisorTurnLine`, same mechanism as the team line; `stripTeamLine` strips
  both): the model-driven advisor got 5 calls in 88 turns on some
  conversations. The advice comes back ENCRYPTED (`advisor_redacted_result`); only
  that it happened, and its tokens in the turn's `result.modelUsage`, are
  visible. Never use `/advisor` for this: it writes `advisorModel` into the
  account's settings.json and leaks to every conversation on that account.
- **What the user sees**: a helper button in the composer (✦; a pill naming
  what is on, e.g. "Advisor · Team · Jev") opening a menu: Advisor and Agent
  team are checkboxes, then one radio group for model & effort (your choice /
  Jev / OpenAI Decisions); it stays open so several can be set. Each consultation is an advisor card in the
  chat: Claude's is one line ("Reviewed this step" -- the advice itself is
  encrypted), the ChatGPT advisor's shows verdict, advice and what was done
  with it. Live events `advisor_call` (Claude) / `advisor_consult` (ChatGPT);
  on reload they come back as `role: 'advisor'` history rows (Claude's from the
  transcript, ChatGPT's from the conversation journal).
- **Advisor on ChatGPT** is built by the gateway (`server/codex-advisor.ts`),
  because Codex has none. `TurnWatcher` reads the turn's stream for the same
  three moments -- first plan (`turn/plan/updated`, translated into a
  `todo_list` item), the same command failing twice or three failures in a
  row, `turn.completed` -- max 3 per turn. Codex never calls `update_plan`
  (0 in 550 rollouts), so `plan` never fires; a **checkpoint** trigger
  (`CHECKPOINT_POLICY`) fires after the first agent message + 5 commands,
  then every 25 min or 40 items (>= 5 min apart), its own cap 4 per turn;
  an `adjust` is steered like plan/stuck. A consultation is `codex exec
  --ephemeral --sandbox read-only --output-schema` on the strongest offered
  model (gpt-6-astra, effort high), from a scratch cwd. **`--ephemeral` is
  load-bearing**: without it every consultation writes a rollout into the
  store all accounts share. Mid-turn "adjust" is steered in (`turn/steer`); a
  post-turn "concern" is ONE queued follow-up from sender kind `advisor`, and
  an advisor-started turn is never reviewed again, so they cannot loop.
  ~9 s and ~14.5k tokens per consultation (mostly Codex's own instructions).
  **With autopilot on** (2026-10-01): each turn's verdict (stop phrase,
  budget, pause on failure) is applied to THAT turn's result after
  `session_done`, even when a queued message drains next, so an advisor
  follow-up cannot hide a stop phrase. Autopilot waits for the turn's
  `done` review (`run.pendingAdvice`, cap `advisorWaitMs` 60 s), so a concern
  is queued and drains before the next step. A step is spent when its prompt
  is SENT, never on a tick that found the conversation busy. A plan/stuck
  steer lands only in the turn that produced it (else `too-late`), and an
  advisor steer is not human: it keeps the relay chain and self-message brake.
- **Jev** (TypeSafe AI's System One model, `server/jev.ts`) picks model and
  effort per turn, both providers: one HTTPS call (~0.3 s, ~$0.00003) inside
  the async run, so sending never waits. Applied to that turn only, never over
  the user's saved choice: effort at >=50% confidence, model at >=60%, and a
  Claude model switch at most every 3 turns (it respawns the process and drops
  the prompt cache; returning to the saved model counts as a switch too).
  **The bars are on Jev's confidence scale**, which runs ~0.15 below its top
  probability (0.54 for a 0.69 pick is typical). The first bars (60/80/90%)
  were written as if it were a probability: over the first 24 live picks the
  model confidence never passed 0.70, so no model ever moved (0/24) and
  effort moved 6 times. Rescaled 2026-09-30. A pick is weighed against what THIS turn runs with
  otherwise -- the saved choice -- never against the previous pick: doing
  that called a 71% "medium" "unchanged" and the turn ran on the saved xhigh
  (seen live 2026-09-30). Staying on a model a pick already moved to is not a
  switch, so it needs only the 50% bar. **Going LOWER needs more**: effort
  below the turn's own >= 65%, a cheaper model >= 65% (`effortDownMin`,
  `modelDownMin`) -- a wrong downgrade costs quality and a human round trip, a
  wrong upgrade only tokens. At 60-65% the live downgrades were a mix of right
  (a scheduled status check -> haiku 59%) and wrong (a feature build ->
  sonnet 60%), which is where the down bar sits. **Codex model RAISES need
  0.1 less** at every lean (`leanBars`, `CODEX_MODEL_UP_RELIEF`; medium 50%):
  its model confidence ran at a median 0.42 and 10 of 258 picks moved the
  model. Down bars and Claude are unchanged.
- **Auto model / Auto effort with a picker on = the picker decides**, with no
  confidence bar (`JevDecisionInput.auto`, `(auto)` in the notes). The panel
  sends Auto as `''` instead of resolving it to its house default (else Jev
  would only ever see Sonnet) and labels it "Jev picks" (short: a phone gives
  each select ~100px); the
  conversation stays saved as Auto. A turn starts from what the last routed
  turn ran on, else the house default (`AUTO_MODEL`: sonnet /
  gpt-5.6-terra), and a failed or missing pick runs on that -- never on the
  CLI's own default, which is the frontier model. The Claude switching gap
  still holds on Auto; the lean still changes the questions. With no picker,
  Auto is unchanged (the panel sends the house default). A conversation that
  used Auto before 2026-09-30 is saved as `sonnet`, because that is what the
  panel sent: reselect Auto on it.
- **Lean** (`helpers.lean`, the Low / Medium / High control under the picker;
  absent = medium): which way the picker errs. It changes only the up/down bars
  (`LEAN_BARS` -- low: effort up 65% / down 45%, model up 75% / down 55%;
  high: effort up 45% / down 75%, model up 50% / down 80%; medium = the bars
  above; no effect on Auto) and swaps both questions for a Low / High
  version written whole (`effortQuestion` / `modelQuestion`: COST EFFICIENCY
  vs BEST RESULT), for Jev and OpenAI Decisions alike. Appending a sentence
  instead contradicted "prefer the cheapest model" and barely moved Jev;
  written whole, live 2026-09-30: High took Opus from 4% to 49% on a
  refactor and 11% to 69% on "yes, go ahead" after a big task; Low took a
  refactor's effort from high 58% to medium 65% but left the big-task
  follow-up at high 90%. With no effort saved (and not on Auto) up and down are
  measured from what the CLI runs with (`baselineEffort`:
  `CLAUDE_DEFAULT_EFFORT` -- opus/Opus 5.5 and sonnet/Sonnet 5.5 medium (the `sonnet` alias
  resolves to claude-sonnet-5-5 since 2026-10; plain Sonnet 5 stays high), haiku
  medium (the `haiku` alias resolves to claude-haiku-5-5 since CLI 2.1.293, 1M
  context; Haiku 4.5 took no effort), fable medium (the `fable` alias resolves to
  claude-fable-5-2 since CLI 2.1.321; Fable 5.1 was high), per the model-config docs and the aliases seen in real transcripts;
  Codex: the model's catalog `defaultEffort`), or Low would need the raise
  bar even to pick `low`. A move the ranks cannot place (an unknown
  Codex slug) keeps the plain 60% bar; the "model stays" rule and the
  Claude switching gap are not relaxed; forks and the delegate gate ignore it;
  Fable ranks above Opus. Kept while the picker is off; the panel
  sends it on every full-set save (else toggling Advisor would wipe it);
  `set_helpers` / `send_message` `helpers` take `lean` too.
- **Jev is told the work in progress** (`decisionContext`, built in code):
  project, who sent the message (user / autopilot / delegate reports / ...),
  the previous request and the tail of the previous reply (cleaned of memory
  preambles, protocol blocks, credentials), and the previous turn's size.
  Measured live 2026-09-30: "yes, fix it" after a 48 min / 212-step task got
  effort medium from the message alone and high (69-80%) with the context;
  "and UTC?" after a one-line answer got haiku 95% / low 98% with it. Each pick is a compact card in the
  chat ("Jev · Opus · Medium · Changed this turn") via the conversation
  journal, so reloads keep it. Slow (3 s), failed or keyless = no change. Candidates:
  haiku/sonnet/opus/fable on Claude (Haiku offered again since Haiku 5.5, 1M
  context, owner 2026-10-09, but **never at effort low** (owner 2026-12-14):
  Haiku's candidates are medium..max, `noHaikuLow` clamps the main pick, the
  team pick, a saved choice at launch and delegates to medium, and the MCP
  new-conversation guard refuses haiku+low; Fable allowed despite usage credits, owner
  2026-10-05; `fable` = Fable 5.2, and a saved `claude-fable-5-1` /
  `claude-fable-5` id is rewritten to `fable` at load by `currentClaudeModel`,
  since the owner retired 5.1 from the selector), and on Codex the
  account-advertised models of the luna/terra/sol/astra families (a legacy
  slug like gpt-5.5 is never offered to the picker). Key: `state/secrets/typesafe.json`
  (0600). Decisions: `state/jev/decisions/<sid>.jsonl`.
- **Jev credits**: TypeSafe has NO balance API (every balance-style path 404s
  with the key; the console is Cloudflare-blocked for servers). The gateway
  meters each call from the returned `usage` ($0.042/M input tokens, output
  free) and "left" = balance synced from the console (`POST /api/jev/balance`)
  minus spend since. Synced to $5.00 on 2026-09-29.
- **OpenAI Decisions replaces Jev** (`server/openai-decisions.ts`), same job:
  same two questions, same `applyPolicy`, and it writes into JEV's decision
  store with `backend: 'openai'` (rows without `backend` are Jev) -- shared on
  purpose, so the Claude switching gap counts a switch whichever backend made
  it. Live event is still `jev_decision`; the terminal labels the line
  `decisions ·` and shows tokens, not dollars (no price published).
  **It is PROVISIONAL.** Announced 2026-09-29 as a limited preview; `POST
  https://api.openai.com/v1/decisions` exists (401 "A valid API key is
  required", where a made-up path is 404) but nothing documents the request:
  no docs page, nothing in `llms-full.txt`, nothing in openai@7.24.0 / Python
  3.21.0. So the request is a guess in ONE function (`decisionsRequest`), the
  reply goes through a tolerant reader (`decisionsAnswers`), OpenAI's own
  error message is kept on the decision (a wrong parameter name shows up
  there), and `POST /api/decisions/probe` sends one fixed question and returns
  the raw reply -- run it the moment a key exists and correct the mapping.
  Disabled until `state/secrets/openai.json` (0600) holds `{apiKey, model?,
  endpoint?}`; `GET /api/decisions/status` never returns the key.

## The Bot: the owner's assistant (`server/bot.ts`, 2026-10-15)

The owner asked for a personal assistant that "doesn't do the tasks, just
delegates, reports, monitors". Their answers: the web panel and the iOS app
only; it may do **everything** without approval; it briefs **every morning
and when something needs them**. Contract: `docs/bot-v0-contract.md`.

- **It is one ordinary Chat**, created by `POST /api/bot {enabled: true}`
  through `createChat` with a fixed input (`x056-bot-singleton`, Claude), so
  enabling is idempotent and survives restarts. `state/bot.json` holds
  `{enabled, projectId, sessionId, briefAt, tz, lastBriefDate}`. Everything
  keys on the Bot's PROJECT (`isBotSession(sid)` = a conversation of it);
  the brief and the digest go to its `lastSessionId`. Rows carry `bot: true`
  in `/api/projects` and `/api/chats`. Claude only; team refused; archive
  and provider change refused (a Chat already refuses both).
- **Its own system note, not the container's.** `BOT_SYSTEM_NOTE` REPLACES
  `CONTAINER_SYSTEM_NOTE` (which says sends wait for approval, prefers
  subagents, and teaches ssh/dind) and `X056_HOST_NOTE` never reaches it.
  `BOT_DENIED_TOOLS` go on argv as `--disallowedTools` (one comma-joined
  value placed just before `--session-id`/`--resume`, since the option is
  variadic): Bash, Edit, Write, NotebookEdit, Agent, Task, Workflow and the
  x056 file-write tools. `TurnOptions.disallowedTools` is part of the Claude
  process identity only when non-empty, so other conversations kept their
  keys. Both apply to the Bot's Chat even while the Bot is off (constant
  identity).
- **No approval for its sends**: `conversationSend` delivers directly when
  the Bot is on and `isBotSession(from)`; steers inherit it. Its delegates
  send with the Bot as `from`, so they inherit it too. Relay checkpoints
  still apply.
- **Bot-only MCP tools** `notify_user` (`POST /api/bot/notify` -> a
  `bot_notice` event, urgent = `needs_you`, else normal `finished`) and
  `status_overview` (`GET /api/bot/overview`: running, needsYou, delegates,
  recent bot-events, failed cron jobs, accounts; cheap reads only). Listed
  only by the stdio bridge with `X056_BOT=1` (set by `mcpWiringFor` for the
  Bot's project); refused elsewhere; the routes re-check `isBotSession`.
  `read-state` counts `bot_notice` like `delegate_report`.
- **"When something needs me" = the digest.** `emit()` (in try/catch) hands
  every `urgent` notice not about the Bot to `BotDigest`: deduped by notice
  id, 60 s debounce, ONE `bot_event` queue item (merged into a waiting one),
  at most 6 wakes per rolling hour, 50 lines. A `bot_event` turn is QUIET:
  the owner hears only what the Bot sends with `notify_user`. The existing
  urgent pushes are unchanged. `bot_event` never clears the relay chain.
  **Known gap**: a Bot turn woken by a digest starts a fresh relay chain, so
  "Bot sends to X, X fails, digest, Bot resends" is braked only by the
  hourly wake cap, never by a checkpoint.
- **Morning brief** is a gateway timer, not a cron.json job (no AI can
  cancel it): at `briefAt` in `tz` (default 07:30 Asia/Jakarta, must be
  before 12:00), once per day, catching up until noon after a swap.
  `lastBriefDate` is written before the enqueue. Sender `bot_brief` -> origin
  `brief` -> tier normal, so the brief PUSHES (body = cleaned reply, 240
  chars). `POST /api/bot/brief` sends one now and counts as today's. A
  `bot_event` or `bot_brief` reply never becomes a question card.
- **Panel**: `/bot` (setup card, else the Bot chat), a Bot destination in the
  sidebar, the Bot chat pinned first in `/chat`, and a header with a Bot
  badge, the brief time and "Brief me now". **Visuals (2026-10-16)**: one
  CSS-only avatar, the orb (`orb()` in `rc-chat.js`, `.bot-orb`, sized by
  `--s`), with states `idle` (breathe), `working` (orbit ring, driven by the
  `#busy` bar's MutationObserver, so a running turn and background work both
  count, no polling) and a short `happy` hop after "Brief me now". It sits in
  the header badge, the `/chat` row, the setup card and an empty-chat hero
  (greeting in the Bot's timezone, four chips that PREFILL `#prompt` and never
  send, a drifting aurora), and beside every assistant message while
  `body.rc-bot-chat` (a `::before`, so history and live rows both get it).
  Palette is Bot-only (`--bot-1/2/3`: sky blue, cyan, peach); never violet
  (`--bgwork`), green, amber or red, which carry state. Animate only
  `transform`/`opacity`. **Reduced motion**: `control-room.css` forces
  `animation:none!important`, so every element's BASE style must be the
  visible one and entrances animate FROM hidden. The hero shows only once
  history has loaded (`x056-history` event) and `#chat` is empty. Tests:
  `test/browser/bot-visuals.cjs`. **Header (2026-10-16)**: on `body.rc-bot-chat`
  only, CSS hides Autopilot, Activity, refresh, close and Results (still in
  the "..." menu; ordinary chats unchanged) and the header is an identity
  strip: state-aware 36 px orb, "Bot", and a status line ("Idle · Next brief
  07:30" from `lastBriefDate`/`briefAt`/`tz`, "Working..." from `#busy`). It
  adds a "needs you" chip (from `GET /api/bot/overview?from=<bot sid>`, once
  on open then every 30 s while the Bot chat and tab are visible), the
  gradient "Brief me now" pill (idle / "Requesting..." / "Brief requested" /
  red error), a Today popover (needs you, running, delegates, failed
  schedules), and a Bot settings dialog (brief time, on/off; the setup card's
  hero look shown again). The aurora backs the whole Bot chat, and a quick
  row of the hero's four chips sits above the composer when the chat is
  non-empty, idle and the box is empty. Tests: `test/browser/bot-header.cjs`. Sender labels "Bot digest" and
  "Morning brief". **iOS**: the app's Bot tab (`BotView`, 1f48915) resolves the
  Bot as the row with `bot: true` first, then its remembered ids, then a chat
  named "Bot"; its wake button calls `POST /api/bot {enabled: true}` and, when
  that answers, sends NO "[Bot setup]" message (that prompt says "read only,
  ask first", which contradicts the owner's "everything"). Older gateways keep
  the plain renamed chat (only on a 404 from `/api/bot`; any other error shows).
  The tab is a door: it opens the Bot as a full-screen cover over the tabs and
  search (`AppModel.botOpen`), and Back closes it. The Bot's box is the
  composer's `ComposerTextView`, so both get the Markdown editing in
  `MarkdownEditing.swift` (lists carry on at Return, Format in the edit menu).
  **Bot pushes (2026-10-29)**: a notice about the Bot's project carries
  `bot: true` (`Notice.bot`, from `NoticeContext.bot`); APNs adds
  `mutable-content` and the app's service extension (`ios/X056Notifications`)
  turns it into a communication notification from the Bot (an
  `INSendMessageIntent` sender with the orb, `BotAvatar.png`), so it shows the
  orb with the app icon small in its corner. That needs the
  `com.apple.developer.usernotifications.communication` entitlement and
  `NSUserActivityTypes: INSendMessageIntent`; without them the push still
  shows, with the app icon. `simctl push` does not run the extension, so
  check it on a phone. The panel's push uses `/icon-bot-192.png`. A tap on a
  Bot push (or a Bot `x056://conversation` link) opens the Bot screen, not
  its chat (`AppModel.open(projectId:sessionId:bot:)`).
  **Select Text**: each message's long-press menu has Copy and Select Text
  (`SelectText.swift`): a sheet with a read-only `UITextView`, all selected,
  to copy a part. Replies show rendered (no Markdown marks; a table's cells
  a tab apart).
- **What the owner sees (2026-10-19, owner: "Bot's system notices must not
  appear on his screen"; 2dc9bfc, ce1e30f, polished after review).** Server:
  `noticeFor` marks a notice `screenSuppressed` (kept in events and history, no
  push, no panel pop-up) when it is not urgent / needs_you AND it is a
  `bot_notice`, has origin `brief`, or belongs to the Bot's project without
  being a turn the owner started (`origin === 'human'` must be explicit there,
  so an automated turn that forgot its origin stays quiet). So a long turn
  the owner starts in the Bot chat still pushes; digests, briefs, recaps,
  advisor follow-ups and a non-urgent `notify_user` do not. The persona says
  so: `notify_user` pushes only with `urgent: true`, and the brief is read in
  the chat. `sw.js` shows EVERY push it receives (no early return): pushes are
  `userVisibleOnly`, and a push that shows nothing costs Chrome a generic
  notice and lets Safari revoke the permission; `push.ts` is the one place
  that decides. **Panel rows** (`botRowVisibility` / `botRowKind` in
  `rc-chat.js`; `server/bot-view.ts` is the same rule for history rows, which
  carry `botView` so iOS filters on it; `test/fixtures/bot-view-table.json`
  proves both agree): a turn starts
  at each user row and takes its sender kind; `keep` rows (question card,
  orphan card, error banner, "Bot needs you:" notice) always show; `system`
  rows (relay checkpoint, sysline, non-error banner, "Bot status:" notice)
  always hide; a `bot_event` turn hides everything; a `bot_brief` turn shows
  ONLY its last reply, labelled "Morning brief"; an `advisor` turn hides only
  its trigger; anything else shows. Today > "Show N hidden system messages"
  reveals them in place (dimmed) with a "Showing system messages · Hide" pill;
  it resets on leaving the Bot chat. Classification is cached per row and
  appended rows re-walk only the last turn (2,000 rows: 6.8 -> 0.5 ms per
  append in Chromium, 12 -> <1 ms in WebKit). The Home lists leave the Bot out
  except when it needs the owner; the top bar has an orb Bot button (orb only
  on phones, active while the Bot is open). On a phone the Bot header drops
  its own orb and the calendar gives way to the "needs you" chip (which then
  anchors Today), so "Bot · Idle" keeps its room at 320-430 px. Browser tests:
  `bot-home-spacing.cjs`, `bot-system-history.cjs`, `sw-push-shows.cjs`;
  WebKit needs the env in `test/browser/webkit-preload.cjs`'s header.
- **iOS mirrors it (2026-10-22).** `BotHistory.states` (ConversationModel.swift)
  is `botRowVisibility` / `botRowKind` over `ChatRow`s, whose `senderKind`
  carries the sender: the same turns, row kinds and order, on the Bot screen
  and when the Bot chat is opened as a conversation. The brief turn's last
  reply carries a "Morning brief" label. More > "Show N hidden system
  messages" shows them in place, dimmed, under a "Showing system messages ·
  Hide" pill. Home leaves the Bot out except under Needs attention (a
  question, a failure, an urgent notice), the bell skips its routine unread,
  `AppModel.queued` drops `bot_event` / `bot_brief` items, and a
  `screenSuppressed` settle raises no unread.

- **Owner view (2026-10-21, Efran via Bot; contract `docs/bot-owner-view-contract.md`).**
  **Clean chat**: a turn started by an agent (sender kinds `conversation`,
  `mcp`, `delegate`, `automation`, incl. the Bot's own `message_self` and its
  scheduled tasks) is turn kind `agent` and hidden whole, the Bot's reply
  included; the sending agent still reads that reply (`findMessageReply`
  reads the transcript, untouched). A STEERED user row never starts a turn
  (an agent's steer hides only itself, the owner's stays). The Bot reaches the
  owner with the Bot-only tool `message_owner {text, needs_you?, options?}`
  (`POST /api/bot/message`; `notify_user` is an alias): FYI = a visible bubble
  tagged "For you", unread marker, no push; needs_you = also a question card
  (urgent push), merged into an open batch. Durable: the history route turns the
  tool call in the transcript into `{role:'assistant', ownerMessage:true,
  needsYou}` (route only, not the adapter). An ASK in a non-human Bot turn never
  becomes a card, and agent sends to the Bot go non-interactive. The persona is
  `botSystemNote(name)` (answer agents directly; reach the owner only via
  `message_owner`). Today > "Show N hidden messages" reveals agent and system
  rows, dimmed, agent replies labelled "reply to <sender>". **Indicator**:
  `attention {needsMe, fyi}` (needsMe = the Bot session's pending questions;
  fyi = unread for a VISIBLE reason: read-state counts only human, brief and
  recap turns and `bot_message` for the Bot project, and answering a question
  no longer wipes an FYI) on `GET /api/bot`, the Bot's projects row
  (`botAttention`, `botName`) and a live `bot_attention` event (flat, plus a
  nested `attention` copy), fired only when it changes. Panel: FYI = a small
  sky dot, Needs me = an amber pill with the count (amber like the header chip
  and Home's "Needs input", never the near-black accent that reads as the
  bell), on the sidebar entry, both top-bar Bot buttons and the /chat row.
  iOS: see below. **Rename**:
  `POST /api/bot {name}` (1-40 chars, no control chars or `<>`) renames the
  Chat and its conversation (notice titles follow); the Bot's replies, its
  question card, header, sidebar and buttons show the name; the process
  restarts once per rename. **Open questions stay open until answered
  (all conversations, 2026-10-28, owner: a card stays open until Efran
  answers it or the asking chat resolves it)**. The owner's message (a turn
  or a steer) closes only what it answers (`answerPendingQuestion`, pure
  matcher `answeredQuestionIndexes` in `src/question.ts`): an `N. <question>
  / Answer: x` block closes that question, a message that IS an option
  closes the first open question listing it, and with nothing matched the
  panel card's own reply (`answersQuestionAt` = the batch's `at`, threaded
  through `TurnRunOptions`, the queue, the 409 fallback and `/api/steer`)
  closes the whole batch. Any other owner message, and every agent, cron,
  relay, digest, brief, recap or advisor turn, leaves it open. A partial
  answer keeps the rest under the SAME `at` and emits `question` with
  `remainder: true` (no push, no unread, not in the Bot's digest). Every turn that starts with a card
  open, the owner's included, gets a stripped "[Open question to the owner
  ...]" line; `<<<RESOLVED>>>` counts only on its own line (not inline, not
  in backticks or a code fence) and closes only the questions named in that
  turn's line (`run.openAtStart`; a woken reply uses `AfterTurn.openAtStart`,
  minus what the turn re-asked), never a later one. RESOLVED plus an ASK:
  resolve, then the ASK merges. A queued message draining after an ASK no
  longer swallows it (the card is made before the drained turn starts), and
  a woken reply's ASK the settle never reached becomes a card when the next
  turn starts (`harvestWokenReply`). A parked owner message is not held by
  a card older than its limit-resume record. The panel clears a card only on
  `question_answered`/`question_dismissed` (a `question` re-renders it),
  never on `session_started`; the iOS app must do the same (stop clearing on
  `session_started`, rely on `question_answered`/`question_dismissed`/
  `question`) and may send `answersQuestionAt` from its card. Tests:
  `test/question-close-paths.test.ts`, `test/bot-owner-view.test.ts`; browser
  `question-survives-agent`, `question-card-state`, `bot-indicator`,
  `bot-view-table`, `bot-system-history`. **iOS**: the owner-view changes
  shipped as `docs/ios-owner-view.patch`, applied and built on the Mac on
  2026-10-28. They cover the Bot tab badge from `botAttention`, the Bot's name,
  owner bubbles, rows filtered on the server's `botView` (with the client port
  `BotHistory` kept as the fallback for live rows), and cards that only
  `question_answered` / `question_dismissed` close (never `session_started`). A
  `remainder: true` question raises no unread. The server fields are optional,
  so an older app keeps working.
  **Push de-dupe**: `message_owner` / `POST /api/bot/message` take an
  optional `source {projectId, sessionId}`; when the Bot's digest saw an
  urgent notice for that conversation within 24 h (`rememberPushed` /
  `wasPushed`, 500 entries), the needs_you question is still created and
  counted but its `question` notice is `pushDeduped` -> `screenSuppressed`
  (no second push). Digest lines end `[projectId=... sessionId=...]` so the
  Bot can pass it. A rename never restarts the Bot mid-turn: it only renames
  the chat; the new persona applies at the next turn that finds the process
  idle (`activeProcess` holds a busy or background-working process whatever
  its key).

## Question cards over MCP (2026-10-30)

Efran: question cards should be "controlled via MCP instead of interpreting
it from the prompt", and agents may "dismiss, answer, and edit" them.
Contract: `docs/question-tools-contract.md`.

- **Tools** (x056 MCP, both providers): `ask_user {questions, replace?}`
  (own conversation only; the model is told to END ITS TURN after it),
  `list_questions`, `edit_question {at, id, reason}` (the asking
  conversation's OWN card only; anyone else 403 `edit_own_only`),
  `dismiss_question {at, ids?, reason, confirm_relay?}` (replaces
  `<<<RESOLVED>>>`), `answer_question {at, ids?, answer, confirm_relay?}`. Routes `POST /api/questions/ask|edit|close`, `GET
  /api/questions?projectId=&sessionId=`. The store is unchanged and still
  the only truth, so panel and iOS needed no new reading code.
- **Items have stable 8-hex `id`s** (legacy items get one at load). Tools
  address `at` + `id`; a stale either is 409 `question_stale` with the
  current batch. Edits keep `at` and ids, so an answer in flight still lands.
- **The rules of the text path still apply**: autopilot records the question
  for its recap instead of opening a card, a Bot turn the owner did not start
  is refused (Bot keeps `message_owner`), an ask marks a hidden agent turn as shown (`run.ownerReason`, or the
  woken-reply owner-view record).
- **An answer to ANOTHER conversation's card is a normal send** (approval
  mode and relay checkpoints apply) and closes the card AT DELIVERY, where
  `send_message {helpers}` is applied (on approve in approval mode), after
  re-checking `at` and ids; else it goes as a plain message with
  `cardClosed: false, note: 'card already closed'`. Turn start gained no rule:
  an agent-origin turn still never closes a card via `answersQuestionAt`.
  **A dismiss of ANOTHER conversation's card takes the same path**: ONE
  message to the asker ("Your open question was dismissed by <title>:
  <reason>" plus a `- <question>` line per item), the items closing at
  delivery with the same re-check, receipt (`cardClosed`/`note`, relay
  fields), 409 checkpoint and `confirm_relay`. An own-card dismiss or answer
  stays a direct close, with no message to self. The close request rides on
  the `McpApproval` as `closeQuestion {action: 'answer' | 'dismiss'}`.
- **Delegates manage no cards.** Their bridge has no SELF and sends the
  orchestrator as `from` (`X056_RELAY_FROM`), so it would pass as "own"; it
  also sends `delegateId` (`X056_DELEGATE_ID`), and ask / edit / close with
  one are 403 `delegate_no_questions` ("put what you need in your report").
  `list_questions` stays allowed.
- **The owner sees every agent edit or close**: `question_agent_action` (tier
  quiet), journalled as a notice row `question-action:<id>` ("Question
  dismissed by <title>: <reason>"). Those rows are `keep` in both owner-view
  rule sets, server and `rc-chat.js` (fixtures cover it). `by` stays a string
  (`'agent'`) on every question event for old clients; the agent is in
  `byAgent`. An edit is `question {edited, remainder: true}` so no client
  pushes or counts it unread.
- **iOS (2026-10-31)**: the app shows `question_agent_action` and
  `session_reset` live as notice rows keyed by the journal's messageId
  (`question-action:` / `session-reset:`), so a reload never doubles them;
  a `question-action:` row always shows, even in a hidden agent turn. Every
  answer from the card (an option, its own answer box, "Send answers") and
  a banner reply to a `question` push carry `answersQuestionAt`, so a free
  answer closes the card. A single-question card has its own answer box now;
  the message box stays an ordinary message, as on the panel. The Bot screen
  shows the Bot's card over its box (it had none; only "Open as a
  conversation" did), and its suggestion chips wait while one is open. The
  card keeps typed and picked answers by item `id` (the question text on an
  older gateway), so an agent's edit or a partly answered batch keeps each
  answer on its own question (`QuestionCard.carried`); a send that fails
  keeps them.
- **Panel card (2026-10-31)**: the single-question card has its own answer box (input + "Send answer", Enter sends, the option buttons stay), like iOS since 53458dc; it goes through `answerQuestion`, so it carries `answersQuestionAt` and closes the card (the message box stays an ordinary message, the old hint is gone). Batch drafts (`x056_question_draft_<sid>_<at>`, now `{v:2, items:{<id:...|q:text>: {v, p}}}`; an old index array is read only when its length matches) and the re-render carry are keyed by item `id` (question text when it has none), so a partial close or an edit keeps each answer on its own item; a pick whose option an edit removed is dropped. A re-render of the same `at` keeps the draft, so a reload that replays earlier states cannot wipe it. Test: `test/browser/question-card-answer.cjs`.
- **Needs-me flags (2026-11-12, Efran: agents must be able to flag "needs
  me" when they need him, not only with a question)**: `flag_needs_me
  {reason, action?, link?}` (`POST /api/questions/flag`; action `sign_in` /
  `approve` / `review` / `unblock` / `decide`, link http(s) <= 500) adds a
  `kind: 'attention'` item to the conversation's OWN batch (single-item
  batches mirror `kind`/`action`/`link` on the top level, like `id`), so the
  `question` event, the urgent push ("Needs you: <reason>", via `latestKind`
  when it joins a batch), bell, Home, counts, the Bot's needsMe and iOS work
  unchanged. Same identity rules as ask_user (delegates 403, a Bot turn the
  owner did not start refused), but it flags under autopilot too. ANY owner
  message or steer to the conversation closes every flag (before the answer
  matching, which never sees them); the owner's Done (`POST
  /api/questions/dismiss {ids}`, a partial close) or the agent's own
  `dismiss_question` close one. Agent, cron, relay, recap and digest turns
  never do. Flags are left out of the open-question line and `<<<RESOLVED>>>`;
  `edit_question` and a named `answer_question` refuse them (400
  `attention_not_editable` / `attention_not_answerable`; a whole-card answer
  covers only the real questions). The recap and the limit-resume skip still
  hold while one is open. Panel: an amber strip per flag ("Needs you", the
  action, the reason, the link in a new tab, Done) above the normal card; the
  card host keeps `.qcard` so every `.qcard.pending` lookup finds the batch.
  Tests: `test/needs-me-flag.test.ts`, browser `needs-me-flag.cjs`.
  **iOS (2026-12-28)**: `Views/QuestionCard.swift` draws flags as amber
  blocks (link, Done) above the questions. The card's header and answer row
  are fixed and only its middle scrolls, capped to the room left above the
  keyboard (`QuestionCard.maxBody`), so a 500-character question or
  200-character options never push the composer or the card's own buttons
  off screen; options over 26 characters are full-width rows, not capsules.
- **Fallback removed (2026-11-25)**: the `<<<ASK>>>` parser and
  `<<<RESOLVED>>>` closing, and their `question_fallback` log, are gone (it
  fired twice ever, last 2026-11-02). Reply text never opens or closes a card;
  only the tools do. The appended per-turn block is the same sentinel header
  plus ONE line ("call the x056 tool ask_user ... and end your turn; never ask
  in plain text"); `stripAskInstructions` still cuts old long blocks, and
  `stripAsk` still strips `<<<ASK>>>` / `<<<RESOLVED>>>` (and the supported
  `<<<FOR_OWNER>>>`) from old transcripts. Owner view marks a turn shown only
  by `<<<FOR_OWNER>>>` or an ask_user / flag_needs_me call.

## Task list per conversation (`server/tasks.ts`, 2026-12-15)

Efran: "a task/todo list thing for each chat so agents know what still needs
to be worked on". The built-in lists cannot do it: Claude Code (2.1.233+)
leaves TaskCreate/TaskUpdate/TodoWrite out on Opus 4.8 / Sonnet 5 / Fable 5
and newer, so none of our models has them, and Codex's `update_plan` is off
by default and stores nothing. Draft (owner chose A as a POPUP that never
pushes the chat, plus iOS): https://x056.think.val.id/x056-task-list-draft-2026-12-15.md;
contract `docs/task-list-contract.md`.

- **Storage**: gateway.sqlite migration 10, `conversation_tasks` (status
  open / in_progress / blocked / done / dropped, assignee, blocked reason,
  needs_owner, evidence, added_by, position, revision) and
  `conversation_task_events` (history for a later agent-tree view). 50 tasks
  not done/dropped per conversation.
- **Routes** `GET /api/tasks`, `POST /api/tasks/add|update|remove`
  (`server/tasks.controller.ts`); a stale `revision` is 409 `task_stale`.
  Writers as the state store's `writerFor`: no marker = the owner (panel; done
  needs no evidence), the conversation's own agent, a delegate on its
  orchestrator's list; another chat, the Bot and the external /mcp are read
  may ADD (owner: "Other chats and the Bot can also add tasks",
  `TASKS_CROSS_CHAT_ADD = true`) but not change or remove; the external /mcp
  is read only. Done is free (owner: "No, a free done",
  `TASKS_DONE_NEEDS_EVIDENCE = false`); evidence is optional. Blocked +
  `needsOwner` raises the existing Needs-you flag once. **Autopilot
  `untilTasksDone`** (owner chose it): keeps stepping while tasks are open or
  in progress, ends `done` when none are ("task list done") or only blocked
  ones remain; budget and stop phrase still cap it; every recap ends with the
  open tasks.
- **MCP** `task_list`, `task_add`, `task_update`, `task_remove` (both
  providers); `BASE_SYSTEM_NOTE` (5c) tells agents to keep it current.
- **Making agents use it (2026-12-19, owner: "ensure that the agents know how
  to use the task list feature and actually uses it"; in the first hours live
  only 1 of 11 turns did).** A system note alone is trust, so: (1) every turn
  carries ONE line in the MESSAGE (`taskTurnLine`, prefix `[Task list:`,
  stripped by `stripTeamLine`): empty list -> "put its steps on the list with
  task_add before you start ...", else "N open. Keep it current ...";
  not for the Bot's chat, recaps, slash commands; delegates get it from their
  orchestrator's list plus a sentence in `delegateInstructions`. (2) A
  gateway nudge (`server/task-nudge.ts`, `TASK_NUDGE_AFTER = 8`): a turn that
  reaches 8 main-thread tool calls (Claude `tool_use` without
  `parent_tool_use_id`; Codex command / mcp / file-change items) with no
  `task_*` call gets ONE steered reminder (`steerSession`, not human: relay
  chain and question cards untouched), shown only as the quiet task line
  "Reminded the agent to use the task list", logged `task_nudge` in
  events.jsonl; not for recaps, the Bot or delegates; `X056_TASK_NUDGE=off`.
  (3) `GET /api/tasks/usage?sinceHours=24` measures turns, turns with task
  activity, nudges, per conversation.
- **Tasks waiting on the owner get moved (2026-12-18, owner: "the needs you
  sometimes are stuck no updates").** Live, 6 tasks sat `blocked` +
  `needs_owner` after Efran had answered; one agent wrote his answer into the
  blocked reason and left it blocked. (A) The per-turn line names them: on an
  owner turn (origin `human`, card answers and steers that became turns
  included) `[Task list: N open; K wait on the owner: "<title>" (id x), ...
  (3 shown, 60 chars, "and M more"). The owner just wrote: ... move it out of
  blocked now ...]`; on any other turn the usual text plus "K wait on the
  owner; leave them blocked until the owner answers." (B) **Check turn**
  (`maybeTaskCheck`, from `onSettled`): an owner turn that started with such
  tasks (`taskWaits`, recorded in `launch`), settled completed, and left all
  of them untouched (no `conversation_task_events` row since its start) gets
  ONE queued turn, sender kind / origin `task_check` ("[Task list check from
  the gateway] ..."; no task line, no nudge, no hidden-from-owner line).
  Never after any non-owner turn (so never after a check), never with
  autopilot armed, a queue item waiting, a recap queued instead, a question
  asked that turn (no settle), or in the Bot's chat; `X056_TASK_CHECK=off`.
  Hidden in the owner view like an agent turn (`owner-view.ts` AGENT_KINDS and
  the panel's `OV_AGENT_SENDERS`; fixture case), notice tier none (quiet if
  it fails), not human: relay chain, cards and flags untouched, no recap.
  Logged `task_check` in events.jsonl. (C) `task_update`'s description and
  (5c) say to move a task out of blocked in the turn the owner answers.
  (D) Panel: a blocked task's ⋯ menu has Unblock (status open), and a
  blocked-on-owner row says "waiting on you since HH:MM" (date when not
  today), from `blockedSince` (listTasks: when it last moved INTO blocked,
  from its events). (E) `/api/tasks/usage` adds `checks` and `stuck
  {blockedOnOwnerOver24h, inProgressUntouchedOver24h}` (current, not
  windowed). Tests: `test/tasks-updates.test.ts`, browser `tasks-strip.cjs`.
- **Every turn** carries an `[Open tasks]` section inside the
  `[Shared memory reference]` wrapper (after pinned state), even when memory
  is off, so every strip path removes it; max 20 items / 1,500 chars.
- **Events**: `tasks_changed` (transient, refetch), and `task_notice
  {messageId: task:<id>:<action>:<ms>, text}` for started / done / blocked,
  journalled as a quiet notice row, `keep` in both owner-view rule sets.
- **Panel**: `#tasksBar` above the composer, one fixed-height line with counts
  and a segmented progress bar; the list is an out-of-flow popover anchored
  above it (the chat and the composer never move; `test/browser/tasks-strip.cjs`
  measures it); `+` menu "Add a task". **iOS** (built and tested on the Mac
  2026-12-28; `docs/ios-task-list.patch` is in the tree, do not apply it
  again): a strip above the composer and a sheet (`App/TaskList.swift`,
  `Views/TaskListViews.swift`), "Add a task" in the `+` menu, Unblock and
  "waiting on you since" as on the panel, live `task_notice` lines. A 409
  `task_stale` is retried once on the fresh revision.

## Memory import and the source index (2026-12-25)

Efran's import into a Project answered "HTTP 504": counting a Project's sources
decoded all 101k source rows on the event loop (72 s), and nothing the old
dialog imported ever reached the Project he had open.

- **Import = a background job** (`server/memory-import.ts`). `POST
  /api/memory/import-jobs {to, from[], memoryFiles, conversations, artifacts}`
  answers 202 at once; `GET` lists (or `?id=`), `POST .../cancel`. One job at a
  time (409 `import_running` with the job), in memory only: a restart drops it
  and running it again skips what is done. Panel only: a signed agent or the
  external /mcp gets 403.
- **From other Projects** shares every CONFIRMED, non-global memory as a read
  grant (241 memories in 2.4 s on real data); they stay owned by their Project.
  A share the owner stopped stays stopped, same content is skipped. "Their
  Claude memory files" are imported into the SOURCE Project first, each real
  folder once, then shared. **This project's own history** indexes the
  Project's conversations, files and results.
- **`looksLikeCredential`**: a file that looks like it holds a password stays in
  the Inbox (never auto-confirmed), and a confirmed memory that does is not
  shared (`heldBack`). It leans to yes: about half its hits on real files are
  false alarms. Sharing one by hand still works.
- **`server/memory-source-meta.ts`**: a light copy of `memory_sources` without
  the text, kept by SQLite TRIGGERS (so an older image keeps it right too).
  Rows from before are copied once after boot by a worker thread (~2-3 min for
  101k); until then stats and sources carry `indexing: true` and the panel says
  "Counting sources…". `stats` and `sources` ask the access rule once per GROUP
  (conversation, owner, kind) and singly only for sources with an owner
  mapping, a grant, a turn reference or an exclusion: a new rule that looks at
  anything else of a source must join the group key or that `special` set.
- **Never `DELETE FROM source_fts WHERE id=?`** (it reads the whole index); use
  `meta.textRow` before the write and `meta.setText` after it.
- Many reads in one request go inside `store.withReads(...)`: synchronous, no
  writes. A broad text search still takes 2-5 s on the live data (it was
  20-40 s).

## External memory approvals over MCP (2026-11-02)

Efran's external assistant reaches the gateway over the HTTP `/mcp` endpoint,
which has no conversation identity, so `memory_approve` used to fail with "A
verified caller conversation is required". Now:

- **Setting `allowExternalApprovals`** (memory settings, `GET/POST
  /api/memory/settings`), **off by default**, no panel control yet.
- **Same trust level as the panel's `/api/memory/bulk`**, which any holder of
  the gateway token can already call to confirm memories. This adds no new
  power for a token holder; it gives the external client a reviewed, logged
  path to it.
- **Tools.** `memory_approve {id, revision, action?: 'approve' | 'reject',
  reason}` and `memory_update {..., approve?: true, reason}`. Only a
  PROPOSED memory at its exact revision (409 when stale). approve ->
  `confirmed`. reject -> the memory as it was before the current run of
  proposed revisions (every editable field and the status of the last
  non-proposed revision); a memory that was never anything but proposed goes
  to recoverable trash (`deleted`). `memory_update approve:true` writes TWO
  revisions in one transaction, the edit (proposed) then the approval
  (confirmed); a confirmed memory can be corrected this way too; it may change
  only title, content and sources.
- **Actor** on each revision: `mcp (operator) · approve|reject|edit · <OAuth
  client name, or token / passkey> · <reason>` (cap 300; the client name is
  sanitized). History keeps every step; revert with `restore-revision`. Each
  decision appends `memory_external_approval {id, revision, action, actor,
  status}` to `events.jsonl` (no notice, no push).
- **How the route knows it is /mcp.** `AuthGuard` records the credential on
  the request (`req.x056Auth`: token / oauth+clientId / passkey). The /mcp
  handler calls REST over loopback with the gateway token, adding
  `x-x056-mcp-via` (`token` or `oauth:<clientId>`) and a per-boot random
  secret (`server/mcp-via.ts`); the via header is trusted only with that
  secret, so a plain REST caller cannot claim it (it gets the old error).
- **Agents keep their rules.** A request with caller ids (a conversation's
  stdio bridge) takes the old autoManage + ownership path unchanged; it
  cannot `reject` and `approve:true` is refused. Anything carrying
  `from` / `self` / `delegate` or `X-X056-Caller` is 403 `agent_caller`; a
  delegate's bridge (no SELF) now sends its `delegate` marker on these calls.
  Setting off = 403 `external_approvals_off`.
- **Pending, a separate decision:** hashed OAuth tokens at rest, passkey-only
  OAuth consent, a client allowlist for this path, and closing
  `/api/memory/bulk` to the plain token.

## Owner view in every conversation (`server/owner-view.ts`, 2026-10-22)

Efran via Bot: "if for me or needs me then show, else hide by default".
Contract: `docs/owner-view-all-contract.md`; shared table
`test/fixtures/owner-view-table.json` (server test + panel browser test).

- **Agent turn** = a non-steered user row whose sender kind is
  `conversation | mcp | delegate | automation`, except a self-send
  (`sender.sessionId` = the conversation's own: `message_self`). Hidden
  by default in every NON-Bot conversation: trigger, tools, notices,
  replies. Owner turns, autopilot, recaps and advisor follow-ups are
  untouched; error banners, owner steers and question cards always show;
  an agent steer in an owner turn hides only itself. The Bot chat keeps
  its own rule (`bot-view.ts`).
- **Shown whole when marked**: any assistant text of the turn (raw, in
  `tapToEvents`, before `stripAsk`; an ASK-only message counts), its
  `resultText` (`parseQuestion`, so a trailing-`?` card counts too), or a
  WOKEN reply after it (`ownerWoken` in `onSettled`, which also emits
  `owner_view`) carries `<<<FOR_OWNER>>>` or an ASK. One fact per turn:
  `OwnerViewStore` (`state/owner-view/<sid>.json`, keyed by the trigger's
  `sender.messageId`, newest 500), so live and reload agree. The marker is
  stripped wherever `<<<RESOLVED>>>` is (`stripResolved`, `replyExcerpt`,
  panel `nodeMsg`). Turns from before 2026-10-22 have no record: their
  agent turns, answered ASKs included, stay behind Show.
- **Fields**: `session_done` / `conversation_settled` of an agent turn
  carry `triggerMessageId` + `forOwner: true` or `ownerHidden: true`
  (completed only; a failed turn shows its error and pushes as before).
  History rows of non-Bot projects carry `ownerView`, `ownerTurn`,
  `ownerSender` and `forOwner` on a marked trigger; `history-page` looks
  back up to 3 pages for the trigger of a page that starts mid-turn
  (`ownerInitialTurn`); plain `conversations/history` does not.
- **Quiet**: `ownerHidden` -> notice tier `none` (no push, bell or dot)
  and no unread in read-state. A shown agent turn is as before (quiet,
  bell + dot; its question card urgent).
- **Agents are told** in `BASE_SYSTEM_NOTE` (5a) and by
  `OWNER_HIDDEN_LINE` on each agent turn (`withLines`, stripped by
  `stripTeamLine`). Approval-mode sends keep their agent sender, so they
  hide too.
- **Panel** (`rc-chat.js` owner mode, only without `body.rc-bot-chat`):
  one real `.ov-btn` "N hidden messages [from <sender>]" before each hidden
  run; it reveals every hidden row dimmed (`rc-ov-show`, "reply to
  <sender>") with the `#rcOwnerPill` "Showing hidden messages · Hide";
  resets on a conversation change. Live: `session_done {forOwner}` and
  `owner_view` set `data-for-owner` on the trigger row. `loadHistory`
  dedupe ignores the `ov-` classes and skips the buttons. Browser tests:
  `owner-view-table`, `owner-hidden-live`; review shots `owner-view-shots`.
- **iOS**: applied from `docs/ios-owner-view.patch` (2026-10-28). History rows
  with `ownerView: "hide"` fold away. Live, a `session_started` from an agent
  sender opens a hidden turn, and `session_done {forOwner}` or `owner_view`
  shows it. More > "Show N hidden messages" shows hidden rows, dimmed.
  **Never an empty screen (2026-12-28)**: a history page that was all agent
  traffic drew nothing, not even "Show earlier messages". Now a load keeps
  paging until 8 messages are for the owner (at most 8 pages or 4 s), each
  hidden run is one line ("300 hidden messages from X", the panel's words;
  a tap opens its newest 60 in place), and "Show earlier messages" shows
  whenever there is more. A live row repeats a history row only when its
  words AND its time match (`ChatRow.holds`), so a second "Done." is not
  lost. `X056Tests` runs both shared rule tables (`owner-view-table.json`,
  `bot-view-table.json`) over the app's rows, so a rule change here fails there.

## Delegates: an orchestrator's hidden workers (`server/delegates.ts`)

Built 2026-09-30 to replace how the AHU "AI Progress Scoring" chat ran a team:
8 `create_chat` (8 sidebar rows), 74 `send_chat_message` through the approval
gate, 341 `read_reply`/`read_chat`/`chat_status` polls, 108 `sleep`s, and one
orchestrator turn per worker report. The owner chose: no approval (hard limits
only), and Jev gates which reports wake the orchestrator.

- **A delegate is NOT a project conversation.** Nothing in `projects.json`, so
  no sidebar row, strip entry, search hit or notification of its own -- hiding
  one inside `conversations` would have leaked through ~45 listing call sites.
  Roster `state/delegates/<parentSid>.json`, reports
  `state/delegates/<parentSid>.reports.jsonl`, events `delegate-events.jsonl`.
- **Its turns are ordinary `runSession` turns** (accounts, failover, the
  persistent pools via `turnStarter`, the Codex per-account model fallback),
  run by `SessionManager.runDelegateTurn` with x056 tools but no identity of
  its own (so it cannot delegate: one level deep; see below) and
  `delegateInstructions(role)` appended to the
  system prompt: every turn ends in a REPORT whose first line is DONE / NEEDS
  ORCHESTRATOR / NEEDS HUMAN / BLOCKED.
- **It works with its orchestrator's helpers** (2026-10-07; 230 delegate
  turns had had no pick and no advisor): the parent's effective picker and
  lean pick each delegate turn, its own saved model/effort being the base,
  with the decisions keyed by the DELEGATE's session (its own process, its
  own Claude switching gap). The advisor is on when the parent's is (or the
  delegate asked): Claude gets `--advisor` from the picked model plus the
  advisor line; Codex gets a `TurnWatcher` limited to stuck + checkpoint
  (no done review: its follow-up would be another delegate turn), steered
  into the delegate's own process. Picks and consultations go to
  `delegate-events.jsonl` (and `jev/decisions/<delegateSid>`,
  `advisor/<delegateSid>`), not to any conversation's events. No team.
- **While a delegate works, its orchestrator counts as background work**
  (`backgroundSessions`, `providerActivity`): the violet spinner, Stop reaches
  it (`stopTurn` stops every delegate), and the deployer's idle check waits.
- **The gate** (`settleDelegateNow`): rules first -- a failed, stopped or
  interrupted turn is `blocked` without asking anyone -- then one Jev Choice
  (`JevService.choose`, logged in the fork log as `report gate · <role>`):
  done / needs_orchestrator / needs_human / blocked, followed only at >= 75%;
  unsure or no model = needs_orchestrator. A report whose own first line is
  DONE is never gated needs_human (a picker's needs_human becomes
  needs_orchestrator, `gateBy: 'rule'`, in `decideGate`), so routine finished
  work never pushes to the owner (2026-10-28). `needs_orchestrator` and `blocked`
  wake at once; `done` and `needs_human` wait until no delegate of that
  orchestrator is working, then everything unseen goes over together.
  `needs_human` also sends a push notification.
- **One wake message** (`digest`), sender kind `delegate`, merged into a wake
  still waiting in the orchestrator's queue rather than queued twice. The panel
  shows it collapsed to one line; each report is also its own card (journal
  `delegate_report` -> `role: 'advisor'`, `advisor.delegate`).
- **Limits**: 8 active delegates (`stop_delegate` frees a slot; a follow-up
  revives it with its context), unique roles, and 40 dispatches between two
  human messages (`clearRelayChain` resets it). A follow-up to a working
  delegate queues behind its turn. A restart marks working delegates
  `interrupted` and wakes the orchestrator once (`recoverDelegates`).
- **Tools** (x056 MCP): `delegate`, `delegate_followup`, `list_delegates`,
  `stop_delegate`. The system note ((5b)) gives an ORDER, not a ban: own
  subagents/team and advisor first, delegates for parallel or multi-round
  workers, and `send_message` still for work that belongs to an existing
  conversation or when the user asks -- only "chats as workers" is out.
- **Any conversation's helpers and delegates are visible and steerable over
  MCP**: `read_conversation` returns `helpers` + `delegates`,
  `list_conversations` returns `helpers`, `set_helpers` changes only what it
  names (router `none` clears), `send_message` takes `helpers` for its target
  (applied only if the send is delivered -- in approval mode only on approve;
  a new conversation gets them via `TurnRunOptions.helpers` in `launch`), and
  `list_delegates` / `stop_delegate` take another conversation's ids.
  Starting or instructing delegates stays with their own orchestrator.
- **Delegates have x056 tools too, without an identity**: no `X056_SELF_*`
  (so no delegating, no message_self, no passing as the orchestrator), and
  `X056_RELAY_FROM` = the orchestrator, so their sends count on its relay
  chain instead of starting a fresh, unbounded one. **Panel**: a Delegates bar above the composer
  (status per delegate, open its transcript in the terminal view -- the
  pager takes `delegateId` -- message it directly, stop it, dismiss it).
- **Dismissed (2026-10-02)**: the bar used to keep every delegate that had
  reported, forever ("8 reported", no way out). Roster fields `dismissedAt`
  + `dismissedBy: 'auto' | 'user'`; the record, reports and transcript stay.
  A dismissed delegate is off the bar and its counts, out of the 8-active
  limit and frees its role name (`isActive` = not stopped, not dismissed),
  left out of the digest's "Team now", still in the agent tree (faint,
  "Dismissed"). **Auto rule** (`autoDismissible`): latest report gated
  `done` -- or `needs_orchestrator` with the worker's own first line
  starting DONE (`saysDone`; the gate only chose to wake at once, and live
  5 of 9 finished workers were filed that way) -- handed over (`woke`), the queue item that carried it (`queueId`
  on the report, set by `wakeOrchestrator`) has left the queue, the
  delegate is idle with nothing pending -- checked when an orchestrator
  turn ends (`session_done` not stopped, or `session_error`), serialised
  on `delegateSettling` so a report mid-gate is never taken for an old
  one. needs_human, blocked and a needs_orchestrator report not saying
  DONE never auto-dismiss.
  Boot runs the same rule (`recoverDelegates`; reports from before
  `queueId` count as consumed when no delegate wake is queued). **Revive**:
  any follow-up (MCP, bar, agent tree) clears it, if a slot and its role
  name are free. **By hand**: `POST /api/delegates/dismiss {projectId,
  sessionId, id}` (a working one is stopped first) or `{..., all:
  'finished' | 'all'}`; MCP `stop_delegate {dismiss: true}`; `list_delegates`
  hides dismissed ones unless `include_dismissed`. Panel: a x per row,
  "Dismiss finished" in the bar's head (asks when one waits on you or is
  working), Dismiss in the agent tree's delegate detail.

## Agent tree (`server/public/agent-tree.js`, `server/agent-tree.ts`)

The view of a conversation's whole working setup the owner asked for
("where is the fork layer?" -- it had only been terminal lines): the main
session (model/effort this turn, Jev pick marked), the advisor, the Jev fork
layer, the workers (agent-team subagents / Codex children), delegates,
Workflow runs, and a pipeline log.

- **Two views (2026-09-30, the owner chose draft E of the redesign).** The
  header button (⋯ menu on phones, Activity -> Agent tree, `/agent`) opens a
  **docked outline** to the RIGHT of the chat -- chat and composer stay
  usable, resizable 320-560 px. An indented tree with drawn guide lines, one
  **turn** at a time (stepper "Turn N · now"), running nodes first, an
  "Earlier turns" fold that expands in place. Clicking any node opens ITS
  history in a second column (drill-in with back on narrow frames):
  subagent / Codex child / workflow agent -> Conversation, Brief, Result;
  delegate -> reports, transcript, message box, Stop; advisor -> consultations
  (Claude: calls only, the advice is encrypted); Jev -> forks and picks; main
  -> the conversation's and its agents' cost (what the retired popup showed).
  **Expand** swaps in the old console-style tree over the WHOLE conversation,
  composer hidden too; only that expanded view is exclusive with the terminal
  view -- the docked pane may sit beside it.
- **The owner's four rules** hold in both views: "done" only with a real
  result (see the status contract under Subagents); working first; the
  earlier fold expands; only what was active or used in the turn.
- **Retired with it:** the floating Agents island (`#wfIsland`, `#chatAgents`)
  and the "Cost & subagents" popup (`#subPop`). Chat rows that name a
  subagent still open the agent reader (`openSubShell`).

- **`GET /api/conversations/agent-tree`** does cheap reads only: helpers,
  delegate roster, log TAILS (`tailJsonl`, last 512 KB), turn results, the
  ChatGPT consultations and the Claude advisor call log. The subagent list is
  NOT in it -- that scan does per-file stats and once blocked the event loop
  at a 5 s poll -- the view reads `conversations/subagents` itself, only while
  open and something runs, and keeps this turn's workers (`turnStartedAt`:
  the running turn's start, else the journal's last prompt), folding the rest.
- **`turns`** (last 50, oldest first: `n`, `messageId`, `startedAt`,
  `endedAt`, `prompt`, `running`) come from the conversation journal's
  `user` rows, so both providers and reloads work. A turn ends where the
  next starts; the last one is open while it runs, else ends at the first
  recorded end after it (`session_done` / `session_error` timestamps, kept in
  a `.ends.json` beside the journal because `merge()` hands every journal row
  to the chat), else the latest Claude result or journal row. Slash-command
  turns are not journalled, so they are not turns here. Membership is
  `inTurn(node, turn)`: started before the turn ended, AND running or ended
  (else last written) at or after it began.
- **The delegate report gate is not a fork**: it shares the fork log
  (`report gate · <role>`) and is returned apart as `gates`.
- **Claude's advisor has no checkpoints to light**: it is model-driven and
  its advice is encrypted, so the tree shows calls (logged from the stream's
  `advisor_tool_result` into `state/advisor/<sid>.claude.jsonl` from
  2026-09-30 on, main session only) and says so. The ChatGPT advisor's
  plan / stuck / done are real and lit.

## Terminal view (`server/public/terminal.js`)

A header button swaps the conversation for its own transcript, CLI-style:
prompts, text, thinking, every tool call and result, advisor consultations,
system lines, Jev decisions and ChatGPT-advisor consultations merged in by
time. Click a line for the raw entry. It tails the file every 2 s.
`server/raw-transcript.ts` pages by byte offset (tail / `before` / `after`),
returns only complete lines (a half-written one waits for the next poll),
cuts long strings and inline images, and reads at most 32 MB per page. The
transcript path is cached per conversation: finding a Claude one walks the
whole `projects/` tree.

## Subagents have their own transcripts

A Task/Agent call does **not** inline its work into the parent transcript. The
CLI writes each subagent a complete transcript of its own:

```
<configDir>/projects/<projectDir>/<sessionId>/subagents/
    agent-<agentId>.jsonl        full transcript, same entry shapes as a session
    agent-<agentId>.meta.json    {agentType, description, toolUseId, spawnDepth}
```

- So a per-subagent view is a **second file read with the same pager**
  (`readFilePage`) — nothing is reconstructed from the event stream, and a
  finished turn reads exactly like a running one.
- `toolUseId` ties a subagent back to the Task call in the parent; `spawnDepth`
  is 1 for one the conversation spawned, 2+ for one another subagent spawned.
- `src/adapters/subagents.ts` lists and reads them; the Agent tree lists them
  per turn and opens each one's history (the old "Cost & subagents" popup is
  retired). `agentId` is matched
  against the directory listing before use — it arrives from a query string, and
  pasting it into a path would let `../` escape the session.
- **Status comes from a Task's `tool_result`, not from mtime.** A `tool_use` and
  its later `tool_result` bracket the subagent, so a missing result means it
  never came back — running if the turn is live, stopped if it is not. Guessing
  from file mtime calls a subagent that is thinking hard "finished".
- **A background agent's `tool_result` is only its launch ack** ("Async agent
  launched…", `toolUseResult.status: async_launched`), and every one of them
  used to read ✓ done the moment it started. It ends in a later
  `<task-notification>` (`<task-id>` = agentId, `<tool-use-id>`, `<status>`
  completed / failed / killed / stopped / running, `<result>`), written up to
  three times -- a `queue-operation` enqueue, a `queued_command` attachment
  and a `user` message; only those three shapes count, since grep output and
  prose quote the tag too. A `stopped` one may carry no tool-use-id, so the
  ack's agentId is kept to match it. `claudeSubagentStatus`
  (`server/agent-tree.ts`) sets the contract: `running` (the process's
  `subagentRunning` says so, or an async agent not yet notified with a fresh
  transcript -- a finished parent turn is exactly when these keep going),
  `done` (a real result), `failed` (is_error, notification failed/killed),
  `stopped` ("[Request interrupted", notification stopped, or no result and
  not running), `ended` (finished, empty), `unknown`. Rows carry
  `parentAgentId` from a depth >= 2 meta; times stay epoch ms. Verified on
  this repo's own orchestrating transcript: 61 async agents, 58 done at their
  notification (45 s to 24 min after launch), 3 still running.
- **A nested subagent's result is in its SPAWNER's transcript, not the parent's**,
  and nesting is the common case: a real security scan here produced 90
  subagents, 80 of them depth 2 or 3. Reading only the parent reported all 80 as
  never having returned. The endpoint merges the Task records from the parent AND
  every subagent — the same scan already needed for per-subagent usage, so it
  costs no extra reads — which also yields `spawnedBy`.

- **Codex has native sub-agents too, and they are visible the same way.**
  `spawn_agent` gives the child its own rollout whose `session_meta` names the
  parent (`parent_thread_id`, plus `source.subagent.thread_spawn` with depth,
  nickname, role) and ends with `event_msg/task_complete {last_agent_message}`.
  The provider interface has optional `listSubagents` / `subagentStatus` /
  `readSubagentPage`, and the two endpoints dispatch on the adapter, not on
  `adapter.id`. Only the first line of each rollout is read to find children —
  and the WHOLE first line: a real `session_meta` is ~14KB of base_instructions,
  and an 8KB read silently skipped every child until a live check caught it.
  Cost is priced like Claude's: the GPT models are in `transcript-stats.ts`'s
  table, and a model missing from it is named as unpriced.
  **Those reads are incremental, and must stay so.** The panel polls the list
  every 5s while a turn runs; a UAT thread with 39 children (359MB of rollouts)
  once cost 41 store scans and a full re-read of every child PER POLL, all
  synchronous, and the gateway's event loop stayed blocked longer than the
  poll interval -- every request hung, verified with a CPU profile. Now a
  session_meta is read once per file for the life of the process, the store is
  scanned once per request (memo cleared on `setImmediate`), and
  `subagentStatus` folds only the bytes appended since its last call.
  `task_complete` is done only with a `last_agent_message`; empty is `ended`,
  and an `event_msg` `error` since `task_started` makes it `failed`.
- **What a Codex child row carries (2026-10-07).** On 0.159 every child's
  `agent_role` is null and its spawn message is encrypted, so the readable
  name is `session_meta.agent_path` (`/root/implement_dev101_runner`): the
  row has `agentPath`, `task` ("Implement dev101 runner", humanised last
  segment) and `nickname`; the tree shows "Agent · <task>" and the Brief tab
  "Task: ..." (never the result again). The same incremental fold now keeps
  `model` / `effort` (its own `turn_context`; `session_meta.model` is null,
  and the team's setting is not what it ran on), `tasks` (one per
  `task_started` -- a child is sent several), `firstStartedAt` (the row's
  `startedAt`, so its duration is the whole span and `inTurn` puts it in
  every turn it spans, idle turns between tasks included), `activeMs` (summed
  `duration_ms`) and `current` (its last completed command / MCP call / edit,
  shown as "Running · <step>"). Codex turns get a `turn-results` row too
  (`CodexTurnMeter`: the thread's `thread.tokenUsage.updated` growth, priced
  with the model the turn ran on; steps = completed tool items), so the main
  node's last turn, the terminal and Jev's context no longer go blank on
  ChatGPT.

## Workflow runs (`src/adapters/workflows.ts`)

A `Workflow` call writes its agents beside the session in a directory per RUN,
using the **same file shapes as an ordinary subagent** — so nothing about
reading them is new:

```
<configDir>/projects/<projectDir>/<sessionId>/subagents/workflows/wf_<runId>/
    journal.jsonl              {type:'started'|'result', key, agentId, result}
    agent-<agentId>.jsonl      full transcript, identical shape to a subagent's
    agent-<agentId>.meta.json  {agentType, spawnDepth}
<configDir>/projects/<projectDir>/<sessionId>/workflows/scripts/<name>-wf_<runId>.js
```

- Because the agent files are byte-identical to a plain subagent's,
  `readFilePage` opens one unchanged and the cost scanner already prices them.
- **`label` and `phase` are NOT persisted.** Checked against a run that used
  both: neither the journal nor the meta file carries them. So a run shows the
  phases it DECLARED — read out of the script's `meta` literal, which the tool
  requires to be pure, so it is pattern-matched rather than evaluated — and each
  agent is named by the head of its own prompt (`cachedBrief`).
- **Progress is the journal**, not mtime: `started` minus finished per agentId,
  where finished is a `result` OR a `failed` line (`{type:'failed', key,
  agentId}`). Ignoring `failed` left 10 of 15 real runs that had one
  "incomplete" forever. Runs carry `failed` and `live`; agents `failed` and
  `status` (running only while the run is live).
- **But liveness is NOT the journal.** It only gains a line when an agent STARTS
  or RETURNS, and the run directory's mtime only moves when a file is added, so
  three agents each thinking for ten minutes touch neither — a working run read
  as long-stalled and the island hid it. The agents' own transcripts are the
  heartbeat; they are stat'd only for a run that is still incomplete.
- **Incomplete is not the same as running.** A swap, a stop or a crash leaves a
  run short of its agents forever, and "0 / 4 agents · running" on a run that
  died hours ago is the same phantom-busy lie the conversation strip was fixed
  for. A run counts as live only if it is also moving (5 min).
- The accounts share one `projects/` tree, so every run is reachable through
  every configDir — dedupe by runId or one run lists three times.
- Runs are shown in the **Agent tree** (a "Workflow run" branch whose agents
  open their own history via `workflow-history`). The floating island that
  used to show them was retired on 2026-09-30.
- `runId` and `agentId` both arrive from a query string and are matched against
  the directory listing before reaching a path.

## Token cost (`server/transcript-stats.ts`)

Every assistant entry carries `message.usage` and `message.model`, so what a
conversation or a subagent spent is **recorded, not estimated**. One incremental
pass collects both that and the Task outcomes above.

- **Scanning is incremental and cached** (`transcript_stats` in
  `state/gateway.sqlite`, one row per path, holding a byte offset + running
  totals; only entries that changed are written). Transcripts here reach 627MB;
  re-reading one per request is not an option.
- Totals are for the **whole file**, always read from byte 0. A 627MB transcript
  takes 10.3s at ~61MB/s, which cannot happen inside one request, so it is read
  in **budgeted pieces that resume**: each call does bounded work, reports
  `partial`, and picks up where it stopped. Poll and the figure converges to the
  exact number (27 calls, ~350ms each, for the 627MB one). The panel says
  "still reading: 24.0 MB of 627.0 MB" rather than presenting a fraction as a
  total. `usage/all` sizes each read to the time it has left, so a chunk begun
  with 30ms remaining cannot overshoot the budget.
- The cache is **versioned** (`CACHE_VERSION`). v1 entries began mid-file under
  an older tail cap, so their totals are not whole-file numbers and are
  discarded rather than shown as if they were. v4 (2026-09-30) re-reads
  everything once so the async-agent fold above covers old transcripts.
- Dollars are **API list price for the same work**, not what Max billed (it is a
  flat subscription). An unpriced model is NAMED rather than blanking the figure;
  `<synthetic>` carries no tokens and is skipped.
- **Context chip (`ctx N%`, composer's quiet line).** A Claude turn's
  `turn-results` row carries `contextTokens` and `contextWindow` (both
  optional; old and Codex rows have none and the chip stays hidden).
  `contextTokens` is the LAST main-thread assistant message's `input +
  cache_read + cache_creation` tokens (`ClaudeContextMeter`,
  `server/turn-results.ts`), not a sum over the turn: that usage is what the
  next request carries, while summing counts the cached prefix once per step.
  Sidechain / subagent entries (`parent_tool_use_id`, `isSidechain`) are
  ignored, they have their own window. `contextWindow` is the largest in the
  result's `modelUsage` (1,000,000 for a `[1m]` model), never guessed: no
  `modelUsage`, no window, no chip. Compaction needs no code, the next turn's
  smaller number just replaces the old. Panel: neutral under 70%, amber 70-89%,
  stronger amber from 90%; same box in every state, so it never resizes the
  composer. Test: `test/browser/context-chip.cjs`, `test/context-meter.test.ts`.

## Gateway SQLite (`state/gateway.sqlite`)

The busiest whole-file JSON stores moved here (2026-10-01): each used to be
rewritten, and mostly re-parsed, on every change.

| table | was | notes |
|---|---|---|
| `transcript_stats` | `transcript-stats.json` (4.3 MB rewrite per scan) | per-path upsert of changed entries; old `CACHE_VERSION` rows and vanished transcripts dropped at load |
| `routing_history` | `routing-history.json` (2 fsyncs per routing event) | newest 3000 kept |
| `message_receipts` | `message-receipts.json` | 30 days or the newest 5000, whichever is more |
| `artifacts` | `artifacts.json` (re-parsed on every list/add) | `seq` = library order; `removed` stays a soft flag |

- `server/sqlite.ts` is the helper (WAL, `synchronous=NORMAL`, versioned
  migrations, refuses a newer `user_version`); `server/gateway-db.ts` holds ONE
  connection per state dir, which every store fetches per operation (the
  manager builds `RoutingState`/`ArtifactStore` per call). Closed on SIGTERM
  and `onModuleDestroy`; the next access reopens it.
- **Import / rollback rule.** At every open, an old JSON file that is present
  is imported in one transaction (upsert by key, the file wins), then renamed
  `<name>.migrated-<ts>` and kept. Rollback = rename it back and run the
  previous image (writes made since then stay only in the database). A file
  that does not parse at all is LEFT IN PLACE, logged, and not imported: the
  table is used as is. For receipts that means a request id known only to the
  broken file loses its duplicate-send guard. Only the rebuildable stats cache
  is set aside as `.corrupt-<ts>`. `legacy_imports` records each import.
- The offline backup/restore and recovery report (`project-spaces-recovery.ts`)
  include it as a database; the report reads `artifacts` read-only through
  SQLite, plus a legacy `artifacts.json` not yet imported.
- **`projects.json` deliberately stays JSON for now**: the recovery and
  migration tools fingerprint and read it raw, and ~114 call sites go through
  the registry.



`send_message` lets one conversation drive another, which is also how two of them
get stuck: A asks B to debug something, B reports back, A asks a follow-up, and
neither can see that the pair is going nowhere. Both brakes are enforced in the
gateway, not asked for in a prompt.

- **Relay checkpoints, not a cap (2026-10-14, owner's request: "make it a
  confirmation/nudge for the AI instead of blocking it").** Every AI→AI send
  belongs to a chain and each hop increments its depth. The first
  `SessionManager.RELAY_HOP_LIMIT` (6) hops are free, as under the old cap; at
  hop 7 and every 6 hops after (7, 13, 19, ...) a send or steer that did not pass `confirmRelay: true` is held: nothing is sent, and
  the route answers HTTP 409 `{error: 'relay_confirm_required', hops,
  checkpointEvery: 6, message}` (`RelayCheckpointError`). The MCP tools
  (`send_message`, `steer`, `send_chat_message`, all with `confirm_relay`)
  turn that into plain text starting "Not sent yet (relay checkpoint):" plus
  the nudge (`relayNudge`): is this converging? if the other side repeats
  itself, stop and report to the user; to send anyway, call again with
  `confirm_relay: true`. A confirmed call is delivered (receipt
  `confirmedCheckpoint: true`) and the next check is 6 hops later (13 after a
  confirmed 7). There is
  no hard cap. `confirmRelay` with no checkpoint due is ignored. Depth
  follows the CHAIN, not the pair, so routing through a third conversation
  does not dodge it. Every AI send's receipt carries `hopsUntilCheck`
  (6 at hop 1, 1 at hop 6, 6 again after a confirmed 7; `hopsLeft` is the
  same value under the old name). Delegates' sends and
  steers count on their orchestrator's chain and confirm the same way.
- **Only a human resets it.** A panel message clears the chain
  (`clearRelayChain`). Stopping a conversation does NOT, otherwise a pair
  could halt each other to skip the checkpoint. In **approval** mode the
  operator is the reset: an approved send is human-origin, so the count starts
  over and the checkpoint never fires on an exchange they are waving through.
- **`stop_conversation`** aborts a conversation's turn AND drops its queue —
  stopping the turn alone just lets the queue drain into a new one. Ungated,
  unlike a send: a brake that waits for a human is not a brake, and the worst it
  can do is end a turn early. It hands back no hops.
- **`message_self`** has its own separate bound (`SELF_QUEUE_LIMIT`, 5), reset by
  any message the conversation did not send itself.

Both counters are in memory. A restart re-earns them, deliberately.

### AI steers (2026-10-07)

An AI can put text INTO a running turn instead of queueing it after:
`send_message {steer: true}`, the `steer` tool (`text`, optional
`project_id`/`session_id`) and `message_self {steer: true}`.

- **Only into a gateway turn in flight** (`SessionManager.steerFromAi`):
  `runs` must hold the conversation AND the pool entry must be `busy`
  (`injectMessage(..., {requireTurn})`). An idle process is never steered,
  since it would start a turn no gateway run tracks. Not steerable = the
  caller's old path: queue if busy, a new turn if idle. Receipts say which
  (`steered` / `queued` / `started` / `pending_approval`).
- The text carries its sender marker (`withMessageSender`), a live `steered`
  event shows it at once, and the journal keeps it as a `user` row flagged
  `steered`. `buildTurns` and `lastPromptAt` skip flagged rows, so a steer
  never splits a turn. The panel labels it "Steered into the running turn".
- **Brakes.** A cross-conversation steer is a relay hop (`deliverMcpSteer`),
  so two conversations steering each other hit the same checkpoint at 7
  (and 13, ...), confirmed with `confirm_relay`. A self-steer (no
  target) counts on the `message_self` streak (`steerSelf`). A delegate with
  no target steers its ORCHESTRATOR (`steerFromDelegate`): no approval (the
  owner's choice), counted on the orchestrator's relay chain, and only while
  that delegate's own turn runs. The route (`POST /api/conversations/steer`)
  decides who skips the approval gate from the caller's identity, not from a
  flag the caller sets.
- **Approval mode**: the card says "Steer into the running turn". Busy is
  re-checked at approval. If the turn has ended, the message goes as an
  ordinary send and the approval's `note` says "Delivered as a new message:
  the turn had ended." An approved steer is human-origin, so the relay
  count starts over. Delivery is async (`delivering`), and the tool polls
  until it clears.
- **Delegate reports** gated `needs_orchestrator`/`blocked` are steered into a
  busy orchestrator's turn (unless an earlier wake is still queued; then
  they merge into it). The report's `queueId` becomes `steered:<messageId>`,
  never a queue id, so `autoDismissible` treats it as consumed. `done` and
  `needs_human` keep their batching.
- **Codex steers are acknowledged.** `turn/steer` (and a between-turn
  `turn/start`) wait up to 3 s for the app-server's reply
  (`CodexTransport.steerAck`). An error reply or no reply counts as not
  steered and the caller queues. Before, replies were dropped, so a stale
  `expectedTurnId` was reported as steered and the text was lost. That
  includes the ChatGPT advisor's steers. A `turn/steer` while the turn id is
  not back yet is refused rather than sent as a second `turn/start`.
  `steerSession` is async now.
- **Subagents**: a Claude Task subagent shares its parent's x056 MCP server
  and env, so `steer` with no target lands in the parent's running turn
  (tested through the tool, the route and a busy run). Codex child agents
  inheriting the MCP server is **unverified**.

### New conversations from MCP must choose (2026-10-28)

Owner: an AI that creates a conversation has to fill in the provider, model,
effort and agent team "so they actually put some thought to it". Enforced in
the gateway (`server/new-conversation-guard.ts` over the shared check in
`scripts/x056-new-conversation.mjs`). The bridge runs the same check first and
returns the same message:

- **Routes.** `POST /api/conversations/send` with no `sessionId` (MCP-only,
  so it always applies) needs `provider`, `model`, `effort` and
  `helpers.team`. `POST /api/chats` needs `provider`, `model`, `effort` and
  `team` only when the bridge marks the call `mcp: true`; the panel's dialog
  is unchanged. `POST /api/cron` with a `projectId` and no `sessionId` needs
  `provider`, `model`, `effort` and `team`.
- **Values.** All four must be explicit: no empty value and no `auto`; `team`
  is a boolean. Claude takes fable / opus / sonnet / haiku or a full
  `claude-*` id, at low..max or ultracode. Codex is checked against the live
  catalog (the `/api/models` list, re-read at most every 5 s; legacy ids map
  forward first), at that model's efforts. A 400 names what is missing or
  wrong and lists every valid choice for the chosen provider.
- **Title (2026-11-04, Efran).** The title is required too: `title` on
  `send_message` and `schedule_task`, `name` on `create_chat`, 1-120
  characters on one line. It is kept as a manual title, so automatic titling
  never replaces it, and it is ignored for an existing conversation (never a
  rename). Cron jobs stored before this have no title and keep working.
- **Provider is plumbed through.** `TurnRunOptions.provider` /
  `McpApproval.provider` reach `start()` -> `prepareProjectWork` /
  `addConversation`, and `conversationRunPrefs` uses it before its fit filter.
  A new conversation in a Codex project asking for `opus` used to run on
  Codex with the model silently dropped. With an explicit provider other than
  the inherited one, `prepareProjectWork` drops the inherited model, effort
  and account. `launch()` updates the project's saved model and effort only
  when the conversation runs on the project's default provider. Before this,
  a Claude conversation left `opus` as a Codex Work's default, and that Work's
  next conversation failed.
- **Not covered.** Sends to an existing conversation, a send to a Chat project
  with no `sessionId` (it continues the Chat's one conversation), `delegate`,
  `send_chat_message`, `message_self`, `steer`, and anything internal
  (`deliverMcpMessage` itself is unguarded).
- **Cron.** A new-conversation job stores `choice` and uses it only while the
  job has no `sessionId`. The first run binds the job to the conversation it
  created, and later runs go there without overriding later changes. Jobs from
  before the rule have no `choice`, keep running on the project defaults, and
  are grandfathered. Approvals already pending when this shipped replay as
  before.

## Notifications (`server/notices.ts`, 2026-10-01)

Three live days had pushed ~500 "finished - tap to continue" to both phones,
most of them relays and cron, while an approval, a parked turn and a failed
cron job pushed nothing. Now ONE function decides:
`noticeFor(event, ctx) -> { tier, category, title, body, link, tag, id }`.
The manager attaches it to each event as `notice`, so the push, the bell, the
sidebar dots and the desktop fallback all use the same words. Change copy or
tiers THERE, and keep `test/notices.test.ts` in step.

- **Tiers.** `urgent` (pushed even for automated turns): a question, an MCP
  approval while pending, a delegate `needs_human`, a parked turn with no
  reason (every account out) or `waiting_for_reset`, a failed turn (any
  origin but advisor/autopilot, which are `normal`), `cron_failed`.
  `normal`: a turn a HUMAN started that ran >= `LONG_TURN_MS` (45 s), an
  autopilot run's end (one per run, "after N steps"), a parked turn, the
  restart notice. `quiet` (bell + dot, no push): short turns, relays, cron,
  delegate wakes, advisor follow-ups, delegate progress, a failover that
  worked. `none`: stopped turns, autopilot steps, per-conversation
  `turn_orphaned` (collapsed into ONE `restart_interrupted` per boot, id
  `restart:<bootAt>`).
- **Origin** = the sender kind of the turn's request (`originOf`: none ->
  human, automation -> cron, conversation/mcp -> relay, ...), carried with
  `turnStartedAt`/`durationMs` on `session_done`, so it reaches
  `conversation_settled` through the completion gate unchanged.
- **Words.** Title = the conversation title, never "New chat" alone ("New
  chat · {project}"), 60 chars on a word. Body = `{project} · {provider}` on
  its own first line for a Work project, then what happened: duration + the
  cleaned reply (a closing question leads), the failure in plain words, the
  question, the approval preview. Tag `x056-conv-<sid>` (newer replaces
  older) or `x056-urgent-<id>`.
- **Presence.** Safari shows every push, so the gateway decides: the panel
  `POST /api/presence {clientId, projectId, sessionId, visible, endpoint}`
  on change and every 15 s while visible (30 s TTL, `server/presence.ts`).
  Nothing is pushed for a conversation some visible panel is showing; while
  any panel is visible, non-urgent pushes go only to that device.
- **Per device** (`push_settings`, keyed by a hash of the push endpoint):
  "Needs you" always on; "Finished long turns I started" (default on);
  "Automation and background" (default off: relays/cron/delegates stay
  quiet; on: pushed); quiet hours in the device's own zone, urgent included.
  `GET/POST /api/push/settings`, `POST /api/push/test` (this device only).
  Panel: Settings > Notifications (`/settings/notifications`).
- **Sent ids** live in `push_sent` (gateway.sqlite migration 3, 7 days), so
  a deploy does not resend. Pending questions older than 3 days are
  `stale` (still answerable, not counted by the bell); 14 days are purged at
  boot. The tab title shows "(N) " for what needs you; the app badge is the
  bell count.

- **A tap opens what the notice is about (2026-12-30, Efran: "clicking on
  notifications does not always open the relevant convo").** App: a chat
  opened over another kept the old one, because SwiftUI reuses a destination
  whose route is swapped in place (`routes()` gives each its `.id(route)`),
  and an open sheet stayed on top. `AppModel.jumps` is bumped by every tap;
  **a new sheet's content needs `.closesOnJump()`**. `openNotice`: an approval
  opens Home (its buttons are there), a login notice Accounts, any other
  without a project Home. Panel: a project not yet in `projCache` (the list is
  not refreshed while the tab is hidden) is loaded first, and a notice about no
  conversation opens its own link. A restart that stopped ONE conversation
  names it in its notice, not in the event. **iOS reports a stream as open
  only with its first body byte**, so on a quiet gateway a cold start had no
  chat list (no title, no card) until the 15 s ping: the app now loads the list
  without waiting (`firstLoad`) and the stream route pings at once. Tests: `testTap*` in `FlowTests`,
  `NotificationTapTests`, browser `notification-open.cjs`.

## Live Activities: the iPhone's Lock Screen (`server/live-activity.ts`, 2026-12-29)

Efran: "i need a way to disable live activities and pls improve live
activities. make it more useful."

- **The gateway alone decides what one shows** (`TurnContent`, the same keys as
  the app's `ContentState` in `ios/Shared/TurnActivity.swift`; every newer key
  is optional on both sides). It goes out as an ActivityKit push (a locked
  phone's app is asleep) and as a transient `live_activity` event for the open
  app. The app used to keep a second copy of these rules: do not bring it back.
  `test/fixtures/live-activity-table.json` is shared: the gateway test runs its
  events, `X056Tests` decodes the contents and checks that each one stays
  within iOS's 160 points.
- **Not over when the turn is.** It holds for agents the turn launched ("2
  agents still working"), a recap, autopilot's next step, a usage limit that
  resets within 7 h (`paused`, a countdown), and a question: that stays up
  until answered or dismissed. It ends with the reply's first lines
  (`conversation_settled`), never one marked `ownerHidden`. Then 20 min on the
  Lock Screen (1 min when stopped), or until the chat is opened.
- **Shows** the task in progress and "3 of 7 tasks" (`taskProgress`), the
  current step, agents, autopilot steps left.
- **Buttons** (`ios/Shared/TurnActions.swift`, run in the app's process, phone
  unlocked): Stop, and a question's options, only for ONE question that fits
  whole (`askContent`: 76 characters, 2 options of 20 or 3 of 12). An answer is
  sent only while that card's `at` is still open, over `/api/steer` with
  `answersQuestionAt`, so it goes into a running turn or starts one.
- **Registration**: `POST /api/push/apns/activity` twice, first with the
  activity's `id`, then with its push token too (a token can take seconds).
  `sweep()` ends once a minute what shows as running with nothing behind it,
  seen twice (a restart, a missed event).
- **Off switch**: the app's Settings > Lock Screen > Live Activities takes down
  all of them and starts none; below it, "Start one for every message I send"
  off leaves only "Follow on Lock Screen" in a running chat's menu. Per
  iPhone, nothing on the gateway. Signing out ends them too.

## Connected accounts: the Ledger (2026-11-13)

Efran found the six-column accounts table unreadable and picked draft A
"Ledger" of four (`design/panel-drafts/accounts-table-2026-11-13/`, published
on Think). `renderAccountRows` and the separate routing / Extra credits card are
gone; the `lg*` functions in `control-room.js` render it.

- **Shape.** One section per provider (ChatGPT first, `account-provider-sort`
  asserts it), a header line ("3 of 8 ready · serving: X · N signed out"), one
  fixed-height row per account sorted by state, and a footer with the routing
  summary (Change -> `settings('routing')`) and that provider's extra-credits
  switch (`data-allow-credits`, same `/api/accounts/routing`). Layout follows
  the LIST's width, not the viewport: under ~800 px rows go two-line. That is a
  ResizeObserver in `wireLedger` toggling `lg-w1090` / `lg-w800` on
  `#accountRows`, NOT a CSS container query: WebKit clamps the scroll position
  when a size container's contents are replaced (`innerHTML`), so in Safari
  every refresh or row expand threw the page to the top (Chromium unaffected;
  reproduced in WebKit, `/app/state/pw-webkit/env.sh` runs Playwright WebKit
  here). Never put `container-type` on anything whose contents get rebuilt.
  Rows follow the router's order (`policies[provider].order`).
- **States each get their own mark and word**: Serving (`active`, green edge),
  Ready, Resting (amber, "back ~17:36 / in 1 h 36 m", estimated says so),
  Signed out (red, a Sign in button on the row), Signing in (`signingIn`,
  Continue), Paused, Not checked yet (never green), Preparing
  (`notReadyReason`). Usage shows only the windows that apply, the binding one
  heavy; stale or failed reads dim the bars and say "read 5 d ago" in the
  time cell. Sign-in lifetime shows only at <= 10 days.
- **Actions.** Click a row for the inline detail (all windows, read age,
  error, retry, capacity, period activity) and every action: next message,
  pause/resume, sign in, override limit, design access + login, remove (shared
  `removeAccountFlow`). Rename stays in the old `accountDetail` dialog
  ("Rename & details…"). The ⋯ menu repeats the main ones on desktop.
- **New row fields** (GET /api/accounts, all optional, cheap reads):
  `signingIn` + `signingInSince` (a Claude RE-login in flight,
  `SessionManager.signingInConfigDirs()`; onboarding logs into a pending dir
  that is not a row yet), `notReadyReason` (the router's adapter string, e.g.
  Codex indexing), `plan` (Claude `subscriptionType` from the already-read
  credentials file; Codex `planType` from the usage reading).
- Tests: `test/accounts-ledger-fields.test.ts`, browser `accounts-ledger.cjs`
  (grouping, serving mark, signed-out button, expansion aria, one row height,
  no overflow at 390) plus the updated `account-*` tests. `control-room.cjs`,
  `refinement.cjs`, `refinement-details.cjs`, `workspace-enhancements.cjs` and
  `conversation-bubbles.cjs` already failed on main before this (chat-mode and
  menu assertions), unrelated to the table.

## Shared state store (`server/state-store.ts`, 2026-11-18)

Typed CURRENT state ("what is live, who owns it, what was decided"), so
notes stop going stale. The idea came from a friend's object-oriented memory for
GrayTern; this store takes the idea only and holds NO GrayTern records
(owner, 2026-11-18). Design and decisions: `docs/state-store-design.md`.

- **Entity** `<type>:<slug>` (types release, service, ownership, decision,
  account), title, scope (`global` / `space:<id>` / `project:<id>`), status
  (`active` / `retired`, never deleted), revision, owner conversation. Each
  field: `{value, basis, evidence[], by, at, staleAfter?, writer}`. Basis
  `observed` (needs evidence), `declared` (the owner's word), `inferred`.
  Readers get `stale`, `unverified`, `ageMs`. Per-type schemas
  (`STATE_SCHEMAS`): `decision` is strict and declared-only; release
  backend/panel/pending/liveSince and the account fields are system-owned
  (only `produce()`, never REST/MCP).
- **Write rules** (store-enforced, one transaction): `expectedRevision`
  (0 creates) else 409 `state_stale` with the current record; inferred never
  replaces non-stale observed or declared, observed never replaces declared
  unless operator/external (409 `weaker_basis` with the proof); a different
  writer's different observed value within 10 min is a `state_conflict`
  notice (tier normal). Unchanged value+basis writes no revision. History
  keeps every revision with the memory-style actor string.
- **Who is writing** (`writerFor` in `server/state.controller.ts`): the
  trusted /mcp via pair = external (writes ON by default,
  `allowExternalStateWrites`; agent markers 403 `agent_caller`; each write
  -> `state_external_write` in events.jsonl); `delegate` body = delegate
  (inferred only, only on its orchestrator's entities); caller ids = agent;
  none = operator (panel). Declared from an agent needs `message` evidence
  whose message the conversation journal shows was sent by a human: by
  `messageId` or by `quote` (>= 8 chars, newest human row containing it).
  The journal keeps 200 rows, so only recent messages verify.
- **Storage**: gateway.sqlite migrations 8 (entities, revisions, fts5
  `state_fts`, producer keys, settings) and 9 (pins, key last-use). Both are
  idempotent (`IF NOT EXISTS`, a column check), because tests rewind
  `user_version` and replay them.
- **Producer** (`server/state-producer.ts`, started in main.ts only when
  the deploy dir exists and `X056_STATE_PRODUCER` != off, so the dev instance
  never writes it): `release:x056-prod` every 30 s. backend/panel = what the
  process RUNS (VersionInfo / FrontendReleases, `system:gateway`); liveSince
  and pending from `.deploy/status.json` / `requested` / `revision`
  (`system:deployer`). deployer.sh never writes "building"/"waiting", so
  pending says "requested (building or waiting for idle)".
- **Tools** (x056 MCP, both providers): `state_get`, `state_list`,
  `state_set`, `state_history`; the system note tells agents to read before
  claiming and record after a deploy, swap or ownership change. Live event
  `state_changed` via `manager.broadcastTransient` (subscribers only).
- **Pins + context (phase 2, `server/state-pins.ts`)**: up to 12 pins per
  `project:<id>` / `space:<id>` (`state_pins`, GET/POST `/api/state/pins`,
  MCP `state_pin`). `launch()` puts a `[Pinned state]` block (space pins,
  then project, max 6,000 chars) INSIDE the `[Shared memory reference]`
  block, so every reader that strips memory context strips it too; skipped
  when memory is turned off for that turn (`enabled: false`), kept when
  memory merely fails. `[[state:<id>]]` in a note expands only in the
  injected copy.
- **Signed caller identity (`server/caller-sig.ts`)**: `X056_CALLER_SIG` =
  HMAC-SHA256 of `conv:<pid>:<sid>` / `delegate:<id>:<pid>:<sid>` under a
  PERSISTENT key (`state/secrets/caller-sig.key`, 0600), in each bridge's
  env (not part of process identity, so no respawns). The stdio bridge sends
  `X-X056-Caller` + `X-X056-Caller-Sig` on every call; in-process `/mcp`
  sends neither. An agent claim without a valid sig is `unsigned`: inferred
  only, owner null; declared (owner quotes) needs a signed caller. Pinning
  does not (owner, 2026-11-19): unsigned callers pin within their own
  project/space like signed ones. An unsigned DELEGATE is treated as an
  unsigned agent (owner, 2026-11-19): it may create, inferred only, owner
  null, actor `agent (unsigned) · set · delegate <id> of <pid>/<sid>`. It
  stops casual impersonation, not a determined agent: every session can
  read another's `state/mcp/<sid>.json` (same uid); the owner accepted that
  gap on 2026-11-19.
- **MCP evidence (phase 3, `server/state-evidence.ts`)**: a signed agent's
  `mcp` evidence on an observed field must match a call of that server/tool
  in its OWN transcript within 30 min (last 4 MB; Claude `mcp__<server>__<tool>`
  with non-alphanumerics folded to `_`, Codex `McpToolCall` items) ->
  `transcriptChecked`, else 400 `evidence_not_found`. `verified` stays false.
- **Producer keys (`server/state-keys*.ts`)**: operator-only routes
  `/api/state/keys` (agent markers and the /mcp via path refused); secret
  `x056sk_...` shown once, sha256 at rest. `POST /api/state/produce` is
  `@Public` and takes ONLY `X-X056-State-Key`: prefix-scoped ids, observed
  with evidence (stored unverified), 60 writes/min, `state_producer_write`
  in events.jsonl. Prefixes never cover `decision:`, `account:` or the
  gateway's own release id. Known gap, accepted by the owner on
  2026-11-19: any token holder (agents included) can mint a key over plain
  REST, as with `/api/memory/bulk`.
- **Account producer (`server/state-account-producer.ts`)**: `account:<name>`
  (signedIn, state, loginExpiresAt, plan) every 60 s from the same cheap
  reads `GET /api/accounts` makes (a copy of that logic, never the route,
  which can launch a usage probe). Runs on the dev instance too (its own
  store). Removed accounts keep their last record.
- **Panel**: Memory page > State (`/memory?tab=state[&id=<id>]`, also inside
  a project's Memory page). Neutral basis badges (observed filled, declared
  outline, inferred dashed), amber only for stale. Edit as owner writes
  declared; the lock list of system-owned fields is a COPY of
  `STATE_SCHEMAS` in control-room.js, so change both. Test:
  `test/browser/state-tab.cjs` (seeds with revision 0: fresh fixture).

## Per-conversation worktrees (2026-11-13)

Two chats on one repository (Valid Workspace BE and FE, say) shared ONE checkout
and collided: dirty trees, stashes, commits on the wrong branch. A conversation
can now ask for its own `git worktree`. Opt-in, never automatic.

- **Gateway-owned, NOT the CLI's `--worktree`.** That flag moves the cwd inside
  the CLI, so the transcript would be filed under a directory the gateway never
  passed, and `checkClaudeTranscript` (keyed by the cwd the gateway handed over)
  would call every resume "missing". Here the gateway picks the path and passes
  it as the process cwd, so launch, resume, transcript lookup and Codex
  `thread/start` all see one stable directory. `server/worktree.ts` is the
  module; every git call is `execFile` with an argument array (never a shell),
  30 s timeout, asynchronous.
- **State**: `Conversation.worktree {path, branch, baseRef, createdAt}`
  (`projects.json`, copied into conversation rows). `SessionManager.launch()`
  asks `conversationWorktree(pid, sid)` first and replaces whatever cwd its
  caller computed, so `continueSession`, queue drains, cron, limit-resume and
  every resend land in the worktree; the path is used only while it stays
  under the project folder (`worktreeInside`). Delegates of that conversation
  (same project) run in it (`startDelegate`). The agent tree payload carries
  `worktree` and shows a "worktree · branch" chip; the header shows the branch
  on the project line (`#wtChip`, `updateTitle` in `control-room.js`).
- **Creation** happens at the first turn of a NEW conversation that asked:
  `start()` only PLANS (`planWorktree`: `<repo>/.claude/worktrees/rc-<id8>`,
  branch `rc/<slug>-<id8>`, slug = `[a-z0-9-]` from the title, so spaces,
  quotes and leading dashes cannot reach git) and refuses early with "not a
  git repository" when the project folder's `.git` is not a directory (a
  linked worktree or a submodule is refused too: the repository ROOT is
  required). The git run is inside the turn's async part (`runWithTree` in
  `launch`): `rev-parse` the base (`HEAD` pinned to its commit, stored as
  `baseRef`), `.claude/worktrees/` added to `.git/info/exclude` (not
  `.gitignore`, and not at all when already ignored), then `worktree add -b`.
  A failure fails THAT turn with git's own text (`session_error`) and spawns
  no CLI; a retry (the next message) finds a half-made branch and reuses it.
  The main checkout is never touched: no checkout, reset, stash or clean.
  Both providers work (cwd is just a path); an existing conversation can not
  be given a worktree later (no migration of a live transcript).
- **Opt-in surfaces**: the panel's blank composer shows "Isolated git
  worktree" (`#wtOptRow`) only for a NEW conversation in a project whose row
  says `isGit` (`.git` directory, cached 30 s), unchecked, sent as
  `worktree: true` on `POST /api/sessions`. MCP `send_message {worktree}`
  (new conversation only) rides `POST /api/conversations/send` ->
  `TurnRunOptions.worktree` -> approval -> `start()`; it is NOT part of the
  "must choose" guard (`new-conversation-guard.ts` is unchanged) and a
  non-git project is a 400 before anything is queued. The project-spaces
  `newWork` flow has no checkbox yet (the server handles it: `start()` sets
  the worktree after `prepareProjectWork`).
- **Lifecycle: never automatic.** Archive and delete of a conversation leave
  the worktree and its branch. `GET /api/conversations/worktree` reports
  `{exists, clean, changes[], unmerged[]}` (unmerged = commits on the branch
  that no other branch, remote or tag holds; NOT `--all`, which counts the
  worktree's own HEAD). `POST /api/conversations/worktree/remove {projectId,
  sessionId, discard?, confirmUnmerged?}` runs `git worktree remove` (never
  `--force` unless `discard: true`), keeps the branch, clears
  `conversation.worktree` (the conversation then uses the project folder; its
  transcript is relinked by `checkClaudeTranscript`). Dirty without `discard`,
  or unmerged commits without `confirmUnmerged`, is a 400; a running or
  background-working conversation is 409. Panel: "Remove worktree..." in the
  conversation menu (control room `rowConversationMenu`, and the legacy
  sidebar menu); the dialog lists unmerged commits and offers a labelled
  "Discard these uncommitted changes" box that must be ticked when dirty.
- **Storage sweeper**: a linked worktree was already M3 material (and
  protected by the project-level busy check and live processes). New: the
  `conversationWorktrees` option (`SessionManager.conversationWorktrees()`)
  protects a conversation's own worktree (and anything inside it, such as its
  `node_modules`) while the conversation runs or has background work, and for
  `SWEEP_IDLE.worktree` (30 days) after its last activity; an unreadable
  list fails the run closed like the other live-use sources.
- **Known limits**: Claude's auto-memory for the project is keyed by cwd, so a
  worktree conversation starts with an empty per-directory memory (the
  gateway's own memory store is unaffected); the file browser and the
  workspace routes still resolve relative paths against the PROJECT folder;
  `.env` and other untracked files of the main checkout are not in a new
  worktree. Tests: `test/worktree.test.ts` (real temporary repos),
  `test/storage-sweeper.test.ts`, browser `worktree-toggle.cjs` (fixture with
  `X056_TEST_GIT=1`).

## Scheduled tasks (cron)

A conversation can schedule a prompt to be sent on a repeating schedule, via the
`schedule_task` / `list_scheduled` / `pause_scheduled` / `cancel_scheduled` MCP
tools; the panel's ⋯ → **Scheduled tasks** lists, pauses and deletes them.

- **`once: true` for anything meant to happen one time.** Written as plain cron,
  "deploy at 3am tonight" is `0 3 * * *` — a job that fires *every* night, and
  the surprise lands a day after everyone stopped thinking about it. A one-shot
  deletes itself after it runs; if its delivery FAILS it is disabled instead, so
  the reason stays visible and it cannot fire unattended a day later.
- **Times are Asia/Jakarta by default, not UTC** — this container runs UTC, so a
  job stores an IANA zone and is matched against the wall clock in it. Override
  per job with `tz`.
- 5-field cron (`minute hour day-of-month month day-of-week`). Both day fields
  restricted means OR, as in standard cron.
- Delivery goes through the same path a cross-conversation send uses, so a job
  firing at a busy conversation queues behind the running turn.
- Jobs live in `state/cron.json` and survive restarts and deploys.

## Usage-limit auto-continue (`server/limit-resume.ts`, 2026-10-27)

Efran via Bot: conversations stopped at "You've hit your session limit ·
resets ..." and never went on. Contract and forensics:
`docs/limit-resume-contract.md`.

- **The cause was out-of-turn limits.** A turn ends at `result`; a
  background agent then wakes the model, and that agent or the woken reply
  gets the 429. Those events went only to the pool's idle sink, which never
  reached the failover classifier, so the account was not marked, nothing
  failed over, and the completion gate settled the conversation as "finished"
  with the limit text as its reply. All three reported stops (2026-10-26)
  were this, with another account eligible every time.
- **Now idle events are classified** (conversation and delegate processes),
  but only the MAIN thread's own limit acts: the synthetic `error:
  'rate_limit'` reply or a top-level 429 `result` (a `rate_limit_event` or a
  failed agent alone does nothing). The gateway marks the PROCESS's account
  (from its configDir, not the routed one; never for a model-only window such
  as an Opus limit), logs `limit_detected {outOfTurn: true}`, collects the
  background tasks the limit killed (failed `task_notification`s), destroys
  that process at the woken reply's `result` (or 5 s after) and sends ONE
  continue turn, sender kind `limit_resume` (visible in the owner and Bot
  views; the panel shows it as "Auto-continue", one line until opened), naming
  the dead agents to re-run. Destroying the process is load-bearing: the pool
  runs a new turn on a conversation's ACTIVE process whatever its account, so
  the continue would otherwise land on the limited process and bench the
  healthy account it was routed to. No "finished" settle, no recap. If a
  gateway turn started during the wake, no continue: the dead agents are
  steered into that turn instead.
- **Reset times are parsed from the text** (`parseLimitReset` in
  `src/detector.ts`: "8:30am (UTC)", "3pm (Asia/Jakarta)", "Oct 30, 9am",
  "in 2h 10m", ISO), relative to the MESSAGE time, never rolled past now, so
  a reset already in the past means "go now", any reset capped at 8 days. A
  structured `resetsAt` wins but the later of the two is kept (one weekly limit's `resetsAt` looked like
  the 5-hour window). `earliestReset` returns only the future. The 30-minute
  guess is left for a limit with no reset anywhere.
- **Parked turns resume.** Every account out -> a persisted record in
  `state/limit-resume.json` (`continue`, `resend` for a turn that never
  started -- original prompt, sender, model, effort, files -- `autopilot` for a
  parked autopilot step, `delegate`). A 30 s tick fires it at `until + 60 s`
  (or earlier, on any tick where the router -- same model and capability
  context -- would take it), through the ordinary send path. It survives
  deploys; a past record fires at boot; a corrupt file is set aside. Cleared
  by a human turn since, a stop, delete or archive, or a pending question.
  While a record waits, cron/relay/agent sends QUEUE behind it, and a parked
  owner message (`resend`) is never replaced by a later park. Brakes: 3
  auto-continues per conversation without a human message; 6 "no account"
  re-parks; guard refusals and failed sends retry 5-minutely for 24 h. The
  queue no longer drains into a second park.
- **Delegates**: an idle limit becomes a follow-up; a parked delegate waits
  (`waiting_for_reset`) instead of reporting BLOCKED, and reports BLOCKED only
  if its record gives up.
- **Notices**: continuing now is quiet; waiting on a real limit is `normal`
  ("Paused by a usage limit until HH:MM; continues automatically"), quiet for
  an automated conversation. Urgent `needs_you` when the owner must act: a
  park with no account actually limited (signed out/paused), gave up, braked,
  or a parked owner message that will not be sent (quoted). A continue ends
  as quietly as the turn it continues (origin kept as `resumeOf` /
  `resumeOrigin`). `GET /api/limit-resume` lists records.
- Not covered: an out-of-turn Codex limit has no test of its own (the path is
  shared); a prompt held during the wake still lands once on the limited
  account and fails over in-turn.

## Storage sweeper (`server/storage-sweeper.ts`, 2026-10-27)

Efran via Bot: delete regenerable data automatically, everything else only
from a manifest he approves, and log every run. Contract with as-built notes:
`docs/storage-sweeper-contract.md`.

- **Scope**: `state/chats/*/work`, the workspace root, container caches, and
  dind via the `docker` CLI. Never host Docker, never anything else in
  `/app/state`. **The live Claude transcripts are
  `/home/efran/.claude-x056-a/projects`** -- every account's `projects/`
  links there, so the dir called an orphan above holds them; protection is by
  realpath, computed each run from `accounts.json` (unreadable = nothing runs).
- **PROTECTED, never offered**: transcripts, uploads, artifacts, worktrees
  whose gitdir is missing (their `node_modules` may be offered, never their
  source), any checkout whose detached HEAD no ref contains (the UAT
  checkout), dirty or untracked files, `poc-ahu-ai` and `ahu-codebase` (the
  dev instance works there -- the latter is bind-mounted into its containers
  inside poc-ahu-ai -- invisible to every live-use check), `*rollback*` images, running /
  `pin-*` / data-holding containers, any path a live process uses (cwd, open
  fds, cache env, running containers' bind sources), and any chat that is
  running, has background work or queue items, is a cron target or has a live
  workflow.
- **AUTO** (daily 04:00 Asia/Jakarta, `X056_SWEEP_AT`; the schedule is
  OPT-IN, `X056_SWEEP=on` in production's `.env`, passed by `compose.yaml` --
  the dev instance must never sweep, and a workspace root inside
  `poc-ahu-ai` refuses everything but a dry run): `node_modules` and pure caches (`.next/cache`, `.vite`, `.turbo`,
  ...) in FINISHED worktrees (linked, clean status, HEAD in some ref, a
  lockfile, idle >= 7 days); `go clean -cache`, pip/npm caches, old
  `/tmp/go-build*`, `pnpm store prune`; dind build cache > 7 days. A
  `node_modules` holding a `.git`, or a checkout using `patch-package`, goes to
  the manifest instead. Never `git worktree prune`, `gc` or `clean`, never
  follows a symlink, every item is re-checked right before deletion, and a
  run ABORTS when the process table, mount table, project list or running
  dind bind mounts cannot be read (fail closed).
- **MANIFEST** (approval): other idle `node_modules` (M1), git-ignored build
  outputs (M2), whole finished worktrees via `git worktree remove` (M3; only
  a checkout whose gitdir has a `commondir` file is a linked worktree, so a
  submodule is never M3 -- refused when the worktree holds ignored non-generated files, skip-worktree
  or assume-unchanged entries, `refs/worktree/*`, or reflog commits no ref
  contains), dind leftovers including every unused volume (M4; a container
  with a writable layer > 50 MB or named before/rollback/backup is
  protected, so is a volume whose compose project still has a running
  container, and a data-looking volume name (`_db`, `pg`, `minio`, `*data`,
  `uploads`, `config`, ...) is flagged `dataVolume`), big unknown `/tmp`
  dirs (M5).
- **Approval is a passkey assertion, not the token**: every session holds
  `$X056_TOKEN`, so a bearer route is no gate. The challenge is bound to the
  manifest id, digest and the exact item ids, single use, 5 min; only an
  approver passkey counts (pinned by id AND public-key fingerprint; seeded
  from passkeys registered before 2026-10-26, others join only with an
  approver's assertion). No approver = 403, never a token fallback. No MCP
  tool approves; execution acts on a fresh re-plan, not the stored manifest.
- **Logs**: `state/storage-sweeper/runs.jsonl` (one line per run: mode,
  items, estimated and reclaimed bytes, df before/after) and
  `runs/<id>.json` receipts; `storage_sweep` in `events.jsonl`; a quiet
  `storage_manifest` notice at >= 1 GiB approvable. Panel: Settings > Storage.
  Routes under `/api/storage` (`POST sweep` defaults to a dry run).
- **Walk limit + Go trim (2026-12-23)**: from 28 Nov the nightly run found
  nothing (24 of 25 nights): the workspace passed the 400,000-directory walk
  limit, which dropped the WHOLE plan. A too-big root now costs only what was
  not reached; caches and docker are planned first; protected trees are not
  walked. `runs.jsonl` with `items: 0, truncated: true` is the sign to look
  for. The container's Go build cache is also trimmed every 3 h (entries
  unused for 6 h, `trimGoCache`, `storage_go_trim` in events.jsonl), since
  `go clean -cache` needs a moment with no Go process.
- A host-side cleaner exists too (`disk-guard` in the valbox crontab prunes
  dind images/build cache daily), so dind AUTO is kept minimal.

## MCP OAuth sign-in (`server/mcp-oauth.ts`, 2026-10-06)

An http MCP server that uses OAuth (first one: Carbon, `carbon-mcp`) is
signed into ONCE from the panel (MCP servers list -> "Sign in"), and the
gateway keeps every account of both providers signed in. Generic: any http
server publishing OAuth metadata.

- **Flow.** Discovery: an unauthenticated `initialize` POST for the 401's
  `WWW-Authenticate` hints (`resource_metadata`, `authorization_server`,
  `scope`), then RFC 9728 protected-resource metadata (path-suffixed, then
  root), then RFC 8414 AS metadata, then `<origin>/.well-known/oauth-authorization-server`.
  Supported = AS metadata with a registration endpoint and S256. DCR once per
  (server, issuer, redirect_uri) as a public client; PKCE S256; `resource`
  (RFC 8707) on authorize, token and refresh. Discovery is cached (1 h, 10 min
  for a miss) and `GET /api/mcp/servers` never waits on it: `supported` is
  `null` until a background run lands. Obscura also advertises OAuth but
  works with its own `obsk_` key, so a server with an Authorization header
  and no sign-in reads "Uses its own Authorization header" with a secondary
  "Sign in with OAuth" that confirms first (Carbon reads so too until the
  first sign-in replaces its manual token).
- **Redirect URI** = `X056_PUBLIC_URL` (else the request's forwarded
  host, https unless loopback) + `/api/mcp/oauth/callback`, kept in the state
  record and reused at the token exchange, so it is byte-identical.
- **Routes.** `POST /api/mcp/oauth/start {name}` -> `{authorizeUrl}`;
  `GET /api/mcp/oauth/status?name=` (cheap, the panel polls it while the
  sign-in tab is open); `POST /api/mcp/oauth/signout {name}` (deletes the
  tokens AND the `Authorization` header on every account; the client
  registration is kept). `GET /api/mcp/servers` rows carry `oauth:
  {supported, signedIn, expiresAt, lastRefreshAt, error}`, never a token.
  **`GET /api/mcp/oauth/callback` is the one `@Public()` route here** (the
  browser arrives from the server's login without the panel bearer); it
  trusts only a random `state` it issued: in memory, single use (deleted on
  read), 10 min, `iss` checked (and required when the AS advertises it). A
  deploy mid-sign-in loses the state: start again.
- **Storage.** `gateway.sqlite` migration 4: `mcp_oauth_clients`, `mcp_oauth`
  (access + refresh token, expiry, errors, backoff). The db file is chmod
  0600 once it holds tokens.
- **Applying** writes `Authorization: Bearer <access>` and DROPS
  `X-MCP-Session` (the manual fallback; Carbon verified 2026-10-06 to answer
  `initialize` and `tools/list` with the Authorization header alone) by
  editing `.claude.json` / `config.toml` directly
  (`McpServerManager.setHttpHeaders`), not `update()`: that is two CLI
  launches per account, every ~2 h on every live account. Only accounts that
  already have the server are touched.
- **Refresher** (in-process, 60 s tick, starts at boot): refreshes when < 20
  min remain, serialized per server; a rotated refresh token is written in
  the same statement as the access token, before applying; a failed apply is
  retried without refreshing again. Every tick also re-checks each account's
  header and rewrites only one that drifted (a long-lived CLI writing its
  config back, a new account, a panel edit). `invalid_grant` -> `error:
  signin_required`, the panel shows "Sign in again" and ONE `mcp_oauth`
  notice (tier normal, "Carbon MCP needs you to sign in again"). Network
  errors and 5xx back off (1 min doubling to 30 min) and never sign out.
- **Long-running conversations keep the header they were spawned with**:
  a persistent Claude process (or Codex app-server) read the config at spawn,
  so it uses the old access token until that token's own expiry (at most ~20
  min after the refresh), then gets 401s from that server until the process
  respawns (idle TTL, model/helper change, failover, deploy). New turns on a
  fresh process pick up the current token.

## Session rules

- **Markdown uploads:** whenever you create or modify any `.md` file during a session, upload it so the rendered version can be read, and share the returned URL:

  ```bash
  curl -F "file=@<filename>.md" https://x056.think.val.id/upload
  ```
