import fs from "fs";
import path from "path";
import { Readable } from "stream";
import yauzl from "yauzl";
import {
    ERROR_DUPLICATE_NAME, ERROR_INVALID_NAME, ERROR_INVALID_PAYLOAD, FileFailure, FileSkippedEntry,
} from "./file_schema.js";
import { crc32 } from "./fileCrc32.js";
import { TransferEndedError } from "./fileTransferChannel.js";
import {
    FileCallTimeoutError, FileSystemTransferrer, errorCodeOf, nameProblem, pathsFor, windowsNameProblem,
} from "./fileSystem.js";

/**
 * Unpacks an upload's zip, saved whole, into its hidden target (decisions 11, 16, 17 and 18 of the transfer plan).
 *
 * `yauzl` reads the zip through a reader whose every read is 1 gate call, so a dead drive fails within 1 call's limit,
 * and memory stays small whatever the zip's size. With `strictFileNames`, `yauzl` refuses an entry name that is
 * absolute, holds a `..` or a `\`. The checks here run on top, per entry, in the zip's order.
 *
 * What fails the whole upload, as `invalid_payload`: what `yauzl` refuses, a link, a compressed or encrypted entry, a
 * file before its folder's entry, an empty or `.` part, sizes past `bytes`, a size or CRC-32 that does not match, and,
 * for a file upload, anything but 1 file entry. The tab never writes these.
 *
 * What is skipped and listed: a name `mkdir`'s rules refuse (`invalid_name`), every entry under a skipped folder, and a
 * file whose name an earlier entry took on a disk that ignores letter case or Unicode form (`duplicate_name`). The
 * disk decides that last one: the file is created exclusive, and `EEXIST` is the answer. 2 folders that differ only by
 * case merge, as a copy onto that disk would.
 *
 * Nothing here logs a path.
 */

/** 1 gate call reads this much of the zip. */
const READ_PIECE_BYTES = 256 * 1024;
/** `unpacked_bytes` goes out each time this many more are written, and at the end. */
const UNPACKED_REPORT_EVERY_BYTES = 1024 * 1024;
/** `done` lists this many skipped entries. `skipped_count` holds them all. */
export const MAX_LISTED_SKIPPED = 20;
const STORED = 0;
const FILE_TYPE_MASK = 0o170000;
const SYMLINK_TYPE = 0o120000;
const UNIX_MODE_SHIFT = 16;
const ZIP_SEPARATOR = "/";

const MESSAGE_LINK = "The zip holds a link.";
const MESSAGE_COMPRESSED = "The zip holds a compressed or encrypted entry.";
const MESSAGE_BEFORE_FOLDER = "The zip holds an entry before its folder's entry.";
const MESSAGE_EMPTY_PART = "The zip holds an entry name with an empty part.";
const MESSAGE_PAST_BYTES = "The zip's entries hold more bytes than the upload said.";
const MESSAGE_CHECKSUM = "A file in the zip does not match its checksum.";
const MESSAGE_ONE_FILE = "A file upload holds exactly 1 file entry.";
const MESSAGE_FOLDER_SIZE = "The zip holds a folder entry with bytes.";
const MESSAGE_UNREADABLE = "The zip could not be read.";

/** The zip breaks a rule the tab follows. Fails the upload as `invalid_payload`. */
export class ZipPayloadError extends Error {}

export interface UnzipTarget {
    /** The hidden zip, saved whole. */
    zipPath: string;
    zipBytes: number;
    /** `file`: the hidden file, already created and open. `folder`: the hidden folder, already created. */
    kind: "file" | "folder";
    hiddenTarget: string;
    /** `file` only. */
    hiddenFileHandle: fs.promises.FileHandle | null;
    /** The upload's `bytes`: entry sizes past it fail. */
    declaredBytes: number;
}

export interface UnzipDependencies {
    /** Each call already limited in time by the handler's gate. */
    transferrer: FileSystemTransferrer;
    platform: NodeJS.Platform;
    /** Bytes of files written so far, cumulative, every 1 MB and at the end. */
    onUnpacked(bytesWritten: number): void;
    /** Throws once the tab has closed the channel, which stops the unpack. Checked before each entry and piece. */
    stopIfCancelled(): void;
}

export interface UnzipResult {
    skippedCount: number;
    /** The first {@link MAX_LISTED_SKIPPED}. */
    skipped: FileSkippedEntry[];
}

/** The zip's reads, each 1 gate call. */
class GatedZipReader extends yauzl.RandomAccessReader {
    constructor(private readonly handle: fs.promises.FileHandle, private readonly transferrer: FileSystemTransferrer) {
        super();
    }

    override _readStreamForRange(start: number, end: number): Readable {
        let position = start;
        const { handle, transferrer } = this;
        return new Readable({
            read() {
                if (position >= end) {
                    this.push(null);
                    return;
                }
                const length = Math.min(READ_PIECE_BYTES, end - position);
                // A buffer per read: a read abandoned at its time limit can still fill its buffer later.
                const buffer = Buffer.allocUnsafe(length);
                transferrer.readAt(handle, buffer, length, position).then((bytesRead) => {
                    if (bytesRead === 0) {
                        this.destroy(new ZipPayloadError(MESSAGE_UNREADABLE));
                        return;
                    }
                    position += bytesRead;
                    this.push(buffer.subarray(0, bytesRead));
                }, (err: unknown) => this.destroy(err instanceof Error ? err : new Error(String(err))));
            },
        });
    }
}

/** What 1 unpack keeps track of. */
interface UnzipState {
    target: UnzipTarget;
    dependencies: UnzipDependencies;
    paths: path.PlatformPath;
    /** Entry paths of the folders made or merged, so a later entry can find its folder. */
    folders: Set<string>;
    /** Entry paths of the folders skipped, with why: everything under them is skipped too, for the same reason. */
    skippedFolders: Map<string, string>;
    /** Each entry made, by its name folded as a case-insensitive disk might, to name `same_as`. */
    madeByFoldedName: Map<string, string>;
    entryBytes: number;
    writtenBytes: number;
    reportedBytes: number;
    fileEntries: number;
    result: UnzipResult;
}

/**
 * Unpacks the hidden zip into the hidden target. Returns what was skipped. Throws a {@link ZipPayloadError} for a zip
 * that breaks a rule, or a filesystem call's failure. Either way, the caller deletes the hidden zip and target.
 */
export async function unpackUpload(target: UnzipTarget, dependencies: UnzipDependencies): Promise<UnzipResult> {
    const { transferrer } = dependencies;
    const handle = await transferrer.openToRead(target.zipPath);
    try {
        const zipFile = await openZip(handle, target.zipBytes, transferrer);
        // An error after the iterator stops listening must not end the process.
        zipFile.on("error", () => undefined);
        const state: UnzipState = {
            target, dependencies, paths: pathsFor(dependencies.platform), folders: new Set([""]),
            skippedFolders: new Map(), madeByFoldedName: new Map(), entryBytes: 0, writtenBytes: 0, reportedBytes: 0,
            fileEntries: 0, result: { skippedCount: 0, skipped: [] },
        };
        try {
            for await (const entry of zipFile.eachEntry()) {
                dependencies.stopIfCancelled();
                await unpackEntry(zipFile, entry, state);
            }
        } catch (err) {
            throw asPayloadError(err);
        } finally {
            zipFile.close();
        }
        if (target.kind === "file" && state.fileEntries !== 1) {
            throw new ZipPayloadError(MESSAGE_ONE_FILE);
        }
        dependencies.onUnpacked(state.writtenBytes);
        return state.result;
    } finally {
        await transferrer.close(handle).catch(() => undefined);
    }
}

async function openZip(handle: fs.promises.FileHandle, zipBytes: number,
                       transferrer: FileSystemTransferrer): Promise<yauzl.ZipFile> {
    try {
        return await yauzl.fromRandomAccessReaderPromise(new GatedZipReader(handle, transferrer), zipBytes,
            { lazyEntries: true, strictFileNames: true, autoClose: false, decodeStrings: true });
    } catch (err) {
        throw asPayloadError(err);
    }
}

/**
 * A filesystem call's failure, and the tab's cancel, stay as they are, so the right answer follows. Anything else
 * `yauzl` or a stream threw is a zip that breaks a rule.
 */
function asPayloadError(err: unknown): Error {
    if (err instanceof ZipPayloadError || err instanceof FileCallTimeoutError || err instanceof TransferEndedError
        || errorCodeOf(err) !== undefined) {
        return err as Error;
    }
    return new ZipPayloadError(err instanceof Error ? `${MESSAGE_UNREADABLE} ${err.message}` : MESSAGE_UNREADABLE);
}

async function unpackEntry(zipFile: yauzl.ZipFile, entry: yauzl.Entry, state: UnzipState): Promise<void> {
    const isFolder = entry.fileName.endsWith(ZIP_SEPARATOR);
    checkEntry(entry, isFolder, state);
    if (state.target.kind === "file") {
        // The 1 entry fills the hidden file. Its own name is the tab's, and the target's name was checked already.
        await writeFile(zipFile, entry, entry.fileName, [], state);
        return;
    }
    const entryPath = isFolder ? entry.fileName.slice(0, -1) : entry.fileName;
    const parts = entryPath.split(ZIP_SEPARATOR);
    if (parts.some((part) => part.length === 0 || part === ".")) {
        throw new ZipPayloadError(MESSAGE_EMPTY_PART);
    }
    const folder = parts.slice(0, -1).join(ZIP_SEPARATOR);
    const name = parts[parts.length - 1];
    const folderSkippedFor = state.skippedFolders.get(folder);
    if (folderSkippedFor !== undefined) {
        skip(state, entryPath, isFolder, { path: entryPath, code: folderSkippedFor });
        return;
    }
    if (!state.folders.has(folder)) {
        throw new ZipPayloadError(MESSAGE_BEFORE_FOLDER);
    }
    const nameIssue = nameProblem(name, state.dependencies.platform)
        ?? (state.dependencies.platform === "win32" ? windowsNameProblem(name, "A name") : null);
    if (nameIssue) {
        skip(state, entryPath, isFolder, { path: entryPath, code: ERROR_INVALID_NAME });
        return;
    }
    if (isFolder) {
        await makeFolder(entryPath, parts, state);
    } else {
        await writeFile(zipFile, entry, entryPath, parts, state);
    }
}

/** The rules every entry follows, before anything is written for it. */
function checkEntry(entry: yauzl.Entry, isFolder: boolean, state: UnzipState): void {
    if (((entry.externalFileAttributes >>> UNIX_MODE_SHIFT) & FILE_TYPE_MASK) === SYMLINK_TYPE) {
        throw new ZipPayloadError(MESSAGE_LINK);
    }
    if (entry.compressionMethod !== STORED || entry.isEncrypted()) {
        throw new ZipPayloadError(MESSAGE_COMPRESSED);
    }
    if (isFolder && entry.uncompressedSize !== 0) {
        throw new ZipPayloadError(MESSAGE_FOLDER_SIZE);
    }
    state.entryBytes += entry.uncompressedSize;
    if (state.entryBytes > state.target.declaredBytes) {
        throw new ZipPayloadError(MESSAGE_PAST_BYTES);
    }
    if (state.target.kind === "file" && (isFolder || entry.fileName.includes(ZIP_SEPARATOR)
        || state.fileEntries > 0)) {
        throw new ZipPayloadError(MESSAGE_ONE_FILE);
    }
}

function skip(state: UnzipState, entryPath: string, isFolder: boolean, skipped: FileSkippedEntry): void {
    if (isFolder) {
        state.skippedFolders.set(entryPath, skipped.code);
    }
    state.result.skippedCount += 1;
    if (state.result.skipped.length < MAX_LISTED_SKIPPED) {
        state.result.skipped.push(skipped);
    }
}

/** Under the hidden target, part by part with the device's own separator. */
function diskPath(parts: string[], state: UnzipState): string {
    return state.paths.join(state.target.hiddenTarget, ...parts);
}

/** `photos/a.txt` as a disk that ignores letter case and Unicode form sees it. */
function folded(entryPath: string): string {
    return entryPath.normalize("NFC").toLowerCase();
}

async function makeFolder(entryPath: string, parts: string[], state: UnzipState): Promise<void> {
    const { transferrer } = state.dependencies;
    const target = diskPath(parts, state);
    try {
        await transferrer.mkdir(target);
    } catch (err) {
        if (errorCodeOf(err) !== "EEXIST") {
            throw err;
        }
        // `A/` then `a/` merge. A file that took the name skips the folder and everything in it.
        if (!(await transferrer.lstat(target)).isDirectory()) {
            skip(state, entryPath, true, duplicate(entryPath, state));
            return;
        }
    }
    state.folders.add(entryPath);
    state.madeByFoldedName.set(folded(entryPath), entryPath);
}

function duplicate(entryPath: string, state: UnzipState): FileSkippedEntry {
    const sameAs = state.madeByFoldedName.get(folded(entryPath));
    return sameAs === undefined || sameAs === entryPath
        ? { path: entryPath, code: ERROR_DUPLICATE_NAME }
        : { path: entryPath, code: ERROR_DUPLICATE_NAME, same_as: sameAs };
}

async function writeFile(zipFile: yauzl.ZipFile, entry: yauzl.Entry, entryPath: string, parts: string[],
                         state: UnzipState): Promise<void> {
    const { transferrer } = state.dependencies;
    state.fileEntries += 1;
    let handle = state.target.hiddenFileHandle;
    const ownsHandle = handle === null;
    if (handle === null) {
        try {
            handle = await transferrer.createUploadedFile(diskPath(parts, state));
        } catch (err) {
            if (errorCodeOf(err) === "EEXIST") {
                skip(state, entryPath, false, duplicate(entryPath, state));
                return;
            }
            throw err;
        }
    }
    state.madeByFoldedName.set(folded(entryPath), entryPath);
    try {
        await copyEntryBytes(zipFile, entry, handle, state);
        if (ownsHandle) {
            // A close that fails can mean the bytes never reached the disk.
            await transferrer.close(handle);
        }
    } catch (err) {
        if (ownsHandle) {
            await transferrer.close(handle).catch(() => undefined);
        }
        throw err;
    }
}

/** The entry's bytes into `handle`, its CRC-32 checked. `yauzl` checks the byte count. */
async function copyEntryBytes(zipFile: yauzl.ZipFile, entry: yauzl.Entry, handle: fs.promises.FileHandle,
                              state: UnzipState): Promise<void> {
    const { transferrer, onUnpacked, stopIfCancelled } = state.dependencies;
    const stream = await zipFile.openReadStreamPromise(entry);
    let checksum = 0;
    try {
        for await (const piece of stream) {
            const bytes = piece as Buffer;
            checksum = crc32(bytes, checksum);
            await transferrer.write(handle, bytes, bytes.length);
            stopIfCancelled();
            state.writtenBytes += bytes.length;
            if (state.writtenBytes - state.reportedBytes >= UNPACKED_REPORT_EVERY_BYTES) {
                state.reportedBytes = state.writtenBytes;
                onUnpacked(state.writtenBytes);
            }
        }
    } finally {
        stream.destroy();
    }
    if (checksum !== entry.crc32) {
        throw new ZipPayloadError(MESSAGE_CHECKSUM);
    }
}

/** The answer for a zip that breaks a rule. */
export function payloadFailure(err: ZipPayloadError): FileFailure {
    return { code: ERROR_INVALID_PAYLOAD, message: err.message };
}
