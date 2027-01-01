import assert from 'node:assert/strict';
import { hold, result, say, until, verdict, worldTest } from './review-restart-kit.js';

const FAIL = `Found one.\n${verdict({ outcome: 'fail', summary: 'a.txt is wrong', issues: ['a.txt says two, it must say three'] })}`;

worldTest('a requested review left by the previous CPM version still sends its findings to the implementer when auto-review is off', async w => {
  await w.task({ autoReview: false });
  w.hold('mid');
  w.hold('fix');
  w.plan('review', hold('mid'), 0);
  w.plan('review', say(FAIL) + result(FAIL));
  w.plan('implementer', hold('fix'));
  await w.startReview();
  await w.reached('mid');
  await w.kill();
  // The previous version's database has no saved review state.
  w.exec('DROP TABLE IF EXISTS review_runs');
  await w.restart();
  await w.launched('review', 2);
  await until('the findings to be handled', () => w.launches('implementer').length > 0 || w.get().status !== 'working', w.describe);
  assert.equal(w.launches('implementer').length, 1, w.describe());
  assert.match(w.prompt('implementer'), /a\.txt says two, it must say three/);
});
