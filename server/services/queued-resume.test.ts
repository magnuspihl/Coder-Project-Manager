/**
 * What the queue does with a task whose Claude session has already run: it must
 * RESUME that session with the text it was queued with, in the task's own
 * worktree — never replay the original prompt as a brand-new task. (On
 * 2026-12-23 two woken tasks lost a race for the last slot and died of exactly
 * that: "Session ID … is already in use".)
 *
 * End to end apart from Claude itself: a temporary database, the real HTTP and
 * MCP routes, a real temporary git repo with real worktrees, and a fake `claude`
 * on PATH that records how it was launched and enforces the CLI's own session
 * rules (`--session-id` refuses an existing session, `--resume` a missing one).
 * Preview/port commands are stubbed so nothing outside the temp dir is touched.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from './tasks.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cpm-queued-resume-')));
const home = join(dir, 'home');
const bin = join(home, '.local', 'bin'); // where the launch command looks for `claude`
const record = join(dir, 'record');
const findGate = join(dir, 'find-gate');
const silent = join(dir, 'silent'); // while this exists, the fake Claude ends its turn without answering
const repo = join(dir, 'repo');
process.env.DATABASE_PATH = join(dir, 'test.db');
process.env.CODER_WORKSPACE_NAME = 'local-ws';
process.env.CPM_PORT_RANGE_START = '47000';
process.env.CPM_TASK_POLL_INTERVAL_MS = '100';
process.env.CPM_WORKTREE_BASE = join(dir, 'worktrees');
process.env.CPM_CHECKPOINTS_BASE = join(dir, 'checkpoints');
process.env.HOME = home;
process.env.FAKE_CLAUDE_RECORD = record;
process.env.FAKE_CLAUDE_SILENT = silent;
process.env.FAKE_FIND_GATE = findGate;
process.env.PATH = `${bin}:${process.env.PATH}`;
// Never stage this machine's real MCP credentials for a fake launch.
for (const k of Object.keys(process.env)) if (/^(CPM_(MEMORY|MIDJOURNEY|MESHY)_|MJ_)/.test(k)) delete process.env[k];

const FAKE_CLAUDE = `#!/bin/bash
while [ $# -gt 0 ]; do case "$1" in
  -p) prompt="$2"; shift 2;;
  --resume|--session-id) mode="$1"; sid="$2"; shift 2;;
  *) shift;;
esac; done
[ -z "$sid" ] && exit 1   # e.g. the background title generator
rec="$FAKE_CLAUDE_RECORD/$sid"; mkdir -p "$rec"
n=$(ls "$rec" | grep -c '\\.done$')
printf %s "$mode" > "$rec/$n.mode"; printf %s "$prompt" > "$rec/$n.prompt"; pwd > "$rec/$n.cwd"
session="$HOME/.claude/projects/$(pwd | sed 's/[^a-zA-Z0-9]/-/g')/$sid.jsonl"
code=0
if [ "$mode" = --session-id ] && [ -e "$session" ]; then echo "Error: Session ID $sid is already in use."; code=1
elif [ "$mode" = --resume ] && [ ! -e "$session" ]; then echo "No conversation found with session ID: $sid"; code=1
else
  mkdir -p "$(dirname "$session")"; echo '{}' >> "$session"
  [ -e "$FAKE_CLAUDE_SILENT" ] && { touch "$rec/$n.done"; exit 0; }
  echo '{"type":"assistant","message":{"content":[{"type":"text","text":"turn '$n' done"}]}}'
  echo '{"type":"result","is_error":false,"result":"turn '$n' done"}'
  touch "$rec/$n.done"; sleep 1; exit 0   # like the real CLI, exits a moment after its result
fi
touch "$rec/$n.done"
exit $code
`;
// Lets a test hold a launch inside its own preparation (the session lookup).
const FAKE_FIND = `#!/bin/bash
if [ -e "$FAKE_FIND_GATE" ]; then touch "$FAKE_FIND_GATE.reached"; while [ -e "$FAKE_FIND_GATE" ]; do sleep 0.02; done; fi
exec /usr/bin/find "$@"
`;

let T: typeof import('./tasks.js');
let C: typeof import('./claude.js');
let getDb: typeof import('../db/index.js').getDb;
let loadError: Error | null = null;
let server: Server;
let base = '';
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();

before(async () => {
  mkdirSync(bin, { recursive: true });
  mkdirSync(record);
  for (const [name, body] of [['claude', FAKE_CLAUDE], ['find', FAKE_FIND], ['coder', '#!/bin/sh\nexit 1\n']]) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(home, '.gitconfig'), '[user]\n\temail = t@example.com\n\tname = t\n[init]\n\tdefaultBranch = main\n');
  execFileSync('git', ['init', '-q', '--bare', join(dir, 'origin.git')]);
  execFileSync('git', ['clone', '-q', join(dir, 'origin.git'), repo], { stdio: 'pipe' });
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  try {
    ({ getDb } = await import('../db/index.js'));
    T = await import('./tasks.js');
    C = await import('./claude.js');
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
    server.keepAliveTimeout = 120_000; // never reset a pooled socket just as a slow test reuses it
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  } catch (err) {
    loadError = err as Error; // e.g. better-sqlite3's native module isn't built in this checkout
  }
});
after(() => {
  server?.close();
  server?.closeAllConnections();
  if (!loadError) {
    for (const { id } of getDb().prepare('SELECT id FROM tasks').all() as Array<{ id: string }>) {
      for (const ext of ['jsonl', 'exit', 'jsonl.prev', 'exit.prev']) rmSync(`/tmp/cpm-task-${id}.${ext}`, { force: true });
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

const dbTest = (name: string, fn: () => Promise<void>) =>
  test(name, { timeout: 120_000 }, async t => { if (loadError) return t.skip(`database unavailable: ${loadError.message.slice(0, 80)}`); await fn(); });

// ─── Helpers ────────────────────────────────────────────────────────────────

const ORIGINAL = 'ORIGINAL PROMPT: build the whole thing';

async function until<T>(what: string, probe: () => T | undefined | null | false, ms = 40_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}

interface Launch { mode: string; prompt: string; cwd: string }
function launches(sessionId: string): Launch[] {
  const d = join(record, sessionId);
  if (!existsSync(d)) return [];
  const read = (n: number, ext: string) => readFileSync(join(d, `${n}.${ext}`), 'utf8').trim();
  return readdirSync(d).filter(f => f.endsWith('.done')).map((_, n) => ({ mode: read(n, 'mode'), prompt: read(n, 'prompt'), cwd: read(n, 'cwd') }));
}
const task = (id: string): Task => T.getTask(id)!;
const systemText = (id: string) => T.getMessages(id).filter(m => m.role === 'system').map(m => m.content).join('\n');
/** The n-th launch of the task's current session, once the fake CLI has been run. */
const launchNo = (id: string, n: number) => until(`launch ${n} of the session`, () => launches(task(id).claude_session_id!)[n]);

/** Let the launched turn end the way it does in production: CPM's own output poller sees the result. */
const endTurn = (id: string) => until('the turn to settle', () => task(id).status !== 'working');

const newTask = (ws: string) => {
  const t = T.createTask({ workspaceId: ws, workspaceName: 'local-ws', userId: 'u', username: 'tester', prompt: ORIGINAL, projectDir: repo });
  return t.id;
};
/** A task whose first turn has really run: worktree, branch and session all exist. */
async function ranTask(ws: string): Promise<string> {
  const id = newTask(ws);
  await C.processQueue(ws);
  await launchNo(id, 0);
  await endTurn(id);
  assert.equal(task(id).status, 'awaiting_feedback');
  assert.ok(existsSync(task(id).worktree_path!));
  return id;
}
/** Another task on the workspace; it occupies a slot while `working`. */
function otherTask(ws: string, status: 'working' | 'awaiting_feedback'): string {
  const t = T.createTask({ workspaceId: ws, workspaceName: 'local-ws', userId: 'u', username: 'tester', prompt: 'other', projectDir: repo });
  getDb().prepare("UPDATE tasks SET worktree_path = '/nonexistent' WHERE id = ?").run(t.id);
  T.updateTaskStatus(t.id, status);
  return t.id;
}
const setLimit = (ws: string, n: number) =>
  getDb().prepare('INSERT INTO workspace_settings (workspace_id, max_concurrent) VALUES (?, ?) ON CONFLICT(workspace_id) DO UPDATE SET max_concurrent = excluded.max_concurrent').run(ws, n);
const armWake = (id: string, note: string) => T.setTaskWake(id, new Date(Date.now() - 1000).toISOString(), note, null);

async function post(path: string, body: unknown = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: 'session_id=sess' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
async function mcp(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', cookie: 'session_id=sess' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const raw = await res.text();
  const { result } = JSON.parse(raw.split('\n').find(l => l.startsWith('data: '))?.slice(6) ?? raw);
  return { isError: !!result.isError, text: result.content[0].text };
}

/** The one thing every resume must be: this session, this worktree, no complaints, not the original prompt. */
function assertResumed(id: string, l: Launch, prompt: RegExp): void {
  assert.equal(l.mode, '--resume');
  assert.match(l.prompt, prompt);
  assert.doesNotMatch(l.prompt, /ORIGINAL PROMPT/);
  assert.equal(l.cwd, task(id).worktree_path);
  assert.doesNotMatch(systemText(id), /could not create git worktree|main workspace directory/);
}

/** Wake a task that passes the poller's slot check, then loses the slot while waiting for the workspace lock. */
async function loseSlotBeforeLock(ws: string, id: string, rival: string): Promise<void> {
  let release!: () => void;
  const slowLaunch = C.withWorkspaceLock(ws, () => new Promise<void>(r => { release = r; }));
  const woken = C.processPendingWakes();
  await until('the wake to be taken', () => /Automatic wake-up 1\//.test(systemText(id)));
  T.updateTaskStatus(rival, 'working'); // the slow launch commits its slot
  release();
  await Promise.all([slowLaunch, woken]);
  assert.equal(task(id).status, 'queued');
  assert.equal(launches(task(id).claude_session_id!).length, 1, 'nothing is launched without a slot');
}

// ─── The incident ───────────────────────────────────────────────────────────

dbTest('a wake-up that loses its slot while waiting resumes the same session with the wake-up text, in its own worktree, once a slot frees', async () => {
  const ws = 'w-lost-slot';
  const id = await ranTask(ws);
  setLimit(ws, 1);
  const rival = otherTask(ws, 'awaiting_feedback');
  armWake(id, 'read /tmp/bound1.log');
  await loseSlotBeforeLock(ws, id, rival);

  T.updateTaskStatus(rival, 'awaiting_feedback');
  await C.processQueue(ws);
  assertResumed(id, await launchNo(id, 1), /Automatic wake-up from CPM[\s\S]*read \/tmp\/bound1\.log/);
  await endTurn(id); // the point where the incident's tasks failed
  assert.equal(task(id).status, 'awaiting_feedback', systemText(id));
});

dbTest('"Wake now" on a workspace at its limit queues the task and later resumes it with the wake-up text', async () => {
  const ws = 'w-wake-now';
  const id = await ranTask(ws);
  setLimit(ws, 1);
  const rival = otherTask(ws, 'working');
  T.setTaskWake(id, new Date(Date.now() + 3_600_000).toISOString(), 'check the render', null);
  assert.equal((await post(`/tasks/${id}/wake`)).status, 200);
  await until('the wake to be queued', () => task(id).status === 'queued');

  T.updateTaskStatus(rival, 'awaiting_feedback');
  await C.processQueue(ws);
  assertResumed(id, await launchNo(id, 1), /the user asked to check now[\s\S]*check the render/);
  await endTurn(id);
});

dbTest('a wake-up that loses its slot during its own launch preparation is queued with its text, not dropped', async () => {
  const ws = 'w-lost-late';
  const id = await ranTask(ws);
  setLimit(ws, 1);
  const rival = otherTask(ws, 'awaiting_feedback');
  armWake(id, 'late loser');
  writeFileSync(findGate, '');
  const woken = C.processPendingWakes();
  await until('the launch to be under way', () => existsSync(`${findGate}.reached`));
  T.updateTaskStatus(rival, 'working'); // e.g. a manual review, which does not take the lock
  rmSync(findGate);
  await woken;
  assert.equal(task(id).status, 'queued');

  T.updateTaskStatus(rival, 'awaiting_feedback');
  await C.processQueue(ws);
  assertResumed(id, await launchNo(id, 1), /late loser/);
  await endTurn(id);
});

dbTest('a wake-up queued when CPM restarts is resumed with its text by the new CPM process', async () => {
  const ws = 'w-restart';
  const id = await ranTask(ws);
  setLimit(ws, 1);
  const rival = otherTask(ws, 'awaiting_feedback');
  armWake(id, 'survive the restart');
  await loseSlotBeforeLock(ws, id, rival);
  T.updateTaskStatus(rival, 'completed'); // no processQueue: this CPM "died" here

  // A genuinely new process, sharing only the database file with this one.
  const script = `
    const C = await import(${JSON.stringify(new URL('./claude.ts', import.meta.url).href)});
    C.setPreviewExecForTests(async () => '');
    await C.reconnectWorkingTasks();
    const { getTask } = await import(${JSON.stringify(new URL('./tasks.ts', import.meta.url).href)});
    while (getTask(${JSON.stringify(id)}).status === 'working') await new Promise(r => setTimeout(r, 50));
    process.exit(0);`;
  await new Promise<void>((resolve, reject) => execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
    { env: process.env, timeout: 90_000 }, (err, _out, stderr) => err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve()));
  assertResumed(id, await launchNo(id, 1), /survive the restart/);
  assert.equal(task(id).status, 'awaiting_feedback');
});

dbTest('a queued wake-up that the user cancels is gone: a later retry continues the session without the old wake-up text', async () => {
  const ws = 'w-cancel';
  const id = await ranTask(ws);
  setLimit(ws, 1);
  const rival = otherTask(ws, 'awaiting_feedback');
  armWake(id, 'STALE NUDGE');
  await loseSlotBeforeLock(ws, id, rival);
  assert.equal((await post(`/tasks/${id}/cancel`)).status, 200);
  T.updateTaskStatus(rival, 'awaiting_feedback');
  assert.equal((await post(`/tasks/${id}/retry`)).status, 200);
  const l = await launchNo(id, 1);
  assertResumed(id, l, /Continue where you left off/);
  assert.doesNotMatch(l.prompt, /STALE NUDGE/);
  await endTurn(id);
});

dbTest('compacting is refused while a wake-up is queued, so the wake-up text is not lost', async () => {
  const ws = 'w-compact';
  const id = await ranTask(ws);
  setLimit(ws, 1);
  const rival = otherTask(ws, 'awaiting_feedback');
  armWake(id, 'keep me');
  await loseSlotBeforeLock(ws, id, rival);
  assert.equal((await post(`/tasks/${id}/compact-session`)).status, 409);
  T.updateTaskStatus(rival, 'awaiting_feedback');
  await C.processQueue(ws);
  assertResumed(id, await launchNo(id, 1), /keep me/);
  await endTurn(id);
});

// ─── Other ways into the queue ──────────────────────────────────────────────

dbTest('a queued user reply resumes the session with the user\'s own text', async () => {
  const ws = 'w-reply';
  const id = await ranTask(ws);
  setLimit(ws, 1);
  const rival = otherTask(ws, 'working');
  assert.equal((await post(`/tasks/${id}/reply`, { message: 'make the button blue' })).body.task.status, 'queued');
  await C.processQueue(ws);
  assert.equal(launches(task(id).claude_session_id!).length, 1, 'held while the workspace is at its limit');
  T.updateTaskStatus(rival, 'awaiting_feedback');
  await C.processQueue(ws);
  assertResumed(id, await launchNo(id, 1), /^make the button blue$/);
  await endTurn(id);
});

dbTest('a user reply is still what the session receives when CPM notes and advisor messages follow it in the log', async () => {
  const ws = 'w-reply-notes';
  const id = await ranTask(ws);
  setLimit(ws, 1);
  const rival = otherTask(ws, 'working');
  // Replying to a task with a deferred completion appends a system note AFTER the reply.
  T.setPendingComplete(id, true);
  await post(`/tasks/${id}/reply`, { message: 'one more thing first' });
  assert.equal(T.getMessages(id).at(-1)!.role, 'system');
  getDb().prepare("INSERT INTO task_participants (id, task_id, workspace_id, workspace_name) VALUES ('p1', ?, 'x', 'advisor-ws')").run(id);
  T.addMessage(id, 'user', 'question for the advisor', { participantId: 'p1' });
  T.addMessage(id, 'assistant', 'advisor answer', { participantId: 'p1' });

  T.updateTaskStatus(rival, 'awaiting_feedback');
  await C.processQueue(ws);
  assertResumed(id, await launchNo(id, 1), /one more thing first$/);
  await endTurn(id);
});

dbTest('a task re-queued because CPM restarted mid-turn continues its session instead of replaying the original prompt', async () => {
  const ws = 'w-midturn';
  const id = await ranTask(ws);
  // Exactly what reconnectWorkingTasks leaves behind when the turn's process is gone.
  T.addMessage(id, 'system', 'Server restarted while this task was running. Re-queued for automatic retry.');
  T.updateTaskStatus(id, 'queued');
  await C.processQueue(ws);
  assertResumed(id, await launchNo(id, 1), /Continue where you left off/);
  await endTurn(id);
});

dbTest('a brand-new queued task starts a fresh session with its original prompt, even if an advisor has already spoken', async () => {
  const ws = 'w-new';
  setLimit(ws, 1);
  const rival = otherTask(ws, 'working');
  const id = newTask(ws);
  await C.processQueue(ws);
  assert.equal(task(id).status, 'queued');
  getDb().prepare("INSERT INTO task_participants (id, task_id, workspace_id, workspace_name) VALUES ('p2', ?, 'x', 'advisor-ws')").run(id);
  T.addMessage(id, 'assistant', 'advisor opinion', { participantId: 'p2' });
  T.addMessage(id, 'user', 'thanks, advisor', { participantId: 'p2' });

  T.updateTaskStatus(rival, 'awaiting_feedback');
  await C.processQueue(ws);
  const l = await launchNo(id, 0);
  assert.equal(l.mode, '--session-id');
  assert.match(l.prompt, /ORIGINAL PROMPT/);
  assert.equal(l.cwd, join(dir, 'worktrees', `task-${id}`));
  await endTurn(id);
});

dbTest('a task whose session was reset starts a fresh session with the continuation text, in its existing worktree', async () => {
  const ws = 'w-reset';
  const id = await ranTask(ws);
  const before = task(id).claude_session_id;
  setLimit(ws, 1);
  const rival = otherTask(ws, 'working');
  await post(`/tasks/${id}/reset-session`, { continuationPrompt: 'pick up from the notes file' });
  T.addMessage(id, 'system', 'a CPM note that lands while it waits');
  T.updateTaskStatus(rival, 'awaiting_feedback');
  await C.processQueue(ws);
  assert.notEqual(task(id).claude_session_id, before);
  const l = await launchNo(id, 0);
  assert.equal(l.mode, '--session-id');
  assert.match(l.prompt, /^pick up from the notes file$/);
  assert.equal(l.cwd, task(id).worktree_path);
  await endTurn(id);
});

dbTest('a first turn that ended without any answer is retried from the original prompt, in its existing worktree and without a session clash', async () => {
  const ws = 'w-no-answer';
  const id = newTask(ws);
  const firstSession = task(id).claude_session_id!;
  writeFileSync(silent, '');
  await C.processQueue(ws);
  await until('the first turn', () => launches(firstSession)[0]);
  rmSync(silent);
  const worktree = task(id).worktree_path!;
  writeFileSync(join(worktree, 'wip.txt'), 'half done');

  // CPM sees a turn without an answer and re-queues the task for an automatic retry.
  await until('the retry to launch', () => task(id).claude_session_id !== firstSession || launches(firstSession).length > 1);
  assert.notEqual(task(id).claude_session_id, firstSession, 'the first session id is taken on disk');
  const l = await launchNo(id, 0);
  assert.equal(l.mode, '--session-id');
  assert.match(l.prompt, /ORIGINAL PROMPT/);
  assert.equal(l.cwd, worktree);
  assert.ok(existsSync(join(worktree, 'wip.txt')), 'the worktree is reused as it was');
  assert.doesNotMatch(systemText(id), /could not create git worktree|main workspace directory/);
  await endTurn(id);
});

dbTest('review fixes reach the implementer on a workspace that runs one task at a time', async () => {
  const ws = 'w-review';
  const id = await ranTask(ws);
  setLimit(ws, 1);
  T.setTaskAutoReview(id, true);
  T.setActiveTaskTurnRole(id, 'reviewer');
  T.updateTaskStatus(id, 'working'); // the reviewer itself holds the only slot
  const turn = T.createTaskTurn({ taskId: id, role: 'reviewer' });
  C.routeVerifiedReview(task(id), turn.id, { outcome: 'fail', summary: 's', issues: [{ text: 'null deref in parse' }] }, 'opinion', [], null);
  const l = await launchNo(id, 1);
  assert.equal(l.mode, '--resume');
  assert.match(l.prompt, /null deref in parse/);
  T.setTaskAutoReview(id, false);
  await endTurn(id);
});

// ─── MCP replies to a failed task ───────────────────────────────────────────

dbTest('an MCP reply to a failed task resumes its session with the caller\'s message', async () => {
  const ws = 'w-mcp-failed';
  const id = await ranTask(ws);
  T.updateTaskStatus(id, 'failed', 'Claude exited with code 1');
  const res = await mcp('reply_to_task', { task_id: id, message: 'try again, carefully' });
  assert.equal(res.isError, false, res.text);
  assertResumed(id, await launchNo(id, 1), /^try again, carefully$/);
  await endTurn(id);
});

dbTest('an MCP reply to a failed task that never had a session is refused and changes nothing', async () => {
  const id = newTask('w-mcp-nosession');
  T.updateTaskStatus(id, 'failed', 'spawn_error');
  const count = T.getMessages(id).length;
  const res = await mcp('reply_to_task', { task_id: id, message: 'hello?' });
  assert.equal(res.isError, true);
  assert.equal(task(id).status, 'failed');
  assert.equal(T.getMessages(id).length, count);
});
