const { spawn, spawnSync } = require('child_process');
const path = require('path');
const { isStopped, throwIfStopped, onStop } = require('./aiClient');

const WINDOWS = process.platform === 'win32';
const OUTPUT_KEPT = 2 * 1024 * 1024;
const CLOSE_GRACE_MS = 2000;
const NOT_FOUND_EXIT_CODES = new Set([127, 9009]);
const SHELL_WORDS = new Set(['cd', 'set', 'echo', 'call', 'exit', 'type', 'export', 'source', 'if', 'for', 'test', 'true', 'false', 'pushd', 'popd']);
const PROGRAM_NAME = /^[A-Za-z0-9][\w.+-]*$/;

function stopProcessTree(child) {
  if (WINDOWS) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
}

function programsIn(command) {
  return command
    .replace(/"[^"]*"|'[^']*'/g, '""')
    .split(/&&|\|\||[;&|\n]/)
    .map(part => part.trim().split(/\s+/).find(word => !/^\w+=/.test(word)))
    .filter(word => word && PROGRAM_NAME.test(word) && !SHELL_WORDS.has(word.toLowerCase()));
}

function isInstalled(program, cwd) {
  return WINDOWS
    ? spawnSync('where', [program], { cwd, stdio: 'ignore' }).status === 0
    : spawnSync('sh', ['-c', `command -v ${program}`], { cwd, stdio: 'ignore' }).status === 0;
}

function missingProgram(command, cwd, exitCode) {
  const programs = programsIn(command);
  return programs.find(program => !isInstalled(program, cwd))
    || (NOT_FOUND_EXIT_CODES.has(exitCode) ? programs.at(-1) : undefined);
}

function runCommand(command, cwd, timeoutMs, env = {}) {
  throwIfStopped();
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      detached: !WINDOWS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(cwd), ...env },
    });
    let output = '';
    let timedOut = false;
    let finished = false;
    const collect = chunk => { output = (output + chunk).slice(-OUTPUT_KEPT); };
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);

    const finish = exitCode => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      release();
      child.stdout.destroy();
      child.stderr.destroy();
      if (isStopped()) {
        try { throwIfStopped(); } catch (err) { reject(err); }
        return;
      }
      const success = exitCode === 0 && !timedOut;
      resolve({
        success,
        timedOut,
        missing: success || timedOut ? undefined : missingProgram(command, cwd, exitCode),
        output: output.trim(),
      });
    };
    const release = onStop(() => {
      stopProcessTree(child);
      setTimeout(() => finish(null), CLOSE_GRACE_MS);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      stopProcessTree(child);
      setTimeout(() => finish(null), CLOSE_GRACE_MS);
    }, timeoutMs);
    child.on('error', err => { collect(err.message); finish(null); });
    child.on('exit', code => setTimeout(() => finish(code), CLOSE_GRACE_MS));
    child.on('close', code => finish(code));
  });
}

module.exports = { runCommand, stopProcessTree };
