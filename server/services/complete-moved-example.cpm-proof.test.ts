import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DOC, complete, dbTest, git, log, newRepo, newTask, onMain } from './complete-test-kit.js';

dbTest('moving an existing conflict-marker example within a file on the default branch blocks nothing', async () => {
  const r = newRepo('moved-example');
  const steps = Array.from({ length: 30 }, (_, i) => `Step ${i + 1}\n`).join('');
  writeFileSync(join(r.repo, 'guide.md'), DOC + steps);
  git(r.repo, 'commit', '-qam', 'longer guide');
  git(r.repo, 'push', '-q', 'origin', 'main');
  const { id } = await newTask(r, { 'guide.md': steps + DOC });

  assert.equal((await complete(id)).status, 200, log(id));
  assert.equal(onMain(r, 'guide.md'), (steps + DOC).trim());
});
