import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import yauzl from 'yauzl';

import {
    ERROR_FILE_BUSY, ERROR_FILE_CHANGED, ERROR_FILE_TRANSFER_DISABLED, ERROR_INVALID_PATH, ERROR_INVALID_PAYLOAD,
    ERROR_PATH_NOT_FOUND, FileDownloadAnswer, OP_DOWNLOAD,
} from '../devices/files/file_schema.js';
import { FileSystemTransferrer, machineFileSystemTransferrer } from '../devices/files/fileSystem.js';
import { FakeTransferPort } from './helpers/fakeTransferPort.js';
import {
    MAX_TRANSFERS, WINDOW_BYTES, endAllTransfers, errorOf, openChannel, transferHandler,
} from './helpers/transferHandler.js';

/**
 * `file/download`, against a real temp folder, with a fake channel playing the tab: the zip's entries, `total`,
 * `done`, the window, `file_changed` and a channel the tab closes early.
 */

const MEBIBYTE = 1024 * 1024;
const isWindows = process.platform === 'win32';
const posixTest = isWindows ? test.skip : test;
const hasUnzip = !isWindows && (() => {
    try {
        execFileSync('unzip', ['-v'], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
})();

let workDir: string;

function writeFile(name: string, contents: string | Buffer): string {
    const target = path.join(workDir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
    return target;
}

/** Every file entry of `zip`, by name, with its bytes. Folder entries map to null. */
function entriesOf(zip: Buffer): Promise<Map<string, Buffer | null>> {
    return new Promise((resolve, reject) => {
        yauzl.fromBuffer(zip, { lazyEntries: true }, (openError, zipFile) => {
            if (openError) {
                reject(openError);
                return;
            }
            const entries = new Map<string, Buffer | null>();
            zipFile.on('entry', (entry: yauzl.Entry) => {
                if (entry.fileName.endsWith('/')) {
                    entries.set(entry.fileName, null);
                    zipFile.readEntry();
                    return;
                }
                zipFile.openReadStream(entry, (streamError, stream) => {
                    if (streamError) {
                        reject(streamError);
                        return;
                    }
                    const pieces: Buffer[] = [];
                    stream.on('data', (piece: Buffer) => pieces.push(piece));
                    stream.on('end', () => {
                        entries.set(entry.fileName, Buffer.concat(pieces));
                        zipFile.readEntry();
                    });
                });
            });
            zipFile.on('end', () => resolve(entries));
            zipFile.on('error', reject);
            zipFile.readEntry();
        });
    });
}

/** Asks for `paths`, opens the channel, acks every piece, and waits for the agent to close it. */
async function download(handler: ReturnType<typeof transferHandler>, paths: string[]):
    Promise<{ answer: FileDownloadAnswer; port: FakeTransferPort }> {
    const answer = await handler.ask<FileDownloadAnswer>(OP_DOWNLOAD, { paths });
    if ('error' in answer) {
        throw new Error(`Expected an answer, got ${JSON.stringify(answer)}`);
    }
    const port = new FakeTransferPort();
    port.autoAck = true;
    openChannel(handler.handler, answer.transfer_id, port);
    await port.whenClosed();
    return { answer, port };
}

beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinggy-file-download-'));
});

afterEach(() => {
    endAllTransfers();
    fs.rmSync(workDir, { recursive: true, force: true });
});

describe('a file', () => {
    test('downloads as name.zip, with its size and modified time in the answer', async () => {
        const contents = crypto.randomBytes(3 * MEBIBYTE + 17);
        const target = writeFile('demo.mp4', contents);
        const { answer, port } = await download(transferHandler(), [target]);
        expect(answer).toEqual({
            transfer_id: expect.stringMatching(/^ft-[0-9a-f]{32}$/), window_bytes: WINDOW_BYTES, name: 'demo.mp4.zip',
            size: contents.length,
            modified_at: Math.floor(fs.statSync(target).mtimeMs / 1000),
        });
        expect(port.binary.every((piece) => piece.length <= 16 * 1024)).toBe(true);
        expect(port.message('total')).toBeUndefined();
        expect(port.message('done')).toEqual({ bytes: port.bytes().length });
        const entries = await entriesOf(port.bytes());
        expect([...entries.keys()]).toEqual(['demo.mp4']);
        expect(entries.get('demo.mp4')!.equals(contents)).toBe(true);
    });

    test('a 0-byte file: total-free zip, then done', async () => {
        const target = writeFile('empty.txt', '');
        const { answer, port } = await download(transferHandler(), [target]);
        expect(answer.size).toBe(0);
        const entries = await entriesOf(port.bytes());
        expect(entries.get('empty.txt')!.length).toBe(0);
    });

    test('a file that grows while it is read ends with file_changed', async () => {
        const target = writeFile('growing.log', Buffer.alloc(2 * MEBIBYTE, 1));
        let grown = false;
        const transferrer: FileSystemTransferrer = {
            ...machineFileSystemTransferrer,
            read: async (handle, buffer) => {
                if (!grown) {
                    grown = true;
                    fs.appendFileSync(target, 'more');
                }
                return machineFileSystemTransferrer.read(handle, buffer);
            },
        };
        const { port } = await download(transferHandler({ transferrer }), [target]);
        expect(port.message<{ code: string }>('error')?.code).toBe(ERROR_FILE_CHANGED);
        expect(port.message('done')).toBeUndefined();
    });

    test('the tab closing the channel early stops the read and frees the slot', async () => {
        const target = writeFile('big.bin', Buffer.alloc(16 * MEBIBYTE, 2));
        const harness = transferHandler();
        const answer = await harness.ask<FileDownloadAnswer>(OP_DOWNLOAD, { paths: [target] });
        if ('error' in answer) {
            throw new Error('Expected an answer');
        }
        const port = openChannel(harness.handler, answer.transfer_id);
        // No acks: the agent stops at the window.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(port.bytes().length).toBeLessThanOrEqual(4 * MEBIBYTE);
        port.closeFromTab();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(port.message('done')).toBeUndefined();
        // Every slot is free again.
        for (let i = 0; i < MAX_TRANSFERS; i++) {
            expect('transfer_id' in await harness.ask<FileDownloadAnswer>(OP_DOWNLOAD, { paths: [target] })).toBe(true);
        }
    });
});

describe('a folder and several items', () => {
    test('a folder: total first, entries named from the folder it is in, empty folders kept', async () => {
        writeFile('web/index.html', '<html>');
        writeFile('web/css/site.css', 'body{}');
        fs.mkdirSync(path.join(workDir, 'web', 'empty'));
        const { answer, port } = await download(transferHandler(), [path.join(workDir, 'web')]);
        expect(answer).toEqual({ transfer_id: expect.any(String), window_bytes: WINDOW_BYTES, name: 'web.zip' });
        expect(port.messages()[0]).toEqual({ total: { files: 2, bytes: 12 } });
        expect(port.message('done')).toEqual({ bytes: port.bytes().length, skipped: 0 });
        const entries = await entriesOf(port.bytes());
        expect([...entries.keys()].sort()).toEqual(['web/', 'web/css/', 'web/css/site.css', 'web/empty/',
            'web/index.html']);
        expect(entries.get('web/css/site.css')!.toString()).toBe('body{}');
    });

    test('several items in 1 folder: 1 zip named after the folder', async () => {
        const a = writeFile('videos/a.mp4', 'a');
        const b = writeFile('videos/b.mp4', 'bb');
        writeFile('videos/clips/1.mp4', 'ccc');
        const { answer, port } = await download(transferHandler(), [a, b, path.join(workDir, 'videos', 'clips')]);
        expect(answer.name).toBe('videos.zip');
        expect(answer.size).toBeUndefined();
        const entries = await entriesOf(port.bytes());
        expect([...entries.keys()].sort()).toEqual(['a.mp4', 'b.mp4', 'clips/', 'clips/1.mp4']);
    });

    posixTest('links and sockets inside a folder are left out and counted', async () => {
        writeFile('web/index.html', 'x');
        fs.symlinkSync('index.html', path.join(workDir, 'web', 'link.html'));
        execFileSync('mkfifo', [path.join(workDir, 'web', 'pipe')]);
        const { port } = await download(transferHandler(), [path.join(workDir, 'web')]);
        expect(port.message('done')).toEqual({ bytes: port.bytes().length, skipped: 2 });
        const entries = await entriesOf(port.bytes());
        expect([...entries.keys()].sort()).toEqual(['web/', 'web/index.html']);
    });

    (hasUnzip ? test : test.skip)('the zip passes unzip -t', async () => {
        writeFile('web/index.html', crypto.randomBytes(MEBIBYTE));
        writeFile('web/a/b/c.txt', 'c');
        const { port } = await download(transferHandler(), [path.join(workDir, 'web')]);
        const zipPath = path.join(workDir, 'out.zip');
        fs.writeFileSync(zipPath, port.bytes());
        expect(execFileSync('unzip', ['-t', zipPath]).toString()).toContain('No errors detected');
    });
});

describe('refusals, in the answer', () => {
    test('paths from 2 folders', async () => {
        const a = writeFile('one/a.txt', 'a');
        const b = writeFile('two/b.txt', 'b');
        expect(errorOf(await transferHandler().ask(OP_DOWNLOAD, { paths: [a, b] })).code)
            .toBe(ERROR_INVALID_PAYLOAD);
    });

    test('a path listed twice', async () => {
        const a = writeFile('a.txt', 'a');
        expect(errorOf(await transferHandler().ask(OP_DOWNLOAD, { paths: [a, a] })).code)
            .toBe(ERROR_INVALID_PAYLOAD);
    });

    test('a relative path, and a root', async () => {
        const harness = transferHandler();
        expect(errorOf(await harness.ask(OP_DOWNLOAD, { paths: ['a.txt'] })).code).toBe(ERROR_INVALID_PATH);
        expect(errorOf(await harness.ask(OP_DOWNLOAD, { paths: [path.parse(workDir).root] })).code)
            .toBe(ERROR_INVALID_PATH);
    });

    test('a path that is gone', async () => {
        expect(errorOf(await transferHandler().ask(OP_DOWNLOAD, { paths: [path.join(workDir, 'gone')] })).code)
            .toBe(ERROR_PATH_NOT_FOUND);
    });

    test('no paths', async () => {
        expect(errorOf(await transferHandler().ask(OP_DOWNLOAD, { paths: [] })).code).toBe(ERROR_INVALID_PAYLOAD);
    });

    test('transfers off in the last welcome, or no library on this device', async () => {
        const target = writeFile('a.txt', 'a');
        const off = transferHandler();
        off.handler.configureTransfers(false, 4 * MEBIBYTE, 3);
        expect(errorOf(await off.ask(OP_DOWNLOAD, { paths: [target] })).code).toBe(ERROR_FILE_TRANSFER_DISABLED);
        const noLibrary = transferHandler({ transfersSupported: () => false });
        expect(errorOf(await noLibrary.ask(OP_DOWNLOAD, { paths: [target] })).code)
            .toBe(ERROR_FILE_TRANSFER_DISABLED);
    });

    test('a 4th transfer at once answers file_busy, and nothing waits', async () => {
        const target = writeFile('a.txt', 'a');
        const harness = transferHandler();
        for (let i = 0; i < MAX_TRANSFERS; i++) {
            expect('transfer_id' in await harness.ask<FileDownloadAnswer>(OP_DOWNLOAD, { paths: [target] })).toBe(true);
        }
        const busy = errorOf(await harness.ask(OP_DOWNLOAD, { paths: [target] }));
        expect(busy).toEqual({ code: ERROR_FILE_BUSY, message: 'The device is already running 3 transfers.' });
    });

    test('an expired id frees its slot and closes its file', async () => {
        const target = writeFile('a.txt', 'a');
        const harness = transferHandler();
        for (let i = 0; i < MAX_TRANSFERS; i++) {
            await harness.ask(OP_DOWNLOAD, { paths: [target] });
        }
        harness.handler.endTransfers();
        expect('transfer_id' in await harness.ask<FileDownloadAnswer>(OP_DOWNLOAD, { paths: [target] })).toBe(true);
    });
});
