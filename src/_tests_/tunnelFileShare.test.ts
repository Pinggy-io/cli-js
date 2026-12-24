import { describe, test, expect, jest, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';
import { TunnelInstance } from '@pinggy/pinggy';
import { ManagedTunnel, ShareServerHandle, TunnelManager } from '../tunnel_manager/TunnelManager.js';
import { TunnelStateType } from '../types.js';
import {
    fileShareOf, forwardsToFreePort, withForwardingPort, withoutFileShare,
} from '../utils/fileShareConfig.js';
import { redirectConfigHome } from './helpers/fakeDashboard.js';

const CONFIG_ID = 'share-config-1';
const TUNNEL_ID = 'share-tunnel-1';
const FOLDER = '/home/alice/share';
const PUBLIC_URL = 'https://rnxyz-203-0-113-9.free.pinggy.net';
const PASSWORD = [{ username: 'alice', password: 'm4t-silver-lake' }];

function shareConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        version: '1.0', name: 'share', configId: CONFIG_ID, tunnelid: TUNNEL_ID, force: false, webDebugger: '',
        forwarding: [{ type: 'http', address: 'localhost:0', listenAddress: '' }],
        basicAuth: PASSWORD,
        optional: { serve: FOLDER, serveUpload: true, serveShare: true, sniServerName: 'kept' },
        ...overrides,
    };
}

/** The SDK instances made, each with the config it was given. */
function fakeSdk() {
    const created: Record<string, unknown>[] = [];
    jest.spyOn(TunnelInstance, 'create').mockImplementation((async (config: Record<string, unknown>) => {
        created.push(config);
        return {
            start: jest.fn(async () => [PUBLIC_URL]),
            stop: jest.fn(async () => undefined),
            getStatus: jest.fn(async () => TunnelStateType.Live),
            getConfig: jest.fn(async () => config),
            urls: jest.fn(async () => [PUBLIC_URL]),
            setTunnelEstablishedCallback: jest.fn(),
            setUsageUpdateCallback: jest.fn(),
            setTunnelErrorCallback: jest.fn(),
            setTunnelDisconnectedCallback: jest.fn(),
            setPollingErrorCallback: jest.fn(),
            setWillReconnectCallback: jest.fn(),
            setReconnectingCallback: jest.fn(),
            setReconnectionCompletedCallback: jest.fn(),
            setReconnectionFailedCallback: jest.fn(),
            setWorkerErrorCallback: jest.fn(),
        } as unknown as TunnelInstance;
    }) as never);
    return created;
}

/** Replaces the worker with a handle per start, on ports 53127, 53128 and on. */
function fakeShareServers(tunnelManager: TunnelManager) {
    const started: { folder: string; upload: boolean; handle: ShareServerHandle & { stop: jest.Mock } }[] = [];
    const internals = tunnelManager as unknown as {
        startShareServer: (share: { folder: string; upload: boolean }) => Promise<ShareServerHandle>;
        startStaticFileServer: jest.Mock;
    };
    internals.startShareServer = async (share) => {
        const handle = { port: 53127 + started.length, stop: jest.fn(async () => undefined) };
        started.push({ ...share, handle });
        return handle;
    };
    internals.startStaticFileServer = jest.fn();
    return { started, startStaticFileServer: internals.startStaticFileServer };
}

function forwardingAddress(config: Record<string, unknown>): string {
    return (config.forwarding as { address: string }[])[0].address;
}

describe('a shared folder in the daemon', () => {
    let tunnelManager: TunnelManager;
    let configHome: { cleanup: () => void };

    beforeAll(() => {
        configHome = redirectConfigHome();
    });

    afterAll(() => configHome.cleanup());

    beforeEach(() => {
        // @ts-ignore - reset the singleton
        TunnelManager.instance = undefined;
        tunnelManager = TunnelManager.getInstance();
    });

    afterEach(() => jest.restoreAllMocks());

    async function startShare(overrides: Record<string, unknown> = {}): Promise<ManagedTunnel> {
        const managed = await tunnelManager.createTunnel(shareConfig(overrides) as never, 'device');
        await tunnelManager.startTunnel(managed.tunnelid);
        return managed;
    }

    test('starts the file server first, and forwards the tunnel to the port it got', async () => {
        const created = fakeSdk();
        const { started, startStaticFileServer } = fakeShareServers(tunnelManager);

        const managed = await startShare();

        expect(started.map(({ folder, upload }) => ({ folder, upload }))).toEqual([{ folder: FOLDER, upload: true }]);
        expect(forwardingAddress(created[0])).toBe('localhost:53127');
        expect(forwardingAddress(managed.tunnelConfig as never)).toBe('localhost:0');
        expect(startStaticFileServer).not.toHaveBeenCalled();
    });

    test('reports localhost:0, not the port of this run', async () => {
        fakeSdk();
        fakeShareServers(tunnelManager);
        await startShare();

        const reported = await tunnelManager.getTunnelConfig('', TUNNEL_ID);

        expect(forwardingAddress(reported as never)).toBe('localhost:0');
    });

    test('refuses a shared folder without a password, and opens no file server', async () => {
        fakeSdk();
        const { started } = fakeShareServers(tunnelManager);

        await expect(tunnelManager.createTunnel(shareConfig({ basicAuth: [] }) as never, 'device'))
            .rejects.toThrow('A shared folder needs a password.');
        expect(started).toHaveLength(0);
    });

    test('stops the file server with the tunnel', async () => {
        fakeSdk();
        const { started } = fakeShareServers(tunnelManager);
        await startShare();

        tunnelManager.stopTunnel(TUNNEL_ID);

        expect(started[0].handle.stop).toHaveBeenCalledTimes(1);
    });

    test('a restart closes the file server and opens a new one on a free port', async () => {
        const created = fakeSdk();
        const { started } = fakeShareServers(tunnelManager);
        await startShare();

        await tunnelManager.restartTunnel(TUNNEL_ID);

        expect(started[0].handle.stop).toHaveBeenCalledTimes(1);
        expect(started).toHaveLength(2);
        expect(forwardingAddress(created[1])).toBe('localhost:53128');
    });

    test('an update that keeps localhost:0 keeps the folder', async () => {
        fakeSdk();
        const { started } = fakeShareServers(tunnelManager);
        await startShare();

        const updated = await tunnelManager.updateConfig(shareConfig({ name: 'renamed' }) as never);

        expect(started).toHaveLength(2);
        expect(updated.share).toEqual({ folder: FOLDER, upload: true });
        expect(updated.serve).toBe(FOLDER);
    });

    test('an update to another address makes it an ordinary tunnel, with no file server of either kind', async () => {
        const created = fakeSdk();
        const { started, startStaticFileServer } = fakeShareServers(tunnelManager);
        await startShare();

        const updated = await tunnelManager.updateConfig(shareConfig({
            forwarding: [{ type: 'http', address: 'localhost:3000' }],
        }) as never);

        expect(started[0].handle.stop).toHaveBeenCalledTimes(1);
        expect(started).toHaveLength(1);
        expect(startStaticFileServer).not.toHaveBeenCalled();
        expect(updated.share).toBeNull();
        expect(updated.serve).toBeUndefined();
        expect(created[1].optional).toEqual({ sniServerName: 'kept' });
        expect(forwardingAddress(created[1])).toBe('localhost:3000');
        // The password stays unless the update removes it.
        expect(created[1].basicAuth).toEqual(PASSWORD);
    });

    test('an update that removes the password ends the tunnel with the reason', async () => {
        fakeSdk();
        const { started } = fakeShareServers(tunnelManager);
        const managed = await startShare();

        await expect(tunnelManager.updateConfig(shareConfig({ basicAuth: [] }) as never))
            .rejects.toThrow('A shared folder needs a password.');

        expect(managed.isStopped).toBe(true);
        expect(managed.lastError).toMatchObject({ message: 'A shared folder needs a password.', isFatal: true });
        expect(started[0].handle.stop).toHaveBeenCalledTimes(1);
        expect(started).toHaveLength(1);
    });

    test('an update of a stopped shared folder leaves no file server running', async () => {
        fakeSdk();
        const { started } = fakeShareServers(tunnelManager);
        await startShare();
        tunnelManager.stopTunnel(TUNNEL_ID);

        await tunnelManager.updateConfig(shareConfig({ name: 'renamed' }) as never);

        expect(started).toHaveLength(2);
        expect(started[1].handle.stop).toHaveBeenCalledTimes(1);
    });
});

describe('fileShareConfig', () => {
    test('reads a shared folder only with serveShare and a forwarding to localhost:0', () => {
        expect(fileShareOf(shareConfig())).toEqual({ folder: FOLDER, upload: true });
        expect(fileShareOf(shareConfig({ optional: { serve: FOLDER } }))).toBeNull();
        expect(fileShareOf(shareConfig({ forwarding: 'localhost:8000' }))).toBeNull();
        expect(fileShareOf(shareConfig({ forwarding: 'http://localhost:0' })))
            .toEqual({ folder: FOLDER, upload: true });
    });

    test.each([
        ['localhost:0', true],
        ['127.0.0.1:0', true],
        ['localhost:3000', false],
        ['example.com:0', false],
    ])('forwardsToFreePort(%s) is %s', (address, expected) => {
        expect(forwardsToFreePort([{ address }])).toBe(expected);
    });

    test('withForwardingPort changes only the 1st rule, and keeps a protocol', () => {
        expect(withForwardingPort('http://localhost:0', 53127)).toBe('http://localhost:53127');
        expect(withForwardingPort([{ type: 'http', address: 'localhost:0' }, { address: 'localhost:9' }], 53127))
            .toEqual([{ type: 'http', address: 'localhost:53127' }, { address: 'localhost:9' }]);
    });

    test('withoutFileShare drops the 3 folder keys and keeps the rest', () => {
        expect(withoutFileShare(shareConfig()).optional).toEqual({ sniServerName: 'kept' });
    });
});
