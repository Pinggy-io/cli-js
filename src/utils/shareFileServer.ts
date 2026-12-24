import fs from "fs";
import path from "path";
import { once } from "events";
import { pipeline } from "stream/promises";
import { createServer, IncomingMessage, RequestListener, Server, ServerResponse } from "http";
import { AddressInfo } from "net";
import mime from "mime";
import { logger } from "../logger.js";
import { machineFileSystemTransferrer } from "../devices/files/fileSystem.js";
import { ZipItem, ZipWriter, zipNameProblem } from "../devices/files/fileZipWriter.js";
import { ShareRequestError, ShareUploads } from "./shareUploads.js";

/**
 * The file server of a shared folder, opened by the dashboard's `file_share` tool. An AI app sends every request with
 * curl, behind the tunnel's password:
 *
 * | Request                                   | Answer                                                   |
 * | ----------------------------------------- | -------------------------------------------------------- |
 * | `GET /dir/` or `GET /dir`                 | The folder's entries as JSON, never a redirect           |
 * | `GET /file`                               | The bytes, streamed, with `Content-Length`               |
 * | `HEAD` on either                          | The same headers, no body                                |
 * | `GET /dir/?zip`                           | 1 stored zip, with its exact `Content-Length`            |
 * | `POST /dir/?start`                        | Opens an upload batch. Only with upload on               |
 * | `PUT /dir/?batch=<id>&path=<path>`        | Writes 1 file of the batch                               |
 * | `POST /dir/?batch=<id>&finish`            | Puts the batch in place                                  |
 *
 * Every path stays inside the folder, checked with `realpath`: a link pointing out answers 404 and is left out of
 * lists and zips. Hidden upload folders are never served. After {@link ShareFileServerOptions.idleMillis} with no
 * request and none running, {@link ShareFileServerOptions.onIdle} fires once.
 *
 * Nothing here logs a path inside the folder.
 */

const LOOPBACK_IPV4 = "127.0.0.1";
const LOOPBACK_IPV6 = "::1";
/** What `listen("::1")` fails with on a machine with no IPv6. */
const NO_IPV6_CODES = ["EADDRNOTAVAIL", "EAFNOSUPPORT"];
const PORT_IN_USE_CODE = "EADDRINUSE";
const MAX_PORT_TRIES = 10;
const DEFAULT_IDLE_MILLIS = 30 * 60 * 1000;
const DEFAULT_IDLE_CHECK_MILLIS = 60 * 1000;
const MAX_START_BODY_BYTES = 4 * 1024 * 1024;
const QUERY_ZIP = "zip";
const QUERY_START = "start";
const QUERY_FINISH = "finish";
const QUERY_BATCH = "batch";
const QUERY_PATH = "path";
const JSON_TYPE = "application/json";
const ZIP_TYPE = "application/zip";
const OCTET_STREAM_TYPE = "application/octet-stream";
const ROOT_ZIP_NAME = "files";
const ACCESS_DENIED_CODES = ["EACCES", "EPERM"];
const NOT_FOUND_CODES = ["ENOENT", "ENOTDIR", "ELOOP"];

export const ERROR_SHARE_PATH_NOT_FOUND = "path_not_found";
export const ERROR_SHARE_NOT_A_DIRECTORY = "not_a_directory";

/** The folder cannot be shared: it is missing or is a file. */
export class ShareFolderError extends Error {
    constructor(readonly code: string, message: string) {
        super(message);
    }
}

export interface ShareFileServerOptions {
    folder: string;
    upload: boolean;
    idleMillis?: number;
    idleCheckMillis?: number;
    batchIdleMillis?: number;
    onIdle?: () => void;
    platform?: NodeJS.Platform;
    freeBytes?: (folder: string) => Promise<bigint>;
}

export interface ShareFileServer {
    /** The port on `127.0.0.1`, and on `::1` where the machine has IPv6. */
    port: number;
    /** Closes the listeners and every connection, and deletes unfinished batches. */
    close(): Promise<void>;
}

interface ShareEntry {
    name: string;
    type: "file" | "directory";
    size_bytes?: number;
    modified_at: string;
    url: string;
}

/** Compares path segments, so `/srv/public-old` is not inside `/srv/public`. */
function isInside(root: string, target: string): boolean {
    const fromRoot = path.relative(root, target);
    if (fromRoot === "") {
        return true;
    }
    return fromRoot !== ".." && !fromRoot.startsWith(".." + path.sep) && !path.isAbsolute(fromRoot);
}

function holdsHiddenUploadName(root: string, target: string): boolean {
    return path.relative(root, target).split(path.sep).some((name) => ShareUploads.isHiddenUploadName(name));
}

function errorCode(err: unknown): string {
    return (err as NodeJS.ErrnoException)?.code ?? "";
}

function notFound(): ShareRequestError {
    return new ShareRequestError(404, "not_found", "Nothing is at this path in the shared folder.");
}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": JSON_TYPE, "Content-Length": Buffer.byteLength(text) });
    res.end(req.method === "HEAD" ? undefined : text);
}

function sendError(req: IncomingMessage, res: ServerResponse, err: unknown): void {
    if (res.headersSent) {
        res.destroy();
        return;
    }
    if (err instanceof ShareRequestError) {
        sendJson(req, res, err.status, { error: { code: err.code, message: err.message } });
        return;
    }
    if (ACCESS_DENIED_CODES.includes(errorCode(err))) {
        const message = "The device's user cannot read this.";
        sendJson(req, res, 403, { error: { code: "permission_denied", message } });
        return;
    }
    logger.debug("Share file server request failed", { error: err instanceof Error ? err.message : String(err) });
    sendJson(req, res, 500, { error: { code: "file_operation_failed", message: "The device could not do this." } });
}

/**
 * A query value, percent-decoded only. `URLSearchParams` also turns `+` into a space, which would change a file
 * named `a+b.txt` sent without encoding. Null when the key is absent or its escape is malformed.
 */
function queryValue(search: string, key: string): string | null {
    for (const pair of search.replace(/^\?/, "").split("&")) {
        const separator = pair.indexOf("=");
        const name = separator < 0 ? pair : pair.slice(0, separator);
        if (name !== key) {
            continue;
        }
        try {
            return decodeURIComponent(separator < 0 ? "" : pair.slice(separator + 1));
        } catch {
            return null;
        }
    }
    return null;
}

/** `"attachment; filename=..."` that survives quotes and non-ASCII names. */
function attachment(fileName: string): string {
    const ascii = fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
    const pieces: Buffer[] = [];
    let length = 0;
    for await (const chunk of req) {
        length += (chunk as Buffer).length;
        if (length > MAX_START_BODY_BYTES) {
            throw new ShareRequestError(413, "request_too_large", "The start request is larger than 4 MB.");
        }
        pieces.push(chunk as Buffer);
    }
    try {
        return JSON.parse(Buffer.concat(pieces).toString("utf8"));
    } catch {
        throw new ShareRequestError(400, "invalid_request", "The body is not JSON.");
    }
}

function listen(handler: RequestListener, port: number, host: string): Promise<Server> {
    return new Promise((resolve, reject) => {
        const server = createServer(handler);
        // A large upload or zip runs for hours: Node's own 5-minute request limit would cut it.
        server.requestTimeout = 0;
        server.once("error", reject);
        server.listen(port, host, () => {
            server.off("error", reject);
            resolve(server);
        });
    });
}

/** `127.0.0.1` on a free port, then `::1` on the same one. A port `::1` holds already is given up for another. */
async function listenOnFreePort(handler: RequestListener): Promise<Server[]> {
    for (let attempt = 0; attempt < MAX_PORT_TRIES; attempt++) {
        const ipv4 = await listen(handler, 0, LOOPBACK_IPV4);
        const port = (ipv4.address() as AddressInfo).port;
        try {
            return [ipv4, await listen(handler, port, LOOPBACK_IPV6)];
        } catch (err) {
            if (NO_IPV6_CODES.includes(errorCode(err))) {
                return [ipv4];
            }
            ipv4.close();
            if (errorCode(err) !== PORT_IN_USE_CODE) {
                throw err;
            }
        }
    }
    throw new Error("The file server found no free port.");
}

class ShareRequestHandler {
    private readonly uploads: ShareUploads;
    private activeRequests = 0;
    private lastActivityMillis = Date.now();

    constructor(private readonly root: string, private readonly realRoot: string,
                private readonly options: ShareFileServerOptions) {
        this.uploads = new ShareUploads({
            batchIdleMillis: options.batchIdleMillis,
            platform: options.platform,
            freeBytes: options.freeBytes,
        });
    }

    readonly listener: RequestListener = (req, res) => {
        this.activeRequests++;
        this.lastActivityMillis = Date.now();
        res.once("close", () => {
            this.activeRequests--;
            this.lastActivityMillis = Date.now();
        });
        this.handle(req, res).catch((err) => sendError(req, res, err));
    };

    isIdle(idleMillis: number): boolean {
        return this.activeRequests === 0 && Date.now() - this.lastActivityMillis >= idleMillis;
    }

    deleteBatches(): Promise<void> {
        return this.uploads.deleteAll();
    }

    private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const url = new URL(req.url || "/", "http://localhost");
        const names = this.namesOf(url.pathname);
        const query = url.searchParams;
        switch (req.method) {
            case "GET":
            case "HEAD": {
                const target = await this.realTarget(names);
                if (query.has(QUERY_ZIP)) {
                    await this.sendZip(req, res, target, names);
                    return;
                }
                await this.sendPath(req, res, target, names);
                return;
            }
            case "POST": {
                this.requireUpload();
                const folder = await this.realFolder(names);
                if (query.has(QUERY_START)) {
                    sendJson(req, res, 200, await this.uploads.start(folder, await readJsonBody(req)));
                    return;
                }
                if (query.has(QUERY_FINISH)) {
                    sendJson(req, res, 200, await this.uploads.finish(folder, query.get(QUERY_BATCH)));
                    return;
                }
                throw new ShareRequestError(400, "invalid_request", "A POST takes ?start, or ?batch=<id>&finish.");
            }
            case "PUT": {
                this.requireUpload();
                const folder = await this.realFolder(names);
                const filePath = queryValue(url.search, QUERY_PATH);
                const placed = await this.uploads.put(folder, query.get(QUERY_BATCH), filePath, req);
                sendJson(req, res, 201, { path: placed });
                return;
            }
            default:
                res.setHeader("Allow", "GET, HEAD, POST, PUT");
                throw new ShareRequestError(405, "method_not_allowed",
                    "The shared folder takes GET, HEAD, POST and PUT.");
        }
    }

    private requireUpload(): void {
        if (!this.options.upload) {
            throw new ShareRequestError(403, "upload_off",
                "Upload is off for this folder. Stop the tunnel and share the folder again with upload on.");
        }
    }

    /** The decoded names of the URL path. A malformed escape answers 400, a `..` or hidden name 404. */
    private namesOf(pathname: string): string[] {
        let decoded: string;
        try {
            decoded = decodeURIComponent(pathname);
        } catch {
            throw new ShareRequestError(400, "invalid_path", "The path holds a malformed percent escape.");
        }
        const names = decoded.split("/").filter((name) => name !== "");
        const separatorInName = (this.options.platform ?? process.platform) === "win32"
            && names.some((name) => name.includes("\\"));
        if (separatorInName || decoded.includes("\0") || names.some((name) => ShareUploads.isHiddenUploadName(name))) {
            throw notFound();
        }
        const lexical = path.join(this.root, ...names);
        if (!isInside(this.root, lexical)) {
            throw notFound();
        }
        return names;
    }

    /** The real path, inside the real folder and outside every hidden upload folder, or 404. */
    private async realTarget(names: string[]): Promise<string> {
        let real: string;
        try {
            real = await fs.promises.realpath(path.join(this.root, ...names));
        } catch (err) {
            if (ACCESS_DENIED_CODES.includes(errorCode(err))) {
                throw err;
            }
            throw notFound();
        }
        if (!isInside(this.realRoot, real) || holdsHiddenUploadName(this.realRoot, real)) {
            throw notFound();
        }
        return real;
    }

    private async realFolder(names: string[]): Promise<string> {
        const real = await this.realTarget(names);
        if (!(await fs.promises.stat(real)).isDirectory()) {
            throw new ShareRequestError(409, "not_a_directory", "The URL names a file. Uploads go to a folder's URL.");
        }
        return real;
    }

    private async sendPath(req: IncomingMessage, res: ServerResponse, real: string, names: string[]): Promise<void> {
        const stats = await fs.promises.stat(real);
        if (stats.isDirectory()) {
            const urlPath = names.length === 0 ? "/" : `/${names.map(encodeURIComponent).join("/")}/`;
            const shownPath = names.length === 0 ? "/" : `/${names.join("/")}/`;
            sendJson(req, res, 200, { path: shownPath, entries: await this.entriesOf(real, urlPath) });
            return;
        }
        if (!stats.isFile()) {
            throw notFound();
        }
        const handle = await fs.promises.open(real, "r");
        try {
            const opened = await handle.stat();
            res.writeHead(200, {
                "Content-Type": mime.getType(path.extname(real)) || OCTET_STREAM_TYPE,
                "Content-Length": opened.size,
                "Last-Modified": opened.mtime.toUTCString(),
            });
            if (req.method === "HEAD") {
                res.end();
                return;
            }
            await pipeline(handle.createReadStream({ autoClose: false }), res);
        } finally {
            await handle.close().catch(() => undefined);
        }
    }

    /** The folder's entries. A link shows as what it points to, or not at all when it leads out or nowhere. */
    private async entriesOf(folder: string, urlPath: string): Promise<ShareEntry[]> {
        const entries: ShareEntry[] = [];
        const items = await fs.promises.readdir(folder, { withFileTypes: true });
        for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
            if (ShareUploads.isHiddenUploadName(item.name)) {
                continue;
            }
            const full = path.join(folder, item.name);
            let stats: fs.Stats;
            try {
                if (item.isSymbolicLink()) {
                    const real = await fs.promises.realpath(full);
                    if (!isInside(this.realRoot, real) || holdsHiddenUploadName(this.realRoot, real)) {
                        continue;
                    }
                }
                stats = await fs.promises.stat(full);
            } catch {
                continue;
            }
            const isFolder = stats.isDirectory();
            if (!isFolder && !stats.isFile()) {
                continue;
            }
            entries.push({
                name: item.name,
                type: isFolder ? "directory" : "file",
                ...(isFolder ? {} : { size_bytes: stats.size }),
                modified_at: stats.mtime.toISOString(),
                url: `${urlPath}${encodeURIComponent(item.name)}${isFolder ? "/" : ""}`,
            });
        }
        return entries;
    }

    private async sendZip(req: IncomingMessage, res: ServerResponse, real: string, names: string[]): Promise<void> {
        if (!(await fs.promises.stat(real)).isDirectory()) {
            throw new ShareRequestError(409, "not_a_directory", "?zip takes a folder. Download a file by its URL.");
        }
        const items = await this.zipItemsOf(real);
        const writer = new ZipWriter(items, machineFileSystemTransferrer);
        const totalBytes = writer.totalBytes;
        const zipName = `${names.length === 0 ? ROOT_ZIP_NAME : names[names.length - 1]}.zip`;
        res.writeHead(200, {
            "Content-Type": ZIP_TYPE,
            "Content-Disposition": attachment(zipName),
            ...(totalBytes === null ? {} : { "Content-Length": totalBytes }),
        });
        if (req.method === "HEAD") {
            writer.destroy();
            res.end();
            return;
        }
        res.once("close", () => writer.destroy());
        try {
            for await (const piece of writer.pieces()) {
                if (!res.write(piece)) {
                    await once(res, "drain");
                }
            }
            res.end();
        } catch (err) {
            // The headers are out: ending the connection early is how curl learns the zip is cut short.
            logger.debug("Share zip stopped", { error: err instanceof Error ? err.message : String(err) });
            res.destroy();
        }
    }

    /** Every folder and readable file below `folder`, folders first. Links and hidden upload folders are left out. */
    private async zipItemsOf(folder: string): Promise<ZipItem[]> {
        const items: ZipItem[] = [];
        const walk = async (current: string, prefix: string): Promise<void> => {
            let names: string[];
            try {
                names = (await fs.promises.readdir(current)).sort();
            } catch (err) {
                if (current === folder) {
                    throw err;
                }
                return;
            }
            for (const name of names) {
                if (ShareUploads.isHiddenUploadName(name)) {
                    continue;
                }
                const source = path.join(current, name);
                const zipName = prefix === "" ? name : `${prefix}/${name}`;
                const stats = await fs.promises.lstat(source, { bigint: true }).catch(() => null);
                if (!stats || stats.isSymbolicLink() || zipNameProblem(zipName)) {
                    continue;
                }
                if (stats.isDirectory()) {
                    items.push({ name: zipName, source, stats });
                    await walk(source, zipName);
                } else if (stats.isFile()) {
                    const readable = await fs.promises.access(source, fs.constants.R_OK).then(() => true, () => false);
                    if (readable) {
                        items.push({ name: zipName, source, stats });
                    }
                }
            }
        };
        await walk(folder, "");
        return items;
    }
}

/** Checks the folder, then listens on loopback at a free port. */
export async function startShareFileServer(options: ShareFileServerOptions): Promise<ShareFileServer> {
    const root = path.resolve(options.folder);
    let realRoot: string;
    try {
        realRoot = await fs.promises.realpath(root);
    } catch (err) {
        if (NOT_FOUND_CODES.includes(errorCode(err))) {
            throw new ShareFolderError(ERROR_SHARE_PATH_NOT_FOUND, "Nothing is at the folder's path on the device.");
        }
        throw err;
    }
    if (!(await fs.promises.stat(realRoot)).isDirectory()) {
        throw new ShareFolderError(ERROR_SHARE_NOT_A_DIRECTORY, "The path is a file, not a folder.");
    }

    const handler = new ShareRequestHandler(root, realRoot, options);
    const servers = await listenOnFreePort(handler.listener);
    const port = (servers[0].address() as AddressInfo).port;

    const idleMillis = options.idleMillis ?? DEFAULT_IDLE_MILLIS;
    let idleFired = false;
    const idleCheck = setInterval(() => {
        if (!idleFired && handler.isIdle(idleMillis)) {
            idleFired = true;
            options.onIdle?.();
        }
    }, options.idleCheckMillis ?? DEFAULT_IDLE_CHECK_MILLIS);
    idleCheck.unref();

    let closing: Promise<void> | null = null;
    return {
        port,
        close: () => {
            closing ??= (async () => {
                clearInterval(idleCheck);
                await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
                    server.close(() => resolve());
                    server.closeAllConnections();
                })));
                await handler.deleteBatches();
            })();
            return closing;
        },
    };
}
