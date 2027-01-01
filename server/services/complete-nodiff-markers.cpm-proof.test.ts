import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFLICTED, complete, dbTest, git, mainTip, newRepo, newTask, task } from './complete-test-kit.js';

dbTest('conflict markers a task adds are refused in a file whose diffs are hidden with the -diff attribute', async () => {
  const r = newRepo('nodiff-markers');
  writeFileSync(join(r.repo, '.gitattributes'), 'deps.lock -diff\n');
  writeFileSync(join(r.repo, 'deps.lock'), 'original\n');
  git(r.repo, 'add', '.');
  git(r.repo, 'commit', '-q', '-m', 'lockfile');
  git(r.repo, 'push', '-q', 'origin', 'main');
  const { id } = await newTask(r, { 'deps.lock': CONFLICTED });
  const tip = mainTip(r);

  const res = await complete(id);

  assert.equal(mainTip(r), tip, 'conflict markers were merged into the default branch');
  assert.equal(res.status, 409);
  assert.match(task(id).completion_error!, /deps\.lock/);
});
