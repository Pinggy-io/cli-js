export const FileServerMessage = {
    Started: "started",
    Warning: "warning",
    Error:   "error",
    /** A shared folder's file server had no request for its idle time. The daemon then stops the tunnel. */
    Idle:    "idle",
    /** A shared folder's file server closed and deleted its unfinished upload batches. */
    Stopped: "stopped",
} as const;
export type FileServerMessageType = typeof FileServerMessage[keyof typeof FileServerMessage];

export type FileServerWorkerMessage =
    | { type: typeof FileServerMessage.Started; portNum?: number }
    | { type: typeof FileServerMessage.Warning; message: string; code?: string }
    | { type: typeof FileServerMessage.Error;   error: string;   code?: string }
    | { type: typeof FileServerMessage.Idle }
    | { type: typeof FileServerMessage.Stopped };

/** From the daemon to a shared folder's worker. */
export const FileServerCommand = {
    Stop: "stop",
} as const;

export type FileServerWorkerCommand = { type: typeof FileServerCommand.Stop };
