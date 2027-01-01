# Coder Project Manager — Technical Specification

## 1. Overview

Coder Project Manager is a web application that provides a task queue and conversational interface for Claude Code agents running inside Coder workspaces. It acts as a thin orchestration layer: users queue tasks, the app executes them via Claude Code inside the appropriate workspace, and users can review results and iterate conversationally.

### Core User Flow

1. User logs in via Coder OAuth2
2. User sees a list of their Coder workspaces
3. User navigates into a workspace and sees its task queue
4. User creates a new task (e.g., "Fix the flaky test in auth_test.go")
5. The app executes the task by running Claude Code inside that workspace via SSH
6. Claude works autonomously; output streams to the UI in real-time
7. When Claude finishes, the task enters "awaiting feedback" state
8. User reviews the result and either:
   - Replies with feedback (e.g., "There's not enough margin on the left") — Claude resumes with full context
   - Marks the task as complete — the next queued task starts
9. This cycle repeats until the queue is empty

---

## 2. Architecture

```
┌─────────────────────────────────────────────────────┐
│                    Browser (React)                    │
│  ┌─────────────┐  ┌──────────────┐  ┌────────────┐  │
│  │ Workspace   │  │  Task Queue  │  │   Task      │  │
│  │ List        │→ │  View        │→ │   Chat View │  │
│  └─────────────┘  └──────────────┘  └────────────┘  │
│          │                │                │          │
│          └────────────────┼────────────────┘          │
│                      WebSocket + REST                 │
└──────────────────────────┬────────────────────────────┘
                           │
┌──────────────────────────┴────────────────────────────┐
│                Express Server (Node.js)                │
│  ┌──────────┐  ┌──────────────┐  ┌─────────────────┐  │
│  │ Auth     │  │ Task Queue   │  │ Claude Executor  │  │
│  │ (OAuth2) │  │ Service      │  │ Service          │  │
│  └────┬─────┘  └──────┬───────┘  └────────┬────────┘  │
│       │               │                    │           │
│  ┌────┴───────────────┴────────────────────┴────────┐  │
│  │              SQLite Database                      │  │
│  └───────────────────────────────────────────────────┘  │
└──────────┬────────────────────────────────┬────────────┘
           │                                │
    ┌──────┴──────┐                  ┌──────┴──────────┐
    │  Coder API  │                  │  Coder SSH      │
    │  (REST)     │                  │  (workspace     │
    │             │                  │   exec)         │
    └─────────────┘                  └────────┬────────┘
                                              │
                                     ┌────────┴────────┐
                                     │  Claude Code    │
                                     │  (inside        │
                                     │   workspace)    │
                                     └─────────────────┘
```

### Component Responsibilities

| Component | Responsibility |
|---|---|
| **React Client** | UI for workspace selection, task management, and chat-style task interaction |
| **Express Server** | API routes, OAuth2 flow, task queue orchestration, WebSocket management |
| **Auth Service** | Handles Coder OAuth2 login, token storage (in-memory/session), token refresh |
| **Task Queue Service** | CRUD for tasks, ordering, state transitions, auto-advancing to next task |
| **Claude Executor Service** | Spawns `coder ssh` processes to run Claude Code, streams output, manages sessions |
| **SQLite Database** | Persists tasks, conversation messages, and user sessions |
| **Coder API** | Lists workspaces, provides workspace metadata (status, agents, etc.) |
| **Coder SSH** | Executes Claude Code commands inside target workspaces |

---

## 3. Task State Machine

```
                    ┌──────────┐
                    │  queued   │
                    └────┬─────┘
                         │ (previous task completes or queue is empty)
                         ▼
                    ┌──────────┐
              ┌────→│ working   │←────────────┐
              │     └────┬─────┘              │
              │          │ (claude finishes)   │
              │          ▼                     │
              │  ┌───────────────────┐         │
              │  │ awaiting_feedback │         │
              │  └───────┬──────────┘         │
              │          │                     │
              │    ┌─────┴──────┐              │
              │    ▼            ▼              │
              │  (user       (user marks       │
              │  replies)    complete)          │
              │    │            │               │
              │    │            ▼               │
              └────┘     ┌───────────┐         │
                         │ completed  │         │
                         └────────────┘         │
                                                │
                    ┌──────────┐                │
                    │  failed   │ (error during execution)
                    └──────────┘
```

### State Definitions

| State | Description |
|---|---|
| `queued` | Task is waiting to be executed. Ordered by position in queue. |
| `working` | Claude Code is actively running for this task. |
| `awaiting_feedback` | Claude finished. User can reply or mark complete. |
| `completed` | Task is done. No further action needed. |
| `failed` | Execution failed (SSH error, workspace offline, Claude error). Can be retried. |

### Rules

- Only **one task per workspace** can be in `working` state at a time.
- When a task transitions to `completed`, the queue service automatically starts the next `queued` task for that workspace (if any).
- Completing a task does not wait for other working tasks: each has its own worktree. The one exception is a task running directly in the main checkout (its worktree could not be created) — completion updates that checkout, so it is queued (`pending_complete`) until that task's turn ends.
- While a completion runs, or waits for the workspace lock, the task carries `completing_since`, and every client shows "Completing…" with the button disabled. Another completion request for the same task — REST or MCP — joins that attempt and gets its outcome; only a request made after the outcome was reported is a retry. Messages that would start a new turn are refused (409) meanwhile. All ways to complete go through `services/complete-task.ts`.
- If completing fails, `completion_error` holds the reason until the next attempt or turn, and both the list and the task view show it. A git failure sets the task to `failed` with `failed_reason = 'git_error'`; from there the user can have the agent resolve it (completion then runs by itself) or retry.
- A CPM restart during a completion ends the attempt: at startup the mark is cleared and `completion_error` says so. Completing again is safe.
- When a user replies to an `awaiting_feedback` task, it transitions back to `working` and Claude resumes the session.
- A `failed` task can be retried (re-queued) by the user.
- Users can reorder `queued` tasks.
- Users can cancel a `queued` task (deletes it) or cancel a `working` task (kills the process, sets to `failed`).

### Scheduled wake-ups (long-running work)

A turn *is* the process: `claude -p` exits when the agent stops writing, so anything still attached to that
session (background shells, subagents) dies with it, and a finished turn is the agent's last word until
someone speaks to it. That made "I'll report back when the build finishes" impossible to honour — the user
had to poll, and every poll cost a full resume turn.

An agent can therefore schedule its own resume by emitting a `[WAKE]` block (see `BACKGROUND_WORK_PROMPT`):

```
[WAKE]
{"after": "15m", "when_file": "/tmp/job.done", "note": "read /tmp/job.log and report to the user"}
[/WAKE]
```

- Parsed out of the agent's own output into `tasks.wake_at` / `wake_note` / `wake_file`.
- `processPendingWakes` (every `CPM_WAKE_POLL_INTERVAL_MS`, default 30s) resumes the task from
  `awaiting_feedback` once `wake_file` exists on the workspace, or `wake_at` passes — whichever is first.
  A failed sentinel probe (workspace stopped) backs off for 5 minutes; the `after` deadline still applies.
- `awaiting_feedback` with `wake_at` set is **asleep**, not waiting for the user. It is not a status of its own;
  the UI shows it as "Sleeping" (own colour, own count, no chime) and webhooks carry `asleep` (§12.4).
- The wake is **not sticky**: it is cleared when the turn starts, so the agent must re-emit it each turn it
  wants another. `wake_count` additionally caps consecutive wake-ups taken without user input
  (`CPM_MAX_AUTO_WAKES`, default 12) and is reset whenever the user replies. Reaching the cap clears the wake,
  leaves a system message and emits `task.wakes_paused`. Compacting a sleeping task keeps its wake.
- The wake stays armed until its turn has started, so a CPM restart in between fires it again. If the turn
  cannot be started, the wake is re-armed for 5 minutes later. A due wake is held back for up to 10 minutes
  while the Claude process of the previous turn is still running.
- A due wake stays armed while the workspace is at its concurrency limit. If the slot is lost only after the
  wake was taken (or on "Wake now" at the limit), the task is `queued` with the wake-up text in
  `tasks.pending_resume`, and its session is resumed with that text when a slot frees — also after a restart.
- Replying implicitly cancels a pending wake-up. The user can also fire it early or cancel it outright
  (`POST` / `DELETE /api/tasks/:taskId/wake`).
- Work that must survive the turn has to be detached with `setsid` — `nohup` alone leaves it in the SSH
  session's process group, which is torn down when the turn ends.

---

## 4. Coder API Integration

### Authentication: OAuth2

Coder supports acting as an OAuth2 authorization server (experimental feature — must be enabled with `--experiments oauth2` on the Coder deployment).

#### Setup (One-Time, by Coder Admin)

1. Enable the OAuth2 experiment on the Coder server
2. Register this app as an OAuth2 client:
   ```
   POST /api/v2/oauth2-provider/apps
   {
     "name": "Coder Project Manager",
     "callback_url": "https://<app-host>/auth/callback"
   }
   ```
3. Create a client secret:
   ```
   POST /api/v2/oauth2-provider/apps/{app_id}/secrets
   ```
4. Store the `client_id` and `client_secret` as environment variables for this app

#### OAuth2 Flow

1. **Login**: Redirect user to:
   ```
   GET {CODER_URL}/oauth2/authorize?
     client_id={CLIENT_ID}&
     response_type=code&
     redirect_uri={CALLBACK_URL}&
     code_challenge={PKCE_CHALLENGE}&
     code_challenge_method=S256
   ```
2. **Callback**: Exchange the authorization code for tokens:
   ```
   POST {CODER_URL}/oauth2/tokens
   Content-Type: application/x-www-form-urlencoded
   Authorization: Basic base64(CLIENT_ID:CLIENT_SECRET)

   grant_type=authorization_code&
   code={AUTH_CODE}&
   code_verifier={PKCE_VERIFIER}&
   redirect_uri={CALLBACK_URL}
   ```
3. **Response**:
   ```json
   {
     "access_token": "...",
     "refresh_token": "...",
     "token_type": "Bearer",
     "expires_in": 86400
   }
   ```
4. **Store**: Keep the access token and refresh token in an encrypted HTTP-only session cookie. Never persist tokens to the database.
5. **Use**: All subsequent Coder API calls include `Coder-Session-Token: {access_token}` header.
6. **Refresh**: When the access token expires, use the refresh token to obtain a new one.

#### Important Note on OAuth2 Scope

Coder's OAuth2 implementation currently does **not support scopes** — all tokens grant full API access for the authenticated user. This is fine for our use case since we want the same permissions the user already has.

### Fallback: API Token Authentication

If Coder OAuth2 is not available (experiment not enabled), provide a fallback flow:

1. User pastes their Coder API token into the login page
2. App validates the token by calling `GET {CODER_URL}/api/v2/users/me`
3. Token is stored in an encrypted HTTP-only session cookie

This is simpler but less user-friendly. Support both flows.

### Listing Workspaces

```
GET {CODER_URL}/api/v2/workspaces
Headers:
  Coder-Session-Token: {access_token}

Response:
{
  "count": 3,
  "workspaces": [
    {
      "id": "uuid",
      "name": "my-project",
      "owner_name": "magnus",
      "template_name": "claude-dev",
      "latest_build": {
        "status": "running",
        "resources": [
          {
            "agents": [
              {
                "id": "agent-uuid",
                "name": "main",
                "status": "connected"
              }
            ]
          }
        ]
      },
      "last_used_at": "2026-03-18T10:00:00Z"
    }
  ]
}
```

Key fields to display:
- `name` — workspace name
- `template_name` — which template it's based on
- `latest_build.status` — running, stopped, starting, etc.
- Agent status — whether the workspace agent is connected (needed for SSH)
- `last_used_at` — for sorting

### Getting the Workspace Agent ID

To execute commands, you need the agent ID. Extract it from the workspace response:

```
workspace.latest_build.resources[].agents[].id
```

Filter for agents with `status: "connected"`.

---

## 5. Claude Code Execution

### Execution Model

Claude Code runs **inside the target workspace** via SSH. The app server spawns a child process:

```bash
coder ssh {workspace_name} -- claude -p "{task_prompt}" \
  --session-id {session_uuid} \
  --output-format stream-json \
  --allowedTools "Read,Edit,Write,Bash,Glob,Grep" \
  --max-turns 200
```

For follow-up messages (when user replies to `awaiting_feedback`):

```bash
coder ssh {workspace_name} -- claude -p "{user_feedback}" \
  --resume {session_uuid} \
  --output-format stream-json \
  --allowedTools "Read,Edit,Write,Bash,Glob,Grep" \
  --max-turns 200
```

### Coder SSH Authentication

The `coder ssh` command needs to authenticate with the Coder server. Set the environment for the child process:

```javascript
const child = spawn('coder', ['ssh', workspaceName, '--', 'claude', '-p', ...], {
  env: {
    ...process.env,
    CODER_URL: coderUrl,
    CODER_SESSION_TOKEN: userAccessToken,
  }
});
```

This ensures the SSH connection uses the user's own credentials — they can only access workspaces they have permission for.

### Streaming Output

With `--output-format stream-json`, Claude Code emits newline-delimited JSON events:

```json
{"type":"assistant","message":{"content":[{"type":"text","text":"I'll fix the flaky test..."}]}}
{"type":"tool_use","toolName":"Read","input":{"file_path":"/src/auth_test.go"}}
{"type":"tool_result","content":"...file contents..."}
{"type":"assistant","message":{"content":[{"type":"text","text":"I found the issue..."}]}}
{"type":"result","subtype":"stop","session_id":"uuid","cost":0.05}
```

The app server should:
1. Parse each line as JSON
2. Forward relevant events to the client via WebSocket
3. Store assistant messages in the database as conversation history
4. On the `result` event of CPM's own prompt, transition the task to `awaiting_feedback`. One run can emit several: after an interrupt, `--resume` first ends a small turn of its own about the background command that was killed (`origin.kind: "task-notification"`), and only then starts on the prompt (`isHousekeepingResult`)

### What to Store vs. Stream

| Event Type | Stream to Client? | Store in DB? |
|---|---|---|
| `assistant` (text) | Yes | Yes — this is Claude's response |
| `tool_use` | Yes (summary) | No — too verbose |
| `tool_result` | No | No — too verbose |
| `result` | Yes (cost, session_id) | Yes — marks completion |
| `system` | No | No |

### Session ID Management

- Generate a UUID v4 when creating a task — this becomes its `claude_session_id`
- Store it in the tasks table
- Use `--session-id` on first run, `--resume` on subsequent runs
- Claude Code persists the full conversation context on disk inside the workspace — so resuming a session has full history even across app restarts

### Error Handling

- If the `coder ssh` process exits with non-zero, capture stderr
- Common failures:
  - Workspace is stopped → prompt user to start it
  - Workspace agent not connected → show status, suggest waiting
  - Claude Code not installed in workspace → clear error message
  - Claude Code API key not configured in workspace → clear error message
- Store error details in a `failed_reason` column on the task

---

## 6. Data Model

### Schema

```sql
-- Users table: caches Coder user info for display purposes
CREATE TABLE users (
  id TEXT PRIMARY KEY,              -- Coder user UUID
  username TEXT NOT NULL,
  email TEXT,
  avatar_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Tasks table
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,              -- UUID v4
  workspace_id TEXT NOT NULL,       -- Coder workspace UUID
  workspace_name TEXT NOT NULL,     -- Denormalized for display
  user_id TEXT NOT NULL,            -- Coder user UUID (task creator)
  title TEXT NOT NULL,              -- Short task description
  prompt TEXT NOT NULL,             -- Full initial prompt for Claude
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'working', 'awaiting_feedback', 'completed', 'failed')),
  position INTEGER NOT NULL,        -- Order in queue (per workspace)
  claude_session_id TEXT,           -- UUID for Claude Code session
  failed_reason TEXT,               -- Error message if failed
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE INDEX idx_tasks_workspace_status ON tasks(workspace_id, status);
CREATE INDEX idx_tasks_workspace_position ON tasks(workspace_id, position);

-- Messages table: conversation history per task
CREATE TABLE messages (
  id TEXT PRIMARY KEY,              -- UUID v4
  task_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content TEXT NOT NULL,            -- Message text content
  cost REAL,                        -- API cost (for assistant messages)
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX idx_messages_task ON messages(task_id, created_at);

-- Sessions table: server-side session storage
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,              -- Session token
  user_id TEXT NOT NULL,
  coder_access_token TEXT NOT NULL, -- Encrypted
  coder_refresh_token TEXT,         -- Encrypted
  token_expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);
```

### Notes

- All IDs are UUID v4 strings
- Timestamps are ISO 8601 UTC strings
- `position` is an integer for simple reordering — use gaps (10, 20, 30...) to allow insertions without rewriting all positions
- Coder tokens in the sessions table must be encrypted at rest (use a server-side encryption key from environment variables)
- The `messages` table only stores the meaningful conversation content (user prompts and assistant responses), not internal tool calls

---

## 7. API Routes

### Authentication

| Method | Path | Description |
|---|---|---|
| `GET` | `/auth/login` | Initiates OAuth2 flow (redirects to Coder) |
| `GET` | `/auth/callback` | OAuth2 callback, exchanges code for tokens |
| `POST` | `/auth/token-login` | Fallback: login with a Coder API token |
| `POST` | `/auth/logout` | Destroys session |
| `GET` | `/auth/me` | Returns current user info |

### Workspaces

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/workspaces` | Lists user's Coder workspaces (proxies to Coder API) |
| `GET` | `/api/workspaces/:id` | Gets workspace details (proxies to Coder API) |

### Tasks

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/workspaces/:workspaceId/tasks` | Lists tasks for a workspace |
| `POST` | `/api/workspaces/:workspaceId/tasks` | Creates a new task (queued) |
| `GET` | `/api/tasks/:taskId` | Gets task details with messages |
| `PUT` | `/api/tasks/:taskId` | Updates task (reorder, edit prompt) |
| `POST` | `/api/tasks/:taskId/reply` | Sends follow-up message (resumes Claude) |
| `POST` | `/api/tasks/:taskId/complete` | Completes the task, or joins the attempt already under way. 200 completed, 202 deferred, 409 failed (`error` is the reason) |
| `POST` | `/api/tasks/:taskId/retry` | Retries a failed task |
| `POST` | `/api/tasks/:taskId/wake` | Fires a scheduled wake-up now instead of waiting |
| `DELETE` | `/api/tasks/:taskId/wake` | Cancels a scheduled wake-up without replying |
| `DELETE` | `/api/tasks/:taskId` | Cancels/deletes a task |

### Outgoing webhooks (admin only — see §12)

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/webhooks` | Lists targets (secret never returned, only its last 4 chars) and the subscribable event types |
| `POST` | `/api/webhooks` | Adds a target: `{ name, url, secret, enabled?, eventTypes?, workspaces? }` |
| `PATCH` | `/api/webhooks/:id` | Updates any subset; a blank/omitted `secret` keeps the current one |
| `DELETE` | `/api/webhooks/:id` | Removes the target and its delivery history |
| `GET` | `/api/webhooks/:id/deliveries?limit=50` | Recent deliveries: event type, task, sequence, status, attempts, last status code, last error |
| `POST` | `/api/webhooks/:id/test` | Sends a `webhook.test` event now and returns the first attempt's result |

### WebSocket

| Path | Description |
|---|---|
| `ws://host/ws` | WebSocket endpoint for real-time task output streaming |

#### WebSocket Protocol

After connecting, the client sends a message to subscribe to a task:

```json
{ "type": "subscribe", "taskId": "uuid" }
```

The server streams events:

```json
{ "type": "output", "taskId": "uuid", "content": "Claude's text output" }
{ "type": "tool_call", "taskId": "uuid", "tool": "Edit", "summary": "Editing auth_test.go" }
{ "type": "status_change", "taskId": "uuid", "status": "awaiting_feedback" }
{ "type": "error", "taskId": "uuid", "message": "Workspace agent disconnected" }
```

---

## 8. Frontend Pages

### Page 1: Login

- Coder OAuth2 login button (primary)
- API token input field (fallback)
- Shows the Coder instance URL being connected to

### Page 2: Workspace List

- Grid or list of user's Coder workspaces
- Each card shows: workspace name, template name, status (running/stopped), agent status, last used date
- Visual indicator for workspaces with active or queued tasks
- Click to navigate to that workspace's task view
- Stopped workspaces should be visually distinct (grayed out) with a note that they must be running for tasks to execute

### Page 3: Task Queue (per workspace)

- Workspace name and status in the header
- List of tasks in queue order, showing: title, status badge, created date
- "New Task" button/form at the top — text input for the task prompt
- Tasks are draggable to reorder (only `queued` tasks)
- Click a task to navigate to its detail/chat view
- Status filters: All, Active, Completed

### Page 4: Task Detail / Chat View

- Task title and status at the top
- Chat-style conversation thread:
  - Initial task prompt (user message, right-aligned or distinct)
  - Claude's response (assistant message, left-aligned)
  - User's follow-up (if any)
  - Claude's follow-up response
  - ... and so on
- When status is `working`: show a streaming output area with Claude's live progress
- When status is `awaiting_feedback`: show a reply input box
- When status is `completed`: read-only conversation view
- Action buttons: Mark Complete, Retry (if failed), Cancel (if queued/working)
- Show cost per assistant message and total cost

---

## 9. Configuration

The app is configured via environment variables:

| Variable | Required | Description |
|---|---|---|
| `CODER_URL` | Yes | Base URL of the Coder deployment (e.g., `https://coder.example.com`) |
| `CODER_CLIENT_ID` | For OAuth | OAuth2 client ID |
| `CODER_CLIENT_SECRET` | For OAuth | OAuth2 client secret |
| `APP_URL` | Yes | Public URL of this app (for OAuth callback) |
| `SESSION_SECRET` | Yes | Secret key for encrypting session cookies and tokens |
| `PORT` | No | Server port (default: 3000) |
| `DATABASE_PATH` | No | Path to SQLite database file (default: `./data/cpm.db`) |
| `CLAUDE_MAX_TURNS` | No | Max agentic turns per Claude execution (default: 200) |
| `CLAUDE_ALLOWED_TOOLS` | No | Comma-separated list of tools Claude can use (default: `Read,Edit,Write,Bash,Glob,Grep`) |
| `CPM_REVIEW_RECOVERY_WAIT_SEC` | No | How long an unreachable workspace is waited for before a review under way ends as not finished (default: 900). See AUTO_REVIEW.md §20. |
| `CPM_WAKE_POLL_INTERVAL_MS` | No | How often to check for due `[WAKE]` wake-ups and probe sentinel files (default: 30000) |
| `CPM_MAX_AUTO_WAKES` | No | Consecutive agent-scheduled wake-ups allowed without a user reply (default: 12) |
| `CPM_MEMORY_MCP_URL_TEMPLATE` | No | URL with `{username}` / `{workspace}` placeholders; auto-derives each user's memory endpoint. See below. |
| `CPM_MEMORY_MCP_URLS` | No | Explicit per-user memory endpoint map (overrides the template). See below. |
| `CPM_MIDJOURNEY_MCP_URL_TEMPLATE` | No | URL (optionally with `{username}`) for the shared Midjourney bridge. See below. |
| `CPM_MIDJOURNEY_MCP_TOKEN` | No | Bearer token for the template endpoint. Falls back to `MJ_BRIDGE_TOKEN` if unset. Required in practice — mj-bridge rejects unauthenticated requests, so a template with no resolvable token is treated as unconfigured (no MCP entry, no `authenticate`-only tool stub). |
| `CPM_MIDJOURNEY_MCP_URLS` | No | Explicit per-user Midjourney bridge endpoint map (overrides the template). See below. |
| `CPM_MESHY_API_KEY` | No | Shared Meshy API key applied to every user with no per-user override. See below. |
| `CPM_MESHY_API_KEYS` | No | Explicit per-user Meshy API key map (overrides the shared key). See below. |
| `CPM_ADMIN_USERS` | No | Comma-separated Coder usernames allowed to perform deployment-wide operations (currently `POST /api/workspaces/restart` and the outgoing webhook routes `/api/webhooks*`). Defaults to `CODER_WORKSPACE_OWNER_NAME` — the owner of the workspace CPM runs in. With neither set, those routes fail closed. |
| `CPM_ALLOWED_ORIGINS` | No | Extra comma-separated origins allowed to make credentialed cross-origin calls, in addition to `APP_URL`. The browser app is same-origin (Vite proxies `/api` and `/auth`), so this is normally left unset. |
| `CPM_CSP` | No | Content-Security-Policy header value. Unset means no CSP is sent — see below. |
| `CPM_TRUST_PROXY` | No | Proxy hops to trust when resolving the client IP for rate limiting (default: 1, Coder's workspace-app proxy). |

### Security headers and CORS

Every response carries `X-Content-Type-Options: nosniff`,
`X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin`,
`X-Permitted-Cross-Domain-Policies: none`, and — when `APP_URL` is HTTPS —
`Strict-Transport-Security` (no `includeSubDomains`, since CPM shares a wildcard
domain with every other Coder workspace app).

No Content-Security-Policy is sent by default. The client loads ONNX/WASM
runtimes into `blob:` workers for Kokoro TTS and Whisper STT, renders user
Markdown, and iframes arbitrary workspace-preview origins; a policy tight
enough to be worth having must allow each of those explicitly, and a wrong one
fails silently in the browser rather than loudly on the server. Set `CPM_CSP`
once a deployment has tested its own policy.

CORS is an allowlist (`APP_URL` plus `CPM_ALLOWED_ORIGINS`), not a reflector.
Requests with no `Origin` header — `curl`, the MCP transport, server-to-server —
are unaffected, since CORS is a browser-side mechanism.

The `secure` flag on every cookie CPM sets is derived from whether `APP_URL` is
HTTPS, not from `NODE_ENV` (routinely unset in production here) or `req.secure`
(depends on the proxy-hop count being right).

### Per-user memory store

When configured, CPM registers a user's Mem0/OpenMemory endpoint as an MCP
server (`openmemory`) on every task and advisory-agent session that user owns,
and appends a system prompt telling the agent to recall from and save to it. The
store is **user-specific** — each Coder user resolves to their own endpoint, so
no user's memories leak to another. Users with no endpoint get no memory MCP
(agents fall back to local memory files only).

There are two configuration sources, checked in order:

Both sources support two placeholders: `{username}` (the task owner's Coder
username) and `{workspace}` (the target workspace name). `{workspace}` is what
lets each workspace write under its own OpenMemory **app** — the `/mcp/<app>/`
path segment — so memories are partitioned per app, e.g. `cpm-{workspace}`.

1. **`CPM_MEMORY_MCP_URL_TEMPLATE`** — a single URL containing `{username}`
   (and optionally `{workspace}`). A user's endpoint is derived by substituting
   those values. Use this when everyone shares one Mem0 server:

   ```
   CPM_MEMORY_MCP_URL_TEMPLATE=http://192.168.1.199:8765/mcp/cpm-{workspace}/sse/{username}
   ```

   For user `magnus` on workspace `coder-project-manager` this resolves to
   `http://192.168.1.199:8765/mcp/cpm-coder-project-manager/sse/magnus`.

2. **`CPM_MEMORY_MCP_URLS`** — a JSON object mapping Coder username → endpoint,
   for users on a different server or to opt a specific user in/out. An explicit
   entry always wins over the template. Each value is the URL string (it may use
   the same placeholders), or `{ "url": "...", "type": "sse" | "http" }` when the
   transport isn't SSE:

   ```
   CPM_MEMORY_MCP_URLS={"magnus":"http://192.168.1.199:8765/mcp/cpm-{workspace}/sse/magnus"}
   ```

The workspaces running the agents must be able to reach the endpoint over the
network. Changing either variable requires a CPM server restart.

**Agent behaviour.** When a memory endpoint is configured, agents get a system
prompt — parameterized by the resolving Coder user so its identity references
are correct per user (the store is user-scoped). It instructs the agent to
recall on start, save durable knowledge as it goes, write **curated** entries
with `infer=false` (the agent authors the final memory in the standard's
frontmatter+body format, rather than letting the server re-extract raw text),
attribute writes to the `cpm-<workspace>` source/app, search-then-supersede to
avoid duplicates, and never store secrets. Magnus's personal *Shared Memory
Standard* (the `type` taxonomy and classification rules) is embedded only for its
owner; other users get the generic prompt without it. Because CPM agents write
curated, the store's `custom_instructions` (which govern *inferred* extraction)
don't affect CPM's writes — they're an operator-managed setting for other tools
that write in inferred mode.

### Per-user Midjourney bridge

Midjourney has no official API — the only way to drive it programmatically is
by automating a real Discord account against the Midjourney bot, which is
against Midjourney's ToS and carries an account-ban risk the operator has
explicitly accepted. `mj-bridge/` (a sibling directory to `server/`/`client/`,
**not** part of the CPM app itself) is a standalone MCP server that holds that
Discord automation and exposes it as four tools: `mj_imagine`, `mj_upscale`,
`mj_variation`, `mj_reroll`. It's deployed as its own long-lived container
(same pattern as the Qwen TTS backend) since it needs a persistent Discord
connection — see `mj-bridge/README.md` for credentials and deployment.

The same process also optionally exposes **FLUX** (Black Forest Labs' real,
official, paid API — no Discord automation, no ban risk) as `flux_generate`
(text + up to 8 reference images, one full-resolution result, no grid) and
`flux_edit` (source image + a short imperative instruction, everything else
preserved). This covers what Midjourney structurally cannot: its
`--iw`/`--sref`/`--ow` parameters are global similarity leashes on the whole
re-sampled image, not per-attribute controls, so there's no way to hold
geometry fixed while freeing material/lighting (or vice versa) with MJ alone.
FLUX is enabled per-deployment by setting `BFL_API_KEY` on the bridge — when
unset, `flux_generate`/`flux_edit` are simply not registered, and Midjourney
keeps working as before. Unlike Midjourney's calls, FLUX calls aren't
serialized through the bridge's Discord-session queue (BFL's API is a normal
rate-limited REST API), so they can't wedge or be wedged by MJ traffic. See
`mj-bridge/README.md` ("FLUX (Black Forest Labs)") for details, including the
per-call cost log and optional monthly spend cap.

When configured, CPM registers a user's bridge endpoint as a single MCP
server (`midjourney`) on every task and advisory-agent session that user
owns — this covers whichever tools the bridge itself has enabled, Midjourney
and/or FLUX, with no separate CPM-side config for FLUX — and appends a system
prompt describing the intended workflow for each: for Midjourney, generate a
grid, judge it with the agent's own vision using the returned preview image,
iterate (upscale / variation / reroll / refined re-prompt) within a bounded
number of rounds; for FLUX, generate or edit directly to a full-resolution
result (no grid/upscale step). Either way, finish by curating — download the
full-resolution pick(s) and hand them to the user via the `[OUTPUT_FILE]`
convention with a short rationale.

Unlike the memory store, there is normally only **one** Midjourney account
(and therefore one bridge) shared across whichever users are allowed to use
it — the per-user map exists for the case where more than one bridge exists,
not because every user needs their own:

1. **`CPM_MIDJOURNEY_MCP_URL_TEMPLATE`** (+ optional `CPM_MIDJOURNEY_MCP_TOKEN`)
   — a fixed bridge URL (or one with a `{username}` placeholder, for the rarer
   multi-bridge case), applied to every user who doesn't have an explicit map
   entry:

   ```
   CPM_MIDJOURNEY_MCP_URL_TEMPLATE=http://192.168.1.199:8901/mcp
   CPM_MIDJOURNEY_MCP_TOKEN=...
   ```

2. **`CPM_MIDJOURNEY_MCP_URLS`** — a JSON object mapping Coder username →
   endpoint, for opting specific users in/out or pointing them at a different
   bridge. Each value is a URL string, or `{ "url": "...", "token": "..." }`:

   ```
   CPM_MIDJOURNEY_MCP_URLS={"magnus":{"url":"http://192.168.1.199:8901/mcp","token":"..."}}
   ```

Users with no configured endpoint simply get no Midjourney MCP. Preview
images returned by the tools are downscaled JPEGs (judging quality doesn't
need full resolution); each result also carries a direct URL to the original
so the agent can download the actual file when it wants to keep or deliver
it. The bridge has no CPM-specific code or dependency, so agent-box (or
anything else) can register the same running container without redeploying
anything.

### Per-user Meshy (3D/image generation)

Unlike Midjourney, [Meshy](https://meshy.ai) ships an official REST API *and*
an official MCP server (`@meshy-ai/meshy-mcp-server`), so there is no
unofficial-automation risk and no standalone service to host — CPM registers
it as a local `stdio` MCP server (`server/services/meshy-mcp.ts`), which
Claude Code spawns via `npx -y @meshy-ai/meshy-mcp-server` directly inside the
target workspace, with the user's API key passed through its env. The key
never touches the workspace's disk or CPM's database — it rides the
`--mcp-config` argument for that one launch only (same exposure profile as
the memory/Midjourney bearer tokens: visible via `ps aux` on the workspace to
anyone with shell access there, which is an accepted tradeoff already made
for those).

Configuration mirrors the Midjourney bridge (one shared key is the normal
case, since it's usually one paid account):

1. **`CPM_MESHY_API_KEY`** — applied to every user with no per-user override:

   ```
   CPM_MESHY_API_KEY=msy_...
   ```

2. **`CPM_MESHY_API_KEYS`** — a JSON object mapping Coder username → API key,
   for opting specific users in/out or giving someone their own key:

   ```
   CPM_MESHY_API_KEYS={"magnus":"msy_..."}
   ```

Users with no resolved key simply get no Meshy MCP. Meshy's 24 tools
(`meshy_text-to-3d`, `meshy_image-to-3d`, `meshy_remesh`, `meshy_retexture`,
`meshy_rig`, `meshy_animate`, `meshy_text-to-image`, task management,
`meshy_check-balance`, etc.) are self-described by the server itself; CPM
only adds a short system-prompt fragment covering what the tool descriptions
can't know — that generation is async (create → poll `get-task-status` →
download) and spends real credits, so the agent should judge each result
before spending more, same generate → judge → iterate → curate discipline as
the Midjourney workflow above.

---

## 10. Development Phases

### Phase 1: MVP (Start Here)

- API token login (skip OAuth2 initially)
- Workspace listing from Coder API
- Task CRUD with SQLite storage
- Sequential task execution via `coder ssh` + `claude -p`
- Basic conversation persistence (store initial prompt + final response)
- Simple UI: workspace list → task list → task detail with reply
- No streaming — poll for completion

### Phase 2: Real-Time

- WebSocket streaming of Claude output
- Live progress indicator in the UI
- Task status updates via WebSocket (no polling)

### Phase 3: Polish

- OAuth2 login flow
- Drag-to-reorder tasks
- Token refresh handling
- Cost tracking and display
- Workspace status monitoring (auto-detect stopped workspaces)
- Error recovery (retry failed tasks, handle disconnects)

### Phase 4: Nice-to-Have

- Task templates (save common prompts)
- Bulk task creation
- Search/filter across all tasks
- Keyboard shortcuts
- Notifications (browser notifications when a task completes)

---

## 11. Key Technical Decisions

### Why SQLite?

- Single-file database, no external dependencies
- Perfectly adequate for this use case (single-user or small team)
- Synchronous API via better-sqlite3 is simpler than async ORMs
- Easy to backup and migrate

### Why SSH instead of WebSocket PTY?

Coder's API offers a WebSocket PTY endpoint for interactive terminal sessions, but SSH via the `coder` CLI is simpler and better suited for non-interactive command execution:

- `coder ssh workspace -- command` works out of the box
- No need to manage WebSocket connections and terminal emulation
- Easier to capture structured output
- The `coder` CLI handles authentication, DERP relay, and reconnection

### Why not run Claude Code via the SDK directly on the server?

The Claude Code SDK would run Claude on the **app server**, not inside the workspace. This means:

- No access to the workspace filesystem
- No access to workspace-specific tools, git, memory, etc.
- Would need to proxy all file operations

Running via SSH ensures Claude operates in the workspace environment with full access to everything.

### Why stream-json output format?

- Provides structured, parseable events
- Includes session ID, cost, and tool usage metadata
- Can be streamed line-by-line without buffering the full response
- Easy to filter relevant events for the UI vs. storage

---

## 12. Outgoing Webhooks

CPM pushes signed events about task state to admin-configured URLs, so other
systems (e.g. an agent watching tasks) can react instead of polling. CPM knows
nothing about the receivers: it emits generic, signed HTTP POSTs.
Implementation: `server/services/webhooks.ts`; admin routes: `server/routes/webhooks.ts`;
UI: Settings (gear) → **Webhooks** tab, visible to `CPM_ADMIN_USERS` only.

### 12.1 Targets

Each target has a name, a URL (`http:` or `https:` only), a signing **secret**
(≥ 16 characters; encrypted at rest with AES-256-GCM via `services/secrets.ts`,
write-only — the API and UI only ever show its last 4 characters), an
**enabled** flag, an optional **event-type filter** (a list of the event types
below; empty = all), and an optional **workspace filter** (workspace names,
matched case-insensitively, or workspace ids; empty = all). Targets are
deployment-wide: a target receives events for every user's tasks.

Disabling a target marks its pending deliveries `failed` ("target disabled") so a
re-enable does not replay a stale backlog; the dispatcher also settles any delivery still pending for a disabled target the same way. `webhook.test` events ignore filters; a test sent to a **disabled** target gets exactly one attempt (no retries) and is marked `delivered` or `failed` by it.

### 12.2 Envelope and headers

Every request is `POST <url>` with `Content-Type: application/json` and this body:

```json
{ "id": "<event UUID>", "type": "<event type>", "created_at": "<ISO 8601 UTC>", "data": { ... } }
```

| Header | Value |
|---|---|
| `X-CPM-Event` | The event type, e.g. `task.status_changed` |
| `X-CPM-Delivery` | The event id (same as `id` in the body). Identical across retries **and** across targets — use it to de-duplicate |
| `X-CPM-Signature` | `sha256=<lowercase hex HMAC-SHA256 of the raw request body, keyed with the target's secret>` |
| `User-Agent` | `CPM-Webhooks/1` |

The body bytes are fixed when the event is recorded, so every retry sends
exactly the same bytes and the same signature.

#### Verifying the signature

Compute the HMAC over the **raw** body bytes as received — before any JSON
parsing or re-serialisation — and compare in constant time:

```ts
import crypto from 'node:crypto';

function verify(secret: string, rawBody: Buffer | string, header: string | undefined): boolean {
  if (!header) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(header), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
```

```python
import hmac, hashlib
def verify(secret: str, raw_body: bytes, header: str | None) -> bool:
    expected = "sha256=" + hmac.new(secret.encode(), raw_body, hashlib.sha256).hexdigest()
    return header is not None and hmac.compare_digest(header, expected)
```

Reject requests whose signature does not verify. `created_at` is inside the
signed body; a receiver that wants replay protection can reject events older
than its tolerance — but note retries legitimately arrive up to ~1 hour late.

### 12.3 Ordering: `data.sequence`

Every task event carries `data.sequence`: a per-task counter, starting at 1 and
increasing by exactly 1 for each event recorded for that task (all types
share one counter). It is allocated in the same transaction that records the
event and persisted separately from the events, so it never repeats or restarts.

CPM also **delivers in order**: for a given (target, task), event N+1 is not sent
until event N has been delivered or has permanently failed. Receivers therefore
normally see a task's events in sequence; a gap in `sequence` means an event
failed permanently (or was filtered out by the target's event-type filter) and
can be backfilled with the MCP tool `list_task_events` (§12.6). Events of
different tasks are independent and may interleave.

### 12.4 Event types and payloads

Common `data` fields on every task event: `task_id`, `sequence`, `workspace_id`,
`workspace_name`, `title`, `timestamp` (= the envelope's `created_at`).
Payloads are metadata only: never the task prompt or any message content
(`wake_note` in `task.wakes_paused` is the one agent-written text). The
title is the task's display title (on `task.created` it is the immediate
heuristic title — CPM refines it with an LLM shortly after, and later events
carry the refined one).

#### `task.created`

Emitted once by `createTask`. `status` is always `queued`.

```json
{
  "id": "6f1c1f3e-8a43-4d4b-9a7e-0c1d2b3a4f5e",
  "type": "task.created",
  "created_at": "2026-11-27T15:00:00.000Z",
  "data": {
    "task_id": "0b6d3f2a-1c2d-4e5f-8a9b-1c2d3e4f5a6b",
    "sequence": 1,
    "workspace_id": "c7b0e1d2-...",
    "workspace_name": "agent-box",
    "title": "Add outgoing webhooks",
    "status": "queued",
    "source": "api",
    "auto_review": true,
    "timestamp": "2026-11-27T15:00:00.000Z"
  }
}
```

`source` is how the task was created: `ui`, `api` (API token / MCP), `github` (issue watcher), or `null`.

#### `task.status_changed`

Emitted once for every transition of `tasks.status`. Setting the status a task
already has is not a transition and emits nothing (e.g. the review loop hands
from reviewer back to implementer while the task stays `working`). Statuses:
`queued`, `working`, `awaiting_feedback`, `failed`, `completed`, `cancelled`.

```json
{
  "id": "a3e5...",
  "type": "task.status_changed",
  "created_at": "2026-11-27T15:20:00.000Z",
  "data": {
    "task_id": "0b6d3f2a-1c2d-4e5f-8a9b-1c2d3e4f5a6b",
    "sequence": 7,
    "workspace_id": "c7b0e1d2-...",
    "workspace_name": "agent-box",
    "title": "Add outgoing webhooks",
    "old_status": "working",
    "new_status": "awaiting_feedback",
    "active_turn_role": null,
    "last_turn_role": "reviewer",
    "last_turn_number": 4,
    "last_turn_ended": true,
    "failed_reason": null,
    "review_loop_count": 1,
    "asleep": false,
    "wake_at": null,
    "wake_file": null,
    "timestamp": "2026-11-27T15:20:00.000Z"
  }
}
```

- `active_turn_role` — `tasks.active_turn_role` after the transition: on a
  transition **to** `working` it is the turn that is starting (`implementer` or
  `reviewer`); when leaving `working` it is normally `null`.
- `last_turn_role` / `last_turn_number` / `last_turn_ended` — the most recent
  recorded turn. On a transition **out of** `working` this is the turn that just
  ended (implementer or reviewer). On a transition to `working` it is the
  previous turn (the new implementer turn row is created just after). All three
  are `null` before the task's first turn.
- `failed_reason` — set only when `new_status` is `failed` (e.g. `spawn_error`,
  `git_error`, `rate_limited:<unix resetsAt>`, or a free-text error); `null` otherwise.
- `review_loop_count` — fix rounds the auto-review loop has spent.
- `asleep` — always present. `true` when `new_status` is `awaiting_feedback` and the agent scheduled its own
  wake-up: it resumes by itself and nobody is needed. `false` with `awaiting_feedback` means it needs a person.
- `wake_at` / `wake_file` — when it resumes at the latest, and the file that wakes it earlier (or `null`).
  Both `null` when not asleep.

#### `task.review_finished`

Emitted once when a reviewer turn ends — with a verdict, or without one
(interrupted by the user, launch failure, no structured decision).

```json
{
  "id": "d9c2...",
  "type": "task.review_finished",
  "created_at": "2026-11-27T15:19:59.000Z",
  "data": {
    "task_id": "0b6d3f2a-1c2d-4e5f-8a9b-1c2d3e4f5a6b",
    "sequence": 6,
    "workspace_id": "c7b0e1d2-...",
    "workspace_name": "agent-box",
    "title": "Add outgoing webhooks",
    "turn_number": 4,
    "review_outcome": "pass",
    "review_mode": "proof",
    "test_verified": true,
    "passed": true,
    "review_loop_count": 1,
    "status": "working",
    "timestamp": "2026-11-27T15:19:59.000Z"
  }
}
```

- `review_outcome` — `pass` | `fail` | `partial` (did not see all changed files —
  not a pass) | `unverified` (tests could not run — not a pass) | `null` (the
  turn ended without a verdict, e.g. interrupted).
- `review_mode` — `proof` (findings had to be backed by failing tests) |
  `opinion` (no test runner found) | `null` (ended before the mode was decided).
- `test_verified` — `true` only for a `proof`-mode review with an outcome other than `unverified`.
- `passed` — `true` only for a test-verified pass (`review_outcome = pass` and `review_mode = proof`).
- `review_loop_count` — read when the turn closes, i.e. **before** this verdict's
  own routing: a `fail` that sends the task back for another round shows the
  count before that round is spent.
- `status` — the task's status at that moment (usually still `working`; the
  following `task.status_changed`, if any, tells you where it went).

#### `task.wakes_paused`

Emitted when a sleeping task reached the cap on automatic wake-ups in a row (`CPM_MAX_AUTO_WAKES`). Its status
stays `awaiting_feedback`, but it no longer resumes by itself: it needs a reply. Targets with an explicit list of
event types only get it once it is added to that list; targets on "all" get it at once.

```json
{
  "id": "7c4d...",
  "type": "task.wakes_paused",
  "created_at": "2026-12-31T10:00:00.000Z",
  "data": {
    "task_id": "0b6d3f2a-1c2d-4e5f-8a9b-1c2d3e4f5a6b",
    "sequence": 31,
    "workspace_id": "c7b0e1d2-...",
    "workspace_name": "agent-box",
    "title": "Render the promo video",
    "status": "awaiting_feedback",
    "wake_count": 12,
    "wake_file": "/tmp/render.done",
    "wake_note": "read /tmp/render.log and report",
    "timestamp": "2026-12-31T10:00:00.000Z"
  }
}
```

`wake_file` / `wake_note` are those of the wake-up that was dropped (or `null`). `wake_note` is the agent's note to
itself — the one piece of agent-written text in any event.

#### `task.deleted`

Emitted once when a task is (soft-)deleted. `status` is the status it had.

```json
{
  "id": "4b1e...",
  "type": "task.deleted",
  "created_at": "2026-11-27T16:00:00.000Z",
  "data": {
    "task_id": "0b6d3f2a-1c2d-4e5f-8a9b-1c2d3e4f5a6b",
    "sequence": 9,
    "workspace_id": "c7b0e1d2-...",
    "workspace_name": "agent-box",
    "title": "Add outgoing webhooks",
    "status": "completed",
    "timestamp": "2026-11-27T16:00:00.000Z"
  }
}
```

Deleting a working task emits `task.status_changed` (`working → cancelled`)
first, then `task.deleted`. Restoring a deleted task emits nothing.

#### `webhook.test`

Sent only by the admin "Send test" button, to that one target, regardless of its filters. Has no `sequence`.

```json
{
  "id": "e0f1...",
  "type": "webhook.test",
  "created_at": "2026-11-27T16:05:00.000Z",
  "data": { "target_id": "…", "target_name": "agent-box", "sent_by": "magnus", "timestamp": "2026-11-27T16:05:00.000Z" }
}
```

### 12.5 Delivery, retries and the outbox

- **Asynchronous.** Emitting an event is one SQLite transaction (append to
  `webhook_events`, one `webhook_deliveries` row per matching enabled target)
  wrapped so that it never throws into the caller; no network I/O happens
  inside a state change. A background dispatcher sends deliveries (kicked
  immediately on emit, plus a 15 s sweep).
- **Success** is any 2xx response. Redirects are not followed (a 3xx counts as a failure).
- **Timeout:** 10 s per request.
- **Retries:** non-2xx responses and network errors are retried with exponential
  backoff — 6 attempts in total, waiting 2, 4, 8, 16 and 32 minutes between them
  (the last attempt is ~62 minutes after the first). After the 6th failure the
  delivery is marked `failed` and never retried.
- **Persistence:** the outbox lives in the database (`webhook_deliveries`, with
  `attempts` and `next_attempt_at`), so pending deliveries survive a CPM restart
  and are picked up when the dispatcher starts.
- **At-least-once:** a crash mid-request can resend an event; de-duplicate on `X-CPM-Delivery`.
- **Retention:** events are kept 30 days (then pruned once none of their
  deliveries is still pending). The per-task sequence counter is never pruned.
- **Logging:** failures are logged by delivery id and event type; URLs and secrets are never logged.

### 12.6 Catch-up over MCP

`list_task_events(task_id, since_sequence?, limit?)` returns the recorded events
of one of the caller's own tasks, oldest first, in exactly the envelope format
above, plus `last_sequence`. Pass the last `sequence` you processed to get only
newer events. Recorded regardless of whether any target exists or matched.

### 12.7 Where events are emitted

All status writes go through `updateTaskStatus` in `server/services/tasks.ts`
(the single choke point — a test scans the server source to keep it that way).
`createTask`'s `INSERT` emits `task.created`; `deleteTask` emits `task.deleted`;
`completeTaskTurn` emits `task.review_finished` the first time it closes a
reviewer turn. The one startup migration that demotes pre-worktree tasks to
`failed` cannot call the service (it runs while the database opens), so it
records what it changed in `startupStatusTransitions` and the dispatcher emits
those at startup.

### 12.8 Tables

`webhook_targets`, `webhook_events` (`pos` = global order, `seq` = per-task
sequence, `body` = the exact JSON sent), `webhook_task_seq` (last sequence per
task), `webhook_deliveries` (the outbox). All created by `schema.sql`
(`CREATE TABLE IF NOT EXISTS`); no data migration is needed.
