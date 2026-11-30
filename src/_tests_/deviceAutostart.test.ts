import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';

import {
    AutostartDependencies, START_AGENT_QUESTION, runAutostartOff, runAutostartOn, runAutostartStatus,
} from '../devices/autostart.js';
import { BackgroundAgentDependencies } from '../devices/backgroundAgent.js';
import { DeviceIdentity } from '../devices/deviceIdentity.js';
import { ForegroundAgentRecord } from '../devices/foregroundAgent.js';
import { DaemonHost, DeviceAgentState, DeviceAgentStatus, IPC_VERSION } from '../daemon/ipc/ipcRoutes.js';
import {
    bootEntryProgram, generateLaunchdPlist, generateSystemdUnit, generateTaskXml, sameProgram,
} from '../daemon/lifecycle/serviceInstaller.js';
import { handleDaemon, renamedDaemonVerbMessage } from '../cli/subcommand/handlers/daemonCommandsHandler.js';
import {
    DEVICE_AGENT_TOKEN_VARIABLE, handleAutostart, handleDevice,
} from '../cli/subcommand/handlers/deviceCommand.js';
import { isSubcommand } from '../cli/subcommand/subcommands.js';
import { validateNameStrict } from '../cli/configStore.js';
import { EXIT_FAILED, EXIT_OK } from '../devices/login/deviceLogin.js';
import { plain } from './helpers/fakeDashboard.js';
import { FakeBootEntryOptions, INSTALLED_PROGRAM, fakeBootEntry } from './helpers/fakeBootEntry.js';

/**
 * `pinggy autostart`: a restart brings the device back only when the boot entry and the saved agent both
 * exist. `on` refuses with no login, asks before it starts an agent, and writes no boot entry after a failed step.
 * `off` removes the boot entry and leaves the running agent alone. No systemd, no daemon, no terminal: every
 * dependency is a fake.
 */

const DEVICE_ID = '0a7d3f6c-2b41-4e8a-9c5d-1e2f3a4b5c6d';
const STORED: DeviceIdentity = {
    device_agent_id: DEVICE_ID, token: 'pga_stored_token', server: 'dashboard.pinggy.io', enrolled_at: null,
};
const CTRL_C = '<Ctrl+C>';
const ON_LINE = 'Autostart is on. This device comes online each time this computer starts.';

function agentStatus(state: DeviceAgentState): DeviceAgentStatus {
    return {
        state, deviceAgentId: DEVICE_ID, server: 'dashboard.pinggy.io', email: null, deviceUrl: null,
        startedAt: null, connectedAt: null, startedBy: 'cli', lastError: null,
    };
}

function harness(options: {
    stored?: DeviceIdentity | null;
    savedAgent?: boolean;
    /** The state of the daemon's agent. Default: no daemon. */
    running?: DeviceAgentState;
    foreground?: ForegroundAgentRecord | null;
    interactive?: boolean;
    /** The answer to the start question, or CTRL_C. Default: Enter. */
    answer?: string;
    /** The exit code of `pinggy device start`. Default: 0. */
    startExitCode?: number;
    bootEntry?: FakeBootEntryOptions;
} = {}) {
    const calls: string[] = [];
    const printed: string[] = [];
    let savedAgent = options.savedAgent ?? false;

    const background = {
        readIdentity: () => (options.stored === undefined ? STORED : options.stored),
        readForegroundAgent: () => options.foreground ?? null,
        hasSavedAgent: () => savedAgent,
        findDaemon: () => (options.running
            ? { pid: 4242, port: 5555, startedAt: '', host: DaemonHost.CLI, ipcVersion: IPC_VERSION }
            : null),
        client: () => ({
            getDeviceAgentStatus: async () => agentStatus(options.running ?? DeviceAgentState.Stopped),
            stopDeviceAgent: async () => {
                calls.push('stop agent');
                return agentStatus(DeviceAgentState.Stopped);
            },
        }),
    } as unknown as BackgroundAgentDependencies;

    const dependencies: AutostartDependencies = {
        background,
        bootEntry: fakeBootEntry(options.bootEntry, calls),
        startAgent: async () => {
            calls.push('start agent');
            const exitCode = options.startExitCode ?? EXIT_OK;
            if (exitCode === EXIT_OK) savedAgent = true;
            return exitCode;
        },
        isInteractive: () => options.interactive ?? true,
        prompter: {
            ask: async (question) => {
                calls.push(question === START_AGENT_QUESTION ? 'ask start' : `ask ${question}`);
                if (options.answer === CTRL_C) {
                    throw Object.assign(new Error('Aborted with Ctrl+C'), { name: 'AbortError' });
                }
                return options.answer ?? '';
            },
            askHidden: async () => '',
        },
        print: (message) => { printed.push(plain(message)); },
        printSuccess: (message) => { printed.push(plain(message)); },
        printError: (message) => { printed.push(`error: ${plain(message)}`); },
    };
    return { dependencies, calls, printed };
}

describe('autostart on', () => {
    test('a machine that is not enrolled is refused, and nothing is written', async () => {
        const cli = harness({ stored: null });

        expect(await runAutostartOn(cli.dependencies)).toBe(EXIT_FAILED);

        expect(cli.printed).toEqual(['error: This machine is not enrolled. Sign it in first: pinggy device login']);
        expect(cli.calls).toEqual([]);
    });

    test('a copy that may not write the boot entry is refused with its reason', async () => {
        const refusal = 'The npm version of pinggy cannot turn on autostart.';
        const cli = harness({ savedAgent: true, bootEntry: { refusal } });

        expect(await runAutostartOn(cli.dependencies)).toBe(EXIT_FAILED);

        expect(cli.printed).toEqual([`error: ${refusal}`]);
        expect(cli.calls).toEqual([]);
    });

    test('with a saved agent: writes the boot entry, and asks nothing', async () => {
        const cli = harness({ savedAgent: true });

        expect(await runAutostartOn(cli.dependencies)).toBe(EXIT_OK);

        expect(cli.calls).toEqual([`install boot entry ${INSTALLED_PROGRAM}`]);
        expect(cli.printed).toEqual([ON_LINE]);
    });

    test('a boot entry that already runs this program changes nothing', async () => {
        const cli = harness({ savedAgent: true, bootEntry: { present: true } });

        expect(await runAutostartOn(cli.dependencies)).toBe(EXIT_OK);

        expect(cli.calls).toEqual([]);
        expect(cli.printed).toEqual(['Autostart is already on. This device comes online each time this computer starts.']);
    });

    test('a boot entry that runs another program is replaced', async () => {
        const cli = harness({ savedAgent: true, bootEntry: { present: true, program: '/opt/old/pinggy' } });

        expect(await runAutostartOn(cli.dependencies)).toBe(EXIT_OK);

        expect(cli.calls).toEqual([`install boot entry ${INSTALLED_PROGRAM}`]);
    });

    test('with no saved agent: asks, starts the agent, then writes the boot entry', async () => {
        const cli = harness();

        expect(await runAutostartOn(cli.dependencies)).toBe(EXIT_OK);

        expect(cli.calls).toEqual(['ask start', 'start agent', `install boot entry ${INSTALLED_PROGRAM}`]);
        expect(cli.printed[0]).toBe('The device agent does not run in the background, '
            + 'so a restart would leave this device offline.');
        expect(cli.printed).toContain(ON_LINE);
    });

    test.each(['y', 'Y', 'yes'])('the answer %p starts the agent', async (answer) => {
        const cli = harness({ answer });

        await runAutostartOn(cli.dependencies);

        expect(cli.calls).toContain('start agent');
    });

    test.each(['n', 'N', 'no'])('the answer %p changes nothing', async (answer) => {
        const cli = harness({ answer });

        expect(await runAutostartOn(cli.dependencies)).toBe(EXIT_OK);

        expect(cli.calls).toEqual(['ask start']);
        expect(cli.printed).toContain('Nothing changed.');
    });

    test('Ctrl+C at the question changes nothing', async () => {
        const cli = harness({ answer: CTRL_C });

        expect(await runAutostartOn(cli.dependencies)).toBe(EXIT_FAILED);

        expect(cli.calls).toEqual(['ask start']);
        expect(cli.printed).toContain('Cancelled. Nothing changed.');
    });

    test('with no terminal it asks nothing, starts nothing, and names pinggy device start', async () => {
        const cli = harness({ interactive: false });

        expect(await runAutostartOn(cli.dependencies)).toBe(EXIT_FAILED);

        expect(cli.calls).toEqual([]);
        expect(cli.printed[0]).toContain('  pinggy device start\n  pinggy autostart on');
    });

    test('an agent in another terminal is refused before the question', async () => {
        const cli = harness({ foreground: { pid: 31337, started_at: '2026-11-30T10:00:00.000Z' } });

        expect(await runAutostartOn(cli.dependencies)).toBe(EXIT_FAILED);

        expect(cli.calls).toEqual([]);
        expect(cli.printed[0]).toContain('another terminal (PID 31337)');
        expect(cli.printed[0]).toContain('Then run: pinggy autostart on');
    });

    test('a failed start writes no boot entry, and exits with its code', async () => {
        const cli = harness({ startExitCode: EXIT_FAILED });

        expect(await runAutostartOn(cli.dependencies)).toBe(EXIT_FAILED);

        expect(cli.calls).toEqual(['ask start', 'start agent']);
    });

    test('a started agent beside a boot entry already in place says on, not already on', async () => {
        const cli = harness({ bootEntry: { present: true } });

        expect(await runAutostartOn(cli.dependencies)).toBe(EXIT_OK);

        expect(cli.calls).toEqual(['ask start', 'start agent']);
        expect(cli.printed).toContain(ON_LINE);
    });

    test('a boot entry that cannot be written fails with its message', async () => {
        const cli = harness({ savedAgent: true, bootEntry: { installError: 'Could not turn on autostart: no bus' } });

        expect(await runAutostartOn(cli.dependencies)).toBe(EXIT_FAILED);

        expect(cli.printed).toEqual(['error: Could not turn on autostart: no bus']);
    });

    test('Linux without lingering names sign-in and the loginctl command', async () => {
        const cli = harness({ savedAgent: true, bootEntry: { startsBeforeSignIn: false } });

        await runAutostartOn(cli.dependencies);

        expect(cli.printed).toEqual([
            'Autostart is on. This device comes online each time you sign in to this computer.',
            'To bring it online before anyone signs in, run: loginctl enable-linger alice',
        ]);
    });

    test('macOS names sign-in, with no loginctl command', async () => {
        const cli = harness({ savedAgent: true, bootEntry: { platform: 'darwin', startsBeforeSignIn: false } });

        await runAutostartOn(cli.dependencies);

        expect(cli.printed).toEqual(['Autostart is on. This device comes online each time you sign in to this computer.']);
    });
});

describe('autostart off', () => {
    test('no boot entry: says so, and removes nothing', async () => {
        const cli = harness();

        expect(await runAutostartOff(cli.dependencies)).toBe(EXIT_OK);

        expect(cli.calls).toEqual([]);
        expect(cli.printed).toEqual(['Autostart is already off.']);
    });

    // From the dashboard's browser terminal, a stop would end that terminal.
    test('removes the boot entry and leaves the running agent online', async () => {
        const cli = harness({ savedAgent: true, running: DeviceAgentState.Connected, bootEntry: { present: true } });

        expect(await runAutostartOff(cli.dependencies)).toBe(EXIT_OK);

        expect(cli.calls).toEqual(['remove boot entry']);
        expect(cli.printed).toEqual([
            'Autostart is off.',
            'This device stays online until this computer restarts. To take it offline now, run: pinggy device stop',
        ]);
    });

    test('with no agent running: says only that it is off', async () => {
        const cli = harness({ bootEntry: { present: true } });

        await runAutostartOff(cli.dependencies);

        expect(cli.printed).toEqual(['Autostart is off.']);
    });

    test('works on a machine that is not enrolled', async () => {
        const cli = harness({ stored: null, bootEntry: { present: true } });

        expect(await runAutostartOff(cli.dependencies)).toBe(EXIT_OK);

        expect(cli.calls).toEqual(['remove boot entry']);
    });

    test('a boot entry that cannot be removed fails with its message', async () => {
        const removeError = 'Could not turn off autostart. It was set up from an Administrator terminal.';
        const cli = harness({ bootEntry: { present: true, removeError } });

        expect(await runAutostartOff(cli.dependencies)).toBe(EXIT_FAILED);

        expect(cli.printed).toEqual([`error: ${removeError}`]);
    });
});

describe('autostart status', () => {
    const OFF_LINES = [
        'Autostart is off. After a restart, this device stays offline.',
        'To turn it on, run: pinggy autostart on',
    ];
    const CASES: [string, Parameters<typeof harness>[0], string[]][] = [
        ['boot entry and saved agent', { savedAgent: true, bootEntry: { present: true } }, [ON_LINE]],
        ['a saved agent with no boot entry', { savedAgent: true }, OFF_LINES],
        ['a boot entry with no saved agent', { bootEntry: { present: true } }, OFF_LINES],
        ['not enrolled', { stored: null }, ['This machine is not enrolled. Run: pinggy device login']],
        ['not enrolled, with a boot entry left', { stored: null, bootEntry: { present: true } }, [
            'This machine is not enrolled. Run: pinggy device login',
            'pinggy still starts each time this computer starts. To stop that, run: pinggy autostart off',
        ]],
    ];

    test.each(CASES)('%s', (_label, options, lines) => {
        const cli = harness(options);

        expect(runAutostartStatus(cli.dependencies)).toBe(EXIT_OK);

        expect(cli.printed).toEqual(lines);
        expect(cli.calls).toEqual([]);
    });
});

describe('bootEntryProgram reads what this version writes', () => {
    test('a systemd unit', () => {
        expect(bootEntryProgram('linux', generateSystemdUnit(INSTALLED_PROGRAM))).toBe(INSTALLED_PROGRAM);
    });

    test('a launchd plist', () => {
        const program = '/Users/alice/.pinggy/bin/pinggy';
        expect(bootEntryProgram('darwin', generateLaunchdPlist(program))).toBe(program);
    });

    test('a Task Scheduler task, with its XML escapes undone', () => {
        const program = 'C:\\Users\\A&B\\AppData\\Local\\Pinggy\\bin\\pinggy.exe';
        expect(bootEntryProgram('win32', generateTaskXml(program, 'DOMAIN\\alice'))).toBe(program);
    });

    test('text it does not recognise reads as no program', () => {
        expect(bootEntryProgram('linux', '[Service]\nExecStart=/usr/bin/other\n')).toBeNull();
        expect(bootEntryProgram('freebsd', generateSystemdUnit(INSTALLED_PROGRAM))).toBeNull();
    });

    test('Windows compares paths without case, the others with it', () => {
        expect(sameProgram('win32', 'C:\\Pinggy\\pinggy.exe', 'c:\\pinggy\\PINGGY.EXE')).toBe(true);
        expect(sameProgram('linux', '/home/a/pinggy', '/home/A/pinggy')).toBe(false);
    });
});

describe('the command line', () => {
    let printed: string[];
    let logSpy: ReturnType<typeof jest.spyOn>;
    let errorSpy: ReturnType<typeof jest.spyOn>;
    let exitSpy: ReturnType<typeof jest.spyOn>;

    beforeEach(() => {
        printed = [];
        const capture = (...args: unknown[]) => { printed.push(plain(args.map(String).join(' '))); };
        logSpy = jest.spyOn(console, 'log').mockImplementation(capture);
        errorSpy = jest.spyOn(console, 'error').mockImplementation(capture);
        exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`exit ${code}`);
        }) as never);
    });

    afterEach(() => {
        logSpy.mockRestore();
        errorSpy.mockRestore();
        exitSpy.mockRestore();
    });

    test.each([
        ['service-install', '"pinggy daemon service-install" is now "pinggy autostart on".'],
        ['service-uninstall', '"pinggy daemon service-uninstall" is now "pinggy autostart off".'],
    ])('pinggy daemon %s prints the new command', (verb, message) => {
        expect(renamedDaemonVerbMessage(verb)).toBe(message);
    });

    test.each(['start', 'constructor', 'bogus'])('%s is not a renamed verb', (verb) => {
        expect(renamedDaemonVerbMessage(verb)).toBeNull();
    });

    test('pinggy daemon service-install exits 1', async () => {
        await expect(handleDaemon(['service-install'])).rejects.toThrow('exit 1');

        expect(printed.join('\n')).toContain('is now "pinggy autostart on"');
    });

    test.each(['-h', '--help', 'help'])('pinggy daemon %s prints the help with no error', async (flag) => {
        await handleDaemon([flag]);

        expect(printed.join('\n')).toContain('Usage: pinggy daemon <command>');
        expect(printed.join('\n')).not.toContain('Unknown daemon command');
        expect(printed.join('\n')).not.toContain('service-install');
    });

    test('autostart is a subcommand, and no new tunnel config can take its name', () => {
        expect(isSubcommand(['autostart', 'on'])).toBe(true);
        expect(validateNameStrict('autostart')).not.toBeNull();
        expect(validateNameStrict('AutoStart')).not.toBeNull();
    });

    test.each(['-h', '--help', 'help'])('pinggy autostart %s prints the autostart help', async (flag) => {
        const cli = harness();

        await handleAutostart([flag], cli.dependencies.background, undefined, cli.dependencies.bootEntry);

        expect(printed.join('\n')).toContain('Usage: pinggy autostart [on | off | status]');
        expect(cli.calls).toEqual([]);
    });

    test('pinggy autostart with no word prints the status', async () => {
        const cli = harness({ savedAgent: true, bootEntry: { present: true } });

        await handleAutostart([], cli.dependencies.background, undefined, cli.dependencies.bootEntry);

        expect(printed).toContain(ON_LINE);
    });

    test('an unknown autostart word exits 1 and names the valid ones', async () => {
        const cli = harness();

        await expect(handleAutostart(['maybe'], cli.dependencies.background, undefined,
            cli.dependencies.bootEntry)).rejects.toThrow('exit 1');

        expect(printed.join('\n')).toContain('Unknown autostart command "maybe". Valid commands: on, off, status.');
    });

    // `on` can start a daemon, and every shell the agent opens copies the environment.
    test('pinggy autostart removes DEVICE_AGENT_TOKEN from the environment', async () => {
        const cli = harness();
        process.env[DEVICE_AGENT_TOKEN_VARIABLE] = 'pga_from_the_install_command';

        await handleAutostart(['status'], cli.dependencies.background, undefined, cli.dependencies.bootEntry);

        expect(process.env[DEVICE_AGENT_TOKEN_VARIABLE]).toBeUndefined();
    });

    test('pinggy device autostart is not a device command', async () => {
        const cli = harness();

        await expect(handleDevice(['autostart', 'on'], cli.dependencies.background, undefined,
            cli.dependencies.bootEntry)).rejects.toThrow('exit 1');

        expect(printed.join('\n')).toContain('Unknown command "autostart"');
        expect(cli.calls).toEqual([]);
    });

    test('pinggy device -h lists the autostart commands', async () => {
        await handleDevice(['-h']);

        expect(printed.join('\n')).toContain('Start on boot:');
        expect(printed.join('\n')).toContain('pinggy autostart on');
    });
});
