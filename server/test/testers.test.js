const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execSync, spawnSync } = require('child_process');
const { PROJECT_DIR, start, use, git, siblings, newProject, newRepo, writeFiles } = require('./helpers');

const run = (command, extra = {}) => use('run_tests', { label: 'Unit tests', command, ...extra });
const judged = (extra = {}) => [use('task_complete', { criteria: [{ criterion: 'It works', status: 'met', proven_by: 'THE TEST' }], has_tests: true, summary: 'MODEL TEXT.', ...extra })];
const answer = (passed, extra = {}) => [use('task_complete', { passed, summary: 'MODEL TEXT.', ...extra })];
const outcome = logs => logs.filter(l => ['tests_passed', 'tests_failed', 'human_action_requested'].includes(l.action));
const PASS = { 'needs.js': "require('./package-x.js')", 'install.js': "require('fs').writeFileSync('package-x.js', '')", 'green.js': "console.log('fine')", 'red.js': "console.log('broken');process.exit(1)", 'slow.js': 'setInterval(() => {}, 1000)' };
const green = run('node green.js');
const red = run('node red.js');
let app;
before(async () => { app = await start(); });
after(() => app.stop());

for (const [name, steps, action, text] of [
  ['several kinds pass', [[green, run('node green.js', { label: 'Integration tests' })], judged({ tests_total: 4, tests_passed: 4 })], 'tests_passed', 'Unit tests: passed. Integration tests: passed. 4 of 4 tests passed. MODEL TEXT.'],
  ['tests that were not run are reported', [[green], judged({ not_run: 'End-to-end tests' })], 'tests_passed', 'Not run: End-to-end tests.'],
  ['nothing was run', [judged(), judged()], 'human_action_requested', 'No tests were run.'],
  ['the run was empty', [[green], judged({ tests_total: 0 })], 'human_action_requested', 'No tests were run.'],
  ['the model cannot turn red into green', [[red], [green], judged({ tests_total: 3, tests_passed: 3 })], 'human_action_requested', 'Unit tests: failed. Unit tests: passed.'],
  ['the result is kept when the AI call fails', [[red], { status: 400 }], 'human_action_requested', 'Unit tests: failed.'],
  ['the result is kept when the agent asks for help', [[red], [use('request_human', { reason: 'WHY' })]], 'human_action_requested', 'Unit tests: failed. WHY'],
  ['the language is not installed', [[run('no-such-tool test')], judged()], 'human_action_requested', 'no-such-tool is not installed on this machine'],
  ['a run without its packages is replaced when they are installed', [[run('node needs.js')], [run('node needs.js', { setup: 'node install.js' })], judged()], 'tests_passed', 'Unit tests: passed. MODEL TEXT.'],
  ['a failed test is not replaced by running it again', [[run('node needs.js', { setup: 'node green.js' })], [run('node needs.js', { setup: 'node install.js' })], judged()], 'human_action_requested', 'Unit tests: failed. Unit tests: passed.'],
  ['packages cannot be installed', [[run('node green.js', { setup: 'node red.js' })], judged()], 'human_action_requested', 'packages could not be installed'],
  ['tests that take too long are stopped', [[run('node slow.js', { max_minutes: 0.03 })], judged()], 'human_action_requested', 'stopped after 1 minute, so there is no result'],
]) {
  test(`Code Verifier: ${name}`, async () => {
    newProject(PASS);
    const { task, logs } = await app.run(`task_${name.replace(/\W/g, '')}`, 'perm_code_verifier', steps);
    assert.strictEqual(task.column_id, action === 'tests_passed' ? 'col_done' : 'col_humanaction');
    assert.strictEqual(outcome(logs).length, 1);
    assert.strictEqual(outcome(logs)[0].action, action);
    assert.ok(outcome(logs)[0].message.includes(text), outcome(logs)[0].message);
  });
}

test('stopping slow tests also stops what they started', async () => {
  newProject({ 'parent.js': "require('child_process').spawn(process.execPath, ['child.js'], { stdio: 'ignore' });setInterval(() => {}, 1000)", 'child.js': "setInterval(() => require('fs').appendFileSync('alive.txt', 'x'), 100)" });
  await app.run('task_tree', 'perm_code_verifier', [[run('node parent.js', { max_minutes: 0.05 })], judged()]);
  const size = () => fs.statSync(path.join(PROJECT_DIR, 'alive.txt')).size;
  const before = size();
  assert.ok(before > 0);
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.strictEqual(size(), before);
});

test('the README and the files are sent, whatever the language', async () => {
  newProject({ 'README.md': 'Run make check.', 'src/App.cs': 'SOURCE', 'obj/x.cs': '' });
  const { message, tools } = await app.run('task_readme', 'perm_code_verifier', [[use('request_human', { reason: 'WHY' })]]);
  assert.ok(message.includes('Run make check.') && message.includes('src/App.cs') && !message.includes('obj/x.cs'));
  assert.deepStrictEqual(tools, ['read_file', 'run_build', 'run_tests', 'task_complete', 'request_human']);
});

test('run_tests stays in the project and cannot push', async () => {
  newProject(PASS);
  const { results } = await app.run('task_limits', 'perm_code_verifier', [[run('node green.js', { folder: '../..' }), run('git push origin x'), green], judged()]);
  assert.deepStrictEqual(results(1).map(r => !!r.error), [true, true, false]);
});

test('the Regression Test Runner cannot pass on a failed run', async () => {
  newProject(PASS);
  const { logs } = await app.run('task_regred', 'perm_test_regression', [[red], answer(true)]);
  assert.strictEqual(outcome(logs)[0].action, 'tests_failed');
});

const hasDotnet = spawnSync('dotnet', ['--version']).status === 0;
for (const [name, expected, action] of [['passes', 3, 'tests_passed'], ['fails', 4, 'human_action_requested']]) {
  test(`dotnet test ${name}`, { skip: !hasDotnet && 'dotnet is not installed' }, async () => {
    newProject();
    execSync('dotnet new xunit -n Sample.Tests -o . --no-restore', { cwd: PROJECT_DIR, stdio: 'pipe' });
    writeFiles({ 'UnitTest1.cs': `public class T { [Xunit.Fact] public void Adds() => Xunit.Assert.Equal(${expected}, 1 + 2); }` });
    const { logs } = await app.run(`task_dotnet${name}`, 'perm_code_verifier', [[run('dotnet test')], judged()]);
    assert.strictEqual(outcome(logs)[0].action, action, outcome(logs)[0].message);
  });
}

function repoWithBranch(taskId, files = { 'code.txt': 'NEWER' }) {
  newRepo({
    '.gitignore': '.env\nnode_modules\npackage-lock.json\n',
    '.env': 'A=1',
    'code.txt': 'OLD',
    't.js': "const fs=require('fs');console.log('ok 1 - code='+fs.readFileSync('code.txt')+' env='+fs.existsSync('.env'))",
  });
  git(`checkout -q -b feature/${taskId}`);
  writeFiles(files);
  git('commit -q -a -m work');
  git('checkout -q master');
}

function assertProjectUntouched() {
  assert.strictEqual(git('branch --show-current'), 'master');
  assert.strictEqual(git('status --porcelain'), '');
  assert.strictEqual(fs.readFileSync(path.join(PROJECT_DIR, 'code.txt'), 'utf8'), 'OLD');
}

test("tests run on the task's own branch, with the project's .env", async () => {
  repoWithBranch('task_branch');
  const { results, message } = await app.run('task_branch', 'perm_test_regression', [[run('node t.js')], answer(true)]);
  assert.ok(results(1)[0].output.includes('code=NEWER env=true'));
  assert.ok(message.includes('fresh copy'));
  assert.deepStrictEqual(siblings(), []);
  assertProjectUntouched();
});

test('without a branch the project folder is tested', async () => {
  repoWithBranch('task_other');
  const { results, message } = await app.run('task_nobranch', 'perm_test_regression', [[run('node t.js')], answer(true)]);
  assert.ok(results(1)[0].output.includes('code=OLD env=true'));
  assert.ok(message.includes('own folder'));
});

test("a new test is saved on the task's branch", async () => {
  repoWithBranch('task_newtest');
  await app.run('task_newtest', 'perm_test_regression', [[use('write_file', { path: 'test/bug.test.js', content: '1' })], answer(true)]);
  assert.ok(git('ls-tree -r --name-only feature/task_newtest').includes('test/bug.test.js'));
  assertProjectUntouched();
});

test("the Coder's interrupted work is left alone", async () => {
  repoWithBranch('task_half');
  const folder = `${PROJECT_DIR}-wt-task_half`;
  git(`worktree add -q "${folder}" feature/task_half`);
  fs.writeFileSync(path.join(folder, 'half.txt'), 'x');
  const { results } = await app.run('task_half', 'perm_test_regression', [[run('node t.js')], answer(true)]);
  assert.ok(results(1)[0].output.includes('code=NEWER'));
  assert.ok(fs.existsSync(path.join(folder, 'half.txt')));
});

test('a change pushed to the PR is tested', async () => {
  repoWithBranch('task_pushed');
  const remote = `${PROJECT_DIR}-remote`;
  const other = `${PROJECT_DIR}-other`;
  git(`clone -q --bare . "${remote}"`);
  git(`remote add origin "${remote}"`);
  git(`clone -q -b feature/task_pushed "${remote}" "${other}"`);
  writeFiles({ 'code.txt': 'REVIEWED' }, other);
  git('-c user.name=test -c user.email=test@example.com commit -q -a -m review', other);
  git('push -q origin feature/task_pushed', other);
  const { results } = await app.run('task_pushed', 'perm_test_regression', [[run('node t.js')], answer(true)]);
  assert.ok(results(1)[0].output.includes('code=REVIEWED'));
});
