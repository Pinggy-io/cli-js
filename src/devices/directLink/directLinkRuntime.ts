import { createRequire } from "module";
import type * as NodeDataChannel from "node-datachannel";
import { logger } from "../../logger.js";

/**
 * Loads `node-datachannel`, the WebRTC library behind direct links, on first use and never at startup.
 *
 * Its loader opens the native addon when the module is first required, from a package whose name it builds from the
 * platform at runtime (`@node-datachannel/<platform>-<arch>`). A platform with no such package, or a binary packed
 * without it, throws there. Loaded lazily, that throw only leaves `direct_link` and `file_transfer` out of `hello`,
 * as a missing node-pty leaves `terminal` out. The rest of the agent runs as before.
 *
 * The literal `require("node-datachannel")` lets `pkg` find the JavaScript. The platform package, which `pkg` cannot
 * find alone, is in `pkg.assets` in package.json.
 */

const require = createRequire(import.meta.url);

export type DirectLinkLibrary = typeof NodeDataChannel;

let loadedLibrary: DirectLinkLibrary | null | undefined;

export function loadDirectLinkLibrary(): DirectLinkLibrary | null {
    if (loadedLibrary !== undefined) return loadedLibrary;
    try {
        const loaded = require("node-datachannel") as DirectLinkLibrary & { default?: DirectLinkLibrary };
        loadedLibrary = loaded.default ?? loaded;
    } catch (err) {
        logger.info("The direct link library did not load. Downloads and uploads stay off.",
            { error: err instanceof Error ? err.message : String(err) });
        loadedLibrary = null;
    }
    return loadedLibrary;
}

export function isDirectLinkSupported(): boolean {
    return loadDirectLinkLibrary() !== null;
}
