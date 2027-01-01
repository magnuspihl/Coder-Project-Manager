/**
 * When a review cannot be picked up after a CPM restart, it is started over and the
 * task says so; after a few tries it stops and says that. It never ends silently
 * and never counts as passed. See review-restart-kit.ts for how CPM is restarted.
 */
import { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PASS, alive, hold, result, say, until, verdict, worldTest, type World } from './review-restart-kit.js';

const passes = say(PASS) + result(PASS);
/** The first reviewer stops halfway; later ones pass. */
async function heldReview(w: World, opts: Parameters<World['task']>[0] = {}): Promise<void> {
  await w.task(opts);
  w.hold('mid');
  w.plan('review', say('Reading the change.') + hold('mid') + passes, 0);
  w.plan('review', passes);
  await w.startReview();
  await w.reached('mid');
}
/** Kill the reviewer the way a workspace stop does: everything at once, no exit code. */
function killReviewer(w: World): void {
  const { pid } = w.launches().at(-1)!;
  const wrapper = Number(/PPid:\s*(\d+)/.exec(readStatus(pid))![1]);
  for (const p of [wrapper, pid]) process.kill(p, 'SIGKILL');
}
const readStatus = (pid: number) => readFileSync(`/proc/${pid}/status`, 'utf8');
const reviewFile = (w: World, ext: string) => `/tmp/cpm-task-${w.id}-review.${ext}`;

function assertPassedAfterStartingOver(w: World, launches = 2): void {
  assert.equal(w.get().status, 'awaiting_feedback', w.describe());
  assert.equal(w.reviewTurn().review_outcome, 'pass', w.describe());
  assert.equal(w.turns().length, 2, 'still the same review turn');
  assert.equal(w.launches('review').length, launches);
  assert.deepEqual(w.finishedEvents().map(e => e.review_outcome), ['pass']);
  w.says(/review (is|was) started over|starting (the|this) review over/i);
  w.assertNothingTwice();
}
function assertGaveUp(w: World): void {
  assert.equal(w.get().status, 'awaiting_feedback', w.describe());
  assert.equal(w.get().active_turn_role, null);
  assert.ok(w.reviewTurn().completed_at);
  assert.notEqual(w.reviewTurn().review_outcome, 'pass');
  w.says(/review did not finish/i);
  assert.ok(w.finishedEvents().every(e => !e.passed));
  w.assertNothingTwice();
}

describe('a review that cannot be picked up after a CPM restart', { concurrency: 6 }, () => {
  worldTest('a reviewer that died together with CPM is started over, and the task says so', async w => {
    await heldReview(w);
    await w.kill();
    killReviewer(w);
    await w.restart();
    await w.settled();
    assertPassedAfterStartingOver(w);
  });

  worldTest('a review whose output file is gone is started over', async w => {
    await heldReview(w);
    await w.kill();
    killReviewer(w);
    for (const e of ['jsonl', 'exit']) rmSync(reviewFile(w, e), { force: true });
    await w.restart();
    await w.settled();
    assertPassedAfterStartingOver(w);
  });

  worldTest('a reviewer that exited without any result while CPM was down is started over', async w => {
    await heldReview(w);
    await w.kill();
    process.kill(w.launches()[0].pid, 'SIGKILL'); // its shell lives on and records the exit code
    await until('the exit code', () => existsSync(reviewFile(w, 'exit')));
    await w.restart();
    await w.settled();
    assertPassedAfterStartingOver(w);
  });

  worldTest('a reviewer that dies after CPM has picked it up again is started over', async w => {
    await heldReview(w);
    await w.restart();
    await new Promise(r => setTimeout(r, 500));
    killReviewer(w);
    await w.launched('review', 2);
    await w.settled();
    assertPassedAfterStartingOver(w);
  });

  worldTest('a restart before the reviewer has started prepares the review again', async w => {
    await w.task({
      base: { 'package.json': '{"type":"module","scripts":{"test":"node --test"}}', 'x.js': 'export const x = 1;\n' },
      files: {
        'x.js': 'export const x = 2;\n',
        // The harness runs this before the reviewer starts.
        'x.test.js': `import test from 'node:test';\nimport { existsSync, writeFileSync } from 'node:fs';\ntest('x', async () => { writeFileSync(${JSON.stringify(w.path('at-tests'))}, ''); while (existsSync(${JSON.stringify(w.path('hold-tests'))})) await new Promise(r => setTimeout(r, 50)); });\n`,
      },
    });
    w.hold('tests');
    const opensTest = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: join(w.repo, 'x.test.js') } }] } };
    w.plan('review', `echo '${JSON.stringify(opensTest)}'\n` + passes);
    await w.startReview();
    await w.reached('tests');
    assert.equal(w.launches().length, 0);
    // Restart again while the recovered review is being prepared as well.
    rmSync(w.path('at-tests'));
    await w.restart();
    await w.reached('tests');
    await w.kill();
    w.release('tests');
    await w.restart();
    await w.settled();
    assertPassedAfterStartingOver(w, 1);
    assert.equal(w.reviewTurn().review_mode, 'proof');
  });

  worldTest('a review left behind by a CPM from before this existed is started over, after its old reviewer is stopped', async w => {
    await heldReview(w);
    await w.kill();
    // That CPM's database has no place for a review's state, and it did not label the output.
    w.exec('DROP TABLE IF EXISTS review_runs');
    writeFileSync(reviewFile(w, 'jsonl'), readFileSync(reviewFile(w, 'jsonl'), 'utf8').split('\n').filter(l => !l.includes('cpm_run')).join('\n'));
    const old = w.launches()[0].pid;
    assert.ok(alive(old));
    // Something else that merely mentions the reviewer's session must survive.
    const bystander = spawn('sleep', ['60'], { argv0: `tail ${w.launches()[0].sid}.jsonl`, stdio: 'ignore' });
    try {
      await w.restart();
      await w.launched('review', 2);
      assert.equal(alive(old), false, 'the old reviewer is gone before the new one starts');
      assert.equal(bystander.signalCode, null, 'only the reviewer itself is stopped');
      await w.settled();
      assertPassedAfterStartingOver(w);
    } finally { bystander.kill('SIGKILL'); }
  });

  worldTest('an automatic review left by an older CPM does not send its findings on when auto-review was switched off meanwhile', async w => {
    await w.task();
    w.hold('mid');
    const text = verdict({ outcome: 'fail', summary: 's', issues: ['a.txt is wrong'] });
    w.plan('review', hold('mid') + say(text) + result(text));
    await w.cpm.run(`
      T.updateTaskStatus(${JSON.stringify(w.id)}, 'working');
      T.setActiveTaskTurnRole(${JSON.stringify(w.id)}, 'reviewer');
      T.createTaskTurn({ taskId: ${JSON.stringify(w.id)}, role: 'reviewer' });`);
    w.exec('UPDATE tasks SET auto_review = 0');
    w.exec('DROP TABLE IF EXISTS review_runs');
    w.release('mid');
    await w.restart();
    await w.settled();
    w.says(/Auto-review was disabled while this review was running/);
    assert.equal(w.launches('implementer').length, 0);
    assert.equal(w.all('SELECT 1 FROM review_findings').length, 1, 'the finding is kept for the user');
  });

  worldTest('starting over removes the tests the lost review had written into the worktree', async w => {
    await w.task({
      base: { 'package.json': '{"type":"module","scripts":{"test":"node --test"}}', 'sum.js': 'export const sum = (a, b) => a + b;\n' },
      files: { 'sum.js': 'export const sum = (a, b) => a - b;\n' },
    });
    w.hold('mid');
    const proof = (name: string, from: string) => `PROOF_FILE: ${name}.cpm-proof.test.js\n\`\`\`js\nimport test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from '${from}';\ntest('adds', () => assert.equal(sum(1, 2), 3));\n\`\`\`\n`;
    const text = proof('good', './sum.js') + proof('bad', './nowhere.js') + verdict({ outcome: 'fail', summary: 's', findings: [
      { defect: 'd1', requirement: 'r', proof: 'good.cpm-proof.test.js' }, { defect: 'd2', requirement: 'r', proof: 'bad.cpm-proof.test.js' }] });
    w.plan('review', say(text) + result(text), 0);
    w.plan('review', passes);
    w.plan('repair', hold('mid'));
    await w.startReview();
    await w.reached('mid');
    assert.ok(existsSync(join(w.repo, 'good.cpm-proof.test.js')), 'confirmed in the first round');
    await w.kill();
    killReviewer(w);
    await w.restart();
    await w.settled();
    assertPassedAfterStartingOver(w);
    assert.equal(existsSync(join(w.repo, 'good.cpm-proof.test.js')), false);
  });

  worldTest('a review that is lost again and again stops after a few tries, says it did not finish, and a waiting completion is called off', async w => {
    await w.task();
    w.hold('mid');
    w.plan('review', hold('mid') + passes);
    await w.startReview();
    w.exec('UPDATE tasks SET pending_complete = 1');
    let n = 1;
    for (; n <= 10; n++) {
      await w.launched('review', n);
      await w.kill();
      killReviewer(w);
      await w.restart();
      await until('a new reviewer or the end', () => w.launches('review').length > n || w.get().status !== 'working', w.describe);
      if (w.get().status !== 'working') break;
    }
    assert.ok(n > 1 && n <= 5, `gave up after ${n} reviewers`);
    assertGaveUp(w);
    assert.equal(w.get().pending_complete, 0, 'code whose review did not finish is not merged by itself');
    w.says(/Pending completion cancelled/);
  });

  worldTest('with the workspace unreachable when CPM comes back, the review is picked up once it can be reached', async w => {
    await heldReview(w, { workspace: 'remote-ws' });
    await w.kill();
    w.setDown(true);
    await w.restart();
    await until('the task to say so', () => /cannot be reached/.test(w.messages('system').join('\n')), w.describe);
    assert.equal(w.get().status, 'working');
    w.release('mid');
    w.setDown(false);
    await w.settled();
    assert.equal(w.reviewTurn().review_outcome, 'pass', w.describe());
    assert.equal(w.launches().length, 1, 'the same reviewer');
    w.assertNothingTwice();
  });

  worldTest('a review that is waiting for an unreachable workspace after a restart can be interrupted', async w => {
    await heldReview(w, { workspace: 'remote-ws' });
    await w.kill();
    killReviewer(w);
    w.setDown(true);
    await w.restart();
    await until('the task to say so', () => /cannot be reached/.test(w.messages('system').join('\n')), w.describe);
    await w.cpm.run(`C.interruptTask(${JSON.stringify(w.id)})`);
    w.setDown(false);
    await new Promise(r => setTimeout(r, 1000)); // several retries
    assert.equal(w.get().status, 'awaiting_feedback');
    assert.equal(w.reviewTurn().review_outcome, null);
    assert.equal(w.launches().length, 1, 'nothing is started any more');
  });

  worldTest('a workspace that was stopped, taking the reviewer with it, gets a new review once it is back', async w => {
    await heldReview(w, { workspace: 'remote-ws' });
    await w.kill();
    killReviewer(w);
    w.setDown(true);
    await w.restart();
    await until('the task to say so', () => /cannot be reached/.test(w.messages('system').join('\n')), w.describe);
    w.setDown(false);
    await w.settled();
    assertPassedAfterStartingOver(w);
  });

  worldTest('a workspace that stays unreachable ends the review as not finished, and never as passed', async w => {
    await heldReview(w, { workspace: 'remote-ws' });
    await w.kill();
    w.setDown(true);
    await w.restart();
    await w.settled();
    assertGaveUp(w);
    assert.equal(w.launches().length, 1);
  }, { CPM_REVIEW_RECOVERY_WAIT_SEC: '2' });
});
