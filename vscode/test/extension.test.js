const test = require('node:test');
const assert = require('node:assert/strict');
const vscode = require('./vscode-stub');
const { activate, deactivate, taskIdOf } = require('../src/extension');

const { stub } = vscode;
const NOW = new Date('2026-10-02T12:00:00Z');
const cfg = {
  configFile: 'f',
  url: 'https://s',
  token: 't',
  project: 1,
  timeout: 30,
  verifySsl: true,
};

/** Fake SemaphoreApi recording what the extension asks for. */
function fakeApi(tasks) {
  const api = {
    cfg,
    tasks,
    stopped: [],
    failList: null,
    failStop: null,
    failTask: null,
    async listTasks() {
      if (api.failList) throw api.failList;
      return api.tasks;
    },
    async getTask(id) {
      if (api.failTask) throw api.failTask;
      // Like Semaphore: the single-task GET has no tpl_* fields.
      const { tpl_alias, ...task } = api.tasks.find((x) => x.id === id) ?? { id };
      return task;
    },
    async getRawOutput(id) {
      return `output of ${id}`;
    },
    async stopTask(id, force) {
      if (api.failStop) throw api.failStop;
      api.stopped.push([id, force]);
    },
    webUrl(id) {
      return id === undefined
        ? 'https://s/project/1/history'
        : `https://s/project/1/history?t=${id}`;
    },
  };
  return api;
}

const TASKS = [
  {
    id: 3,
    status: 'success',
    template_id: 1,
    tpl_alias: 'mtree',
    start: '2026-10-02T11:00:00Z',
    end: '2026-10-02T11:00:30Z',
  },
  {
    id: 4,
    status: 'running',
    template_id: 1,
    tpl_alias: 'pkg',
    start: '2026-10-02T11:59:00Z',
    params: { limit: ['h1'] },
  },
  { id: 5, status: 'stopping', template_id: 1, tpl_alias: 'dns' },
  { id: 6, status: 'mystery', template_id: 1, tpl_alias: 'odd' },
];

/** Fake live feed: records start/stop, exposes the controller's handlers. */
function fakeFeed() {
  const feed = {
    handlers: null,
    started: [],
    stops: 0,
    start(c) {
      feed.started.push(c);
    },
    stop() {
      feed.stops += 1;
    },
  };
  return feed;
}

/** Activate against a fresh stub; returns the controller, fake API and fake feed. */
async function setup({
  tasks = TASKS,
  loadConfig = () => cfg,
  folders = true,
  refresh = true,
} = {}) {
  stub.reset();
  stub.folders = folders ? [{ uri: vscode.Uri.file('/ws') }] : undefined;
  const api = fakeApi(tasks);
  const feed = fakeFeed();
  const context = { subscriptions: [] };
  const controller = activate(context, {
    loadConfig,
    makeApi: () => api,
    makeFeed: (handlers) => {
      feed.handlers = handlers;
      return feed;
    },
    now: () => NOW,
  });
  if (refresh) await controller.refresh();
  return { controller, api, context, feed };
}

/** Count the REST calls the extension makes from now on. */
function countCalls(api) {
  const calls = [];
  for (const name of ['listTasks', 'getTask', 'getRawOutput']) {
    const original = api[name];
    api[name] = async (...args) => {
      calls.push(name);
      return original(...args);
    };
  }
  return calls;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function roots(controller) {
  return controller.tree.getChildren();
}

test('tree: Running / Finished groups with counts, badge and description', async (t) => {
  const { controller } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  const [running, finished] = roots(controller);
  assert.equal(running.key, 'running');
  assert.deepEqual(
    running.tasks.map((x) => x.id),
    [4, 5, 6],
  );
  assert.deepEqual(
    finished.tasks.map((x) => x.id),
    [3],
  );
  const group = controller.tree.getTreeItem(running);
  assert.equal(group.label, 'Running');
  assert.equal(group.description, '3');
  assert.equal(controller.tree.getTreeItem(finished).label, 'Finished');
  assert.deepEqual(controller.view.badge, { value: 3, tooltip: '3 running tasks' });
  assert.equal(controller.view.description, 'project 1');
  controller.tree.api.cfg = { ...cfg, verifySsl: false };
  const { api } = controller.tree;
  controller.tree.deps.makeApi = () => api;
  controller.tree.deps.loadConfig = () => api.cfg;
  await controller.refresh();
  assert.equal(controller.view.description, 'project 1 · TLS NOT VERIFIED');
});

test('tree: task items carry label, icon, colour, context value and command', async (t) => {
  const { controller } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  const [running, finished] = roots(controller);
  const [runningNode] = controller.tree.getChildren(running);
  const item = controller.tree.getTreeItem(runningNode);
  assert.equal(item.label, '#4 pkg');
  assert.equal(item.description, 'running · 1m00s');
  assert.equal(item.iconPath.id, 'sync~spin');
  assert.equal(item.iconPath.color, undefined);
  assert.equal(item.contextValue, 'task.active');
  assert.match(item.tooltip.value, /limit: `h1`/);
  assert.deepEqual(item.command.arguments, [runningNode]);

  const done = controller.tree.getTreeItem(controller.tree.getChildren(finished)[0]);
  assert.equal(done.contextValue, 'task.final');
  assert.equal(done.iconPath.color.id, 'testing.iconPassed');
  assert.doesNotMatch(done.tooltip.value, /limit/);

  const odd = controller.tree.getTreeItem({ kind: 'task', task: TASKS[3] });
  assert.equal(odd.iconPath.id, 'circle-outline');
  assert.deepEqual(controller.tree.getChildren(runningNode), []);
});

test('tree: one running task, singular badge; none, no badge', async (t) => {
  const one = await setup({ tasks: [TASKS[1]] });
  t.after(() => one.controller.timer && clearInterval(one.controller.timer));
  assert.deepEqual(one.controller.view.badge, { value: 1, tooltip: '1 running task' });
  const none = await setup({ tasks: [TASKS[0]] });
  t.after(() => none.controller.timer && clearInterval(none.controller.timer));
  assert.equal(none.controller.view.badge, undefined);
});

test('tree: config and API problems are shown as a message node', async (t) => {
  const bad = await setup({
    loadConfig: () => {
      throw new Error('No semacli.ini found');
    },
  });
  t.after(() => bad.controller.timer && clearInterval(bad.controller.timer));
  const [msg] = roots(bad.controller);
  assert.deepEqual(msg, { kind: 'message', text: 'No semacli.ini found' });
  assert.equal(bad.controller.tree.getTreeItem(msg).iconPath.id, 'warning');
  assert.equal(bad.controller.view.description, undefined);

  const noFolder = await setup({ folders: false });
  t.after(() => noFolder.controller.timer && clearInterval(noFolder.controller.timer));
  assert.match(roots(noFolder.controller)[0].text, /Open a folder/);

  const { controller, api } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  api.failList = 'unreachable';
  await controller.refresh();
  assert.deepEqual(roots(controller), [{ kind: 'message', text: 'unreachable' }]);
});

test('tree: nothing loaded yet means no children', async (t) => {
  const { controller } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  controller.tree.groups = null;
  controller.tree.error = null;
  assert.deepEqual(roots(controller), []);
});

test('showTask: opens a read-only log document rendered from the API', async (t) => {
  const { controller } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  await stub.commands.get('semacli.showTask')({ kind: 'task', task: TASKS[1] });
  const [[doc, options]] = stub.callsOf('showTextDocument');
  assert.equal(doc.uri.scheme, 'semacli-task');
  assert.equal(doc.uri.path, '/4/#4 pkg.log');
  assert.deepEqual(options, { preview: true });
  assert.equal(stub.callsOf('setTextDocumentLanguage')[0][1], 'log');

  const provider = stub.docProviders.get('semacli-task');
  const text = await provider.provideTextDocumentContent(doc.uri);
  assert.match(text, /^Task #4 pkg\nStatus: {3}running/);
  assert.match(text, /URL: {6}https:\/\/s\/project\/1\/history\?t=4/);
  assert.match(text, /output of 4\n$/);

  await stub.commands.get('semacli.showTask')({ kind: 'message', text: 'x' });
  assert.equal(stub.callsOf('showTextDocument').length, 1);
});

test('documents: errors and unknown URIs render a message, never throw', async (t) => {
  const { controller, api } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  const provider = stub.docProviders.get('semacli-task');
  const bogus = vscode.Uri.from({ scheme: 'semacli-task', path: '/abc/x.log' });
  assert.match(await provider.provideTextDocumentContent(bogus), /no task to show/);
  api.failTask = new Error('HTTP 404');
  const uri = vscode.Uri.from({ scheme: 'semacli-task', path: '/4/x.log' });
  assert.equal(
    await provider.provideTextDocumentContent(uri),
    'semacli: cannot load task #4: HTTP 404\n',
  );
  controller.tree.api = null;
  assert.match(await provider.provideTextDocumentContent(uri), /no task to show/);
});

test('refresh: re-renders open documents of active tasks only', async (t) => {
  const { controller } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  const provider = stub.docProviders.get('semacli-task');
  const uri = (id) => vscode.Uri.from({ scheme: 'semacli-task', path: `/${id}/x.log` });
  stub.documents.push(
    { uri: uri(3) },
    { uri: uri(4) },
    { uri: uri(99) },
    { uri: vscode.Uri.file('/a') },
  );
  await provider.provideTextDocumentContent(uri(3));
  await provider.provideTextDocumentContent(uri(4));
  provider.emitter.fired = [];
  await controller.refresh();
  // #3 is final (rendered once, never changes); #4 runs; #99 never rendered.
  assert.deepEqual(
    provider.emitter.fired.map((u) => u.path),
    ['/4/x.log', '/99/x.log'],
  );
});

test('stopTask: confirmed stop, then refresh', async (t) => {
  const { controller, api } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  stub.answers.push('Stop');
  await stub.commands.get('semacli.stopTask')({ kind: 'task', task: TASKS[1] });
  const [[message, options, items]] = stub.callsOf('showWarningMessage');
  assert.equal(message, 'Stop task #4 pkg (running)?');
  assert.deepEqual(options, { modal: true });
  assert.deepEqual(items, ['Stop']);
  assert.deepEqual(api.stopped, [[4, false]]);
  assert.equal(stub.callsOf('setStatusBarMessage')[0][0], 'semacli: stop #4 requested');
});

test('stopTask: a stopping task is offered a force stop', async (t) => {
  const { controller, api } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  stub.answers.push('Force stop');
  await stub.commands.get('semacli.stopTask')({ kind: 'task', task: TASKS[2] });
  assert.deepEqual(api.stopped, [[5, true]]);
});

test('stopTask: cancelled, failing, or not a task', async (t) => {
  const { controller, api } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  stub.answers.push(undefined);
  await stub.commands.get('semacli.stopTask')({ kind: 'task', task: TASKS[1] });
  assert.deepEqual(api.stopped, []);

  api.failStop = new Error('HTTP 403');
  stub.answers.push('Stop');
  await stub.commands.get('semacli.stopTask')({ kind: 'task', task: TASKS[1] });
  assert.deepEqual(stub.callsOf('showErrorMessage'), [['semacli: HTTP 403']]);

  await stub.commands.get('semacli.stopTask')(undefined);
  controller.tree.api = null;
  await stub.commands.get('semacli.stopTask')({ kind: 'task', task: TASKS[1] });
  assert.equal(stub.callsOf('showWarningMessage').length, 2);
});

test('open in browser: project history or one task', async (t) => {
  const { controller } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  await stub.commands.get('semacli.openSemaphore')();
  await stub.commands.get('semacli.openTask')({ kind: 'task', task: TASKS[0] });
  assert.deepEqual(stub.callsOf('openExternal'), [
    ['https:https://s/project/1/history'],
    ['https:https://s/project/1/history?t=3'],
  ]);
  controller.tree.api = null;
  await stub.commands.get('semacli.openSemaphore')();
  assert.equal(stub.callsOf('openExternal').length, 2);
});

test('refresh command; settings changes regroup without an API call', async (t) => {
  const { controller, api, context } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  api.tasks = [TASKS[0]];
  await stub.commands.get('semacli.refresh')();
  assert.equal(controller.view.badge, undefined);

  api.tasks = TASKS;
  await controller.refresh();
  const calls = countCalls(api);
  stub.settings['semacli.finishedLimit'] = 0;
  for (const listener of stub.configListeners) listener({ affectsConfiguration: () => true });
  assert.deepEqual(roots(controller)[1].tasks, []);
  for (const listener of stub.configListeners) listener({ affectsConfiguration: () => false });
  assert.deepEqual(calls, []);

  // Every subscription disposes cleanly (ticker and feed included).
  for (const sub of context.subscriptions) sub.dispose();
});

test('ticker: redraws durations while focused and tasks run, never calls the API', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { controller, api } = await setup();
  const calls = countCalls(api);
  controller.tree.emitter.fired = [];
  stub.focused = false;
  t.mock.timers.tick(5000);
  assert.equal(controller.tree.emitter.fired.length, 0);
  stub.focused = true;
  t.mock.timers.tick(5000);
  assert.equal(controller.tree.emitter.fired.length, 1);
  api.tasks = [TASKS[0]];
  await controller.refresh();
  controller.tree.emitter.fired = [];
  t.mock.timers.tick(5000);
  assert.equal(controller.tree.emitter.fired.length, 0, 'nothing runs');
  assert.deepEqual(calls, ['listTasks']);
  clearInterval(controller.timer);
});

test('activation: no REST call, the feed starts; its connection lists once', async (t) => {
  const { controller, api, feed } = await setup({ refresh: false });
  t.after(() => controller.timer && clearInterval(controller.timer));
  assert.deepEqual(feed.started, [cfg]);
  assert.deepEqual(roots(controller), []);
  assert.equal(controller.view.description, 'project 1');
  const calls = countCalls(api);
  feed.handlers.onOpen();
  await flush();
  assert.equal(controller.live, true);
  assert.deepEqual(calls, ['listTasks']);
  assert.equal(roots(controller)[0].tasks.length, 3);
  // A refresh with the same config keeps the feed as is.
  await controller.refresh();
  assert.equal(feed.started.length, 1);
});

test('activation: an unusable config shows why and starts no feed', async (t) => {
  const { controller, feed } = await setup({
    refresh: false,
    loadConfig: () => {
      throw new Error('No semacli.ini found');
    },
  });
  t.after(() => controller.timer && clearInterval(controller.timer));
  assert.deepEqual(feed.started, []);
  assert.deepEqual(roots(controller), [{ kind: 'message', text: 'No semacli.ini found' }]);
});

test('feed: config edits restart it, a broken config stops it', async (t) => {
  const { controller, api, feed } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  controller.tree.deps.makeApi = (c) => Object.assign(api, { cfg: c });
  controller.tree.deps.loadConfig = () => ({ ...cfg, token: 'new' });
  await controller.refresh();
  assert.equal(feed.started.at(-1).token, 'new');
  controller.tree.deps.loadConfig = () => {
    throw new Error('gone');
  };
  await controller.refresh();
  assert.equal(feed.stops, 1);
  assert.equal(controller.live, null);
});

test('feed down: the view says why; lists once only if nothing is shown', async (t) => {
  const { controller, api, feed } = await setup({ refresh: false });
  t.after(() => controller.timer && clearInterval(controller.timer));
  const calls = countCalls(api);
  feed.handlers.onDown('HTTP 401 (no WebSocket upgrade)', 2000);
  await flush();
  assert.equal(controller.live, false);
  assert.equal(
    controller.view.message,
    'Live updates unavailable (HTTP 401 (no WebSocket upgrade)), retrying in 2s. Refresh reloads the list.',
  );
  assert.deepEqual(calls, ['listTasks']);
  feed.handlers.onDown('again', 4000);
  await flush();
  assert.deepEqual(calls, ['listTasks'], 'retries do not poll');
  feed.handlers.onOpen();
  await flush();
  assert.equal(controller.view.message, undefined);
});

test('live update: status, groups and badge change without an API call', async (t) => {
  const { controller, api, feed } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  const calls = countCalls(api);
  feed.handlers.onMessage({
    type: 'update',
    task_id: 4,
    project_id: 1,
    template_id: 1,
    status: 'success',
    start: null,
    end: '2026-10-02T11:59:30Z',
  });
  const [running, finished] = roots(controller);
  assert.deepEqual(
    running.tasks.map((x) => x.id),
    [5, 6],
  );
  assert.deepEqual(finished.tasks[0], {
    ...TASKS[1],
    status: 'success',
    end: '2026-10-02T11:59:30Z',
  });
  assert.deepEqual(controller.view.badge, { value: 2, tooltip: '2 running tasks' });
  // Other message types are ignored.
  feed.handlers.onMessage({ type: 'other', task_id: 4, project_id: 1 });
  assert.deepEqual(calls, []);
});

test('live update: a new task borrows its template name, or triggers one list', async (t) => {
  const { controller, api, feed } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  const calls = countCalls(api);
  feed.handlers.onMessage({
    type: 'update',
    task_id: 7,
    project_id: 1,
    template_id: 1,
    status: 'starting',
    start: null,
    end: null,
  });
  const started = roots(controller)[0].tasks.find((x) => x.id === 7);
  assert.equal(started.tpl_alias, 'mtree');
  assert.equal(started.status, 'starting');
  assert.deepEqual(calls, []);

  feed.handlers.onMessage({
    type: 'update',
    task_id: 8,
    project_id: 1,
    template_id: 42,
    status: 'starting',
  });
  assert.equal(roots(controller)[0].tasks.find((x) => x.id === 8).tpl_alias, undefined);
  await flush();
  assert.deepEqual(calls, ['listTasks']);
  assert.equal(controller.tree.incomplete, false);
});

test('live update: ignored until a list is loaded', async (t) => {
  const { controller, feed } = await setup({ refresh: false });
  t.after(() => controller.timer && clearInterval(controller.timer));
  feed.handlers.onMessage({ type: 'update', task_id: 4, project_id: 1, status: 'error' });
  assert.deepEqual(roots(controller), []);
  assert.equal(controller.view.badge, undefined);
});

test('stopTask: live, the feed brings the new status (no reload)', async (t) => {
  const { controller, api } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  controller.live = true;
  const calls = countCalls(api);
  stub.answers.push('Stop');
  await stub.commands.get('semacli.stopTask')({ kind: 'task', task: TASKS[1] });
  assert.deepEqual(api.stopped, [[4, false]]);
  assert.deepEqual(calls, []);
});

test('documents: live output appended, one render per burst, no API call', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { controller, api, feed } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  const provider = stub.docProviders.get('semacli-task');
  const uri = vscode.Uri.from({ scheme: 'semacli-task', path: '/4/x.log' });
  stub.documents.push({ uri }, { uri: vscode.Uri.file('/other') });
  await provider.provideTextDocumentContent(uri);
  const calls = countCalls(api);
  provider.emitter.fired = [];
  feed.handlers.onMessage({ type: 'log', task_id: 4, project_id: 1, output: 'TASK [a]' });
  feed.handlers.onMessage({ type: 'log', task_id: 4, project_id: 1, output: '\x1b[32mok\x1b[0m' });
  feed.handlers.onMessage({ type: 'log', task_id: 4, project_id: 1 });
  feed.handlers.onMessage({ type: 'log', task_id: 99, project_id: 1, output: 'not open' });
  assert.equal(provider.emitter.fired.length, 0);
  t.mock.timers.tick(300);
  assert.deepEqual(
    provider.emitter.fired.map((u) => u.path),
    ['/4/x.log'],
  );
  const text = await provider.provideTextDocumentContent(uri);
  assert.match(text, /output of 4\nTASK \[a\]\nok\n$/);
  feed.handlers.onMessage({
    type: 'update',
    task_id: 4,
    project_id: 1,
    status: 'stopping',
  });
  t.mock.timers.tick(300);
  assert.match(await provider.provideTextDocumentContent(uri), /Status: {3}stopping/);
  assert.deepEqual(calls, []);
  // Updates of tasks without a document are ignored.
  feed.handlers.onMessage({ type: 'update', task_id: 3, project_id: 1, status: 'error' });
  assert.equal(provider.cache.has(3), false);
});

test('documents: once the task ends, the stored output is fetched again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { controller, api, feed } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  const provider = stub.docProviders.get('semacli-task');
  const uri = vscode.Uri.from({ scheme: 'semacli-task', path: '/4/x.log' });
  stub.documents.push({ uri });
  await provider.provideTextDocumentContent(uri);
  const calls = countCalls(api);
  feed.handlers.onMessage({ type: 'update', task_id: 4, project_id: 1, status: 'success' });
  t.mock.timers.tick(300);
  await provider.provideTextDocumentContent(uri);
  assert.deepEqual(calls, ['getTask', 'getRawOutput']);
  // Final now: refreshActive leaves it alone.
  await provider.provideTextDocumentContent(uri);
  assert.equal(calls.length, 2);
});

test('documents: lines received during the fetch are merged, not repeated', async (t) => {
  const { controller, api, feed } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  const provider = stub.docProviders.get('semacli-task');
  const uri = vscode.Uri.from({ scheme: 'semacli-task', path: '/4/x.log' });
  stub.documents.push({ uri });
  let release;
  api.getRawOutput = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const pending = provider.provideTextDocumentContent(uri);
  feed.handlers.onMessage({ type: 'log', task_id: 4, project_id: 1, output: 'b' });
  feed.handlers.onMessage({ type: 'log', task_id: 4, project_id: 1, output: 'c' });
  feed.handlers.onMessage({ type: 'update', task_id: 4, project_id: 1, status: 'error' });
  release('a\nb\n');
  assert.match(await pending, /-{72}\na\nb\nc\n$/);
  assert.ok(provider.stale.has(4), 'a status change during the fetch fetches again');
  clearTimeout(provider.renderTimer);
});

test('documents: a closed document stops collecting output', async (t) => {
  const { controller, feed } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  const provider = stub.docProviders.get('semacli-task');
  const uri = vscode.Uri.from({ scheme: 'semacli-task', path: '/4/x.log' });
  await provider.provideTextDocumentContent(uri);
  assert.ok(provider.cache.has(4));
  feed.handlers.onMessage({ type: 'log', task_id: 4, project_id: 1, output: 'x' });
  assert.equal(provider.cache.has(4), false);
});

test('finishedLimit setting caps the Finished group', async (t) => {
  stub.reset();
  const { controller } = await setup();
  t.after(() => controller.timer && clearInterval(controller.timer));
  stub.settings['semacli.finishedLimit'] = 0;
  await controller.refresh();
  assert.deepEqual(roots(controller)[1].tasks, []);
});

test('taskIdOf / deactivate', () => {
  assert.equal(taskIdOf(vscode.Uri.from({ scheme: 's', path: '/12/x.log' })), 12);
  assert.equal(taskIdOf(vscode.Uri.from({ scheme: 's', path: '/0/x.log' })), null);
  assert.equal(deactivate(), undefined);
});

test('activate without deps uses the real config loader', async () => {
  stub.reset();
  stub.folders = [{ uri: vscode.Uri.file('/nonexistent-semacli-ws') }];
  const context = { subscriptions: [] };
  const controller = activate(context);
  await controller.refresh();
  // A ~/.semacli.ini may exist: never leave a real feed connecting.
  for (const sub of context.subscriptions) sub.dispose();
  // Either no semacli.ini at all, or ~/.semacli.ini incomplete: a message, no crash.
  const [first] = roots(controller);
  assert.ok(first.kind === 'message' || first.kind === 'group');
});
