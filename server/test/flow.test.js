const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { personHeaders, CLIENT_PATH, PROJECT_DIR, start, use, git, siblings, newProject, newRepo, writeFiles } = require('./helpers');
const github = require('../src/services/github');

const CODE = 'prj_a1b2c3d4';
const DOCUMENTS = 'prj_health01';
const DOCS = `${CLIENT_PATH}/docs/`;
const LIVE = { metadata: '{}' };
const live = (...allowed) => ({ metadata: '{}', allowed_effects: JSON.stringify(allowed) });
const bash = command => use('bash', { command });
const write = (name, content = 'TEXT') => use('write_file', { path: DOCS + name, content });
const finish = name => [use('task_complete', { path: DOCS + name, summary: 'Written.' })];
const verdict = (passed, extra = {}) => [use('task_complete', { matched_path: 'x', passed, summary: passed ? 'Good.' : 'A section is missing.', checks: [{ item: 'Approval section', passed }], ...extra })];
const ask = [use('request_human', { reason: 'Stop here' })];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

let app;
let server;
let url;
let prs;
const agentWith = (capability, board) => app.db.prepare('SELECT * FROM agents WHERE project_id = ? AND role_ids LIKE ?').get(board, `%"${capability}"%`);
const setFlow = (board, settings) => app.db.prepare('UPDATE projects SET flow_settings = ? WHERE id = ?').run(JSON.stringify(settings), board);
const taskOf = id => app.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
const metaOf = id => JSON.parse(taskOf(id).metadata);
const outcomeOf = run => run.logs.filter(l => ['tests_passed', 'tests_failed', 'human_action_requested'].includes(l.action)).at(-1).action;
const settled = async (id, columns) => {
  for (let i = 0; i < 200 && !columns.includes(taskOf(id).column_id); i++) await wait(100);
  await wait(300);
  return taskOf(id);
};
async function call(method, route, body) {
  const res = await fetch(url + route, { method, headers: { 'content-type': 'application/json', ...personHeaders }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

before(async () => {
  app = await start();
  const api = express();
  api.use(express.json());
  api.use(require('../src/middleware/auth').attachUser);
  api.use('/tasks', require('../src/routes/tasks'));
  server = api.listen(0);
  url = `http://127.0.0.1:${server.address().port}`;
  Object.assign(github, {
    createPr: async pr => {
      prs.created.push(pr);
      return prs.refuse ? null : { url: `https://github.com/a/b/pull/${prs.created.length}`, number: prs.created.length };
    },
    readPr: async () => prs.pr,
    readChecks: async () => prs.checks,
    mergePr: async () => {
      prs.merges++;
      if (prs.canMerge) prs.pr = { ...prs.pr, status: 'merged', commit: git('rev-parse origin/master') };
      return prs.canMerge;
    },
  });
});
beforeEach(() => {
  prs = { created: [], merges: 0, canMerge: true, pr: { status: 'open', head: 'abc', target: 'master' }, checks: { total: 1, state: 'passed', failed: [] } };
  for (const board of [CODE, DOCUMENTS]) setFlow(board, {});
  app.db.prepare('UPDATE tasks SET archived_at = CURRENT_TIMESTAMP WHERE archived_at IS NULL').run();
});
after(() => { server.closeAllConnections?.(); server.close(); app.stop(); });

test('a document goes from Start to Done by itself', async () => {
  newProject();
  const { task, calls } = await app.run('flow_doc', 'perm_producing', [[write('a.md')], finish('a.md'), verdict(true)], { outcomes: 2, fields: LIVE });
  assert.strictEqual(task.column_id, 'col_done', task.human_action_reason);
  assert.strictEqual(task.assigned_agent_id, agentWith('perm_verifying', DOCUMENTS).id);
  assert.strictEqual(calls.length, 3);
  assert.strictEqual(JSON.parse(task.metadata).usage.runs, 2);
});

test('a benchmark never starts the next agent', async () => {
  newProject();
  const { calls, task } = await app.run('flow_probe', 'perm_producing', [[write('a.md')], finish('a.md')]);
  assert.deepStrictEqual([calls.length, task.assigned_agent_id], [2, agentWith('perm_producing', DOCUMENTS).id]);
  const rejected = await app.run('flow_probe2', 'perm_verifying', [verdict(false)]);
  assert.deepStrictEqual([rejected.calls.length, rejected.task.column_id], [1, 'col_humanaction']);
});

test('a board can let a person review before and approve after', async () => {
  newProject();
  setFlow(DOCUMENTS, { review_before_verifying: ['documents'] });
  const review = await app.run('flow_review', 'perm_producing', [[write('a.md')], finish('a.md')], { fields: LIVE });
  assert.deepStrictEqual([review.task.column_id, review.calls.length], ['col_humanaction', 2]);
  assert.match(review.task.human_action_reason, /ready for you to review/);
  setFlow(DOCUMENTS, { approve_before_done: ['documents'] });
  const approve = await app.run('flow_review', 'perm_verifying', [verdict(true)]);
  assert.strictEqual(approve.task.column_id, 'col_humanaction');
  assert.match(approve.task.human_action_reason, /has approved the document/);
});

test('a document that is never right goes to a person the third time', async () => {
  newProject();
  const { task, logs, calls } = await app.run('flow_three', 'perm_producing', [
    [write('1.md')], finish('1.md'), verdict(false), [write('2.md')], finish('2.md'), verdict(false), [write('3.md')], finish('3.md'), verdict(false),
  ], { outcomes: 6, fields: LIVE });
  assert.strictEqual(task.column_id, 'col_humanaction');
  assert.match(task.human_action_reason, /after 3 attempts.*A section is missing.*Approval section/);
  assert.strictEqual(logs.filter(l => l.action === 'verification_failed').length, 3);
  assert.strictEqual(calls.length, 9);
});

test('pressing Start gives three new attempts', async () => {
  newProject({ 'docs/a.md': 'x' });
  const { id } = agentWith('perm_verifying', DOCUMENTS);
  await app.run('flow_reset', 'perm_verifying', [verdict(false)], { fields: { metadata: JSON.stringify({ attempts: { [id]: 2 } }) } });
  assert.match(taskOf('flow_reset').human_action_reason, /after 3 attempts/);
  app.db.prepare("UPDATE tasks SET column_id = 'col_verifying' WHERE id = 'flow_reset'").run();
  await call('POST', '/tasks/flow_reset/start', { assigned_agent_id: id });
  const task = await settled('flow_reset', ['col_humanaction']);
  assert.match(task.human_action_reason, /nobody who worked on the task/);
  assert.strictEqual(metaOf('flow_reset').attempts[id], 1);
});

test('without a verifier the document waits for a person', async () => {
  newProject();
  const { id } = agentWith('perm_verifying', DOCUMENTS);
  app.db.prepare('UPDATE agents SET active = 0 WHERE id = ?').run(id);
  try {
    const { task } = await app.run('flow_alone', 'perm_producing', [[write('a.md')], finish('a.md')], { fields: LIVE });
    assert.strictEqual(task.column_id, 'col_humanaction');
    assert.match(task.human_action_reason, /No agent on this board verifies the document/);
  } finally {
    app.db.prepare('UPDATE agents SET active = 1 WHERE id = ?').run(id);
  }
});

test('a document with a failed check or a missing fact is not done', async () => {
  newProject({ 'docs/a.md': 'Price: [INFORMATION NEEDED: the price]' });
  const file = { matched_path: `${DOCS}a.md` };
  const failed = await app.run('flow_failed', 'perm_verifying', [verdict(true, { ...file, checks: [{ item: 'Approval section', passed: false }] })], { fields: LIVE });
  assert.match(failed.task.human_action_reason, /some checks failed: Approval section/);
  const missing = await app.run('flow_missing', 'perm_verifying', [verdict(true, file)], { fields: LIVE });
  assert.match(missing.task.human_action_reason, /these facts are missing: the price/);
});

test('the producer only writes new documents in the linked folder', async () => {
  newProject({ 'docs/old.md': 'OLD' });
  const report = `${CLIENT_PATH}/Reports/2026/a.md`;
  const run = await app.run('flow_write', 'perm_producing', [[
    write('old.md', 'NEW'), write('a.js'), write('.hidden/a.md'),
    use('write_file', { path: `server/${DOCS}a.md`, content: 'x' }),
    use('write_file', { path: report, content: 'x' }),
    use('write_file', { path: report, content: 'y' }),
  ], [use('task_complete', { path: report, summary: 'Written.' })]]);
  assert.deepStrictEqual(run.results(1).map(r => !!r.success), [false, false, false, false, true, true]);
  assert.strictEqual(fs.readFileSync(path.join(PROJECT_DIR, 'docs/old.md'), 'utf8'), 'OLD');
});

test('a finished document must exist, and one that is too long is stopped', async () => {
  newProject({ 'docs/old.md': 'OLD' });
  const none = await app.run('flow_none', 'perm_producing', [finish('old.md')], { fields: LIVE });
  assert.match(none.task.human_action_reason, /there is no document/);
  const long = await app.run('flow_long', 'perm_producing', [{ content: [write('a.md')], stop_reason: 'max_tokens' }], { fields: LIVE });
  assert.match(long.task.human_action_reason, /too long to finish in one run/);
  assert.ok(!fs.existsSync(path.join(PROJECT_DIR, 'docs/a.md')));
});

const FILES = { 'add.js': 'module.exports = 1;', 'test.js': "if (require('./add') !== 1) process.exit(1)", 'build.js': '' };
function remoteRepo(files = FILES) {
  newRepo(files);
  git(`clone -q --bare . "${PROJECT_DIR}-remote"`);
  git(`remote add origin "${PROJECT_DIR}-remote"`);
  git('fetch -q origin');
}
const commitAndPush = (id, file = 'new.txt', branch = `feature/${id}`) => [bash(`echo new> ${file} && git add -A && git commit -q -m work && git push -q origin ${branch}`)];
const done = [use('task_complete', { summary: 'Done.', build_command: 'node build.js', test_command: 'node test.js', tests: ['test.js'] })];
const checks = [use('run_build', { command: 'node build.js' }), use('run_tests', { label: 'All tests', command: 'node test.js' })];
const judged = (status = 'met', extra = {}) => [use('task_complete', { criteria: [{ criterion: 'It adds', status, proven_by: status === 'met' ? 'test.js' : undefined, note: status === 'met' ? undefined : 'WHY' }], has_tests: true, summary: 'SUMMARY.', ...extra })];
const everything = live('git_push', 'pr_create', 'pr_merge', 'notify_human_action');
const { checkOpenPrs } = require('../src/services/pullRequests');
function mergeBranch(branch) {
  git('fetch -q origin');
  git(`merge -q --no-ff -m merged ${branch}`);
  git('push -q origin master');
  prs.pr = { status: 'merged', target: 'master', commit: git('rev-parse HEAD') };
}

test('work that could not be pushed or opened as a PR says so', async () => {
  remoteRepo();
  const notPushed = await app.run('flow_unpushed', 'perm_coding', [[bash('git commit -q --allow-empty -m work')], done], { fields: live() });
  assert.match(notPushed.task.human_action_reason, /feature\/flow_unpushed, but it is not pushed because that was not allowed/);
  prs.refuse = true;
  const refused = await app.run('flow_refused', 'perm_coding', [commitAndPush('flow_refused'), done], { fields: everything });
  assert.match(refused.task.human_action_reason, /could not be opened\. Create it by hand, from feature\/flow_refused to master/);
  assert.strictEqual(refused.task.pr_url, null);
});

test('tests for the change must pass before the Coder is done', async () => {
  remoteRepo({ ...FILES, 'test.js': "console.log('BROKEN');process.exit(1)" });
  const { task, calls, results } = await app.run('flow_redtest', 'perm_coding', [done], { fields: live() });
  assert.match(task.human_action_reason, /tests for the change still fail after 3 attempts/);
  assert.strictEqual(calls.length, 3);
  assert.match(results(1)[0].output, /BROKEN/);
});

test('a merged PR is noticed, verified and done without a person', async () => {
  remoteRepo();
  const id = 'flow_pr';
  const opened = await app.run(id, 'perm_coding', [commitAndPush(id), done, checks, judged()], { fields: everything });
  assert.deepStrictEqual([opened.task.human_action_reason, opened.task.pr_url], ['PR ready for review', 'https://github.com/a/b/pull/1']);
  await checkOpenPrs();
  assert.strictEqual(taskOf(id).column_id, 'col_humanaction');
  assert.match((await call('POST', `/tasks/${id}/approve_pr`)).body.error, /not merged yet/);
  mergeBranch(`origin/feature/${id}`);
  await checkOpenPrs();
  const task = await settled(id, ['col_done', 'col_humanaction']);
  assert.strictEqual(task.column_id, 'col_done', task.human_action_reason);
  const logs = app.db.prepare('SELECT message FROM task_logs WHERE task_id = ?').all(id).map(l => l.message).join('\n');
  assert.match(logs, /Checked master at [0-9a-f]{7}\. The build: passed\. All tests: passed\. SUMMARY\./);
  const { content } = opened.calls[2].messages[0];
  assert.ok(content.includes('+new') && content.includes('Tests that belong to the task: test.js'));
  assert.ok(!siblings().some(name => /-(test|before)$/.test(name)));
});

test('a closed PR stays with a person', async () => {
  remoteRepo();
  await app.run('flow_closed', 'perm_coding', [commitAndPush('flow_closed'), done], { fields: everything });
  prs.pr = { status: 'closed', target: 'master' };
  await checkOpenPrs();
  assert.match(taskOf('flow_closed').human_action_reason, /closed without being merged/);
});

test('auto-complete waits for the checks, then merges', async () => {
  remoteRepo();
  const id = 'flow_auto';
  prs.checks = { total: 1, state: 'pending', failed: [] };
  const { task } = await app.run(id, 'perm_coding', [commitAndPush(id), done, checks, judged()], { fields: { ...everything, auto_complete: 1 } });
  assert.strictEqual(task.column_id, 'col_inprogress');
  await checkOpenPrs();
  assert.deepStrictEqual([prs.merges, taskOf(id).column_id], [0, 'col_inprogress']);
  prs.checks = { total: 1, state: 'passed', failed: [] };
  await checkOpenPrs();
  const after = await settled(id, ['col_done', 'col_humanaction']);
  assert.strictEqual(after.column_id, 'col_done', after.human_action_reason);
  assert.strictEqual(prs.merges, 1);
});

test('failed checks go back to the Coder, and a merge that is refused goes to a person', async () => {
  remoteRepo();
  const id = 'flow_checks';
  prs.checks = { total: 1, state: 'failed', failed: [{ name: 'pipeline', details: 'LINT ERROR' }] };
  const run = await app.run(id, 'perm_coding', [commitAndPush(id), done, commitAndPush(id, 'fix.txt'), done], { fields: { ...everything, auto_complete: 1 } });
  await checkOpenPrs();
  const usage = () => metaOf(id).usage?.runs;
  for (let i = 0; i < 100 && usage() < 2; i++) await wait(100);
  assert.ok(run.calls[2].messages[0].content.includes('pipeline: LINT ERROR'));
  assert.deepStrictEqual([run.calls.length, prs.created.length, prs.merges], [4, 1, 0]);
  prs.checks = { total: 1, state: 'passed', failed: [] };
  prs.canMerge = false;
  await checkOpenPrs();
  assert.match(taskOf(id).human_action_reason, /Merge it by hand/);
});

test('work that is not approved after the merge is fixed on a new branch with a new PR', async () => {
  remoteRepo();
  const id = 'flow_again';
  const { calls } = await app.run(id, 'perm_coding', [
    commitAndPush(id), done, checks, judged('not_met'), commitAndPush(id, 'second.txt', `feature/${id}-v2`), done,
  ], { fields: everything });
  mergeBranch(`origin/feature/${id}`);
  await checkOpenPrs();
  for (let i = 0; i < 300 && prs.created.length < 2; i++) await wait(100);
  const task = await settled(id, ['col_humanaction']);
  assert.ok(calls[4].messages[0].content.includes('Not met: It adds (WHY)'));
  assert.deepStrictEqual([prs.created[1].head, prs.created[1].base], [`feature/${id}-v2`, 'master']);
  assert.strictEqual(task.assigned_agent_id, agentWith('perm_coding', CODE).id);
  assert.deepStrictEqual(task.allowed_effects, everything.allowed_effects);
});

test('code in a folder without git is verified at once', async () => {
  newProject(FILES);
  const { task } = await app.run('flow_nogit', 'perm_coding', [done, checks, judged()], { outcomes: 2, fields: LIVE });
  assert.strictEqual(task.column_id, 'col_done', task.human_action_reason);
});

function mergedChange(files, before = FILES) {
  remoteRepo(before);
  const task_base = git('rev-parse HEAD');
  writeFiles(files);
  git('add -A');
  git('commit -q -m change');
  git('push -q origin master');
  return { fields: { metadata: JSON.stringify({ merged: { branch: 'master', commit: git('rev-parse HEAD') }, task_base }) } };
}

test('a test the task broke goes back, and one that failed before does not stop the task', async () => {
  const broke = await app.run('flow_broke', 'perm_code_verifier', [checks, judged()], mergedChange({ 'add.js': 'module.exports = 2;' }));
  assert.strictEqual(outcomeOf(broke), 'tests_failed');
  assert.match(broke.task.human_action_reason, /nobody who worked on the task.*All tests: failed\. All requirements are met\.$/);
  assert.match(broke.logs.find(l => l.action === 'tests_failed').message, /All tests must pass/);
  const old = await app.run('flow_old', 'perm_code_verifier', [checks, judged()], mergedChange({ 'b.txt': 'x' }, { ...FILES, 'add.js': 'module.exports = 2;' }));
  assert.strictEqual(old.task.column_id, 'col_done', old.task.human_action_reason);
  assert.match(old.results(1)[1].before_the_task, /same failures were there before/);
  assert.match(old.logs.find(l => l.action === 'tests_passed').message, /All tests: failed\..*failing before the task too/);
  assert.deepStrictEqual(siblings().filter(name => name.endsWith('-before')), []);
});

for (const [name, criteria, action, text] of [
  ['not proven', judged('not_proven'), 'tests_failed', /0 of 1 requirements are met, 1 has no test that proves it\.$/],
  ['wrong requirement', judged('met', { requirement_problem: 'TWO RULES' }), 'human_action_requested', /does not agree with the project: TWO RULES/],
]) {
  test(`Code Verifier: ${name}`, async () => {
    const run = await app.run(`flow_${name.replace(/ /g, '_')}`, 'perm_code_verifier', [checks, criteria], mergedChange({ 'b.txt': 'x' }));
    assert.strictEqual(outcomeOf(run), action);
    assert.match(run.task.human_action_reason, text);
  });
}

const APP_FILES = { 'package.json': '{"scripts":{"build":"node build.js","test":"node test.js"}}', 'build.js': '', 'add.js': 'module.exports = 2;', 'test.js': FILES['test.js'] };
const npmChecks = [use('run_build', { command: 'npm run build' }), use('run_tests', { label: 'All tests', command: 'npm test' })];
for (const [name, earlier] of [
  ['the first code in a new project', { 'README.md': 'x' }],
  ['the first tests in a project', { 'package.json': '{"scripts":{"build":"node build.js"}}', 'build.js': '' }],
]) {
  test(`${name} that fails goes back, because nothing was broken before`, async () => {
    const run = await app.run(`flow_${name.replace(/ /g, '_')}`, 'perm_code_verifier', [npmChecks, judged()], mergedChange(APP_FILES, earlier));
    assert.strictEqual(outcomeOf(run), 'tests_failed', run.task.human_action_reason);
  });
}

test('in a folder without git, a failure in a new project goes back and in an old one to a person', async () => {
  const build = [use('write_file', { path: 'add.js', content: 'module.exports = 2;' }), use('write_file', { path: 'test.js', content: FILES['test.js'] })];
  const finishCode = [use('task_complete', { summary: 'Done.' })];
  const failing = [use('run_tests', { label: 'All tests', command: 'node test.js' })];
  newProject({ 'README.md': 'x' });
  const fresh = await app.run('flow_fresh', 'perm_coding', [build, finishCode, failing, judged(), ask], { outcomes: 3, fields: LIVE });
  assert.strictEqual(fresh.calls.length, 5);
  assert.ok(fresh.logs.some(l => l.action === 'tests_failed'));
  newProject(FILES);
  const broke = await app.run('flow_oldfolder', 'perm_coding', [build, finishCode, failing, judged(), ask], { outcomes: 3, fields: LIVE });
  assert.ok(broke.logs.some(l => l.action === 'tests_failed'));
});

const OLD_FAULT = {
  'node_modules/lib/index.js': 'module.exports = 2;',
  'add.js': "module.exports = require('lib');",
  'test.js': "const bad = [require('./add') !== 1 && 'not ok 1 - add', require('fs').existsSync('b.txt') && require('fs').readFileSync('b.txt', 'utf8') === 'bad' && 'not ok 2 - b'].filter(Boolean); console.log(bad.join('\\n')); process.exit(bad.length)",
};
const changeB = content => [[use('write_file', { path: 'b.txt', content })], [use('task_complete', { summary: 'Done.' })]];
const onlyTests = [use('run_tests', { label: 'All tests', command: 'node test.js' })];

test('without git, an old fault does not stop the task and the project is left as it was', async () => {
  newProject(OLD_FAULT);
  const { task, results, logs } = await app.run('flow_oldfault', 'perm_coding', [...changeB('good'), onlyTests, judged()], { outcomes: 2, fields: LIVE });
  assert.strictEqual(task.column_id, 'col_done', task.human_action_reason);
  assert.match(results(3)[0].before_the_task, /same failures were there before/);
  assert.ok(logs.some(l => /failed in the same way before/.test(l.message)));
  assert.ok(fs.existsSync(path.join(PROJECT_DIR, 'node_modules/lib/index.js')));
  assert.deepStrictEqual(siblings(), []);
});

for (const [answer, action] of [['caused_by_task', 'tests_failed'], ['not_caused_by_task', 'tests_passed'], [undefined, 'human_action_requested']]) {
  test(`a new failure next to an old one: ${answer || 'no answer'}`, async () => {
    newProject(OLD_FAULT);
    const run = await app.run(`flow_mixed_${answer}`, 'perm_coding', [...changeB('bad'), onlyTests, judged('met', { new_failures: answer }), ask], { outcomes: 2, fields: LIVE });
    assert.deepStrictEqual(run.results(3)[0].new_lines, ['not ok - b']);
    assert.ok(run.logs.some(l => l.action === action), run.task.human_action_reason);
  });
}

test('without git, the verifier sees what changed and the Coder hears which files it touched', async () => {
  newProject(OLD_FAULT);
  const { calls } = await app.run('flow_changed', 'perm_coding', [...changeB('good'), onlyTests, judged('not_proven'), ask], { outcomes: 3, fields: LIVE });
  const told = calls[2].messages[0].content;
  assert.ok(told.includes('### b.txt (new)') && told.includes('+good'), told);
  assert.ok(!told.includes('### add.js'));
  assert.ok(calls[4].messages[0].content.includes('Files changed for this task so far: b.txt'));
});

test('a task that was coded before a copy could be saved still goes to a person', async () => {
  newProject(OLD_FAULT);
  const { task } = await app.run('flow_nocopy', 'perm_code_verifier', [onlyTests, judged()], { fields: LIVE });
  assert.match(task.human_action_reason, /could not be checked whether the task caused it/);
});

test('a running task shows what the agent does, and nothing is left when it ends', async () => {
  newProject(FILES);
  const id = 'flow_steps';
  const steps = new Set();
  const look = setInterval(async () => { const { body } = await call('GET', `/tasks/${id}`); if (body?.running_step) steps.add(body.running_step); }, 20);
  await app.run(id, 'perm_coding', [[bash('node -e "setTimeout(()=>{},400)"')], ask], { fields: LIVE });
  clearInterval(look);
  assert.ok(steps.has('Working on the code'), [...steps].join());
  const { body } = await call('GET', `/tasks/${id}`);
  assert.deepStrictEqual([body.is_running, body.running_step], [false, null]);
});

test('a requirement is only met when a test that proves it is named', async () => {
  const unnamed = [use('task_complete', { criteria: [{ criterion: 'It adds', status: 'met' }], has_tests: true, summary: 'x' })];
  const named = await app.run('flow_named', 'perm_code_verifier', [checks, unnamed, judged()], mergedChange({ 'b.txt': 'x' }));
  assert.match(named.results(2)[0].error, /Name the test in proven_by.*It adds/);
  assert.strictEqual(named.task.column_id, 'col_done', named.task.human_action_reason);
  assert.strictEqual(metaOf('flow_named').verify_checks[0].proven_by, 'test.js');
  const never = await app.run('flow_unnamed', 'perm_code_verifier', [checks, unnamed, unnamed], mergedChange({ 'b.txt': 'x' }));
  assert.strictEqual(outcomeOf(never), 'tests_failed');
  assert.strictEqual(metaOf('flow_unnamed').verify_checks[0].status, 'not_proven');
});

test('a requirement about something the project lacks does not stop the task', async () => {
  const criteria = [{ criterion: 'It adds', status: 'met', proven_by: 'test.js' }, { criterion: 'SIZES ADD UP', status: 'not_applicable', note: 'NO SIZES' }];
  const some = await app.run('flow_outside', 'perm_code_verifier', [checks, judged('met', { criteria })], mergedChange({ 'b.txt': 'x' }));
  assert.strictEqual(some.task.column_id, 'col_done', some.task.human_action_reason);
  assert.match(some.logs.find(l => l.action === 'tests_passed').message, /Does not apply: SIZES ADD UP \(NO SIZES\)/);
  const all = await app.run('flow_outside_all', 'perm_code_verifier', [checks, judged('not_applicable')], mergedChange({ 'b.txt': 'x' }));
  assert.match(all.task.human_action_reason, /None of the requirements apply/);
});

test('a project without tests is still checked, and the agent must say what it checked', async () => {
  const empty = [use('task_complete', { criteria: [], has_tests: false, summary: 'x' })];
  const run = await app.run('flow_notests', 'perm_code_verifier', [empty, judged('not_proven', { has_tests: false })], mergedChange({ 'b.txt': 'x' }));
  assert.strictEqual(run.task.column_id, 'col_done', run.task.human_action_reason);
  assert.match(run.logs.find(l => l.action === 'tests_passed').message, /This project has no tests/);
});

test('moving a task out of Human Action clears the message', async () => {
  const id = 'flow_moved';
  await app.run(id, 'perm_code_verifier', [ask], mergedChange({ 'b.txt': 'x' }));
  assert.strictEqual(taskOf(id).requires_human_action, 1);
  const { body } = await call('POST', `/tasks/${id}/move`, { column_id: 'col_done' });
  assert.deepStrictEqual([body.column_id, body.requires_human_action, body.human_action_reason], ['col_done', 0, null]);
});

test('a person can run the last check again', async () => {
  const id = 'flow_rerun';
  await app.run(id, 'perm_code_verifier', [ask, checks, judged()], mergedChange({ 'b.txt': 'x' }));
  assert.strictEqual(taskOf(id).column_id, 'col_humanaction');
  const { status, body } = await call('POST', `/tasks/${id}/verify_again`);
  assert.deepStrictEqual([status, body.column_id], [200, 'col_verifying']);
  assert.strictEqual((await settled(id, ['col_done', 'col_humanaction'])).column_id, 'col_done');
});

test('code that could not be fetched after the merge goes to a person, not back to the Coder', async () => {
  const merged = mergedChange({ 'b.txt': 'x' });
  const metadata = JSON.stringify({ merged: { branch: 'master', commit: '1'.repeat(40) } });
  const { task, calls } = await app.run('flow_notfetched', 'perm_code_verifier', [checks, judged('not_met')], { fields: { ...merged.fields, metadata } });
  assert.match(task.human_action_reason, /merged code could not be fetched/);
  assert.strictEqual(calls.length, 0);
});

test('a PR merged with rebase is compared with the version before all its commits', async () => {
  remoteRepo();
  const id = 'flow_rebase';
  git(`checkout -q -b feature/${id}`);
  writeFiles({ 'add.js': 'module.exports = 2;' });
  git('commit -q -a -m first');
  writeFiles({ 'b.txt': 'x' });
  git('add -A');
  git('commit -q -m second');
  git('checkout -q master');
  writeFiles({ 'other.txt': 'x' });
  git('add -A');
  git('commit -q -m other');
  git(`cherry-pick master..feature/${id}`);
  git('push -q origin master');
  const metadata = JSON.stringify({ merged: { branch: 'master', commit: git('rev-parse HEAD') } });
  const run = await app.run(id, 'perm_code_verifier', [checks, judged()], { fields: { metadata } });
  assert.strictEqual(outcomeOf(run), 'tests_failed', run.task.human_action_reason);
  assert.ok(run.message.includes('module.exports = 2') && run.message.includes('b.txt') && !run.message.includes('b/other.txt'));
});

test('a project with a build step is not approved without a build', async () => {
  const change = mergedChange({ 'b.txt': 'x' });
  const metadata = JSON.stringify({ ...JSON.parse(change.fields.metadata), build_command: 'node build.js' });
  const run = await app.run('flow_nobuild', 'perm_code_verifier', [[checks[1]], judged(), judged()], { fields: { metadata } });
  assert.match(run.results(2)[0].error, /run_build/);
  assert.match(run.task.human_action_reason, /was not built/);
});

test('tests that belong to the task cannot be left out by saying there are none', async () => {
  const change = mergedChange({ 'b.txt': 'x' });
  const metadata = JSON.stringify({ ...JSON.parse(change.fields.metadata), tests: { command: 'node test.js', names: ['test.js'] } });
  const none = judged('not_proven', { has_tests: false });
  const run = await app.run('flow_hidden', 'perm_code_verifier', [none, none], { fields: { metadata } });
  assert.match(run.task.human_action_reason, /No tests were run/);
});

test('a requirement without a valid answer is asked about again and never left out', async () => {
  const criteria = [{ criterion: 'It adds', status: 'met', proven_by: 'test.js' }, { criterion: 'IT ROUNDS', status: 'partly' }];
  const half = judged('met', { criteria });
  const run = await app.run('flow_partly', 'perm_code_verifier', [checks, half, half], mergedChange({ 'b.txt': 'x' }));
  assert.match(run.results(2)[0].error, /IT ROUNDS/);
  assert.match(run.task.human_action_reason, /did not say whether.*IT ROUNDS/);
});

test('the time for tests counts the runs on the version before, and tests without time have no result', async () => {
  const runner = require('../src/seed/runners.json').runners.find(r => r.capability === 'perm_code_verifier');
  const limit = runner.max_test_minutes;
  runner.max_test_minutes = 2.5 / 60;
  try {
    const slowRed = 'setTimeout(() => process.exit(1), 1500)';
    const run = await app.run('flow_time', 'perm_code_verifier', [
      [use('run_tests', { label: 'All tests', command: 'node slow.js' })], [use('run_tests', { label: 'Other tests', command: 'node test.js' })], judged(),
    ], mergedChange({ 'b.txt': 'x' }, { ...FILES, 'slow.js': slowRed }));
    assert.match(run.task.human_action_reason, /Other tests could not run: the time for tests was used up/);
  } finally {
    runner.max_test_minutes = limit;
  }
});

test('a Code Verifier that uses all its turns says so, with the test result', async () => {
  const { task, calls } = await app.run('flow_verifyturns', 'perm_code_verifier', [checks, [use('read_file', { path: 'add.js' })]], mergedChange({ 'b.txt': 'x' }));
  assert.strictEqual(calls.length, 30);
  assert.match(task.human_action_reason, /All tests: passed\. The agent used all its 30 turns/);
});

test('work sent back after a merge that could not be read starts on a new branch', async () => {
  remoteRepo();
  const id = 'flow_squash';
  git(`checkout -q -b feature/${id}`);
  writeFiles({ 'b.txt': 'x' });
  git('add -A');
  git('commit -q -m work');
  git('checkout -q master');
  git(`merge -q --squash feature/${id}`);
  git('commit -q -m squashed');
  git('push -q origin master');
  await app.run(id, 'perm_code_verifier', [checks, judged('not_met')], { fields: { metadata: JSON.stringify({ merged: { branch: 'master', commit: null } }) } });
  assert.strictEqual(metaOf(id).merged?.branch, 'master');
});
