// @ts-check
// VS Code glue: sidebar tree of the running / finished Semaphore tasks of
// the project set in semacli.ini, a read-only task detail document (header
// + raw output, live while the task runs) and "Stop task" (ken #1131).
//
// Live, not polled (ken #1373): Semaphore's WebSocket (/api/ws) pushes
// every status change and output line. The REST API is read once when the
// feed connects or reconnects (to catch up), and when a detail document
// is opened or its task ends (authoritative output).

const vscode = require('vscode');
const { loadConfig } = require('./config');
const { SemaphoreApi } = require('./api');
const { LiveFeed } = require('./live');
const {
  STATUS_COLORS,
  STATUS_ICONS,
  detailText,
  isFinal,
  mergeTail,
  outputLines,
  splitTasks,
  taskDescription,
  taskLabel,
  taskLimit,
} = require('./tasks');

const SCHEME = 'semacli-task';
/** Re-render the tree this often while tasks run (durations); no API call. */
const TICK_MS = 5_000;
/** Coalesce output lines into one document re-render per this window. */
const RENDER_MS = 300;

/** @typedef {import('./api').Task} Task */
/** @typedef {import('./live').LiveMessage} LiveMessage */
/**
 * @typedef {{ kind: 'group', key: 'running' | 'finished', tasks: Task[] }
 *   | { kind: 'task', task: Task }
 *   | { kind: 'message', text: string }} Node
 */
/**
 * @typedef {object} Feed
 * @property {(cfg: import('./config').SemaphoreConfig) => void} start
 * @property {() => void} stop
 */
/**
 * @typedef {object} Deps
 * @property {(dir: string) => import('./config').SemaphoreConfig} loadConfig
 * @property {(cfg: import('./config').SemaphoreConfig) => SemaphoreApi} makeApi
 * @property {(handlers: import('./live').FeedHandlers) => Feed} makeFeed
 * @property {() => Date} now
 */

/** @type {Deps} */
const DEFAULT_DEPS = {
  loadConfig: (dir) => loadConfig(dir),
  makeApi: (cfg) => new SemaphoreApi(cfg),
  makeFeed: (handlers) => new LiveFeed(handlers),
  now: () => new Date(),
};

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Task id carried by a detail document URI (`semacli-task:/<id>/<title>.log`).
 * @param {vscode.Uri} uri
 * @returns {number | null}
 */
function taskIdOf(uri) {
  const id = Number(uri.path.split('/')[1]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * URIs of the open detail documents of a task.
 * @param {number} id
 * @returns {vscode.Uri[]}
 */
function openUris(id) {
  return vscode.workspace.textDocuments
    .filter((doc) => doc.uri.scheme === SCHEME && taskIdOf(doc.uri) === id)
    .map((doc) => doc.uri);
}

/**
 * Status / start / end of an `update` message over a known task.
 * @param {Task} task
 * @param {LiveMessage} msg
 * @returns {Task}
 */
function withUpdate(task, msg) {
  return {
    ...task,
    status: msg.status ?? task.status,
    start: msg.start ?? task.start,
    end: msg.end ?? task.end,
  };
}

/** @implements {vscode.TreeDataProvider<Node>} */
class TaskTreeProvider {
  /** @param {Deps} deps */
  constructor(deps) {
    this.deps = deps;
    /** @type {vscode.EventEmitter<Node | undefined>} */
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
    /** @type {SemaphoreApi | null} */
    this.api = null;
    /** @type {{ running: Task[], finished: Task[] } | null} */
    this.groups = null;
    /** @type {string | null} */
    this.error = null;
    /** @type {Map<number, Task>} last known row per task id (kept across reloads) */
    this.known = new Map();
    /** @type {Map<number, Task> | null} the listed tasks, updated live */
    this.rows = null;
    /** A live update added a task of a template never listed: its name is unknown. */
    this.incomplete = false;
  }

  /**
   * Read semacli.ini (picks up edits) and build the API client.
   * @returns {boolean} false when the config is unusable (`error` says why)
   */
  configure() {
    this.error = null;
    const folder = vscode.workspace.workspaceFolders?.[0];
    try {
      if (!folder) throw new Error('Open a folder that contains a semacli.ini.');
      this.api = this.deps.makeApi(this.deps.loadConfig(folder.uri.fsPath));
      return true;
    } catch (err) {
      this.api = null;
      this.groups = null;
      this.rows = null;
      this.error = errorText(err);
      this.emitter.fire(undefined);
      return false;
    }
  }

  /** Reload the config and the task list (the REST catch-up). */
  async reload() {
    this.incomplete = false;
    if (!this.configure()) return;
    try {
      const tasks = await /** @type {SemaphoreApi} */ (this.api).listTasks();
      for (const task of tasks) this.known.set(task.id, task);
      this.rows = new Map(tasks.map((task) => [task.id, task]));
    } catch (err) {
      this.rows = null;
      this.groups = null;
      this.error = errorText(err);
      this.emitter.fire(undefined);
      return;
    }
    this.regroup();
  }

  /** Split the rows into Running / Finished (finishedLimit applies) and redraw. */
  regroup() {
    if (!this.rows) return;
    const limit = vscode.workspace.getConfiguration('semacli').get('finishedLimit', 50);
    this.groups = splitTasks([...this.rows.values()], limit);
    this.emitter.fire(undefined);
  }

  /**
   * Apply a live `update` to the rows. A task not listed yet (Semaphore
   * announces a task when it starts, not while it waits) borrows its
   * template name from a sibling; without one, `incomplete` is raised.
   * @param {LiveMessage} msg
   * @returns {boolean} whether the tree changed
   */
  applyUpdate(msg) {
    if (!this.rows) return false;
    const id = msg.task_id;
    let task = this.rows.get(id);
    if (!task) {
      const sibling = [...this.known.values()].find((t) => t.template_id === msg.template_id);
      if (!sibling) this.incomplete = true;
      task = {
        id,
        template_id: /** @type {number} */ (msg.template_id),
        status: /** @type {string} */ (msg.status),
        tpl_alias: sibling?.tpl_alias,
        tpl_playbook: sibling?.tpl_playbook,
      };
    }
    task = withUpdate(task, msg);
    this.rows.set(id, task);
    this.known.set(id, { ...this.known.get(id), ...task });
    this.regroup();
    return true;
  }

  /**
   * @param {Node} node
   * @returns {vscode.TreeItem}
   */
  getTreeItem(node) {
    if (node.kind === 'message') {
      const item = new vscode.TreeItem(node.text);
      item.iconPath = new vscode.ThemeIcon('warning');
      item.tooltip = node.text;
      return item;
    }
    if (node.kind === 'group') {
      const item = new vscode.TreeItem(
        node.key === 'running' ? 'Running' : 'Finished',
        vscode.TreeItemCollapsibleState.Expanded,
      );
      item.id = `group:${node.key}`;
      item.description = String(node.tasks.length);
      return item;
    }
    const { task } = node;
    const now = this.deps.now();
    const item = new vscode.TreeItem(taskLabel(task));
    item.id = `task:${task.id}`;
    item.description = taskDescription(task, now);
    const color = STATUS_COLORS[/** @type {keyof typeof STATUS_COLORS} */ (task.status)];
    item.iconPath = new vscode.ThemeIcon(
      STATUS_ICONS[/** @type {keyof typeof STATUS_ICONS} */ (task.status)] ?? 'circle-outline',
      color ? new vscode.ThemeColor(color) : undefined,
    );
    const limit = taskLimit(task);
    item.tooltip = new vscode.MarkdownString(
      `**${taskLabel(task)}**\n\n${item.description}${limit ? `\n\nlimit: \`${limit}\`` : ''}`,
    );
    item.contextValue = isFinal(task.status) ? 'task.final' : 'task.active';
    item.command = { command: 'semacli.showTask', title: 'Show task detail', arguments: [node] };
    return item;
  }

  /**
   * @param {Node} [node]
   * @returns {Node[]}
   */
  getChildren(node) {
    if (node?.kind === 'group') return node.tasks.map((task) => ({ kind: 'task', task }));
    if (node) return [];
    if (this.error) return [{ kind: 'message', text: this.error }];
    if (!this.groups) return [];
    return [
      { kind: 'group', key: 'running', tasks: this.groups.running },
      { kind: 'group', key: 'finished', tasks: this.groups.finished },
    ];
  }
}

/**
 * Read-only `semacli-task:` documents. Fetched over REST when opened, then
 * kept current from the live feed (status + appended output lines); fetched
 * again once the task ends, or after a reconnection.
 * @implements {vscode.TextDocumentContentProvider}
 */
class TaskDocumentProvider {
  /**
   * @param {TaskTreeProvider} tree
   * @param {Deps} deps
   */
  constructor(tree, deps) {
    this.tree = tree;
    this.deps = deps;
    /** @type {vscode.EventEmitter<vscode.Uri>} */
    this.emitter = new vscode.EventEmitter();
    this.onDidChange = this.emitter.event;
    /** @type {Map<number, { task: Task, lines: string[] }>} rendered state per task id */
    this.cache = new Map();
    /** @type {Map<number, string[]>} live lines received while a fetch is in flight */
    this.inflight = new Map();
    /** @type {Set<number>} tasks to fetch again on their next render */
    this.stale = new Set();
    /** @type {Set<number>} tasks whose documents await a re-render */
    this.pending = new Set();
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.renderTimer = undefined;
  }

  /**
   * @param {vscode.Uri} uri
   * @returns {Promise<string>}
   */
  async provideTextDocumentContent(uri) {
    const id = taskIdOf(uri);
    const { api } = this.tree;
    if (id === null || !api) return 'semacli: no task to show (refresh the Tasks view).\n';
    const cached = this.cache.get(id);
    if (cached && !this.stale.has(id)) return this.render(api, id, cached);
    this.stale.delete(id);
    this.inflight.set(id, []);
    try {
      const [fresh, output] = await Promise.all([api.getTask(id), api.getRawOutput(id)]);
      // GET /tasks/{id} omits the tpl_* fields the list carries: keep them.
      const task = { ...this.tree.known.get(id), ...fresh };
      const entry = { task, lines: mergeTail(outputLines(output), this.inflight.get(id) ?? []) };
      this.cache.set(id, entry);
      return this.render(api, id, entry);
    } catch (err) {
      this.cache.delete(id);
      return `semacli: cannot load task #${id}: ${errorText(err)}\n`;
    } finally {
      this.inflight.delete(id);
    }
  }

  /**
   * @param {SemaphoreApi} api
   * @param {number} id
   * @param {{ task: Task, lines: string[] }} entry
   * @returns {string}
   */
  render(api, id, entry) {
    return detailText(entry.task, entry.lines.join('\n'), api.webUrl(id), this.deps.now());
  }

  /**
   * Live output line(s) of a task: appended to its open document.
   * @param {LiveMessage} msg
   */
  onLog(msg) {
    const id = msg.task_id;
    const lines = outputLines(msg.output ?? '');
    const buffered = this.inflight.get(id);
    if (buffered) {
      buffered.push(...lines);
      return;
    }
    const entry = this.cache.get(id);
    if (!entry) return;
    if (!openUris(id).length) {
      this.cache.delete(id);
      return;
    }
    entry.lines.push(...lines);
    this.schedule(id);
  }

  /**
   * Live status of a task. Once final, the next render fetches the stored
   * output: the authoritative version of what was streamed.
   * @param {LiveMessage} msg
   */
  onUpdate(msg) {
    if (this.inflight.has(msg.task_id)) {
      // The fetch may predate this change: fetch again once it lands.
      this.stale.add(msg.task_id);
      this.schedule(msg.task_id);
      return;
    }
    const entry = this.cache.get(msg.task_id);
    if (!entry) return;
    entry.task = withUpdate(entry.task, msg);
    if (isFinal(entry.task.status)) this.stale.add(msg.task_id);
    this.schedule(msg.task_id);
  }

  /** @param {number} id */
  schedule(id) {
    this.pending.add(id);
    this.renderTimer ??= setTimeout(() => this.flush(), RENDER_MS);
  }

  flush() {
    this.renderTimer = undefined;
    for (const id of this.pending) for (const uri of openUris(id)) this.emitter.fire(uri);
    this.pending.clear();
  }

  /** After a (re)connection: fetch again the open documents of active tasks. */
  refreshActive() {
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme !== SCHEME) continue;
      const id = taskIdOf(doc.uri);
      const status = id === null ? undefined : this.cache.get(id)?.task.status;
      if (status !== undefined && isFinal(status)) continue;
      if (id !== null) this.stale.add(id);
      this.emitter.fire(doc.uri);
    }
  }

  dispose() {
    clearTimeout(this.renderTimer);
  }
}

/** Wires the views, documents, live feed and commands; `deps` are swapped in tests. */
class Controller {
  /**
   * @param {vscode.ExtensionContext} context
   * @param {Deps} deps
   */
  constructor(context, deps) {
    this.context = context;
    this.tree = new TaskTreeProvider(deps);
    this.docs = new TaskDocumentProvider(this.tree, deps);
    this.view = vscode.window.createTreeView('semacli.tasks', { treeDataProvider: this.tree });
    /** @type {ReturnType<typeof setInterval> | null} */
    this.timer = null;
    /** null until the feed first connects or fails */
    /** @type {boolean | null} */
    this.live = null;
    /** @type {string | null} config the feed runs with (url, token, project, TLS, timeout) */
    this.feedKey = null;
    this.feed = deps.makeFeed({
      onOpen: () => this.onOpen(),
      onMessage: (msg) => this.onMessage(msg),
      onDown: (reason, retryMs) => this.onDown(reason, retryMs),
    });
  }

  /** REST catch-up: tree + open detail documents, then follow config changes. */
  async refresh() {
    await this.tree.reload();
    this.syncFeed();
    this.updateView();
    this.docs.refreshActive();
  }

  /** Start, restart or stop the live feed to match the current config. */
  syncFeed() {
    const cfg = this.tree.api?.cfg ?? null;
    const key =
      cfg && JSON.stringify([cfg.url, cfg.token, cfg.project, cfg.verifySsl, cfg.timeout]);
    if (key === this.feedKey) return;
    this.feedKey = key;
    this.live = null;
    this.view.message = undefined;
    if (cfg) this.feed.start(cfg);
    else this.feed.stop();
  }

  /** Badge (running count) and description (project, TLS warning). */
  updateView() {
    const running = this.tree.groups?.running.length ?? 0;
    this.view.badge = running
      ? { value: running, tooltip: `${running} running task${running > 1 ? 's' : ''}` }
      : undefined;
    const cfg = this.tree.api?.cfg;
    // Like the CLI's stderr warning: verify_ssl = false stays visible.
    this.view.description = cfg
      ? `project ${cfg.project}${cfg.verifySsl ? '' : ' · TLS NOT VERIFIED'}`
      : undefined;
  }

  onOpen() {
    this.live = true;
    this.view.message = undefined;
    void this.refresh();
  }

  /**
   * @param {string} reason
   * @param {number} retryMs
   */
  onDown(reason, retryMs) {
    this.live = false;
    this.view.message = `Live updates unavailable (${reason}), retrying in ${Math.round(retryMs / 1000)}s. Refresh reloads the list.`;
    // Never connected and nothing shown yet: list once so the view is not empty.
    if (!this.tree.groups && !this.tree.error) void this.refresh();
  }

  /** @param {LiveMessage} msg */
  onMessage(msg) {
    if (msg.type === 'log') {
      this.docs.onLog(msg);
      return;
    }
    if (msg.type !== 'update') return;
    if (this.tree.applyUpdate(msg)) this.updateView();
    this.docs.onUpdate(msg);
    // First task of a template never listed: one REST list to learn its name.
    if (this.tree.incomplete) void this.refresh();
  }

  /** Re-render durations of running tasks while the window has focus. */
  armTicker() {
    this.timer = setInterval(() => {
      if (vscode.window.state.focused && this.tree.groups?.running.length) {
        this.tree.emitter.fire(undefined);
      }
    }, TICK_MS);
  }

  /** @param {Node} node */
  async showTask(node) {
    if (node?.kind !== 'task') return;
    const { task } = node;
    const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${task.id}/${taskLabel(task)}.log` });
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.languages.setTextDocumentLanguage(doc, 'log');
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  /** @param {Node} [node] */
  openInBrowser(node) {
    const { api } = this.tree;
    if (!api) return;
    const url = api.webUrl(node?.kind === 'task' ? node.task.id : undefined);
    void vscode.env.openExternal(vscode.Uri.parse(url));
  }

  /**
   * Stop after a modal confirmation; a task already `stopping` is offered a
   * force stop (Semaphore kills the process instead of waiting).
   * @param {Node} node
   */
  async stopTask(node) {
    const { api } = this.tree;
    if (node?.kind !== 'task' || !api) return;
    const { task } = node;
    const force = task.status === 'stopping';
    const action = force ? 'Force stop' : 'Stop';
    const answer = await vscode.window.showWarningMessage(
      `${action} task ${taskLabel(task)} (${task.status})?`,
      { modal: true },
      action,
    );
    if (answer !== action) return;
    try {
      await api.stopTask(task.id, force);
      vscode.window.setStatusBarMessage(
        `semacli: ${action.toLowerCase()} #${task.id} requested`,
        3000,
      );
    } catch (err) {
      void vscode.window.showErrorMessage(`semacli: ${errorText(err)}`);
    }
    // Live: the feed brings `stopping` / `stopped`. Otherwise reload.
    if (!this.live) await this.refresh();
  }

  register() {
    const cmd = vscode.commands.registerCommand;
    this.context.subscriptions.push(
      this.view,
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, this.docs),
      cmd('semacli.refresh', () => this.refresh()),
      cmd('semacli.openSemaphore', () => this.openInBrowser()),
      cmd('semacli.openTask', (/** @type {Node} */ node) => this.openInBrowser(node)),
      cmd('semacli.showTask', (/** @type {Node} */ node) => this.showTask(node)),
      cmd('semacli.stopTask', (/** @type {Node} */ node) => this.stopTask(node)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.refresh()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('semacli')) {
          this.tree.regroup();
          this.updateView();
        }
      }),
      {
        dispose: () => {
          if (this.timer) clearInterval(this.timer);
          this.feed.stop();
          this.docs.dispose();
        },
      },
    );
    this.armTicker();
    // No REST call here: the feed's first connection triggers the catch-up.
    if (this.tree.configure()) this.syncFeed();
    this.updateView();
  }
}

/**
 * @param {vscode.ExtensionContext} context
 * @param {Deps} [deps]
 * @returns {Controller}
 */
function activate(context, deps = DEFAULT_DEPS) {
  const controller = new Controller(context, deps);
  controller.register();
  return controller;
}

function deactivate() {}

module.exports = { activate, deactivate, taskIdOf };
