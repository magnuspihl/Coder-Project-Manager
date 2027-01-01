/**
 * Finding and stopping a reviewer's processes, as shell scripts to run where they
 * live. Pure — no IO.
 *
 * A reviewer is recognised by its own launch: `claude … --session-id <id>` or
 * `--resume <id>`, and the shell around it that will write the exit code. Only
 * those (and what they started) match; something that merely mentions the session —
 * a `tail` of its transcript, say — does not. /proc is read directly because the
 * prompt comes before the session id on the command line and can be long enough for
 * `pgrep -f` not to see that far.
 */

import { shellQuote } from './test-runners.js';

const GONE = '@@CPM_REVIEWER_GONE@@';
const ALIVE = '@@CPM_REVIEWER_ALIVE@@';
const EXIT = '@@CPM_REVIEWER_EXIT@@';

/** Defines `reviewer_pids`. The `[x]` keeps the script's own command line from matching. */
function pidsFunction(sessionId: string): string {
  const sid = sessionId.replace(/[^a-zA-Z0-9-]/g, '');
  if (sid.length < 8) throw new Error('not a reviewer session id');
  // Arguments are separated by NUL in the claude process, by a space and quotes in the shell around it.
  const pattern = `(--session-id|--resume)[^A-Za-z0-9]{1,8}[${sid[0]}]${sid.slice(1)}`;
  return `reviewer_pids() { grep -laE -e ${shellQuote(pattern)} /proc/[0-9]*/cmdline 2>/dev/null | cut -d/ -f3; }`;
}

// Through `sh -c`: over ssh a script runs in the user's login shell, whichever that is.
const sh = (lines: string[]) => `sh -c ${shellQuote(lines.join('\n'))}`;

/** Stop every process of this reviewer session and wait until it is really gone. */
export function stopReviewerScript(sessionId: string): string {
  return sh([
    pidsFunction(sessionId),
    `tree() { for c in $(pgrep -P "$1"); do tree "$c"; done; echo "$1"; }`,
    `for p in $(for r in $(reviewer_pids); do tree "$r"; done | sort -u); do kill "$p" 2>/dev/null; done`,
    `i=0; while [ $i -lt 20 ] && [ -n "$(reviewer_pids)" ]; do sleep 0.25; i=$((i+1)); done`,
    `for p in $(reviewer_pids); do kill -9 "$p" 2>/dev/null; sleep 0.25; done`,
    `if [ -n "$(reviewer_pids)" ]; then echo ${ALIVE}; else echo ${GONE}; fi`,
  ]);
}

/** Whether a stopReviewerScript run confirmed that nothing is left. */
export const reviewerIsGone = (output: string): boolean => output.includes(GONE);

/** Is the reviewer running, and has it written an exit code? In that order, so one that ends in between is seen as ended. */
export function probeReviewerScript(sessionId: string, exitFile: string): string {
  return sh([
    pidsFunction(sessionId),
    `[ -n "$(reviewer_pids)" ] && echo ${ALIVE}`,
    `echo ${EXIT}; cat ${shellQuote(exitFile)} 2>/dev/null || echo RUNNING`,
  ]);
}

export function parseReviewerProbe(output: string): { alive: boolean; exit: string } {
  return { alive: output.includes(ALIVE), exit: output.split(EXIT)[1]?.trim() || 'RUNNING' };
}
