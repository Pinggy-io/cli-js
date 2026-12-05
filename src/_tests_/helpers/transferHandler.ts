import { Envelope, request } from '../../devices/envelope.js';
import { CHANNEL_FILE, FileError } from '../../devices/files/file_schema.js';
import { FileHandler, FileHandlerDependencies } from '../../devices/files/fileHandler.js';
import { FakeTransferPort } from './fakeTransferPort.js';

/** A file handler with transfers on, as a `welcome` from a current dashboard leaves it. */

export const MAX_FRAME_BYTES = 32768;
export const WINDOW_BYTES = 4 * 1024 * 1024;
export const MAX_TRANSFERS = 3;

const harnesses: FileHandler[] = [];

/** Lets every transfer still waiting for its channel go, so no 30 s timer outlives a test. */
export function endAllTransfers(): void {
    harnesses.splice(0).forEach((handler) => handler.endTransfers());
}

export interface TransferHarness {
    handler: FileHandler;
    sent: Envelope[];
    /** Sends 1 request and returns its answer's payload. */
    ask<T>(op: string, payload: unknown): Promise<T | FileError>;
}

export function transferHandler(overrides: Partial<FileHandlerDependencies> = {}): TransferHarness {
    const sent: Envelope[] = [];
    const handler = new FileHandler({ send: (frame) => sent.push(frame), transfersSupported: () => true, ...overrides });
    handler.configure(true, MAX_FRAME_BYTES, 1, 3);
    handler.configureTransfers(true, WINDOW_BYTES, MAX_TRANSFERS);
    harnesses.push(handler);
    return {
        handler,
        sent,
        ask: async <T>(op: string, payload: unknown) => {
            const envelope = request(CHANNEL_FILE, op, payload);
            await handler.handle(envelope);
            const answer = sent.find((frame) => frame.kind === 'res' && frame.id === envelope.id);
            return answer!.payload as T | FileError;
        },
    };
}

/** The tab opens the transfer's channel. */
export function openChannel(handler: FileHandler, transferId: string, port = new FakeTransferPort()):
    FakeTransferPort {
    if (!handler.bindTransferChannel(transferId, port)) {
        throw new Error('The channel was refused.');
    }
    return port;
}

export function errorOf(result: unknown): FileError['error'] {
    if (typeof result !== 'object' || result === null || !('error' in result)) {
        throw new Error(`Expected an error, got ${JSON.stringify(result)}`);
    }
    return (result as FileError).error;
}
