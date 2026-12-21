const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execSync } = require('child_process');
const jwt = require('jsonwebtoken');

const ROOT = path.join(__dirname, '../..');
const FOLDER = `_autokan_test_${process.pid}`;
const CLIENT_PATH = `client/${FOLDER}`;
const PROJECT_DIR = path.join(ROOT, CLIENT_PATH);
const DB_PATH = path.join(os.tmpdir(), `autokan-test-${process.pid}.db`);
if (require.cache[require.resolve('../src/db')]) throw new Error('Load the test helpers before the server code, otherwise the tests use the real database.');
process.env.DB_PATH = DB_PATH;
process.env.JWT_SECRET = 'test';
const personHeaders = { authorization: `Bearer ${jwt.sign({ sub: 'usr_lead' }, 'test')}` };

const BOARD = 'prj_a1b2c3d4';
const DOCUMENT_BOARD = 'prj_health01';
const COLUMN = { perm_planning: 'col_backlog', perm_coding: 'col_inprogress', perm_producing: 'col_inprogress' };
const OUTCOMES = "('pm_question','pm_reviewed','pr_created','document_produced','tests_passed','tests_failed','verification_passed','verification_failed','checks_failed','human_action_requested')";

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const use = (name, input = {}) => ({ type: 'tool_use', id: `t${Math.random()}`, name, input });
const git = (command, cwd = PROJECT_DIR) => execSync(`git ${command}`, { cwd, stdio: 'pipe' }).toString().trim();
const withoutCacheMarks = value => JSON.stringify(value, (key, part) => (key === 'cache_control' ? undefined : part));
const historyChanged = (before, now) => !!before && now.messages.length > before.messages.length
  && withoutCacheMarks(now.messages.slice(0, before.messages.length)) !== withoutCacheMarks(before.messages);
const siblings = () => fs.readdirSync(path.join(ROOT, 'client')).filter(name => name.startsWith(`${FOLDER}-`));

function removeFolders() {
  for (const name of fs.existsSync(path.join(ROOT, 'client')) ? siblings() : []) fs.rmSync(path.join(ROOT, 'client', name), { recursive: true, force: true });
  fs.rmSync(PROJECT_DIR, { recursive: true, force: true });
}

function writeFiles(files, dir = PROJECT_DIR) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
}

function newProject(files = {}) {
  removeFolders();
  fs.mkdirSync(PROJECT_DIR, { recursive: true });
  writeFiles(files);
}

function newRepo(files) {
  newProject(files);
  git('init -q -b master');
  git('config user.name test');
  git('config user.email test@example.com');
  git('config core.autocrlf false');
  git('add -A');
  git('commit -q -m init');
}

async function start() {
  delete process.env.NODE_TEST_CONTEXT;
  let steps = [];
  let calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      let step = steps[Math.min(calls.length, steps.length - 1)];
      const call = JSON.parse(body);
      if (historyChanged(calls.at(-1), call)) step = { status: 400, message: 'The earlier part of the conversation was changed.' };
      calls.push(call);
      if (step === 'drop') return req.socket.destroy();
      if (step === 'hang') return;
      const status = step.status || 200;
      res.writeHead(status, { 'content-type': 'application/json', 'retry-after-ms': '20' });
      res.end(JSON.stringify(step.status
        ? { type: 'error', error: { type: 'mock', message: step.message || 'mock' } }
        : { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: step.content || step, stop_reason: step.stop_reason || 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  Object.assign(process.env, { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'mock' });
  console.log = console.warn = console.error = () => {};

  newProject();
  const { getDb } = require('../src/db');
  const { triggerRunner } = require('../src/services/agentRunner');
  const db = getDb();
  if (path.resolve(db.name) !== path.resolve(DB_PATH)) throw new Error('The tests must not use the real database.');
  db.prepare('UPDATE projects SET client_path = ? WHERE id IN (?, ?)').run(CLIENT_PATH, BOARD, DOCUMENT_BOARD);
  db.prepare("INSERT INTO users (id, google_id, email, first_name, last_name) VALUES ('usr_test', 'test', 'test@example.com', 'Test', 'User'), ('usr_lead', 'lead', 'lead@example.com', 'Lead', 'User')").run();

  async function run(taskId, capability, nextSteps, { agentText = null, outcomes = 1, fields = {} } = {}) {
    const board = ['perm_producing', 'perm_verifying'].includes(capability) ? DOCUMENT_BOARD : BOARD;
    const agent = db.prepare('SELECT id FROM agents WHERE active = 1 AND project_id = ? AND role_ids LIKE ?').get(board, `%"${capability}"%`);
    const column = COLUMN[capability] || 'col_verifying';
    db.prepare('UPDATE agents SET system_prompt = ? WHERE id = ?').run(agentText, agent.id);
    db.prepare("INSERT OR IGNORE INTO tasks (id, title, description, column_id, project_id, metadata) VALUES (?, 'Title', 'TASK TEXT', ?, ?, ?)")
      .run(taskId, column, board, JSON.stringify({ is_benchmark_probe: true }));
    db.prepare('UPDATE tasks SET column_id = ?, assigned_agent_id = ?, pm_approval_status = ? WHERE id = ?')
      .run(column, agent.id, capability === 'perm_planning' ? 'pending' : null, taskId);

    for (const [name, value] of Object.entries(fields)) db.prepare(`UPDATE tasks SET ${name} = ? WHERE id = ?`).run(value, taskId);
    const count = where => db.prepare(`SELECT count(*) c FROM task_logs WHERE task_id = ? AND action ${where}`).get(taskId).c;
    const outcomesBefore = count(`IN ${OUTCOMES}`);
    const usageBefore = count("= 'usage'");
    steps = nextSteps;
    calls = [];
    triggerRunner(taskId);
    for (let i = 0; i < 600 && count(`IN ${OUTCOMES}`) < outcomesBefore + outcomes; i++) await wait(100);
    for (let i = 0; i < 100 && calls.length && count("= 'usage'") < usageBefore + outcomes; i++) await wait(100);
    for (let i = 0; i < 100 && siblings().some(name => name.endsWith('-test')); i++) await wait(100);
    await wait(100);

    const first = calls[0];
    return {
      calls,
      task: db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId),
      logs: db.prepare('SELECT action, message FROM task_logs WHERE task_id = ? ORDER BY rowid').all(taskId),
      system: first && (typeof first.system === 'string' ? first.system : first.system.map(block => block.text).join('')),
      message: first?.messages[0].content,
      tools: first?.tools.map(tool => tool.name),
      results: turn => calls[turn].messages.at(-1).content.map(block => JSON.parse(block.content)),
    };
  }

  function stop() {
    server.closeAllConnections?.();
    server.close();
    db.close();
    removeFolders();
    fs.rmSync(path.join(ROOT, 'data', 'versions', path.basename(DB_PATH, '.db')), { recursive: true, force: true });
    fs.rmSync(path.join(ROOT, 'data', 'screenshots', path.basename(DB_PATH, '.db')), { recursive: true, force: true });
    for (const end of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + end, { force: true });
  }

  return { db, run, stop, requests: () => calls.length };
}

module.exports = { personHeaders, ROOT, CLIENT_PATH, PROJECT_DIR, start, use, git, siblings, newProject, newRepo, writeFiles };
