import { useState } from 'react';
import { resolveGitIssues, type Task } from '../api/client';
import { completionFailureReason, type UnrecordedFailure } from '../utils/completionFailure';

/** The server's reason, with its `backticked` names shown as code. */
function Reason({ text }: { text: string }) {
  return <>{text.split(/`([^`\n]+)`/).map((part, i) => i % 2 ? <code key={i} className="font-mono">{part}</code> : part)}</>;
}

interface Props {
  task: Task;
  /** A failure the server did not record on the task, e.g. the request never reached it. */
  requestError?: UnrecordedFailure | null;
  completing: boolean;
  onRetry: () => void;
  /** The agent has been asked and the task has changed. */
  onResolving: () => void;
  /** On a task card: fewer lines, smaller buttons. */
  compact?: boolean;
}

/** Why completing a task failed, and what to do about it. The same in the list and in the task view. */
export default function CompletionFailure({ task, requestError, completing, onRetry, onResolving, compact }: Props) {
  const [asking, setAsking] = useState(false);
  const gitError = task.status === 'failed' && task.failed_reason === 'git_error';
  const reason = completionFailureReason(task, requestError);
  if (completing || !(gitError || (task.status === 'awaiting_feedback' && reason))) return null;

  const queued = !!task.pending_complete;
  const text = reason || 'The git operations failed when completing this task — see the conversation for details.';
  const askAgent = async () => {
    setAsking(true);
    try {
      await resolveGitIssues(task.id);
      onResolving();
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to ask the agent');
    } finally {
      setAsking(false);
    }
  };
  const size = compact ? 'text-xs px-2.5 py-1.5' : 'text-sm px-4 py-2';

  return (
    <div
      role="alert"
      data-testid="completion-failure"
      className={`text-orange-800 dark:text-orange-200 bg-orange-50 dark:bg-orange-900/20 border border-orange-300 dark:border-orange-700 rounded-md ${compact ? 'mt-2 p-2' : 'p-3'}`}
    >
      <div className={`font-medium ${compact ? 'text-xs' : 'text-sm'}`}>Not completed</div>
      <div
        className={`text-xs mt-0.5 whitespace-pre-wrap break-words ${compact ? 'line-clamp-4' : 'max-h-48 overflow-y-auto'}`}
        title={compact ? text : undefined}
      >
        <Reason text={text.replace(/^Cannot complete( automatically)?( —|:) /, '').replace(/^./, c => c.toUpperCase())} />
      </div>
      {gitError && (
        <div className="flex gap-2 flex-wrap mt-2">
          <button
            onClick={e => { e.stopPropagation(); void askAgent(); }}
            disabled={asking || queued}
            className={`${size} bg-orange-600 text-white rounded-md hover:bg-orange-700 disabled:opacity-50 transition-colors`}
            title="The agent merges the default branch, resolves the problem, runs the tests and commits. The task is then completed automatically."
          >
            {asking ? 'Asking the agent…' : 'Let the agent resolve it'}
          </button>
          <button
            onClick={e => { e.stopPropagation(); onRetry(); }}
            disabled={asking || queued}
            className={`${size} rounded-md border border-orange-300 dark:border-orange-700 hover:bg-orange-100 dark:hover:bg-orange-900/40 disabled:opacity-50 transition-colors`}
            title="Try the same again. After a merge conflict that only helps once the conflict has been resolved and committed on the task's branch."
          >
            {queued ? 'Completion queued…' : 'Retry completion'}
          </button>
        </div>
      )}
    </div>
  );
}
