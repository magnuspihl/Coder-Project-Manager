/**
 * Why a task's last completion failed, as shown in the list and the task view.
 *
 * The server records the reason on the task and clears it when it no longer
 * applies, so that is what counts. The client only remembers what the server
 * cannot know: a request that got no answer from it.
 */

/** A completion request that failed without the server recording why. */
export interface UnrecordedFailure {
  message: string;
  /** The task's `updated_at` when it was requested: any later version has moved on. */
  taskUpdatedAt: string;
}

/** What to remember of a failed completion request; null when the reason is on the task (409). */
export function unrecordedFailure(err: unknown, task: { updated_at: string }): UnrecordedFailure | null {
  if ((err as { status?: number } | null)?.status === 409) return null;
  return { message: err instanceof Error ? err.message : 'The request failed', taskUpdatedAt: task.updated_at };
}

export function completionFailureReason(
  task: { completion_error?: string | null; updated_at: string },
  unrecorded?: UnrecordedFailure | null,
): string | null {
  if (task.completion_error) return task.completion_error;
  return unrecorded?.taskUpdatedAt === task.updated_at ? unrecorded.message : null;
}
