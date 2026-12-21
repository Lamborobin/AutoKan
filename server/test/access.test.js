const { test, before, after } = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
const { start, personHeaders } = require('./helpers');
const { internalHeaders } = require('../src/middleware/auth');
const api = require('../src/app');

const BOARD = 'prj_a1b2c3d4';
const OPEN = ['POST /api/auth/google', 'GET /api/invites/verify', 'GET /api/health'];
let app;
let server;
let url;
const agentId = () => app.db.prepare("SELECT id FROM agents WHERE project_id = ? AND role_ids LIKE '%perm_planning%'").get(BOARD).id;
const status = (method, route, headers = {}, body) => fetch(url + route, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) })
  .then(async res => { await res.body?.cancel(); return res.status; });

function routesOf(stack, prefix = '') {
  return stack.flatMap(layer => {
    if (layer.route) return Object.keys(layer.route.methods).map(method => `${method.toUpperCase()} ${prefix}${layer.route.path === '/' ? '' : layer.route.path}`);
    if (!layer.handle.stack) return [];
    const mounted = layer.regexp.source.replace('^', '').replace('\\/?(?=\\/|$)', '').replace(/\(\?:\\?\/?\(\[\^\\?\/\]\+\?\)\)/g, '/x').replace(/\\\//g, '/');
    return routesOf(layer.handle.stack, prefix + mounted);
  }).map(route => route.replace(/:\w+/g, 'x'));
}

before(async () => {
  app = await start();
  server = api.listen(0);
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections?.(); server.close(); app.stop(); });

test('every address needs a login, except signing in, checking an invite and the health check', async () => {
  const routes = routesOf(api._router.stack);
  assert.ok(routes.length > 100, `only ${routes.length} routes were found`);
  for (const open of OPEN) assert.ok(routes.includes(open), `${open} was not found`);
  const claims = [{}, { 'x-agent-id': 'human' }, { 'x-agent-id': agentId() }, { 'x-autokan-internal': 'guess' }, { authorization: `Bearer ${jwt.sign({ sub: 'usr_test' }, 'wrong')}` }];
  const reached = [];
  for (const route of routes.filter(name => !OPEN.includes(name))) {
    const [method, path] = route.split(' ');
    for (const headers of claims) {
      const code = await status(method, path, headers);
      if (code !== 401) reached.push(`${route} answered ${code} to ${JSON.stringify(headers)}`);
    }
  }
  assert.deepStrictEqual(reached, []);
});

test('the open addresses can be reached without a login', async () => {
  assert.strictEqual(await status('GET', '/api/health'), 200);
  assert.strictEqual(await status('GET', '/api/invites/verify?token=none'), 200);
  assert.strictEqual(await status('POST', '/api/auth/google', {}, {}), 400);
});

test('a person who has logged in can use the app', async () => {
  for (const route of ['/api/tasks', '/api/projects', '/api/agents', '/api/columns', '/api/instructions', '/api/constants']) {
    assert.strictEqual(await status('GET', `${route}?project_id=${BOARD}`, personHeaders), 200, route);
  }
});

test('the benchmark can create its task from inside the server', async () => {
  assert.strictEqual(await status('POST', '/api/tasks', internalHeaders, { title: 'Probe', project_id: BOARD, metadata: { is_benchmark_probe: true } }), 201);
});
