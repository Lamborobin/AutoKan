const { getDb } = require('../db');

const LOGINS = ['none', 'person'];

function readEnvironment(projectId, db = getDb()) {
  return db.prepare('SELECT project_id, url, login, updated_by, updated_at FROM test_environments WHERE project_id = ?').get(projectId) || null;
}

function checkAddress(text) {
  let address;
  try { address = new URL(String(text || '').trim()); } catch { return { error: 'Enter a full address, starting with http:// or https://' }; }
  if (!['http:', 'https:'].includes(address.protocol)) return { error: 'The address must start with http:// or https://' };
  if (address.username || address.password) return { error: 'Leave the login out of the address' };
  return { url: address.href };
}

function saveEnvironment(projectId, { url, login = 'none', confirmed }, userId, db = getDb()) {
  if (!confirmed) return { error: 'Confirm that this is a test environment and not the live site' };
  if (!LOGINS.includes(login)) return { error: `Login must be one of: ${LOGINS.join(', ')}` };
  const checked = checkAddress(url);
  if (checked.error) return checked;
  db.prepare(`
    INSERT INTO test_environments (project_id, url, login, updated_by, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(project_id) DO UPDATE SET url = excluded.url, login = excluded.login, updated_by = excluded.updated_by, updated_at = CURRENT_TIMESTAMP
  `).run(projectId, checked.url, login, userId || null);
  console.log(`[TestEnvironment] ${userId || 'someone'} set the test environment of ${projectId} to ${checked.url} (login: ${login})`);
  return { environment: readEnvironment(projectId, db) };
}

function removeEnvironment(projectId, userId, db = getDb()) {
  db.prepare('DELETE FROM test_environments WHERE project_id = ?').run(projectId);
  console.log(`[TestEnvironment] ${userId || 'someone'} removed the test environment of ${projectId}`);
}

module.exports = { LOGINS, readEnvironment, saveEnvironment, removeEnvironment, checkAddress };
