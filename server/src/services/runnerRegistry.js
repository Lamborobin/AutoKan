const runnersRegistry = require('../seed/runners.json');

// ── Runner registry helpers ──────────────────────────────────────────────────
// Single source of truth for (capability, column) → handler mapping lives in
// server/src/seed/runners.json. Adding a new runner = add a registry entry +
// (optionally) create the personality_file + (if no existing handler fits) implement one below.

function findRunner(capability, columnId) {
  return runnersRegistry.runners.find(r => r.capability === capability && r.column === columnId) || null;
}

function getAgentCapability(agent) {
  try {
    const roleIds = JSON.parse(agent.role_ids || '[]');
    return roleIds.find(r => r.startsWith('perm_')) || null;
  } catch { return null; }
}

// Used when a retriable failure sends a task back a stage (Verify → Producing) — the task needs to land back on the agent who does that
// work, not stay pointed at whoever just failed it.
function findAgentWithCapability(db, projectId, capability) {
  const candidates = db.prepare('SELECT * FROM agents WHERE project_id = ? AND active = 1').all(projectId);
  return candidates.find(a => getAgentCapability(a) === capability) || null;
}

function capabilityThat(does, kind) {
  return runnersRegistry.capabilities.find(c => c[does] === kind)?.id || null;
}

module.exports = { capabilityThat, findRunner, getAgentCapability, findAgentWithCapability };
