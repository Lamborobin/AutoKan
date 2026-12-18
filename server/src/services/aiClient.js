const Anthropic = require('@anthropic-ai/sdk');
const { AsyncLocalStorage } = require('async_hooks');
const { ACTIONS } = require('./actions');
const { costUsd } = require('./modelRegistry');
const { setStep, stepOf } = require('./runs');

const API_TIMEOUT_MS = 150000;

// Which registered actions a run has actually been TOLD to use. Instruction
// layers name them wrapped in underscores (see the registry's own convention), so
// that is what is matched — an action merely existing is not an instruction to use it.
function actionsNamedIn(text) {
  if (!text) return [];
  return Object.keys(ACTIONS).filter(name => text.includes('_' + name + '_'));
}

// Lazy-init so dotenv has time to load before we read the key
let _client = null;
function getClient() {
  if (!_client) {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error('ANTHROPIC_API_KEY is not set in server/.env');
    }
    _client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return _client;
}

// Per-dispatch API usage, set up by dispatch() and read by createMessage() — so every
// call any handler makes is counted and budget-checked without each call site doing it.
const usageStore = new AsyncLocalStorage();

function newUsageMeter(budgetUsd) {
  return { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0, budget_usd: budgetUsd ?? null, tools: [] };
}

class StoppedError extends Error {
  constructor() {
    super('A person stopped the agent.');
    this.isStopped = true;
  }
}

const isStopped = () => !!usageStore.getStore()?.signal?.aborted;

function throwIfStopped() {
  if (isStopped()) throw new StoppedError();
}

function onStop(callback) {
  const signal = usageStore.getStore()?.signal;
  if (!signal) return () => {};
  signal.addEventListener('abort', callback, { once: true });
  return () => signal.removeEventListener('abort', callback);
}

class CostLimitError extends Error {
  constructor(budget) {
    super(`Stopped: this run reached its cost limit of $${budget.toFixed(2)}.`);
    this.isCostLimit = true;
  }
}

class RefusalError extends Error {
  constructor() {
    super('The AI declined this task for safety reasons. Rewrite the task, or let a person do it.');
    this.isRefusal = true;
  }
}

const MAX_RESENDS = 2;
const RESEND_WAIT_MS = 1000;

function isShortBreak(err) {
  return err?.status >= 500 || (err instanceof Anthropic.APIConnectionError);
}

async function sendToAi(params, options = {}) {
  for (let resends = 0; ; resends++) {
    try {
      return await getClient().messages.create(params, { ...options, maxRetries: 0 });
    } catch (err) {
      if (!isShortBreak(err) || resends >= MAX_RESENDS || options.signal?.aborted) throw err;
      const asked = Number(err.headers?.get?.('retry-after-ms'));
      await new Promise(resolve => setTimeout(resolve, asked > 0 ? Math.min(asked, RESEND_WAIT_MS * 10) : RESEND_WAIT_MS * 2 ** resends));
      if (options.signal?.aborted) throw err;
    }
  }
}

// Every model call goes through here. The limit is checked BEFORE a call, so the
// response already paid for is still used; the next call is the one that's refused.
async function createMessage(params, options) {
  throwIfStopped();
  const meter = usageStore.getStore();
  if (meter?.budget_usd != null && meter.cost_usd >= meter.budget_usd) throw new CostLimitError(meter.budget_usd);
  // No caching on a run's first call: writing the cache costs 25% extra and only pays
  // back if a later call reads it — and most runs are now a single call. Caching starts
  // from the second call, when the conversation is being re-sent.
  if (meter && meter.calls === 0) params = withoutCaching(params);
  params = withOriginalInputs(withoutUnusedActionTool(params));
  const response = await sendToAi(params, options);
  if (meter) {
    const u = response.usage || {};
    meter.calls++;
    meter.input_tokens += u.input_tokens || 0;
    meter.output_tokens += u.output_tokens || 0;
    meter.cache_read_tokens += u.cache_read_input_tokens || 0;
    meter.cache_write_tokens += u.cache_creation_input_tokens || 0;
    meter.cost_usd += costUsd(params.model, u);
    cleanLeakedMarkup(response);
    // Which tools each call asked for — the answer to "why did this take N calls?"
    const asked = (response.content || []).filter(b => b.type === 'tool_use')
      .map(b => `${b.name}${b.input?.command ? `: ${b.input.command}` : b.input?.path ? `: ${b.input.path}` : ''}`.slice(0, 120));
    meter.tools.push(asked.length ? asked : ['(no tool)']);
  }
  if (response.stop_reason === 'refusal') throw new RefusalError();
  if (meter?.task_id) setStep(meter.task_id, stepOf((response.content || []).filter(b => b.type === 'tool_use')));
  return response;
}

// invoke_action is the biggest tool definition and is only usable when the
// instructions name an action (`_notify_all_`) — so it's sent only then.
function withoutUnusedActionTool(params) {
  if (!params.tools?.some(t => t.name === 'invoke_action')) return params;
  const system = Array.isArray(params.system) ? params.system.map(b => b.text).join('\n') : params.system || '';
  if (actionsNamedIn(`${system}\n${JSON.stringify(params.messages?.[0]?.content ?? '')}`).length) return params;
  return { ...params, tools: params.tools.filter(t => t.name !== 'invoke_action') };
}

// With thinking off, models sometimes leak fragments of their tool-call markup into a
// text field (a summary ending in `</summary></invoke>`). Cleaned only in the prose
// fields people read — never in file content, where such tags can be real HTML.
const PROSE_FIELDS = ['summary', 'reason', 'message'];
const LEAKED_MARKUP = /<\/?(?:invoke|parameter|function_calls|summary|reason|message)\b[^>]*>/g;
const originalInputs = new WeakMap();
function cleanLeakedMarkup(response) {
  for (const block of response.content || []) {
    if (block.type !== 'tool_use' || !block.input) continue;
    originalInputs.set(block, { ...block.input });
    for (const field of PROSE_FIELDS) {
      if (typeof block.input[field] === 'string') block.input[field] = block.input[field].replace(LEAKED_MARKUP, '').trim();
    }
  }
}

function withOriginalInputs(params) {
  return {
    ...params,
    messages: params.messages.map(m => Array.isArray(m.content)
      ? { ...m, content: m.content.map(b => originalInputs.has(b) ? { ...b, input: originalInputs.get(b) } : b) }
      : m),
  };
}

function withoutCaching(params) {
  const { cache_control, ...rest } = params;
  if (Array.isArray(rest.system)) rest.system = rest.system.map(({ cache_control: _, ...b }) => b);
  return rest;
}

function stopReason(err) {
  if (err?.isCostLimit || err?.isRefusal) return err.message;
  const detail = describeApiError(err);
  if (err?.status === 401 || err?.status === 403) return 'The AI service rejected the API key. Check the key, then start the task again.';
  if (err?.status === 429 || (err?.status && /credit balance|quota|usage limit|spend limit/i.test(detail))) return 'The AI quota or rate limit has been reached. Raise it or wait, then start the task again.';
  if (err?.status >= 500) return 'The AI service is down or overloaded. Start the task again later.';
  if (err instanceof Anthropic.APIConnectionError) return 'The AI service could not be reached. Check the connection, then start the task again.';
  if (err?.isTimeout) return 'The AI service did not answer in time. Start the task again.';
  return `The agent stopped because of an error: ${detail}`;
}

// The Anthropic SDK's own err.message is `${status} ${rawJsonBody}` — technically
// accurate but reads as noise (or worse, looks like real task output) anywhere it
// gets surfaced to a human, e.g. a task's human_action_reason or a log entry. The
// SDK separately exposes the parsed body at err.error.error.message; prefer that.
function describeApiError(err) {
  return err?.error?.error?.message || err?.message || 'Unknown error';
}

// Guaranteed-independent timeout for a single LLM call. The SDK's own `{ timeout }`
// was observed not cutting off a stuck call. Racing
// alone isn't enough either: an abandoned promise leaves the request running
// in the background, still billing tokens. So `run` receives an AbortSignal
// that is aborted when the deadline hits — the SDK treats a user abort as final and
// does not retry it.
function withHardTimeout(run, ms, label) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error(`${label} timed out after ${ms}ms`), { isTimeout: true }));
    }, ms);
  });
  let release;
  const stopped = new Promise((_, reject) => {
    release = onStop(() => {
      reject(new StoppedError());
      controller.abort();
    });
  });
  return Promise.race([run(controller.signal), timeout, stopped]).finally(() => { clearTimeout(timer); release(); });
}

module.exports = { API_TIMEOUT_MS, usageStore, newUsageMeter, createMessage, withHardTimeout, stopReason, actionsNamedIn, isStopped, throwIfStopped, onStop };
