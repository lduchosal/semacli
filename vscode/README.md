# semacli for VS Code

Semaphore UI tasks of your project in the VS Code sidebar, driven by the
same `semacli.ini` as the `sem` CLI (ken #1131).

- **Running**: waiting / starting / running / stopping tasks, oldest first,
  with live run time. A badge on the view shows how many are running.
- **Finished**: the most recent success / error / stopped tasks, with run
  time and age.
- **Task detail**: click a task to open a read-only log document: status,
  template, limit, commit, origin (schedule or user), timestamps, URL, then
  the raw ansible output (ANSI colours stripped). Output lines and status
  stream in while the task runs.
- **Stop**: the stop button (or the context menu) on a running task, after a
  confirmation. A task already `stopping` is offered a force stop.
- **Open in Semaphore**: the project history, or one task, in the browser.

## Live updates

No polling (ken #1373). The extension listens to Semaphore's own WebSocket,
`<url>/api/ws`, the feed the web UI uses: Semaphore pushes every status
change and every output line of the tasks the token's user may see. The
handshake carries the same Bearer token as the REST calls; a reverse proxy
in front of Semaphore must relay WebSocket upgrades.

The REST API is only read:

- once when the feed connects, and again after each reconnection (to
  catch up on what happened while it was down);
- when a task detail document is opened, and once more when its task ends
  (the stored output is authoritative);
- when a task of a template never listed starts (to learn its name);
- on **Refresh**.

Semaphore announces a task when it starts, not while it is `waiting`
(queued): such a task shows up when it starts, or on Refresh.

If the feed drops, the view shows why and retries with back-off (1s up to
60s); the last state stays on screen meanwhile, and Refresh reloads it.

## Install

Each semacli release on GitHub attaches `semacli-vscode-<version>.vsix`:

```sh
gh release download semacli-<version> -R lduchosal/semacli -p '*.vsix'
code --install-extension semacli-vscode-<version>.vsix
```

## Configuration

Nothing to configure in VS Code: the extension reads `semacli.ini` like
`sem` does.

| Search order | |
|---|---|
| `semacli.ini` | in the workspace folder, then each parent folder |
| `~/.semacli.ini` | |
| `/usr/local/etc/semacli.ini` | |

- `[semaphore] url`, `project` (required: the project whose tasks are shown).
- `[auth] method = bearer_token | env_var` (`env_var`, default
  `SEMAPHORE_TOKEN`), or `[semaphore] bearer_token` without `[auth]`.
- `[settings] load_dotenv = true` loads the `.env` next to the ini (or
  `load_dotenv_file`). Variables already in the environment win. The
  extension never writes to the shared process environment.
- `[settings] timeout`, `verify_ssl`, `allow_http`: same secure defaults as
  the CLI (plain `http://` is refused unless `allow_http = true`). TLS uses
  the trust store VS Code provides to extensions (OS certificates, proxy
  settings), which covers `use_system_ca`.

The ini is re-read on every refresh (and on reconnection); a changed URL,
token, project or TLS setting restarts the live feed.

| Setting | Default | |
|---|---|---|
| `semacli.finishedLimit` | `50` | finished tasks shown (Semaphore returns the last 200) |

## Development

```sh
npm ci
npm run check      # biome lint + format, tsc --noEmit (JSDoc types), node --test with coverage gate
npm run package    # semacli-vscode-<version>.vsix
```

Plain JavaScript with `// @ts-check` + JSDoc, no build step, no runtime
dependency. `src/config.js`, `src/api.js` and `src/tasks.js` do not import
`vscode`. `src/extension.js` is tested against `test/vscode-stub.js`.
