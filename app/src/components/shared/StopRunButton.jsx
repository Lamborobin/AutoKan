import { useState } from 'react';
import { Square } from 'lucide-react';
import { useStore } from '../../store';

export default function StopRunButton({ taskId }) {
  const stopTask = useStore(s => s.stopTask);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');

  async function handleStop(e) {
    e.stopPropagation();
    setStopping(true);
    setError('');
    try {
      await stopTask(taskId);
    } catch (err) {
      setError(err.response?.data?.error || 'Could not stop the agent');
    } finally {
      setStopping(false);
    }
  }

  return (
    <span className="flex items-center gap-2 shrink-0">
      {error && <span className="text-xs text-amber-400">{error}</span>}
      <button
        type="button"
        onClick={handleStop}
        onPointerDown={e => e.stopPropagation()}
        onKeyDown={e => e.stopPropagation()}
        disabled={stopping}
        title="Stop the agent"
        className="flex items-center gap-1 rounded-lg border border-border bg-surface-3 px-2 py-1 text-xs font-medium text-gray-200 hover:bg-surface-4 focus:outline-none focus:ring-2 focus:ring-accent disabled:cursor-not-allowed disabled:opacity-40 transition-colors"
      >
        <Square size={10} />
        {stopping ? 'Stopping…' : 'Stop'}
      </button>
    </span>
  );
}
