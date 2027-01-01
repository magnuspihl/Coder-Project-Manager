/**
 * Completing a task: the one way every completion goes — the REST route, the MCP
 * tool, and processQueue's flush of completions that had to wait.
 *
 * A completion takes many SSH round trips, so a second request for the same task
 * while one is running (or waiting for the workspace lock) is normal: a click in
 * the task view and another in the list. It JOINS the running attempt and gets
 * the same outcome. Only a request made after the outcome was reported starts a
 * new attempt.
 *
 * `tasks.completing_since` tells every client that an attempt is running. The
 * attempt itself lives in this process, so a restart ends it — see
 * recoverInterruptedCompletions.
 */
import { getDb } from '../db/index.js';
import { endTaskCleanup, processQueue, withWorkspaceLock } from './claude.js';
import { handleTaskCompletionGit } from './git.js';
import { closeIssueForCompletedTask } from './github-issues.js';
import {
  addMessage, getCompletionBlocker, getPendingCompletionTask, getTask,
  setCompleting, setCompletionError, setPendingComplete, updateTaskStatus,
} from './tasks.js';

export type CompletionOutcome =
  | { code: 200 }
  /** Deferred until the task running in the main checkout finishes. */
  | { code: 202 }
  | { code: 400 | 404 | 409; error: string };

/** Who asked, for the provenance of the messages a completion writes. */
export interface CompletionActor { source?: string | null; clientLabel?: string | null }

const inFlight = new Map<string, Promise<CompletionOutcome>>();

const GENERIC_FAILURE = 'Cannot complete: see the task messages for the reason.';
export const COMPLETING_ERROR = 'This task is being completed right now. Wait until that has finished.';

function refusal(taskId: string): CompletionOutcome | null {
  const task = getTask(taskId);
  if (!task) return { code: 404, error: 'Task not found' };
  // A git-error failed task may be retried: whatever was in the way may be gone.
  const retryable = task.status === 'failed' && task.failed_reason === 'git_error';
  if (task.status !== 'awaiting_feedback' && !retryable) {
    return { code: 400, error: `Only tasks awaiting feedback can be completed (current status: ${task.status}).` };
  }
  return null;
}

/** Complete a task, or join the attempt that is already completing it. */
export function completeTask(taskId: string, actor: CompletionActor = {}): Promise<CompletionOutcome> {
  const running = inFlight.get(taskId);
  if (running) return running;

  const task = getTask(taskId);
  if (task?.status === 'completed') return Promise.resolve({ code: 200 });
  const refused = refusal(taskId);
  if (refused) return Promise.resolve(refused);

  return track(taskId, async () => {
    const outcome = await withWorkspaceLock(task!.workspace_id, () => attempt(taskId, actor));
    if (outcome.code === 200) {
      // Outside the lock (processQueue takes it) and in the background: the task
      // is already completed, so nobody needs to wait for these SSH round trips.
      void (async () => {
        await finishCompleted(taskId);
        await processQueue(task!.workspace_id);
      })().catch(err => console.error(`[complete] cleanup of ${taskId} failed: ${(err as Error)?.message?.slice(0, 200)}`));
    }
    return outcome;
  });
}

/**
 * Run the completions that were deferred and are no longer blocked. Called by
 * processQueue, which holds the workspace lock. A task somebody is completing by
 * request right now is left to that attempt (getPendingCompletionTask skips it).
 */
export async function flushPendingCompletions(workspaceId: string): Promise<void> {
  for (let task = getPendingCompletionTask(workspaceId); task; task = getPendingCompletionTask(workspaceId)) {
    const { id } = task;
    const outcome = await track(id, () => attempt(id, {}));
    // Whatever happened, it must not be picked up again without a new request.
    setPendingComplete(id, false);
    if (outcome.code === 200) await finishCompleted(id);
  }
}

/** Register the attempt so that others join it, and show it in the task data while it runs. */
function track(taskId: string, run: () => Promise<CompletionOutcome>): Promise<CompletionOutcome> {
  setCompletionError(taskId, null);
  setCompleting(taskId, true);
  const promise = (async (): Promise<CompletionOutcome> => {
    try {
      return await run();
    } catch (err) {
      const error = `Cannot complete: ${(err as Error)?.message || err}`;
      addMessage(taskId, 'system', error);
      setCompletionError(taskId, error);
      setPendingComplete(taskId, false);
      return { code: 409, error };
    } finally {
      inFlight.delete(taskId);
      setCompleting(taskId, false);
    }
  })();
  inFlight.set(taskId, promise);
  return promise;
}

/** One completion attempt. The caller holds the workspace lock. */
async function attempt(taskId: string, actor: CompletionActor): Promise<CompletionOutcome> {
  // The task may have changed while this waited for the lock.
  const refused = refusal(taskId);
  if (refused) return refused;
  const task = getTask(taskId)!;

  // Other working tasks don't matter as long as they run in their own worktree.
  // Only one running directly in the main checkout makes completion wait.
  const blocker = getCompletionBlocker(task);
  if (blocker) {
    if (!task.pending_complete) {
      setPendingComplete(taskId, true);
      addMessage(taskId, 'system', `Completion queued — will finalize after task "${blocker.title}" finishes, because it is running directly in the main checkout.`, actor);
    }
    return { code: 202 };
  }

  const allowed = await handleTaskCompletionGit(task);
  setPendingComplete(taskId, false);
  // 'git_error' first: it is a truthy string.
  if (allowed === 'git_error') updateTaskStatus(taskId, 'failed', 'git_error');
  if (allowed === true) {
    updateTaskStatus(taskId, 'completed');
    return { code: 200 };
  }
  // `false` is an intentional block (remote git disabled, uncommitted changes):
  // the task stays as it is so the user can commit and complete again.
  let error = getTask(taskId)?.completion_error;
  if (!error) setCompletionError(taskId, error = GENERIC_FAILURE);
  return { code: 409, error };
}

/** Close the linked GitHub issue (if any) and free the task's ports. The worktree is kept until the task is deleted. */
async function finishCompleted(taskId: string): Promise<void> {
  await closeIssueForCompletedTask(taskId).catch(() => {});
  const task = getTask(taskId);
  if (task) await endTaskCleanup(task).catch(() => {});
}

/**
 * Call once at startup. An attempt that was running when CPM stopped is gone, and
 * how far it got is unknown — so say so and let the user decide, rather than
 * leave the task "Completing…" forever. Completing again is safe: work that
 * already landed on the default branch is recognised and not merged twice.
 */
export function recoverInterruptedCompletions(): number {
  const rows = getDb().prepare('SELECT id, status FROM tasks WHERE completing_since IS NOT NULL').all() as Array<{ id: string; status: string }>;
  for (const { id, status } of rows) {
    setCompleting(id, false);
    if (status === 'completed') continue;
    const error = 'Cannot complete: CPM was restarted while this task was being completed, so it did not finish. Complete it again — anything that was already merged is not merged twice.';
    setPendingComplete(id, false);
    setCompletionError(id, error);
    addMessage(id, 'system', error);
  }
  return rows.length;
}
