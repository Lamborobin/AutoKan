const { getDb } = require('../db');
const { broadcast } = require('../sse');

const running = new Map();

const isRunning = taskId => running.has(taskId);

const steps = new Map();

const runningStep = taskId => steps.get(taskId) || null;

const STEP_OF_TOOL = {
  read_file: 'Reading files',
  list_files: 'Reading files',
  write_file: 'Writing',
  run_build: 'Building the project',
  run_tests: 'Running the tests',
  invoke_action: 'Running an action',
  task_complete: 'Finishing',
  request_human: 'Asking for help',
};

function stepOf(tools) {
  const tool = tools.at(-1);
  if (tool?.name !== 'bash') return STEP_OF_TOOL[tool?.name];
  const command = String(tool.input?.command || '');
  if (/\btest\b/i.test(command)) return 'Running the tests';
  if (/\bgit\s+push\b/.test(command)) return 'Sending the code';
  return 'Working on the code';
}

function setStep(taskId, step) {
  if (!step || !isRunning(taskId) || steps.get(taskId) === step) return;
  steps.set(taskId, step);
  broadcastTask(getDb(), taskId);
}

function broadcastTask(db, taskId) {
  const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!t) return;
  const isLocked = t.pm_approval_status != null &&
    !(t.pm_approval_status === 'approved' && t.human_approval_status === 'approved');
  broadcast('task_updated', {
    task: {
      ...t,
      tags: JSON.parse(t.tags || '[]'),
      metadata: JSON.parse(t.metadata || '{}'),
      pm_checklist: t.pm_checklist ? JSON.parse(t.pm_checklist) : null,
      is_locked: isLocked,
      is_running: isRunning(taskId),
      running_step: runningStep(taskId),
    },
  });
}

const STOP_WAIT_MS = 10000;

async function stopRun(taskId, byName) {
  const runs = [...(running.get(taskId) || [])];
  runs.forEach(run => run.controller.abort(byName));
  await Promise.race([Promise.all(runs.map(run => run.ended)), new Promise(resolve => setTimeout(resolve, STOP_WAIT_MS))]);
}

function trackRun(taskId) {
  const run = { controller: new AbortController() };
  run.ended = new Promise(resolve => { run.end = resolve; });
  running.set(taskId, (running.get(taskId) || new Set()).add(run));
  return run;
}

function endRun(taskId, run) {
  const runs = running.get(taskId);
  runs.delete(run);
  if (runs.size) return;
  running.delete(taskId);
  steps.delete(taskId);
}

module.exports = { isRunning, runningStep, stepOf, setStep, broadcastTask, stopRun, trackRun, endRun };
