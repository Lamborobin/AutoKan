const fs = require('fs');
const path = require('path');
const https = require('https');
const { v4: uuidv4 } = require('uuid');
const { exec, execSync } = require('child_process');
const util = require('util');
const { getDb } = require('../db');
const { broadcast } = require('../sse');
const { resolveInstructionPath } = require('../utils/instructions');
const { notifyHumanActionMembers, shouldPerform, countsAsPerformed, recordEffect, runModeOf, BENCHMARK, EXTERNAL, GIT_PUSH, GIT_PUSH_SHARED, PR_CREATE, PR_MERGE } = require('./effects');
const { writeFileSafe } = require('../utils/writeGuard');
const { ACTIONS } = require('./actions');
const runnersRegistry = require('../seed/runners.json');
const { settleOwner, previousWorker } = require('../utils/assignment');
const { createNotification } = require('./notificationsService');
const { testOutcome } = require('../utils/testResults');
const { runCommand, stopProcessTree } = require('./projectCommands');
const { loadModels, thinkingParams } = require('./modelRegistry');
const { API_TIMEOUT_MS, usageStore, newUsageMeter, createMessage, withHardTimeout, stopReason, actionsNamedIn, isStopped, throwIfStopped, onStop } = require('./aiClient');
const { detectRepo, worktreePathFor, taskBranch, currentBranch, readBranches, createWorktree, keepOnTaskBranch, isOnRemote, renameBranch, pushTargets, removeWorktree, checkoutForTesting, removeTestCheckout, saveNewTests } = require('./gitWorkspace');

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

function broadcastTask(db, taskId) {
  const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!t) return;
  const isLocked = t.pm_approval_status != null &&
    !(t.pm_approval_status === 'approved' && t.human_approval_status === 'approved');
  broadcast('task_updated', {
    task: {
      ...t,
      tags: JSON.parse(t.tags || '[]'),
      metadata: JSON.parse(t.metadata || '{}'),
      pm_checklist: t.pm_checklist ? JSON.parse(t.pm_checklist) : null,
      is_locked: isLocked,
      is_running: isRunning(taskId),
    },
  });
}

const execAsync = util.promisify(exec);

const PROJECT_ROOT = path.join(__dirname, '../../..');

// ---------------------------------------------------------------------------
// GitHub PR creation (no gh CLI required — uses token from env or git remote)
// ---------------------------------------------------------------------------

// repoPath is the repository the PR belongs to — the BOARD's linked repo, not
// AutoKan. These used to read AutoKan's own origin unconditionally, which was
// harmless only while the Coder worked inside an AutoKan worktree. Now that it
// works in the board's project, resolving AutoKan here would open a pull request
// against the wrong repository, for a branch that only exists in the other one.
function getGithubToken(repoPath = PROJECT_ROOT) {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    const remote = require('child_process')
      .execSync('git remote get-url origin', { cwd: repoPath }).toString().trim();
    const match = remote.match(/https:\/\/[^:]+:([^@]+)@github\.com/);
    return match ? match[1] : null;
  } catch { return null; }
}

function getGithubRepoInfo(repoPath = PROJECT_ROOT) {
  try {
    const remote = require('child_process')
      .execSync('git remote get-url origin', { cwd: repoPath }).toString().trim();
    const match = remote.match(/github\.com[/:]([^/]+)\/(.+?)(?:\.git)?$/);
    return match ? { owner: match[1], repo: match[2] } : null;
  } catch { return null; }
}

function githubRequest({ path, method = 'GET', body = null, repoPath = PROJECT_ROOT }) {
  const token = getGithubToken(repoPath);
  const repoInfo = getGithubRepoInfo(repoPath);
  if (!token || !repoInfo) return Promise.resolve(null);

  const payload = body ? JSON.stringify(body) : null;
  const headers = {
    'Authorization': `token ${token}`,
    'User-Agent': 'AutoKan-agent-runner',
    'Accept': 'application/vnd.github.v3+json',
  };
  if (payload) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(payload);
  }

  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'api.github.com',
      path: path.replace('{owner}', repoInfo.owner).replace('{repo}', repoInfo.repo),
      method,
      headers,
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    if (payload) req.write(payload);
    req.end();
  });
}

async function createGithubPr({ title, body, head, base, repoPath = PROJECT_ROOT }) {
  const json = await githubRequest({
    path: '/repos/{owner}/{repo}/pulls',
    method: 'POST',
    body: { title, body, head, base },
    repoPath,
  });
  if (!json || !json.html_url) return null;
  return { url: json.html_url, number: json.number };
}

async function mergeGithubPr(prNumber, repoPath = PROJECT_ROOT) {
  const json = await githubRequest({
    path: `/repos/{owner}/{repo}/pulls/${prNumber}/merge`,
    method: 'PUT',
    body: { merge_method: 'merge' },
    repoPath,
  });
  return json && (json.merged === true || json.sha);
}

// ---------------------------------------------------------------------------
// Git worktree helpers — one isolated directory per implementation task
// ---------------------------------------------------------------------------

// What the run actually changed, captured BEFORE the worktree is torn down —
// otherwise the only artifact of a coding run is the agent's own prose summary,
// which is exactly the thing a benchmark should not have to take on trust.
// Logged under its own action rather than 'note' so it never gets mistaken for a
// side effect in benchmark scoring. Degrades honestly: a folder with no repo has
// no diff to give, and says so.
function captureWork(workDir, repo, start = 'HEAD') {
  if (!repo.isRepo) return null;
  try {
    const base = execSync(`git merge-base HEAD ${start}`, { cwd: workDir, stdio: 'pipe' }).toString().trim();
    const diff = execSync(`git add -A -N && git diff ${base} --stat && git diff ${base}`, { cwd: workDir, stdio: 'pipe', maxBuffer: 10 * 1024 * 1024 }).toString();
    if (!diff.trim()) return null;
    const LIMIT = 20000;
    return diff.length > LIMIT ? diff.slice(0, LIMIT) + '\n… (diff truncated)' : diff;
  } catch { return null; }
}

// The runner prompt has to describe the workflow that ACTUALLY applies. An agent
// told to push to a remote that does not exist will run the command, watch it
// fail, and treat that as a blocker — so the instructions degrade with the target
// instead of the server quietly skipping steps the agent still believes in.
function workflowVarsFor(repo, task, canPush, canPushShared, branches) {
  const taskId = task.id;
  const taskTitle = task.title;

  if (!repo.isRepo) {
    return {
      taskId, taskTitle,
      workspaceIntro: "You are working directly in the project folder. It is not a git repository, so there is no branch to create and nothing to commit or push — your edits are the deliverable.",
      gitWorkflow: [
        "1. Implement the change in this folder",
        "2. Call " + '`' + "task_complete" + '`' + " with a brief summary of what you changed",
      ].join("\n"),
      blockedGuidance: "leave the files in a working state",
    };
  }

  const { own, main } = branches;
  const branchIntro = `You are working in an isolated git worktree of this project, on branch \`${own}\`. The project's main branch is \`${main}\`. If your instructions describe another way of working with branches, such as another name, starting point or target, follow it: rename or switch branch here before you start, and give the target in \`task_complete\`. Otherwise stay on this branch.`
    + (canPushShared ? ' If they say to work without a pull request, commit here and push with `git push origin HEAD:<branch>`.' : '');
  const commitStep = "2. Commit all changes, with a message that starts with `[" + taskId + "]` and says what changed";

  if (!canPush) {
    return {
      taskId, taskTitle,
      workspaceIntro: branchIntro + " Commit your work but do not push.",
      gitWorkflow: ["1. Implement the change", commitStep, "3. Call " + '`' + "task_complete" + '`' + " with a brief summary"].join("\n"),
      blockedGuidance: "commit whatever you have first (" + '`' + "git add -A && git commit -m \"[" + taskId + "] WIP\"" + '`' + ")",
    };
  }

  return {
    taskId, taskTitle,
    workspaceIntro: branchIntro,
    gitWorkflow: ["1. Implement the change", commitStep, "3. " + '`' + "git push -u origin " + own + '`' + ", with your branch's name if you changed it", "4. Call " + '`' + "task_complete" + '`' + " with a brief summary"].join("\n"),
    blockedGuidance: "push whatever you have first (" + '`' + "git add -A && git commit -m \"[" + taskId + "] WIP\" && git push -u origin " + own + '`' + ")",
  };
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

const CHECKLIST_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    item: {
      type: 'string',
      description: 'A plain-language label for one decision or confirmation the client needs to make. Write from the client\'s perspective — what THEY need to decide, not what the developer will implement. Use simple language, no jargon. GOOD: "Should clicking Shoes open a product list or just a category page?" BAD: "Backend category exists or needs creation". GOOD: "Where should Shoes appear in the navigation?" BAD: "Menu placement specified (top-level or nested)". GOOD: "Should shoe products be shown right away or added later?" BAD: "Product data source confirmed". Never use meta/process labels like "Acceptance criteria defined" — instead ask the actual question that surfaces what done looks like.'
    },
    resolved: { type: 'boolean', description: 'True if this requirement is now confirmed by the conversation' }
  },
  required: ['item', 'resolved']
};

// Tools available to the clarify_and_approve handler — ask the human a
// clarifying question, or approve the task once everything is resolved.
const CLARIFICATION_TOOLS = [
  {
    name: 'ask_question',
    description: 'Ask the human everything that is still open, in one message. Always provide the updated checklist with resolved items marked.',
    input_schema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: 'Your message to the human, with the questions as a numbered list: "1. ... 2. ... 3. ...".'
        },
        checklist: {
          type: 'array',
          description: 'Full list of all planning checklist items. Mark resolved: true for items confirmed so far.',
          items: CHECKLIST_ITEM_SCHEMA
        }
      },
      required: ['question', 'checklist']
    }
  },
  {
    name: 'approve_task',
    description: 'Approve the task when ALL checklist items are resolved and the work can start.',
    input_schema: {
      type: 'object',
      properties: {
        comment: {
          type: 'string',
          description: "A clear requirements summary written so both the client and the person doing the work can understand it. Structure it as: **What to deliver** (one plain sentence), **Key decisions** (what was agreed during planning), **Done when** (concrete acceptance criteria). Keep it concise — 3-6 bullet points max."
        },
        acceptance_criteria: {
          type: 'string',
          description: "Concrete, testable acceptance scenarios derived from the Done-when bullets. Write as a bullet list — each item should be independently verifiable. These will be saved as the task's acceptance criteria and used by whichever runner validates the work later."
        },
        priority: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'critical'],
          description: "Your assessment of how urgent this task is for the business. critical = blocks the business; high = important soon; medium = planned improvement; low = nice-to-have."
        },
        complexity: {
          type: 'string',
          enum: ['low', 'medium', 'high'],
          description: "Your estimate of effort and risk. low = simple and isolated; medium = touches several areas or has moderate risk; high = extensive work or high uncertainty."
        },
        checklist: {
          type: 'array',
          description: 'Final checklist with all items marked resolved: true.',
          items: CHECKLIST_ITEM_SCHEMA
        },
        client_context_draft: {
          type: 'string',
          description: `Optional. If this conversation confirmed something genuinely worth remembering about the client as a whole — not just for this task — write a short bullet list here. The human will review and edit it before anything is saved.

THE KEY TEST before including a bullet: "Would this fact still be useful to know on a completely different future task?" If yes, include it. If it only makes sense in the context of what was just built, leave it out.

WHAT TO INCLUDE — things that describe the client in general:
- Contact details: email addresses used for specific purposes ("info@company.com is used for customer enquiries")
- Lasting preferences: how they always want things to feel or work across the site ("client prefers clean, minimal design — avoid clutter")
- Audience facts: who their customers are, their technical level, their expectations
- Business rules that apply broadly ("no database storage of customer data — email notification only")
- Tone and voice guidelines ("all copy should be friendly but professional")
- Background context: legacy systems, existing tools, history that future agents should know

WHAT TO LEAVE OUT — things that only describe how this specific task was built:
- Where a button goes, which page something appears on
- Specific wording chosen for this feature's confirmation message
- Which method was used to solve a problem in this task
- Anything that would need rewriting the moment a different task starts

LANGUAGE RULES:
- Bullet points only, one fact per line, starting with "• "
- Plain everyday language. No developer or technical terms. Describe what something does, not what it is called. Bad: "honeypot spam protection". Good: "• Spam filtering on forms should be invisible to the user — no puzzles or tick-boxes". Bad: "SMTP emailService wrapper". Good: "• Customer emails go to info@company.com".
- Write as if briefing a new person joining the project who has never spoken to the client.

If nothing genuinely reusable was learned in this conversation, omit this field entirely.`
        }
      },
      required: ['comment', 'checklist']
    }
  },
  {
    name: 'suggest_split',
    description: "Use this INSTEAD of ask_question when the task clearly spans several distinct pieces of work that should each be planned and delivered separately. Do NOT also raise the split inside a checklist item — this tool IS the split question. Propose the breakdown as parts named in plain, client-facing outcome language (what the person gets or can do), no internal/system jargon. The human sees a Yes/No prompt: YES keeps the FIRST part as this task and creates the rest as separate draft tasks; NO keeps everything as one task and you continue planning it normally with a single checklist (never more than 20 items). Do not send a checklist with this tool — planning resumes after the human decides.",
    input_schema: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description: "Your message to the human: a one-sentence summary of what's being asked, a short line noting it spans several distinct pieces, and then ask — would you like to split this into smaller tasks? Do NOT list the parts inline in this message; they are rendered separately from the `parts` field."
        },
        parts: {
          type: 'array',
          description: 'The proposed pieces in order. The FIRST stays as this task; the rest become new draft tasks. 2–8 parts.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short plain-language title — what the person gets or can do. No internal/system/jargon names.' }
            },
            required: ['title']
          }
        }
      },
      required: ['message', 'parts']
    }
  },
  {
    name: 'suggest_abandon',
    description: "Use this when you are confident the task fundamentally does NOT belong on this board — it's outside this board's domain/sector or unrelated to what this board produces, and there is no document deliverable hidden inside it that this board could own. Do NOT use it merely because a task is vague, large, or hard — only for a genuine scope mismatch. The human sees an Abandon / Keep prompt: ABANDON archives the task with your reason; KEEP means it does belong and you continue planning it normally. When unsure whether it fits, ask_question instead.",
    input_schema: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description: "Your message to the human: a one-sentence summary of the task, then plainly explain why it doesn't match this board's scope (name what this board actually covers), and suggest abandoning it / sending it to the right team. Keep it respectful — you're flagging a mismatch, not refusing to help."
        },
        reason: {
          type: 'string',
          description: 'A short one-line reason recorded on the task if it is abandoned (e.g. "Out of scope — software/performance work, belongs with the digital services team").'
        }
      },
      required: ['message', 'reason']
    }
  },
  ACTION_TOOL,
];

// Reads an instruction file. Returns '' if missing — instruction files are ADDITIVE
// PERSONALITY, never required for the runner to function. Missing is logged once so
// it's visible to operators, but the agent runs fine without it.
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

function taskHistory(db, taskId) {
  const entries = db.prepare(`
    SELECT 'Person' AS who, content AS text, created_at, 1 AS position FROM task_comments WHERE task_id = ?
    UNION ALL
    SELECT CASE action WHEN 'human_rejected' THEN 'Person' ELSE 'Agent' END, message, created_at, 0 FROM task_logs
    WHERE task_id = ? AND action IN ('human_action_requested', 'tests_failed', 'human_rejected')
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

async function runClarifyAndApprove(task, agent, runner) {
  const db = getDb();
  const taskId = task.id;

  // Trigger guard from runner config (e.g. don't re-run if already approved)
  if (task.pm_approval_status === 'approved') return;
  // Don't re-run while waiting for human to answer
  if (task.pm_pending_question) return;

  // Get conversation history (questions + answers only)
  const conversationLogs = db.prepare(`
    SELECT action, message, created_at FROM task_logs
    WHERE task_id = ? AND action IN ('pm_question', 'human_answer')
    ORDER BY created_at ASC
  `).all(taskId);

  const project = task.project_id ? db.prepare('SELECT subscription_id FROM projects WHERE id = ?').get(task.project_id) : null;
  const subscriptionId = project?.subscription_id || null;
  const systemPrompt = buildSystemPrompt(agent, runner, subscriptionId, task.project_id);

  // Build a clear picture of the task + conversation so far
  const conversationText = conversationLogs.length === 0
    ? '(No conversation yet — this is your first look at the task.)'
    : conversationLogs.map(l =>
        l.action === 'pm_question'
          ? `I asked: ${l.message}`
          : `Human answered: ${l.message}`
      ).join('\n\n');

  const currentChecklist = task.pm_checklist ? JSON.parse(task.pm_checklist) : null;
  const allItemsResolved = currentChecklist && currentChecklist.length > 0 && currentChecklist.every(i => i.resolved);
  const isFinalReview = allItemsResolved && task.pm_approval_status !== 'approved';

  const checklistBlock = currentChecklist && currentChecklist.length > 0
    ? [
        `## Current Checklist State`,
        currentChecklist.map((i, idx) => {
          const who = i.manuallyResolved ? ' (manually checked by human)' : '';
          return `- [${i.resolved ? 'x' : ' '}] ${i.item}${who}`;
        }).join('\n'),
        '',
        isFinalReview
          ? `ALL items are resolved. FINAL REVIEW MODE — see instructions below.`
          : `Re-evaluate each item based on the conversation. Mark newly resolved items. Preserve any manually-checked items unless you have a specific concern.`
      ].join('\n')
    : '';

  const turnPromptName = isFinalReview
    ? 'clarify-final-review'
    : conversationLogs.length === 0
      ? 'clarify-first-contact'
      : 'clarify-followup';
  const yourTurnBlock = loadRunnerPrompt(turnPromptName, {
    priority: task.priority,
    complexity: task.complexity,
  });

  const userMessage = [
    `## Task to Review`,
    `ID: ${task.id}`,
    `Title: ${task.title}`,
    `Description: ${task.description || '(no description provided)'}`,
    `Acceptance Criteria: ${task.acceptance_criteria || '(none)'}`,
    `Priority: ${task.priority} | Complexity: ${task.complexity}`,
    taskHistory(db, task.id),
    ``,
    `## Planning Conversation So Far`,
    conversationText,
    ``,
    checklistBlock,
    yourTurnBlock,
  ].filter(Boolean).join('\n');

  // Outcome tools each have one field that carries their actual substance — the
  // model occasionally calls one of these with that field present-but-empty (schema
  // technically satisfied, content missing). Nothing downstream distinguishes that
  // from a genuine answer, so an empty ask_question was silently accepted as if the
  // planner had really asked something. Give the model one chance to correct itself
  // before falling back to an honest placeholder instead of a blank message.
  const OUTCOME_TOOLS = ['ask_question', 'approve_task', 'suggest_split', 'suggest_abandon'];
  const REQUIRED_FIELD_BY_TOOL = { ask_question: 'question', approve_task: 'comment', suggest_split: 'message', suggest_abandon: 'message' };
  const outcomeBlockOf = (resp) => resp.content.find(b => b.type === 'tool_use' && OUTCOME_TOOLS.includes(b.name));
  const isSubstantive = (resp) => {
    const block = outcomeBlockOf(resp);
    if (!block) return true; // no outcome tool call at all — handled by the text-fallback path below
    const field = REQUIRED_FIELD_BY_TOOL[block.name];
    return !!(block.input?.[field] && String(block.input[field]).trim());
  };

  let response;
  const baseMessages = [{ role: 'user', content: userMessage }];
  for (let attempt = 1; attempt <= 2; attempt++) {
    response = await withHardTimeout((signal) => createMessage({
      ...modelParams(agent, runner),
      // Was 1024, then 4096. Raised to match the coder/tester handlers because
      // this handler is single-shot: unlike them it never loops on tool results,
      // so the model has exactly one turn in which to emit BOTH its outcome tool
      // and any action its instructions asked for. Budget spent on internal
      // reasoning came out of that same turn, and a run that reached approve_task
      // and stopped left the action silently uncalled — the same model succeeding on
      // some runs and not others. More room is not a guarantee here, it just
      // removes one cause; the single-turn shape is the real constraint.
      max_tokens: 8192,
      system: cachedSystem(systemPrompt),
      tools: getToolSet(runner),
      messages: attempt === 1 ? baseMessages : [
        ...baseMessages,
        { role: 'assistant', content: response.content },
        { role: 'user', content: `Your last response called ${outcomeBlockOf(response)?.name} but left its "${REQUIRED_FIELD_BY_TOOL[outcomeBlockOf(response)?.name]}" field empty. Respond again with real, substantive content — do not call the tool with an empty or missing value.` },
      ],
    }, { signal }), API_TIMEOUT_MS, 'API call');
    if (isSubstantive(response)) break;
    console.warn(`[AgentRunner][${runner.id}][${taskId}] attempt ${attempt} returned an empty ${outcomeBlockOf(response)?.name} payload${attempt < 2 ? ' — retrying' : ' — giving up, falling back to a placeholder'}`);
  }

  // Both attempts came back empty — don't silently pass a blank string through as
  // if it were a real answer. This still "settles" the task (see CAPABILITY_PROBES'
  // settledActions) so it surfaces as a visible, reviewable oddity instead of hanging.
  if (!isSubstantive(response)) {
    const block = outcomeBlockOf(response);
    const field = REQUIRED_FIELD_BY_TOOL[block.name];
    block.input[field] = '(The AI planner returned an empty response after two attempts — this task needs manual review.)';
  }

  // Execute whichever tool the agent chose
  for (const block of response.content) {
    if (block.type !== 'tool_use') continue;

    if (block.name === 'ask_question') {
      const { question, checklist = [] } = block.input;
      // Hard cap — a kept-as-one large task may grow its checklist, but never past 20.
      const cappedChecklist = Array.isArray(checklist) ? checklist.slice(0, 20) : [];
      db.prepare(`UPDATE tasks SET pm_approval_status = 'questioning', pm_pending_question = ?, pm_checklist = ? WHERE id = ?`)
        .run(question, JSON.stringify(cappedChecklist), taskId);
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
        .run(uuidv4(), taskId, agent.id, 'pm_question', question);
      console.log(`[AgentRunner][${runner.id}][${taskId}] asked clarifying question`);
      broadcastTask(db, taskId);

    } else if (block.name === 'approve_task') {
      const { comment, checklist = [], acceptance_criteria = '', priority, complexity, client_context_draft } = block.input;
      const resolvedChecklist = checklist.map(i => ({ ...i, resolved: true }));
      db.prepare(`
        UPDATE tasks SET pm_approval_status = 'approved', pm_review_comment = ?, pm_review_date = CURRENT_TIMESTAMP, pm_checklist = ?,
          pm_client_context_draft = ?
        WHERE id = ?
      `).run(comment, JSON.stringify(resolvedChecklist), client_context_draft || null, taskId);
      // Populate acceptance_criteria if the human hasn't already set one
      if (acceptance_criteria && !task.acceptance_criteria) {
        db.prepare(`UPDATE tasks SET acceptance_criteria = ? WHERE id = ?`).run(acceptance_criteria, taskId);
      }
      // Set priority and complexity from the agent's assessment (only if provided)
      const validPriorities = ['low', 'medium', 'high', 'critical'];
      const validComplexities = ['low', 'medium', 'high'];
      if (priority && validPriorities.includes(priority)) {
        db.prepare(`UPDATE tasks SET priority = ? WHERE id = ?`).run(priority, taskId);
      }
      if (complexity && validComplexities.includes(complexity)) {
        db.prepare(`UPDATE tasks SET complexity = ? WHERE id = ?`).run(complexity, taskId);
      }
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
        .run(uuidv4(), taskId, agent.id, 'pm_reviewed', `Approved — ${comment}`);
      console.log(`[AgentRunner][${runner.id}][${taskId}] approved task`);
      broadcastTask(db, taskId);

    } else if (block.name === 'suggest_split') {
      const { message, parts = [] } = block.input;
      const cleanParts = (Array.isArray(parts) ? parts : [])
        .filter(p => p && typeof p.title === 'string' && p.title.trim())
        .map(p => ({ title: p.title.trim() }))
        .slice(0, 8);
      // A real split needs at least 2 parts — otherwise fall back to a normal question.
      if (cleanParts.length < 2) {
        db.prepare(`UPDATE tasks SET pm_approval_status = 'questioning', pm_pending_question = ? WHERE id = ?`)
          .run(message, taskId);
      } else {
        const metadata = JSON.parse(task.metadata || '{}');
        metadata.split_proposal = { message, parts: cleanParts };
        db.prepare(`UPDATE tasks SET pm_approval_status = 'questioning', pm_pending_question = ?, metadata = ? WHERE id = ?`)
          .run(message, JSON.stringify(metadata), taskId);
      }
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
        .run(uuidv4(), taskId, agent.id, 'pm_question', message);
      console.log(`[AgentRunner][${runner.id}][${taskId}] suggested split into ${cleanParts.length} parts`);
      broadcastTask(db, taskId);

    } else if (block.name === 'suggest_abandon') {
      const { message, reason = '' } = block.input;
      const metadata = JSON.parse(task.metadata || '{}');
      metadata.abandon_proposal = { message, reason: String(reason || '').trim() };
      db.prepare(`UPDATE tasks SET pm_approval_status = 'questioning', pm_pending_question = ?, metadata = ? WHERE id = ?`)
        .run(message, JSON.stringify(metadata), taskId);
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
        .run(uuidv4(), taskId, agent.id, 'pm_question', message);
      console.log(`[AgentRunner][${runner.id}][${taskId}] suggested abandon (out of scope)`);
      broadcastTask(db, taskId);

    } else if (block.name === 'invoke_action') {
      const { action, params } = block.input;
      await runAction(action, params, task, agent);
      console.log(`[AgentRunner][${runner.id}][${taskId}] invoked action "${action}"`);
    }
  }

  // The Planner gets a single API call, so its outcome tool AND any action its
  // instructions asked for have to land in the same turn as parallel tool calls —
  // which models do inconsistently. Observed on real runs: the same model approving
  // correctly and firing the action on two runs out of three, with no other difference.
  // Every other capability loops on tool results and simply gets another chance; this
  // one has to be handed one explicitly.
  //
  // Deliberately bounded: one extra call, only when the instructions actually name a
  // action the agent then did not use. An ordinary planning run costs exactly what it
  // did before, and this cannot become a loop.
  const calledAction = response.content.some(b => b.type === 'tool_use' && b.name === 'invoke_action');
  const outcomeFired = outcomeBlockOf(response);
  const expectedActions = actionsNamedIn(`${systemPrompt}\n${userMessage}`);
  if (outcomeFired && !calledAction && expectedActions.length) {
    try {
      const toolResults = response.content
        .filter(b => b.type === 'tool_use')
        .map(b => ({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify({ success: true }) }));
      const followUp = await withHardTimeout((signal) => createMessage({
        ...modelParams(agent, runner),
        max_tokens: 4096,
        system: cachedSystem(systemPrompt),
        tools: getToolSet(runner),
        messages: [
          { role: 'user', content: userMessage },
          { role: 'assistant', content: response.content },
          { role: 'user', content: [
            ...toolResults,
            { type: 'text', text: 'Your instructions reference the action ' + expectedActions.map(h => '_' + h + '_').join(', ') + ', which you have not invoked for this task. If the trigger condition in your instructions is met, invoke it now. If it does not apply, reply briefly saying so and call nothing.' },
          ] },
        ],
      }, { signal }), API_TIMEOUT_MS, 'API call');
      for (const block of followUp.content) {
        // Only actions are honoured here — the task outcome was already decided above,
        // and a second outcome tool in this turn must not be allowed to overwrite it.
        if (block.type === 'tool_use' && block.name === 'invoke_action') {
          await runAction(block.input.action, block.input.params, task, agent);
          console.log(`[AgentRunner][${runner.id}][${taskId}] invoked action "${block.input.action}" on the follow-up turn`);
        }
      }
    } catch (err) {
      // A failed follow-up must never undo a correctly-resolved task.
      console.error(`[AgentRunner][${runner.id}][${taskId}] action follow-up failed:`, err.message);
    }
  }

  // If the model replied with text only (no tool call), log it as a question fallback
  if (!response.content.some(b => b.type === 'tool_use')) {
    const text = response.content.find(b => b.type === 'text')?.text;
    if (text) {
      db.prepare(`UPDATE tasks SET pm_approval_status = 'questioning', pm_pending_question = ? WHERE id = ?`)
        .run(text, taskId);
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
        .run(uuidv4(), taskId, agent.id, 'pm_question', text);
      broadcastTask(db, taskId);
    } else {
      throw new Error('the AI returned an empty answer.');
    }
  }

}

// ---------------------------------------------------------------------------
// Handler: implement_in_worktree
// Iterative code-editing loop. Creates an isolated git worktree, lets the
// agent edit, commit, and push a feature branch, then opens a PR on complete.
// ---------------------------------------------------------------------------

const CLIENT_DIR = path.join(PROJECT_ROOT, 'client');

const COMMAND_SHELL = process.platform === 'win32' ? 'Windows cmd' : 'sh';

const IMPLEMENTATION_TOOLS = [
  {
    name: 'bash',
    description: 'Execute a shell command (git, npm, etc.). Working directory is the project root.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run' }
      },
      required: ['command']
    }
  },
  {
    name: 'read_file',
    description: 'Read a file from the repository.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the project root' }
      },
      required: ['path']
    }
  },
  {
    name: 'write_file',
    description: 'Write or overwrite a file. Path must be within your assigned write scope — the server will reject out-of-scope paths.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the project root' },
        content: { type: 'string', description: 'Full file content' }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'task_log',
    description: 'Add a progress note to the task log.',
    input_schema: {
      type: 'object',
      properties: {
        progress: { type: 'number', description: 'Progress percentage 0-100' },
        message: { type: 'string', description: 'One or two plain-language sentences for a project manager: what happened and what it means — not the commands or code behind it.' }
      },
      required: ['message']
    }
  },
  {
    name: 'task_complete',
    description: 'Call this when the work is done. The server builds the project with your build_command first; if that fails you get the error back and continue. Otherwise it creates the PR and moves the task on.',
    input_schema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'A short plain-language summary for a project manager: what changed and why, in terms of the task and the product. No file or function names unless the reader needs them; no code.' },
        build_command: { type: 'string', description: `How this project is built, with anything needed before it such as installing packages. Follow your instructions or the project's README; otherwise use what is standard for this kind of project. It runs in ${COMMAND_SHELL}. Empty if the project has no build step.` },
        target_branch: { type: 'string', description: "The branch your work should go to. Only if your instructions name another than the project's main branch." }
      },
      required: ['summary', 'build_command']
    }
  },
  {
    name: 'request_human',
    description: 'Flag the task as blocked and move it to Human Action. Use when you need a secret, permission, or cannot continue.',
    input_schema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'One to two short sentences MAX — plainly state what is missing/wrong and what decision you need. No background explanation, no restating the whole investigation, no walking through what you checked and ruled out.' }
      },
      required: ['reason']
    }
  },
  ACTION_TOOL,
];

const BASH_FORBIDDEN = [
  { pattern: /(^|[;&|(\n])\s*gh(\.exe)?(\s|$)/, reason: 'The gh command is not allowed — the server handles pull requests.' },
];

async function runAgentBash(command, cwd, { canPush = false, canPushShared = false, shared = new Set() } = {}) {
  const targets = pushTargets(command);
  if (!canPush && (!targets || targets.length)) return { success: false, output: 'BLOCKED: Pushing is not enabled for this task.' };
  if (!targets) return { success: false, output: 'BLOCKED: Name the remote and the branch: git push -u origin <branch>.' };
  const blocked = canPushShared ? null : targets.find(name => shared.has(name));
  if (blocked) return { success: false, output: `BLOCKED: Pushing to ${blocked} is not enabled for this task. Push your own branch instead.` };
  return { ...await runBash(command, cwd), targets };
}

async function runBash(command, cwd = PROJECT_ROOT, timeout = 60000) {
  for (const { pattern, reason } of BASH_FORBIDDEN) {
    if (pattern.test(command)) {
      return { success: false, output: `BLOCKED: ${reason}` };
    }
  }
  const run = execAsync(command, {
    cwd,
    env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) },
    timeout,
    maxBuffer: 2 * 1024 * 1024
  });
  const release = onStop(() => stopProcessTree(run.child));
  try {
    const { stdout, stderr } = await run;
    return { success: true, output: [stdout, stderr ? `STDERR: ${stderr}` : ''].filter(Boolean).join('\n').trim() };
  } catch (err) {
    return { success: false, output: (err.stdout || '') + (err.stderr ? `\nSTDERR: ${err.stderr}` : '') || err.message };
  } finally {
    release();
    throwIfStopped();
  }
}


const BUILD_OUTPUT_MAX = 4000;
const MAX_FAILED_BUILDS = 3;

function commandBlocked(command) {
  const forbidden = BASH_FORBIDDEN.find(({ pattern }) => pattern.test(command));
  if (forbidden) return forbidden.reason;
  const targets = pushTargets(command);
  return !targets || targets.length ? 'Pushing is not allowed here.' : null;
}

async function checkBuild(command, workDir, timeoutMs) {
  if (!command) return { success: true, skipped: true };
  const blocked = commandBlocked(command);
  if (blocked) return { success: false, output: `BLOCKED: ${blocked}` };
  const build = await runCommand(command, workDir, timeoutMs);
  const stopped = build.timedOut ? `\nStopped after ${timeoutMs / 60000} minutes.` : '';
  return { ...build, output: `${build.output.slice(-BUILD_OUTPUT_MAX)}${stopped}` };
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

async function runImplementInWorktree(task, agent, runner) {
  const db = getDb();
  const taskId = task.id;

  // Work inside the BOARD's own linked folder, not a worktree of AutoKan. The
  // client folders stopped being tracked in AutoKan's history, so an AutoKan
  // worktree no longer contains client/ at all — the Coder was being pointed at a
  // checkout where the code it was told to edit did not exist. Producing and
  // Verifying already resolve client_path this way; this brings the Coder in line.
  const linkCheck = requireLinkedClientPath(task, agent, runner);
  if (!linkCheck.ok) return;
  const { subscriptionId, clientPath } = linkCheck;
  const repoPath = path.join(PROJECT_ROOT, clientPath);

  // How much of the git flow this board can actually support. A plain folder with
  // no repo still gets real edits — it just has no branch to isolate them on and
  // nowhere to push, so those steps are recorded instead of performed.
  const repo = detectRepo(repoPath);
  const canPush = repo.hasRemote && shouldPerform(db, task, GIT_PUSH, EXTERNAL);

  const canPushShared = canPush && shouldPerform(db, task, GIT_PUSH_SHARED);
  const pushedShared = new Set();

  let worktreePath;
  let branches;
  let startCommit;
  let resumed = false;
  if (runner.use_worktree && repo.isRepo) {
    resumed = fs.existsSync(worktreePathFor(task.id, repoPath));
    try {
      branches = await readBranches(task, repoPath, repo.hasRemote);
      startCommit = branches.startCommit;
      worktreePath = createWorktree(task.id, repoPath, branches);
    } catch (err) {
      throw new Error(`the project's git branch could not be set up. ${err.message}`);
    }
  }
  // Where the agent's bash/read/write actually land.
  const workDir = worktreePath || repoPath;
  const saveBranch = () => db.prepare("UPDATE tasks SET metadata = json_set(COALESCE(metadata, '{}'), '$.branch', ?) WHERE id = ?").run(branches.own, taskId);
  const rememberBranch = () => {
    const current = currentBranch(workDir);
    if (!current || current === branches.own || branches.shared.has(current)) return;
    branches.own = current;
    saveBranch();
  };
  if (worktreePath) rememberBranch();

  if (!repo.isRepo) {
    db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
      .run(uuidv4(), taskId, agent.id, 'note',
        `${clientPath} is not a git repository — editing it directly. No branch isolation, and push/PR steps will be recorded rather than performed.`);
  }
  const systemPrompt = buildSystemPrompt(agent, runner, subscriptionId, task.project_id);

  const initialPrompt = [
    `## Your Assigned Task`,
    `ID: ${task.id}`,
    `Title: ${task.title}`,
    `Description: ${task.description || '(no description)'}`,
    `Acceptance Criteria: ${task.acceptance_criteria || '(none specified)'}`,
    `PM Brief: ${task.pm_review_comment || '(none — check task description)'}`,
    `Priority: ${task.priority} | Complexity: ${task.complexity}`,
    taskHistory(db, task.id),
    ``,
    resumed ? 'An earlier run on this task was interrupted. Its work is still in the folder: check it with `git status` and `git log`, then continue from there.\n' : '',
    loadRunnerPrompt('implement-in-worktree', workflowVarsFor(repo, task, canPush, canPushShared, branches)),
  ].filter(Boolean).join('\n');

  const messages = [{ role: 'user', content: initialPrompt }];

  let completed = false;
  let failedBuilds = 0;
  const MAX_ITERATIONS = runner.max_iterations || 30;
  // Wall-clock cap, independent of iteration count — same gap as produce_document
  // originally had (see its comment): a single stuck/slow turn, or a long chain of
  // real installs/builds/tests, can otherwise burn arbitrary time and tokens without
  // ever hitting MAX_ITERATIONS. Longer than the document handlers' 3-4 min since
  // this one runs genuine shell work (npm install/build/test), not just LLM writing.
  let startedAt = Date.now();
  const MAX_DURATION_MS = 8 * 60 * 1000;
  let buildCommand = '';

  for (let i = 0; i < MAX_ITERATIONS && !completed; i++) {
    if (Date.now() - startedAt > MAX_DURATION_MS) {
      const reason = `Exceeded ${MAX_DURATION_MS / 1000}s without completing — likely a stuck generation or a task too large for one pass.`;
      db.prepare('UPDATE tasks SET column_id = ?, requires_human_action = 1, human_action_reason = ? WHERE id = ?')
        .run('col_humanaction', reason, taskId);
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
        .run(uuidv4(), taskId, agent.id, 'human_action_requested', reason);
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(uuidv4(), taskId, agent.id, 'moved', task.column_id, 'col_humanaction', reason);
      console.log(`[AgentRunner][${runner.id}][${taskId}] exceeded time limit → Human Action`);
      notifyHumanActionMembers(db, taskId, reason).catch(() => {});
      broadcastTask(db, taskId);
      completed = true;
      break;
    }

    let response;
    response = await withHardTimeout((signal) => createMessage({
      ...modelParams(agent, runner),
      // Was 4096 — same class of bug as Planning's/Verify's (see their max_tokens
      // comments): a model that spends part of its budget on internal reasoning
      // before ever reaching a tool call can get cut off mid-"thinking", leaving a
      // turn the API then rejects on the next call. Raised pre-emptively even
      // though this handler hasn't hit it yet — same multi-turn tool-loop shape.
      max_tokens: 8192,
      system: cachedSystem(systemPrompt),
      tools: getToolSet(runner),
      messages,
    }, { signal }), API_TIMEOUT_MS, 'API call');

    messages.push({ role: 'assistant', content: response.content });

    // Stop only when there's nothing left to act on — a response can carry its final
    // tool call (e.g. task_complete) and still report end_turn; breaking on the stop
    // reason alone dropped that outcome and the run looked stalled.
    if (!response.content.some(b => b.type === 'tool_use')) break;

    const toolResults = [];
    let build = null;

    for (const block of response.content) {
      if (block.type !== 'tool_use') continue;

      let result;

      if (block.name === 'task_complete') {
        buildCommand = String(block.input.build_command || '').trim() || buildCommand;
        const buildStartedAt = Date.now();
        build = await checkBuild(buildCommand, workDir, runner.max_build_minutes * 60000);
        startedAt += Date.now() - buildStartedAt;
      }

      if (block.name === 'bash') {
        console.log(`[AgentRunner][${runner.id}][${taskId}] bash: ${block.input.command}`);
        const { targets = [], ...output } = await runAgentBash(block.input.command, workDir, { canPush, canPushShared, shared: branches?.shared });
        result = output;
        if (result.success) targets.filter(name => branches.shared.has(name)).forEach(name => pushedShared.add(name));
        if (worktreePath && /\bgit\b/.test(block.input.command)) rememberBranch();

      } else if (block.name === 'read_file') {
        const content = readFileFromDir(block.input.path, workDir);
        result = content ? { success: true, content } : { error: 'File not found' };

      } else if (block.name === 'write_file') {
        result = writeFileSafe(block.input.path, block.input.content, runner.capability, workDir, { subscriptionId, projectId: task.project_id });

      } else if (block.name === 'task_log') {
        const { progress, message } = block.input;
        if (progress !== undefined) {
          db.prepare('UPDATE tasks SET progress = ? WHERE id = ?').run(progress, taskId);
        }
        db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
          .run(uuidv4(), taskId, agent.id, 'note', message);
        console.log(`[AgentRunner][${runner.id}][${taskId}] log: ${message}`);
        broadcastTask(db, taskId);
        result = { success: true };

      } else if (block.name === 'task_complete' && !build.success && (build.missing || ++failedBuilds >= MAX_FAILED_BUILDS)) {
        sendToHumanAction(db, task, agent, runner, build.missing
          ? `The project could not be built: ${build.missing} is not installed on this machine.`
          : `The project still does not build after ${failedBuilds} attempts. The agent could not fix it.`);
        const unfinished = captureWork(workDir, repo, startCommit);
        if (unfinished) {
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'work_captured', unfinished);
        }
        completed = true;
        result = { error: 'The project does not build.' };

      } else if (block.name === 'task_complete' && !build.success) {
        db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
          .run(uuidv4(), taskId, agent.id, 'note', 'The project does not build yet, so the agent keeps working.');
        broadcastTask(db, taskId);
        result = { error: 'The project does not build. Fix it and finish again, or call request_human if you cannot.', output: build.output };

      } else if (block.name === 'task_complete') {
        const { summary } = block.input;
        if (build.skipped) {
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'note', 'The agent found no build step in this project, so nothing was built.');
        }
        const target = (block.input.target_branch || branches?.main || '').replace(/^origin\//, '');
        const branch = worktreePath ? keepOnTaskBranch(workDir, branches) : null;
        if (branch) saveBranch();
        const pushedDirectly = pushedShared.has(target) && isOnRemote(workDir, target);
        const prBody = `## Summary\n${summary}\n\n## Task\n${task.title}\n\n${task.acceptance_criteria ? `## Acceptance Criteria\n${task.acceptance_criteria}` : ''}`.trim();
        // Two independent reasons a PR may not happen, and they mean different
        // things. The board's folder may simply have no remote to open one against
        // (a plain local folder, or a repo with no origin) — that is a fact about
        // the target, not a policy decision. Separately the effect gate may forbid
        // it for this run. Either way the branches below still execute: the
        // auto-merge → Verifying vs. park-in-Human-Action split is real pipeline
        // behaviour and a coding benchmark exists to exercise it.
        const prAllowed = canPush && !pushedDirectly && shouldPerform(db, task, PR_CREATE, EXTERNAL);
        if (!repo.hasRemote) {
          recordEffect(db, taskId, agent.id, PR_CREATE,
            `no remote configured for ${clientPath} — nowhere to open "[${taskId}] ${task.title}"`);
        }
        if (repo.hasRemote && !canPush) recordEffect(db, taskId, agent.id, GIT_PUSH, `push ${branch}`);
        const mergeEnabled = !repo.hasRemote || (countsAsPerformed(db, task, PR_CREATE, EXTERNAL)
          && countsAsPerformed(db, task, GIT_PUSH, EXTERNAL) && countsAsPerformed(db, task, PR_MERGE, EXTERNAL));
        let pr;
        if (prAllowed) {
          pr = await createGithubPr({
            title: `[${taskId}] ${task.title}`,
            body: prBody,
            head: branch,
            base: target,
            repoPath,
          });
        } else {
          if (repo.hasRemote && !pushedDirectly) {
            recordEffect(db, taskId, agent.id, PR_CREATE, `open PR "[${taskId}] ${task.title}" from ${branch} to ${target}`);
          }
          pr = { url: `local://task/${taskId}`, number: null };
        }
        const pr_url = pr ? pr.url : '';

        if (pushedDirectly) {
          db.prepare('UPDATE tasks SET progress = 100, column_id = ?, requires_human_action = 0, human_action_reason = NULL WHERE id = ?')
            .run('col_verifying', taskId);
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'pr_created', `Pushed straight to ${target}, without a pull request.`);
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'moved', 'col_inprogress', 'col_verifying', `Pushed to ${target} — moved to Verifying`);
        } else if (task.auto_complete && pr && mergeEnabled && !isStopped()) {
          // Auto-complete: merge PR immediately, move straight to Verifying.
          // Merging is the one irreversible step in this flow — a benchmark must
          // never land probe code on a shared branch — so when suppressed it is recorded
          // and reported as merged, keeping the Verifying transition exercised.
          let merged;
          if (prAllowed && pr.number && shouldPerform(db, task, PR_MERGE, EXTERNAL)) {
            merged = await mergeGithubPr(pr.number, repoPath);
          } else {
            recordEffect(db, taskId, agent.id, PR_MERGE, `merge PR for ${taskId} into ${target || 'the project'}`);
            merged = true;
          }
          const targetCol = merged ? 'col_verifying' : 'col_humanaction';
          const reason = merged ? null : 'Auto-merge failed — please review and merge manually';
          db.prepare('UPDATE tasks SET progress = 100, column_id = ?, pr_url = ?, requires_human_action = ?, human_action_reason = ? WHERE id = ?')
            .run(targetCol, pr_url, merged ? 0 : 1, reason, taskId);
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'pr_created', `PR created and ${merged ? 'auto-merged' : 'merge failed'}: ${pr_url}`);
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'moved', 'col_inprogress', targetCol, merged ? 'Auto-completed — moved to Verifying' : 'Auto-merge failed — moved to Human Action');
          console.log(`[AgentRunner][${runner.id}][${taskId}] auto-complete. merged=${merged} PR: ${pr_url}`);
        } else {
          // Manual review: park in Human Action
          db.prepare('UPDATE tasks SET progress = 100, column_id = ?, pr_url = ?, requires_human_action = 1, human_action_reason = ? WHERE id = ?')
            .run('col_humanaction', pr_url, 'PR ready for review', taskId);
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'pr_created', pr_url ? `PR created: ${pr_url}` : `Branch pushed — PR creation failed, create manually`);
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'moved', 'col_inprogress', 'col_humanaction', 'Moved to Human Action — awaiting PR review');
          console.log(`[AgentRunner][${runner.id}][${taskId}] awaiting review. PR: ${pr_url || 'creation failed'}`);
          notifyHumanActionMembers(db, taskId, 'PR ready for review').catch(() => {});
        }
        settleOwner(db, taskId, task.column_id);
        broadcastTask(db, taskId);
        const changed = captureWork(workDir, repo, startCommit);
        if (changed) {
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'work_captured', changed);
        }
        completed = true;
        if (worktreePath) removeWorktree(worktreePath, repoPath);
        result = { success: true, pr_url };

      } else if (block.name === 'request_human') {
        sendToHumanAction(db, task, agent, runner, block.input.reason);
        const wip = captureWork(workDir, repo, startCommit);
        if (wip) {
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'work_captured', wip);
        }
        completed = true; // stop the loop; human must resume
        result = { success: true };

      } else if (block.name === 'invoke_action' && build && !build.success) {
        result = { error: 'Not performed: the project does not build, so the task is not complete.' };

      } else if (block.name === 'invoke_action') {
        const { action, params } = block.input;
        result = await runAction(action, params, task, agent);
      }

      toolResults.push({
        type: 'tool_result',
        tool_use_id: block.id,
        content: clipToolResult(JSON.stringify(result))
      });
    }

    if (toolResults.length > 0) {
      messages.push({ role: 'user', content: toolResults });
    }
  }

  // Fell out of the loop with no outcome tool called — do not leave this silent.
  if (!completed) escalateStalled(task, agent, runner);
}

// ---------------------------------------------------------------------------
// Handler: test_with_retry
// Iterative test-validation loop. Runs the test suite, writes additional
// tests if coverage is missing, and always hands the result to a human.
// ---------------------------------------------------------------------------

const TESTING_TOOLS = [
  { name: 'bash', description: 'Run a shell command in the project.', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
  { name: 'read_file', description: 'Read a file.', input_schema: { type: 'object', properties: { path: { type: 'string', description: 'Relative to the project root' } }, required: ['path'] } },
  {
    name: 'run_tests',
    description: `Run the project's tests. The server runs the command in ${COMMAND_SHELL} and stops it when the time is up. Call it once per kind of test if the project separates them.`,
    input_schema: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'What these tests are, in plain words, such as "Unit tests" or "All tests".' },
        command: { type: 'string', description: 'The test command. It must end by itself, so no watch mode.' },
        setup: { type: 'string', description: 'A command to run first if the tests need it, such as installing packages.' },
        folder: { type: 'string', description: "Folder to run in, relative to the project root. Leave out for the root." },
        max_minutes: { type: 'number', description: 'Only if your instructions set a shorter time limit.' },
      },
      required: ['label', 'command'],
    },
  },
  { name: 'write_file', description: 'Write a file.', input_schema: { type: 'object', properties: { path: { type: 'string', description: 'Relative to the project root' }, content: { type: 'string', description: 'Full file content' } }, required: ['path', 'content'] } },
  { name: 'task_log', description: 'Post a short progress note.', input_schema: { type: 'object', properties: { message: { type: 'string' }, progress: { type: 'number', description: '0-100' } }, required: ['message'] } },
  { name: 'task_complete', description: 'Finish with your verdict.', input_schema: { type: 'object', properties: { passed: { type: 'boolean' }, summary: { type: 'string', description: 'At most three plain sentences: the outcome and the next step.' }, tests_total: { type: 'number', description: 'How many tests ran, read from the output of all runs. 0 if the output shows that no tests ran. Leave out if it does not say.' }, tests_passed: { type: 'number', description: 'How many of them passed.' }, not_run: { type: 'string', description: 'Only the names of tests that exist but were not run, such as end-to-end tests. Leave out if there are none.' } }, required: ['passed', 'summary'] } },
  { name: 'request_human', description: 'Stop and ask a person for help.', input_schema: { type: 'object', properties: { reason: { type: 'string', description: 'One or two sentences: what is missing and what decision is needed.' } }, required: ['reason'] } },
  ACTION_TOOL,
];


// What a test run would otherwise fetch one API round-trip at a time — the README, the
// file list, the relevant source — gathered in code up front, so the model can answer in
// a few calls instead of ten or twenty.
const PREP_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.vite', 'bin', 'obj', 'target', 'vendor', 'venv', '__pycache__']);
const PREP_CODE_EXT = /\.(jsx?|tsx?|mjs|cjs|py|vue|svelte|cs|fs|vb|java|kt|go|rs|rb|php|swift|c|cc|cpp|h|hpp)$/;
const PREP_SOURCE_BUDGET = 6000;
const PREP_README_MAX = 6000;
const TEST_OUTPUT_START = 1500;
const TEST_OUTPUT_END = 5500;
const PREP_IS_TEST = /(^|\/)([^/]*\.)?(tests?|__tests__)\/|\.(test|spec)\./i;
const PREP_IS_CONFIG = /(^|\/)[^/]*\.config\.[^/]+$/;

function listProjectFiles(root, rel = '', out = []) {
  let entries;
  try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (out.length >= 300) break;
    const relPath = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!PREP_SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) listProjectFiles(root, relPath, out); }
    else if (!/lock\.json$|\.lock$/.test(e.name)) out.push(relPath);
  }
  return out;
}

function prepareTestContext(workDir, task, { withSource, isCopy }) {
  const sections = [
    '## Already read for you',
    isCopy
      ? 'You work in a fresh copy of the project, without installed packages or build output.'
      : "You work in the project's own folder. Install packages only if they are missing.",
  ];
  const files = listProjectFiles(workDir);
  const readme = files.find(f => /^readme(\.[a-z]+)?$/i.test(f));
  sections.push(readme
    ? `### ${readme}\n${clipToolResult(readFileFromDir(readme, workDir), PREP_README_MAX)}`
    : '### README\nThis project has no README.');
  sections.push(`### Project files\n${files.join('\n') || '(the folder is empty)'}`);
  if (!withSource) return sections.join('\n\n');

  // Source most likely to matter first: files the task text names, then other source,
  // until the budget is spent. Test files and config are left out. Anything left out can
  // be read.
  const taskText = `${task.title} ${task.description || ''} ${task.acceptance_criteria || ''}`;
  const code = files.filter(f => PREP_CODE_EXT.test(f) && !PREP_IS_TEST.test(f) && !PREP_IS_CONFIG.test(f));
  const named = code.filter(f => taskText.includes(path.basename(f)));
  // When the task points at files, send just those; otherwise fill with other source.
  if (named.length) code.splice(0, code.length, ...named);
  code.sort((a, b) => a.localeCompare(b));
  let used = 0;
  const included = [];
  for (const f of code) {
    let content;
    try { content = fs.readFileSync(path.join(workDir, f), 'utf8'); } catch { continue; }
    if (used + content.length > PREP_SOURCE_BUDGET) continue;
    used += content.length;
    included.push(`#### ${f}\n\`\`\`\n${content}\n\`\`\``);
  }
  if (included.length) sections.push(`### Source (${included.length} of ${code.length} code files — read others only if you need them)\n${included.join('\n\n')}`);

  return sections.join('\n\n');
}

function clipTestOutput(output) {
  if (output.length <= TEST_OUTPUT_START + TEST_OUTPUT_END) return output;
  return `${output.slice(0, TEST_OUTPUT_START)}\n…[output cut]\n${output.slice(-TEST_OUTPUT_END)}`;
}

async function runProjectTests(input, workDir, runs, limitMs) {
  const { label, command, setup, folder = '.', max_minutes } = input;
  const cwd = path.resolve(workDir, folder);
  const rel = path.relative(workDir, cwd);
  if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(cwd)) return { error: 'Folder not found in the project.' };
  if (!command?.trim()) return { error: 'A test command is needed.' };
  const blocked = commandBlocked(`${setup || ''}\n${command}`);
  if (blocked) return { error: `BLOCKED: ${blocked}` };

  const left = limitMs - runs.reduce((sum, run) => sum + run.usedMs, 0);
  if (left <= 0) return { error: 'The time for running tests is used up. Finish with task_complete.' };
  const allowed = max_minutes > 0 ? Math.min(max_minutes * 60000, left) : left;
  const run = { label: String(label || 'Tests').trim().replace(/[.:]+$/, ''), command, cwd, limitMs: allowed };
  const startedAt = Date.now();
  let result = setup?.trim() ? await runCommand(setup, cwd, allowed, TEST_ENV) : { success: true };
  if (!result.success) run.setupFailed = true;
  else {
    run.setupDone = !!setup?.trim();
    result = await runCommand(command, cwd, Math.max(1000, allowed - (Date.now() - startedAt)), TEST_ENV);
  }
  run.usedMs = Date.now() - startedAt;
  Object.assign(run, { success: result.success, timedOut: result.timedOut, missing: result.missing });
  if (setup?.trim()) runs.filter(r => r.command === command && r.cwd === cwd && !r.setupDone).forEach(r => { r.replaced = true; });
  runs.push(run);

  const status = run.timedOut ? 'stopped: out of time'
    : run.missing ? `could not run: ${run.missing} is not installed on this machine`
    : run.setupFailed ? 'could not run: setup failed'
    : run.success ? 'passed' : 'failed';
  return { status, output: clipTestOutput(result.output) };
}

const TEST_ENV = { CI: 'true' };
const SCRIPT_VERDICT_TOOLS = new Set(['read_file', 'run_tests', 'task_complete', 'request_human', 'invoke_action']);

function recordTestsPassed(db, task, agent, runner, summary) {
  db.prepare('UPDATE tasks SET progress = 100, column_id = ? WHERE id = ?').run('col_humanaction', task.id);
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agent.id, 'tests_passed', summary);
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agent.id, 'moved', 'col_verifying', 'col_humanaction', 'Tests passed — ready for human sign-off');
  console.log(`[AgentRunner][${runner.id}][${task.id}] tests passed → Human Action (awaiting sign-off)`);
  notifyHumanActionMembers(db, task.id, 'Tests passed — ready for sign-off').catch(() => {});
  broadcastTask(db, task.id);
}

function sendToHumanAction(db, task, agent, runner, reason) {
  db.prepare('UPDATE tasks SET column_id = ?, requires_human_action = 1, human_action_reason = ? WHERE id = ?')
    .run('col_humanaction', reason, task.id);
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agent.id, 'human_action_requested', reason);
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agent.id, 'moved', task.column_id, 'col_humanaction', reason);
  console.log(`[AgentRunner][${runner.id}][${task.id}] → Human Action: ${reason}`);
  notifyHumanActionMembers(db, task.id, reason).catch(() => {});
  broadcastTask(db, task.id);
}

async function runTestWithRetry(task, agent, runner) {
  // Same move as the Coder: test the BOARD's project, not AutoKan. This handler
  // used to run npm test in AutoKan's own root, which meant it exercised the
  // platform rather than the code the Coder had just written.
  const linkCheck = requireLinkedClientPath(task, agent, runner);
  if (!linkCheck.ok) return;
  const repoPath = path.join(PROJECT_ROOT, linkCheck.clientPath);
  const checkout = await checkoutForTesting(task, repoPath);
  if (!checkout) return runTests(task, agent, runner, linkCheck.subscriptionId, repoPath, { isCopy: false });

  const db = getDb();
  const note = (message) => db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agent.id, 'note', message);
  const newTests = [];
  try {
    note("Testing the code from this task's own branch.");
    await runTests(task, agent, runner, linkCheck.subscriptionId, checkout.dir, { isCopy: true, newTests });
  } finally {
    try {
      saveNewTests(task, checkout, newTests);
    } catch (err) {
      console.error(`[AgentRunner][${runner.id}][${task.id}] could not save new tests:`, err.message);
      note("The tests the agent wrote could not be saved on the task's branch.");
    }
    removeTestCheckout(checkout.dir, repoPath);
  }
}

async function runTests(task, agent, runner, subscriptionId, workDir, { isCopy, newTests = [] }) {
  const db = getDb();
  const taskId = task.id;
  const systemPrompt = buildSystemPrompt(agent, runner, subscriptionId, task.project_id);

  const scriptsDecide = !!runner.verdict_from_scripts;
  const testLimitMs = runner.max_test_minutes * 60000;
  const runs = [];
  const resultSoFar = () => (runs.length ? `${testOutcome(runs).text} ` : '');

  const initialPrompt = [
    `## Your Assigned Task`,
    `ID: ${task.id}`,
    `Title: ${task.title}`,
    `Description: ${task.description || '(no description)'}`,
    `Acceptance Criteria: ${task.acceptance_criteria || '(none specified)'}`,
    `PM Brief: ${task.pm_review_comment || '(none)'}`,
    `Priority: ${task.priority} | Complexity: ${task.complexity}`,
    taskHistory(db, task.id),
    ``,
    prepareTestContext(workDir, task, { withSource: !scriptsDecide, isCopy }),
    ``,
    loadRunnerPrompt(scriptsDecide ? 'run-tests' : 'test-with-retry'),
  ].filter(Boolean).join('\n');
  const tools = scriptsDecide
    ? getToolSet(runner).filter(t => SCRIPT_VERDICT_TOOLS.has(t.name))
    : getToolSet(runner);

  const messages = [{ role: 'user', content: initialPrompt }];

  let completed = false;
  const MAX_ITERATIONS = runner.max_iterations || 30;
  // Wall-clock cap, independent of iteration count — same gap produce_document/
  // verify_document already close (see produce_document's comment). Shorter than
  // the Coder's 8 min: this handler runs an existing suite or writes a small,
  // targeted test file, not a full feature implementation.
  let startedAt = Date.now();
  const MAX_DURATION_MS = 5 * 60 * 1000;

  for (let i = 0; i < MAX_ITERATIONS && !completed; i++) {
    if (Date.now() - startedAt > MAX_DURATION_MS) {
      const reason = `${resultSoFar()}Exceeded ${MAX_DURATION_MS / 1000}s without completing — likely a stuck generation or a task too large for one pass.`;
      sendToHumanAction(db, task, agent, runner, reason);
      completed = true;
      break;
    }

    let response;
    try {
      response = await withHardTimeout((signal) => createMessage({
        ...modelParams(agent, runner),
        // Was 4096 — same class of bug as Planning's/Verify's (see their max_tokens
        // comments): a model that spends part of its budget on internal reasoning
        // before ever reaching a tool call can get cut off mid-"thinking", leaving a
        // turn the API then rejects on the next call. Raised pre-emptively even
        // though this handler hasn't hit it yet — same multi-turn tool-loop shape.
        max_tokens: 8192,
        system: cachedSystem(systemPrompt),
        tools,
        messages,
      }, { signal }), API_TIMEOUT_MS, 'API call');
    } catch (err) {
      err.resultPrefix = resultSoFar();
      throw err;
    }

    messages.push({ role: 'assistant', content: response.content });

    // Stop only when there's nothing left to act on — a response can carry its final
    // tool call (e.g. task_complete) and still report end_turn; breaking on the stop
    // reason alone dropped that outcome and the run looked stalled.
    if (!response.content.some(b => b.type === 'tool_use')) break;

    const toolResults = [];

    for (const block of response.content) {
      if (block.type !== 'tool_use') continue;

      let result;

      if (block.name === 'bash') {
        console.log(`[AgentRunner][${runner.id}][${taskId}] bash: ${block.input.command}`);
        result = await runAgentBash(block.input.command, workDir);

      } else if (block.name === 'read_file') {
        const content = readFileFromDir(block.input.path, workDir);
        result = content ? { success: true, content } : { error: 'File not found' };

      } else if (block.name === 'write_file') {
        result = writeFileSafe(block.input.path, block.input.content, runner.capability, workDir, { subscriptionId, projectId: task.project_id });
        if (!result.error) newTests.push(block.input.path);

      } else if (block.name === 'run_tests') {
        const testsStartedAt = Date.now();
        result = await runProjectTests(block.input, workDir, runs, testLimitMs);
        startedAt += Date.now() - testsStartedAt;
        db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
          .run(uuidv4(), taskId, agent.id, 'note', `Ran the tests with "${block.input.command}": ${result.status || result.error}.`);
        broadcastTask(db, taskId);

      } else if (block.name === 'task_log') {
        const { progress, message } = block.input;
        if (progress !== undefined) {
          db.prepare('UPDATE tasks SET progress = ? WHERE id = ?').run(progress, taskId);
        }
        db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
          .run(uuidv4(), taskId, agent.id, 'note', message);
        console.log(`[AgentRunner][${runner.id}][${taskId}] log: ${message}`);
        broadcastTask(db, taskId);
        result = { success: true };

      } else if (block.name === 'task_complete') {
        const { tests_total: total, tests_passed, not_run: notRun } = block.input;
        const outcome = testOutcome(runs, { total, passed: tests_passed, notRun });
        const noResult = outcome.verdict === 'none';
        const summary = `${scriptsDecide || noResult ? `${outcome.text} ` : ''}${block.input.summary || ''}`.trim();
        const passed = scriptsDecide ? outcome.verdict === 'passed' : block.input.passed && !!runs.at(-1)?.success;
        if (noResult) {
          sendToHumanAction(db, task, agent, runner, summary);
        } else if (passed) {
          recordTestsPassed(db, task, agent, runner, summary);
        } else {
          const failReason = `Tests failed: ${summary}`;
          db.prepare('UPDATE tasks SET column_id = ?, requires_human_action = 1, human_action_reason = ? WHERE id = ?')
            .run('col_humanaction', failReason, taskId);
          // 'tests_failed' is what benchmark settlement and outcome scoring watch for.
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'tests_failed', failReason);
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'moved', 'col_verifying', 'col_humanaction', 'Tests failed — moved to Human Action');
          console.log(`[AgentRunner][${runner.id}][${taskId}] tests failed → Human Action`);
          notifyHumanActionMembers(db, taskId, failReason).catch(() => {});
        }
        broadcastTask(db, taskId);
        completed = true;
        result = { success: true };

      } else if (block.name === 'request_human') {
        const reason = `${resultSoFar()}${block.input.reason}`;
        db.prepare('UPDATE tasks SET column_id = ?, requires_human_action = 1, human_action_reason = ? WHERE id = ?')
          .run('col_humanaction', reason, taskId);
        db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
          .run(uuidv4(), taskId, agent.id, 'human_action_requested', reason);
        console.log(`[AgentRunner][${runner.id}][${taskId}] requested human: ${reason}`);
        notifyHumanActionMembers(db, taskId, reason).catch(() => {});
        broadcastTask(db, taskId);
        completed = true;
        result = { success: true };

      } else if (block.name === 'invoke_action') {
        const { action, params } = block.input;
        result = await runAction(action, params, task, agent);
      }

      toolResults.push({
        type: 'tool_result',
        tool_use_id: block.id,
        content: clipToolResult(JSON.stringify(result))
      });
    }

    if (toolResults.length > 0) {
      messages.push({ role: 'user', content: toolResults });
    }
  }

  // Fell out of the loop with no outcome tool called — do not leave this silent.
  if (!completed) escalateStalled(task, agent, runner, { resultPrefix: resultSoFar() });
}

// Every tool-loop handler can fall out of its loop without the agent ever calling
// an outcome tool — iterations exhausted, or an API error breaking out early. Both
// used to just return: the task sat where it was with nothing recorded, and a
// benchmark run waited out its whole poll timeout before reporting 'timeout' on a
// run that had actually stopped minutes earlier. Escalating uses the same action
// name the settled-action watchers already look for, so the run resolves promptly
// and a human sees why. Worded to cover both causes, since the specific one is
// already in the task log (an API error leaves its own note).
function escalateStalled(task, agent, runner, opts) {
  const { resultPrefix = '' } = opts || {};
  const db = getDb();
  const reason = `${resultPrefix}The agent stopped without completing the task or asking for help. Check the task log, then start it again or decide what to do next.`;
  db.prepare('UPDATE tasks SET column_id = ?, requires_human_action = 1, human_action_reason = ? WHERE id = ?')
    .run('col_humanaction', reason, task.id);
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agent.id, 'human_action_requested', reason);
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agent.id, 'moved', task.column_id, 'col_humanaction', reason);
  console.log(`[AgentRunner][${runner.id}][${task.id}] stalled without an outcome → Human Action`);
  notifyHumanActionMembers(db, task.id, reason).catch(() => {});
  broadcastTask(db, task.id);
}

// Shared guard for produce_document/verify_document — both need the board linked to a
// real folder (projects.client_path, set via Board settings → Connections) before they
// have anywhere sensible to write or look for a document. Bails out before any LLM call
// so an unlinked board fails fast with a clear reason instead of writing into a shared
// folder unrelated to any specific client, or sitting until a benchmark run times out.
function requireLinkedClientPath(task, agent, runner) {
  const db = getDb();
  const project = task.project_id
    ? db.prepare('SELECT subscription_id, client_path FROM projects WHERE id = ?').get(task.project_id)
    : null;
  const clientPath = project?.client_path;
  const linked = clientPath && fs.existsSync(path.join(PROJECT_ROOT, clientPath));
  if (linked) return { ok: true, subscriptionId: project.subscription_id, clientPath };

  const reason = 'This board is not linked to a folder or repo yet — link one in Board settings (Connections) before an agent can work here.';
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agent.id, 'note', 'Dispatched — no linked client folder for this board');
  db.prepare('UPDATE tasks SET column_id = ?, requires_human_action = 1, human_action_reason = ? WHERE id = ?')
    .run('col_humanaction', reason, task.id);
  // 'human_action_requested' (not just 'moved') — this is the action name benchmarkRunner.js's
  // CAPABILITY_PROBES.settledActions watches for; without it a benchmark run never notices
  // this task resolved and just sits until its own separate timeout fires.
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agent.id, 'human_action_requested', reason);
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(uuidv4(), task.id, agent.id, 'moved', task.column_id, 'col_humanaction', reason);
  console.log(`[AgentRunner][${runner.id}][${task.id}] no linked client folder → Human Action`);
  notifyHumanActionMembers(db, task.id, reason).catch(() => {});
  broadcastTask(db, task.id);
  return { ok: false };
}

// ---------------------------------------------------------------------------
// Handler: produce_document
// Single-pass document production. Writes a structured markdown deliverable
// into the board's own linked folder and hands off to a human for sign-off.
// Sector-agnostic — domain rules come entirely from the board's own context
// files (client.md, project.md, a producer guide), never from branching here.
// ---------------------------------------------------------------------------

const PRODUCING_TOOLS = [
  {
    name: 'list_files',
    description: 'List the files in a folder — use to check for existing output files/folders before writing.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Folder path relative to the repo root' }
      },
      required: ['path']
    }
  },
  {
    name: 'read_file',
    description: 'Read a file from the repository.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the repo root' }
      },
      required: ['path']
    }
  },
  {
    name: 'write_file',
    description: 'Write the produced document. Path must be within your assigned write scope (see your task instructions for the exact folder) — the server will reject anything outside it.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to repo root, inside your assigned write scope' },
        content: { type: 'string', description: 'Full document content' }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'task_log',
    description: 'Add a progress note to the task log.',
    input_schema: {
      type: 'object',
      properties: {
        progress: { type: 'number', description: 'Progress percentage 0-100' },
        message: { type: 'string', description: 'One or two plain-language sentences for a project manager: what happened and what it means — not the commands or code behind it.' }
      },
      required: ['message']
    }
  },
  {
    name: 'task_complete',
    description: 'Call this once the document has been written. Moves the task to Human Action for sign-off.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'The exact path (relative to repo root) you wrote the document to' },
        summary: { type: 'string', description: 'Brief summary of what was written and where' }
      },
      required: ['path', 'summary']
    }
  },
  {
    name: 'request_human',
    description: 'Flag the task as blocked and move it to Human Action. Use when the document cannot be written at all.',
    input_schema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'One to two short sentences MAX — plainly state what is missing/wrong and what decision you need. No background explanation, no restating the whole investigation, no walking through what you checked and ruled out.' }
      },
      required: ['reason']
    }
  },
  ACTION_TOOL,
];

// The model has no clock — a default filename convention that embeds "the current
// time" needs the real value handed to it, or it just invents a plausible-looking
// but wrong date (observed: 2025-07-14 while the actual date was 2026-08-14).
function currentTimestampForFilename() {
  const p = n => String(n).padStart(2, '0');
  const d = new Date();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

async function runProduceDocument(task, agent, runner) {
  const db = getDb();
  const taskId = task.id;

  const linkCheck = requireLinkedClientPath(task, agent, runner);
  if (!linkCheck.ok) return;
  const { subscriptionId, clientPath } = linkCheck;

  const systemPrompt = buildSystemPrompt(agent, runner, subscriptionId, task.project_id);

  const feedback = JSON.parse(task.metadata || '{}').verify_feedback;
  const rejected = feedback?.path && canReadForBoard(feedback.path, clientPath) ? readFileFromDir(feedback.path, PROJECT_ROOT) : '';

  const initialPrompt = [
    `## Your Assigned Task`,
    `ID: ${task.id}`,
    `Title: ${task.title}`,
    `Description: ${task.description || '(no description)'}`,
    `Acceptance Criteria: ${task.acceptance_criteria || '(none specified)'}`,
    `PM Brief: ${task.pm_review_comment || '(none)'}`,
    `Priority: ${task.priority} | Complexity: ${task.complexity}`,
    taskHistory(db, task.id),
    ``,
    feedback ? [
      '## The last version was not approved',
      feedback.summary,
      ...feedback.failed.map(item => `- Not met: ${item}`),
      rejected ? `\n### ${feedback.path}\n${clipToolResult(rejected, DOCUMENT_MAX_CHARS)}\n` : '',
      'Write a new version that fixes this and keeps the rest.\n',
    ].filter(Boolean).join('\n') : '',
    loadRunnerPrompt('produce-document', { taskId: task.id, taskTitle: task.title, clientPath, currentTimestamp: currentTimestampForFilename() }),
  ].filter(Boolean).join('\n');

  const messages = [{ role: 'user', content: initialPrompt }];

  let completed = false;
  const MAX_ITERATIONS = runner.max_iterations || 30;
  // Wall-clock cap, independent of iteration count — a single stuck/slow LLM turn can
  // burn arbitrary time (and tokens) without ever hitting MAX_ITERATIONS. 4 minutes —
  // a 60s per-call cap was measured killing the single turn that composes and writes
  // the whole document (it's the tool_use argument itself, not a small response) on
  // every run, not just stuck ones; the per-call cap below needs real room for that
  // specific turn, not just for detecting a genuine hang. Keep in sync with
  // benchmarkRunner.js's pollAndScore/waitForSettlement timeout, which must stay
  // >= this so the benchmark layer doesn't give up watching before this fires.
  const startedAt = Date.now();
  const MAX_DURATION_MS = 4 * 60 * 1000;

  for (let i = 0; i < MAX_ITERATIONS && !completed; i++) {
    if (Date.now() - startedAt > MAX_DURATION_MS) {
      const reason = `Exceeded ${MAX_DURATION_MS / 1000}s without completing — likely a stuck generation or a task too large for one pass.`;
      db.prepare('UPDATE tasks SET column_id = ?, requires_human_action = 1, human_action_reason = ? WHERE id = ?')
        .run('col_humanaction', reason, taskId);
      // See requireLinkedClientPath's comment — this action name is what benchmarkRunner.js
      // watches for to know the task actually settled.
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
        .run(uuidv4(), taskId, agent.id, 'human_action_requested', reason);
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(uuidv4(), taskId, agent.id, 'moved', task.column_id, 'col_humanaction', reason);
      console.log(`[AgentRunner][${runner.id}][${taskId}] exceeded time limit → Human Action`);
      notifyHumanActionMembers(db, taskId, reason).catch(() => {});
      broadcastTask(db, taskId);
      completed = true; // a resolution, not a silent exit — see escalateStalled
      break;
    }

    let response;
    response = await withHardTimeout((signal) => createMessage({
      ...modelParams(agent, runner),
      // Higher than the other handlers' 4096 — a full multi-section document is the
      // tool_use argument itself (write_file's content field), and 4096 was observed
      // truncating mid-document on real runs (the model logs "writing full document
      // now" via task_log, then the response never completes cleanly and the run
      // silently stalls with no further logs — a cut-off tool_use block that never
      // reaches a catchable error).
      max_tokens: 8192,
      system: cachedSystem(systemPrompt),
      tools: getToolSet(runner),
      messages,
    }, { signal }), API_TIMEOUT_MS, 'API call');

    messages.push({ role: 'assistant', content: response.content });

    // Stop only when there's nothing left to act on — a response can carry its final
    // tool call (e.g. task_complete) and still report end_turn; breaking on the stop
    // reason alone dropped that outcome and the run looked stalled.
    if (!response.content.some(b => b.type === 'tool_use')) break;

    const toolResults = [];

    for (const block of response.content) {
      if (block.type !== 'tool_use') continue;

      let result;

      if (block.name === 'list_files') {
        const files = canReadForBoard(block.input.path, clientPath, subscriptionId, task.project_id) && listFilesInDir(block.input.path, PROJECT_ROOT);
        result = files ? { success: true, files } : { error: `Folder not found. You can only read inside ${clientPath}/.` };

      } else if (block.name === 'read_file') {
        const content = canReadForBoard(block.input.path, clientPath, subscriptionId, task.project_id) && readFileFromDir(block.input.path, PROJECT_ROOT);
        result = content ? { success: true, content } : { error: `File not found. You can only read inside ${clientPath}/.` };

      } else if (block.name === 'write_file') {
        result = writeFileSafe(block.input.path, block.input.content, runner.capability, PROJECT_ROOT, { subscriptionId, projectId: task.project_id, clientPath });

      } else if (block.name === 'task_log') {
        const { progress, message } = block.input;
        if (progress !== undefined) {
          db.prepare('UPDATE tasks SET progress = ? WHERE id = ?').run(progress, taskId);
        }
        db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
          .run(uuidv4(), taskId, agent.id, 'note', message);
        console.log(`[AgentRunner][${runner.id}][${taskId}] log: ${message}`);
        broadcastTask(db, taskId);
        result = { success: true };

      } else if (block.name === 'task_complete') {
        const { path: docPath, summary } = block.input;
        const currentMeta = JSON.parse(db.prepare('SELECT metadata FROM tasks WHERE id = ?').get(taskId)?.metadata || '{}');
        db.prepare('UPDATE tasks SET progress = 100, column_id = ?, requires_human_action = 1, human_action_reason = ?, metadata = ? WHERE id = ?')
          .run('col_humanaction', 'Document ready for review', JSON.stringify({ ...currentMeta, produced_document_path: docPath, verify_feedback: undefined }), taskId);
        db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
          .run(uuidv4(), taskId, agent.id, 'document_produced', summary);
        db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(uuidv4(), taskId, agent.id, 'moved', 'col_inprogress', 'col_humanaction', 'Document ready — awaiting human sign-off');
        console.log(`[AgentRunner][${runner.id}][${taskId}] document produced → Human Action`);
        notifyHumanActionMembers(db, taskId, 'Document ready for review').catch(() => {});
        broadcastTask(db, taskId);
        completed = true;
        result = { success: true };

      } else if (block.name === 'request_human') {
        const { reason } = block.input;
        db.prepare('UPDATE tasks SET column_id = ?, requires_human_action = 1, human_action_reason = ? WHERE id = ?')
          .run('col_humanaction', reason, taskId);
        db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
          .run(uuidv4(), taskId, agent.id, 'human_action_requested', reason);
        console.log(`[AgentRunner][${runner.id}][${taskId}] requested human: ${reason}`);
        notifyHumanActionMembers(db, taskId, reason).catch(() => {});
        broadcastTask(db, taskId);
        completed = true;
        result = { success: true };

      } else if (block.name === 'invoke_action') {
        const { action, params } = block.input;
        result = await runAction(action, params, task, agent);
      }

      toolResults.push({
        type: 'tool_result',
        tool_use_id: block.id,
        content: clipToolResult(JSON.stringify(result), DOCUMENT_MAX_CHARS)
      });
    }

    if (toolResults.length > 0) {
      messages.push({ role: 'user', content: toolResults });
    }
  }

  // Fell out of the loop with no outcome tool called — do not leave this silent.
  if (!completed) escalateStalled(task, agent, runner);
}

// ---------------------------------------------------------------------------
// Handler: verify_document
// Read-only verification loop, with one revision before it goes to a human.
// The board's document standard comes with its context files.
// ---------------------------------------------------------------------------

const VERIFYING_TOOLS = [
  {
    name: 'list_files',
    description: 'List the files in a folder — use to find the produced document.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Folder path relative to the repo root' }
      },
      required: ['path']
    }
  },
  {
    name: 'read_file',
    description: 'Read a file from the repository.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the repo root' }
      },
      required: ['path']
    }
  },
  {
    name: 'task_log',
    description: 'Add a progress note to the task log.',
    input_schema: {
      type: 'object',
      properties: {
        progress: { type: 'number', description: 'Progress percentage 0-100' },
        message: { type: 'string', description: 'One or two plain-language sentences for a project manager: what happened and what it means — not the commands or code behind it.' }
      },
      required: ['message']
    }
  },
  {
    name: 'task_complete',
    description: 'Call this when verification is done. If passed=true the task is done. If passed=false it goes back for revision once, then to a person.',
    input_schema: {
      type: 'object',
      properties: {
        matched_path: { type: 'string', description: 'The exact path (relative to repo root) of the document you verified' },
        passed: { type: 'boolean', description: 'True if the document meets the standard and acceptance criteria, false otherwise' },
        summary: { type: 'string', description: 'One short overall verdict statement, not a list — e.g. "Meets the document standard" or "Fails on 2 of 6 required sections."' },
        checks: {
          type: 'array',
          description: 'Every criterion you actually checked against the standard and acceptance criteria, one per item — a plain pass/fail statement, not a question (e.g. "All 7 required sections are present and in order"), never one of the open clarifying questions a planner would ask.',
          items: {
            type: 'object',
            properties: {
              item: { type: 'string', description: 'The specific criterion checked, phrased as a plain statement.' },
              passed: { type: 'boolean' },
            },
            required: ['item', 'passed'],
          },
        },
      },
      required: ['matched_path', 'passed', 'summary', 'checks']
    }
  },
  {
    name: 'request_human',
    description: 'Flag the task as blocked and move it to Human Action. Use when you cannot locate the produced document or the board standard at all.',
    input_schema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'One to two short sentences MAX — plainly state what is missing/wrong and what decision you need. No background explanation, no restating the whole investigation, no walking through what you checked and ruled out.' }
      },
      required: ['reason']
    }
  },
  ACTION_TOOL,
];

async function runVerifyDocument(task, agent, runner) {
  const db = getDb();
  const taskId = task.id;

  const linkCheck = requireLinkedClientPath(task, agent, runner);
  if (!linkCheck.ok) return;
  const { subscriptionId, clientPath } = linkCheck;

  const producedPath = JSON.parse(task.metadata || '{}').produced_document_path;
  const produced = producedPath && canReadForBoard(producedPath, clientPath) ? readFileFromDir(producedPath, PROJECT_ROOT) : '';
  const systemPrompt = buildSystemPrompt(agent, runner, subscriptionId, task.project_id);

  const metadata = JSON.parse(task.metadata || '{}');
  const retryCount = metadata.verify_retry_count || 0;

  const findDocument = produced
    ? 'The document is above.'
    : `Find the document. If the task names a specific one, only that exact document counts. Otherwise look in \`${clientPath}/docs/\`, unless the task or your instructions name another place, and pick the one that matches the task. If you had to choose between several, say so in the summary. If none matches, call \`request_human\`.`;

  const initialPrompt = [
    `## Your Assigned Task`,
    `ID: ${task.id}`,
    `Title: ${task.title}`,
    `Description: ${task.description || '(no description)'}`,
    `Acceptance Criteria: ${task.acceptance_criteria || '(none specified)'}`,
    `PM Brief: ${task.pm_review_comment || '(none)'}`,
    `Priority: ${task.priority} | Complexity: ${task.complexity}`,
    taskHistory(db, task.id),
    retryCount > 0 ? `\n⚠️ This is retry #${retryCount} — the previous verification failed.` : '',
    ``,
    produced ? `## Document: ${producedPath}\n${clipToolResult(produced, DOCUMENT_MAX_CHARS)}\n` : '',
    loadRunnerPrompt('verify-document', { findDocument }),
  ].filter(Boolean).join('\n');

  const messages = [{ role: 'user', content: initialPrompt }];

  let completed = false;
  const MAX_ITERATIONS = runner.max_iterations || 30;
  const MAX_RETRIES = runner.max_retries ?? 1;
  // Same wall-clock cap as produce_document — see its comment for why this needs to
  // stay in sync with benchmarkRunner.js's polling timeout.
  const startedAt = Date.now();
  const MAX_DURATION_MS = 3 * 60 * 1000;

  for (let i = 0; i < MAX_ITERATIONS && !completed; i++) {
    if (Date.now() - startedAt > MAX_DURATION_MS) {
      const reason = `Exceeded ${MAX_DURATION_MS / 1000}s without completing — likely a stuck generation or a task too large for one pass.`;
      db.prepare('UPDATE tasks SET column_id = ?, requires_human_action = 1, human_action_reason = ? WHERE id = ?')
        .run('col_humanaction', reason, taskId);
      // See requireLinkedClientPath's comment — this action name is what benchmarkRunner.js
      // watches for to know the task actually settled.
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
        .run(uuidv4(), taskId, agent.id, 'human_action_requested', reason);
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(uuidv4(), taskId, agent.id, 'moved', task.column_id, 'col_humanaction', reason);
      console.log(`[AgentRunner][${runner.id}][${taskId}] exceeded time limit → Human Action`);
      notifyHumanActionMembers(db, taskId, reason).catch(() => {});
      broadcastTask(db, taskId);
      completed = true; // a resolution, not a silent exit — see escalateStalled
      break;
    }

    let response;
    response = await withHardTimeout((signal) => createMessage({
      ...modelParams(agent, runner),
      // Was 4096 — same class of bug as Planning's (see its max_tokens comment):
      // a model that spends part of its budget on internal reasoning before ever
      // reaching a tool call can get cut off mid-"thinking", leaving a turn whose
      // last block is a bare thinking block — which the API then rejects outright
      // on the NEXT turn ("The final block in an assistant message cannot be
      // 'thinking'"), since a truncated thinking block was never properly closed.
      max_tokens: 8192,
      system: cachedSystem(systemPrompt),
      tools: getToolSet(runner),
      messages,
    }, { signal }), 60000, 'API call');

    messages.push({ role: 'assistant', content: response.content });

    // Stop only when there's nothing left to act on — a response can carry its final
    // tool call (e.g. task_complete) and still report end_turn; breaking on the stop
    // reason alone dropped that outcome and the run looked stalled.
    if (!response.content.some(b => b.type === 'tool_use')) break;

    const toolResults = [];

    for (const block of response.content) {
      if (block.type !== 'tool_use') continue;

      let result;

      if (block.name === 'list_files') {
        const files = canReadForBoard(block.input.path, clientPath, subscriptionId, task.project_id) && listFilesInDir(block.input.path, PROJECT_ROOT);
        result = files ? { success: true, files } : { error: `Folder not found. You can only read inside ${clientPath}/.` };

      } else if (block.name === 'read_file') {
        const content = canReadForBoard(block.input.path, clientPath, subscriptionId, task.project_id) && readFileFromDir(block.input.path, PROJECT_ROOT);
        result = content ? { success: true, content } : { error: `File not found. You can only read inside ${clientPath}/.` };

      } else if (block.name === 'task_log') {
        const { progress, message } = block.input;
        if (progress !== undefined) {
          db.prepare('UPDATE tasks SET progress = ? WHERE id = ?').run(progress, taskId);
        }
        db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
          .run(uuidv4(), taskId, agent.id, 'note', message);
        console.log(`[AgentRunner][${runner.id}][${taskId}] log: ${message}`);
        broadcastTask(db, taskId);
        result = { success: true };

      } else if (block.name === 'task_complete') {
        const { passed, summary, checks = [] } = block.input;
        const matched_path = produced ? producedPath : block.input.matched_path;
        // task_complete firing at all means this verification PASS is fully analyzed —
        // true regardless of the verdict, so progress reaches 100 whether it passed,
        // is going back for a retry, or hit max retries. It's the task's column/status
        // that says what happens next, not this run's own completeness.
        const cleanChecks = (Array.isArray(checks) ? checks : [])
          .filter(c => c && typeof c.item === 'string' && c.item.trim())
          .map(c => ({ item: c.item.trim(), passed: !!c.passed }));
        const verify_feedback = passed ? undefined : { path: matched_path, summary, failed: cleanChecks.filter(c => !c.passed).map(c => c.item) };
        if (passed) {
          // A pass means the automated pipeline is confident — complete the task
          // outright rather than routing to a human. Human involvement is reserved
          // for when the pipeline genuinely can't resolve something on its own
          // (max retries exhausted below, or request_human's "couldn't find
          // anything to check" case) — not for rubber-stamping a clean pass.
          const newMeta = JSON.stringify({ ...metadata, verified_document_path: matched_path, verify_checks: cleanChecks, verify_feedback });
          db.prepare('UPDATE tasks SET progress = 100, column_id = ?, metadata = ? WHERE id = ?').run('col_done', newMeta, taskId);
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'verification_passed', summary);
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'moved', 'col_verifying', 'col_done', 'Document verified — task complete');
          console.log(`[AgentRunner][${runner.id}][${taskId}] verification passed → Done`);
        } else {
          const newRetryCount = retryCount + 1;
          const worker = previousWorker(db, task, 'col_inprogress');
          const canRevise = worker?.user_id || (worker && findRunner(getAgentCapability(db.prepare('SELECT * FROM agents WHERE id = ?').get(worker.agent_id)), 'col_inprogress'));
          const fallback = canRevise ? null : findAgentWithCapability(db, task.project_id, 'perm_producing');
          const producer = canRevise ? worker : fallback && { agent_id: fallback.id, user_id: null, allowed_effects: null, name: fallback.name };
          if (newRetryCount > MAX_RETRIES || !producer) {
            const maxRetryReason = producer
              ? `Verification failed after ${newRetryCount} attempts: ${summary}`
              : `Verification failed, and this board has no agent that can revise the document: ${summary}`;
            const newMeta = JSON.stringify({ ...metadata, verified_document_path: matched_path, verify_checks: cleanChecks, verify_feedback });
            db.prepare('UPDATE tasks SET progress = 100, column_id = ?, requires_human_action = 1, human_action_reason = ?, metadata = ? WHERE id = ?')
              .run('col_humanaction', maxRetryReason, newMeta, taskId);
            db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
              .run(uuidv4(), taskId, agent.id, 'verification_failed', maxRetryReason);
            db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
              .run(uuidv4(), taskId, agent.id, 'moved', 'col_verifying', 'col_humanaction', 'Verification failed — moved to Human Action');
            console.log(`[AgentRunner][${runner.id}][${taskId}] max retries → Human Action`);
            notifyHumanActionMembers(db, taskId, maxRetryReason).catch(() => {});
          } else {
            const newMeta = JSON.stringify({ ...metadata, verify_retry_count: newRetryCount, verified_document_path: matched_path, verify_checks: cleanChecks, verify_feedback });
            // Hand back to whoever produces the document — leaving it assigned to
            // the verifier (who just failed it) meant nothing could ever pick this
            // back up automatically; it showed as "Unassigned" in the UI since the
            // verifier has no access to col_inprogress.
            db.prepare('UPDATE tasks SET progress = 100, column_id = ?, metadata = ?, assigned_agent_id = ?, assigned_user_id = ?, allowed_effects = ? WHERE id = ?')
              .run('col_inprogress', newMeta, producer.agent_id, producer.user_id, producer.allowed_effects, taskId);
            db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
              .run(uuidv4(), taskId, agent.id, 'verification_failed', `Verification failed (retry ${newRetryCount}/${MAX_RETRIES}): ${summary}`);
            db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, from_column, to_column, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
              .run(uuidv4(), taskId, agent.id, 'moved', 'col_verifying', 'col_inprogress', `Verification failed — sent back to ${producer.name} in In Progress`);
            console.log(`[AgentRunner][${runner.id}][${taskId}] verification failed → In Progress (retry ${newRetryCount})`);
            if (producer.agent_id) triggerRunner(taskId);
            else if (runModeOf(db, task) !== BENCHMARK) createNotification(producer.user_id, 'task_assigned', 'Task sent back to you', `"${task.title}" — ${summary}`, `?task=${taskId}`);
          }
        }
        broadcastTask(db, taskId);
        completed = true;
        result = { success: true };

      } else if (block.name === 'request_human') {
        const { reason } = block.input;
        db.prepare('UPDATE tasks SET column_id = ?, requires_human_action = 1, human_action_reason = ? WHERE id = ?')
          .run('col_humanaction', reason, taskId);
        db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
          .run(uuidv4(), taskId, agent.id, 'human_action_requested', reason);
        console.log(`[AgentRunner][${runner.id}][${taskId}] requested human: ${reason}`);
        notifyHumanActionMembers(db, taskId, reason).catch(() => {});
        broadcastTask(db, taskId);
        completed = true;
        result = { success: true };

      } else if (block.name === 'invoke_action') {
        const { action, params } = block.input;
        result = await runAction(action, params, task, agent);
      }

      toolResults.push({
        type: 'tool_result',
        tool_use_id: block.id,
        content: clipToolResult(JSON.stringify(result), DOCUMENT_MAX_CHARS)
      });
    }

    if (toolResults.length > 0) {
      messages.push({ role: 'user', content: toolResults });
    }
  }

  // Fell out of the loop with no outcome tool called — do not leave this silent.
  if (!completed) escalateStalled(task, agent, runner);
}

// ── Dispatch ─────────────────────────────────────────────────────────────────
// Single entry point — looks up the matching runner by (capability, column)
// and invokes the named handler. Adding a new runner is purely a registry edit
// when an existing handler fits; otherwise add a new handler below and
// reference its name in the runner's `handler` field.

// Named tool sets — runners reference these by name in runners.json (`tools` field).
// The arrays themselves stay in code (each is a list of Anthropic tool objects with
// names, descriptions, and JSON schemas — too rich for JSON config).
const TOOL_SETS = {
  clarification_tools: CLARIFICATION_TOOLS,
  implementation_tools: IMPLEMENTATION_TOOLS,
  testing_tools: TESTING_TOOLS,
  producing_tools: PRODUCING_TOOLS,
  verifying_tools: VERIFYING_TOOLS,
};

function getToolSet(runner) {
  const set = TOOL_SETS[runner.tools];
  if (!set) {
    throw new Error(`[AgentRunner] Unknown tool set "${runner.tools}" for runner ${runner.id}`);
  }
  return set;
}

async function runImplementation(task, agent, runner) {
  const db = getDb();
  try {
    await runImplementInWorktree(task, agent, runner);
  } finally {
    if (runModeOf(db, task.id) === BENCHMARK) tidyBenchmarkBranch(db, task.id);
  }
}

function tidyBenchmarkBranch(db, taskId) {
  const task = db.prepare('SELECT t.id, t.metadata, p.client_path FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = ?').get(taskId);
  if (!task?.client_path) return;
  const repoPath = path.join(PROJECT_ROOT, task.client_path);
  if (!fs.existsSync(repoPath) || !detectRepo(repoPath).isRepo) return;
  const worktreePath = worktreePathFor(taskId, repoPath);
  if (fs.existsSync(worktreePath)) removeWorktree(worktreePath, repoPath);
  const name = `benchmark/${taskId}`;
  if (renameBranch(repoPath, taskBranch(task), name)) {
    db.prepare("UPDATE tasks SET metadata = json_set(metadata, '$.branch', ?) WHERE id = ?").run(name, taskId);
  }
}

const HANDLERS = {
  clarify_and_approve: runClarifyAndApprove,
  implement_in_worktree: runImplementation,
  test_with_retry: runTestWithRetry,
  produce_document: runProduceDocument,
  verify_document: runVerifyDocument,
};

function stopOnError(task, agent, runner, err) {
  const db = getDb();
  console.error(`[AgentRunner][${runner.id}][${task.id}] stopped:`, err);
  const stoppedBy = err?.isStopped ? usageStore.getStore().signal.reason : null;
  const reason = stoppedBy ? `Stopped by ${stoppedBy}` : `${err?.resultPrefix || ''}${stopReason(err)}`;
  const current = db.prepare('SELECT column_id, pm_approval_status, pm_pending_question FROM tasks WHERE id = ?').get(task.id);
  if (!current) return;
  const planning = runner.capability === 'perm_planning';
  const alreadySettled = current.column_id !== task.column_id
    || (planning && (current.pm_approval_status === 'approved' || current.pm_pending_question));
  if (alreadySettled) {
    db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
      .run(uuidv4(), task.id, agent.id, 'note', reason);
    broadcastTask(db, task.id);
    return;
  }
  if (planning) db.prepare('UPDATE tasks SET pm_approval_status = NULL, assigned_agent_id = NULL WHERE id = ?').run(task.id);
  if (stoppedBy) {
    db.prepare('INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)')
      .run(uuidv4(), task.id, agent.id, 'run_stopped', reason);
    return;
  }
  sendToHumanAction(db, task, agent, runner, reason);
}

const running = new Map();
const isRunning = taskId => running.has(taskId);

const STOP_WAIT_MS = 10000;

async function stopRun(taskId, byName) {
  const runs = [...(running.get(taskId) || [])];
  runs.forEach(run => run.controller.abort(byName));
  await Promise.race([Promise.all(runs.map(run => run.ended)), new Promise(resolve => setTimeout(resolve, STOP_WAIT_MS))]);
}

function trackRun(taskId) {
  const run = { controller: new AbortController() };
  run.ended = new Promise(resolve => { run.end = resolve; });
  running.set(taskId, (running.get(taskId) || new Set()).add(run));
  return run;
}

function endRun(taskId, run) {
  const runs = running.get(taskId);
  runs.delete(run);
  if (!runs.size) running.delete(taskId);
}

async function dispatch(taskId) {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task || !task.assigned_agent_id) return;

  let agent = db.prepare('SELECT * FROM agents WHERE id = ? AND active = 1').get(task.assigned_agent_id);
  if (!agent) return;

  // Benchmark probing tasks may carry a per-run model override so a case can be
  // compared across models without reassigning the board's real agent — never
  // read for a genuine task, since only dispatchProbingTask ever sets this metadata.
  const taskMetadata = JSON.parse(task.metadata || '{}');
  if (taskMetadata.is_benchmark_probe && taskMetadata.model_override) {
    agent = { ...agent, model: taskMetadata.model_override };
  }
  if (taskMetadata.is_benchmark_probe && taskMetadata.thinking_override) {
    agent = { ...agent, thinking: taskMetadata.thinking_override };
  }

  const capability = getAgentCapability(agent);
  if (!capability) return;

  const runner = findRunner(capability, task.column_id);
  if (!runner) return;

  // Optional named trigger guards (skip dispatch under specific conditions)
  if (runner.trigger_guard === 'no_pm_approval_yet' && task.pm_approval_status === 'approved') return;

  // A description-less Backlog task is a "needs attention" draft (e.g. created by a
  // task split) — don't plan it until a human fills in what it actually covers.
  if (capability === 'perm_planning' && !(task.description && task.description.trim())) {
    console.log(`[AgentRunner] Skipping planning for ${taskId} — no description yet (needs attention).`);
    return;
  }

  if (task.requires_human_action) {
    db.prepare('UPDATE tasks SET requires_human_action = 0, human_action_reason = NULL WHERE id = ?').run(taskId);
    broadcastTask(db, taskId);
  }

  const handler = HANDLERS[runner.handler];
  const meter = newUsageMeter(runner.max_run_cost_usd);
  const run = trackRun(taskId);
  meter.signal = run.controller.signal;
  broadcastTask(db, taskId);
  try {
    if (!handler) throw new Error(`no handler is registered for "${runner.handler}".`);
    await usageStore.run(meter, () => handler(task, agent, runner));
    if (meter.signal.aborted) {
      db.prepare('INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)')
        .run(uuidv4(), taskId, agent.id, 'note', `${agent.name} finished before it could be stopped`);
    }
  } catch (err) {
    usageStore.run(meter, () => stopOnError(task, agent, runner, err));
  } finally {
    endRun(taskId, run);
    if (meter.calls > 0) recordRunUsage(taskId, agent.id, meter);
    else broadcastTask(db, taskId);
    run.end();
  }
}

// Totals accumulate on tasks.metadata.usage across every run on the task (a planner
// task gets one run per human answer); each run also leaves one readable log line.
function recordRunUsage(taskId, agentId, meter) {
  const db = getDb();
  const row = db.prepare('SELECT metadata FROM tasks WHERE id = ?').get(taskId);
  if (!row) return;
  const metadata = JSON.parse(row.metadata || '{}');
  const prev = metadata.usage || {};
  const sum = k => (prev[k] || 0) + meter[k];
  metadata.usage = {
    runs: (prev.runs || 0) + 1,
    calls: sum('calls'),
    input_tokens: sum('input_tokens'),
    output_tokens: sum('output_tokens'),
    cache_read_tokens: sum('cache_read_tokens'),
    cache_write_tokens: sum('cache_write_tokens'),
    cost_usd: Math.round(sum('cost_usd') * 1e6) / 1e6,
    last_run_cost_usd: Math.round(meter.cost_usd * 1e6) / 1e6,
    last_run_tool_calls: meter.tools,
  };
  db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), taskId);
  db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), taskId, agentId, 'usage',
      `This run cost $${meter.cost_usd.toFixed(3)} (${meter.calls} AI call${meter.calls === 1 ? '' : 's'}).`);
  broadcastTask(db, taskId);
}

// Fire-and-forget — never blocks the HTTP request.
function triggerRunner(taskId) {
  setImmediate(() => {
    dispatch(taskId).catch(err =>
      console.error(`[AgentRunner] dispatch error for task ${taskId}:`, err)
    );
  });
}

module.exports = { triggerRunner, isRunning, stopRun };
