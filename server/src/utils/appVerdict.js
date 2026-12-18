const STATUSES = ['works', 'does_not_work', 'not_checked', 'not_applicable'];

function cleanRequirements(requirements) {
  return (Array.isArray(requirements) ? requirements : [])
    .filter(r => r && typeof r.requirement === 'string' && r.requirement.trim() && STATUSES.includes(r.status))
    .map(r => ({ requirement: r.requirement.trim(), status: r.status, steps: String(r.steps || '').trim(), note: String(r.note || '').trim() }));
}

const listed = items => items.map(r => (r.note ? `${r.requirement} (${r.note})` : r.requirement));

function countText(requirements) {
  const number = status => requirements.filter(r => r.status === status).length;
  if (number('works') === requirements.length) return 'Everything works in the app.';
  const rest = [
    [number('does_not_work'), n => `${n} ${n === 1 ? 'does' : 'do'} not work`],
    [number('not_checked'), n => `${n} could not be checked`],
    [number('not_applicable'), n => `${n} cannot be seen or done in the app`],
  ].filter(([n]) => n).map(([n, text]) => text(n));
  return `${number('works')} of ${requirements.length} requirements work in the app, ${rest.join(', ')}.`;
}

function appVerdict(requirements) {
  const broken = requirements.filter(r => r.status === 'does_not_work');
  const unchecked = requirements.filter(r => r.status === 'not_checked');
  const outside = requirements.filter(r => r.status === 'not_applicable');
  const text = countText(requirements);
  const stuck = short => ({ result: 'stuck', text, short });

  if (broken.length) {
    return {
      result: 'failed',
      text,
      short: text,
      failed: broken.map(r => [r.requirement, r.note, r.steps && `To see it: ${r.steps}`].filter(Boolean).join('. ')),
    };
  }
  if (unchecked.length) return stuck(`${text} Not checked: ${listed(unchecked).join('; ')}.`);
  if (outside.length === requirements.length) return stuck(`None of the requirements can be checked by using the app: ${listed(outside).join('; ')}.`);
  const results = [text, outside.length && `Not something to check in the app: ${listed(outside).join('; ')}.`].filter(Boolean).join(' ');
  return { result: 'passed', text: results };
}

module.exports = { STATUSES, cleanRequirements, appVerdict };
