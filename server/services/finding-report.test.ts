/**
 * A finding the implementer hands back ('disagree' / 'not_fixed') returns to the
 * user open and carrying the implementer's reason; a finding the user reopens
 * carries no note. Runs the real report handling against a temporary database.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'cpm-report-'));
process.env.DATABASE_PATH = join(dir, 'test.db');
process.env.CODER_WORKSPACE_NAME = 'local-ws';

let T: typeof import('./tasks.js');
let C: typeof import('./claude.js');
let getDb: typeof import('../db/index.js').getDb;
let loadError: Error | null = null;

before(async () => {
  try {
    ({ getDb } = await import('../db/index.js'));
    T = await import('./tasks.js');
    C = await import('./claude.js');
    getDb().prepare("INSERT INTO users (id, username) VALUES ('u', 'tester')").run();
  } catch (err) {
    loadError = err as Error;
  }
});
after(() => rmSync(dir, { recursive: true, force: true }));

const dbTest = (name: string, fn: () => void) =>
  test(name, t => { if (loadError) return t.skip(`database unavailable: ${loadError.message.slice(0, 80)}`); fn(); });

/** A task whose implementer has just been handed two reviewer findings. */
function sentFindings(workspaceId: string) {
  const task = T.createTask({ workspaceId, workspaceName: 'local-ws', userId: 'u', username: 'tester', prompt: 'p' });
  const review = T.createTaskTurn({ taskId: task.id, role: 'reviewer' });
  const [first, second] = T.createReviewFindings(task.id, review.id, [
    { body: 'first problem', severity: 'blocking' },
    { body: 'second problem', severity: 'blocking' },
  ]);
  T.setReviewFindingState(first.id, 'fixing');
  T.setReviewFindingState(second.id, 'fixing');
  return { task, first, second };
}

const report = (...entries: object[]) => `Done.\n\nFINDING_REPORT: ${JSON.stringify(entries)}`;
const stored = (id: string) => T.getReviewFinding(id)!;

for (const [status, wording] of [['disagree', 'disagrees'], ['not_fixed', 'did not fix this']] as const) {
  dbTest(`a finding reported "${status}" returns to the user with the implementer's reason, which the next reviewer is shown`, () => {
    const { task, first } = sentFindings(`w-${status}`);
    C._applyFindingReportForTest(task, report({ ref: T.findingRef(first), status, note: 'the caller already checks this' }));

    const f = stored(first.id);
    assert.equal(f.state, 'open');
    assert.equal(f.note, `Implementer ${wording}: the caller already checks this`);
    assert.equal(f.decided_at, null, 'the user has not decided anything yet');
    const nextReview = T.createTaskTurn({ taskId: task.id, role: 'reviewer' });
    assert.ok(C.buildWaiverBlock(task.id, nextReview.id).includes(`Note: Implementer ${wording}: the caller already checks this`));
  });

  dbTest(`a finding reported "${status}" without a note still says the implementer ${wording}`, () => {
    const { task, first } = sentFindings(`w-bare-${status}`);
    C._applyFindingReportForTest(task, report({ ref: T.findingRef(first), status }));
    assert.equal(stored(first.id).note, `Implementer ${wording}`);
  });
}

dbTest('a user reopening a dismissed finding clears the old decision note', () => {
  const { first } = sentFindings('w-reopen');
  T.setReviewFindingState(first.id, 'dismissed', 'not worth it');
  assert.equal(stored(first.id).note, 'not worth it');

  T.setReviewFindingState(first.id, 'open');
  const f = stored(first.id);
  assert.deepEqual([f.state, f.note, f.decided_at], ['open', null, null]);
});

dbTest('a finding the implementer did not report on is reopened with no note', () => {
  const { task, first, second } = sentFindings('w-silent');
  C._applyFindingReportForTest(task, report({ ref: T.findingRef(first), status: 'disagree', note: 'intended' }));

  const f = stored(second.id);
  assert.deepEqual([f.state, f.note, f.decided_at], ['open', null, null]);
});
