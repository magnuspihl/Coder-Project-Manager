/**
 * What the agent is told by "Let the agent resolve it", after completing its task
 * failed on git. Pure — no DB, no IO.
 *
 * The reason is quoted because the agent cannot see it otherwise: CPM's own notes
 * are in the task's conversation, not in the agent's session.
 */
import type { Message, Task } from './tasks.js';

export function buildResolveGitPrompt(task: Pick<Task, 'completion_error'>, messages: Array<Pick<Message, 'role' | 'content'>>): string {
  // A task that failed before CPM stored the reason on it still has the note.
  const reason = task.completion_error
    ?? messages.filter(m => m.role === 'system' && /^(Cannot complete|Error: Git completion failed)/.test(m.content)).at(-1)?.content
    ?? 'No reason was recorded. Start with `git status` and `git log`.';
  return `CPM could not complete this task. This is what went wrong:

${reason.split('\n').map(l => `> ${l}`).join('\n')}

Please fix it, so that completing can succeed.

If it was a merge conflict: CPM undoes its own merge when it conflicts, so normally no merge is in progress and your last commit is intact. Check with \`git status\`, then:

1. If a merge is already in progress, finish that one. Otherwise fetch and merge the default branch into this task's branch yourself (the ref CPM named above, e.g. \`git fetch origin && git merge origin/main\`).
2. Resolve every conflict so that both sides keep working. Leave no conflict markers behind.
3. Run the tests that cover the files involved.
4. Commit the result.

If it was something else (a rejected push, a failing check, branch protection), fix the cause as far as you can from this worktree, run the relevant tests, and commit.

Do not push, and do not open or merge a pull request: when your turn ends, CPM completes the task by itself. If you cannot resolve it, or a conflict needs a decision from the user, do not commit a guess: undo your merge with \`git merge --abort\` and explain the problem. CPM then reports the failure again and merges nothing.`;
}
