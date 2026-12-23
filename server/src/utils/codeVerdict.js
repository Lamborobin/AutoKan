const { describeRun, ran } = require('./testResults');

const STATUSES = ['met', 'not_met', 'not_proven', 'not_applicable'];

function cleanCriteria(criteria) {
  return (Array.isArray(criteria) ? criteria : [])
    .filter(c => c && typeof c.criterion === 'string' && c.criterion.trim() && STATUSES.includes(c.status))
    .map(c => ({ criterion: c.criterion.trim(), status: c.status, note: String(c.note || '').trim(), provenBy: String(c.proven_by || '').trim() }));
}

function unansweredCriteria(criteria) {
  return (Array.isArray(criteria) ? criteria : [])
    .filter(c => typeof c?.criterion === 'string' && c.criterion.trim() && !STATUSES.includes(c.status))
    .map(c => c.criterion.trim());
}

const listed = items => items.map(c => (c.note ? `${c.criterion} (${c.note})` : c.criterion));

function criteriaCount(criteria, hasTests) {
  const number = status => criteria.filter(c => c.status === status).length;
  const met = number('met') + (hasTests ? 0 : number('not_proven'));
  if (met === criteria.length) return 'All requirements are met.';
  const rest = [
    [number('not_met'), n => `${n} ${n === 1 ? 'is' : 'are'} not met`],
    [hasTests ? number('not_proven') : 0, n => `${n} ${n === 1 ? 'has' : 'have'} no test that proves ${n === 1 ? 'it' : 'them'}`],
    [number('not_applicable'), n => `${n} ${n === 1 ? 'does' : 'do'} not apply`],
  ].filter(([n]) => n).map(([n, text]) => text(n));
  return `${met} of ${criteria.length} requirements are met, ${rest.join(', ')}.`;
}

function codeVerdict({ runs, criteria, hasTests, testsTotal, testsPassed, notRun, requirementProblem, needsBuild }) {
  const current = runs.filter(run => !run.replaced);
  const tests = current.filter(run => run.kind === 'tests');
  const lines = current.map(describeRun);
  const counted = testsTotal > 0 && testsPassed >= 0 && testsPassed <= testsTotal;
  const allGreen = tests.length > 0 && tests.every(run => run.success);
  if (counted && allGreen === (testsPassed === testsTotal)) lines.push(`${testsPassed} of ${testsTotal} tests passed.`);
  if (!hasTests) lines.push('This project has no tests.');
  if (notRun) lines.push(`Not run: ${String(notRun).trim().replace(/\.$/, '')}.`);

  const unmet = criteria.filter(c => c.status === 'not_met' || (hasTests && c.status === 'not_proven'));
  const taskText = !unmet.length ? 'The task itself looks right.'
    : `${unmet.some(c => c.status === 'not_met') ? 'The task itself is not right either' : 'These are not proven by a test'}: ${listed(unmet).join('; ')}.`;
  const requirements = criteriaCount(criteria, hasTests);
  const unfinished = current.filter(run => !ran(run));
  const failed = current.filter(run => ran(run) && !run.success);
  const text = lines.join(' ');

  const stuck = (details, short) => ({ result: 'stuck', results: text, text: `${text} ${details}`.trim(), short });

  if (unfinished.length) return stuck('', unfinished.map(describeRun).join(' '));
  if (needsBuild && !current.some(run => run.kind === 'build')) return stuck('The project was not built.', 'The project was not built, so the task could not be checked.');
  if (hasTests && (!tests.length || testsTotal === 0)) return stuck('No tests were run.', 'No tests were run, so the task could not be checked.');
  if (requirementProblem) {
    const problem = `The requirement does not agree with the project: ${requirementProblem}`;
    return stuck(problem, problem);
  }
  const caused = failed.filter(run => run.failedBefore === 'no');
  const old = failed.filter(run => run.failedBefore === 'yes');
  const noBuild = old.some(run => run.kind === 'build');
  if (noBuild || (!caused.length && old.length < failed.length)) {
    const when = noBuild ? 'This failed before the task too, but a project that does not build cannot be checked.' : 'It could not be checked whether the task caused it.';
    return stuck(`${when} ${taskText}`, `${failed.map(describeRun).join(' ')} ${when} ${requirements}`);
  }
  const outside = criteria.filter(c => c.status === 'not_applicable');
  const oldNote = old.length ? `${old.map(describeRun).join(' ')} This failed before the task too, so it does not count against it. ` : '';
  if (caused.length || unmet.length) return { result: 'failed', results: text, text, short: `${oldNote}${caused.map(run => `${describeRun(run)} `).join('')}${requirements}`, failed: [...caused.map(run => `${run.label} must pass`), ...listed(unmet)] };
  if (outside.length === criteria.length) return stuck(`None of the requirements apply: ${listed(outside).join('; ')}.`, 'None of the requirements apply to this project.');
  const results = [text, old.length && 'What failed was failing before the task too.', outside.length && `Does not apply: ${listed(outside).join('; ')}.`].filter(Boolean).join(' ');
  return { result: 'passed', results, text: results };
}

module.exports = { STATUSES, cleanCriteria, unansweredCriteria, codeVerdict };
