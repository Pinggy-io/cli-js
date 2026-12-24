# Pinggy CLI E2E Tests

End-to-end tests that exercise the packaged `pkg` binary against real Pinggy free-tier tunnels. Each case spawns the CLI, waits for the tunnel to come up, then asserts behavior over the live HTTPS / TCP / UDP endpoint.

## Run

```bash
node test/e2e/run.cjs <path-to-binary> [case-name ...]
```

Examples:

```bash
node test/e2e/run.cjs out/pinggy-macos-arm64
node test/e2e/run.cjs out/pinggy-linux-x64
```

To run a subset, list case names after the binary. Names are the `name` field of each file in `cases/`, which matches the file name without `.cjs`. Cases run in suite order, not argument order. An unknown name exits with code 2 and prints the available names.

```bash
node test/e2e/run.cjs out/pinggy-macos-arm64 reconnect-limit
node test/e2e/run.cjs out/pinggy-macos-arm64 reconnect-limit ps-output
```

The runner exits non-zero on the first failure. A summary is printed at the end.

CI runs the same command across 6 platforms in `.github/workflows/e2e-test.yml`, with `PINGGY_E2E_SUITE=ci`.

## Suites

`PINGGY_E2E_SUITE` picks the suite. A case with no `suite` field runs in both.

| Suite | Runs |
|---|---|
| `full`, the default | The separate case for each behavior |
| `ci` | The 3 combined cases instead: 1 tunnel or 1 daemon goes through what several separate cases test, in less time |

| Combined case, `suite: 'ci'` | Separate cases it stands for, `suite: 'full'` |
|---|---|
| `http-options` | `headers`, `basic-auth`, `bearer-auth`, `whitelist-allow`, `https-only`, `debugger-ws`, `config-roundtrip` |
| `detached-lifecycle` | `start-background`, `detached-survives-cli-exit`, `restart`, `daemon-restart`, `clean-shutdown-clears-state` |
| `detached-pair` | `ps-output`, `reconnect-limit`, `libpinggy-log`, `crash-recovery-detached`, `stop-resolution` |

A combined case starts each error with the separate case to run, such as `[basic-auth]`. Naming a case on the command line runs it whatever its suite:

```bash
PINGGY_E2E_SUITE=ci node test/e2e/run.cjs out/pinggy-macos-arm64
node test/e2e/run.cjs out/pinggy-macos-arm64 basic-auth
```

A change to a separate case needs the same change in its combined case.

## What gets tested

### Daemon lifecycle

| Case | Verifies |
|---|---|
| `daemon-start-stop` | `pinggy daemon start` writes `daemon.json` with a live PID and reachable port. `pinggy daemon restart` with nothing running asks nothing and starts a daemon with a new PID. `--help` and a word after the verb leave the daemon alone. With `PINGGY_TERMINAL_HOST_PID` set to the daemon's PID, as in a device terminal, the restart goes on in a detached process, which logs to `daemon.log`. `pinggy daemon stop` removes the file and exits the PID. With no daemon, `pinggy daemon restart` starts one. |
| `daemon-restart` | `full` suite, live tunnels. With 2 tunnels running and no terminal, `daemon restart` exits 1 and names `-f`. With `-f`, the auto-start tunnel starts again under the same config ID, and the detached tunnel that is not auto-start stays stopped |
| `daemon-status` | `pinggy daemon status` reports PID/port matching `daemon.json` and uptime grows between calls |
| `daemon-stale-pid` | A pre-existing `daemon.json` with a dead PID is detected and removed on next status query |
| `daemon-ipc-mismatch` | A daemon whose `daemon.json` has no `ipcVersion`, as 0.5.0 to 0.5.6 write it, serves `ps`. A live daemon on an IPC version this build does not speak is refused: an older one with a restart hint, a newer one with an update hint; `daemon status` shows the warning. `daemon restart -f` refuses a daemon the Pinggy app runs |

`daemon-version-notice` and `daemon-previous-release` cover a daemon left on an older build. The 2nd one fails when the candidate refuses a daemon that speaks the candidate's oldest IPC version, and skips unless `PINGGY_E2E_PREVIOUS_BINARY` names the last release's binary.

### Updates

Against a local release server. `update-self` and half of `update-background` skip unless `PINGGY_E2E_NEXT_BINARY` names a build 1 patch version up. `e2e-test.yml` builds it.

`runUnderTerminal()` in `lib/updates.cjs` gives the binary a terminal. A binary outside the install location then asks whether to install itself and waits for the answer, so before each run the helper writes the `n` that `update.json` keeps for that file and version. If the question still shows, the case fails at once and prints it.

| Case | Verifies |
|---|---|
| `update-check` | `update --check` reports a newer, an unfinished and the same release, reads the strict parser, writes only its 2 fields. `daemon.json` holds `cliVersion` |
| `update-background` | A short command does not wait for the updater. A pipe and a daemon start start nothing. The swap finishes after the command exits, and the next start prints 1 `Updated` line |
| `update-self` | The release gate. The candidate updates itself to the next version, which then runs. Rollback works. A wrong checksum is refused |

### Config CRUD

| Case | Verifies |
|---|---|
| `config-save-list` | `config save <name> -l <port>` writes `<name>_<configId>.json` and `config list`/`show` surface it |
| `config-update` | `config update` mutates `tunnelConfig` and bumps `updatedAt` without changing `configId`/`createdAt` |
| `config-delete` | `config delete` removes the file. Second delete reports missing config |
| `config-name-validation` | Reserved names (`ps`), bad chars (`foo!bar`), and overlong names (>128) all exit nonzero with no file written |
| `config-auto-toggle` | `config auto`/`noauto` flip `autoStart` on disk. `config save --auto` sets it on create |

### IPC direct

| Case | Verifies |
|---|---|
| `ipc-http` | `GET /ping`, `GET /tunnels`, `GET /config/tunnel-logging`, `GET /logs/paths`, `POST /shutdown` over HTTP to the daemon port |
| `ipc-loglevel` | `POST /loglevel` persists to `daemon-config.json` and survives daemon restart |

### Log commands

| Case | Verifies |
|---|---|
| `logs-libpinggy` | `pinggy log path libpinggy` and `pinggy logs libpinggy` reach `libpinggy/libpinggy.log` with no daemon running. A tunnel log named `libpinggy` takes the name instead. |

### Legacy single-tunnel flags

| Case | Verifies |
|---|---|
| `serve` | `--serve <dir>` static file mode returns the expected HTML over the tunnel, and refuses `..%2f` paths to a file outside `<dir>` |
| `headers` | `a:` adds, `u:` updates, `r:` removes request headers. `x:xff` reaches the SDK config |
| `basic-auth` | `b:user:pass` returns 401 for no/wrong creds and 200 for correct |
| `bearer-auth` | `k:TOKEN` returns 401 without bearer and 200 with `Authorization: Bearer TOKEN` |
| `whitelist-allow` | `w:<runner-ip>/32` allows the runner. IP is parsed from the previous tunnel URL |
| `whitelist-deny` | `w:10.0.0.1/32` blocks the runner. Connection-level rejection accepted as denial |
| `https-only` | `x:https` rejects HTTP and serves HTTPS |
| `tcp` | `tcp@free.pinggy.io` exposes a real `tcp://host:port`. Echo roundtrip succeeds |
| `udp` | `udp@free.pinggy.io` exposes a real `udp://host:port`. Echo roundtrip succeeds |
| `haproxy-tcp` | `x:haproxy:v1` on a TCP tunnel prepends a `PROXY TCP4 ...` header to the local connection. Source IP matches the runner's public IP |
| `haproxy-non-tcp` | `x:haproxy:v1` on `http`/`udp`/`tls`/`tlstcp` exits nonzero with the TCP-only validation error, before any tunnel is attempted |
| `config-roundtrip` | `--saveconf` writes a file. A second run with `--conf` works |
| `debugger-ws` | `/introspec/websocket` emits a `{req, res}` frame for a tunneled request |

### Subcommand-driven tunnels (via daemon)

| Case | Verifies |
|---|---|
| `start-background` | `pinggy start <name> -b` creates a detached tunnel routed through the daemon. URL serves the echo backend. `pinggy stop <name>` removes it |
| `ps-output` | `pinggy ps` lists two detached tunnels with `running` status, names, and URLs |
| `stop-resolution` | `pinggy stop` resolves by exact name, by 8-char ID prefix, and reports clearly on miss |
| `restart` | `pinggy restart <name>` preserves `configId`, the tunnel re-enters `running` state, and the new URL is reachable |
| `reconnect-limit` | A plain `config save` stores the defaults `autoReconnect: true` and `maxReconnectAttempts: 0` (retry forever); `/tunnels` reports them back for the running tunnel. A saved config carrying its own limit (`3`) still runs with `0`, because the daemon forces it |
| `libpinggy-log` | With 2 tunnels running, libpinggy's lines are in `libpinggy/libpinggy.log` and in no tunnel log. `POST /config/tunnel-logging` stops them and resumes them without a tunnel restart |

### Foreground/detached lifecycle

| Case | Verifies |
|---|---|
| `foreground-grace-stops` | A foreground tunnel (no `-b`) reports `mode: "foreground"` in `/tunnels` and is absent from `daemon-state.json`. After SIGKILL of the owning CLI, the daemon stops the tunnel within the 5s grace period |
| `detached-survives-cli-exit` | A `-b` tunnel reports `mode: "detached"` in `/tunnels` and `daemon-state.json`. After 8s (well past the grace window) it is still running and still serves the echo backend |

### Pinggy Devices agent

| Case | Verifies |
|---|---|
| `device-agent-metrics` | `pinggy device connect --foreground` against a local fake dashboard socket sends the token header, answers `welcome` with `device/info`, then sends `device/metrics` on the 2 s cadence from `welcome`. `cpu_percent` is in `[0, 100]` and `memory_used_bytes` is below `memory_total_bytes` |
| `device-agent-revoked` | `pinggy device connect --foreground` against a local fake dashboard that answers the handshake, then sends `system/disconnect` `revoked` and closes with 4001. The CLI prints `Credential revoked` and exits 0 after 1 connection, with no reconnect inside the 8 s watch window |
| `device-agent-terminal` | Before the agent starts, the case leaves a node-pty runtime copy in the config dir, at the name binaries up to 0.6.6 used, whose `pty.node` is not the binary's. 0.6.6 left such a copy on linux-x64, with a `pty.node` that needs glibc 2.42. `pinggy device connect --foreground` against a local fake dashboard loads its own copy instead and advertises `terminal` in `hello`. It opens a shell on `terminal/open` (PowerShell on Windows), and returns the output of 1 command sent as `terminal/data` |

### Crash recovery & clean shutdown

| Case | Verifies |
|---|---|
| `clean-shutdown-clears-state` | `daemon-state.json` records the running tunnel, gets emptied on `pinggy stop`, and is deleted entirely on `daemon stop` |
| `crash-recovery-detached` | SIGKILL on the daemon PID leaves `daemon-state.json` populated. Next `daemon start` restores the detached tunnel by name |

## debugger-ws in detail

The web debugger (configured with `-L<port>:localhost:<port>`) exposes two endpoints on that local port:

- `GET /urls` — JSON list of active tunnel URLs
- `WS /introspec/websocket` — a stream that pushes one JSON frame per request/response pair flowing through the tunnel

The first is used elsewhere in the suite as a fallback liveness signal. This case is the only one that exercises the second. The TUI subscribes to the same WebSocket to render its live request log, so a regression here would ship a CLI whose tunnels work but whose TUI never updates.

The case:

1. Starts an HTTP echo backend.
2. Spawns the CLI with a normal HTTP tunnel and `-L<port>:localhost:<port>`.
3. Opens a WebSocket to `ws://<host>:<port>/introspec/websocket`. Tries `localhost`, `127.0.0.1`, `[::1]` in turn so the test does not care which loopback the SDK happens to bind.
4. Makes one HTTPS request through the tunnel.
5. Polls the WebSocket message buffer for up to 15 s waiting for a frame where `f.req || f.res` is truthy.
6. Fails with a diagnostic dump of received frames if nothing matching arrives.

The frame schema (`{req: {key, method, uri}, res: {key, status}}`, defined in `src/tui/blessed/webDebuggerConnection.ts`) is matched loosely. The test asserts that *some* recognisable frame arrives rather than pinning every field, so harmless schema additions do not break it.

## Layout

```
test/e2e/
  run.cjs                  # entry: arg parsing, case registry, main loop
  echo-http.cjs            # HTTP backend that echoes request as JSON
  echo-tcp.cjs             # raw TCP echo backend
  echo-udp.cjs             # UDP datagram echo backend
  lib/
    cli.cjs                # process lifecycle, log/URL tunnel detection
    sandbox.cjs            # per-suite HOME/XDG/APPDATA env override
    daemon.cjs             # daemon fixture, IPC client, subcommand runner
    framework.cjs          # state, runCase, withTunnel, withEcho, buildArgs, helpers
  cases/<case-name>.cjs    # one file per test case
```

The `lib/cli.cjs` module spawns the binary, watches the log file for `Tunnel started {...,"urls":[...]}`, and falls back to `/urls` polling. Cross-platform process termination uses `taskkill /T /F` on Windows and `SIGTERM` then `SIGKILL` on Unix.

The `lib/sandbox.cjs` module redirects every spawned CLI's view of the user's home and config directories into a per-suite tmp tree (`$workDir/home`). It overrides `HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `APPDATA`, `LOCALAPPDATA` so the daemon writes `daemon.json`, `daemon-state.json`, saved configs, and logs into the sandbox instead of the developer's real `~/.config/pinggy/`.

The `lib/daemon.cjs` module exposes the daemon fixture used by all subcommand-driven tests:

- `startDaemon()` runs `pinggy daemon start` and waits for `daemon.json` to appear with a live PID.
- `stopDaemon()` runs `pinggy daemon stop`, polls for the PID to exit, and force-kills on timeout.
- `restartDaemon(args, oldPid, { env, reported })` runs a `daemon restart` command line and returns the new `daemon.json`. It throws unless the command exits 0 and prints `reported`, a daemon with another PID runs, and the old PID exits.
- `expectRestartRefused()` runs `daemon restart` with no terminal and no `-f`. It throws unless the command exits non-zero, names `-f`, and leaves the daemon running.
- `runSubcommand(args, opts)` spawns a one-shot CLI invocation, captures stdout/stderr (ANSI-stripped), and returns `{code, stdout, stderr, combined}`.
- `ipcRequest(method, route, body)` is a tiny fetch wrapper bound to the daemon's HTTP port. Used by the `ipc-*` cases.
- `readDaemonInfo()`, `readDaemonState()`, `readDaemonConfig()` parse the JSON files the daemon writes.

The `lib/framework.cjs` module owns shared state (workdir, sandbox, debugger-port counter, public IP parsed from URL) and re-exports both the tunnel-flag helpers (`withTunnel`, `withEcho`, `buildArgs`) and the daemon helpers above so cases need only one require.

- `withTunnel({ name, build }, fn)` spawns the CLI with `buildArgs(build)`, waits for URLs, calls `fn({ urls, dbg, log })`, kills the process on exit.
- `withEcho(kind, fn)` starts an HTTP / TCP / UDP echo backend, calls `fn(echo)`, stops the backend.
- `buildArgs({...})` constructs SSH-style invocations: `-R0:localhost:<port> -L<dbg>:localhost:<dbg> [type@]free.pinggy.io [extOpts...]`.
- `SkipCase` is an `Error` subclass. Throwing it from a case marks the case `SKIP` instead of `FAIL`.

## Add a new case


1. Create `cases/<name>.cjs`:

```js
const { withTunnel, withEcho, pickHttpsUrl } = require('../lib/framework.cjs');

module.exports = {
  name: '<name>',
  async run() {
    await withEcho('http', (echo) =>
      withTunnel(
        { name: '<name>', build: { localPort: echo.port, extOpts: ['<flag>'] } },
        async ({ urls }) => {
          const url = pickHttpsUrl(urls);
          // assertions...
        }
      )
    );
  },
};
```

```js
const cases = [
  // ...
  require('./cases/<name>.cjs'),
];
```

