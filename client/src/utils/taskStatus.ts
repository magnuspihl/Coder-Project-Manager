/**
 * What a task's status means to the person looking at it. The one difference
 * from the stored status: `awaiting_feedback` with a wake-up armed is asleep —
 * the agent resumes by itself, so it is not waiting for anybody.
 */
export function displayStatus(task: { status: string; wake_at?: string | null }): string {
  return task.status === 'awaiting_feedback' && task.wake_at ? 'sleeping' : task.status;
}

export function statusLabel(displayed: string): string {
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
