/**
 * `pinggy device remove`: show the device and whether it is connected, ask, stop every agent, then delete
 * device.json and the boot entry. The device stays in the dashboard.
 */
import pico from "picocolors";
import { BootEntryDependencies } from "./autostart.js";
import { errorMessage } from "../utils/util.js";
import { DeviceIdentity, clearDeviceIdentity } from "./deviceIdentity.js";
import {
    BackgroundAgentDependencies, BackgroundAgentReading, describeAgent, isAgentRunning, readBackgroundAgent,
    stopAgentBeforeRemove,
} from "./backgroundAgent.js";
import {
    ForegroundAgentRecord, ForegroundStopDependencies, machineForegroundStopDependencies,
    stopForegroundAgentBeforeRemove,
} from "./foregroundAgent.js";
import { Prompter, askOrCancel, isInteractiveTerminal, isYesAnswer, terminalPrompter } from "./login/prompts.js";
import { EXIT_FAILED, EXIT_OK } from "../utils/exitCodes.js";
import CLIPrinter from "../utils/printer.js";

const NO_TERMINAL_MESSAGE = "pinggy device remove asks before it removes the device. "
    + "Run it in a terminal, or add -f to remove without asking.";

export interface DeviceRemoveOptions {
    /** `-f`: remove without asking. */
    skipConfirmation: boolean;
}

export interface DeviceRemoveDependencies {
    background: BackgroundAgentDependencies;
    foreground: ForegroundStopDependencies;
    /** With no device left, the boot entry would start the daemon at every boot for nothing. */
    bootEntry: BootEntryDependencies;
    clearIdentity(): boolean;
    isInteractive(): boolean;
    prompter: Prompter;
    print(message: string): void;
    printSuccess(message: string): void;
    printError(message: string): void;
}

export function machineDeviceRemoveDependencies(background: BackgroundAgentDependencies,
                                                bootEntry: BootEntryDependencies): DeviceRemoveDependencies {
    return {
        background,
        foreground: machineForegroundStopDependencies(),
        bootEntry,
        clearIdentity: clearDeviceIdentity,
        isInteractive: isInteractiveTerminal,
        prompter: terminalPrompter,
        print: (message) => CLIPrinter.print(message),
        printSuccess: (message) => CLIPrinter.success(message),
        printError: (message) => CLIPrinter.error(message),
    };
}

/** What runs on this machine now. */
interface DeviceActivity {
    identity: DeviceIdentity | null;
    background: BackgroundAgentReading | null;
    foreground: ForegroundAgentRecord | null;
    /** True when a boot entry exists. */
    autostart: boolean;
}

async function readActivity(dependencies: DeviceRemoveDependencies): Promise<DeviceActivity> {
    const reading = await readBackgroundAgent(dependencies.background);
    return {
        identity: dependencies.background.readIdentity(),
        background: reading && isAgentRunning(reading.status) ? reading : null,
        foreground: dependencies.background.readForegroundAgent(),
        autostart: dependencies.bootEntry.read().present,
    };
}

/** The device, every agent that keeps it online, and autostart, before the question. */
export function describeActivity(activity: DeviceActivity): string[] {
    const { identity, background, foreground, autostart } = activity;
    const lines: string[] = [];
    if (identity) {
        const deviceAgentId = identity.device_agent_id ?? "(id not yet assigned)";
        lines.push(`This machine is device ${deviceAgentId} on ${identity.server}.`);
    }
    if (background) {
        lines.push(`The device agent runs in the background: ${describeAgent(background)}.`);
    }
    if (foreground) {
        lines.push(`The device agent runs in another terminal, PID ${foreground.pid}.`);
    }
    if (background || foreground) {
        lines.push("Removing it stops the agent, and the device shows offline in the dashboard.");
    } else {
        lines.push("The device is not connected now.");
    }
    if (autostart) {
        lines.push("Removing it also turns off autostart.");
    }
    return lines;
}

/** @returns null to go on with the removal, or the exit code to end with */
async function askBeforeRemove(dependencies: DeviceRemoveDependencies): Promise<number | null> {
    const answer = await askOrCancel(dependencies.prompter, "Remove this device from this machine? [y/N] ");
    if (answer === null) {
        dependencies.print(pico.yellow("Cancelled. Nothing removed."));
        return EXIT_FAILED;
    }
    if (!isYesAnswer(answer)) {
        dependencies.print("Nothing removed.");
        return EXIT_OK;
    }
    return null;
}

/** @returns the process exit code */
export async function runDeviceRemove(options: DeviceRemoveOptions,
                                      dependencies: DeviceRemoveDependencies): Promise<number> {
    const activity = await readActivity(dependencies);
    if (!activity.identity && !activity.background && !activity.foreground) {
        dependencies.print(pico.yellow("This machine is not enrolled."));
        return EXIT_OK;
    }
    if (!options.skipConfirmation && !dependencies.isInteractive()) {
        dependencies.printError(NO_TERMINAL_MESSAGE);
        return EXIT_FAILED;
    }

    describeActivity(activity).forEach((line) => dependencies.print(line));
    if (!options.skipConfirmation) {
        const refusal = await askBeforeRemove(dependencies);
        if (refusal !== null) return refusal;
    }

    // A running agent keeps the machine online and writes device.json back on its next welcome.
    if (!(await stopAgentBeforeRemove(dependencies.background))) {
        return EXIT_FAILED;
    }
    if (!(await stopForegroundAgentBeforeRemove(dependencies.foreground))) {
        return EXIT_FAILED;
    }
    dependencies.background.forgetSavedAgent();
    if (dependencies.clearIdentity()) {
        dependencies.printSuccess("Local device credential removed.");
        dependencies.print(pico.gray("The device still exists in the dashboard. Delete it there to revoke it."));
    }
    if (activity.autostart) {
        try {
            dependencies.bootEntry.remove();
        } catch (err) {
            dependencies.printError(errorMessage(err));
            return EXIT_FAILED;
        }
        dependencies.printSuccess("Autostart is off.");
    }
    return EXIT_OK;
}
