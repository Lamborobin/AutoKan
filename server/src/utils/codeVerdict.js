const { describeRun, ran } = require('./testResults');

const STATUSES = ['met', 'not_met', 'not_proven', 'needs_running_app'];

function cleanCriteria(criteria) {
  return (Array.isArray(criteria) ? criteria : [])
    .filter(c => c && typeof c.criterion === 'string' && c.criterion.trim() && STATUSES.includes(c.status))
    .map(c => ({ criterion: c.criterion.trim(), status: c.status, note: String(c.note || '').trim() }));
}

const listed = items => items.map(c => (c.note ? `${c.criterion} (${c.note})` : c.criterion));

function codeVerdict({ runs, criteria, hasTests, testsTotal, testsPassed, notRun, requirementProblem, failedBefore }) {
  const current = runs.filter(run => !run.replaced);
  const tests = current.filter(run => run.kind === 'tests');
  const lines = current.map(describeRun);
  const counted = testsTotal > 0 && testsPassed >= 0 && testsPassed <= testsTotal;
  const allGreen = tests.length > 0 && tests.every(run => run.success);
  if (counted && allGreen === (testsPassed === testsTotal)) lines.push(`${testsPassed} of ${testsTotal} tests passed.`);
  if (!hasTests) lines.push('This project has no tests.');
  if (notRun) lines.push(`Not run: ${String(notRun).trim().replace(/\.$/, '')}.`);

  const unmet = criteria.filter(c => c.status === 'not_met' || (hasTests && c.status === 'not_proven'));
  const inApp = criteria.filter(c => c.status === 'needs_running_app');
  const taskText = unmet.length ? `The task itself is not right either: ${listed(unmet).join('; ')}.` : 'The task itself looks right.';
  const unfinished = current.filter(run => !ran(run));
  const failed = current.filter(run => ran(run) && !run.success);
  const text = lines.join(' ');

  if (unfinished.length) return { result: 'stuck', text };
  if (hasTests && (!tests.length || testsTotal === 0)) return { result: 'stuck', text: `${text} No tests were run.`.trim() };
  if (requirementProblem) return { result: 'stuck', text: `${text} The requirement does not agree with the project: ${requirementProblem}` };
  if (failed.length && failedBefore !== 'no') {
    const when = failedBefore === 'yes' ? 'This failed before the task too.' : 'It could not be checked whether the task caused it.';
    return { result: 'stuck', text: `${text} ${when} ${taskText}` };
  }
  if (failed.length || unmet.length) return { result: 'failed', text, failed: [...failed.map(run => `${run.label} must pass`), ...listed(unmet)] };
  if (inApp.length) return { result: 'stuck', text: `${text} These can only be checked in the running app: ${listed(inApp).join('; ')}.` };
  return { result: 'passed', text };
}

module.exports = { STATUSES, cleanCriteria, codeVerdict };
