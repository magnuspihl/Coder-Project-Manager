/** What the UI calls a task's status (client/src/utils/taskStatus.ts) — plain functions, so tested here with the rest. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { awaitingUserCount, displayStatus, startedNeedingUser, statusLabel } from '../../client/src/utils/taskStatus.js';

const WAKE = '2026-12-31T12:00:00.000Z';

test('a task awaiting feedback with a wake-up armed is shown as "Sleeping"', () => {
  assert.equal(statusLabel(displayStatus({ status: 'awaiting_feedback', wake_at: WAKE })), 'Sleeping');
});

test('a task awaiting feedback without a wake-up is still shown as "awaiting feedback"', () => {
  assert.equal(statusLabel(displayStatus({ status: 'awaiting_feedback', wake_at: null })), 'awaiting feedback');
});

test('a wake-up left on a task in any other status does not make it look asleep', () => {
  for (const status of ['working', 'queued', 'failed', 'completed', 'cancelled']) assert.equal(displayStatus({ status, wake_at: WAKE }), status);
});

test('the chime sounds when a task starts needing the user, not when it falls asleep', () => {
  assert.equal(startedNeedingUser('working', 'awaiting_feedback'), true);
  assert.equal(startedNeedingUser('working', 'sleeping'), false);
  assert.equal(startedNeedingUser('sleeping', 'awaiting_feedback'), true, 'its wake-ups were paused');
  assert.equal(startedNeedingUser('awaiting_feedback', 'awaiting_feedback'), false);
  assert.equal(startedNeedingUser(undefined, 'awaiting_feedback'), false, 'first load');
});

test('sleeping tasks are left out of the number of tasks awaiting the user', () => {
  assert.equal(awaitingUserCount({ awaiting_feedback: 3, sleeping: 2 }), 1);
  assert.equal(awaitingUserCount({ awaiting_feedback: 3 }), 3, 'a server that does not send the number yet');
});

test('a task being completed is shown as "Completing…", whatever its stored status is', () => {
  const since = '2027-01-01T00:00:00.000Z';
  assert.equal(statusLabel(displayStatus({ status: 'awaiting_feedback', completing_since: since })), 'Completing…');
  assert.equal(statusLabel(displayStatus({ status: 'failed', completing_since: since })), 'Completing…', 'a retry');
  assert.equal(statusLabel(displayStatus({ status: 'awaiting_feedback', completing_since: null })), 'awaiting feedback');
});
