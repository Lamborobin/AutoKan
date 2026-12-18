import { useState } from 'react';
import { CheckCircle2, CircleAlert, CircleHelp, CircleMinus, RotateCcw } from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';
import { useStore } from '../../store';
import { COLUMN } from '../../constants/columns';

const NOT_CHECKED = {
  not_proven: 'No test proves it',
};

export default function VerifyResult({ task }) {
  const verifyAgain = useStore(s => s.verifyAgain);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const checks = task.metadata?.verify_checks || [];
  const summary = task.metadata?.verify_summary;
  const checkedAt = task.metadata?.verified_at;
  const canRunAgain = task.column_id === COLUMN.HUMAN_ACTION && !!task.metadata?.verify_checks;
  if (!checks.length && !canRunAgain) return null;

  async function handleAgain() {
    setStarting(true);
    setError('');
    try {
      await verifyAgain(task.id);
    } catch (err) {
      setError(err.response?.data?.error || 'Could not start the check');
    } finally {
      setStarting(false);
    }
  }

  return (
    <div className="rounded-xl border border-border bg-surface-1 p-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-medium text-gray-200">
          Last check
          {checkedAt && <span className="font-normal text-gray-500"> · {formatDistanceToNow(new Date(checkedAt), { addSuffix: true })}</span>}
        </p>
        {canRunAgain && (
          <button
            type="button"
            onClick={handleAgain}
            disabled={starting}
            className="flex items-center gap-1.5 rounded-lg border border-border bg-surface-3 px-3 py-1.5 text-sm text-gray-200 hover:bg-surface-4 focus:outline-none focus:ring-2 focus:ring-accent disabled:text-gray-600 transition-colors"
          >
            <RotateCcw size={13} />
            {starting ? 'Starting…' : task.metadata.verified_document_path ? 'Check again' : 'Run test again'}
          </button>
        )}
      </div>
      {error && <p className="mt-2 text-sm text-red-400">{error}</p>}
      {!checks.length && <p className="mt-2 text-sm text-gray-500">The last check ended without a result.</p>}
      {summary && <p className="mt-2 text-sm text-gray-400">{summary}</p>}
      <ul className="mt-3 space-y-2">
        {checks.map((check, i) => (
          <li key={i} className="flex items-start gap-2 text-sm text-gray-300">
            {check.passed
              ? <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-green-400" aria-label="Approved" />
              : check.status === 'not_applicable'
                ? <CircleMinus size={14} className="mt-0.5 shrink-0 text-gray-500" aria-label="Does not apply" />
              : NOT_CHECKED[check.status]
                ? <CircleHelp size={14} className="mt-0.5 shrink-0 text-amber-400" aria-label={NOT_CHECKED[check.status]} />
                : <CircleAlert size={14} className="mt-0.5 shrink-0 text-red-400" aria-label="Not approved" />}
            <span>{check.item}{check.status === 'not_applicable' && <span className="text-gray-500"> Does not apply.</span>}{NOT_CHECKED[check.status] && <span className="text-amber-400"> {NOT_CHECKED[check.status]}.</span>}{check.note && <span className="text-gray-500"> — {check.note}</span>}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
