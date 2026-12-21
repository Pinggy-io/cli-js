/**
 * Daemon lifecycle management.
 * Handles spawning, stopping, status checking, and stale PID cleanup.
 */
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { SpawnOptions, StdioOptions, spawn } from "node:child_process";
import { getDaemonInfoPath, getDaemonLockPath, getDaemonLogPath } from "../../utils/configDir.js";
import { DaemonInfo, DaemonHandle } from "./daemonChild.js";
import { DaemonHost, IPC_VERSION, MIN_IPC_VERSION, SessionMode, ShutdownStatus } from "../ipc/ipcRoutes.js";
import { logger } from "../../logger.js";
import { ClientOrigin } from "../ipc/ipcClient.js";
import type { TunnelResponseV2 } from "../../remote_management/handler.js";
import { TunnelStateType } from "../../types.js";
import { errorMessage, getLocalAddress, getVersion } from "../../utils/util.js";
import CLIPrinter from "../../utils/printer.js";
import { readUpdateState, writeUpdateState } from "../../update/updateState.js";
import { isPackagedBinary } from "../../devices/terminal/nodePtyRuntime.js";
import { unixLayoutPaths } from "../../update/installKind.js";
import { startedInEarlierBoot } from "./bootId.js";

let inProcessHandle: DaemonHandle | null = null;

/** Starts a daemon and resolves once daemon.json names a live one: its own, or another that won daemon.lock. */
export type DaemonLauncher = () => Promise<void>;

let daemonLauncher: DaemonLauncher | null = null;

/**
 * Lets the host start the daemon its own way. The Pinggy app sets this to start the daemon in a child
 * process it supervises, so a crash in the native library ends that child and not the app.
 * Pass null to go back to the built-in start.
 */
export function setDaemonLauncher(launcher: DaemonLauncher | null): void {
    daemonLauncher = launcher;
}

const DAEMON_SPAWN_TIMEOUT_MS = 8000;
const DAEMON_POLL_INTERVAL_MS = 200;
const SPAWN_FAILED_EXIT_CODE = -1;

/** Stops the daemon and starts a new one from the installed version. */
export const DAEMON_RESTART_COMMAND = "pinggy daemon restart";

/**
 * Check if a process with the given PID is alive.
 */
export function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0); // Signal 0: doesn't kill, just checks
        return true;
    } catch (err) {
        // EPERM: the process exists, but this one may not signal it. On Windows, the service task runs
        // without admin rights and gets EPERM for a daemon started from an Administrator shell.
        return (err as NodeJS.ErrnoException).code === "EPERM";
    }
}

/**
 * Read and validate daemon.json.
 * Returns null if file doesn't exist, is malformed, or PID is stale.
 * Automatically cleans up stale daemon.json.
 */
export function getDaemonInfo(): DaemonInfo | null {
    const infoPath = getDaemonInfoPath();
    if (!fs.existsSync(infoPath)) return null;

    try {
        const data = JSON.parse(fs.readFileSync(infoPath, "utf-8")) as DaemonInfo;
        if (!data.pid || !data.port) return null;

        // A daemon.json written in an earlier boot is stale, even if another process now has its PID.
        if (startedInEarlierBoot(data.bootId, data.startedAt) || !isProcessAlive(data.pid)) {
            logger.info("Stale daemon.json found, cleaning up", { stalePid: data.pid });
            try { fs.unlinkSync(infoPath); } catch { /* best effort */ }
            return null;
        }

        return data;
    } catch {
        return null;
    }
}

/**
 * Check if the daemon is currently running.
 */
export function isDaemonRunning(): boolean {
    return getDaemonInfo() !== null;
}

/**
 * Daemons from 0.5.0 to 0.5.6 write no `ipcVersion`. 0.5.7 added the field and changed no route, so they speak v1.
 * The Pinggy app up to 1.3.0 runs such a daemon.
 */
const IPC_VERSION_OF_UNVERSIONED_DAEMON = 1;

/** Oldest IPC version the daemon speaks. */
export function daemonIpcVersion(info: DaemonInfo): number {
    return info.ipcVersion ?? IPC_VERSION_OF_UNVERSIONED_DAEMON;
}

/** Newest IPC version the daemon speaks. Daemons before 0.7.3 speak 1 version and write only `ipcVersion`. */
function daemonIpcMaxVersion(info: DaemonInfo): number {
    return info.ipcMaxVersion ?? daemonIpcVersion(info);
}

/** True when the daemon speaks IPC `version`. */
export function daemonSpeaksIpcVersion(info: DaemonInfo, version: number): boolean {
    return daemonIpcVersion(info) <= version && version <= daemonIpcMaxVersion(info);
}

/** True when this build and the daemon speak at least 1 IPC version in common. */
export function isIpcCompatible(info: DaemonInfo): boolean {
    return daemonIpcVersion(info) <= IPC_VERSION && daemonIpcMaxVersion(info) >= MIN_IPC_VERSION;
}

function versionRange(min: number, max: number): string {
    return min === max ? `v${min}` : `v${min}-v${max}`;
}

/** "v1", or "v1-v2" for a daemon that speaks 2 versions. */
export function daemonIpcLabel(info: DaemonInfo): string {
    return versionRange(daemonIpcVersion(info), daemonIpcMaxVersion(info));
}

/** "daemon IPC v3, this CLI speaks v4": the versions an IPC mismatch message names. */
export function describeIpcVersions(info: DaemonInfo): string {
    return `daemon IPC ${daemonIpcLabel(info)}, this CLI speaks ${versionRange(MIN_IPC_VERSION, IPC_VERSION)}`;
}

/**
 * Explains an IPC version mismatch, with the fix. A daemon keeps the code it started with, so after an update of the
 * CLI or the app the 2 can speak no common version. The older side has to change: restarting a newer daemon from this
 * older copy would only make the newer CLI or app refuse it.
 */
export function ipcMismatchMessage(info: DaemonInfo): string {
    const versions = describeIpcVersions(info);
    const daemonIsOlder = daemonIpcMaxVersion(info) < MIN_IPC_VERSION;
    if (info.host === DaemonHost.APP) {
        return daemonIsOlder
            ? `The Pinggy app is running a daemon from an older version (${versions}). Update or restart the Pinggy app.`
            : `The Pinggy app is running a daemon from a newer version (${versions}). Update pinggy with "pinggy update".`;
    }
    if (daemonIsOlder) {
        return `A daemon from a different Pinggy CLI version is running (PID ${info.pid}; ${versions}). `
            + `Run "${DAEMON_RESTART_COMMAND}" and retry. This stops all running tunnels.`;
    }
    return `A daemon from a newer Pinggy CLI version is running (PID ${info.pid}; ${versions}). `
        + `Update this copy with "pinggy update" and retry.`;
}

/**
 * Tells the user once per CLI version that the daemon runs an older build. The daemon keeps the code it started with,
 * so after an update the 2 differ until it restarts.
 */
export function printDaemonVersionNoticeOnce(info: DaemonInfo, running: string = getVersion()): void {
    if (process.stdout.isTTY !== true || info.host === DaemonHost.APP) return;
    if (!running || info.cliVersion === running || readUpdateState().lastDaemonNoticeVersion === running) return;

    const runs = info.cliVersion ? `The daemon runs ${info.cliVersion}.` : "The daemon runs an older version.";
    // Written first, so a state file that cannot be written does not repeat the line on every command.
    if (writeUpdateState({ lastDaemonNoticeVersion: running })) {
        CLIPrinter.print(`${runs} Run "${DAEMON_RESTART_COMMAND}" to start ${running}. This stops all running tunnels.`);
    }
}

export interface DaemonSpawnArgs {
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
}

let installedBinaryForDaemon: string | null = null;

/**
 * Called after a downloaded binary installs itself. A daemon from the download would keep that file in use, so on
 * Windows the user could not delete it, and the daemon would not follow the installed copy's updates.
 */
export function startDaemonFromInstalledBinary(binaryPath: string): void {
    installedBinaryForDaemon = binaryPath;
}

/**
 * How to run this pinggy with `cliArgs` in a new process. An update can prune the versioned file a long-lived
 * foreground process runs from. That process keeps its code, but cannot start anything from that path, so it starts
 * the link. If a daemon started that way speaks another IPC version, the caller gets the usual mismatch error.
 */
export function pinggySpawnArgs(
    cliArgs: string[],
    isPackaged: boolean = isPackagedBinary(),
    executableExists: boolean = fs.existsSync(process.execPath),
    linkPath: string = unixLayoutPaths(os.homedir()).link,
    installedBinary: string | null = installedBinaryForDaemon,
): DaemonSpawnArgs {
    if (isPackaged && installedBinary) {
        return { command: installedBinary, args: cliArgs, env: { ...process.env } };
    }
    if (isPackaged && !executableExists) {
        return { command: linkPath, args: cliArgs, env: { ...process.env } };
    }
    return {
        command: process.execPath,
        args: [process.argv[1], ...cliArgs],
        env: { ...process.env },
    };
}

export function getDaemonSpawnArgs(
    isPackaged?: boolean,
    executableExists?: boolean,
    linkPath?: string,
    installedBinary?: string | null,
): DaemonSpawnArgs {
    return pinggySpawnArgs(["--_daemon-child"], isPackaged, executableExists, linkPath, installedBinary);
}

/** A process that outlives this one: in its own session on macOS and Linux, with no console window on Windows. */
function detachedSpawnOptions(stdio: StdioOptions, env: NodeJS.ProcessEnv): SpawnOptions {
    return { detached: true, stdio, env, ...(os.platform() === "win32" ? { windowsHide: true } : {}) };
}

/**
 * Runs this pinggy with `cliArgs` in a process that outlives this one, and resolves once it runs. Its output is
 * appended to `outputPath`, because no terminal shows it.
 *
 * @throws Error when the output file cannot be opened or the process does not start
 */
export async function spawnDetachedPinggy(cliArgs: string[], env: NodeJS.ProcessEnv,
                                          outputPath: string): Promise<void> {
    const { command, args } = pinggySpawnArgs(cliArgs);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const output = fs.openSync(outputPath, "a");
    try {
        const child = spawn(command, args, detachedSpawnOptions(["ignore", output, output], env));
        await new Promise<void>((resolve, reject) => {
            child.once("spawn", resolve);
            child.once("error", reject);
        });
        child.unref();
    } finally {
        // The child holds its own copy of the descriptor.
        fs.closeSync(output);
    }
}

/**
 * Start the daemon by forking a detached child process.
 * Waits for daemon.json to appear (confirms the child is ready).
 */
export async function startDaemon(): Promise<DaemonInfo> {
    const existing = getDaemonInfo();
    if (existing) {
        return existing;
    }

    const { command, args, env } = getDaemonSpawnArgs();
    logger.info("Spawning daemon child", { command, args });

    let stderrOutput = "";
    let exited = false;
    let exitCode: number | null = null;

    const child = spawn(command, args, detachedSpawnOptions(["ignore", "ignore", "pipe"], env));

    child.stderr?.on("data", (chunk: Buffer) => {
        stderrOutput += chunk.toString("utf-8");
    });
    child.on("exit", (code) => {
        exited = true;
        exitCode = code;
    });
    // Without a listener, a failed spawn is an unhandled event and takes this process down.
    child.on("error", (error) => {
        exited = true;
        exitCode = SPAWN_FAILED_EXIT_CODE;
        stderrOutput = errorMessage(error);
    });
    child.unref();

    // Exit code 0: another daemon holds daemon.lock and may still be starting, so keep polling.
    const info = await pollForDaemonInfo(DAEMON_SPAWN_TIMEOUT_MS, () => exited && exitCode !== 0);
    if (!info) {
        const logPath = getDaemonLogPath();
        if (exited) {
            const detail = stderrOutput.trim() || `Check ${logPath} for details.`;
            throw new Error(`Daemon child exited with code ${exitCode}. ${detail}`);
        }
        throw new Error(`Daemon failed to start within timeout. Check ${logPath} for details.`);
    }

    // Detach stderr now that daemon is running
    child.stderr?.removeAllListeners();
    child.stderr?.destroy();
    return info;
}

/**
 * Ensure a daemon is reachable, starting one if necessary.
 *
 * - If a daemon is already recorded in daemon.json and its PID is alive, returns its info.
 *   Throws if that daemon speaks a different IPC version (left over from another CLI build).
 * - With a launcher set (`setDaemonLauncher()`), the host starts the daemon and this waits for daemon.json.
 * - Inside Electron (`process.versions.electron`) with no launcher, starts the daemon in-process via
 *   runDaemonChild(). The host retrieve the handle with
 *   getInProcessDaemonHandle() to shut it down on app quit.
 * - Otherwise, spawns a detached daemon child.
 */
export async function ensureDaemonRunning(): Promise<DaemonInfo> {
    const existing = getDaemonInfo();
    if (existing) {
        if (!isIpcCompatible(existing)) throw new Error(ipcMismatchMessage(existing));
        return existing;
    }

    if (daemonLauncher) {
        const info = await startDaemonWith(daemonLauncher);
        if (!isIpcCompatible(info)) throw new Error(ipcMismatchMessage(info));
        return info;
    }

    if (process.versions.electron) {
        const { runDaemonChild } = await import("./daemonChild.js");
        const handle = await runDaemonChild({
            installSignalHandlers: false,
            exitOnFailure: false,
            host: DaemonHost.APP,
        });
        inProcessHandle = handle;
        return (
            getDaemonInfo() ?? {
                pid: handle.pid,
                port: handle.port,
                startedAt: new Date().toISOString(),
                host: DaemonHost.APP,
                ipcVersion: MIN_IPC_VERSION,
                ipcMaxVersion: IPC_VERSION,
            }
        );
    }

    return startDaemon();
}

/**
 * Starts a daemon some other way than this process's own spawn: a host's launcher, or a service. `start` may
 * return before the daemon writes daemon.json, so this waits for it.
 *
 * @throws Error when no daemon writes daemon.json in time
 */
export async function startDaemonWith(start: () => void | Promise<void>): Promise<DaemonInfo> {
    await start();
    const info = await pollForDaemonInfo(DAEMON_SPAWN_TIMEOUT_MS);
    if (!info) throw new Error(`Daemon failed to start. Check ${getDaemonLogPath()} for details.`);
    return info;
}

export function getInProcessDaemonHandle(): DaemonHandle | null {
    return inProcessHandle;
}

/**
 * Deletes daemon.json and daemon.lock when they name `pid`. A host that supervises the daemon calls this
 * right after its daemon process exits. Until the next daemon starts, both files would name a dead PID,
 * and a PID the OS gives to another process would read as a live daemon.
 */
export function removeDeadDaemonFiles(pid: number): void {
    for (const filePath of [getDaemonInfoPath(), getDaemonLockPath()]) {
        try {
            const record = JSON.parse(fs.readFileSync(filePath, "utf-8")) as { pid?: number };
            if (record.pid === pid) fs.rmSync(filePath, { force: true });
        } catch {
            // Missing or unreadable: nothing names this PID.
        }
    }
}

export interface ActiveTunnelSummary {
    tunnelId: string;
    name: string;
    localAddress: string;
    urls: string[];
    /** The saved config the tunnel runs. Absent when the daemon sends none. */
    configId?: string;
    /** How the daemon holds the tunnel. Absent from a daemon that predates the field. */
    mode?: SessionMode;
}

type ListedTunnel = TunnelResponseV2 & { mode?: SessionMode };

function isActive(tunnel: ListedTunnel): boolean {
    const state = tunnel?.status?.state;
    return state !== TunnelStateType.Closed && state !== TunnelStateType.Exited;
}

function summarize(tunnel: ListedTunnel): ActiveTunnelSummary {
    return {
        tunnelId: tunnel.tunnelid,
        name: tunnel.tunnelconfig?.name || tunnel.tunnelid.slice(0, 8),
        localAddress: getLocalAddress(tunnel.tunnelconfig),
        urls: tunnel.remoteurls ?? [],
        configId: tunnel.tunnelconfig?.configId || undefined,
        mode: tunnel.mode,
    };
}

/**
 * The tunnels running in the daemon `info` names, through GET /tunnels. A daemon on another IPC version answers too,
 * because the route takes no version.
 *
 * @returns null when the daemon does not answer, or answers with something other than a tunnel list
 */
export async function readActiveTunnels(
    info: DaemonInfo,
    origin: ClientOrigin = "cli",
): Promise<ActiveTunnelSummary[] | null> {
    const { IPCClient } = await import("../ipc/ipcClient.js");
    try {
        const tunnels = await new IPCClient(info.port, origin).listTunnels();
        if (!Array.isArray(tunnels)) return null;
        return tunnels.filter(isActive).map(summarize);
    } catch (err) {
        logger.warn("Failed to list tunnels from daemon", { error: errorMessage(err) });
        return null;
    }
}

/**
 * Snapshot of tunnels currently running in the daemon. Empty when no daemon runs or it does not answer.
 */
export async function getActiveTunnelSummaries(origin: ClientOrigin = "app"): Promise<ActiveTunnelSummary[]> {
    const info = getDaemonInfo();
    if (!info) return [];
    return (await readActiveTunnels(info, origin)) ?? [];
}

/**
 * Poll for daemon.json to appear on disk.
 */
function pollForDaemonInfo(timeoutMs: number, hasExited?: () => boolean): Promise<DaemonInfo | null> {
    return new Promise((resolve) => {
        const start = Date.now();
        const check = () => {
            const info = getDaemonInfo();
            if (info) {
                resolve(info);
                return;
            }
            // If the child already exited, no point waiting further
            if (hasExited?.()) {
                resolve(null);
                return;
            }
            if (Date.now() - start > timeoutMs) {
                resolve(null);
                return;
            }
            setTimeout(check, DAEMON_POLL_INTERVAL_MS);
        };
        check();
    });
}

export type StopDaemonResult =
    | { ok: true }
    | { ok: false; error: string; reason?: typeof DaemonHost.APP };


export async function stopDaemon(): Promise<StopDaemonResult> {
    const info = getDaemonInfo();
    if (!info) return { ok: false, error: "No daemon is running." };

    let daemonErrors: string[] = [];
    try {
        const { IPCClient } = await import("../ipc/ipcClient.js");
        const client = new IPCClient(info.port);
        const result = await client.shutdown();
        logger.debug("Sent shutdown command to daemon", { result });
        if (result?.status === ShutdownStatus.RefusedInApp) {
            return {
                ok: false,
                reason: DaemonHost.APP,
                error: "The daemon is running inside the Pinggy app.",
            };
        }
        if (Array.isArray(result?.errors)) daemonErrors = result.errors;
    } catch (e) {
        return { ok: false, error: `Failed to reach daemon: ${errorMessage(e)}` };
    }

    const exited = await waitForExit(info.pid, 5000);
    if (!exited) {
        const detail = daemonErrors.length > 0 ? ` Daemon reported: ${daemonErrors.join("; ")}` : "";
        return { ok: false, error: `Daemon PID ${info.pid} did not exit within 5s.${detail}` };
    }

    if (daemonErrors.length > 0) {
        return { ok: false, error: `Daemon exited but reported errors: ${daemonErrors.join("; ")}` };
    }
    return { ok: true };
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!isProcessAlive(pid)) return true;
        await new Promise((r) => setTimeout(r, 100));
    }
    return !isProcessAlive(pid);
}
