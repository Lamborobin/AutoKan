const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { ROOT, CLIENT_PATH, start, use, newProject } = require('./helpers');

const DOCS = `${CLIENT_PATH}/docs/`;
const LONG = `VERSION ONE ${'x'.repeat(20000)} END`;
const write = (name, content) => use('write_file', { path: DOCS + name, content });
const finish = name => [use('task_complete', { path: DOCS + name, summary: 'Written.' })];
const verdict = (passed, file = 'wrong.md') => [use('task_complete', { matched_path: DOCS + file, passed, summary: 'A section is missing.', checks: [{ item: 'Approval section', passed }, { item: 'Steps numbered', passed: true }] })];
let app;
before(async () => { app = await start(); });
after(() => app.stop());

test('the producer cannot write or read outside its board', async () => {
  newProject();
  const run = await app.run('task_escape', 'perm_producing', [[
    use('write_file', { path: `${DOCS}../../../server/_escape.txt`, content: 'x' }),
    use('read_file', { path: 'server/package.json' }),
    use('read_file', { path: `${DOCS}../../../server/package.json` }),
    use('list_files', { path: 'client' }),
    write('a.md', 'A'),
  ], finish('a.md')]);
  assert.deepStrictEqual(run.results(1).map(r => !!r.success), [false, false, false, false, true]);
  assert.ok(!fs.existsSync(path.join(ROOT, 'server/_escape.txt')));
});

test('a rejected document goes back with the remarks, and the new version is checked', async () => {
  newProject();
  const { calls, task } = await app.run('task_loop', 'perm_producing', [
    [write('v1.md', LONG)], finish('v1.md'), verdict(false), [write('v2.md', 'VERSION TWO')], finish('v2.md'), verdict(true),
  ], { outcomes: 4, fields: { metadata: '{}' } });
  const [toVerifier, toProducer, last] = [2, 3, 5].map(call => calls[call].messages[0].content);
  assert.ok(toVerifier.includes(LONG));
  assert.ok(toProducer.includes('A section is missing.\n- Not met: Approval section'));
  assert.ok(!toProducer.includes('Not met: Steps numbered'));
  assert.ok(toProducer.includes(LONG));
  assert.ok(last.includes('VERSION TWO') && !last.includes('VERSION ONE'));
  assert.strictEqual(task.column_id, 'col_done');
  assert.strictEqual(JSON.parse(task.metadata).verified_document_path, `${DOCS}v2.md`);
});

test('the verifier searches when the document is unknown, and reads all of it', async () => {
  newProject({ 'docs/v1.md': LONG });
  const run = await app.run('task_search', 'perm_verifying', [[use('read_file', { path: `${DOCS}v1.md` })], verdict(true, 'v1.md')]);
  assert.ok(run.message.includes('Find the document.'));
  assert.strictEqual(run.results(1)[0].content, LONG);
  assert.strictEqual(run.task.column_id, 'col_done');
});

test('the verifier is asked even when there is no document', async () => {
  newProject();
  const { calls, task } = await app.run('task_empty', 'perm_verifying', [[use('request_human', { reason: 'No document yet.' })]]);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(task.human_action_reason, 'No document yet.');
});

test('a rejected document goes to a person when nobody can revise it', async () => {
  newProject({ 'docs/v1.md': 'x' });
  const producers = `role_ids LIKE '%"perm_producing"%'`;
  app.db.prepare(`UPDATE agents SET active = 0 WHERE ${producers}`).run();
  try {
    const { task, logs } = await app.run('task_noproducer', 'perm_verifying', [verdict(false, 'v1.md')]);
    assert.strictEqual(task.column_id, 'col_humanaction');
    assert.ok(logs.some(l => l.action === 'verification_failed'));
  } finally {
    app.db.prepare(`UPDATE agents SET active = 1 WHERE ${producers}`).run();
  }
});

const saved = name => ({ fields: { metadata: JSON.stringify({ produced_document_path: DOCS + name }) } });

test('a saved document that is gone or empty goes to a person without an AI call', async () => {
  newProject({ 'docs/other.md': 'OTHER', 'docs/empty.md': ' ' });
  for (const name of ['gone.md', 'empty.md']) {
    const { task, calls } = await app.run(`task_${name.replace('.', '')}`, 'perm_verifying', [verdict(true, 'other.md')], saved(name));
    assert.strictEqual(calls.length, 0, name);
    assert.match(task.human_action_reason, new RegExp(`${name} is missing or empty`));
  }
});

test('a document that does not exist is never approved', async () => {
  newProject();
  const { task, results } = await app.run('task_nodoc', 'perm_verifying', [verdict(true, 'made-up.md'), verdict(true, 'made-up.md')]);
  assert.match(results(1)[0].error, /no document/);
  assert.match(task.human_action_reason, /made-up\.md is missing or empty/);
});

test('a document is never judged without a check', async () => {
  newProject({ 'docs/v1.md': 'x' });
  const empty = [use('task_complete', { matched_path: `${DOCS}v1.md`, passed: true, summary: 'Good.', checks: [] })];
  const twice = await app.run('task_nochecks', 'perm_verifying', [empty, empty]);
  assert.match(twice.results(1)[0].error, /checks/);
  assert.match(twice.task.human_action_reason, /did not say what it checked/);
  const { task } = await app.run('task_checkslater', 'perm_verifying', [empty, verdict(true, 'v1.md')]);
  assert.strictEqual(task.column_id, 'col_done', task.human_action_reason);
});

test('a document that is too long to read whole is not approved', async () => {
  newProject({ 'docs/long.md': 'x'.repeat(60001) });
  const known = await app.run('task_long', 'perm_verifying', [verdict(true, 'long.md')], saved('long.md'));
  assert.strictEqual(known.calls.length, 0);
  assert.match(known.task.human_action_reason, /too long to check/);
  const found = await app.run('task_longfound', 'perm_verifying', [verdict(true, 'long.md')]);
  assert.match(found.task.human_action_reason, /too long to check/);
});

for (const capability of ['perm_producing', 'perm_verifying']) {
  test(`${capability}: using all the turns is said on the task`, async () => {
    newProject();
    const { task, calls } = await app.run(`task_turns_${capability}`, capability, [[use('task_log', { message: 'Working.' })]]);
    assert.strictEqual(calls.length, 30);
    assert.match(task.human_action_reason, /used all its 30 turns/);
  });
}
