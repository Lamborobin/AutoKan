const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { start, use, newProject } = require('./helpers');

const FAILURES = {
  key: [{ status: 401 }, /rejected the API key/, 1],
  rate: [{ status: 429 }, /quota or rate limit/, 3],
  credit: [{ status: 400, message: 'Your credit balance is too low' }, /quota or rate limit/, 1],
  down: [{ status: 500 }, /down or overloaded/, 3],
  other: [{ status: 400, message: 'mock bad request' }, /mock bad request/, 1],
  dropped: ['drop', /could not be reached/, 3],
};
let app;
before(async () => {
  app = await start();
  newProject({ 'docs/a.md': 'x' });
});
after(() => app.stop());

for (const capability of ['perm_planning', 'perm_coding', 'perm_coding_tester', 'perm_test_regression', 'perm_producing', 'perm_verifying']) {
  for (const name of capability === 'perm_planning' ? Object.keys(FAILURES) : ['credit', 'down']) {
    test(`${capability}: ${name} goes to Human Action`, async () => {
      const [step, reason, requests] = FAILURES[name];
      const { task, logs, calls } = await app.run(`task_${capability}_${name}`, capability, [step]);
      assert.strictEqual(task.column_id, 'col_humanaction');
      assert.strictEqual(task.requires_human_action, 1);
      assert.match(task.human_action_reason, reason);
      assert.strictEqual(logs.filter(l => l.action === 'human_action_requested').length, 1);
      assert.strictEqual(calls.length, requests);
    });
  }
}

test('the Planner can be started again after an error', async () => {
  await app.run('task_again', 'perm_planning', [FAILURES.credit[0]]);
  const { task } = await app.run('task_again', 'perm_planning', [[use('ask_question', { question: 'What is the goal?', checklist: [] })]]);
  assert.strictEqual(task.pm_approval_status, 'questioning');
  assert.strictEqual(task.requires_human_action, 0);
});
