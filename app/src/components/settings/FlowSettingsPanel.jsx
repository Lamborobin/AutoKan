import { useState } from 'react';

const STEPS = [
  { id: 'review_before_verifying', label: 'Review before verifying', text: 'Finished work waits in Human Action until a person has looked at it. Then it is verified.' },
  { id: 'approve_before_done', label: 'Approve before done', text: 'Verified work waits in Human Action until a person moves it to Done.' },
];
const KINDS = [
  { id: 'documents', label: 'Documents', capability: 'perm_producing' },
  { id: 'code', label: 'Code', capability: 'perm_coding' },
];

export default function FlowSettingsPanel({ project, updateProject }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const hidden = JSON.parse(project.hidden_capability_ids || '[]');
  const kinds = KINDS.filter(kind => !hidden.includes(kind.capability));
  const settings = project.flow_settings || {};

  async function toggle(step, kind) {
    const chosen = settings[step] || [];
    setSaving(true);
    setError('');
    try {
      await updateProject(project.id, {
        flow_settings: { ...settings, [step]: chosen.includes(kind) ? chosen.filter(k => k !== kind) : [...chosen, kind] },
      });
    } catch (err) {
      setError(err.response?.data?.error || 'Could not save the setting');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      {STEPS.map(step => (
        <div key={step.id} className="rounded-xl border border-border bg-surface-1 p-4">
          <p className="text-sm font-medium text-gray-200">{step.label}</p>
          <p className="mt-1 text-sm text-gray-400">{step.text}</p>
          {step.id === 'review_before_verifying' && kinds.some(kind => kind.id === 'code') && (
            <p className="mt-1 text-sm text-gray-500">Code with a pull request is reviewed when it is merged, so this does not apply to it.</p>
          )}
          <div className="mt-3 flex gap-5">
            {kinds.map(kind => (
              <label key={kind.id} className="flex items-center gap-2 text-sm text-gray-300">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-accent focus:outline-none focus:ring-2 focus:ring-accent"
                  checked={(settings[step.id] || []).includes(kind.id)}
                  disabled={saving}
                  onChange={() => toggle(step.id, kind.id)}
                />
                {kind.label}
              </label>
            ))}
          </div>
        </div>
      ))}
      {error && <p className="text-sm text-red-400">{error}</p>}
    </div>
  );
}
