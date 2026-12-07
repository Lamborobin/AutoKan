const ANSI = /\u001b\[[0-9;]*m/g;

function sumMatches(text, pattern) {
  const matches = [...text.matchAll(pattern)];
  return matches.length ? matches.reduce((sum, m) => sum + Number(m[1]), 0) : null;
}

function countTests(rawOutput) {
  const output = rawOutput.replace(ANSI, '');

  const nodeTotal = sumMatches(output, /^\s*(?:#|ℹ) tests (\d+)/gm);
  if (nodeTotal !== null) {
    return { passed: sumMatches(output, /^\s*(?:#|ℹ) pass (\d+)/gm) ?? 0, total: nodeTotal };
  }

  const summaries = output.split('\n').filter(l => /^\s*Tests:?\s+.*\d+ (passed|failed|skipped|todo)/.test(l)).join('\n');
  if (!summaries) return null;
  const total = sumMatches(summaries, /(\d+) total/g) ?? sumMatches(summaries, /\((\d+)\)/g);
  return total === null ? null : { passed: sumMatches(summaries, /(\d+) passed/g) ?? 0, total };
}

function describeRun({ label, success, counts }) {
  const name = label || 'Tests';
  if (!counts || (!success && counts.passed === counts.total)) return `${name}: ${success ? 'passed' : 'failed'}.`;
  return `${name}: ${counts.passed} of ${counts.total} passed.`;
}

function describeTestResult({ runs, types, skippedE2e }) {
  const lines = runs.map(describeRun);
  if (!runs.length) {
    lines.push('No tests were found, so nothing was tested.');
  } else if (runs.some(r => r.label)) {
    for (const t of types) {
      if (!runs.some(r => r.label === t.label)) lines.push(`No separate ${t.label.toLowerCase()} tests were found.`);
    }
  }
  if (skippedE2e) lines.push('End-to-end tests were not run: there is no test environment.');
  return lines.join(' ');
}

module.exports = { countTests, describeTestResult };
