import fs from "fs";
import { Readable } from "stream";
import yazl from "yazl";
import { FileSystemTransferrer } from "./fileSystem.js";

/**
 * Every download's zip, written with `yazl` as the files are read (decision 5 of the transfer plan). Stored, not
 * compressed, so a small device spends no CPU on it: the zip is the files' size plus about 100 bytes per entry. `yazl`
 * writes ZIP64 by itself for a file over 4 GB.
 *
 * Each file opens only when its turn comes, and reads in pieces of {@link READ_PIECE_BYTES} through the handler's gate,
 * so a dead drive fails within 1 call's limit. A file reads exactly the size its entry was counted with. One that ends
 * sooner, or whose size or modified time differs at the end (`fstat`), stops the zip with a {@link FileChangedError}:
 * the tab would otherwise save a file cut short or a total that lies.
 *
 * Nothing here logs a path.
 */

/** 1 gate call reads this much. The channel cuts it into 16 KB messages. */
const READ_PIECE_BYTES = 256 * 1024;
/** yazl's own rule: these names become absolute or another path in the zip. */
const DRIVE_LETTER_START = /^[a-zA-Z]:/;
const BACKSLASH = "\\";

const MESSAGE_FILE_CHANGED = "A file changed while it was downloading.";

/** 1 entry of the zip. */
export interface ZipItem {
    /** The path inside the zip, `/` between parts, no trailing `/`. */
    name: string;
    /** The entry on disk. */
    source: string;
    /** From the walk: the size a file reads, the modified time it must keep, and the bits the entry records. */
    stats: fs.BigIntStats;
    /** A file opened already, at the request, so a refusal could come in the answer. */
    openHandle?: fs.promises.FileHandle;
}

/** A file's size or modified time changed while it was read, or it ended early or went away. */
export class FileChangedError extends Error {
    constructor() {
        super(MESSAGE_FILE_CHANGED);
    }
}

/** True when `name` cannot go into the zip as it is: `yazl` refuses a drive letter start, and reads `\` as `/`. */
export function zipNameProblem(name: string): boolean {
    return DRIVE_LETTER_START.test(name) || name.includes(BACKSLASH);
}

/** Reads 1 file through the gate: exactly `stats.size` bytes, then the `fstat` check. */
class GatedFileStream extends Readable {
    private handle: fs.promises.FileHandle | null;
    private readBytes = 0;
    private readonly size: number;

    constructor(private readonly item: ZipItem, private readonly transferrer: FileSystemTransferrer) {
        super();
        this.handle = item.openHandle ?? null;
        this.size = Number(item.stats.size);
    }

    override _read(): void {
        this.readNext().then((piece) => this.push(piece), (err: unknown) => this.destroy(asError(err)));
    }

    override _destroy(err: Error | null, callback: (err?: Error | null) => void): void {
        void this.closeHandle().finally(() => callback(err));
    }

    private async readNext(): Promise<Buffer | null> {
        const handle = this.handle ?? await this.open();
        if (this.readBytes >= this.size) {
            await this.checkUnchanged(handle);
            await this.closeHandle();
            return null;
        }
        // A buffer per read: a read abandoned at its time limit can still fill its buffer later.
        const buffer = Buffer.allocUnsafe(Math.min(READ_PIECE_BYTES, this.size - this.readBytes));
        const bytesRead = await this.transferrer.read(handle, buffer);
        if (bytesRead === 0) {
            throw new FileChangedError();
        }
        this.readBytes += bytesRead;
        return buffer.subarray(0, bytesRead);
    }

    private async open(): Promise<fs.promises.FileHandle> {
        try {
            this.handle = await this.transferrer.openToRead(this.item.source);
        } catch (err) {
            // Gone or replaced by a folder since the walk counted it.
            const code = (err as NodeJS.ErrnoException).code;
            throw code === "ENOENT" || code === "EISDIR" ? new FileChangedError() : err;
        }
        return this.handle;
    }

    private async checkUnchanged(handle: fs.promises.FileHandle): Promise<void> {
        const now = await this.transferrer.fstat(handle);
        if (now.size !== this.item.stats.size || now.mtimeNs !== this.item.stats.mtimeNs) {
            throw new FileChangedError();
        }
    }

    private async closeHandle(): Promise<void> {
        const handle = this.handle;
        this.handle = null;
        if (handle) {
            await this.transferrer.close(handle).catch(() => undefined);
        }
    }
}

/**
 * 1 zip of `items`, in order. Read it with {@link pieces}. {@link destroy} stops it and closes the file being read.
 * A folder's entry must come before the entries inside it.
 *
 * Every entry is stored with its size known, so `yazl` knows the zip's exact size before a byte is read:
 * {@link totalBytes}.
 */
export class ZipWriter {
    private readonly zipFile = new yazl.ZipFile();
    private readonly output: Readable;
    private currentFile: GatedFileStream | null = null;
    private failure: Error | null = null;
    private calculatedTotalBytes: number | null = null;

    constructor(items: ZipItem[], private readonly transferrer: FileSystemTransferrer) {
        this.output = this.zipFile.outputStream as Readable;
        this.zipFile.on("error", (err: unknown) => this.fail(asError(err)));
        for (const item of items) {
            this.add(item);
        }
        // yazl calls back within end(), since no entry waits for a size. @types/yazl leaves out the size argument.
        const onTotalBytes = (totalBytes: number) => {
            this.calculatedTotalBytes = totalBytes;
        };
        this.zipFile.end({} as yazl.EndOptions, onTotalBytes as unknown as () => void);
    }

    /** The zip's size in bytes, or null when `yazl` could not tell it in advance. */
    get totalBytes(): number | null {
        return this.calculatedTotalBytes === null || this.calculatedTotalBytes < 0 ? null : this.calculatedTotalBytes;
    }

    /** The zip's bytes as they are written. Throws what stopped it, a {@link FileChangedError} or a read's failure. */
    async *pieces(): AsyncGenerator<Buffer> {
        try {
            for await (const piece of this.output) {
                yield piece as Buffer;
            }
        } catch (err) {
            throw this.failure ?? err;
        }
        if (this.failure) {
            throw this.failure;
        }
    }

    /** Stops the zip: the channel closed. Closes the file being read. */
    destroy(): void {
        this.currentFile?.destroy();
        this.output.destroy();
    }

    private add(item: ZipItem): void {
        const mode = Number(item.stats.mode);
        if (item.stats.isDirectory()) {
            this.zipFile.addEmptyDirectory(item.name, { mtime: item.stats.mtime, mode });
            return;
        }
        const options = { compress: false, size: Number(item.stats.size), mtime: item.stats.mtime, mode };
        this.zipFile.addReadStreamLazy(item.name, options, (callback) => {
            const file = new GatedFileStream(item, this.transferrer);
            // yazl pipes the file without listening for its errors: an error not heard here would end the process.
            file.on("error", (err) => this.fail(err));
            this.currentFile = file;
            callback(null, file);
        });
    }

    private fail(err: Error): void {
        if (this.failure === null) {
            this.failure = err;
            this.currentFile?.destroy();
            this.output.destroy(err);
        }
    }
}

function asError(err: unknown): Error {
    return err instanceof Error ? err : new Error(String(err));
}
