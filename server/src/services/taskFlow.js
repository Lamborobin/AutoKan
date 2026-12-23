const { v4: uuidv4 } = require('uuid');
const { notifyHumanActionMembers, runModeOf, BENCHMARK } = require('./effects');
const { createNotification } = require('./notificationsService');
const { isStopped } = require('./aiClient');
const { broadcastTask } = require('./runs');
const { previousWorker } = require('../utils/assignment');
const { capabilityThat, getAgentCapability, findAgentWithCapability, findRunner } = require('./runnerRegistry');

const MAX_ATTEMPTS = 3;
const REVIEW = 'review_before_verifying';
const APPROVE = 'approve_before_done';
const KINDS = ['documents', 'code'];
const NAME_OF = { documents: 'the document', code: 'the code' };

const isBenchmark = (db, task) => runModeOf(db, task.id) === BENCHMARK;
const readTask = (db, taskId) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
const metadataOf = task => JSON.parse(task?.metadata || '{}');

function patchMetadata(db, taskId, fields) {
  const metadata = { ...metadataOf(readTask(db, taskId)), ...fields };
  db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), taskId);
  return metadata;
}

function addLog(db, taskId, agentId, action, message) {
  db.prepare('INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)')
    .run(uuidv4(), taskId, agentId || null, action, message);
}

function parseFlowSettings(text) {
  let saved = {};
  try { saved = JSON.parse(text || '{}') || {}; } catch {}
  const kinds = name => KINDS.filter(kind => Array.isArray(saved[name]) && saved[name].includes(kind));
  return { [REVIEW]: kinds(REVIEW), [APPROVE]: kinds(APPROVE) };
}

function hasStep(db, task, step, kind) {
  if (isBenchmark(db, task)) return false;
  const board = db.prepare('SELECT * FROM projects WHERE id = ?').get(task.project_id);
  return parseFlowSettings(board?.flow_settings)[step].includes(kind);
}

function moveTo(db, task, columnId, { agentId = null, message, reason = null, owner }) {
  const from = readTask(db, task.id).column_id;
  db.prepare('UPDATE tasks SET column_id = ?, requires_human_action = ?, human_action_reason = ? WHERE id = ?')
    .run(columnId, reason ? 1 : 0, reason, task.id);
  if (owner) {
    db.prepare('UPDATE tasks SET assigned_agent_id = ?, assigned_user_id = ?, allowed_effects = ? WHERE id = ?')
      .run(owner.agent_id || null, owner.user_id || null, owner.allowed_effects ?? null, task.id);
  }
  if (from !== columnId) {
    db.prepare('INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(uuidv4(), task.id, agentId, 'moved', from, columnId, message);
  }
}

function sendToHumanAction(db, task, agent, reason, { action = 'human_action_requested', message = reason } = {}) {
  addLog(db, task.id, agent?.id, action, message);
  moveTo(db, task, 'col_humanaction', { agentId: agent?.id, message: reason, reason });
  console.log(`[TaskFlow][${task.id}] → Human Action: ${reason}`);
  notifyHumanActionMembers(db, task.id, reason).catch(() => {});
  broadcastTask(db, task.id);
}

function resetInterruptedPlanning(db) {
  const tasks = db.prepare("SELECT * FROM tasks WHERE column_id = 'col_backlog' AND pm_approval_status IN ('pending', 'questioning') AND pm_pending_question IS NULL AND archived_at IS NULL").all();
  for (const task of tasks) {
    db.prepare('UPDATE tasks SET pm_approval_status = NULL WHERE id = ?').run(task.id);
    if (!task.description?.trim()) continue;
    db.prepare('UPDATE tasks SET assigned_agent_id = NULL WHERE id = ?').run(task.id);
    sendToHumanAction(db, task, task.assigned_agent_id && { id: task.assigned_agent_id }, 'The server restarted while the task was being planned. Move it to Backlog and assign the Planner again to continue.');
  }
}

function handOver(db, task, owner, title, text) {
  broadcastTask(db, task.id);
  if (isBenchmark(db, task) || isStopped()) return;
  if (owner.agent_id) require('./agentRunner').triggerRunner(task.id);
  else if (owner.user_id) createNotification(owner.user_id, 'task_assigned', title, text, `?task=${task.id}`);
}

function verifierFor(db, task, kind) {
  const capability = capabilityThat('verifies', kind);
  const previous = previousWorker(db, task, 'col_verifying');
  if (previous?.user_id) return previous;
  const agentById = id => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  if (previous && getAgentCapability(agentById(previous.agent_id)) === capability) return previous;
  const agent = findAgentWithCapability(db, task.project_id, capability);
  return agent && { agent_id: agent.id, user_id: null, allowed_effects: readTask(db, task.id).allowed_effects, name: agent.name };
}

function sendToVerifying(db, task, agent, kind, { action, message, reviewReason, canReview = true }) {
  if (action) addLog(db, task.id, agent?.id, action, message);
  if (isBenchmark(db, task)) {
    moveTo(db, task, 'col_verifying', { agentId: agent?.id, message: 'Finished' });
    broadcastTask(db, task.id);
    return;
  }
  const isFirstVersion = !Object.keys(metadataOf(readTask(db, task.id)).attempts || {}).length;
  const park = reason => {
    moveTo(db, task, 'col_humanaction', { agentId: agent?.id, message: reason, reason });
    notifyHumanActionMembers(db, task.id, reason).catch(() => {});
    broadcastTask(db, task.id);
  };
  if (canReview && isFirstVersion && hasStep(db, task, REVIEW, kind)) return park(reviewReason);
  const verifier = verifierFor(db, task, kind);
  if (!verifier) return park(`No agent on this board verifies ${NAME_OF[kind]}. Check it, then move the task to Done.`);
  moveTo(db, task, 'col_verifying', { agentId: agent?.id, message: `Sent to ${verifier.name} to be verified`, owner: verifier });
  handOver(db, task, verifier, 'Task to verify', `"${task.title}"`);
}

function workerToReturnTo(db, task) {
  const current = readTask(db, task.id);
  if (current.column_id === 'col_inprogress' && (current.assigned_agent_id || current.assigned_user_id)) {
    return { agent_id: current.assigned_agent_id, user_id: current.assigned_user_id, allowed_effects: current.allowed_effects, name: 'the same agent' };
  }
  const worker = previousWorker(db, task, 'col_inprogress');
  if (!worker || worker.user_id) return worker;
  const capability = getAgentCapability(db.prepare('SELECT * FROM agents WHERE id = ?').get(worker.agent_id));
  return findRunner(capability, 'col_inprogress') ? worker : null;
}

function sendBack(db, task, agent, { countAs, action, feedback, what = 'Not approved' }) {
  const current = metadataOf(readTask(db, task.id));
  const attempts = { ...current.attempts, [countAs]: (current.attempts?.[countAs] || 0) + 1 };
  const tried = attempts[countAs];
  patchMetadata(db, task.id, { attempts, verify_feedback: feedback });
  const missed = feedback.failed?.length ? ` Not met: ${feedback.failed.join('; ')}.` : '';
  if (isBenchmark(db, task)) {
    sendToHumanAction(db, task, agent, `${what}: ${feedback.summary}${missed}`, { action });
    return;
  }
  const worker = tried < MAX_ATTEMPTS && workerToReturnTo(db, task);
  if (!worker) {
    const why = tried >= MAX_ATTEMPTS ? `${what} after ${tried} attempts. The last time: ` : `${what}, and nobody who worked on the task can take it back: `;
    const full = `${feedback.summary}${missed}`;
    sendToHumanAction(db, task, agent, why + (feedback.short || full), { action, message: why + full });
    return;
  }
  addLog(db, task.id, agent?.id, action, `${what} (attempt ${tried} of ${MAX_ATTEMPTS}): ${feedback.summary}${missed}`);
  moveTo(db, task, 'col_inprogress', { agentId: agent?.id, message: `Sent back to ${worker.name}`, owner: worker });
  handOver(db, task, worker, 'Task sent back to you', `"${task.title}" — ${feedback.summary}`);
}

function testerInApp(db, task, agent, kind) {
  const capability = capabilityThat('tests_in_app', kind);
  if (!capability || isBenchmark(db, task) || (agent && getAgentCapability(agent) === capability)) return null;
  const tester = findAgentWithCapability(db, task.project_id, capability);
  return tester && { agent_id: tester.id, user_id: null, allowed_effects: readTask(db, task.id).allowed_effects, name: tester.name };
}

function approveWork(db, task, agent, kind, { action, message }) {
  const tester = testerInApp(db, task, agent, kind);
  if (tester) {
    patchMetadata(db, task.id, { verify_feedback: undefined });
    addLog(db, task.id, agent?.id, action, message);
    moveTo(db, task, 'col_verifying', { agentId: agent?.id, owner: tester });
    addLog(db, task.id, agent?.id, 'note', `Waiting for ${tester.name}. Press Start when the right version is in the test environment.`);
    broadcastTask(db, task.id);
    return;
  }
  patchMetadata(db, task.id, { verify_feedback: undefined, attempts: undefined });
  db.prepare('UPDATE tasks SET progress = 100 WHERE id = ?').run(task.id);
  addLog(db, task.id, agent?.id, action, message);
  if (hasStep(db, task, APPROVE, kind)) {
    const reason = `${agent.name} has approved ${NAME_OF[kind]}. Move the task to Done if you agree.`;
    moveTo(db, task, 'col_humanaction', { agentId: agent.id, message: reason, reason });
    notifyHumanActionMembers(db, task.id, reason).catch(() => {});
  } else {
    moveTo(db, task, 'col_done', { agentId: agent?.id, message: 'Verified, so the task is done' });
  }
  broadcastTask(db, task.id);
}

function feedbackText(feedback) {
  if (!feedback) return '';
  return ['## The last version was not approved', feedback.summary, ...(feedback.failed || []).map(item => `- Not met: ${item}`), ...(feedback.files?.length ? [`Files changed for this task so far: ${feedback.files.join(', ')}`] : [])].join('\n');
}

module.exports = { MAX_ATTEMPTS, KINDS, REVIEW, APPROVE, metadataOf, patchMetadata, addLog, moveTo, parseFlowSettings, sendToHumanAction, resetInterruptedPlanning, sendToVerifying, sendBack, approveWork, feedbackText };
