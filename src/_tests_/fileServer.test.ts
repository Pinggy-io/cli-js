import { describe, test, expect, beforeAll, afterAll, afterEach } from '@jest/globals';
import fs from 'fs';
import http from 'http';
import net, { AddressInfo } from 'net';
import os from 'os';
import path from 'path';

import { FileServerResult, listenHosts, parseForwardingAddress, startFileServer } from '../utils/FileServer.js';

/** The `--serve` file server, over real sockets. `http.request` sends the path as written: `fetch` rewrites `../`. */

const OUTSIDE = 'outside the served folder';
const isWindows = process.platform === 'win32';
/** Windows refuses these file names, and symlinks need a privilege there. */
const posixTest = isWindows ? test.skip : test;
const windowsTest = isWindows ? test : test.skip;
const hasIPv6Loopback = Object.values(os.networkInterfaces()).flat().some((entry) => entry?.address === '::1');
const ipv6Test = hasIPv6Loopback ? test : test.skip;
const networkAddress = Object.values(os.networkInterfaces()).flat()
    .find((entry) => entry && entry.family === 'IPv4' && !entry.internal)?.address;
const networkTest = networkAddress ? test : test.skip;

let workDir: string;
let root: string;
let running: FileServerResult[] = [];

interface Answer { status: number; body: string; location?: string }

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const probe = net.createServer().once('error', reject);
        probe.listen(0, () => {
            const { port } = probe.address() as AddressInfo;
            probe.close(() => resolve(port));
        });
    });
}

function get(port: number, requestPath: string, host = '127.0.0.1'): Promise<Answer> {
    return new Promise((resolve, reject) => {
        http.get({ host, port, path: requestPath, agent: false }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body, location: res.headers.location }));
        }).on('error', reject);
    });
}

async function serve(dir = root, forwardingHost?: string): Promise<number> {
    const port = await freePort();
    running.push(await startFileServer(dir, port, forwardingHost));
    return port;
}

function addressesOf(result: FileServerResult): string[] {
    return result.servers.map((server) => (server.address() as AddressInfo).address);
}

function occupy(port: number, host: string): Promise<net.Server> {
    return new Promise((resolve, reject) => {
        const server = net.createServer().once('error', reject);
        server.listen(port, host, () => resolve(server));
    });
}

beforeAll(() => {
    workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pinggy-file-server-')));
    root = path.join(workDir, 'public');
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(root, 'site'));
    fs.mkdirSync(path.join(workDir, 'public-old'));
    fs.writeFileSync(path.join(workDir, 'outside.txt'), OUTSIDE);
    fs.writeFileSync(path.join(workDir, 'public-old', 'old.txt'), OUTSIDE);
    fs.writeFileSync(path.join(root, 'a.txt'), 'a');
    fs.writeFileSync(path.join(root, '..dots.txt'), 'dots');
    fs.writeFileSync(path.join(root, '100%.txt'), 'percent');
    fs.writeFileSync(path.join(root, 'sub', 'nested file.txt'), 'nested');
    fs.writeFileSync(path.join(root, 'site', 'index.html'), '<h1>index</h1>');
});

afterAll(() => fs.rmSync(workDir, { recursive: true, force: true }));

afterEach(async () => {
    const servers = running.flatMap((result) => result.servers);
    running = [];
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('paths inside the served folder', () => {
    test.each([
        ['/a.txt', 200, 'a'],
        ['/sub/nested%20file.txt', 200, 'nested'],
        ['/sub%2Fnested%20file.txt', 200, 'nested'],
        ['/sub/..%2fa.txt', 200, 'a'],
        ['/..dots.txt', 200, 'dots'],
        ['/100%25.txt', 200, 'percent'],
        ['/site/', 200, '<h1>index</h1>'],
        ['/a.txt/', 404, '404 Not Found'],
        ['/missing.txt', 404, '404 Not Found'],
        ['/100%.txt', 400, '400 Bad Request'],
    ])('%s answers %i', async (requestPath, status, body) => {
        expect(await get(await serve(), requestPath)).toMatchObject({ status, body });
    });

    test('redirects a folder to its path with a slash', async () => {
        expect(await get(await serve(), '/sub')).toMatchObject({ status: 301, location: '/sub/' });
    });

    test('lists a folder that has no index.html', async () => {
        const { status, body } = await get(await serve(), '/sub/');
        expect(status).toBe(200);
        expect(body).toContain('Index of sub');
        expect(body).toContain('<a href="/sub/nested%20file.txt">nested file.txt</a>');
    });

    test('serves files when the root is /', async () => {
        const port = await serve(path.parse(workDir).root);
        const fromRoot = path.relative(path.parse(workDir).root, path.join(root, 'a.txt')).split(path.sep).join('/');
        expect(await get(port, `/${fromRoot}`)).toMatchObject({ status: 200, body: 'a' });
    });

    posixTest('follows a symlink that points outside the folder', async () => {
        const link = path.join(root, 'link.txt');
        fs.symlinkSync(path.join(workDir, 'outside.txt'), link);
        try {
            expect(await get(await serve(), '/link.txt')).toMatchObject({ status: 200, body: OUTSIDE });
        } finally {
            fs.unlinkSync(link);
        }
    });
});

describe('paths outside the served folder', () => {
    const upToRoot = '..%2f'.repeat(30);

    test.each([
        '/../outside.txt',
        '/..%2foutside.txt',
        '/..%2Foutside.txt',
        '/%2e%2e%2foutside.txt',
        '/%2e%2e/outside.txt',
        '/sub/..%2f..%2foutside.txt',
        '/sub%2f..%2f..%2foutside.txt',
        '/..%2fpublic-old/old.txt',
        '/..%2fpublic-old%2fold.txt',
        '/..%2f',
        '/..%2f/',
        '/..%2fpublic-old/',
        `/${upToRoot}`,
        `/${upToRoot}/`,
        `/${upToRoot}etc/passwd`,
        'http://localhost/..%2foutside.txt',
        '/%252e%252e%252foutside.txt',
    ])('%s answers 404', async (requestPath) => {
        expect(await get(await serve(), requestPath)).toMatchObject({ status: 404, body: '404 Not Found' });
    });

    windowsTest.each([
        '/..%5coutside.txt',
        '/sub%5c..%5c..%5coutside.txt',
        '/C:%5cWindows%5cwin.ini',
        '/%5c%5clocalhost%5cC$%5cWindows%5cwin.ini',
    ])('%s answers 404 on Windows', async (requestPath) => {
        expect(await get(await serve(), requestPath)).toMatchObject({ status: 404 });
    });
});

describe('folder listing', () => {
    posixTest('escapes HTML in file and folder names', async () => {
        const dir = path.join(root, '<b>&"');
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, `<img src=x onerror='alert(1)'>`), 'x');
        try {
            const port = await serve();
            const { body } = await get(port, '/%3Cb%3E&%22/');
            expect(body).toContain('Index of &lt;b&gt;&amp;&quot;');
            expect(body).toContain('&lt;img src=x onerror=&#39;alert(1)&#39;&gt;</a>');
            expect(body).not.toContain('<img');
            expect(body).not.toContain('<b>');
            const href = /<li><a href="([^"]+)"/.exec(body)?.[1].replace(/&amp;/g, '&').replace(/&#39;/g, "'");
            expect(await get(port, href ?? '')).toMatchObject({ status: 200, body: 'x' });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('listen address', () => {
    ipv6Test.each([undefined, 'localhost', '0.0.0.0', '::'])('forwarding to %s listens on loopback only', async (host) => {
        const port = await serve(root, host);
        expect(addressesOf(running[0])).toEqual(['127.0.0.1', '::1']);
        expect(await get(port, '/a.txt', '127.0.0.1')).toMatchObject({ status: 200 });
        expect(await get(port, '/a.txt', '::1')).toMatchObject({ status: 200 });
    });

    networkTest('the network address refuses a connection by default', async () => {
        const port = await serve();
        await expect(get(port, '/a.txt', networkAddress)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    });

    networkTest('forwarding to a network address listens on that address', async () => {
        const port = await serve(root, networkAddress);
        expect(addressesOf(running[0])).toEqual([networkAddress]);
        expect(await get(port, '/a.txt', networkAddress)).toMatchObject({ status: 200 });
    });

    test('an address of another machine fails', async () => {
        await expect(startFileServer(root, await freePort(), '192.0.2.1')).rejects.toMatchObject({ code: 'EADDRNOTAVAIL' });
    });

    test.each(['127.0.0.1', ...(hasIPv6Loopback ? ['::1'] : [])])('a port in use on %s fails and leaves no server', async (host) => {
        const port = await freePort();
        const other = await occupy(port, host);
        try {
            await expect(startFileServer(root, port)).rejects.toMatchObject({ code: 'EADDRINUSE' });
        } finally {
            await new Promise((resolve) => other.close(resolve));
        }
        running.push(await startFileServer(root, port));
    });

    test('listenHosts keeps a specific host', () => {
        expect(listenHosts('')).toEqual(['127.0.0.1', '::1']);
        expect(listenHosts('LOCALHOST')).toEqual(['127.0.0.1', '::1']);
        expect(listenHosts('127.0.0.1')).toEqual(['127.0.0.1']);
        expect(listenHosts('::1')).toEqual(['::1']);
        expect(listenHosts('192.168.1.5')).toEqual(['192.168.1.5']);
    });
});

describe('parseForwardingAddress', () => {
    test.each([
        ['localhost:8000', 'localhost', 8000],
        ['http://localhost:8000', 'localhost', 8000],
        ['https://localhost:8443/', 'localhost', 8443],
        ['192.168.1.5:8000', '192.168.1.5', 8000],
        ['[::1]:8000', '::1', 8000],
        ['http://[::1]:8000', '::1', 8000],
        ['::1:8000', '::1', 8000],
        [':8000', '', 8000],
    ])('%s', (address, host, port) => {
        expect(parseForwardingAddress(address)).toEqual({ host, port });
    });

    test.each(['', 'localhost', 'localhost:'])('%s has no port', (address) => {
        expect(parseForwardingAddress(address)).toEqual({});
    });
});

test('a folder that does not exist gets an error page', async () => {
    const port = await serve(path.join(workDir, 'gone'));
    expect(running[0]).toMatchObject({ hasInvalidPath: true, error: { code: 'INVALID_TUNNEL_SERVE_PATH' } });
    expect((await get(port, '/..%2foutside.txt')).body).toContain('File Server Error');
});
