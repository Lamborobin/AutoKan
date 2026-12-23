const fs = require('fs');
const path = require('path');
const util = require('util');
const { exec, execSync, execFileSync } = require('child_process');

const execAsync = util.promisify(exec);

// Is THIS folder its own git repo, and does it have a remote?
//
// Deliberately compares --show-toplevel against the folder itself instead of
// asking --is-inside-work-tree. Every board folder lives under client/, which
// sits inside AutoKan's own working tree, so is-inside-work-tree answers "yes"
// and show-toplevel answers "AutoKan" for a plain, git-less client folder —
// which would have the Coder branching and pushing AutoKan itself.
function detectRepo(absPath) {
  let toplevel;
  try {
    toplevel = execSync('git rev-parse --show-toplevel', { cwd: absPath, stdio: 'pipe' }).toString().trim();
  } catch {
    return { isRepo: false, hasRemote: false };
  }
  const same = path.resolve(toplevel) === path.resolve(absPath);
  if (!same) return { isRepo: false, hasRemote: false };
  let hasRemote = false;
  try {
    hasRemote = !!execSync('git remote get-url origin', { cwd: absPath, stdio: 'pipe' }).toString().trim();
  } catch { /* no origin configured */ }
  return { isRepo: true, hasRemote };
}

// Worktree of whichever repo is passed in — the board's linked repo, not AutoKan.
// Named after the repo folder so two boards can have a task in flight at once.
function worktreePathFor(taskId, repoPath) {
  const repoName = path.basename(repoPath).replace(/[^a-zA-Z0-9_-]/g, '-');
  return path.resolve(repoPath, '..', `${repoName}-wt-${taskId}`);
}

function gitIn(dir) {
  return (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim();
}

const REMOTE_OPTIONS = { timeout: 30000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } };

function taskBranch(task) {
  return JSON.parse(task.metadata || '{}').branch || `feature/${task.id}`;
}

function currentBranch(dir) {
  return gitIn(dir)('branch', '--show-current');
}

async function readBranches(task, repoPath, hasRemote) {
  const git = gitIn(repoPath);
  const own = taskBranch(task);
  let main = '';
  let remote = [];
  if (hasRemote) {
    try {
      await execAsync('git fetch origin', { cwd: repoPath, ...REMOTE_OPTIONS });
      const { stdout } = await execAsync('git ls-remote --symref origin HEAD', { cwd: repoPath, ...REMOTE_OPTIONS });
      main = stdout.match(/^ref: refs\/heads\/(\S+)\s+HEAD/m)?.[1] || '';
    } catch {}
    if (!main) {
      try { main = git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD').replace(/^origin\//, ''); } catch {}
    }
    remote = git('for-each-ref', '--format=%(refname:lstrip=3)', 'refs/remotes/origin').split('\n').filter(name => name && name !== 'HEAD');
  }
  main = main || currentBranch(repoPath) || 'main';
  const shared = new Set([...remote.filter(name => name !== own), main, 'main', 'master']);
  const from = [JSON.parse(task.metadata || '{}').start_branch, main].find(name => name && remote.includes(name));
  const start = from ? `origin/${from}` : 'HEAD';
  return { own, main, shared, start, startCommit: git('rev-parse', start) };
}

function createWorktree(taskId, repoPath, branches) {
  const worktreePath = worktreePathFor(taskId, repoPath);
  if (fs.existsSync(worktreePath)) {
    if (!detectRepo(worktreePath).isRepo) throw new Error(`The folder ${worktreePath} is left from an earlier run and is no longer a copy of the project. Save what you need from it, remove it and start the task again.`);
    console.log(`[AgentRunner] Worktree already exists: ${worktreePath}`);
    return worktreePath;
  }

  const git = gitIn(repoPath);
  const exists = ref => { try { git('rev-parse', '--verify', '--quiet', ref); return true; } catch { return false; } };
  const { own, start } = branches;
  if (exists(`refs/heads/${own}`)) git('worktree', 'add', worktreePath, own);
  else git('worktree', 'add', '--no-track', '-b', own, worktreePath, exists(`refs/remotes/origin/${own}`) ? `origin/${own}` : start);

  console.log(`[AgentRunner] Created worktree: ${worktreePath} (${own})`);
  return worktreePath;
}

function keepOnTaskBranch(workDir, branches) {
  const current = currentBranch(workDir);
  if (current && !branches.shared.has(current)) branches.own = current;
  else gitIn(workDir)('checkout', '-B', branches.own);
  return branches.own;
}

function uncommittedFiles(workDir) {
  return gitIn(workDir)('status', '--porcelain').split('\n').filter(Boolean).map(line => line.trim().replace(/^\S+\s+/, ''));
}

function isOnRemote(workDir, branch) {
  try {
    const git = gitIn(workDir);
    git('fetch', 'origin', `refs/heads/${branch}`);
    git('merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD');
    return true;
  } catch { return false; }
}

function renameBranch(repoPath, from, to) {
  try {
    gitIn(repoPath)('branch', '-M', from, to);
    return true;
  } catch { return false; }
}

function pushTargets(command) {
  const targets = [];
  for (const [, rest] of command.matchAll(/\bgit(?:\.exe)?["']?(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+push\b([^;&|\n]*)/gi)) {
    const words = rest.replace(/\d?>\S*/g, '').replace(/["']/g, '').split(/\s+/).filter(Boolean);
    const names = words.filter(word => !word.startsWith('-'));
    const refused = words.some(word => /^(--all|--mirror|--delete|--prune|--repo.*|-d|--branches)$/.test(word));
    const refs = names.slice(1);
    if (refused || names[0] !== 'origin' || !refs.length) return null;
    for (const ref of refs) {
      const [from, to = from] = ref.replace(/^\+/, '').split(':');
      const target = to.replace(/^refs\/heads\//, '');
      if (!from || target === 'HEAD' || target === '@' || !/^[\w][\w./-]*$/.test(target)) return null;
      targets.push(target);
    }
  }
  return targets;
}

function removeWorktree(worktreePath, repoPath) {
  try {
    execSync(`git worktree remove --force "${worktreePath}"`, { cwd: repoPath, stdio: 'pipe' });
    console.log(`[AgentRunner] Removed worktree: ${worktreePath}`);
  } catch (err) {
    console.error(`[AgentRunner] Failed to remove worktree ${worktreePath}:`, err.message);
  }
  try {
    fs.rmSync(worktreePath, { recursive: true, force: true });
    execSync('git worktree prune', { cwd: repoPath, stdio: 'pipe' });
  } catch (err) {
    console.error(`[AgentRunner] Failed to clean up ${worktreePath}:`, err.message);
  }
}

function addCheckout(dir, repoPath, commit) {
  removeTestCheckout(dir, repoPath);
  try {
    gitIn(repoPath)('worktree', 'add', '--detach', dir, commit);
  } catch (err) {
    throw new Error(`the task's code could not be checked out for testing. ${err.message}`);
  }
  for (const name of fs.readdirSync(repoPath).filter(n => n.startsWith('.env'))) {
    const target = path.join(dir, name);
    if (!fs.existsSync(target)) fs.cpSync(path.join(repoPath, name), target, { recursive: true });
  }
  return dir;
}

function checkoutVersion(task, repoPath, commit, name) {
  return addCheckout(`${worktreePathFor(task.id, repoPath)}-${name}`, repoPath, commit);
}

function versionBeforeMerge(git, read, mergedCommit, tips) {
  const subjects = (...range) => git('log', '--format=%s', ...range).split('\n').filter(Boolean);
  const isMergeCommit = !!read(`${mergedCommit}^2`);
  for (const tip of isMergeCommit ? [] : tips) {
    try {
      const own = subjects('--no-merges', `${git('merge-base', tip, mergedCommit)}..${tip}`);
      const landed = subjects('-n', String(own.length), mergedCommit);
      if (own.length > 1 && own.join('\n') === landed.join('\n')) return read(`${mergedCommit}~${own.length}`);
    } catch {}
  }
  return read(`${mergedCommit}^1`);
}

async function findMergedVersion(task, repoPath) {
  const repo = detectRepo(repoPath);
  if (!repo.isRepo) return null;
  const { merged, task_base } = JSON.parse(task.metadata || '{}');
  const git = gitIn(repoPath);
  const read = ref => { try { return git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`); } catch { return null; } };
  const { main } = await readBranches(task, repoPath, repo.hasRemote);
  const branch = merged?.branch || main;
  const commit = (repo.hasRemote && read(`refs/remotes/origin/${branch}`)) || read(`refs/heads/${branch}`) || read('HEAD');
  if (!commit) throw new Error(`the branch ${branch} could not be found.`);
  const mergedCommit = (merged?.commit && read(merged.commit)) || null;
  if (merged?.commit && !mergedCommit) throw new Error('the merged code could not be fetched. Check that the project can be reached, then start the task again.');
  const own = taskBranch(task);
  const tips = [read(`refs/heads/${own}`), read(`refs/remotes/origin/${own}`)].filter(Boolean);
  const [ownTip] = tips;
  const before = (task_base && read(task_base)) || (mergedCommit && versionBeforeMerge(git, read, mergedCommit, tips)) || null;
  let isMerged = !!merged;
  if (!isMerged && ownTip) {
    try { git('merge-base', '--is-ancestor', ownTip, commit); isMerged = true; } catch {}
  }
  return { branch, commit, mergedCommit, before, isMerged };
}

function changesBetween(repoPath, before, commit) {
  if (!before || !commit) return '';
  try { return gitIn(repoPath)('diff', '--stat', '--patch', before, commit); } catch { return ''; }
}

function filesChangedBetween(repoPath, before, commit) {
  if (!before || !commit) return [];
  try { return gitIn(repoPath)('diff', '--name-only', before, commit).split('\n').filter(Boolean); } catch { return []; }
}

async function checkoutForTesting(task, repoPath) {
  const repo = detectRepo(repoPath);
  if (!repo.isRepo) return null;
  const git = (command) => execSync(`git ${command}`, { cwd: repoPath, stdio: 'pipe' }).toString().trim();
  const branch = taskBranch(task);
  let commit = null;
  try { commit = git(`rev-parse --verify "refs/heads/${branch}"`); } catch {}
  if (repo.hasRemote) {
    try {
      await execAsync(`git fetch origin "refs/heads/${branch}"`, { cwd: repoPath, ...REMOTE_OPTIONS });
      const fetched = git('rev-parse FETCH_HEAD');
      if (commit) git(`merge-base --is-ancestor ${commit} ${fetched}`);
      commit = fetched;
    } catch {}
  }
  if (!commit) return null;

  const dir = checkoutVersion(task, repoPath, commit, 'test');
  return { dir, branch, commit };
}

function removeTestCheckout(dir, repoPath) {
  if (fs.existsSync(dir)) removeWorktree(dir, repoPath);
}

function saveNewTests(task, checkout, files) {
  const git = gitIn(checkout.dir);
  if (files.length) {
    git('add', '--', ...files);
    if (git('diff', '--cached', '--name-only')) git('commit', '-m', `[${task.id}] Add tests`);
  }
  const head = git('rev-parse', 'HEAD');
  if (head !== checkout.commit) git('branch', '-f', checkout.branch, head);
}

module.exports = { checkoutVersion, findMergedVersion, changesBetween, filesChangedBetween, detectRepo, worktreePathFor, taskBranch, currentBranch, readBranches, createWorktree, keepOnTaskBranch, uncommittedFiles, isOnRemote, renameBranch, pushTargets, removeWorktree, checkoutForTesting, removeTestCheckout, saveNewTests };
