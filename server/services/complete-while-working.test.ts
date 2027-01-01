/**
 * Completing a task while other tasks on the same workspace are still working.
 *
 * Real HTTP and MCP routes, a temporary database and a real git repo with real
 * worktrees; only `gh` is faked (its merge really lands on the temporary origin).
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cpm-complete-working-')));
const bin = join(dir, 'bin');
const repo = join(dir, 'repo');
const origin = join(dir, 'origin.git');
const failedFetches = join(dir, 'failed-fetches');
const realGit = execFileSync('which', ['git']).toString().trim();
process.env.DATABASE_PATH = join(dir, 'test.db');
process.env.CODER_WORKSPACE_NAME = 'local-ws';
process.env.CPM_PORT_RANGE_START = '47500';
process.env.CPM_WORKTREE_BASE = join(dir, 'worktrees');
process.env.CPM_CHECKPOINTS_BASE = join(dir, 'checkpoints');
process.env.HOME = dir;
process.env.PATH = `${bin}:${process.env.PATH}`;

const FAKE_GH = `#!/bin/bash
branch=$(git rev-parse --abbrev-ref HEAD); pr="${dir}/pr-$(basename "$branch")"
case "$2" in
  view) [ -e "$pr" ] || exit 1; echo '{"url":"https://example.test/pr/1","number":1,"state":"OPEN"}';;
  create) touch "$pr";;
  merge) t=$(mktemp -d "${dir}/merge-XXXX"); git clone -q "${origin}" "$t" && cd "$t" && git merge -q --no-ff --no-edit "origin/$branch" && git push -q origin main;;
esac
`;
// Real git, but notes every fetch that failed, so a test can tell the lock was hit.
const GIT_SHIM = `#!/bin/bash
"${realGit}" "$@"; code=$?
[ "$1" = fetch ] && [ $code -ne 0 ] && echo failed >> "${failedFetches}"
exit $code
`;

let T: typeof import('./tasks.js');
let C: typeof import('./claude.js');
let G: typeof import('./git.js');
let getDb: typeof import('../db/index.js').getDb;
let loadError: Error | null = null;
let server: Server;
let base = '';
const git = (cwd: string, ...args: string[]) => execFileSync(realGit, ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();

before(async () => {
  mkdirSync(bin);
  for (const [name, body] of [['gh', FAKE_GH], ['git', GIT_SHIM], ['coder', '#!/bin/sh\nexit 1\n'], ['claude', '#!/bin/sh\nexit 1\n']]) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(dir, '.gitconfig'), '[user]\n\temail = t@example.com\n\tname = t\n[init]\n\tdefaultBranch = main\n');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'pipe' });
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  try {
    ({ getDb } = await import('../db/index.js'));
    T = await import('./tasks.js');
    C = await import('./claude.js');
    G = await import('./git.js');
    C.setPreviewExecForTests(async () => '');
    const db = getDb();
    db.prepare("INSERT INTO users (id, username) VALUES ('u', 'tester')").run();
    db.prepare("INSERT INTO sessions (id, user_id, coder_access_token, expires_at) VALUES ('sess', 'u', 'tok', '2999-01-01T00:00:00Z')").run();
    const { default: express } = await import('express');
    const { default: cookieParser } = await import('cookie-parser');
    const { default: taskRoutes } = await import('../routes/tasks.js');
    const { requireAuth } = await import('../middleware/auth.js');
    const { handleMcpRequest } = await import('../mcp/index.js');
    const app = express();
    app.use(express.json(), cookieParser());
    app.use('/api', taskRoutes);
    app.post('/mcp', requireAuth, handleMcpRequest);
    await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', () => r()); });
    // The tests run git synchronously between requests. On a busy machine that outlasts the 5 s after which the
    // server drops an idle connection, and a request sent at that moment fails with ECONNRESET.
    server.keepAliveTimeout = 0;
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  } catch (err) {
    loadError = err as Error; // e.g. better-sqlite3's native module isn't built in this checkout
  }
});
after(() => {
  server?.close();
  server?.closeAllConnections();
  rmSync(dir, { recursive: true, force: true });
});

const dbTest = (name: string, fn: () => Promise<void>) =>
  test(name, { timeout: 60_000 }, async t => { if (loadError) return t.skip(`database unavailable: ${loadError.message.slice(0, 80)}`); await fn(); });

const newTask = (ws: string) =>
  T.createTask({ workspaceId: ws, workspaceName: 'local-ws', userId: 'u', username: 'tester', prompt: 'do it', projectDir: repo });

/** A task in its own worktree, with one uncommitted file named `file`. */
async function worktreeTask(ws: string, status: string, file: string): Promise<string> {
  const t = newTask(ws);
  await G.handleTaskLaunchGit(t);
  assert.ok(t.worktree_path);
  writeFileSync(join(t.worktree_path, file), 'work\n');
  T.updateTaskStatus(t.id, status);
  return t.id;
}
/** A working task without a worktree: its agent runs in the main checkout. */
function mainCheckoutTask(ws: string): string {
  const t = newTask(ws);
  T.updateTaskStatus(t.id, 'working');
  return t.id;
}
const status = (id: string) => T.getTask(id)!.status;
const log = (id: string) => T.getMessages(id).map(m => m.content).join('\n');
const isOnOrigin = (file: string) => git(origin, 'ls-tree', '--name-only', 'main').split('\n').includes(file);
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', cookie: 'session_id=sess' };
const complete = (id: string) => fetch(`${base}/api/tasks/${id}/complete`, { method: 'POST', headers }).then(r => r.status);

dbTest('a task is completed and merged right away while another task is still working in its own worktree', async () => {
  const other = await worktreeTask('w1', 'working', 'other1.txt');
  const id = await worktreeTask('w1', 'awaiting_feedback', 'done1.txt');
  assert.equal(await complete(id), 200, log(id));
  assert.equal(status(id), 'completed');
  assert.ok(isOnOrigin('done1.txt'));
  assert.equal(status(other), 'working');
  assert.equal(readFileSync(join(T.getTask(other)!.worktree_path!, 'other1.txt'), 'utf8'), 'work\n');
  assert.ok(!isOnOrigin('other1.txt'), "the working task's unfinished files are not shipped");
});

dbTest('completing through the MCP tool does not wait for another working task either', async () => {
  await worktreeTask('w2', 'working', 'other2.txt');
  const id = await worktreeTask('w2', 'awaiting_feedback', 'done2.txt');
  await fetch(`${base}/mcp`, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'complete_task', arguments: { task_id: id } } }),
  }).then(r => r.text());
  assert.equal(status(id), 'completed', log(id));
  assert.ok(isOnOrigin('done2.txt'));
});

dbTest('completion waits for a task running directly in the main checkout, and happens by itself once that task finishes', async () => {
  const other = mainCheckoutTask('w3');
  const id = await worktreeTask('w3', 'awaiting_feedback', 'done3.txt');
  assert.equal(await complete(id), 202);
  assert.match(log(id), /Completion queued/);
  await C.processQueue('w3'); // e.g. some third task was added meanwhile
  assert.equal(status(id), 'awaiting_feedback', 'still waiting');
  assert.ok(!isOnOrigin('done3.txt'));

  T.updateTaskStatus(other, 'awaiting_feedback');
  await C.processQueue('w3');
  assert.equal(status(id), 'completed', log(id));
  assert.ok(isOnOrigin('done3.txt'));
});

dbTest('completion succeeds when a working task briefly holds a git lock in the shared repository', async () => {
  await worktreeTask('w4', 'working', 'other4.txt');
  const id = await worktreeTask('w4', 'awaiting_feedback', 'done4.txt');
  // main moves on, so completion has to update origin/main — which is locked.
  const clone = join(dir, 'elsewhere');
  execFileSync(realGit, ['clone', '-q', origin, clone]);
  git(clone, 'commit', '-q', '--allow-empty', '-m', 'moved on');
  git(clone, 'push', '-q', 'origin', 'main');
  const lock = join(repo, '.git', 'refs', 'remotes', 'origin', 'main.lock');
  rmSync(failedFetches, { force: true });
  writeFileSync(lock, '');
  const timer = setInterval(() => {
    if (!existsSync(failedFetches)) return;
    rmSync(lock);
    clearInterval(timer); // once: the next lock of this name is git's own, and deleting that breaks its fetch
  }, 20);
  try {
    assert.equal(await complete(id), 200, log(id));
  } finally {
    clearInterval(timer);
  }
  assert.ok(existsSync(failedFetches), 'the lock was really hit');
  assert.ok(isOnOrigin('done4.txt'));
});
