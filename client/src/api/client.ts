async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...options,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...options?.headers,
    },
  });

  if (!res.ok) {
    if (res.status === 401 && !url.endsWith('/auth/me')) {
      // Session expired or invalid — notify app to show login screen
      window.dispatchEvent(new Event('auth:expired'));
      throw new Error('Session expired');
    }
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw Object.assign(new Error(body.error || `Request failed: ${res.status}`), { status: res.status });
  }

  return res.json();
}

export interface User {
  id: string;
  username: string;
  email: string;
  avatar_url: string;
}

export interface Workspace {
  id: string;
  name: string;
  owner_name: string;
  template_name: string;
  last_used_at: string;
  latest_build: {
    status: string;
    resources: Array<{
      agents?: Array<{
        id: string;
        name: string;
        status: string;
      }>;
    }>;
  };
  listening_ports?: Array<{
    port: number;
    process_name: string;
    url: string;
    title: string | null;
    favicon_url: string | null;
    // Active task that owns this port (set by the server's port janitor when the
    // owning process runs from that task's worktree, even if the port drifted
    // outside the task's assigned range). Null → use the port-range heuristic.
    owner_task_id?: string | null;
  }>;
  apps?: Array<{
    slug: string;
    display_name: string;
    icon: string;
    favicon_url: string | null;
    url: string;
    external: boolean;
    subdomain: boolean;
  }>;
}

export interface TaskActivity {
  timestamp: string;
  summary: string;
}

export interface RateLimitInfo {
  resetsAt: number;
  rateLimitType: string;
}

export interface TaskTurn {
  id: string;
  task_id: string;
  role: 'implementer' | 'reviewer';
  turn_number: number;
  claude_session_id: string | null;
  /**
   * 'partial': nothing wrong found in what the reviewer saw, but it did not see all of the change — not a pass.
   * 'unverified': the tests could not run at all (e.g. no dependencies installed), so nothing was verified — not a pass.
   */
  review_outcome: 'pass' | 'fail' | 'partial' | 'unverified' | null;
  review_summary: string | null;
  review_issues: string | null;
  /** 'proof': findings had to be backed by failing tests. 'opinion': no test runner was found. */
  review_mode: 'proof' | 'opinion' | null;
  /** JSON StoredReview — every proof the reviewer attempted this turn, refuted ones included. */
  review_proofs: string | null;
  files_changed: number | null;
  started_at: string;
  completed_at: string | null;
}

export type ProofStatus = 'confirmed' | 'refuted' | 'unproven';

/** One proof the reviewer attempted, as stored on the turn (server: review-proof.ts StoredProof). */
export interface StoredProof {
  defect: string;
  requirement?: string;
  requirementSource?: string;
  path?: string;
  content?: string;
  status: ProofStatus;
  reason: string;
  failedTests: string[];
  output: string;
  /** The test could not run because the environment could not run any test (runner/dependencies missing). */
  environment?: boolean;
}

/** What the harness concluded about which changed files the reviewer actually saw (server: review-coverage.ts). */
export interface ReviewCoverage {
  reviewed: string[];
  readViaTool: string[];
  unreviewed: Array<{ path: string; reason: string }>;
  exempt: Array<{ path: string; reason: string }>;
  /** Covered by an earlier fully covered review and unchanged since. */
  carried?: Array<{ path: string; reason: string }>;
  claimUnverified: boolean;
  stoppedByTurnCap: boolean;
  turnCap?: number;
}

export interface StoredReview {
  mode: 'proof' | 'opinion';
  proofs: StoredProof[];
  coverage?: ReviewCoverage;
  /** Set on an 'unverified' review: why the tests could not run, plus the install log tail when an install failed. */
  unverified?: { reason: string; log?: string };
  /** Opinion mode: the review was not test-verified, and why. */
  notTestVerified?: { reason: string };
}

export type BaselineResult = 'fails' | 'passes' | 'new_code' | 'not_runnable';

/** The harness's account of a task's tests (server: verification.ts VerificationSummary). */
export interface VerificationSummary {
  computedAt: string;
  /** 'tests': just the change's own tests (after an ordinary turn). 'full': also the comparison with the original code and the whole suite. */
  level: 'tests' | 'full';
  fingerprint?: string;
  runner: string | null;
  tests: Array<{
    name: string;
    file: string;
    outcome: 'passed' | 'failed' | 'skipped';
    origin: 'implementer' | 'reviewer';
    baseline?: BaselineResult;
    message?: string;
    /** New in its file by name (see server verification.ts). Absent = not determined. */
    added?: boolean;
    /** Pre-existing, passing and not failing on the original code: folded into a count, not listed. */
    routine?: true;
  }>;
  problems: Array<{ file: string; error: string }>;
  filesOmitted: number;
  suite?: { passed: number; failed: number; skipped: number; error?: string; failedNames: string[] };
  noTestsReason?: string;
  baselineChecked: boolean;
  notes: string[];
}

export interface TestProfile {
  runner: 'node-test' | 'vitest' | 'jest' | 'pytest' | 'go' | 'dotnet';
  command?: string;
  cwd?: string;
  suite?: string;
  source: 'detected' | 'implementer' | 'user';
}

export interface ReviewFinding {
  id: string;
  task_id: string;
  turn_id: string;
  position: number;
  body: string;
  state: 'open' | 'fixing' | 'fixed' | 'verified' | 'dismissed' | 'resolved';
  revision: number;
  note: string | null;
  decided_at: string | null;
  created_at: string;
  /** 'advisory' findings were not demonstrated by a test: shown, never sent back to the implementer. */
  severity: 'blocking' | 'advisory';
  proof_status: 'confirmed' | 'unproven' | null;
  requirement: string | null;
  proof_path: string | null;
  proof_output: string | null;
}

export type PreviewStatus = 'starting' | 'installing' | 'running' | 'unreachable' | 'failed' | 'stopped' | 'none';

/**
 * The task's preview failed while installing its dependencies, so its worktree
 * cannot run tests either. Matches the preview_error prefixes server/services/preview.ts
 * writes (mirrored in server/services/test-env.ts PREVIEW_INSTALL_FAILED_PREFIXES).
 */
export function previewInstallFailed(task: Pick<Task, 'preview_status' | 'preview_error'>): boolean {
  const err = task.preview_error ?? '';
  return task.preview_status === 'failed'
    && (err.startsWith('Installing the dependencies failed') || err.startsWith('The dependency install did not finish'));
}

/**
 * Whether the task's verification_url can be offered as a working link: a URL
 * the agent reported (CPM manages no preview) always, a CPM-managed preview's
 * only once something actually answers on its port.
 */
export function isPreviewLinkLive(task: Pick<Task, 'verification_url' | 'preview_status'>): boolean {
  if (!task.verification_url) return false;
  const status = task.preview_status ?? null;
  return status === null || status === 'none' || status === 'running';
}

export interface Task {
  id: string;
  workspace_id: string;
  workspace_name: string;
  user_id: string;
  title: string;
  prompt: string;
  status: string;
  position: number;
  project_dir: string | null;
  claude_session_id: string | null;
  failed_reason: string | null;
  verification_url: string | null;
  git_branch: string | null;
  github_repo_url: string | null;
  git_provider: string | null;
  /**
   * The GitHub issue this task was created from, if any. Completing the task
   * closes it; reopening the task reopens it. `github_issue_repo` is `owner/repo`.
   */
  github_issue_repo?: string | null;
  github_issue_number?: number | null;
  github_issue_title?: string | null;
  github_issue_url?: string | null;
  /** Draft PR URL opened by a fork-PR-mode completion. */
  pr_url: string | null;
  worktree_path: string | null;
  port_range_start: number | null;
  /** CPM-managed preview state; null = CPM never managed a preview for this task. */
  preview_status?: PreviewStatus | null;
  preview_error?: string | null;
  preview_command?: string | null;
  preview_started_at?: string | null;
  model: string | null;
  claude_account_id: string | null;
  caveman: string | null;
  auto_review: number;
  /** Auditor switch: null follows auto_review. `audit_enabled` is the effective value. */
  audit?: number | null;
  audit_enabled?: boolean;
  review_loop_count: number;
  active_turn_role: 'implementer' | 'reviewer' | null;
  pending_complete?: number;
  /** Set while the task is being completed — by anyone, on any device. */
  completing_since?: string | null;
  /** Why the last completion failed; null once it is retried or a new turn starts. */
  completion_error?: string | null;
  session_initialized?: number;
  total_input_tokens: number;
  total_output_tokens: number;
  /** Live context size in tokens — what the last request actually sent, not a running total. */
  context_tokens?: number;
  /** Per-task auto-reviewer model; null inherits the deployment default, then the task's model. */
  reviewer_model?: string | null;
  /** JSON VerificationSummary, or null before the first verification. */
  verification?: string | null;
  total_cost_usd?: number;
  /**
   * Agent-scheduled self-resume. When set, the agent asked CPM to wake it — at
   * `wake_at` at the latest, or as soon as `wake_file` appears on the workspace.
   */
  wake_at?: string | null;
  wake_note?: string | null;
  wake_file?: string | null;
  wake_count?: number;
  source?: string | null;
  client_label?: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  activity: TaskActivity | null;
  rate_limit: RateLimitInfo | null;
}

export interface Message {
  id: string;
  task_id: string;
  role: string;
  content: string;
  cost: number | null;
  username: string | null;
  participant_id: string | null;
  turn_id: string | null;
  source?: string | null;
  client_label?: string | null;
  /** Set once a rollback restored the worktree to a point before this message. */
  stale_at?: string | null;
  /** What a CPM-authored message is (e.g. review_handoff); null for ordinary messages. */
  kind?: string | null;
  /** `summary` is the one-line row for agent-facing kinds, computed by the server. */
  meta?: { count?: number; confirmed?: number; bySource?: { review: number; audit: number }; hasNote?: boolean; summary?: string } | null;
  created_at: string;
}

export interface TaskCheckpoint {
  id: string;
  task_id: string;
  message_id: string | null;
  commit_hash: string;
  turn_number: number;
  created_at: string;
}

export interface TaskParticipant {
  id: string;
  task_id: string;
  workspace_id: string;
  workspace_name: string;
  claude_session_id: string | null;
  project_dir: string | null;
  status: string;
  running: boolean;
  activity: TaskActivity | null;
  created_at: string;
}

export interface StreamLogEntry {
  id?: number;
  timestamp: string;
  type: string;
  summary: string;
}

// Auth
export const getAuthConfig = () =>
  request<{ oauth_enabled: boolean; coder_url: string; self_workspace_id: string | null; self_workspace_name: string | null; port_range_size: number }>('/auth/config');

export const tokenLogin = (token: string) =>
  request<{ user: User }>('/auth/token-login', {
    method: 'POST',
    body: JSON.stringify({ token }),
  });

export const logout = () =>
  request<{ ok: boolean }>('/auth/logout', { method: 'POST' });

export const getMe = () =>
  request<{ user: User; is_admin: boolean }>('/auth/me');

// Workspaces
export interface TaskCounts {
  working: number;
  queued: number;
  awaiting_feedback: number;
  failed: number;
  completed: number;
  cancelled: number;
  /** How many of `awaiting_feedback` are asleep (a wake-up is armed). */
  sleeping?: number;
}

export interface TokenTotals {
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_usd: number;
}

export interface RateLimitUsage {
  utilization: number;
  resetsAt: number;
  updatedAt: number;
}

export const getWorkspaces = () =>
  request<{ workspaces: Workspace[]; taskCounts: Record<string, TaskCounts>; tokenTotals: Record<string, TokenTotals>; githubRepoUrls: Record<string, string>; rateLimits: Record<string, Record<string, RateLimitUsage>>; rateLimitSubscriptions: Record<string, string> }>('/api/workspaces');

export const getWorkspace = (id: string) =>
  request<{ workspace: Workspace }>(`/api/workspaces/${id}`);

export const stopWorkspace = (id: string) =>
  request<{ ok: boolean }>(`/api/workspaces/${id}/stop`, { method: 'POST' });

export const startWorkspace = (id: string) =>
  request<{ ok: boolean }>(`/api/workspaces/${id}/start`, { method: 'POST' });

export const getProjects = (workspaceId: string) =>
  request<{ projects: string[] }>(`/api/workspaces/${workspaceId}/projects`);

export interface ModelInfo {
  id: string;
  display_name: string;
  provider: 'anthropic' | 'ollama-local' | 'ollama-cloud';
}

// ─── Claude subscription accounts ──────────────────────────────────────────

/**
 * Sentinel for "run on the target workspace's own `claude login`" — the
 * behaviour before CPM could hold subscription tokens of its own.
 */
export const WORKSPACE_CLAUDE_ACCOUNT = 'workspace';

export interface ClaudeAccount {
  id: string;
  label: string;
  tokenHint: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

/** Accounts plus each one's observed rate-limit usage, keyed by account id. */
export const getClaudeAccounts = () =>
  request<{
    accounts: ClaudeAccount[];
    rateLimits: Record<string, Record<string, RateLimitUsage>>;
  }>('/api/claude-accounts');

export const createClaudeAccount = (label: string, token: string, isDefault = false) =>
  request<{ account: ClaudeAccount }>('/api/claude-accounts', {
    method: 'POST',
    body: JSON.stringify({ label, token, isDefault }),
  });

export const updateClaudeAccount = (
  id: string,
  patch: { label?: string; token?: string; isDefault?: boolean },
) =>
  request<{ account: ClaudeAccount }>(`/api/claude-accounts/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });

export const deleteClaudeAccount = (id: string) =>
  request<{ ok: boolean }>(`/api/claude-accounts/${id}`, { method: 'DELETE' });

/**
 * Result of testing a stored token. `status` matters: 'unknown' means the check was
 * inconclusive (e.g. an unexpected HTTP status), which must not be presented as a
 * broken subscription.
 */
export interface TokenCheck {
  ok: boolean;
  detail: string;
  status: 'valid' | 'rejected' | 'unknown';
}

export const verifyClaudeAccount = (id: string) =>
  request<TokenCheck>(`/api/claude-accounts/${id}/verify`, { method: 'POST' });

// ─── Outgoing webhooks (admin) ──────────────────────────────────────────────

export type WebhookEventType = 'task.created' | 'task.status_changed' | 'task.review_finished' | 'task.wakes_paused' | 'task.deleted';

export interface WebhookTarget {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  /** null = every event type. */
  eventTypes: WebhookEventType[] | null;
  /** Workspace names or ids; null = every workspace. */
  workspaces: string[] | null;
  /** Last 4 characters of the signing secret — the secret itself is never returned. */
  secretHint: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  counts: { pending: number; delivered: number; failed: number };
}

export interface WebhookDelivery {
  id: string;
  eventId: string;
  eventType: string;
  taskId: string | null;
  taskTitle: string | null;
  sequence: number | null;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  nextAttemptAt: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

export interface WebhookInput {
  name?: string;
  url?: string;
  /** Write-only. Omit or leave blank on update to keep the current secret. */
  secret?: string;
  enabled?: boolean;
  eventTypes?: WebhookEventType[] | null;
  workspaces?: string[] | null;
}

export const getWebhooks = () =>
  request<{ targets: WebhookTarget[]; eventTypes: WebhookEventType[]; minSecretLength: number }>('/api/webhooks');

export const createWebhook = (input: WebhookInput) =>
  request<{ target: WebhookTarget }>('/api/webhooks', { method: 'POST', body: JSON.stringify(input) });

export const updateWebhook = (id: string, patch: WebhookInput) =>
  request<{ target: WebhookTarget }>(`/api/webhooks/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });

export const deleteWebhook = (id: string) =>
  request<{ ok: true }>(`/api/webhooks/${id}`, { method: 'DELETE' });

export const getWebhookDeliveries = (id: string, limit = 50) =>
  request<{ deliveries: WebhookDelivery[] }>(`/api/webhooks/${id}/deliveries?limit=${limit}`);

export const sendWebhookTest = (id: string) =>
  request<{ delivery: WebhookDelivery }>(`/api/webhooks/${id}/test`, { method: 'POST' });

export const setTaskClaudeAccount = (taskId: string, claudeAccountId: string | null) =>
  request<{ task: Task }>(`/api/tasks/${taskId}`, {
    method: 'PUT',
    body: JSON.stringify({ claudeAccountId }),
  });

/** Switch a task's model. Applies from its next turn; null = CLI default. */
export const setTaskModel = (taskId: string, model: string | null) =>
  request<{ task: Task }>(`/api/tasks/${taskId}`, {
    method: 'PUT',
    body: JSON.stringify({ model }),
  });

/**
 * Pin the auto-reviewer to its own model. Applies from the next review pass;
 * null clears the override, falling back to the deployment default and then to
 * the task's own model.
 */
export const setTaskReviewerModel = (taskId: string, reviewerModel: string | null) =>
  request<{ task: Task }>(`/api/tasks/${taskId}`, {
    method: 'PUT',
    body: JSON.stringify({ reviewerModel }),
  });

/**
 * Turn the auto-review pass on or off for an existing task. Applies from the
 * next decision point — a reviewer already running finishes, but its verdict
 * won't be sent back to the implementer, unless that reviewer was started with
 * the Review button: a manual pass is exempt and its verdict still routes back
 * for one fix turn.
 */
export const setTaskAutoReview = (taskId: string, autoReview: boolean) =>
  request<{ task: Task }>(`/api/tasks/${taskId}`, {
    method: 'PUT',
    body: JSON.stringify({ autoReview }),
  });

export const getModels = (workspaceId: string) =>
  request<{ models: ModelInfo[] }>(`/api/workspaces/${workspaceId}/models`);

/**
 * The Claude Code CLI installed in a workspace. Each workspace carries its own
 * copy and nothing updates it automatically, so versions drift independently and
 * an old one may not know a model the (global) dropdown offers.
 */
export interface CliInfo {
  version: string | null;
  latest_stable: string | null;
  latest: string | null;
  update_available: boolean;
  /** Empty means "could not determine" — never treat it as "supports nothing". */
  known_model_ids: string[];
}

export const getCliInfo = (workspaceId: string) =>
  request<{ cli: CliInfo }>(`/api/workspaces/${workspaceId}/cli`);

export const updateWorkspaceCli = (workspaceId: string) =>
  request<{ ok: boolean; version: string | null; output: string }>(
    `/api/workspaces/${workspaceId}/cli/update`,
    { method: 'POST' },
  );

/**
 * Whether this workspace's CLI is known to predate a model. Mirrors the server's
 * `isModelUnsupported` and fails open the same way.
 */
export function isModelUnsupported(cli: CliInfo | null, modelId: string): boolean {
  if (!cli || !modelId || modelId.startsWith('ollama/')) return false;
  if (cli.known_model_ids.length === 0) return false;
  return !cli.known_model_ids.includes(modelId);
}

export interface MemoryFile {
  name: string;
  content: string;
}

export const getWorkspaceMemory = (workspaceId: string) =>
  request<{ files: MemoryFile[] }>(`/api/workspaces/${workspaceId}/memory`);

export const updateWorkspaceMemoryFile = (workspaceId: string, filename: string, content: string) =>
  request<{ ok: boolean }>(`/api/workspaces/${workspaceId}/memory/${encodeURIComponent(filename)}`, {
    method: 'PUT',
    body: JSON.stringify({ content }),
  });

// Uploads
// Tasks
export const getTasks = (workspaceId: string) =>
  request<{ tasks: Task[] }>(`/api/workspaces/${workspaceId}/tasks`);

export interface CreateTaskOptions {
  model?: string;
  caveman?: string;
  attachmentIds?: string[];
  autoReview?: boolean;
  /** Account id, or WORKSPACE_CLAUDE_ACCOUNT to use the workspace's own login. */
  claudeAccountId?: string;
  /**
   * Base the task on this GitHub issue. `prompt` then carries only the user's
   * description — the server fetches the issue and prepends its thread, and
   * links the task to it so completing the task closes the issue.
   */
  issueNumber?: number;
  /** Quote the issue's comment thread too. Defaults to true server-side. */
  includeIssueComments?: boolean;
}

export const createTask = (workspaceId: string, prompt: string, opts: CreateTaskOptions = {}) =>
  request<{ task: Task }>(`/api/workspaces/${workspaceId}/tasks`, {
    method: 'POST',
    body: JSON.stringify({
      prompt,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.caveman ? { caveman: opts.caveman } : {}),
      ...(opts.attachmentIds?.length ? { attachmentIds: opts.attachmentIds } : {}),
      ...(opts.autoReview === true ? { autoReview: true } : {}),
      // Only sent when the caller actually knows the user's choice. Omitting the
      // key makes the server apply the user's default account; sending
      // WORKSPACE_CLAUDE_ACCOUNT is an explicit "use the workspace's own login".
      // Defaulting to the sentinel here would silently override the user's default
      // account whenever the account list hadn't loaded.
      ...(opts.claudeAccountId ? { claudeAccountId: opts.claudeAccountId } : {}),
      ...(opts.issueNumber ? { issueNumber: opts.issueNumber } : {}),
      ...(opts.includeIssueComments === false ? { includeIssueComments: false } : {}),
    }),
  });

// GitHub issues (for the "+ Issue" composer)

export interface GitHubRepoRef {
  owner: string;
  repo: string;
  webUrl: string;
}

export interface GitHubIssueSummary {
  number: number;
  title: string;
  state: string;
  html_url: string;
  user: string | null;
  labels: string[];
  comments: number;
  created_at: string;
  updated_at: string;
}

export interface GitHubIssueComment {
  id: number;
  user: string | null;
  body: string;
  created_at: string;
  html_url: string;
}

export interface GitHubIssueDetail extends GitHubIssueSummary {
  body: string;
  comment_list: GitHubIssueComment[];
}

/** Open issues on the repo this workspace is checked out on. `repo` is null when it isn't a GitHub repo. */
export const getWorkspaceIssues = (workspaceId: string) =>
  request<{ repo: GitHubRepoRef | null; issues: GitHubIssueSummary[] }>(
    `/api/workspaces/${workspaceId}/github/issues`,
  );

export const getWorkspaceIssue = (workspaceId: string, issueNumber: number) =>
  request<{ repo: GitHubRepoRef; issue: GitHubIssueDetail }>(
    `/api/workspaces/${workspaceId}/github/issues/${issueNumber}`,
  );

export interface AttachmentInfo {
  id: string;
  task_id: string | null;
  message_id: string | null;
  filename: string;
  original_name: string;
  mime_type: string;
  size: number;
  source: 'user' | 'agent';
  created_at: string;
}

export interface CheckedCite { cite: string; ok: boolean; tree: 'base' | 'head' | null; reason?: string }
export interface AuditReuseFinding {
  id: string;
  name: string;
  kind: 'reused' | 'possible_duplicate' | 'new';
  newCite: string | null;
  existingCite: string | null;
  note: string;
  checks?: { new: CheckedCite; existing: CheckedCite };
  verified?: boolean;
}
export interface AuditDeviation { id: string; text: string; cites: string[]; checks?: CheckedCite[]; verified?: boolean }
export interface AuditDiscrepancy { id: string; kind: 'unsupported_claim' | 'unmentioned'; text: string; cites: string[]; checks?: CheckedCite[]; verified?: boolean }
export interface AuditHardFact { id: string; kind: 'dependency' | 'schema' | 'route' | 'mcp_tool' | 'env_var'; detail: string; file: string | null; note?: string }
export interface AuditReport {
  summary: string;
  structure: { added: Array<{ path: string; purpose: string }>; modified: Array<{ path: string; change: string }> };
  reuseFindings: AuditReuseFinding[];
  deviations: AuditDeviation[];
  hardToReverse: AuditHardFact[];
  discrepancies: AuditDiscrepancy[] | null;
  discrepanciesNote?: string;
  unassessedExports: string[];
  /** Finding id → whose code it is. Absent on audits made before the classification existed. */
  ownership?: Record<string, AuditOwnership>;
  resolvedSinceLastAudit?: { auditId: string; items: Array<{ label: string; text: string }> };
}
export interface AuditOwnership {
  owner: 'task' | 'pre_existing';
  basis: 'lines' | 'added_file' | 'harness' | 'unverified' | 'untouched';
  reason: string;
}
export interface AuditView {
  id: string;
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'skipped';
  phase: string | null;
  trigger: 'auto' | 'manual';
  reason: string | null;
  stale: boolean;
  stale_label: string | null;
  head_sha: string | null;
  started_at: string;
  completed_at: string | null;
  report: AuditReport | null;
}

/** Run the auditor now. Accepted, not finished: the card fills in via the task's polling. */
export const runAudit = (taskId: string) =>
  request<{ audit: AuditView }>(`/api/tasks/${taskId}/audit`, { method: 'POST' });

/** true / false = explicit; null = follow auto-review. */
export const setTaskAudit = (taskId: string, audit: boolean | null) =>
  request<{ task: Task }>(`/api/tasks/${taskId}`, { method: 'PUT', body: JSON.stringify({ audit }) });

/** "Make this a task": the finding becomes a pending task request on this task. */
export const makeAuditFindingTask = (taskId: string, findingId: string) =>
  request<{ taskRequest: TaskRequestItem }>(`/api/tasks/${taskId}/audit/findings/${findingId}/task-request`, { method: 'POST' });

export const getTaskDetail = (taskId: string) =>
  request<{ task: Task; messages: Message[]; participants: TaskParticipant[]; attachments: AttachmentInfo[]; turns: TaskTurn[]; taskRequests: TaskRequestItem[]; findings: ReviewFinding[]; checkpoints: TaskCheckpoint[]; audit: AuditView | null }>(`/api/tasks/${taskId}`);

/**
 * Roll the task's worktree back to the state right after an earlier turn.
 * Lands as a new forward commit on the task's own branch — never a history
 * rewrite — and marks every later message stale rather than deleting it.
 */
export const rollbackTaskToCheckpoint = (taskId: string, checkpointId: string) =>
  request<{ task: Task; messages: Message[]; checkpoints: TaskCheckpoint[] }>(
    `/api/tasks/${taskId}/checkpoints/${checkpointId}/rollback`,
    { method: 'POST' },
  );

/**
 * Triage a reviewer finding. 'dismissed' = will not be changed, 'resolved' =
 * already fixed. Both are replayed to later reviewers, but they mean opposite
 * things, so the distinction has to survive to the prompt.
 */
export const setFindingState = (taskId: string, findingId: string, state: 'open' | 'dismissed' | 'resolved', note?: string) =>
  request<{ findings: ReviewFinding[] }>(`/api/tasks/${taskId}/findings/${findingId}`, {
    method: 'PATCH',
    body: JSON.stringify({ state, note: note ?? null }),
  });

/**
 * Send the selected findings back to the implementer: reviewer findings and/or
 * audit findings, with an optional note, as ONE turn. Both the inbox's Fix / Fix
 * all and the audit card's "Send selected to implementer" go through here.
 */
export const fixFindings = (taskId: string, findingIds: string[], opts: { auditFindingIds?: string[]; note?: string } = {}) =>
  request<{ task: Task; findings: ReviewFinding[] }>(`/api/tasks/${taskId}/findings/fix`, {
    method: 'POST',
    body: JSON.stringify({ findingIds, ...(opts.auditFindingIds?.length ? { auditFindingIds: opts.auditFindingIds } : {}), ...(opts.note?.trim() ? { note: opts.note.trim() } : {}) }),
  });

export const approveTaskRequestForTask = (taskId: string, requestId: string, targetWorkspaceId?: string | null) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/task-requests/${requestId}/approve`, {
    method: 'POST',
    body: JSON.stringify(targetWorkspaceId === undefined ? {} : { targetWorkspaceId }),
  });

export const dismissTaskRequestForTask = (taskId: string, requestId: string) =>
  request<{ ok: boolean }>(`/api/tasks/${taskId}/task-requests/${requestId}/dismiss`, { method: 'POST' });

export const updateTaskRequestTargetForTask = (taskId: string, requestId: string, targetWorkspaceId: string | null) =>
  request<{ ok: boolean; target: { id: string; name: string } | null }>(
    `/api/tasks/${taskId}/task-requests/${requestId}/target`,
    { method: 'PATCH', body: JSON.stringify({ targetWorkspaceId }) },
  );

export const getStreamLog = (taskId: string, afterId?: number) =>
  request<{ streamLog: StreamLogEntry[] }>(`/api/tasks/${taskId}/stream-log${afterId ? `?after=${afterId}` : ''}`);

export const replyToTask = (
  taskId: string,
  message: string,
  attachmentIds?: string[],
) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/reply`, {
    method: 'POST',
    body: JSON.stringify({
      message,
      ...(attachmentIds?.length ? { attachmentIds } : {}),
    }),
  });

/**
 * After a completion failed on git: have the agent resolve it. The server writes
 * the prompt, and completes the task by itself once the agent's turn ends.
 */
export const resolveGitIssues = (taskId: string) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/reply`, {
    method: 'POST',
    body: JSON.stringify({ kind: 'resolve_git_issues', completeAfter: true }),
  });

export async function uploadFiles(files: File[]): Promise<AttachmentInfo[]> {
  const formData = new FormData();
  for (const file of files) {
    formData.append('files', file);
  }
  const res = await fetch('/api/uploads', {
    method: 'POST',
    credentials: 'include',
    body: formData,
  });
  if (!res.ok) {
    if (res.status === 401) {
      window.dispatchEvent(new Event('auth:expired'));
      throw new Error('Session expired');
    }
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error || `Upload failed: ${res.status}`);
  }
  const data = await res.json();
  return data.attachments;
}

export const updateTaskTitle = (taskId: string, title: string) =>
  request<{ task: Task }>(`/api/tasks/${taskId}`, {
    method: 'PUT',
    body: JSON.stringify({ title }),
  });

export const completeTask = (taskId: string) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/complete`, { method: 'POST' });

export const reopenTask = (taskId: string) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/reopen`, { method: 'POST' });

export const retryTask = (taskId: string) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/retry`, { method: 'POST' });

/** `remaining`: review only the files the latest review did not see. */
export const reviewTask = (taskId: string, opts: { remaining?: boolean } = {}) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/review`, {
    method: 'POST',
    ...(opts.remaining ? { body: JSON.stringify({ remaining: true }) } : {}),
  });

export const resetTaskSession = (taskId: string, continuationPrompt: string) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/reset-session`, {
    method: 'POST',
    body: JSON.stringify({ continuationPrompt }),
  });

export const compactTaskSession = (taskId: string) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/compact-session`, { method: 'POST' });

export const checkoutTaskBranch = (taskId: string) =>
  request<{ ok: boolean; message: string }>(`/api/tasks/${taskId}/checkout`, { method: 'POST' });

export const interruptTask = (taskId: string) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/interrupt`, { method: 'POST' });

export const cancelTask = (taskId: string) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/cancel`, { method: 'POST' });

/** Fire a scheduled wake-up now instead of waiting for its timer/sentinel file. */
export const wakeTaskNow = (taskId: string) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/wake`, { method: 'POST' });

/** Restart the task's CPM-managed preview server. The outcome lands in preview_status. */
export const restartTaskPreview = (taskId: string) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/preview/restart`, { method: 'POST' });

/** The last `lines` lines of the task's preview log. */
export const getTaskPreviewLog = (taskId: string, lines = 200) =>
  request<{ log: string; status: PreviewStatus | null; command: string | null; error: string | null }>(
    `/api/tasks/${taskId}/preview/log?lines=${lines}`);

/** The workspace's preview command (null = auto-detect) and what auto-detection last found. */
export const getPreviewCommand = (workspaceId: string) =>
  request<{ command: string | null; detected: string | null }>(`/api/workspaces/${workspaceId}/preview-command`);

export const updatePreviewCommand = (workspaceId: string, command: string | null) =>
  request<{ ok: boolean; command: string | null; detected: string | null }>(`/api/workspaces/${workspaceId}/preview-command`, {
    method: 'PUT',
    body: JSON.stringify({ command }),
  });

/** Disarm a scheduled wake-up without replying to the task. */
export const cancelTaskWake = (taskId: string) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/wake`, { method: 'DELETE' });

export const deleteTask = (taskId: string) =>
  request<{ ok: boolean; taskId: string }>(`/api/tasks/${taskId}`, { method: 'DELETE' });

/** Delete all of the caller's completed tasks in a workspace in one request. */
export const deleteCompletedTasks = (workspaceId: string) =>
  request<{ ok: boolean; deleted: number; taskIds: string[] }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/completed`, { method: 'DELETE' });

export const restoreTask = (taskId: string) =>
  request<{ ok: boolean; task: Task }>(`/api/tasks/${taskId}/restore`, { method: 'POST' });

// Task Participants
export const getTaskParticipants = (taskId: string) =>
  request<{ participants: TaskParticipant[] }>(`/api/tasks/${taskId}/participants`);

export const addTaskParticipant = (taskId: string, workspaceId: string, workspaceName: string) =>
  request<{ participant: TaskParticipant }>(`/api/tasks/${taskId}/participants`, {
    method: 'POST',
    body: JSON.stringify({ workspaceId, workspaceName }),
  });

export const removeTaskParticipant = (taskId: string, participantId: string) =>
  request<{ ok: boolean }>(`/api/tasks/${taskId}/participants/${participantId}`, { method: 'DELETE' });

export const sendTaskParticipantMessage = (taskId: string, participantId: string, message: string) =>
  request<{ ok: boolean }>(`/api/tasks/${taskId}/participants/${participantId}/message`, {
    method: 'POST',
    body: JSON.stringify({ message }),
  });

export interface TaskRequestItem {
  id: string;
  discussion_id: string | null;
  task_id: string | null;
  prompt: string;
  status: string;
  created_task_id: string | null;
  target_workspace_id: string | null;
  target_workspace_name: string | null;
  created_at: string;
}

export const getGitSettings = (workspaceId: string) =>
  request<{ gitPushEnabled: boolean; forkPrMode: boolean }>(`/api/workspaces/${workspaceId}/git-settings`);

export const updateGitSettings = (workspaceId: string, settings: { gitPushEnabled?: boolean; forkPrMode?: boolean }) =>
  request<{ ok: boolean; gitPushEnabled: boolean; forkPrMode: boolean }>(`/api/workspaces/${workspaceId}/git-settings`, {
    method: 'PATCH',
    body: JSON.stringify(settings),
  });

export interface IssueWatchSettings {
  enabled: boolean;
  label: string;
  repo: string | null;
  /** Username of whoever turned the watcher on — the picked-up tasks are theirs. */
  owner: string | null;
  ownedByYou: boolean;
  /** Set when the label couldn't be created on the repo. */
  warning?: string | null;
}

export const getIssueWatchSettings = (workspaceId: string) =>
  request<IssueWatchSettings>(`/api/workspaces/${workspaceId}/github/issue-watch`);

export const updateIssueWatchSettings = (workspaceId: string, settings: { enabled: boolean; label?: string }) =>
  request<IssueWatchSettings>(`/api/workspaces/${workspaceId}/github/issue-watch`, {
    method: 'PUT',
    body: JSON.stringify(settings),
  });

export interface IssueProgressLabelSettings {
  enabled: boolean;
  label: string;
  /** Set when the label couldn't be created on the repo. */
  warning?: string | null;
}

export const getIssueProgressLabelSettings = (workspaceId: string) =>
  request<IssueProgressLabelSettings>(`/api/workspaces/${workspaceId}/github/progress-label`);

export const updateIssueProgressLabelSettings = (workspaceId: string, settings: { enabled: boolean; label?: string }) =>
  request<IssueProgressLabelSettings>(`/api/workspaces/${workspaceId}/github/progress-label`, {
    method: 'PUT',
    body: JSON.stringify(settings),
  });

export const getWorkspaceVoiceSettings = (workspaceId: string) =>
  request<{ voiceIds: string[]; defaultVoiceId: string | null }>(`/api/workspaces/${workspaceId}/voice-settings`);

export const updateWorkspaceVoiceSettings = (workspaceId: string, voiceIds: string[]) =>
  request<{ ok: boolean; voiceIds: string[] }>(`/api/workspaces/${workspaceId}/voice-settings`, {
    method: 'PATCH',
    body: JSON.stringify({ voiceIds }),
  });

export const getPreviewSettings = (workspaceId: string) =>
  request<{ previewUrl: string | null }>(`/api/workspaces/${workspaceId}/preview-settings`);

export const updatePreviewSettings = (workspaceId: string, previewUrl: string | null) =>
  request<{ ok: boolean; previewUrl: string | null }>(`/api/workspaces/${workspaceId}/preview-settings`, {
    method: 'PATCH',
    body: JSON.stringify({ previewUrl }),
  });

export type TestObligationSetting = 'auto' | 'on' | 'off';

export const getTestProfile = (workspaceId: string) =>
  request<{ profile: TestProfile | null; obligation: TestObligationSetting }>(`/api/workspaces/${workspaceId}/test-profile`);

export const updateTestProfile = (
  workspaceId: string,
  patch: { profile?: Omit<TestProfile, 'source'> | null; obligation?: TestObligationSetting },
) =>
  request<{ ok: boolean; profile: TestProfile | null; obligation: TestObligationSetting }>(`/api/workspaces/${workspaceId}/test-profile`, {
    method: 'PUT',
    body: JSON.stringify(patch),
  });

/** Start a full verification (change's tests + comparison with the original code + whole suite). Poll the task for the result. */
export const verifyTask = (taskId: string) =>
  request<{ started: boolean }>(`/api/tasks/${taskId}/verify`, { method: 'POST' });

export const restartCpm = () =>
  request<{ ok: boolean; message: string }>('/api/workspaces/restart', { method: 'POST' });

// Task multi-agent catch-up: nudge the host or a participant agent to catch up
// on the task conversation.
export const sendTaskHostCatchUp = (taskId: string) =>
  request<{ ok: boolean }>(`/api/tasks/${taskId}/catchup`, { method: 'POST' });

export const sendTaskParticipantCatchUp = (taskId: string, participantId: string) =>
  request<{ ok: boolean }>(`/api/tasks/${taskId}/participants/${participantId}/catchup`, { method: 'POST' });

export const touchTask = (taskId: string) =>
  request<{ previousOpenedAt: string | null; openedAt: string }>(`/api/tasks/${taskId}/touch`, { method: 'POST' });

/** "Apply fixes": the server writes the prompt from the reviewer's issues and tags it a fix request. */
export const applyFixesToTask = (taskId: string, issues: string[], summary?: string) =>
  request<{ task: Task }>(`/api/tasks/${taskId}/reply`, {
    method: 'POST',
    body: JSON.stringify({ kind: 'fix_request', fixIssues: issues, ...(summary ? { fixSummary: summary } : {}) }),
  });
