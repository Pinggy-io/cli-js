import { parseForwardingAddress } from "./FileServer.js";

/**
 * A shared folder's config: the dashboard's `file_share` tool builds it. The `optional` map holds
 * `{"serve": <folder>, "serveUpload": <bool>, "serveShare": true}`, and the 1st forwarding rule goes to
 * `localhost:0`: the daemon gives the folder's file server a free port on every start, and the tunnel forwards to it.
 *
 * Only such a config gets the share file server (`shareFileServer.ts`). Any other config with `serve`, from a
 * hand-run `pinggy --serve` or the desktop app, keeps today's file server.
 */

export const OPTIONAL_SERVE = "serve";
export const OPTIONAL_SERVE_UPLOAD = "serveUpload";
export const OPTIONAL_SERVE_SHARE = "serveShare";

/** The port that asks for a free one. */
export const SHARE_FORWARDING_PORT = 0;
const SHARE_FORWARDING_HOSTS = ["localhost", "127.0.0.1", "::1"];

export const MESSAGE_SHARE_NEEDS_PASSWORD = "A shared folder needs a password.";

export interface FileShareSettings {
    folder: string;
    upload: boolean;
}

interface ForwardingEntryLike {
    address?: unknown;
}

interface ConfigLike {
    forwarding?: unknown;
    optional?: unknown;
    basicAuth?: unknown;
}

/** The address of the 1st forwarding rule, the one the file server answers. */
export function primaryForwardingAddress(forwarding: unknown): string | undefined {
    if (typeof forwarding === "string") {
        return forwarding;
    }
    if (Array.isArray(forwarding) && forwarding.length > 0) {
        const address = (forwarding[0] as ForwardingEntryLike | null)?.address;
        return typeof address === "string" ? address : undefined;
    }
    return undefined;
}

/** True when the 1st forwarding rule asks for a free port on this machine. */
export function forwardsToFreePort(forwarding: unknown): boolean {
    const address = primaryForwardingAddress(forwarding);
    if (address === undefined) {
        return false;
    }
    const { host, port } = parseForwardingAddress(address);
    return port === SHARE_FORWARDING_PORT && SHARE_FORWARDING_HOSTS.includes((host ?? "").toLowerCase());
}

function optionalOf(config: ConfigLike): Record<string, unknown> | null {
    const optional = config.optional;
    return typeof optional === "object" && optional !== null ? optional as Record<string, unknown> : null;
}

/** The folder and the upload switch, or null when `config` is no shared folder. */
export function fileShareOf(config: ConfigLike): FileShareSettings | null {
    const optional = optionalOf(config);
    if (!optional || optional[OPTIONAL_SERVE_SHARE] !== true) {
        return null;
    }
    const folder = optional[OPTIONAL_SERVE];
    if (typeof folder !== "string" || folder === "" || !forwardsToFreePort(config.forwarding)) {
        return null;
    }
    return { folder, upload: optional[OPTIONAL_SERVE_UPLOAD] === true };
}

/** True when the config holds at least 1 username and password. */
export function hasBasicAuth(config: ConfigLike): boolean {
    return Array.isArray(config.basicAuth) && config.basicAuth.length > 0;
}

/** The same config with no folder keys: no file server starts for it. */
export function withoutFileShare<T extends ConfigLike & { serve?: unknown }>(config: T): T {
    const optional = optionalOf(config);
    const copy = { ...config };
    delete copy.serve;
    if (optional) {
        const rest = { ...optional };
        delete rest[OPTIONAL_SERVE];
        delete rest[OPTIONAL_SERVE_UPLOAD];
        delete rest[OPTIONAL_SERVE_SHARE];
        copy.optional = rest;
    }
    return copy;
}

/**
 * The forwarding with its 1st rule sent to `localhost:<port>`, the port the file server got. The other rules stay.
 * The protocol of a string forwarding, such as `http://`, stays too.
 */
export function withForwardingPort<T>(forwarding: T, port: number): T {
    const target = `localhost:${port}`;
    if (typeof forwarding === "string") {
        const protocol = forwarding.match(/^[a-z]+:\/\//i)?.[0] ?? "";
        return `${protocol}${target}` as T;
    }
    if (Array.isArray(forwarding) && forwarding.length > 0) {
        const [first, ...rest] = forwarding as ForwardingEntryLike[];
        return [{ ...first, address: target }, ...rest] as T;
    }
    return forwarding;
}
