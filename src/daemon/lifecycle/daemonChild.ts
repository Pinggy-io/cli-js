/**
 * Daemon child process entry point.
 * Called when the CLI is invoked with --_daemon-child.
 *
 * Responsibilities:
 * 1. Redirect stdout/stderr to daemon.log
 * 2. Take daemon.lock, or exit when another daemon holds it
 * 3. Start the IPC HTTP + WebSocket server
 * 4. Write daemon.json (port + pid) atomically
 * 5. Crash recovery: restore tunnels from daemon-state.json
 * 6. Start all auto-start tunnels, then the saved device agent
 * 7. Handle graceful shutdown (cleanup daemon.json, daemon.lock + state file)
 */
import fs from "node:fs";
import { IPCServer } from "../ipc/ipcServer.js";
import { SessionTracker } from "../lifecycle/sessionTracker.js";
import {
    loadDaemonState,
    persistDaemonState,
    clearDaemonState,
    addTunnelToState,
    removeTunnelFromState,
    DaemonState,
    DaemonStateTunnel,
} from "../lifecycle/stateStore.js";
import { DeviceAgentHost, machineDeviceAgentHostDependencies } from "../deviceAgentHost.js";
import { TunnelManager, TunnelOrigin } from "../../tunnel_manager/TunnelManager.js";
import { enablePackageLogging, logger, setLogLevel } from "../../logger.js";
import { getDaemonInfoPath, getDaemonLogPath, ensurePinggyConfigDir, ensurePinggyLogDir } from "../../utils/configDir.js";
import { detachAllTunnelLoggers } from "../../logger/tunnelLogger.js";
import { getAutoStartConfigs, SavedTunnelConfig } from "../../cli/configStore.js";
import { configuredLogLevel, forgetDeviceAgent, SavedDeviceAgent, saveDeviceAgent, savedDeviceAgent } from "./daemonConfig.js";
import { readForegroundAgent } from "../../devices/foregroundAgent.js";
import { FinalConfig, isErrorResponse } from "../../types.js";
import { errorMessage, getVersion } from "../../utils/util.js";
import { DaemonHost, IPC_VERSION, MIN_IPC_VERSION, SessionMode } from "../ipc/ipcRoutes.js";
import { acquireDaemonLock, releaseDaemonLock } from "./daemonLock.js";
import { currentBootId } from "./bootId.js";

export { DaemonHost };

export interface DaemonInfo {
    pid: number;
    port: number;
    startedAt: string;
    host?: DaemonHost;
    /** Oldest IPC protocol version the daemon speaks. Absent in daemon.json written by 0.5.6 and older. */
    ipcVersion?: number;
    /** Newest IPC protocol version the daemon speaks. Absent in daemon.json written before 0.7.3. */
    ipcMaxVersion?: number;
    /** The version this daemon started with. It never follows the installed binary. Absent in older builds. */
    cliVersion?: string;
    /** The OS boot ID when this daemon started. Absent in older builds, and where the OS gives none. */
    bootId?: string;
}

export interface DaemonHandle {
    pid: number;
    port: number;
    shutdown: () => void;
}

export interface RunDaemonOptions {
    /**
     * Install POSIX signal handlers (SIGTERM/SIGINT/exit/uncaught) that tear
     * the daemon down and exit the process. Set to false when hosting the
     * daemon inside another application that owns its own lifecycle.
     * Default: true.
     */
    installSignalHandlers?: boolean;

    /**
     * Call process.exit(1) on startup failure. Set to false when hosting the
     * daemon in-process so the caller can handle the error.
     * Default: true.
     */
    exitOnFailure?: boolean;

    /**
     * Who hosts this daemon. "app" means the Pinggy desktop app owns it: in the app's own
     * process, or in a child process the app supervises. The app decides when it stops, so an
     * IPC shutdown request is refused. Default: "cli".
     */
    host?: DaemonHost;

    /**
     * Skip the auto-start tunnels. A host that restarts the daemon after a crash sets this:
     * the tunnels that ran are restored from daemon-state.json, and an auto-start tunnel the
     * user had stopped stays stopped. Default: false.
     */
    skipAutoStart?: boolean;
}

/** Another live daemon holds daemon.lock. Thrown by runDaemonChild() when `exitOnFailure` is false. */
export class DaemonLockHeldError extends Error {
    constructor() {
        super("Another pinggy daemon is running.");
        this.name = "DaemonLockHeldError";
    }
}

// Module-level state for persistence
let daemonState: DaemonState = { tunnels: [], lastUpdated: "" };

let daemonHost: DaemonHost = DaemonHost.CLI;

// Who hosts the currently running daemon (set by runDaemonChild). 
export function getDaemonHost(): DaemonHost {
    return daemonHost;
}


let sessionTrackerRef: SessionTracker | null = null;

export function setDaemonSessionTracker(st: SessionTracker | null): void {
    sessionTrackerRef = st;
}

/**
 * Write daemon.json atomically (write to tmp, then rename).
 */
function writeDaemonInfo(info: DaemonInfo): void {
    ensurePinggyConfigDir();
    const infoPath = getDaemonInfoPath();
    const tmpPath = infoPath + ".tmp";
    fs.writeFileSync(tmpPath, JSON.stringify(info, null, 2), "utf-8");
    fs.renameSync(tmpPath, infoPath);
}

/**
 * Remove daemon.json on exit, if it names this process. Another daemon may have written it.
 */
export function removeDaemonInfo(): void {
    try {
        const infoPath = getDaemonInfoPath();
        const info = JSON.parse(fs.readFileSync(infoPath, "utf-8")) as DaemonInfo;
        if (info.pid === process.pid) fs.unlinkSync(infoPath);
    } catch {
        // Best effort
    }
}

/**
 * Track a tunnel start in the persistent state.
 */
export function trackTunnelStart(
    tunnelId: string,
    configId: string,
    name: string,
    origin: TunnelOrigin,
    config: FinalConfig,
    mode: SessionMode,
): void {
    const entry: DaemonStateTunnel = {
        tunnelId,
        configId,
        name,
        origin,
        config,
        mode,
        startedAt: new Date().toISOString(),
    };
    addTunnelToState(daemonState, entry);
    persistDaemonState(daemonState);
    
    if (mode === SessionMode.Detached) {
        sessionTrackerRef?.attach(tunnelId, "", SessionMode.Detached);
    }
}

/**
 * Track a tunnel stop in the persistent state.
 */
export function trackTunnelStop(tunnelId: string): void {
    removeTunnelFromState(daemonState, tunnelId);
    persistDaemonState(daemonState);
    sessionTrackerRef?.removeTunnel(tunnelId);
}

/**
 * Start the background device agent the user started last, after a reboot, a `daemon stop`, a `device stop`
 * or a crash.
 * Its token and server come from device.json, as for `POST /device/start`. A foreground agent on the same
 * credential would refuse it with `already_connected`, so it waits for the next daemon start.
 */
async function startSavedDeviceAgent(host: DeviceAgentHost, saved: SavedDeviceAgent): Promise<void> {
    const foreground = readForegroundAgent();
    if (foreground) {
        logger.info("Device agent not started: it runs in a terminal", { pid: foreground.pid });
        return;
    }
    try {
        const result = await host.start(saved.startedBy);
        if (isErrorResponse(result)) {
            logger.warn("Saved device agent not started", { reason: result.message });
            forgetDeviceAgent();
            return;
        }
        logger.info("Saved device agent started");
    } catch (err) {
        logger.error("Saved device agent failed to start", { error: errorMessage(err) });
        forgetDeviceAgent();
    }
}

export function trackIPCTunnelStart(
    tunnelId: string,
    origin: TunnelOrigin,
    mode: SessionMode = SessionMode.Detached,
): void {
    // Foreground tunnels die with the CLI that started them, so they have no
    // business in the crash-recovery state file.
    if (mode === SessionMode.Foreground) return;
    const manager = TunnelManager.getInstance();
    const managed = manager.getManagedTunnel("", tunnelId);
    if (!managed?.tunnelConfig) return;
    trackTunnelStart(
        tunnelId,
        managed.configId,
        managed.tunnelName ?? "",
        origin,
        managed.tunnelConfig as FinalConfig,
        SessionMode.Detached,
    );
}

/**
 * A stop request can arrive while a tunnel is still starting. It takes the tunnel out of the state
 * file, and tracking the tunnel after its start would put it back, so the next daemon would restore a
 * tunnel the user stopped.
 */
function stoppedWhileStarting(manager: TunnelManager, tunnelId: string): boolean {
    try {
        return manager.getManagedTunnel("", tunnelId).isStopped === true;
    } catch {
        // Removed altogether.
        return true;
    }
}

/**
 * Start a saved tunnel config in noTui mode.
 */
async function startSavedTunnel(saved: SavedTunnelConfig, manager: TunnelManager): Promise<void> {
    const config: FinalConfig = {
        ...saved.tunnelConfig,
        configId: saved.configId,
        name: saved.name,
        optional: {
            ...saved.tunnelConfig.optional,
            noTui: true,
        },
    };

    const tunnel = await manager.createTunnel(config, "cli");
    await manager.startTunnel(tunnel.tunnelid);

    if (stoppedWhileStarting(manager, tunnel.tunnelid)) {
        logger.info(`Tunnel "${saved.name}" was stopped while it started`, { tunnelId: tunnel.tunnelid });
        return;
    }

    const urls = await manager.getTunnelUrls(tunnel.tunnelid);
    logger.info(`Tunnel "${saved.name}" started`, { tunnelId: tunnel.tunnelid, urls });

    // Track in state for crash recovery
    trackTunnelStart(tunnel.tunnelid, saved.configId, saved.name, "cli", saved.tunnelConfig, SessionMode.Detached);

    // Register reconnection listeners for resilience
    await manager.registerWorkerErrorListner(tunnel.tunnelid, (_id, error) => {
        logger.error(`[${saved.name}] Fatal error: ${error.message}`);
    });

    await manager.registerReconnectingListener(tunnel.tunnelid, (_id, retryCnt) => {
        logger.info(`[${saved.name}] Reconnecting (attempt #${retryCnt})`);
    });

    await manager.registerReconnectionCompletedListener(tunnel.tunnelid, (_id, newUrls) => {
        logger.info(`[${saved.name}] Reconnected`, { urls: newUrls });
    });

    await manager.registerReconnectionFailedListener(tunnel.tunnelid, (_id, retryCnt) => {
        logger.error(`[${saved.name}] Reconnection failed after ${retryCnt} attempts`);
    });
}

/**
 * The state file can hold 2 entries for 1 config: a tunnel that exited by itself stays in the file,
 * and starting the config again adds another. Only 1 tunnel can run per config, and tunnels restored
 * at the same time would both pass the "already running" check. The newest entry wins.
 */
function newestPerConfig(entries: DaemonStateTunnel[]): DaemonStateTunnel[] {
    const newest = new Map<string, DaemonStateTunnel>();
    for (const entry of entries) {
        const seen = newest.get(entry.configId);
        if (!seen || entry.startedAt >= seen.startedAt) newest.set(entry.configId, entry);
    }
    return entries.filter(entry => newest.get(entry.configId) === entry);
}

async function restoreTunnel(manager: TunnelManager, entry: DaemonStateTunnel): Promise<void> {
    try {
        const config = {
            ...entry.config,
            configId: entry.configId,
            name: entry.name,
            tunnelid: entry.tunnelId,  // reuse stable ID for log file continuity
            optional: {
                ...entry.config.optional,
                noTui: true,
            },
        } as FinalConfig;

        const tunnel = await manager.createTunnel(config, entry.origin);
        await manager.startTunnel(tunnel.tunnelid);

        if (stoppedWhileStarting(manager, tunnel.tunnelid)) {
            logger.info(`Tunnel "${entry.name}" was stopped while it was restored`, { tunnelId: tunnel.tunnelid });
            return;
        }

        const urls = await manager.getTunnelUrls(tunnel.tunnelid);
        logger.info(`Restored tunnel "${entry.name}"`, { tunnelId: tunnel.tunnelid, urls });

        // Same tunnel ID, so this replaces the entry the restore began with.
        trackTunnelStart(tunnel.tunnelid, entry.configId, entry.name, entry.origin, entry.config, SessionMode.Detached);

        // Register resilience listeners
        await manager.registerWorkerErrorListner(tunnel.tunnelid, (_id, error) => {
            logger.error(`[${entry.name}] Fatal error: ${error.message}`);
        });
        await manager.registerReconnectingListener(tunnel.tunnelid, (_id, retryCnt) => {
            logger.info(`[${entry.name}] Reconnecting (attempt #${retryCnt})`);
        });
        await manager.registerReconnectionCompletedListener(tunnel.tunnelid, (_id, newUrls) => {
            logger.info(`[${entry.name}] Reconnected`, { urls: newUrls });
        });
        await manager.registerReconnectionFailedListener(tunnel.tunnelid, (_id, retryCnt) => {
            logger.error(`[${entry.name}] Reconnection failed after ${retryCnt} attempts`);
        });
    } catch (err) {
        logger.error(`Failed to restore tunnel "${entry.name}"`, { error: errorMessage(err) });
        // It is not running, so the next daemon must not restore it.
        removeTunnelFromState(daemonState, entry.tunnelId);
        persistDaemonState(daemonState);
    }
}

/**
 * Restore tunnels from crash recovery state.
 * Only restores detached tunnels (foreground tunnels have no CLI to attach to).
 *
 * All tunnels start at the same time. A start is about 2 s of waiting for the server, and one after
 * another that was 2 s of downtime per tunnel. Each tunnel has its own worker thread, so the starts
 * do not wait for each other.
 *
 * Exported for tests.
 */
export async function restoreCrashedTunnels(manager: TunnelManager): Promise<void> {
    const savedState = loadDaemonState();
    if (!savedState || savedState.tunnels.length === 0) return;

    const detachedTunnels = newestPerConfig(savedState.tunnels.filter(t => t.mode === "detached"));
    if (detachedTunnels.length === 0) {
        logger.info("Crash recovery: no detached tunnels to restore");
        clearDaemonState();
        return;
    }

    logger.info(`Crash recovery: restoring ${detachedTunnels.length} detached tunnel(s)`);

    // The state file keeps every tunnel until it runs or its start fails. A daemon that dies during
    // the restore leaves all of them for the next one. Without this the 1st tunnel start rewrote the
    // file from an empty daemonState and the rest were lost.
    daemonState = { tunnels: [...detachedTunnels], lastUpdated: "" };
    persistDaemonState(daemonState);

    // restoreTunnel() handles its own failure, so one tunnel cannot stop the others.
    await Promise.all(detachedTunnels.map(entry => restoreTunnel(manager, entry)));
}

export async function runDaemonChild(opts: RunDaemonOptions = {}): Promise<DaemonHandle> {
    const installSignalHandlers = opts.installSignalHandlers ?? true;
    const exitOnFailure = opts.exitOnFailure ?? true;
    daemonHost = opts.host ?? DaemonHost.CLI;

    ensurePinggyConfigDir();

    // Configure logging to daemon log file.
    const initialLevel = configuredLogLevel();
    setLogLevel(initialLevel);
    ensurePinggyLogDir();
    const logPath = getDaemonLogPath();
    enablePackageLogging({
        level: initialLevel,
        filePath: logPath,
        stdout: false,
        enableSdkLog: true,
    });

    logger.info("Daemon starting", { pid: process.pid, inProcess: !installSignalHandlers });

    // Exit code 0, so systemd's Restart=on-failure does not start it again.
    if (!acquireDaemonLock()) {
        logger.info("Another daemon holds daemon.lock. Exiting.");
        if (exitOnFailure) process.exit(0);
        throw new DaemonLockHeldError();
    }

    const manager = TunnelManager.getInstance();
    const ipcServer = new IPCServer();
    const sessionTracker = new SessionTracker();

    // Wire session tracker to IPC server
    ipcServer.setOnSessionDisconnect((session) => {
        sessionTracker.onSessionDisconnect(session);
    });
    ipcServer.setSessionTracker(sessionTracker);
    setDaemonSessionTracker(sessionTracker);

    // Built once the port is known: its run reads the tunnel list from this daemon's own port.
    let deviceAgentHost: DeviceAgentHost | null = null;

    let cleanedUp = false;
    const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        logger.info("Daemon shutting down");
        // Before the state file goes: a closed host writes nothing more to it.
        try { void deviceAgentHost?.close(); } catch {  }
        try { removeDaemonInfo(); } catch {  }
        try { releaseDaemonLock(); } catch {  }
        try { clearDaemonState(); } catch {  }
        try { sessionTracker.destroy(); } catch {  }
        setDaemonSessionTracker(null);
        try { detachAllTunnelLoggers(); } catch {}
        try { manager.stopAllTunnels(); } catch {  }
        try { void ipcServer.close(); } catch {  }
    };

    if (installSignalHandlers) {
        process.on("SIGTERM", () => { cleanup(); process.exit(0); });
        process.on("SIGINT", () => { cleanup(); process.exit(0); });

        process.on("uncaughtException", (err) => {
            logger.error("Daemon uncaught exception", { error: err.message, stack: err.stack });
        });
        process.on("unhandledRejection", (reason) => {
            logger.error("Daemon unhandled rejection", { reason: String(reason) });
        });
    }

    try {
        const port = await ipcServer.listen();

        deviceAgentHost = new DeviceAgentHost(machineDeviceAgentHostDependencies(port, {
            recordRunning: saveDeviceAgent,
            recordStopped: forgetDeviceAgent,
        }));
        ipcServer.setDeviceAgentHost(deviceAgentHost);

        const info: DaemonInfo = {
            pid: process.pid,
            port,
            startedAt: new Date().toISOString(),
            host: daemonHost,
            ipcVersion: MIN_IPC_VERSION,
            ipcMaxVersion: IPC_VERSION,
            cliVersion: getVersion(),
            bootId: currentBootId() ?? undefined,
        };
        writeDaemonInfo(info);
        logger.info("Daemon info written", info);

        await restoreCrashedTunnels(manager);

        const configs = opts.skipAutoStart ? [] : getAutoStartConfigs();
        if (opts.skipAutoStart) {
            logger.info("Auto-start tunnels skipped: the host restarted this daemon");
        } else if (configs.length > 0) {
            logger.info(`Starting ${configs.length} auto-start tunnel(s)`);
            // At the same time, like the restore above: the daemon is not ready until all are up.
            await Promise.all(configs.map(async (saved) => {
                try {
                    await startSavedTunnel(saved, manager);
                } catch (err) {
                    logger.error(`Failed to start tunnel "${saved.name}"`, { error: errorMessage(err) });
                }
            }));
        } else {
            logger.info("No auto-start tunnels configured");
        }

        // Last, so the 1st device/tunnels frame already lists the restored and auto-start tunnels.
        const savedAgent = savedDeviceAgent();
        if (savedAgent) {
            await startSavedDeviceAgent(deviceAgentHost, savedAgent);
        }

        // Only now. A start that fails exits through the catch below, and cleanup() there would
        // delete the crash state of the tunnels this daemon was meant to restore.
        if (installSignalHandlers) process.on("exit", cleanup);

        logger.info("Daemon ready", { pid: process.pid, port });

        return {
            pid: process.pid,
            port,
            shutdown: cleanup,
        };
    } catch (err) {
        logger.error("Daemon failed to start", { error: errorMessage(err) });
        removeDaemonInfo();
        releaseDaemonLock();
        if (exitOnFailure) {
            process.exit(1);
        }
        throw err;
    }
}
