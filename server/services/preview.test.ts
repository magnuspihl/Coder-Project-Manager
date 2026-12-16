/**
 * CPM-managed task previews: CPM (not the agent) restarts a task's preview when
 * an implementer turn ends, fully detached, and never lets that hold up the turn.
 *
 * Runs against a real temporary database. Every remote call previews make goes
 * through a mocked exec (setPreviewExecForTests), and a fake `coder` that always
 * fails sits first on PATH so nothing else can reach a real workspace either.
 * Mocked workspaces answer the port probe as if something listens, so a
 * preview settles as running the way it would for real; the "Does the port
 * answer?" tests use the real scripts against a real listener instead.
 * One test runs the generated start/stop scripts for real with a `sleep` (no
 * server, no ports) to prove the start detaches and the stop kills the group.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'cpm-preview-'));
process.env.DATABASE_PATH = join(dir, 'test.db');
process.env.CODER_WORKSPACE_NAME = 'local-ws';
process.env.VSCODE_PROXY_URI = 'https://{{port}}--main--local-ws--magnus.coder.test';
process.env.CPM_PORT_RANGE_START = '47000';
// Probe fast; mocked workspaces answer the port probe like a listening server.
process.env.CPM_PREVIEW_HEALTHCHECK_MS = '5';
process.env.CPM_PREVIEW_PROBE_INTERVAL_MS = '5';
process.env.CPM_WORKTREE_BASE = join(dir, 'worktrees');
process.env.CPM_CHECKPOINTS_BASE = join(dir, 'checkpoints');
const bin = join(dir, 'bin');
mkdirSync(bin);
writeFileSync(join(bin, 'coder'), '#!/bin/sh\nexit 1\n');
chmodSync(join(bin, 'coder'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

let T: typeof import('./tasks.js');
let C: typeof import('./claude.js');
let P: typeof import('./preview.js');
let J: typeof import('./port-janitor.js');
let getDb: typeof import('../db/index.js').getDb;
let loadError: Error | null = null;

before(async () => {
  try {
    ({ getDb } = await import('../db/index.js'));
    T = await import('./tasks.js');
    C = await import('./claude.js');
    P = await import('./preview.js');
    J = await import('./port-janitor.js');
    getDb().prepare("INSERT INTO users (id, username) VALUES ('u', 'tester')").run();
  } catch (err) {
    loadError = err as Error; // e.g. better-sqlite3's native module isn't built in this checkout
  }
});
after(() => rmSync(dir, { recursive: true, force: true }));

function dbTest(name: string, fn: () => void | Promise<void>): void;
function dbTest(name: string, options: { timeout: number }, fn: () => void | Promise<void>): void;
function dbTest(name: string, a: { timeout: number } | (() => void | Promise<void>), b?: () => void | Promise<void>): void {
  const fn = typeof a === 'function' ? a : b!;
  const options = typeof a === 'function' ? {} : a;
  test(name, options, async t => { if (loadError) return t.skip(`database unavailable: ${loadError.message.slice(0, 80)}`); await fn(); });
}

/** The script inside a `printf %s '<b64>' | base64 -d | sh` command, decoded; other commands as-is. */
function decode(cmd: string): string {
  return cmd.split('; ').map(part => {
    const m = /^printf %s '([A-Za-z0-9+/=]+)' \| base64 -d \| sh$/.exec(part.trim());
    return m ? Buffer.from(m[1], 'base64').toString('utf8') : part;
  }).join('\n');
}

interface Call { workspace: string; command: string }

/** A mock remote exec that records calls and answers like a workspace whose preview answers on its port. */
function mockExec(opts: { packageJson?: string | null; start?: string; hang?: boolean; fail?: string } = {}) {
  const calls: Call[] = [];
  const restore = C.setPreviewExecForTests(async (workspace, command) => {
    const script = decode(command);
    calls.push({ workspace, command: script });
    if (opts.hang) return new Promise<string>(() => {});
    if (opts.fail) throw new Error(opts.fail);
    if (script.startsWith('cat ')) return opts.packageJson ?? '';
    if (script.includes('CPM_PREVIEW_CMD')) return opts.start ?? 'cpm-preview-started 4242';
    if (script.includes('kill -0 "$pid"')) return 'cpm-health: alive running open';
    return '';
  });
  return { calls, restore };
}

let wsCounter = 0;
function makeTask(fields: { status?: string; worktree?: string | null; projectDir?: string | null; port?: number | null; workspaceId?: string } = {}) {
  const workspaceId = fields.workspaceId ?? `w${++wsCounter}`;
  const task = T.createTask({ workspaceId, workspaceName: 'remote-ws', userId: 'u', username: 'tester', prompt: 'p' });
  T.updateTaskStatus(task.id, fields.status ?? 'awaiting_feedback');
  getDb().prepare('UPDATE tasks SET worktree_path = ?, project_dir = ?, port_range_start = ? WHERE id = ?')
    .run(fields.worktree === undefined ? '/wt/task' : fields.worktree,
      fields.projectDir === undefined ? '/home/coder/repo' : fields.projectDir,
      fields.port === undefined ? 47010 : fields.port, task.id);
  return T.getTask(task.id)!;
}

async function settled(taskId: string): Promise<import('./tasks.js').Task> {
  for (let i = 0; i < 200; i++) {
    const t = T.getTask(taskId)!;
    if (t.preview_status && t.preview_status !== 'starting') return t;
    await new Promise(r => setTimeout(r, 5));
  }
  return T.getTask(taskId)!;
}

const tick = () => new Promise(r => setImmediate(r));

// ---------------------------------------------------------------------------
// Auto-detection and working directory
// ---------------------------------------------------------------------------

test('auto-detects `npm run dev` when package.json has a dev script', () => {
  assert.equal(P.detectPreviewCommand(JSON.stringify({ scripts: { dev: 'vite', build: 'vite build' } })), 'npm run dev');
});

test('detects no preview when package.json has no dev script, is missing, or is not valid JSON', () => {
  assert.equal(P.detectPreviewCommand(JSON.stringify({ scripts: { start: 'node .', build: 'tsc' } })), null);
  assert.equal(P.detectPreviewCommand(JSON.stringify({ name: 'x' })), null);
  assert.equal(P.detectPreviewCommand(''), null);
  assert.equal(P.detectPreviewCommand(null), null);
  assert.equal(P.detectPreviewCommand('{ not json'), null);
});

test('runs the preview in the worktree, or in project_dir when the task has no worktree', () => {
  assert.equal(P.previewWorkDir({ worktree_path: '/wt/a', project_dir: '/repo' }), '/wt/a');
  assert.equal(P.previewWorkDir({ worktree_path: null, project_dir: '/repo' }), '/repo');
  assert.equal(P.previewWorkDir({ worktree_path: null, project_dir: null }), null);
});

dbTest('reads package.json from, and starts the preview in, the task worktree', async () => {
  const task = makeTask({ worktree: '/wt/one', projectDir: '/home/coder/repo' });
  const { calls, restore } = mockExec({ packageJson: '{"scripts":{"dev":"vite"}}' });
  try {
    C.firePreviewRestart(task.id);
    const t = await settled(task.id);
    assert.equal(t.preview_status, 'running');
    assert.equal(t.preview_command, 'npm run dev');
    assert.match(calls[0].command, /^cat '\/wt\/one\/package\.json'/);
    const start = calls.find(c => c.command.includes('CPM_PREVIEW_CMD'))!.command;
    assert.match(start, /cd '\/wt\/one'/);
    assert.match(start, /PORT=47010 CPM_PORT_RANGE="47010-47019"/);
    assert.match(start, /setsid/);
    assert.match(start, /AUTO_INSTALL=1/, 'an auto-detected npm run dev installs missing dependencies');
    assert.match(start, /nohup sh -c .* > '\/tmp\/cpm-preview-[0-9a-f-]+\.log' 2>&1 < \/dev\/null &/);
    assert.equal(calls.every(c => c.workspace === 'remote-ws'), true, 'everything runs on the task workspace');
  } finally { restore(); }
});

dbTest('falls back to project_dir for a task without a worktree (e.g. a repo that was empty at launch)', async () => {
  const task = makeTask({ worktree: null, projectDir: '/home/coder/fresh' });
  const { calls, restore } = mockExec({ packageJson: '{"scripts":{"dev":"next dev"}}' });
  try {
    C.firePreviewRestart(task.id);
    assert.equal((await settled(task.id)).preview_status, 'running');
    assert.match(calls[0].command, /^cat '\/home\/coder\/fresh\/package\.json'/);
    assert.match(calls.find(c => c.command.includes('CPM_PREVIEW_CMD'))!.command, /cd '\/home\/coder\/fresh'/);
  } finally { restore(); }
});

dbTest('the workspace preview command wins over auto-detection, and empty means auto-detect', async () => {
  const task = makeTask();
  P.setPreviewCommandSetting(task.workspace_id, 'npx vite --port $PORT --host');
  const { calls, restore } = mockExec({ packageJson: '{"scripts":{"dev":"vite"}}' });
  try {
    C.firePreviewRestart(task.id);
    const t = await settled(task.id);
    assert.equal(t.preview_command, 'npx vite --port $PORT --host');
    assert.equal(calls.some(c => c.command.startsWith('cat ')), false, 'no detection when a command is set');
    const start = calls.find(c => c.command.includes('CPM_PREVIEW_CMD'))!.command;
    assert.match(start, /CPM_PREVIEW_CMD='npx vite --port \$PORT --host'/);
    assert.match(start, /AUTO_INSTALL=0/, 'an explicit command never gets an automatic install');
  } finally { restore(); }
  assert.deepEqual(P.parsePreviewCommand('   '), { ok: true, value: null });
  assert.deepEqual(P.parsePreviewCommand('npm run dev\nrm -rf ~'), { ok: false, error: 'command must be a single line' });
});

dbTest('a project with no dev script and no setting gets no preview, and settings remember what detection found', async () => {
  const task = makeTask();
  const { calls, restore } = mockExec({ packageJson: '{"scripts":{"build":"tsc"}}' });
  try {
    C.firePreviewRestart(task.id);
    const t = await settled(task.id);
    assert.equal(t.preview_status, 'none');
    assert.equal(calls.some(c => c.command.includes('CPM_PREVIEW_CMD')), false, 'nothing is started');
    assert.deepEqual(P.getPreviewCommandSetting(task.workspace_id), { command: null, detected: null });
  } finally { restore(); }
  const other = makeTask();
  const m2 = mockExec({ packageJson: '{"scripts":{"dev":"vite"}}' });
  try {
    C.firePreviewRestart(other.id);
    await settled(other.id);
    assert.equal(P.getPreviewCommandSetting(other.workspace_id).detected, 'npm run dev');
  } finally { m2.restore(); }
});

// ---------------------------------------------------------------------------
// Never blocking the turn
// ---------------------------------------------------------------------------

dbTest('a hung workspace does not hold up the end of a turn: the task still moves to awaiting feedback', async () => {
  const task = makeTask({ status: 'working', worktree: null, projectDir: '/home/coder/repo' });
  T.addMessage(task.id, 'assistant', 'done');
  const { calls, restore } = mockExec({ hang: true }); // every remote call never returns
  try {
    C.finalizeTask(T.getTask(task.id)!, null);
    for (let i = 0; i < 20; i++) await tick();
    assert.equal(T.getTask(task.id)!.status, 'awaiting_feedback');
    assert.ok(calls.length > 0, 'the preview restart was started');
  } finally { restore(); }
});

dbTest('the preview restart call returns before any remote work has finished', async () => {
  const task = makeTask();
  const { restore } = mockExec({ hang: true });
  try {
    const result = C.firePreviewRestart(task.id) as unknown;
    assert.equal(result, undefined, 'fire-and-forget: nothing to await');
  } finally { restore(); }
});

dbTest('a preview that fails to start is recorded on the task without failing it', async () => {
  const task = makeTask();
  const { restore } = mockExec({ fail: 'exited with status 255: connection refused' });
  try {
    C.firePreviewRestart(task.id);
    const t = await settled(task.id);
    assert.equal(t.preview_status, 'failed');
    assert.match(t.preview_error ?? '', /connection refused/);
    assert.equal(t.status, 'awaiting_feedback');
  } finally { restore(); }
});

dbTest('a start that reports an error (e.g. a missing directory) shows as failed with the reason', async () => {
  const task = makeTask();
  P.setPreviewCommandSetting(task.workspace_id, 'npm run dev');
  const { restore } = mockExec({ start: 'cpm-preview-error: cannot cd to /wt/task' });
  try {
    C.firePreviewRestart(task.id);
    const t = await settled(task.id);
    assert.equal(t.preview_status, 'failed');
    assert.equal(t.preview_error, 'cannot cd to /wt/task');
  } finally { restore(); }
});

dbTest('a preview that crashes right after starting shows as failed, with the end of its log', async () => {
  const task = makeTask();
  P.setPreviewCommandSetting(task.workspace_id, 'npm run dev');
  const exec = async (command: string) => {
    const script = decode(command);
    if (script.includes('CPM_PREVIEW_CMD')) return 'cpm-preview-started 4242';
    if (script.includes('kill -0 "$pid"')) return "cpm-health: dead running\nError: Cannot find module 'vite'";
    return '';
  };
  const outcome = await P.restartTaskPreview(task.id, { exec, rangeSize: 10, healthCheckMs: 5, probeIntervalMs: 5 });
  assert.equal(outcome.status, 'starting');
  for (let i = 0; i < 100 && T.getTask(task.id)!.preview_status === 'starting'; i++) await new Promise(r => setTimeout(r, 5));
  const t = T.getTask(task.id)!;
  assert.equal(t.preview_status, 'failed');
  assert.match(t.preview_error ?? '', /exited shortly after starting[\s\S]*Cannot find module 'vite'/);
});

// ---------------------------------------------------------------------------
// verification_url
// ---------------------------------------------------------------------------

dbTest('sets the preview link from the task port, on the task workspace host', async () => {
  const task = makeTask({ port: 47030 });
  const { restore } = mockExec({ packageJson: '{"scripts":{"dev":"vite"}}' });
  try {
    C.firePreviewRestart(task.id);
    const t = await settled(task.id);
    assert.equal(t.verification_url, 'https://47030--main--remote-ws--magnus.coder.test');
  } finally { restore(); }
  // A URL the agent writes later does not replace the one CPM knows is right.
  T.addMessage(task.id, 'assistant', 'See https://5173--main--remote-ws--magnus.coder.test/page');
  assert.equal(T.getTask(task.id)!.verification_url, 'https://47030--main--remote-ws--magnus.coder.test');
});

dbTest('still picks the link up from the agent message when CPM manages no preview for the task', () => {
  const task = makeTask();
  T.addMessage(task.id, 'assistant', 'Open https://5173--main--remote-ws--magnus.coder.test/page to check');
  assert.equal(T.getTask(task.id)!.verification_url, 'https://5173--main--remote-ws--magnus.coder.test/page');
});

// ---------------------------------------------------------------------------
// Restart endpoint
// ---------------------------------------------------------------------------

dbTest('Restart preview marks the preview starting and restarts it in the background', async () => {
  const task = makeTask();
  const { calls, restore } = mockExec({ packageJson: '{"scripts":{"dev":"vite"}}' });
  try {
    const res = C.requestPreviewRestart(task.id);
    assert.deepEqual(res, { ok: true });
    assert.equal(T.getTask(task.id)!.preview_status, 'starting');
    assert.equal((await settled(task.id)).preview_status, 'running');
    const killIdx = calls.findIndex(c => c.command.includes('killed-preview'));
    const startIdx = calls.findIndex(c => c.command.includes('CPM_PREVIEW_CMD'));
    assert.ok(killIdx >= 0 && killIdx < startIdx, 'the old preview is killed before the new one starts');
  } finally { restore(); }
});

dbTest('Restart preview is refused for finished tasks, tasks without ports, and unknown tasks', () => {
  const { calls, restore } = mockExec();
  try {
    for (const status of ['completed', 'failed', 'cancelled']) {
      const res = C.requestPreviewRestart(makeTask({ status }).id);
      assert.equal(res.ok, false, status);
    }
    const noPorts = C.requestPreviewRestart(makeTask({ port: null }).id);
    assert.equal(noPorts.ok, false);
    assert.deepEqual(C.requestPreviewRestart(randomUUID()), { ok: false, error: 'Task not found' });
    assert.equal(calls.length, 0, 'nothing touched a workspace');
  } finally { restore(); }
});

// ---------------------------------------------------------------------------
// Stop at terminal states
// ---------------------------------------------------------------------------

dbTest('a turn that ends in failure kills the preview, frees the ports, and does not restart it', async () => {
  const task = makeTask({ status: 'working', worktree: null, projectDir: '/home/coder/repo' });
  getDb().prepare("UPDATE tasks SET preview_status = 'running', verification_url = 'https://47010--main--remote-ws--magnus.coder.test' WHERE id = ?").run(task.id);
  const { calls, restore } = mockExec();
  try {
    C.finalizeTask(T.getTask(task.id)!, 'boom');
    for (let i = 0; i < 20; i++) await tick();
    const t = T.getTask(task.id)!;
    assert.equal(t.status, 'failed');
    assert.equal(t.port_range_start, null);
    assert.equal(t.preview_status, 'stopped');
    assert.equal(t.verification_url, null, 'no link to ports another task may get next');
    const kill = calls.find(c => c.command.includes('killed-preview'));
    assert.ok(kill, 'the preview process group is killed');
    assert.match(kill!.command, new RegExp(`cpm-preview-${task.id}\\.pid`));
    assert.equal(calls.some(c => c.command.includes('CPM_PREVIEW_CMD')), false, 'never restarted');
  } finally { restore(); }
});

dbTest('completing a task kills its preview through cleanupPortRange', async () => {
  const task = makeTask();
  getDb().prepare("UPDATE tasks SET preview_status = 'running' WHERE id = ?").run(task.id);
  T.updateTaskStatus(task.id, 'completed');
  const { calls, restore } = mockExec();
  try {
    await C.cleanupPortRange(T.getTask(task.id)!);
    assert.ok(calls.some(c => c.command.includes(`cpm-preview-${task.id}.pid`) && c.command.includes('kill -TERM "-$pid"')));
    assert.equal(T.getTask(task.id)!.preview_status, 'stopped');
  } finally { restore(); }
});

test('the port janitor treats a live task worktree preview as owned and never as an orphan', () => {
  if (loadError) return;
  const base = process.env.CPM_WORKTREE_BASE!;
  const id = '11111111-2222-3333-4444-555555555555';
  const rows = new Map([[id, { id, status: 'awaiting_feedback', deleted: false }]]);
  assert.equal(J.classifyListener(`${base}/task-${id}`, rows).kind, 'owned');
  assert.equal(J.classifyListener(`${base}/task-${id}/client`, rows).kind, 'owned');
  rows.set(id, { id, status: 'working', deleted: false });
  assert.equal(J.classifyListener(`${base}/task-${id}`, rows).kind, 'owned');
  rows.set(id, { id, status: 'completed', deleted: false });
  assert.equal(J.classifyListener(`${base}/task-${id}`, rows).kind, 'orphan');
  assert.equal(J.classifyListener('/home/coder/repo', rows).kind, 'ignore', 'a project_dir preview is never a reaping candidate');
});

// ---------------------------------------------------------------------------
// The real scripts
// ---------------------------------------------------------------------------

test('the start script returns immediately with the process detached, and the stop script kills its whole group', { timeout: 20000 }, () => {
  const taskId = randomUUID();
  const work = join(dir, 'work');
  mkdirSync(work, { recursive: true });
  const marker = join(dir, `child-${taskId}`);
  // A command with a child of its own, to prove the whole group goes.
  const command = `sh -c 'echo $$ > ${marker}; sleep 30' & echo "port=$PORT range=$CPM_PORT_RANGE"; sleep 30`;
  const startedAt = Date.now();
  const out = execFileSync('sh', ['-c', P.buildPreviewStartCommand({ taskId, workDir: work, command, portStart: 47090, portEnd: 47099, autoInstall: false })]).toString();
  assert.ok(Date.now() - startedAt < 5000, 'did not wait for the command');
  const m = /cpm-preview-started (\d+)/.exec(out);
  assert.ok(m, out);
  const pid = parseInt(m![1], 10);
  const alive = (p: number) => { try { process.kill(p, 0); return true; } catch { return false; } };
  try {
    assert.equal(alive(pid), true);
    for (let i = 0; i < 50 && !existsSync(marker); i++) execFileSync('sleep', ['0.1']);
    const child = parseInt(readFileSync(marker, 'utf8'), 10);
    assert.equal(alive(child), true);
    for (let i = 0; i < 50 && !readFileSync(P.previewLogPath(taskId), 'utf8').includes('port='); i++) execFileSync('sleep', ['0.1']);
    assert.match(readFileSync(P.previewLogPath(taskId), 'utf8'), /port=47090 range=47090-47099/);

    const stopOut = execFileSync('sh', ['-c', P.buildPreviewStopCommand(taskId)]).toString();
    assert.match(stopOut, new RegExp(`killed-preview pgid=${pid}`));
    for (let i = 0; i < 30 && (alive(pid) || alive(child)); i++) execFileSync('sleep', ['0.1']);
    assert.equal(alive(pid), false, 'the preview shell is gone');
    assert.equal(alive(child), false, 'and so is its child');
    assert.equal(existsSync(P.previewPidPath(taskId)), false);
  } finally {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
    rmSync(P.previewLogPath(taskId), { force: true });
    rmSync(P.previewPidPath(taskId), { force: true });
  }
});

// ---------------------------------------------------------------------------
// Installing missing dependencies (real scripts, fake package managers)
// ---------------------------------------------------------------------------

/**
 * A project dir plus fake package managers (npm, pnpm, yarn) that log their
 * arguments: `run` stays up like a dev server; anything else "installs" by
 * creating node_modules, and fails when a `fail-install` file is present.
 * `yarn --version` answers from a `yarn-version` file (default 1.22.19).
 */
function makeProject(files: Record<string, string>) {
  const work = mkdtempSync(join(dir, 'proj-'));
  const fakeBin = mkdtempSync(join(dir, 'fakebin-'));
  const calls = join(work, 'calls.log');
  for (const tool of ['npm', 'pnpm', 'yarn']) {
    writeFileSync(join(fakeBin, tool), `#!/bin/sh
if [ "$1" = --version ]; then cat yarn-version 2>/dev/null || echo 1.22.19; exit 0; fi
echo "${tool} $*" >> '${calls}'
case "$1" in run) exec sleep 30;; esac
mkdir -p node_modules
[ -f fail-install ] && exit 1
exit 0
`);
    chmodSync(join(fakeBin, tool), 0o755);
  }
  writeFileSync(join(work, 'package.json'), '{"scripts":{"dev":"vite"}}');
  for (const [f, content] of Object.entries(files)) writeFileSync(join(work, f), content);
  return { work, fakeBin, calls };
}

/** Run the real start script once in `project`; returns the output and the calls this start made. */
function startIn(project: ReturnType<typeof makeProject>, autoInstall = true) {
  const taskId = randomUUID();
  const read = () => (existsSync(project.calls) ? readFileSync(project.calls, 'utf8').trim().split('\n') : []);
  const before = read().length;
  const env = { ...process.env, PATH: `${project.fakeBin}:${process.env.PATH}`, HOME: project.work };
  const out = execFileSync('sh', ['-c', P.buildPreviewStartCommand({
    taskId, workDir: project.work, command: 'npm run dev', portStart: 47090, portEnd: 47099, autoInstall,
  })], { env }).toString();
  const log = () => (existsSync(P.previewLogPath(taskId)) ? readFileSync(P.previewLogPath(taskId), 'utf8') : '');
  for (let i = 0; i < 50 && !read().slice(before).some(l => l.endsWith('run dev')) && !log().includes('install failed'); i++) {
    execFileSync('sleep', ['0.1']);
  }
  const calls = read().slice(before);
  execFileSync('sh', ['-c', P.buildPreviewStopCommand(taskId)]);
  rmSync(P.previewLogPath(taskId), { force: true });
  return { out, calls };
}

const marker = (project: ReturnType<typeof makeProject>) => join(project.work, P.INSTALL_MARKER);

test('installs with npm ci before npm run dev in a fresh worktree with a package-lock.json', { timeout: 20000 }, () => {
  const project = makeProject({ 'package-lock.json': '{"v":1}' });
  const r = startIn(project);
  assert.match(r.out, /cpm-preview-started \d+ installing/);
  assert.deepEqual(r.calls, ['npm ci', 'npm run dev']);
  assert.ok(existsSync(marker(project)), 'a successful install is recorded');
});

test('installs with npm install when there is no lockfile', { timeout: 20000 }, () => {
  assert.deepEqual(startIn(makeProject({})).calls, ['npm install', 'npm run dev']);
});

test('installs with pnpm when the project has a pnpm lockfile', { timeout: 20000 }, () => {
  assert.deepEqual(startIn(makeProject({ 'pnpm-lock.yaml': 'x' })).calls, ['pnpm install --frozen-lockfile', 'npm run dev']);
});

test('uses yarn install --frozen-lockfile for Yarn 1', { timeout: 20000 }, () => {
  assert.deepEqual(startIn(makeProject({ 'yarn.lock': 'x' })).calls, ['yarn install --frozen-lockfile', 'npm run dev']);
});

test('uses yarn install --immutable for Yarn Berry, detected by version 2 or newer', { timeout: 20000 }, () => {
  const r = startIn(makeProject({ 'yarn.lock': 'x', 'yarn-version': '4.1.0' }));
  assert.deepEqual(r.calls, ['yarn install --immutable', 'npm run dev']);
});

test('uses yarn install --immutable when the project has a .yarnrc.yml', { timeout: 20000 }, () => {
  const r = startIn(makeProject({ 'yarn.lock': 'x', '.yarnrc.yml': 'nodeLinker: node-modules' }));
  assert.deepEqual(r.calls, ['yarn install --immutable', 'npm run dev']);
});

test('does not install again on the next turn when the lockfile is unchanged', { timeout: 30000 }, () => {
  const project = makeProject({ 'package-lock.json': '{"v":1}' });
  startIn(project);
  const second = startIn(project);
  assert.doesNotMatch(second.out, /installing/);
  assert.deepEqual(second.calls, ['npm run dev']);
});

test('installs again when the lockfile changed, e.g. after the agent added a package', { timeout: 30000 }, () => {
  const project = makeProject({ 'package-lock.json': '{"v":1}' });
  startIn(project);
  writeFileSync(join(project.work, 'package-lock.json'), '{"v":2,"added":"left-pad"}');
  assert.deepEqual(startIn(project).calls, ['npm ci', 'npm run dev']);
});

test('installs again when package.json changed in a project without a lockfile', { timeout: 30000 }, () => {
  const project = makeProject({});
  startIn(project);
  writeFileSync(join(project.work, 'package.json'), '{"scripts":{"dev":"vite"},"dependencies":{"left-pad":"1"}}');
  assert.deepEqual(startIn(project).calls, ['npm install', 'npm run dev']);
});

test('a failed install is retried on the next start even though node_modules now exists', { timeout: 30000 }, () => {
  const project = makeProject({ 'package-lock.json': '{"v":1}', 'fail-install': '' });
  const first = startIn(project);
  assert.deepEqual(first.calls, ['npm ci'], 'the dev server is not started after a failed install');
  assert.ok(existsSync(join(project.work, 'node_modules')), 'the failed install left a partial node_modules');
  assert.equal(existsSync(marker(project)), false, 'but no success marker');
  rmSync(join(project.work, 'fail-install'));
  assert.deepEqual(startIn(project).calls, ['npm ci', 'npm run dev']);
});

test('installs when node_modules exists but was not installed by CPM for this lockfile', { timeout: 20000 }, () => {
  const project = makeProject({ 'package-lock.json': '{"v":1}' });
  mkdirSync(join(project.work, 'node_modules'));
  assert.deepEqual(startIn(project).calls, ['npm ci', 'npm run dev']);
});

test('never installs for an explicit workspace preview command, even without node_modules', { timeout: 20000 }, () => {
  const project = makeProject({ 'package-lock.json': '{"v":1}' });
  const r = startIn(project, false);
  assert.doesNotMatch(r.out, /installing/);
  assert.deepEqual(r.calls, ['npm run dev']);
  assert.equal(existsSync(join(project.work, 'node_modules')), false);
});

/** Restart with a mocked workspace whose health checks answer from `phases` in turn. */
async function restartWithHealth(phases: string[], extra: { installWatchMs?: number } = {}) {
  const task = makeTask();
  const answers = phases.map(p => `cpm-health: ${p}`);
  const commands: string[] = [];
  const exec = async (command: string) => {
    const script = decode(command);
    commands.push(script);
    if (script.startsWith('cat ')) return '{"scripts":{"dev":"vite"}}';
    if (script.includes('CPM_PREVIEW_CMD')) return 'cpm-preview-started 4242 installing';
    if (script.includes('kill -0 "$pid"')) return answers.length > 1 ? answers.shift()! : answers[0];
    if (script.startsWith('tail -n 20')) return 'added 812 packages, still resolving…';
    return '';
  };
  const outcome = await P.restartTaskPreview(task.id, { exec, rangeSize: 10, healthCheckMs: 5, probeIntervalMs: 5, ...extra });
  return { task, outcome, commands };
}

const waitForStatus = async (taskId: string, status: string) => {
  for (let i = 0; i < 300 && T.getTask(taskId)!.preview_status !== status; i++) await new Promise(r => setTimeout(r, 5));
  return T.getTask(taskId)!;
};

dbTest('a long install is shown as installing and not failed, then running once the server is up', async () => {
  const { task, outcome } = await restartWithHealth(['alive installing', 'alive installing', 'alive installing', 'alive running open']);
  assert.equal(outcome.status, 'installing');
  assert.equal(T.getTask(task.id)!.preview_status, 'installing');
  await waitForStatus(task.id, 'running');
  await new Promise(r => setTimeout(r, 50)); // the post-install check runs too
  assert.equal(T.getTask(task.id)!.preview_status, 'running');
});

dbTest('an install that never finishes is stopped and shown as failed, not installing forever', async () => {
  const { task, commands } = await restartWithHealth(['alive installing'], { installWatchMs: 40 });
  const t = await waitForStatus(task.id, 'failed');
  assert.equal(t.preview_status, 'failed');
  assert.match(t.preview_error ?? '', /did not finish within 1 s, so it was stopped\.\nadded 812 packages/);
  assert.ok(commands.filter(c => c.includes('killed-preview')).length >= 2, 'the stuck install is killed (after the pre-start kill)');
});

dbTest('a failed install shows as failed with the install log', async () => {
  const { task } = await restartWithHealth(['alive installing', 'dead installing\nnpm ERR! 404 Not Found']);
  const t = await waitForStatus(task.id, 'failed');
  assert.match(t.preview_error ?? '', /Installing the dependencies failed\.[\s\S]*npm ERR! 404/);
});

dbTest('a server that crashes right after its install finished is still caught', async () => {
  const { task } = await restartWithHealth(['alive installing', 'alive running', 'dead running\nError: Cannot find module']);
  const t = await waitForStatus(task.id, 'failed');
  assert.match(t.preview_error ?? '', /exited shortly after starting[\s\S]*Cannot find module/);
});

test('reads the health result wherever it is in the output, not just on the first line', () => {
  if (loadError) return;
  assert.deepEqual(P.parseHealthOutput('Welcome to the workspace!\r\ncpm-health: alive installing\r\n'), { state: 'alive', phase: 'installing', port: null, tail: '' });
  assert.deepEqual(P.parseHealthOutput('motd\ncpm-health: dead running\nError: boom\nat x'), { state: 'dead', phase: 'running', port: null, tail: 'Error: boom\nat x' });
  assert.deepEqual(P.parseHealthOutput('cpm-health: alive running open'), { state: 'alive', phase: 'running', port: 'open', tail: '' });
  assert.deepEqual(P.parseHealthOutput('cpm-health: alive running closed\n  Local: http://localhost:40072/'), { state: 'alive', phase: 'running', port: 'closed', tail: 'Local: http://localhost:40072/' });
  assert.equal(P.parseHealthOutput('nothing useful'), null);
});

// ---------------------------------------------------------------------------
// Does the port answer? (real scripts, a real listener owned by the test)
// ---------------------------------------------------------------------------

/** Runs the generated scripts on this machine, standing in for the workspace. */
const localExec = (command: string, timeoutMs: number) => new Promise<string>((resolve, reject) => {
  execFile('sh', ['-c', command], { timeout: timeoutMs }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
});

/** A free port: bind an ephemeral one and let it go again. */
async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as AddressInfo).port;
  await new Promise(r => srv.close(r));
  return port;
}

function listen(port: number, host = '127.0.0.1'): Promise<Server> {
  const srv = createServer(sock => sock.end());
  return new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(port, host, () => resolve(srv)); });
}
const close = (srv: Server) => new Promise(r => srv.close(r));

/** A task whose preview runs `command` for real, here, on a free port. */
async function realPreviewTask(command: string) {
  const port = await freePort();
  const task = makeTask({ worktree: mkdtempSync(join(dir, 'probe-')), port });
  P.setPreviewCommandSetting(task.workspace_id, command);
  return { task, port };
}

const fastProbe = { exec: localExec, rangeSize: 10, healthCheckMs: 50, probeIntervalMs: 50, portWaitMs: 10000 };

async function stopPreview(taskId: string) {
  await localExec(P.buildPreviewStopCommand(taskId), 10000).catch(() => '');
  rmSync(P.previewLogPath(taskId), { force: true });
}

dbTest('a started preview stays "starting" until its port answers, then becomes running', { timeout: 20000 }, async () => {
  const { task, port } = await realPreviewTask('sleep 30');
  let srv: Server | null = null;
  try {
    const outcome = await P.restartTaskPreview(task.id, fastProbe);
    assert.equal(outcome.status, 'starting', 'a live process alone is not a running preview');
    await new Promise(r => setTimeout(r, 400));
    assert.equal(T.getTask(task.id)!.preview_status, 'starting', 'still waiting: nothing listens yet');
    srv = await listen(port);
    const t = await waitForStatus(task.id, 'running');
    assert.equal(t.preview_status, 'running');
    assert.equal(t.preview_error, null);
  } finally {
    if (srv) await close(srv);
    await stopPreview(task.id);
  }
});

dbTest('a preview listening only on IPv6 loopback (::1) counts as answering', { timeout: 20000 }, async () => {
  const { task, port } = await realPreviewTask('sleep 30');
  let srv: Server | null = null;
  try {
    srv = await listen(port, '::1');
  } catch {
    return; // no IPv6 loopback on this machine
  }
  try {
    await P.restartTaskPreview(task.id, fastProbe);
    assert.equal((await waitForStatus(task.id, 'running')).preview_status, 'running');
  } finally {
    await close(srv);
    await stopPreview(task.id);
  }
});

dbTest('a preview whose process is alive but never answers on its port is reported as not answering, with the port the log shows', { timeout: 20000 }, async () => {
  const { task, port } = await realPreviewTask('echo "  VITE ready"; echo "  ➜  Local:   http://localhost:40072/"; sleep 30');
  try {
    await P.restartTaskPreview(task.id, { ...fastProbe, portWaitMs: 500 });
    const t = await waitForStatus(task.id, 'unreachable');
    assert.equal(t.preview_status, 'unreachable');
    assert.match(t.preview_error ?? '', new RegExp(`Preview process is running but nothing is listening on port ${port} \\(the app may be ignoring \\$PORT\\)\\. Check the log\\.`));
    assert.match(t.preview_error ?? '', /on port 40072 instead \(http:\/\/localhost:40072\/\)/);
  } finally { await stopPreview(task.id); }
});

dbTest('a preview whose process dies before its port answers is failed, with the end of its log', { timeout: 20000 }, async () => {
  const { task } = await realPreviewTask('echo "Error: listen EACCES: permission denied 0.0.0.0:80"; exit 1');
  try {
    await P.restartTaskPreview(task.id, fastProbe);
    const t = await waitForStatus(task.id, 'failed');
    assert.equal(t.preview_status, 'failed');
    assert.match(t.preview_error ?? '', /exited shortly after starting[\s\S]*EACCES/);
  } finally { await stopPreview(task.id); }
});

dbTest('a running preview that stops answering is flagged on recheck without being killed, and recovers when it answers again', { timeout: 20000 }, async () => {
  const { task, port } = await realPreviewTask('sleep 30');
  let srv: Server | null = await listen(port);
  try {
    await P.restartTaskPreview(task.id, fastProbe);
    await waitForStatus(task.id, 'running');

    await close(srv); srv = null;
    assert.equal(await P.recheckTaskPreview(task.id, localExec), 'unreachable');
    const t = T.getTask(task.id)!;
    assert.equal(t.preview_status, 'unreachable');
    assert.match(t.preview_error ?? '', new RegExp(`stopped answering on port ${port}; its process is still running`));
    const pid = parseInt(readFileSync(P.previewPidPath(task.id), 'utf8'), 10);
    assert.doesNotThrow(() => process.kill(pid, 0), 'the preview process was left running');

    srv = await listen(port);
    assert.equal(await P.recheckTaskPreview(task.id, localExec), 'running');
    assert.equal(T.getTask(task.id)!.preview_error, null);
  } finally {
    if (srv) await close(srv);
    await stopPreview(task.id);
  }
});

dbTest('a running preview whose process died is failed on recheck', { timeout: 20000 }, async () => {
  const { task, port } = await realPreviewTask('sleep 30');
  const srv = await listen(port);
  try {
    await P.restartTaskPreview(task.id, fastProbe);
    await waitForStatus(task.id, 'running');
    const pid = parseInt(readFileSync(P.previewPidPath(task.id), 'utf8'), 10);
    process.kill(-pid, 'SIGKILL');
    for (let i = 0; i < 50; i++) { try { process.kill(pid, 0); await new Promise(r => setTimeout(r, 20)); } catch { break; } }
    assert.equal(await P.recheckTaskPreview(task.id, localExec), 'failed', 'even though something still answers on the port');
    assert.match(T.getTask(task.id)!.preview_error ?? '', /The preview process exited/);
  } finally {
    await close(srv);
    await stopPreview(task.id);
  }
});

dbTest('the periodic recheck leaves alone previews that are restarting, stopped, or never started', async () => {
  const restarting = makeTask();
  getDb().prepare("UPDATE tasks SET preview_status = 'starting' WHERE id = ?").run(restarting.id);
  const stopped = makeTask();
  getDb().prepare("UPDATE tasks SET preview_status = 'stopped' WHERE id = ?").run(stopped.id);
  const none = makeTask();
  const calls: string[] = [];
  const exec = async (command: string) => { calls.push(command); return new Promise<string>(() => {}); };
  // A restart is in flight for the first (it hangs on the remote call).
  void P.restartTaskPreview(restarting.id, { exec, rangeSize: 10 });
  await tick();
  const before = calls.length;
  for (const t of [restarting, stopped, none]) assert.equal(await P.recheckTaskPreview(t.id, exec), 'skipped');
  assert.equal(calls.length, before, 'no health checks were sent');
});

/**
 * Runs one real watchdog sweep with the Coder API answering `statuses` (by
 * workspace name; a missing name is an API error). Returns the workspaces the
 * sweep SSHed into — each of which `coder ssh` would have started.
 */
async function watchdogSweep(statuses: Record<string, string | null>): Promise<string[]> {
  const { calls, restore } = mockExec();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const name = decodeURIComponent(String(url).split('/').pop() || '');
    if (!(name in statuses)) return new Response('boom', { status: 500 });
    if (statuses[name] === null) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify({ latest_build: { status: statuses[name] } }), { status: 200 });
  }) as typeof fetch;
  const token = process.env.CODER_SESSION_TOKEN;
  process.env.CODER_SESSION_TOKEN = 'test-token';
  try {
    await C.runPreviewWatchdogSweep();
  } finally {
    globalThis.fetch = realFetch;
    if (token === undefined) delete process.env.CODER_SESSION_TOKEN; else process.env.CODER_SESSION_TOKEN = token;
    restore();
  }
  return calls.map(c => c.workspace);
}

/** A task on `workspaceName` whose preview the watchdog would recheck. */
function previewOn(workspaceName: string, status = 'running') {
  const task = makeTask();
  getDb().prepare('UPDATE tasks SET workspace_name = ?, preview_status = ? WHERE id = ?').run(workspaceName, status, task.id);
  return T.getTask(task.id)!;
}

dbTest('the preview watchdog does not SSH into (and so does not start) a workspace the user stopped', async () => {
  const task = previewOn('StoppedWs');
  const sshed = await watchdogSweep({ StoppedWs: 'stopped' });
  assert.deepEqual(sshed.filter(w => w === 'StoppedWs'), [], 'no coder ssh to the stopped workspace');
  const t = T.getTask(task.id)!;
  assert.equal(t.preview_status, 'stopped', 'the preview went down with its workspace');
  assert.equal(t.preview_error, P.WORKSPACE_STOPPED_PREVIEW_ERROR);
  assert.deepEqual(await watchdogSweep({ StoppedWs: 'stopped' }), [], 'and later sweeps leave it alone entirely');
});

dbTest('the preview watchdog also leaves alone workspaces that are stopping or have been deleted', async () => {
  const stopping = previewOn('StoppingWs');
  const gone = previewOn('GoneWs', 'unreachable');
  const sshed = await watchdogSweep({ StoppingWs: 'stopping', GoneWs: null });
  assert.deepEqual(sshed, []);
  assert.equal(T.getTask(stopping.id)!.preview_status, 'stopped');
  assert.equal(T.getTask(gone.id)!.preview_status, 'stopped');
});

dbTest('the preview watchdog neither SSHes in nor changes anything when the workspace state is unclear', async () => {
  const starting = previewOn('StartingWs');
  const unknowable = previewOn('UnknowableWs'); // the mocked API errors for this one
  const sshed = await watchdogSweep({ StartingWs: 'starting' });
  assert.deepEqual(sshed, []);
  assert.equal(T.getTask(starting.id)!.preview_status, 'running');
  assert.equal(T.getTask(unknowable.id)!.preview_status, 'running');
  getDb().prepare("UPDATE tasks SET preview_status = 'stopped' WHERE id IN (?, ?)").run(starting.id, unknowable.id);
});

dbTest('the preview watchdog still rechecks previews on running workspaces', async () => {
  const a = previewOn('RunningWs', 'unreachable');
  const b = previewOn('RunningWs', 'unreachable');
  const sshed = await watchdogSweep({ RunningWs: 'running' });
  assert.equal(sshed.filter(w => w === 'RunningWs').length, 2, 'both previews were probed');
  assert.equal(T.getTask(a.id)!.preview_status, 'running', 'and recovered, since the port answers');
  assert.equal(T.getTask(b.id)!.preview_status, 'running');
  getDb().prepare("UPDATE tasks SET preview_status = 'stopped' WHERE id IN (?, ?)").run(a.id, b.id);
});

dbTest('an interrupted start is still rechecked, and judged against the port wait its restart was given', { timeout: 20000 }, async () => {
  const task = makeTask();
  P.setPreviewCommandSetting(task.workspace_id, 'npm run dev');
  const closed = async (command: string) => {
    const script = decode(command);
    if (script.includes('CPM_PREVIEW_CMD')) return 'cpm-preview-started 4242';
    if (script.includes('kill -0 "$pid"')) return 'cpm-health: alive running closed';
    return '';
  };
  // A watched start, superseded by a restart that fails before starting a watch of its own.
  await P.restartTaskPreview(task.id, { exec: closed, rangeSize: 10, probeIntervalMs: 20, portWaitMs: 60_000 });
  const failing = async (command: string) => {
    if (decode(command).includes('CPM_PREVIEW_CMD')) throw new Error('ssh: connection reset');
    return '';
  };
  assert.equal((await P.restartTaskPreview(task.id, { exec: failing, rangeSize: 10, portWaitMs: 200 })).status, 'failed');
  await new Promise(r => setTimeout(r, 100)); // the superseded watch notices and exits

  // Later the preview is left `starting` with nothing watching it (as after an interrupted watch).
  const startedAt = new Date(Date.now() - 400).toISOString();
  getDb().prepare("UPDATE tasks SET preview_status = 'starting', preview_started_at = ? WHERE id = ?").run(startedAt, task.id);
  assert.equal(await P.recheckTaskPreview(task.id, closed), 'unreachable',
    'rechecked (no stale watch blocks it), and 400 ms is past the 200 ms the restart allowed');
  assert.match(T.getTask(task.id)!.preview_error ?? '', /nothing is listening on port 47010/);

  getDb().prepare("UPDATE tasks SET preview_status = 'starting', preview_error = NULL WHERE id = ?").run(task.id);
  assert.equal(await P.recheckTaskPreview(task.id, closed, { portWaitMs: 60_000 }), 'skipped', 'still within a longer wait');
});

test('explains where the app went when the log shows another port, and stays quiet when it does not', () => {
  if (loadError) return;
  assert.match(P.describeLogPortHint('\x1b[32m  ➜  Local:\x1b[0m   http://localhost:\x1b[1m40072\x1b[0m/', 40170) ?? '', /port 40072 instead/);
  assert.match(P.describeLogPortHint('Port 40170 is in use, trying another one...\n  Local: http://localhost:40171/', 40170) ?? '',
    /The log says: "Port 40170 is in use, trying another one\.\.\."[\s\S]*port 40171 instead/);
  assert.match(P.describeLogPortHint('Error: listen EACCES: permission denied 0.0.0.0:80', 40170) ?? '', /EACCES/);
  assert.equal(P.describeLogPortHint('  Local: http://localhost:40170/', 40170), null, 'the expected port is no hint');
  assert.equal(P.describeLogPortHint('compiling...', 40170), null);
});

// ---------------------------------------------------------------------------
// Agent guidance
// ---------------------------------------------------------------------------

test('the agent is told who owns each kind of dev server, and still gets the preview URL', () => {
  if (loadError) return;
  const g = C.buildCoderUrlGuidance('remote-ws', 'https://{{port}}--main--remote-ws--magnus.coder.test', 47010, 47019);
  // Main dev server: the template's, left alone but not forbidden.
  assert.match(g, /MAIN dev server \(main checkout, usually ports 3000\/5173\/8080\) belongs to the workspace template/);
  assert.match(g, /not forbidden or broken/);
  // The task's preview: CPM's, on the reserved port, URL given, for checking work.
  assert.match(g, /PREVIEW belongs to CPM/);
  assert.match(g, /on \$PORT \(47010\)/);
  assert.match(g, /Its URL is https:\/\/47010--main--remote-ws--magnus\.coder\.test/);
  assert.match(g, /use it to check your own work/);
  // No extra servers; restart mechanism is the turn end / button; short-lived is fine.
  assert.match(g, /Do NOT start extra dev servers/);
  assert.match(g, /restarts the preview at turn end/);
  assert.match(g, /Short-lived processes are fine/);
  // The old contradiction is gone.
  assert.doesNotMatch(g, /NEVER start servers or other long-running processes/);
  // Even with no way to build a URL, ownership is still spelled out.
  const bare = C.buildCoderUrlGuidance('remote-ws', '', null, null);
  assert.match(bare, /Do NOT start extra dev servers/);
  assert.doesNotMatch(bare, /Its URL is/);
});
