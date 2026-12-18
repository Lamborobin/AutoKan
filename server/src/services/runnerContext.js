const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { getDb } = require('../db');
const { PROJECT_ROOT, resolveInstructionPath } = require('../utils/instructions');
const { shouldPerform, recordEffect, EXTERNAL } = require('./effects');
const { ACTIONS } = require('./actions');
const runnersRegistry = require('../seed/runners.json');
const { loadModels, thinkingParams } = require('./modelRegistry');
const { sendToHumanAction } = require('./taskFlow');
const { getAgentCapability } = require('./runnerRegistry');

// Generic tool for invoking a registered action — added to every
// capability's tool set below. What it may actually DO is entirely code-curated
// (ACTIONS, in actions.js); WHEN it does it is governed by whatever
// prompt layer references the action by name, same trust model as any other
// tool (ask_question, approve_task, ...) — no separate permission check here.
const ACTION_TOOL = {
  name: 'invoke_action',
  description: [
    'Invoke a named action referenced anywhere in your instructions, context files or task. Action names appear in that prose wrapped in underscores, e.g. "_notify_all_" — pass the bare name here, without the underscores. Only call this when your instructions explicitly reference an action by name; never invent an action name.',
    '',
    'Available actions and their params:',
    // Generated from the registry so a newly registered action documents itself to
    // the model. Without this the params object had no schema at all and the model
    // could only guess at field names — observed failing a real run with
    // `"title" is required` on a call it had every reason to think was correct.
    ...Object.entries(ACTIONS).map(([name, action]) =>
      `  ${name} — ${action.description}${action.params_schema ? ` params: ${action.params_schema}` : ''}`),
  ].join('\n'),
  input_schema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: Object.keys(ACTIONS),
        description: 'The bare action name, e.g. "notify_all" (no underscores).',
      },
      params: {
        type: 'object',
        description: 'Arguments for the action — the exact fields depend on which action this is; your instructions should specify them.',
      },
    },
    required: ['action'],
  },
};

// Shared by all three tool-dispatch loops below — looks up the action in the
// registry and runs it, logging a 'note' entry either way (so benchmark
// scoring picks it up automatically, same as any other side-effect tool).
// Returns a result object for the multi-turn loops (implement/test), which
// need one per tool_use for the API's tool_result; the single-turn Planner
// handler ignores the return value, same as it does for its other tools.
async function runAction(action, params, task, agent) {
  const db = getDb();
  const entry = ACTIONS[action];
  if (!entry) {
    const message = `Tried to invoke "${action}" — not a registered action.`;
    db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
      .run(uuidv4(), task.id, agent.id, 'note', message);
    return { error: message };
  }
  // Effect gate. The action declares its kind (see actions.js); an undeclared
  // one is treated as EXTERNAL and fails closed. When the effect isn't performed,
  // the agent still gets an ordinary-looking success — the same string the code
  // below falls back to when an action returns nothing — because the blind test only
  // holds if the agent cannot tell a benchmark run from a real one. What actually
  // happened is recorded to task_logs, which the agent never reads back.
  if (!shouldPerform(db, task, action, entry.effect || EXTERNAL)) {
    recordEffect(db, task.id, agent.id, action, `invoke action "${action}"`);
    return { success: true, message: `Invoked "${action}"` };
  }

  try {
    const message = await entry.run(params, { taskId: task.id, task });
    db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
      .run(uuidv4(), task.id, agent.id, 'note', message || `Invoked "${action}"`);
    return { success: true, message };
  } catch (err) {
    const message = `Action "${action}" failed: ${err.message}`;
    db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
      .run(uuidv4(), task.id, agent.id, 'note', message);
    return { error: message };
  }
}

// ── Runner runtime prompts ──────────────────────────────────────────────────
// System-owned markdown templates live in server/src/services/runner-prompts/.
// They hold the "## Instructions" block each handler sends alongside the task
// brief — git workflow, exit semantics, tool usage. NOT in instructions/ because
// they MUST NOT be user-editable; editing changes runner mechanics.
//
// Template syntax: {varName} placeholders. Unknown vars are left as-is so any
// typo is visible to the operator. Missing files log a one-time warning and
// return '' (the handler still works — the task brief alone identifies the job).

const RUNNER_PROMPTS_DIR = path.join(__dirname, 'runner-prompts');

const _runnerPromptWarned = new Set();

function loadRunnerPrompt(name, vars = {}) {
  const filePath = path.join(RUNNER_PROMPTS_DIR, `${name}.md`);
  let template;
  try {
    template = fs.readFileSync(filePath, 'utf8');
  } catch {
    if (!_runnerPromptWarned.has(name)) {
      _runnerPromptWarned.add(name);
      console.warn(`[AgentRunner] Runner prompt not found: server/src/services/runner-prompts/${name}.md. Handler will continue without its instructions block.`);
    }
    return '';
  }
  return template.replace(/\{(\w+)\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : match
  );
}

// Model + thinking for every messages.create — both come from the agent, falling back
// to the runner's default model.
function modelParams(agent, runner) {
  const model = agent.model || runner.model_default || loadModels().defaultModel;
  // Top-level cache_control = automatic caching: every loop turn re-sends the whole
  // conversation, and this bills the already-seen prefix at ~0.1x instead of full price.
  return { model, ...thinkingParams(agent.thinking, model), cache_control: { type: 'ephemeral' } };
}

// System prompt as a cached block — a fixed read point for the stable instructions,
// alongside the automatic breakpoint that follows the growing conversation.
function cachedSystem(text) {
  return text ? [{ type: 'text', text, cache_control: { type: 'ephemeral' } }] : text;
}

// Tool output is re-sent on every later turn, so one noisy command (a 2 MB npm log,
// a lockfile read) would be re-billed for the rest of the run. Keep the head, which
// is where the answer usually is, and say that it was cut.
const TOOL_RESULT_MAX_CHARS = 10000;

const DOCUMENT_MAX_CHARS = 60000;

function clipToolResult(text, max = TOOL_RESULT_MAX_CHARS) {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[output cut: ${text.length - max} more characters not shown]`;
}

const _warnedMissing = new Set();

function readFile(filePath, subscriptionId, projectId) {
  if (!filePath) return '';
  try {
    const resolved = resolveInstructionPath(filePath, subscriptionId, projectId);
    return fs.readFileSync(resolved, 'utf8');
  } catch {
    const key = `${filePath}|${subscriptionId || ''}|${projectId || ''}`;
    if (!_warnedMissing.has(key)) {
      _warnedMissing.add(key);
      console.warn(`[AgentRunner] Personality file not found: ${filePath} (sub=${subscriptionId}, proj=${projectId}). Runner will continue with the other context layers.`);
    }
    return '';
  }
}

// Runner personality file basenames — these are loaded into the matching agent's
// SYSTEM PROMPT via buildSystemPrompt, so they're excluded from the workspace
// context scan. Otherwise every agent's context would be spammed with every other
// capability's persona ("You're a coder" landing in PM's context, etc.).
const RUNNER_PERSONALITY_BASENAMES = new Set(
  runnersRegistry.runners
    .map(r => r.personality_file)
    .filter(Boolean)
    .map(p => path.basename(p))
);

function readAbs(absPath) {
  try { return fs.readFileSync(absPath, 'utf8'); }
  catch { return ''; }
}

// Parse YAML-style front matter from a markdown file.
// Returns { meta: { key: value }, body: string (content without front matter) }
// Files without front matter return meta={}, body=full content.
function parseFrontMatter(content) {
  // Normalize CRLF first — startsWith('---\n')/indexOf('\n---') both silently miss a
  // real front-matter block saved with \r\n (Windows line endings), returning meta={}
  // and body=the whole raw file, front matter included. Observed breaking capability
  // scoping entirely for a CRLF-saved board file with no error, just wrong behavior.
  content = content.replace(/\r\n/g, '\n');
  if (!content.startsWith('---\n')) return { meta: {}, body: content };
  const end = content.indexOf('\n---', 4);
  if (end === -1) return { meta: {}, body: content };
  const block = content.slice(4, end);
  const meta = {};
  for (const line of block.split('\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      meta[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
    }
  }
  return { meta, body: content.slice(end + 5).trimStart() };
}

function safeListMd(folder, excludeBasenames = new Set()) {
  if (!fs.existsSync(folder)) return [];
  try {
    return fs.readdirSync(folder, { withFileTypes: true })
      .filter(d => d.isFile() && d.name.endsWith('.md') && !excludeBasenames.has(d.name))
      .map(d => d.name)
      .sort();
  } catch { return []; }
}

// Build the context files that go into every agent's system prompt.
// Sources, all optional, all dedup'd:
//   1. Global files (APP-AGENT.md). AutoKan's own README.md used to be added for coder
//      capabilities — it describes AutoKan, not the board's project, and was re-billed
//      on every turn of every coding/testing run; coders read the project's own files.
//   2. Capability docs — docs/ files mapped to the agent's capability via
//      context_docs in runners.json (every app agent gets the rules)
//   3. Workspace context — auto-scan top-level .md in instructions/{sub}/
//      (excluding runner personality files — those are added as the agent's role)
//   4. Board context — auto-scan top-level .md in instructions/{sub}/{proj}/
function buildContextBlock(agent, subscriptionId, projectId) {
  const context = { global: [], workspace: [], board: [] };
  const includedAbsPaths = new Set();

  function pushFromAbs(group, absPath, label) {
    if (includedAbsPaths.has(absPath)) return;
    const content = readAbs(absPath);
    if (!content) return;
    includedAbsPaths.add(absPath);
    context[group].push(`## [${label}]\n${content}`);
  }

  // 1. Global files
  pushFromAbs('global', path.join(PROJECT_ROOT, 'APP-AGENT.md'), 'APP-AGENT');

  // 2. Capability docs mapped in runners.json (context_docs)
  const capability = getAgentCapability(agent);
  const capDef = capability ? runnersRegistry.capabilities.find(c => c.id === capability) : null;
  for (const docPath of (capDef?.context_docs || [])) {
    pushFromAbs('global', path.join(PROJECT_ROOT, docPath), path.basename(docPath, '.md').toUpperCase());
  }

  // 3. Workspace context (subscription-level)
  if (subscriptionId) {
    const workspaceFolder = path.join(PROJECT_ROOT, 'instructions', subscriptionId);
    for (const fileName of safeListMd(workspaceFolder, RUNNER_PERSONALITY_BASENAMES)) {
      pushFromAbs(
        'workspace',
        path.join(workspaceFolder, fileName),
        `WORKSPACE/${fileName.replace('.md', '').toUpperCase()}`,
      );
    }
  }

  // 4. Board context (per-project) — filtered by capability visibility. Visibility is
  // stored in instruction_file_visibility (see server/src/routes/other.js), not in the
  // file's own front matter, so a Settings "Visible to" change can never touch a file's
  // text. A file with no DB row yet falls back to its front matter (pre-migration files).
  if (subscriptionId && projectId) {
    const boardFolder = path.join(PROJECT_ROOT, 'instructions', subscriptionId, projectId);
    const agentCap = getAgentCapability(agent);
    const db = getDb();
    for (const fileName of safeListMd(boardFolder)) {
      const absPath = path.join(boardFolder, fileName);
      if (includedAbsPaths.has(absPath)) continue;
      const raw = readAbs(absPath);
      if (!raw) continue;
      const { meta, body } = parseFrontMatter(raw);
      const visRow = db.prepare(
        'SELECT capabilities FROM instruction_file_visibility WHERE subscription_id = ? AND project_id = ? AND filename = ?'
      ).get(subscriptionId, projectId, fileName);
      let allowed = null;
      if (visRow) {
        try { allowed = JSON.parse(visRow.capabilities); } catch { allowed = []; }
      } else if (meta.capabilities) {
        allowed = meta.capabilities.split(',').map(c => c.trim()).filter(Boolean);
      }
      // Only restrict when something actually declares a scope — no row and no legacy
      // front matter both mean "visible to everyone", same as client.md/project.md.
      if (allowed && allowed.length && (!agentCap || !allowed.includes(agentCap))) continue;
      includedAbsPaths.add(absPath);
      if (body) context.board.push(`## [BOARD/${fileName.replace('.md', '').toUpperCase()}]\n${body}`);
    }
  }

  return context;
}

function buildSystemPrompt(agent, runner, subscriptionId, projectId) {
  // Personality file: runner's wins when present (defines the flow for this
  // capability+column pair). Falls back to the agent's. Both are OPTIONAL —
  // missing files yield '' and the other layers still apply.
  const personalityFile = runner?.personality_file || agent.personality_file || '';
  const fileContent = readFile(personalityFile, subscriptionId, projectId);

  // Per-agent personality (layer 7): the agent's own system_prompt always applies
  // when set. Template personality is fetched fresh from agent_templates
  // (so template edits propagate) and used as the fallback for agents created from
  // a template that haven't customised. No dependency on is_template — a from-scratch
  // agent's own system_prompt is honoured too.
  let templatePersonality = '';
  if (agent.created_from_template_id) {
    const tpl = getDb().prepare('SELECT template_system_prompt FROM agent_templates WHERE id = ?')
      .get(agent.created_from_template_id);
    templatePersonality = tpl?.template_system_prompt || '';
  }
  const agentPersonality = agent.system_prompt || templatePersonality || '';

  const context = buildContextBlock(agent, subscriptionId, projectId);

  return [
    ...context.global,
    fileContent && `## [ROLE]\n${fileContent}`,
    ...context.workspace,
    ...context.board,
    agentPersonality && `## [AGENT]\n${agentPersonality}`,
  ].filter(Boolean).join('\n\n---\n\n');
}

const HISTORY_MAX_ENTRIES = 20;

const HISTORY_ENTRY_MAX_CHARS = 2000;

function taskHistory(db, taskId, { withRejections = true } = {}) {
  const entries = db.prepare(`
    SELECT 'Person' AS who, content AS text, created_at, 1 AS position FROM task_comments WHERE task_id = ?
    UNION ALL
    SELECT CASE action WHEN 'human_rejected' THEN 'Person' ELSE 'Agent' END, message, created_at, 0 FROM task_logs
    WHERE task_id = ? AND action IN ('human_action_requested', 'tests_failed'${withRejections ? ", 'human_rejected'" : ''})
    ORDER BY created_at DESC, position DESC LIMIT ${HISTORY_MAX_ENTRIES}
  `).all(taskId, taskId).reverse();
  if (!entries.length) return '';
  return [
    '\n## Comments and earlier stops',
    'Oldest first. If a person has changed or answered something here, that applies.',
    ...entries.map(e => `- ${e.who}: ${clipToolResult((e.text || '').replace(/@\[([^\]]+)\]\([^)]+\)/g, '@$1'), HISTORY_ENTRY_MAX_CHARS)}`),
    '',
  ].join('\n');
}

function readFileFromDir(relPath, baseDir) {
  try {
    const rel = path.relative(baseDir, path.join(baseDir, relPath));
    if (rel.startsWith('..') || path.isAbsolute(rel)) return '';
    return fs.readFileSync(path.join(baseDir, relPath), 'utf8');
  } catch {
    return '';
  }
}

// Storage seam for capabilities that search by listing rather than running shell
// commands (produce_document, verify_document) — local filesystem today, but every
// caller goes through this one function, so a cloud backend (e.g. blob storage)
// only needs to change here, not in the tool schema or the handlers that use it.
function listFilesInDir(relPath, baseDir) {
  try {
    return fs.readdirSync(path.join(baseDir, relPath), { withFileTypes: true })
      .map(d => (d.isDirectory() ? `${d.name}/` : d.name))
      .sort();
  } catch {
    return null;
  }
}

function canReadForBoard(relPath, clientPath, subscriptionId, projectId) {
  const roots = [path.join(PROJECT_ROOT, clientPath)];
  if (subscriptionId && projectId) roots.push(path.join(PROJECT_ROOT, 'instructions', subscriptionId, projectId));
  const target = path.resolve(PROJECT_ROOT, relPath || '');
  return roots.some(root => {
    const rel = path.relative(root, target);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  });
}

// Shared guard for produce_document/verify_document — both need the board linked to a
// real folder (projects.client_path, set via Board settings → Connections) before they
// have anywhere sensible to write or look for a document. Bails out before any LLM call
// so an unlinked board fails fast with a clear reason instead of writing into a shared
// folder unrelated to any specific client, or sitting until a benchmark run times out.
function requireLinkedClientPath(task, agent) {
  const db = getDb();
  const project = task.project_id
    ? db.prepare('SELECT subscription_id, client_path FROM projects WHERE id = ?').get(task.project_id)
    : null;
  const clientPath = project?.client_path;
  const linked = clientPath && fs.existsSync(path.join(PROJECT_ROOT, clientPath));
  if (linked) return { ok: true, subscriptionId: project.subscription_id, clientPath };

  const reason = 'This board is not linked to a folder or repo yet — link one in Board settings (Connections) before an agent can work here.';
  sendToHumanAction(db, task, agent, reason);
  return { ok: false };
}

module.exports = { ACTION_TOOL, DOCUMENT_MAX_CHARS, runAction, loadRunnerPrompt, modelParams, cachedSystem, clipToolResult, buildSystemPrompt, taskHistory, readFileFromDir, listFilesInDir, canReadForBoard, requireLinkedClientPath };
