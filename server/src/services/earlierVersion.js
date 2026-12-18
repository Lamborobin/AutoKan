const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { getDb } = require('../db');
const { PROJECT_ROOT } = require('../utils/instructions');
const { checkoutVersion, removeTestCheckout, worktreePathFor } = require('./gitWorkspace');

const MAX_BYTES = 200 * 1024 * 1024;
const NOT_SAVED = new Set(['node_modules', '.git', 'venv', '.venv', '__pycache__', 'coverage', '.next', '.vite']);

const NOT_SHOWN = /(^|[\\/])(dist|build|out)[\\/]|(^|[\\/])(\.env[^\\/]*|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/;

const versionsDir = () => path.join(PROJECT_ROOT, 'data', 'versions', path.basename(getDb().name, '.db'));
const savedVersion = taskId => path.join(versionsDir(), taskId);

function filesIn(root, rel = '', found = { files: [], bytes: 0 }) {
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const name = path.join(rel, entry.name);
    if (entry.isDirectory()) {
      if (!NOT_SAVED.has(entry.name)) filesIn(root, name, found);
    } else if (entry.isFile()) {
      found.bytes += fs.statSync(path.join(root, name)).size;
      if (found.bytes > MAX_BYTES) throw new Error('the folder is too large');
      found.files.push(name);
    }
  }
  return found;
}

function removeOldVersions() {
  const dir = versionsDir();
  if (!fs.existsSync(dir)) return;
  const isActive = getDb().prepare("SELECT 1 FROM tasks WHERE id = ? AND archived_at IS NULL AND column_id != 'col_done'");
  for (const taskId of fs.readdirSync(dir)) {
    if (!isActive.get(taskId)) fs.rmSync(path.join(dir, taskId), { recursive: true, force: true });
  }
}

function saveVersion(taskId, folder) {
  removeOldVersions();
  const target = savedVersion(taskId);
  if (fs.existsSync(target)) return true;
  const unfinished = `${target}.new`;
  try {
    fs.rmSync(unfinished, { recursive: true, force: true });
    fs.mkdirSync(unfinished, { recursive: true });
    for (const name of filesIn(folder).files) {
      fs.mkdirSync(path.dirname(path.join(unfinished, name)), { recursive: true });
      fs.copyFileSync(path.join(folder, name), path.join(unfinished, name));
    }
    fs.renameSync(unfinished, target);
    return true;
  } catch (err) {
    console.error(`[AgentRunner] The folder before ${taskId} could not be saved:`, err.message);
    fs.rmSync(unfinished, { recursive: true, force: true });
    return false;
  }
}

function changesSinceSaved(taskId, folder) {
  const saved = savedVersion(taskId);
  if (!fs.existsSync(saved)) return null;
  try {
    const shown = root => filesIn(root).files.filter(name => !NOT_SHOWN.test(name));
    const before = new Set(shown(saved));
    const now = new Set(shown(folder));
    const files = [];
    const parts = [];
    for (const name of [...new Set([...before, ...now])].sort()) {
      const shownName = name.replace(/\\/g, '/');
      if (!now.has(name)) {
        files.push(shownName);
        parts.push(`### ${shownName} (removed)`);
        continue;
      }
      const isNew = !before.has(name);
      if (!isNew && fs.readFileSync(path.join(saved, name)).equals(fs.readFileSync(path.join(folder, name)))) continue;
      const { stdout } = spawnSync('git', ['diff', '--no-index', '--no-color', '--ignore-cr-at-eol', '--', isNew ? '/dev/null' : path.join(saved, name), path.join(folder, name)], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
      const at = (stdout || '').indexOf('\n@@');
      if (!isNew && at < 0 && !/^Binary files/m.test(stdout || '')) continue;
      files.push(shownName);
      parts.push(`### ${shownName} (${isNew ? 'new' : 'changed'})${at < 0 ? '' : stdout.slice(at)}`);
    }
    return { files, text: parts.join('\n\n') };
  } catch (err) {
    console.error(`[AgentRunner] What ${taskId} changed could not be read:`, err.message);
    return null;
  }
}

function unlinkPackages(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) fs.unlinkSync(name);
    else if (entry.isDirectory()) unlinkPackages(name);
  }
}

function removeCopy(dir) {
  if (!fs.existsSync(dir)) return;
  unlinkPackages(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

function linkPackages(from, to) {
  for (const folder of new Set(['.', ...filesIn(to).files.map(path.dirname)])) {
    const packages = path.join(from, folder, 'node_modules');
    if (fs.existsSync(packages)) fs.symlinkSync(packages, path.join(to, folder, 'node_modules'), 'junction');
  }
}

function openEarlierVersion(task, repoPath, version) {
  if (version) {
    if (!version.before) return null;
    const dir = checkoutVersion(task, repoPath, version.before, 'before');
    return { dir, usePackages: () => {}, close: () => removeTestCheckout(dir, repoPath) };
  }
  const saved = savedVersion(task.id);
  if (!fs.existsSync(saved)) return null;
  const dir = `${worktreePathFor(task.id, repoPath)}-before`;
  removeCopy(dir);
  fs.cpSync(saved, dir, { recursive: true });
  let linked = false;
  return {
    dir,
    usePackages: installsItself => {
      if (linked && installsItself) unlinkPackages(dir);
      if (!linked && !installsItself) linkPackages(repoPath, dir);
      linked = !installsItself;
    },
    close: () => removeCopy(dir),
  };
}

module.exports = { saveVersion, changesSinceSaved, openEarlierVersion };
