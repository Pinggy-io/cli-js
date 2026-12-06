/**
 * `pinggy daemon restart [-f]`: stop the daemon as `daemon stop` does, then start a new one from the installed
 * version. Every tunnel stops. Only auto-start tunnels and the device agent start again, so it asks first when
 * something runs. `-f` skips the question. In a device terminal the daemon opened, the stop would end this CLI, so
 * the restart goes on in a process that outlives it.
 */
import pico from "picocolors";
import { DaemonHost, SessionMode } from "../../../daemon/ipc/ipcRoutes.js";
import type { DaemonInfo } from "../../../daemon/lifecycle/daemonChild.js";
import { savedDeviceAgent } from "../../../daemon/lifecycle/daemonConfig.js";
import {
    ActiveTunnelSummary, DAEMON_RESTART_COMMAND, StopDaemonResult, describeIpcVersions, isIpcCompatible,
    isProcessAlive, readActiveTunnels, spawnDetachedPinggy, startDaemon, startDaemonWith, stopDaemon,
} from "../../../daemon/lifecycle/daemonManager.js";
import {
    DaemonServiceOwner, daemonServiceOwner, queueSystemdRestart, startDaemonService, toolError,
} from "../../../daemon/lifecycle/serviceInstaller.js";
import {
    isAgentRunning, machineBackgroundAgentDependencies, readBackgroundAgent,
} from "../../../devices/backgroundAgent.js";
import {
    Prompter, askOrCancel, isInteractiveTerminal, isYesAnswer, terminalPrompter,
} from "../../../devices/login/prompts.js";
import { runsInTerminalOf, withoutTerminalHost } from "../../../devices/terminal/terminalHost.js";
import { getDaemonLogPath } from "../../../utils/configDir.js";
import { EXIT_FAILED, EXIT_OK } from "../../../utils/exitCodes.js";
import CLIPrinter from "../../../utils/printer.js";
import { errorMessage, getLocalAddress } from "../../../utils/util.js";
import { SavedTunnelConfig, getAutoStartConfigs } from "../../configStore.js";

const NO_TERMINAL_MESSAGE = `${DAEMON_RESTART_COMMAND} asks first while tunnels or the device agent run. `
    + "Run it in a terminal, or add -f to restart without asking.";
const APP_REFUSAL = "The Pinggy daemon runs inside the Pinggy desktop app. Restart the Pinggy app to restart it.";
const MAX_LISTED_TUNNELS = 10;
/** What the process that outlives a device terminal runs. The question was answered in that terminal. */
const RESTART_HELPER_ARGS = ["daemon", "restart", "-f"];
const AGENT_LINE = "Remote terminal sessions on this device end.";
const THIS_TERMINAL_LINE = "This terminal is one of them. The restart goes on in the background after it closes.";

export interface DaemonRestartOptions {
    /** `-f`: restart without asking. */
    skipConfirmation: boolean;
}

/** What a restart stops and what starts again, read before the question. */
export interface RestartPreview {
    /** The tunnels that run now. Null when the daemon's tunnel list could not be read. */
    running: ActiveTunnelSummary[] | null;
    autoStart: SavedTunnelConfig[];
    /** True while the daemon runs the device agent. */
    agentRuns: boolean;
    /** True in a device terminal the daemon opened, which the restart ends. */
    inThisTerminal: boolean;
}

export interface DaemonRestartDependencies {
    readTunnels(info: DaemonInfo): Promise<ActiveTunnelSummary[] | null>;
    autoStartConfigs(): SavedTunnelConfig[];
    agentRuns(): Promise<boolean>;
    /** True when daemon-config.json saves the agent, so the next daemon starts it. */
    agentSaved(): boolean;
    serviceOwner(info: DaemonInfo): DaemonServiceOwner | null;
    stopDaemon(): Promise<StopDaemonResult>;
    isProcessAlive(pid: number): boolean;
    startDaemon(): Promise<DaemonInfo>;
    startService(owner: DaemonServiceOwner): Promise<DaemonInfo>;
    /** True when this CLI runs in a device terminal the daemon `pid` opened. Stopping that daemon ends this CLI. */
    runsInTerminalOf(pid: number): boolean;
    /** Has systemd restart the daemon's unit, and returns before the stop. */
    queueSystemdRestart(): void;
    /** Starts `pinggy daemon restart -f` in a process that outlives this one. */
    spawnRestartHelper(): Promise<void>;
    isInteractive(): boolean;
    prompter: Prompter;
    print(message: string): void;
    printSuccess(message: string): void;
    printError(message: string): void;
}

export function machineDaemonRestartDependencies(): DaemonRestartDependencies {
    return {
        readTunnels: (info) => readActiveTunnels(info),
        autoStartConfigs: getAutoStartConfigs,
        agentRuns: backgroundAgentRuns,
        agentSaved: () => savedDeviceAgent() !== null,
        serviceOwner: (info) => daemonServiceOwner(info),
        stopDaemon,
        isProcessAlive,
        startDaemon,
        startService: (owner) => startDaemonWith(() => startDaemonService(owner)),
        runsInTerminalOf: (pid) => runsInTerminalOf(pid),
        queueSystemdRestart: () => queueSystemdRestart(),
        // Without the variable, so the helper restarts in place and does not hand off again.
        spawnRestartHelper: () => spawnDetachedPinggy(RESTART_HELPER_ARGS, withoutTerminalHost(process.env),
            getDaemonLogPath()),
        isInteractive: isInteractiveTerminal,
        prompter: terminalPrompter,
        print: (message) => CLIPrinter.print(message),
        printSuccess: (message) => CLIPrinter.success(message),
        printError: (message) => CLIPrinter.error(message),
    };
}

/**
 * `readBackgroundAgent()` does not ask a daemon on another IPC version, and that is the usual daemon to restart.
 * Such a daemon runs the agent that daemon-config.json saves.
 */
async function backgroundAgentRuns(): Promise<boolean> {
    const reading = await readBackgroundAgent(machineBackgroundAgentDependencies());
    return reading ? isAgentRunning(reading.status) : savedDeviceAgent() !== null;
}

/**
 * Restarts the daemon `info` names. The caller starts a daemon when none runs.
 *
 * @returns the process exit code
 */
export async function runDaemonRestart(info: DaemonInfo, options: DaemonRestartOptions,
                                       dependencies: DaemonRestartDependencies): Promise<number> {
    if (info.host === DaemonHost.APP) {
        dependencies.printError(APP_REFUSAL);
        return EXIT_FAILED;
    }
    const inThisTerminal = dependencies.runsInTerminalOf(info.pid);
    const autoStart = dependencies.autoStartConfigs();
    if (!options.skipConfirmation) {
        const refusal = await askBeforeRestart(info, autoStart, inThisTerminal, dependencies);
        if (refusal !== null) return refusal;
    }

    // Read before the stop: once the daemon exits, no service names its PID.
    const owner = dependencies.serviceOwner(info);
    return inThisTerminal
        ? handOffRestart(info, owner, dependencies)
        : restartHere(info, owner, autoStart, dependencies);
}

async function restartHere(info: DaemonInfo, owner: DaemonServiceOwner | null, autoStart: SavedTunnelConfig[],
                           dependencies: DaemonRestartDependencies): Promise<number> {
    dependencies.print(pico.cyanBright(`Restarting the daemon (PID ${info.pid})...`));
    if (!(await stopOldDaemon(info, dependencies))) return EXIT_FAILED;

    let started: DaemonInfo;
    try {
        started = await startNewDaemon(owner, dependencies);
    } catch (err) {
        dependencies.printError(`The daemon stopped, but a new one did not start: ${errorMessage(err)}`);
        return EXIT_FAILED;
    }
    if (!isIpcCompatible(started)) {
        dependencies.printError(`The new daemon, PID ${started.pid}, runs another version than this pinggy `
            + `(${describeIpcVersions(started)}).`);
        return EXIT_FAILED;
    }
    printRestarted(started, autoStart, dependencies);
    return EXIT_OK;
}

/**
 * The stop kills this CLI with its terminal, before it could start the next daemon. So something that outlives the
 * terminal restarts the daemon: systemd for its own unit, since this CLI is inside that unit's cgroup, otherwise a
 * detached `pinggy daemon restart -f`. The lines print first: the stop can end this CLI as soon as it is handed off.
 * Nothing has stopped when the handoff fails.
 */
async function handOffRestart(info: DaemonInfo, owner: DaemonServiceOwner | null,
                              dependencies: DaemonRestartDependencies): Promise<number> {
    dependencies.print(pico.cyanBright(`Restarting the daemon (PID ${info.pid}) in the background.`));
    dependencies.print("This terminal closes when the daemon stops. "
        + "Reconnect in a few seconds, then run pinggy daemon status.");
    try {
        if (owner === DaemonServiceOwner.Systemd) {
            dependencies.queueSystemdRestart();
        } else {
            await dependencies.spawnRestartHelper();
        }
    } catch (err) {
        dependencies.printError(`Could not restart the daemon in the background: ${toolError(err)}`);
        dependencies.print("Nothing restarted.");
        return EXIT_FAILED;
    }
    return EXIT_OK;
}

/** @returns null to go on with the restart, or the exit code to end with */
async function askBeforeRestart(info: DaemonInfo, autoStart: SavedTunnelConfig[], inThisTerminal: boolean,
                                dependencies: DaemonRestartDependencies): Promise<number | null> {
    const preview: RestartPreview = {
        running: await dependencies.readTunnels(info),
        autoStart,
        agentRuns: await dependencies.agentRuns(),
        inThisTerminal,
    };
    if (!somethingStops(preview)) return null;
    if (!dependencies.isInteractive()) {
        dependencies.printError(NO_TERMINAL_MESSAGE);
        return EXIT_FAILED;
    }
    describeRestart(preview).forEach((line) => dependencies.print(line));
    dependencies.print("");
    const answer = await askOrCancel(dependencies.prompter, restartQuestion(preview));
    if (answer === null) {
        dependencies.print(pico.yellow("Cancelled. Nothing restarted."));
        return EXIT_FAILED;
    }
    if (!isYesAnswer(answer)) {
        dependencies.print("Nothing restarted.");
        return EXIT_OK;
    }
    return null;
}

/** False when nothing runs, so the restart loses nothing and asks nothing. */
function somethingStops({ running, agentRuns, inThisTerminal }: RestartPreview): boolean {
    return running === null || running.length > 0 || agentRuns || inThisTerminal;
}

/**
 * False while the old daemon still runs. A new daemon would find daemon.lock held and exit. A daemon that exited
 * although a shutdown step failed counts as stopped.
 */
async function stopOldDaemon(info: DaemonInfo, dependencies: DaemonRestartDependencies): Promise<boolean> {
    const result = await dependencies.stopDaemon();
    if (result.ok) return true;
    if (dependencies.isProcessAlive(info.pid)) {
        dependencies.printError(`${result.error} No new daemon started.`);
        return false;
    }
    dependencies.print(pico.yellow(result.error));
    return true;
}

/**
 * Through the service that ran the old daemon, so the new one runs under it too. Spawned when no service ran it, or
 * the service did not start it.
 */
async function startNewDaemon(owner: DaemonServiceOwner | null,
                              dependencies: DaemonRestartDependencies): Promise<DaemonInfo> {
    if (owner) {
        try {
            return await dependencies.startService(owner);
        } catch (err) {
            dependencies.print(pico.yellow(`Could not start the daemon through ${owner}: ${toolError(err)}`));
            dependencies.print("Starting it directly.");
        }
    }
    return dependencies.startDaemon();
}

function printRestarted(started: DaemonInfo, autoStart: SavedTunnelConfig[],
                        dependencies: DaemonRestartDependencies): void {
    const version = started.cliVersion ? `, version ${started.cliVersion}` : "";
    dependencies.printSuccess(`Daemon restarted. PID ${started.pid}${version}.`);
    if (autoStart.length > 0) {
        dependencies.print(`Starting ${countOf(autoStart.length, "auto-start tunnel")}: `
            + `${autoStart.map((config) => config.name).join(", ")}. Run pinggy ps to see them.`);
    }
    if (dependencies.agentSaved()) {
        dependencies.print("The device agent is reconnecting. Run pinggy device status to check it.");
    }
}

// The question

/** The lines before the question: what stops, what starts again, and what else ends. */
export function describeRestart(preview: RestartPreview): string[] {
    const { running, autoStart, agentRuns, inThisTerminal } = preview;
    const sections = running === null
        ? [unlistedTunnelsSection(autoStart)]
        : [runningTunnelsSection(running, autoStart), waitingAutoStartSection(running, autoStart)];
    if (agentRuns || inThisTerminal) sections.push(inThisTerminal ? [AGENT_LINE, THIS_TERMINAL_LINE] : [AGENT_LINE]);
    return sections
        .filter((section) => section.length > 0)
        .flatMap((section, index) => (index === 0 ? section : ["", ...section]));
}

export function restartQuestion({ running }: RestartPreview): string {
    const stopping = running?.length ?? 0;
    return stopping > 0
        ? `Restart the daemon and stop ${countOf(stopping, "tunnel")}? [y/N] `
        : "Restart the daemon? [y/N] ";
}

interface TunnelRow {
    name: string;
    localAddress: string;
    outcome?: string;
}

function runningTunnelsSection(running: ActiveTunnelSummary[], autoStart: SavedTunnelConfig[]): string[] {
    if (running.length === 0) return [];
    const autoStartIds = new Set(autoStart.map((config) => config.configId));
    const heading = running.length === 1 ? "A restart stops this tunnel:" : `A restart stops these ${running.length} tunnels:`;
    const rows = running.map((tunnel) => ({ ...tunnel, outcome: outcomeOf(tunnel, autoStartIds) }));
    return [heading, ...tunnelRows(rows, "pinggy ps")];
}

/** Auto-start configs that do not run now. The new daemon starts them too. */
function waitingAutoStartSection(running: ActiveTunnelSummary[], autoStart: SavedTunnelConfig[]): string[] {
    const runningIds = new Set(running.map((tunnel) => tunnel.configId));
    const waiting = autoStart.filter((config) => !runningIds.has(config.configId));
    if (waiting.length === 0) return [];
    const heading = running.length > 0
        ? "Also starts after the restart (auto-start, not running now):"
        : "Starts after the restart (auto-start, not running now):";
    const rows = waiting.map((config) => ({ name: config.name, localAddress: getLocalAddress(config.tunnelConfig) }));
    return [heading, ...tunnelRows(rows, "pinggy config list")];
}

function unlistedTunnelsSection(autoStart: SavedTunnelConfig[]): string[] {
    const startsAgain = autoStart.length > 0
        ? `Only auto-start tunnels start again: ${autoStart.map((config) => config.name).join(", ")}.`
        : "No tunnel starts again: no saved config has auto-start on.";
    return ["Could not list the daemon's tunnels. A restart stops every one of them.", startsAgain];
}

function outcomeOf(tunnel: ActiveTunnelSummary, autoStartIds: Set<string>): string {
    const startsAgain = tunnel.configId !== undefined && autoStartIds.has(tunnel.configId);
    const fate = startsAgain ? "starts again (auto-start)" : "stays stopped";
    const outcome = tunnel.mode === SessionMode.Foreground ? `${fate}, its terminal exits` : fate;
    return startsAgain ? pico.green(outcome) : pico.yellow(outcome);
}

/** 1 indented row per tunnel, in columns, at most MAX_LISTED_TUNNELS. `listCommand` lists the rest. */
function tunnelRows(rows: TunnelRow[], listCommand: string): string[] {
    const shown = rows.slice(0, MAX_LISTED_TUNNELS);
    const nameWidth = Math.max(...shown.map((row) => row.name.length));
    const addressWidth = Math.max(...shown.map((row) => row.localAddress.length));
    const lines = shown.map((row) => (row.outcome
        ? `  ${row.name.padEnd(nameWidth)}   ${row.localAddress.padEnd(addressWidth)}   ${row.outcome}`
        : `  ${row.name.padEnd(nameWidth)}   ${row.localAddress}`));
    const hidden = rows.length - shown.length;
    if (hidden > 0) lines.push(`  and ${hidden} more. Run ${listCommand} to see all.`);
    return lines;
}

function countOf(count: number, noun: string): string {
    return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
