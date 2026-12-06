/**
 * The boot entry that starts the Pinggy daemon when this computer starts: systemd (Linux), launchd (macOS),
 * Task Scheduler (Windows). `pinggy autostart` (`src/devices/autostart.ts`) writes and removes it.
 */
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { execSync, execFileSync, StdioOptions } from "node:child_process";
import { logger } from "../../logger.js";
import { errorMessage } from "../../utils/util.js";
import { detectInstallKind, installCommandFor, InstallKind, NPM_UNINSTALL_COMMAND } from "../../update/installKind.js";
import {
    SERVICE_LABEL, SYSTEMD_SERVICE_NAME, installerBinaryPath, launchdPlistPath, systemdServicePath,
} from "./servicePaths.js";

export { installerBinaryPath } from "./servicePaths.js";

export const AUTOSTART_ON_COMMAND = "pinggy autostart on";
export const AUTOSTART_OFF_COMMAND = "pinggy autostart off";

// Install location check.
// The boot entry stores the full path of the binary. A binary the user later moves or
// deletes leaves an entry that fails at login with no message. The install scripts
// put the binary in 1 fixed place and update it there, so only that binary may
// write the entry.

/** Set to 1 to write the boot entry from any location, for development and CI. */
const SERVICE_ANY_LOCATION_ENV = "PINGGY_SERVICE_ANY_LOCATION";

export interface ServiceInstallContext {
    platform: NodeJS.Platform;
    isPkg: boolean;
    execPath: string;
    home: string;
    env: NodeJS.ProcessEnv;
}

export function machineServiceInstallContext(): ServiceInstallContext {
    return {
        platform: os.platform(), isPkg: "pkg" in process, execPath: process.execPath, home: os.homedir(), env: process.env,
    };
}

function realPath(p: string): string {
    try {
        return fs.realpathSync(p);
    } catch {
        return p;
    }
}

/**
 * The path the boot entry stores. An installed binary goes through the link, so the entry survives an update. A
 * versioned path would pin the entry to 1 file that a later prune deletes.
 */
export function serviceProgramPath(ctx: ServiceInstallContext): string {
    if (ctx.platform === "win32") return ctx.execPath;
    const kind = detectInstallKind({
        isPackaged: ctx.isPkg,
        isElectron: false,
        platform: ctx.platform,
        execPath: ctx.execPath,
        scriptRealPath: null,
        homeRealPath: realPath(ctx.home),
        directoryIsWritable: () => false,
    });
    const inLayout = kind === InstallKind.UnixLayout || kind === InstallKind.UnixPlainFile;
    return inLayout ? installerBinaryPath(ctx.platform, ctx.home, ctx.env) : ctx.execPath;
}

function isInstallerBinary(ctx: ServiceInstallContext): boolean {
    const actual = realPath(ctx.execPath);
    const expected = realPath(installerBinaryPath(ctx.platform, ctx.home, ctx.env));
    if (ctx.platform === "win32") return actual.toLowerCase() === expected.toLowerCase();
    return actual === expected;
}

function installerFix(platform: NodeJS.Platform): string {
    return [
        "Autostart works only for pinggy installed with the Pinggy installer.",
        "Install it, then run this command again:",
        `  ${installCommandFor(platform)}`,
        `  ${AUTOSTART_ON_COMMAND}`,
    ].join("\n");
}

// The installer updates an npm copy with npm and installs no binary, so the npm copy goes first.
function npmInstallerFix(platform: NodeJS.Platform): string {
    return [
        "The npm version of pinggy cannot turn on autostart.",
        "Remove it, install pinggy with the Pinggy installer, then run this command again:",
        `  ${NPM_UNINSTALL_COMMAND}`,
        `  ${installCommandFor(platform)}`,
        `  ${AUTOSTART_ON_COMMAND}`,
    ].join("\n");
}

// A downloaded binary can install itself and then run the command the user typed, which lands here.
function installedCopyFix(installedPath: string): string {
    return [
        "This pinggy is not the installed one. Run this command with the installed copy:",
        `  ${installedPath} autostart on`,
    ].join("\n");
}

/** The message that refuses to write the boot entry, or null when it may go ahead. */
export function serviceInstallRefusal(
    ctx: ServiceInstallContext,
    fileExists: (filePath: string) => boolean = fs.existsSync,
): string | null {
    if (!ctx.isPkg) return npmInstallerFix(ctx.platform);
    if (ctx.env[SERVICE_ANY_LOCATION_ENV] === "1" || isInstallerBinary(ctx)) return null;
    const installedPath = installerBinaryPath(ctx.platform, ctx.home, ctx.env);
    if (fileExists(installedPath)) return installedCopyFix(installedPath);
    return installerFix(ctx.platform);
}

/** Hides the command's output. On failure, the thrown error carries its stderr. */
const QUIET: { stdio: StdioOptions } = { stdio: ["ignore", "ignore", "pipe"] };

/** The error text a service tool wrote, without its own "ERROR:" prefix. */
export function toolError(err: unknown): string {
    const stderr = (err as { stderr?: Buffer | string }).stderr?.toString().trim();
    return stderr ? stderr.replace(/^ERROR:\s*/i, "") : errorMessage(err);
}

// Reading the boot entry

export interface BootEntryReading {
    present: boolean;
    /** The program the entry runs. Null with no entry, or with one this version cannot read. */
    program: string | null;
}

const NO_BOOT_ENTRY: BootEntryReading = { present: false, program: null };

function unescapeXml(value: string): string {
    return value
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, "\"")
        .replace(/&amp;/g, "&");
}

/** The program in a systemd unit, a launchd plist or a Task Scheduler task, as this file writes them. */
export function bootEntryProgram(platform: NodeJS.Platform, text: string): string | null {
    let match: RegExpExecArray | null = null;
    if (platform === "linux") {
        match = /^ExecStart=(.+) --_daemon-child\s*$/m.exec(text);
    } else if (platform === "darwin") {
        match = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/.exec(text);
    } else if (platform === "win32") {
        match = /<Command>([^<]+)<\/Command>/.exec(text);
    }
    return match ? unescapeXml(match[1].trim()) : null;
}

/** Windows compares paths without case. */
export function sameProgram(platform: NodeJS.Platform, left: string, right: string): boolean {
    return platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function readBootEntry(platform: NodeJS.Platform = os.platform()): BootEntryReading {
    if (platform === "win32") {
        return readWindowsTask();
    }
    const entryPath = platform === "linux" ? getSystemdServicePath()
        : platform === "darwin" ? getLaunchdPlistPath()
            : null;
    if (!entryPath || !fs.existsSync(entryPath)) {
        return NO_BOOT_ENTRY;
    }
    let text = "";
    try {
        text = fs.readFileSync(entryPath, "utf-8");
    } catch (err) {
        logger.debug("Could not read the boot entry", { entryPath, error: errorMessage(err) });
    }
    return { present: true, program: bootEntryProgram(platform, text) };
}

/**
 * True when the boot entry starts pinggy before anyone signs in. Only a Linux user service with lingering does. A
 * launchd agent and the Windows task start at sign-in.
 */
export function startsBeforeSignIn(platform: NodeJS.Platform = os.platform()): boolean {
    return platform === "linux" && lingerEnabled(os.userInfo().username);
}

// Linux: systemd user service

function getSystemdServicePath(): string {
    return systemdServicePath(os.homedir());
}

export function generateSystemdUnit(program: string): string {
    // Use --_daemon-child directly so systemd manages the long-running process.
    // Type=simple: systemd tracks the ExecStart process itself (no forking).
    const execStart = `${program} --_daemon-child`;
    return `[Unit]
Description=Pinggy Tunnel Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${execStart}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

function installSystemd(program: string): void {
    const servicePath = getSystemdServicePath();
    const dir = path.dirname(servicePath);

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(servicePath, generateSystemdUnit(program), "utf-8");

    execSync("systemctl --user daemon-reload", QUIET);
    execSync(`systemctl --user enable ${SYSTEMD_SERVICE_NAME}`, QUIET);
    // A daemon that already runs outside systemd keeps daemon.lock, so the service's daemon exits 0.
    startDaemonService(DaemonServiceOwner.Systemd);
    logger.info("systemd user service installed", { servicePath });
    enableLinger(os.userInfo().username);
}

function lingerEnabled(username: string): boolean {
    try {
        const output = execFileSync("loginctl", ["show-user", username, "--property=Linger"], {
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "ignore"],
        });
        return output.trim() === "Linger=yes";
    } catch {
        return false;
    }
}

/**
 * A systemd user service starts at sign-in. Lingering starts it at boot, with nobody signed in. Lingering belongs to
 * the user, not to pinggy, so `off` leaves it on. --no-ask-password: a system that wants an admin password fails
 * here with no prompt. `startsBeforeSignIn()` then reads false, and the caller prints the command.
 */
function enableLinger(username: string): void {
    if (lingerEnabled(username)) return;
    try {
        execFileSync("loginctl", ["--no-ask-password", "enable-linger", username], QUIET);
        logger.info("systemd lingering enabled", { username });
    } catch (err) {
        logger.warn("loginctl enable-linger failed", { error: errorMessage(err) });
    }
}

/** No `stop`: the running daemon keeps the device online until the next restart. */
function removeSystemd(): void {
    const servicePath = getSystemdServicePath();
    try {
        execSync(`systemctl --user disable ${SYSTEMD_SERVICE_NAME}`, QUIET);
    } catch (err) {
        logger.debug("systemctl disable failed", { error: toolError(err) });
    }
    fs.rmSync(servicePath, { force: true });
    try {
        execSync("systemctl --user daemon-reload", QUIET);
    } catch (err) {
        logger.debug("systemctl daemon-reload failed", { error: toolError(err) });
    }
    logger.info("systemd user service removed", { servicePath });
}

// macOS: launchd LaunchAgent

function getLaunchdPlistPath(): string {
    return launchdPlistPath(os.homedir());
}

export function generateLaunchdPlist(program: string): string {
    // Use --_daemon-child directly so launchd manages the long-running process
    const allArgs = [program, "--_daemon-child"];
    const programArgs = allArgs.map((p) => `      <string>${p}</string>`).join("\n");

    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${SERVICE_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
${programArgs}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <false/>
</dict>
</plist>
`;
}

function launchdUid(): number {
    return process.getuid?.() ?? 501;
}

/** The Pinggy job in the user's GUI domain, as launchctl names it. */
function launchdTarget(uid: number): string {
    return `gui/${uid}/${SERVICE_LABEL}`;
}

/** True while launchd holds the job. `off` leaves it loaded until sign-out. */
function launchdJobLoaded(uid: number): boolean {
    try {
        execFileSync("launchctl", ["print", launchdTarget(uid)], QUIET);
        return true;
    } catch {
        return false;
    }
}

/**
 * Never `bootout`: it stops the job's daemon, and the device with it. A job still loaded after an `off` takes the new
 * plist at the next sign-in. `kickstart` without -k starts it now only when it does not run.
 */
function installLaunchd(program: string): void {
    const plistPath = getLaunchdPlistPath();
    const dir = path.dirname(plistPath);

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(plistPath, generateLaunchdPlist(program), "utf-8");

    const uid = launchdUid();
    if (launchdJobLoaded(uid)) {
        try {
            startDaemonService(DaemonServiceOwner.Launchd, uid);
        } catch (err) {
            logger.debug("launchctl kickstart failed", { error: toolError(err) });
        }
    } else {
        // A daemon that already runs keeps daemon.lock, so the job's daemon exits 0.
        loadLaunchdPlist(uid, plistPath);
    }
    logger.info("launchd agent installed", { plistPath });
}

function loadLaunchdPlist(uid: number, plistPath: string): void {
    try {
        // Modern macOS: bootstrap into the user domain
        execFileSync("launchctl", ["bootstrap", `gui/${uid}`, plistPath], QUIET);
    } catch {
        // Fallback for older macOS
        execFileSync("launchctl", ["load", "-w", plistPath], QUIET);
    }
}

/**
 * No `bootout`: it would stop the daemon, and the device with it. launchd keeps the job loaded until sign-out, and
 * the next sign-in finds no plist.
 */
function removeLaunchd(): void {
    const plistPath = getLaunchdPlistPath();
    fs.rmSync(plistPath, { force: true });
    logger.info("launchd agent removed", { plistPath });
}

// Windows: Task Scheduler runs `pinggy daemon start` at login (no admin required).
// pinggy.exe is a console program, so Task Scheduler opens a console window for it.
// The task must not run --_daemon-child directly: closing that window kills the daemon.
// `daemon start` spawns the daemon detached with no console and exits, so its window
// shows for about 1s and closing it does not affect the daemon.

const WINDOWS_TASK_NAME = "PinggyDaemon";

function escapeXml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

/**
 * DOMAIN\user of the current user. A logon trigger without a UserId fires for any
 * user, and only an administrator can create that task.
 */
function getWindowsUserId(): string {
    const user = process.env.USERNAME || os.userInfo().username;
    const domain = process.env.USERDOMAIN;
    return domain ? `${domain}\\${user}` : user;
}

export function generateTaskXml(program: string, userId: string): string {
    const user = escapeXml(userId);
    return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${user}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <Hidden>true</Hidden>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions>
    <Exec>
      <Command>${escapeXml(program)}</Command>
      <Arguments>daemon start</Arguments>
    </Exec>
  </Actions>
</Task>`;
}

function createWindowsTask(program: string): void {
    const xml = generateTaskXml(program, getWindowsUserId());

    // Task Scheduler XML must be UTF-16 LE with BOM
    const tmpPath = path.join(os.tmpdir(), `${WINDOWS_TASK_NAME}.xml`);
    fs.writeFileSync(tmpPath, "﻿" + xml, "utf16le");

    try {
        execFileSync("schtasks", ["/Create", "/TN", WINDOWS_TASK_NAME, "/XML", tmpPath, "/F"], QUIET);
    } finally {
        // Clean up temp file regardless of success/failure
        try { fs.unlinkSync(tmpPath); } catch { /* best effort */ }
    }
}

function windowsTaskExists(): boolean {
    try {
        execFileSync("schtasks", ["/Query", "/TN", WINDOWS_TASK_NAME], QUIET);
        return true;
    } catch {
        return false;
    }
}

/** `schtasks /Query /XML` prints the task as it was registered, and fails when there is none. */
function readWindowsTask(): BootEntryReading {
    try {
        const xml = execFileSync("schtasks", ["/Query", "/TN", WINDOWS_TASK_NAME, "/XML"], {
            encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
        });
        return { present: true, program: bootEntryProgram("win32", xml) };
    } catch {
        return NO_BOOT_ENTRY;
    }
}

/**
 * True when this process runs with admin rights. whoami lists the integrity level as a SID,
 * which reads the same in every Windows language: High (12288) or System (16384).
 */
function isElevated(): boolean {
    try {
        return /S-1-16-(12288|16384)\b/.test(execFileSync("whoami", ["/groups"], { encoding: "utf-8" }));
    } catch {
        return false;
    }
}

/**
 * Only an administrator can change a task that an Administrator terminal created. schtasks
 * prints "Access is denied" in the Windows language, so check the rights of this process instead.
 */
function windowsTaskError(action: string, undo: string, err: unknown): string {
    if (windowsTaskExists() && !isElevated()) {
        return `Could not ${action}. It was set up from an Administrator terminal. `
            + `Run this command from an Administrator terminal to ${undo}.`;
    }
    return `Could not ${action}: ${toolError(err)}`;
}

function installWindows(program: string): void {
    try {
        createWindowsTask(program);
        // Start the task now, not only at the next login
        execFileSync("schtasks", ["/Run", "/TN", WINDOWS_TASK_NAME], QUIET);
    } catch (err) {
        throw new Error(windowsTaskError("turn on autostart", "change it", err));
    }
    logger.info("Scheduled task installed", { task: WINDOWS_TASK_NAME });
}

/** No daemon stop: the running daemon keeps the device online until the next restart. */
function removeWindows(): void {
    try {
        execFileSync("schtasks", ["/Delete", "/TN", WINDOWS_TASK_NAME, "/F"], QUIET);
    } catch (err) {
        throw new Error(windowsTaskError("turn off autostart", "turn it off", err));
    }
    logger.info("Scheduled task removed", { task: WINDOWS_TASK_NAME });
}

// Public API

/** The systemd unit or plist text, or an empty string when none exists. Windows has no file to read. */
export function readServiceEntryText(): string {
    const platform = os.platform();
    if (platform !== "linux" && platform !== "darwin") return "";
    try {
        return fs.readFileSync(platform === "linux" ? getSystemdServicePath() : getLaunchdPlistPath(), "utf-8");
    } catch {
        return "";
    }
}

export type ServiceQuery = (command: string, args: string[]) => string;

const SERVICE_QUERY_TIMEOUT_MILLIS = 2000;

function runServiceQuery(command: string, args: string[]): string {
    return execFileSync(command, args, { encoding: "utf-8", timeout: SERVICE_QUERY_TIMEOUT_MILLIS, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
}

/** The service manager whose process is the daemon. */
export const DaemonServiceOwner = {
    Systemd: "systemd",
    Launchd: "launchd",
} as const;
export type DaemonServiceOwner = typeof DaemonServiceOwner[keyof typeof DaemonServiceOwner];

/**
 * The service whose process is this daemon. A clean stop does not bring a service back (Restart=on-failure,
 * KeepAlive false), so `pinggy daemon restart` starts the next daemon through it. A plain spawn would run that
 * daemon outside the service. The Windows task only runs `pinggy daemon start` and exits, so it never owns the
 * daemon.
 *
 * @returns null when no service runs this daemon, or a query fails
 */
export function daemonServiceOwner(
    info: { pid: number },
    platform: NodeJS.Platform = os.platform(),
    query: ServiceQuery = runServiceQuery,
    uid: number = launchdUid(),
): DaemonServiceOwner | null {
    try {
        if (platform === "linux") {
            const mainPid = query("systemctl", ["--user", "show", "-p", "MainPID", "--value", SYSTEMD_SERVICE_NAME]).trim();
            return mainPid === String(info.pid) ? DaemonServiceOwner.Systemd : null;
        }
        if (platform === "darwin") {
            const pid = /^\s*pid = (\d+)/m.exec(query("launchctl", ["print", launchdTarget(uid)]))?.[1];
            return pid === String(info.pid) ? DaemonServiceOwner.Launchd : null;
        }
    } catch {
        return null;
    }
    return null;
}

/** Runs a service tool with no output. On failure, the thrown error carries its stderr. */
export type ServiceCommand = (command: string, args: string[]) => void;

function runServiceCommand(command: string, args: string[]): void {
    execFileSync(command, args, QUIET);
}

/**
 * Starts the daemon through its service. Never restarts one that runs: `systemctl start` leaves a running unit
 * alone, and `kickstart` without -k starts the job only when it does not run.
 *
 * @throws the tool's error, with its stderr (`toolError()` reads it)
 */
export function startDaemonService(
    owner: DaemonServiceOwner,
    uid: number = launchdUid(),
    run: ServiceCommand = runServiceCommand,
): void {
    if (owner === DaemonServiceOwner.Systemd) {
        run("systemctl", ["--user", "start", SYSTEMD_SERVICE_NAME]);
    } else {
        run("launchctl", ["kickstart", launchdTarget(uid)]);
    }
}

/**
 * Has systemd restart its unit, and returns once the job is queued, before the stop. For a CLI inside the unit's
 * cgroup, as in a device terminal: systemd kills every process in it when the daemon stops, so that CLI cannot stop
 * the daemon and then start the next one itself. SIGTERM stops the daemon as `/shutdown` does.
 *
 * @throws the tool's error, with its stderr (`toolError()` reads it)
 */
export function queueSystemdRestart(run: ServiceCommand = runServiceCommand): void {
    run("systemctl", ["--user", "restart", "--no-block", SYSTEMD_SERVICE_NAME]);
}

/**
 * Writes the boot entry and starts it now. Nothing that runs stops or restarts. The caller checks
 * `serviceInstallRefusal()` first.
 *
 * @throws Error with the message to print
 */
export function installBootEntry(program: string, platform: NodeJS.Platform = os.platform()): void {
    if (platform === "win32") {
        // Its error is already written for the user.
        installWindows(program);
        return;
    }
    if (platform !== "linux" && platform !== "darwin") {
        throw new Error(`Autostart is not supported on ${platform}.`);
    }
    try {
        if (platform === "linux") installSystemd(program);
        else installLaunchd(program);
    } catch (err) {
        throw new Error(`Could not turn on autostart: ${toolError(err)}`);
    }
}

/**
 * Removes the boot entry. The daemon that runs keeps running.
 *
 * @throws Error with the message to print
 */
export function removeBootEntry(platform: NodeJS.Platform = os.platform()): void {
    if (platform === "win32") {
        removeWindows();
        return;
    }
    if (platform !== "linux" && platform !== "darwin") {
        throw new Error(`Autostart is not supported on ${platform}.`);
    }
    try {
        if (platform === "linux") removeSystemd();
        else removeLaunchd();
    } catch (err) {
        throw new Error(`Could not turn off autostart: ${toolError(err)}`);
    }
}
