const path = require('path');
const { getDb } = require('../db');
const { PROJECT_ROOT } = require('../utils/instructions');
const github = require('./github');
const { shouldPerform, EXTERNAL, PR_MERGE } = require('./effects');
const { isRunning, broadcastTask } = require('./runs');
const { metadataOf, patchMetadata, addLog, sendToHumanAction, sendToVerifying, sendBack } = require('./taskFlow');

const WATCH_INTERVAL_MS = 60000;
const CHECKS_START_MS = 60000;
const CAN_SETTLE_IN = ['col_humanaction', 'col_inprogress'];

const readTask = (db, taskId) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
const ownerAgent = (db, task) => db.prepare('SELECT * FROM agents WHERE id = ?').get(task.assigned_agent_id);

function repoPathOf(db, task) {
  const folder = db.prepare('SELECT client_path FROM projects WHERE id = ?').get(task.project_id)?.client_path;
  return folder ? path.join(PROJECT_ROOT, folder) : null;
}

function stillWaiting(db, task) {
  const now = readTask(db, task.id);
  return now && !now.archived_at && !isRunning(task.id) && now.pr_url === task.pr_url && CAN_SETTLE_IN.includes(now.column_id)
    && metadataOf(now).pr?.status === metadataOf(task).pr?.status ? now : null;
}

function prWasMerged(db, task, merged) {
  const metadata = metadataOf(task);
  patchMetadata(db, task.id, {
    pr: { ...metadata.pr, status: 'merged' },
    merged: { branch: merged?.target || metadata.pr?.target, commit: merged?.commit || null },
  });
  sendToVerifying(db, task, null, 'code', { action: 'pr_approved', message: 'The pull request is merged', canReview: false });
}

async function tryAutoComplete(db, task, pr, repoPath) {
  const saved = metadataOf(task).pr;
  if (saved.failed_commit === pr.head) return 'open';
  const checks = await github.readChecks(task.pr_url, pr.head, repoPath);
  if (!checks || checks.state === 'pending') return 'open';
  if (!checks.total && Date.now() - saved.opened_at < CHECKS_START_MS) return 'open';
  let current = stillWaiting(db, task);
  if (!current) return 'open';

  if (checks.state === 'failed') {
    patchMetadata(db, task.id, { pr: { ...saved, failed_commit: pr.head } });
    sendBack(db, current, ownerAgent(db, current), {
      countAs: 'pr_checks',
      action: 'checks_failed',
      what: "The pull request's own checks did not pass",
      feedback: { summary: 'The checks on the pull request failed, so it was not merged.', failed: checks.failed.map(check => [check.name, check.details].filter(Boolean).join(': ')) },
    });
    return 'open';
  }

  const merged = shouldPerform(db, current, PR_MERGE, EXTERNAL) && await github.mergePr(task.pr_url, pr.head, repoPath);
  current = stillWaiting(db, task);
  if (!current) return 'open';
  if (!merged) {
    patchMetadata(db, task.id, { pr: { ...saved, auto: false } });
    sendToHumanAction(db, current, ownerAgent(db, current), 'The pull request could not be merged automatically. Merge it by hand.');
    return 'open';
  }
  const after = await github.readPr(task.pr_url, repoPath);
  current = stillWaiting(db, task);
  if (current) prWasMerged(db, current, after?.status === 'merged' ? after : { target: pr.target });
  return 'merged';
}

async function checkPr(db, task) {
  const repoPath = repoPathOf(db, task);
  const pr = await github.readPr(task.pr_url, repoPath);
  if (!pr) return 'unknown';
  const current = stillWaiting(db, task);
  if (!current) return pr.status;
  const saved = metadataOf(current).pr;
  if (!saved && db.prepare("SELECT 1 FROM task_logs WHERE task_id = ? AND action = 'pr_approved'").get(task.id)) return pr.status;
  if (pr.status === 'merged' && saved?.status !== 'merged') prWasMerged(db, current, pr);
  if (pr.status === 'closed' && saved?.status === 'open') {
    patchMetadata(db, task.id, { pr: { ...saved, status: 'closed' } });
    sendToHumanAction(db, current, ownerAgent(db, current), 'The pull request was closed without being merged. Decide what to do with the task.');
  }
  if (pr.status === 'open' && saved?.auto && current.column_id === 'col_inprogress') return tryAutoComplete(db, current, pr, repoPath);
  return pr.status;
}

async function checkOpenPrs() {
  const db = getDb();
  const tasks = db.prepare(`
    SELECT * FROM tasks
    WHERE archived_at IS NULL AND pr_url LIKE 'https://github.com/%' AND json_extract(metadata, '$.pr.status') = 'open'
      AND column_id IN (${CAN_SETTLE_IN.map(() => '?').join(', ')})
  `).all(...CAN_SETTLE_IN);
  for (const task of tasks) {
    if (isRunning(task.id)) continue;
    try { await checkPr(db, task); } catch (err) { console.error(`[PullRequests][${task.id}]`, err.message); }
  }
}

function watchPrs() {
  let busy = false;
  return setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await checkOpenPrs(); } catch (err) { console.error('[PullRequests]', err.message); } finally { busy = false; }
  }, WATCH_INTERVAL_MS);
}

function waitForChecks(db, task, agent) {
  addLog(db, task.id, agent.id, 'note', "The pull request is merged by itself when its own checks have passed.");
  broadcastTask(db, task.id);
}

module.exports = { checkPr, checkOpenPrs, watchPrs, prWasMerged, waitForChecks };
