import { createRequire } from "module";
import zlib from "zlib";

/**
 * CRC-32 of `data`, continuing from `previous`, as an unsigned 32-bit number: an upload checks each file against its
 * zip entry (decision 16 of the transfer plan). Node's own `zlib.crc32` where it exists, from Node 20.15.0, which the
 * packaged binary runs. The Pinggy app's Electron runs an older Node 20 without it, and loads `buffer-crc32`, which
 * `yazl` uses too. Required as CommonJS: its ES module build and its types disagree on the default export.
 */

type Crc32 = (data: Buffer, previous: number) => number;

const require = createRequire(import.meta.url);
const nodeCrc32 = (zlib as typeof zlib & { crc32?: Crc32 }).crc32;

function packageCrc32(): Crc32 {
    const bufferCrc32 = require("buffer-crc32") as { unsigned(data: Buffer, previous: number): number };
    return (data, previous) => bufferCrc32.unsigned(data, previous);
}

export const crc32: Crc32 = nodeCrc32 ? (data, previous) => nodeCrc32(data, previous) : packageCrc32();
