import fs from "fs";
import path from "path";
import {
    ERROR_FILE_CHANGED, ERROR_FILE_TIMEOUT, ERROR_INVALID_PATH, ERROR_INVALID_PAYLOAD, ERROR_SPECIAL_FILE,
    FileDownloadAnswer, FileDownloadRequest, FileError, FileFailure, fileError,
} from "./file_schema.js";
import { RequestRefusal, copyFailure, isSpecial, refusalOf } from "./fileCopy.js";
import {
    FileCallTimeoutError, FileSystemTransferrer, ResolvedItem, epochSeconds, errorCodeOf, isRoot, pathProblem,
    pathsFor, resolvedItem,
} from "./fileSystem.js";
import { FileTransferChannel, TransferEndedError } from "./fileTransferChannel.js";
import { FileChangedError, ZipItem, ZipWriter, zipNameProblem } from "./fileZipWriter.js";

/**
 * `file/download`: 1 zip of 1 or more items, streamed on the transfer's data channel (decisions 5 and 14 of the
 * transfer plan). The bytes never pass through the dashboard.
 *
 * 2 steps. {@link prepareDownload} runs before the answer: the path rules for each path, every path in 1 folder, a
 * socket, pipe or device file refused, and the right to read. 1 file opens there, so a refusal comes in the answer, and
 * its size and modified time go in it. {@link runDownload} runs once the tab opens the channel: a folder or several
 * items are walked and counted, `total` goes first, then the zip, then `done`.
 *
 * A selected link downloads what it points at. Inside a folder, a link, a socket, a pipe, a device file and anything
 * the agent's user cannot read are left out, and `done` counts them as `skipped`. Entries are named from the folder
 * the paths are in: `a.mp4`, `clips/1.mp4`. Reads reach what the terminal reaches: no path is protected from a read.
 *
 * Nothing here logs a path.
 */

const ZIP_EXTENSION = ".zip";
/** The zip's name for several items at a disk's root, which has no name. */
const ROOT_ZIP_NAME = "files";
const ZIP_NAME_SEPARATOR = "/";

const MESSAGE_ONE_FOLDER = "Every path must be in 1 folder.";
const MESSAGE_LISTED_TWICE = "A path is listed twice.";
const MESSAGE_ROOT = "A drive or filesystem root cannot be downloaded.";
const MESSAGE_SPECIAL = "This is a socket, pipe or device file. Pinggy cannot download it.";
const MESSAGE_DOWNLOAD_FAILED = "The download stopped.";

export interface DownloadDependencies {
    /** Each call already limited in time by the handler's gate. */
    transferrer: FileSystemTransferrer;
    platform: NodeJS.Platform;
}

/** 1 path of the request, resolved, with what it points at. */
interface DownloadSource extends ResolvedItem {
    /** `stat`, so a link is what it points at. */
    stats: fs.BigIntStats;
}

/** A request that passed every check. */
export interface PreparedDownload {
    /** The answer without `transfer_id` and `window_bytes`, which the handler adds. */
    answer: Omit<FileDownloadAnswer, "transfer_id" | "window_bytes">;
    sources: DownloadSource[];
    /** 1 file, opened at the check. Null for a folder or several items. */
    singleFile: ZipItem | null;
}

/** What a folder walk found. */
interface DownloadWalk {
    items: ZipItem[];
    files: number;
    bytes: number;
    /** Links, sockets, pipes, device files and unreadable entries, left out. */
    skipped: number;
}

/** Checks the request. Never throws: every refusal is an error answer, and nothing is held after one. */
export async function prepareDownload(request: FileDownloadRequest, dependencies: DownloadDependencies):
    Promise<PreparedDownload | FileError> {
    try {
        return await checkedDownload(request, dependencies);
    } catch (err) {
        return refusalOf(err);
    }
}

async function checkedDownload(request: FileDownloadRequest,
                               dependencies: DownloadDependencies): Promise<PreparedDownload> {
    const paths = pathsFor(dependencies.platform);
    const resolved = resolvedPaths(request.paths, paths);
    const sources: DownloadSource[] = [];
    for (const item of resolved) {
        sources.push({ ...item, stats: await readableStats(item.path, dependencies) });
    }
    const only = sources.length === 1 ? sources[0] : null;
    if (only && only.stats.isFile()) {
        const handle = await openOrRefuse(only.path, dependencies.transferrer);
        return {
            answer: {
                name: only.name + ZIP_EXTENSION, size: Number(only.stats.size),
                modified_at: epochSeconds(Number(only.stats.mtimeMs)),
            },
            sources,
            singleFile: { name: only.name, source: only.path, stats: only.stats, openHandle: handle },
        };
    }
    return { answer: { name: zipName(sources, paths) }, sources, singleFile: null };
}

/** Each path by the path rules, resolved. Every path in 1 folder, none twice, no root. */
function resolvedPaths(requested: string[], paths: path.PlatformPath): ResolvedItem[] {
    const resolved = requested.map((one) => {
        const issue = pathProblem(one, paths);
        if (issue) {
            throw new RequestRefusal(fileError(ERROR_INVALID_PATH, issue));
        }
        const item = resolvedItem(one, paths);
        if (isRoot(item.path, paths)) {
            throw new RequestRefusal(fileError(ERROR_INVALID_PATH, MESSAGE_ROOT));
        }
        return item;
    });
    if (resolved.some((item) => item.parent !== resolved[0].parent)) {
        throw new RequestRefusal(fileError(ERROR_INVALID_PAYLOAD, MESSAGE_ONE_FOLDER));
    }
    if (new Set(resolved.map((item) => item.path)).size !== resolved.length) {
        throw new RequestRefusal(fileError(ERROR_INVALID_PAYLOAD, MESSAGE_LISTED_TWICE));
    }
    return resolved;
}

/** `stat` of a selected path, which follows a link. A socket, pipe or device file, or 1 the agent cannot read, refuses. */
async function readableStats(target: string, dependencies: DownloadDependencies): Promise<fs.BigIntStats> {
    const { transferrer, platform } = dependencies;
    let stats: fs.BigIntStats;
    try {
        stats = await transferrer.stat(target);
    } catch (err) {
        throw new RequestRefusal({ error: copyFailure(err, MESSAGE_DOWNLOAD_FAILED) });
    }
    if (isSpecial(stats)) {
        throw new RequestRefusal(fileError(ERROR_SPECIAL_FILE, MESSAGE_SPECIAL));
    }
    // Windows answers access by the read-only bit alone, so a folder there is opened by the walk instead.
    const mode = stats.isDirectory() && platform !== "win32"
        ? fs.constants.R_OK | fs.constants.X_OK : fs.constants.R_OK;
    try {
        await transferrer.access(target, mode);
    } catch (err) {
        throw new RequestRefusal({ error: copyFailure(err, MESSAGE_DOWNLOAD_FAILED) });
    }
    return stats;
}

async function openOrRefuse(target: string, transferrer: FileSystemTransferrer): Promise<fs.promises.FileHandle> {
    try {
        return await transferrer.openToRead(target);
    } catch (err) {
        throw new RequestRefusal({ error: copyFailure(err, MESSAGE_DOWNLOAD_FAILED) });
    }
}

/** 1 item: its name plus `.zip`. Several: their folder's name, or `files` at a disk's root. */
function zipName(sources: DownloadSource[], paths: path.PlatformPath): string {
    if (sources.length === 1) {
        return sources[0].name + ZIP_EXTENSION;
    }
    const folder = sources[0].parent;
    return (isRoot(folder, paths) ? ROOT_ZIP_NAME : paths.basename(folder)) + ZIP_EXTENSION;
}

/** Closes the file opened at the check: no channel came, or the run ended. */
export async function releaseDownload(prepared: PreparedDownload, transferrer: FileSystemTransferrer): Promise<void> {
    const handle = prepared.singleFile?.openHandle;
    if (handle) {
        await transferrer.close(handle).catch(() => undefined);
    }
}

/**
 * Streams the zip on `channel`, then waits for the tab's last ack or its close. Never throws: a failure goes to the tab
 * as `error`, and a channel the tab closed ends the read. Returns the failure's code, or null when done, for the log.
 */
export async function runDownload(prepared: PreparedDownload, channel: FileTransferChannel,
                                  dependencies: DownloadDependencies): Promise<string | null> {
    let zip: ZipWriter | null = null;
    channel.onEnd(() => zip?.destroy());
    try {
        let items: ZipItem[];
        let skipped = 0;
        if (prepared.singleFile) {
            items = [prepared.singleFile];
        } else {
            const walk = await walkSources(prepared.sources, dependencies);
            items = walk.items;
            skipped = walk.skipped;
            channel.sendMessage({ total: { files: walk.files, bytes: walk.bytes } });
        }
        zip = new ZipWriter(items, dependencies.transferrer);
        for await (const piece of zip.pieces()) {
            await channel.send(piece);
        }
        channel.sendMessage({ done: prepared.singleFile ? { bytes: channel.bytesSent }
            : { bytes: channel.bytesSent, skipped } });
        await channel.allAcked().catch(() => undefined);
        channel.close();
        return null;
    } catch (err) {
        zip?.destroy();
        await releaseDownload(prepared, dependencies.transferrer);
        return endWith(err, channel);
    }
}

/** Sends the failure and closes, unless the channel ended already. Returns the code for the log. */
function endWith(err: unknown, channel: FileTransferChannel): string {
    if (err instanceof TransferEndedError) {
        return err.failure?.code ?? "closed";
    }
    const failure = downloadFailure(err);
    channel.fail(failure);
    return failure.code;
}

export function downloadFailure(err: unknown): FileFailure {
    if (err instanceof FileChangedError) {
        return { code: ERROR_FILE_CHANGED, message: err.message };
    }
    if (err instanceof FileCallTimeoutError) {
        return { code: ERROR_FILE_TIMEOUT, message: err.message };
    }
    return copyFailure(err, MESSAGE_DOWNLOAD_FAILED);
}

/** Every entry the zip holds, folders before what is in them, each folder's entries by name. */
async function walkSources(sources: DownloadSource[], dependencies: DownloadDependencies): Promise<DownloadWalk> {
    const walk: DownloadWalk = { items: [], files: 0, bytes: 0, skipped: 0 };
    for (const source of sources) {
        if (zipNameProblem(source.name)) {
            walk.skipped += 1;
        } else if (source.stats.isDirectory()) {
            await walkFolder(source.path, source.name, source.stats, walk, dependencies);
        } else {
            addFile(source.path, source.name, source.stats, walk);
        }
    }
    return walk;
}

async function walkFolder(folder: string, zipName: string, stats: fs.BigIntStats, walk: DownloadWalk,
                          dependencies: DownloadDependencies): Promise<void> {
    const { transferrer, platform } = dependencies;
    let children: string[];
    try {
        children = await transferrer.readdir(folder);
    } catch (err) {
        throwIfTimeout(err);
        walk.skipped += 1;
        return;
    }
    walk.items.push({ name: zipName, source: folder, stats });
    const paths = pathsFor(platform);
    for (const child of children.sort()) {
        if (zipNameProblem(child)) {
            walk.skipped += 1;
            continue;
        }
        const childPath = paths.join(folder, child);
        const childName = zipName + ZIP_NAME_SEPARATOR + child;
        const childStats = await lstatOrSkip(childPath, walk, transferrer);
        if (childStats === null) {
            continue;
        }
        if (childStats.isDirectory()) {
            await walkFolder(childPath, childName, childStats, walk, dependencies);
        } else if (childStats.isFile() && await canRead(childPath, transferrer)) {
            addFile(childPath, childName, childStats, walk);
        } else {
            walk.skipped += 1;
        }
    }
}

function addFile(source: string, name: string, stats: fs.BigIntStats, walk: DownloadWalk): void {
    walk.items.push({ name, source, stats });
    walk.files += 1;
    walk.bytes += Number(stats.size);
}

/** `lstat`, or null. A child gone since `readdir` is nothing. Any other failure is skipped. A timeout is thrown. */
async function lstatOrSkip(target: string, walk: DownloadWalk,
                           transferrer: FileSystemTransferrer): Promise<fs.BigIntStats | null> {
    try {
        return await transferrer.lstat(target);
    } catch (err) {
        throwIfTimeout(err);
        if (errorCodeOf(err) !== "ENOENT") {
            walk.skipped += 1;
        }
        return null;
    }
}

async function canRead(target: string, transferrer: FileSystemTransferrer): Promise<boolean> {
    try {
        await transferrer.access(target, fs.constants.R_OK);
        return true;
    } catch (err) {
        throwIfTimeout(err);
        return false;
    }
}

/** A walk that cannot read the disk must not pass a smaller total as the whole. */
function throwIfTimeout(err: unknown): void {
    if (err instanceof FileCallTimeoutError) {
        throw err;
    }
}
