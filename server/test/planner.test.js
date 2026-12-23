const { test, before, after } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { personHeaders, start, use, newProject } = require('./helpers');
const { resetInterruptedPlanning } = require('../src/services/taskFlow');

const item = (text, resolved = false) => ({ item: text, resolved });
const many = resolved => Array.from({ length: 25 }, (_, i) => item(`Decision ${i + 1}`, resolved));
const ask = (question = 'Who is it for?', checklist = [item('Who is it for?'), item('When is it needed?')]) => use('ask_question', { question, checklist });
const approve = (fields = {}) => use('approve_task', { comment: 'THE PLAN', checklist: [item('Who is it for?', true)], acceptance_criteria: 'PLANNED CRITERIA', ...fields });
const split = (...titles) => use('suggest_split', { message: 'Split it?', parts: titles.map(title => ({ title })) });
const abandon = use('suggest_abandon', { message: 'It does not belong here.', reason: 'Wrong board' });

let app;
let server;
let url;
let number = 0;
const taskOf = id => app.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
const metaOf = id => JSON.parse(taskOf(id).metadata);
const checklistOf = id => JSON.parse(taskOf(id).pm_checklist);
const planner = () => app.db.prepare("SELECT id FROM agents WHERE project_id = 'prj_a1b2c3d4' AND role_ids LIKE '%perm_planning%'").get().id;
const isRunning = id => require('../src/services/agentRunner').isRunning(id);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function call(method, route, body, as = 'human') {
  const res = await fetch(url + route, { method, headers: { 'content-type': 'application/json', ...(as === 'human' ? personHeaders : { 'x-agent-id': as }) }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function plan(steps, fields = {}) {
  const id = `task_plan_${++number}`;
  const run = await app.run(id, 'perm_planning', steps, { fields: { metadata: '{}', ...fields } });
  return { ...run, id };
}
async function turn(run, count) {
  for (let i = 0; i < 100 && (run.calls.length < count || isRunning(run.id)); i++) await wait(50);
  await wait(200);
  assert.strictEqual(run.calls.length, count);
  return run.calls.at(-1).messages[0].content;
}

before(async () => {
  app = await start();
  newProject();
  const api = express();
  api.use(express.json());
  api.use(require('../src/middleware/auth').attachUser);
  api.use('/tasks', require('../src/routes/tasks'));
  server = api.listen(0);
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections?.(); server.close(); app.stop(); });

test('a task is planned from assignment to sign-off, and then the person can move it', async () => {
  const run = await plan([[ask()], [approve()]]);
  assert.strictEqual(run.task.pm_pending_question, 'Who is it for?');
  assert.strictEqual((await call('POST', `/tasks/${run.id}/answer`, { answer: 'The customers' })).status, 200);
  const message = await turn(run, 2);
  assert.match(message, /I asked: Who is it for\?\n\nHuman answered: The customers/);
  const planned = taskOf(run.id);
  assert.deepStrictEqual([planned.column_id, planned.pm_approval_status, planned.acceptance_criteria], ['col_backlog', 'approved', 'PLANNED CRITERIA']);
  assert.strictEqual((await call('POST', `/tasks/${run.id}/approve`)).body.is_locked, false);
  assert.strictEqual(taskOf(run.id).column_id, 'col_backlog');
  assert.strictEqual((await call('POST', `/tasks/${run.id}/move`, { column_id: 'col_inprogress' })).status, 200);
  assert.strictEqual(run.calls.length, 2);
});

test('creating a task with the Planner starts it, but not without a description', async () => {
  const run = await plan([[ask()]]);
  const base = { title: 'New', project_id: 'prj_a1b2c3d4', assigned_agent_id: planner() };
  const created = (await call('POST', '/tasks', { ...base, description: 'Something' })).body;
  await turn({ ...run, id: created.id }, 2);
  assert.strictEqual(taskOf(created.id).pm_approval_status, 'questioning');
  const empty = (await call('POST', '/tasks', base)).body;
  await turn({ ...run, id: empty.id }, 2);
  assert.deepStrictEqual([empty.is_locked, empty.pm_approval_status], [false, null]);
});

test('a task without a description is not locked, and starts when it gets one', async () => {
  const run = await plan([[ask()]]);
  const base = { title: 'New', project_id: 'prj_a1b2c3d4' };
  const created = (await call('POST', '/tasks', { ...base, assigned_agent_id: planner() })).body;
  const assigned = (await call('POST', '/tasks', base)).body;
  assert.strictEqual((await call('PATCH', `/tasks/${assigned.id}`, { assigned_agent_id: planner() })).body.is_locked, false);
  await turn({ ...run, id: assigned.id }, 1);
  let count = 1;
  for (const { id } of [created, assigned]) {
    assert.strictEqual((await call('PATCH', `/tasks/${id}`, { description: 'What it is about' })).body.is_locked, true);
    await turn({ ...run, id }, ++count);
    assert.strictEqual(taskOf(id).pm_pending_question, 'Who is it for?');
    await call('PATCH', `/tasks/${id}`, { description: 'Something else' });
    await turn({ ...run, id }, count);
  }
  const nobody = (await call('POST', '/tasks', base)).body;
  await call('PATCH', `/tasks/${nobody.id}`, { description: 'Nobody plans it' });
  await turn({ ...run, id: nobody.id }, count);
});

test('planning that a server restart cut off goes to a person, and can be started again', async () => {
  const run = await plan([[ask()], [approve()]]);
  const waiting = await plan([[ask()]]);
  app.db.prepare('UPDATE tasks SET pm_pending_question = NULL WHERE id = ?').run(run.id);
  app.db.prepare("INSERT INTO tasks (id, title, column_id, project_id, assigned_agent_id, pm_approval_status) VALUES ('task_no_text', 'New', 'col_backlog', 'prj_a1b2c3d4', ?, 'pending')").run(planner());
  const moved = await plan([[ask()]]);
  await call('POST', `/tasks/${moved.id}/move`, { column_id: 'col_inprogress' });
  app.db.prepare('UPDATE tasks SET pm_pending_question = NULL WHERE id = ?').run(moved.id);
  resetInterruptedPlanning(app.db);
  assert.strictEqual(taskOf(moved.id).column_id, 'col_inprogress');
  const task = taskOf(run.id);
  assert.deepStrictEqual([task.column_id, task.assigned_agent_id, task.pm_approval_status], ['col_humanaction', null, null]);
  assert.match(task.human_action_reason, /server restarted/);
  assert.strictEqual(taskOf(waiting.id).pm_pending_question, 'Who is it for?');
  assert.deepStrictEqual([taskOf('task_no_text').column_id, taskOf('task_no_text').pm_approval_status], ['col_backlog', null]);
  await call('POST', `/tasks/${run.id}/move`, { column_id: 'col_backlog' });
  const again = await app.run(run.id, 'perm_planning', [[approve()]], { fields: { pm_approval_status: 'pending' } });
  assert.match(again.message, /I asked: Who is it for\?/);
});

test('a turn has one outcome, and a question goes before an approval', async () => {
  const { task, logs } = await plan([[approve(), ask(), abandon]]);
  assert.deepStrictEqual([task.pm_approval_status, task.pm_pending_question, task.acceptance_criteria], ['questioning', 'Who is it for?', null]);
  assert.strictEqual(JSON.parse(task.metadata).abandon_proposal, undefined);
  assert.strictEqual(logs.filter(l => ['pm_question', 'pm_reviewed'].includes(l.action)).length, 1);
});

test('the checklist never has more than 20 items', async () => {
  assert.strictEqual(checklistOf((await plan([[ask('All?', many(false))]])).id).length, 20);
  assert.strictEqual(checklistOf((await plan([[approve({ checklist: many(true) })]])).id).length, 20);
});

test('criteria written by a person are kept', async () => {
  const { task } = await plan([[approve()]], { acceptance_criteria: 'MY CRITERIA' });
  assert.strictEqual(task.acceptance_criteria, 'MY CRITERIA');
});

test('a plan that is not approved is planned again with the reason', async () => {
  const run = await plan([[approve()], [approve({ comment: 'THE NEW PLAN', acceptance_criteria: 'NEW CRITERIA' })]]);
  assert.strictEqual((await call('POST', `/tasks/${run.id}/reject`, { comment: 'Also in Swedish' })).body.is_locked, true);
  const message = await turn(run, 2);
  assert.match(message, /I sent this plan for sign-off: THE PLAN\n\nHuman did not approve the plan: Also in Swedish/);
  assert.strictEqual(message.split('Also in Swedish').length, 2);
  assert.match(message, /Acceptance Criteria: \(none\)/);
  assert.match(message, /requirements in the plan that was not approved:\nPLANNED CRITERIA/);
  assert.doesNotMatch(message, /## Final review/);
  assert.strictEqual(metaOf(run.id).rejected_criteria, undefined);
  const task = taskOf(run.id);
  assert.deepStrictEqual([task.pm_approval_status, task.human_approval_status, task.pm_review_comment, task.acceptance_criteria], ['approved', null, 'THE NEW PLAN', 'NEW CRITERIA']);
  await call('POST', `/tasks/${run.id}/approve`);
  assert.strictEqual((await call('POST', `/tasks/${run.id}/reject`, { comment: 'Too late' })).status, 400);
});

test('ticking the last item starts the Planner once, not every tick', async () => {
  const run = await plan([[ask()], [approve()]]);
  await call('POST', `/tasks/${run.id}/toggle_checklist_item`, { index: 0 });
  await wait(300);
  assert.strictEqual(run.calls.length, 1);
  assert.strictEqual(taskOf(run.id).pm_pending_question, 'Who is it for?');
  await call('POST', `/tasks/${run.id}/toggle_checklist_item`, { index: 1 });
  assert.match(await turn(run, 2), /manually checked by human[\s\S]*## Final review/);
  assert.strictEqual(taskOf(run.id).pm_approval_status, 'approved');
});

test('a split that is accepted creates the other parts, and planning goes on', async () => {
  const run = await plan([[split('First', 'Second', 'Third')], [ask()]]);
  assert.strictEqual(metaOf(run.id).split_proposal.parts.length, 3);
  const { body } = await call('POST', `/tasks/${run.id}/split`, { accept: true });
  assert.deepStrictEqual([body.task.title, ...body.created.map(t => `${t.title} ${t.column_id}`)], ['First', 'Second col_backlog', 'Third col_backlog']);
  assert.match(await turn(run, 2), /Title: First/);
  assert.strictEqual(metaOf(run.id).split_proposal, undefined);
});

test('a split or an abandon that is declined goes on as one task', async () => {
  for (const [step, route] of [[split('First', 'Second'), 'split'], [abandon, 'abandon']]) {
    const run = await plan([[step], [ask()]]);
    await call('POST', `/tasks/${run.id}/${route}`, { accept: false });
    await turn(run, 2);
    assert.deepStrictEqual([taskOf(run.id).title, taskOf(run.id).archived_at, metaOf(run.id)[`${route}_proposal`]], ['Title', null, undefined]);
  }
});

test('a split into one part is asked as a normal question', async () => {
  const { task } = await plan([[split('Only')]]);
  assert.deepStrictEqual([task.pm_pending_question, JSON.parse(task.metadata).split_proposal], ['Split it?', undefined]);
});

test('abandoning archives the task with the reason', async () => {
  const run = await plan([[abandon]]);
  await call('POST', `/tasks/${run.id}/abandon`, { accept: true });
  assert.ok(taskOf(run.id).archived_at);
  assert.match(app.db.prepare("SELECT message FROM task_logs WHERE task_id = ? AND action = 'archived'").get(run.id).message, /Wrong board/);
  assert.strictEqual(run.calls.length, 1);
});

test('a reply in plain text counts as a question', async () => {
  const { task, calls } = await plan([[{ type: 'text', text: 'What is the goal?' }]]);
  assert.deepStrictEqual([task.pm_pending_question, calls.length], ['What is the goal?', 1]);
});

const EMPTY = {
  'an empty question': [ask('')],
  'nothing at all': [],
  'only an action': [use('invoke_action', { action: 'notify_all', params: {} })],
  'an answer that is cut off': { stop_reason: 'max_tokens', content: [approve()] },
};
for (const [name, step] of Object.entries(EMPTY)) {
  test(`${name} is tried once more and then goes to a person`, async () => {
    const { task, calls } = await plan([step]);
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual([task.column_id, task.assigned_agent_id, task.pm_approval_status], ['col_humanaction', null, null]);
    assert.match(task.human_action_reason, /no usable answer/);
    const again = await plan([step, [ask()]]);
    assert.strictEqual(again.task.pm_pending_question, 'Who is it for?');
  });
}

test('an error after the outcome only adds a note', async () => {
  const { task, logs } = await plan([[ask()], { status: 400, message: 'too late' }], { description: 'Run _notify_all_ when you ask.' });
  assert.deepStrictEqual([task.column_id, task.pm_approval_status], ['col_backlog', 'questioning']);
  assert.ok(!logs.some(l => l.action === 'human_action_requested'));
});

test('only a person can change or move a task while it is planned', async () => {
  const run = await plan([[ask()]]);
  app.db.prepare("UPDATE agents SET permissions = ? WHERE id = ?").run(JSON.stringify(['task:update', 'task:move']), planner());
  assert.strictEqual((await call('PATCH', `/tasks/${run.id}`, { title: 'X' }, planner())).status, 409);
  assert.strictEqual((await call('POST', `/tasks/${run.id}/move`, { column_id: 'col_inprogress' }, planner())).status, 409);
  assert.strictEqual((await call('PATCH', `/tasks/${run.id}`, { title: 'X' })).status, 200);
});

test('nobody changes the plan while the Planner is working', async () => {
  const run = await plan([[ask()], 'hang']);
  await call('POST', `/tasks/${run.id}/answer`, { answer: 'Yes' });
  for (let i = 0; i < 50 && run.calls.length < 2; i++) await wait(50);
  assert.strictEqual((await call('POST', `/tasks/${run.id}/toggle_checklist_item`, { index: 0 })).status, 409);
  assert.strictEqual((await call('POST', `/tasks/${run.id}/bypass_pm`)).status, 409);
  assert.strictEqual((await call('POST', `/tasks/${run.id}/stop`)).status, 200);
  assert.strictEqual((await call('POST', `/tasks/${run.id}/bypass_pm`)).body.is_locked, false);
});

test('taking the Planner off unlocks the task, and putting it back continues', async () => {
  const run = await plan([[ask()], [approve()]]);
  const off = (await call('PATCH', `/tasks/${run.id}`, { assigned_agent_id: null })).body;
  assert.deepStrictEqual([off.is_locked, off.pm_pending_question, off.pm_checklist], [false, null, null]);
  await call('PATCH', `/tasks/${run.id}`, { assigned_agent_id: planner() });
  assert.match(await turn(run, 2), /I asked: Who is it for\?/);
  assert.strictEqual(taskOf(run.id).pm_approval_status, 'approved');
});

test('a bypass also clears a split or an abandon that waits for an answer', async () => {
  for (const [step, route] of [[split('First', 'Second'), 'split'], [abandon, 'abandon']]) {
    const run = await plan([[step]]);
    await call('POST', `/tasks/${run.id}/bypass_pm`);
    assert.strictEqual(metaOf(run.id)[`${route}_proposal`], undefined);
    assert.strictEqual((await call('POST', `/tasks/${run.id}/${route}`, { accept: true })).status, 400);
  }
});

test('the old ways to act as the Planner are gone', async () => {
  const { id } = await plan([[ask()]]);
  for (const route of ['pm_question', 'pm_review', 'request_pm_review']) {
    assert.strictEqual((await call('POST', `/tasks/${id}/${route}`, { question: 'x', approved: true })).status, 404);
  }
});
