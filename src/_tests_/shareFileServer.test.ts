import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { ShareFileServer, ShareFolderError, startShareFileServer } from '../utils/shareFileServer.js';
import { HIDDEN_UPLOAD_PREFIX, numberedName } from '../utils/shareUploads.js';

const PASSWORDLESS_LOOPBACK = '127.0.0.1';

interface Answer {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
}

function send(port: number, method: string, urlPath: string,
              options: { body?: Buffer | string; headers?: Record<string, string | number>; host?: string } = {}):
    Promise<Answer> {
    return new Promise((resolve, reject) => {
        const body = typeof options.body === 'string' ? Buffer.from(options.body) : options.body;
        const req = http.request({
            host: options.host ?? PASSWORDLESS_LOOPBACK, port, method, path: urlPath,
            headers: { ...(body ? { 'Content-Length': body.length } : {}), ...options.headers },
        }, (res) => {
            const pieces: Buffer[] = [];
            res.on('data', (piece: Buffer) => pieces.push(piece));
            res.on('end', () => resolve({
                status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(pieces),
            }));
        });
        req.on('error', reject);
        req.end(body);
    });
}

function json(answer: Answer): any {
    return JSON.parse(answer.body.toString('utf8'));
}

function wait(millis: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, millis));
}

describe('the shared folder file server', () => {
    let base: string;
    let folder: string;
    let outside: string;
    let server: ShareFileServer | null;

    beforeEach(() => {
        base = fs.mkdtempSync(path.join(os.tmpdir(), 'share-'));
        folder = path.join(base, 'share');
        outside = path.join(base, 'secret');
        fs.mkdirSync(path.join(folder, 'logs', 'old'), { recursive: true });
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(folder, 'logs', 'app.log'), 'line 1\nline 2\n');
        fs.writeFileSync(path.join(folder, 'report.pdf'), Buffer.alloc(2048, 7));
        fs.writeFileSync(path.join(folder, 'a b#c.txt'), 'spaced');
        fs.writeFileSync(path.join(outside, 'key.txt'), 'do not share');
        fs.symlinkSync(outside, path.join(folder, 'out'));
        fs.symlinkSync(path.join(folder, 'logs'), path.join(folder, 'in'));
        fs.mkdirSync(path.join(folder, `${HIDDEN_UPLOAD_PREFIX}0123456789abcdef`));
        server = null;
    });

    afterEach(async () => {
        await server?.close();
        fs.rmSync(base, { recursive: true, force: true });
    });

    async function start(upload = false, extra: Partial<Parameters<typeof startShareFileServer>[0]> = {}) {
        server = await startShareFileServer({ folder, upload, ...extra });
        return server.port;
    }

    describe('start', () => {
        test('refuses a folder that is missing with path_not_found', async () => {
            const refusal = startShareFileServer({ folder: path.join(base, 'nope'), upload: false });
            await expect(refusal).rejects.toBeInstanceOf(ShareFolderError);
            await expect(refusal).rejects.toMatchObject({ code: 'path_not_found' });
        });

        test('refuses a file with not_a_directory', async () => {
            await expect(startShareFileServer({ folder: path.join(folder, 'report.pdf'), upload: false }))
                .rejects.toMatchObject({ code: 'not_a_directory' });
        });

        test('listens on 127.0.0.1 and ::1 at the same free port', async () => {
            const port = await start();
            expect(port).toBeGreaterThan(0);
            expect((await send(port, 'GET', '/')).status).toBe(200);
            const ipv6 = await send(port, 'GET', '/', { host: '::1' }).catch(() => null);
            // A machine without IPv6 listens on 127.0.0.1 only.
            if (ipv6) {
                expect(ipv6.status).toBe(200);
            }
        });
    });

    describe('the folder list', () => {
        test('answers JSON with ready encoded urls, a link inside as its target, and leaves out the rest', async () => {
            const port = await start();
            const answer = await send(port, 'GET', '/');

            expect(answer.status).toBe(200);
            expect(answer.headers['content-type']).toBe('application/json');
            const listed = json(answer);
            expect(listed.path).toBe('/');
            const names = listed.entries.map((entry: { name: string }) => entry.name);
            expect(names).toEqual(['a b#c.txt', 'in', 'logs', 'report.pdf']);
            const spaced = listed.entries.find((entry: { name: string }) => entry.name === 'a b#c.txt');
            expect(spaced).toMatchObject({ type: 'file', size_bytes: 6, url: '/a%20b%23c.txt' });
            expect(listed.entries.find((entry: { name: string }) => entry.name === 'in'))
                .toMatchObject({ type: 'directory', url: '/in/' });

            const spacedFile = await send(port, 'GET', spaced.url);
            expect(spacedFile.body.toString()).toBe('spaced');
        });

        test('answers a folder without its trailing slash directly, with no redirect', async () => {
            const port = await start();
            const answer = await send(port, 'GET', '/logs');

            expect(answer.status).toBe(200);
            const listed = json(answer);
            expect(listed.path).toBe('/logs/');
            expect(listed.entries.map((entry: { url: string }) => entry.url)).toEqual(['/logs/app.log', '/logs/old/']);
        });
    });

    describe('downloads', () => {
        test('streams a file with its Content-Type and Content-Length', async () => {
            const big = Buffer.alloc(20 * 1024 * 1024, 3);
            fs.writeFileSync(path.join(folder, 'big.bin'), big);
            const port = await start();

            const answer = await send(port, 'GET', '/big.bin');

            expect(answer.status).toBe(200);
            expect(answer.headers['content-length']).toBe(String(big.length));
            expect(answer.headers['content-type']).toBe('application/octet-stream');
            expect(answer.body.equals(big)).toBe(true);
        });

        test('answers HEAD with the headers and no body', async () => {
            const port = await start();
            const answer = await send(port, 'HEAD', '/report.pdf');

            expect(answer.status).toBe(200);
            expect(answer.headers['content-length']).toBe('2048');
            expect(answer.body.length).toBe(0);
        });

        test.each([
            ['a ..%2f path', '/..%2fsecret/key.txt', 404],
            ['a link pointing out', '/out/key.txt', 404],
            ['a hidden upload folder', `/${HIDDEN_UPLOAD_PREFIX}0123456789abcdef/`, 404],
            ['a malformed escape', '/%zz', 400],
            ['nothing there', '/nope.txt', 404],
        ])('refuses %s', async (_name, urlPath, status) => {
            const port = await start();
            const answer = await send(port, 'GET', urlPath);

            expect(answer.status).toBe(status);
            expect(answer.body.toString()).not.toContain('do not share');
        });

        test('follows a link that stays inside', async () => {
            const port = await start();
            expect((await send(port, 'GET', '/in/app.log')).body.toString()).toBe('line 1\nline 2\n');
        });

        test('zips a folder with its exact Content-Length, leaving out links and hidden upload folders', async () => {
            const port = await start();
            const answer = await send(port, 'GET', '/?zip');

            expect(answer.status).toBe(200);
            expect(answer.headers['content-type']).toBe('application/zip');
            expect(answer.headers['content-disposition']).toContain('filename="files.zip"');
            expect(Number(answer.headers['content-length'])).toBe(answer.body.length);
            const text = answer.body.toString('latin1');
            expect(text).toContain('logs/app.log');
            expect(text).toContain('logs/old/');
            expect(text).not.toContain('key.txt');
            expect(text).not.toContain(HIDDEN_UPLOAD_PREFIX);
            expect(text).not.toContain('in/app.log');
        });

        test('names the zip of a folder after it, and answers HEAD with the same length', async () => {
            const port = await start();
            const head = await send(port, 'HEAD', '/logs/?zip');
            const get = await send(port, 'GET', '/logs/?zip');

            expect(head.headers['content-disposition']).toContain('filename="logs.zip"');
            expect(head.headers['content-length']).toBe(String(get.body.length));
        });

        test('answers another method with 405', async () => {
            const port = await start();
            expect((await send(port, 'DELETE', '/report.pdf')).status).toBe(405);
        });
    });

    describe('uploads', () => {
        async function startBatch(port: number, target: string, body: unknown): Promise<Answer> {
            return send(port, 'POST', `${target}?start`, {
                body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
            });
        }

        function put(port: number, target: string, batch: string, filePath: string, body: Buffer | string) {
            return send(port, 'PUT', `${target}?batch=${batch}&path=${encodeURIComponent(filePath)}`, { body });
        }

        test('are refused with upload_off when upload is off', async () => {
            const port = await start(false);
            const answer = await startBatch(port, '/', { files: [{ path: 'a.txt', size: 1 }] });

            expect(answer.status).toBe(403);
            expect(json(answer).error.code).toBe('upload_off');
        });

        test('place a whole batch on finish, with a taken name numbered and empty folders made', async () => {
            const port = await start(true);
            const started = json(await startBatch(port, '/', {
                files: [{ path: 'report.pdf', size: 3 }, { path: 'trip/a.jpg', size: 4 }],
                folders: ['trip/raw'],
            }));
            expect(started).toMatchObject({ skipped: [], bytes: 7 });
            expect(started.batch).toMatch(/^[0-9a-f]{16}$/);

            expect((await put(port, '/', started.batch, 'report.pdf', 'new')).status).toBe(201);
            expect((await put(port, '/', started.batch, 'trip/a.jpg', 'jpeg')).status).toBe(201);
            // Nothing shows before finish.
            expect(fs.existsSync(path.join(folder, 'trip'))).toBe(false);

            const finished = await send(port, 'POST', `/?batch=${started.batch}&finish`);
            expect(finished.status).toBe(200);
            expect(json(finished).placed).toEqual([
                { from: 'report.pdf', to: 'report (1).pdf' },
                { from: 'trip', to: 'trip' },
            ]);
            expect(fs.readFileSync(path.join(folder, 'report.pdf')).length).toBe(2048);
            expect(fs.readFileSync(path.join(folder, 'report (1).pdf'), 'utf8')).toBe('new');
            expect(fs.readFileSync(path.join(folder, 'trip', 'a.jpg'), 'utf8')).toBe('jpeg');
            expect(fs.statSync(path.join(folder, 'trip', 'raw')).isDirectory()).toBe(true);
            expect(fs.readdirSync(folder).filter((name) => name.startsWith(HIDDEN_UPLOAD_PREFIX)))
                .toEqual([`${HIDDEN_UPLOAD_PREFIX}0123456789abcdef`]);
        });

        test('number 2 batches into 1 folder (1) and (2)', async () => {
            const port = await start(true);
            for (let round = 0; round < 2; round++) {
                const { batch } = json(await startBatch(port, '/logs/', { files: [{ path: 'app.log', size: 1 }] }));
                await put(port, '/logs/', batch, 'app.log', 'x');
                expect((await send(port, 'POST', `/logs/?batch=${batch}&finish`)).status).toBe(200);
            }
            expect(fs.readdirSync(path.join(folder, 'logs')).sort())
                .toEqual(['app (1).log', 'app (2).log', 'app.log', 'old']);
        });

        test('take a path with a plus sign sent without encoding', async () => {
            const port = await start(true);
            const { batch } = json(await startBatch(port, '/', { files: [{ path: 'a+b.txt', size: 2 }] }));

            const answer = await send(port, 'PUT', `/?batch=${batch}&path=a+b.txt`, { body: 'ab' });

            expect(answer.status).toBe(201);
            expect(json(answer).path).toBe('a+b.txt');
        });

        test('answer 507 no_space before any byte', async () => {
            const port = await start(true, { freeBytes: () => Promise.resolve(10n) });
            const answer = await startBatch(port, '/', { files: [{ path: 'big.bin', size: 11 }] });

            expect(answer.status).toBe(507);
            expect(json(answer).error.code).toBe('no_space');
            expect(fs.readdirSync(folder).filter((name) => name.startsWith(HIDDEN_UPLOAD_PREFIX))).toHaveLength(1);
        });

        test('list a name kept for uploads as skipped', async () => {
            const port = await start(true);
            const answer = json(await startBatch(port, '/', {
                files: [{ path: `${HIDDEN_UPLOAD_PREFIX}x`, size: 1 }, { path: 'ok.txt', size: 1 }],
            }));

            expect(answer.skipped.map((entry: { path: string }) => entry.path)).toEqual([`${HIDDEN_UPLOAD_PREFIX}x`]);
            expect(answer.bytes).toBe(1);
        });

        test.each([
            ['a .. name', { files: [{ path: '../x', size: 1 }] }],
            ['a path given twice', { files: [{ path: 'a', size: 1 }, { path: 'a', size: 1 }] }],
            ['a file that holds another path', { files: [{ path: 'a', size: 1 }, { path: 'a/b', size: 1 }] }],
            ['a negative size', { files: [{ path: 'a', size: -1 }] }],
        ])('refuse a start with %s', async (_name, body) => {
            const port = await start(true);
            expect((await startBatch(port, '/', body)).status).toBe(400);
        });

        test('answer size_changed, path_not_expected, length_required and batch_incomplete', async () => {
            const port = await start(true);
            const { batch } = json(await startBatch(port, '/', {
                files: [{ path: 'a.txt', size: 3 }, { path: 'b.txt', size: 3 }],
            }));

            expect(json(await put(port, '/', batch, 'a.txt', 'four')).error.code).toBe('size_changed');
            // The refused PUT wrote nothing, so the batch still waits for a.txt.
            expect((await put(port, '/', batch, 'a.txt', 'abc')).status).toBe(201);
            expect(json(await put(port, '/', batch, 'a.txt', 'abc')).error.code).toBe('path_not_expected');
            expect(json(await put(port, '/', batch, 'c.txt', 'abc')).error.code).toBe('path_not_expected');
            const chunked = await send(port, 'PUT', `/?batch=${batch}&path=b.txt`, {
                headers: { 'Transfer-Encoding': 'chunked' }, body: undefined,
            });
            expect(chunked.status).toBe(411);
            const finish = await send(port, 'POST', `/?batch=${batch}&finish`);
            expect(finish.status).toBe(409);
            expect(json(finish).error.code).toBe('batch_incomplete');
        });

        test('delete the batch when the connection drops during a file', async () => {
            const port = await start(true);
            const { batch } = json(await startBatch(port, '/', { files: [{ path: 'a.bin', size: 1000 }] }));
            const hidden = path.join(folder, HIDDEN_UPLOAD_PREFIX + batch);
            expect(fs.existsSync(hidden)).toBe(true);

            await new Promise<void>((resolve) => {
                const req = http.request({
                    host: PASSWORDLESS_LOOPBACK, port, method: 'PUT', path: `/?batch=${batch}&path=a.bin`,
                    headers: { 'Content-Length': 1000 },
                });
                req.on('error', () => resolve());
                req.write(Buffer.alloc(100));
                setTimeout(() => {
                    req.destroy();
                    resolve();
                }, 100);
            });
            await wait(200);

            expect(fs.existsSync(hidden)).toBe(false);
            expect(json(await send(port, 'POST', `/?batch=${batch}&finish`)).error.code).toBe('batch_not_found');
        });

        test('delete the batch after its idle time with no PUT', async () => {
            const port = await start(true, { batchIdleMillis: 100 });
            const { batch } = json(await startBatch(port, '/', { files: [{ path: 'a.txt', size: 1 }] }));

            await wait(300);

            expect(fs.existsSync(path.join(folder, HIDDEN_UPLOAD_PREFIX + batch))).toBe(false);
            expect((await put(port, '/', batch, 'a.txt', 'a')).status).toBe(404);
        });

        test('are deleted when the server closes', async () => {
            const port = await start(true);
            const { batch } = json(await startBatch(port, '/', { files: [{ path: 'a.txt', size: 1 }] }));

            await server!.close();

            expect(fs.existsSync(path.join(folder, HIDDEN_UPLOAD_PREFIX + batch))).toBe(false);
        });
    });

    describe('the idle stop', () => {
        test('fires once after the idle time with no request', async () => {
            let fired = 0;
            const port = await start(false, { idleMillis: 150, idleCheckMillis: 20, onIdle: () => fired++ });
            await send(port, 'GET', '/');

            await wait(400);

            expect(fired).toBe(1);
        });

        test('waits for a request still running', async () => {
            let fired = 0;
            const port = await start(true, { idleMillis: 100, idleCheckMillis: 20, onIdle: () => fired++ });
            const { batch } = json(await startBatch(port, '/', { files: [{ path: 'slow.bin', size: 1000 }] }));
            const req = http.request({
                host: PASSWORDLESS_LOOPBACK, port, method: 'PUT', path: `/?batch=${batch}&path=slow.bin`,
                headers: { 'Content-Length': 1000 },
            });
            req.on('error', () => undefined);
            req.write(Buffer.alloc(10));

            await wait(300);
            expect(fired).toBe(0);

            req.destroy();
            await wait(300);
            expect(fired).toBe(1);
        });

        async function startBatch(port: number, target: string, body: unknown): Promise<Answer> {
            return send(port, 'POST', `${target}?start`, { body: JSON.stringify(body) });
        }
    });
});

describe('numberedName', () => {
    test.each([
        ['trip', 1, 'trip (1)'],
        ['report.pdf', 1, 'report (1).pdf'],
        ['archive.tar.gz', 2, 'archive.tar (2).gz'],
        ['.env', 1, '.env (1)'],
    ])('%s, %i', (name, number, expected) => {
        expect(numberedName(name, number)).toBe(expected);
    });
});
