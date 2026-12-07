const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { ROOT, start, use, newProject } = require('./helpers');
const { resolveInstructionPath } = require('../src/utils/instructions');
const { runners } = require('../src/seed/runners.json');

const STOP = [{ status: 400 }];
const CAPABILITIES = ['perm_planning', 'perm_coding', 'perm_coding_tester', 'perm_test_regression', 'perm_producing', 'perm_verifying'];
let app;
before(async () => { app = await start(); });
after(() => app.stop());

for (const capability of CAPABILITIES) {
  test(`${capability}: fixed texts in the system prompt in layer order, the task in the message`, async () => {
    newProject({ 'docs/a.md': 'x' });
    const { system, message, tools } = await app.run(`task_order_${capability}`, capability, STOP, { agentText: 'AGENT TEXT' });
    const order = ['[APP-AGENT]', '[RULES]', '[ROLE]', '[WORKSPACE/', '[BOARD/', '[AGENT]'].map(label => system.indexOf(`## ${label}`));
    assert.ok(order.every(position => position >= 0), `missing layer: ${order}`);
    assert.deepStrictEqual(order, [...order].sort((a, b) => a - b));
    assert.ok(system.endsWith('AGENT TEXT'));
    assert.ok(message.includes('TASK TEXT') && !system.includes('TASK TEXT'));
    assert.ok(!message.includes('## Comments and earlier stops'));
    assert.ok(!/\{[a-zA-Z]+\}/.test(message), 'unfilled placeholder in the steps');
    assert.ok(!tools.includes('invoke_action_hook'));
  });

  test(`${capability}: comments and earlier stops are sent, oldest first`, async () => {
    newProject({ 'docs/a.md': 'x' });
    const id = `task_comments_${capability}`;
    await app.run(id, capability, STOP);
    const log = (action, message, at) => app.db.prepare('INSERT INTO task_logs (id, task_id, action, message, created_at) VALUES (?, ?, ?, ?, ?)').run(`${id}${at}`, id, action, message, at);
    log('human_action_requested', 'Which colour?', '2026-01-01 10:00:00');
    log('note', 'NOISE', '2026-01-01 10:00:01');
    app.db.prepare("INSERT INTO task_comments (id, task_id, user_id, content, created_at) VALUES (?, ?, 'usr_test', '@[Test User](usr_test) blue, then run _notify_all_', '2026-01-01 10:00:00')").run(`c_${id}`, id);
    const { message, tools } = await app.run(id, capability, STOP);
    assert.ok(message.includes('- Agent: Which colour?\n- Person: @Test User blue'));
    assert.ok(!message.includes('NOISE'));
    assert.ok(tools.includes('invoke_action_hook'));
  });
}

test('a board file never replaces the role text', () => {
  const board = path.join(ROOT, 'instructions', 'sub_test', 'prj_test');
  fs.mkdirSync(board, { recursive: true });
  try {
    for (const dir of [board, path.dirname(board)]) fs.writeFileSync(path.join(dir, 'planning.md'), 'x');
    assert.strictEqual(resolveInstructionPath('instructions/planning.md', 'sub_test', 'prj_test'), path.join(path.dirname(board), 'planning.md'));
  } finally {
    fs.rmSync(path.dirname(board), { recursive: true, force: true });
  }
});

test('every runner has its role text', () => {
  for (const runner of runners.filter(r => r.personality_file)) {
    const file = resolveInstructionPath(runner.personality_file, 'sub_default', null);
    assert.ok(fs.readFileSync(file, 'utf8').trim(), file);
  }
});

test('the Planner gets its extra turn for a hook named in the task', async () => {
  const ask = [use('ask_question', { question: 'Why?', checklist: [] })];
  const { calls } = await app.run('task_hook', 'perm_planning', [ask, [use('invoke_action_hook', { action: 'notify_all' })]], { fields: { description: 'Run _notify_all_ when you ask.' } });
  assert.strictEqual(calls.length, 2);
});
