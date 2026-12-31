import crypto from 'crypto';
import { v4 as uuid } from 'uuid';
import { getDb, startupStatusTransitions } from '../db/index.js';
import { encryptSecret, decryptSecret } from './secrets.js';

/**
 * Outgoing webhooks: CPM pushes signed task events to admin-configured URLs so
 * other systems can react to state changes instead of polling.
 *
 * Emission is synchronous and cheap — one transaction that appends the event
 * and one outbox row per matching target — and never throws into the caller.
 * Delivery is asynchronous: a dispatcher drains the outbox (webhook_deliveries),
 * retrying with exponential backoff. Because the outbox is in SQLite, pending
 * deliveries survive a restart.
 *
 * Ordering: every task event carries `data.sequence`, a per-task counter that
 * increases by one per event. The dispatcher also delivers a task's events to a
 * given target strictly in order — event N+1 is held until N is delivered or has
 * permanently failed — so receivers normally see them in sequence, and can use
 * the number to detect a gap (and backfill with MCP list_task_events).
 *
 * Payloads are metadata only: no prompt text, no message content. The wire
 * format is documented in docs/SPEC.md §12.
 */

export const TASK_EVENT_TYPES = [
  'task.created',
  'task.status_changed',
  'task.review_finished',
  'task.wakes_paused',
  'task.deleted',
] as const;
export type TaskEventType = typeof TASK_EVENT_TYPES[number];
export type WebhookEventType = TaskEventType | 'webhook.test';

/** Total delivery attempts per (event, target) before it is marked failed. */
export const MAX_ATTEMPTS = 6;
/**
 * Wait before attempt n+1 after attempt n failed: 2, 4, 8, 16, 32 minutes —
 * the last attempt lands about an hour after the first.
 */
export const RETRY_DELAYS_MS = [2, 4, 8, 16, 32].map(m => m * 60_000);
export const REQUEST_TIMEOUT_MS = 10_000;
/** Events older than this are pruned once none of their deliveries is pending. */
export const EVENT_RETENTION_DAYS = 30;

const DISPATCH_INTERVAL_MS = 15_000;
const PRUNE_INTERVAL_MS = 60 * 60_000;
const MAX_PARALLEL = 8;
const MAX_ERROR_LENGTH = 300;

// ─── Signing ────────────────────────────────────────────────────────────────

/** `sha256=<hex HMAC-SHA256 of the raw body, keyed with the target's secret>`. */
export function signBody(secret: string, body: string): string {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}

/** Constant-time check of an X-CPM-Signature header against the raw body. */
export function verifySignature(secret: string, body: string, header: string | null | undefined): boolean {
  if (!header) return false;
  const expected = Buffer.from(signBody(secret, body), 'utf8');
  const given = Buffer.from(header.trim(), 'utf8');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// ─── Targets ────────────────────────────────────────────────────────────────

interface TargetRow {
  id: string;
  name: string;
  url: string;
  secret_enc: string;
  secret_hint: string;
  enabled: number;
  event_types: string | null;
  workspaces: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** A target as the API returns it. The secret never leaves the server. */
export interface WebhookTarget {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  /** null = every event type. */
  eventTypes: TaskEventType[] | null;
  /** Workspace names or ids; null = every workspace. */
  workspaces: string[] | null;
  secretHint: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  counts: { pending: number; delivered: number; failed: number };
}

export const MIN_SECRET_LENGTH = 16;
const MAX_SECRET_LENGTH = 512;
const MAX_URL_LENGTH = 2048;
const MAX_NAME_LENGTH = 80;
const MAX_WORKSPACES = 100;

function parseList(json: string | null): string[] | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) && v.length > 0 ? v.map(String) : null;
  } catch {
    return null;
  }
}

function toView(row: TargetRow): WebhookTarget {
  const counts = { pending: 0, delivered: 0, failed: 0 };
  const rows = getDb().prepare(
    'SELECT status, COUNT(*) AS n FROM webhook_deliveries WHERE target_id = ? GROUP BY status',
  ).all(row.id) as Array<{ status: keyof typeof counts; n: number }>;
  for (const r of rows) if (r.status in counts) counts[r.status] = r.n;
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    enabled: row.enabled === 1,
    eventTypes: parseList(row.event_types) as TaskEventType[] | null,
    workspaces: parseList(row.workspaces),
    secretHint: row.secret_hint,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    counts,
  };
}

/** Returns an error message, or null when the URL is an acceptable http(s) target. */
export function validateWebhookUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return 'url is required';
  const value = raw.trim();
  if (value.length > MAX_URL_LENGTH) return `url must be at most ${MAX_URL_LENGTH} characters`;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return 'url is not a valid URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'url must use http or https';
  return null;
}

export function validateSecret(raw: unknown): string | null {
  if (typeof raw !== 'string') return 'secret is required';
  const s = raw.trim();
  if (s.length < MIN_SECRET_LENGTH) return `secret must be at least ${MIN_SECRET_LENGTH} characters`;
  if (s.length > MAX_SECRET_LENGTH) return `secret must be at most ${MAX_SECRET_LENGTH} characters`;
  return null;
}

/** Validates an event-type filter. null/[] = all types. Returns [value, error]. */
export function normalizeEventTypes(raw: unknown): [TaskEventType[] | null, string | null] {
  if (raw === null || raw === undefined) return [null, null];
  if (!Array.isArray(raw)) return [null, 'eventTypes must be an array'];
  const unknown = raw.filter(t => !TASK_EVENT_TYPES.includes(t as TaskEventType));
  if (unknown.length) return [null, `unknown event type(s): ${unknown.map(String).join(', ')}`];
  const set = [...new Set(raw as TaskEventType[])];
  return [set.length ? set : null, null];
}

/** Validates a workspace filter. null/[] = all workspaces. Returns [value, error]. */
export function normalizeWorkspaces(raw: unknown): [string[] | null, string | null] {
  if (raw === null || raw === undefined) return [null, null];
  if (!Array.isArray(raw) || raw.some(w => typeof w !== 'string')) return [null, 'workspaces must be an array of strings'];
  const list = [...new Set((raw as string[]).map(w => w.trim()).filter(Boolean))];
  if (list.length > MAX_WORKSPACES) return [null, `at most ${MAX_WORKSPACES} workspaces`];
  return [list.length ? list : null, null];
}

export function normalizeName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const n = raw.trim();
  return n && n.length <= MAX_NAME_LENGTH ? n : null;
}

function hintFor(secret: string): string {
  return secret.slice(-4);
}

export function listTargets(): WebhookTarget[] {
  const rows = getDb().prepare('SELECT * FROM webhook_targets ORDER BY created_at').all() as TargetRow[];
  return rows.map(toView);
}

export function getTarget(id: string): WebhookTarget | null {
  const row = getDb().prepare('SELECT * FROM webhook_targets WHERE id = ?').get(id) as TargetRow | undefined;
  return row ? toView(row) : null;
}

/** Inputs are assumed validated (see the validate/normalize helpers). */
export function createTarget(params: {
  name: string;
  url: string;
  secret: string;
  enabled?: boolean;
  eventTypes?: TaskEventType[] | null;
  workspaces?: string[] | null;
  createdBy?: string | null;
}): WebhookTarget {
  const id = uuid();
  const now = new Date().toISOString();
  const secret = params.secret.trim();
  getDb().prepare(
    `INSERT INTO webhook_targets (id, name, url, secret_enc, secret_hint, enabled, event_types, workspaces, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, params.name, params.url.trim(), encryptSecret(secret), hintFor(secret),
    params.enabled === false ? 0 : 1,
    params.eventTypes?.length ? JSON.stringify(params.eventTypes) : null,
    params.workspaces?.length ? JSON.stringify(params.workspaces) : null,
    params.createdBy ?? null, now, now,
  );
  return getTarget(id)!;
}

export function updateTarget(id: string, patch: {
  name?: string;
  url?: string;
  secret?: string;
  enabled?: boolean;
  eventTypes?: TaskEventType[] | null;
  workspaces?: string[] | null;
}): WebhookTarget | null {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM webhook_targets WHERE id = ?').get(id) as TargetRow | undefined;
  if (!existing) return null;
  const sets: string[] = [];
  const args: unknown[] = [];
  if (patch.name !== undefined) { sets.push('name = ?'); args.push(patch.name); }
  if (patch.url !== undefined) { sets.push('url = ?'); args.push(patch.url.trim()); }
  if (patch.secret !== undefined) {
    const s = patch.secret.trim();
    sets.push('secret_enc = ?', 'secret_hint = ?');
    args.push(encryptSecret(s), hintFor(s));
  }
  if (patch.enabled !== undefined) { sets.push('enabled = ?'); args.push(patch.enabled ? 1 : 0); }
  if (patch.eventTypes !== undefined) { sets.push('event_types = ?'); args.push(patch.eventTypes?.length ? JSON.stringify(patch.eventTypes) : null); }
  if (patch.workspaces !== undefined) { sets.push('workspaces = ?'); args.push(patch.workspaces?.length ? JSON.stringify(patch.workspaces) : null); }
  const now = new Date().toISOString();
  sets.push('updated_at = ?');
  args.push(now);
  db.transaction(() => {
    db.prepare(`UPDATE webhook_targets SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
    // A disabled target gets nothing — not even a backlog replayed hours later
    // when it is re-enabled, which would deliver stale events out of context.
    if (patch.enabled === false && existing.enabled === 1) {
      db.prepare(
        `UPDATE webhook_deliveries SET status = 'failed', last_error = 'target disabled', updated_at = ?
         WHERE target_id = ? AND status = 'pending'`,
      ).run(now, id);
    }
  })();
  return getTarget(id);
}

export function deleteTarget(id: string): boolean {
  // Deliveries cascade (ON DELETE CASCADE).
  return getDb().prepare('DELETE FROM webhook_targets WHERE id = ?').run(id).changes > 0;
}

// ─── Events ─────────────────────────────────────────────────────────────────

export interface WebhookEnvelope<D = Record<string, unknown>> {
  id: string;
  type: WebhookEventType;
  created_at: string;
  data: D;
}

interface TaskSnapshot {
  id: string;
  workspace_id: string;
  workspace_name: string;
  title: string;
  status: string;
  failed_reason: string | null;
  active_turn_role: string | null;
  review_loop_count: number;
  source: string | null;
  auto_review: number;
  wake_at: string | null;
  wake_file: string | null;
  wake_note: string | null;
  wake_count: number;
}

function loadTask(taskId: string): TaskSnapshot | undefined {
  return getDb().prepare(
    `SELECT id, workspace_id, workspace_name, title, status, failed_reason, active_turn_role,
            review_loop_count, source, auto_review, wake_at, wake_file, wake_note, wake_count
     FROM tasks WHERE id = ?`,
  ).get(taskId) as TaskSnapshot | undefined;
}

function matchesTarget(target: TargetRow, type: WebhookEventType, task: { workspace_id: string; workspace_name: string }): boolean {
  const types = parseList(target.event_types);
  if (types && !types.includes(type)) return false;
  const workspaces = parseList(target.workspaces);
  if (workspaces) {
    const name = task.workspace_name.toLowerCase();
    if (!workspaces.some(w => w === task.workspace_id || w.toLowerCase() === name)) return false;
  }
  return true;
}

let dispatcherStarted = false;

/**
 * Append a task event and fan it out to matching enabled targets, atomically.
 * The per-task sequence is allocated in the same transaction, so concurrent
 * emitters can never share or skip a number.
 */
function recordTaskEvent(
  type: TaskEventType,
  task: TaskSnapshot,
  extra: Record<string, unknown>,
): WebhookEnvelope {
  const db = getDb();
  const now = new Date().toISOString();
  const id = uuid();
  let envelope!: WebhookEnvelope;
  let fannedOut = 0;
  db.transaction(() => {
    db.prepare(
      `INSERT INTO webhook_task_seq (task_id, seq) VALUES (?, 1)
       ON CONFLICT(task_id) DO UPDATE SET seq = seq + 1`,
    ).run(task.id);
    const { seq } = db.prepare('SELECT seq FROM webhook_task_seq WHERE task_id = ?').get(task.id) as { seq: number };
    envelope = {
      id,
      type,
      created_at: now,
      data: {
        task_id: task.id,
        sequence: seq,
        workspace_id: task.workspace_id,
        workspace_name: task.workspace_name,
        title: task.title,
        ...extra,
        timestamp: now,
      },
    };
    db.prepare('INSERT INTO webhook_events (id, type, task_id, seq, body, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, type, task.id, seq, JSON.stringify(envelope), now);
    const targets = db.prepare('SELECT * FROM webhook_targets WHERE enabled = 1').all() as TargetRow[];
    const insert = db.prepare(
      `INSERT INTO webhook_deliveries (id, event_id, target_id, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)`,
    );
    for (const t of targets) {
      if (!matchesTarget(t, type, task)) continue;
      insert.run(uuid(), id, t.id, now, now, now);
      fannedOut++;
    }
  })();
  if (fannedOut > 0) kickDispatcher();
  return envelope;
}

/** Wrap an emitter so it can never throw into (or block) the state change that called it. */
function safely(label: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    console.error(`[webhooks] could not record ${label}: ${(err as Error)?.message?.slice(0, 200)}`);
  }
}

function latestTurn(taskId: string): { role: string; turn_number: number; completed_at: string | null } | undefined {
  return getDb().prepare(
    'SELECT role, turn_number, completed_at FROM task_turns WHERE task_id = ? ORDER BY turn_number DESC LIMIT 1',
  ).get(taskId) as { role: string; turn_number: number; completed_at: string | null } | undefined;
}

/** Called by updateTaskStatus (the single status choke point) after a real transition. */
export function emitTaskStatusChanged(taskId: string, oldStatus: string, newStatus: string): void {
  safely('task.status_changed', () => {
    const task = loadTask(taskId);
    if (!task) return;
    const turn = latestTurn(taskId);
    // Every path that ends a turn arms the wake before it sets the status, so
    // the row read here already says whether the task is asleep.
    const asleep = newStatus === 'awaiting_feedback' && !!task.wake_at;
    recordTaskEvent('task.status_changed', task, {
      old_status: oldStatus,
      new_status: newStatus,
      active_turn_role: task.active_turn_role,
      last_turn_role: turn?.role ?? null,
      last_turn_number: turn?.turn_number ?? null,
      last_turn_ended: turn ? !!turn.completed_at : null,
      failed_reason: newStatus === 'failed' ? task.failed_reason : null,
      review_loop_count: task.review_loop_count,
      asleep,
      wake_at: asleep ? task.wake_at : null,
      wake_file: asleep ? task.wake_file : null,
    });
  });
}

/**
 * Called when the automatic wake-up cap stops a sleeping task, before its wake is
 * cleared. The status does not change, so nothing else tells a subscriber that the
 * task will not resume by itself any more.
 */
export function emitWakesPaused(taskId: string): void {
  safely('task.wakes_paused', () => {
    const task = loadTask(taskId);
    if (!task) return;
    recordTaskEvent('task.wakes_paused', task, {
      status: task.status,
      wake_count: task.wake_count,
      wake_file: task.wake_file,
      wake_note: task.wake_note,
    });
  });
}

/** Called by completeTaskTurn when a reviewer turn is closed (with or without a verdict). */
export function emitReviewFinished(turnId: string): void {
  safely('task.review_finished', () => {
    const turn = getDb().prepare(
      'SELECT task_id, role, turn_number, review_outcome, review_mode, review_summary FROM task_turns WHERE id = ?',
    ).get(turnId) as { task_id: string; role: string; turn_number: number; review_outcome: string | null; review_mode: string | null; review_summary: string | null } | undefined;
    if (!turn || turn.role !== 'reviewer') return;
    const task = loadTask(turn.task_id);
    if (!task) return;
    const outcome = turn.review_outcome;
    recordTaskEvent('task.review_finished', task, {
      turn_number: turn.turn_number,
      review_outcome: outcome,
      review_mode: turn.review_mode,
      // Same rule as get_task's review view: only a proof-mode review whose
      // tests actually ran is test-verified. An opinion review, an unverified
      // one, or a turn closed with no verdict is not.
      test_verified: turn.review_mode === 'proof' && !!outcome && outcome !== 'unverified',
      passed: outcome === 'pass' && turn.review_mode === 'proof',
      review_loop_count: task.review_loop_count,
      status: task.status,
    });
  });
}

export function emitTaskCreated(taskId: string): void {
  safely('task.created', () => {
    const task = loadTask(taskId);
    if (!task) return;
    recordTaskEvent('task.created', task, {
      status: task.status,
      source: task.source,
      auto_review: task.auto_review === 1,
    });
  });
}

export function emitTaskDeleted(taskId: string): void {
  safely('task.deleted', () => {
    const task = loadTask(taskId);
    if (!task) return;
    recordTaskEvent('task.deleted', task, { status: task.status });
  });
}

/** Events recorded for a task after `sinceSequence`, oldest first (MCP list_task_events). */
export function listTaskEvents(taskId: string, sinceSequence = 0, limit = 100): WebhookEnvelope[] {
  const rows = getDb().prepare(
    'SELECT body FROM webhook_events WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?',
  ).all(taskId, sinceSequence, Math.max(1, Math.min(limit, 500))) as Array<{ body: string }>;
  return rows.map(r => JSON.parse(r.body) as WebhookEnvelope);
}

// ─── Delivery ───────────────────────────────────────────────────────────────

export interface TransportResponse { status: number; body?: string }
export type WebhookTransport = (url: string, init: { headers: Record<string, string>; body: string; timeoutMs: number }) => Promise<TransportResponse>;

const fetchTransport: WebhookTransport = async (url, init) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: init.headers,
    body: init.body,
    // A redirect is reported as the non-2xx it is rather than followed: the
    // signed body is meant for the URL the admin configured, not wherever it
    // points next.
    redirect: 'manual',
    signal: AbortSignal.timeout(init.timeoutMs),
  });
  let body = '';
  try { body = (await res.text()).slice(0, 500); } catch { /* body is informational only */ }
  return { status: res.status, body };
};

let transport: WebhookTransport = fetchTransport;

/** Tests swap the HTTP layer out. Pass null to restore real fetch. */
export function setWebhookTransport(t: WebhookTransport | null): void {
  transport = t ?? fetchTransport;
}

interface DueRow {
  id: string;
  event_id: string;
  target_id: string;
  attempts: number;
  type: string;
  body: string;
  url: string;
  secret_enc: string;
}

/** Delivery ids currently being attempted, so no two attempts of one delivery overlap. */
const inFlight = new Set<string>();

function describeError(err: unknown): string {
  const e = err as Error & { cause?: { code?: string; message?: string } };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return `timed out after ${REQUEST_TIMEOUT_MS / 1000}s`;
  const cause = e?.cause?.code || e?.cause?.message;
  return (cause ? `${e.message}: ${cause}` : e?.message || String(err)).slice(0, MAX_ERROR_LENGTH);
}

/** One attempt of one delivery. Records the result; never throws. */
async function attempt(row: DueRow, nowMs: number, maxAttempts = MAX_ATTEMPTS): Promise<'delivered' | 'retry' | 'failed'> {
  const db = getDb();
  const attemptNo = row.attempts + 1;
  let statusCode: number | null = null;
  let error: string | null = null;
  try {
    const secret = decryptSecret(row.secret_enc);
    const res = await transport(row.url, {
      body: row.body,
      timeoutMs: REQUEST_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'CPM-Webhooks/1',
        'X-CPM-Event': row.type,
        'X-CPM-Delivery': row.event_id,
        'X-CPM-Signature': signBody(secret, row.body),
      },
    });
    statusCode = res.status;
    if (res.status < 200 || res.status >= 300) {
      error = `HTTP ${res.status}${res.body ? `: ${res.body.replace(/\s+/g, ' ').trim()}` : ''}`.slice(0, MAX_ERROR_LENGTH);
    }
  } catch (err) {
    error = describeError(err);
  }

  const now = new Date(nowMs).toISOString();
  if (!error) {
    db.prepare(
      `UPDATE webhook_deliveries SET status = 'delivered', attempts = ?, last_status_code = ?, last_error = NULL,
         delivered_at = ?, updated_at = ? WHERE id = ?`,
    ).run(attemptNo, statusCode, now, now, row.id);
    return 'delivered';
  }
  if (attemptNo >= maxAttempts) {
    db.prepare(
      `UPDATE webhook_deliveries SET status = 'failed', attempts = ?, last_status_code = ?, last_error = ?, updated_at = ? WHERE id = ?`,
    ).run(attemptNo, statusCode, error, now, row.id);
    // Never the URL or the secret — the URL may itself carry a token.
    console.warn(`[webhooks] delivery ${row.id} (${row.type}) failed permanently after ${attemptNo} attempts: ${error.slice(0, 120)}`);
    return 'failed';
  }
  const next = new Date(nowMs + RETRY_DELAYS_MS[attemptNo - 1]).toISOString();
  db.prepare(
    `UPDATE webhook_deliveries SET attempts = ?, last_status_code = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?`,
  ).run(attemptNo, statusCode, error, next, now, row.id);
  return 'retry';
}

/**
 * Deliveries that are due and at the head of their (target, task) queue: no
 * earlier event of the same task is still pending for the same target. That is
 * what keeps a task's events in order per receiver.
 */
function dueDeliveries(nowIso: string): DueRow[] {
  return getDb().prepare(
    `SELECT d.id, d.event_id, d.target_id, d.attempts, e.type, e.body, t.url, t.secret_enc
     FROM webhook_deliveries d
     JOIN webhook_events e ON e.id = d.event_id
     JOIN webhook_targets t ON t.id = d.target_id
     WHERE d.status = 'pending' AND d.next_attempt_at <= ? AND t.enabled = 1
       AND NOT EXISTS (
         SELECT 1 FROM webhook_deliveries d2
         JOIN webhook_events e2 ON e2.id = d2.event_id
         WHERE d2.target_id = d.target_id AND d2.status = 'pending'
           AND e.task_id IS NOT NULL AND e2.task_id = e.task_id AND e2.pos < e.pos
       )
     ORDER BY e.pos
     LIMIT 200`,
  ).all(nowIso) as DueRow[];
}

/**
 * Attempt every due delivery once (in parallel across receivers/tasks, in order
 * within one). When a delivery succeeds its successor in the same queue becomes
 * due immediately, so this loops until a pass makes no further progress.
 * Exported for tests; production runs it from the dispatcher timer and kicks.
 */
export async function processDueDeliveries(now: () => number = Date.now): Promise<number> {
  // The dispatcher never sends to a disabled target, so anything still pending
  // for one would otherwise sit there forever (and replay as a stale backlog on
  // re-enable). Disabling already settles the backlog; this catches the rest.
  settleDisabledTargets(now());
  let attempted = 0;
  for (let pass = 0; pass < 50; pass++) {
    const due = dueDeliveries(new Date(now()).toISOString()).filter(r => !inFlight.has(r.id));
    if (due.length === 0) break;
    let progressed = false;
    for (let i = 0; i < due.length; i += MAX_PARALLEL) {
      const batch = due.slice(i, i + MAX_PARALLEL);
      batch.forEach(r => inFlight.add(r.id));
      const results = await Promise.all(batch.map(r => attempt(r, now()).finally(() => inFlight.delete(r.id))));
      attempted += batch.length;
      if (results.some(r => r !== 'retry')) progressed = true;
    }
    if (!progressed) break;
  }
  return attempted;
}

function settleDisabledTargets(nowMs: number): void {
  getDb().prepare(
    `UPDATE webhook_deliveries SET status = 'failed', last_error = COALESCE(last_error || ' (target disabled — not retried)', 'target disabled'), updated_at = ?
     WHERE status = 'pending' AND target_id IN (SELECT id FROM webhook_targets WHERE enabled = 0)`,
  ).run(new Date(nowMs).toISOString());
}

let running = false;
let rerun = false;

async function runDispatcher(): Promise<void> {
  if (running) { rerun = true; return; }
  running = true;
  try {
    do {
      rerun = false;
      await processDueDeliveries();
    } while (rerun);
  } catch (err) {
    console.error(`[webhooks] dispatcher error: ${(err as Error)?.message?.slice(0, 200)}`);
  } finally {
    running = false;
  }
}

/** Deliver new events promptly rather than waiting for the next timer tick. */
function kickDispatcher(): void {
  if (!dispatcherStarted) return;
  setImmediate(() => { void runDispatcher(); });
}

/** Delete events past retention whose deliveries are all settled. */
export function pruneOldEvents(nowMs = Date.now()): number {
  const cutoff = new Date(nowMs - EVENT_RETENTION_DAYS * 86_400_000).toISOString();
  return getDb().prepare(
    `DELETE FROM webhook_events WHERE created_at < ?
       AND NOT EXISTS (SELECT 1 FROM webhook_deliveries d WHERE d.event_id = webhook_events.id AND d.status = 'pending')`,
  ).run(cutoff).changes;
}

/** Emit events for status changes the startup migrations made before services loaded. */
export function drainStartupTransitions(): void {
  const pending = startupStatusTransitions.splice(0);
  for (const t of pending) emitTaskStatusChanged(t.taskId, t.oldStatus, t.newStatus);
}

/** Start the background dispatcher. Pending deliveries from before a restart are picked up here. */
export function startWebhookDispatcher(): void {
  if (dispatcherStarted) return;
  dispatcherStarted = true;
  drainStartupTransitions();
  void runDispatcher();
  setInterval(() => { void runDispatcher(); }, DISPATCH_INTERVAL_MS).unref();
  setInterval(() => {
    try { pruneOldEvents(); } catch (err) { console.error(`[webhooks] prune failed: ${(err as Error)?.message?.slice(0, 200)}`); }
  }, PRUNE_INTERVAL_MS).unref();
}

// ─── Admin view: test events and recent deliveries ──────────────────────────

export interface DeliveryView {
  id: string;
  eventId: string;
  eventType: string;
  taskId: string | null;
  taskTitle: string | null;
  sequence: number | null;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  nextAttemptAt: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

const DELIVERY_VIEW_SQL = `
  SELECT d.id, d.event_id, e.type, e.task_id, e.seq, tk.title, d.status, d.attempts, d.last_status_code,
         d.last_error, d.next_attempt_at, d.created_at, d.delivered_at
  FROM webhook_deliveries d
  JOIN webhook_events e ON e.id = d.event_id
  LEFT JOIN tasks tk ON tk.id = e.task_id`;

function toDeliveryView(r: Record<string, unknown>): DeliveryView {
  return {
    id: r.id as string,
    eventId: r.event_id as string,
    eventType: r.type as string,
    taskId: (r.task_id as string) ?? null,
    taskTitle: (r.title as string) ?? null,
    sequence: (r.seq as number) ?? null,
    status: r.status as DeliveryView['status'],
    attempts: r.attempts as number,
    lastStatusCode: (r.last_status_code as number) ?? null,
    lastError: (r.last_error as string) ?? null,
    nextAttemptAt: r.status === 'pending' ? (r.next_attempt_at as string) : null,
    createdAt: r.created_at as string,
    deliveredAt: (r.delivered_at as string) ?? null,
  };
}

export function listDeliveries(targetId: string, limit = 50): DeliveryView[] {
  const rows = getDb().prepare(
    `${DELIVERY_VIEW_SQL} WHERE d.target_id = ? ORDER BY e.pos DESC LIMIT ?`,
  ).all(targetId, Math.max(1, Math.min(limit, 200))) as Array<Record<string, unknown>>;
  return rows.map(toDeliveryView);
}

/**
 * Queue a `webhook.test` event for one target (ignoring its filters) and make
 * the first attempt right away, so the admin sees the receiver's answer. A
 * failed test is retried like any other delivery.
 */
export async function sendTestEvent(targetId: string, sentBy: string | null): Promise<DeliveryView | null> {
  const db = getDb();
  const target = db.prepare('SELECT * FROM webhook_targets WHERE id = ?').get(targetId) as TargetRow | undefined;
  if (!target) return null;
  const now = new Date().toISOString();
  const eventId = uuid();
  const deliveryId = uuid();
  const envelope: WebhookEnvelope = {
    id: eventId,
    type: 'webhook.test',
    created_at: now,
    data: { target_id: target.id, target_name: target.name, sent_by: sentBy, timestamp: now },
  };
  const body = JSON.stringify(envelope);
  db.transaction(() => {
    db.prepare('INSERT INTO webhook_events (id, type, task_id, seq, body, created_at) VALUES (?, ?, NULL, NULL, ?, ?)')
      .run(eventId, 'webhook.test', body, now);
    db.prepare(
      `INSERT INTO webhook_deliveries (id, event_id, target_id, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)`,
    ).run(deliveryId, eventId, target.id, now, now, now);
  })();
  inFlight.add(deliveryId);
  try {
    await attempt({
      id: deliveryId, event_id: eventId, target_id: target.id, attempts: 0,
      type: 'webhook.test', body, url: target.url, secret_enc: target.secret_enc,
    // A disabled target is never retried by the dispatcher, so a test sent to
    // one gets exactly one attempt and is settled by it either way.
    }, Date.now(), target.enabled === 1 ? MAX_ATTEMPTS : 1);
  } finally {
    inFlight.delete(deliveryId);
  }
  const row = db.prepare(`${DELIVERY_VIEW_SQL} WHERE d.id = ?`).get(deliveryId) as Record<string, unknown>;
  return toDeliveryView(row);
}
