const { execFileSync } = require('child_process');
const github = require('./github');
const { waitForChecks } = require('./pullRequests');
const { shouldPerform, countsAsPerformed, recordEffect, runModeOf, BENCHMARK, EXTERNAL, GIT_PUSH, PR_CREATE, PR_MERGE } = require('./effects');
const { isStopped } = require('./aiClient');
const { taskBranch, isOnRemote } = require('./gitWorkspace');
const { metadataOf, patchMetadata, addLog, sendToHumanAction, sendToVerifying } = require('./taskFlow');

const readTask = (db, taskId) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);

function nextBranch(branch) {
  const version = branch.match(/-v(\d+)$/);
  return version ? branch.replace(/\d+$/, Number(version[1]) + 1) : `${branch}-v2`;
}

function startNextVersion(db, task) {
  const { merged } = metadataOf(task);
  if (!merged) return task;
  patchMetadata(db, task.id, { branch: nextBranch(taskBranch(task)), start_branch: merged.branch || undefined, merged: undefined, pr: undefined });
  return readTask(db, task.id);
}

function commitBefore(workDir, startCommit) {
  try { return execFileSync('git', ['merge-base', startCommit, 'HEAD'], { cwd: workDir, stdio: 'pipe' }).toString().trim(); } catch { return null; }
}

async function finishCoding(db, task, agent, { summary, repo, workDir, branch, target, startCommit, canPush, pushedDirectly }) {
  const done = { action: 'pr_created' };
  const benchmark = runModeOf(db, task) === BENCHMARK;
  db.prepare('UPDATE tasks SET progress = 100 WHERE id = ?').run(task.id);
  patchMetadata(db, task.id, { verify_feedback: undefined });

  if (!repo.isRepo) {
    sendToVerifying(db, task, agent, 'code', { ...done, message: summary, reviewReason: "The changes are in the project's folder. Move the task to Verifying when they are right." });
    return;
  }

  if (pushedDirectly) {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workDir, stdio: 'pipe' }).toString().trim();
    patchMetadata(db, task.id, {
      merged: { branch: target, commit },
      task_base: metadataOf(readTask(db, task.id)).task_base || commitBefore(workDir, startCommit),
    });
    sendToVerifying(db, task, agent, 'code', { ...done, message: `Pushed straight to ${target}, without a pull request.`, canReview: false });
    return;
  }

  const prAllowed = canPush && shouldPerform(db, task, PR_CREATE, EXTERNAL);
  if (benchmark && !prAllowed) {
    if (repo.hasRemote && !canPush) recordEffect(db, task.id, agent.id, GIT_PUSH, `push ${branch}`);
    recordEffect(db, task.id, agent.id, PR_CREATE, `open PR "[${task.id}] ${task.title}" from ${branch} to ${target}`);
    if (task.auto_complete && countsAsPerformed(db, task, PR_MERGE, EXTERNAL)) {
      recordEffect(db, task.id, agent.id, PR_MERGE, `merge PR for ${task.id} into ${target}`);
      sendToVerifying(db, task, agent, 'code', { ...done, message: summary });
    } else {
      sendToHumanAction(db, task, agent, 'PR ready for review', { ...done, message: summary });
    }
    return;
  }

  const byHand = `Merge it into ${target}, then move the task to Verifying.`;
  if (!repo.hasRemote) return sendToHumanAction(db, task, agent, `The work is on the branch ${branch} in the project's folder. ${byHand}`, done);
  if (!canPush) return sendToHumanAction(db, task, agent, `The work is on the branch ${branch}, but it is not pushed because that was not allowed. Push it. ${byHand}`, done);
  if (!isOnRemote(workDir, branch)) return sendToHumanAction(db, task, agent, `The work is on the branch ${branch}, but it is not pushed. Push it. ${byHand}`, done);
  if (!prAllowed) return sendToHumanAction(db, task, agent, `The branch ${branch} is pushed, but opening a pull request was not allowed. ${byHand}`, done);

  const open = metadataOf(readTask(db, task.id)).pr;
  const reuse = open?.status === 'open' && open.branch === branch && task.pr_url;
  const pr = reuse ? { url: task.pr_url } : await github.createPr({
    title: `[${task.id}] ${task.title}`,
    body: `## Summary\n${summary}\n\n## Task\n${task.title}\n\n${task.acceptance_criteria ? `## Acceptance Criteria\n${task.acceptance_criteria}` : ''}`.trim(),
    head: branch,
    base: target,
    repoPath: workDir,
  });
  if (!pr) return sendToHumanAction(db, task, agent, `The pull request could not be opened. Create it by hand, from ${branch} to ${target}, and move the task to Verifying when it is merged.`, done);

  const auto = !!task.auto_complete && !isStopped() && shouldPerform(db, task, PR_MERGE, EXTERNAL);
  db.prepare('UPDATE tasks SET pr_url = ? WHERE id = ?').run(pr.url, task.id);
  patchMetadata(db, task.id, { pr: { status: 'open', branch, target, auto, opened_at: Date.now() } });
  if (!auto) return sendToHumanAction(db, task, agent, 'PR ready for review', { ...done, message: `PR created: ${pr.url}` });
  addLog(db, task.id, agent.id, 'pr_created', `PR created: ${pr.url}`);
  waitForChecks(db, task, agent);
}

module.exports = { startNextVersion, finishCoding };
