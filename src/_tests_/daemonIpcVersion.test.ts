import { describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IPC_VERSION, MIN_IPC_VERSION, DaemonHost, ParamRoute, Route } from "../daemon/ipc/ipcRoutes.js";
import {
    ensureDaemonRunning,
    getDaemonInfo,
    isIpcCompatible,
    daemonIpcVersion,
    daemonIpcLabel,
    daemonSpeaksIpcVersion,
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
    // 0.5.0 to 0.5.6, and the Pinggy app up to 1.3.0, write no ipcVersion. They serve the same routes as v1.
    test("daemon.json without ipcVersion speaks v1 and is compatible", () => {
        const info = { pid: 1, port: 1, startedAt: "" };
        expect(daemonIpcVersion(info)).toBe(1);
        expect(isIpcCompatible(info)).toBe(true);
    });

    test("matching ipcVersion is compatible", () => {
        expect(isIpcCompatible({ pid: 1, port: 1, startedAt: "", ipcVersion: IPC_VERSION })).toBe(true);
    });

    test("a newer daemon that still speaks this build's version is compatible", () => {
        const info = { pid: 1, port: 1, startedAt: "", ipcVersion: MIN_IPC_VERSION, ipcMaxVersion: IPC_VERSION + 1 };
        expect(isIpcCompatible(info)).toBe(true);
        expect(daemonIpcLabel(info)).toBe(`v${MIN_IPC_VERSION}-v${IPC_VERSION + 1}`);
    });

    test("daemonSpeaksIpcVersion covers every version from ipcVersion to ipcMaxVersion", () => {
        const info = { pid: 1, port: 1, startedAt: "", ipcVersion: 2, ipcMaxVersion: 3 };
        expect([1, 2, 3, 4].map((version) => daemonSpeaksIpcVersion(info, version))).toEqual([false, true, true, false]);
    });

    test("an older daemon is refused, and the message tells CLI users to restart it", () => {
        const info = { pid: 42, port: 1, startedAt: "", ipcVersion: MIN_IPC_VERSION - 1 };
        expect(isIpcCompatible(info)).toBe(false);
        const msg = ipcMismatchMessage(info);
        expect(msg).toContain("pinggy daemon restart");
        expect(msg).toContain("PID 42");
        expect(msg).toContain(`daemon IPC v${MIN_IPC_VERSION - 1}`);
    });

    // Restarting a newer daemon from an older copy would only make the newer CLI or app refuse the next one.
    test("a newer daemon is refused, and the message tells CLI users to update, not restart", () => {
        const info = { pid: 42, port: 1, startedAt: "", ipcVersion: IPC_VERSION + 1 };
        expect(isIpcCompatible(info)).toBe(false);
        const msg = ipcMismatchMessage(info);
        expect(msg).toContain("pinggy update");
        expect(msg).not.toContain("pinggy daemon restart");
        expect(msg).toContain(`daemon IPC v${IPC_VERSION + 1}`);
        expect(msg).toContain(`this CLI speaks v${IPC_VERSION}`);
    });

    test("mismatch message for an older app-hosted daemon points at the app", () => {
        const msg = ipcMismatchMessage({ pid: 42, port: 1, startedAt: "", host: DaemonHost.APP, ipcVersion: MIN_IPC_VERSION - 1 });
        expect(msg).toContain("Update or restart the Pinggy app");
        expect(msg).not.toContain("pinggy daemon restart");
    });

    test("mismatch message for a newer app-hosted daemon tells the user to update pinggy", () => {
        const msg = ipcMismatchMessage({ pid: 42, port: 1, startedAt: "", host: DaemonHost.APP, ipcVersion: IPC_VERSION + 1 });
        expect(msg).toContain("pinggy update");
        expect(msg).not.toContain("pinggy daemon restart");
    });

    test("ensureDaemonRunning rejects a live daemon with no IPC version in common", async () => {
        writeDaemonJson({ ipcVersion: IPC_VERSION + 1 });
        await expect(ensureDaemonRunning()).rejects.toThrow(/newer Pinggy CLI version/);
        // The mismatch must not delete daemon.json: the daemon is alive and still owns it.
        expect(fs.existsSync(getDaemonInfoPath())).toBe(true);
    });

    test("ensureDaemonRunning returns a live daemon from a build that wrote no ipcVersion", async () => {
        writeDaemonJson({});
        const info = await ensureDaemonRunning();
        expect(info.pid).toBe(process.pid);
        expect(info.ipcVersion).toBeUndefined();
    });

    test("ensureDaemonRunning returns a live daemon with a matching ipcVersion", async () => {
        writeDaemonJson({ ipcVersion: IPC_VERSION });
        const info = await ensureDaemonRunning();
        expect(info.pid).toBe(process.pid);
        expect(info.ipcVersion).toBe(IPC_VERSION);
    });
});

// Every CLI and app release since 0.5.7 calls these routes on a v1 daemon. A daemon that drops or renames one breaks
// them, even when the IPC version stays 1. Add new routes freely; a client tells an older daemon by its 404.
const V1_ROUTES = [
    "GET /ping", "GET /tunnels", "GET /tunnels-v1", "POST /tunnels/start", "POST /tunnels/start-config",
    "POST /tunnels/start-v1", "POST /tunnels/stop", "POST /tunnels/restart", "POST /tunnels/update-config",
    "POST /tunnels/update-config-v2", "POST /tunnels/remove-stopped", "POST /shutdown", "GET /loglevel",
    "POST /loglevel", "GET /config/tunnel-logging", "POST /config/tunnel-logging", "GET /logs/paths",
    "GET /device", "POST /device/start", "POST /device/stop",
    "GET /tunnels/:id", "GET /tunnels/:id/stats", "GET /logs/resolve",
];

describe("IPC protocol", () => {
    test("the daemon serves every route a v1 client calls", () => {
        const served = [...Object.values(Route), ...Object.values(ParamRoute)];
        expect(V1_ROUTES.filter((route) => !served.includes(route as never))).toEqual([]);
    });

    test("MIN_IPC_VERSION stays at 1 while v1 routes are served, so released CLIs and apps accept the daemon", () => {
        expect(MIN_IPC_VERSION).toBe(1);
        expect(MIN_IPC_VERSION).toBeLessThanOrEqual(IPC_VERSION);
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
