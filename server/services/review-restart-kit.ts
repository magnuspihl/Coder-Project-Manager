/**
 * Shared by the review-restart-*.test.ts files: a CPM that can really be killed.
 *
 * Each test gets its own world: a temporary database, home directory and git
 * repo, and a CPM that is a separate process loading the real claude.ts. Killing
 * that process (SIGKILL) loses its memory exactly like a server restart does,
 * while the detached reviewer it started lives on. Only `claude` is fake: it
 * records every launch and then does what the test's plan for that kind of run
 * says. `coder` is fake too, for the tests about an unreachable workspace: it runs
 * the command on this machine, or fails while the world is "down".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { Message, Task, TaskTurn } from './tasks.js';

export type RunKind = 'review' | 'wrap_up' | 'repair' | 'implementer';
export interface Launch { pid: number; kind: RunKind; mode: string; sid: string; overlap: boolean; prompt: string }

// Which run this is, is read off CPM's own prompts. `overlap`: another reviewer was still alive.
const FAKE_CLAUDE = `#!/bin/bash
W="$CPM_TEST_WORLD"
while [ $# -gt 0 ]; do case "$1" in
  -p) prompt="$2"; shift 2;;
  --resume|--session-id) mode="$1"; sid="$2"; shift 2;;
  *) shift;;
esac; done
[ -z "$sid" ] && exit 1   # e.g. the background title generator
case "$prompt" in
  *"Review the change adversarially"*) kind=review;;
  "You finished your review but did not output"*) kind=wrap_up;;
  "Some of your tests could not be used"*) kind=repair;;
  *) kind=implementer;;
esac
session="$HOME/.claude/projects/p/$sid.jsonl"; mkdir -p "$(dirname "$session")"
if [ "$mode" = --session-id ] && [ -e "$session" ]; then echo "Error: Session ID $sid is already in use."; exit 1; fi
if [ "$mode" = --resume ] && [ ! -e "$session" ]; then echo "No conversation found with session ID: $sid"; exit 1; fi
echo '{}' >> "$session"
overlap=false
if [ $kind != implementer ]; then
  for p in $(cat "$W/reviewer-pids" 2>/dev/null); do kill -0 $p 2>/dev/null && overlap=true; done
  echo $$ >> "$W/reviewer-pids"
fi
n=$(grep -c "\\"kind\\":\\"$kind\\"" "$W/launches" 2>/dev/null)
printf %s "$prompt" > "$W/prompt-$kind-\${n:-0}"
echo "{\\"pid\\":$$,\\"kind\\":\\"$kind\\",\\"mode\\":\\"$mode\\",\\"sid\\":\\"$sid\\",\\"overlap\\":$overlap}" >> "$W/launches"
hold() { touch "$W/at-$1"; while [ -e "$W/hold-$1" ]; do sleep 0.05; done; }
plan="$W/plan-$kind-\${n:-0}"; [ -e "$plan" ] || plan="$W/plan-$kind"
[ -e "$plan" ] && . "$plan"
exit 0
`;
const FAKE_CODER = `#!/bin/bash
[ "$1" = ssh ] || exit 1
if [ -e "$CPM_TEST_WORLD/down" ]; then echo "error: workspace is stopped" >&2; exit 1; fi
while [ "$1" != -- ]; do shift; done; shift
exec bash -c "$*"
`;

// The real tool, but it waits first while the world holds "<tool>": that stops CPM at the exact
// step that uses it. Notes who is waiting: itself and the shell running CPM's command.
const gate = (tool: string) => `#!/bin/bash
W="$CPM_TEST_WORLD"
if [ -e "$W/hold-${tool}" ]; then
  echo "$$ $PPID" > "$W/at-${tool}.new"; /bin/mv "$W/at-${tool}.new" "$W/at-${tool}"
  while [ -e "$W/hold-${tool}" ]; do sleep 0.05; done
fi
exec /usr/bin/${tool} "$@"
`;

/** One CPM server process. `run` evaluates code in it, with claude.ts as C, tasks.ts as T and the database as db. */
class Cpm {
  private seq = 0;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  log = '';
  constructor(readonly proc: ChildProcess) {
    proc.stdout!.on('data', d => { this.log += d; });
    proc.stderr!.on('data', d => { this.log += d; });
    proc.on('message', (m: any) => {
      const w = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (m.error) w?.reject(new Error(m.error)); else w?.resolve(m.result);
    });
    proc.on('exit', () => { for (const w of this.waiting.values()) w.reject(new Error(`CPM exited\n${this.log}`)); });
  }
  run<R = unknown>(code: string): Promise<R> {
    const id = ++this.seq;
    return new Promise<R>((resolve, reject) => { this.waiting.set(id, { resolve, reject }); this.proc.send({ id, code }); });
  }
}

const CPM_SCRIPT = `
const C = await import(${JSON.stringify(new URL('./claude.ts', import.meta.url).href)});
const T = await import(${JSON.stringify(new URL('./tasks.ts', import.meta.url).href)});
const { getDb } = await import(${JSON.stringify(new URL('../db/index.ts', import.meta.url).href)});
C.setPreviewExecForTests(async () => '');
// Scratch directories of the harness's test runs: not among those that other tests look at. (Set here: tsx keeps its cache in the real one.)
process.env.TMPDIR = process.env.CPM_TEST_WORLD + '/tmp';
const AsyncFunction = (async () => {}).constructor;
process.on('message', async ({ id, code }) => {
  try { process.send({ id, result: (await new AsyncFunction('C', 'T', 'db', code)(C, T, getDb())) ?? null }); }
  catch (err) { process.send({ id, error: String(err?.stack ?? err) }); }
});
process.send({ id: 0 });
`;

export class World {
  readonly dir = realpathSync(mkdtempSync(join(tmpdir(), 'cpm-review-restart-')));
  readonly repo = join(this.dir, 'repo');
  private db!: Database.Database;
  private cpms: Cpm[] = [];
  cpm!: Cpm;
  id = '';

  constructor(private readonly env: Record<string, string> = {}) {
    const bin = join(this.dir, 'home', '.local', 'bin');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(this.dir, 'tmp'));
    for (const [name, body] of [['claude', FAKE_CLAUDE], ['coder', FAKE_CODER], ['find', gate('find')], ['mv', gate('mv')]]) {
      writeFileSync(join(bin, name), body);
      chmodSync(join(bin, name), 0o755);
    }
    writeFileSync(join(this.dir, 'home', '.gitconfig'), '[user]\n\temail = t@example.com\n\tname = t\n[init]\n\tdefaultBranch = main\n');
  }

  path = (name: string) => join(this.dir, name);
  git = (...args: string[]) => execFileSync('git', ['-C', this.repo, ...args], { stdio: 'pipe', env: { ...process.env, HOME: this.path('home') } });

  /** Start a CPM server process. The first one also creates the database. */
  async boot(): Promise<Cpm> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: this.path('home'), PATH: `${this.path('home/.local/bin')}:${process.env.PATH}`,
      DATABASE_PATH: this.path('test.db'), CPM_TEST_WORLD: this.dir,
      CODER_WORKSPACE_NAME: 'local-ws', CPM_WORKTREE_BASE: this.path('worktrees'), CPM_CHECKPOINTS_BASE: this.path('checkpoints'),
      CPM_PORT_RANGE_START: '47900', CPM_TASK_POLL_INTERVAL_MS: '100', CPM_REVIEW_POLL_INTERVAL_MS: '100',
      CPM_REVIEW_LIVENESS_MS: '300', CPM_REVIEW_RECOVERY_RETRY_MS: '200', ...this.env,
    };
    // Never stage this machine's real MCP credentials for a fake launch.
    for (const k of Object.keys(env)) if (/^(CPM_(MEMORY|MIDJOURNEY|MESHY)_|MJ_|NODE_TEST_CONTEXT)/.test(k)) delete env[k];
    const proc = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', CPM_SCRIPT], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const cpm = new Cpm(proc);
    this.cpms.push(cpm);
    await new Promise<void>((resolve, reject) => {
      proc.once('message', () => resolve());
      proc.once('exit', () => reject(new Error(`CPM did not start\n${cpm.log}`)));
    });
    this.db ??= new Database(this.path('test.db'));
    return (this.cpm = cpm);
  }
  /** Lose everything CPM holds in memory, without giving it a chance to say goodbye. */
  async kill(): Promise<void> {
    if (this.cpm.proc.exitCode !== null || this.cpm.proc.signalCode !== null) return;
    const gone = new Promise(r => this.cpm.proc.once('exit', r));
    this.cpm.proc.kill('SIGKILL');
    await gone;
  }
  /** Kill CPM while it waits at a held tool (see `gate`), and the command it was running with it: that step never happens. */
  async killAt(tool: 'find' | 'mv'): Promise<void> {
    await this.kill();
    const [self, shell] = readFileSync(this.path(`at-${tool}`), 'utf8').trim().split(' ').map(Number);
    for (const pid of [shell, self]) try { process.kill(pid, 'SIGKILL'); } catch { /* went with CPM */ }
    this.release(tool);
  }
  /** Start CPM again the way the server does: reconnect whatever was working. */
  async restart(): Promise<void> {
    await this.kill();
    await this.boot();
    await this.cpm.run('await C.reconnectWorkingTasks()');
  }

  /**
   * A task whose implementer has finished its turn, with its output still on disk
   * and its message and token usage recorded, and a change waiting for review.
   */
  async task(opts: { files?: Record<string, string>; base?: Record<string, string>; workspace?: string; autoReview?: boolean } = {}): Promise<void> {
    execFileSync('git', ['init', '-q', '-b', 'main', this.repo]);
    const write = (files: Record<string, string>) => { for (const [f, text] of Object.entries(files)) writeFileSync(join(this.repo, f), text); };
    write({ 'a.txt': 'one\n', ...opts.base });
    this.git('add', '.');
    this.git('commit', '-q', '-m', 'init');
    write({ 'a.txt': 'two\n', ...opts.files });
    await this.boot();
    this.id = await this.cpm.run<string>(`
      db.prepare("INSERT INTO users (id, username) VALUES ('u', 'tester')").run();
      db.prepare("INSERT INTO sessions (id, user_id, coder_access_token, expires_at) VALUES ('sess', 'u', 'tok', '2999-01-01T00:00:00Z')").run();
      const t = T.createTask({ workspaceId: 'w', workspaceName: ${JSON.stringify(opts.workspace ?? 'local-ws')}, userId: 'u', username: 'tester', prompt: 'ORIGINAL PROMPT', projectDir: ${JSON.stringify(this.repo)} });
      db.prepare('UPDATE tasks SET worktree_path = ?, session_initialized = 1, auto_review = ? WHERE id = ?').run(${JSON.stringify(this.repo)}, ${opts.autoReview === false ? 0 : 1}, t.id);
      const turn = T.createTaskTurn({ taskId: t.id, role: 'implementer', claudeSessionId: t.claude_session_id });
      T.addMessage(t.id, 'assistant', 'IMPLEMENTER DONE', { turnId: turn.id });
      T.addTokenUsage(t.id, 1000, 100);
      T.completeTaskTurn(turn.id);
      T.updateTaskStatus(t.id, 'awaiting_feedback');
      return t.id;`);
    const sid = this.row<{ s: string }>('SELECT claude_session_id AS s FROM tasks').s;
    mkdirSync(this.path('home/.claude/projects/p'), { recursive: true });
    writeFileSync(this.path(`home/.claude/projects/p/${sid}.jsonl`), '{}\n');
    this.writeImplementerOutput(this.turns()[0].id);
    this.plan('implementer', say('IMPLEMENTER FIXED IT') + result('IMPLEMENTER FIXED IT'));
  }
  writeImplementerOutput(turnId: string, text = 'IMPLEMENTER DONE'): void {
    writeFileSync(`/tmp/cpm-task-${this.id}.jsonl`, `${JSON.stringify({ type: 'cpm_run', turn: turnId })}\n${jsonl(text)}`);
    writeFileSync(`/tmp/cpm-task-${this.id}.exit`, `0 ${turnId}\n`);
  }

  plan(kind: RunKind, script: string, nth?: number): void {
    writeFileSync(this.path(`plan-${kind}${nth === undefined ? '' : `-${nth}`}`), script);
  }
  hold(name: string): void { writeFileSync(this.path(`hold-${name}`), ''); }
  release(name: string): void { rmSync(this.path(`hold-${name}`), { force: true }); }
  reached = (name: string) => until(`the run to reach "${name}"`, () => existsSync(this.path(`at-${name}`)), () => this.describe());
  setDown(down: boolean): void { if (down) writeFileSync(this.path('down'), ''); else rmSync(this.path('down'), { force: true }); }

  startReview = () => this.cpm.run(`await C.triggerManualReview(T.getTask(${JSON.stringify(this.id)}))`);

  row<R>(sql: string, ...args: unknown[]): R { return this.db.prepare(sql).get(...args) as R; }
  all<R>(sql: string, ...args: unknown[]): R[] { return this.db.prepare(sql).all(...args) as R[]; }
  exec(sql: string, ...args: unknown[]): void { this.db.prepare(sql).run(...args); }
  get = () => this.row<Task>('SELECT * FROM tasks WHERE id = ?', this.id);
  turns = () => this.all<TaskTurn>('SELECT * FROM task_turns WHERE task_id = ? ORDER BY turn_number', this.id);
  reviewTurn = () => this.turns().filter(t => t.role === 'reviewer').at(-1)!;
  messages = (role: string) => this.all<Message>('SELECT * FROM messages WHERE task_id = ? AND role = ? ORDER BY created_at, rowid', this.id, role).map(m => m.content);
  count = (role: string, text: string) => this.messages(role).filter(m => m.includes(text)).length;
  says = (re: RegExp) => assert.match(this.messages('system').join('\n---\n'), re);
  finishedEvents = () => this.all<{ body: string }>("SELECT body FROM webhook_events WHERE type = 'task.review_finished'").map(e => JSON.parse(e.body).data);
  launches = (kind?: RunKind): Launch[] => (existsSync(this.path('launches')) ? readFileSync(this.path('launches'), 'utf8') : '')
    .split('\n').filter(Boolean).map(l => JSON.parse(l) as Launch).filter(l => !kind || l.kind === kind);
  prompt = (kind: RunKind, nth = 0) => readFileSync(this.path(`prompt-${kind}-${nth}`), 'utf8');
  launched = (kind: RunKind, n: number) => until(`${kind} launch ${n}`, () => this.launches(kind)[n - 1], () => this.describe());
  settled = (ms?: number) => until('the task to settle', () => this.get().status !== 'working', () => this.describe(), ms);
  describe = () => JSON.stringify({ status: this.get()?.status, role: this.get()?.active_turn_role, turns: this.turns(), system: this.messages('system'), launches: this.launches(), log: this.cpm.log.slice(-3000) }, null, 1);

  /** True for every restart: what the implementer said and used is on record once, and reviewers never overlapped. */
  assertNothingTwice(): void {
    assert.equal(this.count('assistant', 'IMPLEMENTER DONE'), 1, `the implementer's message is there once\n${this.describe()}`);
    assert.equal(this.all('SELECT 1 FROM token_events WHERE input = 1000').length, 1, "the implementer's token usage is counted once");
    assert.deepEqual(this.launches().filter(l => l.overlap), [], 'never two reviewer processes at once');
  }

  async cleanUp(): Promise<void> {
    for (const c of this.cpms) c.proc.kill('SIGKILL');
    for (const f of ['plan-review', 'plan-wrap_up', 'plan-repair']) rmSync(this.path(f), { force: true });
    for (const l of this.launches()) if (alive(l.pid)) try { process.kill(l.pid, 'SIGKILL'); } catch { /* just ended */ }
    this.db?.close();
    for (const f of ['.jsonl', '.exit', '-review.jsonl', '-review.exit']) for (const e of ['', '.prev']) rmSync(`/tmp/cpm-task-${this.id}${f}${e}`, { force: true });
    // A command of the killed CPM may still be writing here for a moment.
    for (let i = 0; ; i++) {
      try { rmSync(this.dir, { recursive: true, force: true }); return; } catch (err) { if (i === 50) throw err; }
      await new Promise(r => setTimeout(r, 100));
    }
  }
}

/** Is this still one of our fake runs? (A pid alone could have been reused.) */
export function alive(pid: number): boolean {
  try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('claude'); } catch { return false; }
}

const jsonl = (text: string, usage = 1000) =>
  `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n` +
  `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: usage, output_tokens: 1 } })}\n`;
const print = (event: unknown) => `cat <<'CPM_EOF'\n${JSON.stringify(event)}\nCPM_EOF\n`;

// Plan steps for the fake Claude (shell).
export const say = (text: string) => print({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
export const result = (text: string, tokens = 7) => print({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: tokens, output_tokens: 1 } });
export const hold = (name: string) => `hold ${name}\n`;
export const verdict = (v: object) => `REVIEW_DECISION: ${JSON.stringify(v)}`;
export const PASS = `All good.\n${verdict({ outcome: 'pass', summary: 'looks right' })}`;

export async function until<R>(what: string, probe: () => R | undefined | null | false, describe?: () => string, ms = 15_000): Promise<R> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}\n${describe?.() ?? ''}`);
    await new Promise(r => setTimeout(r, 25));
  }
}

/** A test in its own world, which is cleaned up whatever happens. Worlds share nothing, so they can run side by side. */
export function worldTest(name: string, fn: (w: World) => Promise<void>, env?: Record<string, string>): void {
  test(name, { timeout: 90_000 }, async () => {
    const w = new World(env);
    try { await fn(w); } finally { await w.cleanUp(); }
  });
}
