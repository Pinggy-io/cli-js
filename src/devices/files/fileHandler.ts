import { logger } from "../../logger.js";
import { Envelope, event, response } from "../envelope.js";
import {
    CHANNEL_FILE, ERROR_FILE_ACCESS_OFF, ERROR_FILE_BUSY, ERROR_FILE_MANAGER_DISABLED, ERROR_FILE_OPERATION_FAILED,
    ERROR_FILE_TIMEOUT, ERROR_FILE_TRANSFER_DISABLED, ERROR_INVALID_PAYLOAD,
    ERROR_UNSUPPORTED_OP, FileCopyRequest, FileCopyRequestSchema, FileCopyResult, FileDeleteRequest,
    FileDeleteRequestSchema, FileDeleteResult, FileDownloadRequestSchema, FileDownloadResult, FileError,
    FileListRequestSchema, FileListResult, FileMkdirRequestSchema, FileMkdirResult, FileProgress, FileQueuedProgress,
    FileStatRequestSchema, FileStatResult, FileUploadRequestSchema, FileUploadResult, OP_COPY, OP_DELETE, OP_DOWNLOAD,
    OP_LIST, OP_MKDIR, OP_MOVE, OP_PROGRESS, OP_STAT, OP_UPLOAD, fileError,
} from "./file_schema.js";
import {
    FileCallGate, gatedCopier, gatedMaker, gatedReader, gatedRemover, gatedTransferrer,
} from "./fileCallGate.js";
import { CopyDependencies, prepareCopy, randomHiddenNameSuffix, runCopy } from "./fileCopy.js";
import { DeleteDependencies, prepareDelete, runDelete } from "./fileDelete.js";
import { DownloadDependencies, prepareDownload, releaseDownload, runDownload } from "./fileDownload.js";
import { listFolder } from "./fileList.js";
import { makeFolder } from "./fileMkdir.js";
import { moveProgress, prepareMove, runMove } from "./fileMove.js";
import { PromisedSpace } from "./filePromisedSpace.js";
import { ProtectedSources, machineProtectedSources } from "./fileProtectedPaths.js";
import { statPath } from "./fileStat.js";
import {
    FileSystemCopier, FileSystemDependencies, FileSystemMaker, FileSystemRemover, FileSystemTransferrer, errorCodeOf,
    machineFileSystemCopier, machineFileSystemDependencies, machineFileSystemMaker, machineFileSystemRemover,
    machineFileSystemTransferrer, withTimeout,
} from "./fileSystem.js";
import { FileTransferChannel, TransferChannelPort } from "./fileTransferChannel.js";
import { FileTransferRegistry } from "./fileTransferRegistry.js";
import { UploadDependencies, discardUpload, prepareUpload, runUpload } from "./fileUpload.js";

/**
 * The `file` channel: `list`, `stat`, `delete`, `mkdir`, `copy` and `move`. Answers every request on its own id and
 * op, and never throws. A `delete`, a `mkdir`, a `copy` or a `move` names 1 item by its full path: there is no current
 * folder, and a selection of several items comes as 1 request each.
 *
 * Off until a `welcome` says `file_manager_enabled: true`. A dashboard that predates the file manager
 * sends no such field, and every request is then refused with `file_manager_disabled`.
 *
 * Refused with `file_access_off` while device.json says no to file access (`fileAccess.ts`). Read on every
 * request, so `pinggy device connect --files on` applies to the next one with no restart.
 *
 * A `list` or `stat` gets {@link DEFAULT_READ_TIMEOUT_MILLIS} in all. A path on a network drive that
 * stopped answering can block its read forever, so the request is answered `file_timeout` and the read,
 * if it ever finishes, is dropped.
 *
 * A `delete`, a `copy` or a `move` has no limit in all, since a large tree takes minutes. Each of its filesystem
 * calls gets {@link DEFAULT_DELETE_CALL_TIMEOUT_MILLIS} or {@link DEFAULT_COPY_CALL_TIMEOUT_MILLIS} instead: for a
 * copy, a read or a write of 1 piece is 1 call. A move runs as a copy does. Copies, moves and deletes share
 * `file_max_concurrent_operations` slots from the last `welcome`: a rename takes 1 too, since only its checks show
 * it is 1 call, and its `replace` can delete a large folder.
 *
 * Past the slots, up to `file_max_queued_operations` wait in line, oldest first, and 1 more answers `file_busy`. A
 * waiting request has run nothing, not even its checks: those run once it holds a slot, against the disk as it is
 * then. While it waits, `progress` with only its `queued_position` goes out on its id: 1 when it joins, 1 each time
 * its place changes, and every {@link QUEUED_KEEPALIVE_MILLIS} regardless, so neither the browser's 30 s timer nor
 * the dashboard's pending record runs out while it waits.
 *
 * While 1 runs, `progress` goes out on its id: 1 once its checks pass, then on each tick when a count changed, and
 * every {@link PROGRESS_KEEPALIVE_TICKS} ticks regardless, so the browser's 30 s timer never runs out on a slow
 * call. No `progress` follows the answer. An operation, waiting or running, outlives the socket it came on: it lives
 * for the whole agent run.
 *
 * A `mkdir` is 1 call with {@link DEFAULT_MKDIR_TIMEOUT_MILLIS}, and takes no slot: a running delete and those
 * waiting do not block it.
 *
 * A `download` or an `upload` is approved here and answered with a `transfer_id`. Its bytes then travel on the data
 * channel the tab opens with that label on its direct link (`directLink/`), never through the dashboard. Transfers
 * have their own `file_max_concurrent_transfers` slots from the last `welcome`, and no queue: past them, `file_busy`
 * at once. A slot is held from the answer to the transfer's end, or for the 30 s an unused id waits for its channel
 * (`fileTransferRegistry.ts`). Each filesystem call of a transfer gets {@link DEFAULT_TRANSFER_CALL_TIMEOUT_MILLIS}.
 * Off until a `welcome` says `file_transfer_enabled: true` with a window, and on a device where the direct link
 * library loads. A running transfer finishes when file access is turned off: the next request is refused.
 *
 * Every filesystem call of every op goes through 1 {@link FileCallGate} of {@link DEFAULT_FILE_CALL_PLACES}
 * places, so the file manager holds at most 2 of Node's 4 worker threads however many drives hang.
 *
 * Log lines carry the op, the id and the outcome, never a path: paths are the user's data.
 */

const DEFAULT_READ_TIMEOUT_MILLIS = 20_000;
const DEFAULT_DELETE_CALL_TIMEOUT_MILLIS = 20_000;
const DEFAULT_MKDIR_TIMEOUT_MILLIS = 20_000;
const DEFAULT_COPY_CALL_TIMEOUT_MILLIS = 20_000;
const DEFAULT_TRANSFER_CALL_TIMEOUT_MILLIS = 20_000;
/** 2 of Node's 4 worker threads, so DNS lookups, config and log writes keep the other 2. */
const DEFAULT_FILE_CALL_PLACES = 2;
const MILLIS_PER_SECOND = 1000;

const PROGRESS_TICK_MILLIS = 1000;
const PROGRESS_KEEPALIVE_TICKS = 5;
/** As often as a running operation's keepalive. */
const QUEUED_KEEPALIVE_MILLIS = PROGRESS_TICK_MILLIS * PROGRESS_KEEPALIVE_TICKS;

/** The payload's own bytes inside a frame measured with `null` as its payload. */
const NULL_PAYLOAD_BYTES = Buffer.byteLength("null", "utf8");

const OUTCOME_ANSWERED = "answered";

export const FILE_ACCESS_OFF_MESSAGE = "File access is off on this device. To allow it, run on the device: "
    + "pinggy device connect --files on";

const OUTCOME_DONE = "done";
/** No channel came for the id in time. */
const OUTCOME_EXPIRED = "expired";

type FileResult = FileListResult | FileStatResult | FileDeleteResult | FileMkdirResult | FileCopyResult
    | FileDownloadResult | FileUploadResult;

const HANDLED_OPS: ReadonlySet<string> = new Set([OP_LIST, OP_STAT, OP_DELETE, OP_MKDIR, OP_COPY, OP_MOVE,
    OP_DOWNLOAD, OP_UPLOAD]);

/** A copy, a move or a delete waiting for a slot. */
interface WaitingOperation {
    envelope: Envelope;
    /** Null once a slot is held for it. The refusal when a `welcome` took every slot away. */
    admit(refusal: FileError | null): void;
}

export interface FileHandlerDependencies {
    send(frame: Envelope): void;
    fileSystem?: FileSystemDependencies;
    readTimeoutMillis?: number;
    remover?: FileSystemRemover;
    protectedSources?: ProtectedSources;
    deleteCallTimeoutMillis?: number;
    maker?: FileSystemMaker;
    mkdirTimeoutMillis?: number;
    copier?: FileSystemCopier;
    copyCallTimeoutMillis?: number;
    /** 8 hex digits for the hidden names of `replace` and of a move to another disk. */
    hiddenNameSuffix?: () => string;
    fileCallPlaces?: number;
    /** False while the person on the device says no to file access. Default: allowed. */
    fileAccessAllowed?: () => boolean;
    transferrer?: FileSystemTransferrer;
    transferCallTimeoutMillis?: number;
    /** True where the direct link library loads. Default: no transfers. */
    transfersSupported?: () => boolean;
    /** A test's registry, with a short wait or fixed ids. */
    transferRegistry?: FileTransferRegistry;
}

export class FileHandler {
    private enabled = false;
    private maxFrameBytes = 0;
    private maxConcurrentOperations = 0;
    private maxQueuedOperations = 0;
    private runningOperations = 0;
    /** Oldest first. The first is the next to start. */
    private readonly waitingOperations: WaitingOperation[] = [];
    private queuedKeepalive: ReturnType<typeof setInterval> | null = null;
    private readonly gatedFileSystem: FileSystemDependencies;
    private readonly gatedRemover: FileSystemRemover;
    private readonly gatedMaker: FileSystemMaker;
    private readonly gatedCopier: FileSystemCopier;
    private readonly gatedTransferrer: FileSystemTransferrer;
    private transfersEnabled = false;
    private transferWindowBytes = 0;
    private maxConcurrentTransfers = 0;
    private runningTransfers = 0;
    private readonly transferRegistry: FileTransferRegistry;
    private readonly promisedSpace = new PromisedSpace();

    constructor(private readonly dependencies: FileHandlerDependencies) {
        const gate = new FileCallGate(dependencies.fileCallPlaces ?? DEFAULT_FILE_CALL_PLACES);
        const fileSystem = dependencies.fileSystem ?? machineFileSystemDependencies;
        this.gatedFileSystem = {
            platform: fileSystem.platform,
            fs: gatedReader(fileSystem.fs, gate, this.readTimeoutMillis()),
        };
        this.gatedRemover = gatedRemover(dependencies.remover ?? machineFileSystemRemover, gate,
            this.deleteCallTimeoutMillis());
        this.gatedMaker = gatedMaker(dependencies.maker ?? machineFileSystemMaker, gate, this.mkdirTimeoutMillis());
        this.gatedCopier = gatedCopier(dependencies.copier ?? machineFileSystemCopier, gate,
            this.copyCallTimeoutMillis());
        this.gatedTransferrer = gatedTransferrer(dependencies.transferrer ?? machineFileSystemTransferrer, gate,
            dependencies.transferCallTimeoutMillis ?? DEFAULT_TRANSFER_CALL_TIMEOUT_MILLIS);
        this.transferRegistry = dependencies.transferRegistry ?? new FileTransferRegistry();
    }

    /**
     * From each `welcome`. `max_frame_bytes` is the dashboard's cap on 1 frame from this agent. Without
     * `file_max_concurrent_operations`, no delete, copy or move runs, and without `file_max_queued_operations`, none
     * waits. Requests already waiting keep their place: more slots start them, and no slot at all refuses them with
     * `file_busy`, since none would ever start.
     */
    configure(fileManagerEnabled: boolean | undefined, maxFrameBytes: number,
              maxConcurrentOperations?: number, maxQueuedOperations?: number): void {
        this.enabled = fileManagerEnabled === true;
        this.maxFrameBytes = maxFrameBytes;
        this.maxConcurrentOperations = maxConcurrentOperations ?? 0;
        this.maxQueuedOperations = maxQueuedOperations ?? 0;
        this.admitWaiting();
    }

    /**
     * From each `welcome`. Without `file_transfer_enabled: true` or a window, every `download` and `upload` answers
     * `file_transfer_disabled`. Without `file_max_concurrent_transfers`, each answers `file_busy`. Running transfers
     * keep their slots.
     */
    configureTransfers(fileTransferEnabled: boolean | undefined, windowBytes?: number,
                       maxConcurrentTransfers?: number): void {
        this.transfersEnabled = fileTransferEnabled === true;
        this.transferWindowBytes = windowBytes ?? 0;
        this.maxConcurrentTransfers = maxConcurrentTransfers ?? 0;
    }

    /**
     * A new data channel on a direct link, inside the library's own callback, so the transfer listens before the first
     * message. True when its label names a transfer waiting for its channel. False: the link closes it.
     */
    bindTransferChannel(label: string, port: TransferChannelPort): boolean {
        return this.transferRegistry.bind(label, port);
    }

    /** The agent run ended: every transfer still waiting for its channel lets go of what it holds. */
    endTransfers(): void {
        this.transferRegistry.expireAll();
    }

    async handle(envelope: Envelope): Promise<void> {
        if (envelope.kind !== "req") {
            return;
        }
        if (!HANDLED_OPS.has(envelope.op)) {
            this.answer(envelope, fileError(ERROR_UNSUPPORTED_OP, `Unsupported operation: file/${envelope.op}`));
            return;
        }
        if (!this.enabled) {
            this.answer(envelope, fileError(ERROR_FILE_MANAGER_DISABLED, "The file manager is disabled."));
            return;
        }
        if (this.dependencies.fileAccessAllowed?.() === false) {
            this.answer(envelope, fileError(ERROR_FILE_ACCESS_OFF, FILE_ACCESS_OFF_MESSAGE));
            return;
        }
        this.answer(envelope, await this.run(envelope));
    }

    private run(envelope: Envelope): Promise<FileResult> {
        switch (envelope.op) {
            case OP_LIST:
                return this.list(envelope);
            case OP_STAT:
                return this.stat(envelope);
            case OP_MKDIR:
                return this.mkdir(envelope);
            case OP_COPY:
                return this.copy(envelope);
            case OP_MOVE:
                return this.move(envelope);
            case OP_DOWNLOAD:
                return this.download(envelope);
            case OP_UPLOAD:
                return this.upload(envelope);
            default:
                return this.delete(envelope);
        }
    }

    private list(envelope: Envelope): Promise<FileResult> {
        const parsed = FileListRequestSchema.safeParse(envelope.payload);
        if (!parsed.success) {
            return Promise.resolve(invalidPayload());
        }
        const listing = afterThisTurn(() => listFolder(parsed.data, this.payloadBudget(envelope), this.fileSystem()));
        return withTimeout<FileResult>(listing, this.readTimeoutMillis(), this.timedOut("The folder"));
    }

    private stat(envelope: Envelope): Promise<FileResult> {
        const parsed = FileStatRequestSchema.safeParse(envelope.payload);
        if (!parsed.success) {
            return Promise.resolve(invalidPayload());
        }
        const details = afterThisTurn(() => statPath(parsed.data, this.payloadBudget(envelope), this.fileSystem()));
        return withTimeout<FileResult>(details, this.readTimeoutMillis(), this.timedOut("The path"));
    }

    private mkdir(envelope: Envelope): Promise<FileResult> {
        const parsed = FileMkdirRequestSchema.safeParse(envelope.payload);
        if (!parsed.success) {
            return Promise.resolve(invalidPayload());
        }
        return makeFolder(parsed.data, {
            maker: this.gatedMaker,
            platform: this.fileSystem().platform,
            callTimeoutMillis: this.mkdirTimeoutMillis(),
        });
    }

    private delete(envelope: Envelope): Promise<FileResult> {
        const parsed = FileDeleteRequestSchema.safeParse(envelope.payload);
        if (!parsed.success) {
            return Promise.resolve(invalidPayload());
        }
        return this.inSlot(envelope, "delete", () => this.deleteInSlot(envelope, parsed.data));
    }

    private copy(envelope: Envelope): Promise<FileResult> {
        const parsed = FileCopyRequestSchema.safeParse(envelope.payload);
        if (!parsed.success) {
            return Promise.resolve(invalidPayload());
        }
        return this.inSlot(envelope, "copy", () => this.copyInSlot(envelope, parsed.data));
    }

    private move(envelope: Envelope): Promise<FileResult> {
        const parsed = FileCopyRequestSchema.safeParse(envelope.payload);
        if (!parsed.success) {
            return Promise.resolve(invalidPayload());
        }
        return this.inSlot(envelope, "move", () => this.moveInSlot(envelope, parsed.data));
    }

    /**
     * Checks the download, opens a single file, and holds a transfer slot until the channel comes and the zip is sent,
     * or the id expires unused.
     */
    private async download(envelope: Envelope): Promise<FileResult> {
        const parsed = FileDownloadRequestSchema.safeParse(envelope.payload);
        if (!parsed.success) {
            return invalidPayload();
        }
        const refusal = this.takeTransferSlot();
        if (refusal) {
            return refusal;
        }
        const dependencies = this.downloadDependencies();
        const prepared = await this.guarded(envelope, "download", () => prepareDownload(parsed.data, dependencies));
        if ("error" in prepared) {
            this.releaseTransferSlot();
            return prepared;
        }
        const transferId = this.transferRegistry.newTransferId();
        this.transferRegistry.accept(transferId, {
            bind: (port) => {
                const channel = this.transferChannel(port);
                void runDownload(prepared, channel, dependencies)
                    .then((outcome) => this.transferEnded(envelope, transferId, outcome));
            },
            expire: () => {
                this.transferEnded(envelope, transferId, OUTCOME_EXPIRED);
                void releaseDownload(prepared, dependencies.transferrer);
            },
        });
        return { transfer_id: transferId, window_bytes: this.transferWindowBytes, ...prepared.answer };
    }

    /**
     * Checks the upload, promises its space and makes its hidden items, and holds a transfer slot until the channel
     * comes and the upload lands, or the id expires unused.
     */
    private async upload(envelope: Envelope): Promise<FileResult> {
        const parsed = FileUploadRequestSchema.safeParse(envelope.payload);
        if (!parsed.success) {
            return invalidPayload();
        }
        const refusal = this.takeTransferSlot();
        if (refusal) {
            return refusal;
        }
        const dependencies = this.uploadDependencies();
        const transferId = this.transferRegistry.newTransferId();
        const prepared = await this.guarded(envelope, "upload",
            () => prepareUpload(parsed.data, transferId, dependencies));
        if ("error" in prepared) {
            this.releaseTransferSlot();
            return prepared;
        }
        this.transferRegistry.accept(transferId, {
            bind: (port) => {
                const channel = this.transferChannel(port);
                void runUpload(prepared, channel, dependencies)
                    .then((outcome) => this.transferEnded(envelope, transferId, outcome));
            },
            expire: () => {
                // Nothing arrived, so the hidden zip is empty: its space and its slot free at once.
                prepared.promise.release();
                this.transferEnded(envelope, transferId, OUTCOME_EXPIRED);
                void discardUpload(prepared, dependencies);
            },
        });
        return { transfer_id: transferId, window_bytes: this.transferWindowBytes };
    }

    /** `work`'s answer. A bug that throws becomes `file_operation_failed`, not an unhandled rejection. */
    private async guarded<T>(envelope: Envelope, operation: string, work: () => Promise<T | FileError>):
        Promise<T | FileError> {
        try {
            return await work();
        } catch (err) {
            logger.warn(`Device agent file ${operation} stopped`, { id: envelope.id, code: errorCodeOf(err) });
            return fileError(ERROR_FILE_OPERATION_FAILED, `The ${operation} stopped unexpectedly.`);
        }
    }

    /**
     * Null once a transfer slot is held. `file_transfer_disabled` when the last `welcome` or this device allows none,
     * `file_busy` when every slot is taken. No queue.
     */
    private takeTransferSlot(): FileError | null {
        const supported = this.dependencies.transfersSupported?.() === true;
        if (!this.transfersEnabled || this.transferWindowBytes <= 0 || !supported) {
            return fileError(ERROR_FILE_TRANSFER_DISABLED, "Downloads and uploads are off for this device.");
        }
        if (this.runningTransfers >= this.maxConcurrentTransfers) {
            return transfersBusy(this.maxConcurrentTransfers);
        }
        this.runningTransfers += 1;
        return null;
    }

    private releaseTransferSlot(): void {
        this.runningTransfers = Math.max(0, this.runningTransfers - 1);
    }

    private transferChannel(port: TransferChannelPort): FileTransferChannel {
        return new FileTransferChannel(port, { windowBytes: this.transferWindowBytes });
    }

    /** Frees the slot and logs the outcome by the request's id and the transfer's. Never a path. */
    private transferEnded(envelope: Envelope, transferId: string, outcome: string | null): void {
        this.releaseTransferSlot();
        logger.debug("Device agent file transfer ended", {
            op: envelope.op, id: envelope.id, transfer_id: transferId, outcome: outcome ?? OUTCOME_DONE,
        });
    }

    /** Holds 1 slot from {@link takeSlot} to the answer. */
    private async inSlot(envelope: Envelope, operation: string, work: () => Promise<FileResult>): Promise<FileResult> {
        const refusal = await this.takeSlot(envelope);
        if (refusal) {
            return refusal;
        }
        try {
            return await work();
        } catch (err) {
            // The op answers every failure itself. This keeps a bug from becoming an unhandled rejection.
            logger.warn(`Device agent file ${operation} stopped`, { id: envelope.id, code: errorCodeOf(err) });
            return fileError(ERROR_FILE_OPERATION_FAILED, `The ${operation} stopped unexpectedly.`);
        } finally {
            this.runningOperations -= 1;
            this.admitWaiting();
        }
    }

    /**
     * Null once this request holds a slot: at once when 1 is free and nobody waits, else when its turn in line
     * comes. `file_busy` at once when the line is full, or no slot is allowed.
     */
    private takeSlot(envelope: Envelope): Promise<FileError | null> {
        if (this.runningOperations < this.maxConcurrentOperations && this.waitingOperations.length === 0) {
            this.runningOperations += 1;
            return Promise.resolve(null);
        }
        if (this.maxConcurrentOperations <= 0 || this.waitingOperations.length >= this.maxQueuedOperations) {
            return Promise.resolve(busy(this.maxConcurrentOperations, this.waitingOperations.length));
        }
        return new Promise((admit) => {
            this.waitingOperations.push({ envelope, admit });
            this.sendQueuedPosition(envelope, this.waitingOperations.length);
            this.startQueuedKeepalive();
        });
    }

    /**
     * Hands each free slot to the oldest request waiting, and counts it as running at once, so a request that
     * arrives before the waiting one resumes cannot take its slot. Those still waiting hear their new place.
     */
    private admitWaiting(): void {
        if (this.waitingOperations.length === 0) {
            return;
        }
        if (this.maxConcurrentOperations <= 0) {
            const refusal = busy(this.maxConcurrentOperations, 0);
            this.waitingOperations.splice(0).forEach((waiting) => waiting.admit(refusal));
            this.stopQueuedKeepalive();
            return;
        }
        let admitted = 0;
        while (this.waitingOperations.length > 0 && this.runningOperations < this.maxConcurrentOperations) {
            this.runningOperations += 1;
            this.waitingOperations.shift()!.admit(null);
            admitted += 1;
        }
        if (this.waitingOperations.length === 0) {
            this.stopQueuedKeepalive();
        } else if (admitted > 0) {
            this.sendQueuedPositions();
        }
    }

    private sendQueuedPosition(envelope: Envelope, position: number): void {
        const payload: FileQueuedProgress = { queued_position: position };
        this.dependencies.send(event(CHANNEL_FILE, OP_PROGRESS, payload, envelope.id));
    }

    private sendQueuedPositions(): void {
        this.waitingOperations.forEach((waiting, index) => this.sendQueuedPosition(waiting.envelope, index + 1));
    }

    /** 1 timer for the whole line, running only while someone waits. */
    private startQueuedKeepalive(): void {
        if (this.queuedKeepalive === null) {
            this.queuedKeepalive = setInterval(() => this.sendQueuedPositions(), QUEUED_KEEPALIVE_MILLIS);
        }
    }

    private stopQueuedKeepalive(): void {
        if (this.queuedKeepalive !== null) {
            clearInterval(this.queuedKeepalive);
            this.queuedKeepalive = null;
        }
    }

    /** A refusal from the checks sends no counted `progress`: nothing was deleted, and the answer comes at once. */
    private async deleteInSlot(envelope: Envelope, request: FileDeleteRequest): Promise<FileResult> {
        const dependencies = this.deleteDependencies();
        const prepared = await prepareDelete(request, dependencies);
        if ("error" in prepared) {
            return prepared;
        }
        const progress: FileProgress = { items_done: 0, items_total: 1, files_done: 0, current_name: prepared.name };
        const stopProgress = this.startProgress(envelope, progress);
        try {
            return await runDelete(prepared, progress, dependencies);
        } finally {
            stopProgress();
        }
    }

    /**
     * A refusal from the checks sends no counted `progress`: nothing was copied, and the answer comes at once.
     * `progress` starts before the count, so a large tree keeps the browser's timer alive while it is counted, and a
     * `no_space` answer follows it.
     */
    private async copyInSlot(envelope: Envelope, request: FileCopyRequest): Promise<FileResult> {
        const dependencies = this.copyDependencies();
        const prepared = await prepareCopy(request, dependencies);
        if ("error" in prepared) {
            return prepared;
        }
        const progress: FileProgress = {
            items_done: 0, items_total: 1, files_done: 0, bytes_done: 0, current_name: prepared.sourceName,
        };
        const stopProgress = this.startProgress(envelope, progress);
        try {
            return await runCopy(prepared, progress, dependencies);
        } finally {
            stopProgress();
        }
    }

    /**
     * As for a copy. On 1 disk the first `progress` already holds the totals, since there is nothing to count. To
     * another disk it starts before the count, as a copy's does.
     */
    private async moveInSlot(envelope: Envelope, request: FileCopyRequest): Promise<FileResult> {
        const dependencies = this.copyDependencies();
        const prepared = await prepareMove(request, dependencies);
        if ("error" in prepared) {
            return prepared;
        }
        const progress = moveProgress(prepared);
        const stopProgress = this.startProgress(envelope, progress);
        try {
            return await runMove(prepared, progress, dependencies);
        } finally {
            stopProgress();
        }
    }

    /** Sends 1 `progress` now, then from a timer. Returns the stop, which the answer waits for. */
    private startProgress(envelope: Envelope, progress: FileProgress): () => void {
        let lastSent = this.sendProgress(envelope, progress);
        let ticksSinceSent = 0;
        const timer = setInterval(() => {
            ticksSinceSent += 1;
            if (sameProgress(progress, lastSent) && ticksSinceSent < PROGRESS_KEEPALIVE_TICKS) {
                return;
            }
            lastSent = this.sendProgress(envelope, progress);
            ticksSinceSent = 0;
        }, PROGRESS_TICK_MILLIS);
        return () => clearInterval(timer);
    }

    /** Sends a snapshot, since the op keeps counting into `progress`. Returns the snapshot sent. */
    private sendProgress(envelope: Envelope, progress: FileProgress): FileProgress {
        const snapshot = { ...progress };
        this.dependencies.send(event(CHANNEL_FILE, OP_PROGRESS, snapshot, envelope.id));
        return snapshot;
    }

    private deleteDependencies(): DeleteDependencies {
        return {
            remover: this.gatedRemover,
            platform: this.fileSystem().platform,
            protectedSources: this.dependencies.protectedSources ?? machineProtectedSources(),
            callTimeoutMillis: this.deleteCallTimeoutMillis(),
        };
    }

    private copyDependencies(): CopyDependencies {
        return {
            ...this.deleteDependencies(),
            copier: this.gatedCopier,
            hiddenNameSuffix: this.dependencies.hiddenNameSuffix ?? randomHiddenNameSuffix,
        };
    }

    private downloadDependencies(): DownloadDependencies {
        return { transferrer: this.gatedTransferrer, platform: this.fileSystem().platform };
    }

    private uploadDependencies(): UploadDependencies {
        return { ...this.copyDependencies(), transferrer: this.gatedTransferrer, promisedSpace: this.promisedSpace };
    }

    private fileSystem(): FileSystemDependencies {
        return this.gatedFileSystem;
    }

    private deleteCallTimeoutMillis(): number {
        return this.dependencies.deleteCallTimeoutMillis ?? DEFAULT_DELETE_CALL_TIMEOUT_MILLIS;
    }

    private copyCallTimeoutMillis(): number {
        return this.dependencies.copyCallTimeoutMillis ?? DEFAULT_COPY_CALL_TIMEOUT_MILLIS;
    }

    private mkdirTimeoutMillis(): number {
        return this.dependencies.mkdirTimeoutMillis ?? DEFAULT_MKDIR_TIMEOUT_MILLIS;
    }

    private readTimeoutMillis(): number {
        return this.dependencies.readTimeoutMillis ?? DEFAULT_READ_TIMEOUT_MILLIS;
    }

    /** "The folder took longer than 20 s to read." */
    private timedOut(subject: string): FileError {
        const seconds = Math.round(this.readTimeoutMillis() / MILLIS_PER_SECOND);
        return fileError(ERROR_FILE_TIMEOUT, `${subject} took longer than ${seconds} s to read.`);
    }

    /** What is left of `max_frame_bytes` once the answer's envelope is counted. */
    private payloadBudget(envelope: Envelope): number {
        const envelopeBytes = Buffer.byteLength(JSON.stringify(response(envelope, envelope.op, null)), "utf8");
        return this.maxFrameBytes - (envelopeBytes - NULL_PAYLOAD_BYTES);
    }

    private answer(envelope: Envelope, result: FileResult): void {
        logger.debug("Device agent file request", {
            op: envelope.op,
            id: envelope.id,
            outcome: "error" in result ? result.error.code : OUTCOME_ANSWERED,
        });
        // On whichever socket is live now, or nowhere. The browser times out on its own.
        this.dependencies.send(response(envelope, envelope.op, result));
    }
}

/**
 * Starts `work` once the caller's code has run, so a timer the caller sets now starts before the gate's timers for
 * the calls inside. Both have the same limit, so on a hang the request's own "took longer" answer is the one sent.
 */
function afterThisTurn<T>(work: () => Promise<T>): Promise<T> {
    return Promise.resolve().then(work);
}

function sameProgress(left: FileProgress, right: FileProgress): boolean {
    return left.items_done === right.items_done && left.files_done === right.files_done
        && left.bytes_done === right.bytes_done && left.files_total === right.files_total
        && left.bytes_total === right.bytes_total && left.current_name === right.current_name;
}

/** "The device is already running 3 transfers." Without a slot from `welcome`, none runs. */
function transfersBusy(limit: number): FileError {
    if (limit <= 0) {
        return fileError(ERROR_FILE_BUSY, "The dashboard allows no downloads or uploads on this device.");
    }
    const noun = limit === 1 ? "transfer" : "transfers";
    return fileError(ERROR_FILE_BUSY, `The device is already running ${limit} ${noun}.`);
}

function invalidPayload(): FileError {
    return fileError(ERROR_INVALID_PAYLOAD, "The file request could not be read.");
}

/**
 * "The device is already running 1 file operation, and 3 more are waiting." Without a slot from `welcome`, none runs.
 * With nobody waiting, as when no line is allowed, the second part is left out.
 */
function busy(limit: number, waiting: number): FileError {
    if (limit <= 0) {
        return fileError(ERROR_FILE_BUSY, "The dashboard allows no file operations on this device.");
    }
    const noun = limit === 1 ? "file operation" : "file operations";
    const running = `The device is already running ${limit} ${noun}`;
    if (waiting <= 0) {
        return fileError(ERROR_FILE_BUSY, `${running}.`);
    }
    const verb = waiting === 1 ? "is" : "are";
    return fileError(ERROR_FILE_BUSY, `${running}, and ${waiting} more ${verb} waiting.`);
}
