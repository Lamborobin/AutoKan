const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { PROJECT_DIR, start, use, git, siblings, newProject, newRepo } = require('./helpers');

const done = use('task_complete', { summary: 'Done.' });
const built = use('task_complete', { summary: 'Done.', build_command: 'node build.js' });
const action = use('invoke_action', { action: 'notify_all', params: {} });
const BROKEN = "console.error('SyntaxError');process.exit(1)";
const count = (logs, text) => logs.filter(l => l.action === 'note' && l.message.includes(text)).length;
const LIVE = { fields: { metadata: '{}' } };
let app;
before(async () => { app = await start(); });
after(() => app.stop());

for (const [name, step, notBuilt] of [['no build step', done, 1], ['a build that works', built, 0]]) {
  test(`finishes with ${name}`, async () => {
    newProject({ 'build.js': '' });
    const { task, calls, logs } = await app.run(`task_${name.replace(/\W/g, '')}`, 'perm_coding', [[step]]);
    assert.strictEqual(task.column_id, 'col_verifying');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(count(logs, 'nothing was built'), notBuilt);
  });
}

test('a build tool that is not installed goes to Human Action at once', async () => {
  newProject();
  const { task, calls } = await app.run('task_notool', 'perm_coding', [[use('task_complete', { summary: 'Done.', build_command: 'no-such-tool build' })]]);
  assert.match(task.human_action_reason, /no-such-tool is not installed/);
  assert.strictEqual(calls.length, 1);
});

test('a failed build cannot be skipped by leaving the command out', async () => {
  newProject({ 'build.js': BROKEN });
  const { task } = await app.run('task_skipbuild', 'perm_coding', [[built], [done]]);
  assert.match(task.human_action_reason, /does not build after 3 attempts/);
});

test('a broken build goes back to the agent, and actions wait until it works', async () => {
  newProject({ 'build.js': BROKEN });
  const fix = use('write_file', { path: 'build.js', content: '' });
  const run = await app.run('task_fixed', 'perm_coding', [[built, action], [fix], [built, action]], { agentText: 'Run _notify_all_ when done.' });
  assert.strictEqual(run.task.column_id, 'col_verifying');
  assert.match(run.results(1)[0].output, /SyntaxError/);
  assert.strictEqual(count(run.logs, 'notify_all'), 1);
});

test('gives up after three broken builds', async () => {
  newProject({ 'build.js': BROKEN });
  const { task, calls } = await app.run('task_broken', 'perm_coding', [[built]]);
  assert.match(task.human_action_reason, /does not build after 3 attempts/);
  assert.strictEqual(calls.length, 3);
});

test('gh and pushing are blocked in a folder without git', async () => {
  newProject();
  const commands = ['gh pr merge 4', 'echo a && gh pr create', 'git push origin x', 'git -C . push', 'echo "fix gh link"', 'git status'];
  const run = await app.run('task_blocked', 'perm_coding', [commands.map(command => use('bash', { command })), [done]]);
  assert.deepStrictEqual(run.results(1).map(r => r.output.startsWith('BLOCKED')), [true, true, true, true, false, false]);
  assert.strictEqual(run.results(1).at(-1).success, false, "AutoKan's own repo must not be reachable");
});

test('work interrupted by an error is kept for the next run', async () => {
  newRepo({ 'a.txt': 'a' });
  await app.run('task_resume', 'perm_coding', [[use('bash', { command: 'echo half > half.txt' })], { status: 400, message: 'Your credit balance is too low' }], LIVE);
  assert.strictEqual(siblings().length, 1);
  const commit = use('bash', { command: 'git add -A && git commit -q -m work' });
  const { message, task } = await app.run('task_resume', 'perm_coding', [[commit], [done]], LIVE);
  assert.ok(message.includes('An earlier run on this task was interrupted'));
  assert.match(task.human_action_reason, /on the branch feature\/task_resume in the project's folder/);
  assert.deepStrictEqual(siblings(), []);
  assert.ok(git('ls-tree --name-only feature/task_resume').includes('half.txt'));
  assert.ok(!fs.existsSync(path.join(PROJECT_DIR, 'half.txt')));
});

function repoWithRemote() {
  newRepo({ 'a.txt': 'a' });
  git(`clone -q --bare . "${PROJECT_DIR}-remote"`);
  git(`remote add origin "${PROJECT_DIR}-remote"`);
}
const pushed = id => git(`ls-remote origin refs/heads/feature/${id}`) !== '';

for (const [name, allowed] of [['push_on', ['git_push']], ['push_off', []]]) {
  test(`the push choice made at Start is followed: ${name}`, async () => {
    repoWithRemote();
    const id = `task_${name}`;
    const push = use('bash', { command: `git push -q origin feature/${id}` });
    const { message } = await app.run(id, 'perm_coding', [[push], [done]], { fields: { allowed_effects: JSON.stringify(allowed) } });
    assert.strictEqual(pushed(id), allowed.length > 0);
    assert.strictEqual(message.includes('git push -u origin'), allowed.length > 0);
  });
}

test('auto-complete without permission to merge waits for a person', async () => {
  repoWithRemote();
  const { task } = await app.run('task_nomerge', 'perm_coding', [[done]], { fields: { metadata: '{}', auto_complete: 1, allowed_effects: '[]' } });
  assert.strictEqual(task.column_id, 'col_humanaction');
});

test('auto-complete in a benchmark still goes to Verifying', async () => {
  repoWithRemote();
  const { task } = await app.run('task_probemerge', 'perm_coding', [[done]], { fields: { auto_complete: 1 } });
  assert.strictEqual(task.column_id, 'col_verifying');
});

test('files outside the project cannot be read', async () => {
  newProject({ 'a.txt': 'a' });
  const run = await app.run('task_outside', 'perm_coding', [[use('read_file', { path: '../../package.json' }), use('read_file', { path: 'a.txt' })], [done]]);
  assert.deepStrictEqual(run.results(1).map(r => !!r.success), [false, true]);
});

const half = use('bash', { command: 'echo half > half.txt' });
for (const [name, steps] of Object.entries({
  stalled: [[half], [{ type: 'text', text: 'I stop here.' }]],
  asked: [[half], [use('request_human', { reason: 'Which colour?' })]],
  unbuildable: [[half], [built]],
  timeout: [[half], [done]],
})) {
  test(`unfinished work is kept when the run ends without a result: ${name}`, async t => {
    newRepo({ 'build.js': BROKEN });
    const now = Date.now;
    if (name === 'timeout') {
      let checks = 0;
      t.mock.method(Date, 'now', () => now() + (new Error().stack.includes('runImplementInWorktree') && checks++ > 1 ? 9 * 60 * 1000 : 0));
    }
    const { task } = await app.run(`task_${name}`, 'perm_coding', steps, LIVE);
    assert.strictEqual(task.column_id, 'col_humanaction');
    if (name === 'timeout') assert.match(task.human_action_reason, /Exceeded 480s/);
    assert.ok(fs.existsSync(path.join(`${PROJECT_DIR}-wt-task_${name}`, 'half.txt')));
  });
}

const bash = command => use('bash', { command });
const commitFile = 'echo new > new.txt && git add -A && git commit -q -m work';
const live = (...allowed) => ({ fields: { metadata: '{}', allowed_effects: JSON.stringify(allowed) } });

test('the branch starts from the newest main branch, whatever it is called', async () => {
  repoWithRemote();
  git('branch -m trunk');
  git('push -q origin trunk');
  git('symbolic-ref HEAD refs/heads/trunk', `${PROJECT_DIR}-remote`);
  git('commit -q --allow-empty -m newest');
  git('push -q origin trunk');
  git('reset -q --hard HEAD~1');
  const { message } = await app.run('task_trunk', 'perm_coding', [[done]], live('git_push'));
  assert.ok(message.includes("main branch is `trunk`"));
  assert.ok(git('log --format=%s feature/task_trunk').includes('newest'));
});

test("the project's own branch name is followed and remembered", async () => {
  repoWithRemote();
  await app.run('task_named', 'perm_coding', [[bash('git branch -m bugfix/42')], [bash(commitFile)], [bash('git push -q -u origin bugfix/42')], [use('request_human', { reason: 'Which colour?' })]], live('git_push'));
  const again = await app.run('task_named', 'perm_coding', [[bash('git commit -q --allow-empty -m more && git push -q origin bugfix/42')], [done]], { fields: { allowed_effects: '["git_push"]' } });
  assert.ok(again.results(1)[0].success, again.results(1)[0].output);
  assert.ok(again.message.includes('on branch `bugfix/42`'));
  assert.strictEqual(JSON.parse(again.task.metadata).branch, 'bugfix/42');
  assert.strictEqual(git('log -1 --format=%s origin/bugfix/42'), 'more');
});

test('shared branches are closed unless it was allowed at Start', async () => {
  repoWithRemote();
  git('push -q origin master:develop');
  const commands = ['git push origin HEAD:master', 'git push origin HEAD:refs/heads/develop', 'git push', 'git push origin HEAD', 'git push --all origin', 'git push origin :develop', 'git switch -q -c x && git push origin +x:develop'];
  const run = await app.run('task_shared', 'perm_coding', [[bash(commitFile), ...commands.map(bash)], [done]], live('git_push'));
  assert.deepStrictEqual(run.results(1).slice(1).map(r => r.output.startsWith('BLOCKED')), commands.map(() => true));
  assert.strictEqual(run.task.column_id, 'col_humanaction');
});

test('a project can work straight in its main branch when it is allowed', async () => {
  repoWithRemote();
  const { task, system, message } = await app.run('task_direct', 'perm_coding', [[bash(commitFile)], [bash('git push -q origin HEAD:master')], [done], [use('request_human', { reason: 'Stop here' })]], { ...live('git_push', 'git_push_shared'), outcomes: 2 });
  assert.ok(system && message.includes('HEAD:<branch>'));
  assert.deepStrictEqual(JSON.parse(task.metadata).merged, { branch: 'master', commit: git('rev-parse origin/master') });
  assert.strictEqual(git('log -1 --format=%s origin/master'), 'work');
});

test('work committed on a shared branch is moved to the task branch', async () => {
  repoWithRemote();
  git('push -q origin master:develop');
  await app.run('task_switched', 'perm_coding', [[bash('git switch -q develop')], [bash(commitFile)], [done]], live('git_push'));
  assert.strictEqual(git('log -1 --format=%s feature/task_switched'), 'work');
});

test('a benchmark leaves only a benchmark branch, and the committed change is captured', async () => {
  newRepo({ 'a.txt': 'a' });
  const { logs, message } = await app.run('task_probe', 'perm_coding', [[bash(commitFile)], [done]]);
  assert.ok(message.includes('feature/task_probe') && !message.includes('benchmark'));
  assert.deepStrictEqual(siblings(), []);
  assert.deepStrictEqual(git('branch --format=%(refname:short)').split(/\s+/).sort(), ['benchmark/task_probe', 'master']);
  assert.ok(logs.some(l => l.action === 'work_captured' && l.message.includes('new.txt')));
});

test('work that is not committed goes back to the agent and is never thrown away', async () => {
  newRepo({ 'a.txt': 'a' });
  const forgot = await app.run('task_forgot', 'perm_coding', [[half], [done], [bash('git add -A && git commit -q -m work')], [done]], LIVE);
  assert.match(forgot.results(2)[0].error, /not committed/);
  assert.match(forgot.results(2)[0].output, /half\.txt/);
  assert.ok(git('ls-tree --name-only feature/task_forgot').includes('half.txt'));
  const never = await app.run('task_never', 'perm_coding', [[half], [done]], LIVE);
  assert.match(never.task.human_action_reason, /not committed after 3 attempts/);
  assert.ok(fs.existsSync(path.join(`${PROJECT_DIR}-wt-task_never`, 'half.txt')));
});

test('files the build leaves behind do not stop the work', async () => {
  newRepo({ 'build.js': "require('fs').writeFileSync('output.txt', 'x')" });
  const { task, calls } = await app.run('task_output', 'perm_coding', [[bash(commitFile)], [built]], LIVE);
  assert.match(task.human_action_reason, /on the branch feature\/task_output/);
  assert.strictEqual(calls.length, 2);
});

test('an agent that uses all its turns goes to Human Action with that reason', async () => {
  newProject();
  const { task, calls } = await app.run('task_turns', 'perm_coding', [[use('task_log', { message: 'Working.' })]]);
  assert.strictEqual(calls.length, 30);
  assert.match(task.human_action_reason, /used all its 30 turns/);
});

test('an action waits for the build, wherever it comes in the turn', async () => {
  newProject({ 'build.js': BROKEN });
  const fix = use('write_file', { path: 'build.js', content: '' });
  const run = await app.run('task_early', 'perm_coding', [[action, built], [action], [fix], [action, built]], { agentText: 'Run _notify_all_ when done.' });
  assert.strictEqual(run.task.column_id, 'col_verifying');
  assert.strictEqual(count(run.logs, 'notify_all'), 1);
});

test('a leftover folder that is not a copy of the project is left for a person', async () => {
  newRepo({ 'a.txt': 'a' });
  const copy = `${PROJECT_DIR}-wt-task_leftover`;
  fs.mkdirSync(copy);
  fs.writeFileSync(path.join(copy, 'old.txt'), 'old');
  const { task, calls } = await app.run('task_leftover', 'perm_coding', [[done]], LIVE);
  assert.match(task.human_action_reason, /no longer a copy of the project/);
  assert.strictEqual(calls.length, 0);
  assert.ok(fs.existsSync(path.join(copy, 'old.txt')));
});

test('a command that takes too long is stopped, and the agent is told', async t => {
  newProject();
  const { setTimeout: later } = global;
  t.mock.method(global, 'setTimeout', (run, ms, ...rest) => later(run, ms === 60000 ? 1500 : ms, ...rest));
  const slow = bash(`node -e "setTimeout(() => require('fs').writeFileSync('late.txt', 'x'), 4000)"`);
  const run = await app.run('task_slow', 'perm_coding', [[slow], [done]]);
  assert.match(run.results(1)[0].output, /stopped because it took more than 60 seconds/);
  await new Promise(resolve => later(resolve, 3500));
  assert.ok(!fs.existsSync(path.join(PROJECT_DIR, 'late.txt')));
});

test('pushing is stopped however git is written', async () => {
  repoWithRemote();
  const commands = ['git.exe push origin HEAD:master', '"git" push origin HEAD:master', 'GIT push origin HEAD:master'];
  const run = await app.run('task_gitexe', 'perm_coding', [[bash(commitFile), ...commands.map(bash)], [done]], live());
  assert.deepStrictEqual(run.results(1).slice(1).map(r => r.output.startsWith('BLOCKED')), [true, true, true]);
});
