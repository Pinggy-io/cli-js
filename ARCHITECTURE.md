x# Pinggy CLI Architecture

Reference for developers and AI agents working on the `@pinggy/cli` codebase. Covers the two-process daemon model, IPC, state, session ownership, and module layout introduced on the `feat/daemon` branch.

For domain language (Tunnel, Daemon, Client, Origin, Foreground mode, etc.) see `CONTEXT.md`. For project rules and English style see `CLAUDE.md`. This file documents how the pieces fit together.

## 1. The two-process model

The `pinggy` binary has three execution modes, dispatched in `src/main.ts`:

| Mode                 | Trigger                          | Entry                                                           | Purpose                                                                                                                     |
| -------------------- | -------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Daemon child         | `--_daemon-child` flag         | `runDaemonChild()` in `src/daemon/daemonChild.ts`           | Long-running background process. Owns the `TunnelManager` and the SDK.                                                    |
| Subcommand           | First arg in `SUBCOMMANDS` set | `handleSubcommand()` in `src/cli/subcommands.ts`            | Short-lived CLI invocation:`config`, `start`, `stop`, `ps`, `attach`, `daemon`, `logs`, `log`, `restart`, `device`, `devices`, which prints the new spelling, `update`, and `autostart`. |
| Update child         | `--_update-child` flag         | `runUpdateChild()` in `src/update/updateChild.ts`            | Short-lived detached process. Checks for a release, downloads it, swaps it in. See section 20.                            |
| Legacy single-tunnel | No subcommand, has flags         | `buildAndStartTunnel()` in `src/cli/buildAndStartTunnel.ts` | Backwards-compatible single-shot tunnel for flags like `-l 3000` or `-R0:...`.                                          |

The CLI never opens an SDK tunnel itself. Every tunnel is created inside the daemon. CLI processes talk to the daemon over HTTP + WebSocket on `127.0.0.1`.

`pinggy device` is the exception. By default the daemon runs the device agent, so it outlives the terminal. With `--foreground` it runs inside the CLI process and talks to the dashboard directly. It reads the daemon's tunnel list, and it stops, restarts and starts tunnels when the dashboard asks. See section 17.

![1779362797675](image/ARCHITECTURE/1779362797675.png)

A given user has **one** daemon. Whichever client (CLI or App) finds no live daemon spawns one; later clients discover it via `daemon.json`.

## 2. Filesystem layout

State lives under `getPinggyConfigDir()` (`src/utils/configDir.ts`):

- Linux: `$XDG_CONFIG_HOME/pinggy` (default `~/.config/pinggy`)
- macOS: `~/.config/pinggy`
- Windows: `%APPDATA%/pinggy`

Logs live under `getPinggyLogDir()`:

- Linux: `$XDG_STATE_HOME/pinggy-cli/logs`
- macOS: `~/Library/Logs/Pinggy-CLI`
- Windows: `%LOCALAPPDATA%/Pinggy-CLI/Logs`

```
<configDir>/
├── daemon.json                  Daemon discovery: {pid, port, startedAt, bootId, ...}
├── daemon.lock                  Held by the running daemon: {pid, started_at, boot_id}
├── daemon-config.json           Persisted settings: log level, and the background device agent to start
├── daemon-state.json            Active tunnels, for crash recovery
├── device.json                  Device agent identity + token, mode 0600
├── update.json                  What the update checks found and which lines printed
├── update.lock                  Held by the 1 process replacing the binary: {pid, startedAt}
└── tunnels/
    └── <name>_<configId>.json   Saved tunnel configs (from `pinggy config save`)

<logDir>/
├── daemon.log                   Daemon process log (rolled)
├── update.log                   The last background update, overwritten each run
├── libpinggy/
│   └── libpinggy.log            libpinggy's lines for every tunnel (rolled at daemon start)
└── tunnels/
    └── <origin>__<name>__<tunnelId>.log   Per-tunnel logs (rolled 10MB×3)
```

Helpers live in `src/utils/configDir.ts`: `getDaemonInfoPath`, `getDaemonLogPath`, `getTunnelLogPath`, `getTunnelConfigDir`, `getDeviceConfigPath`.

## 3. Daemon discovery and spawn

Every CLI invocation that touches a tunnel asks one question first: is there a live daemon to talk to? `getDaemonInfo()` answers it by reading `daemon.json` and validating the recorded PID with `process.kill(pid, 0)`. Signal 0 never delivers anything; it just throws when the target process is gone, which is exactly the liveness probe we need. A missing file, malformed JSON, a dead PID, or a file from an earlier boot all collapse to the same result: return `null`. After a reboot, another process can have the old daemon's PID, so the boot check runs first. Only commands that start a tunnel (`pinggy start`, legacy `pinggy -l 3000`) then call `ensureDaemonRunning()` to spawn a fresh child. `ps`, `stop`, `restart`, `attach`, `logs` and `log` call `TunnelClient.connectIfRunning()` instead, which never spawns: a new daemon would start every auto-start tunnel. With no daemon, `ps` prints "No active tunnels. The daemon is not running.", `stop` prints "Nothing to stop.", and `restart` and `attach` name the `pinggy start` command when a saved config matches. `logs` and `log path` read the log files directly (`src/daemon/logPaths.ts`), and `log level` reads or writes `daemon-config.json`, which the next daemon starts with.

**The boot check** (`startedInEarlierBoot()`, `src/daemon/lifecycle/bootId.ts`) serves `daemon.json`, `daemon.lock` and `device-agent.json`. Each writer saves the OS boot ID: `/proc/sys/kernel/random/boot_id` on Linux, `/usr/sbin/sysctl -n kern.bootsessionuuid` on macOS. Each process reads it once. A record whose boot ID differs from this boot's comes from an earlier boot. A clock step leaves the ID alone. A record with no boot ID, written by an older version or on Windows, which gives none here, falls back to time: `startedAt` more than 60s before `Date.now() - os.uptime()`. `os.uptime()` ignores clock changes and `Date.now()` does not, so a forward clock step moves that boot time later. After a step bigger than the time from boot to the daemon's start plus 60s, the fallback takes a running daemon for one from an earlier boot. The CLI then deletes its `daemon.json`, every command reports no daemon while it runs, and the next spawn takes over `daemon.lock` and runs a 2nd daemon. The fallback ends once every record carries a boot ID and Windows reads one.

The spawn path is deliberately one-way. The CLI fires off a detached child with the `--_daemon-child` flag and then polls `daemon.json` until the child writes it. The poll budget is 8 seconds at 200ms intervals; a timeout almost always means the SDK failed to load inside the child, in which case the stderr captured from the spawned process is surfaced in the thrown error. Atomic writes of `daemon.json` (write to `.tmp`, then `fs.renameSync`) keep concurrent readers from ever seeing a half-written file.

```
   CLI starts
       │
       ▼
   getDaemonInfo()  ─── reads daemon.json
       │
       ├─ file missing            ──▶ return null
       ├─ malformed               ──▶ return null
       ├─ PID dead (kill -0 fails)──▶ unlink daemon.json, return null
       └─ PID alive               ──▶ return DaemonInfo
       │
       ▼
   has DaemonInfo? ─── yes ──▶ connect IPCClient(port)
       │
       no
       ▼
   startDaemon()
       │
       ├─ spawn detached child with --_daemon-child
       │    Unix: spawn(execPath, [argv[1], "--_daemon-child"], {detached, stdio: pipe-stderr})
       │    Windows: same + windowsHide:true
       │    Electron: calls ensuredaemon() which internally starts the daemon server if no daemon is there
       │    Host with setDaemonLauncher(): the launcher starts the daemon, then daemon.json is polled
       │
       ├─ child.unref()
       │
       └─ pollForDaemonInfo(8000ms, interval 200ms)
            │
            ├─ daemon.json appears   ──▶ return DaemonInfo
            ├─ child exits early     ──▶ throw with stderr
            └─ timeout               ──▶ throw "Daemon failed to start within timeout"
```

Implementation: `src/daemon/daemonManager.ts`. 

**A host can start the daemon itself.** `setDaemonLauncher(fn)` replaces both the detached spawn and the Electron in-process start: `ensureDaemonRunning()` awaits `fn`, then reads `daemon.json`. The Pinggy app uses it to run the daemon in a child process it supervises (`runDaemonChild({ host: DaemonHost.APP })` in an Electron utility process), so a crash or `exit(1)` in the native library ends that child and not the app. The app starts a new child, which restores the tunnels (section 8). `daemon.json` still says `host: "app"`, so the CLI treats it as before: `pinggy daemon stop` and `pinggy daemon restart` are refused, and a version mismatch points at the app. With no launcher set, an Electron host still gets the in-process daemon. After its child exits, the host calls `removeDeadDaemonFiles(pid)`: `daemon.json` and `daemon.lock` would otherwise name a dead PID until the next daemon starts.

The `daemon.json` check only stops the CLI from spawning a child. 2 CLIs started at the same moment can both find no `daemon.json` and both spawn one, and systemd and launchd run `--_daemon-child` with no check at all. So the daemon itself takes `daemon.lock` (`src/daemon/lifecycle/daemonLock.ts`) before it opens its IPC port. The file is created with the `wx` flag, so only 1 process creates it. A daemon that finds a live holder exits 0, or throws when the app hosts it in-process. Exit code 0 keeps systemd's `Restart=on-failure` from starting it again. The spawning CLI keeps polling after a child exits 0, and gets the winner's `daemon.json`. A lock is stale when its PID is dead (`process.kill(pid, 0)` throws `ESRCH`), when it comes from an earlier boot (the PID may name another process now, see "The boot check" in section 3), or when it is unreadable and older than 10s (a crash between create and write). The next daemon deletes a stale lock and creates its own. 2 daemons that find the same stale lock at the same moment can both take it. `EPERM` counts as alive: the service task runs without admin rights, and gets `EPERM` for a daemon started from an Administrator shell. Treating that as dead started a 2nd daemon on Windows. The daemon deletes `daemon.lock` and `daemon.json` on exit only when they hold its own PID.

The CLI keeps its `daemon.json` check. It reads the port from that file anyway, and it skips a process start when a daemon already runs.

**IPC versions.** `daemon.json` and `GET /ping` carry 2 numbers from `src/daemon/ipc/ipcRoutes.ts`: `ipcVersion`, the oldest IPC version the daemon speaks (`MIN_IPC_VERSION`), and `ipcMaxVersion`, the newest (`IPC_VERSION`). `isIpcCompatible()` in `daemonManager.ts` accepts a daemon when its range and this build's overlap. `ensureDaemonRunning()`, `daemon status`, `daemon restart`, the device agent and the updater all use it.

- A daemon from 0.5.0 to 0.5.6 writes no `ipcVersion`. It serves the same routes as v1, so it counts as v1. The Pinggy app up to 1.3.0 runs such a daemon. Before 0.7.3 the CLI read it as v0 and refused it, and so did every app from 1.3.1.
- A daemon before 0.7.3 writes no `ipcMaxVersion`. Its newest version is its `ipcVersion`.
- Releases 0.5.7 to 0.7.2, and the apps that bundle them, accept a daemon only when `ipcVersion` is exactly 1. So `ipcVersion` stays 1 while the daemon serves the v1 routes.
- A new route or a new optional field needs no bump. A client tells an older daemon by its 404, as `olderDaemonMessage()` in `src/devices/backgroundAgent.ts` does. `src/_tests_/daemonIpcVersion.test.ts` lists every v1 route and fails when one goes.
- An incompatible change raises `IPC_VERSION` and keeps the old protocol working. Raising `MIN_IPC_VERSION` drops the old protocol: every CLI and app that speaks only it then refuses the daemon, and the daemon refuses nothing, since only clients check.
- The mismatch message names the side to change. An older daemon gets `pinggy daemon restart`, or "Update or restart the Pinggy app" when the app runs it. A newer daemon gets `pinggy update`: a restart from the older copy would start a daemon that the newer CLI or app refuses.

**Restart.** `pinggy daemon restart` (`src/cli/subcommand/handlers/daemonRestart.ts`) is a stop, then a start:

1. A daemon the Pinggy app runs is refused with exit 1. `stop` refuses it too, with exit 0.
2. Unless `-f` is given, it reads `GET /tunnels`, the auto-start configs and the device agent. When a tunnel or the agent runs, it lists each tunnel with whether it starts again (a `config auto` match on config ID), notes a foreground tunnel's terminal exits, lists the auto-start configs that do not run now, then asks `[y/N]`. With no terminal it exits 1 and names `-f`. With nothing running it asks nothing. Ctrl+C at the question exits 1 and restarts nothing (`askOrCancel()` in `prompts.ts`, which `device remove` and `autostart on` use too). `GET /tunnels` takes no IPC version, so a daemon from another version answers too. That daemon is not asked about its agent (`readBackgroundAgent()`), so the agent saved in `daemon-config.json` stands for it.
3. `daemonServiceOwner()` finds whether systemd's or launchd's process is the daemon. It runs before the stop: once the daemon exits, no service names its PID.
4. In a device terminal the daemon opened (`PINGGY_TERMINAL_HOST_PID` equals the daemon's PID, see section 17), the stop would kill this CLI with the terminal before it starts the next daemon. Under systemd the CLI is also in the unit's cgroup, and the unit sets no `KillMode`, so systemd kills it when the unit stops. So it prints that the restart goes on in the background, then hands off and exits 0. Under systemd, `queueSystemdRestart()` runs `systemctl --user restart --no-block pinggy`: SIGTERM runs the same cleanup as `/shutdown`. Otherwise `spawnDetachedPinggy()` starts `pinggy daemon restart -f` in its own session, or with no console on Windows, without the variable, and appends its output to `daemon.log`. That process runs steps 3, 5 and 6. A handoff that fails exits 1 with nothing stopped.
5. `stopDaemon()`, as `daemon stop` does. A clean stop deletes `daemon-state.json`, so detached tunnels that are not auto-start stay stopped. A daemon still alive after a failed stop ends the restart: a new daemon would find `daemon.lock` held and exit. A daemon that exited although a shutdown step failed counts as stopped.
6. With a service, `startDaemonService()` runs `systemctl --user start pinggy` or `launchctl kickstart gui/<uid>/io.pinggy.agent`, without `-k`, and `startDaemonWith()` polls `daemon.json` as for a host's launcher. A clean exit leaves the service stopped (`Restart=on-failure`, `KeepAlive` false), so this start never races the stop. `kickstart -k` and `systemctl restart` were not used: they send a signal, and the CLI would not see the old daemon exit first. A service command that fails, or a service start whose daemon writes no `daemon.json` within 8 s, falls back to `startDaemon()`. With no service, `startDaemon()` spawns the daemon.

With no daemon running, it starts one, as `daemon start` does. `ipcMismatchMessage()` and the version notice name `pinggy daemon restart`. The router (`handleDaemon()`) parses the flags once for every verb: `-h` prints the help, and a word after `start`, `stop`, `restart` or `status` exits 1 and names the tunnel command (`daemonVerbArgumentError()`).

## 4. Daemon child startup sequence

`runDaemonChild()` runs once per daemon lifetime, inside the spawned child process. The step order matters: signal handlers must register before any work that could throw, the IPC port must be open before `daemon.json` is written, and crash recovery must run before auto-start so a restored tunnel never races a freshly-spawned auto-start one.

`runDaemonChild()` in `src/daemon/daemonChild.ts`:

```
1. ensurePinggyConfigDir(), ensurePinggyLogDir()
2. Configure winston logger → file: daemon.log, stdout: false
2a. acquireDaemonLock(): another live daemon holds daemon.lock → exit 0
3. Create TunnelManager singleton
4. Create IPCServer (HTTP + WS, port not yet bound)
5. Create SessionTracker, wire onSessionDisconnect
6. Register signal handlers: SIGTERM, SIGINT, uncaughtException
7. ipcServer.listen() → returns OS-assigned port
8. Write daemon.json atomically (write to .tmp, rename)
9. restoreCrashedTunnels() — replay detached tunnels from daemon-state.json, all at the same time
10. Start auto-start tunnels (getAutoStartConfigs()) at the same time, unless the host passed skipAutoStart
10a. startSavedDeviceAgent(): the background device agent saved in daemon-config.json
10b. Register the exit handler. A start that failed must not run cleanup(): it would delete the crash state
11. Log "Daemon ready"


```

Step 8 is the contract the rest of the system depends on: once `daemon.json` exists with a live PID, the IPC server is already accepting connections. CLIs that read the file can immediately POST or open a WebSocket; there is no "warming up" window. Steps 9 and 10 may take time when the Pinggy edge is slow, so "Daemon ready" only means the daemon is reachable, not that every tunnel is live. Callers that need tunnel readiness must poll `/tunnels` or subscribe to `url_ready` over the WebSocket.

## 5. IPC: HTTP routes

HTTP carries every request/response operation: start, stop, list, restart, log management, shutdown. The transport is plain `http` on `127.0.0.1` with an OS-assigned port. Loopback isolation is the security boundary; there is no auth on these routes, so binding anywhere other than `127.0.0.1` is unsafe.

Server: `src/daemon/ipcServer.ts`. Client: `src/daemon/ipcClient.ts`. Public facade: `src/daemon/tunnelClient.ts`.

| Method | Path                                                        | Purpose                                         |
| ------ | ----------------------------------------------------------- | ----------------------------------------------- |
| GET    | `/ping`                                                   | Health + uptime                                 |
| GET    | `/tunnels`                                                | List V2                                         |
| GET    | `/tunnels/:id`                                            | Get one                                         |
| POST   | `/tunnels/start`                                          | Start by saved-config name                      |
| POST   | `/tunnels/start-config`                                   | Start with inline V2 config                     |
| POST   | `/tunnels/stop`                                           | `{tunnelid}`                                  |
| POST   | `/tunnels/restart`                                        | `{tunnelid}`                                  |
| GET    | `/tunnels-v1`                                             | List V1 (compat)                                |
| POST   | `/tunnels/start-v1`                                       | V1 start (used by remote management)            |
| POST   | `/tunnels/update-config`                                  | V1 update                                       |
| POST   | `/tunnels/update-config-v2`                               | V2 update                                       |
| POST   | `/tunnels/remove-stopped`                                 | Remove a stopped tunnel by tunnelid or configId |
| GET    | `/loglevel`, POST `/loglevel`                           | Daemon-wide log level                           |
| GET    | `/config/tunnel-logging`, POST `/config/tunnel-logging` | Tunnel logging toggle                           |
| GET    | `/logs/paths`                                             | All tunnel log file paths + running flags       |
| GET    | `/logs/resolve?q=`                                        | Resolve a name/id/configId to a log path        |
| POST   | `/shutdown`                                               | Graceful shutdown                               |
| GET    | `/device`                                                 | The background device agent's status |
| POST   | `/device/start`                                           | Start the device agent on `device.json`         |
| POST   | `/device/stop`                                            | Stop the device agent                           |

Conventions:

- The 3 `/device` routes read no request field. The agent's token and server come from `device.json`, never from IPC: any local user can reach this port, and a route that took a token would let another user point this user's shell at their own account. `DeviceAgentStatus` never carries the token. See section 17, Background mode.

- Every request sets `X-Pinggy-Origin: app|cli|remote|device` (defaulted in `parseOrigin()` to `cli`). Stored on the tunnel and used in log filenames.
- V2 is the canonical shape. V1 routes (`/tunnels-v1`, `/tunnels/start-v1`, `/tunnels/update-config`) exist for remote management payloads that still use the older schema. New code should target V2.
- `start` is idempotent on `configId`. If a tunnel with the same `configId` is already running, the daemon returns `ErrorResponse{code: TunnelAlreadyRunningError}` and the CLI prints the existing state instead of starting a duplicate.
- A successful operation returns its typed response with HTTP 200. An expected application-level failure returns `ErrorResponse` JSON, still with HTTP 200; the route handled the request, the operation just failed. Non-200 means a transport-level problem (daemon died mid-request, port in use after spawn, etc.) and surfaces as a thrown error in `IPCClient`.
- The `mode` field (added to `start`, `start-config`, `start-v1`) tells `trackIPCTunnelStart` whether to persist the tunnel to `daemon-state.json`. Foreground tunnels are not persisted; detached tunnels are. The default is `"detached"`, which is what remote management and `DaemonTunnelHandler` rely on.

## 6. IPC: WebSocket event stream

Path: `ws://127.0.0.1:<port>/ws`. Schema in `src/daemon/wsProtocol.ts`.

Client → Daemon:

```
{ type: "subscribe",   tunnelId: "...", mode: "foreground" | "detached" }
{ type: "unsubscribe", tunnelId: "..." }
```

Daemon → Client (always wrapped in a `tunnel_event`):

```
{
  type: "tunnel_event",
  tunnelId: "...",
  event: "url_ready" | "stats" | "disconnect" | "reconnecting" | "reconnected"
       | "reconnection_failed" | "error" | "stopped" | "will_reconnect"
       | "worker_error" | "subscribed" | "error_response",
  payload: { ... }
}
```

On `subscribe`, the daemon registers a fan-out of listeners against `TunnelManager` for the tunnel and remembers their listener IDs on the session. On `unsubscribe` or session close, every listener is deregistered. See `handleSubscribe`, `deregisterListeners`, `cleanupSession` in `ipcServer.ts`.

```
Subscribe sequence:

  CLI                          Daemon                       TunnelManager
   │  ws.send(subscribe)          │                                │
   ├──────────────────────────────▶                                │
   │                              │ registerStatsListener          │
   │                              ├───────────────────────────────▶│
   │                              │ registerDisconnectListener     │
   │                              ├───────────────────────────────▶│
   │                              │ (… 7 more listeners)           │
   │                              │                                │
   │                              │ commit subscription            │
   │                              │ sessionTracker.attach(tid, sid, mode)
   │  tunnel_event "subscribed"   │                                │
   ◀──────────────────────────────┤                                │
   │                              │   stats fired ◀────────────────│
   │  tunnel_event "stats"        │                                │
   ◀──────────────────────────────┤                                │
```

The CLI side dispatches each `tunnel_event` to user-registered callbacks via `TunnelClient.handleWsMessage`. Callbacks are stored per event type in arrays (`callbacks.stats`, `callbacks.disconnect`, etc.)

## 7. Foreground vs detached: SessionTracker

`SessionTracker` in `src/daemon/sessionTracker.ts` tracks ownership of each running tunnel.

```
ownership: Map<tunnelId, { sessionId, mode: "foreground" | "detached" }>
graceTimers: Map<tunnelId, NodeJS.Timeout>
```

State machine for a tunnel:

```
                     subscribe(mode="foreground")
       ┌──────────────────────────────────────────────┐
       │                                              ▼
   (no owner)                                  FOREGROUND
       │  ▲                                           │
       │  │                                           │ WS session disconnects
       │  │                                           ▼
       │  │                                    GRACE (5000ms)
       │  │     subscribe(mode="foreground")          │
       │  │   (another CLI re-attaches)               │
       │  │ ◀────────────────────────────────────────┤
       │  │                                           │ timer expires
       │  │                                           ▼
       │  └─────── manager.stopTunnel(tunnelId)  ◀────┘
       │
       │  subscribe(mode="detached")
       │  or remote-management start
       ▼
   DETACHED  (session disconnect has no effect)
       │
       │  /tunnels/stop or daemon shutdown
       ▼
   (removed)
```

Key invariants:

- Foreground tunnels die 5 seconds after their WS session disconnects if nobody re-attaches. Implemented as `startGraceTimer` → `killOrphanedTunnel` in `SessionTracker`.
- Detached tunnels are immune to session disconnect and persist in `daemon-state.json` for crash recovery.
- `attach(tunnelId, sessionId, mode)` cancels any pending grace timer for that tunnel.
- `pinggy attach <name|id>` opens a fresh foreground subscription; if the tunnel was in detached mode, the call still succeeds, the timer is not armed (mode stays foreground while subscribed).

## 8. Crash recovery

`src/daemon/stateStore.ts` writes `daemon-state.json` after every tunnel start/stop. The schema:

```ts
interface DaemonState {
  tunnels: DaemonStateTunnel[];   // {tunnelId, configId, name, origin, config, mode, startedAt}
  lastUpdated: string;
}
```

Two lifecycle paths:

- **Clean shutdown** (`/shutdown`, which `pinggy daemon stop` and `pinggy daemon restart` send, or a signal): `clearDaemonState()` deletes the file. Next daemon start sees nothing to recover.
- **Crash** (SIGKILL, OOM, panic): the file remains. Next daemon start calls `restoreCrashedTunnels()`, which restarts each `mode === "detached"` tunnel using the persisted config and stable `tunnelId` (so log files stay continuous). Foreground tunnels are not restored: there is no CLI to attach.

The tunnels are restored at the same time, not one after another. A start is about 2 s of waiting for the server, each tunnel has its own worker thread, and the daemon is not ready until the restore is done, so a serial restore cost 2 s of downtime per tunnel. Auto-start tunnels start at the same time for the same reason. Three things keep that safe: the state file can hold 2 entries for 1 config (a tunnel that exited by itself stays in it), so only the newest per config is restored; a tunnel that a stop request stopped while it was starting is not tracked again; and each tunnel handles its own failure.

A restore can be cut short by the next crash, and a host that restarts the daemon makes that likely. So `restoreCrashedTunnels()` first rewrites the file with every tunnel it will try, and a tunnel leaves the file only when its start fails or it is stopped. A crash during the restore leaves all of them for the next daemon. A tunnel that crashes the daemon every time it starts therefore crashes each new daemon; the host has to stop restarting (the Pinggy app gives up after 5 crashes in 10 minutes, and clears the file when it quits). `restorableTunnelCount()` tells a host whether a daemon that is gone crashed (tunnels left in the file) or was stopped (no file).

Auto-start tunnels are independent of crash recovery. They come from saved configs marked `autoStart: true` (`getAutoStartConfigs()`), not from the state file. `runDaemonChild({ skipAutoStart: true })` leaves them out: a host sets it when it restarts a daemon after a crash, so an auto-start tunnel the user had stopped stays stopped.

The background device agent is not in this file either. `deviceAgent` (`{startedAt, startedBy}`) in `daemon-config.json` survives a clean shutdown, so every daemon start runs the agent: after a crash, a `pinggy daemon stop` or `restart`, or a reboot with `pinggy autostart on`. See section 17.

## 9. Tunnel lifecycle end-to-end

Foreground start (`pinggy start <name>`):

```
 CLI: pinggy start my-tunnel
   │
   ▼
 subcommands.handleStart()
   ├─ resolveConfig("my-tunnel") → SavedTunnelConfig
   ├─ buildFinalConfig() with optional flag overrides
   └─ startForegroundViaDaemon(finalConfig)
        │
        ▼
   initClient() → new TunnelClient() → ensureDaemon()
        │  (spawns daemon if missing)
        ▼
   client.handleStartV2(finalConfig)            ── HTTP POST /tunnels/start-config
        │                                                 │
        │                                                 ▼
        │                                         IPCServer.handleStartV2
        │                                                 │
        │                                                 ▼
        │                                         TunnelManager.createTunnel + startTunnel
        │                                                 │
        │                                                 ▼
        │                                         attachTunnelLogger(tid, origin, name)
        │                                                 │
        │                                                 ▼
        │                                         SDK opens tunnel, returns urls
        │  TunnelResponseV2 ◀───────────────────── 200 OK
        ▼
   client.attach(tunnelId, "foreground")       ── WS subscribe
        │
        ▼
   connectTui()
        ├─ TTY available + !noTui  → blessed TUI
        └─ else                    → plain stdout
        │
        ▼
   await TUI exit / SIGINT
        │
        ▼
   client.handleStop(tunnelId)                  ── HTTP POST /tunnels/stop
   client.close()                               ── WS close
```

Background start adds `-b` flag → `startBackgroundTunnels()`. The CLI exits immediately after the daemon confirms start; the tunnel keeps running.

Attach (`pinggy attach <name|id>`):

```
 attachCommand.handleAttach()
   ├─ ensureDaemon()
   ├─ client.handleListV2()
   ├─ findTunnel(list, nameOrId)            (id exact, id prefix, name, configId)
   ├─ client.attach(tunnelId, "foreground")  (cancels detached grace timer? no, only foreground grace)
   └─ connectTui()
```

The first time a detached tunnel is attached, the SessionTracker entry flips to `foreground` while the WS session is open. When the TUI quits, the user can choose to stop the tunnel (default in `connectTui`'s `onExit`).

## 10. Components by directory

```
src/
├── main.ts                       Entry dispatch (daemon-child / subcommand / legacy)
├── index.ts                      Library exports for embedding in Electron
├── types.ts                      Shared types: TunnelStatus, FinalConfig, ErrorResponse, enums
├── logger.ts, logger/            Winston root + per-tunnel transport attach/detach
│
├── cli/                          Foreground CLI surface
│   ├── subcommands.ts            Router for `config|start|stop|ps|attach|daemon|logs|log|restart`
│   ├── startCli.ts               Foreground/background/multi/auto-start orchestration
│   ├── buildAndStartTunnel.ts    Legacy single-tunnel path
│   ├── buildConfig.ts            CLI flags + positionals → FinalConfig
│   ├── configStore.ts            Persisted saved-config CRUD
│   ├── daemonCommandsHandler.ts  `pinggy daemon start|stop|restart|status`, and the old service verbs
│   ├── daemonRestart.ts          `pinggy daemon restart`: the question, the stop, the start through a service
│   ├── attachCommand.ts          `pinggy attach`
│   ├── psCommand.ts              `pinggy ps`
│   ├── stopCommand.ts            `pinggy stop`
│   ├── restartCommand.ts         `pinggy restart`
│   ├── logCommand.ts, logsCommand.ts  `pinggy log`, `pinggy logs`
│   ├── options.ts, extendedOptions.ts, defaults.ts, help.ts
│
├── daemon/                       Daemon process + IPC
│   ├── daemonChild.ts            runDaemonChild() entry. Persistence, recovery, auto-start.
│   ├── daemonManager.ts          getDaemonInfo, startDaemon, stopDaemon (spawn/discovery)
│   ├── ipcServer.ts              HTTP + WS endpoints. Owns Routes map + WS sessions.
│   ├── ipcClient.ts              Raw HTTP wrapper (no WS). Internal to tunnelClient.ts only.
│   ├── tunnelClient.ts           PUBLIC facade. TunnelClient + DaemonTunnelHandler.
│   ├── wsProtocol.ts             ClientMessage, TunnelEvent, TunnelEventPayloadMap.
│   ├── sessionTracker.ts         Foreground/detached ownership + grace timer.
│   ├── stateStore.ts             daemon-state.json read/write/clear.
│   └── serviceInstaller.ts       systemd / launchd / Task Scheduler installers.
│
├── tunnel_manager/
│   └── TunnelManager.ts          Singleton wrapping @pinggy/pinggy SDK. Listener fanout.
│
├── devices/                      Device agent for `pinggy device` (CLI process, reads the daemon)
│   ├── deviceAgent.ts            Connect loop, frame dispatch, heartbeat timer
│   ├── deviceIdentity.ts         device.json read/write/clear, token masking
│   ├── envelope.ts               Versioned frame wrapper + channel/op constants
│   ├── device_schema.ts          Zod schemas for welcome, error, disconnect payloads
│   ├── tunnels/tunnelList.ts     device/tunnels: daemon poll, whitelist, change detection
│   ├── tunnels/tunnelActions.ts  tunnel/start, stop, restart, update against the daemon
│   └── login/                    `pinggy device login`: email sign-in over HTTPS, then the agent
│
├── remote_management/            Remote control via Pinggy management WS
│   ├── remoteManagement.ts       Connect/disconnect + state machine
│   ├── handler.ts                TunnelHandler interface + TunnelOperations impl
│   ├── remote_schema.ts          Zod schemas for V1 + V2 payloads
│   ├── websocket_handlers.ts, websocket_printer.ts
│
├── tui/                          Foreground UI
│   ├── blessed/                  blessed-based TUI for tunnels
│   ├── ink/                      React/Ink prototypes
│   └── spinner/                  Loading spinner widget
│
├── utils/                        Cross-cutting helpers
│   ├── configDir.ts              Per-OS config + log paths
│   ├── parseArgs.ts              CLI arg parser
│   ├── printer.ts                CLIPrinter singleton
│   ├── getFreePort.ts            Free local port for web debugger
│   ├── FileServer.ts             Static file serving
│   ├── fileShareConfig.ts        Reads a shared folder's config (file_share)
│   ├── shareFileServer.ts        A shared folder's file server: JSON list, zip, upload
│   ├── shareUploads.ts           A shared folder's all-or-nothing upload batches
│   └── htmlTemplates.ts          Built-in error pages
│
└── workers/
    ├── file_serve_worker.ts      Worker thread for --serve, and for a shared folder
    └── fileShareWorker.ts        A shared folder's run inside that worker
```

## 11. Key types

- `TunnelOrigin = "app" | "cli" | "remote" | "device"` (`src/tunnel_manager/TunnelManager.ts`). `device` is the device agent acting for the dashboard's device page. Set on every tunnel at creation; flows into log filenames.
- `ClientOrigin = "app" | "cli" | "remote" | "device"` (`src/daemon/ipcClient.ts`). Same values, used in the `X-Pinggy-Origin` header.
- `TunnelStateType` (`src/types.ts`): `idle | starting | running | live | closed | exited`.
- `FinalConfig` (`src/types.ts`): the SDK's `TunnelConfigurationV1` plus `conf?` and `saveconf?`. Used by `buildConfig.ts` and threaded through to the daemon.
- `TunnelResponseV2` (`src/remote_management/handler.ts`): `{tunnelid, remoteurls, tunnelconfig, status, stats, greetmsg?}`. The canonical wire shape.
- `DaemonInfo` (`src/daemon/lifecycle/daemonChild.ts`): `{pid, port, startedAt, host, ipcVersion, ipcMaxVersion, cliVersion, bootId}`. The contents of `daemon.json`.
- `DaemonStateTunnel` (`src/daemon/stateStore.ts`): `{tunnelId, configId, name, origin, config, mode, startedAt}`. Crash recovery row.

## 12. Singletons and listener maps

The daemon process holds these singletons:

- `TunnelManager.getInstance()`. Wraps the SDK. Holds `Map<tunnelId, ManagedTunnel>`. All tunnel state lives here.
- `logger` (winston). Global root logger. Per-tunnel `File` transports are added/removed by `attachTunnelLogger` / `detachTunnelLogger` in `src/logger/tunnelLogger.ts`, gated by `isTunnelLoggingEnabled()`.
- `CLIPrinter`. Only used by CLI process for foreground output. Daemon does not print to stdout.

Listener registration pattern (used by TunnelManager and propagated by IPCServer):

```ts
Map<tunnelId, Map<listenerId, (...) => void>>
```

Register returns a `listenerId`; deregister takes it back. The IPCServer remembers `${type}:${listenerId}` strings in `session.listenerIds.get(tunnelId)` so a session can deregister everything cleanly on close.

## 13. Origin tagging and log file naming

When a tunnel is created, the IPCServer reads the `X-Pinggy-Origin` header and passes it to `TunnelManager.createTunnel(config, origin)`. The origin is stored on `ManagedTunnel.origin` and is used by `getTunnelLogPath(tunnelId, origin, name)`:

```
<origin>__<name>__<tunnelId>.log     when name present
<origin>__<tunnelId>.log             when nameless
```

Example: `cli__my-api__abc123.log`, `app__1700000000_xyz789.log`, `remote__staging__def456.log`.

This is how a shared daemon distinguishes tunnels from different clients on disk. The log viewers in the desktop app filter by the origin prefix.

## 14. Logging architecture

Four log artifacts:

| Log             | Writer                                | Path                                                  | Lifetime                      |
| --------------- | ------------------------------------- | ----------------------------------------------------- | ----------------------------- |
| Application log | Electron host via `electron-log`    | `<userData>/logs/`                                  | Persistent, rolled            |
| Daemon log      | winston root inside daemon            | `<logDir>/daemon.log`                               | Persistent, rolled            |
| Tunnel log      | winston `File` transport per tunnel, plus the SDK worker's own lines | `<logDir>/tunnels/<origin>__<name>__<tunnelId>.log` | While tunnel runs (10MB × 3) |
| libpinggy log   | libpinggy, for every tunnel           | `<logDir>/libpinggy/libpinggy.log`                  | Persistent, rolled at daemon start |

libpinggy has one log file per process, not per tunnel, and whoever sets its path last gets the lines of every tunnel. So `setNativeLogging()` in `src/logger/nativeLog.ts` sets the path once, from the main thread, the first time logging is on, and tunnels are created with `libpinggyLogPath: null`. libpinggy keeps the file open, so it rotates only before that first open. libpinggy has no log level at runtime, only on or off; a release build writes DEBUG and above. `pinggy logs libpinggy` and `pinggy log path libpinggy` reach the file: `logLookup.ts` answers with it when no tunnel or saved config has that name, without asking the daemon.

Toggle: `POST /config/tunnel-logging` covers all per-tunnel output. Off detaches every per-tunnel transport, turns libpinggy logging off, and tells each running worker to stop writing; tunnels keep running. On turns libpinggy and the running workers back on at once, but does not re-attach the winston transport to running tunnels (it is recreated on the next tunnel start). A daemon starts with the toggle on.

CLI logs (the short-lived foreground process) go to stdout by default. The daemon log captures everything inside the long-running process.

## 15. Remote management integration

`src/remote_management/remoteManagement.ts` opens a WebSocket to Pinggy's management endpoint and forwards tunnel commands. The receiver implements `TunnelHandler`. Two implementations exist:

- `TunnelOperations` (`src/remote_management/handler.ts`). Direct, in-process. Used when remote management runs **inside the daemon** (not the default in CLI).
- `DaemonTunnelHandler` (`src/daemon/tunnelClient.ts`). Proxy. Forwards every `handleStart`, `handleStop`, etc. over HTTP to the daemon. Used when remote management runs **inside the CLI process** (the current default).

`TunnelClient.forRemoteManagement()` returns a `DaemonTunnelHandler` with `origin = "remote"`, so tunnels created via remote management are tagged distinctly and logged separately.

Same code path as user-typed subcommands: the daemon does not know or care that the request came from remote management.

## 16. Service installation (`pinggy autostart`)

`pinggy autostart on` writes a platform-specific boot entry and enables it. `pinggy autostart off` removes it and stops nothing. `pinggy device remove` removes it too. Code: `src/daemon/lifecycle/serviceInstaller.ts` (the entry), `src/devices/autostart.ts` (the command). `pinggy daemon service-install` and `service-uninstall`, the old names, print the new command and exit 1 (`renamedDaemonVerbMessage()`).

A restart brings the device back only when the boot entry and the saved agent (`deviceAgent` in `daemon-config.json`, section 17) both exist. `isAutostartOn()` checks both, for `autostart status` and the `Autostart` row of `pinggy device status`. `on` runs in this order, and a failed step writes no entry:

1. No `device.json`: refuse, naming `pinggy device login`.
2. `serviceInstallRefusal()`: the npm copy, or a binary that is not the installed one.
3. No saved agent: refuse while a `--foreground` agent runs. With no terminal, refuse and name `pinggy device start`. Otherwise ask "Start it now, and each time this computer starts? [Y/n]". Yes runs the `pinggy device start` path, which saves the agent.
4. An entry that already runs `serviceProgramPath()`: print "already on" and change nothing. `bootEntryProgram()` reads the program back from the unit, the plist or `schtasks /Query /XML`.
5. Write the entry and start it.

`off` never stops the daemon. Run from the dashboard's browser terminal, a stop would end that terminal and take the device offline. The device stays online until the next restart, and `pinggy device stop` takes it offline now.

- Linux: systemd user unit at `~/.config/systemd/user/pinggy.service`. `Type=simple`, runs `<binary> --_daemon-child` directly (no fork). `systemctl --user enable`, then `start`, which leaves a running unit alone. A user unit starts at sign-in, so `on` then runs `loginctl enable-linger <user>`, unless `loginctl show-user` reports `Linger=yes`. Lingering starts the user's units at boot, with nobody signed in. When the command fails, as on a system that wants an admin password for it, `on` prints the command and still exits 0. `off` runs `disable`, deletes the unit and runs `daemon-reload`, with no `stop`: systemd keeps a running unit whose file is gone until it exits. `off` leaves lingering on, because it belongs to the user and other units may need it.
- macOS: launchd `LaunchAgent` at `~/Library/LaunchAgents/io.pinggy.agent.plist`. Starts at sign-in. `on` runs `launchctl bootstrap gui/<uid>`, or `kickstart` without `-k` when the job is still loaded after an `off`, and never `bootout`, which would stop the job's daemon. `off` deletes the plist only: launchd keeps the job loaded until sign-out, and the next sign-in finds no plist.
- Windows: Task Scheduler task `PinggyDaemon`, created with `schtasks /Create` and no admin rights. Starts at sign-in. A logon trigger for the current user runs `<binary> daemon start`. `daemon start` spawns `--_daemon-child` detached with `windowsHide`, then exits. The task does not run `--_daemon-child` directly: `pinggy.exe` is a console program, so Task Scheduler opens a console window for it, and closing that window kills the daemon. The `daemon start` window shows for about 1s. `off` deletes the task and leaves the daemon running. A task created from an Administrator terminal keeps admin-only permissions, so a normal terminal cannot replace or delete it. When `schtasks` fails, the task exists, and `whoami /groups` shows no High or System integrity SID, pinggy tells the user to run the command from an Administrator terminal. It checks the SID, not the "Access is denied" text, because `schtasks` prints that text in the Windows language.

The entry stores the full path of the binary (`process.execPath`). If the user moves or deletes that file, the entry fails at login with no message. So `on` writes it only from the path the install scripts write: `%LOCALAPPDATA%\Pinggy\bin\pinggy.exe` on Windows, `~/.pinggy/bin/pinggy` on Linux and macOS (`installerBinaryPath()`). The scripts update the binary in place, so the stored path stays valid. From any other path it prints the install script command and exits 1. From an npm install it prints `npm uninstall -g pinggy` first, because the install script updates an npm copy with npm. The message names no paths, except when the installed copy exists: then it names that copy and the command to run with it, because a downloaded binary can install itself and then run `autostart on` in the same process. `PINGGY_SERVICE_ANY_LOCATION=1` skips the path check, for development and CI. It does not allow npm installs. `off` runs from any path. On Linux and macOS, `on` starts the service at once, and the service runs `--_daemon-child`. When a daemon already runs, for example after `pinggy device login`, the service's daemon finds `daemon.lock` held and exits 0, so 1 daemon and 1 device agent stay. On Windows the task runs `daemon start`, which finds the running daemon and exits. Changing the install directory in either script means changing `installerBinaryPath()` in the same commit.

A system service gives restart-on-failure and start-at-login. The plain daemon mode does not.

On macOS and Linux an installed binary sits behind the link `~/.pinggy/bin/pinggy` (section 20), so `serviceProgramPath()` stores the link. A versioned path would pin the service to 1 file that a later prune deletes.

## 17. Device agent (`pinggy device`)

The one long-lived surface that is not a tunnel. `pinggy device connect` enrols the machine with the Pinggy dashboard and holds 1 WebSocket open so the dashboard can show it as online. By default the daemon runs it (see Background mode below). With `--foreground` it runs in the CLI process. Code lives in `src/devices/`, entered from `src/cli/subcommand/handlers/deviceCommand.ts`. `pinggy device start` is the same verb as `connect`: `handleDevice()` sends both to `handleDeviceConnect()`, so everything below about `connect` holds for `start`.

**Email sign-in.** `pinggy device login` gets the device token without the dashboard: it asks for an email, `POST /backend/api/v1/device-agent/login/start` emails a 6-digit code, and the code prompt races a `poll` every few seconds under 1 `AbortController`. A right code (and the TOTP, with MFA on) answers the token once. The email also carries an Approve link: the CLI prints the `match_code` its page shows as `Device Code: <code>`, then `We have sent a 6-digit code to <email>.` and `Enter the code below or click the approve button in the email.` A poll collects a link's approval, and a typed code answered `pending` stops the prompt so the poll can. The CLI writes `device.json`, prints the device's browser link and its QR code (`createQrCodes`, shared with the TUI): a one-time sign-in link after a typed code, the plain device page after the emailed link. Then it runs the same agent. Code in `src/devices/login/`: `deviceLogin.ts` (the command; every dependency injected, so `src/_tests_/deviceLogin.test.ts` runs it with no dashboard or terminal), `loginApi.ts` (`fetch`, `buildDashboardHttpUrl`, the public client token), `login_schema.ts` (zod), `prompts.ts` (`readline/promises`, 1 interface per question, closed on answer or abort; every question starts with a cyan `→`, and the sign-in result with a green one, through `picocolors`; `askHidden` reads the authenticator code without showing it, since the code still works after it is typed and the open link asks for one). A stdin that is not a TTY stops at once and points at `connect --token`. The token is never printed.

**Install scripts.** `scripts/install/install.sh` (macOS, Linux, POSIX `sh`) and `scripts/install/install.ps1` (Windows PowerShell 5.1 and 7) install or update the binary, put `pinggy` on PATH with no sudo, then ask "Connect this device to Pinggy? [Y/n]". Enter or `y` runs `pinggy device login -b` by full path. `-b` is the default, and the scripts pass it so an older binary the user kept also runs the agent in its daemon. An answer starting with `n` prints the login command and exits 0, so the CLI is installed with no device. With no terminal, the scripts ask nothing and print the command. `install.sh` writes `~/.pinggy/bin/pinggy` and links `~/.local/bin/pinggy` to it, adding 1 marked block to the shell's rc file when `~/.local/bin` is not on PATH. `install.ps1` writes `%LOCALAPPDATA%\Pinggy\bin\pinggy.exe` and adds that directory to the user PATH. Both read the version to install from `https://pinggy.io/cli/version.json`, never from GitHub's `/releases/latest`. The website builds that file from `data/cli_releases.yaml`, and the release PR changes that list and both scripts in 1 commit, so the script and the binary come from 1 release. When pinggy.io does not answer, or the file has no `x.y.z` in its `version` field, the scripts exit 1 with a message that names the URL and `PINGGY_VERSION`. `PINGGY_VERSION` skips the request. The binary still downloads from the GitHub release. `install.sh` reads the field with `sed`, so the key stays `version` with a quoted value. Both read 3 things this repo owns: the release asset names, the `Pinggy CLI version: <x.y.z>` line, and the `--manage` and `-b` flags of `device login` and `connect`. A change to any of them changes both scripts in the same commit. `.github/workflows/website-cli-download-links-pr.yml` copies both, read at the release tag, to the website's `static/`, so pinggy.io serves `/install.sh` and `/install.ps1`. After `device login` or `connect` exits 0, both scripts ask "Start pinggy automatically when this computer starts? [Y/n]" and run `pinggy autostart on`. A script run with `PINGGY_VERSION` set to a release before `pinggy autostart` gets "Could not turn on autostart" there, and the install still succeeds. The question says "starts" for users. On macOS and Windows the service starts pinggy after the user signs in, not at boot. On Linux it starts at boot, because `on` turns on lingering. They skip the question when the service exists and runs the installed binary: `install.sh` looks for that binary's path in the launchd plist or the systemd unit file, `install.ps1` compares the command of the `PinggyDaemon` task (`Get-ScheduledTask`) with it. A service that runs any other binary gets the question, and `on` replaces it. `install.sh` also skips it on Linux with no systemd user manager. With no terminal, they print the `pinggy autostart on` command. They remove `DEVICE_AGENT_TOKEN` before the question. Renaming the task, the plist or the unit file changes both scripts in the same commit. Before each request the user waits on, both scripts print what it does: `Checking the latest version of Pinggy...` before `version.json`, and `Checking the latest version of pinggy on npm...` before `npm view`. Each request has a stall check and no limit on its total time. curl gets `--speed-limit 1 --speed-time 60`: it gives up when less than 1 byte per second arrives for 60 s. wget gets `--read-timeout=60 --tries=2`. The OS still ends a connection attempt with no answer, and curl a stalled TLS handshake after 5 min. Windows PowerShell 5.1 has no stall check, so `install.ps1` gives the version request `-TimeoutSec 60` and the binary download no limit. `install.sh` prints `Downloading pinggy <version> for <os>-<cpu>` and runs the download in the background. With a terminal on stderr, it rewrites 1 line each second, `  23.4 MB of 61.5 MB (38%)`. The total comes from the `Content-Length` of the 2xx response in the file curl writes with `-D`, since GitHub's redirect sends `Content-Length: 0` first. curl's own `--progress-bar` drew an unknown-size animation during that redirect, and drew 79 columns under `curl | sh`, which gives curl no terminal width. curl's errors go to a file and print after the line ends. wget shows the size with no total. `install.ps1` downloads with no progress line. After the install, before the sign-in, both scripts offer a daemon restart. They read `pid`, `host` and `cliVersion` from `daemon.json`. When the pid runs `--_daemon-child`, `host` is not `app`, and `cliVersion` differs from what the copy they sign in with prints, they ask "Restart it with <version>? [Y/n]". Yes restarts the daemon through the service that `daemonServiceOwner()` would find: `launchctl kickstart -k gui/<uid>/io.pinggy.agent` when launchd's process is the daemon, `systemctl --user restart pinggy` when systemd's is. Otherwise, and always on Windows, they run `pinggy daemon stop`, wait up to 10 s for the pid to end, and run `pinggy daemon start`. The restart runs without `DEVICE_AGENT_TOKEN`, because a daemon copies the environment of the command that starts it. Then they read `daemon.json` again and print `The pinggy daemon now runs <version>.` or the restart command. No, or no terminal, restarts nothing and prints the restart command. Tunnels started with `-b` or from the dashboard stop with the old daemon, because a clean stop deletes `daemon-state.json`. Auto-start tunnels and the device agent start again. `PINGGY_INSTALL_ONLY=1` skips the question. Lint with `shellcheck -s sh` and `PSScriptAnalyzer`.

**Which copy the scripts update.** Both scripts update the copy that the `pinggy` command runs in that terminal: `command -v pinggy` with every link resolved in `install.sh` (a `readlink` loop and `cd -P`, since macOS before 13 has no `realpath`), and the first `Get-Command pinggy` in `install.ps1`. No copy, or the scripts' own binary, gets the binary flow above. An npm copy is a real path under `<prefix>/lib/node_modules/pinggy/`, or on Windows a launcher folder that holds `node_modules\pinggy\package.json` and no junction there. The scripts update it with `npm install -g --prefix <prefix> pinggy@<version>`, with the version from `npm view pinggy version`, because npm publishes in a separate job. `--prefix` updates that copy even when the `npm` on PATH uses another global folder. The npm flow writes no binary and no PATH, signs in with npm's copy by full path (`pinggy.cmd` on Windows, since an execution policy can block `pinggy.ps1`), and skips the login service question with no message, because `pinggy autostart on` refuses the npm version. A broken npm copy, one that prints no `Pinggy CLI version:` line, gets "Reinstall it with npm? [Y/n]". On macOS and Linux, a folder the user cannot write stops the script with the `sudo npm install -g --prefix` command. On Windows, when the update fails while `%APPDATA%\pinggy\daemon.json` names a live process, `install.ps1` asks "pinggy is running. Stop it and all its tunnels, then retry? [Y/n]". With no terminal that answer is no. A program file the scripts did not install, such as a binary downloaded by hand, gets "Install the latest pinggy, <version>, to ~/.pinggy/bin/pinggy? [Y/n]". No signs in with that file and skips the login service question. A script file, one that starts with `#!` (`npm link`, pnpm, yarn, bun), stops the script with exit 1 and names the command's path. bun's Windows launcher is a `pinggy.exe` beside a `pinggy.bunx`, and counts as a script. `PINGGY_BINARY_URL` skips the check and installs that file.

**A downloaded binary installs itself.** `offerSelfInstall()` in `src/install/selfInstall.ts` runs in `main.ts` before the background update. A packaged binary that is not the installed copy (`UnixLayout` or `UnixPlainFile`, or on Windows any file in `%LOCALAPPDATA%\Pinggy\bin`) asks 1 question when stdin and stdout are terminals. With nothing installed, or when `pinggy` runs a copy it cannot remove (`npm link`, pnpm, yarn, bun, another binary): "Install this pinggy, X, to ~/.pinggy/bin/pinggy? [Y/n]". With the scripts' binary installed, whatever its version: "pinggy X is installed in ~/.pinggy/bin/pinggy. Replace it with this pinggy, Y? [Y/n]". When `pinggy` runs an npm copy, whatever its version: "pinggy X is installed with npm. Remove it, and install this pinggy, Y, to ~/.pinggy/bin/pinggy? [Y/n]". The versions are printed and never compared, so an older file can replace a newer install, and the same version asks again. `src/install/pinggyOnPath.ts` finds the copy with the scripts' npm rules and never counts the current folder. No question for `--version`, `--help` or `pinggy update`, under sudo, in a container, while `update.lock` is held, when `update.json` cannot be written, or for a file and version the user said `n` to (`declinedInstallPath`, `declinedInstallVersion`). Yes copies the install script the binary carries in `pkg.assets` to a private temp folder and runs it with `PINGGY_BINARY_URL` naming this file and `PINGGY_INSTALL_ONLY=1`, which ends the script after the install, with no sign-in and no PATH warning. So the files match the scripts' layout exactly. `install.ps1` runs through `iex`, so an execution policy that blocks script files does not block it. For an npm copy the binary installs first, then runs `npm uninstall -g --prefix <prefix> pinggy`, and prints the `sudo` command for a folder it cannot write. It prints the PATH warning itself, then runs the user's command in the same process. A daemon that command starts runs from the installed copy (`startDaemonFromInstalledBinary()`). The installed binary's version comes from its link target, with no process. A plain file's or the Windows binary's `--version` output is kept in `update.json` with the file's size and modified time. Ctrl+D answers nothing, and a failed install counts as `n`. A double-clicked `pinggy.exe` ends with "Press Enter to close.", and the Windows updater moves a remembered `n` to the new version when it replaces that file in place. In the scripts' own case 7, after `n`, sign-in runs the user's binary, which can ask its own question once.

**The token command.** The dashboard shows `curl -fsSL https://pinggy.io/install.sh | DEVICE_AGENT_TOKEN=<token> sh`, and `$env:DEVICE_AGENT_TOKEN='<token>'; irm https://pinggy.io/install.ps1 | iex` on Windows. With the variable set, both scripts still ask every update question, then run `pinggy device connect -b` by full path, with `--manage` when `PINGGY_MANAGE` is set. The token reaches the CLI in its environment, never on a command line, where `ps` would show it. `install.sh` gives `connect` `/dev/tty` as stdin when it has a terminal, so `connect` can ask the file access question (`device.json` below), and `/dev/null` otherwise. Never its own stdin, which under `curl | sh` holds the rest of the script. `install.ps1` leaves `connect` the console. `install.ps1` removes the variable in a `finally`, because `iex` runs in the user's own window. `handleDevice()` reads `DEVICE_AGENT_TOKEN` and deletes it from `process.env` before any verb runs, so no shell, daemon or other child inherits it (`takeEnvironmentToken()` in `deviceCommand.ts`). `connect` then picks the token from `--token`, else the variable, else `device.json`, and the server from `--manage`, else `dashboard.pinggy.io` for a token from the variable, else the server in `device.json` (`resolveConnectTarget()`). An empty variable counts as unset. A pinggy older than 0.6.2 ignores the variable, so a user who keeps one at the update question gets no connection.

The design lives in the `pinggy_backend` repo under `docs/pinggy-devices/`: `cli.md` is the CLI contract. The wire format is `src/devices/envelope.ts` and the zod schemas under `src/devices/`. This section records what the CLI implements today.

**With `--foreground` it runs in the CLI process.** The agent owns no tunnel. It reads the daemon: `getDaemonInfo()` for `daemon.json`, then `IPCClient.listTunnels()` for `GET /tunnels`, every 5 s, and `listSavedConfigs()` for the saved configs. Listing never starts a daemon, and it refuses a daemon whose `ipcVersion` differs, as `ensureDaemonRunning()` does. It also acts on the daemon when the dashboard asks (see Device tunnel actions below); only a start of a config may call `ensureDaemonRunning()`. `TunnelManager` and `TunnelClient` stay off this path. Killing the agent leaves running tunnels alone.

**It does not reuse `src/remote_management/`.** Remote management is a dashboard-driven tunnel controller keyed by an API key. A device is the machine itself, keyed by its own token, and the 2 sockets speak different protocols. The duplication is deliberate: the backend's do-not-touch list (`docs/pinggy-devices/must-not-change.txt`) names the remote-management files, and that loop keeps its fixed 5000 ms retry with no cap and no watchdog.

### Background mode

`pinggy device connect` and `pinggy device login` hand the agent to the daemon, as `pinggy start -b` hands it a tunnel, and exit once the device connects. This is the default. `--foreground` (`cliOptions.foreground`, hidden) keeps the agent in the CLI process. `-b` (`cliOptions.b`) still parses and changes nothing. `-b` with `--foreground` exits 1 before anything runs. Whoever hosts the daemon hosts the agent: the CLI's detached child, the boot entry `pinggy autostart on` writes, or the Pinggy app, whose in-process daemon runs the same `runDaemonChild()`. The app reaches it through `TunnelClient.getDeviceAgentStatus()`, `startDeviceAgent()` and `stopDeviceAgent()`.

**The token never goes over IPC.** `device.json` is the hand-off: the CLI writes it, the daemon reads it. The 3 `/device` routes (section 5) read no request field. A target that differs from `device.json` (another token, or another server) is checked first in the CLI with `startDeviceAgent(..., { verifyOnly: true })`: 1 attempt, ended at `welcome`, which writes `device.json` as the foreground agent does. A token the dashboard refuses never reaches the file or the daemon.

`connect`, in `src/devices/backgroundAgent.ts`:

1. `takeEnvironmentToken()` and `resolveConnectTarget()`, as in the foreground.
2. A target that differs from `device.json`: the verify above. A refusal prints it and exits 1.
3. `ensureDaemonRunning()`.
4. `POST /device/start`. An older daemon answers 404, and the CLI says to stop it, or to update the Pinggy app when the app hosts it (`olderDaemonMessage()`).
5. Print the commands that manage the device once the CLI exits: `pinggy device status`, `stop`, `connect` and `remove` (`MANAGE_COMMANDS`). Then print that the agent starts. A refusal in steps 3 or 4 prints only the refusal.
6. `GET /device` every 500 ms for up to 15 s. `connected` prints the device, the email, the device link and the log path. `stopped` prints `lastError` and exits 1. Still connecting leaves it to the daemon and exits 0.

`login` signs in as the foreground does, then runs steps 3 to 6 in place of `runAgent`. After a new sign-in, `runAgent` gets `signInShown`, and step 6 leaves out the email and the device link, which the sign-in already printed. `device stop` calls `POST /device/stop`. `device status` prints a `State` line first (`describeDeviceState()`). It reads `GET /device` once, and `device-agent.json`: `running` plus the daemon agent's connection state, `running, with --foreground in another terminal`, `stopped` when no agent runs or no daemon runs, or `unknown` when `daemon.json` names a daemon that `GET /device` cannot read (another IPC version, an older daemon, no answer). It adds a `Background` line from the same reading. `device remove` stops a running background agent before it deletes `device.json`. A `--foreground` `connect` or `login` refuses while `GET /device` reports a run: 2 agents on 1 credential refuse each other with `already_connected`.

**The foreground record** (`src/devices/foregroundAgent.ts`). The daemon cannot see an agent started with `--foreground`, so `runDeviceAgent()` writes `device-agent.json` (`{pid, started_at, boot_id}`) beside `device.json` while it runs, and deletes it on exit if it still names its own PID. The agent checks once a second that the file exists. `device remove` (`src/devices/removeDevice.ts`) first prints the device id, the background agent's state and the foreground record's PID, and asks "Remove this device from this machine? [y/N]". Only `y` or `yes` goes on. `-f`, the existing `cliOptions.force`, skips the question. With no TTY and no `-f`, it exits 1 and changes nothing. Then it deletes the file, waits up to 10 s for the PID to exit, and deletes `device.json`. Last it removes the boot entry (section 16), which the question names when one exists. An agent still running after that fails the remove with exit 1 and leaves `device.json` in place. No signal goes to the PID: a record left by a crash can name an unrelated process. `readForegroundAgent()` deletes a record whose PID is dead or that comes from an earlier boot (section 3, "The boot check"). `connect` and `login` refuse while a live record names another process, both in the default background start and with `--foreground`. The background start writes no record: the daemon's `GET /device` already reports it. `device status` adds a `Foreground` line.

**`DeviceAgentHost`** (`src/daemon/deviceAgentHost.ts`) holds at most 1 run, built in `runDaemonChild()` once the IPC port is known. `start(origin)` reads `device.json`: none answers `DEVICE_NOT_ENROLLED`, a run on the same token and server is left alone, and a run on another is stopped before the new one starts. Start and stop run 1 at a time through 1 promise chain. A run that ends on its own (401, revoked, deleted, replaced) keeps why in `lastError`. The host saves the run in `daemon-config.json` through `saveDeviceAgent()`, and forgets it through `forgetDeviceAgent()` on a terminal outcome. A stop keeps it saved: `device stop` ends the current run only. `close()` on shutdown records nothing, so the run stays saved.

**Start with the daemon.** After the auto-start tunnels, `startSavedDeviceAgent()` in `runDaemonChild()` starts the saved agent with its `startedBy`. This runs on every daemon start, the way auto-start tunnels do, so the Pinggy app's in-process daemon starts it too. It skips the start while `device-agent.json` names a live foreground agent: 2 agents on 1 credential refuse each other with `already_connected`. The record stays for the next start. With no `device.json`, the start fails with `DEVICE_NOT_ENROLLED` and the record is deleted. Only `pinggy device remove` deletes the record from the CLI, before it deletes `device.json`. `pinggy device status` prints `Autostart on` only while the record and the boot entry (section 16) both exist: the record alone starts nothing after a reboot. A `--foreground` agent never writes it.

The daemon's run differs from the foreground one in 3 dependencies, passed through `DeviceAgentOptions`:

- **Reporter.** The loop prints nothing itself. It calls a `DeviceAgentReporter` (`src/devices/deviceAgentReporter.ts`). The foreground's `printingReporter` prints the same lines as before. The daemon's logs to `daemon.log` and keeps the latest state for `GET /device`, without the email.
- **Its own port.** `selfTunnelListSource(port)` and `selfTunnelActionDependencies(port)` reach the daemon that runs the agent, never `daemon.json` and never `ensureDaemonRunning()`. From inside a daemon, that call would spawn a 2nd daemon, or host a 2nd one in the app's process, whenever `daemon.json` goes missing.
- **`writeIdentityWhileOwned()`.** The daemon's run rewrites `device.json` on `welcome` only while the file holds its own token. A background `connect` with a new token writes the new credential, then asks the daemon to switch; an old run that reconnects in between must not write the old one back.

| Event | The background agent |
| --- | --- |
| The CLI that ran `connect` exits, or its terminal closes | Keeps running. The daemon is detached |
| Daemon crash | Starts again with the next daemon |
| `pinggy daemon stop`, or the Pinggy app quits | Stops. The socket closes with 1000 and every shell ends. Starts again with the next daemon |
| `pinggy daemon restart` | Stops, as for `stop`, and starts again with the new daemon |
| Reboot | Starts again when the daemon starts: at boot on Linux, at sign-in on macOS and Windows, with `pinggy autostart on` |
| `pinggy device stop` | Stops. Starts again with the next daemon |
| `pinggy device remove` | Stops, and the daemon never starts it again |
| A terminal outcome | Stops, with `lastError`, and stays stopped until the next `connect` or `login` |

**Inside the Pinggy app** `node-pty` resolves inside `app.asar`, where `spawn-helper` is not on real disk, and on macOS a spawn without its helper kills the process. `resolveNodePtyRoot()` copies the package out of an `.asar` archive the way it does out of a `pkg` snapshot, and `loadNodePty()` offers a terminal only when `hasExecutableSpawnHelper()` holds.

`IPC_VERSION` stays 1: the routes are additive, and an older daemon answers them with 404. Section 3, "IPC versions", has the rule.

### Modules

| File | Holds |
| --- | --- |
| `src/devices/envelope.ts` | The versioned frame wrapper. `request()`, `event()`, `parseEnvelope()`, channel and op constants |
| `src/devices/device_schema.ts` | Zod schemas for `welcome`, error, and `disconnect` payloads. Types for `hello`, `heartbeat`, `device/info`, `device/metrics`, and `device/tunnels` |
| `src/devices/deviceIdentity.ts` | `device.json` read, write, clear, and token masking. A write with no `file_manager` keeps the stored one for the same token |
| `src/devices/fileAccess.ts` | The file access question, `--files`, `fileAccessAllowed()` for the file handler, and the `Files` line of `device status` |
| `src/devices/deviceAgent.ts` | URL build, connect loop, frame dispatch, heartbeat and metrics timers. `startDeviceAgent()` returns a run with `stop()` and `done`; `runDeviceAgent()` is the foreground entry with the SIGINT handler |
| `src/devices/deviceAgentReporter.ts` | `DeviceAgentReporter`, the run's events. `printingReporter`: the foreground's terminal output. `printConnected()` |
| `src/devices/backgroundAgent.ts` | The CLI's half of the background agent: verify a new target, print the manage commands, start the daemon's agent, wait for `connected`. `device stop`, the `status` line, the stop before `remove`, the foreground refusal |
| `src/daemon/deviceAgentHost.ts` | `DeviceAgentHost`: the daemon's 1 run, behind the `/device` routes. `writeIdentityWhileOwned()` |
| `src/devices/collectors/systemInfo.ts` | `collectSystemInfo()`: the `device/info` payload |
| `src/devices/collectors/metrics.ts` | `createMetricsCollector()`: the `device/metrics` payload for 1 connection, with `cpu_percent` since the previous report |
| `src/devices/tunnels/tunnelList.ts` | `collectTunnelList()`: the `device/tunnels` payload, built from named fields of `GET /tunnels` and the saved configs. `startTunnelReporting()`: send at once, poll every 5 s, send only on change. `selfTunnelListSource(port)` for the daemon's own run |
| `src/devices/tunnels/tunnelActions.ts` | `handleTunnelAction()`: `tunnel/start`, `stop` and `restart` against the daemon, with the `device` origin, answered on the request's id and op. `selfTunnelActionDependencies(port)` for the daemon's own run |
| `src/devices/terminal/terminal_schema.ts` | Terminal ops, zod schemas for `open`, `close`, `ack`, `resize` and the `snapshot` request, `TerminalData`, `TerminalExit`, `TerminalHeld`, `TerminalContext`, `TerminalSnapshotPart`, refusal codes, grid clamp |
| `src/devices/terminal/terminalHandler.ts` | `TerminalHandler`: 1 per agent run, not per socket. `open` spawns and answers `opened`, output goes up as `data`, `ack` reopens the window, `close` kills, `resize` resizes, a shell exit sends `exit` then `close` up. `suspend`, `held`, `resumeAll` carry shells across a reconnect. While any shell is open, `pollShellContexts` reads the process table every 5 s and sends `context` on change, and `resumeAll` sends every shell's context again. `snapshot` answers a tab that attached with the shell's screen, in parts |
| `src/devices/terminal/screenMirror.ts` | `ScreenMirror`: 1 shell's screen, a headless xterm fed every bundle as it is sent, serialised on request. `isScreenMirrorSupported()`: both xterm packages load |
| `src/devices/terminal/flowWindow.ts` | `FlowWindow`: sent minus acked, in raw bytes, against the window from `welcome`. Closed means stop reading the pty |
| `src/devices/terminal/frameSplitter.ts` | `FrameSplitter`: bundles pty output into `data` frames at the raw cap derived from `max_frame_bytes`, or after `BUNDLE_MILLIS` |
| `src/devices/terminal/shellContext.ts` | Each shell's `cwd` and foreground program from the process table: `/proc` on Linux, `ps` and `lsof` on macOS, nothing on Windows. `programName()` keeps the first word, basename only, because a process can write its arguments into its own name. `ShellContextTracker` turns polls into `context` events, only on change |
| `src/devices/terminal/terminalHost.ts` | `PINGGY_TERMINAL_HOST_PID`: `shellEnvironment()` sets it for a new shell, `runsInTerminalOf()` reads it, `withoutTerminalHost()` drops it for a process that outlives the terminal |
| `src/devices/terminal/terminalRegistry.ts` | `TerminalRegistry`: terminal id to pty handle, with the per-device ceiling from `welcome` |
| `src/devices/terminal/ptySession.ts` | Lazy `node-pty` load, `isTerminalSupported()` (false unless the addon loads and, on macOS, `spawn-helper` can be exec'd), `spawnPty()`, the `spawn-helper` execute-bit repair, `signalForeground()` to the tty's foreground process group |
| `src/devices/terminal/nodePtyRuntime.ts` | `resolveNodePtyRoot()`: where `node-pty` loads from. Unpacks it onto real disk inside a `pkg` binary or an Electron `.asar` archive, into a directory named by the addon's hash. `hasExecutableSpawnHelper()`, true off macOS |
| `src/devices/terminal/shellAllowlist.ts` | `resolveShell()`: exact match against `/etc/shells`, or `powershell.exe` and `cmd.exe` on Windows |
| `src/devices/directLink/direct_schema.ts` | `direct` channel ops, zod schemas for `offer` and `candidate`, the SDP and candidate size caps, refusal codes |
| `src/devices/directLink/directLinkRuntime.ts` | Lazy `node-datachannel` load, `isDirectLinkSupported()` |
| `src/devices/directLink/directLinks.ts` | `DirectLinks`: 1 peer connection per `direct_link_id`. The answer, candidates both ways, early candidates held, the 60 s idle close, each data channel handed to the file handler by its label. `libraryIceServers()` |
| `src/devices/directLink/directLinkHandler.ts` | `DirectLinkHandler`: `ch: "direct"` frames, switched on and capped by `welcome` |
| `src/cli/subcommand/handlers/deviceCommand.ts` | The `login`, `connect`, `stop`, `status`, `remove` verbs, `--foreground` and `--files`. `refuseDevicesSpelling()` for the old spelling. `handleAutostart()` for `pinggy autostart` |
| `src/utils/helpMessages.ts` | `printDeviceHelp()`, `printAutostartHelp()` |

`Subcommand.Device` in `src/cli/configStore.ts` puts `device` in `SUBCOMMANDS` and `RESERVED_NAMES`, so no new saved tunnel config can be named `device`. `Subcommand.Autostart` does the same for `autostart`. `Subcommand.Devices` keeps the old spelling in both. `pinggy devices` prints `"pinggy devices" is now "pinggy device". Run: pinggy device <verb>` and exits 1. It names the verb only when it is 1 of the 5, else `--help`, and never repeats the other arguments, which can hold a token. Without it, `devices` would fall to legacy tunnel mode, where `--token` is the tunnel token, and a device token would reach the tunnel server.

### The envelope

Every frame, both directions:

```json
{"v": 1, "kind": "req|res|event", "ch": "system", "op": "hello",
 "id": "uuid on a req, empty on an event", "seq": 0, "ts": 1750000001, "payload": {}}
```

`ch` and `op` discriminate. `parseEnvelope()` returns `null` on anything unparseable instead of throwing, and an unknown `ch` or `op` is logged and ignored.

**Never close the socket over an unrecognised frame.** That single rule is what lets the dashboard ship a channel this build has never heard of, and what let the `terminal` channel arrive without a lockstep deploy. Any code path that throws on an unknown `ch` or `op` turns a forward-compatible protocol into one that needs lockstep deploys.

### Connect sequence

```
   agent                                                dashboard
     │ GET /backend/api/v1/device-agent/ws/connect            │
     │ X-Pinggy-Device-Token: <token>                         │
     ├───────────────────────────────────────────────────────▶│ 401 before the upgrade if the token is bad
     │ system/hello  {agent_version, os, hostname,            │
     │                capabilities: [tunnel, stats, terminal],│
     │                terminals: [shells still held]}         │
     ├───────────────────────────────────────────────────────▶│
     │ system/welcome {device_agent_id, accepted_proto,       │
     │                 heartbeat_interval_seconds, ...}       │
     │◀───────────────────────────────────────────────────────┤
     │ device.json written 0600                               │
     │ device/info {hostname, os, os_version, arch, ...}      │
     ├───────────────────────────────────────────────────────▶│ once
     │ device/metrics {cpu_percent, load_avg_*, memory_*}     │
     ├───────────────────────────────────────────────────────▶│ at once, then every stats_interval_seconds
     │ system/heartbeat {uptime_seconds}                      │
     ├───────────────────────────────────────────────────────▶│ every heartbeat_interval_seconds
```

The credential rides in `X-Pinggy-Device-Token`, not `Authorization`. The dashboard routes `Authorization: Bearer` by token length in `SecurityConfig`, and that path is off limits to this feature.

`welcome` answers `hello` whether or not the handshake succeeded. A refusal comes back on `welcome` too, with `{"error": {"code", "message"}}` as the payload, so the agent has exactly 1 branch to write.

On each `welcome` the agent prints "Connected as device <id>", then the owner's `email` and the device's `device_url` when `welcome` carries them (`printConnected()`). An older dashboard sends neither, and the agent prints only the id.

**Every cadence comes from `welcome`.** `heartbeat_interval_seconds` and `stats_interval_seconds` are server-assigned with no compiled-in fallback, so an operator retunes them without shipping a new agent. Add new ceilings there rather than inventing a second negotiation.

### Device info and metrics

After each `welcome` the agent sends `device/info` once, then starts `startMetricsReporting()`: 1 `device/metrics` frame at once, then 1 every `stats_interval_seconds`. Both timers stop when the socket settles, and a reading still sampling at that moment is dropped rather than sent late.

The collectors use Node's `os` module and nothing else. `systeminformation` and `node-os-utils` are out: a native addon may not load in the `node20` pkg binary. `node-pty` and `node-datachannel` are the 2 exceptions, because nothing built in allocates a pty or speaks WebRTC.

- `arch` is `os.machine()` (`x86_64`, `arm64`), not `os.arch()` (`x64`), so it matches `uname`.

### Device tunnels

After each `welcome` the agent also starts `startTunnelReporting()`: 1 `device/tunnels` frame at once, then a poll every 5 s that sends only when the list changed. Change detection compares the serialised list without `collected_at`; stats are not in the list, so traffic alone sends nothing. The poll stops when the socket settles, and a list still being read is dropped.

The list is a whitelist. Each tunnel row is built field by field: id, config id, name, state, error message (control characters dropped, 256 characters), public URLs, forwarding (`type` and `local_address`), mode, and 2 times. The token, basic auth, bearer tokens, header modifications, IP whitelist, server address, debugger address, `optional`, and stats stay on the machine. Saved configs send `config_id`, `name`, and `running` only. At most 50 tunnels and 100 saved configs, newest first, with `truncated`.

No daemon, or a dead pid in `daemon.json`, sends `daemon_running: false` with the saved configs still listed. A live daemon on another IPC version sends `daemon_unavailable_reason: "ipc_version_mismatch"` and is not asked; a live pid whose port does not answer sends `daemon_unreachable`.

### Device tunnel actions

`ch: "tunnel"` frames go to `handleTunnelAction()`. The dashboard sends 4 requests, and the agent answers each on its `id` and op with `{tunnel_id, state}`, `{config_id}` for a rewritten saved config, or an error. The agent advertises `tunnel_control` in `hello` for start, stop and restart, `tunnel_update` for update, and `saved_config_update` for an update of a saved config; a dashboard refuses an op to an agent without its capability.

| Request | Daemon route | Starts a daemon |
| --- | --- | --- |
| `stop {tunnel_id}` | `POST /tunnels/stop` | no |
| `restart {tunnel_id}` | `POST /tunnels/restart`, `noWait` | no |
| `start {tunnel_id}` | `POST /tunnels/restart`, `noWait`. The daemon keeps a stopped tunnel, and restart starts it under the same id | no |
| `start {source: "device", config_id}` | `POST /tunnels/start-config`, `noWait`, detached, with the saved config whose `configId` is exactly `config_id` | yes |
| `start {source: "dashboard", config}` | `POST /tunnels/start-config`, `noWait`, detached, after `TunnelConfigV1Schema` and with null fields dropped | yes |
| `update {source: "dashboard", config}` | `GET /tunnels` to find the tunnel whose `configId` is exactly the config's, then `POST /tunnels/update-config-v2`, `noWait`. None found is `tunnel_not_found`, and the daemon is not asked | no |
| `update {source: "device", config_id, config}` | None. The saved config whose `configId` is exactly `config_id` is rewritten through `upsertConfig()`, after `TunnelConfigV1Schema`, keeping its id, `autoStart` and `uiMetadata`. A new name must pass `validateNameStrict()` (`invalid_payload`) and be free (`saved_config_name_taken`). A tunnel already running the config keeps what it runs | no |

A restart, and an update of a running tunnel, keep the tunnel in `GET /tunnels` as `starting` until the new instance replaces the old one, so the `pollNow()` after the answer finds it. A failed rebuild leaves it `exited`, with the reason in `errormsg`. A 2nd restart or update during the rebuild answers `TUNNEL_WITH_ID_OR_CONFIG_ID_ALREADY_RUNNING`, which the agent turns into `tunnel_action_failed`.

Every call goes through an `IPCClient` with origin `device`. With no daemon, a stop, restart or dashboard update answers `tunnel_not_found`. The daemon's `TUNNEL_WITH_ID_OR_CONFIG_ID_NOT_FOUND` becomes `tunnel_not_found`; any other refusal, and any throw, becomes `tunnel_action_failed` with the message cleaned and cut to 256. The dashboard config holds a token: no log line carries a config or a payload, only the op, the ids and the outcome code. After each action the agent calls `pollNow()` on the tunnel reporting, so the changed list reaches the page at once instead of on the next 5 s poll; a `pollNow()` during a read in flight reads again when it ends.
- `cpu_percent` differences the idle and total ticks of `os.cpus()` between 2 readings. 1 reading is cumulative since boot and gives a flat, wrong number. Each report reads the ticks once and measures from the ticks the previous report ended on, so the window is the whole stats interval. The first report of a connection samples twice, 200 ms apart, and so does a report whose saved ticks did not move forward (`ticksMovedForward()`). Windows charges CPU time in clock ticks of about 15.6 ms: 200 ms on a 2-core VM holds about 25 ticks, and a lightly loaded VM often has 0 busy ticks among them, so a 200 ms window alone reads 0.0% there. Each connection gets a new collector, so the saved ticks never span time offline.
- `load_avg_1m`, `load_avg_5m`, `load_avg_15m` are `[0, 0, 0]` on Windows and are sent anyway, so the payload shape never varies by platform.
- `memory_used_bytes` is `totalmem - freemem`. On macOS that counts file cache as used.

The dashboard answers an unreadable payload with `invalid_payload` on the `device` channel. The agent ignores every non-`system` frame, so that answer is logged at debug and changes nothing.

### Shared folders (`file_share`)

The dashboard's MCP tool `file_share` opens a device folder on a new tunnel for an AI app, which lists, downloads and uploads with curl through the tunnel URL. The tunnel's password guards it. It arrives as a plain `start {source: "dashboard", config}`. The config carries 1 `http` rule to `localhost:0`, 1 `basicAuth` entry, and `optional` `{"serve": <folder>, "serveUpload": <bool>, "serveShare": true}`. `fileShareOf()` in `src/utils/fileShareConfig.ts` reads it: `serveShare: true`, a `serve` path, and a 1st rule to port 0 on `localhost`, `127.0.0.1` or `::1`. Only such a config gets the share file server. Every other `serve`, from `pinggy --serve` or the desktop app, keeps `FileServer.ts`, its start order and its warnings, unchanged. The agent advertises `file_share` in `hello`, always.

**The agent refuses first.** On a start, a restart and an update whose config is a shared folder, `handleTunnelAction()` answers `file_access_off` while `device.json` says no to file access, `path_not_found` when nothing is at the folder's path, and `not_a_directory` when it is a file. These are the file channel's codes. A restart or a start by `tunnel_id` reads the config from `GET /tunnels` first. A list that fails lets the action go on.

**The file server starts before the tunnel.** The SDK takes the forwarding when the instance is created, so `_createTunnelWithProcessedConfig()` starts the worker, waits up to 10 s for `started` and its port, and creates the instance with the 1st rule sent to `localhost:<port>`. `tunnelConfig` keeps `localhost:0`, and `getTunnelConfig()` reports it, so every start, restart and update gets a free port again, and an update that sends the listed config back keeps the folder. The worker listens on `127.0.0.1` port 0, then on `::1` at the same port (IPv4 only on a machine with no IPv6), and tries a new port when `::1` holds it. A config with no `basicAuth` throws "A shared folder needs a password." before any worker starts.

**Stop, restart and update.** A stop posts `stop` to the worker, which closes its listeners and every connection, deletes unfinished batches, and posts `stopped`. The daemon ends a worker that sends nothing within 5 s. A restart or an update stops the file server with the instance, so a transfer in progress fails. An update whose 1st rule goes anywhere other than port 0 makes it an ordinary tunnel: `withoutFileShare()` drops the 3 keys, and no file server of either kind starts. An update that leaves a shared folder with no password stops the tunnel, with the message in `lastError`. An update of a stopped tunnel stops the file server its rebuild opened.

**The worker** (`fileShareWorker.ts`, inside `file_serve_worker.cjs`, so tsup still builds 1 worker) gets `{dir, forwarding, upload, share: true}`. After 30 minutes with no request and none running it posts `idle`, and the daemon stops the tunnel. A worker that ends on its own stops the tunnel with "The shared folder's file server stopped."

**Requests** (`shareFileServer.ts`). `GET` of a folder answers JSON `{path, entries}`. There is no `301` for a missing `/`, since curl follows no redirect without `-L`. Each entry has `name`, `type` (`file` or `directory`), `size_bytes` for a file, `modified_at`, and `url`, ready encoded. `GET` of a file streams it with `Content-Length`. `HEAD` answers the same headers. `GET <dir>/?zip` streams a stored zip from `ZipWriter`, whose `totalBytes` gives the exact `Content-Length` before a byte is read. Links, unreadable files and hidden upload folders are left out of the zip. Every path resolves with `realpath` and must stay inside the folder's real path: a `..%2f` path, a link pointing out, and a `.pinggy-upload-*` folder answer `404`, and the list leaves them out. Node's 5-minute `requestTimeout` is off, since a large upload or zip runs for hours. Errors are `{"error":{"code","message"}}`. Nothing logs a path inside the folder.

**Uploads** (`shareUploads.ts`, only with `serveUpload: true`, else `403 upload_off`) go in 1 batch: `POST <dir>/?start` with `{files: [{path, size}], folders}`, 1 `PUT <dir>/?batch=<id>&path=<path>` per file, then `POST <dir>/?batch=<id>&finish`. `start` answers `507 no_space` when the total exceeds the free space less what open batches set aside, skips and lists names the disk cannot store, and creates `.pinggy-upload-<id>/` in the target. A `PUT` must name an announced path not sent yet (`409 path_not_expected`), with a `Content-Length` (`411`) equal to the announced size (`409 size_changed`). `path` is percent-decoded only, so an unencoded `+` stays a `+`. `finish` needs every file (`409 batch_incomplete`) and runs 1 at a time. It moves each top-level item into the target, a file by hard link so a taken name is never replaced, under a free name such as `trip (1)` or `report (1).pdf`. A dropped connection during a file, 5 minutes with no `PUT`, or the server closing deletes the whole hidden folder.

### Terminal (open, close, shells that outlive the socket, output, input, screen)

`ch: "terminal"` frames go to the run's `TerminalHandler`, never to `handleFrame()`. Output flows up as `data`, and keystrokes flow down as `data`.

```
   dashboard                                            agent
     │ terminal/open  req {terminal_id, cols, rows, shell, cwd}│
     ├───────────────────────────────────────────────────────▶│ allowlist, spawn
     │ terminal/opened res {terminal_id, pid, shell, cols, rows}
     │◀───────────────────────────────────────────────────────┤ same envelope id as the open
     │ terminal/data  event {terminal_id, data: base64}       │
     │◀───────────────────────────────────────────────────────┤ pty output, bundled
     │ terminal/ack   event {terminal_id, ack_seq, ack_bytes} │
     ├───────────────────────────────────────────────────────▶│ cumulative raw bytes drawn
     │ terminal/close event {terminal_id, reason}             │
     ├───────────────────────────────────────────────────────▶│ kill, send nothing back
     │ terminal/data  event {terminal_id, data: base64}       │
     ├───────────────────────────────────────────────────────▶│ keystrokes, written to the pty
     │ terminal/signal event {terminal_id, signal}            │
     ├───────────────────────────────────────────────────────▶│ INT, TERM, QUIT or HUP only
     │ terminal/resize event {terminal_id, cols, rows}        │
     ├───────────────────────────────────────────────────────▶│ the tabs watching it changed size
     │ terminal/exit  event {terminal_id, exit_code, signal}  │
     │ terminal/close event {terminal_id, user_closed}        │
     │◀───────────────────────────────────────────────────────┤ only when the shell exits on its own
     │ terminal/snapshot event {terminal_id, snapshot_id}     │
     ├───────────────────────────────────────────────────────▶│ a tab attached and asks for its screen
     │ terminal/snapshot event {part, last, after_seq, data}  │
     │◀───────────────────────────────────────────────────────┤ the screen, to that tab only
     │ terminal/resync event {resync_id, part, after_seq, data}
     │◀───────────────────────────────────────────────────────┤ the latest screen after a skip, to every tab
     │ terminal/activity event {terminal_id, skipped_bytes}   │
     │◀───────────────────────────────────────────────────────┤ still busy while skipping, not forwarded
```

- **`terminal` is advertised only when `node-pty` loads.** `buildCapabilities(isTerminalSupported())`. The capability is what un-greys the Terminal button, so an agent must never advertise a shell it cannot spawn.
- **The dashboard validates neither shell nor cwd.** `resolveShell()` is the only check. A requested shell must equal an `/etc/shells` line exactly and exist; no request picks `$SHELL` when it is allowed. A missing cwd falls back to home rather than refusing.
- **A refusal answers on `opened`** with `{terminal_id, error: {code, message}}`: `invalid_payload`, `terminal_disabled`, `terminal_limit_reached`, `shell_not_allowed`, or `spawn_failed`.
- **A shell outlives the socket that opened it.** `runDeviceAgent()` builds 1 `TerminalHandler` for the whole run. When `connectOnce()` settles, `suspend()` pauses every pty (stops reading its master, so the shell blocks once the kernel buffer fills) and kills none. In skip mode (below) it pauses none. The next `hello` lists them in `terminals`. The dashboard answers `close` with `device_gone` for any it forgot, possibly before `welcome`, and `welcome` calls `resumeAll()`.
- **Only the agent stopping kills shells.** When the loop ends (interrupted, revoked, refused), `closeAll()` kills them. Killing the agent process reaps them too, through `SIGHUP` when the pty master closes.
- **A shell that exits while the socket is down sends nothing.** Its `close` has no socket to go to, and the next `hello` simply omits it. The dashboard records that as `device_gone`.
- **Output is read as raw bytes and sent as base64.** `spawnPty()` passes `encoding: null`, so a read that ends mid-character is not decoded into a replacement character. `FrameSplitter` sends a bundle at the raw cap from `rawBundleBytes(max_frame_bytes)` or after `BUNDLE_MILLIS`, whichever comes first. A frame above `max_frame_bytes` would close the socket, and every other terminal on it.
- **Without skip mode, a full window stops the reads, not the sends.** `FlowWindow` counts raw bytes sent minus the browser's cumulative `ack_bytes`, clamped to what was sent. When it reaches the window, the handler pauses the pty and the shell blocks in the kernel. The next `ack` that reopens it resumes reads. Nothing is buffered on the agent.
- **Each shell carries `PINGGY_TERMINAL_HOST_PID`,** the PID of the process that opened it (`shellEnvironment()` in `terminalHost.ts`). When that process stops, the shell ends, and so does every command in it. `pinggy daemon restart` compares it with the daemon's PID and, run in the daemon's own terminal, hands the restart to a process that outlives the terminal (section 3, Restart). A shell a `--foreground` agent opens carries that CLI's PID, so a restart there runs in place.
- **Ctrl-C is input, not a signal.** It arrives as `data` byte `0x03`, and the pty's line discipline turns it into SIGINT for the foreground process group.
- **`signal` goes to the foreground process group**, never the shell's pid. `signalForeground()` reads the tty's `tpgid` with `ps` and calls `process.kill(-tpgid)`, falling back to the shell's own group. `node-pty`'s `kill(signal)` signals the pid only, and bash ignores SIGINT while `sleep` holds the terminal. The allowlist is `TERMINAL_SIGNALS`, enforced by the zod schema, so `KILL` and anything else never reach `kill`. Ignored on Windows.
- **`resize` touches the pty only on an actual change.** Every call is a `TIOCSWINSZ` and a SIGWINCH, and a full-screen program redraws on each.
- **Without skip mode, 2 things pause a pty, and neither lifts the other's.** A suspended handler (socket down) and a full window. `resumeAll()` skips a shell whose window is still full, and an `ack` does not resume a shell while the handler is suspended.
- **The window has no default.** `welcome.terminal_window_bytes` is the only place the number lives. Without it the handler answers every `open` with `terminal_disabled`.
- **`seq` counts per terminal from 1**, on every `data` frame, for the life of the shell rather than the socket. The dashboard closes a terminal with `sequence_gap` on a hole.
- **Without skip mode, a bundle cut while the socket is down is held**, not sent into no socket. It takes no `seq` and does not count against the window until `resumeAll()` sends it first. It is at most what was already read when `suspend()` paused the pty.
- **The window still assumes 1 viewer.** The slowest-viewer rule (the window moves on the slowest viewer's ack) and the 10 s `too_slow` detach are not built. The replay for a late attach is the screen snapshot, below, not a buffer of bytes.
- **Every shell keeps its screen.** `ScreenMirror` is a headless xterm (`@xterm/headless`, 1000 lines of scrollback) fed each bundle in `sendData`, in the same tick as its `seq`, never when the pty is read: a bundle still being cut would otherwise be in the screen and drawn twice. `snapshot` notes `after_seq` and `after_bytes`, then serialises inside the callback of an empty write queued on the mirror, which xterm runs before it parses anything fed later. The text goes out in parts of the raw bundle size. Parts take no `seq` and never count against the window. Over 1 MB it is serialised again with 200 lines, then with the screen alone, and past that it is not sent. The serialize addon needs `allowProposedApi`.
- **`terminal_snapshot` is advertised only beside `terminal`**, and only when both xterm packages load. The mirror is memory only, disposed with its shell, never logged and never written to disk.
- **Output never waits.** With `welcome.terminal_resync` and a mirror, `sendOrSkip` replaces the window brake. A bundle cut while the window is closed, the socket is down, or the stream is already skipping is skipped: fed to the mirror, given no `seq`, not sent, not counted against the window. Once every sent byte is acked, and no sooner than `RESYNC_MIN_INTERVAL_MILLIS` (1 s) after the last, the latest screen goes to every tab as `resync` parts, then live `data`. `after_seq` and `after_bytes` are read before the mirror is asked, as for a snapshot. The screen is serialised under the window size, and a screen alone over it still goes, up to 1 MB. The dashboard treats each part as a `seq` barrier.
- **After `welcome`, a resync at once** for every stream that skipped or had bytes in flight, since frames in flight died with the old socket. A shell that exits while skipping sends 1 last resync, then `exit` and `close`. A snapshot never ends skip mode: it reaches 1 tab.
- **A bundle cut while a resync is serialised waits** in `resyncHeldBundles`, unfed, and goes out after the parts. Past the window size the held bundles and every later one are skipped, and another resync follows.
- **The only pause in skip mode is the mirror's.** `ScreenMirror.feed` counts bytes fed and not yet parsed through xterm's write callback. The pty pauses above `MIRROR_HIGH_WATER_BYTES` (1 MB) and resumes under `MIRROR_LOW_WATER_BYTES` (256 KB). That is local CPU, never the network: a loud shell runs at the parse rate, about 22.5 MB/s measured on 2026-11-03.
- **A skipping shell sends `activity`** with its `skipped_bytes`, at most every `ACTIVITY_REPORT_MILLIS` (60 s), so the dashboard's sweep does not close it as idle. The agent's own idle timer counts every pty read already.
- **`terminal_resync` is advertised beside `terminal_snapshot`**, on the same condition. A `welcome` without the flag ends skip mode on every shell with no resync, and the shells go back to the window brake.
- **No log line carries a payload.** Ids, pids, and codes only, and an error's class name rather than its message. Input is what a person typed, so it is never logged at any level.
- `welcome.terminal_enabled` and `welcome.max_terminals_per_device` are optional, so an older dashboard leaves the defaults (enabled, 3).

`node-pty` 1.1.0 publishes its macOS `spawn-helper` without the execute bit, and every spawn then fails with `posix_spawnp failed`. `ensureSpawnHelperExecutable()` restores it once, at load.

**A packaged binary loads `node-pty` from real disk, not from the snapshot.** On macOS `node-pty` does not exec the shell directly. It execs `spawn-helper`, at a path it derives from wherever its own module sits. Inside a `pkg` binary that path is `/snapshot/...`, which only exists in the `fs` module pkg patches, so the kernel cannot exec it and `posix_spawn` fails with `ENOENT`. The throw is fatal inside the addon, so no caller gets to answer for it. node-pty builds `spawn-helper` on macOS only: Linux forks the shell with `forkpty()`, and Windows uses ConPTY. `hasExecutableSpawnHelper()` asks for a helper on macOS only.

`resolveNodePtyRoot()` copies the package out of the snapshot on first use and returns that path, so every path `node-pty` derives afterwards is a real one. It copies `package.json`, `lib/`, and this platform's native directory only: 41 files and 404 KB. The snapshot carries the native directories of all 4 prebuilt platforms, about 5 MB. The `pkg.ignore` list in `package.json` keeps the package's `.pdb` debug symbols and C++ source, 56 MB, out of the binary. A glob added there must not remove anything else from the 3 copied paths. The copy lands in `~/.config/pinggy/runtime/node-pty-<version>-<platform>-<arch>-<hash>`. `<hash>` is 12 hex characters of a SHA-256 over each `pty.node` and the directory it sits in. The copy is staged under a sibling name and renamed into place, so 2 agents starting at once cannot load a half-written copy. An agent whose rename fails because another agent's copy is already there uses that copy. An unpackaged run resolves through `require` as normal and copies nothing.

**Linux has no prebuild.** node-pty 1.1.0 ships prebuilds for `darwin-arm64`, `darwin-x64`, `win32-arm64` and `win32-x64`. On Linux `npm ci` compiles `build/Release/pty.node`. node-pty's `files` list leaves `build/` out, and pkg packs only what that list names, so `pkg.assets` names `pty.node`. The hash in the copy's name keeps a binary off a copy of another addon. Binaries up to 0.6.6 named the copy without a hash. Linux binaries up to 0.6.5 carried no addon, and their copy holds `package.json` and `lib/` only. 0.6.6's linux-x64 copy holds a `pty.node` that needs glibc 2.42. The Pinggy app and the CLI can ship different addons, and each loads its own copy. Nothing deletes a copy, because another process may run from it: on macOS a process whose `spawn-helper` is gone dies at its next spawn. Old copies stay on disk. Each is under 0.5 MB on Linux and macOS, and about 3 MB on Windows.

**The compiling machine sets the addon's glibc floor.** A linker binds each libc symbol to the newest version that machine's glibc has. On Ubuntu 26.04, which `ubuntu-latest` became, glibc 2.42 gave `cfsetospeed` and `cfsetispeed` new versions, so the 0.6.6 linux-x64 `pty.node` needs `GLIBC_2.42`. On Ubuntu 24.04 the load then fails, and the agent leaves `terminal` out of `hello`. node-pty's own error lists the 3 directories it checked, but gives only the last one's error (`Cannot find module './prebuilds/linux-x64//pty.node'`). `process.dlopen()` on `build/Release/pty.node` gives the real reason (`version 'GLIBC_2.42' not found`).

So both workflows' Linux jobs run `scripts/build_node_pty_linux.sh` after `npm ci`. It runs `npm rebuild node-pty` in `node:24-bookworm` (Debian 12, glibc 2.36), whose `pty.node` needs `GLIBC_2.34` (`forkpty` and `openpty`) and `GLIBCXX_3.4.22`. Then `scripts/check_linux_addons.js` checks it, and the SDK's `addon.node` and `libpinggy.so` too. `pack:linux-x64` and `pack:linux-arm64` run that check again first. The SDK's files come prebuilt, but a failed download makes `node-pre-gyp` compile them on the runner, with the runner's glibc. The check reads each file's `.gnu.version_r` section. It refuses a missing file, one for another architecture, and one that needs a newer `GLIBC`, `GLIBCXX`, `CXXABI` or `GCC` version than RHEL 9 has. It also refuses a name of those families that carries no number, such as `GLIBC_ABI_DT_RELR` (glibc 2.36). RHEL 9 has glibc 2.34, and GCC 11's libgcc_s and libstdc++. Its x64 libgcc_s defines up to `GCC_7.0.0`, and its arm64 one up to `GCC_11.0`. Amazon Linux 2023 has the same glibc, with GCC 14's libraries. Those are the oldest distros the CLI runs on: the SDK's `libpinggy.so` needs the system's OpenSSL 3 (`libssl.so.3`), and every distro that ships it has glibc 2.34 or newer. Measured on Debian 10 and 11: the CLI does not start there, because `libssl.so.3` is missing. The e2e suite runs on the machine that built the binary, so it cannot catch an addon that needs a newer glibc. Only the check does.

| Part of the Linux binary | Newest `GLIBC` | Newest `GLIBCXX` |
|---|---|---|
| pkg's Node 20 | 2.28 | 3.4.21 |
| SDK `libpinggy.so` | 2.17 | 3.4.26 |
| SDK `addon.node` | 2.17 | none |
| `pty.node` from `node:24-bookworm` | 2.34 | 3.4.22 |
| `pty.node` from `ubuntu-latest` (Ubuntu 26.04) | 2.42 | 3.4.22 |

Not `pkg`'s own cache. `pkg` already unpacks the addon to `~/.cache/pkg/<hash>/` at mode 644, but the hash is undocumented and `node-pty` never looks there.

Measured on `macos-arm64` and `macos-x64`, and on `linux-arm64` in Docker: Debian 12 and 13, AlmaLinux 9, Ubuntu 22.04 and Ubuntu 26.04. A `linux-x64` `pty.node` from `build_node_pty_linux.sh` loads and runs a shell on Ubuntu 24.04. The `device-agent-terminal` e2e case opens a shell and runs 1 command on all 6 CI platforms.

### Direct links and file transfers

A download or an upload moves its bytes on a WebRTC data channel between the tab and this machine. The dashboard socket carries the setup only. The file manager side, the channel protocol and the refusal codes are in `docs/pinggy-devices/cli.md` in `pinggy_backend`.

- **`direct_link` and `file_transfer` are advertised only when `node-datachannel` loads**, as `terminal` is with `node-pty`: `buildCapabilities(..., isDirectLinkSupported())`. `welcome` carries `direct_link_enabled`, `direct_max_links`, `file_transfer_enabled`, `file_transfer_window_bytes` and `file_max_concurrent_transfers`. An older dashboard sends none of them, and the agent then refuses every offer and every transfer.
- **1 link per tab and device.** A `direct/offer` request `{direct_link_id, sdp, ice_servers}` answers `{sdp}`. `direct/candidate` events go both ways. The dashboard does not keep frame order across its nodes, so a candidate can arrive before its offer: up to 16 links, 64 candidates each, wait 30 s for it. A link with no open channel closes after 60 s.
- **TURN servers go to the library as objects.** The dashboard's TURN username holds a `:`, which the library's `turn:user:pass@host` string cannot carry. `libraryIceServers()` converts each entry.
- **1 channel per transfer.** `file/download` and `file/upload` answer a `transfer_id`, and `window_bytes`, the window from `welcome` that the agent keeps on the channel. The tab opens a channel labelled with that id within 30 s (`FileTransferRegistry`). The agent closes a channel whose label names no waiting transfer.
- **The library stops when the run ends.** `DirectLinks.closeAll()` calls its `cleanup()`, or its threads keep the process alive.
- **The pkg binary carries the addon through `pkg.assets`.** `node-datachannel` picks its platform package (`@node-datachannel/darwin-arm64` and so on) by a name it computes at runtime, which pkg cannot follow. `scripts/check_linux_addons.js` fails a Linux build without it.

### Outcomes

`connectOnce()` resolves `"retry"` or `"terminal"`. The run's loop retries on the first and ends on the second. A terminal outcome ends the run with a `DeviceAgentError`: `unauthorized`, `handshake_refused`, the disconnect reason (`revoked`, `deleted`, `replaced`), or `disconnected` for any other. A verify run (`verifyOnly`) makes 1 attempt and ends with `not_connected` when it gets no `welcome`.

| Signal | Outcome |
| --- | --- |
| HTTP 401 on the upgrade | terminal. For the token in `device.json`, the message says the device was deleted or its token rotated, and to run `pinggy device login`. For a token from `--token` or `DEVICE_AGENT_TOKEN`, it says to check the token, since `device.json` is untouched |
| Close code 4001 | terminal |
| `welcome` with an error other than `already_connected` | terminal |
| `system/disconnect` with any reason but `shutdown` | terminal |
| `welcome` with `already_connected` | retry. A live node elsewhere holds the device. The dashboard closes with 4002, and the close handler schedules the retry |
| `system/disconnect` with `shutdown` | retry. The node is draining, the credential is fine |
| Any other close code, socket error, or unreadable `welcome` | retry |
| No 101 for the upgrade in 120 s, or no `welcome` for `hello` in 30 s | retry |

The socket error that `ws` raises for its own close of an attempt that already settled, such as the close after a 401 or a 502, or the drop of a dial past its deadline, is logged and not reported as a warning.

Retry sleeps an exponential backoff with full jitter: 1 s doubling to a 60 s cap, drawn as `random(0, ceiling)`, reset to 1 s only after a connection holds 60 s. The schedule lives in `src/devices/reconnect.ts` as pure functions over an injected clock, so it is testable without a socket; `deviceAgent.ts` owns the timers.

3 timers catch a connection that stopped answering without saying so, since a dropped link sends nothing and leaves `readyState` at `OPEN`. A dial timer gives the dashboard 120 s to answer the upgrade request with 101. It covers DNS, TCP, TLS and the 101, and starts when the dial does. 120 s lets a slow link or a slow dashboard finish, since a dial past the limit starts again from DNS. `ws` waits for the 101 with no limit, and a proxy that holds the upgrade request while the dashboard behind it is down never answers it: without this timer that 1 dial holds the run forever. A handshake timer then gives the dashboard 30 s to answer `hello` with `welcome`. After `welcome` a pong watchdog pings every heartbeat interval and drops the socket after 2 unanswered. All 3 call `terminate()` rather than `close()`, because a polite close waits for a close frame from the peer that has already stopped answering. `ws` auto-answers inbound pings on its own, so the agent sends its own and does not handle theirs.

`stop()` ends a run at once: it cancels a backoff sleep, closes the live socket with 1000, drops it with `terminate()` after 3 s without the dashboard's close frame, and resolves when the loop has ended and every shell is closed. In the foreground, `runDeviceAgent()` calls it from a `process.once("SIGINT")` handler, and a second Ctrl+C hits Node's default handler and exits at once. `startDeviceAgent()` installs no signal handler: the daemon and the Pinggy app own their signals.

### `device.json`

```json
{"device_agent_id": "0a7d3f6c-2b41-4e8a-9c5d-1e2f3a4b5c6d", "token": "...",
 "server": "dashboard.pinggy.io", "enrolled_at": "2026-09-05T09:22:10Z", "file_manager": true}
```

**`file_manager` is the answer to the file access question**, "Allow file access from the Pinggy dashboard? Your account can browse, download, upload, copy, move and delete this machine's files from the browser. [Y/n]" (`src/devices/fileAccess.ts`). `connect`, `start` and `login` ask it once per device token, in a terminal, before the agent starts. Only an answer that starts with `n` means no. `--files on|off` answers it with no question, and any other value exits 1. With no terminal, nothing is asked or saved, and absent counts as allowed, so the next run in a terminal asks. For the token `device.json` holds, the answer is written at once. A new token's answer rides on the run (`DeviceAgentOptions.fileManager`): the verify of a background `connect`, or the foreground run, writes it with the token at `welcome`. Ctrl+C at the question changes nothing in `connect`. In `login`, after the sign-in, it keeps the new credential with no answer and runs no agent. `device status` prints `Files on`, `Files off` or `Files on, not asked yet`.

The file handler reads the answer on every request (`fileAccessAllowed()`) and refuses with `file_access_off` while it is no, after the `file_manager_disabled` check. `file_manager` stays in `hello`'s capabilities, and the dashboard passes the agent's code and message to the tab. A new answer applies to the next request with no restart, so open terminals stay open. A run copies `device.json` at start and rewrites it on every `welcome`: `identityForRun()` drops the stored `file_manager` from that copy, and `writeDeviceIdentity()` keeps the one on disk for the same token when the identity it writes has none. Without both, a `--files off` given while the agent runs turns back on at the next reconnect.

`getDeviceConfigPath()` puts it beside `tunnels/`, not inside it: a device is not a tunnel config. `device_agent_id` is minted by the dashboard and read from `welcome`; the agent never invents one. A token from `--token` or `DEVICE_AGENT_TOKEN` always beats the stored value. When it differs from the stored token, `identityForRun()` starts a new identity, with no old `device_agent_id` and no old `enrolled_at`. At the 1st `welcome`, and not before, the run reports "This machine was device <old id>. That device stays in the dashboard, offline." A token the dashboard refuses replaces nothing, so it reports nothing.

**Written 0600, then chmodded again on every rewrite**, because `writeFileSync` applies `mode` only when it creates the file. This diverges from `configStore.ts`, which writes tunnel tokens at 0644 under a normal umask. Do not copy that pattern into anything new.

`pinggy device remove` deletes this file and `device-agent.json`, after it stops a background agent and a `--foreground` agent in another terminal. Revoking the device server-side is a dashboard action, because a machine that has lost its credential cannot authenticate the delete.

### Composition with other subcommands

`isSubcommand()` reads `rawArgs[0]` and nothing else. The first token picks the mode for the whole invocation, and there is no chaining: a second subcommand word is an ordinary argument to the first handler. `handleDevice` takes `args[0]` as its verb and passes the tail to `parseCliArgs(cliOptions, ...)`, which allows positionals, so leftover words are parsed and dropped.

| Command | Behaviour | Where it is decided |
| --- | --- | --- |
| `device connect start my-tunnel` | Runs the agent. `start` and `my-tunnel` land in `positionals` and are ignored | `deviceCommand.ts`, `parseCliArgs` with `allowPositionals: true` |
| `device start my-tunnel` | Runs the agent, as `device connect` does. `my-tunnel` lands in `positionals` and is ignored, so no tunnel starts | `deviceCommand.ts`, `parseCliArgs` with `allowPositionals: true` |
| `device daemon stop` | `Unknown command "<verb>"`, `process.exit(1)` | The `default` arm of the verb switch |
| `device connect -l 3000 -b --all --remote-management KEY` | Runs the agent in the daemon, the default, and ignores the other 3. Only `values.token`, `values.manage`, `values.b` and `values.foreground` are read. No tunnel and no remote management | `handleDevice` reads 4 fields off `values` |
| `device connect -b --foreground` | `-b and --foreground contradict each other`, exit 1. Nothing runs | `handleDevice`, before the verb switch |
| `device connect --foreground`, `device login --foreground` while the daemon runs an agent | Refused, exit 1: "This machine already runs as device <id> in the background. Stop it first: pinggy device stop" | `foregroundRefusal()` in `backgroundAgent.ts` |
| `device connect`, `device login`, with or without `--foreground`, while another terminal runs a `--foreground` agent | Refused, exit 1: "This machine already runs as a device in another terminal (PID <pid>). Press Ctrl+C in that terminal first." | `foregroundAgentRefusal()` in `foregroundAgent.ts` |
| `device stop` with no background agent | "No device agent is running in the background.", exit 0. Never starts a daemon | `stopAgentInBackground()` |
| `device connect --typo` | `Fatal Error: Unknown option '--typo'`, exit 1, before dispatch | `main()` parses the full argv with `parseArgs` in strict mode, then calls `isSubcommand` |
| `device connect --help` | Ignores `--help` and connects. Only `device` and `device --help` reach `printDeviceHelp()` | The verb switch tests `--help` in its `default` arm only |
| `device --version` | Unknown verb error. `values.version` is handled after the subcommand branch returns | `main()` order |
| `start device`, `stop device`, `attach device` | `device` reads as a config or tunnel name and never matches, because `RESERVED_NAMES` blocks the name at save time. `stop` and `attach` still call `ensureDaemon()` first and spawn a daemon | `configStore.ts`, then each handler |
| `config save device ...` | Rejected by `validateNameStrict` | `configStore.ts` |
| `-l 3000 device` | Legacy tunnel mode. `device` fails `domainRegex` in `isValidServerAddress`, so it stays a positional and reaches `parseExtendedOptions`, which warns `Unknown extended option "device"`. The tunnel starts normally | `buildConfig.ts`, `extendedOptions.ts` |
| `--remote-management KEY device connect` | Legacy mode again, because `rawArgs[0]` is a flag. Remote management starts, `device` and `connect` each draw an unknown-extended-option warning, and no agent runs | `main()`, `extendedOptions.ts` |
| `device connect --_daemon-child` | Runs the daemon child. The internal flag is checked before `isSubcommand` | `main()` order |
| `devices`, with any verb or flag | The old spelling. Prints the new one, exit 1. Never reaches tunnel mode, so `--token` is never read as the tunnel token | `refuseDevicesSpelling()` in `deviceCommand.ts` |

2 of these are rough edges rather than decisions: `--help` after a verb is ignored, and extra positionals after a verb are dropped in silence. Both are 1-line fixes in `handleDevice` if the silence proves confusing.

### The agent and the daemon

With `--foreground` the agent shares no state with the daemon or with tunnels, which is what makes the composition table boring.

- `pinggy device connect --foreground` never calls `ensureDaemon()`, so it neither finds nor spawns one. A device agent on a machine with no daemon writes no `daemon.json`.
- `pinggy daemon stop` stops tunnels and the daemon. A foreground agent is a separate process and keeps going.
- Ctrl+C on the agent touches no tunnel. There is no `SessionTracker` entry, no grace timer, and no origin tag.
- The agent logs through `CLIPrinter` and the CLI logger, not the daemon log. Nothing about it reaches `daemon.log` or the per-tunnel logs.

Without `--foreground` the daemon owns the agent: `ensureDaemonRunning()` may start a daemon, `pinggy daemon stop` stops the agent too and says so, the agent logs to `daemon.log`, and `daemon-config.json` saves it, so the next daemon start runs it again. It still has no `SessionTracker` entry and no origin tag of its own.

1 identity per config dir, last write wins: a run keeps what `device.json` holds while the token matches, sets the server, and rewrites the file on every `welcome`. `device remove` stops a foreground agent through its record first, so the file stays deleted. 2 agents sharing 1 credential lose the race by design: the dashboard refuses the second with `already_connected`, and it retries on the backoff until the first socket drops. The daemon's run rewrites the file only while it holds its own token (`writeIdentityWhileOwned()`).

### Not built yet

In this repo: terminal input, output, flow control, resize, and signals. A `pkg` build that
carries `node-pty`. The reconnect backoff and pong watchdog, the `device/info` and
`device/metrics` collectors, and the terminal open and close have all landed. Everything else
outstanding is dashboard or frontend work.

## 18. Reference for AI agents

When making changes, these are the load-bearing files and the contracts that matter.

**Entry points**

- `src/main.ts` — argv dispatch. Adding a new top-level subcommand means updating `SUBCOMMANDS` in `src/cli/subcommands.ts` AND adding a handler. Updating the dispatch in `main.ts` is rarely needed.
- `src/daemon/daemonChild.ts` — daemon process entry. Anything that needs to run **once** when the daemon boots goes here.

**Adding a new IPC route**

1. Add the route key + handler in `IPCServer.registerRoutes()` (`src/daemon/ipcServer.ts`).
2. Add the wire method to `IPCClient` (`src/daemon/ipcClient.ts`).
3. Expose it on `TunnelClient` (`src/daemon/tunnelClient.ts`) — never let callers reach `IPCClient` directly.
4. If it streams events, add the event type to `DaemonEventType` and payload to `TunnelEventPayloadMap` in `src/daemon/wsProtocol.ts`, register the listener in `handleSubscribe`, deregister in `deregisterListeners`, dispatch in `TunnelClient.handleWsMessage`.

**Adding a new tunnel state**

If new state needs to survive a daemon crash, extend `DaemonStateTunnel` in `src/daemon/stateStore.ts` and update `restoreCrashedTunnels()` in `daemonChild.ts`. If it is only needed in memory, put it on `ManagedTunnel` in `src/tunnel_manager/TunnelManager.ts`.

**Foreground vs detached**

If you spawn a tunnel and want it to die when the CLI quits, subscribe with `mode: "foreground"`. If it should outlive the CLI, use `mode: "detached"` (and the daemon will write it to `daemon-state.json` for crash recovery).

**Origin**

Every tunnel must have a correct origin. The default in `parseOrigin()` is `cli`. If you add a new client surface, plumb a new origin value through `TunnelOrigin` and `ClientOrigin`. Origin affects log filenames; renaming an origin is a breaking change for log viewers.

**Singletons in tests**

`TunnelManager.instance = undefined` between tests, plus `jest.clearAllMocks()`. See `src/_tests_/` for examples. Use `@jest/globals` imports — there is no global `jest`.

**English style**

No em-dashes. Short phrases. Present tense. See `CLAUDE.md` § "English Style" before writing user-facing strings, error messages, or docs.

**Gotchas**

- Do not log to stdout from the daemon. The daemon's stdio is closed by `spawn({stdio: "ignore"})` on most platforms; writes will silently fail or fill an OS buffer.
- Do not call `process.exit()` inside daemon route handlers. The shutdown route is the only path that should terminate the process, and it does so via `setTimeout(() => process.exit(0), 200)` so the HTTP response can flush first.
- Do not import from `src/daemon/ipcClient.ts` outside `src/daemon/`. Use `TunnelClient` from `tunnelClient.ts`.
- The first CLI run on a fresh install will spawn the daemon and pay an 8-second worst-case latency. Subsequent runs reuse the daemon.
- `daemon.json` writes are atomic (write tmp, rename). Direct partial reads should not happen, but `getDaemonInfo()` still tolerates malformed JSON by returning `null` and triggering a respawn.
- The IPC server only listens on `127.0.0.1`. Do not change to `0.0.0.0` without adding authentication. The current design assumes loopback isolation.
- Every tunnel reconnects without limit. `_createTunnelWithProcessedConfig()` in `TunnelManager.ts` sets `maxReconnectAttempts` to 0 and ignores the value the caller sends. Create, restart and update all pass through it, so the rule covers the CLI, the app, autostart, crash recovery and remote management. libpinggy counts reconnects over the whole tunnel lifetime and does not reset the count after a successful reconnect. Any limit, including the libpinggy default of 20 for an omitted value, stops a long-running tunnel permanently.
- Do not route `pinggy device --foreground` through the daemon. Without it the daemon runs the agent, and no IPC route takes or returns a token or a server: the daemon reads both from `device.json`. Any local user can reach the IPC port.
- Do not generalise `src/remote_management/` to serve the device agent. Those files are on the backend's do-not-touch list (`docs/pinggy-devices/must-not-change.txt`).
- `device.json` holds a live credential. Any code that writes it goes through `writeDeviceIdentity()`, which keeps the 0600 mode on rewrites.

## 19. Quick diagrams

### Start sequence (foreground, daemon already running)

```
   user            CLI                Daemon              SDK / TunnelManager
    │   pinggy start api   │                                       │
    ├──────────────────────▶                                       │
    │                      │ GET /ping (sanity)                    │
    │                      ├───────────────▶                       │
    │                      │ ◀───────────── │ {status:"ok"}        │
    │                      │ POST /tunnels/start-config            │
    │                      ├───────────────▶│ createTunnel + start │
    │                      │                ├──────────────────────▶
    │                      │                │ urls                  │
    │                      │                ◀──────────────────────┤
    │                      │ 200 TunnelResponseV2                  │
    │                      │ ◀──────────────│                      │
    │                      │ ws connect → /ws                      │
    │                      │ ws subscribe(tid, "foreground")       │
    │                      ├───────────────▶│ register N listeners │
    │                      │ tunnel_event "subscribed"             │
    │                      │ ◀──────────────│                      │
    │   TUI render         │                │                      │
    │ ◀────────────────────│                │                      │
    │                      │ tunnel_event "stats" (repeated)       │
    │                      │ ◀──────────────│                      │
    │   Ctrl+C             │                                       │
    ├──────────────────────▶ POST /tunnels/stop                    │
    │                      ├───────────────▶│ stopTunnel           │
    │                      │ ◀──────────────│                      │
    │                      │ ws close                              │
```

### Crash and recovery

```
                              ┌──────────────────────────────────┐
                              │  Daemon running, 2 detached      │
                              │  daemon-state.json: [t1, t2]     │
                              └──────────────────────────────────┘
                                            │  SIGKILL / OOM
                                            ▼
                              ┌──────────────────────────────────┐
                              │  Process gone, but state file    │
                              │  still on disk                   │
                              └──────────────────────────────────┘
                                            │  next pinggy command
                                            ▼
   getDaemonInfo() returns null (PID dead, or      ──▶ unlinks daemon.json
   written in an earlier boot)
                                            │
                                            ▼
   startDaemon() spawns new child
                                            │
                                            ▼
   runDaemonChild()
     ├─ writeDaemonInfo()
     ├─ restoreCrashedTunnels()  ──▶ TunnelManager.createTunnel + startTunnel for t1, t2
     │                                using same tunnelid (log continuity)
     ├─ getAutoStartConfigs() ──▶ starts auto-start tunnels
     └─ "Daemon ready"
```

### Two clients, one daemon

```
        Time
         │
         │  10:00  Electron app launches.
         │         App finds no daemon → spawns. Daemon starts.
         │         App opens tunnel "web" with origin=app.
         │         log: app__web__t1.log
         │
         │  10:05  User runs `pinggy ps` from terminal.
         │         CLI finds daemon.json → connects (no spawn).
         │         Both tunnels (including the App's) appear in ps.
         │
         │  10:06  User runs `pinggy start api`.
         │         Origin=cli. Foreground TUI opens.
         │         log: cli__api__t2.log
         │
         │  10:10  User Ctrl+C's the CLI tunnel.
         │         CLI sends /tunnels/stop. Daemon stops t2.
         │         Daemon keeps running. App's tunnel t1 unaffected.
         │
         │  10:30  User closes Electron app.
         │         App calls /shutdown? No — App leaves the daemon up
         │         since CLI/remote may still use it.
         │         Daemon keeps running with t1 still live.
         ▼
```

## 20. Auto-update

The CLI updates itself from GitHub releases. `pinggy update` does it on request. Every other command can start a detached process, `pinggy --_update-child`, at most once a day. The command never waits for it. Code: `src/update/`.

| File | Purpose |
| --- | --- |
| `installKind.ts` | How this copy was installed, which decides whether it can replace itself. An unknown location gets a hint and never a write |
| `updateState.ts` | `update.json`. Every field is optional, and a corrupt file reads as empty |
| `latestRelease.ts` | The latest tag from the `/releases/latest` redirect, `isReleaseComplete()`, the npm registry, version compare |
| `binaryUpdater.ts` | `downloadAndVerify()`, `runPinggyBinary()`, `UpdateError` |
| `updateLock.ts` | `update.lock`. 1 process replaces the binary at a time |
| `windowsSwap.ts` | Rename swap with retries, the post-swap run, the restore, rollback, cleanup on start |
| `unixLinkSwap.ts` | Versioned layout, atomic link move, prune, rollback, plain-file conversion |
| `applyUpdate.ts` | The swap for this install kind, behind 1 interface |
| `backgroundUpdate.ts` | The gates on every command, the pending notice, starting the detached process |
| `updateChild.ts` | The detached process |

**Layout on macOS and Linux.** `~/.local/bin/pinggy` links to `~/.pinggy/bin/pinggy`, which links to `~/.pinggy/versions/<x.y.z>/pinggy`. The updater moves the 2nd link with a temp link and a rename, because `ln -sf` removes the old link first. No step touches a running binary. A process whose file was pruned keeps its code, and `getDaemonSpawnArgs()` starts any new daemon from the link.

**Windows.** A running `.exe` can be renamed but not overwritten. The live file becomes `<live name>.<epochMillis>.old`, the download takes the live name, and `<stem>.prev.exe` holds a copy for rollback. Every file stays in the folder of `execPath`. Each rename retries for 10 seconds, because a scanner can hold a new `.exe` open, and the live path runs once after the swap, because a scanner can remove it.

**Verify.** `SHA256SUMS` first, then free space, the download, size, SHA-256, and `--version`. Nothing runs the new file before its hash matches. `runPinggyBinary()` sets `windowsHide` and an empty `PKG_EXECPATH`: pkg adds `PKG_EXECPATH=<execPath>` to every child, and a file at the running binary's own path then reads its first argument as a script.

**Background gates, in order.** Not an explicit or print-only command, stdout is a terminal, `PINGGY_AUTO_UPDATE` is not off, not under `sudo` or in a container, the running version parses, not under `_npx`. Any pending notice prints here. Then the last check is over 24 hours old, the last attempt is over 1 hour old, not a dev checkout, no live lock, and `lastAttemptEpochSeconds` is written.

**A live daemon.** A daemon keeps the code it started with. The updater reads `--_ipc-version` from the verified file: the oldest IPC version the new binary speaks. When a live daemon does not speak that version, the background update holds the swap, because the swap would break every daemon command until the user stops all tunnels. This costs 1 download per release.

**A release.** `publish-binaries.yml` uploads the 6 binaries, then `SHA256SUMS`. A release with no `SHA256SUMS` is unfinished, and the updater refuses it.

**What installed updaters read.** Each installed copy keeps the updater it shipped with, so these never change: the `/releases/latest` redirect, the tag format `vX.Y.Z`, the 6 asset names, `SHA256SUMS` and its format, the `Pinggy CLI version: <x.y.z>` line, the `--_ipc-version` output, and the `update.json` field names.

**After a rollback.** Older code reads `daemon-state.json`, `device.json` and saved configs. They carry no version, so they change by adding fields only. A breaking change uses a new file name.

**Stopping a bad release.**

1. Stop further updates: `gh release delete-asset <bad-tag> SHA256SUMS --repo Pinggy-io/cli-js --yes`.
2. Send new installs to the last good release: `gh release edit <good-tag> --latest --repo Pinggy-io/cli-js`.
3. Publish the fix as a higher patch version. Copies on the bad version take it on their next check.
4. Tell users on the bad version to run `pinggy update --rollback`.

Step 3 needs a working updater in the bad build. If the updater is the bug, those users run the install script.

**Overrides, for dev and tests.** `PINGGY_UPDATE_RELEASES_URL` accepts a loopback `http` URL only.
