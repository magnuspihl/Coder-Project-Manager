/** Which completion failure the UI shows (client/src/utils/completionFailure.ts) — plain functions, so tested here with the rest. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { completionFailureReason, unrecordedFailure } from '../../client/src/utils/completionFailure.js';

const BEFORE = '2027-01-01T10:00:00.000Z';
const LATER = '2027-01-01T10:05:00.000Z';
const conflict = Object.assign(new Error('Cannot complete: conflicts in `a.txt`'), { status: 409 });
const offline = new TypeError('Failed to fetch');

test('a failure the server reported is shown while it is on the task, and is gone once the server clears it', () => {
  const remembered = unrecordedFailure(conflict, { updated_at: BEFORE });
  assert.equal(completionFailureReason({ completion_error: conflict.message, updated_at: BEFORE }, remembered), conflict.message);
  assert.equal(completionFailureReason({ completion_error: null, updated_at: LATER }, remembered), null, 'after a reply and a turn');
  assert.equal(completionFailureReason({ completion_error: null, updated_at: BEFORE }, remembered), null, 'after another device queued a new attempt');
});

test('a completion request that never reached the server is shown until the task moves on', () => {
  const remembered = unrecordedFailure(offline, { updated_at: BEFORE });
  assert.equal(completionFailureReason({ completion_error: null, updated_at: BEFORE }, remembered), 'Failed to fetch');
  assert.equal(completionFailureReason({ completion_error: null, updated_at: LATER }, remembered), null);
});

test('the reason recorded by the server wins over what the client remembers', () => {
  const remembered = unrecordedFailure(Object.assign(new Error('Gateway timeout'), { status: 504 }), { updated_at: BEFORE });
  assert.equal(completionFailureReason({ completion_error: conflict.message, updated_at: BEFORE }, remembered), conflict.message);
});
