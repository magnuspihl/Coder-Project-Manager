/**
 * Completing a task never merges unresolved conflicts: a merge that fails is undone,
 * and conflicts somebody else left are refused. Throwaway git repositories, real routes.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { C, CONFLICTED, DOC, T, complete, dbTest, dir, getDb, git, gitFails, hold, listed, log, mainTip, mergeCount, newRepo, newTask, onMain, post, pushToMain, release, task, type Repo } from './complete-test-kit.js';

dbTest('completing twice at once with a merge conflict ships nothing: the branch and the default branch stay untouched', async () => {
  const r = newRepo('incident');
  const { id, wt } = await newTask(r, { 'shared.txt': 'from the task\n' });
  pushToMain(r, 'shared.txt', 'from main\n');
  const tip = mainTip(r);

  const [first, second] = await Promise.all([complete(id), complete(id)]);

  assert.equal(mainTip(r), tip, `the default branch moved:\n${onMain(r, 'shared.txt')}`);
  assert.equal(onMain(r, 'shared.txt'), 'from main');
  assert.equal(git(wt, 'show', 'HEAD:shared.txt'), 'from the task', 'the branch holds the work, without markers');
  assert.equal(git(wt, 'rev-list', '--merges', '--count', 'HEAD'), '0');
  assert.deepEqual([first.status, second.status], [409, 409]);
});

// ─── A failed merge is undone ────────────────────────────────────────────────

dbTest('when merging the default branch conflicts, the merge is undone, the work is kept, and the conflicting files are named', async () => {
  const r = newRepo('undo');
  const { id, wt } = await newTask(r, { 'shared.txt': 'from the task\n', 'new.txt': 'also mine\n' });
  pushToMain(r, 'shared.txt', 'from main\n');

  const res = await complete(id);
  assert.equal(res.status, 409);
  assert.ok(gitFails(wt, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'), 'no merge is left in progress');
  assert.equal(git(wt, 'status', '--porcelain'), '');
  assert.equal(readFileSync(join(wt, 'shared.txt'), 'utf8'), 'from the task\n');
  assert.equal(readFileSync(join(wt, 'new.txt'), 'utf8'), 'also mine\n', 'work that was uncommitted when completing is kept');
  assert.equal(task(id).failed_reason, 'git_error');
  assert.match(log(id), /conflicts in `shared\.txt`\. CPM has undone the merge/);
  assert.equal(res.body.error, task(id).completion_error, 'the caller gets the reason, not "see the messages"');

  // Retrying as it is fails the same way, and is just as harmless.
  assert.equal((await complete(id)).status, 409);
  assert.equal(onMain(r, 'shared.txt'), 'from main');

  // Once the conflict is resolved and committed, a retry completes the task.
  assert.ok(gitFails(wt, 'merge', 'origin/main'));
  writeFileSync(join(wt, 'shared.txt'), 'both\n');
  git(wt, 'commit', '-qam', 'resolve');
  assert.equal((await complete(id)).status, 200, log(id));
  assert.equal(onMain(r, 'shared.txt'), 'both');
  assert.equal(task(id).completion_error, null);
});

// ─── Unresolved conflicts are refused ────────────────────────────────────────

dbTest('a merge in progress that CPM did not start is refused and left exactly as it is', async () => {
  const r = newRepo('foreign');
  const { id, wt } = await newTask(r, { 'shared.txt': 'from the task\n' });
  git(wt, 'commit', '-qam', 'work');
  pushToMain(r, 'shared.txt', 'from main\n');
  git(wt, 'fetch', '-q', 'origin');
  assert.ok(gitFails(wt, 'merge', 'origin/main'));
  writeFileSync(join(wt, 'notes.txt'), 'half-way through\n');
  const before = [git(wt, 'status', '--porcelain'), git(wt, 'rev-parse', 'MERGE_HEAD'), readFileSync(join(wt, 'shared.txt'), 'utf8')];

  assert.equal((await complete(id)).status, 409);
  assert.match(task(id).completion_error!, /unresolved conflicts in `shared\.txt`, from a merge CPM did not start/);
  assert.deepEqual([git(wt, 'status', '--porcelain'), git(wt, 'rev-parse', 'MERGE_HEAD'), readFileSync(join(wt, 'shared.txt'), 'utf8')], before);
  assert.equal(onMain(r, 'shared.txt'), 'from main');
});

dbTest('a merge that is resolved but not committed goes through, also when it brings in a file that quotes conflict markers', async () => {
  const r = newRepo('resolved');
  const { id, wt } = await newTask(r, { 'shared.txt': 'from the task\n' });
  git(wt, 'commit', '-qam', 'work');
  pushToMain(r, 'fixture.txt', DOC);
  pushToMain(r, 'shared.txt', 'from main\n');
  git(wt, 'fetch', '-q', 'origin');
  assert.ok(gitFails(wt, 'merge', 'origin/main'));
  writeFileSync(join(wt, 'shared.txt'), 'both\n');
  git(wt, 'add', 'shared.txt');

  assert.equal((await complete(id)).status, 200, log(id));
  assert.equal(onMain(r, 'shared.txt'), 'both');
});

dbTest('a merge resolved entirely in favour of the task, which leaves nothing to stage, goes through', async () => {
  const r = newRepo('ours');
  const { id, wt } = await newTask(r, { 'shared.txt': 'from the task\n' });
  git(wt, 'commit', '-qam', 'work');
  pushToMain(r, 'shared.txt', 'from main\n');
  git(wt, 'fetch', '-q', 'origin');
  assert.ok(gitFails(wt, 'merge', 'origin/main'));
  git(wt, 'checkout', '-q', '--ours', 'shared.txt');
  git(wt, 'add', 'shared.txt');
  assert.equal(git(wt, 'status', '--porcelain'), '');

  assert.equal((await complete(id)).status, 200, log(id));
  assert.equal(onMain(r, 'shared.txt'), 'from the task');
});

for (const [how, prepare] of [
  ['committed', (wt: string) => { git(wt, 'add', '-A'); git(wt, 'commit', '-qm', 'oops'); }],
  ['staged', (wt: string) => { git(wt, 'add', '-A'); }],
  ['not yet added to git', () => {}],
] as Array<[string, (wt: string) => void]>) {
  dbTest(`conflict markers a task adds are refused when they are ${how}, and the files are named`, async () => {
    const r = newRepo(`markers-${how.replaceAll(' ', '-')}`);
    const { id, wt } = await newTask(r, { 'shared.txt': CONFLICTED, 'my file.txt': CONFLICTED });
    prepare(wt);
    const head = git(wt, 'rev-parse', 'HEAD');
    const status = git(wt, 'status', '--porcelain');

    assert.equal((await complete(id)).status, 409);
    assert.match(task(id).completion_error!, /adds? conflict markers .* in `my file\.txt`, `shared\.txt`\./);
    assert.equal(git(wt, 'rev-parse', 'HEAD'), head, 'nothing was committed');
    assert.equal(git(wt, 'status', '--porcelain'), status, 'and the staging area was left alone');
    assert.equal(onMain(r, 'shared.txt'), 'original');
  });
}

dbTest('markers left by a merge that was marked as resolved are refused', async () => {
  const r = newRepo('marked');
  const { id, wt } = await newTask(r, { 'shared.txt': 'from the task\n' });
  git(wt, 'commit', '-qam', 'work');
  pushToMain(r, 'shared.txt', 'from main\n');
  git(wt, 'fetch', '-q', 'origin');
  assert.ok(gitFails(wt, 'merge', 'origin/main'));
  git(wt, 'add', '-A'); // what the old completion did
  assert.equal((await complete(id)).status, 409);
  assert.match(task(id).completion_error!, /conflict markers .* in `shared\.txt`/);
  git(wt, 'rev-parse', 'MERGE_HEAD');
});

dbTest('a file on the default branch that quotes conflict markers blocks nothing when it is edited, moved, or its markers are removed', async () => {
  const r = newRepo('quoted');
  const edited = await newTask(r, { 'guide.md': `${DOC}One more line.\n` });
  assert.equal((await complete(edited.id)).status, 200, log(edited.id));
  const moved = await newTask(r, {});
  git(moved.wt, 'mv', 'guide.md', 'handbook.md');
  git(moved.wt, 'reset', '-q'); // moved on disk only, as an agent would
  assert.equal((await complete(moved.id)).status, 200, log(moved.id));
  const removed = await newTask(r, { 'handbook.md': 'No examples any more.\n' });
  assert.equal((await complete(removed.id)).status, 200, log(removed.id));
  assert.equal(onMain(r, 'handbook.md'), 'No examples any more.');
});

dbTest('deleting a conflict-marker example does not hide a real conflict in the same file', async () => {
  const r = newRepo('swapped');
  const { id } = await newTask(r, { 'guide.md': `No example any more.\n${CONFLICTED}` });
  assert.equal((await complete(id)).status, 409);
  assert.match(task(id).completion_error!, /conflict markers .* in `guide\.md`/);
});

dbTest('a heading underlined with ======= is not mistaken for a conflict', async () => {
  const r = newRepo('heading');
  const { id } = await newTask(r, { 'readme.rst': 'Install\n=======\n\nRun it.\n' });
  assert.equal((await complete(id)).status, 200, log(id));
});

dbTest('a task can add a file that quotes conflict markers on purpose by declaring it in .gitattributes', async () => {
  const r = newRepo('declared');
  const { id, wt } = await newTask(r, { 'fixture.txt': DOC });
  assert.equal((await complete(id)).status, 409);
  assert.match(task(id).completion_error!, /\.gitattributes/);
  writeFileSync(join(wt, '.gitattributes'), 'fixture.txt conflict-marker-size=32\n');
  assert.equal((await complete(id)).status, 200, log(id));
  assert.equal(onMain(r, 'fixture.txt'), DOC.trim());
});

// ─── Failures are shown, and the agent can resolve them ──────────────────────

dbTest('a completion blocked by uncommitted changes, where remote git is disabled, tells both the caller and the list why', async () => {
  const r = newRepo('local-only');
  getDb().prepare('INSERT INTO workspace_settings (workspace_id, git_push_enabled) VALUES (?, 0)').run(r.ws);
  const { id, wt } = await newTask(r, { 'a.txt': 'work\n' });
  const res = await complete(id);
  assert.equal(res.status, 409);
  assert.match(res.body.error, /remote git operations are disabled/);
  const t = await listed(r.ws, id);
  assert.equal(t.status, 'awaiting_feedback');
  assert.equal(t.completion_error, res.body.error);
  assert.equal(git(wt, 'status', '--porcelain'), '?? a.txt', 'nothing was committed');
});

dbTest('a reply sent while the task is being completed is refused instead of lost', async () => {
  const r = newRepo('reply');
  const { id } = await newTask(r, { 'a.txt': 'work\n' });
  const run = await hold(() => complete(id));
  const res = await post(`/tasks/${id}/reply`, { message: 'one more thing' });
  release();
  assert.equal(res.status, 409);
  assert.match(res.body.error, /being completed right now/);
  assert.equal((await run.result).status, 200);
});

dbTest('"Let the agent resolve it" tells the agent what failed and to merge, resolve, test and commit; the task then completes by itself', async () => {
  const r = newRepo('agent');
  getDb().prepare('INSERT INTO workspace_settings (workspace_id, max_concurrent) VALUES (?, 0)').run(r.ws); // no agent is really started
  const { id, wt } = await newTask(r, { 'shared.txt': 'from the task\n' });
  pushToMain(r, 'shared.txt', 'from main\n');
  await complete(id);
  const res = await post(`/tasks/${id}/reply`, { kind: 'resolve_git_issues', completeAfter: true });
  assert.equal(res.status, 200);
  assert.equal(res.body.task.status, 'queued');
  assert.equal(res.body.task.completion_error, null, 'the failure is being dealt with');
  const prompt = T.getMessages(id).filter(m => m.role === 'user').at(-1)!.content;
  for (const part of [/conflicts in `shared\.txt`/, /undoes its own merge/, /git merge origin\/main/, /Run the tests/, /Commit the result/, /Do not push/]) assert.match(prompt, part);

  // What the agent then does, and the end of its turn.
  assert.ok(gitFails(wt, 'merge', 'origin/main'));
  writeFileSync(join(wt, 'shared.txt'), 'both\n');
  git(wt, 'commit', '-qam', 'resolve');
  T.updateTaskStatus(id, 'awaiting_feedback');
  await C.processQueue(r.ws);
  assert.equal(task(id).status, 'completed', log(id));
  assert.equal(onMain(r, 'shared.txt'), 'both');
});

// ─── Other ways of working ───────────────────────────────────────────────────

dbTest('in fork-PR mode a conflict with the upstream repository is undone too, and the draft PR is opened once it is resolved', async () => {
  const r = newRepo('fork');
  const upstream: Repo = { ws: 'up', repo: r.repo, origin: join(dir, 'fork-upstream.git') };
  execFileSync('git', ['clone', '-q', '--bare', r.origin, upstream.origin]);
  git(r.repo, 'remote', 'add', 'upstream', upstream.origin);
  git(r.repo, 'fetch', '-q', 'upstream');
  // The PR target is read from the remote's URL; git itself is sent to the local copy.
  for (const [remote, path] of [['upstream', upstream.origin], ['origin', r.origin]]) {
    git(r.repo, 'config', `url.${path}.insteadOf`, `https://github.com/${remote}/app`);
    git(r.repo, 'remote', 'set-url', remote, `https://github.com/${remote}/app`);
  }
  getDb().prepare('INSERT INTO workspace_settings (workspace_id, fork_pr_mode) VALUES (?, 1)').run(r.ws);
  const { id, wt } = await newTask(r, { 'shared.txt': 'from the task\n' });
  pushToMain(upstream, 'shared.txt', 'from upstream\n');

  assert.equal((await complete(id)).status, 409);
  assert.match(task(id).completion_error!, /merging `upstream\/main` into the task branch conflicts in `shared\.txt`/);
  assert.ok(gitFails(wt, 'merge', 'upstream/main'));
  writeFileSync(join(wt, 'shared.txt'), 'both\n');
  git(wt, 'commit', '-qam', 'resolve');
  assert.equal((await complete(id)).status, 200, log(id));
  assert.equal(task(id).pr_url, 'https://example.test/pr/1');
  assert.equal(mergeCount(task(id).git_branch!), 0, 'a draft PR is not merged');
  assert.equal(onMain(upstream, 'shared.txt'), 'from upstream');
});

dbTest('a task without a worktree is completed as before, and is refused on its own branch when it holds conflict markers', async () => {
  const r = newRepo('no-worktree');
  const t = T.createTask({ workspaceId: r.ws, workspaceName: 'local-ws', userId: 'u', username: 'tester', prompt: 'x', projectDir: r.repo });
  T.updateTaskStatus(t.id, 'awaiting_feedback');
  writeFileSync(join(r.repo, 'shared.txt'), CONFLICTED);
  assert.equal((await complete(t.id)).status, 409);
  assert.equal(git(r.repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main', 'so that it can be completed again');
  writeFileSync(join(r.repo, 'shared.txt'), 'resolved\n');
  assert.equal((await complete(t.id)).status, 200, log(t.id));
  assert.equal(onMain(r, 'shared.txt'), 'resolved');
});
