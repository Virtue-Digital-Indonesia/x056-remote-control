# Per-conversation task list: contract

The owner chose it on 2026-12-15: placement A, a strip above the box that opens as a POPUP over the chat (it never pushes the chat up), plus the iOS app. Draft: https://x056.think.val.id/x056-task-list-draft-2026-12-15.md.

Decisions 2 to 4 of the draft were still open when this was written. The build uses the recommended answers, each behind one constant (see "Switches").

## Storage

gateway.sqlite migration 10, idempotent (`IF NOT EXISTS`):

- `conversation_tasks`
  - `id` TEXT PK: 8 hex characters.
  - `project_id`, `session_id` TEXT NOT NULL.
  - `title` TEXT NOT NULL: 1-200 characters, one line.
  - `details` TEXT: at most 2000 characters.
  - `status` TEXT NOT NULL: `open` | `in_progress` | `blocked` | `done` | `dropped`.
  - `assignee` TEXT: free label, at most 80 characters, e.g. "worker · Sonnet", "delegate worker-2", "you".
  - `blocked_reason` TEXT: at most 300 characters.
  - `needs_owner` INTEGER 0/1.
  - `evidence` TEXT: at most 500 characters.
  - `added_by_kind` TEXT: `owner` | `agent` | `delegate` | `conversation` | `bot`.
  - `added_by_label` TEXT: e.g. "you", "the agent", "delegate worker-2", "<chat title>".
  - `position` REAL.
  - `created_at`, `updated_at` TEXT ISO; `started_at`, `done_at` TEXT ISO, nullable.
  - `revision` INTEGER NOT NULL DEFAULT 1.
  - INDEX on `(project_id, session_id)`.
- `conversation_task_events`
  - `seq` INTEGER PK AUTOINCREMENT.
  - `task_id`, `project_id`, `session_id`, `at`.
  - `action`: `added` | `updated` | `started` | `blocked` | `done` | `dropped` | `reopened` | `removed`.
  - `actor`: a label string.
  - `detail`: JSON text.
  - It holds the history that the agent-tree view will show later.

Limits: 50 tasks per conversation that are not `done`/`dropped`. Done and dropped tasks are kept; the newest 200 of them are shown.

## Task object (API and events)

```json
{ "id": "ab12cd34", "title": "...", "details": "...", "status": "in_progress",
  "assignee": "worker · Sonnet", "blockedReason": null, "needsOwner": false,
  "evidence": null, "addedBy": { "kind": "agent", "label": "the agent" },
  "position": 3, "createdAt": "...", "updatedAt": "...", "startedAt": "...",
  "doneAt": null, "revision": 2 }
```

Fields left out: none. Nulls are sent as `null`.

## Routes (bearer auth like the rest of /api)

- `GET /api/tasks?projectId=&sessionId=`
  - Returns `{ tasks: Task[], counts: {open, in_progress, blocked, done, dropped}, updatedAt }`.
  - `tasks` order: `in_progress`, `blocked`, `open` (each by `position`), then `done`/`dropped` newest first.
- `POST /api/tasks/add {projectId, sessionId, title, details?, status?, assignee?}`
  - Returns `{task}`.
  - `status` defaults to `open`; only `open` or `in_progress` are accepted here.
- `POST /api/tasks/update {projectId, sessionId, id, revision?, title?, details?, status?, assignee?, blockedReason?, needsOwner?, evidence?, position?}`
  - Returns `{task}`.
  - A `revision` that does not match is 409 `{error: 'task_stale', task}`.
- `POST /api/tasks/remove {projectId, sessionId, id, reason?}`
  - Returns `{ok: true}`.

Errors: 400 `{error, message}` with a plain message, 403 `{error: 'tasks_read_only'}`, 404 `task_not_found`.

## Who may write

The writer is resolved like the state store's `writerFor`:

| Writer | Can write | Notes |
|---|---|---|
| Panel / operator (no caller marker) | anything | This is the owner: marking done needs no evidence. |
| The conversation's own agent (caller = this conversation, signed or not) | its own list | |
| A delegate | its orchestrator's list | |
| Another conversation or the Bot | nothing: 403 `tasks_read_only` | Reading is allowed. |
| The external `/mcp` | read only | |

## Rules

- **Done needs evidence (agents):** `status: 'done'` from an agent or delegate without `evidence` (or without an `evidence` already stored) is 400 `evidence_required`, with the message "Say what proves it is done in evidence (e.g. tests pass: 48 passed)."
- **Timestamps:**
  - Moving to `in_progress` sets `startedAt` (first time only).
  - `done` sets `doneAt`.
  - Leaving `done` (reopen) clears `doneAt`.
- **Blocked:** `blocked` keeps `blockedReason`. Moving away from `blocked` clears `blockedReason` and `needsOwner`.
- **`needsOwner: true` with status blocked** raises the existing Needs-you flag for that conversation, through the same code `flag_needs_me` uses. The reason is "Task blocked: <title>: <blockedReason>" and the action is `unblock`. It is raised once per transition into needs-owner. Closing the flag is the existing rule (the owner's next message, or Done).
- **Events:** every change writes a `conversation_task_events` row and emits the live event `tasks_changed {projectId, sessionId, action, task, counts}`.
  - It goes to subscribers only (`broadcastTransient` / `emitTransient`): never a push, a bell or an unread.
- **Chat lines:** `started`, `done` and `blocked` also journal ONE quiet notice row into the conversation journal.
  - messageId: `task:<id>:<action>:<epoch ms>`.
  - Text, e.g. "Task done: Fix tax rounding · tests pass", "Task started: Rebuild the address form · worker · Sonnet", "Task blocked: Switch sandbox key · needs you".
  - In the owner view these rows are `keep`, like `question-action:` rows.

## Per-turn block

`launch()` adds an `[Open tasks]` section INSIDE the `[Shared memory reference]` wrapper (after pinned state, before the memory notes), so every existing strip path removes it.

- It is added even when memory is off for the turn: the wrapper is then used with only this section.
- It is left out when the list has no tasks that are not done or dropped.

Format, at most 20 items and 1500 characters (items past the cap become "(N more: call task_list)"):

```
[Open tasks] This conversation's task list (task_list / task_update; done needs evidence):
- [in progress] Rebuild the address form · worker · Sonnet · id ab12cd34
- [blocked: needs you] Switch payment provider sandbox key: key only in the provider dashboard · id cd34ef56
- [open] Add Safari test for card entry · id ef56ab12
2 done.
```

## MCP tools (both providers, `scripts/x056-mcp-tools.mjs`)

- `task_list {project_id?, session_id?}`: own conversation by default. A delegate reads its orchestrator's list by default.
- `task_add {title, details?, status?, assignee?}`
- `task_update {id, status?, title?, details?, assignee?, blocked_reason?, needs_owner?, evidence?, revision?}`
- `task_remove {id, reason?}`

The descriptions tell the model:

- keep the list current;
- add a task for each piece of work the owner asks for that takes more than one step;
- mark `in_progress` when starting;
- mark done only with evidence;
- set blocked with `needs_owner` when only the owner can unblock.

`BASE_SYSTEM_NOTE` gets one line saying the same.

## Panel (A as a popup)

- `#tasksBar` sits in `.composer-wrap` beside `#delegatesBar`. It is ONE fixed-height line:
  - the tasks icon and "Tasks";
  - "N open · N done · N blocked" (blocked in amber);
  - "now: <in progress title>" (dropped below about 600 px);
  - a chevron;
  - a thin segmented progress bar: done `--ok`, in progress `--bgwork`, blocked `--amber`, open `--border`.
- The bar's height never changes.
- Clicking it opens a POPOVER anchored to the bar's top edge (`position: absolute; bottom: 100%`), overlaying the chat:
  - width = the bar's width;
  - `max-height: min(60vh, 520px)`, scrolling inside;
  - a shadow;
  - z-index above the chat, below dialogs.
- The chat never moves or resizes: the popover is out of flow.
- The popover closes on Escape, a click outside, or a conversation switch. Focus returns to the bar.
- Popover content, as in the draft's `a-expanded.png`:
  - rows ordered in progress, blocked, open, then "N done" folded (expands in place);
  - each row has a state mark (open ring, violet pulsing ring, amber "!", green check), the title, a faint line "assignee · started HH:MM · added by X · 2 h ago", a "Needs you" chip with the reason when blocked, and a ⋯ menu: Edit, Mark done, Move to top, Remove;
  - an "Add a task for this conversation" field with an Add button at the bottom.
- Owner actions go through the routes above.
- The bar is hidden when the conversation has no tasks.
- The composer's `+` menu gets "Add a task", which opens the popover with the field focused.
- The bar refreshes on `tasks_changed` for the open conversation and on a conversation switch. Fetch once per switch; no polling.
- Phone (under 650 px): the same bar; the popover takes the full width of the composer area, `max-height: 70vh`; the Add input is 16 px font.
- The chat renders the quiet `task:` notice rows as one line with the state mark (as in the draft).

## iOS

- A one-line strip above the composer in `ConversationView`. The same counts and the progress bar.
- Tapping it opens a SHEET (`.presentationDetents([.medium, .large])`) over the chat: the same list, add, swipe actions (Done, Remove), and a menu.
- It uses the same routes and refreshes on `tasks_changed`.
- The server fields are optional: an older gateway (404 on `/api/tasks`) hides the strip.

## Switches (open decisions)

Answered by the owner on 2026-12-15:

| Decision | Constant | Owner's answer |
|---|---|---|
| 2: other chats and the Bot may add | `TASKS_CROSS_CHAT_ADD = true` | "Other chats and the Bot can also add tasks" (add only; changing and removing stay with the chat, its delegates and you) |
| 3: done needs evidence from agents | `TASKS_DONE_NEEDS_EVIDENCE = false` | "No, a free done" (evidence stays optional) |
| 4: autopilot until the list is done | autopilot entry `untilTasksDone` | "New autopilot mode 'run until the task list is done', plus open tasks in every recap" |
