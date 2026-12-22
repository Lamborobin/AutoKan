const fs = require('fs');
const path = require('path');
const { getDb } = require('../db');
const { PROJECT_ROOT } = require('../utils/instructions');
const { STATUSES, cleanCriteria, unansweredCriteria, codeVerdict } = require('../utils/codeVerdict');
const { describeRun } = require('../utils/testResults');
const { API_TIMEOUT_MS, createMessage, withHardTimeout } = require('./aiClient');
const { newFailures } = require('../utils/newFailures');
const { openEarlierVersion, changesSinceSaved } = require('./earlierVersion');
const { findMergedVersion, checkoutVersion, removeTestCheckout, changesBetween, filesChangedBetween } = require('./gitWorkspace');
const { broadcastTask } = require('./runs');
const { metadataOf, patchMetadata, addLog, sendToHumanAction, sendBack, approveWork } = require('./taskFlow');
const { ACTION_TOOL, runAction, loadRunnerPrompt, modelParams, cachedSystem, clipToolResult, buildSystemPrompt, taskHistory, readFileFromDir, requireLinkedClientPath } = require('./runnerContext');
const { COMMAND_SHELL, hasCode, prepareTestContext, runProjectTests } = require('./projectCheck');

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
              status: { type: 'string', enum: STATUSES, description: 'met: the code does it and a test proves it. For how something looks, it is enough that the code has what it needs. not_met: the code does not do it. not_proven: a code test could prove it, but none does, even if the code looks right. not_applicable: it is about something the project does not have.' },
              proven_by: { type: 'string', description: 'Only for met: the name of the test that would fail without it.' },
              note: { type: 'string', description: 'What is wrong or missing, as the product behaves. For not_applicable: what the project does not have. Leave out when the requirement is met.' },
            },
            required: ['criterion', 'status'],
          },
        },
        has_tests: { type: 'boolean', description: 'False only if the project has no tests at all.' },
        summary: { type: 'string', description: 'At most three plain sentences. If something failed, explain why.' },
        new_failures: { type: 'string', enum: ['caused_by_task', 'not_caused_by_task', 'cannot_tell'], description: 'Only if a run failed in another way than before the task: whether the task caused what is new.' },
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

function scriptsIn(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts || {}; } catch { return {}; }
}

function usesNewScript(command, dir, beforeDir) {
  const [now, earlier] = [scriptsIn(dir), scriptsIn(beforeDir)];
  return [...command.matchAll(/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?([\w:.-]+)/g)].some(([, name]) => now[name] && !earlier[name]);
}

function didNotExist(run, dir, beforeDir) {
  const folder = run.folder || '.';
  return !hasCode(path.join(beforeDir, folder))
    || usesNewFile(run.command, dir, beforeDir, folder)
    || usesNewScript(run.command, path.join(dir, folder), path.join(beforeDir, folder));
}

function compareWithBefore({ task, repoPath, version, dir, runs, limitMs }) {
  const earlier = [];
  let before;
  return {
    async check(run) {
      if (run.success || run.timedOut || run.missing || run.setupFailed) return null;
      if (metadataOf(task).new_project || (version?.mergedCommit && !version.before)) return { failed: 'no' };
      const left = limitMs - [...runs, ...earlier].reduce((sum, other) => sum + other.usedMs, 0);
      if (left <= 0) return { failed: 'unknown' };
      before = before || openEarlierVersion(task, repoPath, version);
      if (!before) return { failed: 'unknown' };
      if (didNotExist(run, dir, before.dir)) return { failed: 'no' };
      const setup = run.setup || runs.find(other => other.setup && other.folder === run.folder)?.setup;
      before.usePackages(!!setup);
      const results = [];
      await runProjectTests({ label: run.label, command: run.command, folder: run.folder, setup }, before.dir, results, left);
      const result = results[0];
      if (!result) return { failed: 'unknown' };
      earlier.push(result);
      if (result.timedOut || result.missing || result.setupFailed) return { failed: 'unknown' };
      if (result.success) return { failed: 'no' };
      const added = newFailures({ output: run.output, dir }, { output: result.output, dir: before.dir });
      return added.length ? { failed: 'differently', added } : { failed: 'yes' };
    },
    usedMs: () => earlier.reduce((sum, run) => sum + run.usedMs, 0),
    close() { before?.close(); },
  };
}

const BEFORE_THE_TASK = {
  yes: 'The same failures were there before the task, so the task did not cause them.',
  no: 'This did not fail before the task, so the task caused it.',
  unknown: 'It could not be checked whether this failed before the task.',
  differently: 'This failed before the task too, but these lines were not there then. Say in new_failures whether the task caused them.',
};

const ANSWERS = { caused_by_task: 'no', not_caused_by_task: 'yes' };

function setFailedBefore(runs, newFailuresAnswer) {
  for (const run of runs.filter(r => r.before)) {
    run.failedBefore = run.before.failed === 'differently' ? ANSWERS[newFailuresAnswer] || 'unknown' : run.before.failed;
  }
}

async function runVerifyCode(task, agent, runner) {
  const linkCheck = requireLinkedClientPath(task, agent);
  if (!linkCheck.ok) return;
  const db = getDb();
  const repoPath = path.join(PROJECT_ROOT, linkCheck.clientPath);
  patchMetadata(db, task.id, { verify_checks: [], verify_summary: undefined, verified_at: undefined });
  const version = await findMergedVersion(task, repoPath);
  const dir = version ? checkoutVersion(task, repoPath, version.commit, 'test') : repoPath;
  let comparison;
  try {
    if (version) {
      patchMetadata(db, task.id, {
        merged: version.isMerged ? { branch: version.branch, commit: version.mergedCommit } : undefined,
        task_base: version.before || undefined,
      });
      addLog(db, task.id, agent.id, 'note', `Checking the branch ${version.branch} at ${version.commit.slice(0, 7)}.`);
    }
    const runs = [];
    comparison = compareWithBefore({ task, repoPath, version, dir, runs, limitMs: runner.max_test_minutes * 60000 });
    await verify({ db, task, agent, runner, repoPath, version, dir, runs, comparison, subscriptionId: linkCheck.subscriptionId });
  } finally {
    comparison?.close();
    if (version) removeTestCheckout(dir, repoPath);
  }
}

const testsRan = runs => runs.some(run => run.kind === 'tests');

const projectHasTests = (task, input, runs) => input.has_tests !== false || testsRan(runs) || !!metadataOf(task).tests?.names?.length;

function whatIsMissing({ task, input, runs, criteria, unanswered, unproven }) {
  const { build_command, tests } = metadataOf(task);
  if (unanswered.length) return `Give each of these one of the statuses ${STATUSES.join(', ')}: ${unanswered.join('; ')}`;
  if (!criteria.length) return 'Go through the requirements one at a time and list each of them in criteria.';
  if (build_command && !runs.some(run => run.kind === 'build')) return `Build the project with run_build first. It was built with: ${build_command}`;
  if (projectHasTests(task, input, runs) && !testsRan(runs)) {
    return tests?.names?.length ? `Run the project's tests with run_tests first. These belong to the task: ${tests.names.join(', ')}` : "Run the project's tests with run_tests first, or set has_tests to false if it has none.";
  }
  return unproven.length ? `Name the test in proven_by, or use not_proven if there is none: ${unproven.map(c => c.criterion).join('; ')}` : null;
}

function taskTests(metadata) {
  const lines = [];
  if (metadata.build_command) lines.push(`It was built with: ${metadata.build_command}`);
  if (metadata.tests?.names?.length) lines.push(`Tests that belong to the task: ${metadata.tests.names.join(', ')}`);
  else lines.push('No tests are listed for this task. Find the ones that cover the change.');
  return lines.join('\n');
}

async function verify({ db, task, agent, runner, version, dir, subscriptionId, repoPath, runs, comparison }) {
  const limitMs = runner.max_test_minutes * 60000;
  const resultSoFar = () => runs.filter(run => !run.replaced).map(run => `${describeRun(run)} `).join('');
  const changed = version
    ? { text: changesBetween(repoPath, version.before, version.mergedCommit), files: filesChangedBetween(repoPath, version.before, version.mergedCommit) }
    : changesSinceSaved(task.id, repoPath);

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
      `\n## What was changed\n${changed?.text ? clipToolResult(changed.text, CHANGES_MAX_CHARS) : 'This is not known. Find it in the code from what the task says.'}`,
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
    const done = runs.length;
    const result = await runProjectTests(input, dir, runs, limitMs - comparison.usedMs());
    const run = runs[done];
    if (run) run.before = await comparison.check(run);
    if (run?.before) {
      result.before_the_task = BEFORE_THE_TASK[run.before.failed];
      if (run.before.added) result.new_lines = run.before.added;
    }
    startedAt += Date.now() - checkStartedAt;
    addLog(db, task.id, agent.id, 'note', `${input.kind === 'build' ? 'Built the project' : 'Ran the tests'} with "${input.command}": ${result.status || result.error}.${run?.before?.failed === 'yes' ? ' It failed in the same way before the task.' : ''}`);
    broadcastTask(db, task.id);
    return result;
  };

  let turns = 0;
  for (; turns < runner.max_iterations; turns++) {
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
        const unanswered = unansweredCriteria(input.criteria);
        const unproven = projectHasTests(task, input, runs) ? criteria.filter(c => c.status === 'met' && !c.provenBy) : [];
        const missing = whatIsMissing({ task, input, runs, criteria, unanswered, unproven });
        if (missing && !askedAgain) {
          askedAgain = true;
          result = { error: missing };
        } else if (unanswered.length || !criteria.length) {
          sendToHumanAction(db, task, agent, `${resultSoFar()}The agent did not say whether ${unanswered.length ? `these requirements are met: ${unanswered.join('; ')}` : 'the requirements are met'}.`);
          finished = true;
        } else {
          unproven.forEach(c => Object.assign(c, { status: 'not_proven', note: c.note || 'No test for this was named.' }));
          settle({ db, task, agent, version, runs, input, criteria, files: changed?.files });
          finished = true;
          result = { success: true };
        }
      }
      answers.push({ type: 'tool_result', tool_use_id: id, content: clipToolResult(JSON.stringify(result)) });
    }
    if (finished) return;
    messages.push({ role: 'user', content: answers });
  }
  const why = turns >= runner.max_iterations ? `used all its ${runner.max_iterations} turns` : 'stopped';
  sendToHumanAction(db, task, agent, `${resultSoFar()}The agent ${why} without a result. Start it again or check the task yourself.`);
}

function settle({ db, task, agent, version, runs, input, criteria, files }) {
  setFailedBefore(runs, input.new_failures);
  const verdict = codeVerdict({
    runs,
    criteria,
    hasTests: projectHasTests(task, input, runs),
    needsBuild: !!metadataOf(task).build_command,
    testsTotal: input.tests_total,
    testsPassed: input.tests_passed,
    notRun: input.not_run,
    requirementProblem: input.requirement_problem?.trim(),
  });
  const where = version ? `Checked ${version.branch} at ${version.commit.slice(0, 7)}. ` : '';
  const summary = `${where}${verdict.text} ${input.summary || ''}`.trim();
  patchMetadata(db, task.id, { verified_at: new Date().toISOString(), verify_summary: `${verdict.results} ${input.summary || ''}`.trim(), verify_checks: criteria.map(c => ({ item: c.criterion, passed: c.status === 'met', status: c.status, note: c.note || undefined, proven_by: c.provenBy || undefined })) });

  if (verdict.result === 'passed') approveWork(db, task, agent, 'code', { action: 'tests_passed', message: summary });
  else if (verdict.result === 'failed') sendBack(db, task, agent, { countAs: agent.id, action: 'tests_failed', feedback: { summary, failed: verdict.failed, short: verdict.short, files: files?.slice(0, 30) } });
  else sendToHumanAction(db, task, agent, verdict.short, { message: summary });
}

module.exports = { CODE_VERIFYING_TOOLS, runVerifyCode };
