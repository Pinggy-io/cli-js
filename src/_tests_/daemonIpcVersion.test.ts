import { describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IPC_VERSION, DaemonHost } from "../daemon/ipc/ipcRoutes.js";
import {
    ensureDaemonRunning,
    getDaemonInfo,
    isIpcCompatible,
    daemonIpcVersion,
    ipcMismatchMessage,
} from "../daemon/lifecycle/daemonManager.js";
import { currentBootId } from "../daemon/lifecycle/bootId.js";
import { getDaemonInfoPath } from "../utils/configDir.js";

/** Runs only where the OS gives a boot ID: Linux and macOS. */
const withBootId = currentBootId() ? test : test.skip;

// Point the config dir at a temp directory so the test never touches ~/.config/pinggy.
let tmpDir: string;
const savedEnv: Record<string, string | undefined> = {};

function writeDaemonJson(extra: Record<string, unknown>): void {
    const p = getDaemonInfoPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    // Use our own PID so the liveness check passes.
    fs.writeFileSync(p, JSON.stringify({ pid: process.pid, port: 1, startedAt: new Date().toISOString(), ...extra }));
}

beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pinggy-ipc-test-"));
    for (const k of ["XDG_CONFIG_HOME", "APPDATA"]) savedEnv[k] = process.env[k];
    process.env.XDG_CONFIG_HOME = tmpDir;
    process.env.APPDATA = tmpDir;
});

afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("IPC version compatibility", () => {
    test("daemon.json without ipcVersion is treated as v0", () => {
        const info = { pid: 1, port: 1, startedAt: "" };
        expect(daemonIpcVersion(info)).toBe(0);
        expect(isIpcCompatible(info)).toBe(false);
    });

    test("matching ipcVersion is compatible", () => {
        expect(isIpcCompatible({ pid: 1, port: 1, startedAt: "", ipcVersion: IPC_VERSION })).toBe(true);
    });

    test("mismatch message tells CLI users to restart the daemon", () => {
        const msg = ipcMismatchMessage({ pid: 42, port: 1, startedAt: "", ipcVersion: IPC_VERSION + 1 });
        expect(msg).toContain("pinggy daemon restart");
        expect(msg).toContain("PID 42");
        expect(msg).toContain(`v${IPC_VERSION + 1}`);
        expect(msg).toContain(`v${IPC_VERSION}`);
    });

    test("mismatch message for an app-hosted daemon points at the app", () => {
        const msg = ipcMismatchMessage({ pid: 42, port: 1, startedAt: "", host: DaemonHost.APP });
        expect(msg).toContain("Pinggy app");
        expect(msg).not.toContain("pinggy daemon restart");
    });

    test("ensureDaemonRunning rejects a live daemon with a different ipcVersion", async () => {
        writeDaemonJson({ ipcVersion: IPC_VERSION + 1 });
        await expect(ensureDaemonRunning()).rejects.toThrow(/different Pinggy CLI version/);
        // The mismatch must not delete daemon.json: the daemon is alive and still owns it.
        expect(fs.existsSync(getDaemonInfoPath())).toBe(true);
    });

    test("ensureDaemonRunning rejects a live daemon from a build that wrote no ipcVersion", async () => {
        writeDaemonJson({});
        await expect(ensureDaemonRunning()).rejects.toThrow(/daemon IPC v0/);
    });

    test("ensureDaemonRunning returns a live daemon with a matching ipcVersion", async () => {
        writeDaemonJson({ ipcVersion: IPC_VERSION });
        const info = await ensureDaemonRunning();
        expect(info.pid).toBe(process.pid);
        expect(info.ipcVersion).toBe(IPC_VERSION);
    });
});

describe("getDaemonInfo", () => {
    test("returns a daemon whose PID is alive", () => {
        writeDaemonJson({});
        expect(getDaemonInfo()?.pid).toBe(process.pid);
    });

    // After a reboot, another process can have the PID that daemon.json names.
    test("deletes a daemon.json with no boot ID that started before the last boot, even if its PID is in use now", () => {
        writeDaemonJson({ startedAt: new Date(0).toISOString() });
        expect(getDaemonInfo()).toBeNull();
        expect(fs.existsSync(getDaemonInfoPath())).toBe(false);
    });

    withBootId("deletes a daemon.json from another boot, even if its PID is in use now", () => {
        writeDaemonJson({ bootId: "0a9b8c7d-1e2f-4a3b-8c4d-5e6f7a8b9c0d" });
        expect(getDaemonInfo()).toBeNull();
        expect(fs.existsSync(getDaemonInfoPath())).toBe(false);
    });

    withBootId("keeps a running daemon's file from this boot after the clock jumps forward", () => {
        writeDaemonJson({ startedAt: new Date(0).toISOString(), bootId: currentBootId() });
        expect(getDaemonInfo()?.pid).toBe(process.pid);
        expect(fs.existsSync(getDaemonInfoPath())).toBe(true);
    });
});
