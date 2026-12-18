import { useState } from 'react';
import { Play } from 'lucide-react';
import { effectLabel } from '../../constants/effects';

const DELIVERY = [
  {
    id: 'review',
    label: 'I review it first',
    text: 'A pull request is opened. Nothing changes in the product until you merge it.',
    effects: ['git_push', 'pr_create'],
  },
  {
    id: 'merge',
    label: 'Merge it automatically',
    text: 'The pull request is merged when its checks pass, without anyone reviewing the code.',
    effects: ['git_push', 'pr_create', 'pr_merge'],
  },
  {
    id: 'board',
    label: "Follow the board's instructions",
    text: 'If they say so, the code goes straight into a shared branch such as main, without review. Otherwise a pull request is opened.',
    effects: ['git_push', 'pr_create', 'git_push_shared'],
  },
  {
    id: 'local',
    label: 'Keep it on this computer',
    text: 'The code is saved on its own branch, but nothing is sent to GitHub.',
    effects: [],
  },
];
const DELIVERY_EFFECTS = DELIVERY.flatMap(option => option.effects);

const WITHOUT_CHOICE = {
  none: "This board is not connected to GitHub. The code is changed directly in the board's folder, and that can't be undone from here.",
  local: "This board's folder is not connected to GitHub. The code is saved on its own branch on this computer.",
};

function deliveryFrom(selected, autoComplete) {
  if (selected.includes('git_push_shared')) return 'board';
  if (!selected.includes('git_push') || !selected.includes('pr_create')) return 'local';
  return autoComplete && selected.includes('pr_merge') ? 'merge' : 'review';
}

export default function StartPanel({ agentName, options, autoComplete, starting, error, onStart }) {
  const [delivery, setDelivery] = useState(() => deliveryFrom(options.selected, autoComplete));
  const others = options.available.filter(id => !DELIVERY_EFFECTS.includes(id));
  const [chosen, setChosen] = useState(() => options.selected.filter(id => others.includes(id)));
  const toggle = id => setChosen(ids => (ids.includes(id) ? ids.filter(i => i !== id) : [...ids, id]));

  function start() {
    const code = options.git === 'remote' ? DELIVERY.find(option => option.id === delivery) : null;
    onStart({
      allowed_effects: [...chosen, ...(code?.effects || [])],
      ...(code && { auto_complete: code.id === 'merge' }),
    });
  }

  return (
    <div className="rounded-xl border border-border bg-surface-2 p-4 space-y-4">
      <p className="text-base font-semibold text-gray-200">Ready to start</p>

      {options.git === 'remote' && (
        <fieldset className="space-y-1.5">
          <legend className="mb-2 text-sm font-medium text-gray-300">What happens when the code is finished?</legend>
          {DELIVERY.map(option => (
            <label
              key={option.id}
              className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 transition-colors ${
                delivery === option.id ? 'border-accent bg-surface-3' : 'border-border hover:bg-surface-3'
              }`}
            >
              <input
                type="radio"
                name="delivery"
                className="mt-0.5 h-4 w-4 shrink-0 accent-accent focus:outline-none focus:ring-2 focus:ring-accent"
                checked={delivery === option.id}
                onChange={() => setDelivery(option.id)}
              />
              <span>
                <span className="block text-sm font-medium text-gray-200">{option.label}</span>
                <span className="block text-sm text-gray-400">{option.text}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {WITHOUT_CHOICE[options.git] && <p className="text-sm text-gray-400">{WITHOUT_CHOICE[options.git]}</p>}
      {options.capability === 'perm_qa_tester' && (options.environment
        ? <p className="text-sm text-gray-400">Tests the app at {options.environment.url}{options.environment.login === 'person' ? '. A browser window opens for you to log in first.' : '.'} Start when the right version is there.</p>
        : <p className="text-sm text-amber-300">This board has no test environment. Add one under Connections in the board settings first.</p>)}

      {others.length > 0 && (
        <fieldset className="space-y-2">
          <legend className="mb-2 text-sm font-medium text-gray-300">The agent may also</legend>
          {others.map(id => (
            <label key={id} className="flex cursor-pointer items-start gap-2.5 text-sm text-gray-300">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 shrink-0 accent-accent focus:outline-none focus:ring-2 focus:ring-accent"
                checked={chosen.includes(id)}
                onChange={() => toggle(id)}
              />
              {effectLabel(id)}
            </label>
          ))}
        </fieldset>
      )}

      {error && <p className="text-sm text-red-400">{error}</p>}

      <button
        onClick={start}
        disabled={starting}
        className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-sm font-medium text-white hover:bg-accent/80 focus:outline-none focus:ring-2 focus:ring-accent disabled:cursor-not-allowed disabled:opacity-40 transition-colors"
      >
        <Play size={13} />
        {starting ? 'Starting…' : `Start ${agentName || 'task'}`}
      </button>
    </div>
  );
}
