import fs from "fs";
import path from "path";
import {
    ERROR_FILE_EXISTS, ERROR_FILE_TIMEOUT, ERROR_INVALID_PATH, ERROR_PROTECTED_PATH,
    FileError, FileFailure, FileUploadRequest, UPLOAD_KIND_FILE, fileError,
} from "./file_schema.js";
import {
    CopyDependencies, MAX_KEEP_BOTH_NUMBER, RequestRefusal, checkTargetName, copyFailure, folderStats, hiddenName,
    keepBothName, lstatOrNull, protectedRefusal, readProtectedFolders, refusalOf, removalGuard,
} from "./fileCopy.js";
import { PromisedSpace, SpacePromise } from "./filePromisedSpace.js";
import {
    FileCallTimeoutError, FileSystemTransferrer, MESSAGE_NAME_TAKEN, ResolvedItem, isRoot, pathProblem, pathsFor,
    resolvedItem,
} from "./fileSystem.js";
import { FileTransferChannel, TransferEndedError } from "./fileTransferChannel.js";
import { ZipPayloadError, payloadFailure, unpackUpload } from "./fileUnzip.js";

/**
 * `file/upload`: 1 zip from the tab, saved beside the target, then unpacked and renamed into place (decisions 6, 11,
 * 17, 18 and 20 of the transfer plan). The bytes never pass through the dashboard.
 *
 * 2 steps. {@link prepareUpload} runs before the answer: the path rules, the target's name, its folder, the protected
 * names for a file, the free space less what running uploads were promised, and the 2 hidden items, made exclusive in
 * the target's folder: the zip, `.photos.pinggy-ft-6b1f0c2e.zip`, and the target, `.photos.pinggy-ft-6b1f0c2e`. A
 * refusal there holds nothing. {@link runUpload} runs once the tab opens the channel: the zip's bytes into the hidden
 * zip, acked as they are written, then the unpack, then the hidden target renamed onto its name, or onto the first free
 * name, `photos (1)`, as copy's Keep both picks it. Nothing on the device changes before that rename.
 *
 * An upload never overwrites. A failure, a closed channel or 60 s of silence deletes the hidden zip and target.
 *
 * Nothing here logs a path.
 */

const HIDDEN_TRANSFER_MARK = "ft";
/** The hidden names carry this many hex characters of the transfer id. */
const HIDDEN_ID_CHARACTERS = 8;
const TRANSFER_ID_PREFIX_LENGTH = "ft-".length;
const ZIP_EXTENSION = ".zip";

const MESSAGE_ROOT = "A drive or filesystem root cannot be an upload's target.";
const MESSAGE_PAST_ZIP_BYTES = "The browser sent more bytes than zip_bytes.";
const MESSAGE_UPLOAD_FAILED = "The upload stopped.";
const MESSAGE_PROTECTED = "Pinggy needs this name. Upload under another name.";

export interface UploadDependencies extends CopyDependencies {
    /** Each call already limited in time by the handler's gate. */
    transferrer: FileSystemTransferrer;
    promisedSpace: PromisedSpace;
}

/** A request that passed every check, with its hidden items made and its space promised. */
export interface PreparedUpload {
    request: FileUploadRequest;
    /** The folder the upload lands in. */
    folder: string;
    targetName: string;
    hiddenZip: string;
    hiddenTarget: string;
    /** The hidden zip, open to write. */
    zipHandle: fs.promises.FileHandle;
    /** A file upload's hidden file, open to write. Null for a folder. */
    fileHandle: fs.promises.FileHandle | null;
    promise: SpacePromise;
}

/** What an upload ended with, for the log: null when done, else the failure's code. */
export type UploadOutcome = string | null;

/**
 * Checks the request, promises its space and makes its hidden items. Never throws: every refusal is an error answer,
 * and a refusal holds nothing.
 */
export async function prepareUpload(request: FileUploadRequest, transferId: string,
                                    dependencies: UploadDependencies): Promise<PreparedUpload | FileError> {
    let promise: SpacePromise | null = null;
    try {
        const { target, folderDevice } = await checkedTarget(request, dependencies);
        const freeBytes = await dependencies.transferrer.freeBytes(target.parent).catch(() => null);
        const promised = dependencies.promisedSpace.promise({
            device: folderDevice, zipBytes: request.zip_bytes, fileBytes: request.bytes, freeBytes,
        });
        if ("error" in promised) {
            return promised;
        }
        promise = promised;
        return await withHiddenItems(request, target, transferId, promised, dependencies);
    } catch (err) {
        promise?.release();
        return refusalOf(err);
    }
}

/** The target by the path rules and `mkdir`'s name rules, its folder a folder, and, for a file, no protected name. */
async function checkedTarget(request: FileUploadRequest, dependencies: UploadDependencies):
    Promise<{ target: ResolvedItem; folderDevice: bigint }> {
    const paths = pathsFor(dependencies.platform);
    const issue = pathProblem(request.path, paths);
    if (issue) {
        throw new RequestRefusal(fileError(ERROR_INVALID_PATH, issue));
    }
    const target = resolvedItem(request.path, paths);
    if (isRoot(target.path, paths)) {
        throw new RequestRefusal(fileError(ERROR_INVALID_PATH, MESSAGE_ROOT));
    }
    checkTargetName(target.name, dependencies.platform);
    const folder = await folderStats(target.parent, dependencies.transferrer);
    if (request.kind === UPLOAD_KIND_FILE) {
        await refuseProtectedFile(target, folder, dependencies);
    }
    return { target, folderDevice: folder.dev };
}

/**
 * A file upload into the config folder, or onto a name `delete` protects, such as the `pinggy` binary. The upload would
 * land under a free name and change nothing, but a second `pinggy` beside the first is never what was meant.
 */
async function refuseProtectedFile(target: ResolvedItem, folder: fs.BigIntStats,
                                   dependencies: UploadDependencies): Promise<void> {
    const guard = await removalGuard(target.parent, folder, await readProtectedFolders(dependencies), dependencies);
    if (guard.insideConfigFolder) {
        throw new RequestRefusal(fileError(ERROR_PROTECTED_PATH, MESSAGE_PROTECTED));
    }
    const existing = await lstatOrNull(target.path, dependencies.transferrer);
    const refusal = existing === null ? null : protectedRefusal(existing, folder.dev, guard, MESSAGE_PROTECTED);
    if (refusal?.code === ERROR_PROTECTED_PATH) {
        throw new RequestRefusal(fileError(ERROR_PROTECTED_PATH, MESSAGE_PROTECTED));
    }
}

/** Both hidden items, made exclusive. A failure removes what was made and refuses. */
async function withHiddenItems(request: FileUploadRequest, target: ResolvedItem, transferId: string,
                               promise: SpacePromise, dependencies: UploadDependencies): Promise<PreparedUpload> {
    const { transferrer } = dependencies;
    const paths = pathsFor(dependencies.platform);
    const suffix = transferId.slice(TRANSFER_ID_PREFIX_LENGTH, TRANSFER_ID_PREFIX_LENGTH + HIDDEN_ID_CHARACTERS);
    const hiddenTarget = paths.join(target.parent, hiddenName(target.name, HIDDEN_TRANSFER_MARK, suffix));
    const hiddenZip = paths.join(target.parent, hiddenName(target.name, HIDDEN_TRANSFER_MARK, suffix + ZIP_EXTENSION));
    const zipHandle = await createOrRefuse(() => transferrer.createFile(hiddenZip));
    let fileHandle: fs.promises.FileHandle | null = null;
    try {
        if (request.kind === UPLOAD_KIND_FILE) {
            fileHandle = await createOrRefuse(() => transferrer.createUploadedFile(hiddenTarget));
        } else {
            await createOrRefuse(() => transferrer.mkdir(hiddenTarget));
        }
    } catch (err) {
        await transferrer.close(zipHandle).catch(() => undefined);
        await transferrer.unlink(hiddenZip).catch(() => undefined);
        throw err;
    }
    return {
        request, folder: target.parent, targetName: target.name, hiddenZip, hiddenTarget, zipHandle, fileHandle,
        promise,
    };
}

async function createOrRefuse<T>(create: () => Promise<T>): Promise<T> {
    try {
        return await create();
    } catch (err) {
        if (err instanceof FileCallTimeoutError) {
            throw err;
        }
        throw new RequestRefusal({ error: copyFailure(err, MESSAGE_UPLOAD_FAILED) });
    }
}

/**
 * Receives, unpacks and places the upload, then sends `done` and closes. Never throws: a failure deletes the hidden
 * items and goes to the tab as `error`, and a channel the tab closed only deletes them.
 */
export async function runUpload(prepared: PreparedUpload, channel: FileTransferChannel,
                                dependencies: UploadDependencies): Promise<UploadOutcome> {
    const { transferrer } = dependencies;
    let unpackedBefore = 0;
    try {
        await receiveZip(prepared, channel, transferrer);
        await transferrer.close(prepared.zipHandle);
        const unpacked = await unpackUpload({
            zipPath: prepared.hiddenZip, zipBytes: prepared.request.zip_bytes, kind: prepared.request.kind,
            hiddenTarget: prepared.hiddenTarget, hiddenFileHandle: prepared.fileHandle,
            declaredBytes: prepared.request.bytes,
        }, {
            transferrer, platform: dependencies.platform,
            onUnpacked: (bytesWritten) => {
                // Unpacked bytes have left the disk's free count, so the promise drops by them.
                prepared.promise.wrote(bytesWritten - unpackedBefore);
                unpackedBefore = bytesWritten;
                channel.sendMessage({ unpacked_bytes: bytesWritten });
            },
            stopIfCancelled: () => channel.throwIfEnded(),
        });
        if (prepared.fileHandle) {
            const handle = prepared.fileHandle;
            prepared.fileHandle = null;
            await transferrer.close(handle);
        }
        channel.throwIfEnded();
        await transferrer.unlink(prepared.hiddenZip);
        const placedAt = await placeUnderFreeName(prepared, dependencies);
        channel.sendMessage({
            done: { path: placedAt, skipped_count: unpacked.skippedCount, skipped: unpacked.skipped },
        });
        channel.close();
        return null;
    } catch (err) {
        await discardUpload(prepared, dependencies);
        return endWith(err, channel);
    } finally {
        prepared.promise.release();
    }
}

/**
 * The zip's bytes into the hidden zip, in order, each written before it is acked. Resolves at `zip_bytes`. Rejects
 * when the channel ends, a write fails, or a byte past `zip_bytes` arrives.
 */
function receiveZip(prepared: PreparedUpload, channel: FileTransferChannel,
                    transferrer: FileSystemTransferrer): Promise<void> {
    const zipBytes = prepared.request.zip_bytes;
    return new Promise((resolve, reject) => {
        const queue: Buffer[] = [];
        let receivedBytes = 0;
        let writtenBytes = 0;
        let writing = false;
        let failed = false;
        const failWith = (err: unknown) => {
            if (!failed) {
                failed = true;
                reject(err);
            }
        };
        const writeQueued = async () => {
            if (writing || failed) {
                return;
            }
            writing = true;
            try {
                while (queue.length > 0 && !failed) {
                    const piece = queue.shift()!;
                    await transferrer.write(prepared.zipHandle, piece, piece.length);
                    writtenBytes += piece.length;
                    prepared.promise.wrote(piece.length);
                    channel.stored(writtenBytes);
                }
            } catch (err) {
                failWith(err);
            } finally {
                writing = false;
            }
            if (writtenBytes === zipBytes && !failed) {
                resolve();
            }
        };
        channel.onEnd(failWith);
        channel.receiveBytes(zipBytes, (piece) => {
            receivedBytes += piece.length;
            if (receivedBytes > zipBytes) {
                failWith(new ZipPayloadError(MESSAGE_PAST_ZIP_BYTES));
                return;
            }
            queue.push(piece);
            void writeQueued();
        });
        if (zipBytes === 0) {
            resolve();
        }
    });
}

/**
 * Renames the hidden target onto its name, or `name (1).ext`, `name (2).ext` and so on: the first free name, as copy's
 * Keep both picks it. Returns the path it landed at.
 */
async function placeUnderFreeName(prepared: PreparedUpload, dependencies: UploadDependencies): Promise<string> {
    const { transferrer } = dependencies;
    const paths = pathsFor(dependencies.platform);
    const isFolder = prepared.request.kind !== UPLOAD_KIND_FILE;
    for (let number = 0; number <= MAX_KEEP_BOTH_NUMBER; number++) {
        const name = number === 0 ? prepared.targetName : keepBothName(prepared.targetName, isFolder, number);
        const candidate = paths.join(prepared.folder, name);
        if (await lstatOrNull(candidate, transferrer) === null) {
            await transferrer.rename(prepared.hiddenTarget, candidate);
            return candidate;
        }
    }
    throw new RequestRefusal(fileError(ERROR_FILE_EXISTS, MESSAGE_NAME_TAKEN));
}

/** Closes and deletes both hidden items. Frees nothing else: the caller releases the promise. */
export async function discardUpload(prepared: PreparedUpload, dependencies: UploadDependencies): Promise<void> {
    const { transferrer } = dependencies;
    const handles = [prepared.zipHandle, prepared.fileHandle];
    prepared.fileHandle = null;
    for (const handle of handles) {
        if (handle) {
            await transferrer.close(handle).catch(() => undefined);
        }
    }
    await transferrer.unlink(prepared.hiddenZip).catch(() => undefined);
    await removeOwnTree(prepared.hiddenTarget, transferrer, pathsFor(dependencies.platform));
}

/**
 * The hidden target and what the unpack put in it. It holds only what this upload made, so no protected folder is read.
 * A failure leaves the rest, as an agent stop would.
 */
async function removeOwnTree(target: string, transferrer: FileSystemTransferrer,
                             paths: path.PlatformPath): Promise<void> {
    try {
        const stats = await transferrer.lstat(target);
        if (stats.isDirectory()) {
            for (const child of await transferrer.readdir(target)) {
                await removeOwnTree(paths.join(target, child), transferrer, paths);
            }
            await transferrer.rmdir(target);
        } else {
            await transferrer.unlink(target);
        }
    } catch {
        // Gone already, or the drive stopped answering: the hidden item stays.
    }
}

function endWith(err: unknown, channel: FileTransferChannel): string {
    if (err instanceof TransferEndedError) {
        return err.failure?.code ?? "closed";
    }
    const failure = uploadFailure(err);
    channel.fail(failure);
    return failure.code;
}

export function uploadFailure(err: unknown): FileFailure {
    if (err instanceof ZipPayloadError) {
        return payloadFailure(err);
    }
    if (err instanceof RequestRefusal) {
        return err.refusal.error;
    }
    if (err instanceof FileCallTimeoutError) {
        return { code: ERROR_FILE_TIMEOUT, message: err.message };
    }
    return copyFailure(err, MESSAGE_UPLOAD_FAILED);
}
