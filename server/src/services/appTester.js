const fs = require('fs');
const path = require('path');
const { getDb } = require('../db');
const { PROJECT_ROOT } = require('../utils/instructions');
const { STATUSES, cleanRequirements, appVerdict } = require('../utils/appVerdict');
const { API_TIMEOUT_MS, createMessage, withHardTimeout, onStop, throwIfStopped } = require('./aiClient');
const appBrowser = require('./appBrowser');
const { readEnvironment } = require('./testEnvironment');
const { broadcastTask } = require('./runs');
const { patchMetadata, addLog, moveTo, sendToHumanAction, sendBack, approveWork } = require('./taskFlow');
const { ACTION_TOOL, runAction, loadRunnerPrompt, modelParams, cachedSystem, clipToolResult, buildSystemPrompt, taskHistory } = require('./runnerContext');

const MAX_DURATION_MS = 10 * 60 * 1000;
const LOGIN_WAIT_MS = 10 * 60 * 1000;
const OLD_SCREENSHOT = 'An earlier screenshot, left out to save space.';

const control = { type: 'number', description: 'The number of the control, from the last look at the page.' };

const APP_TESTING_TOOLS = [
  { name: 'look_at_page', description: 'See the page as it is now: a screenshot, its text and the controls you can use, each with a number.', input_schema: { type: 'object', properties: {} } },
  { name: 'open_page', description: 'Open a page of the test environment.', input_schema: { type: 'object', properties: { address: { type: 'string', description: 'A path such as /settings, or a full address in the test environment.' } }, required: ['address'] } },
  { name: 'click', description: 'Click a control.', input_schema: { type: 'object', properties: { control }, required: ['control'] } },
  { name: 'type_text', description: 'Type into a field. What was in it before is replaced.', input_schema: { type: 'object', properties: { control, text: { type: 'string' }, press_enter: { type: 'boolean', description: 'Press Enter afterwards.' } }, required: ['control', 'text'] } },
  { name: 'choose_option', description: 'Choose an option in a list.', input_schema: { type: 'object', properties: { control, option: { type: 'string', description: 'The option as it is shown.' } }, required: ['control', 'option'] } },
  { name: 'press_key', description: 'Press a key, such as Escape or Tab.', input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } },
  { name: 'scroll', description: 'Scroll the page.', input_schema: { type: 'object', properties: { direction: { type: 'string', enum: ['up', 'down'] } }, required: ['direction'] } },
  { name: 'set_screen_size', description: 'Change the size of the browser window, in pixels, to see the app as on another kind of screen.', input_schema: { type: 'object', properties: { width: { type: 'number' }, height: { type: 'number' } }, required: ['width', 'height'] } },
  {
    name: 'task_complete',
    description: 'Finish with what you found. The server decides the result from your requirements.',
    input_schema: {
      type: 'object',
      properties: {
        requirements: {
          type: 'array',
          description: 'Every requirement of the task, one per item: the acceptance criteria, and the rules in the board context that the change touches.',
          items: {
            type: 'object',
            properties: {
              requirement: { type: 'string', description: 'The requirement, as a plain statement.' },
              status: { type: 'string', enum: STATUSES, description: 'works: you did it in the app, and it worked and looked right. does_not_work: it does not work, or does not look right. not_checked: you could not get to it in the app. not_applicable: it is not something that can be seen or done in the app.' },
              steps: { type: 'string', description: 'Only for does_not_work: the steps that show it, from the first page.' },
              note: { type: 'string', description: 'What is wrong, what stopped you, or why it cannot be seen in the app. Leave out when it works.' },
            },
            required: ['requirement', 'status'],
          },
        },
        summary: { type: 'string', description: 'At most three plain sentences.' },
      },
      required: ['requirements', 'summary'],
    },
  },
  { name: 'request_human', description: 'Stop and ask a person for help.', input_schema: { type: 'object', properties: { reason: { type: 'string', description: 'One or two sentences: what is missing and what decision is needed.' } }, required: ['reason'] } },
  ACTION_TOOL,
];

const logins = new Map();

function continueAfterLogin(taskId) {
  const done = logins.get(taskId);
  if (!done) return false;
  done();
  return true;
}

const screenshotsDir = () => path.join(PROJECT_ROOT, 'data', 'screenshots', path.basename(getDb().name, '.db'));
const screenshotFile = taskId => path.join(screenshotsDir(), `${taskId}.png`);

async function waitForLogin(db, task, agent, session) {
  session.startLogin();
  patchMetadata(db, task.id, { waiting_for_login: true });
  sendToHumanAction(db, task, agent, 'Waiting for you to log in. Log in to the app in the browser window that opened, then press "I have logged in".', { action: 'note' });
  let timer;
  let stopListening = () => {};
  const loggedIn = await new Promise(resolve => {
    logins.set(task.id, () => resolve(true));
    timer = setTimeout(() => resolve(false), LOGIN_WAIT_MS);
    stopListening = onStop(() => resolve(false));
  });
  clearTimeout(timer);
  stopListening();
  logins.delete(task.id);
  patchMetadata(db, task.id, { waiting_for_login: undefined });
  throwIfStopped();
  if (!loggedIn) {
    sendToHumanAction(db, task, agent, 'Nobody logged in within 10 minutes, so the app was not tested. Press Run test again to try again.');
    return false;
  }
  if (!(await session.endLogin())) {
    sendToHumanAction(db, task, agent, 'After the login the browser was not back in the test environment, so the app was not tested.');
    return false;
  }
  moveTo(db, task, 'col_verifying', { agentId: agent.id, message: 'Logged in, so the test continues' });
  broadcastTask(db, task.id);
  return true;
}

async function runTestInApp(task, agent, runner) {
  const db = getDb();
  patchMetadata(db, task.id, { verify_checks: [], verify_summary: undefined, verified_at: undefined, verify_screenshot: undefined, tested_in: undefined });
  const environment = readEnvironment(task.project_id, db);
  if (!environment) {
    sendToHumanAction(db, task, agent, 'This board has no test environment, so the app was not tested. Add one under Connections in the board settings, then press Run test again.');
    return;
  }
  addLog(db, task.id, agent.id, 'note', `Testing in ${environment.url}.`);
  let session;
  try {
    session = await appBrowser.openApp({ url: environment.url, headless: environment.login !== 'person' });
  } catch (err) {
    sendToHumanAction(db, task, agent, `The test environment could not be opened: ${err.message}`);
    return;
  }
  try {
    if (environment.login === 'person' && !(await waitForLogin(db, task, agent, session))) return;
    await testApp({ db, task, agent, runner, session, environment });
  } finally {
    logins.delete(task.id);
    await session.close().catch(() => {});
  }
}

function leaveOutOldScreenshots(messages) {
  const last = messages.length - 1;
  messages.forEach((message, i) => {
    if (i === last || message.role !== 'user' || !Array.isArray(message.content)) return;
    for (const block of message.content) {
      if (block.type === 'tool_result' && Array.isArray(block.content) && block.content.some(part => part.type === 'image')) {
        block.content = block.content.map(part => (part.type === 'image' ? { type: 'text', text: OLD_SCREENSHOT } : part));
      }
    }
  });
}

function pageResult(view) {
  const { screenshot, ...rest } = view;
  return [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: screenshot } },
    { type: 'text', text: clipToolResult(JSON.stringify(rest)) },
  ];
}

async function testApp({ db, task, agent, runner, session, environment }) {
  const project = db.prepare('SELECT subscription_id FROM projects WHERE id = ?').get(task.project_id);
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
      '',
      loadRunnerPrompt('test-in-app', { address: environment.url }),
    ].filter(Boolean).join('\n'),
  }];
  const systemPrompt = buildSystemPrompt(agent, runner, project?.subscription_id, task.project_id);
  const startedAt = Date.now();
  let askedAgain = false;

  for (let i = 0; i < runner.max_iterations; i++) {
    if (Date.now() - startedAt > MAX_DURATION_MS) {
      sendToHumanAction(db, task, agent, 'The test took too long and was stopped.');
      return;
    }
    leaveOutOldScreenshots(messages);
    const response = await withHardTimeout(signal => createMessage({
      ...modelParams(agent, runner),
      max_tokens: 8192,
      system: cachedSystem(systemPrompt),
      tools: APP_TESTING_TOOLS,
      messages,
    }, { signal }), API_TIMEOUT_MS, 'API call');
    messages.push({ role: 'assistant', content: response.content });
    const asked = response.content.filter(block => block.type === 'tool_use');
    if (!asked.length) break;

    let finished = false;
    const answers = [];
    for (const { id, name, input } of asked) {
      let result = { error: 'Unknown tool.' };
      if (finished) result = { error: 'The test has already finished.' };
      else if (name === 'look_at_page') result = pageResult(await session.look());
      else if (name === 'open_page') result = await session.openPage(input.address);
      else if (name === 'click') result = await session.click(input.control);
      else if (name === 'type_text') result = await session.type(input.control, input.text, input.press_enter);
      else if (name === 'choose_option') result = await session.choose(input.control, input.option);
      else if (name === 'press_key') result = await session.pressKey(input.key);
      else if (name === 'scroll') result = await session.scroll(input.direction);
      else if (name === 'set_screen_size') result = await session.setScreen(input.width, input.height);
      else if (name === 'invoke_action') result = await runAction(input.action, input.params, task, agent);
      else if (name === 'request_human') {
        sendToHumanAction(db, task, agent, input.reason);
        finished = true;
        result = { success: true };
      } else if (name === 'task_complete') {
        const requirements = cleanRequirements(input.requirements);
        if (!requirements.length && !askedAgain) {
          askedAgain = true;
          result = { error: 'Go through the requirements one at a time and list each of them in requirements.' };
        } else if (!requirements.length) {
          sendToHumanAction(db, task, agent, 'The agent did not say whether the requirements work.');
          finished = true;
        } else {
          await settle({ db, task, agent, session, environment, requirements, summary: input.summary });
          finished = true;
          result = { success: true };
        }
      }
      answers.push({ type: 'tool_result', tool_use_id: id, content: Array.isArray(result) ? result : clipToolResult(JSON.stringify(result)) });
    }
    if (finished) return;
    messages.push({ role: 'user', content: answers });
  }
  sendToHumanAction(db, task, agent, 'The agent stopped without a result. Press Run test again, or check the task yourself.');
}

async function settle({ db, task, agent, session, environment, requirements, summary }) {
  let screenshotAt;
  try {
    fs.mkdirSync(screenshotsDir(), { recursive: true });
    await session.saveScreenshot(screenshotFile(task.id));
    screenshotAt = new Date().toISOString();
  } catch {}
  const verdict = appVerdict(requirements);
  const full = `Tested in ${environment.url}. ${verdict.text} ${summary || ''}`.trim();
  patchMetadata(db, task.id, {
    verified_at: new Date().toISOString(),
    verify_summary: `${verdict.text} ${summary || ''}`.trim(),
    verify_checks: requirements.map(r => ({ item: r.requirement, passed: r.status === 'works', status: r.status, note: r.note || undefined, steps: r.steps || undefined })),
    verify_screenshot: screenshotAt,
    tested_in: environment.url,
  });
  if (verdict.result === 'passed') approveWork(db, task, agent, 'code', { action: 'tests_passed', message: full });
  else if (verdict.result === 'failed') sendBack(db, task, agent, { countAs: agent.id, action: 'tests_failed', feedback: { summary: full, failed: verdict.failed, short: verdict.short } });
  else sendToHumanAction(db, task, agent, verdict.short, { message: full });
}

module.exports = { APP_TESTING_TOOLS, runTestInApp, continueAfterLogin, screenshotFile };
