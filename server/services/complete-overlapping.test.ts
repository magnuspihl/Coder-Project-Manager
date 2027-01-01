/**
 * Completing a task that is already being completed: requests join, every client can
 * see it, and a restart does not leave it hanging.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { C, T, complete, completeViaMcp, dbTest, hold, listed, log, mergeCount, newRepo, newTask, onMain, pushToMain, release, task, viewed, type Repo } from './complete-test-kit.js';

// ─── A second request joins the first ────────────────────────────────────────

dbTest('a REST and an MCP request for the same task share one attempt, and both get its success', async () => {
  const r = newRepo('joined');
  const { id } = await newTask(r, { 'a.txt': 'work\n' });
  const first = await hold(() => complete(id));
  const second = completeViaMcp(id);
  const third = complete(id);
  release();
  assert.equal((await first.result).status, 200, log(id));
  assert.equal((await second).isError, false);
  assert.equal((await third).status, 200);
  assert.equal(mergeCount(task(id).git_branch!), 1, 'merged once');
});

dbTest('a REST and an MCP request at the same time share one attempt, and both get the reason it failed', async () => {
  const r = newRepo('joined-failure');
  const { id } = await newTask(r, { 'shared.txt': 'from the task\n' });
  pushToMain(r, 'shared.txt', 'from main\n');
  const [rest, mcp] = await Promise.all([complete(id), completeViaMcp(id)]);
  assert.equal(rest.status, 409);
  assert.equal(mcp.isError, true);
  assert.equal(mcp.text, rest.body.error);
  assert.match(mcp.text, /conflicts in `shared\.txt`/);
  assert.equal(log(id).match(/Cannot complete/g)!.length, 1, 'there was one attempt');
});

dbTest('a request for a task that is still waiting its turn joins too, instead of becoming a retry', async () => {
  const r = newRepo('waiting');
  const blocking = await newTask(r, { 'b.txt': 'work\n' });
  const { id } = await newTask(r, { 'shared.txt': 'from the task\n' });
  pushToMain(r, 'shared.txt', 'from main\n');
  const other = await hold(() => complete(blocking.id));
  const both = Promise.all([complete(id), complete(id)]);
  while (!(await viewed(id)).completing_since) await new Promise(res => setTimeout(res, 20));
  release();
  assert.equal((await other.result).status, 200);
  assert.deepEqual((await both).map(x => x.status), [409, 409]);
  assert.equal(log(id).match(/Cannot complete/g)!.length, 1);
});

dbTest('two different tasks completed at the same time are both completed, one after the other', async () => {
  const r = newRepo('two');
  const a = await newTask(r, { 'a.txt': 'a\n' });
  const b = await newTask(r, { 'b.txt': 'b\n' });
  const first = await hold(() => complete(a.id));
  const second = completeViaMcp(b.id);
  while (!(await listed(r.ws, b.id)).completing_since) await new Promise(res => setTimeout(res, 20));
  assert.equal(mergeCount(task(b.id).git_branch!), 0, 'the second waits for the first');
  release();
  assert.equal((await first.result).status, 200, log(a.id));
  assert.equal((await second).isError, false, log(b.id));
  assert.deepEqual([onMain(r, 'a.txt'), onMain(r, 'b.txt')], ['a', 'b']);
});

// ─── Visible everywhere ──────────────────────────────────────────────────────

for (const [how, start] of [['REST', complete], ['MCP', completeViaMcp]] as Array<[string, (id: string) => Promise<unknown>]>) {
  dbTest(`a completion started through ${how} shows in both the list and the task view until it has ended`, async () => {
    const r = newRepo(`visible-${how}`);
    const { id } = await newTask(r, { 'a.txt': 'work\n' });
    const run = await hold(() => start(id));
    assert.ok((await listed(r.ws, id)).completing_since);
    assert.ok((await viewed(id)).completing_since);
    release();
    await run.result;
    assert.equal((await listed(r.ws, id)).completing_since, null);
    assert.equal((await viewed(id)).status, 'completed');
  });
}

/** A task whose completion waits for a task running in the main checkout, which has now finished. */
async function deferred(r: Repo): Promise<string> {
  const other = T.createTask({ workspaceId: r.ws, workspaceName: 'local-ws', userId: 'u', username: 'tester', prompt: 'x', projectDir: r.repo });
  T.updateTaskStatus(other.id, 'working');
  const { id } = await newTask(r, { 'a.txt': 'work\n' });
  assert.equal((await complete(id)).status, 202);
  assert.equal(task(id).completing_since, null, 'queued is not "completing"');
  T.updateTaskStatus(other.id, 'awaiting_feedback');
  return id;
}

dbTest('a deferred completion shows while it runs, and a request made meanwhile joins it', async () => {
  const r = newRepo('deferred');
  const id = await deferred(r);
  const flush = await hold(() => C.processQueue(r.ws));
  assert.ok((await listed(r.ws, id)).completing_since);
  const joined = complete(id);
  release();
  await flush.result;
  assert.equal((await joined).status, 200);
  assert.equal(task(id).status, 'completed');
  assert.equal(task(id).completing_since, null);
  assert.equal(mergeCount(task(id).git_branch!), 1);
});

dbTest('a deferred completion is left to a request that is already waiting to complete the same task', async () => {
  const r = newRepo('deferred-request');
  const id = await deferred(r);
  let free!: () => void;
  const busy = C.withWorkspaceLock(r.ws, () => new Promise<void>(res => { free = res; }));
  const queue = C.processQueue(r.ws);
  const request = complete(id);
  while (!task(id).completing_since) await new Promise(res => setTimeout(res, 20));
  free();
  await Promise.all([busy, queue]);
  assert.equal((await request).status, 200, log(id));
  assert.equal(mergeCount(task(id).git_branch!), 1);
});

dbTest('a deferred completion that hits a conflict is undone and its reason is recorded, and it is not tried again by itself', async () => {
  const r = newRepo('deferred-conflict');
  const id = await deferred(r);
  pushToMain(r, 'a.txt', 'from main\n');
  await C.processQueue(r.ws);
  await C.processQueue(r.ws);
  assert.equal(task(id).failed_reason, 'git_error');
  assert.match((await listed(r.ws, id)).completion_error, /conflicts in `a\.txt`/);
  assert.equal(log(id).match(/Cannot complete/g)!.length, 1);
  assert.equal(onMain(r, 'a.txt'), 'from main');
});

dbTest('CPM being killed during a completion does not leave the task "Completing": it says so, and can be completed again', async () => {
  const r = newRepo('restart');
  const { id } = await newTask(r, { 'a.txt': 'work\n' });
  const service = new URL('./complete-task.ts', import.meta.url).href;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `const m = await import(${JSON.stringify(service)}); await m.completeTask(${JSON.stringify(id)});`],
    { detached: true, stdio: 'ignore', env: process.env, cwd: process.cwd() });
  await hold(async () => {});
  process.kill(-child.pid!, 'SIGKILL');
  await new Promise(res => child.once('exit', res));
  release();
  assert.ok((await viewed(id)).completing_since, 'the killed process left its mark');

  const { recoverInterruptedCompletions } = await import('./complete-task.js');
  assert.equal(recoverInterruptedCompletions(), 1);
  const after = await listed(r.ws, id);
  assert.equal(after.completing_since, null);
  assert.equal(after.status, 'awaiting_feedback');
  assert.match(after.completion_error, /restarted while this task was being completed/);
  assert.equal((await complete(id)).status, 200, log(id));
  assert.equal(onMain(r, 'a.txt'), 'work');
  assert.equal(task(id).completion_error, null);
});
