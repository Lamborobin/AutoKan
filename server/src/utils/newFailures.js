const FAILURE = /\bnot ok\b|\bfail(?:ed|ing|ure|ures|s)?\b|\berrors?\b|[✖✕✗×●]/i;
const MAX_LINES = 40;

const plain = line => line
  .replace(/\u001b\[[0-9;]*m/g, '')
  .replace(/\(?\d+(?:[.,]\d+)?\s*m?s\)?(?=\s|$)/g, '')
  .replace(/\bnot ok \d+/g, 'not ok')
  .replace(/:\d+(?::\d+)?/g, '')
  .replace(/\s+/g, ' ')
  .trim();

function failureLines(output, dir) {
  const inProject = String(output).split(dir).join('').split(dir.replace(/\\/g, '/')).join('');
  return inProject.split(/\r?\n/).map(plain).filter(line => FAILURE.test(line));
}

function newFailures(now, before) {
  const left = new Map();
  for (const line of failureLines(before.output, before.dir)) left.set(line, (left.get(line) || 0) + 1);
  return failureLines(now.output, now.dir).filter(line => {
    const count = left.get(line) || 0;
    if (count) left.set(line, count - 1);
    return !count;
  }).slice(0, MAX_LINES);
}

module.exports = { newFailures };
