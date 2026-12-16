/**
 * Worktree reaper: runs the REAL generated script against real throwaway
 * processes (sleep / node) living in a temp directory — no workspace, no ports,
 * nothing outside the temp dir is ever a candidate. Each test spawns processes
 * "inside the worktree" and "in the main checkout", runs the reap, and checks
 * exactly who survived.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'cpm-reaper-'));
process.env.DATABASE_PATH = join(dir, 'test.db');

let R: typeof import('./worktree-reaper.js');
let T: typeof import('./tasks.js');
let getDb: typeof import('../db/index.js').getDb;
let dbError: Error | null = null;

// Layout: <dir>/worktrees/task-a  (the worktree)
//         <dir>/worktrees/task-a-sibling  (shares the worktree's name as a prefix)
//         <dir>/main  (the "main checkout" with its own dev server)
const worktree = join(dir, 'worktrees', 'task-a');
const nested = join(worktree, 'client', 'node_modules', '.bin');
const sibling = join(dir, 'worktrees', 'task-a-sibling');
const mainCheckout = join(dir, 'main');

before(async () => {
  for (const d of [nested, sibling, mainCheckout]) mkdirSync(d, { recursive: true });
  R = await import('./worktree-reaper.js');
  try {
    ({ getDb } = await import('../db/index.js'));
    T = await import('./tasks.js');
    getDb().prepare("INSERT INTO users (id, username) VALUES ('u', 'tester')").run();
  } catch (err) {
    dbError = err as Error; // better-sqlite3's native module may not be built in this checkout
  }
});

const spawned: ChildProcess[] = [];
after(() => {
  for (const p of spawned) { try { p.kill('SIGKILL'); } catch { /* gone */ } }
  rmSync(dir, { recursive: true, force: true });
});

/** Start a long-running process; resolves once it is really running. */
async function start(cmd: string, args: string[], cwd: string): Promise<ChildProcess> {
  const p = spawn(cmd, args, { cwd, stdio: 'ignore' });
  spawned.push(p);
  await new Promise<void>((resolve, reject) => { p.once('spawn', () => resolve()); p.once('error', reject); });
  return p;
}

const alive = (p: ChildProcess): boolean => {
  if (p.pid === undefined || p.exitCode !== null || p.signalCode !== null) return false;
  try { process.kill(p.pid, 0); return true; } catch { return false; }
};

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Wait for `p` to exit (children of this test process become zombies until reaped by node). */
async function gone(p: ChildProcess, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (!alive(p)) return true; await sleep(25); }
  return !alive(p);
}

function runReap(paths: string[], grace = 1): Promise<string> {
  return new Promise((resolve, reject) => {
    // The same `sh -c` line CPM would send over ssh, run from a neutral cwd.
    execFile('sh', ['-c', R.buildReapScript(paths, grace)], { cwd: tmpdir(), timeout: 30000 }, (err, stdout) => err ? reject(err) : resolve(stdout));
  });
}

// ---------------------------------------------------------------------------
// Process matching
// ---------------------------------------------------------------------------

test('stops a process running in the worktree root and one nested deep inside it', async () => {
  const atRoot = await start('sleep', ['300'], worktree);
  const deep = await start('sleep', ['300'], nested);
  const out = await runReap([worktree]);
  assert.ok(await gone(atRoot), 'process in the worktree root should be stopped');
  assert.ok(await gone(deep), 'process in a nested worktree directory should be stopped');
  assert.match(out, /reaped pid=\d+/);
});

test('leaves the main checkout\'s dev server and a sibling directory with the same name prefix alone', async () => {
  const mainServer = await start('sleep', ['300'], mainCheckout);
  const prefixSibling = await start('sleep', ['300'], sibling);
  const inWorktree = await start('sleep', ['300'], worktree);
  await runReap([worktree]);
  assert.ok(await gone(inWorktree));
  assert.ok(alive(mainServer), 'the main checkout\'s process must survive');
  assert.ok(alive(prefixSibling), '"task-a-sibling" is not inside "task-a" — whole path components only');
});

test('stops the whole process tree, including a child that moved out of the worktree', async () => {
  // The parent runs in the worktree; its child chdir's to the main checkout
  // before exec (as `npm run dev` → vite → esbuild children can).
  const parent = await start('sh', ['-c', `(cd ${mainCheckout} && exec sleep 300) & wait`], worktree);
  await sleep(300); // let the child start
  const bystander = await start('sleep', ['300'], mainCheckout);
  const sleepersInMain = () => new Promise<number>(r => execFile('sh', ['-c',
    `for d in /proc/[0-9]*; do [ "$(readlink $d/cwd 2>/dev/null)" = "${mainCheckout}" ] && tr '\\0' ' ' < $d/cmdline && echo; done`],
    (_e, so) => r(so.split('\n').filter(l => l.startsWith('sleep 300')).length)));
  const before = await sleepersInMain();
  await runReap([worktree]);
  assert.ok(await gone(parent), 'the parent in the worktree is stopped');
  assert.ok(alive(bystander), 'an unrelated process in the main checkout survives');
  // Exactly one process left the main checkout: the moved-out child.
  assert.equal(await sleepersInMain(), before - 1, 'the moved-out child went with its parent; nothing else did');
});

test('stops a process whose command line points into the worktree even though its cwd is elsewhere', async () => {
  // e.g. `node /wt/client/node_modules/.bin/vite` after the server chdir'd away.
  const byArg = await start('node', ['-e', 'setTimeout(()=>{},300000)', join(nested, 'vite')], mainCheckout);
  const byFlag = await start('node', ['-e', 'setTimeout(()=>{},300000)', `--root=${worktree}/client`], mainCheckout);
  const unrelated = await start('node', ['-e', 'setTimeout(()=>{},300000)', join(sibling, 'vite')], mainCheckout);
  await runReap([worktree]);
  assert.ok(await gone(byArg), 'a path argument inside the worktree matches');
  assert.ok(await gone(byFlag), '--flag=<path inside the worktree> matches');
  assert.ok(alive(unrelated), 'a path argument in a prefix-sharing sibling does not match');
});

test('force-kills a process that ignores SIGTERM after the grace period', async () => {
  const stubborn = await start('sh', ['-c', 'trap "" TERM; while :; do sleep 0.1; done'], worktree);
  await sleep(200);
  const t0 = Date.now();
  await runReap([worktree], 1);
  assert.ok(await gone(stubborn, 3000), 'SIGKILL follows the grace period');
  assert.ok(Date.now() - t0 >= 900, 'it waited for the grace period before SIGKILL');
});

test('does nothing, and succeeds, when nothing is running in the worktree', async () => {
  const out = await runReap([worktree]);
  assert.equal(out.trim(), '');
});

test('refuses to run for paths that are too broad or unsafe, so it can never widen to unrelated processes', async () => {
  const bystander = await start('sleep', ['300'], mainCheckout);
  for (const bad of ['/', '/home', '/home/coder', 'relative/path/x', '', '/a/b/../c', '/a/b/c/', "/a/b/c'; rm -rf /; '", '/a/b/$HOME']) {
    assert.equal(R.isSafeWorktreePath(bad), false, `unsafe: ${JSON.stringify(bad)}`);
    assert.equal(R.buildReapScript([bad]), 'true', `no script for ${JSON.stringify(bad)}`);
  }
  assert.equal(R.isSafeWorktreePath(worktree), true);
  await runReap(['/', '/home']);
  assert.ok(alive(bystander));
});

test('never reaps a task\'s main checkout, even if its worktree path points at (or above) it', () => {
  assert.equal(R.reapablePath({ worktree_path: '/home/coder/Project', project_dir: '/home/coder/Project' }), null);
  assert.equal(R.reapablePath({ worktree_path: '/home/coder/work', project_dir: '/home/coder/work/repo' }), null);
  assert.equal(R.reapablePath({ worktree_path: '/home/coder/.cpm/worktrees/task-1', project_dir: '/home/coder/Project' }), '/home/coder/.cpm/worktrees/task-1');
  assert.equal(R.reapablePath({ worktree_path: null, project_dir: '/home/coder/Project' }), null);
});

// ---------------------------------------------------------------------------
// Which tasks / when
// ---------------------------------------------------------------------------

function dbTest(name: string, fn: () => void | Promise<void>): void {
  test(name, async t => { if (dbError) return t.skip(`database unavailable: ${dbError.message.slice(0, 80)}`); await fn(); });
}

let n = 0;
function makeTask(ws: string, status: string, wt: string | null, opts: { deleted?: boolean } = {}) {
  const task = T.createTask({ workspaceId: `w-${ws}-${++n}`, workspaceName: ws, userId: 'u', username: 'tester', prompt: 'p' });
  T.updateTaskStatus(task.id, status);
  getDb().prepare('UPDATE tasks SET worktree_path = ?, project_dir = ? WHERE id = ?').run(wt, '/home/coder/main-repo', task.id);
  if (opts.deleted) T.deleteTask(task.id);
  return T.getTask(task.id)!;
}

const decodeScript = (cmd: string) => {
  const m = /^printf %s '([A-Za-z0-9+/=]+)' \| base64 -d \| sh$/.exec(cmd);
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : cmd;
};

dbTest('the startup sweep targets completed, cancelled and deleted tasks only — never working, queued or awaiting-feedback ones', async () => {
  const base = `/srv/wts/${randomUUID()}`;
  makeTask('sweep-ws', 'completed', `${base}/done`);
  makeTask('sweep-ws', 'cancelled', `${base}/cancelled`);
  makeTask('sweep-ws', 'awaiting_feedback', `${base}/deleted`, { deleted: true });
  makeTask('sweep-ws', 'working', `${base}/working`);
  makeTask('sweep-ws', 'queued', `${base}/queued`);
  makeTask('sweep-ws', 'awaiting_feedback', `${base}/awaiting`);
  makeTask('sweep-ws', 'completed', null); // worktree already removed
  const scripts: string[] = [];
  await R.sweepFinishedTaskWorktrees(
    () => async cmd => { scripts.push(decodeScript(cmd)); return ''; },
    async () => 'running',
  );
  const all = scripts.join('\n');
  for (const ok of ['done', 'cancelled', 'deleted']) assert.ok(all.includes(`'${base}/${ok}'`), `${ok} should be swept`);
  for (const no of ['working', 'queued', 'awaiting']) assert.ok(!all.includes(`${base}/${no}`), `${no} must not be swept`);
});

dbTest('the startup sweep skips workspaces that are stopped or unknown, so it never wakes one up', async () => {
  const base = `/srv/wts/${randomUUID()}`;
  makeTask('down-ws', 'completed', `${base}/a`);
  makeTask('unknown-ws', 'completed', `${base}/b`);
  makeTask('up-ws', 'completed', `${base}/c`);
  const touched: string[] = [];
  await R.sweepFinishedTaskWorktrees(
    task => async () => { touched.push(task.workspace_name); return ''; },
    async task => task.workspace_name === 'down-ws' ? 'down' : task.workspace_name === 'unknown-ws' ? 'unknown' : 'running',
  );
  assert.ok(touched.includes('up-ws'));
  assert.ok(!touched.includes('down-ws'));
  assert.ok(!touched.includes('unknown-ws'));
});

dbTest('ending a task reaps its worktree; a failing workspace never blocks completion', async () => {
  const task = makeTask('end-ws', 'completed', `/srv/wts/${randomUUID()}/t`);
  const seen: string[] = [];
  const n1 = await R.reapTaskWorktree(task, async cmd => { seen.push(decodeScript(cmd)); return 'reaped pid=11\nreaped pid=12\n'; });
  assert.equal(n1, 2);
  assert.ok(seen[0].includes(`'${task.worktree_path}'`));
  const n2 = await R.reapTaskWorktree(task, async () => { throw new Error('ssh: workspace stopped'); });
  assert.equal(n2, 0, 'an ssh failure is swallowed (and logged), not thrown');
  const none = await R.reapTaskWorktree({ ...task, worktree_path: null }, async () => { throw new Error('should not be called'); });
  assert.equal(none, 0);
});
