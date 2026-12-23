const fs = require('fs');
const path = require('path');
const { pushTargets } = require('./gitWorkspace');
const { runCommand } = require('./projectCommands');
const { clipToolResult, readFileFromDir } = require('./runnerContext');

const COMMAND_SHELL = process.platform === 'win32' ? 'Windows cmd' : 'sh';

const BASH_FORBIDDEN = [
  { pattern: /(^|[;&|(\n])\s*["']?gh(\.exe)?["']?(\s|$)/i, reason: 'The gh command is not allowed — the server handles pull requests.' },
];

const BUILD_OUTPUT_MAX = 4000;

function commandBlocked(command) {
  const forbidden = BASH_FORBIDDEN.find(({ pattern }) => pattern.test(command));
  if (forbidden) return forbidden.reason;
  const targets = pushTargets(command);
  return !targets || targets.length ? 'Pushing is not allowed here.' : null;
}

async function checkWork(buildCommand, testCommand, workDir, timeoutMs) {
  const build = await checkCommand(buildCommand, workDir, timeoutMs);
  if (!build.success || !testCommand) return { ...build, step: 'build' };
  const tests = await checkCommand(testCommand, workDir, timeoutMs, TEST_ENV);
  return tests.success ? build : { ...tests, step: 'tests' };
}

async function checkCommand(command, workDir, timeoutMs, env) {
  if (!command) return { success: true, skipped: true };
  const blocked = commandBlocked(command);
  if (blocked) return { success: false, output: `BLOCKED: ${blocked}` };
  const run = await runCommand(command, workDir, timeoutMs, env);
  const stopped = run.timedOut ? `\nStopped after ${timeoutMs / 60000} minutes.` : '';
  return { ...run, output: `${run.output.slice(-BUILD_OUTPUT_MAX)}${stopped}` };
}

// What a test run would otherwise fetch one API round-trip at a time — the README, the
// file list, the relevant source — gathered in code up front, so the model can answer in
// a few calls instead of ten or twenty.
const PREP_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.vite', 'bin', 'obj', 'target', 'vendor', 'venv', '__pycache__']);

const PREP_CODE_EXT = /\.(jsx?|tsx?|mjs|cjs|py|vue|svelte|cs|fs|vb|java|kt|go|rs|rb|php|swift|c|cc|cpp|h|hpp)$/;

const PREP_SOURCE_BUDGET = 6000;

const PREP_README_MAX = 6000;

const TEST_OUTPUT_START = 1500;

const TEST_OUTPUT_END = 5500;

const PREP_IS_TEST = /(^|\/)([^/]*\.)?(tests?|__tests__)\/|\.(test|spec)\./i;

const PREP_IS_CONFIG = /(^|\/)[^/]*\.config\.[^/]+$/;

function listProjectFiles(root, rel = '', out = []) {
  let entries;
  try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (out.length >= 300) break;
    const relPath = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!PREP_SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) listProjectFiles(root, relPath, out); }
    else if (!/lock\.json$|\.lock$/.test(e.name)) out.push(relPath);
  }
  return out;
}

function hasCode(dir) {
  return listProjectFiles(dir).some(f => PREP_CODE_EXT.test(f) && !PREP_IS_CONFIG.test(f));
}

function prepareTestContext(workDir, task, { withSource, isCopy }) {
  const sections = [
    '## Already read for you',
    isCopy
      ? 'You work in a fresh copy of the project, without installed packages or build output.'
      : "You work in the project's own folder. Install packages only if they are missing.",
  ];
  const files = listProjectFiles(workDir);
  const readme = files.find(f => /^readme(\.[a-z]+)?$/i.test(f));
  sections.push(readme
    ? `### ${readme}\n${clipToolResult(readFileFromDir(readme, workDir), PREP_README_MAX)}`
    : '### README\nThis project has no README.');
  sections.push(`### Project files\n${files.join('\n') || '(the folder is empty)'}`);
  if (!withSource) return sections.join('\n\n');

  // Source most likely to matter first: files the task text names, then other source,
  // until the budget is spent. Test files and config are left out. Anything left out can
  // be read.
  const taskText = `${task.title} ${task.description || ''} ${task.acceptance_criteria || ''}`;
  const code = files.filter(f => PREP_CODE_EXT.test(f) && !PREP_IS_TEST.test(f) && !PREP_IS_CONFIG.test(f));
  const named = code.filter(f => taskText.includes(path.basename(f)));
  // When the task points at files, send just those; otherwise fill with other source.
  if (named.length) code.splice(0, code.length, ...named);
  code.sort((a, b) => a.localeCompare(b));
  let used = 0;
  const included = [];
  for (const f of code) {
    let content;
    try { content = fs.readFileSync(path.join(workDir, f), 'utf8'); } catch { continue; }
    if (used + content.length > PREP_SOURCE_BUDGET) continue;
    used += content.length;
    included.push(`#### ${f}\n\`\`\`\n${content}\n\`\`\``);
  }
  if (included.length) sections.push(`### Source (${included.length} of ${code.length} code files — read others only if you need them)\n${included.join('\n\n')}`);

  return sections.join('\n\n');
}

function clipTestOutput(output) {
  if (output.length <= TEST_OUTPUT_START + TEST_OUTPUT_END) return output;
  return `${output.slice(0, TEST_OUTPUT_START)}\n…[output cut]\n${output.slice(-TEST_OUTPUT_END)}`;
}

const TEST_ENV = { CI: 'true' };

const runLabel = label => String(label || 'Tests').trim().replace(/[.:]+$/, '');

async function runProjectTests(input, workDir, runs, limitMs) {
  const { label, command, setup, folder = '.', max_minutes, kind = 'tests' } = input;
  const cwd = path.resolve(workDir, folder);
  const rel = path.relative(workDir, cwd);
  if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(cwd)) return { error: 'Folder not found in the project.' };
  if (!command?.trim()) return { error: 'A command is needed.' };
  const blocked = commandBlocked(`${setup || ''}\n${command}`);
  if (blocked) return { error: `BLOCKED: ${blocked}` };

  const left = limitMs - runs.reduce((sum, run) => sum + run.usedMs, 0);
  if (left <= 0) {
    runs.push({ label: runLabel(label), command, cwd, kind, folder, timedOut: true, noTime: true, usedMs: 0 });
    return { error: 'The time for running tests is used up. Finish with task_complete.' };
  }
  const allowed = max_minutes > 0 ? Math.min(max_minutes * 60000, left) : left;
  const run = { label: runLabel(label), command, cwd, kind, folder, setup: setup?.trim() || undefined, limitMs: allowed };
  const startedAt = Date.now();
  let result = setup?.trim() ? await runCommand(setup, cwd, allowed, TEST_ENV) : { success: true };
  if (!result.success) run.setupFailed = true;
  else {
    run.setupDone = !!setup?.trim();
    result = await runCommand(command, cwd, Math.max(1000, allowed - (Date.now() - startedAt)), TEST_ENV);
  }
  run.usedMs = Date.now() - startedAt;
  Object.assign(run, { success: result.success, timedOut: result.timedOut, missing: result.missing, output: result.output });
  if (setup?.trim()) runs.filter(r => r.command === command && r.cwd === cwd && !r.setupDone).forEach(r => { r.replaced = true; });
  runs.push(run);

  const status = run.timedOut ? 'stopped: out of time'
    : run.missing ? `could not run: ${run.missing} is not installed on this machine`
    : run.setupFailed ? 'could not run: setup failed'
    : run.success ? 'passed' : 'failed';
  return { status, output: clipTestOutput(result.output) };
}

module.exports = { COMMAND_SHELL, BASH_FORBIDDEN, commandBlocked, checkWork, hasCode, prepareTestContext, runProjectTests };
