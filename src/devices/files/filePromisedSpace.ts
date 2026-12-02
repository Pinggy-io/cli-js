import { ERROR_NO_SPACE, FileError, fileError } from "./file_schema.js";
import { formatBytes } from "./fileCopy.js";

/**
 * The bytes promised to running uploads, per disk, in memory (decision 20 of the transfer plan).
 *
 * An upload needs room for its zip and its files together until the zip is deleted: `zip_bytes` plus `bytes`. Its
 * check subtracts what the uploads already running on the same disk still have to write, so 2 uploads cannot both
 * count the same free space. 2 paths share a disk when their `stat` gives the same `dev`.
 *
 * {@link PromisedSpace.promise} checks and records with no `await` between, so 2 requests at once cannot both pass on
 * the same bytes. As an upload writes, its promise drops by those bytes: they have already left the disk's free count.
 * It ends with the upload, however that ends.
 *
 * Not covered: other programs writing the disk, part 1's copies, and disk blocks, as copy counts bytes too. A disk
 * that cannot say its free space passes, as copy's does.
 */

export class SpacePromise {
    private released = false;

    constructor(readonly device: bigint, private remaining: number, private readonly record: Set<SpacePromise>) {}

    /** The bytes this upload still has to write. */
    get remainingBytes(): number {
        return this.remaining;
    }

    /** `bytes` written to the zip or to the unpacked files. */
    wrote(bytes: number): void {
        this.remaining = Math.max(0, this.remaining - bytes);
    }

    /** The upload ended: done, failed, cancelled or silent. Safe to call twice. */
    release(): void {
        if (!this.released) {
            this.released = true;
            this.record.delete(this);
        }
    }
}

export interface SpaceRequest {
    /** `dev` of the folder the upload lands in. */
    device: bigint;
    zipBytes: number;
    fileBytes: number;
    /** `statfs`'s free bytes for that folder. Null when the disk cannot say. */
    freeBytes: bigint | null;
}

export class PromisedSpace {
    private readonly promises = new Set<SpacePromise>();

    /** The promise the upload holds, or `no_space`. Synchronous, so nothing runs between the check and the record. */
    promise(request: SpaceRequest): SpacePromise | FileError {
        const neededBytes = request.zipBytes + request.fileBytes;
        const others = [...this.promises].filter((held) => held.device === request.device);
        const promisedBytes = others.reduce((sum, held) => sum + held.remainingBytes, 0);
        if (request.freeBytes !== null && BigInt(neededBytes) + BigInt(promisedBytes) > request.freeBytes) {
            return noSpace(request, promisedBytes, others.length);
        }
        const held = new SpacePromise(request.device, neededBytes, this.promises);
        this.promises.add(held);
        return held;
    }

    /** The bytes promised on `device`, for a test. */
    promisedOn(device: bigint): number {
        return [...this.promises].filter((held) => held.device === device)
            .reduce((sum, held) => sum + held.remainingBytes, 0);
    }
}

/**
 * "The upload needs 2.0 GB free while it unpacks: 1.0 GB for the zip and 1.0 GB for the files. The destination disk has
 * 3.0 GB free, and 2.0 GB of it is promised to 1 running upload."
 */
function noSpace(request: SpaceRequest, promisedBytes: number, promisedUploads: number): FileError {
    const needs = `The upload needs ${formatBytes(request.zipBytes + request.fileBytes)} free while it unpacks: `
        + `${formatBytes(request.zipBytes)} for the zip and ${formatBytes(request.fileBytes)} for the files.`;
    const free = `The destination disk has ${formatBytes(request.freeBytes ?? 0n)} free`;
    if (promisedUploads === 0) {
        return fileError(ERROR_NO_SPACE, `${needs} ${free}.`);
    }
    const uploads = promisedUploads === 1 ? "1 running upload" : `${promisedUploads} running uploads`;
    return fileError(ERROR_NO_SPACE, `${needs} ${free}, and ${formatBytes(promisedBytes)} of it is promised to `
        + `${uploads}.`);
}
