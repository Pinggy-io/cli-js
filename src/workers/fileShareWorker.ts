import { parentPort } from "worker_threads";
import { logger } from "../logger.js";
import { ShareFolderError, startShareFileServer } from "../utils/shareFileServer.js";
import {
    FileServerCommand, FileServerMessage, FileServerWorkerCommand, FileServerWorkerMessage,
} from "./fileServerMessages.js";

/** What the daemon sends a shared folder's worker. */
export interface FileShareWorkerData {
    dir: string;
    forwarding: unknown;
    upload: boolean;
    share: true;
}

function post(msg: FileServerWorkerMessage): void {
    parentPort?.postMessage(msg);
}

/**
 * Runs a shared folder's file server in this worker. Posts `started` with the free port it got, `idle` once after
 * its idle time, and `stopped` after a `stop` closed it and deleted unfinished batches. A folder that cannot be shared
 * posts `error` with `path_not_found` or `not_a_directory`.
 */
export async function runFileShareWorker(data: FileShareWorkerData): Promise<void> {
    try {
        const server = await startShareFileServer({
            folder: data.dir,
            upload: data.upload === true,
            onIdle: () => post({ type: FileServerMessage.Idle }),
        });
        parentPort?.on("message", (command: FileServerWorkerCommand) => {
            if (command?.type !== FileServerCommand.Stop) {
                return;
            }
            void server.close().finally(() => {
                post({ type: FileServerMessage.Stopped });
                process.exit(0);
            });
        });
        logger.info("Share file server started", { port: server.port, upload: data.upload === true });
        post({ type: FileServerMessage.Started, portNum: server.port });
    } catch (err) {
        const code = err instanceof ShareFolderError ? err.code : undefined;
        const error = err instanceof Error ? err.message : String(err);
        post({ type: FileServerMessage.Error, error, code });
        logger.debug("Share file server did not start", { code, error });
        process.exit(1);
    }
}
