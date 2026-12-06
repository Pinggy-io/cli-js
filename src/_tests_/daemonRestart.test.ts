import { describe, test, expect } from '@jest/globals';
import type { TunnelConfigurationV1 } from '@pinggy/pinggy';

import {
    DaemonRestartDependencies, DaemonRestartOptions, RestartPreview, describeRestart, restartQuestion,
    runDaemonRestart,
} from '../cli/subcommand/handlers/daemonRestart.js';
import { SavedTunnelConfig } from '../cli/configStore.js';
import { DaemonHost, IPC_VERSION, SessionMode } from '../daemon/ipc/ipcRoutes.js';
import type { DaemonInfo } from '../daemon/lifecycle/daemonChild.js';
import { ActiveTunnelSummary, StopDaemonResult } from '../daemon/lifecycle/daemonManager.js';
import { DaemonServiceOwner } from '../daemon/lifecycle/serviceInstaller.js';
import { EXIT_FAILED, EXIT_OK } from '../utils/exitCodes.js';
import { plain } from './helpers/fakeDashboard.js';

/**
 * `pinggy daemon restart`: it asks when something runs, stops the daemon, and starts the next one through the
 * service that ran the old one. Every dependency is a fake: no daemon, no service and no terminal.
 */

const OLD_DAEMON: DaemonInfo = {
    pid: 4242, port: 5555, startedAt: '', host: DaemonHost.CLI, ipcVersion: IPC_VERSION, cliVersion: '0.4.1',
};
const NEW_DAEMON: DaemonInfo = {
    pid: 4343, port: 5556, startedAt: '', host: DaemonHost.CLI, ipcVersion: IPC_VERSION, cliVersion: '0.5.0',
};
const ASK: DaemonRestartOptions = { skipConfirmation: false };
const FORCE: DaemonRestartOptions = { skipConfirmation: true };

function tunnel(name: string, localPort: number, overrides: Partial<ActiveTunnelSummary> = {}): ActiveTunnelSummary {
    return {
        tunnelId: `${name}-tunnel`, name, localAddress: `localhost:${localPort}`, urls: [],
        configId: `${name}-config`, mode: SessionMode.Detached, ...overrides,
    };
}

function autoStartConfig(name: string, localPort: number): SavedTunnelConfig {
    return {
        name, configId: `${name}-config`, autoStart: true, createdAt: '', updatedAt: '',
        tunnelConfig: { forwarding: `localhost:${localPort}` } as unknown as TunnelConfigurationV1,
    };
}

function harness(options: {
    running?: ActiveTunnelSummary[] | null;
    autoStart?: SavedTunnelConfig[];
    agentRuns?: boolean;
    agentSaved?: boolean;
    owner?: DaemonServiceOwner | null;
    stopResult?: StopDaemonResult;
    aliveAfterStop?: boolean;
    started?: DaemonInfo;
    serviceFails?: boolean;
    spawnFails?: boolean;
    interactive?: boolean;
    answer?: string;
    /** Ctrl+C at the question. */
    cancel?: boolean;
    /** The PID in PINGGY_TERMINAL_HOST_PID, as in a device terminal that process opened. */
    terminalHostPid?: number;
    handOffFails?: boolean;
} = {}) {
    const calls: string[] = [];
    const printed: string[] = [];
    const asked: string[] = [];
    const started = options.started ?? NEW_DAEMON;

    const dependencies: DaemonRestartDependencies = {
        readTunnels: async () => {
            calls.push('read tunnels');
            return options.running === undefined ? [] : options.running;
        },
        autoStartConfigs: () => options.autoStart ?? [],
        agentRuns: async () => options.agentRuns ?? false,
        agentSaved: () => options.agentSaved ?? false,
        serviceOwner: () => {
            calls.push('find service');
            return options.owner ?? null;
        },
        stopDaemon: async () => {
            calls.push('stop');
            return options.stopResult ?? { ok: true };
        },
        isProcessAlive: () => options.aliveAfterStop ?? false,
        startDaemon: async () => {
            calls.push('spawn');
            if (options.spawnFails) throw new Error('spawn failed');
            return started;
        },
        startService: async (owner) => {
            calls.push(`start ${owner}`);
            if (options.serviceFails) throw new Error('Unit pinggy.service not found.');
            return started;
        },
        runsInTerminalOf: (pid) => pid === options.terminalHostPid,
        queueSystemdRestart: () => {
            calls.push('queue systemd restart');
            if (options.handOffFails) throw new Error('Failed to connect to bus');
        },
        spawnRestartHelper: async () => {
            calls.push('spawn helper');
            if (options.handOffFails) throw new Error('spawn EACCES');
        },
        isInteractive: () => options.interactive ?? true,
        prompter: {
            ask: async (question: string) => {
                asked.push(question);
                if (options.cancel) throw Object.assign(new Error('Aborted with Ctrl+C'), { name: 'AbortError' });
                return options.answer ?? '';
            },
            askHidden: async () => '',
        },
        print: (message) => { printed.push(plain(message)); },
        printSuccess: (message) => { printed.push(plain(message)); },
        printError: (message) => { printed.push(`error: ${plain(message)}`); },
    };

    return {
        calls,
        printed,
        asked,
        run: (restartOptions: DaemonRestartOptions = ASK, info: DaemonInfo = OLD_DAEMON) =>
            runDaemonRestart(info, restartOptions, dependencies),
    };
}

describe('runDaemonRestart', () => {
    test('a daemon the Pinggy app runs is refused before anything is read or stopped', async () => {
        const cli = harness({ running: [tunnel('api', 3000)] });
        expect(await cli.run(FORCE, { ...OLD_DAEMON, host: DaemonHost.APP })).toBe(EXIT_FAILED);
        expect(cli.calls).toEqual([]);
        expect(cli.printed).toEqual([
            'error: The Pinggy daemon runs inside the Pinggy desktop app. Restart the Pinggy app to restart it.',
        ]);
    });

    test('with nothing running it restarts without asking, also with no terminal', async () => {
        const cli = harness({ running: [], interactive: false });
        expect(await cli.run()).toBe(EXIT_OK);
        expect(cli.asked).toEqual([]);
        expect(cli.calls).toEqual(['read tunnels', 'find service', 'stop', 'spawn']);
    });

    test('-f asks nothing and reads no tunnel list', async () => {
        const cli = harness({ running: [tunnel('api', 3000)], interactive: false });
        expect(await cli.run(FORCE)).toBe(EXIT_OK);
        expect(cli.asked).toEqual([]);
        expect(cli.calls).toEqual(['find service', 'stop', 'spawn']);
    });

    test('with no terminal and no -f it exits 1 and stops nothing', async () => {
        const cli = harness({ running: [tunnel('api', 3000)], interactive: false });
        expect(await cli.run()).toBe(EXIT_FAILED);
        expect(cli.calls).toEqual(['read tunnels']);
        expect(cli.printed).toEqual(['error: pinggy daemon restart asks first while tunnels or the device agent run. '
            + 'Run it in a terminal, or add -f to restart without asking.']);
    });

    test.each(['', 'n', 'no', 'yep'])('the answer "%s" stops nothing', async (answer) => {
        const cli = harness({ running: [tunnel('api', 3000)], answer });
        expect(await cli.run()).toBe(EXIT_OK);
        expect(cli.calls).toEqual(['read tunnels']);
        expect(cli.printed.at(-1)).toBe('Nothing restarted.');
    });

    test.each(['y', 'YES', ' yes '])('the answer "%s" stops the daemon, then starts the next', async (answer) => {
        const cli = harness({ running: [tunnel('api', 3000)], answer });
        expect(await cli.run()).toBe(EXIT_OK);
        expect(cli.asked).toEqual(['Restart the daemon and stop 1 tunnel? [y/N] ']);
        expect(cli.calls).toEqual(['read tunnels', 'find service', 'stop', 'spawn']);
    });

    test('Ctrl+C at the question stops nothing and exits 1', async () => {
        const cli = harness({ running: [tunnel('api', 3000)], cancel: true });
        expect(await cli.run()).toBe(EXIT_FAILED);
        expect(cli.calls).toEqual(['read tunnels']);
        expect(cli.printed.at(-1)).toBe('Cancelled. Nothing restarted.');
    });

    test('a tunnel list that cannot be read still asks', async () => {
        const cli = harness({ running: null, answer: 'y' });
        expect(await cli.run()).toBe(EXIT_OK);
        expect(cli.asked).toEqual(['Restart the daemon? [y/N] ']);
    });

    test('the device agent alone makes it ask', async () => {
        const cli = harness({ running: [], agentRuns: true, answer: 'y' });
        expect(await cli.run()).toBe(EXIT_OK);
        expect(cli.asked).toEqual(['Restart the daemon? [y/N] ']);
        expect(cli.printed).toContain('Remote terminal sessions on this device end.');
    });

    test('an old daemon that still runs after the stop: nothing starts', async () => {
        const cli = harness({
            stopResult: { ok: false, error: 'Daemon PID 4242 did not exit within 5s.' }, aliveAfterStop: true,
        });
        expect(await cli.run(FORCE)).toBe(EXIT_FAILED);
        expect(cli.calls).toEqual(['find service', 'stop']);
        expect(cli.printed).toContain('error: Daemon PID 4242 did not exit within 5s. No new daemon started.');
    });

    test('a daemon that exited although a shutdown step failed: the next one starts', async () => {
        const error = 'Daemon exited but reported errors: stopAllTunnels: boom';
        const cli = harness({ stopResult: { ok: false, error }, aliveAfterStop: false });
        expect(await cli.run(FORCE)).toBe(EXIT_OK);
        expect(cli.calls).toEqual(['find service', 'stop', 'spawn']);
        expect(cli.printed).toContain(error);
    });

    test('a daemon a service ran starts through that service, never a spawn', async () => {
        const cli = harness({ owner: DaemonServiceOwner.Systemd });
        expect(await cli.run(FORCE)).toBe(EXIT_OK);
        expect(cli.calls).toEqual(['find service', 'stop', 'start systemd']);
    });

    test('a service that does not start the daemon: it is spawned directly', async () => {
        const cli = harness({ owner: DaemonServiceOwner.Launchd, serviceFails: true });
        expect(await cli.run(FORCE)).toBe(EXIT_OK);
        expect(cli.calls).toEqual(['find service', 'stop', 'start launchd', 'spawn']);
        expect(cli.printed).toContain('Could not start the daemon through launchd: Unit pinggy.service not found.');
        expect(cli.printed).toContain('Starting it directly.');
    });

    test('a next daemon that does not start: exit 1', async () => {
        const cli = harness({ spawnFails: true });
        expect(await cli.run(FORCE)).toBe(EXIT_FAILED);
        expect(cli.printed).toContain('error: The daemon stopped, but a new one did not start: spawn failed');
    });

    test('a next daemon on another IPC version: exit 1', async () => {
        const cli = harness({ started: { ...NEW_DAEMON, ipcVersion: IPC_VERSION + 1 } });
        expect(await cli.run(FORCE)).toBe(EXIT_FAILED);
        expect(cli.printed).toContain(`error: The new daemon, PID 4343, runs another version than this pinggy `
            + `(daemon IPC v${IPC_VERSION + 1}, this CLI expects v${IPC_VERSION}).`);
    });

    test('in a device terminal the daemon opened, it asks, then a detached restart takes over', async () => {
        const cli = harness({ agentRuns: true, terminalHostPid: OLD_DAEMON.pid, answer: 'y' });
        expect(await cli.run()).toBe(EXIT_OK);
        expect(cli.calls).toEqual(['read tunnels', 'find service', 'spawn helper']);
        expect(cli.printed).toContain(
            'This terminal is one of them. The restart goes on in the background after it closes.');
        expect(cli.printed.slice(-2)).toEqual([
            'Restarting the daemon (PID 4242) in the background.',
            'This terminal closes when the daemon stops. Reconnect in a few seconds, then run pinggy daemon status.',
        ]);
    });

    test('in that terminal, a daemon systemd runs is restarted by systemd', async () => {
        const cli = harness({ owner: DaemonServiceOwner.Systemd, terminalHostPid: OLD_DAEMON.pid });
        expect(await cli.run(FORCE)).toBe(EXIT_OK);
        expect(cli.calls).toEqual(['find service', 'queue systemd restart']);
    });

    test('in that terminal, a daemon launchd runs gets the detached restart, which starts it through launchd', async () => {
        const cli = harness({ owner: DaemonServiceOwner.Launchd, terminalHostPid: OLD_DAEMON.pid });
        expect(await cli.run(FORCE)).toBe(EXIT_OK);
        expect(cli.calls).toEqual(['find service', 'spawn helper']);
    });

    test.each([DaemonServiceOwner.Systemd, null])('a handoff that fails stops nothing (service %p)', async (owner) => {
        const cli = harness({ owner, terminalHostPid: OLD_DAEMON.pid, handOffFails: true });
        expect(await cli.run(FORCE)).toBe(EXIT_FAILED);
        expect(cli.calls).not.toContain('stop');
        expect(cli.printed.at(-1)).toBe('Nothing restarted.');
    });

    test('a terminal another process opened restarts in place', async () => {
        const cli = harness({ terminalHostPid: 9999 });
        expect(await cli.run(FORCE)).toBe(EXIT_OK);
        expect(cli.calls).toEqual(['find service', 'stop', 'spawn']);
    });

    test('after the restart it names the new daemon, the auto-start tunnels and the device agent', async () => {
        const cli = harness({
            autoStart: [autoStartConfig('api', 3000), autoStartConfig('cache', 6379)], agentSaved: true,
        });
        expect(await cli.run(FORCE)).toBe(EXIT_OK);
        expect(cli.printed).toEqual([
            'Restarting the daemon (PID 4242)...',
            'Daemon restarted. PID 4343, version 0.5.0.',
            'Starting 2 auto-start tunnels: api, cache. Run pinggy ps to see them.',
            'The device agent is reconnecting. Run pinggy device status to check it.',
        ]);
    });
});

describe('the question', () => {
    const preview = (overrides: Partial<RestartPreview>): RestartPreview =>
        ({ running: [], autoStart: [], agentRuns: false, inThisTerminal: false, ...overrides });
    const lines = (overrides: Partial<RestartPreview>): string[] => describeRestart(preview(overrides)).map(plain);

    test('each tunnel says whether it starts again, then the waiting auto-start configs and the agent', () => {
        const running = [
            tunnel('api', 3000),
            tunnel('web', 8080),
            tunnel('db', 5432, { mode: SessionMode.Foreground }),
        ];
        const autoStart = [autoStartConfig('api', 3000), autoStartConfig('cache', 6379)];
        expect(lines({ running, autoStart, agentRuns: true })).toEqual([
            'A restart stops these 3 tunnels:',
            '  api   localhost:3000   starts again (auto-start)',
            '  web   localhost:8080   stays stopped',
            '  db    localhost:5432   stays stopped, its terminal exits',
            '',
            'Also starts after the restart (auto-start, not running now):',
            '  cache   localhost:6379',
            '',
            'Remote terminal sessions on this device end.',
        ]);
        expect(restartQuestion(preview({ running }))).toBe('Restart the daemon and stop 3 tunnels? [y/N] ');
    });

    test('an auto-start tunnel held by a terminal starts again, and its terminal exits', () => {
        const running = [tunnel('api', 3000, { mode: SessionMode.Foreground })];
        expect(lines({ running, autoStart: [autoStartConfig('api', 3000)] })).toEqual([
            'A restart stops this tunnel:',
            '  api   localhost:3000   starts again (auto-start), its terminal exits',
        ]);
    });

    test('a daemon that sends no mode and no config ID: the tunnel stays stopped', () => {
        const running = [tunnel('api', 3000, { mode: undefined, configId: undefined })];
        expect(lines({ running, autoStart: [autoStartConfig('api', 3000)] })[1])
            .toBe('  api   localhost:3000   stays stopped');
    });

    test('past 10 tunnels it counts the rest', () => {
        const running = Array.from({ length: 13 }, (_, index) => tunnel(`t${index}`, 3000 + index));
        const shown = lines({ running });
        expect(shown).toHaveLength(12);
        expect(shown.at(-1)).toBe('  and 3 more. Run pinggy ps to see all.');
    });

    test('with no tunnels running, the waiting auto-start configs lose the "Also"', () => {
        expect(lines({ autoStart: [autoStartConfig('cache', 6379)], agentRuns: true })).toEqual([
            'Starts after the restart (auto-start, not running now):',
            '  cache   localhost:6379',
            '',
            'Remote terminal sessions on this device end.',
        ]);
    });

    test('in a device terminal the daemon opened, it says this terminal ends too', () => {
        expect(lines({ agentRuns: true, inThisTerminal: true })).toEqual([
            'Remote terminal sessions on this device end.',
            'This terminal is one of them. The restart goes on in the background after it closes.',
        ]);
    });

    test('a tunnel list that cannot be read names the auto-start tunnels', () => {
        expect(lines({ running: null, autoStart: [autoStartConfig('api', 3000), autoStartConfig('cache', 6379)] }))
            .toEqual([
                'Could not list the daemon\'s tunnels. A restart stops every one of them.',
                'Only auto-start tunnels start again: api, cache.',
            ]);
        expect(lines({ running: null })[1]).toBe('No tunnel starts again: no saved config has auto-start on.');
        expect(restartQuestion(preview({ running: null }))).toBe('Restart the daemon? [y/N] ');
    });
});
