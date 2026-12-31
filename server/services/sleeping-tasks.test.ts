/**
 * Sleeping tasks and who may end a turn.
 *
 * A turn that ends with a [WAKE] block leaves the task asleep, and the webhook
 * event has to say so at the moment it is recorded. And only the run a task is
 * working on may end its turn: neither the CLI's own housekeeping at the start of
 * a resumed session, nor anything left over from an interrupted run.
 *
 * End to end apart from Claude itself, like queued-resume.test.ts: temporary
 * database, real routes, real git worktrees, and a fake `claude` that plays a
 * script per launch. Wrappers around a few commands can hold the next call, so
 * each race is staged rather than hoped for.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from './tasks.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cpm-sleeping-')));
const home = join(dir, 'home');
const bin = join(home, '.local', 'bin');
const record = join(dir, 'record');
const plans = join(dir, 'plans');
const gates = join(dir, 'gates');
const holds = join(dir, 'holds');
const repo = join(dir, 'repo');
process.env.DATABASE_PATH = join(dir, 'test.db');
process.env.CODER_WORKSPACE_NAME = 'local-ws';
process.env.CPM_PORT_RANGE_START = '48000';
process.env.CPM_TASK_POLL_INTERVAL_MS = '100';
process.env.CPM_WORKTREE_BASE = join(dir, 'worktrees');
process.env.CPM_CHECKPOINTS_BASE = join(dir, 'checkpoints');
process.env.HOME = home;
Object.assign(process.env, { FAKE_RECORD: record, FAKE_PLANS: plans, FAKE_GATES: gates, FAKE_HOLDS: holds });
process.env.PATH = `${bin}:${process.env.PATH}`;
for (const k of Object.keys(process.env)) if (/^(CPM_(MEMORY|MIDJOURNEY|MESHY)_|MJ_)/.test(k)) delete process.env[k];

// Plays $FAKE_PLANS/<session>-<n>.sh for its n-th launch, or any.sh, or just answers.
const FAKE_CLAUDE = `#!/bin/bash
while [ $# -gt 0 ]; do case "$1" in
  -p) prompt="$2"; shift 2;;
  --resume|--session-id) sid="$2"; shift 2;;
  *) shift;;
esac; done
[ -z "$sid" ] && exit 1
rec="$FAKE_RECORD/$sid"; mkdir -p "$rec"
n=$(ls "$rec" | wc -l); printf %s "$prompt" > "$rec/$n"
session="$HOME/.claude/projects/$(pwd | sed 's/[^a-zA-Z0-9]/-/g')/$sid.jsonl"
mkdir -p "$(dirname "$session")"; echo '{}' >> "$session"
gate() { i=0; while [ ! -e "$FAKE_GATES/$1" ] && [ $i -lt 3000 ]; do sleep 0.02; i=$((i+1)); done; }
for plan in "$FAKE_PLANS/$sid-$n.sh" "$FAKE_PLANS/any.sh"; do [ -e "$plan" ] && { . "$plan"; exit 0; }; done
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"turn '$n' done"}]}}'
echo '{"type":"result","is_error":false,"num_turns":1,"result":"turn '$n' done"}'
`;
/** A command whose next call waits while its hold is on. `tail` reads first, so it returns what WAS there. */
const holdable = (name: string) => `#!/bin/bash
[ ${name} = mv ] && [ -e "$FAKE_HOLDS/mv-broken" ] && exit 1
out=""
if [ ${name} = tail ] && [ -e "$FAKE_HOLDS/tail-on-result" ]; then
  /usr/bin/tail "$@" > "$FAKE_HOLDS/tail.out"
  if ! grep -q '"type":"result"' "$FAKE_HOLDS/tail.out"; then exec cat "$FAKE_HOLDS/tail.out"; fi
  /usr/bin/rm "$FAKE_HOLDS/tail-on-result"; touch "$FAKE_HOLDS/tail"
fi
if /usr/bin/mv "$FAKE_HOLDS/${name}" "$FAKE_HOLDS/${name}.held" 2>/dev/null; then
  [ ${name} = tail ] && { out="$FAKE_HOLDS/tail.out"; /usr/bin/tail "$@" > "$out"; }
  touch "$FAKE_HOLDS/${name}.reached"
  while [ -e "$FAKE_HOLDS/${name}.held" ]; do sleep 0.02; done
fi
[ -n "$out" ] && exec cat "$out"
exec /usr/bin/${name} "$@"
`;

let T: typeof import('./tasks.js');
let C: typeof import('./claude.js');
let W: typeof import('./webhooks.js');
let getDb: typeof import('../db/index.js').getDb;
let loadError: Error | null = null;
let server: Server;
let base = '';
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();

before(async () => {
  for (const d of [bin, record, plans, gates, holds]) mkdirSync(d, { recursive: true });
  for (const [name, body] of [['claude', FAKE_CLAUDE], ['coder', '#!/bin/sh\nexit 1\n'], ...['tail', 'git', 'find', 'mv', 'rm', 'pkill'].map(n => [n, holdable(n)])]) {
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
    W = await import('./webhooks.js');
    C.setPreviewExecForTests(async () => '');
    getDb().prepare("INSERT INTO users (id, username) VALUES ('u', 'tester')").run();
    getDb().prepare("INSERT INTO sessions (id, user_id, coder_access_token, expires_at) VALUES ('sess', 'u', 'tok', '2999-01-01T00:00:00Z')").run();
    const { default: express } = await import('express');
    const { default: cookieParser } = await import('cookie-parser');
    const { default: taskRoutes } = await import('../routes/tasks.js');
    const app = express();
    app.use(express.json(), cookieParser());
    app.use('/api', taskRoutes);
    await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', () => r()); });
    server.keepAliveTimeout = 120_000;
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  } catch (err) {
    loadError = err as Error;
  }
});
after(() => {
  server?.close();
  server?.closeAllConnections();
  if (!loadError) {
    for (const { id } of getDb().prepare('SELECT id FROM tasks').all() as Array<{ id: string }>) {
      for (const f of readdirSync('/tmp').filter(f => f.startsWith(`cpm-task-${id}`))) rmSync(join('/tmp', f), { force: true });
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

const dbTest = (name: string, fn: () => Promise<void>) =>
  test(name, { timeout: 60_000 }, async t => { if (loadError) return t.skip(`database unavailable: ${loadError.message.slice(0, 80)}`); await fn(); });

// ─── Helpers ────────────────────────────────────────────────────────────────

const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until<T>(what: string, probe: () => T | undefined | null | false, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await pause(20);
  }
}
const task = (id: string): Task => T.getTask(id)!;
const sid = (id: string) => task(id).claude_session_id!;
const launches = (id: string): string[] => {
  const d = join(record, sid(id));
  return existsSync(d) ? readdirSync(d).map((_, n) => readFileSync(join(d, String(n)), 'utf8')) : [];
};
const messages = (id: string, role: string) => T.getMessages(id).filter(m => m.role === role).map(m => m.content).join('\n');
const statusEvents = (id: string) => W.listTaskEvents(id).filter(e => e.type === 'task.status_changed').map(e => e.data);
const lastEvent = (id: string) => W.listTaskEvents(id).at(-1)!;
const settled = (id: string) => until('the turn to settle', () => task(id).status !== 'working' && task(id).status !== 'queued');

const wakeBlock = (note = 'look at the log') => `Waiting.\n\n[WAKE]\n${JSON.stringify({ after: '20m', when_file: '/tmp/cpm-no-such-file', note })}\n[/WAKE]`;
const say = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const result = (text: string) => ({ type: 'result', subtype: 'success', is_error: false, num_turns: 2, result: text });
/** Recorded from Claude Code 2.1.358, resuming a session that was killed with a background command running. */
const HOUSEKEEPING = [
  { type: 'system', subtype: 'task_notification', task_id: 'bp147ujh2', status: 'stopped', reason: 'unfinished_at_resume', output_file: '', summary: "Background shell command didn't finish before the previous session ended" },
  { type: 'system', subtype: 'init' },
  { type: 'result', subtype: 'success', is_error: false, duration_api_ms: 0, num_turns: 0, stop_reason: null, total_cost_usd: 0.00007, origin: { kind: 'task-notification' }, result: '', duration_ms: 59, queued_turn_count: 0, result_index: 0 },
  { type: 'system', subtype: 'init' },
];

type Step = object | { gate: string } | { sh: string };
let gateNo = 0;
const newGate = () => `g${gateNo++}`;
const open = (gate: string) => writeFileSync(join(gates, gate), '');
const script = (steps: Step[]) => steps.map(s =>
  'gate' in s ? `gate ${s.gate}` : 'sh' in s ? s.sh : `cat <<'EVENT'\n${JSON.stringify(s)}\nEVENT`).join('\n');
/** Script the n-th launch (0-based) of the task's session. */
const plan = (id: string, n: number, steps: Step[]) => writeFileSync(join(plans, `${sid(id)}-${n}.sh`), script(steps));

const hold = (cmd: string) => writeFileSync(join(holds, cmd), '');
const held = (cmd: string) => until(`${cmd} to be held`, () => existsSync(join(holds, `${cmd}.reached`)));
const release = (cmd: string) => { rmSync(join(holds, `${cmd}.held`)); rmSync(join(holds, `${cmd}.reached`)); };

async function api(method: string, path: string, body: unknown = {}): Promise<number> {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: 'session_id=sess' }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
  await res.text();
  return res.status;
}
const reply = async (id: string, message: string) => assert.equal(await api('POST', `/tasks/${id}/reply`, { message }), 200);
const interrupt = async (id: string) => assert.equal(await api('POST', `/tasks/${id}/interrupt`), 200);

function newTask(ws: string): string {
  return T.createTask({ workspaceId: ws, workspaceName: 'local-ws', userId: 'u', username: 'tester', prompt: 'build it', projectDir: repo }).id;
}
/** A task whose first turn has run and ended. */
async function ranTask(ws: string): Promise<string> {
  const id = newTask(ws);
  await C.processQueue(ws);
  await settled(id);
  assert.equal(task(id).status, 'awaiting_feedback', messages(id, 'system'));
  return id;
}
/** Reply, and wait until the fake Claude has been started for it. */
async function startTurn(id: string, message: string): Promise<void> {
  const n = launches(id).length;
  await reply(id, message);
  await until(`launch ${n}`, () => launches(id).length > n);
}
const armDue = (id: string, note: string) => T.setTaskWake(id, new Date(Date.now() - 1000).toISOString(), note, null);

// ─── Asleep is told apart ───────────────────────────────────────────────────

function assertAsleep(id: string): void {
  const e = statusEvents(id).at(-1)!;
  assert.equal(e.new_status, 'awaiting_feedback');
  assert.equal(e.asleep, true);
  assert.ok(e.wake_at);
  assert.equal(e.wake_at, task(id).wake_at);
  assert.equal(e.wake_file, '/tmp/cpm-no-such-file');
}

dbTest('the event for a turn that ends with a wake-up says the task is asleep, until when, and which file wakes it', async () => {
  const id = await ranTask('w-asleep');
  plan(id, 1, [say(wakeBlock()), result(wakeBlock())]);
  await startTurn(id, 'go');
  await settled(id);
  assertAsleep(id);
});

dbTest('the event for a turn that simply ends says the task is not asleep, and so do all other status events', async () => {
  const id = await ranTask('w-finished');
  for (const e of statusEvents(id)) {
    assert.equal(e.asleep, false);
    assert.equal(e.wake_at, null);
    assert.equal(e.wake_file, null);
  }
  assert.equal(statusEvents(id).at(-1)!.new_status, 'awaiting_feedback');
});

dbTest('a turn that changed files, and is therefore checked after it ended, still reports that the task is asleep', async () => {
  const id = await ranTask('w-verified');
  plan(id, 1, [{ sh: 'echo x > new.txt' }, say(wakeBlock()), result(wakeBlock())]);
  await startTurn(id, 'go');
  await settled(id);
  assertAsleep(id);
});

dbTest('a turn whose process exits without a result event still reports that the task is asleep', async () => {
  const id = await ranTask('w-exit-only');
  plan(id, 1, [say(wakeBlock())]);
  await startTurn(id, 'go');
  await settled(id);
  assertAsleep(id);
});

dbTest('a turn that finishes while CPM is looking at its output is read to the end, wake-up included', async () => {
  const id = await ranTask('w-finish-mid-poll');
  const finish = newGate();
  plan(id, 1, [say('on it'), { gate: finish }, say(wakeBlock()), result(wakeBlock())]);
  await startTurn(id, 'go');
  await until('the turn to speak', () => /on it/.test(messages(id, 'assistant')));
  hold('tail');
  await held('tail');
  open(finish);
  await until('the exit code', () => existsSync(`/tmp/cpm-task-${id}.exit`));
  release('tail');
  await settled(id);
  assertAsleep(id);
});

const PASS = `Fine.\nREVIEW_DECISION: ${JSON.stringify({ outcome: 'pass', summary: 'ok', issues: [] })}`;

dbTest('with auto-review on, a sleeping task is reported asleep after its review passed', async () => {
  const id = await ranTask('w-reviewed');
  getDb().prepare('UPDATE tasks SET auto_review = 1 WHERE id = ?').run(id);
  plan(id, 1, [{ sh: 'echo x > new.txt' }, say(wakeBlock()), result(wakeBlock())]);
  writeFileSync(join(plans, 'any.sh'), script([say(PASS), result(PASS)]));
  try {
    await startTurn(id, 'go');
    await settled(id);
  } finally { rmSync(join(plans, 'any.sh')); }
  assert.equal(T.getLatestTaskTurn(id)!.role, 'reviewer', messages(id, 'system'));
  assertAsleep(id);
});

dbTest('a turn that ended while CPM was down keeps the wake-up it asked for', async () => {
  const id = await ranTask('w-recovered');
  T.updateTaskStatus(id, 'working');
  const turn = T.createTaskTurn({ taskId: id, role: 'implementer', claudeSessionId: sid(id) });
  writeFileSync(`/tmp/cpm-task-${id}.jsonl`, [say(wakeBlock()), result(wakeBlock())].map(e => JSON.stringify(e) + '\n').join(''));
  writeFileSync(`/tmp/cpm-task-${id}.exit`, `0 ${turn.id}\n`);
  await C.reconnectWorkingTasks();
  assertAsleep(id);
});

dbTest('sleeping tasks are counted separately, within the tasks awaiting feedback', async () => {
  const a = newTask('w-count'), b = newTask('w-count'), c = newTask('w-count');
  for (const id of [a, b, c]) T.updateTaskStatus(id, 'awaiting_feedback');
  T.setTaskWake(a, new Date(Date.now() + 60_000).toISOString(), null, null);
  const counts = T.getTaskCountsByWorkspace()['w-count'];
  assert.equal(counts.awaiting_feedback, 3);
  assert.equal(counts.sleeping, 1);
});

// ─── A pause is never silent, and a wake-up is not lost ─────────────────────

dbTest('reaching the cap on automatic wake-ups sends a task.wakes_paused event with the wake-up that was dropped', async () => {
  const id = await ranTask('w-cap');
  T.setTaskWake(id, new Date(Date.now() + 3_600_000).toISOString(), 'read the log', '/tmp/cpm-no-such-file');
  getDb().prepare('UPDATE tasks SET wake_count = 12 WHERE id = ?').run(id);
  await C.processPendingWakes();
  const e = lastEvent(id);
  assert.equal(e.type, 'task.wakes_paused');
  assert.equal(e.data.task_id, id);
  assert.equal(e.data.workspace_name, 'local-ws');
  assert.equal(e.data.status, 'awaiting_feedback');
  assert.equal(e.data.wake_count, 12);
  assert.equal(e.data.wake_file, '/tmp/cpm-no-such-file');
  assert.equal(e.data.wake_note, 'read the log');
  assert.equal(task(id).wake_at, null);
  await C.processPendingWakes();
  assert.equal(lastEvent(id).id, e.id, 'it is sent once');
});

dbTest('a wake-up that cannot start its turn is tried again later instead of being dropped', async () => {
  const id = await ranTask('w-throws');
  armDue(id, 'retry me');
  getDb().exec('ALTER TABLE task_participants RENAME TO task_participants_gone');
  try { await C.processPendingWakes(); } finally { getDb().exec('ALTER TABLE task_participants_gone RENAME TO task_participants'); }
  assert.equal(launches(id).length, 1);
  assert.equal(task(id).status, 'awaiting_feedback');
  assert.ok(Date.parse(task(id).wake_at!) > Date.now() + 60_000);
  assert.match(messages(id, 'system'), /could not start the agent/);
  armDue(id, task(id).wake_note!);
  await C.processPendingWakes();
  await until('the retried wake-up', () => /retry me/.test(launches(id)[1] ?? ''));
  await settled(id);
});

dbTest('a wake-up stays armed until its turn has started, so a CPM that stops in between fires it again', async () => {
  const id = await ranTask('w-window');
  armDue(id, 'hold on');
  hold('find'); // the session lookup, early in the launch
  const woken = C.processPendingWakes();
  await held('find');
  assert.ok(task(id).wake_at);
  await C.processPendingWakes(); // an overlapping tick
  release('find');
  await woken;
  assert.equal(task(id).wake_at, null);
  await settled(id);
  assert.equal(launches(id).length, 2);
  assert.equal(messages(id, 'system').match(/Automatic wake-up/g)!.length, 1);
});

dbTest('compacting a sleeping task ends normally and leaves it asleep', async () => {
  const id = await ranTask('w-compact-sleep');
  T.setTaskWake(id, new Date(Date.now() + 3_600_000).toISOString(), 'later', '/tmp/cpm-no-such-file');
  // What `claude -p /compact` really answers: no text, no turns, no origin.
  plan(id, 1, [{ type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: '' }, { gate: 'never-opened-compact' }]);
  assert.equal(await api('POST', `/tasks/${id}/compact-session`), 200);
  await until('the compaction', () => launches(id).length === 2);
  await settled(id);
  open('never-opened-compact');
  assertAsleep(id);
});

dbTest('a due wake-up waits while the Claude process of the previous turn is still running', async () => {
  const id = await ranTask('w-linger');
  const bg = newGate();
  plan(id, 1, [say('done'), result('done'), { gate: bg }]);
  await startTurn(id, 'go');
  await settled(id);
  armDue(id, 'after the other one');
  await C.processPendingWakes();
  assert.equal(launches(id).length, 2, 'no second process on the same session');
  assert.ok(task(id).wake_at, 'and the wake-up is still armed');
  open(bg);
  await C.processPendingWakes();
  await until('the wake-up', () => /after the other one/.test(launches(id)[2] ?? ''));
  await settled(id);
});

// ─── Interrupt, then reply ──────────────────────────────────────────────────

/** The resumed turn must still be going — then end by its own result, with its wake-up read. */
async function assertStillWorkingThenSleeps(id: string, gate: string): Promise<void> {
  const before = statusEvents(id).length;
  await pause(600);
  assert.equal(task(id).status, 'working', messages(id, 'system'));
  assert.equal(statusEvents(id).length, before, 'no event while it works');
  open(gate);
  await settled(id);
  assertAsleep(id);
}
/** A task that was interrupted in the middle of a turn. */
async function interruptedTask(ws: string): Promise<string> {
  const id = await ranTask(ws);
  plan(id, 1, [say('on it'), { gate: 'never' }]);
  await startTurn(id, 'start');
  await until('the turn to speak', () => /on it/.test(messages(id, 'assistant')));
  await interrupt(id);
  assert.equal(task(id).status, 'awaiting_feedback');
  return id;
}

dbTest('after an interrupt and a reply, the empty result Claude Code sends first about a killed background command does not end the turn', async () => {
  const id = await interruptedTask('w-housekeeping');
  const work = newGate();
  plan(id, 2, [...HOUSEKEEPING, { gate: work }, say(wakeBlock()), result(wakeBlock())]);
  await startTurn(id, 'carry on');
  await until('CPM to read the first events', () => getDb().prepare("SELECT 1 FROM stream_log WHERE task_id = ? AND type = 'result'").get(id));
  await assertStillWorkingThenSleeps(id, work);
});

dbTest('a look at the interrupted run that comes back late does not end the turn started by the reply', async () => {
  const id = await ranTask('w-late-poll');
  const finish = newGate(), work = newGate();
  plan(id, 1, [say('on it'), { gate: finish }, result('old answer'), { gate: 'never' }]);
  await startTurn(id, 'start');
  await until('the turn to speak', () => /on it/.test(messages(id, 'assistant')));
  // A poll reads the old run's result, but is slow to return with it.
  writeFileSync(join(holds, 'tail-on-result'), '');
  open(finish);
  await held('tail');
  assert.equal(task(id).status, 'working');
  await interrupt(id);
  plan(id, 2, [{ gate: work }, say(wakeBlock()), result(wakeBlock())]);
  await startTurn(id, 'carry on');
  release('tail');
  await assertStillWorkingThenSleeps(id, work);
});

dbTest('checks still running for an interrupted turn do not end the turn started by the reply', async () => {
  const id = await ranTask('w-late-check');
  const work = newGate();
  plan(id, 1, [{ sh: 'touch "$FAKE_HOLDS/git"' }, say('old answer'), result('old answer')]);
  await startTurn(id, 'start');
  await held('git'); // CPM asks git whether the finished turn changed anything
  assert.equal(task(id).status, 'working');
  await interrupt(id);
  plan(id, 2, [{ gate: work }, say(wakeBlock()), result(wakeBlock())]);
  await startTurn(id, 'carry on');
  release('git');
  await assertStillWorkingThenSleeps(id, work);
});

dbTest('the verdict of an interrupted review does not end a later review of the same task', async () => {
  const id = await ranTask('w-late-review');
  getDb().prepare('UPDATE tasks SET auto_review = 1 WHERE id = ?').run(id);
  const second = newGate();
  plan(id, 1, [{ sh: 'echo x > new.txt' }, say('built'), result('built')]);
  const firstVerdict = newGate();
  writeFileSync(join(plans, 'any.sh'), script([{ gate: firstVerdict }, say(PASS), result(PASS)]));
  try {
    await startTurn(id, 'start');
    const first = await until('the first review', () => { const t = T.getLatestTaskTurn(id)!; return t.role === 'reviewer' && t; });
    // A poll reads the verdict, but is slow to return with it.
    writeFileSync(join(holds, 'tail-on-result'), '');
    open(firstVerdict);
    await held('tail');
    assert.equal(first.completed_at, null);
    await interrupt(id);
    writeFileSync(join(plans, 'any.sh'), script([{ gate: second }, say(PASS), result(PASS)]));
    plan(id, 2, [say('carried on'), result('carried on')]);
    writeFileSync(join(plans, `${first.claude_session_id}-1.sh`), script([{ gate: second }, say(PASS), result(PASS)]));
    await startTurn(id, 'carry on');
    const later = await until('the second review', () => { const t = T.getLatestTaskTurn(id)!; return t.role === 'reviewer' && t.id !== first.id && t; });
    release('tail');
    await pause(600);
    assert.equal(task(id).status, 'working', messages(id, 'system'));
    open(second);
    await settled(id);
    assert.ok(T.getTaskTurns(id).find(t => t.id === later.id)!.review_outcome, 'the later review gave its own verdict');
  } finally { rmSync(join(plans, 'any.sh'), { force: true }); }
});

dbTest('an exit code or output left by an older run does not end the current turn', async () => {
  const id = await ranTask('w-leftovers');
  const work = newGate();
  plan(id, 1, [{ gate: work }, say(wakeBlock()), result(wakeBlock())]);
  // The old output could not be moved away, and the new run is slow to start.
  writeFileSync(join(holds, 'mv-broken'), '');
  hold('rm');
  await reply(id, 'go');
  await held('rm');
  await pause(400);
  assert.equal(task(id).status, 'working', 'the old output is not taken for the new run’s');
  release('rm');
  rmSync(join(holds, 'mv-broken'));
  await until('the launch', () => launches(id).length === 2);
  writeFileSync(`/tmp/cpm-task-${id}.exit`, '0 11111111-2222-3333-4444-555555555555\n');
  await assertStillWorkingThenSleeps(id, work);
});

dbTest('the reply’s run starts only after the interrupted run has been killed, so it is not killed along with it', async () => {
  const id = await ranTask('w-kill-order');
  plan(id, 1, [say('on it'), { gate: 'never' }]);
  await startTurn(id, 'start');
  await until('the turn to speak', () => /on it/.test(messages(id, 'assistant')));
  hold('pkill');
  await interrupt(id);
  await held('pkill');
  await reply(id, 'carry on');
  await until('the launch to be under way', () => task(id).status === 'working');
  await pause(500);
  assert.equal(launches(id).length, 2);
  release('pkill');
  await until('the new run', () => launches(id).length === 3);
  await settled(id);
  assert.match(messages(id, 'assistant'), /turn 2 done/);
});

dbTest('interrupting a task that is still being launched means Claude is not started at all', async () => {
  const id = await ranTask('w-early-stop');
  hold('mv'); // archiving the previous output, just before the process is started
  await reply(id, 'go');
  await held('mv');
  assert.equal(task(id).status, 'working');
  await interrupt(id);
  release('mv');
  await pause(600);
  assert.equal(launches(id).length, 1);
  assert.equal(task(id).status, 'awaiting_feedback');
  await startTurn(id, 'now really');
  await settled(id);
});

test('Claude Code’s own housekeeping results are told apart from the answer to a prompt', () => {
  if (loadError) return;
  const is = C.isHousekeepingResult;
  assert.equal(is(HOUSEKEEPING[2]), true);
  assert.equal(is({ type: 'result', num_turns: 0, result: '', is_error: false }), true, 'an older CLI that sends no origin');
  assert.equal(is({ type: 'result', num_turns: 0, result: '', is_error: false }, true), false, 'a finished /compact');
  assert.equal(is(result('')), false, 'an answer without text');
  assert.equal(is({ type: 'result', num_turns: 0, result: 'Not logged in', is_error: true }), false, 'an error');
});
