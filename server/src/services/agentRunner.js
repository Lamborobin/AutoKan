const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { execSync } = require('child_process');
const { getDb } = require('../db');
const { PROJECT_ROOT } = require('../utils/instructions');
const { notifyHumanActionMembers, shouldPerform, runModeOf, BENCHMARK, EXTERNAL, GIT_PUSH, GIT_PUSH_SHARED } = require('./effects');
const { writeFileSafe } = require('../utils/writeGuard');
const { writeDocument, finishedDocument, missingFacts } = require('../utils/documentWriter');
const { testOutcome } = require('../utils/testResults');
const { runCommand } = require('./projectCommands');
const { API_TIMEOUT_MS, usageStore, newUsageMeter, createMessage, withHardTimeout, stopReason, actionsNamedIn } = require('./aiClient');
const { detectRepo, worktreePathFor, taskBranch, currentBranch, readBranches, createWorktree, keepOnTaskBranch, uncommittedFiles, isOnRemote, renameBranch, pushTargets, removeWorktree, checkoutForTesting, removeTestCheckout, saveNewTests } = require('./gitWorkspace');
const { findRunner, getAgentCapability } = require('./runnerRegistry');
const { isRunning, broadcastTask, stopRun, trackRun, endRun, setStep } = require('./runs');
const { metadataOf, patchMetadata, sendToHumanAction, sendToVerifying, sendBack, approveWork, feedbackText } = require('./taskFlow');
const { ACTION_TOOL, DOCUMENT_MAX_CHARS, runAction, loadRunnerPrompt, modelParams, cachedSystem, clipToolResult, buildSystemPrompt, taskHistory, readFileFromDir, listFilesInDir, canReadForBoard, requireLinkedClientPath } = require('./runnerContext');
const { COMMAND_SHELL, BASH_FORBIDDEN, checkWork, hasCode, prepareTestContext, runProjectTests } = require('./projectCheck');
const { CODE_VERIFYING_TOOLS, runVerifyCode } = require('./codeVerifier');
const { APP_TESTING_TOOLS, runTestInApp } = require('./appTester');
const { startNextVersion, finishCoding } = require('./codeDelivery');
const { saveVersion } = require('./earlierVersion');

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

const CHECKLIST_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    item: {
      type: 'string',
      description: 'One decision the client can make, as a question in plain language.'
    },
    resolved: { type: 'boolean', description: 'True when the decision is made.' }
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
          description: 'The plan, for both the client and the person doing the work: **What to deliver** in one plain sentence, then **Key decisions** as a short bullet list. The requirements go in acceptance_criteria, not here.'
        },
        acceptance_criteria: {
          type: 'string',
          description: 'The requirements, as a bullet list where each item can be checked on its own. They are what the finished work is checked against. If the task already has its own, they are kept.'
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
          description: `Only if the conversation confirmed something about the client that will still be true and useful in a completely different task: audience, tone, lasting preferences, business rules, contact details. The human reviews it before it is saved.

Leave out what is about this task only, and what the product has or lacks today, because that changes. One plain fact per line, starting with "• ", written for someone new who has never spoken to the client. Leave the field out if there is nothing.`
        }
      },
      required: ['comment', 'acceptance_criteria', 'checklist']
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
          description: 'One short line recorded on the task if it is abandoned: why it is outside this board.'
        }
      },
      required: ['message', 'reason']
    }
  },
  ACTION_TOOL,
];

const MAX_CHECKLIST_ITEMS = 20;

const SAID_BY = {
  pm_question: 'I asked',
  human_answer: 'Human answered',
  pm_reviewed: 'I sent this plan for sign-off',
  human_rejected: 'Human did not approve the plan',
};

function checklistFrom(items) {
  if (!Array.isArray(items)) return null;
  return items.filter(i => i && typeof i.item === 'string' && i.item.trim()).slice(0, MAX_CHECKLIST_ITEMS);
}

async function runClarifyAndApprove(task, agent, runner) {
  const db = getDb();
  const taskId = task.id;

  // Trigger guard from runner config (e.g. don't re-run if already approved)
  if (task.pm_approval_status === 'approved') return;
  // Don't re-run while waiting for human to answer
  if (task.pm_pending_question) return;

  const conversationLogs = db.prepare(`
    SELECT action, message, created_at FROM task_logs
    WHERE task_id = ? AND action IN ('pm_question', 'human_answer', 'pm_reviewed', 'human_rejected')
    ORDER BY created_at ASC, rowid ASC
  `).all(taskId);

  const project = task.project_id ? db.prepare('SELECT subscription_id FROM projects WHERE id = ?').get(task.project_id) : null;
  const subscriptionId = project?.subscription_id || null;
  const systemPrompt = buildSystemPrompt(agent, runner, subscriptionId, task.project_id);

  // Build a clear picture of the task + conversation so far
  const conversationText = conversationLogs.length === 0
    ? '(No conversation yet — this is your first look at the task.)'
    : conversationLogs.map(l =>
        `${SAID_BY[l.action]}: ${l.message.replace(/^(Approved — |Human rejection: )/, '')}`
      ).join('\n\n');

  const currentChecklist = task.pm_checklist ? JSON.parse(task.pm_checklist) : null;
  const allItemsResolved = currentChecklist && currentChecklist.length > 0 && currentChecklist.every(i => i.resolved);
  const isFinalReview = allItemsResolved && conversationLogs.at(-1)?.action !== 'human_rejected';

  const checklistBlock = currentChecklist && currentChecklist.length > 0
    ? [
        `## Current Checklist State`,
        currentChecklist.map((i, idx) => {
          const who = i.manuallyResolved ? ' (manually checked by human)' : '';
          return `- [${i.resolved ? 'x' : ' '}] ${i.item}${who}`;
        }).join('\n'),
      ].join('\n')
    : '';

  const turnPromptName = isFinalReview
    ? 'clarify-final-review'
    : conversationLogs.length === 0
      ? 'clarify-first-contact'
      : 'clarify-followup';
  const yourTurnBlock = loadRunnerPrompt(turnPromptName);
  const rejectedCriteria = metadataOf(task).rejected_criteria;

  const userMessage = [
    `## Task to Review`,
    `ID: ${task.id}`,
    `Title: ${task.title}`,
    `Description: ${task.description || '(no description provided)'}`,
    `Acceptance Criteria: ${task.acceptance_criteria || '(none)'}`,
    `Priority: ${task.priority} | Complexity: ${task.complexity}`,
    taskHistory(db, task.id, { withRejections: false }),
    ``,
    `## Planning Conversation So Far`,
    conversationText,
    rejectedCriteria ? `\nThe requirements in the plan that was not approved:\n${rejectedCriteria}` : '',
    ``,
    checklistBlock,
    yourTurnBlock,
  ].filter(Boolean).join('\n');

  // Outcome tools each have one field that carries their actual substance — the
  // model occasionally calls one of these with that field present-but-empty (schema
  // technically satisfied, content missing). Nothing downstream distinguishes that
  // from a genuine answer, so an empty ask_question was silently accepted as if the
  // planner had really asked something. Give the model one chance to correct itself
  // before the run stops and a person gets the task.
  const OUTCOME_TOOLS = ['ask_question', 'approve_task', 'suggest_split', 'suggest_abandon'];
  const REQUIRED_FIELD_BY_TOOL = { ask_question: 'question', approve_task: 'comment', suggest_split: 'message', suggest_abandon: 'message' };
  const textOf = (resp) => resp.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
  const outcomeBlockOf = (resp) => {
    const outcomes = resp.content.filter(b => b.type === 'tool_use' && OUTCOME_TOOLS.includes(b.name));
    return outcomes.find(b => b.name === 'ask_question') || outcomes[0];
  };
  const isSubstantive = (resp) => {
    if (resp.stop_reason === 'max_tokens') return false;
    const block = outcomeBlockOf(resp);
    if (!block) return !!textOf(resp);
    const field = REQUIRED_FIELD_BY_TOOL[block.name];
    return !!(block.input?.[field] && String(block.input[field]).trim());
  };
  const actionsIn = (resp) => resp.content.filter(b => b.type === 'tool_use' && b.name === 'invoke_action');
  const whatWasMissing = (resp) => {
    if (resp.stop_reason === 'max_tokens') return 'Your last response was cut off because it was too long. Respond again, shorter.';
    const block = outcomeBlockOf(resp);
    if (!block) return `Your last response had no outcome. Call one of these now: ${OUTCOME_TOOLS.join(', ')}.`;
    return `Your last response called ${block.name} but left its "${REQUIRED_FIELD_BY_TOOL[block.name]}" field empty. Respond again with real, substantive content — do not call the tool with an empty or missing value.`;
  };

  const toolResultsFor = (reply, success) => reply.content
    .filter(b => b.type === 'tool_use')
    .map(b => ({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify({ success: success || b.name === 'invoke_action' }) }));

  let response;
  const actions = [];
  const messages = [{ role: 'user', content: userMessage }];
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
      messages,
    }, { signal }), API_TIMEOUT_MS, 'API call');
    if (response.stop_reason !== 'max_tokens') actions.push(...actionsIn(response));
    if (isSubstantive(response)) break;
    if (attempt < 2) {
      messages.push(
        { role: 'assistant', content: response.content.length ? response.content : [{ type: 'text', text: '(empty)' }] },
        { role: 'user', content: [
          ...toolResultsFor(response, false),
          { type: 'text', text: whatWasMissing(response) },
        ] },
      );
    }
    console.warn(`[AgentRunner][${runner.id}][${taskId}] attempt ${attempt} gave no usable answer${attempt < 2 ? ' — retrying' : ' — giving up'}`);
  }

  if (!isSubstantive(response)) throw new Error('the AI gave no usable answer after two attempts.');

  const chosen = outcomeBlockOf(response);
  if (!chosen) {
    const text = textOf(response);
    db.prepare(`UPDATE tasks SET pm_approval_status = 'questioning', pm_pending_question = ? WHERE id = ?`)
      .run(text, taskId);
    db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
      .run(uuidv4(), taskId, agent.id, 'pm_question', text);
    broadcastTask(db, taskId);
  }
  for (const block of [chosen, ...actions].filter(Boolean)) {
    if (block.name === 'ask_question') {
      const { question, checklist } = block.input;
      const cappedChecklist = checklistFrom(checklist) || currentChecklist || [];
      db.prepare(`UPDATE tasks SET pm_approval_status = 'questioning', pm_pending_question = ?, pm_checklist = ? WHERE id = ?`)
        .run(question, JSON.stringify(cappedChecklist), taskId);
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
        .run(uuidv4(), taskId, agent.id, 'pm_question', question);
      console.log(`[AgentRunner][${runner.id}][${taskId}] asked clarifying question`);
      broadcastTask(db, taskId);

    } else if (block.name === 'approve_task') {
      const { comment, checklist, acceptance_criteria = '', priority, complexity, client_context_draft } = block.input;
      const resolvedChecklist = (checklistFrom(checklist) || currentChecklist || []).map(i => ({ ...i, resolved: true }));
      db.prepare(`
        UPDATE tasks SET pm_approval_status = 'approved', pm_review_comment = ?, pm_review_date = CURRENT_TIMESTAMP, pm_checklist = ?,
          pm_client_context_draft = ?, human_approval_status = NULL
        WHERE id = ?
      `).run(comment, JSON.stringify(resolvedChecklist), client_context_draft || null, taskId);
      patchMetadata(db, taskId, { rejected_criteria: undefined });
      // Populate acceptance_criteria if the human hasn't already set one
      if (acceptance_criteria && !task.acceptance_criteria) {
        db.prepare(`UPDATE tasks SET acceptance_criteria = ? WHERE id = ?`).run(acceptance_criteria, taskId);
        patchMetadata(db, taskId, { planner_criteria: acceptance_criteria });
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
        patchMetadata(db, taskId, { split_proposal: { message, parts: cleanParts } });
        db.prepare(`UPDATE tasks SET pm_approval_status = 'questioning', pm_pending_question = ? WHERE id = ?`)
          .run(message, taskId);
      }
      db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
        .run(uuidv4(), taskId, agent.id, 'pm_question', message);
      console.log(`[AgentRunner][${runner.id}][${taskId}] suggested split into ${cleanParts.length} parts`);
      broadcastTask(db, taskId);

    } else if (block.name === 'suggest_abandon') {
      const { message, reason = '' } = block.input;
      patchMetadata(db, taskId, { abandon_proposal: { message, reason: String(reason || '').trim() } });
      db.prepare(`UPDATE tasks SET pm_approval_status = 'questioning', pm_pending_question = ? WHERE id = ?`)
        .run(message, taskId);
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
  const expectedActions = actionsNamedIn(`${systemPrompt}\n${userMessage}`);
  if (chosen && !actions.length && expectedActions.length) {
    try {
      const followUp = await withHardTimeout((signal) => createMessage({
        ...modelParams(agent, runner),
        max_tokens: 4096,
        system: cachedSystem(systemPrompt),
        tools: getToolSet(runner),
        messages: [
          ...messages,
          { role: 'assistant', content: response.content },
          { role: 'user', content: [
            ...toolResultsFor(response, true),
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

}

// ---------------------------------------------------------------------------
// Handler: implement_in_worktree
// Iterative code-editing loop. Creates an isolated git worktree, lets the
// agent edit, commit, and push a feature branch, then opens a PR on complete.
// ---------------------------------------------------------------------------

const CLIENT_DIR = path.join(PROJECT_ROOT, 'client');

const IMPLEMENTATION_TOOLS = [
  {
    name: 'bash',
    description: `Execute a shell command (git, npm, etc.). Working directory is the project root. It runs in ${COMMAND_SHELL}.`,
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
    description: 'Call this when the work is done. The server builds the project and runs the tests for your change first; if something fails you get the error back and continue. Otherwise it creates the PR and moves the task on.',
    input_schema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'A short plain-language summary for a project manager: what changed and why, in terms of the task and the product. No file or function names unless the reader needs them; no code.' },
        build_command: { type: 'string', description: `How this project is built, with anything needed before it such as installing packages. Follow your instructions or the project's README; otherwise use what is standard for this kind of project. It runs in ${COMMAND_SHELL}. Empty if the project has no build step.` },
        test_command: { type: 'string', description: 'Runs only the tests for your change, with anything they need before them. Never end-to-end or system tests. Empty if the project has no tests.' },
        tests: { type: 'array', items: { type: 'string' }, description: 'The tests that cover your change: the file, and the name of the test if the file has others.' },
        target_branch: { type: 'string', description: "The branch your work should go to. Only if your instructions name another than the project's main branch." }
      },
      required: ['summary', 'build_command', 'test_command', 'tests']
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

async function runAgentBash(command, cwd, { canPush = false, canPushShared = false, shared = new Set() } = {}) {
  const targets = pushTargets(command);
  if (!canPush && (!targets || targets.length)) return { success: false, output: 'BLOCKED: Pushing is not enabled for this task.' };
  if (!targets) return { success: false, output: 'BLOCKED: Name the remote and the branch: git push -u origin <branch>.' };
  const blocked = canPushShared ? null : targets.find(name => shared.has(name));
  if (blocked) return { success: false, output: `BLOCKED: Pushing to ${blocked} is not enabled for this task. Push your own branch instead.` };
  return { ...await runBash(command, cwd), targets };
}

const BASH_LIMIT_MS = 60000;

async function runBash(command, cwd) {
  for (const { pattern, reason } of BASH_FORBIDDEN) {
    if (pattern.test(command)) {
      return { success: false, output: `BLOCKED: ${reason}` };
    }
  }
  const { success, output, timedOut } = await runCommand(command, cwd, BASH_LIMIT_MS);
  return { success, output: timedOut ? `The command was stopped because it took more than ${BASH_LIMIT_MS / 1000} seconds.\n${output}`.trim() : output };
}

const MAX_FAILED_BUILDS = 3;

const UNFINISHED = {
  commit: { stuck: 'The work is still not committed', log: 'The work is not committed yet, so the agent keeps working.', error: 'Some of your changes are not committed. Commit what belongs to the task and remove the rest' },
  build: { missing: 'The project could not be built', stuck: 'The project still does not build', log: 'The project does not build yet, so the agent keeps working.', error: 'The project does not build. Fix it' },
  tests: { missing: 'The tests could not be run', stuck: 'The tests for the change still fail', log: 'The tests for the change do not pass yet, so the agent keeps working.', error: 'The tests fail. Fix it' },
};

async function runImplementInWorktree(assignedTask, agent, runner) {
  const db = getDb();
  const taskId = assignedTask.id;
  const task = startNextVersion(db, assignedTask);

  // Work inside the BOARD's own linked folder, not a worktree of AutoKan. The
  // client folders stopped being tracked in AutoKan's history, so an AutoKan
  // worktree no longer contains client/ at all — the Coder was being pointed at a
  // checkout where the code it was told to edit did not exist. Producing and
  // Verifying already resolve client_path this way; this brings the Coder in line.
  const linkCheck = requireLinkedClientPath(task, agent);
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
  if (!repo.isRepo && metadataOf(task).new_project === undefined) {
    const isNew = !hasCode(workDir);
    const wasCoded = db.prepare("SELECT 1 FROM task_logs WHERE task_id = ? AND action = 'pr_created'").get(taskId);
    patchMetadata(db, taskId, { new_project: isNew && !wasCoded });
    if (!isNew && !wasCoded && runModeOf(db, task) !== BENCHMARK) saveVersion(taskId, workDir);
  }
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
    task.metadata && metadataOf(task).verify_feedback ? `${feedbackText(metadataOf(task).verify_feedback)}\nFix this and keep the rest.\n` : '',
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
  let testCommand = '';
  let build = null;
  let leftByBuild = [];
  let turns = 0;

  for (; turns < MAX_ITERATIONS && !completed; turns++) {
    if (Date.now() - startedAt > MAX_DURATION_MS) {
      sendToHumanAction(db, task, agent, `Exceeded ${MAX_DURATION_MS / 1000}s without completing — likely a stuck generation or a task too large for one pass.`);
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
    const asked = response.content.filter(block => block.type === 'tool_use');
    const isAction = block => block.name === 'invoke_action';
    const inOrder = asked.some(block => block.name === 'task_complete') ? [...asked.filter(block => !isAction(block)), ...asked.filter(isAction)] : asked;
    const asksForHelp = asked.some(block => block.name === 'request_human');

    for (const block of inOrder) {
      let result;

      if (block.name === 'task_complete') {
        buildCommand = String(block.input.build_command || '').trim() || buildCommand;
        testCommand = String(block.input.test_command || '').trim() || testCommand;
        const uncommitted = worktreePath ? uncommittedFiles(workDir).filter(file => !leftByBuild.includes(file)) : [];
        if (uncommitted.length) {
          build = { success: false, step: 'commit', output: uncommitted.join('\n') };
        } else {
          const buildStartedAt = Date.now();
          build = await checkWork(buildCommand, testCommand, workDir, runner.max_build_minutes * 60000);
          startedAt += Date.now() - buildStartedAt;
          if (worktreePath) leftByBuild = uncommittedFiles(workDir);
        }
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
        sendToHumanAction(db, task, agent, build.missing
          ? `${UNFINISHED[build.step].missing}: ${build.missing} is not installed on this machine.`
          : `${UNFINISHED[build.step].stuck} after ${failedBuilds} attempts. The agent could not fix it.`);
        const unfinished = captureWork(workDir, repo, startCommit);
        if (unfinished) {
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'work_captured', unfinished);
        }
        completed = true;
        result = { error: 'The work is not finished.' };

      } else if (block.name === 'task_complete' && !build.success) {
        db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
          .run(uuidv4(), taskId, agent.id, 'note', UNFINISHED[build.step].log);
        broadcastTask(db, taskId);
        result = { error: `${UNFINISHED[build.step].error} and finish again, or call request_human if you cannot.`, output: build.output };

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
        const changed = captureWork(workDir, repo, startCommit);
        if (changed) {
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'work_captured', changed);
        }
        const tests = Array.isArray(block.input.tests) ? block.input.tests.filter(name => typeof name === 'string' && name.trim()) : [];
        patchMetadata(db, taskId, { build_command: buildCommand || undefined, tests: testCommand ? { command: testCommand, names: tests } : undefined });
        await finishCoding(db, task, agent, { summary, repo, workDir, branch, target, startCommit, canPush, pushedDirectly });
        completed = true;
        if (worktreePath) removeWorktree(worktreePath, repoPath);
        result = { success: true };

      } else if (block.name === 'request_human') {
        sendToHumanAction(db, task, agent, block.input.reason);
        const wip = captureWork(workDir, repo, startCommit);
        if (wip) {
          db.prepare(`INSERT INTO task_logs (id, task_id, agent_id, action, message) VALUES (?, ?, ?, ?, ?)`)
            .run(uuidv4(), taskId, agent.id, 'work_captured', wip);
        }
        completed = true; // stop the loop; human must resume
        result = { success: true };

      } else if (isAction(block) && build && !build.success && !asksForHelp) {
        result = { error: 'Not performed: the work is not finished. Run the action in the same turn as task_complete.' };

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

  if (!completed && turns >= MAX_ITERATIONS) {
    sendToHumanAction(db, task, agent, `The agent used all its ${MAX_ITERATIONS} turns without finishing. Its work is kept. Start it again to continue, or make the task smaller.`);
    return;
  }

  // Fell out of the loop with no outcome tool called — do not leave this silent.
  if (!completed) escalateStalled(task, agent);
}

// ---------------------------------------------------------------------------
// Handler: test_with_retry
// Iterative test-validation loop. Runs the test suite, writes additional
// tests if coverage is missing, and always hands the result to a human.
// ---------------------------------------------------------------------------

const TESTING_TOOLS = [
  { name: 'bash', description: `Run a shell command in the project. It runs in ${COMMAND_SHELL}.`, input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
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

async function runTestWithRetry(task, agent, runner) {
  // Same move as the Coder: test the BOARD's project, not AutoKan. This handler
  // used to run npm test in AutoKan's own root, which meant it exercised the
  // platform rather than the code the Coder had just written.
  const linkCheck = requireLinkedClientPath(task, agent);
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
    prepareTestContext(workDir, task, { withSource: true, isCopy }),
    ``,
    loadRunnerPrompt('test-with-retry'),
  ].filter(Boolean).join('\n');
  const tools = getToolSet(runner);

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
      sendToHumanAction(db, task, agent, reason);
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
        const summary = `${noResult ? `${outcome.text} ` : ''}${block.input.summary || ''}`.trim();
        const passed = block.input.passed && !!runs.at(-1)?.success;
        if (noResult) {
          sendToHumanAction(db, task, agent, summary);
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
        sendToHumanAction(db, task, agent, `${resultSoFar()}${block.input.reason}`);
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
  if (!completed) escalateStalled(task, agent, { resultPrefix: resultSoFar() });
}

// Every tool-loop handler can fall out of its loop without the agent ever calling
// an outcome tool — iterations exhausted, or an API error breaking out early. Both
// used to just return: the task sat where it was with nothing recorded, and a
// benchmark run waited out its whole poll timeout before reporting 'timeout' on a
// run that had actually stopped minutes earlier. Escalating uses the same action
// name the settled-action watchers already look for, so the run resolves promptly
// and a human sees why. Worded to cover both causes, since the specific one is
// already in the task log (an API error leaves its own note).
function escalateStalled(task, agent, { resultPrefix = '', allTurns = 0 } = {}) {
  sendToHumanAction(getDb(), task, agent, allTurns
    ? `The agent used all its ${allTurns} turns without finishing. Start it again, or make the task smaller.`
    : `${resultPrefix}The agent stopped without completing the task or asking for help. Check the task log, then start it again or decide what to do next.`);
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
    description: 'Write the produced document. Always a new file in the linked folder: .md, .txt, .csv or .html.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the repo root' },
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
    description: 'Call this once the document has been written. It is then checked by someone else.',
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

  const linkCheck = requireLinkedClientPath(task, agent);
  if (!linkCheck.ok) return;
  const { subscriptionId, clientPath } = linkCheck;

  const systemPrompt = buildSystemPrompt(agent, runner, subscriptionId, task.project_id);

  const feedback = metadataOf(task).verify_feedback;
  const rejected = feedback?.path && canReadForBoard(feedback.path, clientPath) ? readFileFromDir(feedback.path, PROJECT_ROOT) : '';
  const written = new Set();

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
      feedbackText(feedback),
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

  let turns = 0;
  for (; turns < MAX_ITERATIONS && !completed; turns++) {
    if (Date.now() - startedAt > MAX_DURATION_MS) {
      sendToHumanAction(db, task, agent, `Exceeded ${MAX_DURATION_MS / 1000}s without completing — likely a stuck generation or a task too large for one pass.`);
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

    if (response.stop_reason === 'max_tokens') {
      sendToHumanAction(db, task, agent, 'The document is too long to finish in one run. Split the task into parts, or ask for a shorter document.');
      return;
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

      if (block.name === 'list_files') {
        const files = canReadForBoard(block.input.path, clientPath, subscriptionId, task.project_id) && listFilesInDir(block.input.path, PROJECT_ROOT);
        result = files ? { success: true, files } : { error: `Folder not found. You can only read inside ${clientPath}/.` };

      } else if (block.name === 'read_file') {
        const content = canReadForBoard(block.input.path, clientPath, subscriptionId, task.project_id) && readFileFromDir(block.input.path, PROJECT_ROOT);
        result = content ? { success: true, content } : { error: `File not found. You can only read inside ${clientPath}/.` };

      } else if (block.name === 'write_file') {
        result = writeDocument(block.input.path, block.input.content, { clientPath, written, capability: runner.capability });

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
        const docPath = finishedDocument(block.input.path, written);
        if (!docPath) {
          sendToHumanAction(db, task, agent, 'The agent said the document was finished, but there is no document. Start the task again.');
        } else {
          patchMetadata(db, taskId, { produced_document_path: docPath, verify_feedback: undefined });
          db.prepare('UPDATE tasks SET progress = 100 WHERE id = ?').run(taskId);
          sendToVerifying(db, task, agent, 'documents', { action: 'document_produced', message: block.input.summary, reviewReason: 'The document is ready for you to review. Move the task to Verifying when it is right.' });
        }
        completed = true;
        result = { success: true };

      } else if (block.name === 'request_human') {
        sendToHumanAction(db, task, agent, block.input.reason);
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
  if (!completed) escalateStalled(task, agent, { allTurns: turns >= MAX_ITERATIONS && MAX_ITERATIONS });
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
    description: 'Call this when verification is done. If passed=false the document goes back to the one who wrote it, with your summary and the checks that failed.',
    input_schema: {
      type: 'object',
      properties: {
        matched_path: { type: 'string', description: 'The exact path (relative to repo root) of the document you verified' },
        passed: { type: 'boolean', description: 'True if the document meets the standard and acceptance criteria, false otherwise' },
        summary: { type: 'string', description: 'One short overall verdict statement, not a list' },
        checks: {
          type: 'array',
          description: 'Every criterion you actually checked against the standard and acceptance criteria, one per item, as a plain pass/fail statement.',
          items: {
            type: 'object',
            properties: {
              item: { type: 'string', description: 'The specific criterion checked, phrased as a plain statement.' },
              passed: { type: 'boolean' },
            },
            required: ['item', 'passed'],
          },
        },
        missing_facts: {
          type: 'array',
          items: { type: 'string' },
          description: 'Every fact the document itself marks as missing, in plain words. Empty if there are none.',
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

function documentProblem(file, text) {
  const name = path.basename(file || '') || 'the agent checked';
  if (!text.trim()) return `The document ${name} is missing or empty, so it could not be checked.`;
  if (text.length > DOCUMENT_MAX_CHARS) return `The document ${name} is too long to check in one run. Split it into parts, or check it yourself.`;
  return null;
}

async function runVerifyDocument(task, agent, runner) {
  const db = getDb();
  const taskId = task.id;

  const linkCheck = requireLinkedClientPath(task, agent);
  if (!linkCheck.ok) return;
  const { subscriptionId, clientPath } = linkCheck;

  const producedPath = JSON.parse(task.metadata || '{}').produced_document_path;
  const readDocument = file => (canReadForBoard(file, clientPath) ? readFileFromDir(file, PROJECT_ROOT) : '');
  const produced = producedPath ? readDocument(producedPath) : '';
  const systemPrompt = buildSystemPrompt(agent, runner, subscriptionId, task.project_id);

  const attempts = metadataOf(task).attempts?.[agent.id] || 0;
  patchMetadata(db, taskId, { verify_checks: [], verified_at: undefined });
  const savedProblem = producedPath && documentProblem(producedPath, produced);
  if (savedProblem) {
    sendToHumanAction(db, task, agent, savedProblem);
    return;
  }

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
    attempts > 0 ? `\nThis is a new version. The last one was not approved (${attempts} so far).` : '',
    ``,
    produced ? `## Document: ${producedPath}\n${clipToolResult(produced, DOCUMENT_MAX_CHARS)}\n` : '',
    loadRunnerPrompt('verify-document', { findDocument }),
  ].filter(Boolean).join('\n');

  const messages = [{ role: 'user', content: initialPrompt }];

  let completed = false;
  let askedAgain = false;
  const MAX_ITERATIONS = runner.max_iterations || 30;
  // Same wall-clock cap as produce_document — see its comment for why this needs to
  // stay in sync with benchmarkRunner.js's polling timeout.
  const startedAt = Date.now();
  const MAX_DURATION_MS = 3 * 60 * 1000;

  let turns = 0;
  for (; turns < MAX_ITERATIONS && !completed; turns++) {
    if (Date.now() - startedAt > MAX_DURATION_MS) {
      sendToHumanAction(db, task, agent, `Exceeded ${MAX_DURATION_MS / 1000}s without completing — likely a stuck generation or a task too large for one pass.`);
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
        const { summary, checks } = block.input;
        const matched_path = produced ? producedPath : block.input.matched_path;
        const cleanChecks = (Array.isArray(checks) ? checks : [])
          .filter(c => c && typeof c.item === 'string' && c.item.trim())
          .map(c => ({ item: c.item.trim(), passed: !!c.passed }));
        const failed = cleanChecks.filter(c => !c.passed).map(c => c.item);
        const text = readDocument(matched_path);
        const incomplete = !cleanChecks.length ? 'List every criterion you checked in checks.'
          : block.input.passed && !text.trim() ? `There is no document at ${matched_path}. Give the exact path of the document you checked.` : null;
        if (incomplete && !askedAgain) {
          askedAgain = true;
          toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify({ error: incomplete }) });
          continue;
        }
        const problem = !cleanChecks.length ? 'The agent did not say what it checked. Start it again, or check the document yourself.'
          : block.input.passed && documentProblem(matched_path, text);
        if (!problem) patchMetadata(db, taskId, { verified_document_path: matched_path, verify_checks: cleanChecks, verified_at: new Date().toISOString() });
        if (problem) {
          sendToHumanAction(db, task, agent, problem);
        } else if (!block.input.passed) {
          sendBack(db, task, agent, { countAs: agent.id, action: 'verification_failed', feedback: { path: matched_path, summary, failed } });
        } else if (failed.length) {
          sendToHumanAction(db, task, agent, `The document was approved even though some checks failed: ${failed.join('; ')}. Decide whether it is right.`);
        } else {
          const reported = Array.isArray(block.input.missing_facts) ? block.input.missing_facts.filter(fact => typeof fact === 'string' && fact.trim()) : [];
          const missing = reported.length ? reported : missingFacts(text);
          if (missing.length) sendToHumanAction(db, task, agent, `The document is right, but these facts are missing: ${missing.join('; ')}.`, { action: 'verification_passed' });
          else approveWork(db, task, agent, 'documents', { action: 'verification_passed', message: summary });
        }
        broadcastTask(db, taskId);
        completed = true;
        result = { success: true };

      } else if (block.name === 'request_human') {
        sendToHumanAction(db, task, agent, block.input.reason);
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
  if (!completed) escalateStalled(task, agent, { allTurns: turns >= MAX_ITERATIONS && MAX_ITERATIONS });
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
  code_verifying_tools: CODE_VERIFYING_TOOLS,
  app_testing_tools: APP_TESTING_TOOLS,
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
  verify_code: runVerifyCode,
  test_in_app: runTestInApp,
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
  sendToHumanAction(db, task, agent, reason);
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
  meter.task_id = taskId;
  db.prepare('UPDATE tasks SET progress = 0 WHERE id = ?').run(taskId);
  setStep(taskId, 'Reading the task');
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
