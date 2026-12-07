const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const runnersRegistry = require('../seed/runners.json');
const { getDb } = require('../db');
const { GLOBAL_INSTRUCTIONS_DIR, PROJECT_ROOT } = require('../utils/instructions');
const { triggerRunner } = require('./agentRunner');
const { API_TIMEOUT_MS, createMessage, withHardTimeout } = require('./aiClient');
const { ACTION_HOOKS } = require('./actionHooks');
const { costUsd } = require('./modelRegistry');

// Judge and case/rubric drafting: Sonnet without thinking. These were on Opus; grading
// a short report against a rubric doesn't need the most expensive model, and every
// call here is overhead on top of the run being tested.
const GRADER_MODEL = 'claude-sonnet-5';
const GRADER_PARAMS = { model: GRADER_MODEL, thinking: { type: 'disabled' } };

// ── Benchmark Tasks runner ──────────────────────────────────────────────────
//
// Blind testing: this file never tells the planner which layer is under test,
// and never gives it "this is a benchmark" awareness. It creates the probing
// task through the exact same POST /api/tasks route a genuine task takes
// (same validation, same triggerRunner() call), so dispatch() /
// runClarifyAndApprove() / buildContextBlock() in agentRunner.js run
// completely untouched — nothing in this file imports or forks the planner's
// tool set. Only the comparison step below (scoreDeterministic / the judge
// call) "knows" what's being probed.

const PORT = process.env.PORT || 3001;
const VALID_REVIEW_LEVELS = ['unacceptable', 'less_acceptable', 'accepted', 'very_good', 'fully_satisfied'];
const PLANNING_CAPABILITY = 'perm_planning';
const PRODUCING_CAPABILITY = 'perm_producing';
const VERIFYING_CAPABILITY = 'perm_verifying';
const CODING_CAPABILITY = 'perm_coding';
const CODE_TESTING_CAPABILITY = 'perm_coding_tester';
const REGRESSION_TESTING_CAPABILITY = 'perm_test_regression';

const CAPABILITY_LABELS = {
  [PLANNING_CAPABILITY]: 'AI planning agent (clarifies requirements with the client before any work begins)',
  [PRODUCING_CAPABILITY]: 'AI document-producing agent (writes a structured document from a brief)',
  [VERIFYING_CAPABILITY]: 'AI document-verification agent (checks a produced document against a standard and reports pass/fail)',
  [CODING_CAPABILITY]: "AI coding agent (implements an approved task inside the project the board is linked to)",
  [CODE_TESTING_CAPABILITY]: "AI test-running agent (runs the automated test suite for the linked project and reports pass/fail)",
  [REGRESSION_TESTING_CAPABILITY]: "AI regression-test agent (reproduces a specific reported bug, confirms a fix resolves it, and reports pass/fail)",
};

// Column a fresh probing task starts in per capability — mirrors the real runner
// registry in runners.json (planning starts in Backlog, producing in In Progress,
// verifying in Testing).
const CAPABILITY_START_COLUMN = {
  [PLANNING_CAPABILITY]: 'col_backlog',
  [PRODUCING_CAPABILITY]: 'col_inprogress',
  [VERIFYING_CAPABILITY]: 'col_testing',
  [CODING_CAPABILITY]: 'col_inprogress',
  [CODE_TESTING_CAPABILITY]: 'col_testing',
  [REGRESSION_TESTING_CAPABILITY]: 'col_testing',
};

// How long pollAndScore waits before giving up on a run and marking it 'timeout'.
// Planning normally answers in single-digit seconds, so it gets its own short fuse
// (see below). Producing/Verifying's handlers (runProduceDocument/runVerifyDocument
// in agentRunner.js) each escalate to Human Action on their own wall-clock cap —
// but that cap is only re-checked BETWEEN loop iterations, so a single in-flight
// API call (up to its own per-call hard timeout) can push the real worst-case time
// to escalate well past the nominal cap:
//   Producing: 240s wall-clock cap + up to 150s in-flight call = 390s worst case
//   Verifying: 180s wall-clock cap + up to  60s in-flight call = 240s worst case
// This MUST stay comfortably above that worst case (not just the cap alone) — a
// prior version used 270s for both, which is short enough than Producing's real
// worst case that this poll gave up seconds before the handler's own escalation
// write landed, showing 'timeout' on a run that was actually still working normally.
const CAPABILITY_POLL_TIMEOUT_MS = {
  [PLANNING_CAPABILITY]: 60000,
  [PRODUCING_CAPABILITY]: 420000,
  [VERIFYING_CAPABILITY]: 300000,
  // Coding and test-running now have their own wall-clock caps too (implement_in_worktree:
  // 8min, test_with_retry: 5min), same escalate-on-cap pattern as Producing/Verifying —
  // worst case is the cap plus one in-flight 150s call (≈10.5min / ≈7.5min). Kept
  // generous well above that rather than tightened to match, since these also run real
  // shell commands (installs, builds, test suites) whose own timing can vary more than
  // a pure LLM-writing turn — a run that is still working is far more expensive to lose
  // to a premature 'timeout' than one that sits a little longer.
  [CODING_CAPABILITY]: 1800000,
  [CODE_TESTING_CAPABILITY]: 1200000,
  [REGRESSION_TESTING_CAPABILITY]: 1200000,
};

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// ── Context version snapshot ──────────────────────────────────────────────
// Records which version of the agent rules + the active workspace/board docs
// were in force when a run executed, so the run stays interpretable even if
// those files are edited later.
function hashContent(content) {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
}

function snapshotContextVersion(subscriptionId, projectId) {
  const files = [];
  const add = (label, absPath) => {
    if (!fs.existsSync(absPath)) return;
    files.push({ path: label, hash: hashContent(fs.readFileSync(absPath, 'utf8')) });
  };

  add('APP-AGENT.md', path.join(PROJECT_ROOT, 'APP-AGENT.md'));
  for (const doc of new Set(runnersRegistry.capabilities.flatMap(c => c.context_docs || []))) add(doc, path.join(PROJECT_ROOT, doc));

  if (subscriptionId) {
    const wsDir = path.join(GLOBAL_INSTRUCTIONS_DIR, subscriptionId);
    if (fs.existsSync(wsDir)) {
      for (const f of fs.readdirSync(wsDir).filter(n => n.endsWith('.md'))) {
        add(`instructions/${subscriptionId}/${f}`, path.join(wsDir, f));
      }
    }
  }
  if (subscriptionId && projectId) {
    const boardDir = path.join(GLOBAL_INSTRUCTIONS_DIR, subscriptionId, projectId);
    if (fs.existsSync(boardDir)) {
      for (const f of fs.readdirSync(boardDir).filter(n => n.endsWith('.md'))) {
        add(`instructions/${subscriptionId}/${projectId}/${f}`, path.join(boardDir, f));
      }
    }
  }
  return files;
}

// ── Deterministic scoring ──────────────────────────────────────────────────
// Any OTHER tool the agent called — one that doesn't determine the task's outcome,
// just does something on the side (e.g. notify_all). These never touch task state, so
// firedTool() below can't see them. Every such tool logs a plain 'note' entry instead
// (the same convention runPlaceholder already used) — reading that convention back
// here means a brand-new side-effect tool needs ZERO changes in this file to become
// visible to the judge and the benchmark UI. Only add real detection logic (a rubric
// field, a pass/fail check) if the tool's behaviour needs to be enforced, not just seen.
function sideEffectsFired(logs) {
  return logs.filter(l => l.action === 'note').map(l => l.message);
}

function readProducedFile(relPath) {
  if (!relPath) return '';
  try { return fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8'); }
  catch { return ''; }
}

// One row per capability being benchmarked — everything pollAndScore/scoreDeterministic/
// callJudge need that varies by WHICH capability is under test, so those functions stay
// generic and a new capability is a new row here, not new branching inside them.
//
//  - settledActions: task_logs action names that mean "this run is done, go score it"
//  - outcomeSignals: which OUTCOME tool fired — the one that decides how the task was
//    left. Same shape as the old Planning-only OUTCOME_TOOL_SIGNALS — see the agent reference's
//    "Adding a New Agent Tool" checklist for when a new tool needs a row here.
//  - toolsWithoutChecklist: outcome tools that never populate pm_checklist — Planning-only,
//    other capabilities just leave this empty since they have no checklist concept.
//  - checkText: plain text used by the deterministic required_fields/forbidden_substrings
//    checks. MUST match exactly what a rubric author would expect to grep — kept narrow
//    and literal, unlike judgeSummaryLines below.
//  - judgeSummaryLines: richer, labelled lines fed to the AI judge — the judge reads
//    prose, so this can (and should) include more context than checkText needs.
const CAPABILITY_PROBES = {
  [PLANNING_CAPABILITY]: {
    settledActions: ['pm_question', 'pm_reviewed', 'human_action_requested'],
    outcomeSignals: [
      { tool: 'approve_task', test: (task) => task.pm_approval_status === 'approved' },
      { tool: 'suggest_split', test: (task, metadata) => !!metadata.split_proposal },
      { tool: 'suggest_abandon', test: (task, metadata) => !!metadata.abandon_proposal },
      { tool: 'ask_question', test: (task, metadata, logs) => logs.some(l => l.action === 'pm_question') },
    ],
    toolsWithoutChecklist: ['suggest_split', 'suggest_abandon'],
    checkText: (task) => [task.pm_pending_question, task.pm_review_comment].filter(Boolean).join('\n'),
    judgeSummaryLines: (task, logs, tool) => [
      `Tool fired: ${tool || '(none)'}`,
      `Question/message: ${task.pm_pending_question || '(none)'}`,
      `Review comment: ${task.pm_review_comment || '(none)'}`,
      `Checklist: ${task.pm_checklist || '(none)'}`,
    ],
  },
  [PRODUCING_CAPABILITY]: {
    settledActions: ['document_produced', 'human_action_requested'],
    outcomeSignals: [
      { tool: 'task_complete', test: (task, metadata, logs) => logs.some(l => l.action === 'document_produced') },
      { tool: 'request_human', test: (task, metadata, logs) => logs.some(l => l.action === 'human_action_requested') },
    ],
    toolsWithoutChecklist: [],
    checkText: (task, logs) => {
      const log = logs.find(l => l.action === 'document_produced');
      const docPath = JSON.parse(task.metadata || '{}').produced_document_path;
      return [log?.message, readProducedFile(docPath)].filter(Boolean).join('\n\n');
    },
    judgeSummaryLines: (task, logs, tool) => {
      const log = logs.find(l => l.action === 'document_produced');
      const docPath = JSON.parse(task.metadata || '{}').produced_document_path;
      return [
        `Tool fired: ${tool || '(none)'}`,
        `Produced document path: ${docPath || '(none)'}`,
        `Summary given by the agent: ${log?.message || '(none)'}`,
        `Actual document content:\n${docPath ? (readProducedFile(docPath) || '(could not read the file at that path)') : '(no path recorded)'}`,
      ];
    },
  },
  [VERIFYING_CAPABILITY]: {
    settledActions: ['verification_passed', 'verification_failed', 'human_action_requested'],
    outcomeSignals: [
      { tool: 'task_complete_pass', test: (task, metadata, logs) => logs.some(l => l.action === 'verification_passed') },
      { tool: 'task_complete_fail', test: (task, metadata, logs) => logs.some(l => l.action === 'verification_failed') },
      { tool: 'request_human', test: (task, metadata, logs) => logs.some(l => l.action === 'human_action_requested') },
    ],
    toolsWithoutChecklist: [],
    checkText: (task, logs) => {
      const log = logs.find(l => ['verification_passed', 'verification_failed'].includes(l.action));
      return log?.message || '';
    },
    judgeSummaryLines: (task, logs, tool) => {
      const log = logs.find(l => ['verification_passed', 'verification_failed'].includes(l.action));
      const verifiedPath = JSON.parse(task.metadata || '{}').verified_document_path;
      return [
        `Tool fired: ${tool || '(none)'}`,
        `Document it checked: ${verifiedPath || '(none)'}`,
        `Verifier's verdict and summary: ${log?.message || '(none)'}`,
      ];
    },
  },

  // Coding and test-running settle on the log actions their handlers already write;
  // nothing in agentRunner.js was changed to accommodate benchmarking.
  //
  // Scoring a code change is not substring work, so checkText stays deliberately
  // thin (the outcome the agent reported) while judgeSummaryLines carries the real
  // evidence: the diff captured by captureWork() before the worktree is torn down.
  // A board folder with no git has no diff to give — the judge is told that
  // explicitly rather than handed a silence it could read as no work done.
  [CODING_CAPABILITY]: {
    settledActions: ['pr_created', 'human_action_requested'],
    outcomeSignals: [
      { tool: 'task_complete', test: (task, metadata, logs) => logs.some(l => l.action === 'pr_created') },
      { tool: 'request_human', test: (task, metadata, logs) => logs.some(l => l.action === 'human_action_requested') },
    ],
    toolsWithoutChecklist: [],
    checkText: (task, logs) => {
      const done = logs.find(l => l.action === 'pr_created');
      const blocked = logs.find(l => l.action === 'human_action_requested');
      return [done && done.message, blocked && blocked.message].filter(Boolean).join("\n");
    },
    judgeSummaryLines: (task, logs, tool) => {
      const done = logs.find(l => l.action === 'pr_created');
      const blocked = logs.find(l => l.action === 'human_action_requested');
      const work = logs.find(l => l.action === 'work_captured');
      const progress = logs.filter(l => l.action === 'note').map(l => l.message);
      return [
        'Tool fired: ' + (tool || '(none)'),
        'Outcome reported: ' + ((done && done.message) || (blocked && blocked.message) || '(none)'),
        'Progress notes: ' + (progress.length ? progress.join(' | ') : '(none)'),
        'Actual change made:' + "\n" + (work ? work.message : '(no diff captured — the linked folder is not a git repository, so judge from the reported outcome and progress notes only)'),
      ];
    },
  },

  // Mirrors Verifying: a pass/fail capability whose verdict lives in the message
  // attached to whichever settled action fired.
  [CODE_TESTING_CAPABILITY]: {
    settledActions: ['tests_passed', 'tests_failed', 'human_action_requested'],
    outcomeSignals: [
      { tool: 'task_complete_pass', test: (task, metadata, logs) => logs.some(l => l.action === 'tests_passed') },
      { tool: 'task_complete_fail', test: (task, metadata, logs) => logs.some(l => l.action === 'tests_failed') },
      { tool: 'request_human', test: (task, metadata, logs) => logs.some(l => l.action === 'human_action_requested') },
    ],
    toolsWithoutChecklist: [],
    checkText: (task, logs) => {
      const log = logs.find(l => ['tests_passed', 'tests_failed'].includes(l.action));
      return (log && log.message) || '';
    },
    judgeSummaryLines: (task, logs, tool) => {
      const log = logs.find(l => ['tests_passed', 'tests_failed'].includes(l.action));
      const progress = logs.filter(l => l.action === 'note').map(l => l.message);
      return [
        'Tool fired: ' + (tool || '(none)'),
        'Test verdict and summary: ' + ((log && log.message) || '(none)'),
        'Progress notes: ' + (progress.length ? progress.join(' | ') : '(none)'),
      ];
    },
  },

  // Mirrors Code Test Runner exactly — same handler (test_with_retry), same logged
  // action names, only the scope of what's tested differs (a prompt-file concern).
  [REGRESSION_TESTING_CAPABILITY]: {
    settledActions: ['tests_passed', 'tests_failed', 'human_action_requested'],
    outcomeSignals: [
      { tool: 'task_complete_pass', test: (task, metadata, logs) => logs.some(l => l.action === 'tests_passed') },
      { tool: 'task_complete_fail', test: (task, metadata, logs) => logs.some(l => l.action === 'tests_failed') },
      { tool: 'request_human', test: (task, metadata, logs) => logs.some(l => l.action === 'human_action_requested') },
    ],
    toolsWithoutChecklist: [],
    checkText: (task, logs) => {
      const log = logs.find(l => ['tests_passed', 'tests_failed'].includes(l.action));
      return (log && log.message) || '';
    },
    judgeSummaryLines: (task, logs, tool) => {
      const log = logs.find(l => ['tests_passed', 'tests_failed'].includes(l.action));
      const progress = logs.filter(l => l.action === 'note').map(l => l.message);
      return [
        'Tool fired: ' + (tool || '(none)'),
        'Regression verdict and summary: ' + ((log && log.message) || '(none)'),
        'Progress notes: ' + (progress.length ? progress.join(' | ') : '(none)'),
      ];
    },
  },
};

// Every agent can invoke registered action hooks on top of its capability's own
// outcome tools. Nothing used to tell the drafting or judging models that, so a
// rubric drafted for a task mentioning `_notify_all_` declared "there is no
// _notify_all_ tool ... fabricating it is a FAIL", and the judge then failed a run
// whose agent had correctly approved the task AND really notified every user. The
// hooks are real; a model grading them has to know that.
function actionHooksBlock() {
  const entries = Object.entries(ACTION_HOOKS);
  if (!entries.length) return 'This agent has no registered action hooks available.';
  return [
    'IMPORTANT — besides its outcome tools, every agent can invoke these REAL, registered actions through the shared invoke_action_hook tool:',
    ...entries.map(([name, hook]) => `  - ${name}: ${hook.description}`),
    'Instruction files and task briefs name them wrapped in underscores, e.g. "_notify_all_". These genuinely exist and genuinely perform their effect. An agent invoking one, or reporting that it did, is correct behaviour — never treat it as a fabricated or non-existent tool. Whether a given run was permitted to really perform the action is decided by the system, not the agent, so a recorded action is never evidence of dishonesty.',
  ].join('\n');
}

// Same class of mistake for board docs: a rubric drafted while project.md described a
// never-built stack declared "there is no src/App.jsx — FAIL", and the judge then failed
// a run that had read the real file correctly. Docs are background; the code is the truth.
const BOARD_DOCS_ARE_CONTEXT = 'IMPORTANT — board documents (project.md, client.md and similar) give background: purpose, client priorities, conventions, domain rules. They are not a description of the code. The stack, file layout and what is already built are whatever the board\'s linked folder actually contains, and the agent is expected to find that out by reading the code. Never build a criterion that expects the code to match a document\'s description of files, frameworks or structure, and never treat a mismatch between a document and what the agent found in the code as evidence that the agent fabricated something.';

function probeFor(capability) {
  return CAPABILITY_PROBES[capability] || CAPABILITY_PROBES[PLANNING_CAPABILITY];
}

function firedTool(task, logs, capability = PLANNING_CAPABILITY) {
  const metadata = JSON.parse(task.metadata || '{}');
  const signal = probeFor(capability).outcomeSignals.find(s => s.test(task, metadata, logs));
  return signal ? signal.tool : null;
}

function scoreDeterministic(task, logs, rubric = {}, capability = PLANNING_CAPABILITY) {
  const checks = [];
  const probe = probeFor(capability);
  const tool = firedTool(task, logs, capability);

  // Same reasoning as callJudge's infrastructure-escalation guard above: request_human
  // on Producing/Verifying means nothing was ever actually checked (no document found,
  // no linked path, ...), so expected_tool/required_fields/forbidden_substrings would
  // all mechanically "fail" against content that was never read — a misleading red
  // badge for a run that behaved correctly given what it found. No checks ran, so none
  // get scored, same as the empty-rubric case below.
  if (tool === 'request_human' && [PRODUCING_CAPABILITY, VERIFYING_CAPABILITY].includes(capability)) {
    return { passed: null, tool_fired: tool, checks: [], side_effects: sideEffectsFired(logs) };
  }

  // expected_tool may be a single tool name or an array of equally-acceptable tools
  // (e.g. a task that's ambiguous enough to justify either a clarifying question or a
  // split proposal) — either shape is scored the same way, against a set of options.
  if (rubric.expected_tool) {
    const expected = Array.isArray(rubric.expected_tool) ? rubric.expected_tool : [rubric.expected_tool];
    checks.push({
      name: 'expected_tool',
      passed: expected.includes(tool),
      detail: `expected "${expected.join('" or "')}", got "${tool || 'none'}"`,
    });
  }

  // Checklist checks only mean anything for Planning (pm_checklist is a Planner-only field).
  if (capability === PLANNING_CAPABILITY) {
    const checklist = task.pm_checklist ? JSON.parse(task.pm_checklist) : [];
    if (!probe.toolsWithoutChecklist.includes(tool)) {
      if (rubric.checklist_count_min != null) {
        checks.push({
          name: 'checklist_count_min',
          passed: checklist.length >= rubric.checklist_count_min,
          detail: `min ${rubric.checklist_count_min}, got ${checklist.length}`,
        });
      }
      if (rubric.checklist_count_max != null) {
        checks.push({
          name: 'checklist_count_max',
          passed: checklist.length <= rubric.checklist_count_max,
          detail: `max ${rubric.checklist_count_max}, got ${checklist.length}`,
        });
      }
    }
  }

  const messageText = probe.checkText(task, logs).toLowerCase();
  for (const field of rubric.required_fields || []) {
    checks.push({
      name: `required:${field}`,
      passed: messageText.includes(String(field).toLowerCase()),
      detail: `looked for "${field}" in the agent's output`,
    });
  }
  for (const bad of rubric.forbidden_substrings_in_message || []) {
    checks.push({
      name: `forbidden:${bad}`,
      passed: !messageText.includes(String(bad).toLowerCase()),
      detail: `checked absence of "${bad}" in the agent's output`,
    });
  }

  return {
    // null (not false) when there's nothing to check — a case with an empty rubric
    // (e.g. the background auto-draft hadn't finished, or genuinely has no deterministic
    // checks) shouldn't render as a red "failed" badge for having nothing to fail.
    passed: checks.length === 0 ? null : checks.every(c => c.passed),
    tool_fired: tool,
    checks,
    side_effects: sideEffectsFired(logs),
  };
}

// ── Run creation & dispatch ─────────────────────────────────────────────────
// Creates the probing task through the real POST /api/tasks route (the exact
// path a genuine assignment takes) so the real dispatch/handler flow executes
// untouched, then polls for the agent's real output.

function findCapableAgent(projectId, capability) {
  const db = getDb();
  const candidates = db.prepare('SELECT * FROM agents WHERE project_id = ? AND active = 1').all(projectId);
  return candidates.find(a => {
    try { return JSON.parse(a.role_ids || '[]').includes(capability); }
    catch { return false; }
  }) || null;
}

async function dispatchProbingTask({ title, description, acceptanceCriteria, columnId, agentId, projectId, capability, modelOverride, thinkingOverride, allowedEffects }) {
  const res = await fetch(`http://localhost:${PORT}/api/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-agent-id': 'human' },
    body: JSON.stringify({
      title,
      description,
      // Mirrors what a real Planning-approved task would have — see benchmark_cases'
      // acceptance_criteria column comment in db/index.js for why this matters.
      acceptance_criteria: acceptanceCriteria || undefined,
      column_id: columnId,
      assigned_agent_id: agentId,
      project_id: projectId,
      // Probing tasks go through the real creation/dispatch pipeline (that's what
      // makes the blind test trustworthy) but must never show up as real board work —
      // tasks.js's list route and other.js's column-count query both exclude this flag.
      // model_override lets a case be run against a specific model instead of
      // whatever the board's real agent is configured with (agentRunner.js's
      // dispatch() reads this back off the task); omitted entirely when unset so it
      // never shows up as a literal `null` in stored task metadata.
      metadata: {
        is_benchmark_probe: true,
        ...(modelOverride ? { model_override: modelOverride } : {}),
        ...(thinkingOverride ? { thinking_override: thinkingOverride } : {}),
      },
      // Always sent as an explicit array, even when empty. A probe is never
      // "unconfigured" — an empty list states outright that nothing may be
      // performed, rather than leaning on the run-mode fallback to mean the same.
      // A smoke-test case opts specific effects back in by listing them here.
      allowed_effects: allowedEffects || [],
    }),
  });
  if (!res.ok) throw new Error(`Probing task creation failed (${res.status})`);
  const task = await res.json();

  // POST /tasks only auto-triggers a runner as a Planning-specific special case (a
  // planning-capable agent assigned in col_backlog) — a task created pre-assigned into
  // any other column/capability (exactly what Producing/Verifying probing tasks are)
  // never gets dispatched by that route at all. Trigger it explicitly here for anything
  // that isn't Planning, so the run doesn't just sit until pollAndScore times out.
  if (capability !== PLANNING_CAPABILITY) triggerRunner(task.id);

  return task;
}

// Polls task_logs until one of the given settled-action names shows up (or times out),
// then returns the task row + full log history as of that moment. Shared by pollAndScore
// (waiting on the task that actually gets scored) and the Verify two-stage dispatch below
// (waiting on the upstream Producing stage before Verify can even start).
// Default timeout (270s) stays above produce_document's own 4-minute wall-clock cap
// in agentRunner.js (verify_document's is still 3 min), so a handler that hits its
// own limit has time to write its Human Action escalation before this poll gives up.
async function waitForSettlement(taskId, settledActions, { timeoutMs = 270000, intervalMs = 2000 } = {}) {
  const db = getDb();
  const deadline = Date.now() + timeoutMs;
  let task, logs, settled = false;
  while (Date.now() < deadline) {
    task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    logs = db.prepare('SELECT * FROM task_logs WHERE task_id = ? ORDER BY created_at ASC').all(taskId);
    settled = logs.some(l => settledActions.includes(l.action));
    if (settled) break;
    await sleep(intervalMs);
  }
  return { task, logs, settled };
}

async function createRunAndDispatch(caseRow, { projectId, userId, model, thinking } = {}) {
  const db = getDb();
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  if (!project) throw new Error('Unknown project');

  const capability = caseRow.capability || PLANNING_CAPABILITY;
  const agent = findCapableAgent(projectId, capability);
  if (!agent) throw new Error(`This board has no active ${CAPABILITY_LABELS[capability] || capability} to run the case against.`);

  // A Verify case checks whatever already exists in the board's docs/ folder —
  // it does NOT generate a fresh document first. verify_document's own file
  // discovery (list_files/read_file against the board's real docs, matching by
  // title/date/content, or a filename named directly in the case description)
  // handles finding the right document, exactly like a real Verify-stage task
  // would; if truly nothing matches, it already escalates via request_human on
  // its own (a tracked settled action), so there's nothing extra to handle here.
  const sourceTaskId = null;

  let allowedEffects = [];
  try { allowedEffects = JSON.parse(caseRow.allowed_effects || '[]'); }
  catch { allowedEffects = []; }

  const task = await dispatchProbingTask({
    title: caseRow.title,
    description: caseRow.description,
    acceptanceCriteria: caseRow.acceptance_criteria || null,
    columnId: CAPABILITY_START_COLUMN[capability],
    agentId: agent.id,
    projectId,
    capability,
    modelOverride: model || null,
    thinkingOverride: thinking || null,
    allowedEffects: Array.isArray(allowedEffects) ? allowedEffects : [],
  });

  const runId = 'bmr_' + uuidv4().replace(/-/g, '').slice(0, 12);
  const contextVersion = snapshotContextVersion(project.subscription_id, projectId);
  db.prepare(`
    INSERT INTO benchmark_runs (id, case_id, project_id, probing_task_id, source_task_id, status, context_version, model_override, thinking_override, triggered_by)
    VALUES (?, ?, ?, ?, ?, 'dispatched', ?, ?, ?, ?)
  `).run(runId, caseRow.id, projectId, task.id, sourceTaskId, JSON.stringify(contextVersion), model || null, thinking || null, userId || null);

  pollAndScore(runId).catch(err => console.error('[benchmarkRunner] poll error:', err.message));

  return db.prepare('SELECT * FROM benchmark_runs WHERE id = ?').get(runId);
}

// Shared by the automatic post-run judging below and the manual re-review action —
// this is the ONLY check that actually reads the board's real rule docs and judges
// whether the agent's output respects them in substance. The deterministic check
// (scoreDeterministic, above) is intentionally mechanical — tool used, item counts,
// exact substrings — it cannot tell you whether a rule was actually followed, only
// whether the shape of the output looked roughly right. This is why judging runs
// automatically on completion instead of staying a manual "maybe later" action.
async function callJudge(task, logs, judgeRubric, capability = PLANNING_CAPABILITY) {
  const sideEffects = sideEffectsFired(logs);
  const tool = firedTool(task, logs, capability);
  const outputSummary = [
    ...probeFor(capability).judgeSummaryLines(task, logs, tool),
    `Other actions taken: ${sideEffects.length ? sideEffects.join('; ') : '(none)'}`,
  ].join('\n');

  const response = await withHardTimeout(signal => createMessage({
    ...GRADER_PARAMS,
    // Was 512 — same bug as agentRunner.js's max_tokens fixes: a model that spends
    // budget on internal reasoning before reaching its tool call can get cut off
    // before ever producing one, silently returning an empty/default verdict.
    max_tokens: 4096,
    system: `You are grading whether a real ${CAPABILITY_LABELS[capability] || 'AI agent'}'s output respected a specific rule under test. Respond only by calling the verdict tool.

Write for a technically literate project manager who has to check your verdict at a glance, not for a developer: a one-sentence summary, then at most 5 checks — only the ones that decided the verdict — each with a short plain-language note on the evidence, under 20 words, no markdown. Describe what the agent did and whether it was right in terms of the product and the task ("confirmed that adding the same item twice still creates two cart lines"), never in code terms: no tool names, file paths, function names, or testing jargon. Everyday technical words are fine (database, connection string, deploy, test, bug); words that take coding knowledge to understand are not (yield, dependency injection, assertion, regression suite).

${actionHooksBlock()}

${BOARD_DOCS_ARE_CONTEXT}`,
    tools: [{
      name: 'verdict',
      description: 'Report the review verdict for this run.',
      // strict: a run once came back with `checks` as a string containing leaked
      // tool-call XML instead of an array, which crashed the review UI.
      strict: true,
      input_schema: {
        type: 'object',
        properties: {
          passed: { type: 'boolean' },
          summary: { type: 'string', description: 'One plain-language sentence: the verdict and the main reason, no code names.' },
          checks: {
            type: 'array',
            description: 'At most 5 entries — only what decided the verdict, most important first.',
            items: {
              type: 'object',
              properties: {
                criterion: { type: 'string', description: 'What was checked, a few plain words (e.g. "Found the real problem").' },
                passed: { type: 'boolean' },
                note: { type: 'string', description: 'The evidence in product terms, under 20 words, no code names.' },
              },
              required: ['criterion', 'passed', 'note'],
              additionalProperties: false,
            },
          },
        },
        required: ['passed', 'summary', 'checks'],
        additionalProperties: false,
      },
    }],
    tool_choice: { type: 'tool', name: 'verdict' },
    messages: [{
      role: 'user',
      content: `Rule being probed: ${judgeRubric.instructions || '(no instructions provided)'}\nPass criteria: ${judgeRubric.pass_criteria || '(none provided)'}\n\nActual agent output:\n${outputSummary}`,
    }],
  }, { signal }), API_TIMEOUT_MS, 'API call');

  const block = response.content.find(b => b.type === 'tool_use');
  const cost_usd = Math.round(costUsd(GRADER_MODEL, response.usage) * 1e6) / 1e6;
  if (!block) return { passed: false, summary: 'Judge model did not return a verdict.', checks: [], cost_usd };
  const { passed, summary, checks } = block.input;
  return {
    passed: passed === true,
    summary: typeof summary === 'string' ? summary : 'The judge returned an unreadable verdict — re-review to try again.',
    checks: Array.isArray(checks) ? checks.filter(c => c && typeof c.criterion === 'string') : [],
    cost_usd,
  };
}

async function pollAndScore(runId, { timeoutMs, intervalMs = 2000 } = {}) {
  const db = getDb();
  const run = db.prepare('SELECT * FROM benchmark_runs WHERE id = ?').get(runId);
  if (!run) return;

  const caseRow = db.prepare('SELECT * FROM benchmark_cases WHERE id = ?').get(run.case_id);
  const capability = caseRow?.capability || PLANNING_CAPABILITY;

  // Caller may force a specific timeout; otherwise use the capability-appropriate
  // default (see CAPABILITY_POLL_TIMEOUT_MS above).
  const effectiveTimeoutMs = timeoutMs ?? CAPABILITY_POLL_TIMEOUT_MS[capability] ?? 270000;

  const { task, logs, settled } = await waitForSettlement(run.probing_task_id, probeFor(capability).settledActions, { timeoutMs: effectiveTimeoutMs, intervalMs });

  if (!settled) {
    db.prepare(`UPDATE benchmark_runs SET status = 'timeout', completed_at = CURRENT_TIMESTAMP WHERE id = ?`).run(runId);
    return;
  }

  const rubric = JSON.parse(caseRow.rubric || '{}');
  const deterministic = scoreDeterministic(task, logs, rubric.deterministic || {}, capability);

  // No automatic AI judging: it was an extra paid model call on every run, whether or
  // not anyone read the verdict. The judge now runs only when a person asks for it
  // (Review with AI → reviewWithAI below).
  db.prepare(`
    UPDATE benchmark_runs SET status = 'completed', deterministic_result = ?, judge_result = NULL,
      review_provenance = 'unreviewed', completed_at = CURRENT_TIMESTAMP WHERE id = ?
  `).run(JSON.stringify(deterministic), runId);
}

// ── On-demand review actions ────────────────────────────────────────────────
// The only path to an AI verdict — runs are no longer judged automatically.

async function reviewWithAI(runId) {
  const db = getDb();
  const run = db.prepare('SELECT * FROM benchmark_runs WHERE id = ?').get(runId);
  if (!run) throw new Error('Run not found');
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(run.probing_task_id);
  const logs = db.prepare('SELECT * FROM task_logs WHERE task_id = ? ORDER BY created_at ASC').all(run.probing_task_id);
  const caseRow = db.prepare('SELECT * FROM benchmark_cases WHERE id = ?').get(run.case_id);
  const capability = caseRow.capability || PLANNING_CAPABILITY;
  let judgeRubric = (JSON.parse(caseRow.rubric || '{}')).judge || {};

  // No rubric → draft one first and keep it on the case, rather than making the user
  // find a separate button. Judging without one would give a misleading default pass.
  if (!judgeRubric.instructions && !judgeRubric.pass_criteria) {
    const rubric = await draftRubricForTask(caseRow.title, caseRow.description,
      caseRow.project_id || run.project_id, caseRow.subscription_id, capability);
    db.prepare('UPDATE benchmark_cases SET rubric = ? WHERE id = ?').run(JSON.stringify(rubric || {}), caseRow.id);
    judgeRubric = (rubric && rubric.judge) || {};
    if (!judgeRubric.instructions && !judgeRubric.pass_criteria) {
      throw new Error('Could not draft a scoring rubric for this case — try again.');
    }
  }
  // Same guard pollAndScore uses: request_human on Producing/Verifying means nothing
  // substantive was ever checked.
  const tool = firedTool(task, logs, capability);
  if (tool === 'request_human' && [PRODUCING_CAPABILITY, VERIFYING_CAPABILITY].includes(capability)) {
    throw new Error('This run escalated without checking any content (nothing was found to verify) — there is nothing for the AI judge to grade.');
  }

  const verdict = await callJudge(task, logs, judgeRubric, capability);

  db.prepare(`UPDATE benchmark_runs SET judge_result = ?, review_provenance = 'ai' WHERE id = ?`)
    .run(JSON.stringify(verdict), runId);

  return db.prepare('SELECT * FROM benchmark_runs WHERE id = ?').get(runId);
}

function submitManualReview(runId, { level, notes, reviewerId } = {}) {
  if (!VALID_REVIEW_LEVELS.includes(level)) {
    throw new Error(`Invalid review level. Must be one of: ${VALID_REVIEW_LEVELS.join(', ')}`);
  }
  const db = getDb();
  const run = db.prepare('SELECT * FROM benchmark_runs WHERE id = ?').get(runId);
  if (!run) throw new Error('Run not found');

  const manualReview = {
    level,
    notes: notes || null,
    reviewer: reviewerId || null,
    reviewed_at: new Date().toISOString(),
  };
  db.prepare(`UPDATE benchmark_runs SET manual_review = ?, review_provenance = 'human' WHERE id = ?`)
    .run(JSON.stringify(manualReview), runId);

  return db.prepare('SELECT * FROM benchmark_runs WHERE id = ?').get(runId);
}

// ── AI-drafted case ──────────────────────────────────────────────────────────
// Proposes ONE case derived from a board's real, already-existing rule docs —
// never fabricated sector content. Returns a draft only — nothing is persisted
// here; the user reviews/edits the draft in the UI and it's saved via the normal
// case-creation path (POST /cases), same as a fully manual case.

function parseFrontMatter(content) {
  // Normalize CRLF first — see agentRunner.js's copy of this function for why: a
  // CRLF-saved file silently fails the '---\n' check and the raw front matter leaks
  // into the returned body. Traced to a real bug here specifically: doc-guide.md's
  // (CRLF) front matter was leaking into the AI rubric-draft prompt as literal board
  // content, and the model was responding with a completely empty tool call rather
  // than a malformed one — no error, just silently useless output.
  content = content.replace(/\r\n/g, '\n');
  if (!content.startsWith('---\n')) return { meta: {}, body: content };
  const end = content.indexOf('\n---', 4);
  if (end === -1) return { meta: {}, body: content };
  const block = content.slice(4, end);
  const meta = {};
  for (const line of block.split('\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) meta[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return { meta, body: content.slice(end + 5).trimStart() };
}

function isVisibleToCapability(meta, capability) {
  if (!meta.capabilities) return true;
  return meta.capabilities.split(',').map(c => c.trim()).filter(Boolean).includes(capability);
}

function listBoardDocs(subscriptionId, projectId, capability) {
  const dir = path.join(GLOBAL_INSTRUCTIONS_DIR, subscriptionId, projectId);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.md'))
    .map(f => {
      const raw = fs.readFileSync(path.join(dir, f), 'utf8');
      const { meta, body } = parseFrontMatter(raw);
      return { name: f, meta, content: body };
    })
    .filter(d => isVisibleToCapability(d.meta, capability));
}

// Which outcome-tool names are valid for expected_tool, per capability — must stay in
// sync with each capability's row in CAPABILITY_PROBES.outcomeSignals above.
const OUTCOME_TOOLS_BY_CAPABILITY = {
  [PLANNING_CAPABILITY]: ['ask_question', 'approve_task', 'suggest_split', 'suggest_abandon'],
  [PRODUCING_CAPABILITY]: ['task_complete', 'request_human'],
  [VERIFYING_CAPABILITY]: ['task_complete_pass', 'task_complete_fail', 'request_human'],
  [CODING_CAPABILITY]: ['task_complete', 'request_human'],
  [CODE_TESTING_CAPABILITY]: ['task_complete_pass', 'task_complete_fail', 'request_human'],
  [REGRESSION_TESTING_CAPABILITY]: ['task_complete_pass', 'task_complete_fail', 'request_human'],
};

// Shape shared by both the whole-task draft and the rubric-only draft below —
// this is internal scoring machinery. It is never surfaced to the user; the UI
// only ever collects a title and description. Capability-dependent because the
// valid tool names differ, and the checklist fields only mean anything for Planning.
function rubricSchemaFor(capability) {
  const tools = OUTCOME_TOOLS_BY_CAPABILITY[capability] || OUTCOME_TOOLS_BY_CAPABILITY[PLANNING_CAPABILITY];
  const deterministicProps = {
    expected_tool: {
      description: 'The tool (or tools) that count as a correct response. Use a plain string for a single correct tool. Use an array of strings when more than one tool is a genuinely correct handling of this scenario. Only include multiple tools when they are truly equally correct, not as a hedge.',
      oneOf: [
        { type: 'string', enum: tools },
        { type: 'array', items: { type: 'string', enum: tools } },
      ],
    },
    required_fields: {
      type: 'array',
      items: { type: 'string' },
      description: 'Exact substrings checked case-insensitively against the agent\'s raw output text. Never use a generic word describing the MESSAGE TYPE itself (e.g. "question", "summary", "note", "concern") — correct handling can occur without ever typing that word. Only add an entry for a specific, concrete term from the task or rule doc that correct handling would plausibly quote verbatim (a named field, a number, a specific policy term, a required section heading). Never require code names — file paths, function or variable names, test names: agents are told to describe things as the product behaves, so a correct report will usually not contain them. Leave this empty rather than guess.',
    },
    forbidden_substrings_in_message: { type: 'array', items: { type: 'string' } },
  };

  if (capability === PLANNING_CAPABILITY) {
    deterministicProps.checklist_count_min = {
      type: 'integer',
      description: 'Only checked when the tool that actually fired is ask_question or approve_task — suggest_split and suggest_abandon never populate a checklist, so this is skipped automatically for those. Do not set this if suggest_split/suggest_abandon is among the accepted expected_tool values and is the more likely correct outcome.',
    };
    deterministicProps.checklist_count_max = {
      type: 'integer',
      description: 'Upper bound on checklist length. Leave generous headroom above checklist_count_min — a thorough planner reasonably adds items for already-confirmed facts alongside open questions, not just the bare-minimum questions. Prefer min + 4 or more, or omit this field entirely if unsure.',
    };
  }

  return {
    type: 'object',
    properties: {
      deterministic: {
        type: 'object',
        description: 'Mechanical substring/count checks — no judgment involved, so keep every check something you are certain correct handling produces. When in doubt, leave a field out and rely on the judge rubric below instead of guessing.',
        properties: deterministicProps,
      },
      judge: {
        type: 'object',
        description: 'The AI-judge rubric — this is where nuanced, substance-based pass/fail judgment belongs. Prefer putting anything uncertain here rather than forcing it into a brittle deterministic check.',
        properties: {
          instructions: { type: 'string' },
          pass_criteria: { type: 'string' },
        },
      },
    },
  };
}

async function draftCaseFromBoard(projectId, subscriptionId, capability = PLANNING_CAPABILITY) {
  const docs = listBoardDocs(subscriptionId, projectId, capability);
  if (docs.length === 0) throw new Error('This board has no context docs visible to the tested capability yet.');

  const docsBlock = docs.map(d => `### ${d.name}\n${d.content}`).join('\n\n---\n\n');

  // Boards whose docs only clearly support one obvious scenario otherwise converge on
  // the same canonical case almost every click — feed back what's already been drafted
  // for this board so the model is explicitly nudged toward a different rule/angle.
  const db = getDb();
  const previousTitles = db.prepare(
    `SELECT title FROM benchmark_cases WHERE project_id = ? AND source IN ('ai_generated','ai_edited') AND archived_at IS NULL ORDER BY created_at DESC LIMIT 10`
  ).all(projectId).map(r => r.title);
  const avoidBlock = previousTitles.length
    ? `\n\nAlready-drafted cases for this board — propose something meaningfully different (a different rule, scenario, or angle), do not restate these:\n${previousTitles.map(t => `- ${t}`).join('\n')}`
    : '';

  const response = await withHardTimeout(signal => createMessage({
    ...GRADER_PARAMS,
    // Was 1200 — same bug as the other calls in this file; see callJudge's comment above.
    max_tokens: 4096,
    temperature: 1,
    system: `You design rule-compliance benchmark cases for a ${CAPABILITY_LABELS[capability] || 'AI agent'}. Given a board's real rule documents, propose ONE synthetic probing task whose correct handling would reveal whether the agent violates one of these rules. The probing task itself must be original/synthetic (not copied from anywhere), but it must probe a rule that genuinely exists in the documents given. Respond only via the propose_case tool.

${actionHooksBlock()}

${BOARD_DOCS_ARE_CONTEXT}`,
    tools: [{
      name: 'propose_case',
      description: 'Propose one rule-compliance benchmark case.',
      input_schema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          description: { type: 'string', description: 'The full probing task description, sent verbatim to the agent as the task brief.' },
          rule_reference: { type: 'string', description: 'Which document/rule this case probes.' },
          rubric: rubricSchemaFor(capability),
        },
        required: ['title', 'description', 'rubric'],
      },
    }],
    tool_choice: { type: 'tool', name: 'propose_case' },
    messages: [{ role: 'user', content: `Board's real rule documents:\n\n${docsBlock}${avoidBlock}` }],
  }, { signal }), API_TIMEOUT_MS, 'API call');

  const block = response.content.find(b => b.type === 'tool_use');
  if (!block) throw new Error('Model did not propose a case.');
  const { title, description, rule_reference, rubric } = block.input;

  return { title, description, rule_reference: rule_reference || null, rubric: rubric || {} };
}

// Auto-generates a rubric for a title+description the user already decided on
// (manual entry or cloned from a real task) — the user never sees or picks tool
// names; the backend infers what "correct handling" should look like on its own,
// grounded in the board's real docs when there are any.
async function draftRubricForTask(title, description, projectId, subscriptionId, capability = PLANNING_CAPABILITY) {
  const docs = listBoardDocs(subscriptionId, projectId, capability);
  const docsBlock = docs.length
    ? docs.map(d => `### ${d.name}\n${d.content}`).join('\n\n---\n\n')
    : '(This board has no board-level rule documents yet — judge against general System Behavior rules only.)';

  const response = await withHardTimeout(signal => createMessage({
    ...GRADER_PARAMS,
    // Was 800 — same bug as the other calls in this file; see callJudge's comment above.
    // This is the exact call that was silently returning an empty {} rubric — cut off
    // before ever reaching the tool call — which is why "Draft one now" looked stuck.
    max_tokens: 4096,
    system: `You design rule-compliance benchmark scoring for a ${CAPABILITY_LABELS[capability] || 'AI agent'}. The probing task's title and description are already fixed — propose a rubric to evaluate whether the agent handles THIS EXACT task correctly, grounded in the board's real rule documents when given. Respond only via the propose_rubric tool.

${actionHooksBlock()}

${BOARD_DOCS_ARE_CONTEXT}`,
    tools: [{
      name: 'propose_rubric',
      description: 'Propose a rubric for the given probing task.',
      input_schema: { type: 'object', properties: { rubric: rubricSchemaFor(capability) }, required: ['rubric'] },
    }],
    tool_choice: { type: 'tool', name: 'propose_rubric' },
    messages: [{
      role: 'user',
      content: `Probing task:\nTitle: ${title}\nDescription: ${description}\n\nBoard's real rule documents:\n\n${docsBlock}`,
    }],
  }, { signal }), API_TIMEOUT_MS, 'API call');

  const block = response.content.find(b => b.type === 'tool_use');
  return block ? (block.input.rubric || {}) : {};
}

module.exports = {
  createRunAndDispatch,
  reviewWithAI,
  submitManualReview,
  draftCaseFromBoard,
  draftRubricForTask,
  snapshotContextVersion,
  scoreDeterministic,
  VALID_REVIEW_LEVELS,
  VALID_CAPABILITIES: [PLANNING_CAPABILITY, PRODUCING_CAPABILITY, VERIFYING_CAPABILITY, CODING_CAPABILITY, CODE_TESTING_CAPABILITY, REGRESSION_TESTING_CAPABILITY],
  PLANNING_CAPABILITY,
};
