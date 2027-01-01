-- Users table: caches Coder user info for display purposes
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  email TEXT,
  avatar_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Tasks table
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  workspace_name TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT 'Untitled task',
  prompt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'working', 'awaiting_feedback', 'completed', 'failed', 'cancelled')),
  position INTEGER NOT NULL,
  project_dir TEXT,
  claude_session_id TEXT,
  failed_reason TEXT,
  verification_url TEXT,
  branch TEXT,
  model TEXT,
  claude_account_id TEXT,
  pending_complete INTEGER NOT NULL DEFAULT 0,
  -- Set while a completion is running or waiting for the workspace lock, and why
  -- the last one failed. See services/complete-task.ts.
  completing_since TEXT,
  completion_error TEXT,
  source TEXT,
  client_label TEXT,
  -- Agent-scheduled self-resume ("wake-up"). See parseWakeRequestForTask.
  wake_at TEXT,
  wake_note TEXT,
  wake_file TEXT,
  wake_count INTEGER NOT NULL DEFAULT 0,
  -- Set by a rollback (see task_checkpoints below) with a note for the agent
  -- explaining that its worktree was restored to an earlier state. Injected
  -- into the prompt on the task's next resume, then cleared — see
  -- consumePendingRollbackNote / launchTask.
  pending_rollback_note TEXT,
  -- Text a QUEUED task's session is to be resumed with, when that text is not a
  -- user message (a wake-up nudge, an advisor catch-up). See queueTaskResume.
  pending_resume TEXT,
  -- JSON VerificationSummary: the harness's account of the task's tests (services/verification.ts).
  verification TEXT,
  -- Draft PR URL opened by a fork-PR-mode completion (see workspace_settings.fork_pr_mode).
  pr_url TEXT,
  -- The GitHub issue this task was created from (see services/github-issues.ts).
  -- github_issue_repo is `owner/repo` and is NOT necessarily the repo in
  -- github_repo_url: in fork-PR mode `origin` is the fork, but the issues live
  -- on `upstream`. Completing the task closes this issue; reopening reopens it.
  github_issue_repo TEXT,
  github_issue_number INTEGER,
  github_issue_title TEXT,
  github_issue_url TEXT,
  -- The "CPM is working on this" label actually put on that issue, if any, so
  -- the same label is removed later even if the workspace setting changed since.
  github_issue_progress_label TEXT,
  -- CPM-managed preview (services/preview.ts): 'starting' | 'running' | 'failed' |
  -- 'stopped' | 'none'; NULL = CPM never managed a preview for this task.
  preview_status TEXT,
  preview_error TEXT,
  preview_command TEXT,
  preview_started_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  deleted_at TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_tasks_workspace_status ON tasks(workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_workspace_position ON tasks(workspace_id, position);

-- Task turns table: tracks each implementer/reviewer turn within a task
CREATE TABLE IF NOT EXISTS task_turns (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('implementer', 'reviewer')),
  turn_number INTEGER NOT NULL,
  claude_session_id TEXT,
  review_outcome TEXT CHECK (review_outcome IS NULL OR review_outcome IN ('pass', 'fail', 'partial', 'unverified')),
  review_summary TEXT,
  review_issues TEXT,
  -- 'proof' (findings must be backed by failing tests) or 'opinion' (no runnable
  -- test setup found). review_proofs: JSON of every proof attempted, incl. refuted.
  review_mode TEXT,
  review_proofs TEXT,
  files_changed INTEGER,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_task_turns_task ON task_turns(task_id, turn_number);

-- What a restarted CPM needs to carry on with a review that is under way: one row
-- per open reviewer turn, removed when the turn completes. See review-state.ts.
CREATE TABLE IF NOT EXISTS review_runs (
  turn_id TEXT PRIMARY KEY REFERENCES task_turns(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Review findings: one row per issue in a reviewer's fail verdict, so each can
-- be triaged individually. task_turns.review_issues remains the verbatim
-- verdict payload; this is the actionable copy. 'dismissed' rows are replayed
-- into every later reviewer prompt as a waiver list — the reviewer runs a fresh
-- session each pass, so this table is its only memory of the user's decisions.
CREATE TABLE IF NOT EXISTS review_findings (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL REFERENCES task_turns(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  body TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'fixing', 'dismissed', 'resolved')),
  note TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- Evidence-based review: 'advisory' findings never loop; proof_* record the
  -- reviewer's failing test and how the harness classified it.
  severity TEXT NOT NULL DEFAULT 'blocking',
  proof_status TEXT,
  requirement TEXT,
  proof_path TEXT,
  proof_output TEXT
);

CREATE INDEX IF NOT EXISTS idx_review_findings_task ON review_findings(task_id);
CREATE INDEX IF NOT EXISTS idx_review_findings_turn ON review_findings(turn_id, position);

-- Messages table: conversation history per task
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content TEXT NOT NULL,
  cost REAL,
  username TEXT,
  source TEXT,
  client_label TEXT,
  turn_id TEXT REFERENCES task_turns(id),
  -- Set when a later rollback restores the worktree to a point before this
  -- message — the message stays in the transcript for the record, but no
  -- longer reflects the task's current file state. See task_checkpoints.
  stale_at TEXT,
  -- What a CPM-authored message is (review_handoff, partial_review, …) and a
  -- small JSON blob of counts for its summary line. NULL for ordinary messages
  -- and for rows written before these existed. See services/message-kinds.ts.
  kind TEXT,
  meta TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_task ON messages(task_id, created_at);

-- Task checkpoints: a full snapshot of the task worktree's file contents taken
-- after every agent turn, recorded in a separate bare git repo outside the
-- worktree (see services/git.ts). message_id anchors the checkpoint to the
-- end-of-turn assistant message the chat UI attaches a "Roll back to here"
-- button to. commit_hash is a commit in that snapshot repo, NOT the
-- worktree's own branch history.
CREATE TABLE IF NOT EXISTS task_checkpoints (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  commit_hash TEXT NOT NULL,
  turn_number INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_task_checkpoints_task ON task_checkpoints(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_task_checkpoints_message ON task_checkpoints(message_id);

-- Token events table: one row per token-usage delta as a Claude session
-- streams, so consumers can attribute tokens to a rolling time window instead
-- of only the cumulative per-task totals on the tasks row.
CREATE TABLE IF NOT EXISTS token_events (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_creation INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_token_events_workspace ON token_events(workspace_id, created_at);
CREATE INDEX IF NOT EXISTS idx_token_events_task ON token_events(task_id, created_at);

-- Stream log table: persisted Claude output log per task
CREATE TABLE IF NOT EXISTS stream_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  type TEXT NOT NULL,
  summary TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_stream_log_task ON stream_log(task_id, id);

-- Discussions table: persistent per-workspace chat sessions
CREATE TABLE IF NOT EXISTS discussions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  workspace_name TEXT NOT NULL,
  user_id TEXT NOT NULL,
  claude_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  project_dir TEXT,
  full_access INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  ssh_pid INTEGER,
  source TEXT,
  client_label TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_discussions_workspace ON discussions(workspace_id, status);

-- Discussion messages table: conversation history per discussion
CREATE TABLE IF NOT EXISTS discussion_messages (
  id TEXT PRIMARY KEY,
  discussion_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content TEXT NOT NULL,
  cost REAL,
  username TEXT,
  source TEXT,
  client_label TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (discussion_id) REFERENCES discussions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_discussion_messages ON discussion_messages(discussion_id, created_at);

-- Task requests: proposed tasks emitted from a discussion OR a task session.
-- Exactly one of discussion_id / task_id identifies the origin.
CREATE TABLE IF NOT EXISTS task_requests (
  id TEXT PRIMARY KEY,
  discussion_id TEXT,
  task_id TEXT,
  prompt TEXT NOT NULL,
  branch TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'created', 'dismissed')),
  created_task_id TEXT,
  target_workspace_id TEXT,
  target_workspace_name TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (discussion_id) REFERENCES discussions(id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  FOREIGN KEY (created_task_id) REFERENCES tasks(id)
);

CREATE INDEX IF NOT EXISTS idx_task_requests_discussion ON task_requests(discussion_id, status);
-- idx_task_requests_task is created in the migration code (db/index.ts) after
-- task_id is guaranteed to exist: on legacy DBs the column is added by a later
-- migration, and schema.sql runs before migrations — indexing it here would
-- throw "no such column: task_id" and abort startup.

-- Discussion participants: additional workspace agents in a discussion
CREATE TABLE IF NOT EXISTS discussion_participants (
  id TEXT PRIMARY KEY,
  discussion_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  workspace_name TEXT NOT NULL,
  claude_session_id TEXT,
  project_dir TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (discussion_id) REFERENCES discussions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_disc_participants ON discussion_participants(discussion_id, status);

-- Task participants: additional workspace agents invited to a task (advisory only)
CREATE TABLE IF NOT EXISTS task_participants (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  workspace_name TEXT NOT NULL,
  claude_session_id TEXT,
  project_dir TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_participants ON task_participants(task_id, status);

-- Workspace settings: persistent per-workspace configuration
CREATE TABLE IF NOT EXISTS workspace_settings (
  workspace_id TEXT PRIMARY KEY,
  discussion_full_access INTEGER NOT NULL DEFAULT 0,
  preview_url TEXT,
  max_concurrent INTEGER NOT NULL DEFAULT 3,
  -- When set, this repo isn't the user's own: the workspace's `origin` remote
  -- is expected to be the user's fork (with `upstream` pointing at the real
  -- repo). Completion pushes to the fork and opens a DRAFT pull request
  -- against upstream instead of merging — see services/git.ts.
  fork_pr_mode INTEGER NOT NULL DEFAULT 0,
  -- GitHub label watcher (services/github-issue-watcher.ts): open issues on
  -- issue_watch_repo (`owner/repo`) that issue_watch_user_id labels with
  -- issue_watch_label become tasks automatically. NULL label = off.
  issue_watch_label TEXT,
  issue_watch_repo TEXT,
  issue_watch_user_id TEXT,
  issue_watch_workspace_name TEXT,
  -- Optional label put on an issue while a CPM task is working from it (added
  -- when the issue-backed task is created, removed when it completes or is
  -- deleted). NULL = off.
  issue_progress_label TEXT,
  -- JSON TestProfile: how this workspace runs tests (see services/test-runners.ts).
  -- NULL = auto-detect from the repo.
  test_profile TEXT,
  -- NULL = auto, 'on', 'off': whether implementers must write tests here (services/test-profile.ts).
  test_obligation TEXT,
  -- Command CPM runs to start a task's preview (services/preview.ts). NULL =
  -- auto-detect (`npm run dev` when package.json has a dev script).
  preview_command TEXT,
  -- What auto-detection last found, shown in settings when preview_command is NULL.
  preview_detected_command TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Claude accounts: subscription credentials CPM can inject into a task, so the
-- Claude subscription a task burns is chosen by CPM rather than being fixed by
-- whatever `claude login` the target workspace happens to hold. Tokens are
-- minted with `claude setup-token` and stored encrypted (see services/secrets.ts).
-- Accounts are per-user and never shared: a token here is a bearer credential for
-- someone's paid subscription, and injecting one into a workspace hands it to
-- anyone with a shell there. Every query scopes by user_id for that reason.
CREATE TABLE IF NOT EXISTS claude_accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  label TEXT NOT NULL,
  token_enc TEXT NOT NULL,
  token_hint TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_claude_accounts_user ON claude_accounts(user_id);

-- Sessions table: server-side session storage
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  coder_access_token TEXT NOT NULL,
  coder_refresh_token TEXT,
  token_expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_messages_task_cost ON messages(task_id, cost) WHERE cost IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_deleted ON tasks(deleted_at);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_workspace_deleted ON tasks(workspace_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- Attachments: files uploaded with task prompts/replies ('user'), or produced
-- by an agent via an [OUTPUT_FILE] block for the user to download ('agent').
-- message_id scopes an attachment (either source) to the specific message
-- that sent or produced it — without it, every turn re-announced every
-- attachment the task had ever received/generated as if it had just arrived,
-- and the UI piled every download into one growing list instead of showing it
-- next to the message it belongs to. NULL for attachments uploaded before
-- that linkage existed. ON DELETE SET NULL rather than CASCADE: a
-- reconnect-after-restart replay deletes and recreates the current turn's
-- assistant messages (see deleteCurrentSessionAssistantMessages), and an
-- attachment must survive that — hasAgentOutputAttachment re-points a
-- recaptured file at the replayed message's new id rather than losing the
-- link (or, worse, being cascade-deleted along with the old message row).
-- user_id is set at creation time (the uploader, or the task owner for an
-- agent-produced file) so /api/uploads/:id can enforce ownership even during
-- the brief window before task_id is linked — see the download route.
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  message_id TEXT,
  user_id TEXT,
  filename TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  storage_path TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'user',
  -- sha256 of an agent-produced file's bytes (NULL for user uploads). Used to
  -- dedupe [OUTPUT_FILE] recaptures on the exact content, not just size — see
  -- hasAgentOutputAttachment in uploads.ts.
  content_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_attachments_task ON attachments(task_id);
CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);

-- Rate limit tracking, keyed by the SUBSCRIPTION the usage was billed to
-- (persists across server restarts). Session (five_hour) and weekly (seven_day)
-- limits are tracked separately.
--
-- subscription_key is 'acct:<claude_account_id>' when the task ran on a
-- CPM-held subscription, or 'ws:<workspace_name>' when it used the workspace's
-- own `claude login`. It was previously just the workspace name, which assumed
-- one subscription per workspace — no longer true now that a task can pick its
-- subscription, and two tasks on one workspace using different subscriptions
-- would otherwise overwrite each other's utilization.
CREATE TABLE IF NOT EXISTS rate_limits (
  subscription_key TEXT NOT NULL,
  type TEXT NOT NULL,
  utilization REAL NOT NULL DEFAULT 0,
  resets_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (subscription_key, type)
);

-- The auditor: an independent account of what a task built (see docs/AUDITOR.md).
-- One row per audit run. 'running' rows are abandoned (-> 'cancelled') on server
-- restart; 'cancelled' means a user reply made the audited code stale and is
-- retried at the next pass/partial review. report_json is the phase-1 report as
-- soon as it is written (discrepancies null until phase 2 completes).
-- implementer_turns / tree / head_sha pin what code the audit is about, so the
-- UI and MCP can say "stale" once an implementer turn has run since.
CREATE TABLE IF NOT EXISTS task_audits (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed', 'cancelled', 'skipped')),
  phase TEXT,
  trigger_kind TEXT NOT NULL DEFAULT 'auto',
  implementer_turns INTEGER NOT NULL DEFAULT 0,
  base_sha TEXT,
  head_sha TEXT,
  tree TEXT,
  session_id TEXT,
  report_json TEXT,
  reason TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_task_audits_task ON task_audits(task_id, started_at);

-- Outgoing webhooks (services/webhooks.ts; payloads documented in docs/SPEC.md §12).
-- Targets are deployment-wide and admin-managed. The HMAC signing secret is
-- encrypted at rest with services/secrets.ts, like claude_accounts.token_enc.
CREATE TABLE IF NOT EXISTS webhook_targets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  secret_hint TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  -- JSON array of event types to send; NULL = every type.
  event_types TEXT,
  -- JSON array of workspace names or ids; NULL = every workspace.
  workspaces TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Every emitted event, whether or not any target wants it, so a receiver that
-- was down can catch up (MCP list_task_events). `pos` is the global emission
-- order; `seq` is the per-task sequence number carried in the payload.
CREATE TABLE IF NOT EXISTS webhook_events (
  pos INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  task_id TEXT,
  seq INTEGER,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_task ON webhook_events(task_id, seq);
CREATE INDEX IF NOT EXISTS idx_webhook_events_created ON webhook_events(created_at);

-- Last per-task sequence number handed out. Separate from webhook_events so
-- pruning old events never makes a task's sequence restart.
CREATE TABLE IF NOT EXISTS webhook_task_seq (
  task_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL
);

-- The outbox: one row per (event, target). Survives restarts; the dispatcher
-- picks up whatever is still 'pending'.
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES webhook_events(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES webhook_targets(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | delivered | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_status_code INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due ON webhook_deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_target ON webhook_deliveries(target_id, created_at);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_event ON webhook_deliveries(event_id);
