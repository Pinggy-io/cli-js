/**
 * `pinggy autostart on|off|status`: bring this device online each time this computer starts.
 *
 * 2 things must both be on. The boot entry (`src/daemon/lifecycle/serviceInstaller.ts`) starts the daemon when this
 * computer starts. The saved agent (`deviceAgent` in daemon-config.json) makes every daemon start run the device
 * agent. A background `login`, `connect` or `start` saves the agent, a `--foreground` run never does. `on` turns on
 * both, and asks before it starts an agent.
 */
import os from "node:os";
import pico from "picocolors";
import CLIPrinter from "../utils/printer.js";
import { errorMessage } from "../utils/util.js";
import {
    AUTOSTART_OFF_COMMAND, AUTOSTART_ON_COMMAND, BootEntryReading, installBootEntry, machineServiceInstallContext, readBootEntry,
    removeBootEntry, sameProgram, serviceInstallRefusal, serviceProgramPath, startsBeforeSignIn,
} from "../daemon/lifecycle/serviceInstaller.js";
import { BackgroundAgentDependencies, isAgentRunning, readBackgroundAgent } from "./backgroundAgent.js";
import { foregroundAgentRefusal } from "./foregroundAgent.js";
import { EXIT_FAILED, EXIT_OK } from "./login/deviceLogin.js";
import { Prompter, isCtrlCAtPrompt, isInteractiveTerminal, terminalPrompter } from "./login/prompts.js";

export const AutostartVerb = {
    On: "on",
    Off: "off",
    Status: "status",
} as const;
export type AutostartVerb = typeof AutostartVerb[keyof typeof AutostartVerb];

const NOT_ENROLLED_MESSAGE = "This machine is not enrolled. Sign it in first: pinggy device login";
const NO_SAVED_AGENT_MESSAGE = "The device agent does not run in the background, "
    + "so a restart would leave this device offline.";
export const START_AGENT_QUESTION = "Start it now, and each time this computer starts? [Y/n] ";
const NO_ANSWER = /^n/i;

/** The boot entry, so a test needs no systemd, launchd or Task Scheduler. */
export interface BootEntryDependencies {
    platform: NodeJS.Platform;
    read(): BootEntryReading;
    /** The program `on` writes into the boot entry. */
    program(): string;
    /** Why this copy of pinggy cannot write the boot entry, or null. */
    refusal(): string | null;
    /** True when the boot entry starts pinggy before anyone signs in. */
    startsBeforeSignIn(): boolean;
    username(): string;
    /** @throws Error with the message to print */
    install(program: string): void;
    /** @throws Error with the message to print */
    remove(): void;
}

export interface AutostartDependencies {
    background: BackgroundAgentDependencies;
    bootEntry: BootEntryDependencies;
    /** `pinggy device start`: runs the agent in the background, which saves it. @returns the exit code */
    startAgent(): Promise<number>;
    isInteractive(): boolean;
    prompter: Prompter;
    print(message: string): void;
    printSuccess(message: string): void;
    printError(message: string): void;
}

export function machineBootEntryDependencies(): BootEntryDependencies {
    const context = machineServiceInstallContext();
    return {
        platform: context.platform,
        read: () => readBootEntry(context.platform),
        program: () => serviceProgramPath(context),
        refusal: () => serviceInstallRefusal(context),
        startsBeforeSignIn: () => startsBeforeSignIn(context.platform),
        username: () => os.userInfo().username,
        install: (program) => installBootEntry(program, context.platform),
        remove: () => removeBootEntry(context.platform),
    };
}

export function machineAutostartDependencies(background: BackgroundAgentDependencies,
                                             bootEntry: BootEntryDependencies,
                                             startAgent: () => Promise<number>): AutostartDependencies {
    return {
        background,
        bootEntry,
        startAgent,
        isInteractive: isInteractiveTerminal,
        prompter: terminalPrompter,
        print: (message) => CLIPrinter.print(message),
        printSuccess: (message) => CLIPrinter.success(message),
        printError: (message) => CLIPrinter.error(message),
    };
}

/** When the boot entry starts pinggy. A launchd agent and the Windows task start at sign-in. */
export function describeBootStart(bootEntry: BootEntryDependencies): string {
    return bootEntry.startsBeforeSignIn() ? "each time this computer starts" : "each time you sign in to this computer";
}

/** True when the device comes online after a restart: the boot entry and the saved agent both exist. */
export function isAutostartOn(background: BackgroundAgentDependencies, bootEntry: BootEntryDependencies): boolean {
    return background.hasSavedAgent() && bootEntry.read().present;
}

/** The `Autostart` row of `pinggy device status`. */
export function describeAutostartRow(on: boolean, bootEntry: BootEntryDependencies): string {
    if (on) {
        return `on, comes online ${describeBootStart(bootEntry)}`;
    }
    return `${pico.gray("off")}. To turn it on, run: ${AUTOSTART_ON_COMMAND}`;
}

/** A Linux user service without lingering starts at sign-in. Lingering needs a command only the user may run. */
function printLingerHint(dependencies: AutostartDependencies): void {
    const { bootEntry } = dependencies;
    if (bootEntry.platform === "linux" && !bootEntry.startsBeforeSignIn()) {
        dependencies.print(`To bring it online before anyone signs in, run: loginctl enable-linger ${bootEntry.username()}`);
    }
}

/**
 * Asks before it starts the agent, since a started agent puts the device online for the dashboard. With no terminal
 * it asks nothing and starts nothing.
 *
 * @returns the exit code when `on` stops here, or null once the agent runs and is saved
 */
async function startAgentAfterAsking(dependencies: AutostartDependencies): Promise<number | null> {
    const foreground = dependencies.background.readForegroundAgent();
    if (foreground) {
        dependencies.printError(`${foregroundAgentRefusal(foreground)} Then run: ${AUTOSTART_ON_COMMAND}`);
        return EXIT_FAILED;
    }
    if (!dependencies.isInteractive()) {
        dependencies.printError([
            NO_SAVED_AGENT_MESSAGE,
            "Start it first, then run this command again:",
            "  pinggy device start",
            `  ${AUTOSTART_ON_COMMAND}`,
        ].join("\n"));
        return EXIT_FAILED;
    }

    dependencies.print(NO_SAVED_AGENT_MESSAGE);
    let answer: string;
    try {
        answer = await dependencies.prompter.ask(START_AGENT_QUESTION);
    } catch (err) {
        if (!isCtrlCAtPrompt(err)) throw err;
        dependencies.print(pico.yellow("Cancelled. Nothing changed."));
        return EXIT_FAILED;
    }
    if (NO_ANSWER.test(answer.trim())) {
        dependencies.print("Nothing changed.");
        return EXIT_OK;
    }

    // A refused token ends the run and the daemon forgets the agent, so the start fails and no boot entry follows.
    const exitCode = await dependencies.startAgent();
    return exitCode === EXIT_OK ? null : exitCode;
}

/**
 * `on`: refuses with no login and from a copy that may not write the boot entry, asks to start a missing agent,
 * then writes the boot entry, unless it already runs this program. A failed step writes no boot entry.
 *
 * @returns the process exit code
 */
export async function runAutostartOn(dependencies: AutostartDependencies): Promise<number> {
    const { background, bootEntry } = dependencies;
    if (!background.readIdentity()?.token) {
        dependencies.printError(NOT_ENROLLED_MESSAGE);
        return EXIT_FAILED;
    }
    const refusal = bootEntry.refusal();
    if (refusal) {
        dependencies.printError(refusal);
        return EXIT_FAILED;
    }

    let agentStarted = false;
    if (!background.hasSavedAgent()) {
        const stopped = await startAgentAfterAsking(dependencies);
        if (stopped !== null) {
            return stopped;
        }
        agentStarted = true;
    }

    const program = bootEntry.program();
    const reading = bootEntry.read();
    if (reading.present && reading.program !== null && sameProgram(bootEntry.platform, reading.program, program)) {
        const state = agentStarted ? "on" : "already on";
        dependencies.print(`Autostart is ${state}. This device comes online ${describeBootStart(bootEntry)}.`);
        printLingerHint(dependencies);
        return EXIT_OK;
    }

    try {
        bootEntry.install(program);
    } catch (err) {
        dependencies.printError(errorMessage(err));
        return EXIT_FAILED;
    }
    dependencies.printSuccess(`Autostart is on. This device comes online ${describeBootStart(bootEntry)}.`);
    printLingerHint(dependencies);
    return EXIT_OK;
}

/**
 * `off`: removes the boot entry, with or without a login. The daemon and its agent keep running until the next
 * restart, so `off` from the dashboard's browser terminal does not end that terminal.
 *
 * @returns the process exit code
 */
export async function runAutostartOff(dependencies: AutostartDependencies): Promise<number> {
    if (!dependencies.bootEntry.read().present) {
        dependencies.print("Autostart is already off.");
        return EXIT_OK;
    }
    try {
        dependencies.bootEntry.remove();
    } catch (err) {
        dependencies.printError(errorMessage(err));
        return EXIT_FAILED;
    }
    dependencies.printSuccess("Autostart is off.");
    const reading = await readBackgroundAgent(dependencies.background);
    if (reading && isAgentRunning(reading.status)) {
        dependencies.print("This device stays online until this computer restarts. "
            + "To take it offline now, run: pinggy device stop");
    }
    return EXIT_OK;
}

/** `status`, and `pinggy autostart` with no word after it. */
export function runAutostartStatus(dependencies: AutostartDependencies): number {
    const { background, bootEntry } = dependencies;
    if (!background.readIdentity()?.token) {
        dependencies.print(pico.yellow("This machine is not enrolled. Run: pinggy device login"));
        // Left after a remove by an older version, or a deleted device.json.
        if (bootEntry.read().present) {
            dependencies.print(`pinggy still starts ${describeBootStart(bootEntry)}. `
                + `To stop that, run: ${AUTOSTART_OFF_COMMAND}`);
        }
        return EXIT_OK;
    }
    if (isAutostartOn(background, bootEntry)) {
        dependencies.print(`Autostart is on. This device comes online ${describeBootStart(bootEntry)}.`);
        printLingerHint(dependencies);
        return EXIT_OK;
    }
    dependencies.print("Autostart is off. After a restart, this device stays offline.");
    dependencies.print(`To turn it on, run: ${AUTOSTART_ON_COMMAND}`);
    return EXIT_OK;
}
