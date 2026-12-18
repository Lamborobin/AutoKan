const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { start, use, newProject } = require('./helpers');
const { costUsd, thinkingParams } = require('../src/services/modelRegistry');

const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';

let app;
before(async () => {
  app = await start();
  newProject({ 'docs/a.md': 'x' });
});
after(() => app.stop());

test('thinking off is sent in the form each model accepts', () => {
  assert.deepStrictEqual(thinkingParams('disabled', OPUS), { output_config: { effort: 'low' } });
  assert.deepStrictEqual(thinkingParams('disabled', SONNET), { thinking: { type: 'between_tools' } });
  assert.deepStrictEqual(thinkingParams('disabled', 'claude-sonnet-5'), { thinking: { type: 'disabled' } });
  assert.deepStrictEqual(thinkingParams('disabled', 'claude-haiku-4-5'), { thinking: { type: 'disabled' } });
  assert.deepStrictEqual(thinkingParams('adaptive', OPUS), { thinking: { type: 'adaptive' } });
});

test('costs follow the price list, also for agents still on an older model', () => {
  const million = { input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6, cache_creation_input_tokens: 1e6 };
  const cost = model => costUsd(model, million).toFixed(2);
  assert.strictEqual(cost(OPUS), '29.20');
  assert.strictEqual(cost(SONNET), '14.60');
  assert.strictEqual(cost('claude-opus-5'), '36.75');
  assert.strictEqual(cost('claude-sonnet-5'), '14.70');
});

test('a declined task goes to Human Action without running its tool calls', async () => {
  const { task, calls } = await app.run('task_declined', 'perm_planning', [
    { stop_reason: 'refusal', content: [use('ask_question', { question: 'What is the goal?', checklist: [] })] },
  ]);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(task.column_id, 'col_humanaction');
  assert.match(task.human_action_reason, /declined this task/);
  assert.notStrictEqual(task.pm_approval_status, 'questioning');
});

test('an empty answer is asked for again with the history unchanged', async () => {
  const empty = use('ask_question', { question: '', checklist: [] });
  const { task, calls } = await app.run('task_empty', 'perm_planning', [
    [empty],
    [use('ask_question', { question: 'What is the goal?', checklist: [] })],
  ]);
  assert.strictEqual(task.pm_approval_status, 'questioning');
  assert.strictEqual(calls.length, 2);
  const [first, reply, again] = calls[1].messages;
  assert.deepStrictEqual(first, calls[0].messages[0]);
  assert.deepStrictEqual(reply.content, [empty]);
  assert.strictEqual(again.content[0].type, 'tool_result');
  assert.strictEqual(again.content[0].tool_use_id, empty.id);
});

test('cleaned text is sent back to the AI as it was written', async () => {
  const log = use('task_log', { message: 'Reading</message></invoke>' });
  const { calls, logs } = await app.run('task_markup', 'perm_coding', [[log], { status: 400, message: 'stop' }]);
  assert.deepStrictEqual(calls[1].messages[1].content, [log]);
  assert.ok(logs.some(entry => entry.message === 'Reading'));
});
