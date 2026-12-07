const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { PROJECT_DIR, start, use, git, siblings, newProject, newRepo, writeFiles } = require('./helpers');

const GREEN = "console.log('# tests 2\\n# pass 2\\n# fail 0')";
const RED = "console.log('# tests 3\\n# pass 2\\n# fail 1');process.exit(1)";
const UNIT = { 'test:unit': 'node unit.js' };
const answer = (passed, summary = 'MODEL TEXT.') => [use('task_complete', { passed, summary })];
const outcome = logs => logs.filter(l => ['tests_passed', 'tests_failed', 'human_action_requested'].includes(l.action));
let app;
before(async () => { app = await start(); });
after(() => app.stop());

for (const [name, scripts, files, steps, action, text] of [
  ['both types pass', { ...UNIT, 'test:integration': 'node unit.js' }, { 'unit.js': GREEN }, [answer(true)], 'tests_passed', 'Unit: 2 of 2 passed. Integration: 2 of 2 passed. MODEL TEXT.'],
  ['e2e is skipped and reported', { ...UNIT, 'test:e2e': 'exit 1' }, { 'unit.js': GREEN }, [answer(true)], 'tests_passed', 'End-to-end tests were not run'],
  ['no tests', {}, {}, [answer(true)], 'human_action_requested', 'No tests were found'],
  ['the model cannot turn red into green', UNIT, { 'unit.js': RED }, [answer(true)], 'tests_failed', 'Unit: 2 of 3 passed.'],
  ['the model cannot turn green into red', UNIT, { 'unit.js': GREEN }, [answer(false)], 'tests_passed', 'Unit: 2 of 2 passed.'],
  ['the result is kept when the AI call fails', UNIT, { 'unit.js': RED }, [{ status: 400 }], 'human_action_requested', 'Unit: 2 of 3 passed.'],
]) {
  test(`Code Test Runner: ${name}`, async () => {
    newProject({ 'package.json': { name: 'x', scripts }, ...files });
    const { task, logs, calls } = await app.run(`task_${name.replace(/\W/g, '')}`, 'perm_coding_tester', steps);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(task.column_id, 'col_humanaction');
    assert.strictEqual(outcome(logs).length, 1);
    assert.strictEqual(outcome(logs)[0].action, action);
    assert.ok(outcome(logs)[0].message.includes(text), outcome(logs)[0].message);
  });
}

function repoWithBranch(taskId, files = { 'code.txt': 'NEW' }) {
  newRepo({
    'package.json': { name: 'x', version: '1.0.0', scripts: { test: 'node t.js' } },
    '.gitignore': '.env\nnode_modules\npackage-lock.json\n',
    '.env': 'A=1',
    'code.txt': 'OLD',
    't.js': "const fs=require('fs');console.log('ok 1 - code='+fs.readFileSync('code.txt')+' env='+fs.existsSync('.env')+'\\n# tests 1\\n# pass 1')",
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
  const { message } = await app.run('task_branch', 'perm_test_regression', [answer(true)]);
  assert.ok(message.includes('code=NEW env=true'));
  assert.deepStrictEqual(siblings(), []);
  assertProjectUntouched();
});

test('without a branch the project folder is tested', async () => {
  repoWithBranch('task_other');
  const { message } = await app.run('task_nobranch', 'perm_test_regression', [answer(true)]);
  assert.ok(message.includes('code=OLD env=true'));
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
  const { message } = await app.run('task_half', 'perm_test_regression', [answer(true)]);
  assert.ok(message.includes('code=NEW'));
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
  const { message } = await app.run('task_pushed', 'perm_test_regression', [answer(true)]);
  assert.ok(message.includes('code=REVIEWED'));
});

test('packages that cannot be installed go to Human Action without an AI call', async () => {
  repoWithBranch('task_install', { 'package.json': { name: 'x', version: '1.0.0', dependencies: { missing: 'file:./missing.tgz' }, scripts: { test: 'node t.js' } } });
  const { task, calls } = await app.run('task_install', 'perm_test_regression', [answer(true)]);
  assert.match(task.human_action_reason, /packages could not be installed/);
  assert.strictEqual(calls.length, 0);
});
