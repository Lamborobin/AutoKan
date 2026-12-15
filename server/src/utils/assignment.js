const { v4: uuidv4 } = require('uuid');

const KEEPS_AGENT = ['col_unassigned', 'col_humanaction', 'col_done'];

function canAgentBeInColumn(agentId, columnId, db) {
  if (!agentId || agentId === 'human') return true;
  if (columnId === 'col_unassigned') return true;
  const columnRoles = db.prepare(
    "SELECT id, allowed_column_ids FROM roles WHERE type = 'column_access'"
  ).all().filter(r => {
    try { return JSON.parse(r.allowed_column_ids || '[]').includes(columnId); }
    catch { return false; }
  });
  if (columnRoles.length === 0) return true;
  const agent = db.prepare('SELECT role_ids FROM agents WHERE id = ?').get(agentId);
  if (!agent) return false;
  const agentRoleIds = JSON.parse(agent.role_ids || '[]');
  if (agentRoleIds.includes('role_access_any')) return true;
  return columnRoles.some(r => agentRoleIds.includes(r.id));
}

function releaseAgent(db, taskId) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task?.assigned_agent_id || KEEPS_AGENT.includes(task.column_id)) return;
  if (canAgentBeInColumn(task.assigned_agent_id, task.column_id, db)) return;
  const agent = db.prepare('SELECT name FROM agents WHERE id = ?').get(task.assigned_agent_id);
  const column = db.prepare('SELECT name FROM columns WHERE id = ?').get(task.column_id);
  db.prepare('UPDATE tasks SET assigned_agent_id = NULL, allowed_effects = NULL WHERE id = ?').run(taskId);
  db.prepare('INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, NULL, ?, ?)')
    .run(uuidv4(), taskId, 'note', `${agent?.name || 'The agent'} was unassigned because it does not work in ${column.name}`);
}

function isBoardMember(db, projectId, userId) {
  return !!db.prepare('SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?').get(projectId, userId);
}

function userName(db, userId) {
  const user = db.prepare('SELECT first_name, last_name, email FROM users WHERE id = ?').get(userId);
  return `${user?.first_name || ''} ${user?.last_name || ''}`.trim() || user?.email || 'a person';
}

function previousWorker(db, task, columnId) {
  const worker = db.prepare('SELECT * FROM task_workers WHERE task_id = ? AND column_id = ?').get(task.id, columnId);
  if (worker?.user_id) {
    return isBoardMember(db, task.project_id, worker.user_id) ? { ...worker, name: userName(db, worker.user_id) } : null;
  }
  const agent = worker?.agent_id && db.prepare('SELECT name FROM agents WHERE id = ? AND active = 1').get(worker.agent_id);
  return agent && canAgentBeInColumn(worker.agent_id, columnId, db) ? { ...worker, name: agent.name } : null;
}

function settleOwner(db, taskId, fromColumnId) {
  releaseAgent(db, taskId);
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  const worker = previousWorker(db, task, task.column_id);
  if (!worker) return;
  const position = id => db.prepare('SELECT position FROM columns WHERE id = ?').get(id)?.position ?? 0;
  const wentBack = position(task.column_id) < position(fromColumnId);
  const hasOwner = task.assigned_agent_id || task.assigned_user_id;
  if (hasOwner && !wentBack) return;
  if (task.assigned_agent_id === worker.agent_id && task.assigned_user_id === worker.user_id) return;
  db.prepare('UPDATE tasks SET assigned_agent_id = ?, assigned_user_id = ?, allowed_effects = ? WHERE id = ?')
    .run(worker.agent_id, worker.user_id, worker.allowed_effects, taskId);
  const column = db.prepare('SELECT name FROM columns WHERE id = ?').get(task.column_id);
  db.prepare('INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, NULL, ?, ?)')
    .run(uuidv4(), taskId, 'note', `Given back to ${worker.name}, who worked on it in ${column.name}`);
}

module.exports = { canAgentBeInColumn, settleOwner, previousWorker, isBoardMember, userName };
