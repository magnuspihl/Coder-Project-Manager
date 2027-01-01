import { sshExec as coderSshExec, detectProjectDir, isLocalWorkspace, type RemoteExecError } from './claude.js';
import { getValidCoderTokenForUser } from './sessions.js';
import { getWorkspaceStatusByName } from './coder.js';
import {
  addMessage, getTask, getMessages, createTaskCheckpoint,
  markMessagesStaleAfter, setPendingRollbackNote, setCompletionError, type Task, type TaskCheckpoint,
} from './tasks.js';
import { getDb } from '../db/index.js';
import { resolveGhPrTarget, type GhPrTarget } from './github-pr-target.js';
import { execFile } from 'child_process';
import { AsyncLocalStorage } from 'async_hooks';

const CPM_WORKTREE_BASE = process.env.CPM_WORKTREE_BASE || '/home/coder/.cpm/worktrees';

/** Where a task's worktree lives on its workspace. */
function taskWorktreePath(taskId: string): string {
  return `${CPM_WORKTREE_BASE}/task-${taskId}`;
}

/**
 * Base dir (on the remote workspace, alongside CPM_WORKTREE_BASE) for a task's
 * checkpoint snapshot repo — a bare git repo, wholly separate from the
 * worktree's own `.git`, that CPM commits a full snapshot of the worktree's
 * file contents into after every turn. See createCheckpointRepo/snapshotTaskTurn.
 */
const CPM_CHECKPOINTS_BASE = process.env.CPM_CHECKPOINTS_BASE || '/home/coder/.cpm/checkpoints';

/**
 * Per-step timeout budgets for the remote git/gh steps below.
 *
 * Every one of these runs through `coder ssh`, which adds connection overhead on
 * top of the command itself, and against real repositories — the ones that fail
 * in practice have ~100MB of git history, where `git add -A` and a first branch
 * push are not 15-second operations. Each step is therefore generous, because the
 * failure mode of a too-small step budget is bad in both directions: the step is
 * reported as an unexplained failure (execFile kills the child and leaves no
 * error text at all), and for `push` it is a *false* failure — SIGTERM to the
 * local client does not undo a ref update the remote already accepted.
 *
 * Generous per-step budgets do NOT get to add up, though: `handleTaskCompletionGit`
 * is awaited while holding the per-workspace lock (routes/tasks.ts, mcp/index.ts),
 * which blocks processQueue and every other task on that workspace. Summing the
 * worst-case path would hold that lock for the better part of an hour. So the whole
 * flow also runs under one wall-clock deadline (GIT_T_COMPLETION_TOTAL) that clamps
 * every remaining step — see `withCompletionDeadline`.
 */
const GIT_T_READ = 30_000;      // metadata reads: rev-parse, config, status, ls-remote
const GIT_T_INDEX = 120_000;    // index/worktree writes: add -A, commit, checkout
const GIT_T_NETWORK = 180_000;  // anything talking to the remote: fetch, merge, push, gh
const GIT_T_WORKTREE = 180_000; // `git worktree add` = a full checkout

/** Wall-clock ceiling on one whole completion attempt, lock included. */
const GIT_T_COMPLETION_TOTAL = parseInt(
  process.env.CPM_GIT_COMPLETION_BUDGET_MS || '600000', 10,
);

/** How hard to re-check the remote ref after a *killed* push (see the push step). */
const PUSH_LANDED_ATTEMPTS = 4;
const PUSH_LANDED_RETRY_DELAY_MS = 5_000;

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Deadline for the enclosing completion attempt, propagated through awaits by
 * AsyncLocalStorage so that *every* remote call made below — including the ones
 * inside helpers several frames deep (detectGitRemote, completePrGitHub, the
 * Azure poll loop) — is clamped without threading a parameter through all of them.
 */
const completionDeadline = new AsyncLocalStorage<{ endsAt: number }>();

/**
 * All worktrees of a repository share one `.git`, so a completion step can find a
 * ref or config file briefly locked by another task's agent running git at the
 * same moment. Git reports that instead of waiting for it, and has changed nothing
 * that repeating the command would not redo safely — so completion just tries again.
 */
const GIT_LOCK_CONTENTION = /cannot lock ref|could not lock config file|unable to create '[^']*\.lock'/i;
const GIT_LOCK_ATTEMPTS = 5;
const GIT_LOCK_RETRY_DELAY_MS = 1_000;

/** Run `fn` under an overall wall-clock deadline for remote calls. */
function withCompletionDeadline<T>(totalMs: number, fn: () => Promise<T>): Promise<T> {
  return completionDeadline.run({ endsAt: Date.now() + totalMs }, fn);
}

/**
 * Module-wide stand-in for the real `sshExec`: identical, except that inside a
 * `withCompletionDeadline` scope it shortens each step to whatever is left of the
 * overall budget, refuses outright once that budget is spent, and retries steps
 * that lost a race for a git lock. Everything in
 * this file calls remote commands through here (directly, or via sshGh/adoApi),
 * so the deadline cannot be bypassed by adding another step.
 */
async function sshExec(
  workspaceName: string,
  command: string,
  timeout = 15000,
  userId?: string | null,
  maxBuffer?: number,
): Promise<string> {
  const ctx = completionDeadline.getStore();
  if (!ctx) return coderSshExec(workspaceName, command, timeout, userId, maxBuffer);
  for (let attempt = 1; ; attempt++) {
    const left = ctx.endsAt - Date.now();
    if (left <= 0) {
      throw new Error(
        `the git completion flow ran out of its ${Math.round(GIT_T_COMPLETION_TOTAL / 1000)}s overall time budget ` +
        `(the workspace or its git remote is responding too slowly) — retry completion`,
      );
    }
    try {
      return await coderSshExec(workspaceName, command, Math.min(timeout, left), userId, maxBuffer);
    } catch (err) {
      const output = (err as RemoteExecError).output ?? '';
      if (attempt >= GIT_LOCK_ATTEMPTS || (err as RemoteExecError).timedOut || !GIT_LOCK_CONTENTION.test(output)) throw err;
      await delay(GIT_LOCK_RETRY_DELAY_MS);
    }
  }
}

// Alias to the deadline-aware executor above. Task-scoped functions below shadow
// `sshExec` with a local wrapper that injects the task owner's refreshable Coder
// token (so background git ops use the user's OAuth credential, not the frozen,
// build-time CODER_SESSION_TOKEN that lapses with the OIDC session). That local
// wrapper delegates here to avoid referencing the shadowed name.
const coderSsh = sshExec;

/**
 * Coder external-auth provider ID that vends the GitHub token. Deployment
 * specific — override with CPM_GITHUB_EXTERNAL_AUTH_ID.
 */
const GITHUB_EXTERNAL_AUTH_ID = process.env.CPM_GITHUB_EXTERNAL_AUTH_ID || 'magnuspihl';

/** A resolved GitHub token, or the reason it could not be resolved. */
interface GitHubTokenResult {
  token: string | null;
  /** Human-readable reason `token` is null — for surfacing in failure messages. */
  error: string | null;
}

/**
 * Fetch a GitHub token from Coder's external auth provider.
 *
 * `userId` matters: `coder external-auth` is authenticated by CODER_SESSION_TOKEN,
 * and the ambient one is the frozen build-time token that lapses with the OIDC
 * session. Background completion work must use the task owner's refreshable OAuth
 * token, exactly like every `coder ssh` call here does.
 *
 * When this fails the `gh` CLI runs with no GH_TOKEN and — in a workspace where
 * nobody ran `gh auth login` — exits 4, which surfaces as an opaque "PR creation
 * failed … status 4". Hence `error`: callers report *why* there was no token.
 */
async function resolveGitHubToken(userId?: string | null): Promise<GitHubTokenResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (userId) {
    try {
      const coderToken = await getValidCoderTokenForUser(userId);
      if (coderToken) env.CODER_SESSION_TOKEN = coderToken;
    } catch { /* fall back to the ambient token */ }
  }
  return new Promise((resolve) => {
    execFile('coder', ['external-auth', 'access-token', GITHUB_EXTERNAL_AUTH_ID], {
      timeout: 30000,
      env,
    }, (err, stdout, stderr) => {
      const token = stdout?.trim();
      if (token && !err) return resolve({ token, error: null });
      const detail = (stderr || '').trim() || (err as any)?.message || '';
      const reason = (err as any)?.killed
        ? `\`coder external-auth access-token ${GITHUB_EXTERNAL_AUTH_ID}\` timed out`
        : `\`coder external-auth access-token ${GITHUB_EXTERNAL_AUTH_ID}\` failed${detail ? `: ${detail.slice(0, 200)}` : ''}`;
      console.error(`[git] GitHub token unavailable — ${reason}`);
      resolve({ token: null, error: reason });
    });
  });
}

/**
 * Fetch a GitHub token from Coder's external auth provider.
 * Returns the token string or null if unavailable.
 */
export async function fetchGitHubToken(userId?: string | null): Promise<string | null> {
  return (await resolveGitHubToken(userId)).token;
}

/**
 * Strip terminal escape sequences (ANSI/CSI colour, OSC queries, cursor reports)
 * from a captured string. `coder ssh` allocates a PTY, so `gh` thinks it is on a
 * terminal and decorates its output — colourised `--json`, an OSC-11 background
 * query (`ESC ] 11 ; ? ESC \`), a DSR cursor query (`ESC [ 6 n`), spinner frames.
 * Over a PTY stderr is merged into stdout, so that decoration lands in what we
 * capture and breaks `JSON.parse` / corrupts a PR identifier. The non-interactive
 * env below normally suppresses it; this is the belt-and-suspenders guarantee
 * that no stray escape from any `gh`/shell version can ever survive into a parse.
 */
function stripAnsi(s: string): string {
  // ESC is \u001b. Strip OSC sequences (ESC ] … terminated by BEL or ST) first,
  // then CSI/other ESC-introduced sequences (colour, cursor moves, DSR), then any
  // lone ESC. gh output we consume is plain ASCII (JSON, URLs, numbers, status
  // text), so removing control escapes is always safe here.
  return s
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
    .replace(/\u001b[@-_][0-?]*[ -/]*[@-~]?/g, "")
    .replace(/\u001b/g, "");
}

/**
 * Run a gh CLI command in a remote workspace with GH_TOKEN set.
 *
 * The non-interactive vars must be `export`ed (not used as a `VAR=val cmd`
 * prefix): the command typically starts with `cd <dir> && gh …`, so a bare
 * prefix would attach the vars to `cd` and leave `gh` running with the PTY's
 * `TERM=xterm-256color` — which is exactly how polluted output kept reaching
 * `gh pr view`/`gh pr merge`. Exporting applies them to the whole shell, and
 * `stripAnsi` scrubs anything that still slips through.
 */
const GH_NONINTERACTIVE_ENV = 'TERM=dumb NO_COLOR=1 CLICOLOR=0 GH_PROMPT_DISABLED=1 GH_PAGER=cat';
async function sshGh(
  workspaceName: string,
  command: string,
  timeout = GIT_T_NETWORK,
  userId?: string | null,
  /**
   * Pre-resolved GitHub token. Pass `undefined` to resolve one per call; pass an
   * explicit `string | null` to reuse a token already resolved for this flow, so
   * a multi-step gh sequence doesn't re-shell out to `coder external-auth` for
   * every command (and can't have some steps authenticated and others not).
   */
  token?: string | null,
): Promise<string> {
  const resolved = token === undefined ? await fetchGitHubToken(userId) : token;
  const assignments = resolved
    ? `GH_TOKEN=${shellEscape(resolved)} ${GH_NONINTERACTIVE_ENV}`
    : GH_NONINTERACTIVE_ENV;
  const out = await sshExec(workspaceName, `export ${assignments} && ${command}`, timeout, userId);
  return stripAnsi(out);
}

// Alias so task-scoped functions can shadow `sshGh` with a token-injecting
// wrapper that still delegates to the real implementation here.
const coderSshGh = sshGh;

interface AdoResponse {
  /** HTTP status code, or 0 if the request couldn't be made. */
  status: number;
  /** Response body (trimmed). */
  body: string;
  /** True when `curl` is not installed in the workspace. */
  curlMissing?: boolean;
}

/**
 * Call the Azure DevOps REST API from inside a workspace using `curl`.
 *
 * Authenticates with HTTP Basic using the workspace's `ADO_PAT` (the same token
 * that pre-authenticates git over HTTPS) — so no extra CLI or extension needs to
 * be installed. The PAT never leaves the workspace: the auth header is built on
 * the remote side from `$ADO_PAT`.
 *
 * A JSON `body` is sent by base64-encoding it here and decoding it to a temp file
 * on the remote, which sidesteps all shell-quoting issues with arbitrary titles
 * and descriptions. `curl -sS` returns exit 0 for HTTP 4xx/5xx (so we can read
 * the error body); the HTTP status is appended via `-w` and parsed back out.
 */
async function adoApi(ws: string, method: string, url: string, body?: unknown, userId?: string | null): Promise<AdoResponse> {
  const authCmd = `AUTH="Authorization: Basic $(printf ':%s' "$ADO_PAT" | base64 | tr -d '\\n')"`;
  const common = `-sS -H "$AUTH" -H "Accept: application/json"`;
  let cmd: string;
  if (body !== undefined) {
    const b64 = Buffer.from(JSON.stringify(body)).toString('base64');
    cmd =
      `${authCmd} && TMP=$(mktemp) && printf %s ${shellEscape(b64)} | base64 -d > "$TMP" && ` +
      `curl ${common} -H "Content-Type: application/json" -X ${method} --data @"$TMP" ${shellEscape(url)} -w '\\nHTTP_STATUS:%{http_code}'; ` +
      `rm -f "$TMP"`;
  } else {
    cmd = `${authCmd} && curl ${common} -X ${method} ${shellEscape(url)} -w '\\nHTTP_STATUS:%{http_code}'`;
  }

  let out: string;
  try {
    out = await sshExec(ws, cmd, GIT_T_NETWORK, userId);
  } catch (e: any) {
    const msg = String(e?.message || e);
    if (/curl: (command )?not found|not recognized|No such file/i.test(msg)) {
      return { status: 0, body: '', curlMissing: true };
    }
    throw e;
  }

  const marker = 'HTTP_STATUS:';
  const idx = out.lastIndexOf(marker);
  if (idx === -1) return { status: 0, body: out.trim() };
  const status = parseInt(out.slice(idx + marker.length).trim(), 10) || 0;
  return { status, body: out.slice(0, idx).trim() };
}

// Alias so the Azure PR flow can shadow `adoApi` with a token-injecting wrapper.
const coderAdoApi = adoApi;

/**
 * True when an Azure DevOps response indicates an auth failure — typically an
 * expired/invalid PAT (ADO answers with 401/403, or 203 + a sign-in page).
 */
function isAdoAuthError(res: AdoResponse): boolean {
  return res.status === 401 || res.status === 403 || res.status === 203;
}

/**
 * Resolve project_dir for a task — use stored value or auto-detect.
 */
async function resolveProjectDir(task: Task): Promise<string | null> {
  if (task.project_dir) return task.project_dir;
  return detectProjectDir(task.workspace_name, task.user_id);
}

/**
 * Get the default branch name (main or master) as tracked on `remote`.
 * Defaults to `origin`; fork-PR-mode completion passes `upstream` so the
 * branch name (and everything based on it) reflects the real target repo
 * rather than a possibly differently-named fork default.
 */
async function getDefaultBranch(workspaceName: string, projectDir: string, userId?: string | null, remote = 'origin'): Promise<string> {
  try {
    await sshExec(workspaceName, `cd ${shellEscape(projectDir)} && git rev-parse --verify ${remote}/main`, GIT_T_READ, userId);
    return 'main';
  } catch {
    return 'master';
  }
}

/**
 * Does `projectDir` have a git remote named `name` configured?
 */
async function hasRemote(workspaceName: string, projectDir: string, name: string, userId?: string | null): Promise<boolean> {
  try {
    await sshExec(workspaceName, `cd ${shellEscape(projectDir)} && git remote get-url ${shellEscape(name)}`, GIT_T_READ, userId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Get the local default branch name (main or master). Used when remote git is
 * disabled and origin refs may be stale or absent — the user manages git locally.
 */
async function getLocalDefaultBranch(workspaceName: string, projectDir: string, userId?: string | null): Promise<string> {
  try {
    await sshExec(workspaceName, `cd ${shellEscape(projectDir)} && git rev-parse --verify main`, GIT_T_READ, userId);
    return 'main';
  } catch {
    return 'master';
  }
}

/**
 * Generate a branch name from a task's title and ID.
 */
function generateBranchName(task: Task): string {
  const slug = (task.title || 'task')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  const shortId = task.id.slice(0, 8);
  return `task/${slug}-${shortId}`;
}

/**
 * Store the git branch name on a task in the database.
 */
function storeTaskBranch(taskId: string, branch: string): void {
  getDb().prepare('UPDATE tasks SET git_branch = ? WHERE id = ?').run(branch, taskId);
}

export type GitProvider = 'github' | 'azure' | 'unknown';

export interface GitRemoteInfo {
  provider: GitProvider;
  /** Browsable web URL for the repository (null for unknown providers). */
  webUrl: string | null;
  /** Azure DevOps coordinates, present only when provider === 'azure'. */
  azure?: { orgUrl: string; project: string; repo: string };
}

/**
 * Parse an Azure DevOps remote URL into {orgUrl, project, repo}.
 * Handles the modern dev.azure.com form (with or without the `{org}@` userinfo),
 * the SSH form (git@ssh.dev.azure.com:v3/...), and the legacy
 * `{org}.visualstudio.com` form (with or without a `DefaultCollection` segment).
 * Returns null if the URL is not an Azure DevOps remote.
 */
export function parseAzureRemote(remoteUrl: string): { orgUrl: string; project: string; repo: string } | null {
  const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

  // https://dev.azure.com/{org}/{project}/_git/{repo}   (optional `{org}@` userinfo)
  let m = remoteUrl.match(/https?:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/(.+?)(?:\.git)?\/?$/i);
  if (m) {
    return { orgUrl: `https://dev.azure.com/${m[1]}`, project: dec(m[2]), repo: dec(m[3]) };
  }

  // git@ssh.dev.azure.com:v3/{org}/{project}/{repo}
  m = remoteUrl.match(/git@ssh\.dev\.azure\.com:v3\/([^/]+)\/([^/]+)\/(.+?)(?:\.git)?\/?$/i);
  if (m) {
    return { orgUrl: `https://dev.azure.com/${m[1]}`, project: dec(m[2]), repo: dec(m[3]) };
  }

  // https://{org}.visualstudio.com/[DefaultCollection/]{project}/_git/{repo}
  m = remoteUrl.match(/https?:\/\/(?:[^@/]+@)?([^.]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/(.+?)(?:\.git)?\/?$/i);
  if (m) {
    return { orgUrl: `https://dev.azure.com/${m[1]}`, project: dec(m[2]), repo: dec(m[3]) };
  }

  return null;
}

/**
 * Detect the git hosting provider and a browsable web URL from a workspace's
 * git remote. Supports GitHub and Azure DevOps; returns provider 'unknown' with
 * a null webUrl for anything else, and null if detection fails entirely.
 *
 * `remote` defaults to `origin`. The issue browser passes `upstream` first for
 * fork-PR-mode workspaces, where `origin` is the user's fork and the issues
 * being worked from live on the real repo.
 */
export async function detectGitRemote(workspaceName: string, projectDir: string, userId?: string | null, remote = 'origin'): Promise<GitRemoteInfo | null> {
  try {
    // Remote names reach git unquoted inside the config key, so only accept a
    // plain identifier — never interpolate caller-supplied text into the shell.
    if (!/^[A-Za-z0-9._-]+$/.test(remote)) return null;
    const remoteUrl = await sshExec(workspaceName, `cd ${shellEscape(projectDir)} && git config --get remote.${remote}.url`, GIT_T_READ, userId);
    if (!remoteUrl) return null;
    const url = remoteUrl.trim();

    // GitHub (ssh + https)
    const sshMatch = url.match(/git@github\.com:(.+?)(?:\.git)?$/);
    if (sshMatch) return { provider: 'github', webUrl: `https://github.com/${sshMatch[1]}` };
    const httpsMatch = url.match(/https:\/\/github\.com\/(.+?)(?:\.git)?$/);
    if (httpsMatch) return { provider: 'github', webUrl: `https://github.com/${httpsMatch[1]}` };

    // Azure DevOps
    const azure = parseAzureRemote(url);
    if (azure) {
      const webUrl = `${azure.orgUrl}/${encodeURIComponent(azure.project)}/_git/${encodeURIComponent(azure.repo)}`;
      return { provider: 'azure', webUrl, azure };
    }

    return { provider: 'unknown', webUrl: null };
  } catch {
    return null;
  }
}

/**
 * Read the commit a branch points at on `origin`, or null if the branch does not
 * exist there (or the query itself failed). Used to tell a push that genuinely
 * failed from one whose client was killed after the remote accepted the ref.
 *
 * The output is parsed line by line and matched against the ref we asked for,
 * never by taking the first whitespace-delimited token: `coder ssh` runs this
 * under a PTY, so ssh/git diagnostics (host-key notices, credential-helper
 * chatter, progress) merge into stdout ahead of the answer. Grabbing the first
 * token would then miss the SHA and report a landed push as a failure.
 */
async function remoteBranchTip(
  workspaceName: string, projectDir: string, branchName: string, userId?: string | null,
): Promise<string | null> {
  try {
    const out = await sshExec(
      workspaceName,
      `cd ${shellEscape(projectDir)} && git ls-remote origin ${shellEscape(`refs/heads/${branchName}`)}`,
      GIT_T_NETWORK,
      userId,
    );
    const wanted = `refs/heads/${branchName}`;
    for (const line of stripAnsi(out).split(/\r?\n/)) {
      const m = /^([0-9a-f]{40})\s+(\S+)\s*$/i.exec(line.trim());
      if (m && m[2] === wanted) return m[1].toLowerCase();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Store the repo web URL and provider on a task in the database.
 */
function storeTaskRepo(taskId: string, url: string | null, provider: GitProvider): void {
  getDb().prepare('UPDATE tasks SET github_repo_url = ?, git_provider = ? WHERE id = ?').run(url, provider, taskId);
}

/**
 * Check if a workspace has a git repository at the given path.
 */
async function hasGitRepo(workspaceName: string, projectDir: string, userId?: string | null): Promise<boolean> {
  try {
    await sshExec(workspaceName, `cd ${shellEscape(projectDir)} && git rev-parse --is-inside-work-tree`, GIT_T_READ, userId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if the repository has at least one commit.
 */
async function hasCommits(workspaceName: string, projectDir: string, userId?: string | null): Promise<boolean> {
  try {
    await sshExec(workspaceName, `cd ${shellEscape(projectDir)} && git rev-parse --verify HEAD`, GIT_T_READ, userId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if git remote operations are allowed for a workspace.
 */
export function isRemoteAllowed(workspaceId: string): boolean {
  const row = getDb().prepare('SELECT git_push_enabled FROM workspace_settings WHERE workspace_id = ?')
    .get(workspaceId) as { git_push_enabled: number } | undefined;
  return row?.git_push_enabled !== 0;
}

/**
 * Is this workspace set up to contribute to a repo the user doesn't own?
 * `origin` is expected to be the user's fork; completion pushes there and
 * opens a draft PR against `upstream` instead of merging.
 */
export function isForkPrMode(workspaceId: string): boolean {
  const row = getDb().prepare('SELECT fork_pr_mode FROM workspace_settings WHERE workspace_id = ?')
    .get(workspaceId) as { fork_pr_mode: number } | undefined;
  return row?.fork_pr_mode === 1;
}

/**
 * The remote to read the "real" default branch from. In fork-PR mode this is
 * `upstream` when configured (so worktrees branch from, and completion merges
 * against, the actual target repo rather than a possibly-stale fork `main`) —
 * otherwise `origin`, same as every non-fork task.
 */
async function resolveBaseRemote(ws: string, dir: string, forkPrMode: boolean, userId?: string | null): Promise<string> {
  if (forkPrMode && await hasRemote(ws, dir, 'upstream', userId)) return 'upstream';
  return 'origin';
}

// ─── Task Launch: create worktree ────────────────────────────────────────────

/**
 * Called when a task is about to be launched from its original prompt.
 * Creates a git worktree on a new branch for the task — unless it already has
 * one from an earlier attempt, which is used as it is.
 * Mutates task.worktree_path and task.git_branch on success.
 */
export async function handleTaskLaunchGit(task: Task): Promise<void> {
  if (task.worktree_path) {
    // Only a confirmed 'no' leads to creating one: if the workspace could not be
    // asked, the recorded worktree is still the right place to run.
    const exists = await coderSsh(task.workspace_name,
      `test -e ${shellEscape(`${task.worktree_path}/.git`)} && echo yes || echo no`, GIT_T_READ, task.user_id).catch(() => 'unknown');
    if (exists.trim() !== 'no') return;
  }

  const dir = task.project_dir;
  if (!dir) return;

  const ws = task.workspace_name;
  const userId = task.user_id;
  // Inject the task owner's refreshable token into every SSH call below.
  const sshExec = (w: string, cmd: string, timeout?: number) => coderSsh(w, cmd, timeout, userId);

  try {
    if (!await hasGitRepo(ws, dir, userId)) return;

    // Store repo URL + provider for UI linking and provider-aware completion
    const remote = await detectGitRemote(ws, dir, userId);
    if (remote) {
      storeTaskRepo(task.id, remote.webUrl, remote.provider);
      task.github_repo_url = remote.webUrl;
      task.git_provider = remote.provider;
    }

    if (!await hasCommits(ws, dir, userId)) return;

    // A worktree is always created — including when remote git is disabled — so
    // that concurrent tasks on the same workspace stay isolated from each other
    // and from the main checkout. The only difference for remote-disabled
    // workspaces is the branch base and that completion never pushes/merges.
    const remoteAllowed = isRemoteAllowed(task.workspace_id);
    const forkPrMode = remoteAllowed && isForkPrMode(task.workspace_id);
    const branchName = generateBranchName(task);
    const worktreePath = taskWorktreePath(task.id);

    if (remoteAllowed) {
      // Branch from the canonical tip of the real target repo so the worktree
      // starts clean regardless of local state in the main checkout or other
      // worktrees. In fork-PR mode that's `upstream` (when configured) rather
      // than the fork's possibly-stale `origin` default — see resolveBaseRemote.
      const baseRemote = await resolveBaseRemote(ws, dir, forkPrMode, userId);
      const defaultBranch = await getDefaultBranch(ws, dir, userId, baseRemote);
      await sshExec(ws,
        `mkdir -p ${shellEscape(CPM_WORKTREE_BASE)} && cd ${shellEscape(dir)} && ` +
        `git fetch ${baseRemote} ${defaultBranch} 2>/dev/null || true && ` +
        `git worktree add ${shellEscape(worktreePath)} -b ${shellEscape(branchName)} ${baseRemote}/${defaultBranch}`,
        GIT_T_WORKTREE,
      );
    } else {
      // Remote disabled: the user manages git locally and origin may be stale or
      // absent, so branch from the LOCAL default branch tip instead of origin.
      const defaultBranch = await getLocalDefaultBranch(ws, dir, userId);
      await sshExec(ws,
        `mkdir -p ${shellEscape(CPM_WORKTREE_BASE)} && cd ${shellEscape(dir)} && ` +
        `git worktree add ${shellEscape(worktreePath)} -b ${shellEscape(branchName)} ${shellEscape(defaultBranch)}`,
        GIT_T_WORKTREE,
      );
    }

    storeTaskBranch(task.id, branchName);
    getDb().prepare('UPDATE tasks SET worktree_path = ? WHERE id = ?').run(worktreePath, task.id);
    task.worktree_path = worktreePath;
    task.git_branch = branchName;

    console.log(`[git] Created worktree ${worktreePath} on branch ${branchName}`);
  } catch (err: any) {
    console.error(`[git] Worktree creation failed for task ${task.id}:`, err.message);
    addMessage(task.id, 'system', `Warning: could not create git worktree: ${err.message}. Task will run in the main workspace directory.`);
    return;
  }

  // Best-effort: the checkpoint repo backs "Roll back to here" but is not
  // required for the task to run, so a failure here must not be reported as a
  // worktree-creation failure (the worktree itself succeeded above).
  try {
    await createCheckpointRepo(task);
  } catch (err: any) {
    console.error(`[git] Checkpoint repo creation failed for task ${task.id}:`, err.message);
  }
}

// ─── Task Resume: no-op — worktree already exists ────────────────────────────

/**
 * Called before a task is resumed (feedback reply).
 * The worktree already exists — nothing to do.
 */
export async function handleTaskResumeGit(_task: Task): Promise<void> {
  // no-op: worktree persists between turns
}

// ─── Task Checkpoints ("Roll back to here") ──────────────────────────────────
//
// After every agent turn CPM commits a full snapshot of the worktree's file
// contents into a SEPARATE bare git repo (its own index/HEAD, never the
// worktree's own `.git`), keyed by task id. A rollback materializes an older
// snapshot's tree into the worktree with that snapshot repo's own `reset
// --hard`, then commits the result forward onto the task's REAL branch via the
// worktree's own git — so a rollback is itself just another ordinary commit,
// never a rewrite of the branch's history. Modeled on the same trick Forge
// uses for its own per-turn checkpoints.

function checkpointDirFor(taskId: string): string {
  return `${CPM_CHECKPOINTS_BASE}/task-${taskId}.git`;
}

/** Create the (empty) snapshot repo for a task. Called once, when its worktree is created. */
async function createCheckpointRepo(task: Task): Promise<void> {
  if (!task.worktree_path) return;
  const cp = checkpointDirFor(task.id);
  await coderSsh(
    task.workspace_name,
    `mkdir -p ${shellEscape(CPM_CHECKPOINTS_BASE)} && git init -q --bare ${shellEscape(cp)}`,
    GIT_T_INDEX,
    task.user_id,
  );
}

/** Delete a task's snapshot repo. Called once its worktree has been removed. */
async function removeCheckpointRepo(task: Task): Promise<void> {
  const cp = checkpointDirFor(task.id);
  await coderSsh(task.workspace_name, `rm -rf ${shellEscape(cp)}`, GIT_T_INDEX, task.user_id).catch(() => {});
}

/**
 * Take a snapshot of the current worktree into the task's checkpoint repo and
 * commit it (only if the tree actually changed — except the very first
 * snapshot ever taken for a task, which is committed `--allow-empty` so later
 * restores always have a base to diff/reset against).
 *
 * `git add --all` aborts outright on the first unreadable path (root-owned
 * files a containerized process wrote into the worktree are the common case),
 * which would otherwise break every future checkpoint on this task once it
 * happens once. So each call re-scans for unreadable files and excludes them
 * via the checkpoint repo's `info/exclude` (rewritten every time — this file
 * lives in the SNAPSHOT repo's git-dir, not the worktree, so it never pollutes
 * the project's own git config). `.git` is permanently excluded there too:
 * in a worktree it's a FILE pointing back into the main repo's metadata, and it
 * must never be tracked by the snapshot (see rollbackTaskToCheckpoint for why
 * that matters on restore). Everything the project's own .gitignore excludes
 * (node_modules, build output, …) is already skipped for free — gitignore
 * lookup walks the worktree's own files regardless of which --git-dir is in use.
 *
 * Returns the resulting commit hash. Callers must only invoke this when
 * `task.worktree_path` is set.
 */
async function snapshotWorktree(task: Task, label: string): Promise<string> {
  const wt = task.worktree_path!;
  const cp = checkpointDirFor(task.id);
  const script = [
    'set -e',
    `CP=${shellEscape(cp)}`,
    `WT=${shellEscape(wt)}`,
    'mkdir -p "$CP/info"',
    '( echo ".git"; find "$WT" -mindepth 1 -type f ! -readable 2>/dev/null ) | sed "s#^$WT/##" > "$CP/info/exclude"',
    'git --git-dir="$CP" --work-tree="$WT" add --all',
    'if git --git-dir="$CP" rev-parse HEAD >/dev/null 2>&1; then',
    '  if git --git-dir="$CP" --work-tree="$WT" diff --cached --quiet; then',
    '    echo "NOCHANGE:$(git --git-dir=\"$CP\" rev-parse HEAD)"',
    '  else',
    `    git --git-dir="$CP" --work-tree="$WT" -c user.email=cpm@localhost -c user.name=CPM commit -q -m ${shellEscape(label)}`,
    '    echo "COMMIT:$(git --git-dir=\"$CP\" rev-parse HEAD)"',
    '  fi',
    'else',
    `  git --git-dir="$CP" --work-tree="$WT" -c user.email=cpm@localhost -c user.name=CPM commit -q --allow-empty -m ${shellEscape(label)}`,
    '  echo "COMMIT:$(git --git-dir=\"$CP\" rev-parse HEAD)"',
    'fi',
  ].join('\n');

  const out = await coderSsh(task.workspace_name, script, GIT_T_INDEX, task.user_id);
  const lastLine = out.trim().split(/\r?\n/).pop() || '';
  const m = /^(?:COMMIT|NOCHANGE):([0-9a-f]{7,40})$/.exec(lastLine.trim());
  if (!m) throw new Error(`unexpected checkpoint output: ${truncate(out, 300)}`);
  return m[1];
}

/**
 * Record a checkpoint for the turn that just ended. Called (fire-and-forget)
 * every time a task settles into `awaiting_feedback`. Best-effort by design —
 * a failure here must never block the task's own turn from completing, so
 * every caller wraps this in its own `.catch()`.
 */
export async function recordTurnCheckpoint(task: Task): Promise<void> {
  if (!task.worktree_path) return;
  const commitHash = await snapshotWorktree(task, `Checkpoint after turn (task ${task.id})`);

  // Anchor to the last message from THIS task's own agent — the turn may have
  // appended trailing system messages (e.g. an auto-review escalation notice)
  // after it, and an advisory participant (a different workspace entirely,
  // invited into the conversation) may have posted its own assistant-role
  // message around the same time. Neither should own this checkpoint.
  const lastAssistant = [...getMessages(task.id)].reverse().find(m => m.role === 'assistant' && !m.participant_id);
  createTaskCheckpoint(task.id, lastAssistant?.id ?? null, commitHash);
}

/**
 * Roll back a task's worktree to an earlier checkpoint.
 *
 * 1. Materialize the snapshot: `reset --hard <commit>` against the CHECKPOINT
 *    repo's own git-dir/work-tree pair. Since the snapshot repo never tracked
 *    `.git` (permanently excluded, see snapshotWorktree) or anything the
 *    project's own .gitignore excludes, this only ever touches files the
 *    snapshot actually tracks — it cannot detach the worktree by clobbering
 *    `.git`, and it leaves node_modules/build output alone. Because every
 *    snapshot re-`add`s the ENTIRE worktree, this also deletes files created
 *    after the checkpoint and restores files deleted since — a real,
 *    full-fidelity restore, not just a partial `checkout -- <paths>`.
 * 2. Land the result as a NEW commit on the task's own real branch, via the
 *    worktree's OWN git (never the snapshot repo) — a rollback is just another
 *    forward commit, never a rewrite of branch history, so it can itself be
 *    rolled back later and composes cleanly with the eventual `--merge` into
 *    the default branch.
 *
 * Returns a human-readable summary for the caller to post as a system message.
 */
export async function rollbackTaskToCheckpoint(task: Task, checkpoint: TaskCheckpoint): Promise<string> {
  if (!task.worktree_path) throw new Error('This task has no worktree to roll back.');
  const wt = task.worktree_path;
  const cp = checkpointDirFor(task.id);
  const hash = checkpoint.commit_hash;
  const commitMsg = `Roll back to state after turn ${checkpoint.turn_number}`;

  const script = [
    'set -e',
    `CP=${shellEscape(cp)}`,
    `WT=${shellEscape(wt)}`,
    `git --git-dir="$CP" cat-file -e ${shellEscape(hash)}^{commit}`,
    `git --git-dir="$CP" --work-tree="$WT" reset -q --hard ${shellEscape(hash)}`,
    'cd "$WT"',
    'git add -A',
    'if git diff --cached --quiet; then',
    `  git -c user.email=cpm@localhost -c user.name=CPM commit -q --allow-empty -m ${shellEscape(commitMsg)}`,
    'else',
    `  git -c user.email=cpm@localhost -c user.name=CPM commit -q -m ${shellEscape(commitMsg)}`,
    'fi',
    'git rev-parse HEAD',
  ].join('\n');

  const out = await coderSsh(task.workspace_name, script, GIT_T_INDEX, task.user_id);
  const newTip = out.trim().split(/\r?\n/).pop()?.trim() || '';

  // Anchor staleness to the checkpoint's own message, if we have one — messages
  // strictly after it no longer reflect the worktree's (now-restored) state.
  // Fall back to the checkpoint's own created_at for legacy rows with no
  // anchor message.
  const db = getDb();
  let anchorCreatedAt = checkpoint.created_at;
  if (checkpoint.message_id) {
    const row = db.prepare('SELECT created_at FROM messages WHERE id = ?').get(checkpoint.message_id) as { created_at: string } | undefined;
    if (row) anchorCreatedAt = row.created_at;
  }
  const now = new Date().toISOString();
  const staleCount = markMessagesStaleAfter(task.id, anchorCreatedAt, now);

  setPendingRollbackNote(task.id,
    `[SYSTEM: The user rolled the worktree back to the state right after your turn ${checkpoint.turn_number} reply. ` +
    `Everything you and the reviewer did in later turns has been undone on disk (though it still shows in the conversation history below, for the record) — ` +
    `re-inspect the current file state before continuing rather than assuming it matches what you last wrote.]`
  );

  return `Rolled back to the state after turn ${checkpoint.turn_number} (new commit \`${newTip.slice(0, 8) || hash.slice(0, 8)}\`). ` +
    `${staleCount} later message${staleCount === 1 ? ' is' : 's are'} now marked stale.`;
}

// ─── Worktree removal ────────────────────────────────────────────────────────

/**
 * Remove a task's worktree directory and branch.
 *
 * Returns true if the worktree is confirmed gone (or there was none), false if
 * removal genuinely failed (e.g. a process still holds the directory open). On
 * failure the worktree is kept for inspection, `worktree_path` is left set so the
 * removal can be retried, and a warning is surfaced to the task.
 *
 * IMPORTANT: this no longer masks `git worktree remove` failures with `|| true`,
 * so a preview server holding the worktree open is detected rather than silently
 * leaking the directory. Callers should shut down preview servers
 * (`cleanupPortRange`) BEFORE calling this.
 */
export async function removeTaskWorktree(task: Task): Promise<boolean> {
  if (!task.worktree_path) return true;
  const ws = task.workspace_name;
  const userId = task.user_id;
  const sshExec = (w: string, cmd: string, timeout?: number) => coderSsh(w, cmd, timeout, userId);
  const dir = task.project_dir;
  const wt = task.worktree_path;
  const gitRoot = dir ? `cd ${shellEscape(dir)} && ` : '';

  // Try to remove; on failure prune stale metadata and retry once.
  let removed = false;
  try {
    await sshExec(ws, `${gitRoot}git worktree remove ${shellEscape(wt)} --force`, GIT_T_INDEX);
    removed = true;
  } catch {
    try {
      await sshExec(ws, `${gitRoot}git worktree prune`, GIT_T_READ).catch(() => {});
      // If the directory is already gone, pruning the metadata alone resolves it.
      // Distinguish "confirmed gone" from "couldn't check" (workspace stopped,
      // SSH failure): only a confirmed 'no' counts as removed. Treating an
      // unreachable workspace as removed would NULL worktree_path below and leak
      // the directory forever once the workspace comes back.
      const check = (await sshExec(ws, `test -d ${shellEscape(wt)} && echo yes || echo no`, GIT_T_READ).catch(() => 'unknown')).trim();
      if (check === 'yes') {
        // A directory git no longer lists as a worktree (no `.git` file — e.g.
        // untracked build output that outlived an earlier removal) can never be
        // removed by `git worktree remove`; delete it outright, but only at the
        // exact path CPM created for this task, so nothing else is ever rm'd.
        const listed = await sshExec(ws, `${gitRoot}git worktree list --porcelain`, GIT_T_READ);
        const registered = listed.split(/\r?\n/).some(l => l.trim() === `worktree ${wt}`);
        if (!registered && wt === taskWorktreePath(task.id)) {
          await sshExec(ws, `rm -rf ${shellEscape(wt)}`, GIT_T_INDEX);
        } else {
          await sshExec(ws, `${gitRoot}git worktree remove ${shellEscape(wt)} --force`, GIT_T_INDEX);
        }
        removed = true;
      } else if (check === 'no') {
        removed = true;
      }
    } catch {
      removed = false;
    }
  }

  if (!removed) {
    addMessage(task.id, 'system',
      `Warning: could not remove git worktree \`${wt}\` — a process may still be using it. ` +
      `If it persists, remove it manually with \`git worktree remove ${wt} --force\`.`
    );
    console.error(`[git] Failed to remove worktree for task ${task.id}`);
    return false;
  }

  // Delete the local branch (best-effort). This is the sole place the task branch
  // is removed: the merge step intentionally keeps it (the worktree owns it), and
  // by now the worktree is gone, so `git branch -D` no longer hits "used by worktree".
  if (task.git_branch && dir) {
    await sshExec(ws,
      `cd ${shellEscape(dir)} && git branch -D ${shellEscape(task.git_branch)} 2>/dev/null || true`,
      GIT_T_READ,
    ).catch(() => {});
  }
  getDb().prepare('UPDATE tasks SET worktree_path = NULL WHERE id = ?').run(task.id);
  task.worktree_path = null;
  console.log(`[git] Removed worktree for task ${task.id}`);

  // Best-effort: tied to the worktree's own lifecycle, never blocks removal.
  await removeCheckpointRepo(task).catch(() => {});

  return true;
}

/**
 * Sweep: remove worktrees left behind by **deleted** tasks. Worktrees live
 * for the entire task lifecycle (so any non-deleted task can be resumed) and are
 * removed only on deletion — so the only task that should never still own a worktree
 * is a deleted one. This catches deletions whose removal failed at the time (e.g. a
 * preview server was still holding the directory) — and, now that delete-time
 * cleanup runs in the background after the HTTP response, deletions whose cleanup
 * was cut short by a server restart.
 *
 * Runs at startup and then periodically (see startWorktreeReconciler). Retries per
 * task are capped per process lifetime: removeTaskWorktree posts a warning message
 * to the task on every failure, so unbounded retries against a permanently stuck
 * worktree would spam messages. Capped-out tasks are retried again after the next
 * server restart. Workspaces that aren't running are skipped without SSHing in.
 *
 * Worktree-dir only — does NOT kill ports, since a deleted task's old port range may
 * already have been reallocated to a now-active task.
 */
const MAX_RECONCILE_ATTEMPTS = 3;
const reconcileAttempts = new Map<string, number>();

/**
 * Is the workspace running, checked over Coder's REST API (which, unlike
 * `coder ssh`, never starts it)? The workspace CPM itself runs in always is.
 * Any doubt — no token, failed lookup, deleted workspace — answers false.
 */
export async function isWorkspaceRunning(workspaceName: string, userId: string | null): Promise<boolean> {
  if (isLocalWorkspace(workspaceName)) return true;
  let token: string | null = null;
  if (userId) token = await getValidCoderTokenForUser(userId).catch(() => null);
  token = token || process.env.CODER_SESSION_TOKEN || null;
  if (!token) return false;
  try {
    return await getWorkspaceStatusByName(token, workspaceName) === 'running';
  } catch (err) {
    console.warn(`[git] Worktree reconcile: status check failed for ${workspaceName}: ${(err as Error).message?.slice(0, 150)}`);
    return false;
  }
}

export async function reconcileLeakedWorktrees(): Promise<void> {
  const rows = (getDb().prepare(
    `SELECT * FROM tasks WHERE worktree_path IS NOT NULL AND deleted_at IS NOT NULL`
  ).all() as Task[]).filter(t => (reconcileAttempts.get(t.id) ?? 0) < MAX_RECONCILE_ATTEMPTS);
  if (rows.length === 0) return;
  console.log(`[git] Reconciling ${rows.length} worktree(s) left behind by deleted tasks`);
  const running = new Map<string, boolean>();
  for (const task of rows) {
    // `coder ssh` auto-starts a stopped workspace, so cleanup must never be the
    // reason a workspace comes up. Skipping a stopped one isn't a failed attempt:
    // its leftovers are cleaned on a later sweep once something else starts it.
    // Keyed per user too: the lookup is by name within the token owner's workspaces.
    const key = `${task.user_id}\0${task.workspace_name}`;
    if (!running.has(key)) running.set(key, await isWorkspaceRunning(task.workspace_name, task.user_id));
    if (!running.get(key)) continue;
    let ok = false;
    try {
      ok = await removeTaskWorktree(task);
    } catch (err: any) {
      console.error(`[git] Worktree reconcile failed for task ${task.id}:`, err?.message);
    }
    if (ok) {
      reconcileAttempts.delete(task.id);
    } else {
      reconcileAttempts.set(task.id, (reconcileAttempts.get(task.id) ?? 0) + 1);
    }
  }
}

const RECONCILE_INTERVAL_MS = parseInt(process.env.CPM_WORKTREE_RECONCILE_INTERVAL_MS || '600000', 10);
let reconcileTimer: NodeJS.Timeout | null = null;
let reconciling = false;

/** Start the worktree reconciler: one immediate startup pass, then periodic. Idempotent. */
export function startWorktreeReconciler(): void {
  if (reconcileTimer) return;
  const run = () => {
    if (reconciling) return; // never overlap sweeps
    reconciling = true;
    reconcileLeakedWorktrees()
      .catch((err) => console.error(`[git] Worktree reconcile sweep failed: ${(err as Error).message?.slice(0, 200)}`))
      .finally(() => { reconciling = false; });
  };
  run();
  reconcileTimer = setInterval(run, RECONCILE_INTERVAL_MS);
  reconcileTimer.unref?.();
  console.log(`[git] worktree reconciler started (every ${Math.round(RECONCILE_INTERVAL_MS / 1000)}s)`);
}

// ─── Task Completion ─────────────────────────────────────────────────────────

/**
 * Is HEAD already contained in origin/<defaultBranch>?
 *
 * This is the only provider-agnostic "there is genuinely nothing left to ship"
 * signal completion has, and it is what makes agent-made commits safe: a clean
 * working tree means either the work already landed (true here → complete) or
 * the agent committed locally and it still needs a push + PR (false → carry on).
 * Any failure — no network, no such remote branch — answers false, i.e. assume
 * there is still work to ship rather than completing a task silently.
 */
async function isLandedOnDefault(
  ws: string,
  dir: string,
  defaultBranch: string,
  userId: string | null,
  remote = 'origin',
): Promise<boolean> {
  try {
    await coderSsh(ws,
      `cd ${shellEscape(dir)} && git fetch ${remote} ${shellEscape(defaultBranch)} && ` +
      `git merge-base --is-ancestor HEAD ${remote}/${shellEscape(defaultBranch)}`,
      GIT_T_NETWORK,
      userId,
    );
    return true;
  } catch {
    return false;
  }
}

/** Tell the user why completion did not go through: in the conversation, and on the task for the list and the API. */
function reportBlocked(taskId: string, reason: string): void {
  addMessage(taskId, 'system', reason);
  setCompletionError(taskId, reason);
}

/** "`a.ts`, `b.ts` and 3 more files" */
function listFiles(files: string[]): string {
  const shown = files.slice(0, 20).map(f => `\`${f}\``).join(', ');
  const more = files.length - 20;
  return more > 0 ? `${shown} and ${more} more file${more === 1 ? '' : 's'}` : shown;
}

/** Run a multi-line script under `sh`, whatever the workspace user's login shell is. */
function shScript(dir: string, lines: string[]): string {
  return `cd ${shellEscape(dir)} && sh -c ${shellEscape(lines.join('\n'))}`;
}

/** The lines of `output` that start with `tag `, without it. Under a PTY anything else may be mixed in. */
function taggedLines(output: string, tag: string): string[] {
  return output.split(/\r?\n/).filter(l => l.startsWith(`${tag} `)).map(l => l.slice(tag.length + 1));
}

async function isMergeInProgress(ws: string, dir: string, userId: string | null): Promise<boolean> {
  const out = await coderSsh(ws, shScript(dir, ['git rev-parse -q --verify MERGE_HEAD >/dev/null && echo "CPM-MERGE yes"; true']), GIT_T_READ, userId);
  return taggedLines(out, 'CPM-MERGE').length > 0;
}

/**
 * What in the worktree looks like a conflict nobody resolved: unmerged paths, or
 * files to which THIS TASK adds conflict markers — committed, staged, unstaged or
 * untracked. Changes nothing: the files are staged in a temporary copy of the index.
 *
 * A file that has the same text on the default branch (docs, test fixtures) is
 * not the task's doing. So a file only counts when markers are added compared
 * with every version of the default branch the task may have them from: where the
 * branch left it, its current tip, and the commit being merged in, if any.
 * A marker line that is merely moved within a file is not added: it offsets the
 * identical line removed there. Only identical ones, so that a real conflict is
 * not hidden by an example that was deleted from the same file.
 *
 * Only `<<<<<<<` and `>>>>>>>` count. A lone `=======` is also how Markdown and
 * reStructuredText underline a heading. The length is Git's own per-path
 * `conflict-marker-size` attribute (7 by default), which exists for files that
 * hold such text on purpose — so setting it is how a task may add one.
 */
async function findUnresolvedConflicts(
  ws: string, dir: string, defaultRef: string, userId: string | null,
): Promise<{ unmerged: string[]; withMarkers: string[] }> {
  const [remote, ...branch] = defaultRef.split('/');
  const diff =
    // --text: files marked `-diff` (lockfiles, often) can hold conflicts too, and -G skips them without it.
    `git -c core.quotePath=false diff --cached --text -M -U0 --no-color --no-ext-diff --no-textconv ` +
    `--src-prefix=a/ --dst-prefix=b/ -G"^(<{7,}|>{7,})"`;
  const out = await coderSsh(ws, shScript(dir, [
    `U=$(git -c core.quotePath=false diff --name-only --diff-filter=U) || exit 1`,
    `if [ -n "$U" ]; then printf '%s\\n' "$U" | sed 's/^/CPM-UNMERGED /'; exit 0; fi`,
    `git fetch ${remote} ${shellEscape(branch.join('/'))} || exit 1`,
    `T=$(mktemp -d "\${TMPDIR:-/tmp}/cpm-complete.XXXXXX") || exit 1`,
    `trap 'rm -rf "$T"' EXIT`,
    `I=$(git rev-parse --git-path index) || exit 1`,
    `if [ -f "$I" ]; then cp "$I" "$T/index" || exit 1; fi`,
    `GIT_INDEX_FILE="$T/index" git add -A || exit 1`,
    `against() {`,
    `  GIT_INDEX_FILE="$T/index" ${diff} "$1" > "$T/diff" || exit 1`,
    `  echo "CPM-BASE $1"`,
    `  grep -aE '^(diff --git |@@ |[+]{3} |[-+](<{7,}|>{7,})([[:space:]]|$))' "$T/diff" | sed 's/^/CPM-DIFF /'`,
    `}`,
    `TIP=$(git rev-parse --verify ${shellEscape(defaultRef)}) || exit 1`,
    `against "$TIP"`,
    `if B=$(git merge-base HEAD "$TIP"); then against "$B"; fi`,
    `if M=$(git rev-parse -q --verify MERGE_HEAD) && git merge-base --is-ancestor "$M" "$TIP"; then against "$M"; fi`,
    `exit 0`,
  ]), GIT_T_NETWORK, userId, 32 * 1024 * 1024);

  const unmerged = taggedLines(out, 'CPM-UNMERGED');
  if (unmerged.length > 0) return { unmerged, withMarkers: [] };

  // Per baseline: file → marker line → how often it is added, minus how often it is removed.
  const perBase: Array<Map<string, Map<string, number>>> = [];
  let file = '';
  let inHeader = false;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('CPM-BASE ')) { perBase.push(new Map()); continue; }
    if (!line.startsWith('CPM-DIFF ')) continue;
    const text = line.slice('CPM-DIFF '.length);
    if (text.startsWith('diff --git ')) { inHeader = true; file = ''; }
    else if (text.startsWith('@@ ')) inHeader = false;
    // Git ends the name with a tab when it contains a space, and quotes unusual ones.
    else if (inHeader) file = text.replace(/^\+\+\+ "?b\//, '').replace(/"?\t?$/, '');
    else if (/^[-+][<>]/.test(text)) {
      const files = perBase[perBase.length - 1];
      const lines = files.get(file) ?? new Map<string, number>();
      files.set(file, lines);
      const marker = text.slice(1).trimEnd();
      lines.set(marker, (lines.get(marker) ?? 0) + (text[0] === '+' ? 1 : -1));
    }
  }
  if (perBase.length === 0) throw new Error('could not check the worktree for unresolved conflicts');
  const addedSizes = (files: Map<string, Map<string, number>>, f: string): number[] =>
    [...(files.get(f) ?? [])].filter(([, net]) => net > 0).map(([marker]) => /^[<>]+/.exec(marker)![0].length);
  const suspects = [...perBase[0].keys()].filter(f => perBase.every(files => addedSizes(files, f).length > 0));
  if (suspects.length === 0) return { unmerged: [], withMarkers: [] };

  const attrs = taggedLines(await coderSsh(ws, shScript(dir, [
    `for f in ${suspects.map(shellEscape).join(' ')}; do`,
    `  echo "CPM-SIZE $(git check-attr conflict-marker-size -- "$f" | sed 's/.*: //')"`,
    `done`,
  ]), GIT_T_READ, userId), 'CPM-SIZE');
  return {
    unmerged: [],
    withMarkers: suspects.filter((f, i) => addedSizes(perBase[0], f).includes(parseInt(attrs[i], 10) || 7)),
  };
}

/**
 * Merge the default branch into the task branch before pushing, so the branch is
 * up to date and the PR has no conflicts. In fork-PR mode `defaultRef` is on
 * `upstream` (the real target repo), so conflicts are caught against the base the
 * PR will land on.
 *
 * Returns null, or why it failed. A merge that fails is undone in the same remote
 * script, so that losing the connection (or CPM) in between cannot leave it half
 * done: a later completion would commit it, conflict markers included. Everything
 * the task had was committed just before, so undoing it loses nothing.
 */
async function mergeDefaultBranch(ws: string, dir: string, defaultRef: string, userId: string | null): Promise<string | null> {
  const [remote, ...branch] = defaultRef.split('/');
  let out: string;
  try {
    out = await coderSsh(ws, shScript(dir, [
      // Never touch a merge that CPM did not start.
      `if git rev-parse -q --verify MERGE_HEAD >/dev/null; then echo "a merge is already in progress"; exit 1; fi`,
      `git fetch ${remote} ${shellEscape(branch.join('/'))} || exit 1`,
      `git merge ${shellEscape(defaultRef)} --no-edit && exit 0`,
      // No MERGE_HEAD: git refused before it started, and there is nothing to undo.
      `git rev-parse -q --verify MERGE_HEAD >/dev/null || exit 1`,
      `git -c core.quotePath=false diff --name-only --diff-filter=U | sed 's/^/CPM-CONFLICT /'`,
      `git merge --abort`,
      `if git rev-parse -q --verify MERGE_HEAD >/dev/null; then echo "CPM-MERGE stuck"; else echo "CPM-MERGE undone"; fi`,
      `exit 0`,
    ]), GIT_T_NETWORK, userId);
  } catch (err: any) {
    return `Cannot complete: failed to merge \`${defaultRef}\` into the task branch before pushing: ${err.message}. ` +
      `Resolve the issue in the worktree (\`${dir}\`) and retry completion.`;
  }
  const [state] = taggedLines(out, 'CPM-MERGE');
  if (!state) return null;

  const files = taggedLines(out, 'CPM-CONFLICT');
  const what = files.length > 0
    ? `merging \`${defaultRef}\` into the task branch conflicts in ${listFiles(files)}.`
    : `merging \`${defaultRef}\` into the task branch failed: ${truncate(out.split(/\r?\n/).filter(l => !l.startsWith('CPM-')).join('\n'), 500)}.`;
  return state === 'undone'
    ? `Cannot complete: ${what} CPM has undone the merge: the worktree is back at the task's last commit, with all of its work, and nothing was pushed or merged. ` +
      `The default branch has to be merged into the task branch, and the conflicts resolved, before the task can be completed.`
    : `Cannot complete: ${what} CPM could not undo the merge, so it is still in progress in \`${dir}\`. Nothing was pushed. ` +
      `Finish it, or undo it with \`git merge --abort\`, then complete the task again.`;
}

/**
 * After a task is marked complete:
 * - Remote allowed: commit in worktree, push, open PR, merge, verify merge landed, pull main.
 * - Remote disabled: refuse if uncommitted changes; otherwise pass through.
 *
 * The worktree is intentionally NOT removed here — it persists for the entire task
 * lifecycle so a completed task can be reopened and continued in the same worktree
 * (re-completion runs a fresh push/PR/merge). Worktrees are removed only on deletion.
 *
 * Returns true if completion is allowed, false if intentionally blocked (e.g. remote-disabled
 * workspace with uncommitted changes — user must commit manually), or 'git_error' if an actual
 * git operation failed (push, PR, merge, etc.) and the task should be marked failed.
 */
export function handleTaskCompletionGit(task: Task): Promise<boolean | 'git_error'> {
  // Bound the whole attempt, not just its individual steps: the caller holds the
  // per-workspace lock for the duration, so an unbounded sum of generous per-step
  // budgets would stall processQueue and every other task on that workspace long
  // after the HTTP request or MCP call that started it has given up.
  return withCompletionDeadline(GIT_T_COMPLETION_TOTAL, () => runTaskCompletionGit(task));
}

async function runTaskCompletionGit(task: Task): Promise<boolean | 'git_error'> {
  // Use worktree path if available, else fall back to project_dir
  const dir = task.worktree_path || await resolveProjectDir(task);
  if (!dir) return true;

  const ws = task.workspace_name;
  const userId = task.user_id;
  const sshExec = (w: string, cmd: string, timeout?: number) => coderSsh(w, cmd, timeout, userId);

  try {
    if (!await hasGitRepo(ws, dir, userId)) return true;
    if (!await hasCommits(ws, dir, userId)) return true;

    const remoteAllowed = isRemoteAllowed(task.workspace_id);
    const forkPrMode = remoteAllowed && isForkPrMode(task.workspace_id);
    const status = await sshExec(ws, `cd ${shellEscape(dir)} && git status --porcelain`, GIT_T_READ);
    const hasChanges = !!status.trim();

    if (!remoteAllowed) {
      if (hasChanges) {
        const loc = task.git_branch
          ? `on branch \`${task.git_branch}\` in the worktree \`${dir}\``
          : `in \`${dir}\``;
        reportBlocked(task.id,
          `Cannot complete automatically — remote git operations are disabled for this workspace, so CPM will not commit, push, open a PR, or merge. You handle git manually here.\n\n` +
          `Your changes are preserved ${loc} exactly as-is — nothing has been discarded, and the worktree is kept until you delete this task. ` +
          `Commit and integrate them into your default branch yourself, then mark this task complete (or delete it once you're done).`
        );
        return false;
      }
      // Working tree is clean — any work has already been integrated manually.
      // Leave the worktree in place; it is removed only on deletion.
      return true;
    }

    // In fork-PR mode, everything below that reads "the real default branch"
    // (idempotency checks, the pre-push merge, the PR base) reads it from
    // `upstream` when configured, not the fork's own `origin` — see
    // resolveBaseRemote. The push itself always still targets `origin` (the fork).
    const baseRemote = await resolveBaseRemote(ws, dir, forkPrMode, userId);

    // Before anything is staged: `git add -A` marks every conflict as resolved.
    const defaultRef = `${baseRemote}/${await getDefaultBranch(ws, dir, userId, baseRemote)}`;
    const conflicts = await findUnresolvedConflicts(ws, dir, defaultRef, userId);
    if (conflicts.unmerged.length > 0) {
      reportBlocked(task.id,
        `Cannot complete: there are unresolved conflicts in ${listFiles(conflicts.unmerged)}, from a merge CPM did not start. ` +
        `CPM has left the worktree (\`${dir}\`) exactly as it is. Finish that merge, or undo it, then complete the task again.`
      );
      return 'git_error';
    }
    if (conflicts.withMarkers.length > 0) {
      reportBlocked(task.id,
        `Cannot complete: this task's changes add conflict markers (\`<<<<<<<\` / \`>>>>>>>\`) in ${listFiles(conflicts.withMarkers)}. ` +
        `Nothing was committed or merged. Resolve them, then complete the task again. ` +
        `If a file is meant to contain such text, say so in \`.gitattributes\`: \`<path> conflict-marker-size=32\`.`
      );
      return 'git_error';
    }

    // Determine branch name
    let branchName = task.git_branch;
    if (!branchName) {
      const freshTask = getTask(task.id) || task;
      branchName = generateBranchName(freshTask);
      storeTaskBranch(task.id, branchName);
    }

    // For worktree tasks: verify we're on the task branch (sanity check)
    if (task.worktree_path) {
      const currentBranch = (await sshExec(ws, `cd ${shellEscape(dir)} && git rev-parse --abbrev-ref HEAD`, GIT_T_READ)).trim();
      if (currentBranch !== branchName) {
        // Before failing, check whether all commits are already on the default
        // branch — if so, the work is done regardless of branch name.
        const defaultBranchCheck = await getDefaultBranch(ws, dir, userId, baseRemote);
        const alreadyLanded = await isLandedOnDefault(ws, dir, defaultBranchCheck, userId, baseRemote);

        if (alreadyLanded && !hasChanges) {
          // Committed work is already on the default branch AND the working tree
          // is clean — there is genuinely nothing left to commit, push, or merge.
          addMessage(task.id, 'system',
            `Worktree is on branch \`${currentBranch}\` (expected \`${branchName}\`), but all commits are already present on \`${baseRemote}/${defaultBranchCheck}\`. Marking complete.`
          );
          return true;
        }

        // Either work is not yet merged, or there are uncommitted changes on top of
        // an already-merged commit. Either way, use the actual current branch so
        // completion can commit+push those changes rather than silently dropping them.
        addMessage(task.id, 'system',
          `Note: worktree is on branch \`${currentBranch}\` instead of expected \`${branchName}\`. Using actual branch for completion.`
        );
        branchName = currentBranch;
        storeTaskBranch(task.id, branchName);
      }
    } else {
      // Legacy non-worktree path: check we're on default branch and create task branch
      const defaultBranch = await getDefaultBranch(ws, dir, userId, baseRemote);
      const currentBranch = (await sshExec(ws, `cd ${shellEscape(dir)} && git rev-parse --abbrev-ref HEAD`, GIT_T_READ)).trim();
      if (currentBranch !== defaultBranch) {
        reportBlocked(task.id,
          `Cannot complete: workspace is on branch \`${currentBranch}\` instead of \`${defaultBranch}\`. ` +
          `The agent appears to have switched branches mid-task. Please reconcile manually before completing.`
        );
        return 'git_error';
      }
      // A clean tree here does not mean there is nothing to do: the agent is
      // allowed to commit locally, which on this path leaves those commits
      // sitting on the default branch, unpushed. Only stop if HEAD is already
      // contained in <default>; otherwise fall through so the commits get
      // their own branch, a push and a PR like any other work.
      if (!hasChanges && await isLandedOnDefault(ws, dir, defaultBranch, userId, baseRemote)) return true;
      try {
        await sshExec(ws, `cd ${shellEscape(dir)} && git checkout -b ${shellEscape(branchName)}`, GIT_T_INDEX);
      } catch (err: any) {
        reportBlocked(task.id,
          `Cannot complete: could not create branch \`${branchName}\`: ${err.message}.`
        );
        return 'git_error';
      }
    }

    if (!hasChanges) {
      // Working tree is clean — but this might mean the agent committed everything
      // itself (leaving unpushed commits) or a prior completion attempt pushed but
      // didn't finish the PR. The only safe, provider-agnostic signal for "nothing
      // left to do" is whether the branch tip is already on the default branch.
      //
      // NOTE: this used to gate on `gh pr view` (GitHub-only). On Azure DevOps that
      // query always failed, so the function silently returned `true` and marked the
      // task completed even when an Azure PR was still open and unmerged. The git
      // ancestry check below works identically for every provider.
      const defaultBranch = await getDefaultBranch(ws, dir, userId, baseRemote);
      const landed = await isLandedOnDefault(ws, dir, defaultBranch, userId, baseRemote);

      if (landed) {
        // The committed work is already integrated into the default branch — there
        // is genuinely nothing left to push or merge. Worktree kept (removed on deletion).
        return true;
      }

      // Commits exist that are not yet on the default branch — either committed but
      // not pushed, or pushed but the PR was never merged. Fall through to the push +
      // open/complete-PR flow, which (unlike a silent early return) will surface and
      // block on any PR failure for the task's actual provider.
      addMessage(task.id, 'system',
        `Found committed work not yet on \`${defaultBranch}\` — pushing and completing the pull request.`
      );
    }

    // Commit
    try {
      await sshExec(ws, `cd ${shellEscape(dir)} && git add -A`, GIT_T_INDEX);
      const staged = await sshExec(ws, `cd ${shellEscape(dir)} && git diff --cached --name-only`, GIT_T_INDEX);
      // A resolved merge is concluded even when it changes nothing on this side.
      if (staged.trim() || await isMergeInProgress(ws, dir, userId)) {
        const freshTask = getTask(task.id) || task;
        await sshExec(ws,
          `cd ${shellEscape(dir)} && git commit -m ${shellEscape(freshTask.title || 'Task changes')}`,
          GIT_T_INDEX,
        );
      }
    } catch (err: any) {
      reportBlocked(task.id, `Cannot complete: git commit failed: ${err.message}`);
      return 'git_error';
    }

    // Before pushing, so that the PR has no conflicts. See mergeDefaultBranch.
    if (task.worktree_path) {
      const failed = await mergeDefaultBranch(ws, dir, defaultRef, userId);
      if (failed) {
        reportBlocked(task.id, failed);
        return 'git_error';
      }
    }

    // Capture the committed tip so we can later verify the merge actually landed
    // (used by the post-merge ancestor check on origin/<default>).
    let branchTip = '';
    try {
      branchTip = (await sshExec(ws, `cd ${shellEscape(dir)} && git rev-parse HEAD`, GIT_T_READ)).trim();
    } catch { /* validation is skipped if we couldn't capture the tip */ }

    // Detect the git host so the PR flow can be routed to the right provider
    // (and store the repo URL + provider for UI linking if not already done).
    const remote = await detectGitRemote(ws, dir, userId);
    const provider: GitProvider = remote?.provider ?? (task.git_provider as GitProvider | null) ?? 'unknown';
    if (remote) {
      storeTaskRepo(task.id, remote.webUrl ?? task.github_repo_url, remote.provider);
    }

    // Push. A push that reports failure has NOT necessarily failed: if the client
    // is killed (timeout) or the connection drops after the remote accepted the
    // objects, the ref is already updated on the server and only the local client
    // died. Re-checking the remote ref before failing the task turns those false
    // negatives — which previously stranded completed work with an unexplained
    // "push failed" — into a successful completion.
    try {
      await sshExec(ws, `cd ${shellEscape(dir)} && git push -u origin ${shellEscape(branchName)}`, GIT_T_NETWORK);
    } catch (pushErr: any) {
      // When the push was *killed* rather than rejected, the remote side may still
      // be finishing: killing the local client does not abort a transfer the server
      // already has. Poll the ref a few times before concluding it never landed —
      // a single immediate read can catch the pre-push tip and fail a task whose
      // work is on its way to origin.
      const attempts = (pushErr as RemoteExecError).timedOut ? PUSH_LANDED_ATTEMPTS : 1;
      let remoteTip: string | null = null;
      for (let i = 0; i < attempts && branchTip; i++) {
        if (i > 0) await delay(PUSH_LANDED_RETRY_DELAY_MS);
        remoteTip = await remoteBranchTip(ws, dir, branchName, userId);
        if (remoteTip === branchTip) break;
      }
      if (remoteTip && remoteTip === branchTip) {
        addMessage(task.id, 'system',
          `Push reported an error (${truncate(pushErr.message, 300)}), but \`origin/${branchName}\` is already at \`${branchTip.slice(0, 8)}\` — the push landed. Continuing.`
        );
      } else {
        reportBlocked(task.id,
          `Cannot complete: changes committed on branch \`${branchName}\` but push failed: ${pushErr.message}. ` +
          `Resolve the push issue and retry completion.`
        );
        return 'git_error';
      }
    }

    const defaultBranch = await getDefaultBranch(ws, dir, userId, baseRemote);

    // NOTE: we deliberately do NOT sync the local `main` checkout here. In worktree
    // mode the merge into the default branch happens entirely on the remote via the
    // PR, and every local git step runs in the task's worktree against the freshly
    // fetched `<baseRemote>/<default>` ref — the main checkout (task.project_dir)
    // plays no part in the merge, and new worktrees branch from that ref regardless
    // of its state. A pre-merge `git merge --ff-only` on the main checkout used to
    // live here and hard-blocked completion whenever the checkout had diverged from
    // origin (e.g. a stray local commit), even though completion would otherwise
    // succeed. The post-merge pull below refreshes the checkout as a best effort
    // (skipped entirely in fork-PR mode, since nothing merges there).

    // Nothing-to-merge guard. A reopened task that was previously completed already
    // has its commit on the default branch. If the committed tip is already an
    // ancestor of it there is nothing left to merge, so complete instead of
    // re-merging the stale (already-MERGED) PR — which would print "PR merged"
    // yet leave the new commit stranded and fail verification.
    if (branchTip) {
      let alreadyLanded = false;
      try {
        await sshExec(ws,
          `cd ${shellEscape(dir)} && git fetch ${baseRemote} ${shellEscape(defaultBranch)} && ` +
          `git merge-base --is-ancestor ${shellEscape(branchTip)} ${baseRemote}/${shellEscape(defaultBranch)}`,
          GIT_T_NETWORK,
        );
        alreadyLanded = true;
      } catch { /* tip not on the default branch yet → real work to merge */ }
      if (alreadyLanded) {
        addMessage(task.id, 'system',
          `Changes on branch \`${branchName}\` are already present on \`${baseRemote}/${defaultBranch}\` — nothing to merge. Marking complete.`
        );
        return true;
      }
    }

    // Open (or reuse) and complete the PR through the detected provider. Each
    // helper finds/creates the PR, merges it, surfaces its own status/error
    // messages, and reports whether the git-ancestor merge verification below
    // should run. A branch completed before has a closed/merged PR; the helpers
    // open a fresh PR for the new commit rather than re-merging stale ones.
    const freshTask = getTask(task.id) || task;
    const prTitle = freshTask.title || `Task: ${freshTask.prompt.slice(0, 60)}`;
    const prBody = `Automated PR for completed task.\n\n**Task:** ${freshTask.title}\n**Task ID:** ${freshTask.id}`;

    // Fork-PR mode never merges — CPM has no merge rights on someone else's
    // repo — so the PR is opened as a draft and left for the upstream
    // maintainer (or the user themselves) to review and merge.
    const prOpts = forkPrMode ? { draft: true, skipMerge: true } : undefined;

    let outcome: PrOutcome;
    if (provider === 'azure') {
      if (!remote?.azure) {
        reportBlocked(task.id,
          `Cannot complete: changes were pushed to branch \`${branchName}\`, but the Azure DevOps organization/project/repository could not be parsed from the git remote. ` +
          `Open and complete the PR manually, then mark this task complete.`
        );
        return 'git_error';
      }
      outcome = await completePrAzure(ws, task.id, branchName, defaultBranch, prTitle, prBody, branchTip, remote.azure, userId, prOpts);
    } else {
      // GitHub and anything else (e.g. GitHub Enterprise) go through the `gh` CLI,
      // matching the prior behaviour where `gh` was used unconditionally. The PR
      // goes against the base remote's repo (`upstream` in fork-PR mode), from the
      // branch just pushed to `origin` — see resolveGhPrTarget for why both must
      // be explicit.
      let baseUrl: string | null = null;
      if (baseRemote !== 'origin') {
        baseUrl = (await detectGitRemote(ws, dir, userId, baseRemote))?.webUrl ?? null;
        if (!baseUrl) {
          reportBlocked(task.id,
            `Cannot complete: changes were pushed to branch \`${branchName}\`, but the \`${baseRemote}\` remote's repository could not be read, so the PR target is unknown. ` +
            `Check \`git remote -v\` in the workspace and retry completion.`
          );
          return 'git_error';
        }
      }
      const target = resolveGhPrTarget(branchName, remote?.webUrl, baseUrl);
      outcome = await completePrGitHub(ws, dir, task.id, branchName, target, defaultBranch, prTitle, prBody, userId, prOpts);
    }

    if (outcome.kind === 'blocked') return 'git_error';
    if (outcome.kind === 'nothing-to-merge') return true;
    const verifyMergeWithGit = outcome.verifyByGit;

    if (forkPrMode && outcome.prUrl) {
      getDb().prepare('UPDATE tasks SET pr_url = ? WHERE id = ?').run(outcome.prUrl, task.id);
    }

    // Verify the merge actually landed on <default>. `gh pr merge` exiting 0 is
    // normally sufficient, but this guards against partial/misreported merges so
    // a task is never marked completed while its branch is still unmerged. With
    // the `--merge` strategy the branch tip becomes a parent of the merge commit,
    // so it must be an ancestor of the updated default branch.
    //
    // Skipped whenever `verifyByGit` is false: a squash/rebase merge (GitHub) or a
    // non-merge completion strategy (Azure DevOps) produces new commits, so the
    // branch tip would legitimately not be an ancestor — checking it would be a
    // false-negative block. Also false, deliberately, for fork-PR mode (nothing
    // was merged at all — see `prOpts.skipMerge` above).
    if (branchTip && verifyMergeWithGit) {
      try {
        await sshExec(ws,
          `cd ${shellEscape(dir)} && git fetch ${baseRemote} ${shellEscape(defaultBranch)} && ` +
          `git merge-base --is-ancestor ${shellEscape(branchTip)} ${baseRemote}/${shellEscape(defaultBranch)}`,
          GIT_T_NETWORK,
        );
      } catch {
        reportBlocked(task.id,
          `Cannot complete: the merge could not be verified on \`${baseRemote}/${defaultBranch}\` — commit \`${branchTip.slice(0, 8)}\` is not part of the remote default branch yet. ` +
          `The worktree has been kept. Check the PR state and retry completion.`
        );
        return 'git_error';
      }
    }

    // The worktree is intentionally kept — it is removed only when the task is
    // deleted, so a completed task can be reopened and continued in the same
    // worktree. The caller (complete route / deferred-completion handler) frees the
    // port range after marking the task completed.

    // Pull main checkout to reflect the merge. Skipped in fork-PR mode: nothing
    // merged into anything CPM can pull — the draft PR sits on the target repo
    // awaiting review, and the fork's own default branch hasn't moved.
    if (!forkPrMode && task.project_dir) {
      try {
        await sshExec(ws,
          `cd ${shellEscape(task.project_dir)} && git pull --ff-only origin ${shellEscape(defaultBranch)}`,
          GIT_T_NETWORK,
        );
      } catch (pullErr: any) {
        addMessage(task.id, 'system', `Warning: post-merge pull failed: ${pullErr.message}.`);
      }
    }

    return true;
  } catch (err: any) {
    const reason = `Git completion failed: ${err.message || err}`;
    reportBlocked(task.id, `Error: ${reason}`);
    return 'git_error';
  }
}

// ─── Provider-specific PR completion ─────────────────────────────────────────

/**
 * Result of a provider's open-PR-and-merge step:
 * - `completed`: the PR was merged/completed. `verifyByGit` says whether the
 *   caller should verify the merge landed via a git-ancestor check (true) or
 *   trust the provider's authoritative state (false).
 * - `nothing-to-merge`: the branch adds no commits over the base — mark complete.
 * - `blocked`: completion could not proceed; an explanatory message was already
 *   added to the task and completion should be refused.
 */
type PrOutcome =
  | { kind: 'completed'; verifyByGit: boolean; prUrl?: string }
  | { kind: 'nothing-to-merge' }
  | { kind: 'blocked' };

/**
 * Options for fork-PR-mode completion: open the PR as a draft and stop right
 * after creating/reusing it — never merge, since CPM has no merge rights on a
 * repo the user doesn't own.
 */
interface PrCreateOpts {
  draft?: boolean;
  skipMerge?: boolean;
}

/**
 * Does a `gh` failure look like an authentication problem rather than a merge
 * one? gh exits 4 specifically for auth errors; the API surfaces 401/403 and
 * phrases like "requires authentication" / "Bad credentials" / "gh auth login".
 * Everything else (conflicts, required checks, branch protection) must NOT be
 * attributed to auth.
 */
function isGhAuthFailure(failure: string): boolean {
  const s = failure.toLowerCase();
  return /exited with status 4(?!\d)/.test(s)
    || /\b(401|403)\b/.test(s)
    || s.includes('authentication')
    || s.includes('unauthorized')
    || s.includes('bad credentials')
    || s.includes('gh auth login')
    || s.includes('not logged in')
    || s.includes('permission denied');
}

/**
 * GitHub PR flow via the `gh` CLI: reuse an OPEN PR or open a fresh one, then
 * merge it by identity (number/URL, never branch name, so a stale MERGED PR for
 * the same branch can't be re-targeted).
 */
async function completePrGitHub(
  ws: string, dir: string, taskId: string, branchName: string, target: GhPrTarget,
  defaultBranch: string, prTitle: string, prBody: string, userId?: string | null,
  opts?: PrCreateOpts,
): Promise<PrOutcome> {
  const repoFlag = target.repo ? ` --repo ${shellEscape(target.repo)}` : '';
  // Resolve the GitHub token ONCE for the whole flow rather than per gh call, so
  // every step is authenticated identically and `coder external-auth` is shelled
  // out to once. When it can't be resolved, `gh` falls back to whatever auth the
  // workspace itself has — usually none, giving an opaque exit 4 — so keep the
  // reason around and append it to any gh failure below.
  const { token: ghToken, error: ghTokenError } = await resolveGitHubToken(userId);
  /**
   * Note appended to a gh failure — but ONLY when that failure actually looks
   * like an auth problem. `gh` can still authenticate from the workspace's own
   * credentials, so a missing CPM token does not mean the next failure is an auth
   * failure: blaming it beside a `mergeable: CONFLICTING` detail would be exactly
   * the misdirected blame this flow is supposed to stop producing.
   */
  const authNoteIf = (looksLikeAuth: boolean): string =>
    ghTokenError && looksLikeAuth
      ? ` No GitHub token could be provided to \`gh\` for this workspace (${ghTokenError}), which is the likely cause — reconnect the GitHub external auth provider in Coder.`
      : '';
  const authNoteFor = (failure: string): string => authNoteIf(isGhAuthFailure(failure));
  // Shadow sshGh to inject the task owner's token (see coderSsh note above).
  const sshGh = (w: string, cmd: string, timeout?: number) => coderSshGh(w, cmd, timeout, userId, ghToken);
  let mergeTarget: string;
  let prUrl: string | undefined;
  let existingPr: { url?: string; state?: string; number?: number; isDraft?: boolean } | null = null;
  try {
    const raw = await sshGh(ws, `cd ${shellEscape(dir)} && gh pr view ${shellEscape(target.head)}${repoFlag} --json url,state,number,isDraft 2>/dev/null`);
    if (raw.trim()) existingPr = JSON.parse(raw);
  } catch { /* no PR associated with this branch yet */ }

  if (existingPr && existingPr.state === 'OPEN' && existingPr.url) {
    mergeTarget = existingPr.number != null ? String(existingPr.number) : existingPr.url;
    prUrl = existingPr.url;
    addMessage(taskId, 'system', `Existing ${existingPr.isDraft ? 'draft ' : ''}pull request found: ${existingPr.url}`);
  } else {
    if (existingPr && existingPr.url && (existingPr.state === 'MERGED' || existingPr.state === 'CLOSED')) {
      addMessage(taskId, 'system',
        `Previous pull request for branch \`${branchName}\` is ${existingPr.state.toLowerCase()} (${existingPr.url}); opening a fresh PR for the new commit.`
      );
    }
    try {
      // Run the create but DON'T trust its stdout as the merge target. Even with
      // the non-interactive env above, `gh pr create` is the one command that
      // prints a progress line ("Creating pull request for …"); re-querying the
      // PR by branch via `--json` gives a clean, structured identifier that can
      // never carry stray decoration into the subsequent `gh pr merge`.
      await sshGh(ws,
        `cd ${shellEscape(dir)} && gh pr create${repoFlag} --base ${shellEscape(defaultBranch)} --head ${shellEscape(target.head)} --title ${shellEscape(prTitle)} --body ${shellEscape(prBody)}${opts?.draft ? ' --draft' : ''}`
      );
      const created = JSON.parse(
        (await sshGh(ws, `cd ${shellEscape(dir)} && gh pr view ${shellEscape(target.head)}${repoFlag} --json url,number 2>/dev/null`)).trim()
      ) as { url?: string; number?: number };
      mergeTarget = created.number != null ? String(created.number) : (created.url ?? '');
      prUrl = created.url;
      if (!mergeTarget) throw new Error('PR was created but its number/URL could not be read back.');
      addMessage(taskId, 'system', `${opts?.draft ? 'Draft pull' : 'Pull'} request created: ${created.url ?? `#${mergeTarget}`}`);
    } catch (prErr: any) {
      const msg = String(prErr?.message || prErr);
      // GitHub refuses a PR when the branch adds no commits over the base — the
      // reopened task's changes are already on the default branch.
      if (/no commits between/i.test(msg)) {
        addMessage(taskId, 'system',
          `Nothing to merge — branch \`${branchName}\` adds no commits over \`${defaultBranch}\` (changes already on the default branch). Marking complete.`
        );
        return { kind: 'nothing-to-merge' };
      }
      reportBlocked(taskId,
        `Cannot complete: PR creation failed for branch \`${branchName}\`: ${msg}.${authNoteFor(msg)} Resolve the issue and retry completion.`
      );
      return { kind: 'blocked' };
    }
  }

  if (opts?.skipMerge) {
    // Fork-PR mode: CPM has no merge rights on the target repo — stop here and
    // leave the (draft) PR for the upstream maintainer or the user to merge.
    return { kind: 'completed', verifyByGit: false, prUrl };
  }

  try {
    // Merge only — deliberately NO `--delete-branch`. In worktree mode the task
    // branch is checked out in the worktree, so gh's post-merge local cleanup
    // (`git checkout <default>` + `git branch -D <branch>`) always fails with
    // "branch is used by worktree" / "'<default>' is already used by worktree",
    // making gh exit non-zero even though the merge to origin already succeeded.
    // That false failure is what kept blocking completion. The local branch is
    // intentionally kept (the worktree owns it for the task's lifetime and is
    // removed only when the task is deleted); the remote branch is cleaned up
    // best-effort below and never blocks completion.
    await sshGh(ws, `cd ${shellEscape(dir)} && gh pr merge ${shellEscape(mergeTarget)}${repoFlag} --merge`);
    await sshGh(ws, `cd ${shellEscape(dir)} && git push origin --delete ${shellEscape(branchName)}`)
      .catch(() => { /* remote branch may be auto-deleted on merge, or kept by policy — either is fine */ });
    addMessage(taskId, 'system', `PR merged into \`${defaultBranch}\`.`);
    return { kind: 'completed', verifyByGit: true };
  } catch (mergeErr: any) {
    // The real gh error is written to the PTY (stdout) and lost from err.message,
    // so re-query the PR to learn whether it actually merged and, if not, why it
    // is blocked (conflicts, pending checks, branch protection).
    let state = '', mergeable = '', mergeStateStatus = '';
    try {
      const info = JSON.parse((await sshGh(ws,
        `cd ${shellEscape(dir)} && gh pr view ${shellEscape(mergeTarget)}${repoFlag} --json state,mergeable,mergeStateStatus`
      )).trim()) as { state?: string; mergeable?: string; mergeStateStatus?: string };
      state = info.state ?? ''; mergeable = info.mergeable ?? ''; mergeStateStatus = info.mergeStateStatus ?? '';
    } catch { /* ignore state-check errors */ }

    if (state === 'MERGED') {
      addMessage(taskId, 'system', `PR for branch \`${branchName}\` was already merged on GitHub.`);
      return { kind: 'completed', verifyByGit: false };
    }
    const detail = (mergeable || mergeStateStatus)
      ? ` (PR state: ${state || 'unknown'}, mergeable: ${mergeable || 'unknown'}, status: ${mergeStateStatus || 'unknown'})`
      : '';
    // Only blame the missing token when the failure looks like auth, or when even
    // the state re-query came back empty — i.e. we can't see the PR at all, which
    // is what a tokenless `gh` looks like. When the re-query DID answer, its
    // mergeable/mergeStateStatus is the real reason and must not be contradicted.
    const stateQueryFailed = !state && !mergeable && !mergeStateStatus;
    reportBlocked(taskId,
      `Cannot complete: PR merge failed for \`${branchName}\`${detail}: ${mergeErr.message}.` +
      `${authNoteIf(stateQueryFailed || isGhAuthFailure(String(mergeErr?.message || '')))} ` +
      `Resolve any conflicts / required checks / branch-protection rules on the PR and retry completion.`
    );
    return { kind: 'blocked' };
  }
}

/**
 * Azure DevOps PR flow via the REST API (using `curl` + the workspace `ADO_PAT`):
 * reuse an active PR or create one, set it to "completed" (which merges and
 * deletes the source branch), then poll the PR status until ADO reports the
 * completion landed (completion is processed asynchronously server-side).
 *
 * Deliberately uses the REST API rather than the `az` CLI so that nothing needs
 * to be installed in the workspace — `curl` is universally available and the PAT
 * that already pre-authenticates git over HTTPS is reused for API auth.
 */
async function completePrAzure(
  ws: string, taskId: string, branchName: string,
  defaultBranch: string, prTitle: string, prBody: string,
  branchTip: string, azure: { orgUrl: string; project: string; repo: string },
  userId?: string | null,
  opts?: PrCreateOpts,
): Promise<PrOutcome> {
  // Shadow adoApi to inject the task owner's token (see coderSsh note above).
  const adoApi = (w: string, method: string, url: string, body?: unknown) => coderAdoApi(w, method, url, body, userId);
  const apiVer = 'api-version=7.1';
  const reposBase =
    `${azure.orgUrl}/${encodeURIComponent(azure.project)}/_apis/git/repositories/${encodeURIComponent(azure.repo)}`;
  const prWebUrl = (id: number | string) =>
    `${azure.orgUrl}/${encodeURIComponent(azure.project)}/_git/${encodeURIComponent(azure.repo)}/pullrequest/${id}`;
  const sourceRef = `refs/heads/${branchName}`;
  const targetRef = `refs/heads/${defaultBranch}`;

  const curlMissingMsg =
    `Cannot complete: \`curl\` is not available in this workspace, so CPM cannot reach the Azure DevOps REST API to open the pull request. ` +
    `Open and complete the PR for branch \`${branchName}\` manually, then mark this task complete.`;
  const authErrMsg =
    `Cannot complete: Azure DevOps rejected the request (auth error). The workspace \`ADO_PAT\` is likely missing or expired — ` +
    `regenerate it at dev.azure.com/{org}/_usersSettings/tokens and update the workspace parameter, then retry completion.`;

  const findActivePr = async (): Promise<number | null> => {
    const url =
      `${reposBase}/pullrequests?searchCriteria.sourceRefName=${encodeURIComponent(sourceRef)}` +
      `&searchCriteria.targetRefName=${encodeURIComponent(targetRef)}&searchCriteria.status=active&${apiVer}`;
    const res = await adoApi(ws, 'GET', url);
    if (res.curlMissing) { reportBlocked(taskId, curlMissingMsg); return null; }
    if (isAdoAuthError(res)) { reportBlocked(taskId, authErrMsg); return null; }
    if (res.status >= 200 && res.status < 300) {
      try {
        const data = JSON.parse(res.body);
        if (Array.isArray(data.value) && data.value.length > 0 && data.value[0].pullRequestId != null) {
          return data.value[0].pullRequestId as number;
        }
      } catch { /* fall through */ }
    }
    return null;
  };

  // Reuse an existing active PR for this source→target branch if present.
  let prId: number | null = await findActivePr();

  if (prId != null) {
    addMessage(taskId, 'system', `Existing active pull request found: ${prWebUrl(prId)}`);
  } else {
    const res = await adoApi(ws, 'POST', `${reposBase}/pullrequests?${apiVer}`, {
      sourceRefName: sourceRef,
      targetRefName: targetRef,
      title: prTitle,
      description: prBody,
      isDraft: !!opts?.draft,
    });
    if (res.curlMissing) { reportBlocked(taskId, curlMissingMsg); return { kind: 'blocked' }; }
    if (isAdoAuthError(res)) { reportBlocked(taskId, authErrMsg); return { kind: 'blocked' }; }
    if (res.status >= 200 && res.status < 300) {
      try { prId = JSON.parse(res.body).pullRequestId; } catch { /* handled below */ }
      if (prId != null) addMessage(taskId, 'system', `${opts?.draft ? 'Draft pull' : 'Pull'} request created: ${prWebUrl(prId)}`);
    } else if (/TF401179|active pull request.*already exists/i.test(res.body)) {
      // A PR for this branch pair already exists — recover by looking it up.
      prId = await findActivePr();
      if (prId != null) addMessage(taskId, 'system', `Existing active pull request found: ${prWebUrl(prId)}`);
    }
    if (prId == null) {
      reportBlocked(taskId,
        `Cannot complete: PR creation failed for branch \`${branchName}\` (HTTP ${res.status}): ${truncate(res.body, 300)}. Resolve the issue and retry completion.`
      );
      return { kind: 'blocked' };
    }
  }

  if (opts?.skipMerge) {
    // Fork-PR mode: CPM has no merge/completion rights on the target repo —
    // stop here and leave the (draft) PR for review.
    return { kind: 'completed', verifyByGit: false, prUrl: prWebUrl(prId) };
  }

  // Complete the PR: merge it and delete the source branch. `lastMergeSourceCommit`
  // must match the PR's current source tip, so prefer the value ADO reports and fall
  // back to the commit we just pushed. Completion is queued and processed
  // asynchronously, so the poll below waits for the authoritative status.
  let mergeSourceCommit = branchTip;
  const showUrl = `${reposBase}/pullrequests/${prId}?${apiVer}`;
  const showRes = await adoApi(ws, 'GET', showUrl);
  if (showRes.status >= 200 && showRes.status < 300) {
    try {
      const commit = JSON.parse(showRes.body)?.lastMergeSourceCommit?.commitId;
      if (commit) mergeSourceCommit = commit;
    } catch { /* keep branchTip */ }
  }

  const patchBody: Record<string, unknown> = {
    status: 'completed',
    completionOptions: { deleteSourceBranch: true, mergeStrategy: 'noFastForward' },
  };
  if (mergeSourceCommit) patchBody.lastMergeSourceCommit = { commitId: mergeSourceCommit };

  const patchRes = await adoApi(ws, 'PATCH', `${reposBase}/pullrequests/${prId}?${apiVer}`, patchBody);
  let patchErr = '';
  if (patchRes.curlMissing) { reportBlocked(taskId, curlMissingMsg); return { kind: 'blocked' }; }
  if (isAdoAuthError(patchRes)) { reportBlocked(taskId, authErrMsg); return { kind: 'blocked' }; }
  if (!(patchRes.status >= 200 && patchRes.status < 300)) {
    patchErr = `HTTP ${patchRes.status}: ${truncate(patchRes.body, 300)}`;
  }

  // Poll until ADO finishes the merge.
  let finalStatus = '';
  for (let i = 0; i < 15; i++) {
    const res = await adoApi(ws, 'GET', showUrl);
    if (res.status >= 200 && res.status < 300) {
      try { finalStatus = JSON.parse(res.body).status || ''; } catch { /* retry */ }
    }
    if (finalStatus === 'completed' || finalStatus === 'abandoned') break;
    await new Promise((r) => setTimeout(r, 2000));
  }

  if (finalStatus === 'completed') {
    addMessage(taskId, 'system', `PR completed and branch \`${branchName}\` merged: ${prWebUrl(prId)}`);
    // ADO's merge strategy may rewrite commits, so trust the authoritative status
    // instead of a git-ancestor check.
    return { kind: 'completed', verifyByGit: false };
  }

  reportBlocked(taskId,
    `Cannot complete: the Azure DevOps PR for \`${branchName}\` could not be completed` +
    `${finalStatus ? ` (status: ${finalStatus})` : ''}${patchErr ? ` — ${patchErr}` : ''}. ` +
    `It may require approvals or have merge conflicts / branch policies — resolve them on the PR (${prWebUrl(prId)}) and retry completion.`
  );
  return { kind: 'blocked' };
}

/** Truncate a string for inclusion in a user-facing status message. */
function truncate(s: string, max: number): string {
  const t = s.trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

// ─── Legacy stubs — kept for routes compatibility ────────────────────────────

/**
 * No-op stub. Worktree architecture makes reopen a no-op.
 */
export async function handleTaskReopenGit(_task: Task): Promise<void> {
  // no-op: worktree persists until the task is cancelled/completed
}

/**
 * Manually switch a workspace to a task's branch.
 * With worktrees the branch is already isolated; just reports the status.
 */
export async function checkoutTaskBranch(task: Task): Promise<string> {
  if (!task.git_branch) throw new Error('No branch associated with this task');
  if (task.worktree_path) {
    return `Task branch \`${task.git_branch}\` is isolated in worktree \`${task.worktree_path}\`.`;
  }
  const dir = task.project_dir;
  if (!dir) throw new Error('No project directory for this task');
  const ws = task.workspace_name;
  const userId = task.user_id;
  const sshExec = (w: string, cmd: string, timeout?: number) => coderSsh(w, cmd, timeout, userId);
  const currentBranch = (await sshExec(ws, `cd ${shellEscape(dir)} && git rev-parse --abbrev-ref HEAD`, GIT_T_READ)).trim();
  if (currentBranch === task.git_branch) {
    return `Already on branch \`${task.git_branch}\``;
  }
  const status = await sshExec(ws, `cd ${shellEscape(dir)} && git status --porcelain`, GIT_T_READ);
  if (status.trim()) {
    await sshExec(ws, `cd ${shellEscape(dir)} && git stash push --include-untracked -m "auto-stash before switching to ${task.git_branch}"`, GIT_T_INDEX);
  }
  await sshExec(ws, `cd ${shellEscape(dir)} && git checkout ${shellEscape(task.git_branch)}`, GIT_T_INDEX);
  return `Switched to branch \`${task.git_branch}\``;
}

/**
 * Shell-escape a string for safe inclusion in a remote shell command.
 */
function shellEscape(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}
