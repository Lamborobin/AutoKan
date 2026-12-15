const fs = require('fs');
const path = require('path');
const { getDb } = require('../db');
const { PROJECT_ROOT } = require('../utils/instructions');
const { STATUSES, cleanCriteria, codeVerdict } = require('../utils/codeVerdict');
const { describeRun } = require('../utils/testResults');
const { API_TIMEOUT_MS, createMessage, withHardTimeout } = require('./aiClient');
const { findMergedVersion, checkoutVersion, removeTestCheckout, changesBetween } = require('./gitWorkspace');
const { broadcastTask } = require('./runs');
const { metadataOf, patchMetadata, addLog, sendToHumanAction, sendBack, approveWork } = require('./taskFlow');
const { ACTION_TOOL, runAction, loadRunnerPrompt, modelParams, cachedSystem, clipToolResult, buildSystemPrompt, taskHistory, readFileFromDir, requireLinkedClientPath } = require('./runnerContext');
const { COMMAND_SHELL, prepareTestContext, runProjectTests } = require('./projectCheck');

const MAX_DURATION_MS = 5 * 60 * 1000;
const CHANGES_MAX_CHARS = 20000;

const commandFields = {
  setup: { type: 'string', description: 'A command to run first if it is needed, such as installing packages.' },
  folder: { type: 'string', description: 'Folder to run in, relative to the project root. Leave out for the root.' },
};

const CODE_VERIFYING_TOOLS = [
  { name: 'read_file', description: 'Read a file.', input_schema: { type: 'object', properties: { path: { type: 'string', description: 'Relative to the project root' } }, required: ['path'] } },
  {
    name: 'run_build',
    description: `Build the project. The server runs the command in ${COMMAND_SHELL}. Leave this out only if the project has no build step.`,
    input_schema: { type: 'object', properties: { command: { type: 'string', description: 'The build command.' }, ...commandFields }, required: ['command'] },
  },
  {
    name: 'run_tests',
    description: `Run the project's tests. The server runs the command in ${COMMAND_SHELL} and stops it when the time is up. Call it once per kind of test if the project separates them.`,
    input_schema: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'What these tests are, in plain words, such as "Unit tests" or "All tests".' },
        command: { type: 'string', description: 'The test command. It must end by itself, so no watch mode.' },
        ...commandFields,
        max_minutes: { type: 'number', description: 'Only if your instructions set a shorter time limit.' },
      },
      required: ['label', 'command'],
    },
  },
  {
    name: 'task_complete',
    description: 'Finish with what you found. The server decides the result from the build, the tests and your criteria.',
    input_schema: {
      type: 'object',
      properties: {
        criteria: {
          type: 'array',
          description: 'Every requirement of the task, one per item: the acceptance criteria, and the rules in the board context that the change touches.',
          items: {
            type: 'object',
            properties: {
              criterion: { type: 'string', description: 'The requirement, as a plain statement.' },
              status: { type: 'string', enum: STATUSES, description: 'met: the code does it and a test proves it. not_met: the code does not do it. not_proven: the code does it, but a test is missing or proves nothing. needs_running_app: it can only be checked by using the app.' },
              note: { type: 'string', description: 'What is wrong or missing, as the product behaves. Leave out when the requirement is met.' },
            },
            required: ['criterion', 'status'],
          },
        },
        has_tests: { type: 'boolean', description: 'False only if the project has no tests at all.' },
        summary: { type: 'string', description: 'At most three plain sentences. If something failed, explain why.' },
        requirement_problem: { type: 'string', description: 'Only if a requirement itself seems wrong, such as when it contradicts another rule: what does not agree.' },
        tests_total: { type: 'number', description: 'How many tests ran, read from the output of all runs. 0 if the output shows that no tests ran. Leave out if it does not say.' },
        tests_passed: { type: 'number', description: 'How many of them passed.' },
        not_run: { type: 'string', description: 'Only the names of tests that exist but were not run, such as end-to-end tests.' },
      },
      required: ['criteria', 'has_tests', 'summary'],
    },
  },
  { name: 'request_human', description: 'Stop and ask a person for help.', input_schema: { type: 'object', properties: { reason: { type: 'string', description: 'One or two sentences: what is missing and what decision is needed.' } }, required: ['reason'] } },
  ACTION_TOOL,
];

function usesNewFile(command, dir, beforeDir, folder) {
  return command.split(/[\s"']+/).some(word => {
    const file = path.join(folder || '.', word);
    return /[./\\]/.test(word) && word.length > 1 && fs.existsSync(path.join(dir, file)) && !fs.existsSync(path.join(beforeDir, file));
  });
}

async function failedBeforeTask({ task, repoPath, version, dir, runs, limitMs }) {
  const failed = runs.filter(run => !run.replaced && !run.success && !run.timedOut && !run.missing && !run.setupFailed);
  if (!failed.length) return null;
  if (!version?.before) return 'unknown';
  const used = runs.reduce((sum, run) => sum + run.usedMs, 0);
  if (used >= limitMs) return 'unknown';
  let before;
  try {
    before = checkoutVersion(task, repoPath, version.before, 'before');
    const earlier = [];
    for (const run of failed) {
      if (usesNewFile(run.command, dir, before, run.folder)) return 'no';
      const setup = run.setup || runs.find(other => other.setup && other.folder === run.folder)?.setup;
      await runProjectTests({ label: run.label, command: run.command, folder: run.folder, setup }, before, earlier, limitMs - used);
      const result = earlier.at(-1);
      if (!result || result.timedOut || result.missing || result.setupFailed) return 'unknown';
      if (result.success) return 'no';
    }
    return 'yes';
  } finally {
    if (before) removeTestCheckout(before, repoPath);
  }
}

async function runVerifyCode(task, agent, runner) {
  const linkCheck = requireLinkedClientPath(task, agent);
  if (!linkCheck.ok) return;
  const db = getDb();
  const repoPath = path.join(PROJECT_ROOT, linkCheck.clientPath);
  patchMetadata(db, task.id, { verify_checks: [] });
  const version = await findMergedVersion(task, repoPath);
  const dir = version ? checkoutVersion(task, repoPath, version.commit, 'test') : repoPath;
  try {
    if (version) {
      patchMetadata(db, task.id, {
        merged: version.isMerged ? { branch: version.branch, commit: version.mergedCommit } : undefined,
        task_base: version.before || undefined,
      });
      addLog(db, task.id, agent.id, 'note', `Checking the branch ${version.branch} at ${version.commit.slice(0, 7)}.`);
    }
    await verify({ db, task, agent, runner, repoPath, version, dir, subscriptionId: linkCheck.subscriptionId });
  } finally {
    if (version) removeTestCheckout(dir, repoPath);
  }
}

function taskTests(metadata) {
  const lines = [];
  if (metadata.build_command) lines.push(`It was built with: ${metadata.build_command}`);
  if (metadata.tests?.names?.length) lines.push(`Tests that belong to the task: ${metadata.tests.names.join(', ')}`);
  else lines.push('No tests are listed for this task. Find the ones that cover the change.');
  return lines.join('\n');
}

async function verify({ db, task, agent, runner, repoPath, version, dir, subscriptionId }) {
  const limitMs = runner.max_test_minutes * 60000;
  const runs = [];
  const resultSoFar = () => runs.filter(run => !run.replaced).map(run => `${describeRun(run)} `).join('');
  const changes = version && changesBetween(repoPath, version.before, version.mergedCommit);

  const messages = [{
    role: 'user',
    content: [
      '## Your Assigned Task',
      `ID: ${task.id}`,
      `Title: ${task.title}`,
      `Description: ${task.description || '(no description)'}`,
      `Acceptance Criteria: ${task.acceptance_criteria || '(none specified)'}`,
      `PM Brief: ${task.pm_review_comment || '(none)'}`,
      taskHistory(db, task.id),
      `\n## What was changed\n${changes ? clipToolResult(changes, CHANGES_MAX_CHARS) : 'This is not known. Find it in the code from what the task says.'}`,
      `\n## Build and tests\n${taskTests(metadataOf(task))}\n`,
      prepareTestContext(dir, task, { withSource: false, isCopy: !!version }),
      '',
      loadRunnerPrompt('verify-code'),
    ].filter(Boolean).join('\n'),
  }];
  const systemPrompt = buildSystemPrompt(agent, runner, subscriptionId, task.project_id);

  let askedAgain = false;
  let startedAt = Date.now();
  const runCheck = async input => {
    const checkStartedAt = Date.now();
    const result = await runProjectTests(input, dir, runs, limitMs);
    startedAt += Date.now() - checkStartedAt;
    addLog(db, task.id, agent.id, 'note', `${input.kind === 'build' ? 'Built the project' : 'Ran the tests'} with "${input.command}": ${result.status || result.error}.`);
    broadcastTask(db, task.id);
    return result;
  };

  for (let i = 0; i < runner.max_iterations; i++) {
    if (Date.now() - startedAt > MAX_DURATION_MS) {
      sendToHumanAction(db, task, agent, `${resultSoFar()}The check took too long and was stopped.`);
      return;
    }
    let response;
    try {
      response = await withHardTimeout(signal => createMessage({
        ...modelParams(agent, runner),
        max_tokens: 8192,
        system: cachedSystem(systemPrompt),
        tools: CODE_VERIFYING_TOOLS,
        messages,
      }, { signal }), API_TIMEOUT_MS, 'API call');
    } catch (err) {
      err.resultPrefix = resultSoFar();
      throw err;
    }
    messages.push({ role: 'assistant', content: response.content });
    const asked = response.content.filter(block => block.type === 'tool_use');
    if (!asked.length) break;

    let finished = false;
    const answers = [];
    for (const { id, name, input } of asked) {
      let result = { error: 'Unknown tool.' };
      if (name === 'read_file') {
        const content = readFileFromDir(input.path, dir);
        result = content ? { success: true, content } : { error: 'File not found' };
      } else if (name === 'run_build') {
        result = await runCheck({ ...input, kind: 'build', label: 'The build' });
      } else if (name === 'run_tests') {
        result = await runCheck({ ...input, kind: 'tests' });
      } else if (name === 'request_human') {
        sendToHumanAction(db, task, agent, `${resultSoFar()}${input.reason}`);
        finished = true;
        result = { success: true };
      } else if (name === 'invoke_action') {
        result = await runAction(input.action, input.params, task, agent);
      } else if (name === 'task_complete') {
        const criteria = cleanCriteria(input.criteria);
        const missing = !criteria.length ? 'Go through the requirements one at a time and list each of them in criteria.'
          : input.has_tests !== false && !runs.some(run => run.kind === 'tests') ? "Run the project's tests with run_tests first, or set has_tests to false if it has none." : null;
        if (missing && !askedAgain) {
          askedAgain = true;
          result = { error: missing };
        } else if (!criteria.length) {
          sendToHumanAction(db, task, agent, `${resultSoFar()}The agent did not say whether the requirements are met.`);
          finished = true;
        } else {
          await settle({ db, task, agent, repoPath, version, dir, runs, limitMs, input, criteria });
          finished = true;
          result = { success: true };
        }
      }
      answers.push({ type: 'tool_result', tool_use_id: id, content: clipToolResult(JSON.stringify(result)) });
    }
    if (finished) return;
    messages.push({ role: 'user', content: answers });
  }
  sendToHumanAction(db, task, agent, `${resultSoFar()}The agent stopped without a result. Start it again or check the task yourself.`);
}

async function settle({ db, task, agent, repoPath, version, dir, runs, limitMs, input, criteria }) {
  const verdict = codeVerdict({
    runs,
    criteria,
    hasTests: input.has_tests !== false || runs.some(run => run.kind === 'tests'),
    testsTotal: input.tests_total,
    testsPassed: input.tests_passed,
    notRun: input.not_run,
    requirementProblem: input.requirement_problem?.trim(),
    failedBefore: await failedBeforeTask({ task, repoPath, version, dir, runs, limitMs }),
  });
  const where = version ? `Checked ${version.branch} at ${version.commit.slice(0, 7)}. ` : '';
  const summary = `${where}${verdict.text} ${input.summary || ''}`.trim();
  patchMetadata(db, task.id, { verify_checks: criteria.map(c => ({ item: c.criterion, passed: c.status === 'met', status: c.status, note: c.note || undefined })) });

  if (verdict.result === 'passed') approveWork(db, task, agent, 'code', { action: 'tests_passed', message: summary });
  else if (verdict.result === 'failed') sendBack(db, task, agent, { countAs: agent.id, action: 'tests_failed', feedback: { summary, failed: verdict.failed } });
  else sendToHumanAction(db, task, agent, summary);
}

module.exports = { CODE_VERIFYING_TOOLS, runVerifyCode };
