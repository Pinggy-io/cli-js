import pico from "picocolors";
import { logger } from "../logger.js";
import CLIPrinter from "../utils/printer.js";
import { getDaemonLogPath } from "../utils/configDir.js";
import { errorMessage } from "../utils/util.js";
import { isErrorResponse } from "../types.js";
import { DaemonInfo } from "../daemon/lifecycle/daemonChild.js";
import {
    DAEMON_RESTART_COMMAND, ensureDaemonRunning, getDaemonInfo, isIpcCompatible,
} from "../daemon/lifecycle/daemonManager.js";
import { forgetDeviceAgent, savedDeviceAgent } from "../daemon/lifecycle/daemonConfig.js";
import { HTTP_NOT_FOUND, IPCClient, IPCHttpError } from "../daemon/ipc/ipcClient.js";
import { DaemonHost, DeviceAgentState, DeviceAgentStatus } from "../daemon/ipc/ipcRoutes.js";
import { DeviceIdentity, readDeviceIdentity } from "./deviceIdentity.js";
import { DEFAULT_SERVER, DeviceAgentEnd, startDeviceAgent } from "./deviceAgent.js";
import { DeviceAgentReporter, printDeviceUrl, printingReporter } from "./deviceAgentReporter.js";
import { EXIT_FAILED, EXIT_OK } from "../utils/exitCodes.js";
import { ForegroundAgentRecord, readForegroundAgent } from "./foregroundAgent.js";

/**
 * The CLI's half of `pinggy device connect` and `pinggy device login` without `--foreground`: hand the agent
 * to the daemon, as `pinggy start -b` hands it a tunnel, then exit once the device is connected.
 *
 * The token never goes over IPC. device.json is the hand-off: the CLI writes it, and the daemon reads it.
 * A token that differs from device.json is checked here first, with 1 handshake that ends at `welcome`.
 * `welcome` writes device.json, as in the foreground. A token the dashboard refuses never reaches the file.
 *
 * `device stop`, `device status`, `device remove`, and the refusal of a foreground agent while the
 * daemon runs one, read the daemon's agent here too.
 */

/** How often the CLI asks the daemon whether the device connected. */
const POLL_INTERVAL_MILLIS = 500;

/** How long the CLI waits for `connected` before it leaves the daemon to it. */
const CONNECT_WAIT_MILLIS = 15_000;

/** Printed once the daemon starts the agent, before the wait. Once the CLI exits, these are how the user reaches it. */
const MANAGE_COMMANDS: ReadonlyArray<readonly [command: string, purpose: string]> = [
    ["pinggy device status", "Show this device, and whether its agent runs"],
    ["pinggy device stop", "Stop the agent until the daemon starts again. The device shows offline"],
    ["pinggy device start", "Start the agent again after a stop"],
    ["pinggy device connect", "Same as start"],
    ["pinggy device remove", "Stop the agent and forget this machine's credential"],
];

/** How `startAgentInBackground()` reports, beyond the target. */
export interface BackgroundStartOptions {
    /** A login just printed the email and the device's link, so the connected message leaves them out. */
    signInShown?: boolean;
    /** The file access answer. The check of a new token writes it to device.json with the token. */
    fileManager?: boolean;
}

/** The daemon calls this file makes. A subset of IPCClient, so a test needs no daemon. */
export type DeviceAgentDaemonClient = Pick<IPCClient, "getDeviceAgentStatus" | "startDeviceAgent" | "stopDeviceAgent">;

/** Everything this file touches, so a test runs it with no daemon, no dashboard and no terminal. */
export interface BackgroundAgentDependencies {
    readIdentity(): DeviceIdentity | null;
    /** The agent another terminal runs with `--foreground`, from device-agent.json. */
    readForegroundAgent(): ForegroundAgentRecord | null;
    /** The running daemon, from daemon.json. Never starts one. */
    findDaemon(): DaemonInfo | null;
    /** True when every daemon start runs the background agent. */
    hasSavedAgent(): boolean;
    /** For `device remove`: daemon starts no longer run the agent. */
    forgetSavedAgent(): void;
    /** The running daemon, or a new one. Throws when the one running speaks another IPC version. */
    ensureDaemon(): Promise<DaemonInfo>;
    client(port: number): DeviceAgentDaemonClient;
    /** 1 handshake with this token, ended at `welcome`, which writes device.json, with `fileManager` when given. */
    verify(token: string, manage: string | undefined, fileManager?: boolean): Promise<DeviceAgentEnd>;
    sleep(millis: number): Promise<void>;
    now(): number;
    print(message: string): void;
    printSuccess(message: string): void;
    printWarning(message: string): void;
    printError(message: string): void;
    daemonLogPath(): string;
}

/** The token and the server a command resolved, as `resolveConnectTarget()` returns them. */
export interface AgentTarget {
    token: string;
    /** Undefined dials dashboard.pinggy.io. */
    manage: string | undefined;
}

/** What the running daemon reports about its agent. */
export interface BackgroundAgentReading {
    daemon: DaemonInfo;
    status: DeviceAgentStatus;
}

/** A verify prints only what goes wrong. The daemon's run reports the device once it connects. */
const verifyingReporter: DeviceAgentReporter = {
    connecting: () => undefined,
    connected: () => undefined,
    reconnecting: () => undefined,
    warn: (message) => CLIPrinter.warn(message),
    // The caller prints the error the run ends with.
    failed: () => undefined,
    replacingDevice: printingReporter.replacingDevice,
};

export function machineBackgroundAgentDependencies(): BackgroundAgentDependencies {
    return {
        readIdentity: readDeviceIdentity,
        readForegroundAgent,
        findDaemon: getDaemonInfo,
        hasSavedAgent: () => savedDeviceAgent() !== null,
        forgetSavedAgent: forgetDeviceAgent,
        ensureDaemon: ensureDaemonRunning,
        client: (port) => new IPCClient(port, "cli"),
        verify: (token, manage, fileManager) => startDeviceAgent(token, manage, {
            verifyOnly: true, reporter: verifyingReporter, fileManager,
        }).done,
        sleep: (millis) => new Promise((resolve) => setTimeout(resolve, millis)),
        now: () => Date.now(),
        print: (message) => CLIPrinter.print(message),
        printSuccess: (message) => CLIPrinter.success(message),
        printWarning: (message) => CLIPrinter.warn(message),
        printError: (message) => CLIPrinter.error(message),
        daemonLogPath: getDaemonLogPath,
    };
}

export function isAgentRunning(status: DeviceAgentStatus): boolean {
    return status.state !== DeviceAgentState.Stopped;
}

/** True when the token or the server is not what device.json holds, so the target is not yet proven. */
export function differsFromStored(target: AgentTarget, stored: DeviceIdentity | null): boolean {
    if (!stored?.token) return true;
    return stored.token !== target.token || stored.server !== (target.manage || DEFAULT_SERVER);
}

/** What a newer CLI says to a daemon that predates the device routes and answers them with 404. */
export function olderDaemonMessage(daemon: DaemonInfo): string {
    if (daemon.host === DaemonHost.APP) {
        return "The Pinggy app runs an older daemon. Update the Pinggy app, or quit it and run this again.";
    }
    return `The running daemon predates background devices. Run ${DAEMON_RESTART_COMMAND}, then retry. `
        + "This stops all running tunnels.";
}

/**
 * The daemon's agent. Null with no daemon, one on another IPC version, one that predates the device routes, or one
 * that does not answer. Never starts a daemon.
 */
export async function readBackgroundAgent(dependencies: BackgroundAgentDependencies):
    Promise<BackgroundAgentReading | null> {
    const daemon = dependencies.findDaemon();
    if (!daemon || !isIpcCompatible(daemon)) {
        return null;
    }
    try {
        return { daemon, status: await dependencies.client(daemon.port).getDeviceAgentStatus() };
    } catch (err) {
        logger.debug("No background device agent to read", { error: errorMessage(err) });
        return null;
    }
}

/**
 * `connect` and `login`, without `--foreground`: the daemon runs the agent on `target`. Checks a target
 * device.json does not hold yet, then starts the daemon's agent and waits for it to connect.
 *
 * @returns the process exit code
 */
export async function startAgentInBackground(target: AgentTarget, dependencies: BackgroundAgentDependencies,
                                             options: BackgroundStartOptions = {}): Promise<number> {
    if (differsFromStored(target, dependencies.readIdentity())) {
        const verified = await dependencies.verify(target.token, target.manage, options.fileManager);
        if (verified.error || !verified.welcomed) {
            dependencies.printError(verified.error?.message ?? "The device did not connect. Nothing changed.");
            return EXIT_FAILED;
        }
    }

    let daemon: DaemonInfo;
    try {
        daemon = await dependencies.ensureDaemon();
    } catch (err) {
        dependencies.printError(errorMessage(err));
        return EXIT_FAILED;
    }

    const client = dependencies.client(daemon.port);
    try {
        const started = await client.startDeviceAgent();
        if (isErrorResponse(started)) {
            dependencies.printError(started.message);
            return EXIT_FAILED;
        }
    } catch (err) {
        dependencies.printError(daemonFailureMessage(err, daemon));
        return EXIT_FAILED;
    }
    // Only now: the daemon or its start can still refuse above, and then nothing started.
    printManageCommands(dependencies);
    dependencies.print(pico.cyanBright("Starting the device agent in the background..."));
    return waitUntilConnected(client, daemon, options, dependencies);
}

/**
 * `pinggy device stop`: ends the daemon's run only. The agent stays saved, so the next daemon start runs it
 * again. `pinggy device remove` forgets it.
 *
 * @returns the process exit code
 */
export async function stopAgentInBackground(dependencies: BackgroundAgentDependencies): Promise<number> {
    const reading = await readBackgroundAgent(dependencies);
    if (!reading || !isAgentRunning(reading.status)) {
        dependencies.print(pico.yellow("No device agent is running in the background."));
        return EXIT_OK;
    }
    if (!(await stopReadAgent(reading, dependencies))) {
        return EXIT_FAILED;
    }
    dependencies.printSuccess("Stopped. The device shows offline in the dashboard until the daemon starts again.");
    return EXIT_OK;
}

/**
 * `pinggy device remove` runs this before it deletes device.json. A running agent would keep the machine
 * online and write the file back on its next `welcome`.
 *
 * @returns true when no background agent runs any more
 */
export async function stopAgentBeforeRemove(dependencies: BackgroundAgentDependencies): Promise<boolean> {
    const reading = await readBackgroundAgent(dependencies);
    if (!reading || !isAgentRunning(reading.status)) {
        return true;
    }
    return stopReadAgent(reading, dependencies);
}

/**
 * Why a foreground `connect` or `login` must not run, or null. 2 agents on 1 credential refuse each other
 * with `already_connected`, and a `login` that adds a device would race the daemon's run for device.json.
 */
export async function foregroundRefusal(dependencies: BackgroundAgentDependencies): Promise<string | null> {
    const reading = await readBackgroundAgent(dependencies);
    if (!reading || !isAgentRunning(reading.status)) {
        return null;
    }
    const device = reading.status.deviceAgentId ? `device ${reading.status.deviceAgentId}` : "a device";
    return `This machine already runs as ${device} in the background. Stop it first: pinggy device stop`;
}

/** The lines `pinggy device status` adds when a daemon runs. Nothing when none does. */
export function printBackgroundStatus(reading: BackgroundAgentReading | null,
                                      dependencies: BackgroundAgentDependencies): void {
    if (!reading) {
        return;
    }
    dependencies.print(`  Background ${describeAgent(reading)}`);
    if (reading.status.lastError) {
        dependencies.print(`  Last error ${reading.status.lastError.message}`);
    }
}

/**
 * The first line of `pinggy device status`: whether an agent runs on this machine, and how it is connected.
 * A `--foreground` agent has no IPC, so only "running" is known for it.
 *
 * @param daemonFound true when daemon.json names a live daemon, so a null reading means that daemon did not answer
 */
export function describeDeviceState(reading: BackgroundAgentReading | null, daemonFound: boolean,
                                    foreground: ForegroundAgentRecord | null): string {
    if (reading && isAgentRunning(reading.status)) {
        const connection = reading.status.state;
        const color = connection === DeviceAgentState.Connected ? pico.green : pico.yellow;
        return color(`running, ${connection}`);
    }
    if (foreground) {
        return pico.green("running, with --foreground in another terminal");
    }
    if (reading || !daemonFound) {
        return `${pico.red("stopped")}. To start it, run: pinggy device start or pinggy device connect`;
    }
    return pico.gray("unknown, could not read the daemon");
}

/** 1 line for `pinggy daemon status`. */
export function describeAgentForDaemonStatus(status: DeviceAgentStatus): string {
    switch (status.state) {
        case DeviceAgentState.Connected:
            return `connected as ${status.deviceAgentId}`;
        case DeviceAgentState.Connecting:
            return "connecting";
        case DeviceAgentState.Reconnecting:
            return "reconnecting";
        default:
            return "not running";
    }
}

export function describeAgent({ daemon, status }: BackgroundAgentReading): string {
    const host = daemon.host === DaemonHost.APP ? "inside the Pinggy app" : `in the daemon, PID ${daemon.pid}`;
    switch (status.state) {
        case DeviceAgentState.Connected:
            return `connected since ${status.connectedAt}, ${host}`;
        case DeviceAgentState.Connecting:
            return `connecting, ${host}`;
        case DeviceAgentState.Reconnecting:
            return `reconnecting, ${host}`;
        default:
            return "not running";
    }
}

async function stopReadAgent(reading: BackgroundAgentReading,
                             dependencies: BackgroundAgentDependencies): Promise<boolean> {
    try {
        await dependencies.client(reading.daemon.port).stopDeviceAgent();
        return true;
    } catch (err) {
        dependencies.printError(`Could not stop the background device agent: ${errorMessage(err)}`);
        return false;
    }
}

function daemonFailureMessage(err: unknown, daemon: DaemonInfo): string {
    if (err instanceof IPCHttpError && err.statusCode === HTTP_NOT_FOUND) {
        return olderDaemonMessage(daemon);
    }
    return `Could not reach the daemon: ${errorMessage(err)}`;
}

function printManageCommands(dependencies: BackgroundAgentDependencies): void {
    const commandWidth = Math.max(...MANAGE_COMMANDS.map(([command]) => command.length));
    dependencies.print("");
    dependencies.print("Manage this device:");
    for (const [command, purpose] of MANAGE_COMMANDS) {
        dependencies.print(`  ${pico.cyan(command.padEnd(commandWidth))}  ${purpose}`);
    }
    dependencies.print("");
}

async function waitUntilConnected(client: DeviceAgentDaemonClient, daemon: DaemonInfo,
                                  options: BackgroundStartOptions,
                                  dependencies: BackgroundAgentDependencies): Promise<number> {
    const deadline = dependencies.now() + CONNECT_WAIT_MILLIS;
    for (;;) {
        let status: DeviceAgentStatus;
        try {
            status = await client.getDeviceAgentStatus();
        } catch (err) {
            dependencies.printError(daemonFailureMessage(err, daemon));
            return EXIT_FAILED;
        }
        if (status.state === DeviceAgentState.Connected) {
            printRunning(status, daemon, options, dependencies);
            return EXIT_OK;
        }
        if (status.state === DeviceAgentState.Stopped) {
            dependencies.printError(status.lastError?.message ?? "The device agent stopped before it connected.");
            return EXIT_FAILED;
        }
        if (dependencies.now() >= deadline) {
            dependencies.printWarning("Still connecting in the background. Check with: pinggy device status");
            return EXIT_OK;
        }
        await dependencies.sleep(POLL_INTERVAL_MILLIS);
    }
}

function printRunning(status: DeviceAgentStatus, daemon: DaemonInfo, options: BackgroundStartOptions,
                      dependencies: BackgroundAgentDependencies): void {
    dependencies.printSuccess(`Running in the background as device ${status.deviceAgentId}`);
    if (status.email && !options.signInShown) {
        dependencies.print(`Signed in as ${status.email}`);
    }
    if (status.deviceUrl && !options.signInShown) {
        printDeviceUrl((message) => dependencies.print(message), "Open the device in a browser:", status.deviceUrl);
    }
    if (daemon.host === DaemonHost.APP) {
        dependencies.print(pico.gray("It runs inside the Pinggy app, and stops when the app quits."));
    }
    dependencies.print(pico.gray(`Logs: ${dependencies.daemonLogPath()}`));
}
