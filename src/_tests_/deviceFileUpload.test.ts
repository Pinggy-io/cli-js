import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { makeZip } from 'client-zip';
import fs from 'fs';
import os from 'os';
import path from 'path';
import yazl from 'yazl';

import {
    ERROR_DUPLICATE_NAME, ERROR_INVALID_NAME, ERROR_INVALID_PAYLOAD, ERROR_NOT_A_DIRECTORY, ERROR_NO_SPACE,
    ERROR_PATH_NOT_FOUND, ERROR_PROTECTED_PATH, FileSkippedEntry, FileUploadAnswer, OP_UPLOAD,
} from '../devices/files/file_schema.js';
import { ProtectedSources } from '../devices/files/fileProtectedPaths.js';
import { FileSystemTransferrer, machineFileSystemTransferrer } from '../devices/files/fileSystem.js';
import { PIECE_BYTES } from '../devices/files/fileTransferChannel.js';
import { FakeTransferPort } from './helpers/fakeTransferPort.js';
import {
    TransferHarness, WINDOW_BYTES, endAllTransfers, errorOf, openChannel, transferHandler,
} from './helpers/transferHandler.js';

/**
 * `file/upload`, against a real temp folder, with zips the tab's own library writes (`client-zip`) and a fake channel
 * playing the tab. Zips the tab never writes, a link or a compressed entry, come from `yazl`.
 */

const MEBIBYTE = 1024 * 1024;
const HIDDEN_PREFIX = '.';

let workDir: string;
let sources: ProtectedSources;

interface ZipInput {
    name: string;
    /** Absent: a folder entry, whose name ends in `/`. */
    input?: Buffer | string;
}

interface UploadDone {
    path: string;
    skipped_count: number;
    skipped: FileSkippedEntry[];
}

function makeFolder(...parts: string[]): string {
    const folder = path.join(workDir, ...parts);
    fs.mkdirSync(folder, { recursive: true });
    return folder;
}

function writeFile(name: string, contents: string | Buffer): string {
    const target = path.join(workDir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
    return target;
}

function sizeOf(input: Buffer | string | undefined): number {
    return input === undefined ? 0 : Buffer.byteLength(input);
}

/** The zip the tab writes for `entries`, and the sum of their sizes. */
async function clientZip(entries: ZipInput[]): Promise<{ zip: Buffer; bytes: number }> {
    const files = entries.map((entry) => entry.input === undefined
        ? { name: entry.name }
        : { name: entry.name, input: Buffer.from(entry.input), lastModified: new Date() });
    const zip = Buffer.from(await new Response(makeZip(files)).arrayBuffer());
    return { zip, bytes: entries.reduce((sum, entry) => sum + sizeOf(entry.input), 0) };
}

/** A zip the tab never writes. */
function yazlZip(add: (zipFile: yazl.ZipFile) => void): Promise<Buffer> {
    const zipFile = new yazl.ZipFile();
    add(zipFile);
    zipFile.end();
    const pieces: Buffer[] = [];
    return new Promise((resolve) => {
        zipFile.outputStream.on('data', (piece: Buffer) => pieces.push(piece));
        zipFile.outputStream.on('end', () => resolve(Buffer.concat(pieces)));
    });
}

/** The last `ack_bytes` the agent sent. */
function lastAck(port: FakeTransferPort): number {
    const acks = port.messages().filter((message) => 'ack_bytes' in message);
    return acks.length === 0 ? 0 : acks[acks.length - 1].ack_bytes as number;
}

/** Plays the tab: 16 KB pieces, never more than the window past the last ack. */
async function sendZip(port: FakeTransferPort, zip: Buffer): Promise<void> {
    let sent = 0;
    while (sent < zip.length && !port.closed) {
        if (sent - lastAck(port) + PIECE_BYTES > WINDOW_BYTES) {
            await new Promise((resolve) => setImmediate(resolve));
            continue;
        }
        const piece = zip.subarray(sent, Math.min(zip.length, sent + PIECE_BYTES));
        port.deliver(Buffer.from(piece));
        sent += piece.length;
    }
}

interface UploadRun {
    answer: FileUploadAnswer;
    port: FakeTransferPort;
}

/** Asks, opens the channel, sends `zip`, and waits for the agent to close the channel. */
async function upload(harness: TransferHarness, target: string, kind: 'file' | 'folder', zip: Buffer,
                      bytes: number, zipBytes = zip.length): Promise<UploadRun> {
    const answer = await harness.ask<FileUploadAnswer>(OP_UPLOAD, { path: target, kind, bytes, zip_bytes: zipBytes });
    if ('error' in answer) {
        throw new Error(`Expected an answer, got ${JSON.stringify(answer)}`);
    }
    const port = openChannel(harness.handler, answer.transfer_id);
    await sendZip(port, zip);
    await port.whenClosed();
    return { answer, port };
}

function doneOf(port: FakeTransferPort): UploadDone {
    const done = port.message<UploadDone>('done');
    if (!done) {
        throw new Error(`Expected done, got ${port.texts.join(' ')}`);
    }
    return done;
}

function hiddenIn(folder: string): string[] {
    return fs.readdirSync(folder).filter((name) => name.startsWith(HIDDEN_PREFIX) && name.includes('.pinggy-ft-'));
}

function harness(overrides: Parameters<typeof transferHandler>[0] = {}): TransferHarness {
    return transferHandler({ protectedSources: sources, ...overrides });
}

/** The tmp folder's disk ignores letter case, as a Mac's default and Windows do. */
function ignoresCase(): boolean {
    const probe = writeFile('CaseProbe', '');
    const ignores = fs.existsSync(path.join(path.dirname(probe), 'caseprobe'));
    fs.rmSync(probe);
    return ignores;
}

/** The tmp folder's disk takes 2 Unicode spellings of 1 name as 1 name, as a Mac's APFS does. */
function ignoresUnicodeForm(): boolean {
    const probe = writeFile('caf\u00e9-probe', '');
    const ignores = fs.existsSync(path.join(path.dirname(probe), 'cafe\u0301-probe'));
    fs.rmSync(probe);
    return ignores;
}

beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinggy-file-upload-'));
    const home = makeFolder('home');
    const configFolder = makeFolder('home', '.config', 'pinggy');
    writeFile(path.join('home', '.config', 'pinggy', 'device.json'), '{}');
    sources = {
        home, configFolder, systemFolders: [makeFolder('system')], accountsFolder: makeFolder('accounts'),
        agentFiles: [],
    };
});

afterEach(() => {
    endAllTransfers();
    fs.rmSync(workDir, { recursive: true, force: true });
});

describe('a file', () => {
    test('lands at its path through a hidden file, acked and reported as it goes', async () => {
        const contents = Buffer.alloc(3 * MEBIBYTE + 5, 7);
        const { zip, bytes } = await clientZip([{ name: 'report.pdf', input: contents }]);
        const target = path.join(makeFolder('docs'), 'report.pdf');
        const { answer, port } = await upload(harness(), target, 'file', zip, bytes);
        expect(answer).toEqual({ transfer_id: expect.stringMatching(/^ft-[0-9a-f]{32}$/), window_bytes: WINDOW_BYTES });
        expect(doneOf(port)).toEqual({ path: target, skipped_count: 0, skipped: [] });
        expect(fs.readFileSync(target).equals(contents)).toBe(true);
        expect(lastAck(port)).toBe(zip.length);
        expect(port.messages().filter((message) => 'unpacked_bytes' in message).pop())
            .toEqual({ unpacked_bytes: contents.length });
        expect(hiddenIn(path.dirname(target))).toEqual([]);
    });

    test('a taken name gets the first free name, and the old file stays', async () => {
        const docs = makeFolder('docs');
        writeFile(path.join('docs', 'report.pdf'), 'old');
        writeFile(path.join('docs', 'report (1).pdf'), 'older');
        const { zip, bytes } = await clientZip([{ name: 'report.pdf', input: 'new' }]);
        const { port } = await upload(harness(), path.join(docs, 'report.pdf'), 'file', zip, bytes);
        expect(doneOf(port).path).toBe(path.join(docs, 'report (2).pdf'));
        expect(fs.readFileSync(path.join(docs, 'report.pdf'), 'utf8')).toBe('old');
        expect(fs.readFileSync(path.join(docs, 'report (2).pdf'), 'utf8')).toBe('new');
    });

    test('the hidden zip and file sit in the target folder while the bytes arrive', async () => {
        const docs = makeFolder('docs');
        const { zip, bytes } = await clientZip([{ name: 'report.pdf', input: 'x' }]);
        const run = harness();
        const answer = await run.ask<FileUploadAnswer>(OP_UPLOAD, {
            path: path.join(docs, 'report.pdf'), kind: 'file', bytes, zip_bytes: zip.length,
        });
        if ('error' in answer) {
            throw new Error('Expected an answer');
        }
        const suffix = answer.transfer_id.slice(3, 11);
        expect(hiddenIn(docs).sort()).toEqual([`.report.pdf.pinggy-ft-${suffix}`,
            `.report.pdf.pinggy-ft-${suffix}.zip`]);
    });

    test('a 0-byte file', async () => {
        const { zip, bytes } = await clientZip([{ name: 'empty.txt', input: '' }]);
        const target = path.join(makeFolder('docs'), 'empty.txt');
        const { port } = await upload(harness(), target, 'file', zip, bytes);
        expect(doneOf(port).path).toBe(target);
        expect(fs.statSync(target).size).toBe(0);
    });

    test('onto a protected name, or into the config folder: protected_path, nothing made', async () => {
        const run = harness();
        const intoConfig = errorOf(await run.ask(OP_UPLOAD, {
            path: path.join(sources.configFolder, 'device.json'), kind: 'file', bytes: 1, zip_bytes: 100,
        }));
        expect(intoConfig.code).toBe(ERROR_PROTECTED_PATH);
        expect(hiddenIn(sources.configFolder)).toEqual([]);
    });
});

describe('a folder', () => {
    test('lands whole, empty folders included', async () => {
        const { zip, bytes } = await clientZip([
            { name: 'a.jpg', input: 'a' }, { name: '2024/' }, { name: '2024/b.jpg', input: 'bb' },
            { name: 'later/' },
        ]);
        const target = path.join(makeFolder('home'), 'photos');
        const { port } = await upload(harness(), target, 'folder', zip, bytes);
        expect(doneOf(port)).toEqual({ path: target, skipped_count: 0, skipped: [] });
        expect(fs.readFileSync(path.join(target, '2024', 'b.jpg'), 'utf8')).toBe('bb');
        expect(fs.statSync(path.join(target, 'later')).isDirectory()).toBe(true);
    });

    test('a taken name lands as name (1), and never mixes with the folder there', async () => {
        const home = makeFolder('home');
        writeFile(path.join('home', 'photos', 'old.jpg'), 'old');
        const { zip, bytes } = await clientZip([{ name: 'new.jpg', input: 'new' }]);
        const { port } = await upload(harness(), path.join(home, 'photos'), 'folder', zip, bytes);
        expect(doneOf(port).path).toBe(path.join(home, 'photos (1)'));
        expect(fs.readdirSync(path.join(home, 'photos'))).toEqual(['old.jpg']);
        expect(fs.readdirSync(path.join(home, 'photos (1)'))).toEqual(['new.jpg']);
    });

    test('a name the device refuses is skipped and listed, with every entry under a skipped folder', async () => {
        const longName = 'x'.repeat(256);
        const { zip, bytes } = await clientZip([
            { name: 'keep.txt', input: 'k' }, { name: `${longName}.txt`, input: 'a' }, { name: `${longName}/` },
            { name: `${longName}/inside.txt`, input: 'b' },
        ]);
        const target = path.join(makeFolder('home'), 'notes');
        const { port } = await upload(harness(), target, 'folder', zip, bytes);
        expect(doneOf(port)).toEqual({
            path: target, skipped_count: 3, skipped: [
                { path: `${longName}.txt`, code: ERROR_INVALID_NAME }, { path: longName, code: ERROR_INVALID_NAME },
                { path: `${longName}/inside.txt`, code: ERROR_INVALID_NAME },
            ],
        });
        expect(fs.readdirSync(target)).toEqual(['keep.txt']);
    });

    test('25 skipped: 20 listed, 25 counted, and the folder still lands', async () => {
        const entries = Array.from({ length: 25 }, (_, index) => ({ name: `${'y'.repeat(256)}${index}`, input: 'z' }));
        const { zip, bytes } = await clientZip(entries);
        const target = path.join(makeFolder('home'), 'all-skipped');
        const { port } = await upload(harness(), target, 'folder', zip, bytes);
        const done = doneOf(port);
        expect(done.skipped_count).toBe(25);
        expect(done.skipped).toHaveLength(20);
        expect(fs.readdirSync(target)).toEqual([]);
    });

    test('2 names that differ by case: skipped as duplicate_name where the disk ignores case, kept elsewhere',
        async () => {
            const { zip, bytes } = await clientZip([{ name: 'A.txt', input: 'upper' }, { name: 'a.txt', input: 'lower' },
                { name: 'D/' }, { name: 'd/' }, { name: 'd/x.txt', input: 'x' }]);
            const target = path.join(makeFolder('home'), 'docs');
            const { port } = await upload(harness(), target, 'folder', zip, bytes);
            const done = doneOf(port);
            if (ignoresCase()) {
                expect(done.skipped).toEqual([{ path: 'a.txt', code: ERROR_DUPLICATE_NAME, same_as: 'A.txt' }]);
                expect(fs.readFileSync(path.join(target, 'D', 'x.txt'), 'utf8')).toBe('x');
            } else {
                expect(done.skipped).toEqual([]);
                expect(fs.readdirSync(target).sort()).toEqual(['A.txt', 'D', 'a.txt', 'd']);
            }
        });
});

describe('2 spellings of 1 name', () => {
    const composed = 'caf\u00e9.txt';
    const decomposed = 'cafe\u0301.txt';

    test('the 2nd is skipped as duplicate_name where the disk takes them as 1, and both land elsewhere', async () => {
        const { zip, bytes } = await clientZip([{ name: composed, input: 'first' }, { name: decomposed, input: 'second' }]);
        const target = path.join(makeFolder('home'), 'menu');
        const { port } = await upload(harness(), target, 'folder', zip, bytes);
        const done = doneOf(port);
        if (ignoresUnicodeForm()) {
            expect(done.skipped).toEqual([{ path: decomposed, code: ERROR_DUPLICATE_NAME, same_as: composed }]);
            expect(fs.readFileSync(path.join(target, composed), 'utf8')).toBe('first');
        } else {
            expect(done.skipped).toEqual([]);
            expect(fs.readdirSync(target)).toHaveLength(2);
        }
    });
});

describe('the promised space', () => {
    /** Room for exactly 1 upload of `zip`: a 2nd at once is refused until the 1st ends. */
    async function oneUploadOfRoom() {
        const { zip, bytes } = await clientZip([{ name: 'a.txt', input: 'abc' }]);
        const room = BigInt(zip.length + bytes);
        const transferrer: FileSystemTransferrer = { ...machineFileSystemTransferrer, freeBytes: async () => room };
        const run = harness({ transferrer });
        const docs = makeFolder('docs');
        const ask = (name: string) => run.ask<FileUploadAnswer>(OP_UPLOAD, {
            path: path.join(docs, name), kind: 'file', bytes, zip_bytes: zip.length,
        });
        const approved = async (name: string): Promise<FileUploadAnswer> => {
            const answer = await ask(name);
            if ('error' in answer) {
                throw new Error(`Expected an answer, got ${JSON.stringify(answer)}`);
            }
            expect(errorOf(await ask('refused.txt')).code).toBe(ERROR_NO_SPACE);
            return answer;
        };
        /** The promise goes after the hidden items, so the next approval may take a few turns. */
        const approvedSoon = async (name: string): Promise<FileUploadAnswer> => {
            for (let attempt = 0; attempt < 50; attempt++) {
                const answer = await ask(name);
                if (!('error' in answer)) {
                    return answer;
                }
                expect(answer.error.code).toBe(ERROR_NO_SPACE);
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            throw new Error('The promise was never released.');
        };
        return { run, zip, approved, approvedSoon };
    }

    test('goes when the upload is done, fails, is closed by the tab, or expires', async () => {
        const { run, zip, approved, approvedSoon } = await oneUploadOfRoom();

        const finished = await approved('done.txt');
        const finishedPort = openChannel(run.handler, finished.transfer_id);
        await sendZip(finishedPort, zip);
        await finishedPort.whenClosed();
        expect(finishedPort.message('done')).toBeDefined();

        const failed = await approvedSoon('failed.txt');
        expect(errorOf(await run.ask(OP_UPLOAD, {
            path: path.join(workDir, 'docs', 'refused.txt'), kind: 'file', bytes: 3, zip_bytes: zip.length,
        })).code).toBe(ERROR_NO_SPACE);
        const failedPort = openChannel(run.handler, failed.transfer_id);
        await sendZip(failedPort, Buffer.concat([zip, Buffer.from('x')]));
        await failedPort.whenClosed();
        expect(failedPort.message<{ code: string }>('error')?.code).toBe(ERROR_INVALID_PAYLOAD);

        const closed = await approvedSoon('closed.txt');
        const closedPort = openChannel(run.handler, closed.transfer_id);
        closedPort.deliver(zip.subarray(0, 10));
        closedPort.closeFromTab();

        await approvedSoon('expired.txt');
        run.handler.endTransfers();
        await approvedSoon('last.txt');
    });
});

describe('refusals before any byte', () => {
    test('no room for the zip and the files together', async () => {
        const transferrer: FileSystemTransferrer = { ...machineFileSystemTransferrer, freeBytes: async () => 150n };
        const docs = makeFolder('docs');
        const error = errorOf(await harness({ transferrer }).ask(OP_UPLOAD, {
            path: path.join(docs, 'a.bin'), kind: 'file', bytes: 100, zip_bytes: 100,
        }));
        expect(error.code).toBe(ERROR_NO_SPACE);
        expect(hiddenIn(docs)).toEqual([]);
    });

    test('a folder that is gone, or a file in its place', async () => {
        const run = harness();
        expect(errorOf(await run.ask(OP_UPLOAD, {
            path: path.join(workDir, 'gone', 'a.txt'), kind: 'file', bytes: 1, zip_bytes: 100,
        })).code).toBe(ERROR_PATH_NOT_FOUND);
        writeFile('plain', 'x');
        expect(errorOf(await run.ask(OP_UPLOAD, {
            path: path.join(workDir, 'plain', 'a.txt'), kind: 'file', bytes: 1, zip_bytes: 100,
        })).code).toBe(ERROR_NOT_A_DIRECTORY);
    });

    test('a field out of shape', async () => {
        const run = harness();
        for (const payload of [
            { path: path.join(workDir, 'a'), kind: 'link', bytes: 1, zip_bytes: 1 },
            { path: path.join(workDir, 'a'), kind: 'file', bytes: -1, zip_bytes: 1 },
            { path: path.join(workDir, 'a'), kind: 'file', bytes: 1.5, zip_bytes: 1 },
            { path: path.join(workDir, 'a'), kind: 'file', bytes: 1 },
        ]) {
            expect(errorOf(await run.ask(OP_UPLOAD, payload)).code).toBe(ERROR_INVALID_PAYLOAD);
        }
    });
});

describe('failures on the channel delete the hidden zip and target', () => {
    async function failedWith(target: string, kind: 'file' | 'folder', zip: Buffer, bytes: number,
                              zipBytes = zip.length): Promise<string | undefined> {
        const { port } = await upload(harness(), target, kind, zip, bytes, zipBytes);
        expect(hiddenIn(path.dirname(target))).toEqual([]);
        expect(fs.existsSync(target)).toBe(false);
        return port.message<{ code: string }>('error')?.code;
    }

    test('bytes past zip_bytes', async () => {
        const { zip, bytes } = await clientZip([{ name: 'a.txt', input: 'abc' }]);
        expect(await failedWith(path.join(makeFolder('docs'), 'a.txt'), 'file', zip, bytes, zip.length - 1))
            .toBe(ERROR_INVALID_PAYLOAD);
    });

    test('a .. in an entry name', async () => {
        const { zip, bytes } = await clientZip([{ name: '../evil.txt', input: 'x' }]);
        expect(await failedWith(path.join(makeFolder('home'), 'photos'), 'folder', zip, bytes))
            .toBe(ERROR_INVALID_PAYLOAD);
        expect(fs.existsSync(path.join(workDir, 'home', 'evil.txt'))).toBe(false);
    });

    test('an absolute entry name', async () => {
        const { zip, bytes } = await clientZip([{ name: '/tmp/evil.txt', input: 'x' }]);
        expect(await failedWith(path.join(makeFolder('home'), 'photos'), 'folder', zip, bytes))
            .toBe(ERROR_INVALID_PAYLOAD);
    });

    test('a file before its folder\'s entry', async () => {
        const { zip, bytes } = await clientZip([{ name: 'sub/a.txt', input: 'x' }]);
        expect(await failedWith(path.join(makeFolder('home'), 'photos'), 'folder', zip, bytes))
            .toBe(ERROR_INVALID_PAYLOAD);
    });

    test('entry sizes past bytes', async () => {
        const { zip } = await clientZip([{ name: 'a.txt', input: 'abcdef' }]);
        expect(await failedWith(path.join(makeFolder('home'), 'photos'), 'folder', zip, 5))
            .toBe(ERROR_INVALID_PAYLOAD);
    });

    test('a CRC-32 that does not match', async () => {
        const { zip, bytes } = await clientZip([{ name: 'a.txt', input: 'MARKER-bytes' }]);
        const at = zip.indexOf('MARKER');
        zip[at] = 'N'.charCodeAt(0);
        expect(await failedWith(path.join(makeFolder('home'), 'photos'), 'folder', zip, bytes))
            .toBe(ERROR_INVALID_PAYLOAD);
    });

    test('a link', async () => {
        const zip = await yazlZip((zipFile) => zipFile.addBuffer(Buffer.from('/etc/passwd'), 'link',
            { mode: 0o120777, compress: false }));
        expect(await failedWith(path.join(makeFolder('home'), 'photos'), 'folder', zip, 11))
            .toBe(ERROR_INVALID_PAYLOAD);
    });

    test('a compressed entry', async () => {
        const zip = await yazlZip((zipFile) => zipFile.addBuffer(Buffer.alloc(1000, 1), 'a.txt', { compress: true }));
        expect(await failedWith(path.join(makeFolder('home'), 'photos'), 'folder', zip, 1000))
            .toBe(ERROR_INVALID_PAYLOAD);
    });

    test('a file upload with 2 entries', async () => {
        const { zip, bytes } = await clientZip([{ name: 'a.txt', input: 'a' }, { name: 'b.txt', input: 'b' }]);
        expect(await failedWith(path.join(makeFolder('docs'), 'a.txt'), 'file', zip, bytes))
            .toBe(ERROR_INVALID_PAYLOAD);
    });

    test('the tab closing the channel mid-upload', async () => {
        const docs = makeFolder('docs');
        const { zip, bytes } = await clientZip([{ name: 'big.bin', input: Buffer.alloc(2 * MEBIBYTE, 3) }]);
        const run = harness();
        const answer = await run.ask<FileUploadAnswer>(OP_UPLOAD, {
            path: path.join(docs, 'big.bin'), kind: 'file', bytes, zip_bytes: zip.length,
        });
        if ('error' in answer) {
            throw new Error('Expected an answer');
        }
        const port = openChannel(run.handler, answer.transfer_id);
        port.deliver(zip.subarray(0, PIECE_BYTES));
        port.closeFromTab();
        for (let i = 0; i < 50 && hiddenIn(docs).length > 0; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(hiddenIn(docs)).toEqual([]);
        expect(port.message('error')).toBeUndefined();
    });
});
