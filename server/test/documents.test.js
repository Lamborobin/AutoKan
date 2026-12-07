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
  await app.run('task_loop', 'perm_producing', [[write('v1.md', LONG)], finish('v1.md')]);
  const { calls, task } = await app.run('task_loop', 'perm_verifying', [verdict(false), [write('v2.md', 'VERSION TWO')], finish('v2.md')], { outcomes: 2 });
  const [toVerifier, toProducer] = calls.map(call => call.messages[0].content);
  assert.ok(toVerifier.includes(LONG));
  assert.ok(toProducer.includes('A section is missing.\n- Not met: Approval section'));
  assert.ok(!toProducer.includes('Not met: Steps numbered'));
  assert.ok(toProducer.includes(LONG));
  assert.strictEqual(task.human_action_reason, 'Document ready for review');

  const second = await app.run('task_loop', 'perm_verifying', [verdict(true)]);
  assert.ok(second.message.includes('VERSION TWO') && !second.message.includes('VERSION ONE'));
  assert.strictEqual(second.task.column_id, 'col_done');
  assert.strictEqual(JSON.parse(second.task.metadata).verified_document_path, `${DOCS}v2.md`);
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
