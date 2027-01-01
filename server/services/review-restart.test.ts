/**
 * A review that is running when CPM restarts is picked up again: its verdict is
 * read and handled as if there had been no restart. CPM is really killed and
 * started again here; see review-restart-kit.ts. Starting a review over, and giving
 * up on one, are in review-restart-over.test.ts.
 */
import { describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PASS, alive, hold, result, say, until, verdict, worldTest, type World } from './review-restart-kit.js';

const FAIL = `Found one.\n${verdict({ outcome: 'fail', summary: 'a.txt is wrong', issues: ['a.txt says two, it must say three'] })}`;

/** The state every recovered, passing review must end in. */
function assertPassed(w: World): void {
  assert.equal(w.get().status, 'awaiting_feedback', w.describe());
  assert.equal(w.get().active_turn_role, null);
  assert.equal(w.reviewTurn().review_outcome, 'pass');
  assert.ok(w.reviewTurn().completed_at);
  assert.equal(w.turns().length, 2, 'one implementer turn and one review');
  assert.deepEqual(w.finishedEvents().map(e => e.review_outcome), ['pass'], 'the review is reported finished exactly once');
  w.assertNothingTwice();
}

// A project whose tests run with node:test, with a real defect in the change.
const proofProject = {
  base: { 'package.json': '{"type":"module","scripts":{"test":"node --test"}}', 'sum.js': 'export const sum = (a, b) => a + b;\n' },
  files: { 'sum.js': 'export const sum = (a, b) => a - b; // faster\n' },
};
const proofFile = (path: string, body: string) => `PROOF_FILE: ${path}\n\`\`\`js\n${body}\n\`\`\`\n`;
const failingTest = (wait = '') => `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { existsSync, writeFileSync } from 'node:fs';\nimport { sum } from './sum.js';\n${wait}test('adds', () => assert.equal(sum(1, 2), 3));`;
const proofVerdict = verdict({ outcome: 'fail', summary: 'sum subtracts', findings: [{ defect: 'sum subtracts', requirement: 'sum adds', proof: 'sum.cpm-proof.test.js' }] });
/** Makes a proof's test run wait while `hold-<name>` exists, telling the test it got there. */
const waitIn = (w: World, name: string) =>
  `writeFileSync(${JSON.stringify(w.path(`at-${name}`))}, '');\nwhile (existsSync(${JSON.stringify(w.path(`hold-${name}`))})) await new Promise(r => setTimeout(r, 50));\n`;

describe('a review that is running when CPM restarts', { concurrency: 6 }, () => {
  worldTest('the reviewer keeps running across a restart, and its verdict is read when it finishes', async w => {
    await w.task();
    w.hold('mid');
    w.plan('review', say('Reading the change.') + hold('mid') + say(PASS) + result(PASS));
    await w.startReview();
    await until('the first reviewer message', () => w.count('assistant', 'Reading the change.'), w.describe);
    await w.restart();
    assert.equal(w.get().status, 'working');
    assert.equal(w.get().active_turn_role, 'reviewer');
    w.says(/CPM restarted while this review was running/);
    w.release('mid');
    await w.settled();
    assertPassed(w);
    assert.equal(w.launches().length, 1, 'the same reviewer process, not a new one');
    assert.equal(w.count('assistant', 'Reading the change.'), 1, "the reviewer's messages are not repeated either");
  });

  worldTest('a review that finished while CPM was down sends its findings to the implementer and counts as one review round', async w => {
    await w.task();
    w.hold('mid'); w.hold('fix');
    w.plan('review', hold('mid') + say(FAIL) + result(FAIL));
    w.plan('implementer', hold('fix') + say('IMPLEMENTER FIXED IT') + result('IMPLEMENTER FIXED IT'));
    await w.startReview();
    await w.reached('mid');
    await w.kill();
    w.release('mid');
    await until('the reviewer to exit', () => !alive(w.launches()[0].pid));
    await w.restart();
    await w.launched('implementer', 1);
    assert.match(w.prompt('implementer'), /a\.txt says two, it must say three/);
    assert.equal(w.get().review_loop_count, 1);
    assert.equal(w.get().active_turn_role, 'implementer');
    assert.equal(w.all('SELECT 1 FROM review_findings').length, 1);
    assert.deepEqual(w.finishedEvents().map(e => e.review_outcome), ['fail']);
    w.assertNothingTwice();
  });

  worldTest('after a recovered review and the fix, auto-review goes on with the next review', async w => {
    await w.task();
    w.hold('mid');
    w.plan('review', hold('mid') + say(FAIL) + result(FAIL), 0);
    w.plan('review', say(PASS) + result(PASS));
    w.plan('implementer', 'echo three > a.txt\n' + say('IMPLEMENTER FIXED IT') + result('IMPLEMENTER FIXED IT'));
    await w.startReview();
    await w.reached('mid');
    await w.restart();
    w.release('mid');
    await w.launched('review', 2);
    await w.settled();
    assert.deepEqual(w.turns().map(t => `${t.role}:${t.review_outcome}`), ['implementer:null', 'reviewer:fail', 'implementer:null', 'reviewer:pass']);
    w.assertNothingTwice();
  });

  worldTest('a review the user asked for on a task without auto-review still hands its findings back after a restart', async w => {
    await w.task({ autoReview: false });
    w.hold('mid');
    w.plan('review', hold('mid') + say(FAIL) + result(FAIL));
    await w.startReview();
    await w.reached('mid');
    await w.restart();
    w.release('mid');
    await w.launched('implementer', 1);
    assert.match(w.prompt('implementer'), /a\.txt says two/);
  });

  worldTest("the reviewer's token usage is counted once when CPM had already read its result before the restart", async w => {
    await w.task();
    w.hold('exit');
    w.plan('review', say(PASS) + result(PASS, 5555) + hold('exit'));
    await w.startReview();
    await until('the usage to be recorded', () => w.all('SELECT 1 FROM token_events WHERE input = 5555').length, w.describe);
    await w.restart();
    w.release('exit');
    await w.settled();
    assertPassed(w);
    assert.equal(w.all('SELECT 1 FROM token_events WHERE input = 5555').length, 1);
    assert.equal(w.count('assistant', 'looks right'), 1);
  });

  worldTest('two restarts in a row during one review lose nothing and repeat nothing', async w => {
    await w.task();
    w.hold('mid');
    w.plan('review', say('Reading the change.') + hold('mid') + say(PASS) + result(PASS));
    await w.startReview();
    await w.reached('mid');
    await w.restart();
    await w.restart();
    w.release('mid');
    await w.settled();
    assertPassed(w);
    assert.equal(w.launches().length, 1);
    assert.equal(w.count('assistant', 'Reading the change.'), 1);
  });

  worldTest('what the reviewer read before the restart still counts as read, so the review does not turn partial', async w => {
    // Too big for the diff the reviewer is shown, so it has to open the file itself.
    const big = Array.from({ length: 6000 }, (_, i) => `line ${i} of a file that does not fit`).join('\n') + '\n';
    await w.task({ base: { 'big.txt': 'small\n' }, files: { 'big.txt': big } });
    w.hold('mid');
    const read = `cat <<'CPM_EOF'\n${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: join(w.repo, 'big.txt') } }] } })}\nCPM_EOF\n`;
    // The verdict comes from a second, wrap-up process, so this also covers what the first one had read.
    w.plan('review', read + say('It is fine.') + result('It is fine.'));
    w.plan('wrap_up', hold('mid') + say(PASS) + result(PASS));
    await w.startReview();
    await w.reached('mid');
    await w.restart();
    w.release('mid');
    await w.settled();
    assertPassed(w);
    assert.deepEqual(w.launches().map(l => l.kind), ['review', 'wrap_up']);
  });

  worldTest('a restart while the harness runs the proofs verifies them again and still confirms the finding', async w => {
    await w.task(proofProject);
    w.hold('proof'); w.hold('fix');
    const text = proofFile('sum.cpm-proof.test.js', failingTest(waitIn(w, 'proof'))) + proofVerdict;
    w.plan('review', say(text) + result(text));
    w.plan('implementer', hold('fix'));
    await w.startReview();
    await w.reached('proof'); // the proof is on disk and running
    await w.kill();
    w.release('proof');
    await w.restart();
    await w.launched('implementer', 1);
    assert.equal(w.reviewTurn().review_outcome, 'fail', w.describe());
    assert.equal(w.reviewTurn().review_mode, 'proof');
    assert.equal(w.row<{ s: string }>('SELECT proof_status AS s FROM review_findings').s, 'confirmed');
    assert.ok(existsSync(join(w.repo, 'sum.cpm-proof.test.js')), 'the confirmed test stays as the fix target');
    assert.deepEqual(w.launches().map(l => l.kind), ['review', 'implementer'], 'no repair round, no second reviewer');
    w.assertNothingTwice();
  });

  worldTest('a restart during the repair round keeps the verdict and the findings from before it', async w => {
    await w.task(proofProject);
    w.hold('mid'); w.hold('fix');
    const broken = proofFile('sum.cpm-proof.test.js', `import { sum } from './nowhere.js';\n`) + proofVerdict;
    const fixed = proofFile('sum.cpm-proof.test.js', failingTest());
    w.plan('review', say(broken) + result(broken));
    w.plan('repair', hold('mid') + say(fixed) + result(fixed));
    w.plan('implementer', hold('fix'));
    await w.startReview();
    await w.reached('mid');
    await w.restart();
    w.release('mid');
    await w.launched('implementer', 1);
    assert.match(w.prompt('implementer'), /sum subtracts/);
    assert.equal(w.row<{ s: string }>('SELECT proof_status AS s FROM review_findings').s, 'confirmed');
    assert.deepEqual(w.launches().map(l => l.kind), ['review', 'repair', 'implementer']);
    w.assertNothingTwice();
  });

  worldTest('findings that were about to be sent to the implementer when CPM died still reach it', async w => {
    await w.task();
    w.hold('mid'); w.hold('fix');
    w.plan('review', hold('mid') + say(FAIL) + result(FAIL));
    w.plan('implementer', hold('fix'));
    await w.startReview();
    await w.reached('mid');
    // Stop CPM after the verdict, in the launch's own preparation: it looks up the session with `find`.
    w.hold('find');
    w.release('mid');
    await w.reached('find');
    assert.ok(w.reviewTurn().completed_at, 'the verdict is recorded');
    assert.equal(w.turns().length, 2, "the implementer's turn is not open yet");
    await w.killAt('find');
    assert.equal(w.launches('implementer').length, 0);
    await w.restart();
    await w.launched('implementer', 1);
    assert.match(w.prompt('implementer'), /a\.txt says two, it must say three/);
    w.says(/CPM restarted before the findings had reached the implementer/);
    assert.equal(w.launches().length, 2, 'one review and one fix turn');
    w.assertNothingTwice();
  });

  worldTest('fix instructions reach the implementer when CPM died while its turn was being launched', async w => {
    await w.task();
    w.hold('fix'); w.hold('mv');
    w.plan('implementer', hold('fix'));
    // Stop CPM once the turn is open but its process is not: it puts the old output aside with `mv`.
    // The text is not in the conversation, so what CPM saved itself is the only copy.
    void w.cpm.run(`await C.resumeTask(T.getTask(${JSON.stringify(w.id)}), 'FIX THE NULL DEREF')`).catch(() => { /* killed */ });
    await w.reached('mv');
    assert.equal(w.turns().length, 2, "the implementer's turn is open");
    await w.killAt('mv');
    assert.equal(w.launches().length, 0);
    await w.restart();
    await w.launched('implementer', 1);
    assert.match(w.prompt('implementer'), /FIX THE NULL DEREF/);
    assert.equal(w.launches().length, 1);
    w.assertNothingTwice();
  });

  worldTest('a restart after the implementer finished but before its review started goes on to the review', async w => {
    await w.task();
    w.plan('review', say(PASS) + result(PASS));
    w.exec("UPDATE tasks SET status = 'working', active_turn_role = 'implementer'"); // as the post-turn checks leave it
    await w.restart();
    await w.launched('review', 1);
    await w.settled();
    assertPassed(w);
  });

  // What the implementer tells CPM in marker lines is in no message: only its output file still has it.
  worldTest("the implementer's report on its findings still counts when CPM restarts before the review that follows", async w => {
    await w.task();
    const [fixed, forgotten] = await w.cpm.run<Array<{ id: string; ref: string }>>(`
      const review = T.createTaskTurn({ taskId: ${JSON.stringify(w.id)}, role: 'reviewer' });
      T.completeTaskTurn(review.id);
      const found = T.createReviewFindings(${JSON.stringify(w.id)}, review.id, ['one', 'two']);
      for (const f of found) T.setReviewFindingState(f.id, 'fixing');
      const fix = T.createTaskTurn({ taskId: ${JSON.stringify(w.id)}, role: 'implementer' });
      T.completeTaskTurn(fix.id);
      return found.map(f => ({ id: f.id, ref: T.findingRef(f) }));`);
    const report = [{ ref: fixed.ref, status: 'fixed', note: 'done in a.txt' }];
    w.writeImplementerOutput(w.turns().at(-1)!.id, `Done.\nFINDING_REPORT: ${JSON.stringify(report)}`);
    w.hold('mid');
    w.plan('review', hold('mid'));
    w.exec("UPDATE tasks SET status = 'working', active_turn_role = 'implementer', review_loop_count = 1");
    await w.restart();
    await w.reached('mid');
    const finding = (id: string) => w.row<{ state: string; note: string | null }>('SELECT state, note FROM review_findings WHERE id = ?', id);
    assert.deepEqual({ ...finding(fixed.id) }, { state: 'fixed', note: 'done in a.txt' });
    assert.equal(finding(forgotten.id).state, 'open', 'one it did not report on is not taken as fixed');
  });

  worldTest('an implementer that said no review is needed gets none when CPM restarts right after its turn', async w => {
    await w.task();
    w.writeImplementerOutput(w.turns()[0].id, 'IMPLEMENTER DONE\nNO_REVIEW_NEEDED');
    w.exec("UPDATE tasks SET status = 'working', active_turn_role = 'implementer'");
    await w.restart();
    await w.settled();
    assert.equal(w.get().status, 'awaiting_feedback');
    assert.equal(w.turns().length, 1, w.describe());
    assert.deepEqual(w.launches(), [], 'no reviewer was started');
    w.assertNothingTwice();
  });

  worldTest("an implementer turn that never got to start does not take over the previous turn's output", async w => {
    await w.task();
    w.hold('fix');
    w.plan('implementer', hold('fix'));
    await w.cpm.run(`
      T.createTaskTurn({ taskId: ${JSON.stringify(w.id)}, role: 'implementer' });
      T.setActiveTaskTurnRole(${JSON.stringify(w.id)}, 'implementer');
      T.updateTaskStatus(${JSON.stringify(w.id)}, 'working');`);
    await w.restart();
    await w.launched('implementer', 1);
    w.assertNothingTwice();
  });

  worldTest('an implementer that is running across a restart is still read to its end as before', async w => {
    await w.task({ autoReview: false });
    w.hold('mid');
    w.plan('implementer', say('Working on it.') + hold('mid') + say('IMPLEMENTER FIXED IT') + result('IMPLEMENTER FIXED IT'));
    await w.cpm.run(`await C.resumeTask(T.getTask(${JSON.stringify(w.id)}), 'go on')`);
    await w.reached('mid');
    await w.restart();
    w.release('mid');
    await w.settled();
    assert.equal(w.get().status, 'awaiting_feedback');
    assert.equal(w.count('assistant', 'Working on it.'), 1);
    assert.equal(w.count('assistant', 'IMPLEMENTER FIXED IT'), 1);
    assert.equal(w.launches().length, 1);
    w.assertNothingTwice();
  });

  for (const how of ['interrupt', 'cancel'] as const) {
    worldTest(`${how === 'interrupt' ? 'interrupting' : 'cancelling'} a review that was picked up after a restart stops the reviewer and its verdict is never used`, async w => {
      await w.task();
      w.hold('mid');
      w.plan('review', hold('mid') + say(FAIL) + result(FAIL));
      await w.startReview();
      await w.reached('mid');
      await w.restart();
      assert.ok(alive(w.launches()[0].pid));
      await w.cpm.run(how === 'interrupt'
        ? `C.interruptTask(${JSON.stringify(w.id)})`
        : `C.cancelTask(${JSON.stringify(w.id)}); T.updateTaskStatus(${JSON.stringify(w.id)}, 'cancelled')`);
      await until('the reviewer to be stopped', () => !alive(w.launches()[0].pid), w.describe);
      w.release('mid');
      await new Promise(r => setTimeout(r, 1000)); // ten polls
      assert.equal(w.get().status, how === 'interrupt' ? 'awaiting_feedback' : 'cancelled');
      assert.ok(w.reviewTurn().completed_at, 'the review is over');
      assert.equal(w.reviewTurn().review_outcome, null);
      assert.equal(w.launches().length, 1);
      // And it stays over, also for the next CPM process.
      await w.restart();
      assert.equal(w.launches().length, 1);
      w.assertNothingTwice();
    });
  }
});
