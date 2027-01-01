/**
 * What a task's status means to the person looking at it. It differs from the
 * stored status in two cases: a task that is being completed right now, and
 * `awaiting_feedback` with a wake-up armed, which is asleep — the agent resumes
 * by itself, so it is not waiting for anybody.
 */
export function displayStatus(task: { status: string; wake_at?: string | null; completing_since?: string | null }): string {
  if (task.completing_since) return 'completing';
  return task.status === 'awaiting_feedback' && task.wake_at ? 'sleeping' : task.status;
}

export function statusLabel(displayed: string): string {
  if (displayed === 'completing') return 'Completing…';
  return displayed === 'sleeping' ? 'Sleeping' : displayed.replace('_', ' ');
}

/** Did the task just start needing the user? (What the chime announces.) */
export function startedNeedingUser(before: string | null | undefined, now: string): boolean {
  return !!before && before !== 'awaiting_feedback' && now === 'awaiting_feedback';
}

/** Tasks waiting for the user: `awaiting_feedback` minus the sleeping ones it includes. */
export function awaitingUserCount(counts: { awaiting_feedback: number; sleeping?: number }): number {
  return counts.awaiting_feedback - (counts.sleeping ?? 0);
}
