import { describe, test, expect } from '@jest/globals';

import {
    DaemonServiceOwner, ServiceQuery, daemonServiceOwner, queueSystemdRestart, startDaemonService,
} from '../daemon/lifecycle/serviceInstaller.js';

/** Which service runs the daemon, and how `pinggy daemon restart` starts the next daemon through it. */

describe('daemonServiceOwner', () => {
    const info = { pid: 4242 };

    test("Linux names systemd when the unit's main pid is this daemon", () => {
        const query: ServiceQuery = () => '4242\n';
        expect(daemonServiceOwner(info, 'linux', query)).toBe(DaemonServiceOwner.Systemd);
    });

    test('Linux returns null for another pid', () => {
        expect(daemonServiceOwner(info, 'linux', () => '0\n')).toBeNull();
    });

    test("macOS names launchd when the job's pid is this daemon", () => {
        const query: ServiceQuery = () => 'gui/501/io.pinggy.agent = {\n\tactive count = 1\n\tpid = 4242\n}';
        expect(daemonServiceOwner(info, 'darwin', query, 501)).toBe(DaemonServiceOwner.Launchd);
    });

    test('macOS asks launchctl about the Pinggy job in the user domain', () => {
        const queries: string[][] = [];
        daemonServiceOwner(info, 'darwin', (command, args) => {
            queries.push([command, ...args]);
            return '';
        }, 501);
        expect(queries).toEqual([['launchctl', 'print', 'gui/501/io.pinggy.agent']]);
    });

    test('macOS returns null when the job has no pid', () => {
        expect(daemonServiceOwner(info, 'darwin', () => 'gui/501/io.pinggy.agent = {\n}', 501)).toBeNull();
    });

    test('a query that fails returns null', () => {
        expect(daemonServiceOwner(info, 'linux', () => { throw new Error('no systemd'); })).toBeNull();
    });

    test('Windows returns null, because the task never owns the daemon', () => {
        expect(daemonServiceOwner(info, 'win32', () => 'Running')).toBeNull();
    });
});

describe('startDaemonService', () => {
    function commandsFor(owner: DaemonServiceOwner): string[][] {
        const commands: string[][] = [];
        startDaemonService(owner, 501, (command, args) => { commands.push([command, ...args]); });
        return commands;
    }

    test('systemd starts the unit, which leaves a running one alone', () => {
        expect(commandsFor(DaemonServiceOwner.Systemd)).toEqual([['systemctl', '--user', 'start', 'pinggy']]);
    });

    test('launchd kickstarts the job without -k, which never kills a running daemon', () => {
        expect(commandsFor(DaemonServiceOwner.Launchd)).toEqual([['launchctl', 'kickstart', 'gui/501/io.pinggy.agent']]);
    });
});

describe('queueSystemdRestart', () => {
    test('queues the restart of the unit and does not wait for it', () => {
        const commands: string[][] = [];
        queueSystemdRestart((command, args) => { commands.push([command, ...args]); });
        expect(commands).toEqual([['systemctl', '--user', 'restart', '--no-block', 'pinggy']]);
    });
});
