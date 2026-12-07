const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { PROJECT_DIR, start, use, git, siblings, newProject, newRepo } = require('./helpers');

const done = use('task_complete', { summary: 'Done.' });
const hook = use('invoke_action_hook', { action: 'notify_all', params: {} });
const BUILD = { name: 'x', version: '1.0.0', scripts: { build: 'node build.js' } };
const BROKEN = "console.error('SyntaxError');process.exit(1)";
const count = (logs, text) => logs.filter(l => l.action === 'note' && l.message.includes(text)).length;
let app;
before(async () => { app = await start(); });
after(() => app.stop());

for (const [name, files] of Object.entries({
  'no package.json': {},
  'no build script': { 'package.json': { name: 'x' } },
  'a build that works': { 'package.json': BUILD, 'build.js': '' },
})) {
  test(`finishes with ${name}`, async () => {
    newProject(files);
    const { task, calls } = await app.run(`task_${name.replace(/\W/g, '')}`, 'perm_coding', [[done]]);
    assert.strictEqual(task.human_action_reason, 'PR ready for review');
    assert.strictEqual(calls.length, 1);
  });
}

test('a broken build goes back to the agent, and hooks wait until it works', async () => {
  newProject({ 'package.json': BUILD, 'build.js': BROKEN });
  const fix = use('write_file', { path: 'build.js', content: '' });
  const run = await app.run('task_fixed', 'perm_coding', [[done, hook], [fix], [done, hook]], { agentText: 'Run _notify_all_ when done.' });
  assert.strictEqual(run.task.human_action_reason, 'PR ready for review');
  assert.match(run.results(1)[0].output, /SyntaxError/);
  assert.strictEqual(count(run.logs, 'notify_all'), 1);
});

test('gives up after three broken builds', async () => {
  newProject({ 'package.json': BUILD, 'build.js': BROKEN });
  const { task, calls } = await app.run('task_broken', 'perm_coding', [[done]]);
  assert.match(task.human_action_reason, /does not build after 3 attempts/);
  assert.strictEqual(calls.length, 3);
});

test('gh, merging and pushing to master are blocked', async () => {
  newProject();
  const commands = ['gh pr merge 4', 'echo a && gh pr create', 'git merge x', 'git push origin master', 'echo "fix gh link"'];
  const run = await app.run('task_blocked', 'perm_coding', [commands.map(command => use('bash', { command })), [done]]);
  assert.deepStrictEqual(run.results(1).map(r => r.output.startsWith('BLOCKED')), [true, true, true, true, false]);
});

test('work interrupted by an error is kept for the next run', async () => {
  newRepo({ 'a.txt': 'a' });
  await app.run('task_resume', 'perm_coding', [[use('bash', { command: 'echo half > half.txt' })], { status: 400, message: 'Your credit balance is too low' }]);
  assert.strictEqual(siblings().length, 1);
  const commit = use('bash', { command: 'git add -A && git commit -q -m work' });
  const { message, task } = await app.run('task_resume', 'perm_coding', [[commit], [done]]);
  assert.ok(message.includes('An earlier run on this task was interrupted'));
  assert.strictEqual(task.human_action_reason, 'PR ready for review');
  assert.deepStrictEqual(siblings(), []);
  assert.ok(git('ls-tree --name-only feature/task_resume').includes('half.txt'));
  assert.ok(!fs.existsSync(path.join(PROJECT_DIR, 'half.txt')));
});
