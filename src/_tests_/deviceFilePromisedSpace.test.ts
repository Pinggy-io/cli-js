import { describe, test, expect } from '@jest/globals';

import { ERROR_NO_SPACE, FileError } from '../devices/files/file_schema.js';
import { PromisedSpace, SpacePromise } from '../devices/files/filePromisedSpace.js';

/** Decision 20 of the transfer plan: each upload's check subtracts what running uploads on its disk still write. */

const GB = 1_000_000_000;
const HOME = 1n;
const USB = 2n;

function promised(space: PromisedSpace, device: bigint, zipBytes: number, fileBytes: number,
                  freeBytes: bigint | null): SpacePromise {
    const result = space.promise({ device, zipBytes, fileBytes, freeBytes });
    if (!(result instanceof SpacePromise)) {
        throw new Error(`Expected a promise, got ${JSON.stringify(result)}`);
    }
    return result;
}

function refused(space: PromisedSpace, device: bigint, zipBytes: number, fileBytes: number,
                 freeBytes: bigint): FileError['error'] {
    const result = space.promise({ device, zipBytes, fileBytes, freeBytes });
    if (result instanceof SpacePromise) {
        throw new Error('Expected no_space');
    }
    return result.error;
}

describe('the promised space', () => {
    test('counts the zip and the files together', () => {
        const space = new PromisedSpace();
        const error = refused(space, HOME, GB, GB, BigInt(GB + GB / 2));
        expect(error.code).toBe(ERROR_NO_SPACE);
        expect(error.message).toBe('The upload needs 2.0 GB free while it unpacks: 1.0 GB for the zip and '
            + '1.0 GB for the files. The destination disk has 1.5 GB free.');
    });

    test('2 uploads on 1 disk with room for 1: the 2nd is refused, naming the running one', () => {
        const space = new PromisedSpace();
        promised(space, HOME, GB, GB, BigInt(3 * GB));
        const error = refused(space, HOME, GB, GB, BigInt(3 * GB));
        expect(error.message).toBe('The upload needs 2.0 GB free while it unpacks: 1.0 GB for the zip and '
            + '1.0 GB for the files. The destination disk has 3.0 GB free, and 2.0 GB of it is promised to 1 '
            + 'running upload.');
    });

    test('2 disks are counted apart', () => {
        const space = new PromisedSpace();
        promised(space, HOME, GB, GB, BigInt(2 * GB));
        promised(space, USB, GB, GB, BigInt(2 * GB));
        expect(space.promisedOn(HOME)).toBe(2 * GB);
        expect(space.promisedOn(USB)).toBe(2 * GB);
    });

    test('the promise drops as bytes are written, and never below 0', () => {
        const space = new PromisedSpace();
        const held = promised(space, HOME, GB, GB, BigInt(4 * GB));
        held.wrote(600_000_000);
        expect(space.promisedOn(HOME)).toBe(2 * GB - 600_000_000);
        held.wrote(3 * GB);
        expect(space.promisedOn(HOME)).toBe(0);
    });

    test('the plan\'s example: A and B approved, C refused until B ends', () => {
        const space = new PromisedSpace();
        const a = promised(space, HOME, GB, GB, BigInt(4 * GB));
        const b = promised(space, HOME, GB, GB, BigInt(4 * GB));
        refused(space, HOME, GB, GB, BigInt(4 * GB));
        a.wrote(600_000_000);
        refused(space, HOME, GB, GB, 3_400_000_000n);
        a.release();
        refused(space, HOME, GB, GB, BigInt(3 * GB));
        b.release();
        promised(space, HOME, GB, GB, BigInt(3 * GB));
    });

    test('a release twice is harmless, and the entry is gone', () => {
        const space = new PromisedSpace();
        const held = promised(space, HOME, 10, 10, 100n);
        held.release();
        held.release();
        expect(space.promisedOn(HOME)).toBe(0);
    });

    test('a disk that cannot say its free space passes, and still holds its promise', () => {
        const space = new PromisedSpace();
        promised(space, HOME, GB, GB, null);
        expect(space.promisedOn(HOME)).toBe(2 * GB);
    });
});
