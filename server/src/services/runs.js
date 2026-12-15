const { getDb } = require('../db');
const { broadcast } = require('../sse');

const running = new Map();

const isRunning = taskId => running.has(taskId);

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
  if (!runs.size) running.delete(taskId);
}

module.exports = { isRunning, broadcastTask, stopRun, trackRun, endRun };
