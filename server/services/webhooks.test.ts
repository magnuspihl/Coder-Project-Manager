/**
 * Outgoing webhooks: signing, one event per status transition on every path that
 * changes status, the persisted outbox with retry/backoff (including across a
 * simulated restart), target filters, and an emitter that can never break the
 * state change that triggered it. Runs the real task service and review routing
 * against a temporary database; the HTTP layer is a recording fake.
 */
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'cpm-webhooks-'));
process.env.DATABASE_PATH = join(dir, 'test.db');
process.env.CODER_WORKSPACE_NAME = 'local-ws';
process.env.CPM_CHECKPOINTS_BASE = join(dir, 'checkpoints');
process.env.CPM_SECRET_KEY = crypto.randomBytes(32).toString('hex');

let T: typeof import('./tasks.js');
let C: typeof import('./claude.js');
let W: typeof import('./webhooks.js');
let DB: typeof import('../db/index.js');
let loadError: Error | null = null;

before(async () => {
  try {
    DB = await import('../db/index.js');
    T = await import('./tasks.js');
    C = await import('./claude.js');
    W = await import('./webhooks.js');
    DB.getDb().prepare("INSERT INTO users (id, username) VALUES ('u', 'tester')").run();
  } catch (err) {
    loadError = err as Error;
  }
});
after(() => {
  W?.setWebhookTransport(null);
  rmSync(dir, { recursive: true, force: true });
});

const dbTest = (name: string, fn: () => void | Promise<void>) =>
  test(name, async t => { if (loadError) return t.skip(`database unavailable: ${loadError.message.slice(0, 80)}`); await fn(); });

const SECRET = 'a-very-long-shared-secret-123';

interface Sent { url: string; headers: Record<string, string>; body: string }
let sent: Sent[] = [];
/** Status to answer per call; when exhausted, keeps answering the last one. */
let replies: Array<number | Error> = [200];

beforeEach(() => {
  if (loadError) return;
  sent = [];
  replies = [200];
  const db = DB.getDb();
  db.exec('DELETE FROM webhook_deliveries; DELETE FROM webhook_targets;');
  W.setWebhookTransport(async (url, init) => {
    sent.push({ url, headers: init.headers, body: init.body });
    const r = replies.length > 1 ? replies.shift()! : replies[0];
    if (r instanceof Error) throw r;
    return { status: r, body: r >= 300 ? 'nope' : 'ok' };
  });
});

let wsCounter = 0;
function newTask(workspaceName = `ws-${++wsCounter}`) {
  const task = T.createTask({ workspaceId: `id-${workspaceName}`, workspaceName, userId: 'u', username: 'tester', prompt: 'Fix the parser\nSECRET PROMPT TEXT with details' });
  // No session id: interrupt/cancel would otherwise pkill by it on the local "workspace".
  DB.getDb().prepare('UPDATE tasks SET claude_session_id = NULL WHERE id = ?').run(task.id);
  return T.getTask(task.id)!;
}

type Env = { id: string; type: string; created_at: string; data: Record<string, any> };
function events(taskId: string, type?: string): Env[] {
  return W.listTaskEvents(taskId, 0, 500).filter(e => !type || e.type === type);
}
function statusEvents(taskId: string) {
  return events(taskId, 'task.status_changed').map(e => `${e.data.old_status}->${e.data.new_status}`);
}
function addTarget(opts: Partial<Parameters<typeof W.createTarget>[0]> = {}) {
  return W.createTarget({ name: 'recv', url: 'https://receiver.example/hook', secret: SECRET, ...opts });
}
function deliveries(targetId: string) {
  return W.listDeliveries(targetId, 200);
}

// ─── Signing ────────────────────────────────────────────────────────────────

dbTest('the signature is sha256= followed by the hex HMAC-SHA256 of the raw body with the target secret', () => {
  const body = '{"id":"x","type":"task.created"}';
  const expected = 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
  assert.equal(W.signBody(SECRET, body), expected);
});

dbTest('signature verification accepts the genuine signature and rejects a tampered body, a wrong secret, or a missing header', () => {
  const body = JSON.stringify({ id: '1', type: 'task.status_changed', data: { new_status: 'completed' } });
  const sig = W.signBody(SECRET, body);
  assert.equal(W.verifySignature(SECRET, body, sig), true);
  assert.equal(W.verifySignature(SECRET, body.replace('completed', 'failed'), sig), false);
  assert.equal(W.verifySignature('another-secret-entirely-xyz', body, sig), false);
  assert.equal(W.verifySignature(SECRET, body, undefined), false);
  assert.equal(W.verifySignature(SECRET, body, sig.replace('sha256=', '')), false);
});

dbTest('a delivered request carries the event, delivery and signature headers, and the signature verifies against the exact bytes sent', async () => {
  const target = addTarget();
  const task = newTask();
  await W.processDueDeliveries();
  assert.equal(sent.length, 1);
  const req = sent[0];
  const env = JSON.parse(req.body) as Env;
  assert.equal(req.headers['X-CPM-Event'], 'task.created');
  assert.equal(req.headers['X-CPM-Delivery'], env.id);
  assert.equal(req.headers['Content-Type'], 'application/json');
  assert.ok(W.verifySignature(SECRET, req.body, req.headers['X-CPM-Signature']));
  assert.deepEqual(Object.keys(env).sort(), ['created_at', 'data', 'id', 'type']);
  assert.match(env.id, /^[0-9a-f-]{36}$/);
  assert.equal(env.data.task_id, task.id);
  assert.equal(deliveries(target.id)[0].status, 'delivered');
});

dbTest('payloads never contain the task prompt or message text', async () => {
  addTarget();
  const task = newTask();
  T.addMessage(task.id, 'assistant', 'PRIVATE MESSAGE CONTENT');
  T.updateTaskStatus(task.id, 'working');
  T.updateTaskStatus(task.id, 'awaiting_feedback');
  T.deleteTask(task.id);
  await W.processDueDeliveries();
  assert.ok(sent.length >= 4);
  for (const s of sent) {
    assert.doesNotMatch(s.body, /SECRET PROMPT TEXT|PRIVATE MESSAGE CONTENT/);
    assert.doesNotMatch(s.body, new RegExp(SECRET));
  }
});

// ─── One event per transition ───────────────────────────────────────────────

dbTest('every status transition emits exactly one task.status_changed event, and re-setting the same status emits none', () => {
  const task = newTask();
  const path = ['working', 'awaiting_feedback', 'queued', 'working', 'failed', 'queued', 'working', 'cancelled', 'queued', 'working', 'awaiting_feedback', 'completed'];
  for (const s of path) T.updateTaskStatus(task.id, s);
  T.updateTaskStatus(task.id, 'completed'); // not a transition
  const expected: string[] = [];
  let prev = 'queued';
  for (const s of path) { expected.push(`${prev}->${s}`); prev = s; }
  assert.deepEqual(statusEvents(task.id), expected);
});

dbTest('a task.created event is emitted once on creation and task.deleted once on soft-delete (not again on a repeat delete)', () => {
  const task = newTask('creator-ws');
  const created = events(task.id, 'task.created');
  assert.equal(created.length, 1);
  assert.equal(created[0].data.status, 'queued');
  assert.equal(created[0].data.workspace_name, 'creator-ws');
  T.deleteTask(task.id);
  T.deleteTask(task.id);
  assert.equal(events(task.id, 'task.deleted').length, 1);
});

dbTest('a failed transition carries the failed_reason, and other transitions carry null', () => {
  const task = newTask();
  T.updateTaskStatus(task.id, 'working');
  T.updateTaskStatus(task.id, 'failed', 'spawn_error');
  T.updateTaskStatus(task.id, 'queued');
  const [, failed, requeued] = events(task.id, 'task.status_changed');
  assert.equal(failed.data.failed_reason, 'spawn_error');
  assert.equal(requeued.data.failed_reason, null);
});

dbTest('the status payload has the documented fields and a per-task sequence that increases by one per event', () => {
  const task = newTask('seq-ws');
  T.setActiveTaskTurnRole(task.id, 'implementer');
  T.updateTaskStatus(task.id, 'working');
  const all = events(task.id);
  assert.deepEqual(all.map(e => e.data.sequence), all.map((_, i) => i + 1));
  const ev = all.find(e => e.type === 'task.status_changed')!;
  assert.deepEqual(Object.keys(ev.data).sort(), [
    'active_turn_role', 'asleep', 'failed_reason', 'last_turn_ended', 'last_turn_number', 'last_turn_role',
    'new_status', 'old_status', 'review_loop_count', 'sequence', 'task_id', 'timestamp', 'title',
    'wake_at', 'wake_file', 'workspace_id', 'workspace_name',
  ]);
  assert.equal(ev.data.active_turn_role, 'implementer');
  assert.equal(ev.data.workspace_id, 'id-seq-ws');
  assert.equal(ev.data.timestamp, ev.created_at);
});

dbTest('an implementer interrupt emits exactly one working -> awaiting_feedback event naming the implementer turn that ended', () => {
  const task = newTask();
  T.setActiveTaskTurnRole(task.id, 'implementer');
  T.updateTaskStatus(task.id, 'working');
  T.createTaskTurn({ taskId: task.id, role: 'implementer' });
  C.interruptTask(task.id);
  assert.deepEqual(statusEvents(task.id), ['queued->working', 'working->awaiting_feedback']);
  const last = events(task.id, 'task.status_changed').pop()!;
  assert.equal(last.data.last_turn_role, 'implementer');
});

dbTest('a reviewer interrupt emits one task.review_finished (no outcome) and one working -> awaiting_feedback', () => {
  const task = newTask();
  T.setActiveTaskTurnRole(task.id, 'reviewer');
  T.updateTaskStatus(task.id, 'working');
  // Real reviewer turns always carry their own session id; interruptReviewer
  // closes the open turn by it.
  T.createTaskTurn({ taskId: task.id, role: 'reviewer', claudeSessionId: crypto.randomUUID() });
  C.interruptTask(task.id);
  assert.deepEqual(statusEvents(task.id), ['queued->working', 'working->awaiting_feedback']);
  const reviews = events(task.id, 'task.review_finished');
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].data.review_outcome, null);
  assert.equal(reviews[0].data.test_verified, false);
  const last = events(task.id, 'task.status_changed').pop()!;
  assert.equal(last.data.last_turn_role, 'reviewer');
  assert.equal(last.data.active_turn_role, null);
});

dbTest('a cancel (kill, then cancelled) emits exactly one working -> cancelled event', () => {
  const task = newTask();
  T.updateTaskStatus(task.id, 'working');
  C.cancelTask(task.id);
  T.updateTaskStatus(task.id, 'cancelled');
  assert.deepEqual(statusEvents(task.id), ['queued->working', 'working->cancelled']);
});

dbTest('a reviewer launch failure emits one failed task.review_finished and one working -> awaiting_feedback', () => {
  const task = newTask();
  T.setActiveTaskTurnRole(task.id, 'reviewer');
  T.updateTaskStatus(task.id, 'working');
  T.createTaskTurn({ taskId: task.id, role: 'reviewer' });
  C.failReviewerLaunch(T.getTask(task.id)!, new Error('ssh down'));
  const reviews = events(task.id, 'task.review_finished');
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].data.review_outcome, 'fail');
  assert.deepEqual(statusEvents(task.id), ['queued->working', 'working->awaiting_feedback']);
});

dbTest('a passing opinion review emits task.review_finished with outcome, mode, test_verified=false and loop count, then one status event', () => {
  const task = newTask();
  T.updateTaskStatus(task.id, 'working');
  const turn = T.createTaskTurn({ taskId: task.id, role: 'reviewer' });
  T.setTurnReview(turn.id, 'opinion', null);
  C.routeVerifiedReview(T.getTask(task.id)!, turn.id, { outcome: 'pass', summary: 'fine' }, 'opinion', [], null);
  const reviews = events(task.id, 'task.review_finished');
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].data.review_outcome, 'pass');
  assert.equal(reviews[0].data.review_mode, 'opinion');
  assert.equal(reviews[0].data.test_verified, false);
  assert.equal(reviews[0].data.passed, false, 'an opinion pass is not a test-verified pass');
  assert.equal(reviews[0].data.turn_number, turn.turn_number);
  assert.equal(typeof reviews[0].data.review_loop_count, 'number');
  assert.deepEqual(statusEvents(task.id), ['queued->working', 'working->awaiting_feedback']);
});

dbTest('a review that hits the loop cap and escalates emits one review_finished (fail) and one status event', () => {
  const task = newTask();
  T.setTaskAutoReview(task.id, true);
  T.updateTaskStatus(task.id, 'working');
  DB.getDb().prepare('UPDATE tasks SET review_loop_count = ? WHERE id = ?').run(C.MAX_REVIEW_LOOPS - 1, task.id);
  const turn = T.createTaskTurn({ taskId: task.id, role: 'reviewer' });
  T.setTurnReview(turn.id, 'opinion', null);
  C.routeVerifiedReview(T.getTask(task.id)!, turn.id,
    { outcome: 'fail', summary: 'broken', issues: [{ text: 'it crashes on empty input' }] }, 'opinion', [], null);
  const reviews = events(task.id, 'task.review_finished');
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].data.review_outcome, 'fail');
  // Read when the turn closes — before this verdict's routing spends a round.
  assert.equal(reviews[0].data.review_loop_count, C.MAX_REVIEW_LOOPS - 1);
  assert.deepEqual(statusEvents(task.id), ['queued->working', 'working->awaiting_feedback']);
  assert.equal(events(task.id, 'task.status_changed').pop()!.data.review_loop_count, C.MAX_REVIEW_LOOPS);
});

dbTest('closing a reviewer turn twice emits only one task.review_finished; implementer turns emit none', () => {
  const task = newTask();
  const impl = T.createTaskTurn({ taskId: task.id, role: 'implementer' });
  T.completeTaskTurn(impl.id);
  const rev = T.createTaskTurn({ taskId: task.id, role: 'reviewer' });
  T.completeTaskTurn(rev.id, 'pass', 'ok');
  T.completeTaskTurn(rev.id, 'pass', 'ok again');
  assert.equal(events(task.id, 'task.review_finished').length, 1);
});

dbTest('a proof-mode pass reports test_verified=true; an unverified outcome reports false', () => {
  const task = newTask();
  const a = T.createTaskTurn({ taskId: task.id, role: 'reviewer' });
  T.setTurnReview(a.id, 'proof', null);
  T.completeTaskTurn(a.id, 'pass', 'ok');
  const b = T.createTaskTurn({ taskId: task.id, role: 'reviewer' });
  T.setTurnReview(b.id, 'proof', null);
  T.completeTaskTurn(b.id, 'unverified', 'no runner');
  const [ra, rb] = events(task.id, 'task.review_finished');
  assert.equal(ra.data.test_verified, true);
  assert.equal(ra.data.passed, true);
  assert.equal(rb.data.test_verified, false);
  assert.equal(rb.data.review_outcome, 'unverified');
});

dbTest('status changes made by a startup migration are emitted once when the dispatcher drains them', () => {
  const task = newTask();
  DB.startupStatusTransitions.push({ taskId: task.id, oldStatus: 'working', newStatus: 'failed', failedReason: 'Server upgraded' });
  W.drainStartupTransitions();
  W.drainStartupTransitions();
  assert.deepEqual(statusEvents(task.id), ['working->failed']);
});

dbTest('no server code writes tasks.status except updateTaskStatus and the recorded startup migration', () => {
  const serverDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) files.push(p);
    }
  };
  walk(serverDir);
  const hits: string[] = [];
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    // Each UPDATE on tasks, cut at its WHERE: does its SET clause assign status?
    // \bstatus does not match preview_status (underscore is a word character).
    const re = /UPDATE\s+tasks\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const where = src.indexOf('WHERE', m.index);
      const setClause = src.slice(m.index, where === -1 ? m.index + 400 : where);
      if (/\bstatus\s*=/.test(setClause)) hits.push(relative(serverDir, f));
    }
  }
  assert.deepEqual(hits.sort(), ['db/index.ts', 'services/tasks.ts', 'services/tasks.ts', 'services/tasks.ts']);
  const dbSrc = readFileSync(join(serverDir, 'db/index.ts'), 'utf8');
  assert.match(dbSrc, /startupStatusTransitions\.push/, 'the migration must report what it changed');
});

// ─── Delivery, retries, persistence ─────────────────────────────────────────

dbTest('non-2xx responses and network errors are retried with exponential backoff, then marked failed after 6 attempts', async () => {
  const target = addTarget({ eventTypes: ['task.deleted'] });
  const task = newTask();
  replies = [500, new Error('connect ECONNREFUSED'), 503, 404, 500, 502];
  T.deleteTask(task.id);

  let clock = Date.now();
  const now = () => clock;
  const gaps: number[] = [];
  for (let i = 0; i < W.MAX_ATTEMPTS; i++) {
    assert.equal(await W.processDueDeliveries(now), 1, `attempt ${i + 1} is due`);
    const d = deliveries(target.id)[0];
    assert.equal(d.attempts, i + 1);
    if (i < W.MAX_ATTEMPTS - 1) {
      assert.equal(d.status, 'pending');
      const wait = Date.parse(d.nextAttemptAt!) - clock;
      gaps.push(wait);
      // Not due a moment before the backoff elapses.
      clock += wait - 1000;
      assert.equal(await W.processDueDeliveries(now), 0);
      clock += 1000;
    }
  }
  assert.deepEqual(gaps, W.RETRY_DELAYS_MS);
  assert.ok(gaps.every((g, i) => i === 0 || g === gaps[i - 1] * 2), 'each wait doubles');
  const total = gaps.reduce((a, b) => a + b, 0);
  assert.ok(total >= 55 * 60_000 && total <= 70 * 60_000, `about an hour in total (${total / 60_000} min)`);

  const final = deliveries(target.id)[0];
  assert.equal(final.status, 'failed');
  assert.equal(final.lastStatusCode, 502);
  assert.match(final.lastError!, /HTTP 502/);
  assert.equal(sent.length, W.MAX_ATTEMPTS);
  assert.equal(await W.processDueDeliveries(() => clock + 10 * 3_600_000), 0, 'a failed delivery is never retried again');
});

dbTest('a network error is recorded as the last error without status code, and a later success delivers', async () => {
  const target = addTarget({ eventTypes: ['task.deleted'] });
  const task = newTask();
  replies = [new Error('getaddrinfo ENOTFOUND'), 200];
  T.deleteTask(task.id);
  let clock = Date.now();
  await W.processDueDeliveries(() => clock);
  let d = deliveries(target.id)[0];
  assert.equal(d.lastStatusCode, null);
  assert.match(d.lastError!, /ENOTFOUND/);
  clock += W.RETRY_DELAYS_MS[0];
  await W.processDueDeliveries(() => clock);
  d = deliveries(target.id)[0];
  assert.equal(d.status, 'delivered');
  assert.equal(d.attempts, 2);
});

dbTest('pending deliveries survive a simulated restart: a fresh process picks them up from the database', async () => {
  const target = addTarget({ eventTypes: ['task.status_changed'] });
  const task = newTask();
  T.updateTaskStatus(task.id, 'working');
  replies = [500];
  await W.processDueDeliveries();
  assert.equal(deliveries(target.id)[0].status, 'pending');

  // "Restart": a brand-new connection to the same file sees the outbox as it was.
  const Database = (await import('better-sqlite3')).default;
  const reopened = new Database(process.env.DATABASE_PATH!);
  const row = reopened.prepare(
    "SELECT d.status, d.attempts, e.type FROM webhook_deliveries d JOIN webhook_events e ON e.id = d.event_id WHERE d.target_id = ?",
  ).get(target.id) as { status: string; attempts: number; type: string };
  reopened.close();
  assert.deepEqual(row, { status: 'pending', attempts: 1, type: 'task.status_changed' });

  // A freshly loaded webhooks module (new in-memory state, as after a restart) delivers it.
  const fresh = await import(`./webhooks.js?restart=${Date.now()}`) as typeof import('./webhooks.js');
  const delivered: string[] = [];
  fresh.setWebhookTransport(async (_url, init) => { delivered.push(init.headers['X-CPM-Event']); return { status: 204 }; });
  await fresh.processDueDeliveries(() => Date.now() + W.RETRY_DELAYS_MS[0]);
  assert.deepEqual(delivered, ['task.status_changed']);
  assert.equal(deliveries(target.id)[0].status, 'delivered');
});

dbTest("a task's events reach a target in sequence order: a later event waits while an earlier one is still retrying", async () => {
  const target = addTarget({ eventTypes: ['task.status_changed'] });
  const task = newTask();
  T.updateTaskStatus(task.id, 'working');
  T.updateTaskStatus(task.id, 'awaiting_feedback');
  replies = [500, 200];
  let clock = Date.now();
  await W.processDueDeliveries(() => clock);
  assert.equal(sent.length, 1, 'the second event is held behind the failing first');
  clock += W.RETRY_DELAYS_MS[0];
  await W.processDueDeliveries(() => clock);
  const seqs = sent.map(s => JSON.parse(s.body).data.sequence as number);
  assert.equal(sent.length, 3);
  assert.equal(seqs[1], seqs[0]);
  assert.ok(seqs[2] === seqs[1] + 1, 'delivered in sequence order');
  assert.ok(deliveries(target.id).every(d => d.status === 'delivered'));
});

dbTest('disabling a target drops its pending backlog instead of replaying it later', async () => {
  const target = addTarget();
  newTask();
  W.updateTarget(target.id, { enabled: false });
  assert.ok(deliveries(target.id).every(d => d.status === 'failed' && d.lastError === 'target disabled'));
  W.updateTarget(target.id, { enabled: true });
  await W.processDueDeliveries();
  assert.equal(sent.length, 0);
});

// ─── Filters ────────────────────────────────────────────────────────────────

dbTest('an event-type filter only queues the listed event types', () => {
  const only = addTarget({ eventTypes: ['task.review_finished'] });
  const all = addTarget({ name: 'all' });
  const task = newTask();
  T.updateTaskStatus(task.id, 'working');
  const rev = T.createTaskTurn({ taskId: task.id, role: 'reviewer' });
  T.completeTaskTurn(rev.id, 'pass', 'ok');
  assert.deepEqual(deliveries(only.id).map(d => d.eventType), ['task.review_finished']);
  assert.deepEqual(deliveries(all.id).map(d => d.eventType).sort(), ['task.created', 'task.review_finished', 'task.status_changed']);
});

dbTest('a workspace filter matches by workspace name (case-insensitive) or id, and skips other workspaces', () => {
  const byName = addTarget({ workspaces: ['Alpha'] });
  const byId = addTarget({ name: 'by-id', workspaces: ['id-beta'] });
  newTask('alpha');
  newTask('beta');
  newTask('gamma');
  assert.equal(deliveries(byName.id).length, 1);
  assert.equal(deliveries(byName.id)[0].taskTitle !== undefined, true);
  assert.equal(deliveries(byId.id).length, 1);
});

dbTest('a disabled target receives nothing, but events are still recorded for catch-up', () => {
  const target = addTarget({ enabled: false });
  const task = newTask();
  assert.equal(deliveries(target.id).length, 0);
  assert.equal(events(task.id, 'task.created').length, 1);
});

dbTest('list_task_events catch-up returns only events after the given sequence', () => {
  const task = newTask();
  T.updateTaskStatus(task.id, 'working');
  T.updateTaskStatus(task.id, 'awaiting_feedback');
  const after1 = W.listTaskEvents(task.id, 1);
  assert.deepEqual(after1.map(e => e.data.sequence), [2, 3]);
});

// ─── The emitter never blocks or throws ─────────────────────────────────────

dbTest('the status change succeeds and nothing throws when recording the event fails', () => {
  const task = newTask();
  const db = DB.getDb();
  db.exec('ALTER TABLE webhook_events RENAME TO webhook_events_hidden');
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...a: unknown[]) => { errors.push(a); };
  try {
    assert.doesNotThrow(() => T.updateTaskStatus(task.id, 'working'));
    assert.doesNotThrow(() => T.deleteTask(task.id));
  } finally {
    console.error = origError;
    db.exec('ALTER TABLE webhook_events_hidden RENAME TO webhook_events');
  }
  assert.equal(T.getTask(task.id)!.status, 'working');
  assert.ok(T.getTask(task.id)!.deleted_at);
  assert.ok(errors.length >= 2, 'the failure is logged');
});

dbTest('emitting does not wait for the receiver: no HTTP request is made inside the state change', () => {
  addTarget();
  let calls = 0;
  W.setWebhookTransport(async () => { calls++; return new Promise(() => {}); });
  const task = newTask();
  T.updateTaskStatus(task.id, 'working');
  assert.equal(calls, 0);
  assert.equal(T.getTask(task.id)!.status, 'working');
});

dbTest('a receiver that hangs or throws does not make the dispatcher throw', async () => {
  const target = addTarget();
  newTask();
  W.setWebhookTransport(async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); });
  await assert.doesNotReject(W.processDueDeliveries());
  assert.match(deliveries(target.id)[0].lastError!, /timed out after 10s/);
});

// ─── Admin helpers ──────────────────────────────────────────────────────────

dbTest('only http and https URLs are accepted', () => {
  assert.equal(W.validateWebhookUrl('https://x.example/h'), null);
  assert.equal(W.validateWebhookUrl('http://10.0.0.5:8080/h'), null);
  assert.match(W.validateWebhookUrl('ftp://x.example/h')!, /http or https/);
  assert.match(W.validateWebhookUrl('file:///etc/passwd')!, /http or https/);
  assert.match(W.validateWebhookUrl('javascript:alert(1)')!, /http or https/);
  assert.match(W.validateWebhookUrl('not a url')!, /valid URL/);
  assert.match(W.validateWebhookUrl('')!, /required/);
});

dbTest('the secret is encrypted at rest and never returned by the target view', () => {
  const target = addTarget();
  const row = DB.getDb().prepare('SELECT secret_enc FROM webhook_targets WHERE id = ?').get(target.id) as { secret_enc: string };
  assert.ok(!row.secret_enc.includes(SECRET));
  assert.ok(!JSON.stringify(W.listTargets()).includes(SECRET));
  assert.equal(target.secretHint, SECRET.slice(-4));
  assert.match(W.validateSecret('short')!, /at least 16/);
});

dbTest('a test event is delivered immediately to that target only, ignoring its filters', async () => {
  const target = addTarget({ eventTypes: ['task.deleted'], workspaces: ['nowhere'] });
  const other = addTarget({ name: 'other' });
  const d = await W.sendTestEvent(target.id, 'admin');
  assert.equal(d!.status, 'delivered');
  assert.equal(d!.eventType, 'webhook.test');
  assert.equal(d!.lastStatusCode, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].headers['X-CPM-Event'], 'webhook.test');
  assert.equal(deliveries(other.id).length, 0);
  assert.equal(await W.sendTestEvent('missing', null), null);
});

dbTest('a failing test event to a disabled target gets one attempt and is marked failed, never left pending', async () => {
  const target = addTarget({ enabled: false });
  replies = [500];
  const d = await W.sendTestEvent(target.id, 'admin');
  assert.equal(d!.status, 'failed');
  assert.equal(d!.attempts, 1);
  assert.match(d!.lastError!, /HTTP 500/);
  W.updateTarget(target.id, { enabled: true });
  await W.processDueDeliveries(() => Date.now() + 3_600_000);
  assert.equal(sent.length, 1, 'not replayed when the target is re-enabled');
});

dbTest('a delivery left pending for a target that is disabled is settled as failed by the dispatcher', async () => {
  const target = addTarget({ eventTypes: ['task.deleted'] });
  const task = newTask();
  T.deleteTask(task.id);
  // Disable behind the service's back, as an out-of-band change would.
  DB.getDb().prepare('UPDATE webhook_targets SET enabled = 0 WHERE id = ?').run(target.id);
  await W.processDueDeliveries();
  const [d] = deliveries(target.id);
  assert.equal(d.status, 'failed');
  assert.match(d.lastError!, /target disabled/);
  assert.equal(sent.length, 0);
});

dbTest('task.wakes_paused reaches a target subscribed to everything at once, and one with its own list only after it is added there', async () => {
  const everything = addTarget();
  const listed = addTarget({ eventTypes: ['task.status_changed'] });
  const task = newTask();
  W.emitWakesPaused(task.id);
  assert.equal(events(task.id, 'task.wakes_paused').length, 1);
  assert.deepEqual(deliveries(listed.id).filter(d => d.eventType === 'task.wakes_paused'), []);
  assert.equal(deliveries(everything.id).filter(d => d.eventType === 'task.wakes_paused').length, 1);

  // The older list still works, and the new type can be added to it.
  T.updateTaskStatus(task.id, 'working');
  assert.equal(deliveries(listed.id).filter(d => d.eventType === 'task.status_changed').length, 1);
  const [types, error] = W.normalizeEventTypes(['task.status_changed', 'task.wakes_paused']);
  assert.equal(error, null);
  W.updateTarget(listed.id, { eventTypes: types });
  W.emitWakesPaused(task.id);
  assert.equal(deliveries(listed.id).filter(d => d.eventType === 'task.wakes_paused').length, 1);
});
