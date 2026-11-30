import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';

import {
    BackgroundAgentDependencies, DeviceAgentDaemonClient, differsFromStored, foregroundRefusal, olderDaemonMessage,
    startAgentInBackground, stopAgentBeforeRemove, stopAgentInBackground,
} from '../devices/backgroundAgent.js';
import { DEVICE_AGENT_TOKEN_VARIABLE, handleDevice } from '../cli/subcommand/handlers/deviceCommand.js';
import { DeviceAgentEnd } from '../devices/deviceAgent.js';
import { DeviceIdentity } from '../devices/deviceIdentity.js';
import { FILE_ACCESS_QUESTION, FileAccessDependencies } from '../devices/fileAccess.js';
import { ForegroundAgentRecord } from '../devices/foregroundAgent.js';
import { DaemonInfo } from '../daemon/lifecycle/daemonChild.js';
import { IPCHttpError } from '../daemon/ipc/ipcClient.js';
import {
    DaemonHost, DeviceAgentState, DeviceAgentStatus, IPC_VERSION,
} from '../daemon/ipc/ipcRoutes.js';
import { ErrorCode } from '../types.js';
import { EXIT_FAILED, EXIT_OK } from '../devices/login/deviceLogin.js';
import { plain } from './helpers/fakeDashboard.js';
import { FakeBootEntryOptions, fakeBootEntry } from './helpers/fakeBootEntry.js';

/**
 * The CLI's half of `pinggy device connect`, which runs the agent in the daemon unless `--foreground`: a new
 * token is checked before the daemon sees it, the daemon starts the agent from device.json, and the CLI exits
 * once the device connects. No daemon, no dashboard and no terminal: every dependency is a fake.
 */

const STORED_TOKEN = 'pga_stored_token';
const NEW_TOKEN = 'pga_new_token';
/** `start` is the same verb as `connect`, so every case runs for both. */
const CONNECT_VERBS = ['connect', 'start'];
const DEVICE_ID = '0a7d3f6c-2b41-4e8a-9c5d-1e2f3a4b5c6d';
const LOG_PATH = '/home/user/.local/state/pinggy-cli/logs/daemon.log';
/** An answer that is Ctrl+C at the question instead of a line. */
const CTRL_C = '<Ctrl+C>';

const STORED: DeviceIdentity = {
    device_agent_id: DEVICE_ID, token: STORED_TOKEN, server: 'dashboard.pinggy.io', enrolled_at: null,
};

function daemon(host: DaemonHost = DaemonHost.CLI): DaemonInfo {
    return { pid: 4242, port: 5555, startedAt: '2026-10-15T10:00:00.000Z', host, ipcVersion: IPC_VERSION };
}

function status(state: DeviceAgentState, extra: Partial<DeviceAgentStatus> = {}): DeviceAgentStatus {
    return {
        state, deviceAgentId: DEVICE_ID, server: 'dashboard.pinggy.io', email: null, deviceUrl: null,
        startedAt: null, connectedAt: null, startedBy: 'cli', lastError: null, ...extra,
    };
}

const CONNECTED = status(DeviceAgentState.Connected, {
    email: 'owner@example.com',
    deviceUrl: `https://dashboard.pinggy.io/pinggy-devices/${DEVICE_ID}`,
    connectedAt: '2026-10-15T10:00:01.000Z',
});

interface FakeDaemonAgent {
    statuses: DeviceAgentStatus[];
    startAnswer?: DeviceAgentStatus | { code: string; message: string };
    failure?: Error;
}

/** Calls in the order they happened, and every line printed. */
function harness(options: {
    stored?: DeviceIdentity | null;
    running?: DaemonInfo | null;
    started?: DaemonInfo | Error;
    verified?: DeviceAgentEnd;
    agent?: FakeDaemonAgent;
    foreground?: ForegroundAgentRecord | null;
    /** Whether a person can type at the file access question. Default: no terminal. */
    interactive?: boolean;
    /** The answer to the file access question, or CTRL_C. Default: Enter. */
    fileAnswer?: string;
    /** Whether daemon-config.json saves the background agent. Default: no. */
    savedAgent?: boolean;
    bootEntry?: FakeBootEntryOptions;
} = {}) {
    const calls: string[] = [];
    const printed: string[] = [];
    /** The `fileManager` each verify got. */
    const verifiedFileManager: Array<boolean | undefined> = [];
    const agent: FakeDaemonAgent = options.agent ?? { statuses: [CONNECTED] };
    let clockMillis = 0;

    const nextStatus = () => (agent.statuses.length > 1 ? agent.statuses.shift()! : agent.statuses[0]);
    const client: DeviceAgentDaemonClient = {
        getDeviceAgentStatus: async () => {
            calls.push('status');
            if (agent.failure) throw agent.failure;
            return nextStatus();
        },
        startDeviceAgent: async () => {
            calls.push('start');
            if (agent.failure) throw agent.failure;
            return (agent.startAnswer ?? status(DeviceAgentState.Connecting)) as DeviceAgentStatus;
        },
        stopDeviceAgent: async () => {
            calls.push('stop');
            if (agent.failure) throw agent.failure;
            return status(DeviceAgentState.Stopped);
        },
    };

    const dependencies: BackgroundAgentDependencies = {
        readIdentity: () => (options.stored === undefined ? STORED : options.stored),
        readForegroundAgent: () => options.foreground ?? null,
        findDaemon: () => options.running ?? null,
        hasSavedAgent: () => options.savedAgent ?? false,
        forgetSavedAgent: () => { calls.push('forget saved agent'); },
        ensureDaemon: async () => {
            calls.push('ensureDaemon');
            if (options.started instanceof Error) throw options.started;
            return options.started ?? daemon();
        },
        client: () => client,
        verify: async (token, manage, fileManager) => {
            calls.push(`verify ${token} ${manage}`);
            verifiedFileManager.push(fileManager);
            return options.verified ?? { error: null, welcomed: true };
        },
        sleep: async (millis) => { clockMillis += millis; },
        now: () => clockMillis,
        print: (message) => { printed.push(plain(message)); },
        printSuccess: (message) => { printed.push(plain(message)); },
        printWarning: (message) => { printed.push(`warning: ${plain(message)}`); },
        printError: (message) => { printed.push(`error: ${plain(message)}`); },
        daemonLogPath: () => LOG_PATH,
    };
    const ask = async (question: string): Promise<string> => {
        calls.push(question === FILE_ACCESS_QUESTION ? 'ask file access' : `ask ${question}`);
        if (options.fileAnswer === CTRL_C) {
            throw Object.assign(new Error('Aborted with Ctrl+C'), { name: 'AbortError' });
        }
        return options.fileAnswer ?? '';
    };
    const fileAccess: FileAccessDependencies = {
        prompter: { ask, askHidden: ask },
        isInteractive: () => options.interactive ?? false,
        writeIdentity: (identity) => { calls.push(`write file_manager=${identity.file_manager}`); },
        print: (message) => { printed.push(plain(message)); },
    };
    const bootEntry = fakeBootEntry(options.bootEntry, calls);
    return { dependencies, fileAccess, bootEntry, calls, printed, verifiedFileManager };
}

describe('differsFromStored', () => {
    test('the stored token on the stored server does not differ', () => {
        expect(differsFromStored({ token: STORED_TOKEN, manage: 'dashboard.pinggy.io' }, STORED)).toBe(false);
    });

    test('no --manage means dashboard.pinggy.io', () => {
        expect(differsFromStored({ token: STORED_TOKEN, manage: undefined }, STORED)).toBe(false);
    });

    test.each([
        ['another token', { token: NEW_TOKEN, manage: undefined }],
        ['another server', { token: STORED_TOKEN, manage: 'ws://dashboard.localhost.pinggy.io' }],
    ])('%s differs', (_label, target) => {
        expect(differsFromStored(target, STORED)).toBe(true);
    });

    test('anything differs from no device.json', () => {
        expect(differsFromStored({ token: NEW_TOKEN, manage: undefined }, null)).toBe(true);
    });
});

describe('connect -b', () => {
    test('a new token is verified before the daemon is asked', async () => {
        const cli = harness();

        expect(await startAgentInBackground({ token: NEW_TOKEN, manage: undefined }, cli.dependencies)).toBe(EXIT_OK);

        expect(cli.calls.slice(0, 3)).toEqual([`verify ${NEW_TOKEN} undefined`, 'ensureDaemon', 'start']);
    });

    // A token the dashboard refuses never reaches device.json, and the daemon never hears of it.
    test('a refused token stops before the daemon, with the refusal', async () => {
        const cli = harness({
            verified: { error: { code: 'unauthorized', message: 'Unauthorized.' }, welcomed: false },
        });

        expect(await startAgentInBackground({ token: NEW_TOKEN, manage: undefined }, cli.dependencies))
            .toBe(EXIT_FAILED);

        expect(cli.calls).toEqual([`verify ${NEW_TOKEN} undefined`]);
        expect(cli.printed).toEqual(['error: Unauthorized.']);
    });

    test('the stored token is not verified again', async () => {
        const cli = harness();

        await startAgentInBackground({ token: STORED_TOKEN, manage: undefined }, cli.dependencies);

        expect(cli.calls[0]).toBe('ensureDaemon');
    });

    test('once the daemon starts the agent, prints the commands that manage it, then the device', async () => {
        const cli = harness({ agent: { statuses: [status(DeviceAgentState.Connecting), CONNECTED] } });

        expect(await startAgentInBackground({ token: STORED_TOKEN, manage: undefined }, cli.dependencies))
            .toBe(EXIT_OK);

        expect(cli.printed).toEqual([
            '',
            'Manage this device:',
            '  pinggy device status   Show this device, and whether its agent runs',
            '  pinggy device stop     Stop the agent until the daemon starts again. The device shows offline',
            '  pinggy device start    Start the agent again after a stop',
            '  pinggy device connect  Same as start',
            '  pinggy device remove   Stop the agent and forget this machine\'s credential',
            '',
            'Starting the device agent in the background...',
            `Running in the background as device ${DEVICE_ID}`,
            'Signed in as owner@example.com',
            'Open the device in a browser:',
            '',
            `  https://dashboard.pinggy.io/pinggy-devices/${DEVICE_ID}`,
            '',
            `Logs: ${LOG_PATH}`,
        ]);
    });

    test('after a login that printed the email and the link, does not print them again', async () => {
        const cli = harness();

        await startAgentInBackground({ token: STORED_TOKEN, manage: undefined }, cli.dependencies,
            { signInShown: true });

        const printed = cli.printed.join('\n');
        expect(printed).toContain(`Running in the background as device ${DEVICE_ID}`);
        expect(printed).not.toContain('owner@example.com');
        expect(printed).not.toContain('pinggy-devices/');
    });

    test('inside the Pinggy app, says the agent stops when the app quits', async () => {
        const cli = harness({ started: daemon(DaemonHost.APP) });

        await startAgentInBackground({ token: STORED_TOKEN, manage: undefined }, cli.dependencies);

        expect(cli.printed).toContain('It runs inside the Pinggy app, and stops when the app quits.');
    });

    test('an agent that stops before it connects fails with why', async () => {
        const cli = harness({
            agent: {
                statuses: [status(DeviceAgentState.Stopped, {
                    lastError: { code: 'revoked', message: 'Credential revoked.' },
                })],
            },
        });

        expect(await startAgentInBackground({ token: STORED_TOKEN, manage: undefined }, cli.dependencies))
            .toBe(EXIT_FAILED);
        expect(cli.printed.at(-1)).toBe('error: Credential revoked.');
    });

    test('an agent still connecting after 15 s is left to the daemon', async () => {
        const cli = harness({ agent: { statuses: [status(DeviceAgentState.Connecting)] } });

        expect(await startAgentInBackground({ token: STORED_TOKEN, manage: undefined }, cli.dependencies))
            .toBe(EXIT_OK);
        expect(cli.printed.at(-1))
            .toBe('warning: Still connecting in the background. Check with: pinggy device status');
    });

    // A refusal before the daemon's agent starts prints only the refusal: no line says it is starting.
    test('device_not_enrolled from the daemon fails with its message alone', async () => {
        const cli = harness({
            agent: {
                statuses: [CONNECTED],
                startAnswer: { code: ErrorCode.DeviceNotEnrolled, message: 'Not enrolled.' },
            },
        });

        expect(await startAgentInBackground({ token: STORED_TOKEN, manage: undefined }, cli.dependencies))
            .toBe(EXIT_FAILED);
        expect(cli.printed).toEqual(['error: Not enrolled.']);
    });

    test('a daemon on another IPC version fails with what to do, and nothing about starting', async () => {
        const cli = harness({ started: new Error('A daemon from a different Pinggy CLI version is running.') });

        expect(await startAgentInBackground({ token: STORED_TOKEN, manage: undefined }, cli.dependencies))
            .toBe(EXIT_FAILED);
        expect(cli.printed).toEqual(['error: A daemon from a different Pinggy CLI version is running.']);
    });

    // A daemon from before the device routes existed answers them with 404.
    test.each([
        [DaemonHost.CLI, 'pinggy daemon stop'],
        [DaemonHost.APP, 'Update the Pinggy app'],
    ])('a daemon hosted by %s that predates the routes says what to do', async (host, advice) => {
        const cli = harness({
            started: daemon(host),
            agent: { statuses: [CONNECTED], failure: new IPCHttpError(404, 'Daemon returned HTTP 404') },
        });

        expect(await startAgentInBackground({ token: STORED_TOKEN, manage: undefined }, cli.dependencies))
            .toBe(EXIT_FAILED);
        expect(cli.printed).toEqual([`error: ${olderDaemonMessage(daemon(host))}`]);
        expect(cli.printed.at(-1)).toContain(advice);
    });
});

describe('a foreground agent while the daemon runs one', () => {
    test('is refused, naming the device', async () => {
        const cli = harness({ running: daemon(), agent: { statuses: [CONNECTED] } });

        expect(await foregroundRefusal(cli.dependencies)).toBe(`This machine already runs as device ${DEVICE_ID} `
            + 'in the background. Stop it first: pinggy device stop');
    });

    test.each([
        ['no daemon', { running: null }],
        ['a stopped agent', { running: daemon(), agent: { statuses: [status(DeviceAgentState.Stopped)] } }],
        ['a daemon from before the routes', {
            running: daemon(), agent: { statuses: [CONNECTED], failure: new IPCHttpError(404, 'HTTP 404') },
        }],
        ['a daemon on another IPC version', { running: { ...daemon(), ipcVersion: IPC_VERSION + 1 } }],
    ])('runs with %s', async (_label, options) => {
        const cli = harness(options);

        expect(await foregroundRefusal(cli.dependencies)).toBeNull();
    });
});

describe('device stop and remove', () => {
    test('stop with no agent running says so and succeeds', async () => {
        const cli = harness();

        expect(await stopAgentInBackground(cli.dependencies)).toBe(EXIT_OK);
        expect(cli.printed).toEqual(['No device agent is running in the background.']);
    });

    test('stop asks the daemon to stop its agent', async () => {
        const cli = harness({ running: daemon(), agent: { statuses: [CONNECTED] } });

        expect(await stopAgentInBackground(cli.dependencies)).toBe(EXIT_OK);
        expect(cli.calls).toEqual(['status', 'stop']);
        expect(cli.printed).toEqual(['Stopped. The device shows offline in the dashboard until the daemon starts again.']);
    });

    test('remove stops a running agent first', async () => {
        const cli = harness({ running: daemon(), agent: { statuses: [CONNECTED] } });

        expect(await stopAgentBeforeRemove(cli.dependencies)).toBe(true);
        expect(cli.calls).toEqual(['status', 'stop']);
    });

    test('remove with no agent running stops nothing', async () => {
        const cli = harness({ running: daemon(), agent: { statuses: [status(DeviceAgentState.Stopped)] } });

        expect(await stopAgentBeforeRemove(cli.dependencies)).toBe(true);
        expect(cli.calls).toEqual(['status']);
    });
});

describe('handleDevice', () => {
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
        delete process.env[DEVICE_AGENT_TOKEN_VARIABLE];
    });

    // The daemon copies the CLI's environment when it spawns, and every shell copies the daemon's.
    test.each(CONNECT_VERBS)('%s -b removes DEVICE_AGENT_TOKEN before a daemon can start', async (verb) => {
        process.env[DEVICE_AGENT_TOKEN_VARIABLE] = NEW_TOKEN;
        const cli = harness({ stored: null });
        let variableWhenDaemonStarted: string | undefined = 'not called';
        const ensureDaemon = cli.dependencies.ensureDaemon;
        cli.dependencies.ensureDaemon = () => {
            variableWhenDaemonStarted = process.env[DEVICE_AGENT_TOKEN_VARIABLE];
            return ensureDaemon();
        };

        await handleDevice([verb, '-b'], cli.dependencies, cli.fileAccess);

        expect(cli.calls[0]).toBe(`verify ${NEW_TOKEN} undefined`);
        expect(variableWhenDaemonStarted).toBeUndefined();
    });

    test.each(CONNECT_VERBS)('%s with no flag runs the agent in the daemon', async (verb) => {
        const cli = harness();

        await handleDevice([verb], cli.dependencies, cli.fileAccess);

        expect(cli.calls).toEqual(['ensureDaemon', 'start', 'status']);
    });

    test.each(CONNECT_VERBS)('%s --foreground is refused while the daemon runs an agent', async (verb) => {
        const cli = harness({ running: daemon(), agent: { statuses: [CONNECTED] } });

        await expect(handleDevice([verb, '--foreground'], cli.dependencies, cli.fileAccess)).rejects.toThrow('exit 1');
        expect(printed.join('\n')).toContain('Stop it first: pinggy device stop');
    });

    test.each(CONNECT_VERBS)('%s is refused while another terminal runs a --foreground agent', async (verb) => {
        const cli = harness({ foreground: { pid: 31337, started_at: '2026-11-06T10:00:00.000Z' } });

        await expect(handleDevice([verb], cli.dependencies, cli.fileAccess)).rejects.toThrow('exit 1');
        expect(printed.join('\n')).toContain('another terminal (PID 31337)');
        expect(cli.calls).toEqual([]);
    });

    test('status names the --foreground agent in another terminal', async () => {
        const cli = harness({ foreground: { pid: 31337, started_at: '2026-11-06T10:00:00.000Z' } });

        await handleDevice(['status'], cli.dependencies, cli.fileAccess, cli.bootEntry);

        expect(printed).toContain('  Foreground running in another terminal, PID 31337');
    });

    test.each(CONNECT_VERBS)('%s -b with --foreground is refused before anything runs', async (verb) => {
        const cli = harness();

        await expect(handleDevice([verb, '-b', '--foreground'], cli.dependencies, cli.fileAccess))
            .rejects.toThrow('exit 1');
        expect(printed.join('\n')).toContain('-b and --foreground contradict each other');
        expect(cli.calls).toEqual([]);
    });

    test('stop reaches the daemon', async () => {
        const cli = harness({ running: daemon(), agent: { statuses: [CONNECTED] } });

        await handleDevice(['stop'], cli.dependencies, cli.fileAccess);

        expect(cli.calls).toContain('stop');
    });

    test('status adds the background agent', async () => {
        const cli = harness({ running: daemon(), agent: { statuses: [CONNECTED] } });

        await handleDevice(['status'], cli.dependencies, cli.fileAccess, cli.bootEntry);

        expect(printed).toContain(`  Device id  ${DEVICE_ID}`);
        expect(cli.printed).toEqual(['  Background connected since 2026-10-15T10:00:01.000Z, in the daemon, PID 4242']);
    });

    const STOPPED_LINE = 'stopped. To start it, run: pinggy device start or pinggy device connect';
    const STATE_CASES: [string, Parameters<typeof harness>[0], string][] = [
        ['connected in the daemon', { running: daemon(), agent: { statuses: [CONNECTED] } }, 'running, connected'],
        ['connecting in the daemon', { running: daemon(), agent: { statuses: [status(DeviceAgentState.Connecting)] } },
            'running, connecting'],
        ['reconnecting in the daemon',
            { running: daemon(), agent: { statuses: [status(DeviceAgentState.Reconnecting)] } },
            'running, reconnecting'],
        ['stopped in the daemon', { running: daemon(), agent: { statuses: [status(DeviceAgentState.Stopped)] } },
            STOPPED_LINE],
        ['no daemon', {}, STOPPED_LINE],
        ['--foreground in another terminal', { foreground: { pid: 31337, started_at: '2026-11-06T10:00:00.000Z' } },
            'running, with --foreground in another terminal'],
        ['--foreground beside a stopped daemon agent', {
            running: daemon(),
            agent: { statuses: [status(DeviceAgentState.Stopped)] },
            foreground: { pid: 31337, started_at: '2026-11-06T10:00:00.000Z' },
        }, 'running, with --foreground in another terminal'],
        ['a daemon that does not answer',
            { running: daemon(), agent: { statuses: [CONNECTED], failure: new Error('connect ECONNREFUSED') } },
            'unknown, could not read the daemon'],
        ['a daemon on another IPC version', { running: { ...daemon(), ipcVersion: IPC_VERSION + 1 } },
            'unknown, could not read the daemon'],
    ];

    test.each(STATE_CASES)('status prints the state first: %s', async (_label, options, state) => {
        const cli = harness(options);

        await handleDevice(['status'], cli.dependencies, cli.fileAccess, cli.bootEntry);

        expect(printed[0]).toBe(`  State      ${state}`);
    });

    test('status asks the daemon once', async () => {
        const cli = harness({ running: daemon(), agent: { statuses: [CONNECTED] } });

        await handleDevice(['status'], cli.dependencies, cli.fileAccess, cli.bootEntry);

        expect(cli.calls).toEqual(['status']);
    });

    // "on" only when a restart brings the device back: the boot entry starts the daemon, the saved agent starts the
    // agent in it.
    const AUTOSTART_OFF_ROW = '  Autostart  off. To turn it on, run: pinggy autostart on';
    const AUTOSTART_CASES: [string, Parameters<typeof harness>[0], string][] = [
        ['boot entry and saved agent', { savedAgent: true, bootEntry: { present: true } },
            '  Autostart  on, comes online each time this computer starts'],
        ['boot entry and saved agent, starting at sign-in', {
            savedAgent: true, bootEntry: { present: true, platform: 'darwin', startsBeforeSignIn: false },
        }, '  Autostart  on, comes online each time you sign in to this computer'],
        ['a saved agent with no boot entry', { savedAgent: true }, AUTOSTART_OFF_ROW],
        ['a boot entry with no saved agent', { bootEntry: { present: true } }, AUTOSTART_OFF_ROW],
        ['neither', {}, AUTOSTART_OFF_ROW],
    ];

    test.each(AUTOSTART_CASES)('status prints the Autostart row: %s', async (_label, options, row) => {
        const cli = harness(options);

        await handleDevice(['status'], cli.dependencies, cli.fileAccess, cli.bootEntry);

        expect(printed).toContain(row);
    });
});

/**
 * The file access question on `connect` and `start`: asked once per device token, in a terminal, before the daemon
 * starts the agent. Its answer goes to device.json at once for the stored token, and with the check of a new one.
 */
describe('the file access question', () => {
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

    test.each(CONNECT_VERBS)('%s in a terminal asks, then saves the answer for the stored token before the daemon '
        + 'starts', async (verb) => {
        const cli = harness({ interactive: true, fileAnswer: 'n' });

        await handleDevice([verb], cli.dependencies, cli.fileAccess);

        expect(cli.calls).toEqual(['ask file access', 'write file_manager=false', 'ensureDaemon', 'start', 'status']);
        expect(cli.printed).toContain('File access is off. To allow it, run: pinggy device connect --files on');
    });

    test.each(CONNECT_VERBS)('%s with a new token hands the answer to its check, which writes it with the token',
        async (verb) => {
            const cli = harness({ interactive: true });

            await handleDevice([verb, '--token', NEW_TOKEN], cli.dependencies, cli.fileAccess);

            expect(cli.calls.slice(0, 2)).toEqual(['ask file access', `verify ${NEW_TOKEN} dashboard.pinggy.io`]);
            expect(cli.verifiedFileManager).toEqual([true]);
        });

    test.each(CONNECT_VERBS)('%s with a saved answer asks nothing', async (verb) => {
        const cli = harness({ interactive: true, stored: { ...STORED, file_manager: false } });

        await handleDevice([verb], cli.dependencies, cli.fileAccess);

        expect(cli.calls).toEqual(['ensureDaemon', 'start', 'status']);
    });

    test.each(CONNECT_VERBS)('%s with no terminal asks nothing and saves nothing', async (verb) => {
        const cli = harness({ stored: null });

        await handleDevice([verb, '--token', NEW_TOKEN], cli.dependencies, cli.fileAccess);

        expect(cli.calls).not.toContain('ask file access');
        expect(cli.verifiedFileManager).toEqual([undefined]);
    });

    test.each(CONNECT_VERBS)('%s --files saves the answer without the question, saved answer or not', async (verb) => {
        const cli = harness({ interactive: true, stored: { ...STORED, file_manager: false } });

        await handleDevice([verb, '--files', 'on'], cli.dependencies, cli.fileAccess);

        expect(cli.calls).toEqual(['write file_manager=true', 'ensureDaemon', 'start', 'status']);
    });

    test('--files with another value exits 1 before anything runs', async () => {
        const cli = harness({ interactive: true });

        await expect(handleDevice(['connect', '--files', 'yes'], cli.dependencies, cli.fileAccess))
            .rejects.toThrow('exit 1');

        expect(printed.join('\n')).toContain('--files takes on or off.');
        expect(cli.calls).toEqual([]);
    });

    test('Ctrl+C at the question changes nothing and starts nothing', async () => {
        const cli = harness({ interactive: true, fileAnswer: CTRL_C });

        await expect(handleDevice(['connect'], cli.dependencies, cli.fileAccess)).rejects.toThrow('exit 1');

        expect(cli.calls).toEqual(['ask file access']);
        expect(cli.printed).toContain('Cancelled. Nothing changed.');
    });

    test.each([
        [undefined, 'on, not asked yet'],
        [true, 'on'],
        [false, 'off'],
    ])('status prints the saved answer %s as Files %s', async (fileManager, line) => {
        const cli = harness({ stored: { ...STORED, file_manager: fileManager } });

        await handleDevice(['status'], cli.dependencies, cli.fileAccess, cli.bootEntry);

        expect(printed).toContain(`  Files      ${line}`);
    });
});
