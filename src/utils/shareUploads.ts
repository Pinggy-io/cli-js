import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";
import { IncomingMessage } from "http";
import { nameProblem, windowsNameProblem } from "../devices/files/fileSystem.js";

/**
 * The upload batches of 1 shared folder. A batch is all or nothing: its files go into a hidden
 * `.pinggy-upload-<id>/` folder inside the target, and only `finish` moves them into the target, each top-level
 * item to a free name. Nothing is overwritten.
 *
 * A dropped connection during a file, more bytes than announced, {@link ShareUploadOptions.batchIdleMillis} with
 * no `PUT`, or {@link ShareUploads.deleteAll} deletes the whole hidden folder and releases the bytes it set aside.
 */

export const HIDDEN_UPLOAD_PREFIX = ".pinggy-upload-";
const BATCH_ID_BYTES = 8;
const BATCH_ID_PATTERN = /^[0-9a-f]{16}$/;
const DEFAULT_BATCH_IDLE_MILLIS = 5 * 60 * 1000;
const PATH_SEPARATOR = "/";
const EXTENSION_SEPARATOR = ".";
const NO_HARD_LINK_CODES = ["EPERM", "ENOTSUP", "EXDEV", "EMLINK", "ENOSYS", "EOPNOTSUPP"];
const NAME_TAKEN_CODES = ["EEXIST", "ENOTEMPTY"];
const MAX_FREE_NAME_TRIES = 10_000;

/** A refusal the server sends as `{"error":{"code","message"}}` with `status`. */
export class ShareRequestError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
    }
}

export interface ShareUploadOptions {
    batchIdleMillis?: number;
    platform?: NodeJS.Platform;
    /** Bytes the agent's user may still write on the disk holding `folder`. */
    freeBytes?: (folder: string) => Promise<bigint>;
}

interface BatchFile {
    size: number;
    received: boolean;
    writing: boolean;
}

interface UploadBatch {
    id: string;
    /** The real path of the target folder. */
    target: string;
    hidden: string;
    files: Map<string, BatchFile>;
    /** Bytes set aside and not written yet. */
    remainingBytes: number;
    timer: NodeJS.Timeout | null;
}

/** What `start` reads. */
interface StartRequest {
    files: { path: string; size: number }[];
    folders: string[];
}

export interface StartAnswer {
    batch: string;
    skipped: { path: string; reason: string }[];
    bytes: number;
}

export interface FinishAnswer {
    placed: { from: string; to: string }[];
}

async function machineFreeBytes(folder: string): Promise<bigint> {
    const stats = await fs.promises.statfs(folder, { bigint: true });
    return stats.bavail * stats.bsize;
}

function formatBytes(bytes: number): string {
    const units = ["bytes", "KB", "MB", "GB", "TB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return unit === 0 ? `${value} ${units[0]}` : `${value.toFixed(1)} ${units[unit]}`;
}

function invalid(message: string): ShareRequestError {
    return new ShareRequestError(400, "invalid_request", message);
}

/** `trip (1)`, `report (1).pdf`. A name that starts with its only dot, such as `.env`, has no extension. */
export function numberedName(name: string, number: number): string {
    const dot = name.lastIndexOf(EXTENSION_SEPARATOR);
    if (dot <= 0) {
        return `${name} (${number})`;
    }
    return `${name.slice(0, dot)} (${number})${name.slice(dot)}`;
}

export class ShareUploads {
    private readonly batches = new Map<string, UploadBatch>();
    private readonly batchIdleMillis: number;
    private readonly platform: NodeJS.Platform;
    private readonly freeBytes: (folder: string) => Promise<bigint>;
    /** 1 `finish` runs at a time, so 2 batches never pick the same free name. */
    private finishing: Promise<unknown> = Promise.resolve();

    constructor(options: ShareUploadOptions = {}) {
        this.batchIdleMillis = options.batchIdleMillis ?? DEFAULT_BATCH_IDLE_MILLIS;
        this.platform = options.platform ?? process.platform;
        this.freeBytes = options.freeBytes ?? machineFreeBytes;
    }

    /** Checks the request, sets the bytes aside and creates the hidden folder. `target` is a real folder path. */
    async start(target: string, body: unknown): Promise<StartAnswer> {
        const request = this.readStart(body);
        const skipped: StartAnswer["skipped"] = [];
        const files = new Map<string, BatchFile>();
        let totalBytes = 0;
        for (const file of request.files) {
            const reason = this.storeProblem(file.path);
            if (reason) {
                skipped.push({ path: file.path, reason });
                continue;
            }
            files.set(file.path, { size: file.size, received: false, writing: false });
            totalBytes += file.size;
        }
        const folders = request.folders.filter((folder) => {
            const reason = this.storeProblem(folder);
            if (reason) {
                skipped.push({ path: folder, reason });
            }
            return !reason;
        });

        // Every batch of the folder counts: the folder's subfolders are almost always on the same disk.
        const reservedByOthers = [...this.batches.values()].reduce((sum, batch) => sum + batch.remainingBytes, 0);
        const free = Number(await this.freeBytes(target)) - reservedByOthers;
        if (totalBytes > free) {
            throw new ShareRequestError(507, "no_space",
                `This upload needs ${formatBytes(totalBytes)}. The disk has ${formatBytes(Math.max(free, 0))} free.`);
        }

        const id = randomBytes(BATCH_ID_BYTES).toString("hex");
        const hidden = path.join(target, HIDDEN_UPLOAD_PREFIX + id);
        await fs.promises.mkdir(hidden);
        const batch: UploadBatch = { id, target, hidden, files, remainingBytes: totalBytes, timer: null };
        this.batches.set(id, batch);
        try {
            for (const folder of folders) {
                await fs.promises.mkdir(path.join(hidden, ...folder.split(PATH_SEPARATOR)), { recursive: true });
            }
        } catch (err) {
            await this.delete(batch);
            throw err;
        }
        this.armTimer(batch);
        return { batch: id, skipped, bytes: totalBytes };
    }

    /** Writes 1 announced file of the batch, create-only, from the request body. */
    async put(target: string, batchId: string | null, filePath: string | null, req: IncomingMessage): Promise<string> {
        const batch = this.batchFor(target, batchId);
        const file = filePath === null ? undefined : batch.files.get(filePath);
        if (filePath === null || !file || file.received || file.writing) {
            throw new ShareRequestError(409, "path_not_expected",
                "The batch does not wait for this path: it was not announced at start, or it was sent already.");
        }
        const lengthHeader = req.headers["content-length"];
        if (lengthHeader === undefined) {
            throw new ShareRequestError(411, "length_required", "Send the file with a Content-Length header.");
        }
        const contentLength = Number(lengthHeader);
        if (!Number.isSafeInteger(contentLength) || contentLength !== file.size) {
            throw new ShareRequestError(409, "size_changed",
                `The file has ${lengthHeader} bytes. The batch announced ${file.size}.`);
        }

        file.writing = true;
        this.clearTimer(batch);
        const destination = path.join(batch.hidden, ...filePath.split(PATH_SEPARATOR));
        try {
            await fs.promises.mkdir(path.dirname(destination), { recursive: true });
            await this.writeBody(req, destination, file.size);
        } catch (err) {
            // A file cut short, or a write that failed, leaves the batch unusable.
            await this.delete(batch);
            throw err;
        }
        file.writing = false;
        file.received = true;
        batch.remainingBytes -= file.size;
        this.armTimer(batch);
        return filePath;
    }

    /** Moves every top-level item of the hidden folder into the target, each to a free name. */
    finish(target: string, batchId: string | null): Promise<FinishAnswer> {
        const batch = this.batchFor(target, batchId);
        const missing = [...batch.files.values()].filter((file) => !file.received).length;
        if (missing > 0) {
            return Promise.reject(new ShareRequestError(409, "batch_incomplete",
                `${missing} file${missing === 1 ? "" : "s"} of the batch did not arrive.`));
        }
        const run = this.finishing.then(() => this.place(batch));
        this.finishing = run.catch(() => undefined);
        return run;
    }

    /** True when `name` is a batch's hidden folder. */
    static isHiddenUploadName(name: string): boolean {
        return name.startsWith(HIDDEN_UPLOAD_PREFIX);
    }

    async deleteAll(): Promise<void> {
        await Promise.all([...this.batches.values()].map((batch) => this.delete(batch)));
    }

    private async place(batch: UploadBatch): Promise<FinishAnswer> {
        this.clearTimer(batch);
        const placed: FinishAnswer["placed"] = [];
        try {
            const names = (await fs.promises.readdir(batch.hidden)).sort();
            for (const name of names) {
                placed.push({ from: name, to: await this.moveToFreeName(batch, name) });
            }
            await fs.promises.rmdir(batch.hidden);
        } catch (err) {
            await this.delete(batch);
            throw err;
        }
        this.clearTimer(batch);
        this.batches.delete(batch.id);
        return { placed };
    }

    /** Never replaces: a file moves by hard link, which fails on a taken name, and a folder by a checked rename. */
    private async moveToFreeName(batch: UploadBatch, name: string): Promise<string> {
        const source = path.join(batch.hidden, name);
        const isFolder = (await fs.promises.lstat(source)).isDirectory();
        for (let number = 0; number < MAX_FREE_NAME_TRIES; number++) {
            const candidate = number === 0 ? name : numberedName(name, number);
            const destination = path.join(batch.target, candidate);
            if (await exists(destination)) {
                continue;
            }
            try {
                if (isFolder) {
                    await fs.promises.rename(source, destination);
                } else {
                    await linkThenUnlink(source, destination);
                }
                return candidate;
            } catch (err) {
                if (NAME_TAKEN_CODES.includes((err as NodeJS.ErrnoException).code ?? "")) {
                    continue;
                }
                throw err;
            }
        }
        throw new ShareRequestError(409, "name_taken", `No free name for ${name} in the folder.`);
    }

    private async writeBody(req: IncomingMessage, destination: string, size: number): Promise<void> {
        const handle = await fs.promises.open(destination, "wx");
        let written = 0;
        try {
            for await (const chunk of req) {
                const piece = chunk as Buffer;
                written += piece.length;
                if (written > size) {
                    throw new ShareRequestError(409, "size_changed", "The body is longer than the announced size.");
                }
                let offset = 0;
                while (offset < piece.length) {
                    offset += (await handle.write(piece, offset, piece.length - offset, null)).bytesWritten;
                }
            }
        } finally {
            await handle.close();
        }
        // The client stopped sending: Node ends the body early when the connection drops.
        if (written !== size || req.readableAborted) {
            throw new ShareRequestError(400, "upload_incomplete",
                "The connection ended before the whole file arrived.");
        }
    }

    private batchFor(target: string, batchId: string | null): UploadBatch {
        const batch = batchId !== null && BATCH_ID_PATTERN.test(batchId) ? this.batches.get(batchId) : undefined;
        if (!batch || batch.target !== target) {
            throw new ShareRequestError(404, "batch_not_found",
                "No open batch with that id for this folder. It may have been deleted: start a new one.");
        }
        return batch;
    }

    private readStart(body: unknown): StartRequest {
        if (typeof body !== "object" || body === null) {
            throw invalid("Send a JSON object with files and folders.");
        }
        const { files = [], folders = [] } = body as { files?: unknown; folders?: unknown };
        if (!Array.isArray(files) || !Array.isArray(folders)) {
            throw invalid("files and folders must be arrays.");
        }
        const seen = new Set<string>();
        const checked: StartRequest = { files: [], folders: [] };
        for (const file of files) {
            const { path: filePath, size } = (file ?? {}) as { path?: unknown; size?: unknown };
            if (typeof filePath !== "string" || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
                throw invalid("Each file needs a path and a size in bytes.");
            }
            this.checkRelative(filePath);
            if (seen.has(filePath)) {
                throw invalid(`The path ${filePath} appears twice.`);
            }
            seen.add(filePath);
            checked.files.push({ path: filePath, size });
        }
        for (const folder of folders) {
            if (typeof folder !== "string") {
                throw invalid("Each folder is a path.");
            }
            this.checkRelative(folder);
            checked.folders.push(folder);
        }
        // A file named as a folder of another path cannot exist on disk.
        for (const filePath of seen) {
            if ([...seen, ...checked.folders].some((other) => other.startsWith(filePath + PATH_SEPARATOR))) {
                throw invalid(`The path ${filePath} is a file and also holds other paths.`);
            }
        }
        return checked;
    }

    /** A path relative to the target, `/` between names, none of them empty, `.` or `..`. */
    private checkRelative(relativePath: string): void {
        const names = relativePath.split(PATH_SEPARATOR);
        for (const name of names) {
            const problem = nameProblem(name, this.platform);
            if (problem) {
                throw invalid(`The path ${relativePath} is not usable: ${problem}`);
            }
        }
    }

    /** Why the disk cannot store `relativePath`, or null. Such a path is skipped and listed. */
    private storeProblem(relativePath: string): string | null {
        for (const name of relativePath.split(PATH_SEPARATOR)) {
            if (ShareUploads.isHiddenUploadName(name)) {
                return "The name is kept for uploads in progress.";
            }
            if (this.platform === "win32") {
                const problem = windowsNameProblem(name, "A name");
                if (problem) {
                    return problem;
                }
            }
        }
        return null;
    }

    private armTimer(batch: UploadBatch): void {
        this.clearTimer(batch);
        batch.timer = setTimeout(() => void this.delete(batch), this.batchIdleMillis);
        batch.timer.unref();
    }

    private clearTimer(batch: UploadBatch): void {
        if (batch.timer) {
            clearTimeout(batch.timer);
            batch.timer = null;
        }
    }

    private async delete(batch: UploadBatch): Promise<void> {
        this.clearTimer(batch);
        this.batches.delete(batch.id);
        await fs.promises.rm(batch.hidden, { recursive: true, force: true }).catch(() => undefined);
    }
}

async function exists(target: string): Promise<boolean> {
    try {
        await fs.promises.lstat(target);
        return true;
    } catch {
        return false;
    }
}

/** A hard link fails on a taken name, so nothing is replaced. A disk without hard links gets a checked rename. */
async function linkThenUnlink(source: string, destination: string): Promise<void> {
    try {
        await fs.promises.link(source, destination);
    } catch (err) {
        if (!NO_HARD_LINK_CODES.includes((err as NodeJS.ErrnoException).code ?? "")) {
            throw err;
        }
        if (await exists(destination)) {
            throw Object.assign(new Error("The name is taken."), { code: "EEXIST" });
        }
        await fs.promises.rename(source, destination);
        return;
    }
    await fs.promises.unlink(source);
}
