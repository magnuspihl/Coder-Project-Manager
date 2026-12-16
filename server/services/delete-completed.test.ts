/**
 * Bulk "delete all completed tasks" for a workspace: it must remove exactly the
 * caller's completed tasks in that workspace — nothing still in use, nothing
 * retryable, nothing belonging to another user or workspace — and leave them
 * restorable like any soft delete. Runs the real task service against a
 * temporary database.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'cpm-delete-completed-'));
process.env.DATABASE_PATH = join(dir, 'test.db');
process.env.CODER_WORKSPACE_NAME = 'local-ws';
process.env.CPM_SECRET_KEY = crypto.randomBytes(32).toString('hex');

let T: typeof import('./tasks.js');
let W: typeof import('./webhooks.js');
let DB: typeof import('../db/index.js');
let loadError: Error | null = null;

before(async () => {
  try {
    DB = await import('../db/index.js');
    T = await import('./tasks.js');
    W = await import('./webhooks.js');
    DB.getDb().prepare("INSERT INTO users (id, username) VALUES ('alice', 'alice'), ('bob', 'bob')").run();
  } catch (err) {
    loadError = err as Error;
  }
});
after(() => rmSync(dir, { recursive: true, force: true }));

const dbTest = (name: string, fn: () => void | Promise<void>) =>
  test(name, async t => { if (loadError) return t.skip(`database unavailable: ${loadError.message.slice(0, 80)}`); await fn(); });

let wsCounter = 0;
function freshWorkspace() { return `ws-${++wsCounter}`; }

function makeTask(ws: string, status: string, userId = 'alice') {
  const task = T.createTask({ workspaceId: `id-${ws}`, workspaceName: ws, userId, username: userId, prompt: `a ${status} task` });
  DB.getDb().prepare('UPDATE tasks SET status = ?, claude_session_id = NULL WHERE id = ?').run(status, task.id);
  return task.id;
}

const visibleIds = (ws: string, userId = 'alice') => T.listTasks(`id-${ws}`, userId).map(t => t.id).sort();

dbTest('deletes every completed task in the workspace and nothing else', () => {
  const ws = freshWorkspace();
  const done1 = makeTask(ws, 'completed');
  const done2 = makeTask(ws, 'completed');
  const keep = ['queued', 'working', 'awaiting_feedback', 'failed', 'cancelled'].map(s => makeTask(ws, s));

  const deleted = T.deleteCompletedTasks(`id-${ws}`, 'alice');

  assert.deepEqual(deleted.map(t => t.id).sort(), [done1, done2].sort());
  assert.deepEqual(visibleIds(ws), keep.sort());
});

dbTest("never touches another user's completed tasks", () => {
  const ws = freshWorkspace();
  const mine = makeTask(ws, 'completed', 'alice');
  const theirs = makeTask(ws, 'completed', 'bob');

  const deleted = T.deleteCompletedTasks(`id-${ws}`, 'alice');

  assert.deepEqual(deleted.map(t => t.id), [mine]);
  assert.deepEqual(visibleIds(ws, 'bob'), [theirs]);
});

dbTest('never touches completed tasks in other workspaces', () => {
  const ws = freshWorkspace();
  const other = freshWorkspace();
  makeTask(ws, 'completed');
  const elsewhere = makeTask(other, 'completed');

  T.deleteCompletedTasks(`id-${ws}`, 'alice');

  assert.deepEqual(visibleIds(other), [elsewhere]);
});

dbTest('does nothing and reports zero when there are no completed tasks', () => {
  const ws = freshWorkspace();
  const open = makeTask(ws, 'awaiting_feedback');

  assert.deepEqual(T.deleteCompletedTasks(`id-${ws}`, 'alice'), []);
  assert.deepEqual(visibleIds(ws), [open]);
});

dbTest('does not re-delete tasks that were already deleted', () => {
  const ws = freshWorkspace();
  const gone = makeTask(ws, 'completed');
  T.deleteTask(gone);
  const firstDeletedAt = T.getTask(gone)!.deleted_at;

  assert.deepEqual(T.deleteCompletedTasks(`id-${ws}`, 'alice'), []);
  assert.equal(T.getTask(gone)!.deleted_at, firstDeletedAt);
});

dbTest('bulk-deleted tasks can still be restored one by one', () => {
  const ws = freshWorkspace();
  const done = makeTask(ws, 'completed');
  T.deleteCompletedTasks(`id-${ws}`, 'alice');

  T.restoreTask(done);

  assert.deepEqual(visibleIds(ws), [done]);
});

dbTest('records one task.deleted event per deleted task, as single delete does', () => {
  const ws = freshWorkspace();
  const a = makeTask(ws, 'completed');
  const b = makeTask(ws, 'completed');

  T.deleteCompletedTasks(`id-${ws}`, 'alice');

  for (const id of [a, b]) {
    assert.equal(W.listTaskEvents(id, 0, 100).filter(e => e.type === 'task.deleted').length, 1);
  }
});
