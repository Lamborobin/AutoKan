const { test, before, after } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { personHeaders, CLIENT_PATH, PROJECT_DIR, start, use, git, siblings, newProject, newRepo } = require('./helpers');

const BOARD = 'prj_a1b2c3d4';
let app;
let server;
let url;

async function call(method, path, body) {
  const res = await fetch(url + path, { method, headers: { 'content-type': 'application/json', ...personHeaders }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const agentWith = capability => app.db.prepare('SELECT * FROM agents WHERE project_id = ? AND role_ids LIKE ?').get(BOARD, `%"${capability}"%`);
async function newTask(fields = {}) {
  const { body } = await call('POST', '/tasks', { title: 'Title', project_id: BOARD, column_id: 'col_inprogress', ...fields });
  return body;
}
const notes = id => app.db.prepare("SELECT message FROM task_logs WHERE task_id = ? AND action = 'note'").all(id).map(l => l.message);

before(async () => {
  app = await start();
  app.db.prepare("INSERT INTO project_members (id, project_id, email, user_id) VALUES ('pm_test', ?, 'test@example.com', 'usr_test')").run(BOARD);
  app.db.prepare("INSERT INTO users (id, google_id, email) VALUES ('usr_other', 'other', 'other@example.com')").run();
  const api = express();
  api.use(express.json());
  api.use(require('../src/middleware/auth').attachUser);
  api.use('/tasks', require('../src/routes/tasks'));
  server = api.listen(0);
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections?.(); server.close(); app.stop(); });

test('a task can be created for a person, who is notified', async () => {
  const task = await newTask({ assigned_user_id: 'usr_test' });
  assert.strictEqual(task.assigned_user_id, 'usr_test');
  assert.deepStrictEqual(notes(task.id), ['Assigned to Test User']);
  assert.ok(app.db.prepare("SELECT 1 FROM notifications WHERE user_id = 'usr_test' AND type = 'task_assigned' AND link = ?").get(`?task=${task.id}`));
});

test('a task has one owner, a person or an agent', async () => {
  const coder = agentWith('perm_coding').id;
  const task = await newTask({ assigned_agent_id: coder });
  const person = await call('PATCH', `/tasks/${task.id}`, { assigned_user_id: 'usr_test' });
  assert.deepStrictEqual([person.body.assigned_user_id, person.body.assigned_agent_id], ['usr_test', null]);
  const agent = await call('PATCH', `/tasks/${task.id}`, { assigned_agent_id: coder });
  assert.deepStrictEqual([agent.body.assigned_user_id, agent.body.assigned_agent_id], [null, coder]);
  assert.strictEqual((await call('PATCH', `/tasks/${task.id}`, { assigned_agent_id: coder, assigned_user_id: 'usr_test' })).status, 400);
});

test('only members of the board can be assigned', async () => {
  const task = await newTask();
  assert.strictEqual((await call('PATCH', `/tasks/${task.id}`, { assigned_user_id: 'usr_other' })).status, 400);
});

test('a person keeps the task in every column', async () => {
  const task = await newTask({ assigned_user_id: 'usr_test' });
  for (const column_id of ['col_verifying', 'col_humanaction', 'col_backlog', 'col_done']) {
    const { status, body } = await call('POST', `/tasks/${task.id}/move`, { column_id });
    assert.deepStrictEqual([status, body.column_id, body.assigned_user_id], [200, column_id, 'usr_test']);
  }
});

test('an agent is unassigned when the task moves to a column it does not work in', async () => {
  const coder = agentWith('perm_coding');
  const task = await newTask({ assigned_agent_id: coder.id });
  const waiting = await call('POST', `/tasks/${task.id}/move`, { column_id: 'col_humanaction' });
  assert.strictEqual(waiting.body.assigned_agent_id, coder.id);
  const { status, body } = await call('POST', `/tasks/${task.id}/move`, { column_id: 'col_verifying' });
  assert.deepStrictEqual([status, body.column_id, body.assigned_agent_id], [200, 'col_verifying', null]);
  assert.deepStrictEqual(notes(task.id), [`${coder.name} was unassigned because it does not work in Verifying`]);
});

test('a PR that cannot be read counts as merged when a person says so', async t => {
  t.mock.method(require('../src/services/github'), 'readPr', async () => null);
  t.mock.method(require('../src/services/agentRunner'), 'triggerRunner', () => {});
  const task = await newTask({ assigned_agent_id: agentWith('perm_coding').id });
  app.db.prepare("UPDATE tasks SET column_id = 'col_humanaction', pr_url = 'https://github.com/a/b/pull/1' WHERE id = ?").run(task.id);
  const { status, body } = await call('POST', `/tasks/${task.id}/approve_pr`);
  assert.deepStrictEqual([status, body.column_id, body.assigned_agent_id], [200, 'col_verifying', agentWith('perm_code_verifier').id]);
});

test('a task cannot be moved, reassigned or started again while an agent works on it', async () => {
  newRepo({ 'a.txt': 'x' });
  const answers = [];
  const id = 'task_busy';
  const run = app.run(id, 'perm_coding', [
    [use('bash', { command: 'node -e "setTimeout(()=>{},4000)"' })],
    [use('request_human', { reason: 'Stop here' })],
  ]);
  await new Promise(resolve => setTimeout(resolve, 2500));
  answers.push(await call('POST', `/tasks/${id}/move`, { column_id: 'col_done' }));
  answers.push(await call('PATCH', `/tasks/${id}`, { assigned_user_id: 'usr_test' }));
  answers.push(await call('POST', `/tasks/${id}/start`, {}));
  assert.deepStrictEqual(answers.map(a => a.status), [409, 409, 409]);
  assert.match(answers[0].body.error, /is working on this task/);
  const { task } = await run;
  assert.strictEqual(task.column_id, 'col_humanaction');
  assert.strictEqual((await call('POST', `/tasks/${id}/move`, { column_id: 'col_done' })).status, 200);
});

const isRunning = id => require('../src/services/agentRunner').isRunning(id);
async function until(check) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(check());
}

const COLUMN_OF = { perm_planning: 'col_backlog', perm_coding: 'col_inprogress', perm_producing: 'col_inprogress' };
for (const capability of ['perm_planning', 'perm_coding', 'perm_code_verifier', 'perm_test_regression', 'perm_producing', 'perm_verifying']) {
  test(`${capability}: a person can stop it while it waits for the AI`, async () => {
    newRepo({ 'a.txt': 'x', 'docs/a.md': 'x' });
    const id = `task_stop_${capability}`;
    const run = app.run(id, capability, ['hang'], { outcomes: 0 });
    await until(() => isRunning(id) && app.requests() === 1);
    const startedAt = Date.now();
    const { status, body } = await call('POST', `/tasks/${id}/stop`);
    assert.ok(Date.now() - startedAt < 5000);
    assert.deepStrictEqual([status, body.is_running, body.column_id, body.requires_human_action], [200, false, COLUMN_OF[capability] || 'col_verifying', 0]);
    assert.strictEqual(!!body.assigned_agent_id, capability !== 'perm_planning');
    assert.strictEqual(body.is_locked, false);
    await run;
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.strictEqual(app.requests(), 1);
    assert.deepStrictEqual(app.db.prepare("SELECT message FROM task_logs WHERE task_id = ? AND action = 'run_stopped'").all(id).map(l => l.message), ['Stopped by Lead User']);
    assert.strictEqual((await call('POST', `/tasks/${id}/stop`)).status, 409);
  });
}

for (const [name, capability, tool] of [
  ['command', 'perm_coding', command => use('bash', { command })],
  ['build', 'perm_coding', command => use('task_complete', { summary: 'Done', build_command: command })],
  ['test run', 'perm_code_verifier', command => use('run_tests', { label: 'Tests', command })],
]) {
  test(`stopping ends a ${name} that is running`, async () => {
    const marker = path.join(PROJECT_DIR, '..', `_autokan_marker_${process.pid}`).replace(/\\/g, '/');
    newRepo({ 'slow.js': `const fs = require('fs'); fs.writeFileSync('${marker}', '0'); setInterval(() => fs.appendFileSync('${marker}', '.'), 100);` });
    const id = `task_stop_${name.replace(' ', '_')}`;
    const run = app.run(id, capability, [[tool('node slow.js')]], { outcomes: 0 });
    try {
      await until(() => fs.existsSync(marker));
      const { status, body } = await call('POST', `/tasks/${id}/stop`);
      assert.deepStrictEqual([status, body.is_running], [200, false]);
      const size = fs.statSync(marker).size;
      await new Promise(resolve => setTimeout(resolve, 800));
      assert.strictEqual(fs.statSync(marker).size, size);
      await run;
      assert.ok(!siblings().some(folder => folder.endsWith('-test')));
    } finally {
      fs.rmSync(marker, { force: true });
    }
  });
}

test('a stopped task can be started again, and the Coder continues from its work', async () => {
  newRepo({ 'a.txt': 'x' });
  const id = 'task_continue';
  const run = app.run(id, 'perm_coding', [[use('write_file', { path: 'half.txt', content: 'half' })], 'hang'], { outcomes: 0, fields: { metadata: '{}' } });
  await until(() => app.requests() === 2);
  await call('POST', `/tasks/${id}/stop`);
  await run;
  const { calls, message } = await app.run(id, 'perm_coding', [[use('request_human', { reason: 'Stop here' })]]);
  assert.strictEqual(calls.length, 1);
  assert.match(message, /An earlier run on this task was interrupted/);
  const folder = siblings().find(name => fs.existsSync(path.join(PROJECT_DIR, '..', name, 'half.txt')));
  assert.ok(folder);
});

test('only a person can stop an agent', async () => {
  const pm = agentWith('perm_planning').id;
  const res = await fetch(`${url}/tasks/task_busy/stop`, { method: 'POST', headers: { 'x-agent-id': pm } });
  assert.strictEqual(res.status, 403);
});

const move = async (id, column_id) => (await call('POST', `/tasks/${id}/move`, { column_id })).body;
const owner = task => [task.column_id, task.assigned_agent_id, task.assigned_user_id];

test('a task that goes back is given to the agent who did the work, with the same permissions', async () => {
  const coder = agentWith('perm_coding').id;
  const tester = agentWith('perm_code_verifier').id;
  const task = await newTask({ assigned_agent_id: coder, allowed_effects: ['git_push'] });
  await move(task.id, 'col_verifying');
  await call('PATCH', `/tasks/${task.id}`, { assigned_agent_id: tester });
  const back = await move(task.id, 'col_inprogress');
  assert.deepStrictEqual([...owner(back), back.allowed_effects], ['col_inprogress', coder, null, ['git_push']]);
  assert.deepStrictEqual(owner(await move(task.id, 'col_verifying')), ['col_verifying', tester, null]);
  await move(task.id, 'col_humanaction');
  assert.deepStrictEqual(owner(await move(task.id, 'col_inprogress')), ['col_inprogress', coder, null]);
});

test('a task that goes back is given to the person who did the work, who is notified', async () => {
  const task = await newTask({ assigned_user_id: 'usr_test' });
  await move(task.id, 'col_verifying');
  await call('PATCH', `/tasks/${task.id}`, { assigned_agent_id: agentWith('perm_code_verifier').id });
  app.db.prepare("DELETE FROM notifications").run();
  assert.deepStrictEqual(owner(await move(task.id, 'col_inprogress')), ['col_inprogress', null, 'usr_test']);
  assert.strictEqual(app.db.prepare("SELECT title FROM notifications WHERE user_id = 'usr_test'").get().title, 'Task sent back to you');
});

test('a task is not given back to someone who can no longer do it', async () => {
  const coder = agentWith('perm_coding').id;
  const task = await newTask({ assigned_agent_id: coder });
  await move(task.id, 'col_verifying');
  app.db.prepare('UPDATE agents SET active = 0 WHERE id = ?').run(coder);
  try {
    assert.deepStrictEqual(owner(await move(task.id, 'col_inprogress')), ['col_inprogress', null, null]);
  } finally {
    app.db.prepare('UPDATE agents SET active = 1 WHERE id = ?').run(coder);
  }
});

const rejected = [use('task_complete', { matched_path: `${CLIENT_PATH}/docs/a.md`, passed: false, summary: 'A section is missing.', checks: [{ item: 'Approval', passed: false }] })];

test('a rejected document goes back to the person who wrote it, and no agent starts', async () => {
  newRepo({ 'docs/a.md': 'x' });
  const id = 'task_person_doc';
  app.db.prepare("INSERT INTO project_members (id, project_id, email, user_id) VALUES ('pm_health', 'prj_health01', 'test@example.com', 'usr_test')").run();
  app.db.prepare("INSERT INTO tasks (id, title, description, column_id, project_id, assigned_user_id, metadata) VALUES (?, 'Title', 'TEXT', 'col_inprogress', 'prj_health01', 'usr_test', '{}')").run(id);
  await move(id, 'col_verifying');
  app.db.prepare('UPDATE tasks SET assigned_user_id = NULL WHERE id = ?').run(id);
  const { task, calls } = await app.run(id, 'perm_verifying', [rejected], { fields: { metadata: '{}' } });
  assert.deepStrictEqual(owner(task), ['col_inprogress', null, 'usr_test']);
  assert.strictEqual(calls.length, 1);
  assert.match(app.db.prepare("SELECT body FROM notifications WHERE link = ? ORDER BY rowid DESC").get(`?task=${id}`).body, /A section is missing/);
});

test('a rejected document goes back to the agent who wrote it, not another with the same role', async () => {
  newRepo({ 'docs/a.md': 'x' });
  const id = 'task_second_writer';
  const writer = app.db.prepare("SELECT * FROM agents WHERE project_id = 'prj_health01' AND role_ids LIKE '%perm_producing%'").get();
  const { id: _, ...fields } = writer;
  const second = { ...fields, id: 'agent_second_writer', name: 'Second Writer' };
  app.db.prepare(`INSERT INTO agents (${Object.keys(second)}) VALUES (${Object.keys(second).map(() => '?')})`).run(...Object.values(second));
  app.db.prepare("INSERT INTO tasks (id, title, description, column_id, project_id, assigned_agent_id, metadata) VALUES (?, 'Title', 'TEXT', 'col_inprogress', 'prj_health01', 'agent_second_writer', '{}')").run(id);
  await move(id, 'col_verifying');
  const { task } = await app.run(id, 'perm_verifying', [rejected, [use('request_human', { reason: 'Stop here' })]], { outcomes: 2 });
  assert.strictEqual(task.assigned_agent_id, 'agent_second_writer');
});

test('Start says what the folder can do with code, and saves the choice', async () => {
  const coder = agentWith('perm_coding').id;
  const optionsFor = async agent => (await call('GET', `/tasks/${(await newTask({ assigned_agent_id: agent })).id}/start-options`)).body;
  newProject();
  assert.strictEqual((await optionsFor(coder)).git, 'none');
  newRepo({ 'a.txt': 'x' });
  assert.strictEqual((await optionsFor(coder)).git, 'local');
  git('remote add origin https://example.com/x.git');
  const options = await optionsFor(coder);
  assert.deepStrictEqual([options.git, options.selected.includes('git_push_shared'), options.selected.includes('pr_merge')], ['remote', false, false]);
  assert.strictEqual((await optionsFor(agentWith('perm_code_verifier').id)).git, null);

  const id = 'task_choice';
  await app.run(id, 'perm_coding', ['hang'], { outcomes: 0 }).catch(() => {});
  await call('POST', `/tasks/${id}/stop`);
  await call('POST', `/tasks/${id}/start`, { allowed_effects: ['git_push', 'pr_create', 'pr_merge'], auto_complete: true });
  const saved = app.db.prepare('SELECT auto_complete, allowed_effects FROM tasks WHERE id = ?').get(id);
  assert.deepStrictEqual([saved.auto_complete, saved.allowed_effects], [1, '["git_push","pr_create","pr_merge"]']);
  await until(() => isRunning(id));
  await call('POST', `/tasks/${id}/stop`);
});
