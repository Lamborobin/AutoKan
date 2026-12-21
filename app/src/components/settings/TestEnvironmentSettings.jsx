import { useEffect, useState } from 'react';
import { projectsApi } from '../../api';

const LOGINS = [
  { id: 'none', label: 'No login', text: 'The QA Tester starts at once.' },
  { id: 'person', label: 'A person logs in', text: 'A browser window opens and the task waits until you have logged in.' },
];

export default function TestEnvironmentSettings({ project }) {
  const [environment, setEnvironment] = useState(undefined);
  const [url, setUrl] = useState('');
  const [login, setLogin] = useState('none');
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');

  useEffect(() => {
    setEnvironment(undefined);
    setError('');
    setSaved('');
    projectsApi.testEnvironment(project.id)
      .then(found => {
        setEnvironment(found);
        setUrl(found?.url || '');
        setLogin(found?.login || 'none');
        setConfirmed(!!found);
      })
      .catch(() => setEnvironment(null));
  }, [project.id]);

  async function save() {
    setSaving(true); setError(''); setSaved('');
    try {
      const next = await projectsApi.saveTestEnvironment(project.id, { url: url.trim(), login, confirmed });
      setEnvironment(next);
      setUrl(next.url);
      setSaved('Saved');
    } catch (e) {
      setError(e.response?.data?.error || 'Could not save the test environment');
    } finally { setSaving(false); }
  }

  async function remove() {
    setSaving(true); setError(''); setSaved('');
    try {
      await projectsApi.removeTestEnvironment(project.id);
      setEnvironment(null);
      setUrl(''); setLogin('none'); setConfirmed(false);
    } catch {
      setError('Could not remove the test environment');
    } finally { setSaving(false); }
  }

  if (environment === undefined) return null;
  const changed = !environment || environment.url !== url.trim() || environment.login !== login;

  return (
    <section className="mt-10 space-y-4 border-t border-border pt-8">
      <div className="space-y-1">
        <h3 className="text-base font-semibold text-gray-200">Test environment</h3>
        <p className="text-sm text-gray-500">
          Where the QA Tester uses the running app, the way a customer would. Never the live site.
        </p>
      </div>

      <label className="block space-y-1.5">
        <span className="text-sm font-medium text-gray-300">Address</span>
        <input
          type="url"
          value={url}
          onChange={e => { setUrl(e.target.value); setSaved(''); }}
          placeholder="http://localhost:5173"
          className="w-full rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm text-gray-200 focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent"
        />
      </label>

      <fieldset className="space-y-1.5">
        <legend className="mb-2 text-sm font-medium text-gray-300">Login</legend>
        {LOGINS.map(option => (
          <label key={option.id} className="flex cursor-pointer items-start gap-2.5">
            <input
              type="radio"
              name="test-environment-login"
              className="mt-0.5 h-4 w-4 shrink-0 accent-accent focus:outline-none focus:ring-2 focus:ring-accent"
              checked={login === option.id}
              onChange={() => { setLogin(option.id); setSaved(''); }}
            />
            <span>
              <span className="block text-sm text-gray-200">{option.label}</span>
              <span className="block text-sm text-gray-500">{option.text}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <label className="flex cursor-pointer items-start gap-2.5 text-sm text-gray-300">
        <input
          type="checkbox"
          className="mt-0.5 h-4 w-4 shrink-0 accent-accent focus:outline-none focus:ring-2 focus:ring-accent"
          checked={confirmed}
          onChange={e => setConfirmed(e.target.checked)}
        />
        This is a test environment with test data only. What the QA Tester sees is sent to the AI.
      </label>

      {error && <p className="text-sm text-red-400">{error}</p>}

      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={save}
          disabled={saving || !url.trim() || !confirmed || !changed}
          className="rounded-lg bg-accent px-3 py-2 text-sm font-medium text-white hover:bg-accent/80 focus:outline-none focus:ring-2 focus:ring-accent disabled:cursor-not-allowed disabled:opacity-40 transition-colors"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
        {environment && (
          <button
            type="button"
            onClick={remove}
            disabled={saving}
            className="rounded-lg px-3 py-2 text-sm text-red-400 hover:text-red-300 focus:outline-none focus:ring-2 focus:ring-accent disabled:opacity-40 transition-colors"
          >
            Remove
          </button>
        )}
        {saved && <span className="text-sm text-green-400">{saved}</span>}
      </div>
    </section>
  );
}
