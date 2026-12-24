import { createServer, IncomingMessage, RequestListener, Server, ServerResponse } from "http";
import { readFile, readdir, stat } from "fs/promises";
import { existsSync } from "fs";
import { extname, isAbsolute, join, resolve, relative, sep } from "path";
import { isIP } from "net";
import { URL } from "url";
import mime from "mime";
import { logger } from "../logger.js";
import { directoryListingHtml, escapeHtml, invalidPathErrorHtml } from "./htmlTemplates.js";

const DEFAULT_PORT = 8080;
const LOOPBACK_ADDRESSES = ["127.0.0.1", "::1"];
/** What `listen("::1")` fails with on a machine with no IPv6. */
const NO_IPV6_CODES = ["EADDRNOTAVAIL", "EAFNOSUPPORT"];

export class FileServerError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "FileServerError";
    this.code = code;
  }
}

export interface FileServerResult {
  hasInvalidPath: boolean;
  error: { message: string; code: string } | null;
  /** 1 server per listen address. */
  servers: Server[];
}

/**
 * Host and port of a tunnel's local address, `[protocol://][host]:port`.
 * `pinggy -R` writes an IPv6 host with no brackets, so the port is what follows the last colon.
 */
export function parseForwardingAddress(address: string): { host?: string; port?: number } {
  const match = address.trim().match(/^(?:[a-z]+:\/\/)?(.*):(\d+)\/?$/i);
  if (!match) {
    return {};
  }
  return { host: match[1].replace(/^\[(.*)\]$/, "$1"), port: parseInt(match[2], 10) };
}

/**
 * The addresses to listen on for the host the tunnel forwards to.
 * A wildcard host gets loopback too: a request from the network skips the tunnel's password and IP whitelist.
 * `localhost` gets both loopback addresses, because the tunnel can try `::1` before `127.0.0.1`.
 */
export function listenHosts(forwardingHost = "localhost"): string[] {
  const host = forwardingHost.toLowerCase();
  if (host === "" || host === "localhost" || host === "0.0.0.0" || host === "::") {
    return LOOPBACK_ADDRESSES;
  }
  return [host];
}

/** Compares path segments, so `/srv/public-old` is not inside `/srv/public`. Does not resolve symlinks. */
function isInside(root: string, target: string): boolean {
  const fromRoot = relative(root, target);
  return fromRoot !== ".." && !fromRoot.startsWith(".." + sep) && !isAbsolute(fromRoot);
}

/** `null` when the path has a malformed percent escape. */
function decodePath(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

function sendText(res: ServerResponse, statusCode: number, text: string): void {
  res.statusCode = statusCode;
  res.end(text);
}

async function sendDirectoryListing(res: ServerResponse, root: string, dirPath: string, pageUrl: URL): Promise<void> {
  const items = await readdir(dirPath, { withFileTypes: true });
  const list = items
    .map((item) => {
      const name = item.name + (item.isDirectory() ? "/" : "");
      const hrefUrl = new URL(encodeURIComponent(name), pageUrl);
      return `<li><a href="${escapeHtml(hrefUrl.pathname)}">${escapeHtml(name)}</a></li>`;
    })
    .join("");
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(directoryListingHtml(relative(root, dirPath) || "/", list));
}

async function handleRequest(root: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const reqUrl = new URL(req.url || "/", `http://${req.headers.host}`);
  const decodedPath = decodePath(reqUrl.pathname);
  if (decodedPath === null) {
    sendText(res, 400, "400 Bad Request");
    return;
  }

  // new URL() resolves `../` but not `..%2f`, so the decoded path can still leave root.
  let filePath = join(root, decodedPath);
  if (!isInside(root, filePath)) {
    logger.debug("File server refused a path outside the served folder", { path: reqUrl.pathname });
    sendText(res, 404, "404 Not Found");
    return;
  }

  let stats;
  try {
    stats = await stat(filePath);
  } catch {
    sendText(res, 404, "404 Not Found");
    return;
  }

  if (stats.isDirectory()) {
    if (!reqUrl.pathname.endsWith("/")) {
      res.writeHead(301, { Location: reqUrl.pathname + "/" });
      res.end();
      return;
    }
    const indexPath = join(filePath, "index.html");
    if (!existsSync(indexPath)) {
      await sendDirectoryListing(res, root, filePath, reqUrl);
      return;
    }
    filePath = indexPath;
  }

  const content = await readFile(filePath);
  const type = mime.getType(extname(filePath)) || "application/octet-stream";
  res.writeHead(200, { "Content-Type": type });
  res.end(content);
}

function listen(handler: RequestListener, port: number, host: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.on("error", (err) => {
      logger.debug("File server error", { host, port, error: err.message });
      reject(err);
    });
    server.listen(port, host, () => resolve(server));
  });
}

async function listenOnAll(handler: RequestListener, port: number, hosts: string[]): Promise<Server[]> {
  const servers: Server[] = [];
  for (const host of hosts) {
    try {
      servers.push(await listen(handler, port, host));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      // Any other error on ::1 is fatal. With the port in use there, the tunnel would reach that other program.
      if (servers.length > 0 && isIP(host) === 6 && NO_IPV6_CODES.includes(code)) {
        logger.debug("No IPv6 loopback, file server listens on IPv4 only", { port });
        continue;
      }
      servers.forEach((server) => server.close());
      throw err;
    }
  }
  return servers;
}

export async function startFileServer(dirPath: string, port = DEFAULT_PORT, forwardingHost?: string): Promise<FileServerResult> {
  let invalidPathError: FileServerError | null = null;
  const root = resolve(dirPath);
  const hosts = listenHosts(forwardingHost);
  logger.debug("Starting file server", { root, port, hosts });

  if (!existsSync(root)) {
    logger.debug("Invalid root path for file server:", root);
    invalidPathError = new FileServerError(`The path ${dirPath} does not exist. Please check the path and try again.`, "INVALID_TUNNEL_SERVE_PATH");
  }

  const handler: RequestListener = async (req, res) => {
    try {
      // If invalid root, show an HTML error page
      if (invalidPathError) {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(invalidPathErrorHtml(invalidPathError));
        return;
      }
      await handleRequest(root, req, res);
    } catch (err) {
      logger.debug("Error in handling request", err)
      sendText(res, 500, `Internal Server Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const servers = await listenOnAll(handler, port, hosts);

  return {
    hasInvalidPath: !!invalidPathError,
    error: invalidPathError ? { message: invalidPathError.message, code: invalidPathError.code } : null,
    servers,
  }
}
