const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const fs = require('fs');
const http = require('http');
const path = require('path');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'test';
const { start, use } = require('./helpers');
const appBrowser = require('../src/services/appBrowser');
const realOpenApp = appBrowser.openApp;
const { readEnvironment, saveEnvironment, removeEnvironment } = require('../src/services/testEnvironment');
const { screenshotFile } = require('../src/services/appTester');
const taskFlow = require('../src/services/taskFlow');

const BOARD = 'prj_a1b2c3d4';
const ADDRESS = 'http://localhost:5174/';
const QA = 'agent_qa_test';
const LIVE = { metadata: '{}' };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const look = [use('look_at_page')];
const done = (...statuses) => [use('task_complete', {
  summary: 'SUMMARY',
  requirements: statuses.map((status, i) => ({
    requirement: `REQ ${i + 1}`,
    status,
    ...(status === 'does_not_work' && { steps: 'Open the cart', note: 'The button is missing' }),
    ...(status === 'not_checked' && { note: 'The page did not load' }),
  })),
})];

let app;
let server;
let url;
let browser;
const taskOf = id => app.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
const metaOf = id => JSON.parse(taskOf(id).metadata);
const agentWith = capability => app.db.prepare('SELECT * FROM agents WHERE project_id = ? AND role_ids LIKE ?').get(BOARD, `%"${capability}"%`);
const setEnvironment = (login = 'none') => saveEnvironment(BOARD, { url: ADDRESS, login, confirmed: true }, null, app.db);
async function call(method, route, body) {
  const res = await fetch(url + route, { method, headers: { 'content-type': 'application/json', 'x-agent-id': 'human' }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

function fakeBrowser({ fail = false } = {}) {
  const state = { opened: [], actions: [], closed: 0, headless: null, loginStarted: false };
  appBrowser.openApp = async ({ url: address, headless }) => {
    state.opened.push(address);
    state.headless = headless;
    if (fail) throw new Error(`${address} does not answer (connection refused). Check that the app is running there.`);
    const where = { address, title: 'Shop' };
    const act = (...action) => { state.actions.push(action); return where; };
    return {
      look: async () => ({ ...where, screen: { width: 1280, height: 800 }, text: 'PAGE TEXT', controls: [{ control: 1, kind: 'button', label: 'Buy' }], screenshot: 'SCREENSHOT' }),
      openPage: async address => act('open', address),
      click: async number => act('click', number),
      type: async (number, text) => act('type', number, text),
      choose: async (number, option) => act('choose', number, option),
      pressKey: async key => act('key', key),
      scroll: async direction => act('scroll', direction),
      setScreen: async (width, height) => ({ ...act('screen', width, height), screen: { width, height } }),
      startLogin: () => { state.loginStarted = true; },
      endLogin: async () => true,
      saveScreenshot: async file => fs.writeFileSync(file, 'PNG'),
      close: async () => { state.closed++; },
    };
  };
  return state;
}

function qaTask(id, metadata = {}) {
  app.db.prepare("INSERT INTO tasks (id, title, description, acceptance_criteria, column_id, project_id, metadata) VALUES (?, 'Title', 'TASK TEXT', 'CRITERIA', 'col_verifying', ?, ?)")
    .run(id, BOARD, JSON.stringify(metadata));
  app.db.prepare("INSERT INTO task_workers (task_id, column_id, user_id) VALUES (?, 'col_inprogress', 'usr_test')").run(id);
}

before(async () => {
  app = await start();
  const verifier = agentWith('perm_code_verifier');
  app.db.prepare("INSERT INTO agents (id, name, role, model, permissions, role_ids, personality_file, project_id) VALUES (?, 'QA Tester', 'tester', 'claude-opus-5-5', ?, ?, 'instructions/qa-tester.md', ?)")
    .run(QA, verifier.permissions, JSON.stringify(['perm_qa_tester', 'role_access_verifying']), BOARD);
  app.db.prepare("INSERT INTO project_members (id, project_id, email, user_id) VALUES ('pm_test', ?, 'test@example.com', 'usr_test')").run(BOARD);
  const api = express();
  api.use(express.json());
  api.use('/tasks', require('../src/routes/tasks'));
  api.use('/projects', require('../src/routes/projects'));
  server = api.listen(0);
  url = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => {
  setEnvironment();
  browser = fakeBrowser();
  app.db.prepare('UPDATE projects SET flow_settings = ? WHERE id = ?').run('{}', BOARD);
  app.db.prepare('UPDATE agents SET active = 1 WHERE id = ?').run(QA);
});
after(() => { server.closeAllConnections?.(); server.close(); app.stop(); });

test('the QA Tester uses the app, never the code, and approves what works', async () => {
  qaTask('qa_pass');
  const run = await app.run('qa_pass', 'perm_qa_tester', [look, done('works', 'works')], { fields: LIVE });
  assert.strictEqual(run.task.column_id, 'col_done', run.task.human_action_reason);
  assert.deepStrictEqual(run.tools, ['look_at_page', 'open_page', 'click', 'type_text', 'choose_option', 'press_key', 'scroll', 'set_screen_size', 'task_complete', 'request_human']);
  assert.ok(!run.system.includes('[BOARD/PROJECT]'), 'the technical project file is not shown to the QA Tester');
  assert.match(run.message, /The app runs at http:\/\/localhost:5174\//);
  assert.match(run.message, /CRITERIA/);
  const lastResult = run.calls[1].messages.at(-1).content[0].content;
  assert.strictEqual(lastResult[0].type, 'image');
  assert.deepStrictEqual([browser.opened, browser.headless, browser.closed], [[ADDRESS], true, 1]);
  const meta = metaOf('qa_pass');
  assert.deepStrictEqual(meta.verify_checks.map(c => c.status), ['works', 'works']);
  assert.strictEqual(meta.tested_in, ADDRESS);
  assert.ok(meta.verify_screenshot && fs.existsSync(screenshotFile('qa_pass')));
  fs.rmSync(screenshotFile('qa_pass'), { force: true });
});

test('what does not work goes back to the one who wrote it, with the steps to see it', async () => {
  qaTask('qa_broken');
  const run = await app.run('qa_broken', 'perm_qa_tester', [look, done('works', 'does_not_work')], { fields: LIVE });
  assert.strictEqual(run.task.column_id, 'col_inprogress', run.task.human_action_reason);
  assert.strictEqual(run.task.assigned_user_id, 'usr_test');
  const feedback = metaOf('qa_broken').verify_feedback;
  assert.deepStrictEqual(feedback.failed, ['REQ 2. The button is missing. To see it: Open the cart']);
  assert.match(feedback.summary, /^Tested in http:\/\/localhost:5174\/\. 1 of 2 requirements work in the app, 1 does not work\./);
  assert.deepStrictEqual(metaOf('qa_broken').attempts, { [QA]: 1 });
});

test('the third time it does not work, it goes to Human Action', async () => {
  qaTask('qa_third');
  const run = await app.run('qa_third', 'perm_qa_tester', [look, done('does_not_work')], { fields: { metadata: JSON.stringify({ attempts: { [QA]: 2 } }) } });
  assert.strictEqual(run.task.column_id, 'col_humanaction');
  assert.match(run.task.human_action_reason, /^Not approved after 3 attempts\./);
});

test("the Code Verifier's attempts do not count against the QA Tester", async () => {
  const verifier = agentWith('perm_code_verifier');
  qaTask('qa_own_count');
  const run = await app.run('qa_own_count', 'perm_qa_tester', [look, done('does_not_work')], { fields: { metadata: JSON.stringify({ attempts: { [verifier.id]: 2 } }) } });
  assert.strictEqual(run.task.column_id, 'col_inprogress', run.task.human_action_reason);
  assert.deepStrictEqual(metaOf('qa_own_count').attempts, { [verifier.id]: 2, [QA]: 1 });
});

test('a requirement that could not be checked goes to Human Action, never as working', async () => {
  qaTask('qa_unchecked');
  const run = await app.run('qa_unchecked', 'perm_qa_tester', [look, done('works', 'not_checked')], { fields: LIVE });
  assert.strictEqual(run.task.column_id, 'col_humanaction');
  assert.strictEqual(run.task.human_action_reason, '1 of 2 requirements work in the app, 1 could not be checked. Not checked: REQ 2 (The page did not load).');
});

test('a task with nothing to check in the app goes to Human Action', async () => {
  qaTask('qa_nothing');
  const run = await app.run('qa_nothing', 'perm_qa_tester', [look, done('not_applicable')], { fields: LIVE });
  assert.strictEqual(run.task.column_id, 'col_humanaction');
  assert.match(run.task.human_action_reason, /^None of the requirements can be checked by using the app: REQ 1\.$/);
});

test('what cannot be seen in the app does not stop the task', async () => {
  qaTask('qa_partly');
  const run = await app.run('qa_partly', 'perm_qa_tester', [look, done('works', 'not_applicable')], { fields: LIVE });
  assert.strictEqual(run.task.column_id, 'col_done', run.task.human_action_reason);
});

test('without a test environment nothing is opened and no AI is called', async () => {
  removeEnvironment(BOARD, null, app.db);
  qaTask('qa_no_environment');
  const run = await app.run('qa_no_environment', 'perm_qa_tester', [look], { fields: LIVE });
  assert.strictEqual(run.calls.length, 0);
  assert.deepStrictEqual(browser.opened, []);
  assert.match(run.task.human_action_reason, /no test environment/);
});

test('an environment that does not answer goes to Human Action without an AI call', async () => {
  browser = fakeBrowser({ fail: true });
  qaTask('qa_down');
  const run = await app.run('qa_down', 'perm_qa_tester', [look], { fields: LIVE });
  assert.strictEqual(run.calls.length, 0);
  assert.match(run.task.human_action_reason, /^The test environment could not be opened: http:\/\/localhost:5174\/ does not answer/);
});

test('the tools act on the page the agent asked for', async () => {
  qaTask('qa_tools');
  await app.run('qa_tools', 'perm_qa_tester', [
    [use('open_page', { address: '/cart' }), use('click', { control: 1 }), use('type_text', { control: 2, text: 'hello' }), use('set_screen_size', { width: 375, height: 700 })],
    done('works'),
  ], { fields: LIVE });
  assert.deepStrictEqual(browser.actions, [['open', '/cart'], ['click', 1], ['type', 2, 'hello'], ['screen', 375, 700]]);
});

test('the conversation is only added to, so earlier screenshots stay', async () => {
  qaTask('qa_screens');
  const run = await app.run('qa_screens', 'perm_qa_tester', [look, look, look, done('works')], { fields: LIVE });
  const images = run.calls[3].messages.flatMap(m => (Array.isArray(m.content) ? m.content : []))
    .flatMap(block => (Array.isArray(block.content) ? block.content : []))
    .filter(part => part.type === 'image');
  assert.strictEqual(images.length, 3);
  assert.strictEqual(run.task.column_id, 'col_done');
});

test('a person logs in before the agent starts, and the AI sees nothing until then', async () => {
  setEnvironment('person');
  qaTask('qa_login');
  const running = app.run('qa_login', 'perm_qa_tester', [look, done('works')], { fields: LIVE });
  for (let i = 0; i < 100 && !metaOf('qa_login').waiting_for_login; i++) await wait(50);
  assert.strictEqual(taskOf('qa_login').column_id, 'col_humanaction');
  assert.match(taskOf('qa_login').human_action_reason, /^Waiting for you to log in\./);
  assert.strictEqual(app.requests(), 0);
  assert.deepStrictEqual([browser.headless, browser.loginStarted], [false, true]);
  assert.strictEqual((await call('POST', '/tasks/qa_login/logged_in')).status, 200);
  const run = await running;
  assert.strictEqual(run.task.column_id, 'col_done', run.task.human_action_reason);
  assert.strictEqual(metaOf('qa_login').waiting_for_login, undefined);
  assert.strictEqual((await call('POST', '/tasks/qa_login/logged_in')).status, 409);
  fs.rmSync(screenshotFile('qa_login'), { force: true });
});

test('code the Code Verifier approves waits in Verifying for the QA Tester, with its count kept', async () => {
  const verifier = agentWith('perm_code_verifier');
  qaTask('qa_handover', { attempts: { [verifier.id]: 1 } });
  app.db.prepare('UPDATE tasks SET assigned_agent_id = ? WHERE id = ?').run(verifier.id, 'qa_handover');
  const before = app.requests();
  taskFlow.approveWork(app.db, taskOf('qa_handover'), verifier, 'code', { action: 'tests_passed', message: 'Checked.' });
  await wait(300);
  const task = taskOf('qa_handover');
  assert.deepStrictEqual([task.column_id, task.assigned_agent_id, task.requires_human_action], ['col_verifying', QA, 0]);
  assert.strictEqual(app.requests(), before);
  assert.deepStrictEqual(metaOf('qa_handover').attempts, { [verifier.id]: 1 });
  const notes = app.db.prepare("SELECT message FROM task_logs WHERE task_id = 'qa_handover' AND action = 'note'").all();
  assert.ok(notes.some(n => /^Waiting for QA Tester\. Press Start when the right version is in the test environment\.$/.test(n.message)));
});

test('without a QA Tester on the board, approved code is done', async () => {
  app.db.prepare('UPDATE agents SET active = 0 WHERE id = ?').run(QA);
  const verifier = agentWith('perm_code_verifier');
  qaTask('qa_no_tester');
  taskFlow.approveWork(app.db, taskOf('qa_no_tester'), verifier, 'code', { action: 'tests_passed', message: 'Checked.' });
  assert.strictEqual(taskOf('qa_no_tester').column_id, 'col_done');
});

test('"Approve before done" applies after the QA Tester', async () => {
  app.db.prepare('UPDATE projects SET flow_settings = ? WHERE id = ?').run(JSON.stringify({ approve_before_done: ['code'] }), BOARD);
  qaTask('qa_approve');
  const run = await app.run('qa_approve', 'perm_qa_tester', [look, done('works')], { fields: LIVE });
  assert.strictEqual(run.task.column_id, 'col_humanaction');
  assert.match(run.task.human_action_reason, /QA Tester has approved the code/);
  fs.rmSync(screenshotFile('qa_approve'), { force: true });
});

test('the Start panel shows where the QA Tester tests', async () => {
  qaTask('qa_options');
  app.db.prepare('UPDATE tasks SET assigned_agent_id = ? WHERE id = ?').run(QA, 'qa_options');
  const { body } = await call('GET', '/tasks/qa_options/start-options');
  assert.deepStrictEqual([body.capability, body.runnable, body.environment.url, body.environment.login], ['perm_qa_tester', true, ADDRESS, 'none']);
});

test('a test environment must be a confirmed test address', () => {
  const save = fields => saveEnvironment(BOARD, { url: ADDRESS, login: 'none', confirmed: true, ...fields }, null, app.db);
  assert.match(save({ confirmed: false }).error, /Confirm/);
  assert.match(save({ url: 'ftp://localhost' }).error, /http/);
  assert.match(save({ url: 'localhost:5174' }).error, /http/);
  assert.match(save({ url: 'http://user:secret@localhost:5174' }).error, /login/);
  assert.match(save({ login: 'vault' }).error, /Login/);
  assert.strictEqual(save({ url: 'http://localhost:5174' }).environment.url, ADDRESS);
});

test('only a person who has logged in can change the environment or see the screenshot', async () => {
  const send = (headers, method, route, body) => fetch(url + route, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) }).then(res => res.status);
  const environment = `/projects/${BOARD}/test-environment`;
  const other = { url: 'http://localhost:9999', confirmed: true };
  fs.mkdirSync(path.dirname(screenshotFile('qa_shot')), { recursive: true });
  fs.writeFileSync(screenshotFile('qa_shot'), 'PNG');
  for (const headers of [{}, { 'x-agent-id': 'human' }, { 'x-agent-id': QA }]) {
    const refused = [await send(headers, 'PUT', environment, other), await send(headers, 'DELETE', environment), await send(headers, 'GET', '/tasks/qa_shot/screenshot')];
    assert.ok(refused.every(status => status === 401 || status === 403), `${JSON.stringify(headers)} got ${refused}`);
  }
  assert.strictEqual(readEnvironment(BOARD, app.db).url, ADDRESS);
  const person = { authorization: `Bearer ${jwt.sign({ sub: 'usr_test' }, 'test')}` };
  assert.strictEqual(await send(person, 'GET', '/tasks/qa_shot/screenshot'), 200);
  assert.strictEqual(await send(person, 'PUT', environment, other), 200);
  assert.strictEqual(readEnvironment(BOARD, app.db).updated_by, 'usr_test');
  assert.strictEqual(await send(person, 'DELETE', environment), 200);
  assert.strictEqual(readEnvironment(BOARD, app.db), null);
});

test('the real browser only opens the test environment', async t => {
  const serve = body => new Promise(resolve => {
    const site = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(body(req)); });
    site.listen(0, '127.0.0.1', () => resolve(site));
  });
  const other = await serve(() => '<title>Other</title>');
  const otherUrl = `http://127.0.0.1:${other.address().port}/`;
  const site = await serve(req => (req.url === '/cart' ? '<title>Cart</title><h1>Cart</h1><div style="height:3000px"></div><script>onscroll = () => { document.body.firstChild.textContent = `At ${Math.round(scrollY)}`; }</script>'
    : `<title>Home</title><a href="${otherUrl}">Away</a><button onclick="document.title='Pressed'">Press</button><input aria-label="Name">`));
  const siteUrl = `http://127.0.0.1:${site.address().port}/`;
  let session;
  try {
    session = await realOpenApp({ url: siteUrl });
  } catch (err) {
    other.close(); site.close();
    if (/No Edge or Chrome/.test(err.message)) return t.skip('No browser on this computer');
    throw err;
  }
  try {
    const page = await session.look();
    assert.deepStrictEqual(page.controls.map(c => c.label), ['Away', 'Press', 'Name']);
    assert.ok(page.screenshot.length > 100);
    const away = await session.click(1);
    assert.strictEqual(away.address, siteUrl);
    assert.match(away.blocked, /Only the test environment may be opened/);
    assert.match((await session.openPage(otherUrl)).error, /Only pages of the test environment/);
    assert.strictEqual((await session.openPage('/cart')).title, 'Cart');
    await session.scroll('down');
    assert.match((await session.look()).text, /At 600/);
    await session.openPage('/');
    await session.look();
    assert.strictEqual((await session.click(2)).title, 'Pressed');
    await session.type(3, 'TEXT');
    assert.strictEqual((await session.look()).controls[2].value, 'TEXT');
    assert.deepStrictEqual((await session.setScreen(375, 700)).screen, { width: 375, height: 700 });
  } finally {
    await session.close();
    other.close(); site.close();
  }
});
