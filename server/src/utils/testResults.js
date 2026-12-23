const minutes = ms => {
  const count = Math.max(1, Math.round(ms / 60000));
  return `${count} minute${count === 1 ? '' : 's'}`;
};

function describeRun(run) {
  if (run.noTime) return `${run.label} could not run: the time for tests was used up, so there is no result.`;
  if (run.timedOut) return `${run.label} ${run.kind === 'build' ? 'was' : 'were'} stopped after ${minutes(run.limitMs)}, so there is no result.`;
  if (run.missing) return `${run.label} could not run: ${run.missing} is not installed on this machine.`;
  if (run.setupFailed) return `${run.label} could not run: the project's packages could not be installed.`;
  return `${run.label}: ${run.success ? 'passed' : 'failed'}.`;
}

const ran = run => !run.timedOut && !run.missing && !run.setupFailed;

function testOutcome(allRuns, { total, passed, notRun } = {}) {
  const runs = allRuns.filter(run => !run.replaced);
  const finished = runs.filter(ran);
  const lines = runs.map(describeRun);
  const failed = finished.some(run => !run.success);
  const noTests = finished.length > 0 && total === 0;
  if (!runs.length) lines.push('No tests were run.');
  else if (noTests) lines.splice(0, lines.length, ...runs.filter(run => !ran(run)).map(describeRun), 'No tests were found, so nothing was tested.');
  else if (total > 0 && passed >= 0 && passed <= total && failed === passed < total) lines.push(`${passed} of ${total} tests passed.`);
  if (notRun) lines.push(`Not run: ${String(notRun).trim().replace(/\.$/, '')}.`);

  let verdict = 'none';
  if (finished.length && !noTests && !runs.some(run => run.timedOut)) verdict = failed ? 'failed' : 'passed';
  return { verdict, text: lines.join(' ') };
}

module.exports = { testOutcome, describeRun, ran };
