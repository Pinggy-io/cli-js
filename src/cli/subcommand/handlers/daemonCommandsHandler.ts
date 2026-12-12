/**
 * Daemon subcommand handlers (lifecycle only): start, stop, restart, status.
 *
 * Accessible via `pinggy daemon <verb>` or `pinggy d <verb>`.
 *
 * Tunnel operations (ps, stop <tunnel>) have moved to top-level commands:
 *   pinggy ps          → list running tunnels
 *   pinggy stop <name> → stop a specific tunnel
 */
import CLIPrinter from "../../../utils/printer.js";
import pico from "picocolors";
import { getAutoStartConfigs } from "../../configStore.js";
import { startDaemon, stopDaemon, getDaemonInfo, isDaemonRunning, daemonIpcVersion, isIpcCompatible, ipcMismatchMessage } from "../../../daemon/lifecycle/daemonManager.js";
import { DaemonHost } from "../../../daemon/ipc/ipcRoutes.js";
import { AUTOSTART_OFF_COMMAND, AUTOSTART_ON_COMMAND } from "../../../daemon/lifecycle/serviceInstaller.js";
import { printDaemonHelp } from "../../../utils/helpMessages.js";
import { errorMessage } from "../../../utils/util.js";
import { exitUnlessOk } from "../../../utils/exitCodes.js";
import { parseCliArgs } from "../../../utils/parseArgs.js";
import { cliOptions } from "../../options.js";
import { machineDaemonRestartDependencies, runDaemonRestart } from "./daemonRestart.js";
import {
    describeAgentForDaemonStatus, isAgentRunning, machineBackgroundAgentDependencies, readBackgroundAgent,
} from "../../../devices/backgroundAgent.js";

/** The verbs `pinggy autostart` replaced. A setup script that still runs one learns the new command. */
const RENAMED_DAEMON_VERBS: ReadonlyMap<string, string> = new Map([
    ["service-install", AUTOSTART_ON_COMMAND],
    ["service-uninstall", AUTOSTART_OFF_COMMAND],
]);

/** The message for a verb `pinggy autostart` replaced, or null for any other verb. */
export function renamedDaemonVerbMessage(verb: string): string | null {
    const replacement = RENAMED_DAEMON_VERBS.get(verb);
    return replacement ? `"pinggy daemon ${verb}" is now "${replacement}".` : null;
}

/** The verbs that act on the whole daemon. */
const LIFECYCLE_VERBS: ReadonlySet<string> = new Set(["start", "stop", "restart", "status"]);
/** Lifecycle verbs that are also tunnel commands: `pinggy stop api` stops 1 tunnel, `pinggy daemon stop` all. */
const TUNNEL_VERBS: ReadonlySet<string> = new Set(["start", "stop", "restart"]);

/**
 * The error for words after a lifecycle verb, or null. Ignored, `pinggy daemon stop api` would stop every tunnel
 * where `pinggy stop api` was meant.
 */
export function daemonVerbArgumentError(verb: string, words: string[]): string | null {
    if (words.length === 0 || !LIFECYCLE_VERBS.has(verb)) return null;
    if (TUNNEL_VERBS.has(verb)) {
        return `"pinggy daemon ${verb}" ${verb}s the daemon and takes no name. `
            + `To ${verb} a tunnel, run: pinggy ${verb} ${words.join(" ")}`;
    }
    return `"pinggy daemon ${verb}" takes no argument. To list the tunnels, run: pinggy ps`;
}

// Daemon command router

export async function handleDaemon(args: string[]): Promise<void> {
    if (args.length === 0) {
        printDaemonHelp();
        return;
    }

    const verb = args[0];
    // main.ts already parsed the whole command line, strict, so this cannot throw.
    const { values, positionals } = parseCliArgs(cliOptions, args.slice(1));
    if (values.help) {
        printDaemonHelp();
        return;
    }
    const argumentError = daemonVerbArgumentError(verb, positionals);
    if (argumentError) {
        CLIPrinter.error(argumentError);
        process.exit(1);
    }

    switch (verb) {
        case "start":
            await handleDaemonStart();
            return;

        case "stop":
            await handleDaemonStop();
            return;

        case "restart":
            await handleDaemonRestart(Boolean(values.force));
            return;

        case "status":
            await handleDaemonStatus();
            return;

        case "help":
        case "--help":
        case "-h":
            printDaemonHelp();
            return;

        default: {
            const renamed = renamedDaemonVerbMessage(verb);
            if (renamed) {
                CLIPrinter.error(renamed);
                process.exit(1);
            }
            CLIPrinter.error(`Unknown daemon command: "${verb}"`);
            printDaemonHelp();
            return;
        }
    }
}


async function handleDaemonStart(): Promise<void> {
    const info = getDaemonInfo();
    if (info) {
        if (!isIpcCompatible(info)) {
            CLIPrinter.error(ipcMismatchMessage(info));
            process.exit(1);
        }
        CLIPrinter.print(pico.yellow(`Daemon already running (PID ${info.pid}, port ${info.port}). Use: pinggy daemon status for details.`));
        return;
    }

    // Show which tunnels will auto-start
    const autoConfigs = getAutoStartConfigs();
    if (autoConfigs.length > 0) {
        CLIPrinter.print(pico.cyanBright(`Starting daemon with ${autoConfigs.length} auto-start tunnel(s):`));
        for (const c of autoConfigs) {
            CLIPrinter.print(`  ${pico.bold(c.name)} (${c.configId.slice(0, 8)})`);
        }
    } else {
        CLIPrinter.print(pico.cyanBright("Starting daemon..."));
    }

    try {
        const info = await startDaemon();
        CLIPrinter.success(`Daemon started PID ${info.pid}.`);
    } catch (err) {
        CLIPrinter.error(`Failed to start daemon: ${errorMessage(err)}`);
        process.exit(1);
    }
}

async function handleDaemonStop(): Promise<void> {
    if (!isDaemonRunning()) {
        CLIPrinter.print(pico.yellow("No daemon is running."));
        return;
    }

    const agent = await readBackgroundAgent(machineBackgroundAgentDependencies());
    const result = await stopDaemon();
    if (result.ok) {
        CLIPrinter.success("Daemon stopped.");
        if (agent && isAgentRunning(agent.status)) {
            CLIPrinter.print("The background device agent stopped too. The device shows offline in the dashboard.");
        }
    } else if (result.reason === DaemonHost.APP) {
        CLIPrinter.print(pico.yellow("The Pinggy daemon is running inside the Pinggy desktop app. Please quit the Pinggy app to stop it."));
    } else {
        CLIPrinter.error(result.error);
    }
}

/** `force` (`-f`) skips the question. With no daemon there is nothing to stop, so it starts one. */
async function handleDaemonRestart(force: boolean): Promise<void> {
    const info = getDaemonInfo();
    if (!info) {
        CLIPrinter.print(pico.yellow("No daemon is running."));
        await handleDaemonStart();
        return;
    }
    exitUnlessOk(await runDaemonRestart(info, { skipConfirmation: force }, machineDaemonRestartDependencies()));
}

async function handleDaemonStatus(): Promise<void> {
    const info = getDaemonInfo();
    if (!info) {
        CLIPrinter.print(pico.yellow("No daemon is running. Start with: pinggy daemon start"));
        return;
    }

    const uptimeSec = Math.floor((Date.now() - new Date(info.startedAt).getTime()) / 1000);
    const h = Math.floor(uptimeSec / 3600);
    const m = Math.floor((uptimeSec % 3600) / 60);
    const s = uptimeSec % 60;
    const uptimeStr = h > 0 ? `${h}h ${m}m ${s}s` : m > 0 ? `${m}m ${s}s` : `${s}s`;

    CLIPrinter.print(pico.cyanBright("Daemon Status"));
    CLIPrinter.print(`  PID:       ${info.pid}`);
    CLIPrinter.print(`  Port:      ${info.port}`);
    CLIPrinter.print(`  Started:   ${info.startedAt}`);
    CLIPrinter.print(`  Uptime:    ${uptimeStr}`);
    CLIPrinter.print(`  Host:      ${info.host === DaemonHost.APP ? "Pinggy app" : "standalone (CLI)"}`);
    CLIPrinter.print(`  IPC:       v${daemonIpcVersion(info)}`);
    if (!isIpcCompatible(info)) {
        CLIPrinter.print(pico.yellow(`  Warning:   ${ipcMismatchMessage(info)}`));
    }
    // Nothing from a daemon that predates the device routes.
    const agent = await readBackgroundAgent(machineBackgroundAgentDependencies());
    if (agent) {
        CLIPrinter.print(`  Device:    ${describeAgentForDaemonStatus(agent.status)}`);
    }
}



