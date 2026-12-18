const { execSync } = require('child_process');

const PR_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/;
const FAILED_CHECKS = ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'];

function originOf(repoPath) {
  try { return execSync('git remote get-url origin', { cwd: repoPath, stdio: 'pipe' }).toString().trim(); } catch { return ''; }
}

function tokenFor(repoPath) {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  return repoPath ? originOf(repoPath).match(/https:\/\/[^:]+:([^@]+)@github\.com/)?.[1] || null : null;
}

async function request(path, { method = 'GET', body, repoPath } = {}) {
  const token = tokenFor(repoPath);
  if (!token && method !== 'GET') return null;
  try {
    const response = await fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        'User-Agent': 'AutoKan',
        Accept: 'application/vnd.github.v3+json',
        ...(token ? { Authorization: `token ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    return response.ok ? await response.json() : null;
  } catch { return null; }
}

function repoOfPr(url) {
  const match = String(url || '').match(PR_URL);
  return match && { path: `/repos/${match[1]}/${match[2]}`, number: Number(match[3]) };
}

async function createPr({ title, body, head, base, repoPath }) {
  const match = originOf(repoPath).match(/github\.com[/:]([^/]+)\/(.+?)(?:\.git)?$/);
  if (!match) return null;
  const pr = await request(`/repos/${match[1]}/${match[2]}/pulls`, { method: 'POST', body: { title, body, head, base }, repoPath });
  return pr?.html_url ? { url: pr.html_url, number: pr.number } : null;
}

async function readPr(url, repoPath) {
  const repo = repoOfPr(url);
  const pr = repo && await request(`${repo.path}/pulls/${repo.number}`, { repoPath });
  if (!pr?.state) return null;
  return {
    status: pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : 'open',
    target: pr.base?.ref,
    commit: pr.merged_at ? pr.merge_commit_sha : null,
    head: pr.head?.sha,
  };
}

async function mergePr(url, head, repoPath) {
  const repo = repoOfPr(url);
  const result = repo && await request(`${repo.path}/pulls/${repo.number}/merge`, { method: 'PUT', body: { merge_method: 'merge', sha: head }, repoPath });
  return !!result?.merged;
}

async function readChecks(url, commit, repoPath) {
  const repo = repoOfPr(url);
  if (!repo) return null;
  const [runs, statuses] = await Promise.all([
    request(`${repo.path}/commits/${commit}/check-runs?per_page=100`, { repoPath }),
    request(`${repo.path}/commits/${commit}/status?per_page=100`, { repoPath }),
  ]);
  if (!runs || !statuses) return null;
  const checks = [
    ...(runs.check_runs || []).map(run => ({
      name: run.name,
      result: run.status !== 'completed' ? 'pending' : FAILED_CHECKS.includes(run.conclusion) ? 'failed' : 'passed',
      details: [run.output?.title, run.output?.summary].filter(Boolean).join('\n').slice(0, 2000),
    })),
    ...(statuses.statuses || []).map(status => ({
      name: status.context,
      result: status.state === 'pending' ? 'pending' : status.state === 'success' ? 'passed' : 'failed',
      details: status.description || '',
    })),
  ];
  const failed = checks.filter(check => check.result === 'failed');
  return { total: checks.length, failed, state: failed.length ? 'failed' : checks.some(check => check.result === 'pending') ? 'pending' : 'passed' };
}

module.exports = { createPr, readPr, mergePr, readChecks };
