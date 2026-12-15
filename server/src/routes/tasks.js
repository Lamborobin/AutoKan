const express = require('express');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { getDb } = require('../db');
const { requirePermission, attachAgent, requireAuth } = require('../middleware/auth');
const { triggerRunner, isRunning, stopRun } = require('../services/agentRunner');
const { capabilityActions, defaultEnabledFor, enabledList, runModeOf, LIVE, notifyHumanActionMembers } = require('../services/effects');
const { broadcast } = require('../sse');
const { sendMentionEmail } = require('../services/emailService');
const { createNotification } = require('../services/notificationsService');
const { PROJECT_ROOT } = require('../utils/instructions');
const { canAgentBeInColumn, settleOwner, isBoardMember, userName } = require('../utils/assignment');

const router = express.Router();

// All agent auto-triggers are capability-based, not ID-based
function getAgentCapabilities(agentId, db) {
  if (!agentId) return [];
  const agent = db.prepare('SELECT role_ids FROM agents WHERE id = ?').get(agentId);
  if (!agent) return [];
  try { return JSON.parse(agent.role_ids || '[]'); }
  catch { return []; }
}

function workingAgent(task, db) {
  if (!isRunning(task.id)) return null;
  return db.prepare('SELECT name FROM agents WHERE id = ?').get(task.assigned_agent_id)?.name || 'An agent';
}

function assignmentError(db, projectId, agentId, userId) {
  if (agentId && userId) return 'A task is assigned to either an agent or a person, not both';
  if (userId && !isBoardMember(db, projectId, userId)) return 'That person is not a member of this board';
  return null;
}

function logAssignedUser(db, task, userId, actor, byUserId) {
  db.prepare('INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)')
    .run(uuidv4(), task.id, actor, 'note', `Assigned to ${userName(db, userId)}`);
  if (userId !== byUserId) createNotification(userId, 'task_assigned', 'Task assigned to you', `"${task.title}"`, `?task=${task.id}`);
}

// Helper: task is locked when it has a PM planning process underway and not yet fully approved
function isTaskLocked(task) {
  return task.pm_approval_status != null &&
    !(task.pm_approval_status === 'approved' && task.human_approval_status === 'approved');
}

function fmt(task) {
  return {
    ...task,
    tags: JSON.parse(task.tags || '[]'),
    metadata: JSON.parse(task.metadata || '{}'),
    pm_checklist: task.pm_checklist ? JSON.parse(task.pm_checklist) : null,
    allowed_effects: enabledList(task),
    is_locked: isTaskLocked(task),
    is_running: isRunning(task.id),
  };
}

// GET /tasks — list all tasks (optionally filter by column/project), excludes archived
router.get('/', attachAgent, (req, res) => {
  const db = getDb();
  const { column_id, assigned_agent_id, include_archived, project_id } = req.query;

  let query = 'SELECT * FROM tasks WHERE 1=1';
  const params = [];

  if (!include_archived) { query += ' AND archived_at IS NULL'; }
  if (column_id) { query += ' AND column_id = ?'; params.push(column_id); }
  if (assigned_agent_id) { query += ' AND assigned_agent_id = ?'; params.push(assigned_agent_id); }
  if (project_id) { query += ' AND project_id = ?'; params.push(project_id); }

  query += ' ORDER BY created_at DESC';
  const tasks = db.prepare(query).all(...params);

  res.json(tasks
    // Benchmark probing tasks use the real creation pipeline but are fictional —
    // never show them as real board work. Fetched individually by ID instead
    // (see BenchmarkPanel's "Planner output"), which bypasses this list route.
    .filter(t => !JSON.parse(t.metadata || '{}').is_benchmark_probe)
    .map(t => ({
      ...t,
      tags: JSON.parse(t.tags || '[]'),
      metadata: JSON.parse(t.metadata || '{}'),
      pm_checklist: t.pm_checklist ? JSON.parse(t.pm_checklist) : null,
      is_locked: isTaskLocked(t),
      is_running: isRunning(t.id),
    })));
});

// GET /tasks/:id
router.get('/:id', attachAgent, (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const logs = db.prepare(`
    SELECT tl.*, a.name as agent_name, a.role as agent_role
    FROM task_logs tl
    LEFT JOIN agents a ON tl.agent_id = a.id
    WHERE tl.task_id = ?
    ORDER BY tl.created_at ASC
  `).all(task.id);

  res.json({
    ...task,
    tags: JSON.parse(task.tags || '[]'),
    metadata: JSON.parse(task.metadata || '{}'),
    pm_checklist: task.pm_checklist ? JSON.parse(task.pm_checklist) : null,
    is_locked: isTaskLocked(task),
    is_running: isRunning(task.id),
    logs
  });
});

// GET /tasks/:id/document — serve a produce_document/verify_document deliverable.
// ?field=verified reads task.metadata.verified_document_path instead of the default
// produced_document_path (see agentRunner.js's produce_document/verify_document
// task_complete handling). ?download=true sets Content-Disposition to force a save
// dialog; otherwise it's inline so the browser can just display it in a new tab.
// The path itself is never client-supplied — only the field selector is — but it's
// still re-validated against the task's own board client_path before serving, the
// same trust boundary writeFileSafe enforces on the way in.
router.get('/:id/document', attachAgent, (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const metadata = JSON.parse(task.metadata || '{}');
  const relPath = req.query.field === 'verified' ? metadata.verified_document_path : metadata.produced_document_path;
  if (!relPath) return res.status(404).json({ error: 'No document recorded for this task' });

  const project = task.project_id ? db.prepare('SELECT client_path FROM projects WHERE id = ?').get(task.project_id) : null;
  const clientPath = project?.client_path;
  const normalizedRel = relPath.replace(/\\/g, '/');
  if (!clientPath || !normalizedRel.startsWith(clientPath.replace(/\\/g, '/') + '/')) {
    return res.status(403).json({ error: "Document path is outside this board's linked folder" });
  }

  const absPath = path.join(PROJECT_ROOT, relPath);
  const allowedRoot = path.join(PROJECT_ROOT, clientPath) + path.sep;
  if (!absPath.startsWith(allowedRoot)) {
    return res.status(403).json({ error: 'Invalid document path' });
  }
  if (!fs.existsSync(absPath)) return res.status(404).json({ error: 'Document file no longer exists on disk' });

  const filename = path.basename(absPath);
  res.setHeader('Content-Disposition', `${req.query.download === 'true' ? 'attachment' : 'inline'}; filename="${filename}"`);
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.send(fs.readFileSync(absPath, 'utf8'));
});

// POST /tasks — create task (PM or human only)
router.post('/', requirePermission('task:create'), (req, res) => {
  const db = getDb();
  const {
    title, description, acceptance_criteria, column_id = 'col_backlog',
    assigned_agent_id, assigned_user_id, priority = 'medium', complexity = 'medium',
    auto_complete = 0, project_id,
    tags = [], metadata = {}, allowed_effects
  } = req.body;

  if (!title) return res.status(400).json({ error: 'title is required' });

  // Verify column exists
  const col = db.prepare('SELECT id FROM columns WHERE id = ?').get(column_id);
  if (!col) return res.status(400).json({ error: 'Invalid column_id' });

  // Use provided project_id (required from frontend; agents pass theirs explicitly)
  const resolvedProject = project_id || null;

  const invalid = assignmentError(db, resolvedProject, assigned_agent_id, assigned_user_id);
  if (invalid) return res.status(400).json({ error: invalid });

  const id = 'task_' + uuidv4().replace(/-/g, '').slice(0, 12);

  // If a planning-capable agent is assigned at creation time in Backlog, auto-request planning review
  let pmReviewStatus = null;
  const createCapabilities = getAgentCapabilities(assigned_agent_id, db);
  if (column_id === 'col_backlog' && assigned_agent_id && createCapabilities.includes('perm_planning')) {
    pmReviewStatus = 'pending';
  }

  db.prepare(`
    INSERT INTO tasks (id, title, description, acceptance_criteria, column_id, assigned_agent_id, assigned_user_id, priority, complexity, auto_complete, tags, metadata, allowed_effects, pm_approval_status, project_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, title, description, acceptance_criteria || null, column_id, assigned_agent_id || null, assigned_user_id || null, priority, complexity,
    auto_complete ? 1 : 0, JSON.stringify(tags), JSON.stringify(metadata),
    Array.isArray(allowed_effects) ? JSON.stringify(allowed_effects) : null, pmReviewStatus, resolvedProject);

  // Log it
  const agentId = req.agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(req.agent.id) ? req.agent.id : null;
  db.prepare(`
    INSERT INTO task_logs (id, task_id, agent_id, action, to_column, message)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(uuidv4(), id, agentId, 'created', column_id, `Task created by ${req.agent?.name || req.agent?.role || 'unknown'}`);

  // Log PM review request if auto-triggered
  if (pmReviewStatus === 'pending') {
    db.prepare(`
      INSERT INTO task_logs (id, task_id, agent_id, action, message)
      VALUES (?, ?, ?, ?, ?)
    `).run(uuidv4(), id, agentId, 'pm_review_requested', 'PM review automatically requested on task creation');
  }

  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  if (assigned_user_id) logAssignedUser(db, task, assigned_user_id, agentId, req.user?.sub);
  const fmtTask = fmt(task);
  res.status(201).json(fmtTask);
  broadcast('task_updated', { task: fmtTask });

  // Trigger registered runner asynchronously after response is sent
  if (pmReviewStatus === 'pending') triggerRunner(id);
});

// PATCH /tasks/:id — update task fields
router.patch('/:id', requirePermission('task:update'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  if (req.body.assigned_agent_id !== undefined || req.body.assigned_user_id !== undefined) {
    const working = workingAgent(task, db);
    if (working) return res.status(409).json({ error: `${working} is working on this task. Stop it before you assign the task to someone else.` });
    const invalid = assignmentError(db, task.project_id, req.body.assigned_agent_id, req.body.assigned_user_id);
    if (invalid) return res.status(400).json({ error: invalid });
    if (req.body.assigned_user_id) req.body.assigned_agent_id = null;
    if (req.body.assigned_agent_id) req.body.assigned_user_id = null;
  }

  // Validate assignment restrictions via role-based rules
  if (req.body.assigned_agent_id !== undefined) {
    if (!canAgentBeInColumn(req.body.assigned_agent_id, task.column_id, db)) {
      return res.status(403).json({
        error: `Agent ${req.body.assigned_agent_id} does not have the required role for column ${task.column_id}`,
      });
    }
  }

  const agent = req.agent;
  const permissions = agent.permissions;
  const hasFullUpdate = permissions.includes('task:update') || permissions.includes('*');
  const hasStatusUpdate = permissions.includes('task:update:status') || permissions.includes('*');
  const hasProgressUpdate = permissions.includes('task:update:progress') || permissions.includes('task:update') || permissions.includes('*');

  // Content fields are locked while task is in PM planning phase
  const locked = isTaskLocked(task);
  const CONTENT_FIELDS = ['title', 'description', 'acceptance_criteria', 'priority', 'complexity', 'tags', 'metadata', 'assigned_agent_id', 'assigned_user_id', 'recommended_model'];
  const tryingContentEdit = CONTENT_FIELDS.some(f => req.body[f] !== undefined);
  if (locked && tryingContentEdit && !permissions.includes('*')) {
    return res.status(409).json({
      error: 'Task is locked in planning phase. Content cannot be edited until PM and human have approved.',
      is_locked: true,
    });
  }

  const allowed = {};

  // PM/human can update everything (when not locked, or when human overrides)
  if (hasFullUpdate) {
    const { title, description, acceptance_criteria, priority, complexity, auto_complete, tags, metadata, assigned_agent_id, assigned_user_id, recommended_model } = req.body;
    if (title !== undefined) allowed.title = title;
    if (description !== undefined) allowed.description = description;
    if (acceptance_criteria !== undefined) allowed.acceptance_criteria = acceptance_criteria;
    if (priority !== undefined) allowed.priority = priority;
    if (complexity !== undefined) allowed.complexity = complexity;
    if (auto_complete !== undefined) allowed.auto_complete = auto_complete ? 1 : 0;
    if (tags !== undefined) allowed.tags = JSON.stringify(tags);
    if (metadata !== undefined) allowed.metadata = JSON.stringify(metadata);
    if (assigned_agent_id !== undefined) allowed.assigned_agent_id = assigned_agent_id;
    if (assigned_user_id !== undefined) allowed.assigned_user_id = assigned_user_id;
    if (assigned_agent_id === null) allowed.allowed_effects = null;
    if (recommended_model !== undefined) allowed.recommended_model = recommended_model;
  }

  // All agents with update:status or progress
  const { progress } = req.body;
  if (progress !== undefined && hasProgressUpdate) {
    allowed.progress = Math.min(100, Math.max(0, parseInt(progress)));
  }

  if (Object.keys(allowed).length === 0) {
    return res.status(400).json({ error: 'No updatable fields provided' });
  }

  const setClauses = Object.keys(allowed).map(k => `${k} = ?`).join(', ');
  db.prepare(`UPDATE tasks SET ${setClauses} WHERE id = ?`).run(...Object.values(allowed), task.id);

  const agentId = agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(agent.id) ? agent.id : null;
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agentId, 'updated', `Fields updated: ${Object.keys(allowed).join(', ')}`);

  if (allowed.assigned_user_id && allowed.assigned_user_id !== task.assigned_user_id) {
    logAssignedUser(db, task, allowed.assigned_user_id, agentId, req.user?.sub);
  }

  // Assignment bookkeeping. Planning is the ONE capability that still dispatches
  // straight off the dropdown: its runner is a conversation the human is already
  // in the middle of (every other triggerRunner call in this file continues that
  // same conversation — answering a question, resolving a split), and it has
  // nothing to configure, since its whole tool set is internal. Every other
  // capability now waits for an explicit POST /:id/start, so a human can review
  // the agent and the effects it may perform before anything runs or spends money.
  //
  // Reassigning also refreshes the enabled effects: the set is intersected with
  // what the NEW capability can actually do, so moving a task from Coder to Tester
  // silently drops pr_create/pr_merge rather than leaving a stale grant behind.
  let shouldTrigger = false;
  if (req.body.assigned_agent_id !== undefined) {
    const newAgentId = req.body.assigned_agent_id;
    const capabilities = getAgentCapabilities(newAgentId, db);

    const existing = enabledList(db.prepare('SELECT allowed_effects FROM tasks WHERE id = ?').get(task.id));
    if (existing) {
      const permitted = capabilities.flatMap(c => capabilityActions(c));
      const refreshed = existing.filter(e => permitted.includes(e));
      if (refreshed.length !== existing.length) {
        db.prepare('UPDATE tasks SET allowed_effects = ? WHERE id = ?').run(JSON.stringify(refreshed), task.id);
        db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
          .run(uuidv4(), task.id, agentId, 'note',
            `Enabled actions refreshed for the new assignee — dropped: ${existing.filter(e => !permitted.includes(e)).join(', ')}`);
      }
    }

    if (task.column_id === 'col_backlog' && capabilities.includes('perm_planning') && !task.pm_approval_status) {
      db.prepare(`UPDATE tasks SET pm_approval_status = 'pending' WHERE id = ?`).run(task.id);
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
        .run(uuidv4(), task.id, agentId, 'pm_review_requested', 'PM review automatically requested on assignment');
      shouldTrigger = true;
    }
  }

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  const fmtUpdated = fmt(updated);
  res.json(fmtUpdated);
  broadcast('task_updated', { task: fmtUpdated });

  if (shouldTrigger) triggerRunner(task.id);
});

// GET /tasks/:id/start-options — what the Start dialog needs: the effects this
// task's assigned capability can perform, and the selection to pre-tick. Returns
// the already-configured set when there is one, so reopening the dialog shows
// what was chosen last rather than resetting to defaults.
router.get('/:id/start-options', attachAgent, (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });
  if (!task.assigned_agent_id) return res.json({ available: [], selected: [], capability: null, runnable: false });

  const capabilities = getAgentCapabilities(task.assigned_agent_id, db);
  const capability = capabilities.find(c => c.startsWith('perm_')) || null;
  if (!capability) return res.json({ available: [], selected: [], capability: null, runnable: false });

  const available = capabilityActions(capability);
  const configured = enabledList(task);
  const selected = configured
    || defaultEnabledFor(capability, runModeOf(db, task), { autoComplete: !!task.auto_complete });

  res.json({
    capability,
    available,
    selected: selected.filter(e => available.includes(e)),
    // Planning dispatches off the dropdown and has nothing to configure, so the
    // Start button is for every other capability.
    runnable: capability !== 'perm_planning',
  });
});

// POST /tasks/:id/start — configure and run. This is the explicit replacement for
// the old assign-a-dropdown-and-it-runs behaviour: nothing dispatches until a human
// has seen which agent will run and which effects it may actually perform.
router.post('/:id/start', requirePermission('task:create'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const { assigned_agent_id, allowed_effects } = req.body;
  const agentId = assigned_agent_id !== undefined ? assigned_agent_id : task.assigned_agent_id;
  if (!agentId) return res.status(400).json({ error: 'A task needs an assigned agent before it can be started' });
  const working = workingAgent(task, db);
  if (working) return res.status(409).json({ error: `${working} is already working on this task.` });

  const agentRow = db.prepare('SELECT id, active FROM agents WHERE id = ?').get(agentId);
  if (!agentRow) return res.status(400).json({ error: 'Unknown agent' });
  if (!agentRow.active) return res.status(400).json({ error: 'That agent is not active' });

  const capabilities = getAgentCapabilities(agentId, db);
  const capability = capabilities.find(c => c.startsWith('perm_'));
  if (!capability) return res.status(400).json({ error: 'That agent has no capability to run with' });

  if (!canAgentBeInColumn(agentId, task.column_id, db)) {
    return res.status(400).json({ error: 'That agent does not have access to this column' });
  }

  // The selection can only ever narrow what the capability is already able to do —
  // the registry stays the outer bound, so a request can't grant an effect the
  // capability has no business performing.
  const permitted = capabilityActions(capability);
  let effects = Array.isArray(allowed_effects)
    ? allowed_effects
    : defaultEnabledFor(capability, runModeOf(db, task), { autoComplete: !!task.auto_complete });
  const unknown = effects.filter(e => !permitted.includes(e));
  if (unknown.length) {
    return res.status(400).json({ error: `${capability} cannot perform: ${unknown.join(', ')}. Allowed: ${permitted.join(', ')}` });
  }

  db.prepare('UPDATE tasks SET assigned_agent_id = ?, assigned_user_id = NULL, allowed_effects = ? WHERE id = ?')
    .run(agentId, JSON.stringify(effects), task.id);

  const actor = req.agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(req.agent.id) ? req.agent.id : null;
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, actor, 'task_started',
      `Started with ${capability} — enabled actions: ${effects.length ? effects.join(', ') : 'none'}`);

  const updated = fmt(db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id));
  res.json(updated);
  broadcast('task_updated', { task: updated });

  triggerRunner(task.id);
});

// POST /tasks/:id/stop — a person stops the agent working on the task
router.post('/:id/stop', requirePermission('task:update'), async (req, res, next) => {
  try {
    if (req.agent.id !== 'human') return res.status(403).json({ error: 'Only a person can stop an agent' });
    const db = getDb();
    if (!db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Task not found' });
    if (!isRunning(req.params.id)) return res.status(409).json({ error: 'No agent is working on this task' });
    await stopRun(req.params.id, req.user ? userName(db, req.user.sub) : 'a person');
    res.json(fmt(db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id)));
  } catch (err) {
    next(err);
  }
});

// POST /tasks/:id/move — move task to a different column
router.post('/:id/move', requirePermission('task:move'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const { column_id, message } = req.body;
  if (!column_id) return res.status(400).json({ error: 'column_id is required' });

  const col = db.prepare('SELECT id FROM columns WHERE id = ?').get(column_id);
  if (!col) return res.status(400).json({ error: 'Invalid column_id' });

  // Locked tasks cannot move until PM + human both approve — humans can always override
  const agentIdHeader = req.headers['x-agent-id'];
  if (isTaskLocked(task) && agentIdHeader !== 'human') {
    return res.status(409).json({
      error: 'Task is locked in planning phase. Complete PM review and human sign-off before moving.',
      is_locked: true,
      pm_approved: task.pm_approval_status === 'approved',
      human_approved: task.human_approval_status === 'approved',
    });
  }

  const working = workingAgent(task, db);
  if (working) return res.status(409).json({ error: `${working} is working on this task. Stop it before you move the task.` });

  const fromColumn = task.column_id;
  db.prepare('UPDATE tasks SET column_id = ? WHERE id = ?').run(column_id, task.id);

  const agentId = req.agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(req.agent.id) ? req.agent.id : null;
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agentId, 'moved', fromColumn, column_id, message || `Moved by ${req.agent?.name || req.agent?.role || 'unknown'}`);
  settleOwner(db, task.id, fromColumn);
  const movedTo = db.prepare('SELECT assigned_user_id FROM tasks WHERE id = ?').get(task.id).assigned_user_id;
  if (movedTo && movedTo !== task.assigned_user_id && movedTo !== req.user?.sub) {
    createNotification(movedTo, 'task_assigned', 'Task sent back to you', `"${task.title}"`, `?task=${task.id}`);
  }

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);

  // Column moves do NOT trigger runners. A move just relocates the task;
  // work starts through POST /:id/start, and planning when the Planner is assigned.

  const fmtUpdated = fmt(updated);
  res.json(fmtUpdated);
  broadcast('task_updated', { task: fmtUpdated });
});

// POST /tasks/:id/toggle_checklist_item — human manually checks/unchecks a checklist item
router.post('/:id/toggle_checklist_item', requirePermission('task:update'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const checklist = JSON.parse(task.pm_checklist || '[]');
  const { index } = req.body;

  if (typeof index !== 'number' || index < 0 || index >= checklist.length) {
    return res.status(400).json({ error: 'Invalid checklist index' });
  }

  const nowResolved = !checklist[index].resolved;
  checklist[index] = { ...checklist[index], resolved: nowResolved, manuallyResolved: nowResolved || undefined };
  db.prepare('UPDATE tasks SET pm_checklist = ? WHERE id = ?').run(JSON.stringify(checklist), task.id);

  const agentId = req.agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(req.agent.id) ? req.agent.id : null;
  const item = checklist[index];
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agentId, 'updated',
      `Checklist: "${item.item}" manually ${item.resolved ? 'checked' : 'unchecked'}`);

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  const fmtUpdated = { ...fmt(updated), pm_checklist: checklist };
  res.json(fmtUpdated);
  broadcast('task_updated', { task: fmtUpdated });

  // Trigger PM to re-evaluate, but only if PM is actively reviewing and not waiting for human to answer
  if (task.pm_approval_status && task.pm_approval_status !== 'approved' && !updated.pm_pending_question) {
    triggerRunner(task.id);
  }
});

// POST /tasks/:id/log — add a log entry
router.post('/:id/log', requirePermission('task:log'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const { action = 'note', message } = req.body;
  if (!message) return res.status(400).json({ error: 'message is required' });

  const agentId = req.agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(req.agent.id) ? req.agent.id : null;
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agentId, action, message);

  res.json({ ok: true });
});

// POST /tasks/:id/request_human — flag task for human action
router.post('/:id/request_human', requirePermission('task:request_human'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const { reason } = req.body;
  const fromColumn = task.column_id;

  db.prepare(`UPDATE tasks SET column_id = 'col_humanaction', requires_human_action = 1, human_action_reason = ? WHERE id = ?`)
    .run(reason || 'Human action required', task.id);

  const agentId = req.agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(req.agent.id) ? req.agent.id : null;
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agentId, 'human_action_requested', fromColumn, 'col_humanaction', reason || 'Human action required');

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  res.json({ ok: true, message: 'Task flagged for human action' });
  broadcast('task_updated', { task: fmt(updated) });
  notifyHumanActionMembers(db, task.id, reason || 'Human action required').catch(() => {});
});

// POST /tasks/:id/approve_pr — human approves the PR, moves task to Verifying
router.post('/:id/approve_pr', requirePermission('task:approve'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });
  if (task.column_id !== 'col_humanaction') return res.status(400).json({ error: 'Task is not in Human Action' });
  if (!task.pr_url) return res.status(400).json({ error: 'No PR URL on this task' });

  db.prepare(`UPDATE tasks SET column_id = 'col_verifying', requires_human_action = 0, human_action_reason = NULL WHERE id = ?`)
    .run(task.id);

  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, null, 'pr_approved', 'col_humanaction', 'col_verifying', `PR approved, moved to Verifying`);
  settleOwner(db, task.id, 'col_humanaction');

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  const fmtUpdated = fmt(updated);
  res.json(fmtUpdated);
  broadcast('task_updated', { task: fmtUpdated });
});

// GET /tasks/:id/check_pr — check GitHub; if merged, auto-advance to Verifying
router.get('/:id/check_pr', requirePermission('task:approve'), async (req, res, next) => {
  try {
    const db = getDb();
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!task.pr_url) return res.json({ merged: false });

    const prMatch = task.pr_url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
    if (!prMatch) return res.json({ merged: false });

    const [, owner, repo, prNumber] = prMatch;
    const headers = { 'User-Agent': 'AutoKan', 'Accept': 'application/vnd.github.v3+json' };
    if (process.env.GITHUB_TOKEN) headers['Authorization'] = `token ${process.env.GITHUB_TOKEN}`;

    let prData = null;
    try {
      const resp = await fetch(`https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`, { headers });
      if (resp.ok) prData = await resp.json();
    } catch { /* network error — treat as not merged */ }

    if (!prData || !prData.merged_at) return res.json({ merged: false });

    // Always record the pr_approved event so the UI knows not to re-check on future opens
    const alreadyLogged = db.prepare(`SELECT id FROM task_logs WHERE task_id = ? AND action = 'pr_approved'`).get(task.id);
    if (!alreadyLogged) {
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(uuidv4(), task.id, null, 'pr_approved', task.column_id, 'col_verifying', 'PR merged on GitHub');
    }

    if (task.column_id === 'col_humanaction') {
      db.prepare(`UPDATE tasks SET column_id = 'col_verifying', requires_human_action = 0, human_action_reason = NULL WHERE id = ?`)
        .run(task.id);
      settleOwner(db, task.id, 'col_humanaction');
    }

    const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
    const fmtUpdated = fmt(updated);
    res.json({ merged: true, task: fmtUpdated });
    broadcast('task_updated', { task: fmtUpdated });
  } catch (err) {
    next(err);
  }
});

// POST /tasks/:id/sync_github — poll GitHub for PR status, comments, and CI results.
// Body: { manual: true } when triggered by the sync button (shorter cooldown).
// Cooldown: 24 h for auto-sync on task open; NOTIFICATION_DEDUP_SECONDS for manual button.
router.post('/:id/sync_github', requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });

    const getLogs = () => db.prepare(`
      SELECT tl.*, a.name as agent_name, a.role as agent_role
      FROM task_logs tl LEFT JOIN agents a ON tl.agent_id = a.id
      WHERE tl.task_id = ? ORDER BY tl.created_at ASC
    `).all(task.id);

    if (!task.pr_url) return res.json({ added: 0, synced_at: null, logs: getLogs() });

    const prMatch = task.pr_url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
    if (!prMatch) return res.json({ added: 0, synced_at: null, logs: getLogs() });

    const [, owner, repo, prNumber] = prMatch;
    let metadata = {};
    try { metadata = JSON.parse(task.metadata || '{}'); } catch {}

    // Cooldown — shared variable with notification dedup
    const isManual = !!req.body?.manual;
    const dedupSeconds = process.env.NOTIFICATION_DEDUP_SECONDS !== undefined
      ? parseInt(process.env.NOTIFICATION_DEDUP_SECONDS, 10)
      : process.env.NODE_ENV === 'production' ? 300 : 30;
    const AUTO_COOLDOWN_SECONDS = 86400; // 24 h
    const cooldown = isManual ? dedupSeconds : AUTO_COOLDOWN_SECONDS;

    if (metadata.github_synced_at) {
      const secsSince = (Date.now() - new Date(metadata.github_synced_at).getTime()) / 1000;
      if (secsSince < cooldown) {
        return res.json({ added: 0, skipped: true, synced_at: metadata.github_synced_at, logs: getLogs() });
      }
    }

    const since = metadata.github_synced_at || task.created_at;
    const sinceDate = new Date(since);
    const sinceIso = sinceDate.toISOString();

    const ghHeaders = { 'User-Agent': 'AutoKan', 'Accept': 'application/vnd.github.v3+json' };
    if (process.env.GITHUB_TOKEN) ghHeaders['Authorization'] = `token ${process.env.GITHUB_TOKEN}`;

    const ghGet = async (path) => {
      try {
        const resp = await fetch(`https://api.github.com${path}`, { headers: ghHeaders });
        if (!resp.ok) return null;
        return resp.json();
      } catch { return null; }
    };

    let added = 0;
    let merged = false;

    // 1. PR status — check if merged, auto-advance task if needed
    const prData = await ghGet(`/repos/${owner}/${repo}/pulls/${prNumber}`);
    if (prData?.merged_at) {
      merged = true;
      const alreadyLogged = db.prepare(`SELECT id FROM task_logs WHERE task_id = ? AND action = 'pr_approved'`).get(task.id);
      if (!alreadyLogged) {
        db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, NULL, ?, ?, ?, ?)`)
          .run(uuidv4(), task.id, 'pr_approved', task.column_id, 'col_verifying', 'PR merged on GitHub');
        added++;
      }
      if (task.column_id === 'col_humanaction') {
        db.prepare(`UPDATE tasks SET column_id = 'col_verifying', requires_human_action = 0, human_action_reason = NULL WHERE id = ?`)
          .run(task.id);
        settleOwner(db, task.id, 'col_humanaction');
        const advanced = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
        broadcast('task_updated', { task: fmt(advanced) });
      }
    }

    // 2. Comments — collect unique commenters across thread, reviews, and inline comments.
    //    Collapsed into one activity entry per sync to avoid log spam.
    const commenters = new Set();

    const threadComments = await ghGet(`/repos/${owner}/${repo}/issues/${prNumber}/comments?since=${sinceIso}&per_page=50`);
    if (Array.isArray(threadComments)) {
      for (const c of threadComments) {
        if (new Date(c.created_at) <= sinceDate) continue;
        if (c.user?.login) commenters.add(c.user.login);
      }
    }

    const reviews = await ghGet(`/repos/${owner}/${repo}/pulls/${prNumber}/reviews?per_page=50`);
    if (Array.isArray(reviews)) {
      for (const r of reviews) {
        if (r.state === 'PENDING') continue;
        if (new Date(r.submitted_at) <= sinceDate) continue;
        if (r.user?.login) commenters.add(r.user.login);
      }
    }

    const inlineComments = await ghGet(`/repos/${owner}/${repo}/pulls/${prNumber}/comments?since=${sinceIso}&per_page=50`);
    if (Array.isArray(inlineComments)) {
      for (const c of inlineComments) {
        if (new Date(c.created_at) <= sinceDate) continue;
        if (c.user?.login) commenters.add(c.user.login);
      }
    }

    if (commenters.size > 0) {
      const names = [...commenters];
      const who = names.length === 1
        ? `@${names[0]}`
        : names.length === 2
          ? `@${names[0]}, @${names[1]}`
          : `@${names[0]}, @${names[1]} and ${names.length - 2} other${names.length - 2 > 1 ? 's' : ''}`;
      db.prepare('INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, NULL, ?, ?)')
        .run(uuidv4(), task.id, 'github_comment', `GitHub: ${who} commented on the PR`);
      added++;
    }

    // 3. CI check runs — one activity entry per completed run, deduped by run name+conclusion
    if (prData?.head?.sha) {
      const runsData = await ghGet(`/repos/${owner}/${repo}/commits/${prData.head.sha}/check-runs?per_page=50`);
      if (Array.isArray(runsData?.check_runs)) {
        const existingCiMessages = db.prepare(
          "SELECT message FROM task_logs WHERE task_id = ? AND action = 'github_ci'"
        ).all(task.id).map(l => l.message);

        for (const run of runsData.check_runs) {
          if (run.status !== 'completed') continue;
          if (new Date(run.completed_at) <= sinceDate) continue;
          const name = run.name || 'CI check';
          const conclusion = run.conclusion || 'unknown';
          const label = conclusion === 'success' ? 'passed' : conclusion === 'failure' ? 'failed' : conclusion;
          const message = `GitHub CI: "${name}" ${label}`;
          if (existingCiMessages.includes(message)) continue;
          db.prepare('INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, NULL, ?, ?)')
            .run(uuidv4(), task.id, 'github_ci', message);
          added++;
        }
      }
    }

    const syncedAt = new Date().toISOString();
    metadata.github_synced_at = syncedAt;
    db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), task.id);

    const updatedTask = merged ? fmt(db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id)) : null;
    res.json({ added, synced_at: syncedAt, merged, logs: getLogs(), ...(updatedTask ? { task: updatedTask } : {}) });
  } catch (err) {
    next(err);
  }
});

// POST /tasks/:id/pm_question — PM posts a clarifying question
router.post('/:id/pm_question', requirePermission('task:update'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const { question } = req.body;
  if (!question) return res.status(400).json({ error: 'question is required' });

  db.prepare(`UPDATE tasks SET pm_approval_status = 'questioning', pm_pending_question = ? WHERE id = ?`)
    .run(question, task.id);

  const agentId = req.agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(req.agent.id) ? req.agent.id : null;
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agentId, 'pm_question', question);

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  const fmtUpdated = fmt(updated);
  res.json(fmtUpdated);
  broadcast('task_updated', { task: fmtUpdated });
});

// POST /tasks/:id/answer — human answers PM's pending question
router.post('/:id/answer', requirePermission('task:update'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  if (!task.pm_pending_question) {
    return res.status(400).json({ error: 'No pending question from PM' });
  }

  const { answer } = req.body;
  if (!answer) return res.status(400).json({ error: 'answer is required' });

  // Clear pending question, keep status as 'questioning' (PM will read and decide next)
  db.prepare(`UPDATE tasks SET pm_pending_question = NULL WHERE id = ?`).run(task.id);

  const agentId = req.agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(req.agent.id) ? req.agent.id : null;
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agentId, 'human_answer', answer);

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  const fmtUpdated = fmt(updated);
  res.json(fmtUpdated);
  broadcast('task_updated', { task: fmtUpdated });

  // Re-trigger PM agent to continue conversation
  triggerRunner(task.id);
});

// POST /tasks/:id/split — human accepts or declines the PM's split suggestion
router.post('/:id/split', requirePermission('task:update'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  let metadata = {};
  try { metadata = JSON.parse(task.metadata || '{}'); } catch {}
  const proposal = metadata.split_proposal;
  if (!proposal || !Array.isArray(proposal.parts) || proposal.parts.length < 2) {
    return res.status(400).json({ error: 'No split proposal on this task' });
  }

  const { accept } = req.body;
  const agentId = req.agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(req.agent.id) ? req.agent.id : null;

  // Clear the proposal either way — the decision is being made now.
  delete metadata.split_proposal;

  if (!accept) {
    // Keep as one task — clear the prompt and let the planner continue normally.
    db.prepare(`UPDATE tasks SET metadata = ?, pm_pending_question = NULL WHERE id = ?`)
      .run(JSON.stringify(metadata), task.id);
    db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
      .run(uuidv4(), task.id, agentId, 'human_answer', 'Keep this as a single task — please continue planning it as one.');
    const updated = fmt(db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id));
    res.json({ task: updated, created: [] });
    broadcast('task_updated', { task: updated });
    triggerRunner(task.id);
    return;
  }

  // Accept — the first part stays as this task; the rest become Backlog drafts
  // with a title but no description ("needs attention") for the human to flesh out.
  const [first, ...rest] = proposal.parts;
  const insert = db.prepare(`
    INSERT INTO tasks (id, title, description, column_id, project_id, priority, complexity, pm_approval_status, metadata)
    VALUES (?, ?, '', 'col_backlog', ?, ?, ?, NULL, '{}')
  `);
  const created = [];
  for (const part of rest) {
    const newId = 'task_' + uuidv4().replace(/-/g, '').slice(0, 12);
    insert.run(newId, part.title, task.project_id, task.priority || 'medium', task.complexity || 'medium');
    db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, to_column, message) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(uuidv4(), newId, agentId, 'created', 'col_backlog', `Split from "${task.title}" — add a description to start planning.`);
    created.push(fmt(db.prepare('SELECT * FROM tasks WHERE id = ?').get(newId)));
  }

  // Original becomes Part 1 — retitle it to that part (so it no longer reads as the
  // whole umbrella), keep its description, clear the split prompt, continue planning.
  db.prepare(`UPDATE tasks SET title = ?, metadata = ?, pm_pending_question = NULL WHERE id = ?`)
    .run(first.title, JSON.stringify(metadata), task.id);
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agentId, 'human_answer',
      `Split accepted — created ${rest.length} new draft task(s): ${rest.map(p => p.title).join('; ')}. This task was renamed to "${first.title}" and now covers only that scope. Please continue planning just that.`);

  const updated = fmt(db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id));
  res.json({ task: updated, created });
  broadcast('task_updated', { task: updated });
  for (const ct of created) {
    broadcast('task_updated', { task: ct });
  }
  triggerRunner(task.id);
});

// POST /tasks/:id/abandon — human accepts or declines the PM's out-of-scope suggestion
router.post('/:id/abandon', requirePermission('task:update'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  let metadata = {};
  try { metadata = JSON.parse(task.metadata || '{}'); } catch {}
  const proposal = metadata.abandon_proposal;
  if (!proposal) return res.status(400).json({ error: 'No abandon proposal on this task' });

  const { accept } = req.body;
  const agentId = req.agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(req.agent.id) ? req.agent.id : null;

  // Clear the proposal either way — the decision is being made now.
  delete metadata.abandon_proposal;

  if (!accept) {
    // It does belong — clear the prompt and let the planner continue normally.
    db.prepare(`UPDATE tasks SET metadata = ?, pm_pending_question = NULL WHERE id = ?`)
      .run(JSON.stringify(metadata), task.id);
    db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
      .run(uuidv4(), task.id, agentId, 'human_answer', 'This does belong on this board — please continue planning it.');
    const updated = fmt(db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id));
    res.json({ task: updated, archived: false });
    broadcast('task_updated', { task: updated });
    triggerRunner(task.id);
    return;
  }

  // Abandon — archive the task with the planner's reason (recoverable via unarchive).
  const reason = proposal.reason || 'Abandoned — out of scope for this board';
  db.prepare(`UPDATE tasks SET archived_at = CURRENT_TIMESTAMP, metadata = ?, pm_pending_question = NULL WHERE id = ?`)
    .run(JSON.stringify(metadata), task.id);
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agentId, 'archived', `Abandoned — ${reason}`);

  res.json({ archived: true, id: task.id });
  broadcast('task_archived', { id: task.id });
});

// POST /tasks/:id/request_pm_review — request PM review (human initiates)
router.post('/:id/request_pm_review', requirePermission('task:update'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  if (task.column_id !== 'col_backlog') {
    return res.status(400).json({ error: 'PM review can only be requested in Backlog' });
  }

  db.prepare(`UPDATE tasks SET pm_approval_status = 'pending' WHERE id = ?`).run(task.id);

  const agentId = req.agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(req.agent.id) ? req.agent.id : null;
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agentId, 'pm_review_requested', 'PM review requested');

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  const fmtUpdated = fmt(updated);
  res.json(fmtUpdated);
  broadcast('task_updated', { task: fmtUpdated });
});

// POST /tasks/:id/pm_review — PM submits review
router.post('/:id/pm_review', requirePermission('task:update'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const { comment, approved } = req.body;
  if (approved === undefined) return res.status(400).json({ error: 'approved field is required' });

  const status = approved ? 'approved' : 'rejected';
  db.prepare(`UPDATE tasks SET pm_approval_status = ?, pm_review_comment = ?, pm_review_date = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(status, comment || null, task.id);

  const agentId = req.agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(req.agent.id) ? req.agent.id : null;
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agentId, 'pm_reviewed', `PM review: ${approved ? 'approved' : 'rejected'} - ${comment || ''}`);

  if (agentId) {
    db.prepare(`INSERT INTO task_approvals (id, task_id, approver_id, approval_type, status, comment) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(uuidv4(), task.id, agentId, 'pm_review', status, comment || null);
  }

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  const fmtUpdated = fmt(updated);
  res.json(fmtUpdated);
  broadcast('task_updated', { task: fmtUpdated });
});

// POST /tasks/:id/approve — human approves task
router.post('/:id/approve', requirePermission('task:update'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  if (!task.pm_approval_status) {
    return res.status(400).json({ error: 'PM review must be requested before human approval' });
  }

  if (task.pm_approval_status !== 'approved') {
    return res.status(400).json({ error: 'PM must approve before human approval' });
  }

  const { comment } = req.body;
  // Human sign-off is the reset point for the planning checklist/progress bar —
  // it's done its job (drove the PM's questioning) and the task is unlocked now.
  db.prepare(`UPDATE tasks SET human_approval_status = 'approved', human_review_comment = ?, human_review_date = CURRENT_TIMESTAMP, pm_checklist = NULL WHERE id = ?`)
    .run(comment || null, task.id);

  const agentId = req.agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(req.agent.id) ? req.agent.id : null;
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agentId, 'human_approved', `Human approval granted - ${comment || ''}`);

  // Only insert to task_approvals if there's a valid agent_id
  if (agentId) {
    db.prepare(`INSERT INTO task_approvals (id, task_id, approver_id, approval_type, status, comment) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(uuidv4(), task.id, agentId, 'human_approval', 'approved', comment || null);
  }

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  const fmtUpdated = fmt(updated);
  res.json(fmtUpdated);
  broadcast('task_updated', { task: fmtUpdated });
});

// POST /tasks/:id/reject — human rejects task
router.post('/:id/reject', requirePermission('task:update'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const { comment } = req.body;
  if (!comment) return res.status(400).json({ error: 'comment is required for rejection' });

  db.prepare(`UPDATE tasks SET human_approval_status = 'rejected', human_review_comment = ?, human_review_date = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(comment, task.id);

  const agentId = req.agent && db.prepare('SELECT id FROM agents WHERE id = ?').get(req.agent.id) ? req.agent.id : null;
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agentId, 'human_rejected', `Human rejection: ${comment}`);

  if (agentId) {
    db.prepare(`INSERT INTO task_approvals (id, task_id, approver_id, approval_type, status, comment) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(uuidv4(), task.id, agentId, 'human_approval', 'rejected', comment);
  }

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  const fmtUpdated = fmt(updated);
  res.json(fmtUpdated);
  broadcast('task_updated', { task: fmtUpdated });
});

// POST /tasks/:id/archive — archive a task (human only)
router.post('/:id/archive', attachAgent, (req, res) => {
  if (req.agent?.id !== 'human') return res.status(403).json({ error: 'Only humans can archive tasks' });
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  db.prepare('UPDATE tasks SET archived_at = CURRENT_TIMESTAMP WHERE id = ?').run(task.id);
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, null, 'archived', 'Task archived by human');

  res.json({ ok: true });
  broadcast('task_archived', { id: task.id });
});

// POST /tasks/:id/unarchive — restore an archived task (human only)
router.post('/:id/unarchive', attachAgent, (req, res) => {
  if (req.agent?.id !== 'human') return res.status(403).json({ error: 'Only humans can unarchive tasks' });
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  db.prepare('UPDATE tasks SET archived_at = NULL WHERE id = ?').run(task.id);
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, null, 'updated', 'Task restored from archive by human');

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  const fmtUpdated = fmt(updated);
  res.json(fmtUpdated);
  broadcast('task_updated', { task: fmtUpdated });
});

// POST /tasks/:id/bypass_pm — human overrides PM lock and unlocks the task
router.post('/:id/bypass_pm', attachAgent, (req, res) => {
  if (req.agent?.id !== 'human') return res.status(403).json({ error: 'Only humans can bypass PM checks' });
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  db.prepare(`
    UPDATE tasks
    SET pm_approval_status = 'approved', human_approval_status = 'approved',
        pm_review_comment = 'Bypassed by human override',
        pm_review_date = CURRENT_TIMESTAMP, human_review_date = CURRENT_TIMESTAMP,
        pm_pending_question = NULL, pm_checklist = NULL
    WHERE id = ?
  `).run(task.id);

  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, null, 'pm_bypassed', 'PM planning checks bypassed by human override');

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  const fmtUpdated = { ...fmt(updated), is_locked: false };
  res.json(fmtUpdated);
  broadcast('task_updated', { task: fmtUpdated });
});

// POST /tasks/:id/save_client_context — append context to client.md and clear the draft.
// Body: { text } — the (possibly human-edited) text to save. Falls back to pm_client_context_draft.
router.post('/:id/save_client_context', requirePermission('task:update'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const textToSave = (req.body.text || task.pm_client_context_draft || '').trim();
  if (!textToSave) return res.status(400).json({ error: 'No context to save' });
  if (textToSave.length > 2000) return res.status(400).json({ error: 'Context must be 2000 characters or less' });

  const project = task.project_id ? db.prepare('SELECT subscription_id FROM projects WHERE id = ?').get(task.project_id) : null;
  if (!project?.subscription_id) {
    return res.status(400).json({ error: 'Task has no associated project or subscription' });
  }

  const clientMdPath = path.join(PROJECT_ROOT, 'instructions', project.subscription_id, task.project_id, 'client.md');

  let existing = '';
  if (fs.existsSync(clientMdPath)) {
    existing = fs.readFileSync(clientMdPath, 'utf8');
  } else {
    fs.mkdirSync(path.dirname(clientMdPath), { recursive: true });
    existing = '# Client Context\n\nAdd client-specific information here.\n';
  }

  const date = new Date().toISOString().slice(0, 10);
  const section = `\n\n## ${date}\n\n> Added from planning: *${task.title}*\n\n${textToSave}\n`;
  fs.writeFileSync(clientMdPath, existing.trimEnd() + section, 'utf8');

  db.prepare('UPDATE tasks SET pm_client_context_draft = NULL WHERE id = ?').run(task.id);

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  const fmtUpdated = fmt(updated);
  res.json(fmtUpdated);
  broadcast('task_updated', { task: fmtUpdated });
});

// POST /tasks/:id/dismiss_client_context — discard PM's context draft without saving
router.post('/:id/dismiss_client_context', requirePermission('task:update'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  db.prepare('UPDATE tasks SET pm_client_context_draft = NULL WHERE id = ?').run(task.id);

  const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
  const fmtUpdated = fmt(updated);
  res.json(fmtUpdated);
  broadcast('task_updated', { task: fmtUpdated });
});

// DELETE /tasks/:id
router.delete('/:id', requirePermission('task:delete'), (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  if (task.human_approval_status === 'approved') {
    return res.status(409).json({
      error: 'Task has been through the approval pipeline — archive it instead to preserve history.',
      has_dependencies: true,
    });
  }

  db.prepare('DELETE FROM tasks WHERE id = ?').run(req.params.id);
  res.json({ ok: true, deleted: true });
  broadcast('task_deleted', { id: req.params.id });
});

// ── Task Comments ────────────────────────────────────────────────────────────

// GET /api/tasks/:id/comments
router.get('/:id/comments', attachAgent, (req, res) => {
  const db = getDb();
  const task = db.prepare('SELECT id FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const comments = db.prepare(`
    SELECT tc.id, tc.task_id, tc.user_id, tc.content, tc.created_at, tc.updated_at,
           u.first_name, u.last_name, u.picture, u.email
    FROM task_comments tc
    JOIN users u ON tc.user_id = u.id
    WHERE tc.task_id = ?
    ORDER BY tc.created_at ASC
  `).all(req.params.id);

  res.json(comments);
});

// POST /api/tasks/:id/comments
router.post('/:id/comments', requireAuth, (req, res) => {
  const { content } = req.body;
  if (!content || !content.trim()) {
    return res.status(400).json({ error: 'Comment content is required' });
  }

  const db = getDb();
  const task = db.prepare('SELECT id, title FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const id = 'cmt_' + uuidv4().replace(/-/g, '').slice(0, 12);
  db.prepare(`
    INSERT INTO task_comments (id, task_id, user_id, content) VALUES (?, ?, ?, ?)
  `).run(id, req.params.id, req.user.sub, content.trim());

  const comment = db.prepare(`
    SELECT tc.id, tc.task_id, tc.user_id, tc.content, tc.created_at, tc.updated_at,
           u.first_name, u.last_name, u.picture, u.email
    FROM task_comments tc
    JOIN users u ON tc.user_id = u.id
    WHERE tc.id = ?
  `).get(id);

  // Parse @[Name](user_id) mentions and send email notifications (fire-and-forget)
  const mentionRegex = /@\[([^\]]+)\]\(([^)]+)\)/g;
  const mentionedUserIds = new Set();
  let match;
  while ((match = mentionRegex.exec(content)) !== null) {
    const userId = match[2];
    mentionedUserIds.add(userId);
  }

  if (mentionedUserIds.size > 0) {
    const commenterName = `${comment.first_name || ''} ${comment.last_name || ''}`.trim() || comment.email;
    const excerpt = content.replace(/@\[([^\]]+)\]\([^)]+\)/g, '@$1').slice(0, 200);
    for (const userId of mentionedUserIds) {
      if (userId === req.user.sub) continue; // don't notify yourself
      const mentionedUser = db.prepare('SELECT email, notifications_email FROM users WHERE id = ?').get(userId);
      if (!mentionedUser) continue;

      const { delivered, deduplicated } = createNotification(
        userId,
        'mention',
        `${commenterName} mentioned you in "${task.title}"`,
        excerpt,
        `?task=${task.id}`
      );

      if (deduplicated) {
        console.log(`[mention] Skipped — already notified ${userId} about task ${task.id} within 5 min`);
      } else if (delivered) {
        console.log(`[mention] In-app notification delivered to ${userId}`);
      } else if (mentionedUser.notifications_email && mentionedUser.email) {
        // Email fallback: user is offline and email notifications are enabled
        console.log(`[mention] User offline — sending email to ${mentionedUser.email}`);
        sendMentionEmail(mentionedUser.email, commenterName, task.title, excerpt, task.id)
          .catch(err => console.error(`[mention] Email FAILED to ${mentionedUser.email}:`, err.message));
      }
    }
  }

  res.status(201).json(comment);
});

// PATCH /api/tasks/:id/comments/:commentId
router.patch('/:id/comments/:commentId', requireAuth, (req, res) => {
  const { content } = req.body;
  if (!content || !content.trim()) {
    return res.status(400).json({ error: 'Comment content is required' });
  }

  const db = getDb();
  const comment = db.prepare('SELECT * FROM task_comments WHERE id = ? AND task_id = ?')
    .get(req.params.commentId, req.params.id);

  if (!comment) return res.status(404).json({ error: 'Comment not found' });
  if (comment.user_id !== req.user.sub) {
    return res.status(403).json({ error: 'You can only edit your own comments' });
  }

  db.prepare('UPDATE task_comments SET content = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(content.trim(), req.params.commentId);

  const updated = db.prepare(`
    SELECT tc.id, tc.task_id, tc.user_id, tc.content, tc.created_at, tc.updated_at,
           u.first_name, u.last_name, u.picture, u.email
    FROM task_comments tc
    JOIN users u ON tc.user_id = u.id
    WHERE tc.id = ?
  `).get(req.params.commentId);

  res.json(updated);
});

// DELETE /api/tasks/:id/comments/:commentId
router.delete('/:id/comments/:commentId', requireAuth, (req, res) => {
  const db = getDb();
  const comment = db.prepare('SELECT * FROM task_comments WHERE id = ? AND task_id = ?')
    .get(req.params.commentId, req.params.id);

  if (!comment) return res.status(404).json({ error: 'Comment not found' });
  if (comment.user_id !== req.user.sub) {
    return res.status(403).json({ error: 'You can only delete your own comments' });
  }

  db.prepare('DELETE FROM task_comments WHERE id = ?').run(req.params.commentId);
  res.json({ ok: true });
});

module.exports = router;
