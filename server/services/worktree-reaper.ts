/**
 * Stop everything still running inside a finished task's worktree.
 *
 * Agents start their own dev servers, watchers and test runners in the task
 * worktree to check their work, and nothing ever stopped them — on one
 * workspace they piled up to ~10 Vite servers and 19 GB of RAM. When a task is
 * completed, cancelled or deleted, this stops every process that belongs to it,
 * and nothing else.
 *
 * It is deliberately NOT run at the end of a turn: previews (CPM's and any the
 * agent started) must stay up between turns so the user can look at them.
 *
 * "Belongs to the worktree" means, for a process:
 *   - its cwd is the worktree or inside it, or
 *   - one of its command-line arguments is a path inside the worktree (or
 *     `--flag=<path inside>`), which catches `node /wt/node_modules/.bin/vite`
 *     even after it chdir'd elsewhere,
 * plus every descendant of such a process (npm → vite → esbuild).
 * Matching is by whole path component: `/a/wt` never matches `/a/wt-main`.
 * The main checkout is not inside the worktree, so it is never matched.
 *
 * The matching runs as POSIX sh over /proc (no ps/pkill/fuser/lsof needed —
 * many workspace images ship none). The script is base64-wrapped like the other
 * remote scripts so no quoting survives `coder ssh`.
 */
import { getDb } from '../db/index.js';
import type { Task } from './tasks.js';
import type { WorkspaceRunState } from './workspace-status.js';

export type ReapExec = (command: string, timeoutMs: number) => Promise<string>;

/** Seconds between SIGTERM and SIGKILL. */
export const REAP_GRACE_SECONDS = 3;

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Is this a worktree path we'd trust to kill by? Absolute, normalised, at least
 * three components deep, no shell/control characters. Anything shorter or
 * odd could widen the kill to unrelated processes.
 */
export function isSafeWorktreePath(p: string | null | undefined): p is string {
  if (!p || !p.startsWith('/') || p.length > 500) return false;
  if (/[\x00-\x1f\x7f'"\\$`*?]/.test(p)) return false;
  const parts = p.split('/');
  if (parts[0] !== '') return false;
  const comps = parts.slice(1);
  if (comps.length > 0 && comps[comps.length - 1] === '') return false; // trailing slash
  if (comps.length < 3) return false; // never `/`, `/home`, `/home/coder`
  return comps.every(c => c !== '' && c !== '.' && c !== '..');
}

/**
 * The paths we'd actually reap for a task: its worktree, unless that path is
 * (or contains) the task's project_dir — then it is the main checkout, not a
 * disposable worktree, and is never touched.
 */
export function reapablePath(task: Pick<Task, 'worktree_path' | 'project_dir'>): string | null {
  const wt = task.worktree_path;
  if (!isSafeWorktreePath(wt)) return null;
  const main = task.project_dir;
  if (main && (main === wt || main.startsWith(wt + '/'))) return null;
  return wt;
}

/**
 * Build the shell command that reaps every process inside any of `worktrees`.
 * Prints one `reaped pid=<n>` line per process it stopped. `extraProtectPids`
 * is for tests; production protects the script's own pid and its ancestors.
 */
export function buildReapScript(worktrees: string[], graceSeconds = REAP_GRACE_SECONDS): string {
  const safe = worktrees.filter(isSafeWorktreePath);
  if (safe.length === 0) return 'true';
  const list = safe.map(shq).join(' ');
  const script = `set +e
GRACE=${Math.max(0, Math.floor(graceSeconds))}
ME=$$
# Never kill ourselves or anything above us (the ssh session running this).
PROTECT=" "
p=$ME
while [ -n "$p" ] && [ "$p" -gt 1 ] 2>/dev/null; do
  PROTECT="$PROTECT$p "
  p=$(awk '{s=$0; sub(/^.*\\) /,"",s); split(s,f," "); print f[2]}' /proc/$p/stat 2>/dev/null)
done

# pid ppid for every process.
TREE=$(awk '{s=$0; sub(/^.*\\) /,"",s); split(s,f," "); n=FILENAME; sub(/^\\/proc\\//,"",n); sub(/\\/stat$/,"",n); print n, f[2]}' /proc/[0-9]*/stat 2>/dev/null)

# Does path/args in $1 (newline separated) fall inside worktree $2?
# Whole-component match: the path itself, or path followed by "/".
inside() {
  printf '%s\\n' "$1" | awk -v wt="$2" '
    { a=$0
      if (a==wt || index(a, wt "/")==1) { found=1; exit }
      i=index(a, "=" wt)
      if (i>0) { r=substr(a, i+1+length(wt), 1); if (r=="" || r=="/") { found=1; exit } }
    }
    END { exit found ? 0 : 1 }'
}

matches() {
  for d in /proc/[0-9]*; do
    pid=\${d#/proc/}
    case "$PROTECT" in *" $pid "*) continue;; esac
    hit=""
    cwd=$(readlink "$d/cwd" 2>/dev/null)
    args=$(tr '\\0' '\\n' < "$d/cmdline" 2>/dev/null)
    for wt in ${list}; do
      if [ -n "$cwd" ] && inside "$cwd" "$wt"; then hit=1; break; fi
      if [ -n "$args" ] && inside "$args" "$wt"; then hit=1; break; fi
    done
    [ -n "$hit" ] && echo "$pid"
  done
}

# Every matched pid plus all descendants, minus protected pids.
expand() {
  roots=$(matches | tr '\\n' ' ')
  [ -z "$roots" ] && return 0
  printf '%s\\n' "$TREE" | awk -v roots="$roots" -v prot="$PROTECT" '
    BEGIN { n=split(roots, r, " "); for (i=1;i<=n;i++) want[r[i]]=1
            m=split(prot, q, " "); for (i=1;i<=m;i++) deny[q[i]]=1 }
    { kids[$2]=kids[$2] " " $1 }
    END {
      for (k in want) stack[++sp]=k
      while (sp>0) { x=stack[sp--]; if (x in seen) continue; seen[x]=1
        c=split(kids[x], ch, " "); for (i=1;i<=c;i++) stack[++sp]=ch[i] }
      for (x in seen) if (!(x in deny)) print x
    }'
}

PIDS=$(expand)
[ -z "$PIDS" ] && exit 0
for pid in $PIDS; do kill -TERM "$pid" 2>/dev/null && echo "reaped pid=$pid"; done
i=0
while [ $i -lt $((GRACE * 5)) ]; do
  alive=""
  for pid in $PIDS; do kill -0 "$pid" 2>/dev/null && alive=1; done
  [ -z "$alive" ] && break
  sleep 0.2; i=$((i+1))
done
# Re-scan: a watcher may have respawned a child during the grace period.
for pid in $(expand) $PIDS; do kill -KILL "$pid" 2>/dev/null; done
exit 0`;
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  return `printf %s '${b64}' | base64 -d | sh`;
}

/** Stop everything inside one task's worktree. Returns how many processes were stopped. */
export async function reapTaskWorktree(task: Pick<Task, 'id' | 'worktree_path' | 'project_dir'>, exec: ReapExec): Promise<number> {
  const wt = reapablePath(task);
  if (!wt) return 0;
  try {
    const out = await exec(buildReapScript([wt]), (REAP_GRACE_SECONDS + 15) * 1000);
    const n = out.split('\n').filter(l => l.startsWith('reaped pid=')).length;
    if (n > 0) console.log(`[worktree-reaper] stopped ${n} process(es) in the worktree of task ${task.id}`);
    return n;
  } catch (err) {
    // Never block completing/deleting on this — but don't hide it either.
    console.warn(`[worktree-reaper] could not reap task ${task.id}: ${(err as Error).message?.slice(0, 200)}`);
    return 0;
  }
}

/** Tasks that are over but still own a worktree on disk. */
export function listFinishedTasksWithWorktrees(): Task[] {
  return getDb().prepare(
    `SELECT * FROM tasks WHERE worktree_path IS NOT NULL
       AND (deleted_at IS NOT NULL OR status IN ('completed', 'cancelled'))`
  ).all() as Task[];
}

/**
 * Startup sweep: orphans from before this existed, or from a crash between
 * "task ended" and "cleanup ran". One call per workspace. A workspace that is
 * stopped or whose state is unknown is skipped — `coder ssh` would start it.
 */
export async function sweepFinishedTaskWorktrees(
  execFor: (task: Task) => ReapExec,
  workspaceState: (task: Task) => Promise<WorkspaceRunState>,
): Promise<number> {
  const groups = new Map<string, { sample: Task; paths: string[] }>();
  for (const task of listFinishedTasksWithWorktrees()) {
    const wt = reapablePath(task);
    if (!wt) continue;
    const key = `${task.user_id}\0${task.workspace_name}`;
    const g = groups.get(key) ?? { sample: task, paths: [] };
    g.paths.push(wt);
    groups.set(key, g);
  }
  let total = 0;
  for (const { sample, paths } of groups.values()) {
    const state = await workspaceState(sample).catch((): WorkspaceRunState => 'unknown');
    if (state !== 'running') continue;
    // Chunk so the command line stays well under ARG_MAX.
    for (let i = 0; i < paths.length; i += 40) {
      try {
        const out = await execFor(sample)(buildReapScript(paths.slice(i, i + 40)), (REAP_GRACE_SECONDS + 30) * 1000);
        total += out.split('\n').filter(l => l.startsWith('reaped pid=')).length;
      } catch (err) {
        console.warn(`[worktree-reaper] startup sweep failed on ${sample.workspace_name}: ${(err as Error).message?.slice(0, 200)}`);
      }
    }
  }
  if (total > 0) console.log(`[worktree-reaper] startup sweep stopped ${total} orphaned process(es)`);
  return total;
}
