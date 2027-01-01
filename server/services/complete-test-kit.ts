/**
 * Shared by complete-conflicts.test.ts and complete-overlapping.test.ts.
 *
 * Real HTTP and MCP routes, a temporary database and real throwaway git
 * repositories with real worktrees; only `gh` is faked (its merge really lands on
 * the temporary origin, and can be held open to keep a completion running).
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cpm-complete-conflicts-')));
const bin = join(dir, 'bin');
const merges = join(dir, 'gh-merges');
const holdFile = join(dir, 'hold-gh');
const holding = join(dir, 'gh-is-held');
process.env.DATABASE_PATH = join(dir, 'test.db');
process.env.CODER_WORKSPACE_NAME = 'local-ws';
process.env.CPM_PORT_RANGE_START = '47600';
process.env.CPM_WORKTREE_BASE = join(dir, 'worktrees');
process.env.CPM_CHECKPOINTS_BASE = join(dir, 'checkpoints');
process.env.HOME = dir;
process.env.PATH = `${bin}:${process.env.PATH}`;

// `merge` merges into the origin of whatever repo it runs in, and waits while `hold-gh` exists.
const FAKE_GH = `#!/bin/bash
branch=$(git rev-parse --abbrev-ref HEAD); pr="${dir}/pr-$(basename "$branch")"
case "$2" in
  view) [ -e "$pr" ] || exit 1; echo '{"url":"https://example.test/pr/1","number":1,"state":"OPEN"}';;
  create) touch "$pr";;
  merge)
    echo "$branch" >> "${merges}"
    if [ -e "${holdFile}" ]; then touch "${holding}"; while [ -e "${holdFile}" ]; do sleep 0.05; done; fi
    t=$(mktemp -d "${dir}/merge-XXXX"); git clone -q "$(git remote get-url origin)" "$t" && cd "$t" && git merge -q --no-ff --no-edit "origin/$branch" && git push -q origin main;;
esac
`;

export let T: typeof import('./tasks.js');
export let C: typeof import('./claude.js');
export let G: typeof import('./git.js');
export let getDb: typeof import('../db/index.js').getDb;
let loadError: Error | null = null;
let server: Server;
export let base = '';
export const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
export const gitFails = (cwd: string, ...args: string[]) => { try { git(cwd, ...args); return false; } catch { return true; } };

before(async () => {
  mkdirSync(bin);
  for (const [name, body] of [['gh', FAKE_GH], ['coder', '#!/bin/sh\nexit 1\n'], ['claude', '#!/bin/sh\nexit 1\n']]) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(dir, '.gitconfig'), '[user]\n\temail = t@example.com\n\tname = t\n[init]\n\tdefaultBranch = main\n');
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
  rmSync(holdFile, { force: true });
  server?.close();
  server?.closeAllConnections();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

export const dbTest = (name: string, fn: () => Promise<void>) =>
  test(name, { timeout: 60_000 }, async t => { if (loadError) return t.skip(`database unavailable: ${loadError.message.slice(0, 80)}`); await fn(); });

export interface Repo { ws: string; repo: string; origin: string }

/** A throwaway workspace: its own origin and main checkout, with `shared.txt` and a doc that quotes conflict markers. */
export function newRepo(ws: string): Repo {
  const origin = join(dir, `${ws}.git`);
  const repo = join(dir, ws);
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'pipe' });
  writeFileSync(join(repo, 'shared.txt'), 'original\n');
  writeFileSync(join(repo, 'guide.md'), DOC);
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  return { ws, repo, origin };
}
export const DOC = 'A conflict looks like this:\n\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> other\n';

/** What an unresolved merge leaves in a file. */
export const CONFLICTED = '<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> origin/main\n';

/** A task awaiting feedback in its own worktree, with uncommitted work in `files`. */
export async function newTask(r: Repo, files: Record<string, string>): Promise<{ id: string; wt: string }> {
  const t = T.createTask({ workspaceId: r.ws, workspaceName: 'local-ws', userId: 'u', username: 'tester', prompt: 'do it', projectDir: r.repo });
  await G.handleTaskLaunchGit(t);
  assert.ok(t.worktree_path);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(t.worktree_path, name), text);
  T.updateTaskStatus(t.id, 'awaiting_feedback');
  return { id: t.id, wt: t.worktree_path };
}
/** Someone else's change lands on the default branch. */
export function pushToMain(r: Repo, file: string, text: string): void {
  const clone = mkdtempSync(join(dir, 'other-'));
  execFileSync('git', ['clone', '-q', r.origin, clone]);
  writeFileSync(join(clone, file), text);
  git(clone, 'add', '.');
  git(clone, 'commit', '-q', '-m', `change ${file}`);
  git(clone, 'push', '-q', 'origin', 'main');
}

export const task = (id: string) => T.getTask(id)!;
export const log = (id: string) => T.getMessages(id).map(m => m.content).join('\n');
export const onMain = (r: Repo, file: string) => git(r.origin, 'show', `main:${file}`);
export const mainTip = (r: Repo) => git(r.origin, 'rev-parse', 'main');
/** How often a branch's PR was merged. */
export const mergeCount = (branch: string) => existsSync(merges) ? readFileSync(merges, 'utf8').split('\n').filter(l => l === branch).length : 0;
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', cookie: 'session_id=sess' };
export const post = async (path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method: 'POST', headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json() as any };
};
export const complete = (id: string) => post(`/tasks/${id}/complete`);
export const completeViaMcp = async (id: string) => {
  const text = await fetch(`${base}/mcp`, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'complete_task', arguments: { task_id: id } } }),
  }).then(r => r.text());
  const result = JSON.parse(text.split('\n').find(l => l.startsWith('data: '))!.slice(6)).result;
  return { isError: !!result.isError, text: result.content[0].text as string };
};

/** Run `start`, and return once a completion is held open in the middle of its PR merge. */
export async function hold<T>(start: () => Promise<T>): Promise<{ result: Promise<T> }> {
  rmSync(holding, { force: true });
  writeFileSync(holdFile, '');
  const result = start();
  while (!existsSync(holding)) await new Promise(r => setTimeout(r, 20));
  return { result };
}
export const release = () => rmSync(holdFile, { force: true });
export const listed = async (ws: string, id: string) =>
  ((await fetch(`${base}/api/workspaces/${ws}/tasks`, { headers }).then(r => r.json()) as any).tasks as any[]).find(t => t.id === id);
export const viewed = async (id: string) => (await fetch(`${base}/api/tasks/${id}`, { headers }).then(r => r.json()) as any).task;
